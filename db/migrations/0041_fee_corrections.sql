-- 0041 — The correction of a fee. The processor took a fee, the kernel recorded one amount, and the processor's own
-- statement shows another. Two people in finance now correct it, as they correct a prefund (0010) and a collection (0040).
--
-- Source: the financial specification, "Correction means a linked reversing journal and corrected journal; both retain
-- original event time and actual recorded time"; J04, "Actual processor debit; this is not VolumeRail corporate processing
-- expense"; J08, "Evidence-linked processor charge, recognition key distinct from principal"; "Unexpected fee, reversal or
-- chargeback above usable entitlement: record actual fact to a designated deficit/exception account with provenance,
-- restrict merchant and processor perimeter, and require approved debt/impairment treatment"; the flows, "Unquoted charges
-- open fee-discrepancy case".
--
-- Before this migration the statement was refused (VR409) and nothing could correct the books. A fee recorded too high was
-- lost to the merchant, and one recorded too low left money in the books that the processor had taken.
--
--   * Two kinds of fee are corrected: the fee of a payment, taken from its reserved cap (J08, J09), and the fee of a
--     collection, taken from the available money (J04). Both also when they were recorded as an exception (X01).
--   * A finance maker proposes with a verified line of the processor's statement, a reason and a lifetime. The line names
--     the fee: the same movement, payment or collection, and currency, with another amount. A different person approves that
--     exact digest, once, before its expiry and under its epoch.
--   * The approval takes back what was recorded (R04, R08) and records the corrected fee (J04, J08), both at the original
--     event time. The rest of the cap follows by the difference: a lower fee releases more of it (J09), a higher one takes
--     back what was released too much (R09). So the floors judge the net effect, and no unit of a cap is released twice.
--   * The corrected fee is recorded by the rules of its recognition. What is above the cap, or above what the merchant has
--     available, is an exception (X01): it freezes the perimeter and never lowers the merchant's claim. An exception that
--     was recorded is taken back first (X03): it covers the perimeter's deficit, as a return does (0039), and the rest is
--     accessible again. The freeze stays until two people lift it.
--   * The proposal says how much will be an exception, and the digest covers it. If that changed since, or the fee was
--     corrected, the approval is refused (VR412) and the proposal stays open.
--   * Replays follow: the statement answers with the corrected journal, and the superseded observation is refused as
--     different facts. The external movement keeps what was recorded first.
--   * Checked at COMMIT, whoever writes it: the fee of a payment equals its journals, and every correction starts from the
--     fee that was in force and names journals of its amounts.
--
-- Two defects are fixed as well.
--
--   * One debit line could answer for two debits. A line recorded as the fee of a collection answered "already recorded"
--     as the fee of another collection, as the fee of an unknown execution and as an execution, and the fee of a payment
--     answered so for the payment itself. The books did not change, but the caller learned that a fact was recorded which
--     was not. Now that is VR409, as for a credit line since 0040.
--   * The fee of a known payment (0003) did not compare the currency of its evidence with that of the book: a fee of 20 in
--     another currency took 20 from the cap in the book's. Now that is VR422.
--
-- Corrections do not pass the execution gate: they correct the record of a past fact and start no execution.
--
-- Not here: a fee that the statement does not show at all, or a fee recorded as zero that it shows; a disputed debit that
-- was never a recognised fee (a second fee, or one of an unknown execution); a fee recorded for the wrong payment; an
-- exception whose amount is right, which needs its approved debt or loss treatment (DEP01).

-- ---------------------------------------------------------------------------------------------
-- The journals and the events
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.journal_kind VALUES
  ('R04', 'SERVICING', 'Linked reversal of a corrected collection fee (J04)'),
  ('R08', 'SERVICING', 'Linked reversal of a corrected outgoing fee (J08)'),
  ('R09', 'SERVICING', 'The part of a released fee cap (J09) that a corrected fee takes back'),
  ('X03', 'SERVICING', 'Linked reversal of the disputed part of a corrected fee (X01)');
INSERT INTO vr.journal_kind_line VALUES
  ('R04', 'D', 'P100'), ('R04', 'C', 'M200'),
  ('R08', 'D', 'P120'), ('R08', 'C', 'M220'),
  ('R09', 'D', 'P120'), ('R09', 'D', 'M200'), ('R09', 'C', 'P100'), ('R09', 'C', 'M220'),
  ('X03', 'D', 'X901'), ('X03', 'D', 'P100'), ('X03', 'C', 'X900');

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('fee.corrected', 'payment_order', 1),
  ('collection.fee_corrected', 'collection', 1);

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by thirteen actions. The correction of a fee names its statement line, which names the
-- movement; the version of the fee that it corrects; both amounts; and how much of the corrected one is an exception.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE',
                                                                  'PAYOUT_LIMITS', 'SETTLEMENT_BATCH',
                                                                  'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION',
                                                                  'CREDIT_NOTE', 'PAYMENT_REVERSAL',
                                                                  'COLLECTION_CORRECTION', 'FEE_CORRECTION')),
  DROP CONSTRAINT approval_proposal_shape,
  ADD COLUMN fee_version integer,
  ADD COLUMN exception_amount numeric(38,0),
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
  ADD CONSTRAINT approval_proposal_fee_correction CHECK (CASE WHEN action = 'FEE_CORRECTION'
    THEN fee_version IS NOT NULL AND exception_amount IS NOT NULL
         AND fee_version >= 0 AND exception_amount BETWEEN 0 AND corrected_amount
    ELSE num_nonnulls(fee_version, exception_amount) = 0 END);
