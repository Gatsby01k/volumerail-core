-- 0038 — An external payment reversal. A payment went out and was recognised, and later the provider or the bank gave the
-- money back. The kernel records that as a new fact, on the processor's own statement and by two people in finance, and
-- the journals of the payment stay as they were.
--
-- Source: the state machines of the system architecture, "REPORTED → VALIDATING → POSTED or REJECTED_EVIDENCE" and
-- "Evidence/case authority; original journals remain"; the financial specification, "Reversals are not deletes"; the
-- durable contracts, "loss allocations and external payment reversals require other reviewed command types", "An executed
-- refund keeps the budget consumed" and "post-refund returns require certified adapter-specific evidence and separate
-- typed transitions"; the flows, "Final settlement history stays final; later incident recorded as a new financial event".
--
-- Before this migration a returned payment could only be recorded as a new prefund, which said nothing of the payment it
-- came from and compared it with nothing: the return of a payment proven not executed could be counted twice.
--
--   * An observation can assert EXECUTION_REVERSAL: the credit line, the execution it returns, the debit line of that
--     execution, and the amount.
--   * report_payment_reversal (purpose reconciliation) opens a case from verified evidence: REPORTED. It posts nothing. A
--     line of the processor's own statement for the same credit moves the case to VALIDATING, and nothing else does. A
--     statement line may also open the case.
--   * Only what an execution took is returned. A payment that is not recognised as executed is refused (VR412): one proven
--     not executed has its money back already. A return that names another debit than the execution's is refused too
--     (VR412): a disputed debit never lowered the merchant's claim, so its return may not raise it. The returns of a
--     payment are together at most its amount (VR412).
--   * propose_payment_reversal and approve_payment_reversal (purpose finance, two people) decide a VALIDATING case, by its
--     exact digest (VR409), once, before the expiry (VR410) and under the epoch (VR423). The approval posts R07: the money
--     is accessible at the processor again (P100), and it is the merchant's (M200). The case is POSTED, and the payment
--     shows returned_amount. The payment stays EXECUTED, and J07 is not reversed: the money did go out.
--   * reject_reversal_evidence (purpose finance, one person, with a reason) closes a case that is not posted:
--     REJECTED_EVIDENCE. Nothing was posted, and nothing is. The same evidence does not open it again; new evidence opens
--     a new case.
--   * One credit line is counted once. While a case is open, its line is not recognised as a prefund or a collection
--     (VR412); a line already recognised as one is not a return (VR409); and a posted return is an external movement like
--     any other.
--   * The tables keep returned_amount equal to the posted returns of the payment, each with its external movement, and
--     never above what the payment took.
--
-- The kernel's own choices, for the review: a returned refund also raises the merchant's claim, and its refund budget stays
-- consumed, so the payer is not refunded again by this kernel; the fee of the payment stays as it was resolved; a returned
-- payout still counts against the velocity caps; a return is dated when it is recorded, as other recognitions are.
--
-- Not here: the return of a disputed debit (X900), of a fee or of a settlement; a reversed collection or a chargeback,
-- which take money; a second refund after a returned one; a return above what the payment took.

-- ---------------------------------------------------------------------------------------------
-- R07, the evidence, the states and the events
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.journal_kind VALUES
  ('R07', 'SERVICING', 'External reversal of an executed payment (J07): the money is accessible at the processor again');
INSERT INTO vr.journal_kind_line VALUES ('R07', 'D', 'P100'), ('R07', 'C', 'M200');

INSERT INTO vr.state_transition VALUES
  ('reversal', 'REPORTED', 'VALIDATING'),
  ('reversal', 'REPORTED', 'REJECTED_EVIDENCE'),
  ('reversal', 'VALIDATING', 'POSTED'),
  ('reversal', 'VALIDATING', 'REJECTED_EVIDENCE');

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('order.reversal_reported', 'payment_order', 1),
  ('order.reversal_posted', 'payment_order', 1),
  ('order.reversal_rejected', 'payment_order', 1);

