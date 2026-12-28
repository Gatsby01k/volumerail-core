-- 0062 — A settlement that came back
--
-- Source: the state machines of the system architecture, "PROPOSED → APPROVED → COMMITTED → IN_TRANSIT →
-- PARTIAL/RECEIVED/UNKNOWN/FAILED_PROVEN" with "remaining obligation always visible" and "REPORTED → VALIDATING → POSTED or
-- REJECTED_EVIDENCE"; the flows, failed settlement, "Residual payable/claim stays open for unreceived part" and "Only evidenced
-- received amount discharged".
--
-- When a merchant's bank did not take a settlement, the processor's statement showed a credit that the books could not have: the book
-- stopped, and no command explained the line. As a prefund it would have been counted twice, because what had been sent was still on
-- its way to the bank.
--
--   * An observation can assert SETTLEMENT_REVERSAL: the credit line, the obligation it gives back, and the amount. A line of a
--     statement has the same type.
--   * report_settlement_reversal (purpose reconciliation) opens a case, as report_payment_reversal does for a payment (0038). The
--     statement moves it to VALIDATING, two people in finance decide it with the commands of 0038, and until then the line is WAITING
--     and stops nothing (0050).
--   * The approval posts R13: the money is accessible at the processor again (P100), and it is the merchant's (M200). J13 stays.
--   * What came back and what arrived are together at most the obligation, open cases included (VR412). So money that had arrived and
--     that the bank sent back later is not a return in this sense.
--   * An obligation of which nothing is outstanding and something came back is RETURNED, and its batch FAILED_PROVEN. Both keep how
--     much arrived. Sending the money again takes a new batch, with two people of its own.
--
-- Not here: money that had arrived; the fee of a transfer that failed; a wrong destination, which is changed as any other (0011).

INSERT INTO vr.journal_kind VALUES
  ('R13', 'SERVICING', 'Settlement that came back (J13): the money is accessible at the processor and the merchant''s again');
INSERT INTO vr.journal_kind_line VALUES ('R13', 'D', 'P100'), ('R13', 'D', 'M240'), ('R13', 'C', 'P140'), ('R13', 'C', 'M200');

INSERT INTO vr.state_transition VALUES
  ('obligation', 'OPEN', 'RETURNED'),
  ('obligation', 'PARTIAL', 'RETURNED'),
  ('settlement_batch', 'COMMITTED', 'FAILED_PROVEN'),
  ('settlement_batch', 'PARTIAL', 'FAILED_PROVEN');

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('settlement_batch.return_reported', 'settlement_batch', 1),
  ('settlement_batch.return_posted', 'settlement_batch', 1),
  ('settlement_batch.return_rejected', 'settlement_batch', 1);

ALTER TABLE vr.observation
  DROP CONSTRAINT observation_assertion_check,
  ADD CONSTRAINT observation_assertion_check CHECK (assertion IN ('PREFUND_RECEIPT', 'COLLECTION_CREDIT', 'COLLECTION_RELEASE',
    'COLLECTION_FEE', 'EXECUTED', 'NO_EXECUTION', 'FEE', 'BANK_CREDIT', 'EXECUTION_REVERSAL', 'SETTLEMENT_REVERSAL')),
  ADD CONSTRAINT observation_settlement_reversal CHECK (assertion <> 'SETTLEMENT_REVERSAL'
    OR (num_nonnulls(movement_ref, related_movement_ref, amount) = 3 AND amount > 0 AND provider_execution_id IS NULL));
ALTER TABLE vr.external_movement
  DROP CONSTRAINT external_movement_classification_check,
  ADD CONSTRAINT external_movement_classification_check CHECK (classification IN ('PREFUND', 'COLLECTION', 'COLLECTION_FEE',
    'EXECUTION', 'EXECUTION_FEE', 'EXCEPTION', 'EXECUTION_REVERSAL', 'EXCEPTION_REVERSAL', 'SETTLEMENT_REVERSAL'));
ALTER TABLE vr.statement_line
  DROP CONSTRAINT statement_line_event_type_check,
  ADD CONSTRAINT statement_line_event_type_check CHECK (event_type IN ('PREFUND_RECEIPT', 'COLLECTION_CREDIT', 'COLLECTION_FEE',
    'EXECUTED', 'FEE', 'EXECUTION_REVERSAL', 'SETTLEMENT', 'SETTLEMENT_REVERSAL'));

-- What came back of an obligation, and of its batch.
ALTER TABLE vr.obligation
  ADD COLUMN returned_total numeric(38,0) NOT NULL DEFAULT 0 CHECK (returned_total >= 0),
  ADD CONSTRAINT obligation_outstanding CHECK (discharged_total + returned_total <= amount),
  DROP CONSTRAINT obligation_state_check,
  ADD CONSTRAINT obligation_state_check CHECK (state IN ('OPEN', 'PARTIAL', 'DISCHARGED', 'RETURNED')),
  ADD CONSTRAINT obligation_returned CHECK ((state = 'RETURNED') = (returned_total > 0 AND discharged_total + returned_total = amount));
DROP TRIGGER guard ON vr.obligation;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.obligation FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('obligation:state', 'discharged_total', 'returned_total', 'updated_at');

ALTER TABLE vr.settlement_batch
  ADD COLUMN returned_total numeric(38,0) NOT NULL DEFAULT 0,
  DROP CONSTRAINT settlement_batch_state_check,
  ADD CONSTRAINT settlement_batch_state_check
    CHECK (state IN ('APPROVED', 'CANCELLED', 'COMMITTED', 'PARTIAL', 'RECEIVED', 'FAILED_PROVEN')),
  DROP CONSTRAINT settlement_batch_state,
  ADD CONSTRAINT settlement_batch_state CHECK (returned_total >= 0 AND CASE state
    WHEN 'APPROVED' THEN committed_at IS NULL AND discharged_total + returned_total = 0
    WHEN 'CANCELLED' THEN committed_at IS NULL AND discharged_total + returned_total = 0
    WHEN 'COMMITTED' THEN committed_at IS NOT NULL AND discharged_total = 0 AND returned_total < total
    WHEN 'PARTIAL' THEN committed_at IS NOT NULL AND discharged_total > 0 AND discharged_total + returned_total < total
    WHEN 'RECEIVED' THEN committed_at IS NOT NULL AND discharged_total = total AND returned_total = 0
    ELSE committed_at IS NOT NULL AND returned_total > 0 AND discharged_total + returned_total = total
  END);