COMMENT ON COLUMN vr.approval_proposal.fee_version IS
  'The correction of a fee: the version of the fee that it corrects; 0 is the fee as it was recognised.';
COMMENT ON COLUMN vr.approval_proposal.exception_amount IS
  'The correction of a fee: how much of the corrected amount is above the cap or the available money, and so an exception.';

CREATE FUNCTION vr.fee_correction_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'target_journal_id', p.target_journal_id, 'fee_version', p.fee_version::text,
    'amount', p.amount::text, 'corrected_amount', p.corrected_amount::text, 'exception_amount', p.exception_amount::text,
    'asset_id', p.asset_id, 'evidence_observation_id', p.evidence_observation_id,
    'reason', p.reason, 'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- As in 0040, with the new action.
CREATE OR REPLACE FUNCTION vr.proposing_purpose(p_action text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  CASE p_action
    WHEN 'INVOICE_REVERSAL', 'PREFUND_CORRECTION', 'SETTLEMENT_DESTINATION', 'SETTLEMENT_BATCH',
         'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION', 'CREDIT_NOTE', 'PAYMENT_REVERSAL',
         'COLLECTION_CORRECTION', 'FEE_CORRECTION' THEN RETURN 'finance';
    WHEN 'TENANT_RESUME', 'BOOK_UNFREEZE', 'PAYOUT_LIMITS' THEN RETURN 'operations';
  END CASE;
END $$;

-- ---------------------------------------------------------------------------------------------
-- The corrections of a fee
-- ---------------------------------------------------------------------------------------------

-- A fee has up to two parts: the fee itself (J04 or J08) and an exception (X01). A row holds both before and after. A fee
-- whose amount did not change keeps its journal; an exception is always taken back and, if there still is one, recorded
-- anew, because what the merchant has available decides its size. The fee belongs to a payment or to a collection.
CREATE TABLE vr.fee_correction (
  proposal_id                    uuid PRIMARY KEY,
  tenant_id                      uuid NOT NULL,
  book_id                        uuid NOT NULL,
  perimeter_id                   uuid NOT NULL,
  movement_ref                   text NOT NULL,
  version                        integer NOT NULL CHECK (version > 0),
  order_id                       uuid,
  collection_id                  uuid,
  original_amount                numeric(38,0) NOT NULL CHECK (original_amount > 0),
  original_exception             numeric(38,0) NOT NULL CHECK (original_exception BETWEEN 0 AND original_amount),
  original_fee_journal_id        uuid,
  original_exception_journal_id  uuid,
  corrected_amount               numeric(38,0) NOT NULL CHECK (corrected_amount > 0),
  corrected_exception            numeric(38,0) NOT NULL CHECK (corrected_exception BETWEEN 0 AND corrected_amount),
  corrected_fee_journal_id       uuid,
  corrected_exception_journal_id uuid,
  fee_reversal_journal_id        uuid UNIQUE,
  exception_reversal_journal_id  uuid UNIQUE,
  release_journal_id             uuid UNIQUE,
  evidence_observation_id        uuid NOT NULL REFERENCES vr.observation,
  corrected_at                   timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (perimeter_id, movement_ref, version),
  CHECK (corrected_amount <> original_amount),
  CONSTRAINT fee_correction_of_one CHECK (num_nonnulls(order_id, collection_id) = 1),
  CONSTRAINT fee_correction_parts CHECK (
    (original_fee_journal_id IS NULL) = (original_exception = original_amount)
    AND (original_exception_journal_id IS NULL) = (original_exception = 0)
    AND (corrected_fee_journal_id IS NULL) = (corrected_exception = corrected_amount)
    AND (corrected_exception_journal_id IS NULL) = (corrected_exception = 0)),
  -- What was taken back is reversed.
  CONSTRAINT fee_correction_reversals CHECK (
    (fee_reversal_journal_id IS NOT NULL)
      = (original_fee_journal_id IS NOT NULL AND corrected_fee_journal_id IS DISTINCT FROM original_fee_journal_id)
    AND (exception_reversal_journal_id IS NOT NULL) = (original_exception_journal_id IS NOT NULL)
    AND (original_exception_journal_id IS NULL
         OR corrected_exception_journal_id IS DISTINCT FROM original_exception_journal_id)),
  -- Only a payment has a cap, whose rest moves when the fee itself does.
  CONSTRAINT fee_correction_cap CHECK (
    (release_journal_id IS NOT NULL)
      = (order_id IS NOT NULL AND corrected_amount - corrected_exception <> original_amount - original_exception)),
  FOREIGN KEY (perimeter_id, movement_ref) REFERENCES vr.external_movement (perimeter_id, movement_ref),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  FOREIGN KEY (tenant_id, book_id, order_id) REFERENCES vr.payment_order (tenant_id, book_id, order_id),
  FOREIGN KEY (tenant_id, collection_id) REFERENCES vr.collection (tenant_id, collection_id),
  FOREIGN KEY (tenant_id, book_id, original_fee_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, original_exception_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, corrected_fee_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, corrected_exception_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, fee_reversal_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, exception_reversal_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, release_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id)
);
CREATE INDEX fee_correction_order ON vr.fee_correction (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX fee_correction_collection ON vr.fee_correction (collection_id) WHERE collection_id IS NOT NULL;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.fee_correction FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.fee_correction FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The calling tenant reads its own; only the approval writes them. An api login reads them with the read scope (0022).
ALTER TABLE vr.fee_correction ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.fee_correction FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.fee_correction AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));

