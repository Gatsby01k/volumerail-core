-- 0042 — The correction of a debit. The kernel took a debit of the processor for the execution of a payment, or for a
-- disputed debit, and the processor's own statement shows another amount on that line. Two people in finance now correct
-- it, as they correct a prefund (0010), a collection (0040) and a fee (0041).
--
-- Source: the financial specification, "Correction means a linked reversing journal and corrected journal; both retain
-- original event time and actual recorded time"; J07, "Unique authoritative execution fact, not ACCEPTED acknowledgement";
-- "first debit discharges the intended entitlement; additional debit is an exception/recovery claim under contract"; the
-- durable contracts, T3: "A contradictory terminal status opens an incident and freezes affected scope; it cannot silently
-- reverse a prior execution recognition"; T4: "verify evidence provenance/amount/currency/reference/allowed status mapping".
--
-- Before this migration the statement was refused (VR409) and nothing could correct the books. A payment whose debit was
-- another amount than ordered stayed executed for the amount of the callback, and a payment whose debit was reported wrong
-- first stayed unknown for ever, although the statement showed the ordered amount.
--
--   * A finance maker proposes with a verified line of the processor's statement, a reason and a lifetime. The line names
--     the debit: the same movement, execution and currency. A different person approves that exact digest, once, before its
--     expiry and under its epoch.
--   * The approval takes back what was recorded (R06 for J07, X04 for X01) and records the debit anew by the rules of its
--     recognition (0003), both at the original event time. So the books end as if the statement had come first:
--       - the ordered amount, and the payment is still in flight: it is executed (J07);
--       - any other amount: a disputed debit (X01) that freezes the perimeter, and the payment is not executed by it.
--   * A payment whose execution is taken back is UNKNOWN again. Its principal is held in flight until evidence decides, as
--     for any unknown result, and nothing is sent again. This is the only way back from EXECUTED: a person proposes it,
--     another one approves it, and no evidence does it alone.
--   * A disputed debit whose amount is right is corrected too when it is now the one that executes its payment: the line
--     that was taken for the execution was corrected away, and this one is the ordered amount.
--   * What is taken back from a disputed debit covers the perimeter's deficit first, as a return does (0039), and the rest
--     is accessible again. The freeze stays until two people lift it.
--   * The proposal says whether the debit will be an exception, and the digest covers it. If that changed since, or the
--     debit was corrected, the approval is refused (VR412) and the proposal stays open.
--   * Replays follow: the statement answers with the corrected journal, and the superseded observation is refused as
--     different facts. The external movement keeps what was recorded first; vr.movement_in_force shows what is in force.
--   * Checked at COMMIT, whoever writes it: a payment is executed in its order, its instruction, its reservation, one debit
--     line and one journal, or in none of them; and every correction starts from the debit that was in force and names
--     journals of its amounts.
--
-- Corrections do not pass the execution gate: they correct the record of a past fact and start no execution.
--
-- Not here: a debit that the statement does not show at all; a debit with a reported or posted return, whose cases name
-- the journal that the correction would take back; a payment that the provider executed for another amount than ordered,
-- which stays unknown here as it does when the statement comes first; a debit recorded for the wrong execution; and a
-- disputed debit whose amount is right and that executes nothing, which needs its approved loss treatment (DEP01).

-- ---------------------------------------------------------------------------------------------
-- The journals, the events and the way back from an execution
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.journal_kind VALUES
  ('R06', 'SERVICING', 'Linked reversal of a corrected execution (J07): the principal is in flight again'),
  ('X04', 'SERVICING', 'Linked reversal of a corrected disputed debit (X01)');
INSERT INTO vr.journal_kind_line VALUES
  ('R06', 'D', 'P130'), ('R06', 'C', 'M230'),
  ('X04', 'D', 'X901'), ('X04', 'D', 'P100'), ('X04', 'C', 'X900');

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('order.debit_corrected', 'payment_order', 1),
  ('exception.debit_corrected', 'book', 1);