ALTER TABLE vr.observation
  DROP CONSTRAINT observation_assertion_check,
  ADD CONSTRAINT observation_assertion_check CHECK (assertion IN ('PREFUND_RECEIPT', 'COLLECTION_CREDIT',
    'COLLECTION_RELEASE', 'COLLECTION_FEE', 'EXECUTED', 'NO_EXECUTION', 'FEE', 'BANK_CREDIT', 'EXECUTION_REVERSAL')),
  ADD CONSTRAINT observation_reversal CHECK (assertion <> 'EXECUTION_REVERSAL'
    OR (num_nonnulls(movement_ref, provider_execution_id, related_movement_ref, amount) = 4 AND amount > 0
        AND movement_ref <> related_movement_ref));

ALTER TABLE vr.external_movement
  DROP CONSTRAINT external_movement_classification_check,
  ADD CONSTRAINT external_movement_classification_check CHECK (classification IN
    ('PREFUND', 'COLLECTION', 'COLLECTION_FEE', 'EXECUTION', 'EXECUTION_FEE', 'EXCEPTION', 'EXECUTION_REVERSAL'));
-- The debit that executed an instruction, by its instruction: there is one.
CREATE UNIQUE INDEX external_movement_execution_once ON vr.external_movement (instruction_id)
  WHERE classification = 'EXECUTION';

-- ---------------------------------------------------------------------------------------------
-- The payment, the cases of its returns and their evidence
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.payment_order
  ADD COLUMN returned_amount numeric(38,0) NOT NULL DEFAULT 0,
  ADD CONSTRAINT payment_order_returned
    CHECK (returned_amount BETWEEN 0 AND amount AND (returned_amount = 0 OR state = 'EXECUTED'));
COMMENT ON COLUMN vr.payment_order.returned_amount IS
  'What the provider or the bank gave back of an executed payment, as posted by approved cases (vr.payment_reversal). The payment stays EXECUTED.';

DROP TRIGGER guard ON vr.payment_order;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.payment_order FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('order:state', 'flag:has_financial_exception', 'once:cancel_requested_at', 'returned_amount', 'updated_at');

CREATE TABLE vr.payment_reversal (
  reversal_id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                uuid NOT NULL,
  book_id                  uuid NOT NULL,
  order_id                 uuid NOT NULL,
  instruction_id           uuid NOT NULL REFERENCES vr.execution_instruction,
  execution_journal_id     uuid NOT NULL,
  perimeter_id             uuid NOT NULL,
  movement_ref             text NOT NULL,
  amount                   numeric(38,0) NOT NULL CHECK (amount > 0),
  state                    text NOT NULL DEFAULT 'REPORTED'
                             CHECK (state IN ('REPORTED', 'VALIDATING', 'POSTED', 'REJECTED_EVIDENCE')),
  statement_observation_id uuid REFERENCES vr.observation,
  proposal_id              uuid,
  journal_id               uuid UNIQUE,
  rejected_by_login        name,
  rejected_by_person_id    uuid REFERENCES vr.person,
  rejection_reason         text CHECK (length(rejection_reason) BETWEEN 3 AND 500),
  reported_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at               timestamptz,
  updated_at               timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, reversal_id),
  FOREIGN KEY (tenant_id, book_id, order_id) REFERENCES vr.payment_order (tenant_id, book_id, order_id),
  FOREIGN KEY (tenant_id, book_id, execution_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id),
  -- Nothing is decided on without the processor's statement, and each decision says what made it.
  CONSTRAINT payment_reversal_state CHECK (CASE state
    WHEN 'REPORTED' THEN statement_observation_id IS NULL AND num_nonnulls(proposal_id, journal_id, decided_at) = 0
    WHEN 'VALIDATING' THEN statement_observation_id IS NOT NULL
                           AND num_nonnulls(proposal_id, journal_id, decided_at) = 0
    WHEN 'POSTED' THEN statement_observation_id IS NOT NULL
                       AND num_nonnulls(proposal_id, journal_id, decided_at) = 3
    ELSE num_nonnulls(proposal_id, journal_id) = 0 AND decided_at IS NOT NULL
  END),
  CONSTRAINT payment_reversal_rejection
    CHECK (num_nonnulls(rejected_by_login, rejected_by_person_id, rejection_reason)
           = CASE state WHEN 'REJECTED_EVIDENCE' THEN 3 ELSE 0 END)
);
-- One credit line has one case that is open or posted.
CREATE UNIQUE INDEX payment_reversal_line_once ON vr.payment_reversal (perimeter_id, movement_ref)
  WHERE state <> 'REJECTED_EVIDENCE';
