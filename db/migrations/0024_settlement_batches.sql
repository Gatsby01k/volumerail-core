-- 0024 — Settlement batches. A merchant settlement is a batch of lines: a finance maker proposes it, a
-- different person approves its exact digest, and operations commits exactly the approved batch. Nothing
-- settles otherwise.
--
-- Source: settlement, "Merchant settlement requires allowlisted bank ownership, contract/version,
-- collected eligible amount, reserves/holds, no double use of payout funding, distinct approval and
-- immutable instruction hash. Batch totals are independently recomputed; one partial line cannot mark the
-- whole batch complete."; the merchant settlement workflow, "New bank/country/currency invalidates previous
-- approval; immutable batch digest" and "Partial receipt shows remaining amount; no batch-wide success on
-- one receipt; overdue residual value"; the threat model, "Settlement instruction tampering", with
-- "Allowlisted verified bank; batch digest; distinct reviewer; no destination from untrusted callback" and
-- the "altered batch after approval test"; the roles, "Authorization rechecks current restrictions at
-- consumption, not only when a proposal was created."
--
-- Before this migration one operations login committed a settlement of any amount to the destination in
-- force, alone (0004, 0011, 0015). The allowlist kept the money on the merchant's own account, but no
-- second person saw the amount before it moved, and nothing bound what was committed to what was reviewed.
--
--   * A settlement batch is a list of 1-100 lines, each a positive amount, to the destination version in
--     force of a servicing book, once it has cooled, with a due date. A finance maker proposes it through
--     the approval envelope of 0005, now shared by seven actions. The kernel computes the total from the
--     lines; the maker gives none. The digest covers the book, the currency, the destination version, its
--     digest and country, the lines, the total, the due date, the reason, the evidence, the maker and the
--     expiry.
--   * A different person approves that exact digest before expiry, once (VR428, VR409, VR410), while the
--     destination it names is still the one in force. The approval creates the batch, APPROVED.
--   * Operations commits an approved batch by its digest, before the approval expires and once. The digest
--     must be the approved one: an altered batch is refused (VR409). At commit the kernel rechecks what an
--     approval cannot fix: the tenant and the book are open, the destination version is still the one in
--     force and has cooled (VR412, VR423), and the merchant's available funds cover every line (VR402, by
--     the floors as before). It posts one J13 per line and opens one obligation per line, which records its
--     batch and line.
--   * The batch follows its lines. A trigger moves its discharged total with every discharge of a line:
--     PARTIAL while any part of any line is unpaid, RECEIVED only when the discharged total reaches the
--     total, which only every line discharged in full can reach. A table constraint ties the state to the
--     totals. A check deferred to the end of each transaction recomputes the batch from its obligations:
--     the lines committed are exactly the approved lines, in order, and its discharged total is theirs.
--   * The merchant's API login reads its batches: the total, what was received, and the due date, so an
--     overdue remainder shows. The outbox announces the approval, the commit and the full receipt.
--
-- What already held, unchanged: the allowlist and its two-person approval (0011), the cooling of a
-- replacement destination (0015), the floors that keep a settlement within the merchant's available
-- funds, and a bank receipt as one allocation budget across obligations (0004).
--
-- Not here: netting, which the foundation disables unless approved; a batch across books or currencies;
-- the processor's or the bank's account of the transfer (in transit, unknown, failed) beyond the receipts
-- that discharge it; the contract version of the settlement terms; a step-up when a batch is approved.

-- ---------------------------------------------------------------------------------------------
-- The lines of a batch
-- ---------------------------------------------------------------------------------------------

-- The total of a batch's lines, or NULL unless they are 1-100 positive whole amounts in a list.
CREATE FUNCTION vr.settlement_lines_total(p_lines numeric[]) RETURNS numeric
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN array_ndims(p_lines) = 1 AND array_lower(p_lines, 1) = 1 AND cardinality(p_lines) BETWEEN 1 AND 100
                   AND NOT EXISTS (SELECT 1 FROM unnest(p_lines) x WHERE x IS NULL OR x <= 0 OR x <> trunc(x))
              THEN (SELECT sum(x) FROM unnest(p_lines) x) END