-- The fee of a movement as it is, or as it was before a version, in the corrected_* columns. Version 0 is the fee as it
-- was recognised, read from the movement and its journals. NULL if the movement is not a recognised fee.
CREATE FUNCTION vr.fee_in_force(p_perimeter uuid, p_ref text, p_before integer DEFAULT NULL) RETURNS vr.fee_correction
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE k vr.fee_correction; m vr.external_movement; f vr.observation; v_instruction uuid;
BEGIN
  SELECT * INTO k FROM vr.fee_correction c
   WHERE c.perimeter_id = p_perimeter AND c.movement_ref = p_ref AND (p_before IS NULL OR c.version < p_before)
   ORDER BY c.version DESC LIMIT 1;
  IF FOUND THEN
    RETURN k;
  END IF;
  SELECT * INTO m FROM vr.external_movement WHERE perimeter_id = p_perimeter AND movement_ref = p_ref;
  SELECT * INTO f FROM vr.observation WHERE observation_id = m.first_observation_id;
  IF m.classification = 'EXECUTION_FEE' THEN
    SELECT r.order_id, r.book_id, i.instruction_id INTO STRICT k.order_id, k.book_id, v_instruction
      FROM vr.execution_instruction i JOIN vr.reservation r ON r.reservation_id = i.reservation_id
     WHERE i.instruction_id = m.instruction_id;
    SELECT j.journal_id INTO k.corrected_fee_journal_id FROM vr.journal j
     WHERE j.tenant_id = m.tenant_id AND j.recognition_key = 'fee:' || v_instruction;
    SELECT j.journal_id INTO k.corrected_exception_journal_id FROM vr.journal j
     WHERE j.tenant_id = m.tenant_id AND j.recognition_key = 'fee-excess:' || v_instruction;
    SELECT coalesce(max(e.amount), 0) INTO k.corrected_exception FROM vr.entry e
     WHERE e.journal_id = k.corrected_exception_journal_id;
  ELSIF m.classification = 'COLLECTION_FEE' OR (m.classification = 'EXCEPTION' AND f.assertion = 'COLLECTION_FEE') THEN
    SELECT x.collection_id, x.book_id INTO STRICT k.collection_id, k.book_id FROM vr.collection x
     WHERE x.perimeter_id = p_perimeter AND x.movement_ref = f.related_movement_ref;
    IF m.classification = 'COLLECTION_FEE' THEN
      k.corrected_exception := 0;
      k.corrected_fee_journal_id := m.journal_id;
    ELSE
      k.corrected_exception := m.amount;
      k.corrected_exception_journal_id := m.journal_id;
    END IF;
  ELSE
    RETURN NULL;
  END IF;
  k.tenant_id := m.tenant_id;
  k.perimeter_id := p_perimeter;
  k.movement_ref := p_ref;
  k.version := 0;
  k.corrected_amount := m.amount;
  RETURN k;
END $$;

-- Until now the fee of a payment was set once. A correction changes it; the check below keeps it equal to its journals.
DROP TRIGGER guard ON vr.reservation;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.reservation FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('principal:principal_state', 'fee:fee_state', 'fee_consumed', 'fee_released', 'fee_excess',
                  'once:principal_journal_id', 'fee_journal_id', 'updated_at');