INSERT INTO vr.state_transition (machine, from_state, to_state) VALUES
  ('order', 'EXECUTED', 'UNKNOWN'),
  ('instruction', 'EXECUTED', 'UNKNOWN'),
  ('principal', 'CONSUMED', 'IN_FLIGHT');

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by fourteen actions. The correction of a debit names its statement line, which names
-- the movement; the version of the debit that it corrects; both amounts; and how much of the corrected one is an exception.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE',
                                                                  'PAYOUT_LIMITS', 'SETTLEMENT_BATCH',
                                                                  'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION',
                                                                  'CREDIT_NOTE', 'PAYMENT_REVERSAL',
                                                                  'COLLECTION_CORRECTION', 'FEE_CORRECTION',
                                                                  'DEBIT_CORRECTION')),
  DROP CONSTRAINT approval_proposal_shape,
  DROP CONSTRAINT approval_proposal_fee_correction,
  ADD COLUMN debit_version integer,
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
    WHEN 'DEBIT_CORRECTION' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NOT NULL AND amount IS NOT NULL
         AND corrected_amount IS NOT NULL AND evidence_observation_id IS NOT NULL
         AND corrected_amount > 0
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    WHEN 'FEE_CORRECTION' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NOT NULL AND amount IS NOT NULL
         AND corrected_amount IS NOT NULL AND evidence_observation_id IS NOT NULL
         AND corrected_amount > 0 AND corrected_amount <> amount
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    WHEN 'COLLECTION_CORRECTION' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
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
  ADD CONSTRAINT approval_proposal_exception CHECK (CASE action
    WHEN 'FEE_CORRECTION' THEN fee_version IS NOT NULL AND exception_amount IS NOT NULL AND debit_version IS NULL
         AND fee_version >= 0 AND exception_amount BETWEEN 0 AND corrected_amount
    WHEN 'DEBIT_CORRECTION' THEN debit_version IS NOT NULL AND exception_amount IS NOT NULL AND fee_version IS NULL
         AND debit_version >= 0 AND exception_amount IN (0, corrected_amount)
    ELSE num_nonnulls(fee_version, exception_amount, debit_version) = 0 END);
COMMENT ON COLUMN vr.approval_proposal.debit_version IS
  'The correction of a debit: the version of the debit that it corrects; 0 is the debit as it was recognised.';
COMMENT ON COLUMN vr.approval_proposal.exception_amount IS
  'The correction of a fee: how much of the corrected amount is above the cap or the available money, and so an exception. The correction of a debit: the corrected amount if it is a disputed debit, or 0 if it executes its payment.';

CREATE FUNCTION vr.debit_correction_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'target_journal_id', p.target_journal_id, 'debit_version', p.debit_version::text,
    'amount', p.amount::text, 'corrected_amount', p.corrected_amount::text, 'exception_amount', p.exception_amount::text,
    'asset_id', p.asset_id, 'evidence_observation_id', p.evidence_observation_id,
    'reason', p.reason, 'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- As in 0041, with the new action.
CREATE OR REPLACE FUNCTION vr.proposing_purpose(p_action text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  CASE p_action
    WHEN 'INVOICE_REVERSAL', 'PREFUND_CORRECTION', 'SETTLEMENT_DESTINATION', 'SETTLEMENT_BATCH',
         'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION', 'CREDIT_NOTE', 'PAYMENT_REVERSAL',
         'COLLECTION_CORRECTION', 'FEE_CORRECTION', 'DEBIT_CORRECTION' THEN RETURN 'finance';
    WHEN 'TENANT_RESUME', 'BOOK_UNFREEZE', 'PAYOUT_LIMITS' THEN RETURN 'operations';
  END CASE;
END $$;

-- ---------------------------------------------------------------------------------------------
-- The corrections of a debit
-- ---------------------------------------------------------------------------------------------

-- A debit is one journal: J07 if it executed its payment, X01 if it is disputed. A row holds both before and after, and
-- what it was before is always reversed. A debit of an execution that the ledger does not hold has no payment.
CREATE TABLE vr.debit_correction (
  proposal_id             uuid PRIMARY KEY,
  tenant_id               uuid NOT NULL,
  book_id                 uuid NOT NULL,
  perimeter_id            uuid NOT NULL,
  movement_ref            text NOT NULL,
  version                 integer NOT NULL CHECK (version > 0),
  order_id                uuid,
  instruction_id          uuid REFERENCES vr.execution_instruction,
  original_amount         numeric(38,0) NOT NULL CHECK (original_amount > 0),
  original_class          text NOT NULL CHECK (original_class IN ('EXECUTION', 'EXCEPTION')),
  original_journal_id     uuid NOT NULL,
  corrected_amount        numeric(38,0) NOT NULL CHECK (corrected_amount > 0),
  corrected_class         text NOT NULL CHECK (corrected_class IN ('EXECUTION', 'EXCEPTION')),
  corrected_journal_id    uuid NOT NULL UNIQUE,
  reversal_journal_id     uuid NOT NULL UNIQUE,
  evidence_observation_id uuid NOT NULL REFERENCES vr.observation,
  corrected_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (perimeter_id, movement_ref, version),
  -- An execution has the ordered amount, so it is never corrected into another execution.
  CONSTRAINT debit_correction_changes CHECK (corrected_class <> original_class
                                             OR (corrected_class = 'EXCEPTION' AND corrected_amount <> original_amount)),
  CONSTRAINT debit_correction_payment CHECK (num_nonnulls(order_id, instruction_id) IN (0, 2)
                                             AND (order_id IS NOT NULL
                                                  OR (original_class = 'EXCEPTION' AND corrected_class = 'EXCEPTION'))),
  FOREIGN KEY (perimeter_id, movement_ref) REFERENCES vr.external_movement (perimeter_id, movement_ref),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  FOREIGN KEY (tenant_id, book_id, order_id) REFERENCES vr.payment_order (tenant_id, book_id, order_id),
  FOREIGN KEY (tenant_id, book_id, original_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, corrected_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, reversal_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id)
);
CREATE INDEX debit_correction_instruction ON vr.debit_correction (instruction_id) WHERE instruction_id IS NOT NULL;
COMMENT ON COLUMN vr.debit_correction.corrected_class IS
  'What the debit is recorded as since this correction (vr.external_movement). EXECUTION: it executed its payment. EXCEPTION: a disputed debit.';
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.debit_correction FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.debit_correction FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The calling tenant reads its own; only the approval writes them. An api login reads them with the read scope (0022).
ALTER TABLE vr.debit_correction ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.debit_correction FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.debit_correction AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));