DROP TRIGGER guard ON vr.settlement_batch;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.settlement_batch FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('settlement_batch:state', 'discharged_total', 'returned_total', 'once:committed_at',
                                   'once:cancelled_at', 'once:cancelled_by_login', 'once:cancelled_by_person_id',
                                   'once:cancellation_reason', 'updated_at');
GRANT SELECT (returned_total) ON vr.settlement_batch TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;

-- A case is the return of a payment, of a disputed debit (0039) or of a settlement.
ALTER TABLE vr.payment_reversal
  ADD COLUMN obligation_id uuid,
  DROP CONSTRAINT payment_reversal_debit_class_check,
  ADD CONSTRAINT payment_reversal_debit_class_check CHECK (debit_class IN ('EXECUTION', 'EXCEPTION', 'SETTLEMENT')),
  DROP CONSTRAINT payment_reversal_payment,
  ADD CONSTRAINT payment_reversal_of CHECK (CASE debit_class
    WHEN 'EXECUTION' THEN num_nonnulls(order_id, instruction_id) = 2 AND obligation_id IS NULL
    WHEN 'EXCEPTION' THEN num_nonnulls(order_id, instruction_id) IN (0, 2) AND obligation_id IS NULL
    ELSE num_nonnulls(order_id, instruction_id) = 0 AND obligation_id IS NOT NULL END),
  ADD FOREIGN KEY (tenant_id, book_id, obligation_id) REFERENCES vr.obligation (tenant_id, book_id, obligation_id);
CREATE INDEX payment_reversal_obligation ON vr.payment_reversal (obligation_id) WHERE obligation_id IS NOT NULL;
COMMENT ON COLUMN vr.payment_reversal.obligation_id IS 'The line of a settlement that came back. Only for the class SETTLEMENT.';

-- ---------------------------------------------------------------------------------------------
-- The totals: each moves one way, the batch follows its lines, and what came back is what cases have posted
-- ---------------------------------------------------------------------------------------------

-- As in 0004, with what came back.
CREATE OR REPLACE FUNCTION vr.guard_monotonic() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Nested: a column of the other table must never be referenced (PL/pgSQL does not short-circuit).
  IF TG_TABLE_NAME = 'obligation' THEN
    IF NEW.discharged_total < OLD.discharged_total OR NEW.returned_total < OLD.returned_total THEN
      RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'neither a discharge nor a return can be undone by editing the total';
    END IF;
  ELSIF TG_TABLE_NAME = 'bank_receipt' THEN
    IF NEW.allocated_total < OLD.allocated_total THEN
      RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'a receipt allocation cannot be undone by editing the total';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION vr.follow_batch_discharge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b vr.settlement_batch;
BEGIN
  UPDATE vr.settlement_batch s
     SET discharged_total = x.arrived, returned_total = x.back, updated_at = now(),
         state = CASE WHEN x.arrived = s.total THEN 'RECEIVED' WHEN x.arrived + x.back = s.total THEN 'FAILED_PROVEN'
                      WHEN x.arrived > 0 THEN 'PARTIAL' ELSE 'COMMITTED' END
    FROM (SELECT y.batch_id, y.discharged_total + NEW.discharged_total - OLD.discharged_total AS arrived,
                 y.returned_total + NEW.returned_total - OLD.returned_total AS back
            FROM vr.settlement_batch y WHERE y.batch_id = NEW.settlement_batch_id FOR UPDATE) x
   WHERE s.batch_id = x.batch_id
  RETURNING s.* INTO b;
  IF b.state = 'RECEIVED' THEN
    PERFORM vr.emit(b.tenant_id, 'settlement_batch.received', 'settlement_batch', b.batch_id,
                    jsonb_build_object('batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text));
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER batch_follows ON vr.obligation;
CREATE TRIGGER batch_follows AFTER UPDATE OF discharged_total, returned_total ON vr.obligation FOR EACH ROW
  WHEN ((NEW.discharged_total, NEW.returned_total) <> (OLD.discharged_total, OLD.returned_total))
  EXECUTE FUNCTION vr.follow_batch_discharge();

-- As in 0029, with what came back.
CREATE OR REPLACE FUNCTION vr.check_settlement_batch() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  v_batch uuid; b vr.settlement_batch; v_lines numeric[]; v_amounts numeric[]; v_numbers integer[];
  v_discharged numeric; v_returned numeric;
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
         coalesce(sum(o.discharged_total), 0), coalesce(sum(o.returned_total), 0)
    INTO v_amounts, v_numbers, v_discharged, v_returned
    FROM vr.obligation o WHERE o.settlement_batch_id = v_batch;
  -- In parentheses: PL/pgSQL would read the first THEN as the end of the condition.
  IF (CASE WHEN b.state IN ('APPROVED', 'CANCELLED') THEN cardinality(v_amounts) <> 0
           ELSE v_amounts IS DISTINCT FROM v_lines
                OR v_numbers IS DISTINCT FROM ARRAY(SELECT generate_series(1, cardinality(v_lines)))
      END)
     OR (v_discharged, v_returned) <> (b.discharged_total, b.returned_total) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('settlement batch %s does not match its approved lines, their discharges and their returns', v_batch);
  END IF;
  RETURN NULL;
END $$;

-- At COMMIT, whoever writes: what came back of an obligation is the sum of its posted cases, each with the movement of its credit.
CREATE FUNCTION vr.assert_settlement_returns() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE v_shown numeric; v_posted numeric; v_uncounted text;
BEGIN
  SELECT o.returned_total INTO v_shown FROM vr.obligation o WHERE o.obligation_id = NEW.obligation_id;
  SELECT coalesce(sum(r.amount), 0), string_agg(r.reversal_id::text, ', ' ORDER BY r.reported_at) FILTER (WHERE m.movement_ref IS NULL)
    INTO v_posted, v_uncounted
    FROM vr.payment_reversal r
    LEFT JOIN vr.external_movement m
      ON m.perimeter_id = r.perimeter_id AND m.movement_ref = r.movement_ref AND m.direction = 'CREDIT'
         AND m.classification = 'SETTLEMENT_REVERSAL' AND m.amount = r.amount AND m.journal_id = r.journal_id
   WHERE r.obligation_id = NEW.obligation_id AND r.state = 'POSTED';
  IF v_shown <> v_posted OR v_uncounted IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('obligation %s does not match its posted returns (returned %s, posted %s, without their external movement: %s)',
                       NEW.obligation_id, v_shown, v_posted, coalesce(v_uncounted, 'none'));
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER settlement_returns AFTER INSERT OR UPDATE ON vr.payment_reversal
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.obligation_id IS NOT NULL) EXECUTE FUNCTION vr.assert_settlement_returns();
CREATE CONSTRAINT TRIGGER settlement_returns AFTER INSERT OR UPDATE ON vr.obligation
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.returned_total > 0) EXECUTE FUNCTION vr.assert_settlement_returns();

