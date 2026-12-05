-- 0015 — Destination cooling. A settlement destination that replaces another takes effect only after
-- the book's cooling period, counted from its approval. While it cools nothing settles, so a change
-- made with stolen sessions is announced before any money can follow it, and one operations person
-- can revoke it within that window.
--
-- Source: the threat model, "Merchant account takeover; stolen session changes payout recipient",
-- with the controls "immutable beneficiary version, allowlist/cooling policy and limits; change
-- alerts" and the test "session theft + changed destination test". 0011 left out "a cooling period
-- before a new destination takes effect".
--
-- Before this migration a destination approved by two people was in force at once. Someone holding
-- two finance sessions, or one session and a deceived checker, could settle to their own account
-- within a minute of the change, before anyone saw it.
--
--   * The cooling period belongs to the book: vr.book.destination_cooling_seconds, fixed when the
--     book is created (1 second to 30 days; 24 hours unless provisioning names another). The book's
--     guard keeps it immutable, so no later command can shorten it.
--   * A version records the cooling it waits (cooling_seconds) when it is approved: the book's period
--     for a version that replaces another, none for the book's first destination. It takes effect
--     at its approval (effective_at) plus that period. A first destination changes nothing: there is
--     no earlier destination to divert from, and two people approve it on the ownership evidence as
--     before. Every later version cools, also one approved after a revocation and one that names a
--     destination the book used before.
--   * A table constraint refuses an approved replacement that waits no cooling. It is NOT VALID:
--     versions approved before this migration keep the cooling they had (none), and every version
--     approved from now on is checked.
--   * commit_settlement refuses (VR423, as for no destination in force) while the latest version
--     cools, whichever version it names. A change stops settlement until it takes effect: the
--     version it replaces is superseded at once, as in 0011, and settlement does not continue to it.
--   * The change alert: the approval's outbox event (settlement_destination.approved) says which
--     version it replaces, the cooling period and when the new version takes effect. The merchant's
--     API logins read the cooling period of each version.
--
-- What already held, unchanged: two different people approve each version (0011); one operations
-- person revokes the destination in force at once, also while paused, and settlement then stops
-- until two people approve another version, which now cools too.
--
-- Not here: delivering the alert (nothing delivers outbox events in P0); the merchant's own
-- confirmation of, or objection to, a change; limits on the first settlements to a new destination;
-- step-up and phishing-resistant authentication; revoking stolen sessions, which is the identity
-- provider's.

-- ---------------------------------------------------------------------------------------------
-- The book's cooling period and the cooling each version waits
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.book
  ADD COLUMN destination_cooling_seconds integer NOT NULL DEFAULT 86400
    CONSTRAINT book_destination_cooling CHECK (destination_cooling_seconds BETWEEN 1 AND 2592000);
COMMENT ON COLUMN vr.book.destination_cooling_seconds IS
  'How long a settlement destination that replaces another waits after its approval before it takes effect. Fixed when the book is created; only servicing books have settlement destinations.';

ALTER TABLE vr.settlement_destination
  ADD COLUMN cooling_seconds integer NOT NULL DEFAULT 0
    CONSTRAINT settlement_destination_cooling
    CHECK (cooling_seconds BETWEEN 0 AND 2592000 AND (status = 'APPROVED' OR cooling_seconds = 0));
-- An approved replacement always cools; checked for every version approved from now on.
ALTER TABLE vr.settlement_destination
  ADD CONSTRAINT settlement_destination_cools CHECK (status = 'REVOKED' OR version = 1 OR cooling_seconds > 0) NOT VALID;
COMMENT ON COLUMN vr.settlement_destination.cooling_seconds IS
  'The cooling an approved version waits after effective_at before it takes effect: the book''s period for a replacement, 0 for the book''s first destination and for revocations.';

-- When a version takes effect: its approval plus the cooling it waits.
CREATE FUNCTION vr.destination_usable_from(d vr.settlement_destination) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT d.effective_at + make_interval(secs => d.cooling_seconds) $$;

-- ---------------------------------------------------------------------------------------------
-- Provisioning names the cooling period when it creates a servicing book (the body as in 0009,
-- plus the period)
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr_api.prov_create_servicing_book(uuid, uuid, uuid);

