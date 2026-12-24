-- 0039 — The return of a disputed debit. The provider debited money that the kernel could not attribute to an open
-- payment: a second debit of one execution, a wrong amount, a debit after proven non-execution, an execution nobody here
-- knows. Such a debit is recorded as an exception (X01), freezes the perimeter and never lowers the merchant's claim. When
-- the provider gives that money back, the kernel now records it, as it records the return of a payment (0038): on the
-- processor's own statement, and by two people in finance.
--
-- Source: the financial specification, "additional debit is an exception/recovery claim under contract", X900 with "Zero
-- spendability; qualify recovery/loss only after contract/evidence review" and X901, "External debit exceeding accessible
-- backing, represented outside protected cash"; the flows, "Evidence decides recovery, refund, loss or separate liability"
-- and "Final settlement history stays final; later incident recorded as a new financial event"; the state machines,
-- "REPORTED → VALIDATING → POSTED or REJECTED_EVIDENCE".
--
-- Before this migration such a return was refused (0038). The money was at the processor, and the ledger could count it only
-- as a new prefund: it raised the merchant's claim by a debit that had never lowered it. A deficit that the debit had caused
-- stayed for good, and with it the freeze.
--
--   * The commands are those of 0038, and so are the evidence, the states, the approval and the rejection. The evidence names
--     the debit line that comes back, and that line says what the case is: the execution's own debit is the return of the
--     payment (R07); a debit recorded as an exception of the same execution is the return of a disputed debit (X02).
--   * The return of a disputed debit lowers X900. It first covers the deficit of the perimeter (X901), whichever debit caused
--     it, and only the rest is accessible at the processor again (P100): no money becomes spendable while a deficit is left.
--   * The merchant's claim (M200) does not change, and neither does the payment: the debit never lowered the one or executed
--     the other. The incident, the flag of the payment and X01 stay as they are; X02 names X01 and does not reverse it.
--   * The returns of one debit are together at most that debit (VR412), and the return of one debit does not count against
--     another. One credit line is still counted once: a line posted as a return is never replayed as a prefund or a
--     collection, also when the debit named no execution that the ledger holds (VR409).
--   * The perimeter stays frozen. Once no deficit is left, two people may unfreeze it (0013); a proposal from before the
--     return shows another exposure and is refused.
--
-- The kernel's own choices, for the review: the deficit is covered first; the return is dated when it is recorded; a refund
-- whose original payment carries a contradiction stays blocked after the disputed debit came back.
--
-- Not here: the return of a fee that was recognised as one, with what it took above its cap, and of a collection fee above
-- what was available; the return of a debit that is not in the ledger yet (its own evidence is recognised first); the
-- decision that a disputed debit does not come back, which is a loss and needs its legal allocation (DEP01); the
-- attribution of a disputed debit to its payment.

-- ---------------------------------------------------------------------------------------------
-- X02, the movement, the events and the case
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.journal_kind VALUES
  ('X02', 'SERVICING', 'Return of a disputed external debit (X01): covers the deficit first, the rest is accessible again');
INSERT INTO vr.journal_kind_line VALUES ('X02', 'D', 'X901'), ('X02', 'D', 'P100'), ('X02', 'C', 'X900');

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('exception.return_reported', 'book', 1),
  ('exception.return_posted', 'book', 1),
  ('exception.return_rejected', 'book', 1);

ALTER TABLE vr.external_movement
  DROP CONSTRAINT external_movement_classification_check,
  ADD CONSTRAINT external_movement_classification_check CHECK (classification IN
    ('PREFUND', 'COLLECTION', 'COLLECTION_FEE', 'EXECUTION', 'EXECUTION_FEE', 'EXCEPTION', 'EXECUTION_REVERSAL',
     'EXCEPTION_REVERSAL'));
CREATE INDEX external_movement_journal ON vr.external_movement (journal_id);