-- As in 0004, with what came back.
CREATE OR REPLACE FUNCTION vr_api.allocate_receipt(p_receipt_id uuid, p_obligation_id uuid, p_amount text, p_allocation_key text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  v_amount numeric; v_hash text; v_book_id uuid; v_book vr.book; v_receipt vr.bank_receipt; v_obl vr.obligation;
  v_prior vr.discharge; v_journal uuid; v_discharge uuid := gen_random_uuid(); v_remaining numeric;
BEGIN
  PERFORM vr.check_key('allocation key', p_allocation_key);
  v_amount := vr.parse_amount(p_amount);
  v_hash := vr.digest(jsonb_build_object('receipt_id', p_receipt_id, 'obligation_id', p_obligation_id, 'amount', p_amount));
  SELECT r.book_id INTO v_book_id FROM vr.bank_receipt r WHERE r.receipt_id = p_receipt_id AND r.tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'bank receipt is not in the caller''s scope';
  END IF;
  SELECT * INTO STRICT v_book FROM vr.book WHERE book_id = v_book_id FOR UPDATE;
  SELECT * INTO STRICT v_receipt FROM vr.bank_receipt WHERE receipt_id = p_receipt_id FOR UPDATE;
  SELECT * INTO v_obl FROM vr.obligation WHERE obligation_id = p_obligation_id AND tenant_id = c.tenant_id FOR UPDATE;
  IF NOT FOUND OR v_obl.book_id <> v_receipt.book_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'obligation is not in the same book as the receipt';
  END IF;

  SELECT * INTO v_prior FROM vr.discharge WHERE tenant_id = c.tenant_id AND allocation_key = p_allocation_key;
  IF FOUND THEN
    IF v_prior.payload_hash <> v_hash THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'allocation key was already used for a different allocation';
    END IF;
    RETURN jsonb_build_object('discharge_id', v_prior.discharge_id, 'journal_id', v_prior.journal_id,
                              'remaining', (v_obl.amount - v_obl.discharged_total - v_obl.returned_total)::text, 'replayed', true);
  END IF;

  IF v_receipt.asset_id <> v_obl.asset_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'receipt and obligation are in different assets';
  END IF;
  IF v_receipt.allocated_total + v_amount > v_receipt.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402',
      MESSAGE = format('bank receipt allocation budget exceeded: %s remaining', v_receipt.amount - v_receipt.allocated_total);
  END IF;
  IF v_obl.discharged_total + v_obl.returned_total + v_amount > v_obl.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('allocation exceeds the remaining obligation %s', v_obl.amount - v_obl.discharged_total - v_obl.returned_total);
  END IF;

  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J14', 'discharge:' || p_allocation_key,
    ARRAY['M240', 'P140'], ARRAY['D', 'C'], ARRAY[v_amount, v_amount],
    p_reference => v_obl.obligation_id, p_evidence_ref => v_receipt.observation_id::text);
  INSERT INTO vr.discharge (discharge_id, tenant_id, book_id, obligation_id, receipt_id, allocation_key, payload_hash,
                            amount, journal_id)
  VALUES (v_discharge, c.tenant_id, v_book.book_id, v_obl.obligation_id, v_receipt.receipt_id, p_allocation_key, v_hash,
          v_amount, v_journal);
  UPDATE vr.bank_receipt SET allocated_total = allocated_total + v_amount, updated_at = now()
   WHERE receipt_id = v_receipt.receipt_id;
  v_remaining := v_obl.amount - v_obl.discharged_total - v_obl.returned_total - v_amount;
  UPDATE vr.obligation SET discharged_total = discharged_total + v_amount,
         state = CASE WHEN v_remaining > 0 THEN 'PARTIAL' WHEN returned_total > 0 THEN 'RETURNED' ELSE 'DISCHARGED' END, updated_at = now()
   WHERE obligation_id = v_obl.obligation_id;
  PERFORM vr.emit(c.tenant_id, 'obligation.discharged', 'obligation', v_obl.obligation_id,
                  jsonb_build_object('obligation_id', v_obl.obligation_id, 'amount', v_amount::text,
                                     'remaining', v_remaining::text));
  RETURN jsonb_build_object('discharge_id', v_discharge, 'journal_id', v_journal, 'remaining', v_remaining::text,
                            'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The case
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.report_settlement_reversal(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; x vr.obligation; r vr.payment_reversal; v_reported numeric; v_replayed boolean := true;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'SETTLEMENT_REVERSAL');
  v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  SELECT k.* INTO r FROM vr.payment_reversal_evidence v JOIN vr.payment_reversal k USING (reversal_id)
   WHERE v.observation_id = o.observation_id;
  IF NOT FOUND THEN
    v_replayed := false;
    SELECT * INTO x FROM vr.obligation y
     WHERE y.book_id = v_book.book_id AND y.obligation_id =
           CASE WHEN o.related_movement_ref ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN o.related_movement_ref::uuid END;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the return names a settlement that this ledger does not hold';
    END IF;
    SELECT * INTO r FROM vr.payment_reversal k
     WHERE k.perimeter_id = o.perimeter_id AND k.movement_ref = o.movement_ref AND k.state <> 'REJECTED_EVIDENCE' FOR UPDATE;
    IF FOUND THEN
      IF r.obligation_id IS DISTINCT FROM x.obligation_id OR r.amount <> o.amount THEN
        RAISE EXCEPTION USING ERRCODE = 'VR409',
          MESSAGE = format('case %s reports this credit with different facts', r.reversal_id);
      END IF;
    ELSE
      IF EXISTS (SELECT 1 FROM vr.external_movement m
                  WHERE m.perimeter_id = o.perimeter_id AND m.movement_ref = o.movement_ref) THEN
        RAISE EXCEPTION USING ERRCODE = 'VR409',
          MESSAGE = format('external movement %s was already recorded with different facts', o.movement_ref);
      END IF;
      SELECT coalesce(sum(k.amount), 0) INTO v_reported FROM vr.payment_reversal k
       WHERE k.obligation_id = x.obligation_id AND k.state <> 'REJECTED_EVIDENCE';
      IF x.discharged_total + v_reported + o.amount > x.amount THEN
        RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
          'more would have come back than is on its way to the bank (of %s, %s arrived and %s is already reported as returned)',
          x.amount, x.discharged_total, v_reported);
      END IF;
      INSERT INTO vr.payment_reversal (tenant_id, book_id, obligation_id, debit_journal_id, debit_class, perimeter_id, movement_ref,
                                       amount)
      VALUES (c.tenant_id, v_book.book_id, x.obligation_id, x.source_journal_id, 'SETTLEMENT', o.perimeter_id, o.movement_ref, o.amount)
      RETURNING * INTO r;
      PERFORM vr.emit_reversal(r, 'reported', '{}');
    END IF;
    INSERT INTO vr.payment_reversal_evidence (observation_id, tenant_id, reversal_id)
    VALUES (o.observation_id, c.tenant_id, r.reversal_id);
    IF r.state = 'REPORTED' AND o.source = 'STATEMENT' THEN
      UPDATE vr.payment_reversal SET state = 'VALIDATING', statement_observation_id = o.observation_id, updated_at = now()
       WHERE reversal_id = r.reversal_id RETURNING * INTO STRICT r;
    END IF;
  END IF;
  RETURN jsonb_build_object('reversal_id', r.reversal_id, 'obligation_id', r.obligation_id, 'state', r.state,
                            'debit_class', r.debit_class, 'amount', r.amount::text, 'replayed', v_replayed);
