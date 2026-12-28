-- 0053 — A payment holds its book for less. Whoever changes no money no longer waits for those who do.
--
-- Source: the evolution map, "p95 financial lock wait >50 ms or command SLO missed repeatedly at tested load" and what it asks for
-- then, "Profile locks, keep ordering and rerun concurrency properties"; the durable contracts, "one financial writer per
-- book", "A shared pool's serialization point is a measured resource", and "New creation, dispatch commitment and send
-- authorization check the current tenant execution control under a common lock boundary".
--
-- A book is held from the first look of a command until its commit is on the disk. At the declared load (npm run load) that
-- happened eight times for each payout: its acceptance, the commit of the dispatch, the authorisation of the send, the outcome
-- of the send, the execution, the fee, and once more for each of the last two when the statement showed them again. Half of it
-- was for nothing, and some of the rest took longer with each day of work:
--
--   * The outcome of a send moves no money. It holds the order and the instruction now, in the usual order, and not the book.
--     Everything else that looks at these two states either holds the same rows, or takes an acknowledged payment and one in
--     doubt for the same thing: a payment that may have been executed.
--   * What is recorded stays recorded. Evidence that says again what the books hold is answered from what is there, before any
--     lock. Evidence that says anything else goes on to the book, which decides as before.
--   * commit_dispatch takes a send key, and then hands out the payload for the first send in the same transaction. It is what
--     the two commands do one after the other, with nothing in between.
--   * How far the statements of an account are complete is written down when one comes in or is compared. Until now every
--     acceptance, commit and authorisation found it again, statement by statement, while it held the book.
--
-- The order of the locks stays what it was.

-- ---------------------------------------------------------------------------------------------
-- The outcome of a send
-- ---------------------------------------------------------------------------------------------

-- The rows of a payment, for a command that changes no money. In the same order as in lock_instruction_chain, so that the two
-- never wait for each other.
CREATE FUNCTION vr.lock_payment(p_tenant uuid, p_instruction uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_order uuid;
BEGIN
  SELECT i.order_id INTO v_order FROM vr.execution_instruction i WHERE i.instruction_id = p_instruction AND i.tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'instruction is not in the caller''s scope';
  END IF;
  PERFORM 1 FROM vr.payment_order WHERE order_id = v_order FOR UPDATE;
  PERFORM 1 FROM vr.execution_instruction WHERE instruction_id = p_instruction FOR UPDATE;
END $$;

CREATE OR REPLACE FUNCTION vr_api.record_dispatch_outcome(p_instruction_id uuid, p_outcome text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  v_ins vr.execution_instruction; v_order_state text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('ACKNOWLEDGED', 'UNKNOWN') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'outcome must be ACKNOWLEDGED or UNKNOWN';
  END IF;
  PERFORM vr.lock_payment(c.tenant_id, p_instruction_id);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;
  IF v_ins.state IN ('EXECUTED', 'NO_EXECUTION_PROVEN') THEN
    RETURN jsonb_build_object('instruction_id', p_instruction_id, 'state', v_ins.state, 'ignored', true);
  END IF;
  IF v_ins.state IN ('PREPARED', 'CANCELLED_BEFORE_DISPATCH') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'no dispatch commitment exists for this instruction';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.send_authorization WHERE instruction_id = p_instruction_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'a transport outcome needs a recorded send authorization';
  END IF;
  IF v_ins.state = p_outcome THEN
    RETURN jsonb_build_object('instruction_id', p_instruction_id, 'state', v_ins.state, 'replayed', true);
  END IF;
  v_order_state := CASE p_outcome WHEN 'ACKNOWLEDGED' THEN 'PROCESSING' ELSE 'UNKNOWN' END;
  UPDATE vr.execution_instruction SET state = p_outcome, updated_at = now() WHERE instruction_id = p_instruction_id;
  UPDATE vr.payment_order SET state = v_order_state, updated_at = now()
   WHERE order_id = v_ins.order_id AND state <> v_order_state;
  PERFORM vr.emit(c.tenant_id, 'order.' || lower(v_order_state), 'payment_order', v_ins.order_id,
                  jsonb_build_object('order_id', v_ins.order_id, 'state', v_order_state));
  RETURN jsonb_build_object('instruction_id', p_instruction_id, 'state', p_outcome, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- What is recorded already
-- ---------------------------------------------------------------------------------------------

-- What the books hold of a movement now: with the amount and the journal of its last correction.
CREATE FUNCTION vr.movement_now(p_perimeter uuid, p_ref text) RETURNS vr.external_movement
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement; k vr.prefund_correction; v_fee vr.fee_correction;
BEGIN
  SELECT * INTO m FROM vr.movement_in_force WHERE perimeter_id = p_perimeter AND movement_ref = p_ref;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  k := vr.latest_prefund_correction(p_perimeter, p_ref);
  IF k.proposal_id IS NOT NULL THEN
    m.amount := k.corrected_amount;
    m.journal_id := k.corrected_journal_id;
  END IF;
  IF m.classification = 'COLLECTION' THEN
    SELECT x.amount, x.credit_journal_id INTO STRICT m.amount, m.journal_id FROM vr.collection x
     WHERE x.perimeter_id = p_perimeter AND x.movement_ref = p_ref;
  END IF;
  IF m.direction = 'DEBIT' THEN
    SELECT * INTO v_fee FROM vr.fee_correction c
     WHERE c.perimeter_id = p_perimeter AND c.movement_ref = p_ref ORDER BY c.version DESC LIMIT 1;
    IF FOUND THEN
      m.amount := v_fee.corrected_amount;
      m.journal_id := coalesce(v_fee.corrected_fee_journal_id, v_fee.corrected_exception_journal_id);
    END IF;
    m.journal_id := vr.fee_journal(m.tenant_id, m.journal_id);
  END IF;
  RETURN m;
END $$;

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
     OR m.classification IN ('EXECUTION_REVERSAL', 'EXCEPTION_REVERSAL') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded with different facts', p_ref);
  END IF;
  RETURN m;
END $$;

-- The movement that this evidence reports, if the books hold it and the evidence says the same as the evidence that it was
-- recorded on, and the amount that is in force. Such a row is never taken back, so this needs no lock. Whatever differs, or is
-- not recorded yet, is for the command to decide while it holds the book.
CREATE FUNCTION vr.recorded_as_said(o vr.observation) RETURNS vr.external_movement
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement := vr.movement_now(o.perimeter_id, o.movement_ref);
BEGIN
  IF m.amount = o.amount AND m.asset_id = o.asset_id AND m.instruction_id IS NOT DISTINCT FROM vr.instruction_named(o.tenant_id, o)
     AND EXISTS (SELECT 1 FROM vr.observation f
                  WHERE f.observation_id = m.first_observation_id AND f.assertion = o.assertion
                    AND f.provider_execution_id IS NOT DISTINCT FROM o.provider_execution_id
                    AND f.related_movement_ref IS NOT DISTINCT FROM o.related_movement_ref
                    AND f.payer_ref IS NOT DISTINCT FROM o.payer_ref) THEN
    RETURN m;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION vr_api.recognize_prefund(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; m vr.external_movement; v_journal uuid;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'PREFUND_RECEIPT');
  m := vr.recorded_as_said(o);
  IF m.movement_ref IS NULL THEN
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
    m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'CREDIT', o.amount, NULL);
  END IF;
  IF m.movement_ref IS NOT NULL THEN
    IF m.classification <> 'PREFUND' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409',
        MESSAGE = format('external movement %s was already recorded with different facts', o.movement_ref);
    END IF;
    RETURN jsonb_build_object('journal_id', m.journal_id, 'replayed', true);
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J01', 'prefund:' || o.perimeter_id || ':' || o.movement_ref,
    ARRAY['P100', 'M200'], ARRAY['D', 'C'], ARRAY[o.amount, o.amount], p_evidence_ref => o.observation_id::text);
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'CREDIT', o.amount, o.asset_id, 'PREFUND', o.observation_id, v_journal);
  PERFORM vr.emit(c.tenant_id, 'prefund.recognized', 'book', v_book.book_id,
                  jsonb_build_object('book_id', v_book.book_id, 'amount', o.amount::text, 'journal_id', v_journal));
  RETURN jsonb_build_object('journal_id', v_journal, 'replayed', false);