-- Checked at COMMIT: what a resolved fee consumed, released and exceeded is what its journals say, and the journal that it
-- names is not reversed. A hold that ended before the dispatch has no fee (0003). SECURITY INVOKER, as
-- vr.assert_journal_balanced is (0002).
CREATE FUNCTION vr.assert_fee_journals() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r vr.reservation; v_consumed numeric; v_released numeric; v_excess numeric;
BEGIN
  SELECT * INTO STRICT r FROM vr.reservation WHERE reservation_id = NEW.reservation_id;
  IF r.fee_state <> 'RESOLVED' OR r.fee_journal_id IS NOT DISTINCT FROM r.principal_journal_id THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(sum(CASE x.kind WHEN 'J08' THEN x.amount WHEN 'R08' THEN -x.amount END), 0),
         coalesce(sum(CASE x.kind WHEN 'J09' THEN x.amount WHEN 'R09' THEN -x.amount END), 0),
         coalesce(sum(CASE x.kind WHEN 'X01' THEN x.amount WHEN 'X03' THEN -x.amount END), 0)
    INTO v_consumed, v_released, v_excess
    FROM (SELECT j.journal_kind AS kind, (SELECT max(e.amount) FROM vr.entry e WHERE e.journal_id = j.journal_id) AS amount
            FROM vr.journal j
           WHERE j.tenant_id = r.tenant_id AND j.order_id = r.order_id
             AND (j.journal_kind IN ('J08', 'R08', 'J09', 'R09', 'X03')
                  OR j.journal_kind = 'X01' AND j.recognition_key LIKE 'fee-excess:%')) AS x;
  IF (r.fee_consumed, r.fee_released, r.fee_excess) IS DISTINCT FROM (v_consumed, v_released, v_excess)
     OR EXISTS (SELECT 1 FROM vr.journal j WHERE j.reverses_journal_id = r.fee_journal_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the fee of order %s (consumed %s, released %s, above %s) does not match its journals (%s, %s, %s)',
                       r.order_id, r.fee_consumed, r.fee_released, r.fee_excess, v_consumed, v_released, v_excess);
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER fee_journals
  AFTER UPDATE OF fee_state, fee_consumed, fee_released, fee_excess, fee_journal_id ON vr.reservation
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_fee_journals();

-- Checked at COMMIT: a correction starts from the fee that was in force, and each journal it names is of its kind, for its
-- amount, and reverses what it says.
CREATE FUNCTION vr.assert_fee_correction() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b vr.fee_correction := vr.fee_in_force(NEW.perimeter_id, NEW.movement_ref, NEW.version); v_wrong text;
        v_fee text := CASE WHEN NEW.order_id IS NULL THEN '04' ELSE '08' END;
        v_was numeric := NEW.original_amount - NEW.original_exception;
        v_is numeric := NEW.corrected_amount - NEW.corrected_exception;
BEGIN
  IF (b.version, b.order_id, b.collection_id, b.corrected_amount, b.corrected_exception, b.corrected_fee_journal_id,
      b.corrected_exception_journal_id)
     IS DISTINCT FROM (NEW.version - 1, NEW.order_id, NEW.collection_id, NEW.original_amount, NEW.original_exception,
                       NEW.original_fee_journal_id, NEW.original_exception_journal_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the correction %s of fee %s does not start from the fee that was in force', NEW.version, NEW.movement_ref);
  END IF;
  SELECT string_agg(x.kind, ', ' ORDER BY x.kind) INTO v_wrong
    FROM (VALUES (NEW.corrected_fee_journal_id, 'J' || v_fee, v_is, NULL::uuid),
                 (NEW.fee_reversal_journal_id, 'R' || v_fee, v_was, NEW.original_fee_journal_id),
                 (NEW.corrected_exception_journal_id, 'X01', NEW.corrected_exception, NULL),
                 (NEW.exception_reversal_journal_id, 'X03', NEW.original_exception, NEW.original_exception_journal_id),
                 (NEW.release_journal_id, CASE WHEN v_is < v_was THEN 'J09' ELSE 'R09' END, abs(v_is - v_was), NULL))
         AS x (journal_id, kind, amount, reverses)
   WHERE x.journal_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM vr.journal j
                      WHERE j.journal_id = x.journal_id AND j.journal_kind = x.kind
                        AND j.reverses_journal_id IS NOT DISTINCT FROM x.reverses
                        AND j.order_id IS NOT DISTINCT FROM NEW.order_id
                        AND x.amount = (SELECT max(e.amount) FROM vr.entry e WHERE e.journal_id = j.journal_id));
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the correction %s of fee %s does not match its journals (%s)', NEW.version, NEW.movement_ref, v_wrong);
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER fee_correction_journals AFTER INSERT ON vr.fee_correction
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_fee_correction();

-- ---------------------------------------------------------------------------------------------
-- One debit line is one fact, and a fee is in the book's currency
-- ---------------------------------------------------------------------------------------------

-- As in 0040, plus: a corrected fee is recognised by its amount and its journal in force.
CREATE OR REPLACE FUNCTION vr.movement_replay(p_tenant uuid, p_perimeter uuid, p_ref text, p_direction text,
                                              p_amount numeric, p_instruction uuid) RETURNS vr.external_movement
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement; k vr.prefund_correction; v_fee vr.fee_correction; v_reversal uuid;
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