$$;

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by seven actions. A batch names an approved destination version of
-- its book, its lines and its due date; its amount is the total of its lines.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE',
                                                                  'PAYOUT_LIMITS', 'SETTLEMENT_BATCH')),
  DROP CONSTRAINT approval_proposal_shape,
  ADD COLUMN settlement_destination_id uuid,
  ADD COLUMN settlement_lines numeric(38,0)[],
  ADD COLUMN settlement_due_at timestamptz,
  ADD CONSTRAINT approval_proposal_shape CHECK (CASE action
    WHEN 'INVOICE_REVERSAL' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NOT NULL AND target_journal_id IS NOT NULL AND amount IS NOT NULL
         AND corrected_amount IS NULL AND evidence_observation_id IS NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    WHEN 'PREFUND_CORRECTION' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NOT NULL AND amount IS NOT NULL
         AND corrected_amount IS NOT NULL AND evidence_observation_id IS NOT NULL
         AND corrected_amount > 0 AND corrected_amount <> amount
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    WHEN 'SETTLEMENT_DESTINATION' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NULL AND amount IS NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NULL
         AND destination_digest IS NOT NULL AND destination_country IS NOT NULL AND destination_version IS NOT NULL
         AND control_version IS NULL AND exposure IS NULL
    WHEN 'TENANT_RESUME' THEN book_id IS NULL AND asset_id IS NULL
         AND invoice_id IS NULL AND target_journal_id IS NULL AND amount IS NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NOT NULL AND exposure IS NOT NULL
    WHEN 'BOOK_UNFREEZE' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NULL AND amount IS NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NOT NULL
    WHEN 'PAYOUT_LIMITS' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NULL AND amount IS NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    WHEN 'SETTLEMENT_BATCH' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NULL AND amount IS NOT NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NULL
         AND destination_digest IS NOT NULL AND destination_country IS NOT NULL AND destination_version IS NOT NULL
         AND control_version IS NULL AND exposure IS NULL
    ELSE false
  END),
  -- The total is the kernel's, recomputed from the lines; a CHECK passes on NULL, so a malformed list fails.
  ADD CONSTRAINT approval_proposal_settlement_batch CHECK (CASE WHEN action = 'SETTLEMENT_BATCH'
    THEN num_nonnulls(settlement_destination_id, settlement_lines, settlement_due_at) = 3
         AND coalesce(amount = vr.settlement_lines_total(settlement_lines), false)
    ELSE num_nonnulls(settlement_destination_id, settlement_lines, settlement_due_at) = 0
  END),
  -- A batch names an approved destination version of its own book, with that version's digest.
  ADD CONSTRAINT approval_proposal_settlement_destination
    FOREIGN KEY (tenant_id, book_id, settlement_destination_id, destination_digest)
    REFERENCES vr.settlement_destination (tenant_id, book_id, destination_id, destination_digest),
  -- What a batch must repeat of its approved proposal (below).
  ADD CONSTRAINT approval_proposal_settlement_batch_key
    UNIQUE (tenant_id, proposal_id, book_id, amount, settlement_destination_id, settlement_due_at, payload_digest,
            expires_at);

-- Canonical digest of the exact batch, as vr.destination_approval_digest is for a destination (0011).
CREATE FUNCTION vr.settlement_batch_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'asset_id', p.asset_id, 'destination_id', p.settlement_destination_id, 'destination_digest', p.destination_digest,
    'destination_country', p.destination_country, 'destination_version', p.destination_version,
    'lines', (SELECT jsonb_agg(u.x::text ORDER BY u.n) FROM unnest(p.settlement_lines) WITH ORDINALITY AS u (x, n)),
    'total', p.amount::text,
    'due_at_ms', (extract(epoch FROM p.settlement_due_at) * 1000)::bigint::text,
    'reason', p.reason, 'evidence_ref', p.evidence_ref, 'maker_person_id', p.maker_person_id,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- ---------------------------------------------------------------------------------------------