-- The external movements with what the corrections of their debits left in force. The columns are those of
-- vr.external_movement. SECURITY INVOKER, so the reader's row security applies.
CREATE VIEW vr.movement_in_force WITH (security_invoker = true) AS
  SELECT m.perimeter_id, m.movement_ref, m.tenant_id, m.direction, coalesce(k.corrected_amount, m.amount) AS amount,
         m.asset_id, m.instruction_id, coalesce(k.corrected_class, m.classification) AS classification,
         m.first_observation_id, coalesce(k.corrected_journal_id, m.journal_id) AS journal_id, m.recorded_at
    FROM vr.external_movement m
    LEFT JOIN LATERAL (SELECT c.corrected_amount, c.corrected_class, c.corrected_journal_id FROM vr.debit_correction c
                        WHERE c.perimeter_id = m.perimeter_id AND c.movement_ref = m.movement_ref
                        ORDER BY c.version DESC LIMIT 1) k ON true;

-- The debit of a movement as it is, or as it was before a version, in the corrected_* columns. Version 0 is the debit as
-- it was recognised. NULL if the movement is neither an execution nor a disputed debit of one; a fee is corrected as a
-- fee (0041).
CREATE FUNCTION vr.debit_in_force(p_perimeter uuid, p_ref text, p_before integer DEFAULT NULL) RETURNS vr.debit_correction
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE k vr.debit_correction; m vr.external_movement; v_assertion text;
BEGIN
  SELECT * INTO k FROM vr.debit_correction c
   WHERE c.perimeter_id = p_perimeter AND c.movement_ref = p_ref AND (p_before IS NULL OR c.version < p_before)
   ORDER BY c.version DESC LIMIT 1;
  IF FOUND THEN
    RETURN k;
  END IF;
  SELECT * INTO m FROM vr.external_movement WHERE perimeter_id = p_perimeter AND movement_ref = p_ref;
  SELECT f.assertion INTO v_assertion FROM vr.observation f WHERE f.observation_id = m.first_observation_id;
  IF m.movement_ref IS NULL OR m.classification NOT IN ('EXECUTION', 'EXCEPTION')
     OR v_assertion NOT IN ('EXECUTED', 'FEE') THEN
    RETURN NULL;
  END IF;
  k.tenant_id := m.tenant_id;
  k.perimeter_id := p_perimeter;
  k.movement_ref := p_ref;
  k.version := 0;
  k.instruction_id := m.instruction_id;
  k.corrected_amount := m.amount;
  k.corrected_class := m.classification;
  k.corrected_journal_id := m.journal_id;
  SELECT j.book_id, j.order_id INTO STRICT k.book_id, k.order_id FROM vr.journal j WHERE j.journal_id = m.journal_id;
  RETURN k;
END $$;

-- ---------------------------------------------------------------------------------------------
-- What the tables hold about an execution
-- ---------------------------------------------------------------------------------------------

-- Until now a principal ended once. A correction can take an execution back; the check below allows nothing else.
DROP TRIGGER guard ON vr.reservation;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.reservation FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('principal:principal_state', 'fee:fee_state', 'fee_consumed', 'fee_released', 'fee_excess',
                  'principal_journal_id', 'fee_journal_id', 'updated_at');
DROP TRIGGER guard ON vr.execution_instruction;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.execution_instruction FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('instruction:state', 'once:dispatch_committed_at', 'once:dispatch_journal_id', 'terminal_at', 'updated_at');
ALTER TABLE vr.reservation ADD CONSTRAINT reservation_principal_journal
  CHECK ((principal_journal_id IS NULL) = (principal_state IN ('HELD', 'IN_FLIGHT')));
ALTER TABLE vr.execution_instruction ADD CONSTRAINT execution_instruction_terminal
  CHECK ((terminal_at IS NULL) = (state NOT IN ('CANCELLED_BEFORE_DISPATCH', 'EXECUTED', 'NO_EXECUTION_PROVEN')));

-- One debit executes a payment (0038). A line that was corrected away keeps its first record, so the index cannot say it
-- any more; the check does.
DROP INDEX vr.external_movement_execution_once;
CREATE INDEX external_movement_instruction ON vr.external_movement (instruction_id) WHERE instruction_id IS NOT NULL;

