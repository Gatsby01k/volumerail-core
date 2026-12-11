-- 0029 — An approved settlement batch can be cancelled before its commit. One person in finance takes the approval's
-- authority back, with a reason, while operations has not used it: the batch is cancelled for good, nothing commits
-- from it, and nothing moved.
--
-- Source: the runbook of a pause, "Revoke undispatched authority" (RB01); the lifecycle of a payment's execution
-- attempt, "PREPARED → CANCELLED_BEFORE_DISPATCH"; for a payment a merchant cancels after its commitment, "Record
-- cancellation request; await definitive external result"; the approval record of the domain model, "Maker/checker
-- identities, canonical action digest, expiry, references, reason and irreversible audit sequence".
--
-- The foundation names no cancellation of a settlement batch: its lifecycle of a settlement, "PROPOSED → APPROVED →
-- COMMITTED → IN_TRANSIT → PARTIAL/RECEIVED/UNKNOWN/FAILED_PROVEN", lists none, and the machine-readable state
-- machines it calls canonical are not part of the document. The transition APPROVED → CANCELLED, and that one person
-- in finance is enough for it, are this kernel's choice, by analogy with a payment, which is cancelled only before its
-- dispatch commitment.
--
-- Before this migration an approved batch that turned out wrong stayed committable until its approval expired, up to
-- seven days. The maker withdraws only an undecided proposal (0028), and what did stop the batch stopped every other
-- settlement of the book too: a revocation of the destination (0011) or a pause of the tenant (0006).
--
--   * cancel_settlement_batch (purpose finance): any person in finance of the batch's tenant (VR403) cancels an
--     approved batch, naming its exact digest (VR409) and a reason of 3-500 characters (VR422). One person is enough,
--     the batch's maker and checker included: a cancellation only takes authority away, as a pause, a revocation of a
--     destination and a lowering of payout limits do, each by one person.
--   * CANCELLED is final. A commit of a cancelled batch is refused as cancelled, and a cancellation of a committed one
--     as committed (VR409): its obligations stay open until bank evidence discharges them. Both commands lock the
--     tenant, the book and the batch in the same order, so of a commit and a cancellation at the same time the second
--     waits for the first and finds what it did.
--   * Nothing moves. An approval posts nothing (0024), so a cancellation has nothing to undo: no journal, no
--     obligation. The recomputation at the end of every transaction holds a cancelled batch to no obligation, whoever
--     writes one.
--   * The approval stays in the record as it was: consumed as approved, with the batch as its result. It is not used
--     again; a batch that should still settle is proposed and approved anew.
--   * The batch records when it was cancelled, through which login, by whom and why, all four or none
--     (settlement_batch_cancellation), and once. The merchant and the service logins read the state, the time and the
--     reason, not who: they now read the batch column by column, as every table that names a login or a person (0012,
--     0020). The outbox announces settlement_batch.cancelled.
--   * As a rejection and a withdrawal, a cancellation needs neither an open tenant nor an open book, nor the
--     destination still in force, and a batch whose approval has expired can still be cancelled.
--
-- Not here: cancelling a committed batch, or a part of one; a cancellation by operations, which holds a batch by not
-- committing it; an expiry that closes a batch by itself (an expired batch stays APPROVED, and its commit is refused,
-- until someone cancels it); netting.

-- ---------------------------------------------------------------------------------------------
-- A batch is approved, then committed or cancelled
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.settlement_batch
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancelled_by_login name,
  ADD COLUMN cancelled_by_person_id uuid REFERENCES vr.person,
  ADD COLUMN cancellation_reason text CHECK (length(cancellation_reason) BETWEEN 3 AND 500),
  DROP CONSTRAINT settlement_batch_state_check,
  ADD CONSTRAINT settlement_batch_state_check
    CHECK (state IN ('APPROVED', 'CANCELLED', 'COMMITTED', 'PARTIAL', 'RECEIVED')),
  -- The state follows the totals, as in 0024; a cancelled batch was never committed and received nothing.
  DROP CONSTRAINT settlement_batch_state,
  ADD CONSTRAINT settlement_batch_state CHECK (CASE state
    WHEN 'APPROVED' THEN committed_at IS NULL AND discharged_total = 0
    WHEN 'CANCELLED' THEN committed_at IS NULL AND discharged_total = 0
    WHEN 'COMMITTED' THEN committed_at IS NOT NULL AND discharged_total = 0
    WHEN 'PARTIAL' THEN committed_at IS NOT NULL AND discharged_total > 0 AND discharged_total < total
    ELSE committed_at IS NOT NULL AND discharged_total = total
  END),
  -- A cancelled batch says when, through which login, by whom and why it was cancelled; no other batch does.
  ADD CONSTRAINT settlement_batch_cancellation
    CHECK (num_nonnulls(cancelled_at, cancelled_by_login, cancelled_by_person_id, cancellation_reason)
           = CASE state WHEN 'CANCELLED' THEN 4 ELSE 0 END);
COMMENT ON COLUMN vr.settlement_batch.state IS
  'APPROVED: two people approved it and nothing moved. COMMITTED: operations posted its lines. PARTIAL, RECEIVED: bank evidence discharged some, or all, of its total. CANCELLED: one person in finance took it back before its commit, and nothing moved.';
COMMENT ON COLUMN vr.settlement_batch.cancelled_by_login IS
  'The login through which the batch was cancelled. Only on a cancelled batch.';
COMMENT ON COLUMN vr.settlement_batch.cancelled_by_person_id IS 'Who cancelled the batch. Only on a cancelled batch.';
COMMENT ON COLUMN vr.settlement_batch.cancellation_reason IS 'Why the batch was cancelled.';