-- A case names the debit that comes back by the journal that recorded it. A debit of an execution that the ledger does not
-- hold has neither a payment nor an instruction.
ALTER TABLE vr.payment_reversal RENAME COLUMN execution_journal_id TO debit_journal_id;
ALTER TABLE vr.payment_reversal
  ADD COLUMN debit_class text NOT NULL DEFAULT 'EXECUTION' CHECK (debit_class IN ('EXECUTION', 'EXCEPTION')),
  ALTER COLUMN order_id DROP NOT NULL,
  ALTER COLUMN instruction_id DROP NOT NULL,
  ADD CONSTRAINT payment_reversal_payment CHECK (num_nonnulls(order_id, instruction_id)
                                                 IN (2, CASE debit_class WHEN 'EXCEPTION' THEN 0 ELSE 2 END));
-- Every case so far is the return of a payment (0038); a new one says what it is.
ALTER TABLE vr.payment_reversal ALTER COLUMN debit_class DROP DEFAULT;
CREATE INDEX payment_reversal_debit ON vr.payment_reversal (debit_journal_id);
COMMENT ON COLUMN vr.payment_reversal.debit_journal_id IS
  'The journal of the debit that comes back: J07 of an executed payment, or X01 of a disputed debit.';
COMMENT ON COLUMN vr.payment_reversal.debit_class IS
  'What the debit that comes back was recorded as (vr.external_movement). EXECUTION: its return is the merchant''s money again. EXCEPTION: a disputed debit, whose return leaves the merchant''s claim as it is.';
COMMENT ON COLUMN vr.payment_reversal.state IS
  'REPORTED: verified evidence says that the debit came back. VALIDATING: the processor''s statement shows the credit, and two people in finance decide. POSTED: R07 or, for a disputed debit, X02 recorded it. REJECTED_EVIDENCE: finance closed it, and nothing was posted.';

-- As in 0038, for the returns of payments only: the return of a disputed debit is not what the payment took.
CREATE OR REPLACE FUNCTION vr.assert_order_returns() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_shown numeric; v_posted numeric; v_uncounted text;
BEGIN
  SELECT o.returned_amount INTO v_shown FROM vr.payment_order o WHERE o.order_id = NEW.order_id;
  SELECT coalesce(sum(r.amount), 0),
         string_agg(r.reversal_id::text, ', ' ORDER BY r.reported_at) FILTER (WHERE m.movement_ref IS NULL)
    INTO v_posted, v_uncounted
    FROM vr.payment_reversal r
    LEFT JOIN vr.external_movement m
      ON m.perimeter_id = r.perimeter_id AND m.movement_ref = r.movement_ref AND m.direction = 'CREDIT'
         AND m.classification = 'EXECUTION_REVERSAL' AND m.amount = r.amount AND m.instruction_id = r.instruction_id
         AND m.journal_id = r.journal_id
   WHERE r.order_id = NEW.order_id AND r.state = 'POSTED' AND r.debit_class = 'EXECUTION';
  IF v_shown <> v_posted OR v_uncounted IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('payment %s does not match its posted returns (returned %s, posted %s, without their external movement: %s)',
                       NEW.order_id, v_shown, v_posted, coalesce(v_uncounted, 'none'));
  END IF;
  RETURN NULL;
END $$;

-- Checked at COMMIT: a disputed debit has at most itself returned, open cases included, and each posted case is counted as the
-- external movement of its own credit line. SECURITY INVOKER, as vr.assert_order_returns is.
CREATE FUNCTION vr.assert_debit_returns() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_debit numeric; v_returned numeric; v_uncounted text;
BEGIN
  SELECT m.amount INTO v_debit FROM vr.external_movement m
   WHERE m.tenant_id = NEW.tenant_id AND m.journal_id = NEW.debit_journal_id AND m.direction = 'DEBIT'
     AND m.classification = 'EXCEPTION';
  SELECT coalesce(sum(r.amount), 0),
         string_agg(r.reversal_id::text, ', ' ORDER BY r.reported_at)
           FILTER (WHERE r.state = 'POSTED' AND m.movement_ref IS NULL)
    INTO v_returned, v_uncounted
    FROM vr.payment_reversal r
    LEFT JOIN vr.external_movement m
      ON m.perimeter_id = r.perimeter_id AND m.movement_ref = r.movement_ref AND m.direction = 'CREDIT'
         AND m.classification = 'EXCEPTION_REVERSAL' AND m.amount = r.amount AND m.journal_id = r.journal_id
         AND m.instruction_id IS NOT DISTINCT FROM r.instruction_id
   WHERE r.debit_journal_id = NEW.debit_journal_id AND r.state <> 'REJECTED_EVIDENCE';
  IF v_debit IS NULL OR v_returned > v_debit OR v_uncounted IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the returns of the disputed debit in journal %s do not match it (debited %s, returned or reported %s, '
                       'without their external movement: %s)',
                       NEW.debit_journal_id, coalesce(v_debit::text, 'nothing'), v_returned, coalesce(v_uncounted, 'none'));
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER debit_returns AFTER INSERT OR UPDATE ON vr.payment_reversal
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.debit_class = 'EXCEPTION') EXECUTE FUNCTION vr.assert_debit_returns();

