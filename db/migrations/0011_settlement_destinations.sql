-- 0011 — Settlement destinations. The bank destination a merchant is settled to is allowlisted by
-- two people, and a settlement goes only to the destination in force.
--
-- Source: the approval envelope ("Mandatory independent approval: … new settlement destination";
-- "Changing any sensitive target invalidates approval"); merchant settlement ("requires allowlisted
-- bank ownership … distinct approval and immutable instruction hash"; "New bank/country/currency
-- invalidates previous approval"); BeneficiaryVersion ("changes create a new version"); the threat
-- model ("Settlement instruction tampering": "Allowlisted verified bank … no destination from
-- untrusted callback"); RB04 (verify the "bank destination version"; freeze outbound settlement when
-- tampering is suspected); RT-D02 ("Approval survives destination mutation").
--
-- Before this migration commit_settlement accepted any well-formed digest from its caller.
--
--   * vr.settlement_destination is the allowlist of a servicing book: an append-only history of
--     versions. An APPROVED version holds a destination: the digest of the encrypted bank
--     destination, its country and the ownership evidence. A REVOKED version holds a reason. The
--     latest version is the one in force; settlement needs it to be APPROVED. The book fixes the
--     merchant and the currency.
--   * A finance maker proposes a destination as the book's next version, through the approval
--     envelope of 0005, now shared by three actions. The digest covers the book, the currency, the
--     destination digest, the country, the ownership evidence, the reason, the version it creates,
--     the maker and the expiry.
--   * A different person approves that exact digest before expiry, once. The approval creates the
--     version only while the version the proposal replaces is still the latest: another approval or
--     a revocation since then refuses it, and the destination must be proposed again.
--   * One operations person revokes the destination in force, at once and also while the tenant is
--     paused. Revoking only takes authority away, so it needs no checker; settlement stays stopped
--     until two people approve a new version.
--   * commit_settlement names the destination version it settles to. That version must be the one in
--     force, judged under the book lock, which every change of the allowlist also takes. The
--     obligation records the version and its digest; a foreign key keeps them those of an approved
--     version of the same book.
--
-- Not here: a cooling period before a new destination takes effect, the merchant's own confirmation
-- of a change, and the delivery of change alerts. The outbox records them (approval.proposed,
-- settlement_destination.approved, settlement_destination.revoked); nothing delivers them yet.

-- ---------------------------------------------------------------------------------------------
-- The allowlist
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.settlement_destination (
  destination_id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL,
  book_id                uuid NOT NULL,
  version                integer NOT NULL CHECK (version > 0),
  status                 text NOT NULL CHECK (status IN ('APPROVED', 'REVOKED')),
  merchant_party_id      uuid NOT NULL REFERENCES vr.party,
  asset_id               text NOT NULL REFERENCES vr.asset,
  destination_digest     text CHECK (destination_digest ~ '^[0-9a-f]{64}$'),
  country                text CHECK (country ~ '^[A-Z]{2}$'),
  ownership_evidence_ref text CHECK (length(ownership_evidence_ref) BETWEEN 3 AND 300),
  proposal_id            uuid UNIQUE,
  reason                 text CHECK (length(reason) BETWEEN 3 AND 500),
  -- The checker of an approved version, the revoker of a revoked one.
  recorded_by_login      name NOT NULL,
  recorded_by_person_id  uuid NOT NULL REFERENCES vr.person,
  effective_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (book_id, version),
  UNIQUE (tenant_id, book_id, destination_id, destination_digest),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  CHECK (CASE status
    WHEN 'APPROVED' THEN destination_digest IS NOT NULL AND country IS NOT NULL AND ownership_evidence_ref IS NOT NULL
                         AND proposal_id IS NOT NULL AND reason IS NULL
    ELSE destination_digest IS NULL AND country IS NULL AND ownership_evidence_ref IS NULL AND proposal_id IS NULL
         AND reason IS NOT NULL
  END)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.settlement_destination FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.settlement_destination FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The calling tenant reads its own allowlists; only the commands below write them.
ALTER TABLE vr.settlement_destination ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.settlement_destination FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));