CREATE INDEX payment_reversal_order ON vr.payment_reversal (order_id);
COMMENT ON COLUMN vr.payment_reversal.state IS
  'REPORTED: verified evidence says that the payment came back. VALIDATING: the processor''s statement shows the credit, and two people in finance decide. POSTED: R07 recorded it. REJECTED_EVIDENCE: finance closed it, and nothing was posted.';
COMMENT ON COLUMN vr.payment_reversal.rejected_by_login IS 'The login through which the evidence was rejected.';
COMMENT ON COLUMN vr.payment_reversal.rejected_by_person_id IS 'Who rejected the evidence.';

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.payment_reversal FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('reversal:state', 'once:statement_observation_id', 'once:proposal_id', 'once:journal_id',
                  'once:rejected_by_login', 'once:rejected_by_person_id', 'once:rejection_reason', 'once:decided_at',
                  'updated_at');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.payment_reversal FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- Every observation belongs to at most one case, so evidence that finance rejected does not open the case again.
CREATE TABLE vr.payment_reversal_evidence (
  observation_id uuid PRIMARY KEY REFERENCES vr.observation,
  tenant_id      uuid NOT NULL,
  reversal_id    uuid NOT NULL,
  attached_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, reversal_id) REFERENCES vr.payment_reversal (tenant_id, reversal_id)
);
CREATE INDEX payment_reversal_evidence_case ON vr.payment_reversal_evidence (reversal_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.payment_reversal_evidence FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.payment_reversal_evidence FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The calling tenant reads its own; only the commands below write them. An api login reads them with the read scope
-- (0022).
ALTER TABLE vr.payment_reversal ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.payment_reversal FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.payment_reversal AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));
ALTER TABLE vr.payment_reversal_evidence ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.payment_reversal_evidence FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.payment_reversal_evidence AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));

-- Checked at COMMIT: what a payment shows as returned is the sum of its posted cases, and each posted case is counted as
-- the external movement of its own credit line. SECURITY INVOKER, as vr.assert_journal_balanced is (0002).
CREATE FUNCTION vr.assert_order_returns() RETURNS trigger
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
   WHERE r.order_id = NEW.order_id AND r.state = 'POSTED';
  IF v_shown <> v_posted OR v_uncounted IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('payment %s does not match its posted returns (returned %s, posted %s, without their external movement: %s)',
                       NEW.order_id, v_shown, v_posted, coalesce(v_uncounted, 'none'));
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER order_returns AFTER UPDATE OF returned_amount ON vr.payment_order
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_order_returns();
CREATE CONSTRAINT TRIGGER order_returns_new AFTER INSERT ON vr.payment_order
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.returned_amount <> 0) EXECUTE FUNCTION vr.assert_order_returns();
CREATE CONSTRAINT TRIGGER order_returns AFTER INSERT OR UPDATE ON vr.payment_reversal
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_order_returns();

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by eleven actions. A reversal names its case, the execution's J07, the amount and the
-- statement line that shows the credit.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE',
                                                                  'PAYOUT_LIMITS', 'SETTLEMENT_BATCH',
                                                                  'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION',
                                                                  'CREDIT_NOTE', 'PAYMENT_REVERSAL')),
  DROP CONSTRAINT approval_proposal_shape,
  ADD COLUMN reversal_id uuid,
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
    WHEN 'ORDER_RECONSTRUCTION' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NULL AND amount IS NOT NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    WHEN 'BATCH_RECONSTRUCTION' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NULL AND amount IS NOT NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NULL
         AND destination_digest IS NOT NULL AND destination_country IS NOT NULL AND destination_version IS NOT NULL
         AND control_version IS NULL AND exposure IS NULL
    WHEN 'CREDIT_NOTE' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NOT NULL AND target_journal_id IS NOT NULL AND amount IS NOT NULL
         AND corrected_amount IS NULL AND evidence_observation_id IS NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    WHEN 'PAYMENT_REVERSAL' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NOT NULL AND amount IS NOT NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NOT NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    ELSE false
  END),
  ADD CONSTRAINT approval_proposal_payment_reversal CHECK ((action = 'PAYMENT_REVERSAL') = (reversal_id IS NOT NULL)),
  ADD CONSTRAINT approval_proposal_reversal_case FOREIGN KEY (tenant_id, reversal_id)
    REFERENCES vr.payment_reversal (tenant_id, reversal_id);