END $$;

CREATE OR REPLACE FUNCTION vr_api.recognize_collection(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; m vr.external_movement; v_journal uuid; v_collection uuid := gen_random_uuid();
  v_col vr.collection;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'COLLECTION_CREDIT');
  m := vr.recorded_as_said(o);
  IF m.movement_ref IS NULL THEN
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
    m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'CREDIT', o.amount, NULL);
  END IF;
  IF m.movement_ref IS NOT NULL THEN
    SELECT * INTO v_col FROM vr.collection x WHERE x.perimeter_id = o.perimeter_id AND x.movement_ref = o.movement_ref;
    IF m.classification <> 'COLLECTION' OR v_col.payer_ref <> o.payer_ref THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409',
        MESSAGE = format('external movement %s was already recorded with different facts', o.movement_ref);
    END IF;
    RETURN jsonb_build_object('collection_id', v_col.collection_id, 'journal_id', m.journal_id, 'replayed', true);
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J02', 'collection:' || o.perimeter_id || ':' || o.movement_ref,
    ARRAY['P110', 'M210'], ARRAY['D', 'C'], ARRAY[o.amount, o.amount],
    p_reference => v_collection, p_evidence_ref => o.observation_id::text);
  INSERT INTO vr.collection (collection_id, tenant_id, book_id, perimeter_id, movement_ref, amount, payer_ref, credit_journal_id)
  VALUES (v_collection, c.tenant_id, v_book.book_id, o.perimeter_id, o.movement_ref, o.amount, o.payer_ref, v_journal);
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'CREDIT', o.amount, o.asset_id, 'COLLECTION', o.observation_id, v_journal);
  PERFORM vr.emit(c.tenant_id, 'collection.recognized', 'collection', v_collection,
                  jsonb_build_object('collection_id', v_collection, 'state', 'PROVISIONAL'));
  RETURN jsonb_build_object('collection_id', v_collection, 'journal_id', v_journal, 'replayed', false);
END $$;

CREATE OR REPLACE FUNCTION vr_api.recognize_collection_fee(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_col vr.collection; m vr.external_movement;
  k vr.fee_correction; v_kind text; v_journal uuid; v_outcome text; v_class text;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'COLLECTION_FEE');
  m := vr.recorded_as_said(o);
  IF m.movement_ref IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'journal_id', m.journal_id, 'replayed', true);
  END IF;
  v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  SELECT * INTO v_col FROM vr.collection
  WHERE tenant_id = c.tenant_id AND perimeter_id = o.perimeter_id AND movement_ref = o.related_movement_ref FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'fee evidence refers to a collection that is not recorded';
  END IF;
  m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, NULL);
  IF m.movement_ref IS NOT NULL THEN
    PERFORM vr.require_same_debit(m, o);
    RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'journal_id', m.journal_id, 'replayed', true);
  END IF;
  k.book_id := v_book.book_id;
  k.collection_id := v_col.collection_id;
  k.corrected_amount := 0;
  k.corrected_exception := 0;
  v_kind := vr.collection_fee_kind(k, o.amount);
  IF v_kind IS NOT NULL THEN
    v_journal := vr.post_journal(c.tenant_id, v_book.book_id, v_kind,
      'collection-fee:' || o.perimeter_id || ':' || o.movement_ref, vr.fee_accounts(v_kind), ARRAY['D', 'C'],
      ARRAY[o.amount, o.amount], p_reference => v_col.collection_id, p_evidence_ref => o.observation_id::text);
    v_outcome := 'FEE_RECORDED'; v_class := 'COLLECTION_FEE';
  ELSE
    v_journal := vr.external_debit_exception(c.tenant_id, v_book.book_id, o.amount,
      'exception:' || o.perimeter_id || ':' || o.movement_ref, 'FEE_ABOVE_AVAILABLE', NULL, o.observation_id);
    v_outcome := 'FEE_EXCEPTION'; v_class := 'EXCEPTION';
  END IF;
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_class, o.observation_id, v_journal);
  RETURN jsonb_build_object('outcome', v_outcome, 'journal_id', v_journal, 'replayed', false);