-- Checked at COMMIT: a payment is executed in its order, its instruction and its reservation, by one debit line in force
-- and one journal (J07) of the ordered amount, or in none of them. SECURITY INVOKER, as vr.assert_journal_balanced is
-- (0002).
CREATE FUNCTION vr.assert_execution() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_order uuid := (to_jsonb(NEW) ->> 'order_id')::uuid;
  s record; v_lines integer; v_matching integer; v_journals integer;
BEGIN
  IF v_order IS NULL THEN
    SELECT i.order_id INTO v_order FROM vr.execution_instruction i
     WHERE i.instruction_id = (to_jsonb(NEW) ->> 'instruction_id')::uuid;
  END IF;
  SELECT o.state AS payment, i.state AS instruction, r.principal_state AS principal, r.principal_journal_id, i.instruction_id,
         i.amount INTO STRICT s
    FROM vr.payment_order o JOIN vr.execution_instruction i ON i.order_id = o.order_id
    JOIN vr.reservation r ON r.reservation_id = i.reservation_id
   WHERE o.order_id = v_order;
  SELECT count(*), count(*) FILTER (WHERE m.amount = s.amount AND m.journal_id = s.principal_journal_id)
    INTO v_lines, v_matching
    FROM vr.movement_in_force m WHERE m.instruction_id = s.instruction_id AND m.classification = 'EXECUTION';
  SELECT count(*) INTO v_journals FROM vr.journal j
   WHERE j.order_id = v_order AND j.journal_kind = 'J07'
     AND NOT EXISTS (SELECT 1 FROM vr.journal x WHERE x.reverses_journal_id = j.journal_id);
  IF (s.payment = 'EXECUTED', s.instruction = 'EXECUTED', s.principal = 'CONSUMED', v_lines, v_matching, v_journals)
     NOT IN ((true, true, true, 1, 1, 1), (false, false, false, 0, 0, 0)) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the execution of order %s does not match (order %s, instruction %s, principal %s, debit lines %s, '
                       'of them matching %s, journals %s)', v_order, s.payment, s.instruction, s.principal, v_lines,
                       v_matching, v_journals);
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER execution AFTER UPDATE OF state ON vr.payment_order
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ('EXECUTED' IN (OLD.state, NEW.state)) EXECUTE FUNCTION vr.assert_execution();
CREATE CONSTRAINT TRIGGER execution AFTER UPDATE OF state ON vr.execution_instruction
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ('EXECUTED' IN (OLD.state, NEW.state)) EXECUTE FUNCTION vr.assert_execution();
CREATE CONSTRAINT TRIGGER execution AFTER UPDATE OF principal_state, principal_journal_id ON vr.reservation
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ('CONSUMED' IN (OLD.principal_state, NEW.principal_state))
  EXECUTE FUNCTION vr.assert_execution();
CREATE CONSTRAINT TRIGGER execution AFTER INSERT ON vr.external_movement
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.classification = 'EXECUTION') EXECUTE FUNCTION vr.assert_execution();
CREATE CONSTRAINT TRIGGER execution AFTER INSERT ON vr.debit_correction
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.order_id IS NOT NULL) EXECUTE FUNCTION vr.assert_execution();