-- A debit that is reported again is the same debit: of the same kind, for the same execution, and a collection fee of the
-- same collection. Another one with the same reference and amount contradicts what was recorded.
CREATE FUNCTION vr.require_same_debit(m vr.external_movement, o vr.observation) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE f vr.observation;
BEGIN
  SELECT * INTO STRICT f FROM vr.observation WHERE observation_id = m.first_observation_id;
  IF f.assertion <> o.assertion OR f.provider_execution_id IS DISTINCT FROM o.provider_execution_id
     OR (o.assertion = 'COLLECTION_FEE' AND f.related_movement_ref <> o.related_movement_ref) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded with different facts', m.movement_ref);
  END IF;
END $$;

-- As in 0003, plus: the line of another debit is not a replay of this fee.
CREATE OR REPLACE FUNCTION vr_api.recognize_collection_fee(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_col vr.collection; m vr.external_movement;
  v_journal uuid; v_outcome text; v_class text;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'COLLECTION_FEE');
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
  IF vr.balance_of(v_book.book_id, 'P100') >= o.amount AND vr.balance_of(v_book.book_id, 'M200') >= o.amount THEN
    v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J04',
      'collection-fee:' || o.perimeter_id || ':' || o.movement_ref, ARRAY['M200', 'P100'], ARRAY['D', 'C'],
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

-- As in 0035, plus: the line of another debit is not a replay of this execution.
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
      v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J07', 'execution:' || v_ins.instruction_id,
        ARRAY['M230', 'P130'], ARRAY['D', 'C'], ARRAY[o.amount, o.amount],
        p_order => v_order.order_id, p_evidence_ref => o.observation_id::text);
      UPDATE vr.execution_instruction SET state = 'EXECUTED', terminal_at = now(), updated_at = now()
       WHERE instruction_id = v_ins.instruction_id;
      UPDATE vr.reservation SET principal_state = 'CONSUMED', principal_journal_id = v_journal, updated_at = now()
       WHERE reservation_id = v_res.reservation_id;
      UPDATE vr.payment_order SET state = 'EXECUTED', updated_at = now() WHERE order_id = v_order.order_id;
      INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                        classification, first_observation_id, journal_id)
      VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_ins.instruction_id,
              'EXECUTION', o.observation_id, v_journal);
      PERFORM vr.emit(c.tenant_id, 'order.executed', 'payment_order', v_order.order_id,
                      jsonb_build_object('order_id', v_order.order_id, 'journal_id', v_journal));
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

-- As in 0035, plus: the line of another debit is not a replay of this fee, and the fee is in the book's currency.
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