END $$;

-- As in 0039, with what came back.
CREATE OR REPLACE FUNCTION vr.emit_reversal(r vr.payment_reversal, p_what text, p_more jsonb) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_payload jsonb := jsonb_build_object('order_id', r.order_id, 'reversal_id', r.reversal_id,
                                              'amount', r.amount::text) || p_more; v_batch uuid;
BEGIN
  IF r.debit_class = 'EXECUTION' THEN
    PERFORM vr.emit(r.tenant_id, 'order.reversal_' || p_what, 'payment_order', r.order_id, v_payload);
  ELSIF r.debit_class = 'SETTLEMENT' THEN
    SELECT x.settlement_batch_id INTO STRICT v_batch FROM vr.obligation x WHERE x.obligation_id = r.obligation_id;
    PERFORM vr.emit(r.tenant_id, 'settlement_batch.return_' || p_what, 'settlement_batch', v_batch,
                    (v_payload - 'order_id') || jsonb_build_object('batch_id', v_batch, 'obligation_id', r.obligation_id));
  ELSE
    PERFORM vr.emit(r.tenant_id, 'exception.return_' || p_what, 'book', r.book_id,
                    v_payload || jsonb_build_object('book_id', r.book_id));
  END IF;
END $$;

-- As in 0039, with what came back.
CREATE OR REPLACE FUNCTION vr_api.approve_payment_reversal(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; r vr.payment_reversal; x vr.obligation; v_journal uuid; v_returned numeric; v_deficit numeric;
  v_covers numeric; v_result jsonb;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'PAYMENT_REVERSAL' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a payment reversal', p.action);
  END IF;
  v_epoch := vr.lock_epoch();
  r := vr.lock_reversal(c.tenant_id, p.reversal_id);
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
  PERFORM vr.require_proposal_epoch(p, v_epoch);
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.payment_reversal_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  -- Another approval may have posted the case since, or a rejection closed it.
  IF r.state <> 'VALIDATING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('this reversal case is already decided (%s)', r.state);
  END IF;
  -- Only a debit can have taken the reference meanwhile; a credit waits for this case (vr.movement_replay).
  IF EXISTS (SELECT 1 FROM vr.external_movement m
              WHERE m.perimeter_id = r.perimeter_id AND m.movement_ref = r.movement_ref) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded with different facts', r.movement_ref);
  END IF;

  IF r.debit_class = 'EXECUTION' THEN
    v_journal := vr.post_journal(c.tenant_id, r.book_id, 'R07', 'payment-reversal:' || r.reversal_id,
      ARRAY['P100', 'M200'], ARRAY['D', 'C'], ARRAY[r.amount, r.amount], p_order => r.order_id,
      p_reference => r.debit_journal_id, p_evidence_ref => r.statement_observation_id::text);
    UPDATE vr.payment_order SET returned_amount = returned_amount + r.amount, updated_at = now()
     WHERE order_id = r.order_id RETURNING returned_amount INTO STRICT v_returned;
    v_result := jsonb_build_object('returned_amount', v_returned::text);
  ELSIF r.debit_class = 'SETTLEMENT' THEN
    SELECT * INTO STRICT x FROM vr.obligation WHERE obligation_id = r.obligation_id FOR UPDATE;
    -- The bank may have shown the money since the case was reported.
    IF x.discharged_total + x.returned_total + r.amount > x.amount THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
        'the bank has received %s of %s since, so this much cannot have come back; the evidence is rejected or investigated',
        x.discharged_total, x.amount);
    END IF;
    v_journal := vr.post_journal(c.tenant_id, r.book_id, 'R13', 'settlement-return:' || r.reversal_id,
      ARRAY['P100', 'M240', 'P140', 'M200'], ARRAY['D', 'D', 'C', 'C'], ARRAY[r.amount, r.amount, r.amount, r.amount],
      p_reference => r.debit_journal_id, p_evidence_ref => r.statement_observation_id::text);
    UPDATE vr.obligation SET returned_total = returned_total + r.amount, updated_at = now(),
           state = CASE WHEN discharged_total + returned_total + r.amount = amount THEN 'RETURNED' ELSE state END
     WHERE obligation_id = r.obligation_id RETURNING * INTO STRICT x;
    v_result := jsonb_build_object('obligation_id', x.obligation_id, 'returned_total', x.returned_total::text,
                                   'outstanding', (x.amount - x.discharged_total - x.returned_total)::text);
  ELSE
    -- The deficit first, whichever debit caused it: nothing is accessible again while the backing is short.
    v_deficit := coalesce(vr.balance_of(r.book_id, 'X901'), 0);
    v_covers := least(r.amount, v_deficit);
    v_journal := vr.post_journal(c.tenant_id, r.book_id, 'X02', 'disputed-return:' || r.reversal_id,
      ARRAY['X900'] || CASE WHEN v_covers > 0 THEN ARRAY['X901'] ELSE '{}' END
                    || CASE WHEN v_covers < r.amount THEN ARRAY['P100'] ELSE '{}' END,
      ARRAY['C'] || CASE WHEN v_covers > 0 THEN ARRAY['D'] ELSE '{}' END
                 || CASE WHEN v_covers < r.amount THEN ARRAY['D'] ELSE '{}' END,
      ARRAY[r.amount] || CASE WHEN v_covers > 0 THEN ARRAY[v_covers] ELSE '{}' END
                      || CASE WHEN v_covers < r.amount THEN ARRAY[r.amount - v_covers] ELSE '{}' END,
      p_order => r.order_id, p_reference => r.debit_journal_id, p_evidence_ref => r.statement_observation_id::text);
    v_result := jsonb_build_object('deficit_covered', v_covers::text, 'deficit_left', (v_deficit - v_covers)::text);
  END IF;
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                    classification, first_observation_id, journal_id)
  VALUES (r.perimeter_id, r.movement_ref, c.tenant_id, 'CREDIT', r.amount, p.asset_id, r.instruction_id,
          r.debit_class || '_REVERSAL', r.statement_observation_id, v_journal);
  UPDATE vr.payment_reversal SET state = 'POSTED', proposal_id = p.proposal_id, journal_id = v_journal,
         decided_at = clock_timestamp(), updated_at = now()
   WHERE reversal_id = r.reversal_id;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_journal_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, v_journal);
  PERFORM vr.emit_reversal(r, 'posted', v_result || jsonb_build_object('journal_id', v_journal));
  RETURN jsonb_build_object('reversal_id', r.reversal_id, 'order_id', r.order_id, 'journal_id', v_journal,
                            'state', 'POSTED', 'debit_class', r.debit_class, 'amount', r.amount::text) || v_result;