END $$;

CREATE OR REPLACE FUNCTION vr_api.recognize_execution(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  m vr.external_movement; v_instruction uuid; v_journal uuid; v_outcome text; v_waiting jsonb;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'EXECUTED');
  m := vr.recorded_as_said(o);
  IF m.movement_ref IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'classification', m.classification, 'journal_id', m.journal_id,
      'order_id', (SELECT i.order_id FROM vr.execution_instruction i WHERE i.instruction_id = m.instruction_id), 'replayed', true);
  END IF;
  v_instruction := vr.instruction_named(c.tenant_id, o);
  IF v_instruction IS NULL THEN
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
    v_instruction := vr.instruction_named(c.tenant_id, o);
  END IF;
  IF v_instruction IS NOT NULL THEN
    v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
    IF v_book.asset_id <> o.asset_id THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'observation asset does not match the instruction';
    END IF;
    SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
    SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
    SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  END IF;

  m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, v_instruction);
  IF m.movement_ref IS NOT NULL THEN
    PERFORM vr.require_same_debit(m, o);
    RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'classification', m.classification,
                              'journal_id', m.journal_id, 'order_id', v_order.order_id, 'replayed', true);
  END IF;

  IF v_instruction IS NULL THEN
    v_waiting := vr.await_reconstruction(v_book, o);
    IF v_waiting IS NOT NULL THEN
      RETURN v_waiting;
    END IF;
    v_outcome := 'UNKNOWN_IDENTITY_DEBIT';
  ELSIF v_ins.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') AND v_res.principal_state = 'IN_FLIGHT' THEN
    IF o.amount = v_ins.amount THEN
      -- A statement shows money that moved. What a callback or a query says of a payment may still change. Below, a report that
      -- contradicts the books stops them at once, final or not.
      IF o.source <> 'STATEMENT' AND NOT vr.guaranteed(v_ins, 'EXECUTION_IS_FINAL') THEN
        RAISE EXCEPTION USING ERRCODE = 'VR412',
          MESSAGE = 'an execution reported through this integration is not known to be final: the statement decides';
      END IF;
      v_journal := vr.record_execution(v_ins, 'execution:' || v_ins.instruction_id || CASE WHEN EXISTS (
          SELECT 1 FROM vr.debit_correction k WHERE k.instruction_id = v_ins.instruction_id AND k.original_class = 'EXECUTION')
        THEN ':' || o.observation_id ELSE '' END, o.observation_id);
      INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                        classification, first_observation_id, journal_id)
      VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_ins.instruction_id,
              'EXECUTION', o.observation_id, v_journal);
      RETURN jsonb_build_object('outcome', 'EXECUTED', 'journal_id', v_journal, 'order_id', v_order.order_id,
                                'replayed', false);
    END IF;
    v_outcome := 'AMOUNT_MISMATCH';
  ELSIF v_ins.state = 'EXECUTED' THEN
    v_outcome := 'EXTRA_DEBIT';
  ELSIF v_ins.state = 'NO_EXECUTION_PROVEN' THEN
    v_outcome := 'CONTRADICTS_NO_EXECUTION';
  ELSIF v_ins.state = 'PREPARED' AND vr.restored_pending_inventory(v_ins.authorization_epoch) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'this instruction was restored from a backup: its dispatch receipt is reconstructed first, then this '
                'evidence is recognised (the observation stays recorded)';
  ELSE
    v_outcome := 'UNDISPATCHED_IDENTITY_DEBIT';
  END IF;

  v_journal := vr.external_debit_exception(c.tenant_id, v_book.book_id, o.amount,
    'exception:' || o.perimeter_id || ':' || o.movement_ref, v_outcome, v_order.order_id, o.observation_id);
  IF v_order.order_id IS NOT NULL THEN
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = v_order.order_id;
    IF v_outcome = 'CONTRADICTS_NO_EXECUTION' AND v_order.direction = 'REFUND' THEN
      UPDATE vr.collection SET contradiction_flag = true, updated_at = now()
       WHERE collection_id = v_order.refund_of_collection_id;
    END IF;
  END IF;
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_instruction,
          'EXCEPTION', o.observation_id, v_journal);
  RETURN jsonb_build_object('outcome', v_outcome, 'journal_id', v_journal, 'order_id', v_order.order_id,
                            'book_frozen', true, 'replayed', false);
END $$;