-- ---------------------------------------------------------------------------------------------
-- The approval envelope of 0005, shared by three actions. Each action has exactly its own fields:
-- a destination proposal names its book, but no journal and no amount.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check
    CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION', 'SETTLEMENT_DESTINATION')),
  DROP CONSTRAINT approval_proposal_shape,
  ALTER COLUMN target_journal_id DROP NOT NULL,
  ALTER COLUMN amount DROP NOT NULL,
  ADD COLUMN destination_digest text CHECK (destination_digest ~ '^[0-9a-f]{64}$'),
  ADD COLUMN destination_country text CHECK (destination_country ~ '^[A-Z]{2}$'),
  ADD COLUMN destination_version integer CHECK (destination_version > 0),
  ADD CONSTRAINT approval_proposal_book FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  ADD CONSTRAINT approval_proposal_shape CHECK (CASE action
    WHEN 'INVOICE_REVERSAL' THEN invoice_id IS NOT NULL AND target_journal_id IS NOT NULL AND amount IS NOT NULL
         AND corrected_amount IS NULL AND evidence_observation_id IS NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
    WHEN 'PREFUND_CORRECTION' THEN invoice_id IS NULL AND target_journal_id IS NOT NULL AND amount IS NOT NULL
         AND corrected_amount IS NOT NULL AND evidence_observation_id IS NOT NULL
         AND corrected_amount > 0 AND corrected_amount <> amount
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
    ELSE invoice_id IS NULL AND target_journal_id IS NULL AND amount IS NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NULL
         AND destination_digest IS NOT NULL AND destination_country IS NOT NULL AND destination_version IS NOT NULL
  END);

-- A consumed approval produced a journal (reversal, correction) or a destination version.
ALTER TABLE vr.approval_consumption
  ALTER COLUMN result_journal_id DROP NOT NULL,
  ADD COLUMN result_destination_id uuid UNIQUE REFERENCES vr.settlement_destination,
  ADD CONSTRAINT approval_consumption_result CHECK (num_nonnulls(result_journal_id, result_destination_id) = 1);

-- ---------------------------------------------------------------------------------------------
-- An obligation records the destination version it settles to. NOT NULL: nothing has been settled
-- outside tests, and a database holding obligations from before this migration refuses it rather
-- than leave them unbound.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.obligation
  ADD COLUMN settlement_destination_id uuid NOT NULL,
  ADD CONSTRAINT obligation_destination
    FOREIGN KEY (tenant_id, book_id, settlement_destination_id, bank_destination_ref)
    REFERENCES vr.settlement_destination (tenant_id, book_id, destination_id, destination_digest);

-- ---------------------------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------------------------

-- A servicing book of the caller's tenant, locked FOR UPDATE: the lock that settlement and every
-- change of the book's allowlist take.
CREATE FUNCTION vr.lock_servicing_book(p_tenant uuid, p_book uuid) RETURNS vr.book
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_book vr.book;
BEGIN
  SELECT * INTO v_book FROM vr.book WHERE book_id = p_book AND tenant_id = p_tenant FOR UPDATE;
  IF NOT FOUND OR v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a servicing book in the caller''s scope';
  END IF;
  RETURN v_book;
END $$;

-- The latest version of a book's allowlist, or NULL. It is in force if it is APPROVED.
CREATE FUNCTION vr.latest_settlement_destination(p_book uuid) RETURNS vr.settlement_destination
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT * FROM vr.settlement_destination WHERE book_id = p_book ORDER BY version DESC LIMIT 1 $$;

-- Canonical digest of the exact destination, as vr.reversal_digest is for an invoice reversal.
CREATE FUNCTION vr.destination_approval_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'asset_id', p.asset_id, 'destination_digest', p.destination_digest, 'destination_country', p.destination_country,
    'destination_version', p.destination_version, 'evidence_ref', p.evidence_ref, 'reason', p.reason,
    'maker_person_id', p.maker_person_id,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- ---------------------------------------------------------------------------------------------
-- Commands (finance)
-- ---------------------------------------------------------------------------------------------

-- Maker: propose a bank destination as the book's next version. Raw destinations never reach the
-- kernel: the digest stands for the encrypted destination held elsewhere.
CREATE FUNCTION vr_api.propose_settlement_destination(p_book_id uuid, p_destination_digest text, p_country text,
                                                      p_ownership_evidence_ref text, p_reason text,
                                                      p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_book vr.book; v_latest vr.settlement_destination; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  IF p_destination_digest IS NULL OR p_destination_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'destination must be a sha256 digest; raw destinations are never stored in the kernel';
  END IF;
  IF p_country IS NULL OR p_country !~ '^[A-Z]{2}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'country must be a two-letter country code';
  END IF;
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_book.book_id;
  p.action := 'SETTLEMENT_DESTINATION';
  p.asset_id := v_book.asset_id;
  p.destination_digest := p_destination_digest;
  p.destination_country := p_country;
  p.destination_version := coalesce(v_latest.version, 0) + 1;
  p.reason := p_reason;
  p.evidence_ref := p_ownership_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.destination_approval_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a destination needs ownership evidence of 3-300 characters and a reason of 3-500 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id,
                                     'destination_version', p.destination_version));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'destination_version', p.destination_version,
                            'replaces_version', v_latest.version);