-- Checked at COMMIT: a correction starts from the debit that was in force, each journal it names is of its kind, for its
-- amount, and reverses what it says, and no return rests on what it took back.
CREATE FUNCTION vr.assert_debit_correction() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b vr.debit_correction := vr.debit_in_force(NEW.perimeter_id, NEW.movement_ref, NEW.version); v_wrong text;
BEGIN
  IF (b.version, b.order_id, b.instruction_id, b.corrected_amount, b.corrected_class, b.corrected_journal_id)
     IS DISTINCT FROM (NEW.version - 1, NEW.order_id, NEW.instruction_id, NEW.original_amount, NEW.original_class,
                       NEW.original_journal_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the correction %s of debit %s does not start from the debit that was in force', NEW.version, NEW.movement_ref);
  END IF;
  SELECT string_agg(x.kind, ', ' ORDER BY x.kind) INTO v_wrong
    FROM (VALUES (NEW.corrected_journal_id, CASE NEW.corrected_class WHEN 'EXECUTION' THEN 'J07' ELSE 'X01' END,
                  NEW.corrected_amount, NULL::uuid),
                 (NEW.reversal_journal_id, CASE NEW.original_class WHEN 'EXECUTION' THEN 'R06' ELSE 'X04' END,
                  NEW.original_amount, NEW.original_journal_id)) AS x (journal_id, kind, amount, reverses)
   WHERE NOT EXISTS (SELECT 1 FROM vr.journal j
                      WHERE j.journal_id = x.journal_id AND j.journal_kind = x.kind
                        AND j.reverses_journal_id IS NOT DISTINCT FROM x.reverses
                        AND j.order_id IS NOT DISTINCT FROM NEW.order_id
                        AND x.amount = (SELECT max(e.amount) FROM vr.entry e WHERE e.journal_id = j.journal_id));
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the correction %s of debit %s does not match its journals (%s)', NEW.version, NEW.movement_ref, v_wrong);
  END IF;
  IF EXISTS (SELECT 1 FROM vr.payment_reversal r
              WHERE r.debit_journal_id = NEW.original_journal_id AND r.state <> 'REJECTED_EVIDENCE') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the correction %s of debit %s takes back a debit that has a return', NEW.version, NEW.movement_ref);
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER debit_correction_journals AFTER INSERT ON vr.debit_correction
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_debit_correction();

-- ---------------------------------------------------------------------------------------------
-- The recognition and the returns follow the debit in force
-- ---------------------------------------------------------------------------------------------

-- As in 0041, plus: a corrected debit is recognised by its amount, its journal and its class in force.
CREATE OR REPLACE FUNCTION vr.movement_replay(p_tenant uuid, p_perimeter uuid, p_ref text, p_direction text,
                                              p_amount numeric, p_instruction uuid) RETURNS vr.external_movement
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement; k vr.prefund_correction; v_fee vr.fee_correction; v_reversal uuid;
BEGIN
  SELECT * INTO m FROM vr.movement_in_force WHERE perimeter_id = p_perimeter AND movement_ref = p_ref;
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
  END IF;
  IF m.tenant_id <> p_tenant OR m.direction <> p_direction OR m.amount <> p_amount
     OR m.instruction_id IS DISTINCT FROM p_instruction
     OR m.classification IN ('EXECUTION_REVERSAL', 'EXCEPTION_REVERSAL') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded with different facts', p_ref);
  END IF;
  RETURN m;
END $$;

-- A payment is executed: the principal in transit is discharged (J07), and the order, the instruction and the reservation
-- say so. The caller has locked them and compared the amount.
CREATE FUNCTION vr.record_execution(i vr.execution_instruction, p_key text, p_observation uuid,
                                    p_occurred_at timestamptz DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_journal uuid;
BEGIN
  v_journal := vr.post_journal(i.tenant_id, i.book_id, 'J07', p_key, ARRAY['M230', 'P130'], ARRAY['D', 'C'],
                               ARRAY[i.amount, i.amount], p_order => i.order_id, p_evidence_ref => p_observation::text,
                               p_occurred_at => p_occurred_at);
  UPDATE vr.execution_instruction SET state = 'EXECUTED', terminal_at = now(), updated_at = now()
   WHERE instruction_id = i.instruction_id;
  UPDATE vr.reservation SET principal_state = 'CONSUMED', principal_journal_id = v_journal, updated_at = now()
   WHERE reservation_id = i.reservation_id;
  UPDATE vr.payment_order SET state = 'EXECUTED', updated_at = now() WHERE order_id = i.order_id;
  PERFORM vr.emit(i.tenant_id, 'order.executed', 'payment_order', i.order_id,
                  jsonb_build_object('order_id', i.order_id, 'journal_id', v_journal));
  RETURN v_journal;
END $$;

-- As in 0041, except that an execution after one that was taken back is a journal of its own: the recognition key of the
-- first one still names the reversed journal, which would otherwise answer for it.
CREATE OR REPLACE FUNCTION vr_api.recognize_execution(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  m vr.external_movement; v_instruction uuid; v_journal uuid; v_outcome text; v_waiting jsonb;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'EXECUTED');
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
      v_journal := vr.record_execution(v_ins, 'execution:' || v_ins.instruction_id || CASE WHEN EXISTS (
          SELECT 1 FROM vr.debit_correction k WHERE k.instruction_id = v_ins.instruction_id AND k.original_class = 'EXECUTION')
        THEN ':' || o.observation_id ELSE '' END, o.observation_id);
      INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                        classification, first_observation_id, journal_id)
      VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_ins.instruction_id,
              'EXECUTION', o.observation_id, v_journal);
      RETURN jsonb_build_object('outcome', 'EXECUTED', 'journal_id', v_journal, 'order_id', v_order.order_id, 'replayed', false);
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

-- As in 0039, and the debit that comes back is the one in force.
CREATE OR REPLACE FUNCTION vr.assert_debit_returns() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_debit numeric; v_returned numeric; v_uncounted text;
BEGIN
  SELECT m.amount INTO v_debit FROM vr.movement_in_force m
   WHERE (m.perimeter_id, m.movement_ref) IN (
           SELECT x.perimeter_id, x.movement_ref FROM vr.external_movement x WHERE x.journal_id = NEW.debit_journal_id
           UNION ALL
           SELECT k.perimeter_id, k.movement_ref FROM vr.debit_correction k WHERE k.corrected_journal_id = NEW.debit_journal_id)
     AND m.tenant_id = NEW.tenant_id AND m.journal_id = NEW.debit_journal_id AND m.direction = 'DEBIT'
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

-- As in 0039, and the debit that comes back is the one in force.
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
  SELECT m.* INTO e FROM vr.movement_in_force m JOIN vr.observation d ON d.observation_id = m.first_observation_id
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
    SELECT * INTO STRICT e FROM vr.movement_in_force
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
-- The correction (finance)
-- ---------------------------------------------------------------------------------------------