CREATE OR REPLACE FUNCTION vr_api.recognize_fee(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  m vr.external_movement; v_instruction uuid;
  v_consumed numeric; v_released numeric; v_excess numeric;
  v_j08 uuid; v_j09 uuid; v_jx uuid; v_waiting jsonb;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'FEE');
  m := vr.recorded_as_said(o);
  IF m.movement_ref IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'journal_id', m.journal_id, 'replayed', true)
      || CASE WHEN m.instruction_id IS NULL THEN '{}' ELSE jsonb_build_object('order_id',
           (SELECT i.order_id FROM vr.execution_instruction i WHERE i.instruction_id = m.instruction_id)) END;
  END IF;
  v_instruction := vr.instruction_named(c.tenant_id, o);
  IF v_instruction IS NULL THEN
    IF o.amount = 0 THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'fee evidence names an unknown execution identity';
    END IF;
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
    v_instruction := vr.instruction_named(c.tenant_id, o);
  END IF;
  IF v_instruction IS NULL THEN
    m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, NULL);
    IF m.movement_ref IS NOT NULL THEN
      PERFORM vr.require_same_debit(m, o);
      RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'journal_id', m.journal_id, 'replayed', true);
    END IF;
    v_waiting := vr.await_reconstruction(v_book, o);
    IF v_waiting IS NOT NULL THEN
      RETURN v_waiting;
    END IF;
    v_jx := vr.external_debit_exception(c.tenant_id, v_book.book_id, o.amount,
      'exception:' || o.perimeter_id || ':' || o.movement_ref, 'UNKNOWN_IDENTITY_FEE', NULL, o.observation_id);
    INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id,
                                      classification, first_observation_id, journal_id)
    VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, 'EXCEPTION', o.observation_id, v_jx);
    RETURN jsonb_build_object('outcome', 'UNKNOWN_IDENTITY_FEE', 'journal_id', v_jx, 'book_frozen', true, 'replayed', false);
  END IF;

  v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
  IF v_book.asset_id <> o.asset_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'observation asset does not match the instruction';
  END IF;
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  IF v_ins.state IN ('PREPARED', 'CANCELLED_BEFORE_DISPATCH') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'fee evidence needs a dispatched instruction';
  END IF;
  IF o.movement_ref IS NOT NULL THEN
    m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, v_instruction);
    IF m.movement_ref IS NOT NULL THEN
      PERFORM vr.require_same_debit(m, o);
      RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'journal_id', m.journal_id,
                                'order_id', v_order.order_id, 'replayed', true);
    END IF;
  END IF;

  IF v_res.fee_state = 'RESOLVED' THEN
    IF o.amount = 0 THEN
      IF v_res.fee_consumed = 0 AND v_res.fee_excess = 0 THEN
        RETURN jsonb_build_object('outcome', 'FEE_RESOLVED', 'consumed', '0', 'released', v_res.fee_released::text,
                                  'excess', '0', 'order_id', v_order.order_id, 'replayed', true);
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the attempt fee was already resolved with a different amount';
    END IF;
    -- A distinct additional fee debit after resolution is an unexpected external charge.
    v_jx := vr.external_debit_exception(c.tenant_id, v_book.book_id, o.amount,
      'exception:' || o.perimeter_id || ':' || o.movement_ref, 'EXTRA_FEE_DEBIT', v_order.order_id, o.observation_id);
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = v_order.order_id;
    INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                      classification, first_observation_id, journal_id)
    VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_instruction,
            'EXCEPTION', o.observation_id, v_jx);
    RETURN jsonb_build_object('outcome', 'EXTRA_FEE_DEBIT', 'journal_id', v_jx, 'order_id', v_order.order_id,
                              'book_frozen', true, 'replayed', false);
  END IF;

  v_consumed := least(o.amount, v_res.fee_cap);
  v_released := v_res.fee_cap - v_consumed;
  v_excess := o.amount - v_consumed;
  IF v_consumed > 0 THEN
    v_j08 := vr.post_journal(c.tenant_id, v_book.book_id, 'J08', 'fee:' || v_ins.instruction_id,
      ARRAY['M220', 'P120'], ARRAY['D', 'C'], ARRAY[v_consumed, v_consumed],
      p_order => v_order.order_id, p_evidence_ref => o.observation_id::text);
  END IF;
  IF v_released > 0 THEN
    v_j09 := vr.post_journal(c.tenant_id, v_book.book_id, 'J09', 'fee-release:' || v_ins.instruction_id,
      ARRAY['P100', 'M220', 'P120', 'M200'], ARRAY['D', 'D', 'C', 'C'],
      ARRAY[v_released, v_released, v_released, v_released],
      p_order => v_order.order_id, p_evidence_ref => o.observation_id::text);
  END IF;
  IF v_excess > 0 THEN
    v_jx := vr.external_debit_exception(c.tenant_id, v_book.book_id, v_excess,
      'fee-excess:' || v_ins.instruction_id, 'FEE_ABOVE_CAP', v_order.order_id, o.observation_id);
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = v_order.order_id;
  END IF;
  UPDATE vr.reservation SET fee_state = 'RESOLVED', fee_consumed = v_consumed, fee_released = v_released,
         fee_excess = v_excess, fee_journal_id = coalesce(v_j08, v_j09, v_jx), updated_at = now()
   WHERE reservation_id = v_res.reservation_id;
  IF o.movement_ref IS NOT NULL THEN
    INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                      classification, first_observation_id, journal_id)
    VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_instruction,
            'EXECUTION_FEE', o.observation_id, coalesce(v_j08, v_jx));
  END IF;
  PERFORM vr.emit(c.tenant_id, 'fee.resolved', 'payment_order', v_order.order_id,
                  jsonb_build_object('order_id', v_order.order_id, 'consumed', v_consumed::text,
                                     'released', v_released::text, 'excess', v_excess::text));
  RETURN jsonb_build_object('outcome', CASE WHEN v_excess > 0 THEN 'FEE_ABOVE_CAP' ELSE 'FEE_RESOLVED' END,
                            'consumed', v_consumed::text, 'released', v_released::text, 'excess', v_excess::text,
                            'fee_journal_id', v_j08, 'release_journal_id', v_j09, 'exception_journal_id', v_jx,
                            'order_id', v_order.order_id, 'book_frozen', v_excess > 0, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- How far the statements of an account are complete
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.statement_progress (
  perimeter_id uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL,
  last_from    timestamptz,
  until        timestamptz,
  CHECK ((last_from IS NULL) = (until IS NULL) AND last_from < until),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id)
);
COMMENT ON TABLE vr.statement_progress IS
  'How far the statements of an account are complete from the first one on: each of them in its last version, compared without '
  'a gap, and begun where the one before it ended. last_from and until are the beginning and the end of the last of them. '
  'vr.statement_chain shows the same with every statement.';

