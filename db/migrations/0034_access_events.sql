-- 0034 — A change of a party role or of an api login is announced to the tenants it concerns. Every version of a role, and
-- the binding and each narrowing of an api login, is an event. After a restore the two people who resume a tenant can
-- compare what the resume shows with what had been announced.
--
-- Source: ADR11, "Store each role explicitly with contract, jurisdiction, asset and validity version"; the event contract,
-- "Event publication is in the same SQL transaction as its source fact"; the threat model's prevention of an account
-- takeover, "change alerts"; the workflow for team/roles, "Granting payout/checker/admin rights requires step-up and
-- audit"; the runbook of a restore (RB05), "Obtain finance/security check and per-account resume".
--
-- A restore undoes every stop recorded since the backup. Since 0033 the resume shows what is in force again, but the
-- kernel cannot know what of it had been stopped on the lost primary. That is in the events which the channels' receivers
-- hold outside the database. Two stops were missing from them: a revoked party role and a narrowed api login were
-- recorded (0009, 0022) and were not events. Nor was a merchant told that its processor's role had been revoked before its
-- next payout was refused, or that a new key had been bound to its tenant.
--
--   * Every version of a party role is an event, party_role.granted or party_role.revoked, for each tenant it concerns: the
--     merchant's own tenants, or every tenant with a perimeter at that fund holder in that asset. Each hears it once, and
--     no other tenant does.
--   * The event carries what the exposure of a resume shows of a version (0033), under the same names. It leaves out the
--     contract reference and the reason. It names the start and the end of the version, so a role that takes effect later
--     or runs out is no second event.
--   * Binding an api login (api_login.bound) and narrowing its scopes (api_login.narrowed) are events for its tenant. They
--     name the login by its id, as the exposure does, because the merchant reads them (0012).
--   * Repeating a revocation or naming the scopes a login already holds changes nothing and announces nothing.
--   * No tenant is missed. Whoever creates a tenant for a merchant, or a perimeter at a fund holder, holds that party FOR
--     SHARE until the end, as the execution gate does (0009). A role change at the same time waits for the creation and
--     tells the new tenant too, or the creation waits for the change and is judged by the role it leaves.
--   * After its party a role change takes the key of each tenant it tells (FOR KEY SHARE), and a narrowing takes that of its
--     login's tenant. Only a pause and the approval of a resume hold a tenant against that, and neither waits for a party
--     or for a binding, so no lock cycle can form.
--   * The registry records which login recorded a version (recorded_by), as vr.login_scope_change has for an api login since
--     0022. In the versions from before this migration it is null.
--
-- Not here: what was in force before a tenant or a perimeter existed is not announced to it; the exposure of a resume
-- shows it. Staff and service logins are not announced, because the kernel has no stop for them. A channel keeps the
-- subscription it was created with (0019), so one that should receive these events is created anew. An event that the lost
-- primary had not delivered is lost with it. One provisioning login still grants or revokes a role alone.

-- ---------------------------------------------------------------------------------------------
-- The events, and who recorded a role version
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('api_login.bound', 'api_login', 1),
  ('api_login.narrowed', 'api_login', 1),
  ('party_role.granted', 'party_role', 1),
  ('party_role.revoked', 'party_role', 1);

-- Two steps, so that the versions recorded before this migration get no name. NOT VALID for the same reason.
ALTER TABLE vr.party_role ADD COLUMN recorded_by name;
ALTER TABLE vr.party_role
  ALTER COLUMN recorded_by SET DEFAULT session_user,
  ADD CONSTRAINT party_role_recorded_by CHECK (recorded_by IS NOT NULL) NOT VALID;
COMMENT ON COLUMN vr.party_role.recorded_by IS
  'The provisioning login that recorded the version. Null in a version from before 0034. No runtime login reads the registry.';

-- ---------------------------------------------------------------------------------------------
-- A party role
-- ---------------------------------------------------------------------------------------------