-- The statement line that corrects a debit, in the caller's scope.
CREATE FUNCTION vr.load_debit_statement(p_tenant uuid, p_observation uuid) RETURNS vr.observation
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE o vr.observation;
BEGIN
  SELECT * INTO o FROM vr.observation WHERE observation_id = p_observation AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'observation is not in the caller''s scope';
  END IF;
  IF o.assertion NOT IN ('EXECUTED', 'FEE') OR o.source <> 'STATEMENT' OR o.movement_ref IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a debit is corrected only from a statement line asserting the debit';
  END IF;
  IF o.authenticity <> 'VERIFIED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'unverified evidence cannot correct a debit';
  END IF;
  RETURN o;
END $$;

-- The debit that a statement line names, in the caller's scope, locked as its recognition locks it.
CREATE FUNCTION vr.lock_debit(p_tenant uuid, o vr.observation) RETURNS vr.debit_correction
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement; k vr.debit_correction;
BEGIN
  SELECT * INTO m FROM vr.external_movement
   WHERE perimeter_id = o.perimeter_id AND movement_ref = o.movement_ref AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'no debit is recorded for this line; recognise it instead';
  END IF;
  IF m.instruction_id IS NOT NULL THEN
    PERFORM vr.lock_instruction_chain(p_tenant, m.instruction_id);
  ELSE
    PERFORM vr.lock_book_for_perimeter(p_tenant, o.perimeter_id, m.asset_id);
  END IF;
  k := vr.debit_in_force(o.perimeter_id, o.movement_ref);
  IF k.version IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'external movement %s is neither an executed payment nor a disputed debit; this command corrects only those', o.movement_ref);
  END IF;
  RETURN k;
END $$;

-- What a debit of this amount is by the rules of its recognition (0003), once what is recorded now is taken back.
CREATE FUNCTION vr.debit_outcome(k vr.debit_correction, o vr.observation) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE i vr.execution_instruction; v_principal text;
BEGIN
  IF o.assertion = 'FEE' THEN
    RETURN CASE WHEN k.instruction_id IS NULL THEN 'UNKNOWN_IDENTITY_FEE' ELSE 'EXTRA_FEE_DEBIT' END;
  END IF;
  IF k.instruction_id IS NULL THEN
    RETURN 'UNKNOWN_IDENTITY_DEBIT';
  END IF;
  SELECT * INTO STRICT i FROM vr.execution_instruction WHERE instruction_id = k.instruction_id;
  SELECT r.principal_state INTO STRICT v_principal FROM vr.reservation r WHERE r.reservation_id = i.reservation_id;
  IF k.corrected_class = 'EXECUTION' OR v_principal = 'IN_FLIGHT' THEN
    RETURN CASE WHEN o.amount = i.amount THEN 'EXECUTED' ELSE 'AMOUNT_MISMATCH' END;
  END IF;
  RETURN CASE i.state WHEN 'EXECUTED' THEN 'EXTRA_DEBIT' WHEN 'NO_EXECUTION_PROVEN' THEN 'CONTRADICTS_NO_EXECUTION'
                      ELSE 'UNDISPATCHED_IDENTITY_DEBIT' END;
END $$;

-- The evidence against the debit as it is now: the same debit in the book's currency, no return that rests on it, and
-- something that changes.
CREATE FUNCTION vr.check_debit_evidence(k vr.debit_correction, o vr.observation) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE f vr.observation; v_asset text; v_case uuid;
BEGIN
  SELECT x.* INTO STRICT f FROM vr.external_movement m JOIN vr.observation x ON x.observation_id = m.first_observation_id
   WHERE m.perimeter_id = k.perimeter_id AND m.movement_ref = k.movement_ref;
  IF f.assertion <> o.assertion OR f.provider_execution_id <> o.provider_execution_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the evidence is about the debit of another execution';
  END IF;
  SELECT b.asset_id INTO STRICT v_asset FROM vr.book b WHERE b.book_id = k.book_id;
  IF o.asset_id <> v_asset THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('observation asset %s does not match book asset %s', o.asset_id, v_asset);
  END IF;
  SELECT r.reversal_id INTO v_case FROM vr.payment_reversal r
   WHERE r.debit_journal_id = k.corrected_journal_id AND r.state <> 'REJECTED_EVIDENCE' ORDER BY r.reported_at LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'case %s reports that this debit came back; a debit with a reported or posted return is not corrected', v_case);
  END IF;
  IF o.amount = k.corrected_amount
     AND (vr.debit_outcome(k, o) = 'EXECUTED') = (k.corrected_class = 'EXECUTION') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the evidence agrees with the recorded debit: nothing to correct';
  END IF;
END $$;