-- What a statement that begins at p_from changes when it comes in or is compared. Those before it stay as they are; from there
-- on each one is looked at, until one is not complete. The caller holds the book.
CREATE FUNCTION vr.follow_statements(p_tenant uuid, p_perimeter uuid, p_from timestamptz) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k vr.statement_progress; s vr.statement; v_state text; v_next timestamptz; v_until timestamptz;
  v_from timestamptz := '-infinity'; -- a value for a statement that is not there, so that the search below is one by index
BEGIN
  SELECT * INTO k FROM vr.statement_progress p WHERE p.perimeter_id = p_perimeter;
  IF p_from > k.last_from THEN
    v_from := k.last_from;
    v_until := k.until;
  ELSIF k.last_from IS NOT NULL THEN
    SELECT * INTO s FROM vr.statement x
     WHERE x.perimeter_id = p_perimeter AND x.period_from < p_from ORDER BY x.period_from DESC, x.version DESC LIMIT 1;
    IF FOUND THEN
      v_from := s.period_from;
      v_until := s.period_to;
    END IF;
  END IF;
  LOOP
    SELECT x.period_from INTO v_next FROM vr.statement x
     WHERE x.perimeter_id = p_perimeter AND x.period_from > v_from ORDER BY x.period_from LIMIT 1;
    EXIT WHEN NOT FOUND OR v_next <> v_until;
    SELECT * INTO s FROM vr.statement x
     WHERE x.perimeter_id = p_perimeter AND x.period_from = v_next ORDER BY x.version DESC LIMIT 1;
    SELECT x.state INTO v_state FROM vr.statement_comparison x WHERE x.statement_id = s.statement_id ORDER BY x.run_no DESC LIMIT 1;
    EXIT WHEN NOT FOUND OR v_state = 'INCOMPLETE';
    v_from := s.period_from;
    v_until := s.period_to;
  END LOOP;
  v_from := nullif(v_from, '-infinity');
  IF (v_from, v_until) IS DISTINCT FROM (k.last_from, k.until) THEN
    INSERT INTO vr.statement_progress AS p (perimeter_id, tenant_id, last_from, until)
    VALUES (p_perimeter, p_tenant, v_from, v_until)
        ON CONFLICT (perimeter_id) DO UPDATE SET last_from = EXCLUDED.last_from, until = EXCLUDED.until;
  END IF;
END $$;

CREATE FUNCTION vr.follow_statement() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM vr.book b WHERE b.book_id = NEW.book_id FOR UPDATE;
  PERFORM vr.follow_statements(s.tenant_id, s.perimeter_id, s.period_from) FROM vr.statement s WHERE s.statement_id = NEW.statement_id;
  RETURN NULL;
END $$;
CREATE TRIGGER came_in AFTER INSERT ON vr.statement FOR EACH ROW EXECUTE FUNCTION vr.follow_statement();
CREATE TRIGGER compared AFTER INSERT ON vr.statement_comparison FOR EACH ROW EXECUTE FUNCTION vr.follow_statement();

-- The statements of before. The owner is bound by row security like everybody, so it is lifted for this one statement, as in
-- 0051; no one else sees that, because the tables stay locked until the migration is committed.
ALTER TABLE vr.statement NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.statement_comparison NO FORCE ROW LEVEL SECURITY;
INSERT INTO vr.statement_progress (perimeter_id, tenant_id, last_from, until)
SELECT y.perimeter_id, y.tenant_id, max(y.period_from), max(y.period_to)
  FROM (SELECT z.*, bool_and(z.complete) OVER (PARTITION BY z.perimeter_id ORDER BY z.period_from) AS so_far
          FROM (SELECT s.perimeter_id, s.tenant_id, s.period_from, s.period_to,
                       coalesce(k.state <> 'INCOMPLETE', false)
                       AND coalesce(lag(s.period_to) OVER (PARTITION BY s.perimeter_id ORDER BY s.period_from) = s.period_from, true)
                         AS complete
                  FROM (SELECT DISTINCT ON (x.perimeter_id, x.period_from) x.* FROM vr.statement x
                         ORDER BY x.perimeter_id, x.period_from, x.version DESC) s
                  LEFT JOIN LATERAL (SELECT c.state FROM vr.statement_comparison c
                                      WHERE c.statement_id = s.statement_id ORDER BY c.run_no DESC LIMIT 1) k ON true) z) y
 WHERE y.so_far
 GROUP BY y.perimeter_id, y.tenant_id;
ALTER TABLE vr.statement FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.statement_comparison FORCE ROW LEVEL SECURITY;

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.statement_progress FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('last_from', 'until');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.statement_progress FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.statement_progress ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.statement_progress FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.statement_progress AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));
REVOKE ALL ON vr.statement_progress FROM PUBLIC;

