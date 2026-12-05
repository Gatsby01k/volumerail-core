-- 0009 — Target party and account registry (ADR11), bounded.
--
-- Party roles. ADR11 separates six identities: the same party may fill several roles, and each
-- role is stored explicitly with its contract, jurisdiction, asset and validity version.
-- vr.party_role is that registry: an append-only history of versions per party, role and asset.
-- A version takes effect when it is recorded or later, never earlier, so what was in force at a
-- past moment never changes. From the moment it takes effect, a version overrides every lower
-- version, including one scheduled for later. A revocation is a version too.
--
-- Execution authority comes from the registry. These commands create or advance execution
-- authority, and all of them pass vr.require_execution_open:
--   accept_payout, accept_refund, commit_dispatch, authorize_send, commit_settlement.
-- The gate now also requires two roles for the book's asset, in force at database time:
--   * the book's merchant holds MERCHANT;
--   * the perimeter's fund holder holds FUND_HOLDER.
-- Evidence, recognition, cancellation and expiry are not gated: they record what happened and
-- return funds.
--
-- A role change is fenced like a pause:
--   * the gated commands lock both party rows FOR SHARE and judge the roles at the moment they
--     hold those locks;
--   * a role change locks its party FOR NO KEY UPDATE, so it waits for every command in flight;
--   * the new version takes effect at the moment the change holds that lock, after those
--     commands, and every later command sees it.
-- NO KEY UPDATE conflicts with those FOR SHARE locks but not with the key locks of foreign-key
-- checks, so the fence rests on the gate alone. Party rows are locked after the book. The only
-- locker of a party row that conflicts with FOR SHARE is a role change, which holds no other
-- lock, so no lock cycle can form.
--
-- Each new instruction records the two role versions it was accepted under.
--
-- Account visibility (target account identity). A merchant-facing login (purpose api) sees an
-- account, its balance and its entries only if two conditions hold:
--   * the account's visibility is TENANT;
--   * the account is attributed to the tenant's own merchant party.
-- Platform services in the tenant's scope still see platform-only accounts: the exception and
-- deficit allocations X900 and X901.

