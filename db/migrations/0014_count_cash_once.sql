-- 0014 — Count cash once. A funding perimeter says what its external account reference identifies,
-- only a merchant's direct enforceable claim at the processor is a perimeter in P0, and no second
-- perimeter can count the same external account, however its reference is written.
--
-- Source: "Durable financial contracts and controlled evolution" §2, "Count cash once; limit
-- entitlements and shared backing together": "A provider account reference must specify whether it
-- identifies physical cash, a legally enforceable claim or a virtual allocation. A mirrored
-- memorandum book does not create another external cash asset." System architecture §3: "Single-book
-- proof serialization remains the selected entry subset; custody/shared-pool access requires its
-- own accepted profile." RFI02 (funds) accepts an "Enforceable direct merchant claim and isolated
-- funds perimeter".
--
-- Before this migration a perimeter kept a free-text processor account reference, unique only as
-- written: "wallet-7" and "WALLET 7" could be two perimeters, so two servicing books could each count
-- the same processor balance. Nothing said whether the reference named a claim, a virtual allocation
-- of a pooled account, or cash.
--
--   * Backing kind. A perimeter records backing_kind: ENFORCEABLE_CLAIM (the merchant's direct claim
--     at the processor), VIRTUAL_ALLOCATION (a share of a pooled account) or PHYSICAL_CASH (the cash
--     itself), and the evidence for it (claim_evidence_ref, for example the answer to RFI02 that
--     names the legal holder, creditor and debtor). Only ENFORCEABLE_CLAIM is accepted. The other two
--     belong to the shared-pool and custody profiles, which stay disabled; a table constraint keeps
--     them out as well as the command.
--   * One external account, one perimeter. The account key is the reference's letters and digits in
--     upper case. It is unique per fund holder and asset, across all tenants. The reference must be
--     printable ASCII with at least three letters or digits. Two references that differ only in case
--     or separators are taken to be one account: refusing a second account by mistake is safe,
--     counting one account twice is not.
--   * Perimeters that already exist were provisioned under the entry profile, the only one P0
--     supports. They are recorded as ENFORCEABLE_CLAIM with the evidence 'P0 entry profile,
--     provisioned before 0014'. If two of them share an account key, this migration fails: that is
--     a double count to resolve by hand, not to carry forward. So does a reference outside
--     printable ASCII.
--
-- What already held, unchanged: one servicing book per perimeter (book.perimeter_id UNIQUE), so a
-- mirrored book cannot count a perimeter again; and a reservation debits the merchant's available
-- entitlement (M200) and credits the available processor claim (P100) in one journal, both with a
-- nonnegative floor, so it is limited by the entitlement and by the accessible backing together.
--
-- Not here: pools shared by several merchants and the custody book (disabled future profiles; an
-- abstract model of the pooled rule is in tests/unit/pool-model.test.ts); checking the claim evidence
-- itself; observation watermarks for provider balance snapshots, which P0 does not ingest.

-- The key two references share when they name the same account: letters and digits, upper case.
CREATE FUNCTION vr.account_key(p_ref text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $$ SELECT upper(regexp_replace(p_ref COLLATE "C", '[^A-Za-z0-9]', '', 'g')) $$;

ALTER TABLE vr.funding_perimeter
  ADD COLUMN backing_kind text NOT NULL DEFAULT 'ENFORCEABLE_CLAIM'
    CONSTRAINT funding_perimeter_backing_kind
    CHECK (backing_kind IN ('ENFORCEABLE_CLAIM', 'VIRTUAL_ALLOCATION', 'PHYSICAL_CASH')),
  ADD COLUMN claim_evidence_ref text NOT NULL DEFAULT 'P0 entry profile, provisioned before 0014'
    CONSTRAINT funding_perimeter_claim_evidence CHECK (length(claim_evidence_ref) BETWEEN 3 AND 300),
  ADD COLUMN account_key text GENERATED ALWAYS AS (vr.account_key(processor_account_ref)) STORED;

ALTER TABLE vr.funding_perimeter
  ALTER COLUMN backing_kind DROP DEFAULT,
  ALTER COLUMN claim_evidence_ref DROP DEFAULT,
  -- Shared-pool and custody backing are future profiles, disabled in P0.
  ADD CONSTRAINT funding_perimeter_entry_profile CHECK (backing_kind = 'ENFORCEABLE_CLAIM'),
  ADD CONSTRAINT funding_perimeter_account_ref
    CHECK (processor_account_ref COLLATE "C" ~ '^[ -~]{3,200}$' AND length(account_key) >= 3),
  ADD CONSTRAINT funding_perimeter_count_once UNIQUE (fund_holder_party_id, asset_id, account_key);

COMMENT ON COLUMN vr.funding_perimeter.backing_kind IS
  'What the processor account reference identifies. P0 accepts only ENFORCEABLE_CLAIM: the merchant''s direct claim at the processor.';
COMMENT ON COLUMN vr.funding_perimeter.account_key IS
  'The reference''s letters and digits in upper case; one external account is one perimeter per fund holder and asset.';

-- ---------------------------------------------------------------------------------------------
-- Provisioning names the backing kind and its evidence (the body as in 0009, plus the new checks)
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr_api.prov_create_perimeter(uuid, uuid, text, text);

CREATE FUNCTION vr_api.prov_create_perimeter(p_tenant_id uuid, p_fund_holder_party_id uuid,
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
  IF NOT EXISTS (SELECT 1 FROM vr.party p WHERE p.party_id = p_fund_holder_party_id AND p.kind = 'PROCESSOR') THEN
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
-- Grants: as in 0007, nothing new is executable by PUBLIC, and the command belongs to the
-- provisioning group only. vr.funding_perimeter is read whole by every runtime group; the new
-- columns name no login or person (0012).
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr.account_key(text),
                           vr_api.prov_create_perimeter(uuid, uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.prov_create_perimeter(uuid, uuid, text, text, text, text) TO vr_rt_provisioning;