COMMENT ON COLUMN vr.approval_proposal.reversal_id IS
  'An external payment reversal: the case that the proposal decides (vr.payment_reversal).';

CREATE FUNCTION vr.payment_reversal_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'reversal_id', p.reversal_id, 'target_journal_id', p.target_journal_id, 'amount', p.amount::text,
    'asset_id', p.asset_id, 'evidence_observation_id', p.evidence_observation_id, 'reason', p.reason,
    'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- As in 0037, with the new action.
CREATE OR REPLACE FUNCTION vr.proposing_purpose(p_action text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  CASE p_action
    WHEN 'INVOICE_REVERSAL', 'PREFUND_CORRECTION', 'SETTLEMENT_DESTINATION', 'SETTLEMENT_BATCH',
         'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION', 'CREDIT_NOTE', 'PAYMENT_REVERSAL' THEN RETURN 'finance';
    WHEN 'TENANT_RESUME', 'BOOK_UNFREEZE', 'PAYOUT_LIMITS' THEN RETURN 'operations';
  END CASE;
END $$;

-- ---------------------------------------------------------------------------------------------
-- One credit line is counted once
-- ---------------------------------------------------------------------------------------------

-- As in 0010, plus: a credit that an open case reports as the return of a payment is not recognised as anything else until
-- that case is decided. A debit is recognised whatever a case says: it is never suppressed.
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
          'external movement %s is reported as the return of a payment (case %s); that case is decided first',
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
     OR m.instruction_id IS DISTINCT FROM p_instruction THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded with different facts', p_ref);
  END IF;
  RETURN m;
END $$;

-- ---------------------------------------------------------------------------------------------
-- The report (reconciliation)
-- ---------------------------------------------------------------------------------------------

-- Opens the case of a return, or adds evidence to it. Posts nothing. Like every recognition it runs while the tenant is
-- paused or the perimeter is frozen. A refused report leaves its observation recorded, and it can be reported again.
CREATE FUNCTION vr_api.report_payment_reversal(p_observation_id uuid) RETURNS jsonb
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
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the return names an execution that this ledger does not hold';
  END IF;
  v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
  IF v_book.asset_id <> o.asset_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'observation asset does not match the instruction';
  END IF;

  SELECT x.* INTO r FROM vr.payment_reversal_evidence v JOIN vr.payment_reversal x USING (reversal_id)
   WHERE v.observation_id = o.observation_id;
  IF FOUND THEN
    RETURN jsonb_build_object('reversal_id', r.reversal_id, 'order_id', r.order_id, 'state', r.state,
                              'amount', r.amount::text, 'replayed', true);
  END IF;

  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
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
      'the return names the debit %s, and this payment was executed by the debit %s; the return of any other debit needs '
      'a command of its own, which P0 does not implement', o.related_movement_ref, e.movement_ref);
  END IF;

  SELECT * INTO r FROM vr.payment_reversal x
   WHERE x.perimeter_id = o.perimeter_id AND x.movement_ref = o.movement_ref AND x.state <> 'REJECTED_EVIDENCE' FOR UPDATE;
  IF FOUND THEN
    IF r.instruction_id <> v_instruction OR r.amount <> o.amount THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409',
        MESSAGE = format('case %s reports this credit with different facts', r.reversal_id);
    END IF;
  ELSE
    -- A credit already recognised as a prefund or a collection is refused here (VR409).
    PERFORM vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'CREDIT', o.amount, v_instruction);
    SELECT coalesce(sum(x.amount), 0) INTO v_reported FROM vr.payment_reversal x
     WHERE x.order_id = v_order.order_id AND x.state <> 'REJECTED_EVIDENCE';
    IF v_reported + o.amount > v_order.amount THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
        'the returns of this payment would exceed what it took (%s of %s is already reported as returned)',
        v_reported, v_order.amount);
    END IF;
    INSERT INTO vr.payment_reversal (tenant_id, book_id, order_id, instruction_id, execution_journal_id, perimeter_id,
                                     movement_ref, amount)
    VALUES (c.tenant_id, v_book.book_id, v_order.order_id, v_instruction, e.journal_id, o.perimeter_id, o.movement_ref,
            o.amount)
    RETURNING * INTO r;
    PERFORM vr.emit(c.tenant_id, 'order.reversal_reported', 'payment_order', v_order.order_id,
                    jsonb_build_object('order_id', v_order.order_id, 'reversal_id', r.reversal_id,
                                       'amount', r.amount::text));
  END IF;
  INSERT INTO vr.payment_reversal_evidence (observation_id, tenant_id, reversal_id)
  VALUES (o.observation_id, c.tenant_id, r.reversal_id);
  -- Only the processor's own statement shows that the money is there.
  IF r.state = 'REPORTED' AND o.source = 'STATEMENT' THEN
    UPDATE vr.payment_reversal SET state = 'VALIDATING', statement_observation_id = o.observation_id, updated_at = now()
     WHERE reversal_id = r.reversal_id RETURNING * INTO STRICT r;
  END IF;
  RETURN jsonb_build_object('reversal_id', r.reversal_id, 'order_id', r.order_id, 'state', r.state,
                            'amount', r.amount::text, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The decision (finance)
-- ---------------------------------------------------------------------------------------------

-- A case in the caller's scope, with its payment locked first, as the report locks them.
CREATE FUNCTION vr.lock_reversal(p_tenant uuid, p_reversal uuid) RETURNS vr.payment_reversal
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r vr.payment_reversal;
BEGIN
  SELECT * INTO r FROM vr.payment_reversal WHERE reversal_id = p_reversal AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'reversal case is not in the caller''s scope';
  END IF;
  PERFORM vr.lock_instruction_chain(p_tenant, r.instruction_id);
  SELECT * INTO STRICT r FROM vr.payment_reversal WHERE reversal_id = p_reversal FOR UPDATE;
  RETURN r;
END $$;

-- Maker: propose to post a return that the processor's statement shows.
CREATE FUNCTION vr_api.propose_payment_reversal(p_reversal_id uuid, p_reason text, p_ttl_seconds integer) RETURNS jsonb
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
  p.target_journal_id := r.execution_journal_id;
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
                            'reversal_id', r.reversal_id, 'order_id', r.order_id, 'amount', p.amount::text);