-- As in 0002, plus: a corrected exception keeps the event time of what it corrects.
DROP FUNCTION vr.external_debit_exception(uuid, uuid, numeric, text, text, uuid, uuid);
CREATE FUNCTION vr.external_debit_exception(
  p_tenant uuid, p_book uuid, p_amount numeric, p_key text, p_kind text,
  p_order uuid, p_observation uuid, p_occurred_at timestamptz DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_cash     numeric := greatest(coalesce(vr.balance_of(p_book, 'P100'), 0), 0);
  v_covered  numeric := least(p_amount, v_cash);
  v_deficit  numeric := p_amount - least(p_amount, v_cash);
  v_charts   text[] := ARRAY['X900'];
  v_sides    text[] := ARRAY['D'];
  v_amounts  numeric[] := ARRAY[p_amount];
  v_journal  uuid;
BEGIN
  IF v_covered > 0 THEN
    -- array_append: `text[] || 'P100'` would parse the literal as an array.
    v_charts := array_append(v_charts, 'P100'); v_sides := array_append(v_sides, 'C');
    v_amounts := array_append(v_amounts, v_covered);
  END IF;
  IF v_deficit > 0 THEN
    v_charts := array_append(v_charts, 'X901'); v_sides := array_append(v_sides, 'C');
    v_amounts := array_append(v_amounts, v_deficit);
  END IF;
  v_journal := vr.post_journal(p_tenant, p_book, 'X01', p_key, v_charts, v_sides, v_amounts,
                               p_order => p_order, p_evidence_ref => p_observation::text,
                               p_occurred_at => p_occurred_at);
  PERFORM vr.freeze_book(p_book, p_kind);
  INSERT INTO vr.financial_incident (tenant_id, book_id, kind, order_id, observation_id, amount, journal_id)
  VALUES (p_tenant, p_book, p_kind, p_order, p_observation, p_amount, v_journal)
  ON CONFLICT (tenant_id, observation_id, kind) DO NOTHING;
  PERFORM vr.emit(p_tenant, 'exception.external_debit', 'book', p_book,
                  jsonb_build_object('book_id', p_book, 'kind', p_kind, 'order_id', p_order,
                                     'amount', p_amount::text, 'deficit', v_deficit::text, 'journal_id', v_journal));
  RETURN v_journal;
END $$;

-- ---------------------------------------------------------------------------------------------
-- The correction (finance)
-- ---------------------------------------------------------------------------------------------

-- The fee that a statement line names, in the caller's scope, locked as its recognition locks it.
CREATE FUNCTION vr.lock_fee(p_tenant uuid, o vr.observation) RETURNS vr.fee_correction
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement; k vr.fee_correction;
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
  k := vr.fee_in_force(o.perimeter_id, o.movement_ref);
  IF k.version IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('external movement %s is not a recognised fee; this command corrects only a fee', o.movement_ref);
  END IF;
  RETURN k;
END $$;

-- The statement line that corrects a fee, in the caller's scope.
CREATE FUNCTION vr.load_fee_statement(p_tenant uuid, p_observation uuid) RETURNS vr.observation
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE o vr.observation;
BEGIN
  SELECT * INTO o FROM vr.observation WHERE observation_id = p_observation AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'observation is not in the caller''s scope';
  END IF;
  IF o.assertion NOT IN ('FEE', 'COLLECTION_FEE') OR o.source <> 'STATEMENT' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a fee is corrected only from a statement line asserting the fee';
  END IF;
  IF o.authenticity <> 'VERIFIED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'unverified evidence cannot correct a fee';
  END IF;
  IF o.movement_ref IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a statement without a line of the fee names no fee to correct';
  END IF;
  RETURN o;
END $$;

-- The evidence against the fee as it is now: the same payment or collection, in the book's currency, with another amount.
CREATE FUNCTION vr.check_fee_evidence(k vr.fee_correction, o vr.observation) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_asset text;
BEGIN
  IF k.order_id IS NOT NULL AND (o.assertion <> 'FEE' OR NOT EXISTS (
       SELECT 1 FROM vr.execution_instruction i
        WHERE i.order_id = k.order_id AND i.provider_execution_id = o.provider_execution_id))
     OR k.collection_id IS NOT NULL AND (o.assertion <> 'COLLECTION_FEE' OR NOT EXISTS (
       SELECT 1 FROM vr.collection x
        WHERE x.collection_id = k.collection_id AND x.movement_ref = o.related_movement_ref)) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the evidence is about the fee of another payment or collection';
  END IF;
  SELECT b.asset_id INTO STRICT v_asset FROM vr.book b WHERE b.book_id = k.book_id;
  IF o.asset_id <> v_asset THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('observation asset %s does not match book asset %s', o.asset_id, v_asset);
  END IF;
  IF o.amount = k.corrected_amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the evidence agrees with the recognised fee: nothing to correct';
  END IF;
END $$;

-- How much of a corrected fee is an exception, by the rules of its recognition, once what is recorded now is taken back.
-- A payment's fee takes what its cap allows and the merchant has; a collection's fee is an exception as a whole.
CREATE FUNCTION vr.fee_exception(k vr.fee_correction, p_amount numeric) RETURNS numeric
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_fee   numeric := k.corrected_amount - k.corrected_exception;
  v_cash  numeric := vr.balance_of(k.book_id, 'P100') + k.corrected_exception
                     - least(k.corrected_exception, coalesce(vr.balance_of(k.book_id, 'X901'), 0));
  v_funds numeric := v_fee + least(v_cash, vr.balance_of(k.book_id, 'M200'));
  v_cap   numeric;
BEGIN
  IF k.order_id IS NULL THEN
    RETURN CASE WHEN p_amount <= v_funds THEN 0 ELSE p_amount END;
  END IF;
  SELECT r.fee_cap INTO STRICT v_cap FROM vr.reservation r WHERE r.order_id = k.order_id;
  RETURN p_amount - least(p_amount, v_cap, v_funds);
END $$;

-- Maker: propose the correction of a fee to the amount of its statement line.
CREATE FUNCTION vr_api.propose_fee_correction(p_observation_id uuid, p_reason text, p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  o vr.observation; k vr.fee_correction; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  p.authorization_epoch := vr.lock_epoch();
  o := vr.load_fee_statement(c.tenant_id, p_observation_id);
  k := vr.lock_fee(c.tenant_id, o);
  PERFORM vr.check_fee_evidence(k, o);
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := k.book_id;
  p.action := 'FEE_CORRECTION';
  p.target_journal_id := coalesce(k.corrected_fee_journal_id, k.corrected_exception_journal_id);
  p.fee_version := k.version;
  p.amount := k.corrected_amount;
  p.corrected_amount := o.amount;
  p.exception_amount := vr.fee_exception(k, o.amount);
  p.asset_id := o.asset_id;
  p.reason := p_reason;
  p.evidence_ref := o.observation_id::text;
  p.evidence_observation_id := o.observation_id;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.fee_correction_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a correction needs a reason of 3-500 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'movement_ref', k.movement_ref));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest, 'expires_at', p.expires_at,
                            'movement_ref', k.movement_ref, 'order_id', k.order_id, 'collection_id', k.collection_id,
                            'amount', p.amount::text, 'corrected_amount', p.corrected_amount::text,
                            'exception_amount', p.exception_amount::text);
END $$;