-- Maker: propose the correction of a debit to its statement line.
CREATE FUNCTION vr_api.propose_debit_correction(p_observation_id uuid, p_reason text, p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  o vr.observation; k vr.debit_correction; p vr.approval_proposal; v_outcome text;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  p.authorization_epoch := vr.lock_epoch();
  o := vr.load_debit_statement(c.tenant_id, p_observation_id);
  k := vr.lock_debit(c.tenant_id, o);
  PERFORM vr.check_debit_evidence(k, o);
  v_outcome := vr.debit_outcome(k, o);
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := k.book_id;
  p.action := 'DEBIT_CORRECTION';
  p.target_journal_id := k.corrected_journal_id;
  p.debit_version := k.version;
  p.amount := k.corrected_amount;
  p.corrected_amount := o.amount;
  p.exception_amount := CASE v_outcome WHEN 'EXECUTED' THEN 0 ELSE o.amount END;
  p.asset_id := o.asset_id;
  p.reason := p_reason;
  p.evidence_ref := o.observation_id::text;
  p.evidence_observation_id := o.observation_id;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.debit_correction_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a correction needs a reason of 3-500 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'movement_ref', k.movement_ref));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest, 'expires_at', p.expires_at,
                            'movement_ref', k.movement_ref, 'order_id', k.order_id, 'outcome', v_outcome,
                            'amount', p.amount::text, 'corrected_amount', p.corrected_amount::text,
                            'exception_amount', p.exception_amount::text);
END $$;

-- Checker: a different person approves the exact digest before expiry. What was recorded is taken back first, and then the
-- debit is recorded as its recognition would record it now. Both journals keep the event time of the debit.
CREATE FUNCTION vr_api.approve_debit_correction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; o vr.observation; b vr.debit_correction; k vr.debit_correction;
  v_ins vr.execution_instruction; v_outcome text; v_exception numeric; v_covers numeric; v_at timestamptz; v_state text;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'DEBIT_CORRECTION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a debit correction', p.action);
  END IF;
  v_epoch := vr.lock_epoch();
  o := vr.load_debit_statement(c.tenant_id, p.evidence_observation_id);
  b := vr.lock_debit(c.tenant_id, o);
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.debit_correction_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  -- The debit and its payment as they are now.
  IF b.version <> p.debit_version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the debit was corrected after the proposal; propose again';
  END IF;
  v_outcome := vr.debit_outcome(b, o);
  v_exception := CASE v_outcome WHEN 'EXECUTED' THEN 0 ELSE o.amount END;
  IF v_exception <> p.exception_amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'the correction would now record %s as an exception (%s), not the %s that was proposed; propose again',
      v_exception, v_outcome, p.exception_amount);
  END IF;
  PERFORM vr.check_debit_evidence(b, o);

  k.proposal_id := p.proposal_id;
  k.tenant_id := c.tenant_id;
  k.book_id := b.book_id;
  k.perimeter_id := b.perimeter_id;
  k.movement_ref := b.movement_ref;
  k.version := b.version + 1;
  k.order_id := b.order_id;
  k.instruction_id := b.instruction_id;
  k.original_amount := b.corrected_amount;
  k.original_class := b.corrected_class;
  k.original_journal_id := b.corrected_journal_id;
  k.corrected_amount := p.corrected_amount;
  k.corrected_class := CASE v_outcome WHEN 'EXECUTED' THEN 'EXECUTION' ELSE 'EXCEPTION' END;
  k.evidence_observation_id := o.observation_id;
  SELECT j.occurred_at INTO STRICT v_at FROM vr.journal j WHERE j.journal_id = k.original_journal_id;
  SELECT * INTO v_ins FROM vr.execution_instruction WHERE instruction_id = k.instruction_id;

  IF k.original_class = 'EXECUTION' THEN
    -- The result of the payment is unknown again, and its principal is held in flight.
    k.reversal_journal_id := vr.post_journal(c.tenant_id, k.book_id, 'R06', 'execution-reversal:' || p.proposal_id,
      ARRAY['P130', 'M230'], ARRAY['D', 'C'], ARRAY[k.original_amount, k.original_amount],
      p_order => k.order_id, p_evidence_ref => o.observation_id::text, p_reverses => k.original_journal_id,
      p_occurred_at => v_at);
    UPDATE vr.execution_instruction SET state = 'UNKNOWN', terminal_at = NULL, updated_at = now()
     WHERE instruction_id = k.instruction_id;
    UPDATE vr.reservation SET principal_state = 'IN_FLIGHT', principal_journal_id = NULL, updated_at = now()
     WHERE reservation_id = v_ins.reservation_id;
    UPDATE vr.payment_order SET state = 'UNKNOWN', updated_at = now() WHERE order_id = k.order_id;
  ELSE
    -- The disputed debit covers the deficit first, and the rest is accessible again.
    v_covers := least(k.original_amount, coalesce(vr.balance_of(k.book_id, 'X901'), 0));
    k.reversal_journal_id := vr.post_journal(c.tenant_id, k.book_id, 'X04', 'exception-reversal:' || p.proposal_id,
      ARRAY['X900'] || CASE WHEN v_covers > 0 THEN ARRAY['X901'] ELSE '{}' END
                    || CASE WHEN v_covers < k.original_amount THEN ARRAY['P100'] ELSE '{}' END,
      ARRAY['C'] || CASE WHEN v_covers > 0 THEN ARRAY['D'] ELSE '{}' END
                 || CASE WHEN v_covers < k.original_amount THEN ARRAY['D'] ELSE '{}' END,
      ARRAY[k.original_amount] || CASE WHEN v_covers > 0 THEN ARRAY[v_covers] ELSE '{}' END
                               || CASE WHEN v_covers < k.original_amount THEN ARRAY[k.original_amount - v_covers] ELSE '{}' END,
      p_order => k.order_id, p_evidence_ref => o.observation_id::text, p_reverses => k.original_journal_id,
      p_occurred_at => v_at);
  END IF;

  IF k.corrected_class = 'EXECUTION' THEN
    k.corrected_journal_id := vr.record_execution(v_ins, 'execution-correction:' || p.proposal_id, o.observation_id, v_at);
  ELSE
    k.corrected_journal_id := vr.external_debit_exception(c.tenant_id, k.book_id, k.corrected_amount,
      'exception-correction:' || p.proposal_id, v_outcome, k.order_id, o.observation_id, v_at);
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = k.order_id;
    IF v_outcome = 'CONTRADICTS_NO_EXECUTION' THEN
      UPDATE vr.collection x SET contradiction_flag = true, updated_at = now()
        FROM vr.payment_order q WHERE q.order_id = k.order_id AND x.collection_id = q.refund_of_collection_id;
    END IF;
  END IF;
  k.corrected_at := clock_timestamp();
  INSERT INTO vr.debit_correction VALUES (k.*);
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_journal_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, k.corrected_journal_id);
  SELECT q.state INTO v_state FROM vr.payment_order q WHERE q.order_id = k.order_id;
  PERFORM vr.emit(c.tenant_id, CASE WHEN k.order_id IS NULL THEN 'exception.debit_corrected' ELSE 'order.debit_corrected' END,
                  CASE WHEN k.order_id IS NULL THEN 'book' ELSE 'payment_order' END, coalesce(k.order_id, k.book_id),
                  jsonb_strip_nulls(jsonb_build_object(
                    'order_id', k.order_id, 'book_id', k.book_id, 'proposal_id', p.proposal_id, 'state', v_state,
                    'outcome', v_outcome, 'amount', k.original_amount::text, 'corrected_amount', k.corrected_amount::text,
                    'exception', v_exception::text)));
  RETURN jsonb_build_object('movement_ref', k.movement_ref, 'order_id', k.order_id, 'order_state', v_state,
                            'outcome', v_outcome, 'amount', k.original_amount::text,
                            'corrected_amount', k.corrected_amount::text, 'exception_amount', v_exception::text,
                            'corrected_journal_id', k.corrected_journal_id, 'reversal_journal_id', k.reversal_journal_id);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to one purpose group; the