-- No statement counts as complete while the processor is not known to leave nothing out of them (0048).
CREATE FUNCTION vr.statements_complete(p_perimeter uuid, OUT last_from timestamptz, OUT until timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p.last_from, p.until FROM vr.statement_progress p
   WHERE p.perimeter_id = p_perimeter
     AND (vr.integration_known(p_perimeter, NULL)).guarantees->>'STATEMENT_IS_COMPLETE' = 'YES'
$$;

CREATE OR REPLACE FUNCTION vr.statement_coverage(b vr.book, p_at timestamptz, OUT complete_until timestamptz, OUT alert_at timestamptz,
                                      OUT stops_at timestamptz, OUT level text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.complete_until, t.alert_at, t.stops_at,
         CASE WHEN p_at >= t.stops_at THEN 'STOPPED' WHEN p_at >= t.alert_at THEN 'LATE' ELSE 'CURRENT' END
    FROM (SELECT c.until AS complete_until, f.since + make_interval(secs => b.statement_alert_seconds) AS alert_at,
                 f.since + make_interval(secs => b.statement_stop_seconds) AS stops_at
            FROM vr.statements_complete(b.perimeter_id) c,
                 LATERAL (SELECT coalesce(c.until, (SELECT min(m.recorded_at) FROM vr.external_movement m
                                                              WHERE m.perimeter_id = b.perimeter_id)) AS since) f) t
$$;

-- What the statements say of a payment asks for each line that names it whether its statement is one of them.
DROP FUNCTION vr.payment_movements(vr.execution_instruction, uuid, uuid[], timestamptz);
DROP FUNCTION vr.payment_claims(vr.execution_instruction, uuid, text[], boolean, uuid[], timestamptz);

CREATE FUNCTION vr.payment_movements(i vr.execution_instruction, p_account uuid, p_last_from timestamptz, p_until timestamptz)
RETURNS TABLE (movement_ref text, observation_id uuid, event_type text, disputed boolean, amount numeric, returned numeric,
               statement text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH heard AS MATERIALIZED (  -- the debits that the processor's callbacks and exports name for this payment
    SELECT DISTINCT CASE o.assertion WHEN 'EXECUTION_REVERSAL' THEN o.related_movement_ref ELSE o.movement_ref END AS movement_ref
      FROM vr.observation o
     WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id = i.provider_execution_id
       AND o.perimeter_id = p_account AND o.authenticity = 'VERIFIED'),
  taken AS MATERIALIZED (
    SELECT m.movement_ref, m.journal_id FROM vr.movement_in_force m
     WHERE m.perimeter_id = p_account AND m.instruction_id = i.instruction_id
    UNION ALL
    SELECT m.movement_ref, m.journal_id
      FROM heard h, LATERAL (SELECT * FROM vr.movement_in_force x
                              WHERE x.perimeter_id = p_account AND x.movement_ref = h.movement_ref OFFSET 0) m
     WHERE m.instruction_id IS NULL AND m.classification = 'EXCEPTION'),
  returned AS MATERIALIZED (
    SELECT b.debit_journal_id AS journal_id, b.movement_ref, b.amount
      FROM taken t JOIN vr.payment_reversal b ON b.debit_journal_id = t.journal_id AND b.state = 'POSTED')
  SELECT m.movement_ref, m.first_observation_id, r.event_type, m.classification = 'EXCEPTION', r.amount,
         (SELECT coalesce(sum(b.amount), 0) FROM returned b WHERE b.journal_id = m.journal_id),
         CASE WHEN l.same THEN 'SHOWN' WHEN NOT l.same THEN 'DIFFERENT' WHEN r.received_at < p_until THEN 'MISSING'
              ELSE 'AWAITED' END
    -- One lookup for each movement of the payment, whatever else the account has seen.
    FROM (SELECT t.movement_ref FROM taken t UNION SELECT b.movement_ref FROM returned b) x,
         LATERAL (SELECT * FROM vr.movement_in_force y
                   WHERE y.perimeter_id = p_account AND y.movement_ref = x.movement_ref OFFSET 0) m,
         LATERAL (SELECT * FROM vr.recorded_movement y
                   WHERE y.perimeter_id = p_account AND y.movement_ref = x.movement_ref OFFSET 0) r,
         LATERAL (SELECT bool_and((y.event_type, y.direction, y.amount) = (r.event_type, r.direction, r.amount)
                                  AND coalesce(y.related_ref = r.related_ref, true)) AS same
                    FROM vr.statement_line y
                   WHERE y.movement_ref = x.movement_ref AND EXISTS (
                           SELECT 1 FROM vr.statement_in_force s WHERE s.statement_id = y.statement_id
                              AND s.perimeter_id = p_account AND s.period_from <= p_last_from OFFSET 0)) l
$$;

CREATE FUNCTION vr.payment_claims(i vr.execution_instruction, p_account uuid, p_refs text[], p_unpaid boolean,
                                  p_last_from timestamptz)
RETURNS TABLE (movement_ref text, shown boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH heard AS MATERIALIZED (
    SELECT e.debit, e.received_at, e.authenticity = 'VERIFIED' AS verified
      FROM (SELECT o.*, CASE o.assertion WHEN 'EXECUTION_REVERSAL' THEN o.related_movement_ref ELSE o.movement_ref END AS debit
              FROM vr.observation o
             WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id = i.provider_execution_id
               AND o.perimeter_id = p_account AND o.assertion IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')) e
     WHERE e.debit IS NOT NULL
       AND (e.debit <> ALL (p_refs)
            OR (e.movement_ref = ANY (p_refs)
                AND NOT vr.movement_recorded_as(p_account, e.movement_ref, e.assertion, e.amount)))),
  named AS MATERIALIZED (  -- lines that name the payment or one of its debits, and lines of the debits reported for it
    SELECT l FROM vr.statement_line l
     WHERE l.event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL') AND l.related_ref = ANY (p_refs || i.provider_execution_id::text)
    UNION ALL
    SELECT l FROM vr.statement_line l
     WHERE l.event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL') AND l.movement_ref = ANY (ARRAY(SELECT h.debit FROM heard h))
       AND NOT EXISTS (
             SELECT 1 FROM vr.recorded_movement r
              WHERE r.perimeter_id = p_account AND r.movement_ref = l.movement_ref
                AND (r.related_ref = l.related_ref
                     OR r.movement_ref <> ALL (ARRAY(SELECT h.debit FROM heard h WHERE h.verified))) OFFSET 0)),
  -- The statements that can show a debit of the payment and not say whose it is: from the one in which it was sent, if it ever
  -- was, to the first complete one after its result. Up to p_last_from each begins where the one before it ends.
  period AS MATERIALIZED (
    SELECT CASE WHEN a.sent_after IS NOT NULL THEN
             coalesce((SELECT c.period_from FROM vr.statement c
                        WHERE c.perimeter_id = p_account AND c.period_from <= p_last_from AND c.period_from <= a.sent_after
                        ORDER BY c.period_from DESC LIMIT 1), '-infinity') END AS first,
           coalesce((SELECT c.period_from FROM vr.statement c
                      WHERE c.perimeter_id = p_account AND c.period_from <= p_last_from
                        AND c.period_from > greatest(i.terminal_at, vr.payment_restored_at(i))
                      ORDER BY c.period_from LIMIT 1), 'infinity') AS last,
           a.sent_after
      FROM (SELECT CASE WHEN EXISTS (SELECT 1 FROM vr.recovery_receipt r
                                      WHERE r.tenant_id = i.tenant_id AND r.instruction_id = i.instruction_id
                                        AND r.outcome IN ('RECONSTRUCTED', 'MISSING_IDENTITY')) THEN '-infinity'
                        ELSE i.dispatch_committed_at - interval '1 hour' END AS sent_after OFFSET 0) a)
  SELECT h.debit, false FROM heard h WHERE NOT coalesce(h.received_at < p_last_from, false)
  UNION ALL
  SELECT (n.l).movement_ref, coalesce(s.period_from <= p_last_from, false)
    FROM named n, LATERAL (SELECT x.period_from FROM vr.statement_in_force x
                            WHERE x.statement_id = (n.l).statement_id AND x.perimeter_id = p_account OFFSET 0) s
   WHERE (n.l).movement_ref <> ALL (p_refs) AND NOT vr.return_waits(p_account, n.l)
  UNION ALL
  SELECT l.movement_ref, false
    FROM (SELECT * FROM vr.statement x
           WHERE x.perimeter_id = p_account AND x.period_from >= (SELECT p.first FROM period p)
             AND x.period_from <= (SELECT p.last FROM period p) OFFSET 0) s,
         LATERAL (SELECT * FROM vr.statement_line x
                   WHERE x.statement_id = s.statement_id AND x.event_type = 'EXECUTED' AND x.related_ref IS NULL OFFSET 0) l
   WHERE p_unpaid AND s.period_to > (SELECT p.sent_after FROM period p)
     AND NOT EXISTS (SELECT 1 FROM vr.statement n
                      WHERE n.perimeter_id = p_account AND n.period_from = s.period_from AND n.version > s.version)
     AND l.direction = 'DEBIT' AND l.amount BETWEEN i.amount AND i.amount + i.fee_cap
     AND NOT EXISTS (SELECT 1 FROM vr.external_movement m WHERE m.perimeter_id = p_account AND m.movement_ref = l.movement_ref OFFSET 0)
$$;

CREATE OR REPLACE FUNCTION vr.payment_account(i vr.execution_instruction, p_account uuid)
RETURNS TABLE (until timestamptz, last_from timestamptz, moved boolean, debited numeric, returned numeric, disputed numeric,
               fee_disputed numeric, excepted boolean, open boolean, shown boolean, contradicted boolean, claimed boolean,
               unrecorded boolean, incidents uuid[])
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.until, s.last_from, cardinality(m.refs) > 0, m.debited, m.returned, m.disputed, m.fee_disputed, m.excepted, m.open,
         m.shown, m.contradicted, cardinality(k.refs) > 0, k.shown,
         ARRAY(SELECT f.incident_id FROM vr.financial_incident f
                WHERE f.tenant_id = i.tenant_id AND f.observation_id = ANY (m.evidence)
               UNION
               SELECT f.incident_id
                 FROM vr.statement_break b JOIN vr.statement_comparison c ON c.comparison_id = b.comparison_id
                 JOIN vr.statement x ON x.statement_id = c.statement_id
                 JOIN vr.financial_incident f ON f.comparison_id = b.comparison_id
                WHERE x.perimeter_id = p_account AND b.kind <> 'WAITING'
                  AND (b.movement_ref = ANY (m.refs || k.refs) OR b.related_ref = ANY (m.refs || i.provider_execution_id::text)))
    FROM vr.statements_complete(p_account) s,
         LATERAL (SELECT coalesce(array_agg(x.movement_ref), '{}') AS refs,
                         coalesce(array_agg(x.observation_id), '{}') AS evidence,
                         coalesce(bool_and(x.statement = 'SHOWN'), true) AS shown,
                         coalesce(bool_or(x.statement IN ('MISSING', 'DIFFERENT')), false) AS contradicted,
                         coalesce(bool_or(x.disputed), false) AS excepted,
                         coalesce(bool_or(x.disputed AND x.amount > x.returned), false) AS open,
                         coalesce(sum(x.amount) FILTER (WHERE x.event_type = 'EXECUTED'), 0) AS debited,
                         coalesce(sum(x.returned) FILTER (WHERE x.event_type = 'EXECUTED'), 0) AS returned,
                         coalesce(sum(x.amount - x.returned)
                                    FILTER (WHERE x.disputed AND x.event_type = 'EXECUTED'), 0) AS disputed,
                         coalesce(sum(x.amount - x.returned)
                                    FILTER (WHERE x.disputed AND x.event_type = 'FEE'), 0) AS fee_disputed
                    FROM vr.payment_movements(i, p_account, s.last_from, s.until) x) m,
         LATERAL (SELECT coalesce(array_agg(x.movement_ref), '{}') AS refs, coalesce(bool_or(x.shown), false) AS shown
                    FROM vr.payment_claims(i, p_account, m.refs, p_account = i.perimeter_id AND i.terminal_at IS NOT NULL
                                                                 AND m.debited = m.returned, s.last_from) x) k
$$;

DROP FUNCTION vr.complete_statements(uuid);

-- An account may have many more statements than the others, and what is looked for above is one of them, by its date. Of an
-- account of average size a plan that is kept for all values expects one or two in any case, and then it reads all that there
-- are and sorts them. As for the merchant and for a channel in 0051.
ALTER TABLE vr.statement ALTER COLUMN perimeter_id SET (n_distinct = 1);
ANALYZE vr.statement;
-- Of those that end after some time such a plan expects a third of all now, and reads the table. One statement at a time is
-- compared, so its check is planned for its own dates.
ALTER FUNCTION vr.statement_gaps(vr.statement) SET plan_cache_mode = force_custom_plan;

-- ---------------------------------------------------------------------------------------------
-- The commit of a dispatch and its first send
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr_api.commit_dispatch(uuid);

CREATE FUNCTION vr_api.commit_dispatch(p_instruction_id uuid, p_send_key text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  v_epoch bigint; v_tenant vr.tenant; v_book vr.book;
  v_order vr.payment_order; v_res vr.reservation; v_ins vr.execution_instruction; v_journal uuid;
BEGIN
  IF p_send_key IS NOT NULL THEN
    PERFORM vr.check_key('send key', p_send_key);
  END IF;
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;

  IF v_ins.state = 'CANCELLED_BEFORE_DISPATCH' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'instruction was cancelled before dispatch and can never be dispatched';
  END IF;
  IF v_ins.state <> 'PREPARED' THEN
    IF p_send_key IS NOT NULL THEN
      RETURN vr_api.authorize_send(p_instruction_id, p_send_key);
    END IF;
    RETURN jsonb_build_object('instruction_id', v_ins.instruction_id, 'state', v_ins.state,
                              'provider_execution_id', v_ins.provider_execution_id, 'replayed', true);
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  IF v_ins.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('instruction was prepared under authority epoch %s; current epoch is %s',
                       v_ins.authorization_epoch, v_epoch);
  END IF;
  IF now() >= v_res.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'pre-dispatch hold has expired; it must be released, not dispatched';
  END IF;
  IF vr.digest(v_ins.payload) <> v_ins.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'instruction payload digest mismatch';
  END IF;
  PERFORM vr.require_own_integration(v_ins);
  PERFORM vr.require_not_moved(v_ins);
  -- A payment goes out only while nothing says that another attempt at the same debt was paid.
  IF vr.another_attempt_open(c.tenant_id, v_order.order_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'another attempt at the same debt may have been paid: this payment is not sent; cancel it';
  END IF;
  -- A payout under review goes out only with a checker's approval of this exact instruction.
  IF EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.instruction_id = v_ins.instruction_id
                AND r.approved_digest IS DISTINCT FROM v_ins.payload_digest) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'this payout needs a checker''s approval of its instruction digest before dispatch';
  END IF;

  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J06', 'dispatch:' || v_ins.instruction_id,
    ARRAY['P130', 'M220', 'P120', 'M230'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_ins.amount, v_ins.amount, v_ins.amount, v_ins.amount], p_order => v_order.order_id);
  UPDATE vr.execution_instruction SET state = 'DISPATCH_COMMITTED', dispatch_committed_at = now(),
         dispatch_journal_id = v_journal, updated_at = now()
   WHERE instruction_id = v_ins.instruction_id;
  UPDATE vr.reservation SET principal_state = 'IN_FLIGHT', updated_at = now() WHERE reservation_id = v_res.reservation_id;
  UPDATE vr.payment_order SET state = 'DISPATCH_COMMITTED', updated_at = now() WHERE order_id = v_order.order_id;
  PERFORM vr.emit(c.tenant_id, 'order.dispatch_committed', 'payment_order', v_order.order_id,
                  jsonb_build_object('order_id', v_order.order_id, 'instruction_id', v_ins.instruction_id));
  -- What was checked here holds for the first send too: nobody can change it while this transaction holds the locks.
  IF p_send_key IS NOT NULL THEN
    RETURN vr_api.authorize_send(p_instruction_id, p_send_key);
  END IF;
  RETURN jsonb_build_object('instruction_id', v_ins.instruction_id, 'state', 'DISPATCH_COMMITTED',
                            'provider_execution_id', v_ins.provider_execution_id, 'journal_id', v_journal,
                            'replayed', false);
END $$;

REVOKE EXECUTE ON FUNCTION
  vr.lock_payment(uuid, uuid), vr.movement_now(uuid, text), vr.recorded_as_said(vr.observation),
  vr.follow_statements(uuid, uuid, timestamptz), vr.follow_statement(), vr.statements_complete(uuid),
  vr.payment_movements(vr.execution_instruction, uuid, timestamptz, timestamptz),
  vr.payment_claims(vr.execution_instruction, uuid, text[], boolean, timestamptz),
  vr_api.commit_dispatch(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.commit_dispatch(uuid, text) TO vr_rt_gateway;