-- The tenants that a party's role for an asset concerns, each once: the merchant's own, whatever books they have, or those
-- with a perimeter at the fund holder in that asset.
CREATE FUNCTION vr.role_tenants(p_party uuid, p_role text, p_asset text) RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.tenant_id FROM vr.tenant t
   WHERE p_role = 'MERCHANT' AND t.merchant_party_id = p_party
  UNION
  SELECT h.tenant_id FROM vr.funding_perimeter h
   WHERE p_role = 'FUND_HOLDER' AND h.fund_holder_party_id = p_party AND h.asset_id = p_asset
$$;

-- As in 0009, and it tells the tenants the role concerns. The caller holds the party FOR NO KEY UPDATE, so none of them is
-- being created now.
CREATE OR REPLACE FUNCTION vr.append_role_version(p_party uuid, p_role text, p_asset text, p_status text,
                                                  p_from timestamptz, p_until timestamptz, p_jurisdiction text,
                                                  p_contract_ref text, p_reason text) RETURNS vr.party_role
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now  timestamptz := clock_timestamp();
  v_from timestamptz := coalesce(p_from, v_now);
  v_last integer; v_row vr.party_role; v_tenant uuid;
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
  FOR v_tenant IN SELECT r FROM vr.role_tenants(p_party, p_role, p_asset) AS r ORDER BY r LOOP
    PERFORM vr.emit(v_tenant, CASE v_row.status WHEN 'GRANTED' THEN 'party_role.granted' ELSE 'party_role.revoked' END,
                    'party_role', v_row.party_role_id,
                    jsonb_build_object('party_id', v_row.party_id, 'role', v_row.role, 'asset_id', v_row.asset_id,
                                       'version', v_row.version, 'status', v_row.status,
                                       'jurisdiction', v_row.jurisdiction,
                                       'valid_from', vr.utc_text(v_row.valid_from),
                                       'valid_until', vr.utc_text(v_row.valid_until)));
  END LOOP;
  RETURN v_row;
END $$;