CREATE FUNCTION vr_api.prov_create_servicing_book(p_tenant_id uuid, p_recording_entity_id uuid, p_perimeter_id uuid,
                                                  p_destination_cooling_seconds integer DEFAULT 86400)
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
  IF p_destination_cooling_seconds IS NULL OR p_destination_cooling_seconds NOT BETWEEN 1 AND 2592000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'the cooling period of a settlement destination change must be 1 second to 30 days';
  END IF;
  IF (vr.role_in_force(t.merchant_party_id, 'MERCHANT', f.asset_id, clock_timestamp())).party_role_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('the merchant holds no MERCHANT role in force for %s', f.asset_id);
  END IF;
  BEGIN
    INSERT INTO vr.book (tenant_id, book_class, recording_entity_id, merchant_party_id, perimeter_id, asset_id,
                         destination_cooling_seconds)
    VALUES (p_tenant_id, 'SERVICING', p_recording_entity_id, t.merchant_party_id, f.perimeter_id, f.asset_id,
            p_destination_cooling_seconds)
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
-- The approval records the cooling of the version it creates and announces when it takes effect
-- (the body as in 0011, plus the cooling)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr_api.approve_settlement_destination(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_book vr.book; v_latest vr.settlement_destination; d vr.settlement_destination;
  v_cooling integer;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'SETTLEMENT_DESTINATION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a settlement destination', p.action);
  END IF;
  v_book := vr.lock_servicing_book(c.tenant_id, p.book_id);
  PERFORM 1 FROM vr.approval_proposal WHERE proposal_id = p_proposal_id FOR UPDATE;

  IF EXISTS (SELECT 1 FROM vr.approval_consumption a WHERE a.proposal_id = p_proposal_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this approval was already consumed';
  END IF;
  IF c.person_id = p.maker_person_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
  END IF;
  IF now() >= p.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR410', MESSAGE = 'the approval has expired';
  END IF;
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.destination_approval_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  -- The allowlist as it is now: an approval or a revocation since the proposal refuses it.
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF coalesce(v_latest.version, 0) <> p.destination_version - 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the settlement destination changed after the proposal; propose again';
  END IF;
  -- A version that replaces another waits the book's cooling period from this approval; the book's
  -- first destination replaces nothing.
  v_cooling := CASE WHEN p.destination_version = 1 THEN 0 ELSE v_book.destination_cooling_seconds END;

  INSERT INTO vr.settlement_destination (tenant_id, book_id, version, status, merchant_party_id, asset_id,
                                         destination_digest, country, ownership_evidence_ref, proposal_id,
                                         recorded_by_login, recorded_by_person_id, cooling_seconds, effective_at)
  VALUES (c.tenant_id, v_book.book_id, p.destination_version, 'APPROVED', v_book.merchant_party_id, v_book.asset_id,
          p.destination_digest, p.destination_country, p.evidence_ref, p.proposal_id,
          session_user, c.person_id, v_cooling, clock_timestamp())
  RETURNING * INTO d;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_destination_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, d.destination_id);
  -- The change alert: what changed, what it replaces and when it takes effect.
  PERFORM vr.emit(c.tenant_id, 'settlement_destination.approved', 'book', v_book.book_id,
                  jsonb_build_object('book_id', v_book.book_id, 'destination_id', d.destination_id,
                                     'version', d.version, 'proposal_id', p.proposal_id,
                                     'replaces_version', v_latest.version, 'cooling_seconds', d.cooling_seconds,
                                     'usable_from', vr.destination_usable_from(d)));
  RETURN jsonb_build_object('destination_id', d.destination_id, 'version', d.version, 'book_id', v_book.book_id,
                            'cooling_seconds', d.cooling_seconds, 'usable_from', vr.destination_usable_from(d));
END $$;

-- ---------------------------------------------------------------------------------------------
-- Settlement waits while the latest version cools (the body as in 0011, plus the cooling)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr_api.commit_settlement(p_idem_key text, p_book_id uuid, p_amount text, p_destination_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_hash text := vr.digest(jsonb_build_object('op', 'commit_settlement', 'book_id', p_book_id, 'amount', p_amount,
                                              'destination_id', p_destination_id));
  v_amount numeric; v_tenant vr.tenant; v_book vr.book; v_replay jsonb; v_debtor uuid;
  v_latest vr.settlement_destination; d vr.settlement_destination;
  v_obligation uuid := gen_random_uuid(); v_journal uuid; v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  IF p_destination_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a settlement names the destination version it settles to';
  END IF;
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  v_replay := vr.idem_lookup(c.tenant_id, 'commit_settlement', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  -- The destination in force, under the book lock that every change of the allowlist takes.
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF v_latest.status IS DISTINCT FROM 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'the book has no approved settlement destination in force';
  END IF;
  -- A change takes effect after its cooling period. Until then nothing settles: not to the new
  -- version, and not to the version it replaced.
  IF now() < vr.destination_usable_from(v_latest) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'settlement destination version %s is cooling until %s; nothing settles before it takes effect', v_latest.version,
      to_char(vr.destination_usable_from(v_latest) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  END IF;
  SELECT * INTO d FROM vr.settlement_destination
   WHERE destination_id = p_destination_id AND book_id = v_book.book_id AND status = 'APPROVED';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'not an approved settlement destination of this book';
  END IF;
  IF d.version <> v_latest.version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('destination version %s was superseded by version %s; review it before settling',
                       d.version, v_latest.version);
  END IF;
  SELECT f.fund_holder_party_id INTO STRICT v_debtor FROM vr.funding_perimeter f WHERE f.perimeter_id = v_book.perimeter_id;

  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J13', 'settlement:' || v_obligation,
    ARRAY['P140', 'M200', 'P100', 'M240'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_amount, v_amount, v_amount, v_amount], p_reference => v_obligation);
  INSERT INTO vr.obligation (obligation_id, tenant_id, book_id, kind, creditor_party_id, debtor_party_id, asset_id,
                             amount, bank_destination_ref, settlement_destination_id, source_journal_id)
  VALUES (v_obligation, c.tenant_id, v_book.book_id, 'MERCHANT_SETTLEMENT', v_book.merchant_party_id, v_debtor,
          v_book.asset_id, v_amount, d.destination_digest, d.destination_id, v_journal);
  v_result := jsonb_build_object('obligation_id', v_obligation, 'journal_id', v_journal, 'state', 'OPEN',
                                 'destination_id', d.destination_id, 'destination_version', d.version);
  PERFORM vr.idem_store(c.tenant_id, 'commit_settlement', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'settlement.committed', 'obligation', v_obligation,
                  jsonb_build_object('obligation_id', v_obligation, 'amount', v_amount::text,
                                     'destination_id', d.destination_id, 'destination_version', d.version));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and the new provisioning command belongs
-- to the provisioning group only. The replaced commands keep their grants. The merchant-facing group
-- reads the new column of the allowlist (0012 narrowed it to named columns); it names no login or
-- person. Every other runtime group reads vr.settlement_destination and vr.book whole.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr.destination_usable_from(vr.settlement_destination),
                           vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer) TO vr_rt_provisioning;
GRANT SELECT (cooling_seconds) ON vr.settlement_destination TO vr_rt_api;