END $$;

-- Checker: a different person approves the exact digest before expiry; the return posts once.
CREATE FUNCTION vr_api.approve_payment_reversal(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; r vr.payment_reversal; v_journal uuid; v_returned numeric;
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

  v_journal := vr.post_journal(c.tenant_id, r.book_id, 'R07', 'payment-reversal:' || r.reversal_id,
    ARRAY['P100', 'M200'], ARRAY['D', 'C'], ARRAY[r.amount, r.amount], p_order => r.order_id,
    p_reference => r.execution_journal_id, p_evidence_ref => r.statement_observation_id::text);
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                    classification, first_observation_id, journal_id)
  VALUES (r.perimeter_id, r.movement_ref, c.tenant_id, 'CREDIT', r.amount, p.asset_id, r.instruction_id,
          'EXECUTION_REVERSAL', r.statement_observation_id, v_journal);
  UPDATE vr.payment_reversal SET state = 'POSTED', proposal_id = p.proposal_id, journal_id = v_journal,
         decided_at = clock_timestamp(), updated_at = now()
   WHERE reversal_id = r.reversal_id;
  UPDATE vr.payment_order SET returned_amount = returned_amount + r.amount, updated_at = now()
   WHERE order_id = r.order_id RETURNING returned_amount INTO STRICT v_returned;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_journal_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, v_journal);
  PERFORM vr.emit(c.tenant_id, 'order.reversal_posted', 'payment_order', r.order_id,
                  jsonb_build_object('order_id', r.order_id, 'reversal_id', r.reversal_id, 'journal_id', v_journal,
                                     'amount', r.amount::text, 'returned_amount', v_returned::text));
  RETURN jsonb_build_object('reversal_id', r.reversal_id, 'order_id', r.order_id, 'journal_id', v_journal,
                            'state', 'POSTED', 'amount', r.amount::text, 'returned_amount', v_returned::text);