-- As in 0033, holding the merchant: a change of its role waits for the new tenant and tells it too.
CREATE OR REPLACE FUNCTION vr_api.prov_create_tenant(p_kind text, p_name text, p_merchant_party_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v_epoch bigint; v_id uuid;
BEGIN
  v_epoch := vr.lock_epoch();
  IF p_kind = 'MERCHANT' THEN
    PERFORM 1 FROM vr.party p WHERE p.party_id = p_merchant_party_id AND p.kind = 'MERCHANT' FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a merchant tenant needs a merchant party';
    END IF;
  END IF;
  BEGIN
    INSERT INTO vr.tenant (kind, name, merchant_party_id, created_epoch)
    VALUES (p_kind, p_name, p_merchant_party_id, v_epoch) RETURNING tenant_id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'tenant name already exists';
    WHEN check_violation OR not_null_violation OR foreign_key_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'tenant kind and merchant party are inconsistent';
  END;
  RETURN v_id;
END $$;

-- As in 0014, holding the fund holder: a change of its role waits for the new perimeter and tells its tenant, or it came
-- first and the check of the role below sees it.
CREATE OR REPLACE FUNCTION vr_api.prov_create_perimeter(p_tenant_id uuid, p_fund_holder_party_id uuid,
                                                        p_processor_account_ref text, p_asset_id text,
                                                        p_backing_kind text, p_claim_evidence_ref text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  v_id uuid;
  v_constraint text;
  v_disabled constant text := format(
    'a %s is not a funding perimeter in P0: only the merchant''s direct enforceable claim at the processor is; '
    'shared-pool and custody backing need their own accepted profile', p_backing_kind);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vr.tenant t WHERE t.tenant_id = p_tenant_id AND t.kind = 'MERCHANT') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a funding perimeter belongs to a merchant tenant';
  END IF;
  PERFORM 1 FROM vr.party p WHERE p.party_id = p_fund_holder_party_id AND p.kind = 'PROCESSOR' FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'P0 funds are held only by a named licensed processor';
  END IF;
  IF p_processor_account_ref IS NULL OR NOT (p_processor_account_ref COLLATE "C" ~ '^[ -~]{3,200}$')
     OR length(vr.account_key(p_processor_account_ref)) < 3 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE =
      'processor account reference must be 3-200 printable ASCII characters, at least 3 of them letters or digits';
  END IF;
  IF p_backing_kind IS NULL OR p_backing_kind NOT IN ('ENFORCEABLE_CLAIM', 'VIRTUAL_ALLOCATION', 'PHYSICAL_CASH') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE =
      'say what the account reference identifies: ENFORCEABLE_CLAIM, VIRTUAL_ALLOCATION or PHYSICAL_CASH';
  END IF;
  IF p_backing_kind <> 'ENFORCEABLE_CLAIM' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = v_disabled;
  END IF;
  IF p_claim_evidence_ref IS NULL OR length(p_claim_evidence_ref) NOT BETWEEN 3 AND 300 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the evidence for the claim must be 3-300 characters';
  END IF;
  IF (vr.role_in_force(p_fund_holder_party_id, 'FUND_HOLDER', p_asset_id, clock_timestamp())).party_role_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('the fund holder holds no FUND_HOLDER role in force for %s', p_asset_id);
  END IF;
  BEGIN
    INSERT INTO vr.funding_perimeter (tenant_id, fund_holder_party_id, processor_account_ref, asset_id,
                                      backing_kind, claim_evidence_ref)
    VALUES (p_tenant_id, p_fund_holder_party_id, p_processor_account_ref, p_asset_id,
            p_backing_kind, p_claim_evidence_ref)
    RETURNING perimeter_id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409',
        MESSAGE = 'this processor account is already counted by a funding perimeter';
    WHEN check_violation THEN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint = 'funding_perimeter_entry_profile' THEN
        RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = v_disabled;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('the funding perimeter breaks %s', v_constraint);
    WHEN foreign_key_violation OR not_null_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown asset';
  END;
  RETURN v_id;
END $$;

-- ---------------------------------------------------------------------------------------------
-- An api login
-- ---------------------------------------------------------------------------------------------

-- As in 0033, and an api login is announced to its tenant.
CREATE OR REPLACE FUNCTION vr_api.prov_bind_login(p_login name, p_tenant_id uuid, p_purpose text, p_person_id uuid,
                                                  p_scopes text[] DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); b vr.login_binding;
BEGIN
  PERFORM vr.bind_login_checked(p_login, p_tenant_id, p_purpose, p_person_id, p_scopes);
  SELECT * INTO STRICT b FROM vr.login_binding WHERE login_name = p_login;
  IF b.purpose = 'api' THEN
    PERFORM vr.emit(b.tenant_id, 'api_login.bound', 'api_login', b.login_id,
                    jsonb_build_object('login_id', b.login_id, 'scopes', to_jsonb(b.scopes)));
  END IF;
  RETURN jsonb_build_object('login', b.login_name, 'login_id', b.login_id, 'scopes', to_jsonb(b.scopes));
END $$;

-- As in 0033, and a narrowing is announced to the login's tenant.
CREATE OR REPLACE FUNCTION vr_api.prov_narrow_login_scopes(p_login name, p_scopes text[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); b vr.login_binding; v_scopes text[];
BEGIN
  v_scopes := vr.api_scopes(p_scopes);
  SELECT * INTO b FROM vr.login_binding WHERE login_name = p_login FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('login %s is not bound', p_login);
  END IF;
  IF b.purpose <> 'api' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('only an api login has scopes, not a %s login', b.purpose);
  END IF;
  IF v_scopes = b.scopes THEN
    RETURN jsonb_build_object('login', b.login_name, 'login_id', b.login_id, 'scopes', to_jsonb(b.scopes),
                              'replayed', true);
  END IF;
  -- The binding refuses scopes that are not fewer (vr.check_scopes_narrowed).
  UPDATE vr.login_binding SET scopes = v_scopes WHERE login_name = p_login;
  PERFORM vr.emit(b.tenant_id, 'api_login.narrowed', 'api_login', b.login_id,
                  jsonb_build_object('login_id', b.login_id, 'scopes', to_jsonb(v_scopes),
                                     'previous_scopes', to_jsonb(b.scopes)));
  RETURN jsonb_build_object('login', b.login_name, 'login_id', b.login_id, 'scopes', to_jsonb(v_scopes),
                            'previous_scopes', to_jsonb(b.scopes), 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC; the replaced functions keep their grants.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr.role_tenants(uuid, text, text) FROM PUBLIC;