-- ---------------------------------------------------------------------------------------------
-- Party role registry
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.party_role (
  party_role_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  party_id      uuid NOT NULL REFERENCES vr.party,
  role          text NOT NULL CHECK (role IN ('MERCHANT', 'FUND_HOLDER')),
  asset_id      text NOT NULL REFERENCES vr.asset,
  version       integer NOT NULL CHECK (version > 0),
  status        text NOT NULL CHECK (status IN ('GRANTED', 'REVOKED')),
  jurisdiction  text CHECK (jurisdiction ~ '^[A-Z]{2}$'),
  contract_ref  text CHECK (length(contract_ref) BETWEEN 3 AND 200),
  reason        text CHECK (length(reason) BETWEEN 3 AND 500),
  valid_from    timestamptz NOT NULL,
  valid_until   timestamptz,
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (party_id, role, asset_id, version),
  -- Never retroactive.
  CHECK (valid_from >= recorded_at),
  CHECK (status <> 'GRANTED' OR (jurisdiction IS NOT NULL AND contract_ref IS NOT NULL AND reason IS NULL
                                 AND (valid_until IS NULL OR valid_until > valid_from))),
  CHECK (status <> 'REVOKED' OR (reason IS NOT NULL AND contract_ref IS NULL AND valid_until IS NULL))
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.party_role FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.party_role FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The version of a party's role for an asset that is in force at a moment, or NULL. The effective
-- version is the latest one that has taken effect. It is in force if it grants the role and has
-- not run out.
CREATE FUNCTION vr.role_in_force(p_party uuid, p_role text, p_asset text, p_at timestamptz) RETURNS vr.party_role
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT r.* FROM (SELECT * FROM vr.party_role
                    WHERE party_id = p_party AND role = p_role AND asset_id = p_asset AND valid_from <= p_at
                    ORDER BY version DESC LIMIT 1) r
   WHERE r.status = 'GRANTED' AND (r.valid_until IS NULL OR p_at < r.valid_until)
$$;

-- Appends the next version. The caller holds the party FOR NO KEY UPDATE, so the commands in flight
-- under the previous version have finished. A version without a start time takes effect now,
-- after them.
CREATE FUNCTION vr.append_role_version(p_party uuid, p_role text, p_asset text, p_status text,
                                       p_from timestamptz, p_until timestamptz, p_jurisdiction text,
                                       p_contract_ref text, p_reason text) RETURNS vr.party_role
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now  timestamptz := clock_timestamp();
  v_from timestamptz := coalesce(p_from, v_now);
  v_last integer; v_row vr.party_role;
BEGIN
  IF v_from < v_now THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a role version cannot take effect in the past';
  END IF;
  IF p_until IS NOT NULL AND p_until <= v_from THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a role must be valid for some time';
  END IF;
  SELECT max(version) INTO v_last FROM vr.party_role WHERE party_id = p_party AND role = p_role AND asset_id = p_asset;
  BEGIN
    INSERT INTO vr.party_role (party_id, role, asset_id, version, status, jurisdiction, contract_ref, reason,
                               valid_from, valid_until)
    VALUES (p_party, p_role, p_asset, coalesce(v_last, 0) + 1, p_status, p_jurisdiction, p_contract_ref,
            p_reason, v_from, p_until)
    RETURNING * INTO v_row;
  EXCEPTION
    WHEN foreign_key_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown asset';
  END;
  RETURN v_row;
END $$;

-- Grants a role, or changes its terms, as a new version. P0 roles: MERCHANT for a merchant party;
-- FUND_HOLDER for a processor, bank or mobile network operator holding the external position.
CREATE FUNCTION vr_api.prov_grant_party_role(
  p_party_id uuid, p_role text, p_asset_id text, p_jurisdiction text, p_contract_ref text,
  p_valid_from timestamptz DEFAULT NULL, p_valid_until timestamptz DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); p vr.party; v_row vr.party_role;
BEGIN
  IF p_role IS NULL OR p_role NOT IN ('MERCHANT', 'FUND_HOLDER') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'role must be MERCHANT or FUND_HOLDER';
  END IF;
  IF p_jurisdiction IS NULL OR p_jurisdiction !~ '^[A-Z]{2}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'jurisdiction must be a two-letter country code';
  END IF;
  IF p_contract_ref IS NULL OR length(p_contract_ref) NOT BETWEEN 3 AND 200 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'contract reference must be 3-200 characters';
  END IF;
  SELECT * INTO p FROM vr.party WHERE party_id = p_party_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown party';
  END IF;
  IF NOT ((p_role = 'MERCHANT' AND p.kind = 'MERCHANT')
          OR (p_role = 'FUND_HOLDER' AND p.kind IN ('PROCESSOR', 'BANK', 'MNO'))) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('a %s party cannot hold the %s role', p.kind, p_role);
  END IF;
  v_row := vr.append_role_version(p.party_id, p_role, p_asset_id, 'GRANTED', p_valid_from, p_valid_until,
                                  p_jurisdiction, p_contract_ref, NULL);
  RETURN to_jsonb(v_row) || jsonb_build_object('changed', true);
END $$;

-- Revokes a role from now on, as a new version. Revoking a revoked role changes nothing.
CREATE FUNCTION vr_api.prov_revoke_party_role(p_party_id uuid, p_role text, p_asset_id text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); p vr.party; v_last vr.party_role; v_row vr.party_role;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'reason must be 3-500 characters';
  END IF;
  SELECT * INTO p FROM vr.party WHERE party_id = p_party_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown party';
  END IF;
  SELECT * INTO v_last FROM vr.party_role
   WHERE party_id = p_party_id AND role = p_role AND asset_id = p_asset_id ORDER BY version DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the party never held this role for this asset';
  END IF;
  IF v_last.status = 'REVOKED' THEN
    RETURN to_jsonb(v_last) || jsonb_build_object('changed', false);
  END IF;
  v_row := vr.append_role_version(p.party_id, p_role, p_asset_id, 'REVOKED', NULL, NULL, NULL, NULL, p_reason);
  RETURN to_jsonb(v_row) || jsonb_build_object('changed', true);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Execution authority needs the roles in force
-- ---------------------------------------------------------------------------------------------

-- Current authority for new work: tenant not paused, funding perimeter not frozen, and for a
-- servicing book the merchant's and the fund holder's roles in force for the book's asset.
CREATE OR REPLACE FUNCTION vr.require_execution_open(p_tenant vr.tenant, p_book vr.book) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_holder uuid; v_at timestamptz;
BEGIN
  IF p_tenant.execution_state <> 'ACTIVE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'tenant execution is paused';
  END IF;
  IF p_book.restriction_state <> 'OPEN' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('funding perimeter is frozen: %s', coalesce(p_book.restriction_reason, 'restricted'));
  END IF;
  IF p_book.book_class = 'SERVICING' THEN
    SELECT f.fund_holder_party_id INTO STRICT v_holder FROM vr.funding_perimeter f WHERE f.perimeter_id = p_book.perimeter_id;
    -- Fence: waits for a role change in progress; a later role change waits for this command.
    PERFORM 1 FROM vr.party p WHERE p.party_id IN (p_book.merchant_party_id, v_holder) ORDER BY p.party_id FOR SHARE;
    v_at := clock_timestamp();
    IF (vr.role_in_force(p_book.merchant_party_id, 'MERCHANT', p_book.asset_id, v_at)).party_role_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR423',
        MESSAGE = format('the merchant holds no MERCHANT role in force for %s', p_book.asset_id);
    END IF;
    IF (vr.role_in_force(v_holder, 'FUND_HOLDER', p_book.asset_id, v_at)).party_role_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR423',
        MESSAGE = format('the fund holder holds no FUND_HOLDER role in force for %s', p_book.asset_id);
    END IF;
  END IF;
END $$;

-- The role versions an instruction was accepted under. The accepting command already holds both
-- party rows FOR SHARE (in the gate above), so neither version can change in between.
ALTER TABLE vr.execution_instruction
  ADD COLUMN merchant_role_id uuid REFERENCES vr.party_role,
  ADD COLUMN fund_holder_role_id uuid REFERENCES vr.party_role;

CREATE FUNCTION vr.bind_instruction_roles() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b vr.book; v_holder uuid; v_at timestamptz := clock_timestamp();
BEGIN
  SELECT * INTO STRICT b FROM vr.book WHERE book_id = NEW.book_id;
  SELECT f.fund_holder_party_id INTO STRICT v_holder FROM vr.funding_perimeter f WHERE f.perimeter_id = b.perimeter_id;
  NEW.merchant_role_id := (vr.role_in_force(b.merchant_party_id, 'MERCHANT', b.asset_id, v_at)).party_role_id;
  NEW.fund_holder_role_id := (vr.role_in_force(v_holder, 'FUND_HOLDER', b.asset_id, v_at)).party_role_id;
  IF NEW.merchant_role_id IS NULL OR NEW.fund_holder_role_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'an instruction needs the merchant''s and the fund holder''s roles in force';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bind_roles BEFORE INSERT ON vr.execution_instruction FOR EACH ROW EXECUTE FUNCTION vr.bind_instruction_roles();

-- ---------------------------------------------------------------------------------------------
-- Provisioning needs the roles in force (bodies as in 0006, plus the role checks)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr_api.prov_create_perimeter(p_tenant_id uuid, p_fund_holder_party_id uuid,
                                                        p_processor_account_ref text, p_asset_id text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vr.tenant t WHERE t.tenant_id = p_tenant_id AND t.kind = 'MERCHANT') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a funding perimeter belongs to a merchant tenant';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.party p WHERE p.party_id = p_fund_holder_party_id AND p.kind = 'PROCESSOR') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'P0 funds are held only by a named licensed processor';
  END IF;
  IF p_processor_account_ref IS NULL OR length(p_processor_account_ref) NOT BETWEEN 3 AND 200 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'processor account reference must be 3-200 characters';
  END IF;
  IF (vr.role_in_force(p_fund_holder_party_id, 'FUND_HOLDER', p_asset_id, clock_timestamp())).party_role_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('the fund holder holds no FUND_HOLDER role in force for %s', p_asset_id);
  END IF;
  BEGIN
    INSERT INTO vr.funding_perimeter (tenant_id, fund_holder_party_id, processor_account_ref, asset_id)
    VALUES (p_tenant_id, p_fund_holder_party_id, p_processor_account_ref, p_asset_id) RETURNING perimeter_id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this processor account is already a funding perimeter';
    WHEN foreign_key_violation OR not_null_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown asset';
  END;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION vr_api.prov_create_servicing_book(p_tenant_id uuid, p_recording_entity_id uuid, p_perimeter_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  t vr.tenant; f vr.funding_perimeter; v_id uuid;
BEGIN
  SELECT * INTO t FROM vr.tenant WHERE tenant_id = p_tenant_id;
  SELECT * INTO f FROM vr.funding_perimeter WHERE perimeter_id = p_perimeter_id AND tenant_id = p_tenant_id;
  IF t.tenant_id IS NULL OR f.perimeter_id IS NULL OR t.kind <> 'MERCHANT' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a servicing book needs a merchant tenant and its own funding perimeter';
  END IF;
  IF (vr.role_in_force(t.merchant_party_id, 'MERCHANT', f.asset_id, clock_timestamp())).party_role_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('the merchant holds no MERCHANT role in force for %s', f.asset_id);
  END IF;
  BEGIN
    INSERT INTO vr.book (tenant_id, book_class, recording_entity_id, merchant_party_id, perimeter_id, asset_id)
    VALUES (p_tenant_id, 'SERVICING', p_recording_entity_id, t.merchant_party_id, f.perimeter_id, f.asset_id)
    RETURNING book_id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this funding perimeter already has a servicing book';
    WHEN foreign_key_violation OR not_null_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown recording entity';
  END;
  PERFORM vr.open_accounts(p_tenant_id, v_id, 'SERVICING', t.merchant_party_id);
  RETURN v_id;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Account visibility for merchant-facing logins
-- ---------------------------------------------------------------------------------------------

-- For row-level security, like vr.rls_tenant: whether the caller is a merchant-facing login, and
-- the merchant party whose accounts it may see (NULL for every other login).
CREATE FUNCTION vr.rls_is_api() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$ SELECT EXISTS (SELECT 1 FROM vr.login_binding b WHERE b.login_name = session_user AND b.purpose = 'api') $$;

CREATE FUNCTION vr.rls_api_party() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.merchant_party_id FROM vr.login_binding b JOIN vr.tenant t ON t.tenant_id = b.tenant_id
   WHERE b.login_name = session_user AND b.purpose = 'api'
$$;

-- Restrictive: added to the tenant scope of 0007, never instead of it.
CREATE POLICY account_visibility ON vr.account AS RESTRICTIVE FOR SELECT
  USING (NOT (SELECT vr.rls_is_api())
         OR (visibility = 'TENANT' AND subject_party_id = (SELECT vr.rls_api_party())));
CREATE POLICY account_visibility ON vr.account_balance AS RESTRICTIVE FOR SELECT
  USING (NOT (SELECT vr.rls_is_api())
         OR EXISTS (SELECT 1 FROM vr.account a WHERE a.account_id = account_balance.account_id));
CREATE POLICY account_visibility ON vr.entry AS RESTRICTIVE FOR SELECT
  USING (NOT (SELECT vr.rls_is_api())
         OR EXISTS (SELECT 1 FROM vr.account a WHERE a.account_id = entry.account_id));

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each command belongs to exactly
-- one purpose group. CREATE OR REPLACE keeps the grants of the functions it replaces.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr.role_in_force(uuid, text, text, timestamptz),
                           vr.append_role_version(uuid, text, text, text, timestamptz, timestamptz, text, text, text),
                           vr.bind_instruction_roles(),
                           vr.rls_is_api(), vr.rls_api_party(),
                           vr_api.prov_grant_party_role(uuid, text, text, text, text, timestamptz, timestamptz),
                           vr_api.prov_revoke_party_role(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr.rls_is_api(), vr.rls_api_party()
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations, vr_rt_finance;
GRANT EXECUTE ON FUNCTION vr_api.prov_grant_party_role(uuid, text, text, text, text, timestamptz, timestamptz),
                          vr_api.prov_revoke_party_role(uuid, text, text, text)
  TO vr_rt_provisioning;