END $$;

-- ---------------------------------------------------------------------------------------------
-- One credit line is counted once, and a statement that shows it
-- ---------------------------------------------------------------------------------------------

-- As in 0053, with what came back.
CREATE OR REPLACE FUNCTION vr.movement_replay(p_tenant uuid, p_perimeter uuid, p_ref text, p_direction text,
                                              p_amount numeric, p_instruction uuid) RETURNS vr.external_movement
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement := vr.movement_now(p_perimeter, p_ref); v_reversal uuid;
BEGIN
  IF m.movement_ref IS NULL THEN
    IF p_direction = 'CREDIT' THEN
      SELECT r.reversal_id INTO v_reversal FROM vr.payment_reversal r
       WHERE r.perimeter_id = p_perimeter AND r.movement_ref = p_ref AND r.state IN ('REPORTED', 'VALIDATING');
      IF FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
          'external movement %s is reported as the return of a debit (case %s); that case is decided first',
          p_ref, v_reversal);
      END IF;
    END IF;
    RETURN NULL;
  END IF;
  IF m.tenant_id <> p_tenant OR m.direction <> p_direction OR m.amount <> p_amount
     OR m.instruction_id IS DISTINCT FROM p_instruction
     OR m.classification IN ('EXECUTION_REVERSAL', 'EXCEPTION_REVERSAL', 'SETTLEMENT_REVERSAL') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded with different facts', p_ref);
  END IF;
  RETURN m;
END $$;

-- As in 0050, with what came back.
CREATE OR REPLACE FUNCTION vr.return_waits(p_perimeter uuid, l vr.statement_line) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM vr.payment_reversal c JOIN vr.observation o ON o.observation_id = c.statement_observation_id
     WHERE c.perimeter_id = p_perimeter AND c.movement_ref = (l).movement_ref AND c.state = 'VALIDATING'
       AND ((l).event_type, (l).direction, (l).amount) = (o.assertion, 'CREDIT', c.amount)
       AND coalesce((l).related_ref = o.related_movement_ref, true))
$$;

-- What the processor has shown of a settlement has to cover what the bank received and what came back.
-- As in 0052, with what came back.
CREATE OR REPLACE FUNCTION vr.settlement_until(s vr.statement, p_name text)
RETURNS TABLE (obligation text, amount numeric, sent numeric, arrived numeric, open_from bigint)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.obligation_id::text, o.amount, l.sent, CASE WHEN d.arrived IS NOT NULL OR k.back IS NOT NULL
           THEN coalesce(d.arrived, 0) + coalesce(k.back, 0) END, d.open_from
    FROM vr.obligation o,
         LATERAL (SELECT sum(x.amount) AS sent FROM vr.statement_line x
                   WHERE x.related_ref = p_name AND x.event_type = 'SETTLEMENT' AND x.direction = 'DEBIT' AND EXISTS (
                           SELECT 1 FROM vr.statement_in_force y WHERE y.statement_id = x.statement_id
                              AND y.perimeter_id = s.perimeter_id AND y.period_from <= s.period_from OFFSET 0)) l,
         LATERAL (SELECT sum(x.amount) FILTER (WHERE r.received_at < s.period_to) AS arrived,
                         min(x.db_seq) FILTER (WHERE r.received_at >= s.period_to) AS open_from
                    FROM vr.discharge x JOIN vr.bank_receipt b ON b.receipt_id = x.receipt_id
                    JOIN vr.observation r ON r.observation_id = b.observation_id
                   WHERE x.obligation_id = o.obligation_id) d,
         LATERAL (SELECT sum(x.amount) AS back FROM vr.payment_reversal x JOIN vr.observation r ON r.observation_id = x.statement_observation_id
                   WHERE x.obligation_id = o.obligation_id AND x.state = 'POSTED' AND r.received_at < s.period_to) k
   WHERE o.book_id = s.book_id
     AND o.obligation_id = CASE WHEN p_name ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN p_name::uuid END
$$;

-- A settlement that came back is looked at again, as one that arrived is.
-- As in 0054, with what came back.
CREATE OR REPLACE FUNCTION vr.not_shown(s vr.statement, OUT movements text[], OUT settlements text[],
                                        OUT seen_until bigint, OUT open_from bigint)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k vr.statement_comparison := vr.comparison_that_holds(s);
  v_from bigint := coalesce(k.open_from, 0); -- everything, unless a comparison says where to go on
  v_movement bigint; v_discharge bigint; v_last constant bigint := 9223372036854775807;