-- replaced functions keep their grants. No new column names a person or a login. The view is the kernel's own.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.debit_correction, vr.movement_in_force FROM PUBLIC;
GRANT SELECT ON vr.debit_correction TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                       vr_rt_operations, vr_rt_finance;
GRANT SELECT (debit_version) ON vr.approval_proposal
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
REVOKE EXECUTE ON FUNCTION
  vr.debit_correction_digest(vr.approval_proposal),
  vr.debit_in_force(uuid, text, integer),
  vr.assert_execution(),
  vr.assert_debit_correction(),
  vr.record_execution(vr.execution_instruction, text, uuid, timestamptz),
  vr.load_debit_statement(uuid, uuid),
  vr.lock_debit(uuid, vr.observation),
  vr.debit_outcome(vr.debit_correction, vr.observation),
  vr.check_debit_evidence(vr.debit_correction, vr.observation),
  vr_api.propose_debit_correction(uuid, text, integer),
  vr_api.approve_debit_correction(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  vr_api.propose_debit_correction(uuid, text, integer),
  vr_api.approve_debit_correction(uuid, text) TO vr_rt_finance;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

-- As in 0041: every action of the envelope is withdrawn by the purpose group whose command proposes it.
DO $$
DECLARE v_unknown text;
BEGIN
  SELECT string_agg(a.action, ', ' ORDER BY a.action) INTO v_unknown
    FROM (SELECT m[1] AS action FROM pg_constraint k, regexp_matches(pg_get_constraintdef(k.oid), '''([A-Z_]+)''', 'g') AS m
           WHERE k.conrelid = 'vr.approval_proposal'::regclass AND k.conname = 'approval_proposal_action_check') AS a
    LEFT JOIN (VALUES ('INVOICE_REVERSAL', 'propose_invoice_reversal'),
                      ('PREFUND_CORRECTION', 'propose_prefund_correction'),
                      ('COLLECTION_CORRECTION', 'propose_collection_correction'),
                      ('FEE_CORRECTION', 'propose_fee_correction'),
                      ('DEBIT_CORRECTION', 'propose_debit_correction'),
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
    RAISE EXCEPTION '0042: not withdrawn by the purpose group that proposes it: %', v_unknown;
  END IF;
END $$;