-- Checker: a different person approves the exact digest before expiry. What was recorded is taken back first and then the
-- corrected fee is recorded, so the floors judge the net effect. Every journal keeps the event time of the fee.
CREATE FUNCTION vr_api.approve_fee_correction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; o vr.observation; b vr.fee_correction; k vr.fee_correction;
  v_exception numeric; v_was numeric; v_is numeric; v_change numeric; v_covers numeric; v_at timestamptz; v_cap numeric;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'FEE_CORRECTION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a fee correction', p.action);
  END IF;
  v_epoch := vr.lock_epoch();
  o := vr.load_fee_statement(c.tenant_id, p.evidence_observation_id);
  b := vr.lock_fee(c.tenant_id, o);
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.fee_correction_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  -- The fee and the funds as they are now.
  IF b.version <> p.fee_version OR b.corrected_amount <> p.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the fee was corrected after the proposal; propose again';
  END IF;
  PERFORM vr.check_fee_evidence(b, o);
  IF o.amount <> p.corrected_amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the evidence does not show the proposed amount';
  END IF;
  v_exception := vr.fee_exception(b, p.corrected_amount);
  IF v_exception <> p.exception_amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'the correction would now record %s as an exception, not the %s that was proposed; propose again, or approve when the '
      'available money is as it was', v_exception, p.exception_amount);
  END IF;

  k.proposal_id := p.proposal_id;
  k.tenant_id := c.tenant_id;
  k.book_id := b.book_id;
  k.perimeter_id := b.perimeter_id;
  k.movement_ref := b.movement_ref;
  k.version := b.version + 1;
  k.order_id := b.order_id;
  k.collection_id := b.collection_id;
  k.original_amount := b.corrected_amount;
  k.original_exception := b.corrected_exception;
  k.original_fee_journal_id := b.corrected_fee_journal_id;
  k.original_exception_journal_id := b.corrected_exception_journal_id;
  k.corrected_amount := p.corrected_amount;
  k.corrected_exception := v_exception;
  k.corrected_fee_journal_id := b.corrected_fee_journal_id;
  k.corrected_exception_journal_id := b.corrected_exception_journal_id;
  k.evidence_observation_id := o.observation_id;
  v_was := k.original_amount - k.original_exception;
  v_is := k.corrected_amount - k.corrected_exception;
  v_change := v_is - v_was;
  SELECT j.occurred_at INTO STRICT v_at FROM vr.journal j WHERE j.journal_id = p.target_journal_id;

  -- The disputed part that was recorded: it covers the deficit first, and the rest is accessible again.
  IF k.original_exception > 0 THEN
    v_covers := least(k.original_exception, coalesce(vr.balance_of(k.book_id, 'X901'), 0));
    k.exception_reversal_journal_id := vr.post_journal(c.tenant_id, k.book_id, 'X03', 'fee-excess-reversal:' || p.proposal_id,
      ARRAY['X900'] || CASE WHEN v_covers > 0 THEN ARRAY['X901'] ELSE '{}' END
                    || CASE WHEN v_covers < k.original_exception THEN ARRAY['P100'] ELSE '{}' END,
      ARRAY['C'] || CASE WHEN v_covers > 0 THEN ARRAY['D'] ELSE '{}' END
                 || CASE WHEN v_covers < k.original_exception THEN ARRAY['D'] ELSE '{}' END,
      ARRAY[k.original_exception] || CASE WHEN v_covers > 0 THEN ARRAY[v_covers] ELSE '{}' END
                                  || CASE WHEN v_covers < k.original_exception THEN ARRAY[k.original_exception - v_covers] ELSE '{}' END,
      p_order => k.order_id, p_reference => k.collection_id, p_evidence_ref => o.observation_id::text,
      p_reverses => k.original_exception_journal_id, p_occurred_at => v_at);
    k.corrected_exception_journal_id := NULL;
  END IF;

  -- The fee itself, and for a payment the rest of its cap.
  IF v_change <> 0 THEN
    IF k.order_id IS NOT NULL AND v_change > 0 THEN
      k.release_journal_id := vr.post_journal(c.tenant_id, k.book_id, 'R09', 'fee-release-correction:' || p.proposal_id,
        ARRAY['P120', 'M200', 'P100', 'M220'], ARRAY['D', 'D', 'C', 'C'], ARRAY[v_change, v_change, v_change, v_change],
        p_order => k.order_id, p_evidence_ref => o.observation_id::text, p_occurred_at => v_at);
    END IF;
    IF v_was > 0 THEN
      k.fee_reversal_journal_id := vr.post_journal(c.tenant_id, k.book_id,
        CASE WHEN k.order_id IS NULL THEN 'R04' ELSE 'R08' END, 'fee-reversal:' || p.proposal_id,
        CASE WHEN k.order_id IS NULL THEN ARRAY['P100', 'M200'] ELSE ARRAY['P120', 'M220'] END, ARRAY['D', 'C'],
        ARRAY[v_was, v_was],
        p_order => k.order_id, p_reference => k.collection_id, p_evidence_ref => o.observation_id::text,
        p_reverses => k.original_fee_journal_id, p_occurred_at => v_at);
      k.corrected_fee_journal_id := NULL;
    END IF;
    IF v_is > 0 THEN
      k.corrected_fee_journal_id := vr.post_journal(c.tenant_id, k.book_id,
        CASE WHEN k.order_id IS NULL THEN 'J04' ELSE 'J08' END, 'fee-correction:' || p.proposal_id,
        CASE WHEN k.order_id IS NULL THEN ARRAY['M200', 'P100'] ELSE ARRAY['M220', 'P120'] END, ARRAY['D', 'C'],
        ARRAY[v_is, v_is],
        p_order => k.order_id, p_reference => k.collection_id, p_evidence_ref => o.observation_id::text, p_occurred_at => v_at);
    END IF;
    IF k.order_id IS NOT NULL AND v_change < 0 THEN
      k.release_journal_id := vr.post_journal(c.tenant_id, k.book_id, 'J09', 'fee-release-correction:' || p.proposal_id,
        ARRAY['P100', 'M220', 'P120', 'M200'], ARRAY['D', 'D', 'C', 'C'], ARRAY[-v_change, -v_change, -v_change, -v_change],
        p_order => k.order_id, p_evidence_ref => o.observation_id::text, p_occurred_at => v_at);
    END IF;
  END IF;

  IF k.order_id IS NOT NULL THEN
    SELECT r.fee_cap INTO STRICT v_cap FROM vr.reservation r WHERE r.order_id = k.order_id;
  END IF;
  IF k.corrected_exception > 0 THEN
    k.corrected_exception_journal_id := vr.external_debit_exception(c.tenant_id, k.book_id, k.corrected_exception,
      'fee-excess:correction:' || p.proposal_id,
      CASE WHEN k.corrected_amount > v_cap THEN 'FEE_ABOVE_CAP' ELSE 'FEE_ABOVE_AVAILABLE' END,
      k.order_id, o.observation_id, v_at);
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = k.order_id;
  END IF;
  IF k.order_id IS NOT NULL THEN
    UPDATE vr.reservation SET fee_consumed = v_is, fee_released = v_cap - v_is, fee_excess = k.corrected_exception,
           fee_journal_id = coalesce(k.corrected_fee_journal_id, k.corrected_exception_journal_id), updated_at = now()
     WHERE order_id = k.order_id;
  END IF;
  k.corrected_at := clock_timestamp();
  INSERT INTO vr.fee_correction VALUES (k.*);
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_journal_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id,
          coalesce(k.corrected_fee_journal_id, k.corrected_exception_journal_id));
  PERFORM vr.emit(c.tenant_id, CASE WHEN k.order_id IS NULL THEN 'collection.fee_corrected' ELSE 'fee.corrected' END,
                  CASE WHEN k.order_id IS NULL THEN 'collection' ELSE 'payment_order' END, coalesce(k.order_id, k.collection_id),
                  jsonb_strip_nulls(jsonb_build_object(
                    'order_id', k.order_id, 'collection_id', k.collection_id, 'proposal_id', p.proposal_id,
                    'amount', k.original_amount::text, 'corrected_amount', k.corrected_amount::text,
                    'exception', k.corrected_exception::text)));
  RETURN jsonb_build_object('movement_ref', k.movement_ref, 'order_id', k.order_id, 'collection_id', k.collection_id,
                            'amount', k.original_amount::text, 'corrected_amount', k.corrected_amount::text,
                            'exception_amount', k.corrected_exception::text,
                            'corrected_fee_journal_id', k.corrected_fee_journal_id,
                            'fee_reversal_journal_id', k.fee_reversal_journal_id,
                            'release_journal_id', k.release_journal_id,
                            'corrected_exception_journal_id', k.corrected_exception_journal_id,
                            'exception_reversal_journal_id', k.exception_reversal_journal_id);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to one purpose group; the