BEGIN
  SELECT array_agg(m.movement_ref) FILTER (WHERE o.received_at < s.period_to AND NOT EXISTS (
           SELECT 1 FROM vr.statement_line l WHERE l.movement_ref = m.movement_ref AND EXISTS (
                    SELECT 1 FROM vr.statement_in_force x WHERE x.statement_id = l.statement_id
                       AND x.perimeter_id = s.perimeter_id AND x.period_from <= s.period_from OFFSET 0) OFFSET 0)),
         min(m.db_seq) FILTER (WHERE o.received_at >= s.period_to)
    INTO movements, v_movement
    FROM (SELECT x.movement_ref, x.db_seq, x.first_observation_id
            FROM vr.statement_break b,
                 LATERAL (SELECT * FROM vr.external_movement y
                           WHERE y.perimeter_id = s.perimeter_id AND y.movement_ref = b.movement_ref OFFSET 0) x
           WHERE b.comparison_id = k.comparison_id AND b.kind = 'MISSING'
           UNION
          SELECT x.movement_ref, x.db_seq, x.first_observation_id FROM vr.external_movement x
           WHERE x.perimeter_id = s.perimeter_id AND x.db_seq BETWEEN v_from AND v_last) m,
         LATERAL (SELECT * FROM vr.observation r WHERE r.observation_id = m.first_observation_id OFFSET 0) o;
  SELECT array_agg(u.obligation) FILTER (WHERE u.arrived > coalesce(u.sent, 0)), min(u.open_from)
    INTO settlements, v_discharge
    FROM (SELECT b.movement_ref AS name FROM vr.statement_break b
           WHERE b.comparison_id = k.comparison_id AND b.kind = 'MISSING' AND b.recorded_event_type = 'SETTLEMENT'
           UNION
          SELECT d.obligation_id::text FROM vr.discharge d WHERE d.book_id = s.book_id AND d.db_seq BETWEEN v_from AND v_last
           UNION
          SELECT r.obligation_id::text FROM vr.external_movement x,
                 LATERAL (SELECT y.obligation_id FROM vr.payment_reversal y
                           WHERE y.journal_id = x.journal_id AND y.state = 'POSTED' OFFSET 0) r
           WHERE x.perimeter_id = s.perimeter_id AND x.db_seq BETWEEN v_from AND v_last AND x.classification = 'SETTLEMENT_REVERSAL') c,
         LATERAL vr.settlement_until(s, c.name) u;
  -- Only what this comparison has seen: whatever it could not see has a greater number.
  seen_until := greatest(
    (SELECT x.db_seq FROM vr.external_movement x WHERE x.perimeter_id = s.perimeter_id ORDER BY x.db_seq DESC LIMIT 1),
    (SELECT x.db_seq FROM vr.discharge x WHERE x.book_id = s.book_id ORDER BY x.db_seq DESC LIMIT 1),
    (SELECT x.db_seq FROM vr.statement x WHERE x.perimeter_id = s.perimeter_id ORDER BY x.db_seq DESC LIMIT 1));
  open_from := least(v_movement, v_discharge, seen_until + 1);
END $$;

-- ---------------------------------------------------------------------------------------------
-- What is outstanding
-- ---------------------------------------------------------------------------------------------