-- The batch: created by its approval, committed once, and following the discharges of its lines
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.settlement_batch (
  batch_id                  uuid PRIMARY KEY,  -- the approved proposal
  tenant_id                 uuid NOT NULL,
  book_id                   uuid NOT NULL,
  settlement_destination_id uuid NOT NULL,
  total                     numeric(38,0) NOT NULL CHECK (total > 0),
  discharged_total          numeric(38,0) NOT NULL DEFAULT 0,
  due_at                    timestamptz NOT NULL,
  payload_digest            text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  -- The approval's expiry: the batch is committed before it or never.
  expires_at                timestamptz NOT NULL,
  state                     text NOT NULL DEFAULT 'APPROVED'
                              CHECK (state IN ('APPROVED', 'COMMITTED', 'PARTIAL', 'RECEIVED')),
  approved_at               timestamptz NOT NULL DEFAULT clock_timestamp(),
  committed_at              timestamptz,
  updated_at                timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, book_id, batch_id, settlement_destination_id),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  -- Book, total, destination, due date, digest and expiry are those of the approved proposal.
  CONSTRAINT settlement_batch_approved
    FOREIGN KEY (tenant_id, batch_id, book_id, total, settlement_destination_id, due_at, payload_digest, expires_at)
    REFERENCES vr.approval_proposal (tenant_id, proposal_id, book_id, amount, settlement_destination_id,
                                     settlement_due_at, payload_digest, expires_at),
  -- The state follows the totals: received only when the discharges reach the total.
  CONSTRAINT settlement_batch_state CHECK (CASE state
    WHEN 'APPROVED' THEN committed_at IS NULL AND discharged_total = 0
    WHEN 'COMMITTED' THEN committed_at IS NOT NULL AND discharged_total = 0
    WHEN 'PARTIAL' THEN committed_at IS NOT NULL AND discharged_total > 0 AND discharged_total < total
    ELSE committed_at IS NOT NULL AND discharged_total = total
  END)
);
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.settlement_batch FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('settlement_batch:state', 'discharged_total', 'once:committed_at', 'updated_at');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.settlement_batch FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

INSERT INTO vr.state_transition VALUES
  ('settlement_batch', 'APPROVED', 'COMMITTED'),
  ('settlement_batch', 'COMMITTED', 'PARTIAL'),
  ('settlement_batch', 'COMMITTED', 'RECEIVED'),
  ('settlement_batch', 'PARTIAL', 'RECEIVED');

-- The calling tenant reads its own batches; only the commands below write them. An api login reads them
-- with the read scope (0022).
ALTER TABLE vr.settlement_batch ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.settlement_batch FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.settlement_batch AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));

-- A consumed approval produced a journal, a destination version, a control change, a change of payout
-- limits or a settlement batch.
ALTER TABLE vr.approval_consumption
  ADD COLUMN result_batch_id uuid UNIQUE REFERENCES vr.settlement_batch,
  DROP CONSTRAINT approval_consumption_result,
  ADD CONSTRAINT approval_consumption_result
    CHECK (num_nonnulls(result_journal_id, result_destination_id, result_control_change_id, result_limit_change_id,
                        result_batch_id) = 1);

-- ---------------------------------------------------------------------------------------------
-- An obligation is a line of a batch. NOT NULL, as in 0011: nothing has been settled outside tests, and a
-- database holding obligations from before this migration refuses it rather than leave them outside a
-- batch.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.obligation
  ADD COLUMN settlement_batch_id uuid NOT NULL,
  ADD COLUMN batch_line integer NOT NULL CHECK (batch_line BETWEEN 1 AND 100),
  ADD CONSTRAINT obligation_batch
    FOREIGN KEY (tenant_id, book_id, settlement_batch_id, settlement_destination_id)
    REFERENCES vr.settlement_batch (tenant_id, book_id, batch_id, settlement_destination_id),
  ADD CONSTRAINT obligation_batch_line UNIQUE (settlement_batch_id, batch_line);