-- replaced functions keep their grants. No new column names a person or a login.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.fee_correction FROM PUBLIC;
GRANT SELECT ON vr.fee_correction TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                     vr_rt_operations, vr_rt_finance;
GRANT SELECT (fee_version, exception_amount) ON vr.approval_proposal
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
REVOKE EXECUTE ON FUNCTION
  vr.fee_correction_digest(vr.approval_proposal),
  vr.fee_in_force(uuid, text, integer),
  vr.assert_fee_journals(),
  vr.assert_fee_correction(),
  vr.require_same_debit(vr.external_movement, vr.observation),
  vr.external_debit_exception(uuid, uuid, numeric, text, text, uuid, uuid, timestamptz),
  vr.lock_fee(uuid, vr.observation),
  vr.load_fee_statement(uuid, uuid),
  vr.check_fee_evidence(vr.fee_correction, vr.observation),
  vr.fee_exception(vr.fee_correction, numeric),
  vr_api.propose_fee_correction(uuid, text, integer),
  vr_api.approve_fee_correction(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  vr_api.propose_fee_correction(uuid, text, integer),
  vr_api.approve_fee_correction(uuid, text) TO vr_rt_finance;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

-- As in 0040: every action of the envelope is withdrawn by the purpose group whose command proposes it.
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
    RAISE EXCEPTION '0041: not withdrawn by the purpose group that proposes it: %', v_unknown;
  END IF;
END $$;