-- As in 0045, with what came back.
CREATE OR REPLACE FUNCTION vr.overdue_work(p_book uuid, p_at timestamptz, p_result_seconds integer)
RETURNS TABLE (kind text, order_id uuid, batch_id uuid, amount numeric, waiting_since timestamptz, facts jsonb,
               announced boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT w.kind, w.order_id, w.batch_id, w.amount, w.since, w.facts,
         CASE WHEN w.kind = 'SETTLEMENT' THEN EXISTS (SELECT 1 FROM vr.overdue_alert a WHERE a.batch_id = w.batch_id)
              ELSE EXISTS (SELECT 1 FROM vr.overdue_alert a
                            WHERE a.order_id = w.order_id AND a.kind = w.kind AND a.waiting_since = w.since) END
    FROM (SELECT 'RESULT' AS kind, o.order_id, NULL::uuid AS batch_id, o.amount, s.since, make_interval(secs => p_result_seconds) AS after,
                 jsonb_build_object('state', o.state, 'waiting_since', vr.utc_text(s.since), 'send_authorized',
                                    EXISTS (SELECT 1 FROM vr.send_authorization z WHERE z.instruction_id = i.instruction_id)) AS facts
            FROM vr.payment_order o
            JOIN vr.execution_instruction i ON i.order_id = o.order_id,
                 LATERAL (SELECT greatest(i.dispatch_committed_at,
                                          (SELECT max(k.corrected_at) FROM vr.debit_correction k
                                            WHERE k.instruction_id = i.instruction_id AND k.original_class = 'EXECUTION'))
                                   AS since) s
           WHERE o.book_id = p_book AND o.state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN')
          UNION ALL
          SELECT 'HOLD', o.order_id, NULL, r.principal_amount + r.fee_cap, r.expires_at, make_interval(secs => p_result_seconds),
                 jsonb_build_object('expired_at', vr.utc_text(r.expires_at))
            FROM vr.payment_order o
            JOIN vr.reservation r ON r.order_id = o.order_id
           WHERE o.book_id = p_book AND o.state = 'RESERVED'
          UNION ALL
          SELECT 'SETTLEMENT', NULL, b.batch_id, b.total - b.discharged_total - b.returned_total, b.due_at, make_interval(),
                 jsonb_build_object('state', b.state, 'total', b.total::text, 'due_at', vr.utc_text(b.due_at))
            FROM vr.book x
            JOIN vr.settlement_batch b ON b.tenant_id = x.tenant_id AND b.book_id = x.book_id
           WHERE x.book_id = p_book AND b.state IN ('APPROVED', 'COMMITTED', 'PARTIAL')) w
   WHERE w.since + w.after <= p_at
$$;

-- As in 0055, with what came back.
CREATE OR REPLACE FUNCTION vr.waiting_money(b vr.book, p_at timestamptz, p_review interval) RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT 'COLLECTION', 'collection', x.collection_id, vr.pending_money(x), 0::numeric, x.created_at,
         CASE WHEN n.look THEN 'operations' ELSE 'reconciliation' END, CASE WHEN n.look THEN 'INVESTIGATE' ELSE 'AWAIT_RELEASE' END,
         x.created_at + p_review, h.source, h.received_at,
         jsonb_build_object('received', x.amount::text, 'movement_ref', x.movement_ref, 'contradicted', x.contradiction_flag)
    FROM vr.collection x
    LEFT JOIN vr.external_movement m ON m.perimeter_id = x.perimeter_id AND m.movement_ref = x.movement_ref
    LEFT JOIN vr.observation h ON h.observation_id = m.first_observation_id,
         LATERAL (SELECT x.contradiction_flag OR x.created_at + p_review <= p_at AS look) n
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state = 'PROVISIONAL'
  UNION ALL
  SELECT 'RETURN', 'payment_reversal', x.reversal_id, x.amount, 0, x.reported_at, d.owner, d.action, x.reported_at + p_review,
         h.source, h.received_at,
         jsonb_build_object('state', x.state, 'order_id', x.order_id, 'obligation_id', x.obligation_id, 'movement_ref', x.movement_ref)
    FROM vr.payment_reversal x
    LEFT JOIN LATERAL (SELECT y.source, y.received_at FROM vr.payment_reversal_evidence e JOIN vr.observation y USING (observation_id)
                        WHERE e.reversal_id = x.reversal_id ORDER BY y.received_at DESC, y.observation_id LIMIT 1) h ON true,
         LATERAL (SELECT v.* FROM (VALUES
           (1, x.state = 'VALIDATING' AND EXISTS (SELECT 1 FROM vr.open_proposals((b).tenant_id, p_at) p
                                                   WHERE p.reversal_id = x.reversal_id), 'finance', 'AWAIT_APPROVAL'),
           (2, x.state = 'VALIDATING',             'finance',        'PROPOSE'),
           (3, x.reported_at + p_review <= p_at,   'operations',     'INVESTIGATE'),
           (4, true,                               'reconciliation', 'AWAIT_STATEMENT')
           ) AS v (line, holds, owner, action) WHERE v.holds ORDER BY v.line LIMIT 1) d
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state IN ('REPORTED', 'VALIDATING')
  UNION ALL
  SELECT 'SETTLEMENT', 'settlement_batch', x.batch_id, x.total - x.discharged_total - x.returned_total, 0, coalesce(x.committed_at, x.approved_at),
         d.owner, d.action, d.until, h.source, h.received_at,
         jsonb_build_object('state', x.state, 'total', x.total::text, 'due_at', vr.utc_text(x.due_at))
    FROM vr.settlement_batch x
    JOIN vr.approval_proposal q ON q.proposal_id = x.batch_id
    -- The last money that arrived for it.
    LEFT JOIN LATERAL (SELECT o.source, o.received_at FROM vr.obligation y
                         JOIN vr.discharge z ON z.obligation_id = y.obligation_id
                         JOIN vr.bank_receipt r ON r.receipt_id = z.receipt_id
                         JOIN vr.observation o ON o.observation_id = r.observation_id
                        WHERE y.settlement_batch_id = x.batch_id ORDER BY o.received_at DESC, o.observation_id LIMIT 1) h ON true,
         LATERAL (SELECT v.* FROM (VALUES
           (1, x.state = 'APPROVED' AND vr.restored_pending_inventory(q.authorization_epoch),
               'provisioning', 'AWAIT_RECOVERY', x.expires_at),
           -- Approved under an earlier epoch, a batch can no longer be committed (0030).
           (2, x.state = 'APPROVED' AND (x.expires_at <= p_at OR q.authorization_epoch IS DISTINCT FROM
                                          (SELECT e.current_epoch FROM vr.authority_epoch e)), 'finance', 'CANCEL', x.expires_at),
           (3, x.state = 'APPROVED', 'operations',     'COMMIT',        x.expires_at),
           (4, x.due_at <= p_at,     'operations',     'INVESTIGATE',   x.due_at),
           (5, true,                 'reconciliation', 'AWAIT_RECEIPT', x.due_at)
           ) AS v (line, holds, owner, action, until) WHERE v.holds ORDER BY v.line LIMIT 1) d
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state IN ('APPROVED', 'COMMITTED', 'PARTIAL')
  UNION ALL
  -- Money that no settlement waits for has no place to go.
  SELECT 'RECEIPT', 'bank_receipt', x.receipt_id, x.amount - x.allocated_total, 0, x.created_at,
         CASE WHEN n.owed THEN 'reconciliation' ELSE 'operations' END, CASE WHEN n.owed THEN 'ALLOCATE' ELSE 'INVESTIGATE' END,
         x.created_at + p_review, h.source, h.received_at,
         jsonb_build_object('received', x.amount::text, 'movement_ref', x.movement_ref)
    FROM vr.bank_receipt x JOIN vr.observation h ON h.observation_id = x.observation_id,
         LATERAL (SELECT EXISTS (SELECT 1 FROM vr.settlement_batch y WHERE y.tenant_id = (b).tenant_id AND y.book_id = (b).book_id
                                                                       AND y.state IN ('COMMITTED', 'PARTIAL')) AS owed) n
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.allocated_total < x.amount
  UNION ALL
  -- P0 has no command that gives frozen money back, so a person has to decide what becomes of it.
  SELECT 'FROZEN_FUNDS', 'journal', x.journal_id, e.amount, 0, x.recorded_at, 'operations', 'INVESTIGATE', x.recorded_at + p_review,
         NULL, NULL, jsonb_build_object('reason', x.evidence_ref)
    FROM vr.journal x
    JOIN vr.entry e ON e.journal_id = x.journal_id
    JOIN vr.account a ON a.account_id = e.account_id AND a.chart_code = 'M250'
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.journal_kind = 'J15'
$$;

-- As in 0060, with what came back.
CREATE OR REPLACE FUNCTION vr.merchant_work_of_book(t vr.tenant, b vr.book, p_at timestamptz, p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH w AS MATERIALIZED (
    -- The two intervals say when operations have to look, and nothing of what is the merchant's.
    SELECT x.subject_id AS order_id, x.next_action, x.waits_since, x.escalate_at AS until,
           row_number() OVER (ORDER BY x.escalate_at, x.waits_since, x.subject_id) AS place
      FROM vr.waiting_payments(t, b, p_at, interval '1 second', interval '1 second', true) x WHERE x.owner = 'merchant'),
  s AS MATERIALIZED (
    SELECT x.*, row_number() OVER (ORDER BY x.due_at, x.committed_at, x.batch_id) AS place
      FROM vr.settlement_batch x
     WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state IN ('COMMITTED', 'PARTIAL'))
  SELECT jsonb_build_object(
    'book_id', (b).book_id, 'asset_id', (b).asset_id,
    'payments', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'order_id', o.order_id, 'merchant_ref', o.merchant_ref, 'direction', o.direction, 'amount', o.amount::text,
               'fee_cap', o.fee_cap::text, 'method', y.method, 'destination_digest', y.destination_digest, 'next_action', w.next_action,
               'waits_since', vr.utc_text(w.waits_since), 'until', vr.utc_text(w.until), 'instruction_id', i.instruction_id,
               'payload_digest', i.payload_digest,
               'review', CASE WHEN w.next_action = 'APPROVE' THEN jsonb_build_object(
                           'high_value', r.high_value, 'new_beneficiary', r.new_beneficiary, 'over_velocity', r.over_velocity,
                           'over_beneficiary_velocity', r.over_beneficiary_velocity, 'possible_reissue', r.possible_reissue) END)
               ORDER BY w.place), '[]')
        FROM w JOIN vr.payment_order o ON o.order_id = w.order_id
               JOIN vr.execution_instruction i ON i.order_id = o.order_id
               LEFT JOIN vr.beneficiary_version y ON y.tenant_id = o.tenant_id AND y.beneficiary_version_id = o.beneficiary_version_id
               LEFT JOIN vr.payout_review r ON r.instruction_id = i.instruction_id
       WHERE w.place <= p_limit),
    'more_payments', greatest((SELECT count(*) FROM w) - p_limit, 0),
    'settlements', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'batch_id', s.batch_id, 'total', s.total::text, 'arrived', s.discharged_total::text, 'returned', s.returned_total::text,
               'outstanding', (s.total - s.discharged_total - s.returned_total)::text, 'sent_at', vr.utc_text(s.committed_at),
               'due_at', vr.utc_text(s.due_at), 'overdue', s.due_at <= p_at) ORDER BY s.place), '[]')
        FROM s WHERE s.place <= p_limit),
    'more_settlements', greatest((SELECT count(*) FROM s) - p_limit, 0))