-- A discharge of a line moves its batch: PARTIAL while any part of any line is unpaid, RECEIVED when the
-- discharged total reaches the total, which only every line discharged in full can reach.
CREATE FUNCTION vr.follow_batch_discharge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b vr.settlement_batch;
BEGIN
  UPDATE vr.settlement_batch
     SET discharged_total = discharged_total + (NEW.discharged_total - OLD.discharged_total),
         state = CASE WHEN discharged_total + (NEW.discharged_total - OLD.discharged_total) = total
                      THEN 'RECEIVED' ELSE 'PARTIAL' END,
         updated_at = now()
   WHERE batch_id = NEW.settlement_batch_id
  RETURNING * INTO b;
  IF b.state = 'RECEIVED' THEN
    PERFORM vr.emit(b.tenant_id, 'settlement_batch.received', 'settlement_batch', b.batch_id,
                    jsonb_build_object('batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER batch_follows AFTER UPDATE OF discharged_total ON vr.obligation FOR EACH ROW
  WHEN (NEW.discharged_total <> OLD.discharged_total) EXECUTE FUNCTION vr.follow_batch_discharge();

-- The batch recomputed from its obligations at the end of every transaction that writes either: an
-- approved batch has no obligation; a committed one has exactly its approved lines, numbered 1 to n in
-- order, and its discharged total is the sum of theirs. SECURITY INVOKER on purpose, as the journal check
-- of 0002: it reads as the role that wrote, so a superuser's edit is recomputed as well; as a definer it
-- would read under the owner's forced row security, which shows only the session login's tenant.
CREATE FUNCTION vr.check_settlement_batch() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_batch uuid; b vr.settlement_batch; v_lines numeric[]; v_amounts numeric[]; v_numbers integer[];
  v_discharged numeric;
BEGIN
  -- Each table's own column: PL/pgSQL resolves every field an expression names, taken or not.
  IF TG_TABLE_NAME = 'settlement_batch' THEN
    v_batch := NEW.batch_id;
  ELSE
    v_batch := NEW.settlement_batch_id;
  END IF;
  SELECT * INTO STRICT b FROM vr.settlement_batch WHERE batch_id = v_batch;
  SELECT settlement_lines INTO STRICT v_lines FROM vr.approval_proposal WHERE proposal_id = v_batch;
  SELECT coalesce(array_agg(o.amount ORDER BY o.batch_line), '{}'), coalesce(array_agg(o.batch_line ORDER BY o.batch_line), '{}'),
         coalesce(sum(o.discharged_total), 0)
    INTO v_amounts, v_numbers, v_discharged
    FROM vr.obligation o WHERE o.settlement_batch_id = v_batch;
  -- In parentheses: PL/pgSQL would read the first THEN as the end of the condition.
  IF (CASE WHEN b.state = 'APPROVED' THEN cardinality(v_amounts) <> 0
           ELSE v_amounts IS DISTINCT FROM v_lines
                OR v_numbers IS DISTINCT FROM ARRAY(SELECT generate_series(1, cardinality(v_lines)))
      END)
     OR v_discharged <> b.discharged_total THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('settlement batch %s does not match its approved lines and their discharges', v_batch);
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER recomputed AFTER INSERT OR UPDATE ON vr.settlement_batch DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION vr.check_settlement_batch();
CREATE CONSTRAINT TRIGGER batch_recomputed AFTER INSERT OR UPDATE ON vr.obligation DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION vr.check_settlement_batch();

-- ---------------------------------------------------------------------------------------------
-- Events
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('settlement_batch.approved', 'settlement_batch', 1),
  ('settlement_batch.committed', 'settlement_batch', 1),
  ('settlement_batch.received', 'settlement_batch', 1);

-- ---------------------------------------------------------------------------------------------
-- Commands (finance)
-- ---------------------------------------------------------------------------------------------

-- Maker: propose a batch of lines to the destination version in force of a servicing book.
CREATE FUNCTION vr_api.propose_settlement_batch(p_book_id uuid, p_destination_id uuid, p_amounts text[],
                                                p_due_at timestamptz, p_reason text, p_evidence_ref text,
                                                p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_book vr.book; v_latest vr.settlement_destination; d vr.settlement_destination; p vr.approval_proposal;
  v_lines numeric[] := ARRAY[]::numeric[]; v_amount text; v_total numeric;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  IF p_amounts IS NULL OR array_ndims(p_amounts) IS DISTINCT FROM 1 OR cardinality(p_amounts) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a settlement batch has 1-100 lines';
  END IF;
  FOREACH v_amount IN ARRAY p_amounts LOOP
    v_lines := v_lines || vr.parse_amount(v_amount);
  END LOOP;
  -- The kernel's own total: the maker names lines, never a total.
  v_total := vr.settlement_lines_total(v_lines);
  IF v_total >= 1e38 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the total of a settlement batch must fit 38 digits';
  END IF;
  IF p_due_at IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a settlement batch has a due date';
  END IF;
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  -- The batch names the destination in force once it has cooled, judged as commit_settlement judges it;
  -- the approval and the commit check it again.
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF v_latest.status IS DISTINCT FROM 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'the book has no approved settlement destination in force';
  END IF;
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

  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_book.book_id;
  p.action := 'SETTLEMENT_BATCH';
  p.asset_id := v_book.asset_id;
  p.amount := v_total;
  p.destination_digest := d.destination_digest;
  p.destination_country := d.country;
  p.destination_version := d.version;
  p.settlement_destination_id := d.destination_id;
  p.settlement_lines := v_lines;
  p.settlement_due_at := date_trunc('milliseconds', p_due_at);
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.settlement_batch_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a settlement batch needs a reason of 3-500 characters and evidence of 3-300 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id,
                                     'total', p.amount::text, 'lines', cardinality(v_lines),
                                     'destination_version', p.destination_version, 'due_at', p.settlement_due_at));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'total', p.amount::text,
                            'lines', (SELECT jsonb_agg(u.x::text ORDER BY u.n)
                                        FROM unnest(v_lines) WITH ORDINALITY AS u (x, n)),
                            'destination_id', d.destination_id, 'destination_version', d.version,
                            'due_at', p.settlement_due_at);