-- ---------------------------------------------------------------------------------------------
-- One credit line is counted once
-- ---------------------------------------------------------------------------------------------

-- As in 0038, plus: a line posted as a return is a return. The return of a debit that names no execution of this ledger has
-- the facts of a prefund, and would otherwise answer for one.
CREATE OR REPLACE FUNCTION vr.movement_replay(p_tenant uuid, p_perimeter uuid, p_ref text, p_direction text,
                                              p_amount numeric, p_instruction uuid) RETURNS vr.external_movement
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement; k vr.prefund_correction; v_reversal uuid;
BEGIN
  SELECT * INTO m FROM vr.external_movement WHERE perimeter_id = p_perimeter AND movement_ref = p_ref;
  IF NOT FOUND THEN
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
  k := vr.latest_prefund_correction(p_perimeter, p_ref);
  IF k.proposal_id IS NOT NULL THEN
    m.amount := k.corrected_amount;
    m.journal_id := k.corrected_journal_id;
  END IF;
  IF m.tenant_id <> p_tenant OR m.direction <> p_direction OR m.amount <> p_amount
     OR m.instruction_id IS DISTINCT FROM p_instruction
     OR m.classification IN ('EXECUTION_REVERSAL', 'EXCEPTION_REVERSAL') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded with different facts', p_ref);
  END IF;
  RETURN m;
END $$;

-- ---------------------------------------------------------------------------------------------
-- The report (reconciliation)
-- ---------------------------------------------------------------------------------------------

-- Tells the tenant of a case. The return of a payment is an event of the payment, as in 0038; that of a disputed debit is
-- one of the book, as the debit itself was (exception.external_debit), so no reader takes it for the return of a payment.
CREATE FUNCTION vr.emit_reversal(r vr.payment_reversal, p_what text, p_more jsonb) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_payload jsonb := jsonb_build_object('order_id', r.order_id, 'reversal_id', r.reversal_id,
                                              'amount', r.amount::text) || p_more;
BEGIN
  IF r.debit_class = 'EXECUTION' THEN
    PERFORM vr.emit(r.tenant_id, 'order.reversal_' || p_what, 'payment_order', r.order_id, v_payload);
  ELSE
    PERFORM vr.emit(r.tenant_id, 'exception.return_' || p_what, 'book', r.book_id,
                    v_payload || jsonb_build_object('book_id', r.book_id));
  END IF;
END $$;