$$;

-- As in 0036, with what came back: the ledger holds a batch whose money the bank sent back, also after a restore.
CREATE OR REPLACE FUNCTION vr.receipt_batch_held(r vr.recovery_receipt) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT bool_or(s.batch_id = r.batch_id AND s.book_id = r.book_id AND s.payload_digest = r.payload_digest
                 AND s.state IN ('COMMITTED', 'PARTIAL', 'RECEIVED', 'FAILED_PROVEN')
                 AND q.settlement_lines = r.settlement_lines
                 AND q.authorization_epoch IS NOT DISTINCT FROM r.authorization_epoch
                 AND ARRAY(SELECT o.obligation_id FROM vr.obligation o
                            WHERE o.settlement_batch_id = s.batch_id ORDER BY o.batch_line) = r.obligation_ids)
    FROM vr.settlement_batch s JOIN vr.approval_proposal q ON q.proposal_id = s.batch_id
   WHERE s.tenant_id = r.tenant_id
     AND (s.batch_id = r.batch_id
          OR s.batch_id IN (SELECT o.settlement_batch_id FROM vr.obligation o
                             WHERE o.tenant_id = r.tenant_id AND o.obligation_id = ANY (r.obligation_ids)))
$$;

-- As in 0056, with what came back.
CREATE OR REPLACE FUNCTION vr_api.recognize_observation(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; x vr.inbox; v_result jsonb; v_code text; v_message text;
BEGIN
  SELECT * INTO o FROM vr.observation WHERE observation_id = p_observation_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'observation is not in the caller''s scope';
  END IF;
  IF o.authenticity <> 'VERIFIED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'unverified evidence cannot produce a financial effect';
  END IF;
  BEGIN
    CASE o.assertion
      WHEN 'PREFUND_RECEIPT'    THEN v_result := vr_api.recognize_prefund(o.observation_id);
      WHEN 'COLLECTION_CREDIT'  THEN v_result := vr_api.recognize_collection(o.observation_id);
      WHEN 'COLLECTION_RELEASE' THEN v_result := vr_api.release_collection(o.observation_id);
      WHEN 'COLLECTION_FEE'     THEN v_result := vr_api.recognize_collection_fee(o.observation_id);
      WHEN 'EXECUTED'           THEN v_result := vr_api.recognize_execution(o.observation_id);
      WHEN 'NO_EXECUTION'       THEN v_result := vr_api.recognize_no_execution(o.observation_id);
      WHEN 'FEE'                THEN v_result := vr_api.recognize_fee(o.observation_id);
      WHEN 'BANK_CREDIT'        THEN v_result := vr_api.register_bank_receipt(o.observation_id);
      WHEN 'EXECUTION_REVERSAL' THEN v_result := vr_api.report_payment_reversal(o.observation_id);
      WHEN 'SETTLEMENT_REVERSAL' THEN v_result := vr_api.report_settlement_reversal(o.observation_id);
    END CASE;
  -- Only these speak of the evidence. Whatever else happens fails this command, and nothing is known of the evidence.
  EXCEPTION WHEN SQLSTATE 'VR403' OR SQLSTATE 'VR409' OR SQLSTATE 'VR412' OR SQLSTATE 'VR422' THEN
    GET STACKED DIAGNOSTICS v_code = RETURNED_SQLSTATE, v_message = MESSAGE_TEXT;
    UPDATE vr.inbox y SET attempts = y.attempts + 1, tried_at = clock_timestamp(), code = v_code, message = left(v_message, 1000)
     WHERE y.observation_id = o.observation_id AND y.state = 'OPEN';
  END;
  SELECT * INTO STRICT x FROM vr.inbox y WHERE y.observation_id = o.observation_id;
  -- Evidence that was acted on is not opened again by a repetition that the books contradict since they were corrected.
  RETURN jsonb_build_object('observation_id', o.observation_id, 'assertion', o.assertion, 'outcome',
           CASE WHEN x.state = 'CLOSED' THEN 'CLOSED' WHEN x.state = 'DONE' AND v_code IS NULL THEN 'ACTED'
                WHEN x.state = 'OPEN' AND vr.may_change(x.code) THEN 'WAITS' ELSE 'REFUSED' END)
      || CASE WHEN v_code IS NULL THEN jsonb_build_object('result', v_result)
              ELSE jsonb_build_object('refused', jsonb_build_object('code', v_code, 'message', v_message)) END;
END $$;

REVOKE ALL ON FUNCTION vr.assert_settlement_returns(), vr_api.report_settlement_reversal(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.report_settlement_reversal(uuid) TO vr_rt_reconciliation;
-- As in 0038: who may read a case without who decides it reads which settlement it is about as well.
GRANT SELECT (obligation_id) ON vr.payment_reversal TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