END $$;

-- Checker: a different person approves the exact digest before expiry, once, while the destination it
-- names is still the one in force. The approval creates the batch.
CREATE FUNCTION vr_api.approve_settlement_batch(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_book vr.book; v_latest vr.settlement_destination; b vr.settlement_batch;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'SETTLEMENT_BATCH' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a settlement batch', p.action);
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.settlement_batch_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  -- The allowlist as it is now: a change since the proposal refuses it.
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF v_latest.status IS DISTINCT FROM 'APPROVED' OR v_latest.destination_id <> p.settlement_destination_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the settlement destination changed after the proposal; propose the batch again';
  END IF;

  INSERT INTO vr.settlement_batch (batch_id, tenant_id, book_id, settlement_destination_id, total, due_at,
                                   payload_digest, expires_at)
  VALUES (p.proposal_id, c.tenant_id, v_book.book_id, p.settlement_destination_id, p.amount, p.settlement_due_at,
          p.payload_digest, p.expires_at)
  RETURNING * INTO b;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_batch_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, b.batch_id);
  PERFORM vr.emit(c.tenant_id, 'settlement_batch.approved', 'settlement_batch', b.batch_id,
                  jsonb_build_object('batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text,
                                     'lines', cardinality(p.settlement_lines),
                                     'destination_id', p.settlement_destination_id,
                                     'destination_version', p.destination_version, 'due_at', b.due_at,
                                     'expires_at', b.expires_at));
  RETURN jsonb_build_object('batch_id', b.batch_id, 'state', b.state, 'total', b.total::text, 'due_at', b.due_at,
                            'expires_at', b.expires_at, 'destination_version', p.destination_version);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Commands (operations)