END $$;

-- One person in finance closes a case whose evidence does not hold. It posts nothing, so it needs no second person; the
-- credit line can then be recognised as what it is.
CREATE FUNCTION vr_api.reject_reversal_evidence(p_reversal_id uuid, p_reason text) RETURNS jsonb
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
  PERFORM vr.emit(c.tenant_id, 'order.reversal_rejected', 'payment_order', r.order_id,
                  jsonb_build_object('order_id', r.order_id, 'reversal_id', r.reversal_id, 'amount', r.amount::text));
  RETURN jsonb_build_object('reversal_id', r.reversal_id, 'order_id', r.order_id, 'state', 'REJECTED_EVIDENCE');
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to one purpose group; the
-- replaced functions keep their grants. As in 0012 and 0020, the merchant-facing and service groups read a case without
-- the columns that name a person or a login, and the approval envelope column by column.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.payment_reversal, vr.payment_reversal_evidence FROM PUBLIC;
GRANT SELECT ON vr.payment_reversal TO vr_rt_operations, vr_rt_finance;
GRANT SELECT (reversal_id, tenant_id, book_id, order_id, instruction_id, execution_journal_id, perimeter_id, movement_ref,
              amount, state, statement_observation_id, proposal_id, journal_id, rejection_reason, reported_at, decided_at,
              updated_at)
  ON vr.payment_reversal TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT ON vr.payment_reversal_evidence TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                                vr_rt_operations, vr_rt_finance;
GRANT SELECT (reversal_id) ON vr.approval_proposal TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
REVOKE EXECUTE ON FUNCTION
  vr.assert_order_returns(),
  vr.payment_reversal_digest(vr.approval_proposal),
  vr.lock_reversal(uuid, uuid),
  vr_api.report_payment_reversal(uuid),
  vr_api.propose_payment_reversal(uuid, text, integer),
  vr_api.approve_payment_reversal(uuid, text),
  vr_api.reject_reversal_evidence(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.report_payment_reversal(uuid) TO vr_rt_reconciliation;
GRANT EXECUTE ON FUNCTION
  vr_api.propose_payment_reversal(uuid, text, integer),
  vr_api.approve_payment_reversal(uuid, text),
  vr_api.reject_reversal_evidence(uuid, text) TO vr_rt_finance;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

-- As in 0037: every action of the envelope is withdrawn by the purpose group whose command proposes it.
DO $$
DECLARE v_unknown text;
BEGIN
  SELECT string_agg(a.action, ', ' ORDER BY a.action) INTO v_unknown
    FROM (SELECT m[1] AS action FROM pg_constraint k, regexp_matches(pg_get_constraintdef(k.oid), '''([A-Z_]+)''', 'g') AS m
           WHERE k.conrelid = 'vr.approval_proposal'::regclass AND k.conname = 'approval_proposal_action_check') AS a
    LEFT JOIN (VALUES ('INVOICE_REVERSAL', 'propose_invoice_reversal'),
                      ('PREFUND_CORRECTION', 'propose_prefund_correction'),
                      ('SETTLEMENT_DESTINATION', 'propose_settlement_destination'),
                      ('SETTLEMENT_BATCH', 'propose_settlement_batch'),
                      ('ORDER_RECONSTRUCTION', 'propose_order_reconstruction'),
                      ('BATCH_RECONSTRUCTION', 'propose_batch_reconstruction'),
                      ('CREDIT_NOTE', 'propose_credit_note'),
                      ('PAYMENT_REVERSAL', 'propose_payment_reversal'),
                      ('TENANT_RESUME', 'propose_resume'),
                      ('BOOK_UNFREEZE', 'propose_unfreeze'),
                      ('PAYOUT_LIMITS', 'propose_payout_limits')) AS m (action, proposer) USING (action)
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace
      WHERE n.nspname = 'vr_api' AND f.proname = m.proposer
        AND has_function_privilege('vr_rt_' || vr.proposing_purpose(a.action), f.oid, 'EXECUTE'));
  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION '0038: not withdrawn by the purpose group that proposes it: %', v_unknown;
  END IF;
END $$;