-- As in 0038, and the debit that the evidence names may be a disputed one of the same execution.
CREATE OR REPLACE FUNCTION vr_api.report_payment_reversal(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_instruction uuid; v_book vr.book; v_ins vr.execution_instruction; v_order vr.payment_order;
  e vr.external_movement; r vr.payment_reversal; v_reported numeric;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'EXECUTION_REVERSAL');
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
  END IF;

  SELECT x.* INTO r FROM vr.payment_reversal_evidence v JOIN vr.payment_reversal x USING (reversal_id)
   WHERE v.observation_id = o.observation_id;
  IF FOUND THEN
    RETURN jsonb_build_object('reversal_id', r.reversal_id, 'order_id', r.order_id, 'state', r.state,
                              'debit_class', r.debit_class, 'amount', r.amount::text, 'replayed', true);
  END IF;

  -- The debit that the return names: a disputed one of the same execution, or the one that executed the payment.
  SELECT m.* INTO e FROM vr.external_movement m JOIN vr.observation d ON d.observation_id = m.first_observation_id
   WHERE m.tenant_id = c.tenant_id AND m.perimeter_id = o.perimeter_id AND m.movement_ref = o.related_movement_ref
     AND m.classification = 'EXCEPTION' AND d.provider_execution_id = o.provider_execution_id;
  IF v_instruction IS NOT NULL THEN
    SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
    SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  ELSIF e.movement_ref IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the return names an execution that this ledger does not hold';
  END IF;
  IF e.movement_ref IS NULL THEN
    IF v_order.state = 'NOT_EXECUTED' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE =
        'this payment was proven not executed and its money is available again; a return of it would count that money twice';
    ELSIF v_order.state <> 'EXECUTED' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
        'a payment in state %s has no recognised execution; its execution evidence is recognised first', v_order.state);
    END IF;
    SELECT * INTO STRICT e FROM vr.external_movement
     WHERE instruction_id = v_instruction AND classification = 'EXECUTION';
    IF o.related_movement_ref <> e.movement_ref THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
        'the return names the debit %s; this payment was executed by the debit %s, and the ledger holds no disputed debit '
        'of it under that reference. A debit is recognised before its return, and the return of a fee needs a command of '
        'its own, which P0 does not implement', o.related_movement_ref, e.movement_ref);
    END IF;
  END IF;

  SELECT * INTO r FROM vr.payment_reversal x
   WHERE x.perimeter_id = o.perimeter_id AND x.movement_ref = o.movement_ref AND x.state <> 'REJECTED_EVIDENCE' FOR UPDATE;
  IF FOUND THEN
    IF r.debit_journal_id <> e.journal_id OR r.amount <> o.amount THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409',
        MESSAGE = format('case %s reports this credit with different facts', r.reversal_id);
    END IF;
  ELSE
    -- A credit already recognised as a prefund or a collection is not a return, whatever facts it shares with one.
    IF EXISTS (SELECT 1 FROM vr.external_movement m
                WHERE m.perimeter_id = o.perimeter_id AND m.movement_ref = o.movement_ref) THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409',
        MESSAGE = format('external movement %s was already recorded with different facts', o.movement_ref);
    END IF;
    SELECT coalesce(sum(x.amount), 0) INTO v_reported FROM vr.payment_reversal x
     WHERE x.debit_journal_id = e.journal_id AND x.state <> 'REJECTED_EVIDENCE';
    IF v_reported + o.amount > e.amount THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
        'the returns of this %s would exceed what it took (%s of %s is already reported as returned)',
        CASE e.classification WHEN 'EXECUTION' THEN 'payment' ELSE 'disputed debit' END, v_reported, e.amount);
    END IF;
    INSERT INTO vr.payment_reversal (tenant_id, book_id, order_id, instruction_id, debit_journal_id, debit_class,
                                     perimeter_id, movement_ref, amount)
    VALUES (c.tenant_id, v_book.book_id, v_order.order_id, v_instruction, e.journal_id, e.classification, o.perimeter_id,
            o.movement_ref, o.amount)
    RETURNING * INTO r;
    PERFORM vr.emit_reversal(r, 'reported', '{}');
  END IF;
  INSERT INTO vr.payment_reversal_evidence (observation_id, tenant_id, reversal_id)
  VALUES (o.observation_id, c.tenant_id, r.reversal_id);
  -- Only the processor's own statement shows that the money is there.
  IF r.state = 'REPORTED' AND o.source = 'STATEMENT' THEN
    UPDATE vr.payment_reversal SET state = 'VALIDATING', statement_observation_id = o.observation_id, updated_at = now()
     WHERE reversal_id = r.reversal_id RETURNING * INTO STRICT r;
  END IF;
  RETURN jsonb_build_object('reversal_id', r.reversal_id, 'order_id', r.order_id, 'state', r.state,
                            'debit_class', r.debit_class, 'amount', r.amount::text, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The decision (finance)
-- ---------------------------------------------------------------------------------------------

-- As in 0038. A case without a payment locks its book, which every command that moves money of the perimeter takes first.
CREATE OR REPLACE FUNCTION vr.lock_reversal(p_tenant uuid, p_reversal uuid) RETURNS vr.payment_reversal
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r vr.payment_reversal;
BEGIN
  SELECT * INTO r FROM vr.payment_reversal WHERE reversal_id = p_reversal AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'reversal case is not in the caller''s scope';
  END IF;
  IF r.instruction_id IS NOT NULL THEN
    PERFORM vr.lock_instruction_chain(p_tenant, r.instruction_id);
  ELSE
    PERFORM 1 FROM vr.book WHERE book_id = r.book_id FOR UPDATE;
  END IF;
  SELECT * INTO STRICT r FROM vr.payment_reversal WHERE reversal_id = p_reversal FOR UPDATE;
  RETURN r;
END $$;

-- As in 0038, for either kind of debit. The proposal names the journal of the debit that comes back.
CREATE OR REPLACE FUNCTION vr_api.propose_payment_reversal(p_reversal_id uuid, p_reason text, p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  r vr.payment_reversal; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  p.authorization_epoch := vr.lock_epoch();
  r := vr.lock_reversal(c.tenant_id, p_reversal_id);
  IF r.state = 'REPORTED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the processor''s statement does not show this return yet; a report alone is not proposed';
  ELSIF r.state <> 'VALIDATING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('this reversal case is already decided (%s)', r.state);
  END IF;
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := r.book_id;
  p.action := 'PAYMENT_REVERSAL';
  p.reversal_id := r.reversal_id;
  p.target_journal_id := r.debit_journal_id;
  p.amount := r.amount;
  p.asset_id := (SELECT b.asset_id FROM vr.book b WHERE b.book_id = r.book_id);
  p.reason := p_reason;
  p.evidence_ref := r.statement_observation_id::text;
  p.evidence_observation_id := r.statement_observation_id;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.payment_reversal_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a payment reversal needs a reason of 3-500 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'order_id', r.order_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest, 'expires_at', p.expires_at,
                            'reversal_id', r.reversal_id, 'order_id', r.order_id, 'debit_class', r.debit_class,
                            'amount', p.amount::text);
END $$;

-- As in 0038, and a disputed debit comes back through X02.
CREATE OR REPLACE FUNCTION vr_api.approve_payment_reversal(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; r vr.payment_reversal; v_journal uuid; v_returned numeric; v_deficit numeric;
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

-- As in 0038.
CREATE OR REPLACE FUNCTION vr_api.reject_reversal_evidence(p_reversal_id uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  r vr.payment_reversal;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a rejection needs a reason of 3-500 characters';
  END IF;
  r := vr.lock_reversal(c.tenant_id, p_reversal_id);
  IF r.state NOT IN ('REPORTED', 'VALIDATING') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('this reversal case is already decided (%s)', r.state);
  END IF;
  UPDATE vr.payment_reversal SET state = 'REJECTED_EVIDENCE', rejected_by_login = session_user,
         rejected_by_person_id = c.person_id, rejection_reason = p_reason, decided_at = clock_timestamp(), updated_at = now()
   WHERE reversal_id = r.reversal_id;
  PERFORM vr.emit_reversal(r, 'rejected', '{}');
  RETURN jsonb_build_object('reversal_id', r.reversal_id, 'order_id', r.order_id, 'state', 'REJECTED_EVIDENCE');
END $$;

-- ---------------------------------------------------------------------------------------------
-- A deficit ends when its money comes back
-- ---------------------------------------------------------------------------------------------

-- As in 0036, with what now ends a deficit in the answer.
CREATE OR REPLACE FUNCTION vr.require_unfreezable(p_book vr.book) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_deficit numeric := coalesce(vr.balance_of(p_book.book_id, 'X901'), 0);
  v_gap text; v_missing text; v_batches text; v_waiting text; v_unfunded text;
BEGIN
  IF p_book.restriction_state <> 'FROZEN' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the funding perimeter is not frozen';
  END IF;
  IF v_deficit > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'the funding perimeter has a deficit of %s; it stays frozen until that money comes back from a disputed debit, or until '
      'a loss allocation, which P0 does not implement',
      v_deficit);
  END IF;
  SELECT string_agg(DISTINCT g.kind, ', ' ORDER BY g.kind) INTO v_gap
    FROM (SELECT f.kind FROM vr.financial_incident f
           WHERE f.book_id = p_book.book_id AND f.kind = 'RECOVERY_CONFLICT'
          UNION ALL
          SELECT 'RECOVERY_CONFLICT' FROM vr.recovery_receipt r
           WHERE r.book_id = p_book.book_id AND r.outcome = 'MISSING_IDENTITY'
             AND NOT (CASE r.kind WHEN 'SETTLEMENT' THEN vr.receipt_batch_held(r)
                                  ELSE vr.receipt_order_held(r) END)) AS g;
  IF v_gap IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a recovery found a gap in this funding perimeter (%s): a receipt that contradicts the ledger; it stays frozen '
      'until an approved reconstruction, which P0 does not implement for it', v_gap);
  END IF;
  SELECT string_agg(format('order %s of receipt %s', r.order_id, r.receipt_ref), ', ' ORDER BY r.recorded_at, r.receipt_id)
    INTO v_missing FROM vr.recovery_receipt r
   WHERE r.book_id = p_book.book_id AND r.kind = 'DISPATCH' AND r.outcome = 'MISSING_IDENTITY'
     AND vr.receipt_order_held(r) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'an order sent after the backup is missing from the ledger (%s); it stays frozen until two people in finance '
      'reconstruct the order', v_missing);
  END IF;
  SELECT string_agg(format('batch %s of receipt %s', r.batch_id, r.receipt_ref), ', ' ORDER BY r.recorded_at, r.receipt_id)
    INTO v_batches FROM vr.recovery_receipt r
   WHERE r.book_id = p_book.book_id AND r.kind = 'SETTLEMENT' AND r.outcome = 'MISSING_IDENTITY'
     AND vr.receipt_batch_held(r) IS NULL;
  IF v_batches IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a settlement batch committed after the backup is missing from the ledger (%s); it stays frozen until two people '
      'in finance reconstruct the batch', v_batches);
  END IF;
  SELECT string_agg(DISTINCT o.movement_ref, ', ') INTO v_waiting
    FROM vr.financial_incident f JOIN vr.observation o ON o.observation_id = f.observation_id
   WHERE f.book_id = p_book.book_id AND f.kind = 'RECOVERY_PENDING_DEBIT'
     AND NOT EXISTS (SELECT 1 FROM vr.external_movement m
                      WHERE m.perimeter_id = o.perimeter_id AND m.movement_ref = o.movement_ref);
  IF v_waiting IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a debit that waited for its order is not in the ledger yet (movement %s); it stays frozen until that evidence is '
      'presented again', v_waiting);
  END IF;
  SELECT string_agg(s.batch_id::text, ', ' ORDER BY s.approved_at, s.batch_id) INTO v_unfunded
    FROM vr.settlement_batch s WHERE s.book_id = p_book.book_id AND vr.unfunded_receipt(s);
  IF v_unfunded IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a settlement committed after the backup is not in the ledger yet (batch %s); it stays frozen until the money it '
      'took is recognised and its receipt is presented again', v_unfunded);
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC; the replaced functions keep their grants. As in 0012 and 0020, the
-- merchant-facing and service groups read a case column by column.
-- ---------------------------------------------------------------------------------------------

GRANT SELECT (debit_class) ON vr.payment_reversal TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
REVOKE EXECUTE ON FUNCTION
  vr.assert_debit_returns(),
  vr.emit_reversal(vr.payment_reversal, text, jsonb) FROM PUBLIC;