-- As in 0024, with the cancellation set once.
DROP TRIGGER guard ON vr.settlement_batch;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.settlement_batch FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('settlement_batch:state', 'discharged_total', 'once:committed_at',
                                   'once:cancelled_at', 'once:cancelled_by_login', 'once:cancelled_by_person_id',
                                   'once:cancellation_reason', 'updated_at');

INSERT INTO vr.state_transition VALUES
  ('settlement_batch', 'APPROVED', 'CANCELLED');

-- As in 0024, and a cancelled batch has no obligation either. SECURITY INVOKER on purpose, as there.
CREATE OR REPLACE FUNCTION vr.check_settlement_batch() RETURNS trigger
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
  IF (CASE WHEN b.state IN ('APPROVED', 'CANCELLED') THEN cardinality(v_amounts) <> 0
           ELSE v_amounts IS DISTINCT FROM v_lines
                OR v_numbers IS DISTINCT FROM ARRAY(SELECT generate_series(1, cardinality(v_lines)))
      END)
     OR v_discharged <> b.discharged_total THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('settlement batch %s does not match its approved lines and their discharges', v_batch);
  END IF;
  RETURN NULL;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Events
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('settlement_batch.cancelled', 'settlement_batch', 1);

-- ---------------------------------------------------------------------------------------------
-- One person in finance cancels an approved batch (purpose finance)
-- ---------------------------------------------------------------------------------------------

-- Any person in finance of the batch's tenant, its maker and checker included, while it is approved and not committed.
-- It gives no authority, so the state of the tenant, the book, the destination and the approval's expiry do not matter.
CREATE FUNCTION vr_api.cancel_settlement_batch(p_batch_id uuid, p_payload_digest text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_book_id uuid; b vr.settlement_batch;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a cancellation needs a reason of 3-500 characters';
  END IF;
  SELECT book_id INTO v_book_id FROM vr.settlement_batch WHERE batch_id = p_batch_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'settlement batch is not in the caller''s scope';
  END IF;
  -- The order of commit_settlement: the tenant, the book, the batch. The event below needs the tenant FOR KEY SHARE
  -- for its outbox row in any case; taken first, it comes before the book. A commit in flight holds the book until it
  -- ends, so a cancellation waits for it and then finds the batch committed.
  PERFORM 1 FROM vr.tenant WHERE tenant_id = c.tenant_id FOR KEY SHARE;
  PERFORM vr.lock_servicing_book(c.tenant_id, v_book_id);
  SELECT * INTO STRICT b FROM vr.settlement_batch WHERE batch_id = p_batch_id FOR UPDATE;

  IF b.state <> 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = CASE b.state
      WHEN 'CANCELLED' THEN 'this settlement batch was already cancelled'
      ELSE 'this settlement batch was already committed' END;
  END IF;
  IF p_payload_digest IS DISTINCT FROM b.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the cancelled digest does not match the batch';
  END IF;

  UPDATE vr.settlement_batch
     SET state = 'CANCELLED', cancelled_at = clock_timestamp(), cancelled_by_login = session_user,
         cancelled_by_person_id = c.person_id, cancellation_reason = p_reason, updated_at = now()
   WHERE batch_id = b.batch_id
  RETURNING * INTO b;
  PERFORM vr.emit(c.tenant_id, 'settlement_batch.cancelled', 'settlement_batch', b.batch_id,
                  jsonb_build_object('batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text));
  RETURN jsonb_build_object('batch_id', b.batch_id, 'state', b.state, 'total', b.total::text,
                            'cancelled_at', b.cancelled_at, 'cancellation_reason', b.cancellation_reason);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Operations commits no cancelled batch (as in 0024, with the refusal that says why)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr_api.commit_settlement(p_idem_key text, p_batch_id uuid, p_payload_digest text) RETURNS jsonb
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

  -- Once, and never a cancelled one.
  IF b.state <> 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = CASE b.state
      WHEN 'CANCELLED' THEN 'this settlement batch was cancelled'
      ELSE 'this settlement batch was already committed' END;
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
-- Grants: as in 0007, nothing new is executable by PUBLIC, and the new command belongs to one purpose group; the
-- replaced functions keep their grants. The batch now names a login and a person, so as in 0012 and 0020 the
-- merchant-facing and service groups read it column by column, without those two. Operations and finance keep whole
-- rows.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr_api.cancel_settlement_batch(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.cancel_settlement_batch(uuid, text, text) TO vr_rt_finance;

REVOKE SELECT ON vr.settlement_batch FROM vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT (batch_id, tenant_id, book_id, settlement_destination_id, total, discharged_total, due_at, payload_digest,
              expires_at, state, approved_at, committed_at, updated_at, cancelled_at, cancellation_reason)
  ON vr.settlement_batch TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE g text; v_hidden text[];
BEGIN
  -- Each of those groups reads every column of a batch but the two that name who cancelled it.
  FOREACH g IN ARRAY ARRAY['vr_rt_api', 'vr_rt_gateway', 'vr_rt_evidence', 'vr_rt_reconciliation'] LOOP
    SELECT array_agg(a.attname::text ORDER BY a.attname::text) INTO v_hidden
      FROM pg_attribute a
     WHERE a.attrelid = 'vr.settlement_batch'::regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND NOT has_column_privilege(g, a.attrelid, a.attnum, 'SELECT');
    IF v_hidden IS DISTINCT FROM ARRAY['cancelled_by_login', 'cancelled_by_person_id'] THEN
      RAISE EXCEPTION '0029: % must read every column of a batch but who cancelled it; hidden from it: %', g, v_hidden;
    END IF;
  END LOOP;
END $$;