END $$;

-- Checker: a different person approves the exact digest before expiry, once. The version is created
-- only while the version the proposal replaces is still the latest.
CREATE FUNCTION vr_api.approve_settlement_destination(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_book vr.book; v_latest vr.settlement_destination; d vr.settlement_destination;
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

  INSERT INTO vr.settlement_destination (tenant_id, book_id, version, status, merchant_party_id, asset_id,
                                         destination_digest, country, ownership_evidence_ref, proposal_id,
                                         recorded_by_login, recorded_by_person_id)
  VALUES (c.tenant_id, v_book.book_id, p.destination_version, 'APPROVED', v_book.merchant_party_id, v_book.asset_id,
          p.destination_digest, p.destination_country, p.evidence_ref, p.proposal_id, session_user, c.person_id)
  RETURNING * INTO d;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_destination_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, d.destination_id);
  PERFORM vr.emit(c.tenant_id, 'settlement_destination.approved', 'book', v_book.book_id,
                  jsonb_build_object('book_id', v_book.book_id, 'destination_id', d.destination_id,
                                     'version', d.version, 'proposal_id', p.proposal_id));
  RETURN jsonb_build_object('destination_id', d.destination_id, 'version', d.version, 'book_id', v_book.book_id);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Commands (operations)
-- ---------------------------------------------------------------------------------------------

-- Revokes the destination in force from now on, as a new version. Revoking a revoked destination
-- changes nothing.
CREATE FUNCTION vr_api.revoke_settlement_destination(p_book_id uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_book vr.book; v_latest vr.settlement_destination; d vr.settlement_destination;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'reason must be 3-500 characters';
  END IF;
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF v_latest.destination_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book has no settlement destination to revoke';
  END IF;
  IF v_latest.status = 'REVOKED' THEN
    RETURN jsonb_build_object('destination_id', v_latest.destination_id, 'version', v_latest.version, 'changed', false);
  END IF;
  INSERT INTO vr.settlement_destination (tenant_id, book_id, version, status, merchant_party_id, asset_id, reason,
                                         recorded_by_login, recorded_by_person_id)
  VALUES (c.tenant_id, v_book.book_id, v_latest.version + 1, 'REVOKED', v_book.merchant_party_id, v_book.asset_id,
          p_reason, session_user, c.person_id)
  RETURNING * INTO d;
  PERFORM vr.emit(c.tenant_id, 'settlement_destination.revoked', 'book', v_book.book_id,
                  jsonb_build_object('book_id', v_book.book_id, 'destination_id', d.destination_id,
                                     'version', d.version, 'revoked_version', v_latest.version));
  RETURN jsonb_build_object('destination_id', d.destination_id, 'version', d.version, 'changed', true);
END $$;

-- J13 (as in 0004): the processor has committed a settlement to the merchant's bank destination. The
-- caller names the destination version; it must be the one in force. The obligation stays open until
-- bank evidence discharges it.
DROP FUNCTION vr_api.commit_settlement(text, uuid, text, text);

CREATE FUNCTION vr_api.commit_settlement(p_idem_key text, p_book_id uuid, p_amount text, p_destination_id uuid)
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
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each command belongs to exactly
-- one purpose group. The new commit_settlement replaces the dropped one, so it is granted here.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.settlement_destination FROM PUBLIC;
GRANT SELECT ON vr.settlement_destination TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                             vr_rt_operations, vr_rt_finance;
REVOKE EXECUTE ON FUNCTION vr.lock_servicing_book(uuid, uuid),
                           vr.latest_settlement_destination(uuid),
                           vr.destination_approval_digest(vr.approval_proposal),
                           vr_api.propose_settlement_destination(uuid, text, text, text, text, integer),
                           vr_api.approve_settlement_destination(uuid, text),
                           vr_api.revoke_settlement_destination(uuid, text),
                           vr_api.commit_settlement(text, uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.propose_settlement_destination(uuid, text, text, text, text, integer),
                          vr_api.approve_settlement_destination(uuid, text)
  TO vr_rt_finance;
GRANT EXECUTE ON FUNCTION vr_api.revoke_settlement_destination(uuid, text),
                          vr_api.commit_settlement(text, uuid, text, uuid)
  TO vr_rt_operations;