-- ---------------------------------------------------------------------------------------------

-- J13 (as in 0004) for each line of an approved batch: the processor has committed the settlement to the
-- merchant's bank destination. Operations names the batch and the digest it executes; it must be the
-- approved one. Each obligation stays open until bank evidence discharges it.
DROP FUNCTION vr_api.commit_settlement(text, uuid, text, uuid);

CREATE FUNCTION vr_api.commit_settlement(p_idem_key text, p_batch_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_hash text := vr.digest(jsonb_build_object('op', 'commit_settlement', 'batch_id', p_batch_id,
                                              'payload_digest', p_payload_digest));
  v_book_id uuid; v_tenant vr.tenant; v_book vr.book; v_replay jsonb; v_debtor uuid; b vr.settlement_batch;
  p vr.approval_proposal; v_latest vr.settlement_destination; d vr.settlement_destination;
  v_obligation uuid; v_journal uuid; v_amount numeric; v_lines jsonb := '[]'; v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  SELECT book_id INTO v_book_id FROM vr.settlement_batch WHERE batch_id = p_batch_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'settlement batch is not in the caller''s scope';
  END IF;
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, v_book_id);
  v_replay := vr.idem_lookup(c.tenant_id, 'commit_settlement', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  SELECT * INTO STRICT b FROM vr.settlement_batch WHERE batch_id = p_batch_id FOR UPDATE;
  SELECT * INTO STRICT p FROM vr.approval_proposal WHERE proposal_id = p_batch_id;

  -- Once.
  IF b.state <> 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this settlement batch was already committed';
  END IF;
  -- Exactly the approved batch: an altered one is refused, and so is a stored one that no longer digests.
  IF p_payload_digest IS DISTINCT FROM b.payload_digest OR vr.settlement_batch_digest(p) <> b.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the batch does not match its approval';
  END IF;
  IF now() >= b.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR410', MESSAGE = 'the approval has expired';
  END IF;
  -- What an approval cannot fix, rechecked at consumption under the book lock that every change of the
  -- allowlist takes: the destination is still the version in force, and it has cooled (0015).
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF v_latest.status IS DISTINCT FROM 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'the book has no approved settlement destination in force';
  END IF;
  IF now() < vr.destination_usable_from(v_latest) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'settlement destination version %s is cooling until %s; nothing settles before it takes effect', v_latest.version,
      to_char(vr.destination_usable_from(v_latest) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  END IF;
  SELECT * INTO STRICT d FROM vr.settlement_destination WHERE destination_id = b.settlement_destination_id;
  IF d.version <> v_latest.version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('destination version %s was superseded by version %s; review it before settling',
                       d.version, v_latest.version);
  END IF;
  SELECT f.fund_holder_party_id INTO STRICT v_debtor FROM vr.funding_perimeter f WHERE f.perimeter_id = v_book.perimeter_id;

  FOR i IN 1 .. cardinality(p.settlement_lines) LOOP
    v_obligation := gen_random_uuid();
    v_amount := p.settlement_lines[i];
    v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J13', 'settlement:' || v_obligation,
      ARRAY['P140', 'M200', 'P100', 'M240'], ARRAY['D', 'D', 'C', 'C'],
      ARRAY[v_amount, v_amount, v_amount, v_amount], p_reference => v_obligation);
    BEGIN
      INSERT INTO vr.obligation (obligation_id, tenant_id, book_id, kind, creditor_party_id, debtor_party_id, asset_id,
                                 amount, bank_destination_ref, settlement_destination_id, source_journal_id,
                                 settlement_batch_id, batch_line)
      VALUES (v_obligation, c.tenant_id, v_book.book_id, 'MERCHANT_SETTLEMENT', v_book.merchant_party_id, v_debtor,
              v_book.asset_id, v_amount, d.destination_digest, d.destination_id, v_journal, b.batch_id, i);
    EXCEPTION WHEN unique_violation THEN
      -- The table's own constraint, reported as the refusal it backs: one obligation per line.
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this settlement batch was already committed';
    END;
    v_lines := v_lines || jsonb_build_object('line', i, 'obligation_id', v_obligation, 'journal_id', v_journal,
                                             'amount', v_amount::text, 'state', 'OPEN');
    PERFORM vr.emit(c.tenant_id, 'settlement.committed', 'obligation', v_obligation,
                    jsonb_build_object('obligation_id', v_obligation, 'amount', v_amount::text,
                                       'destination_id', d.destination_id, 'destination_version', d.version,
                                       'batch_id', b.batch_id, 'line', i));
  END LOOP;
  UPDATE vr.settlement_batch SET state = 'COMMITTED', committed_at = now(), updated_at = now()
   WHERE batch_id = b.batch_id;

  v_result := jsonb_build_object('batch_id', b.batch_id, 'state', 'COMMITTED', 'total', b.total::text,
                                 'destination_id', d.destination_id, 'destination_version', d.version,
                                 'lines', v_lines);
  PERFORM vr.idem_store(c.tenant_id, 'commit_settlement', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'settlement_batch.committed', 'settlement_batch', b.batch_id,
                  jsonb_build_object('batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text,
                                     'lines', cardinality(p.settlement_lines), 'destination_id', d.destination_id,
                                     'destination_version', d.version));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each command belongs to exactly one purpose
-- group; the dropped and recreated commit_settlement gets its own. Every runtime group reads the batches,
-- which name no login or person. As in 0012 and 0020, the merchant-facing and service groups read the
-- approval envelope column by column, and its new columns name no one.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.settlement_batch FROM PUBLIC;
GRANT SELECT ON vr.settlement_batch TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations,
                                       vr_rt_finance;
GRANT SELECT (settlement_destination_id, settlement_lines, settlement_due_at) ON vr.approval_proposal
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT (result_batch_id) ON vr.approval_consumption
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
REVOKE EXECUTE ON FUNCTION vr.settlement_lines_total(numeric[]),
                           vr.settlement_batch_digest(vr.approval_proposal),
                           vr.follow_batch_discharge(),
                           vr.check_settlement_batch(),
                           vr_api.propose_settlement_batch(uuid, uuid, text[], timestamptz, text, text, integer),
                           vr_api.approve_settlement_batch(uuid, text),
                           vr_api.commit_settlement(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.propose_settlement_batch(uuid, uuid, text[], timestamptz, text, text, integer),
                          vr_api.approve_settlement_batch(uuid, text)
  TO vr_rt_finance;
GRANT EXECUTE ON FUNCTION vr_api.commit_settlement(text, uuid, text) TO vr_rt_operations;

-- ---------------------------------------------------------------------------------------------
-- Checks: nothing settles outside a batch
-- ---------------------------------------------------------------------------------------------

DO $$
BEGIN
  IF to_regprocedure('vr_api.commit_settlement(text,uuid,text,uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'the single-person commit_settlement must be gone';
  END IF;
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'vr_api' AND p.proname = 'commit_settlement') <> 1 THEN
    RAISE EXCEPTION 'exactly one commit_settlement must remain';
  END IF;
  IF NOT (SELECT attnotnull FROM pg_attribute WHERE attrelid = 'vr.obligation'::regclass AND attname = 'settlement_batch_id') THEN
    RAISE EXCEPTION 'every obligation must belong to a batch';
  END IF;
END $$;
