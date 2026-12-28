-- 0056 — What became of every piece of evidence. The kernel keeps in the database what the processor and the bank have said and
-- the books do not hold yet, asks about it again, and shows it to whoever has to decide.
--
-- Source: the state protocol, T3, "durable inbox insert and dedupe commit before acknowledging receipt. A normalization worker
-- links observation to exact provider account/instruction. Out-of-order observations are evidence, not last-write-wins status
-- updates. A contradictory terminal status opens an incident and freezes affected scope"; the data model, "Inbox/Outbox/Job:
-- Durable unique message IDs, payload hashes, consumer/version, next action, retries; no money inferred from job success";
-- operations, "Every item has an owner, amount/currency, source, evidence age, next safe action and escalation time".
--
-- Until now an observation was kept for good (0003), and what became of it only in the memory of the program that had recorded
-- it. Evidence can come too early: the release of a collection before its credit, the return of a payment before its debit. The
-- kernel refuses it then, and the program asked again later. If that program ended in between, nobody asked. The processor had
-- been told that its message was received, so it did not say it again, and no statement shows a release: the money of a player
-- stayed pending for good.
--
--   * Every verified observation has a row in vr.inbox, written in the transaction that records it. OPEN: the books do not hold
--     it. DONE: a command has acted on it, or found that the books say the same. CLOSED: a person has decided that it is not
--     recognised any more. Evidence that nobody has proved is kept as before and waits for nothing.
--   * The nine commands that act on evidence mark it in their own transaction: a command that fails or refuses leaves it open.
--   * recognize_observation (reconciliation) takes any observation and calls the command for what it asserts. If that command
--     refuses, the refusal is the answer and is kept with the evidence: its code, its words, when, and how often. WAITS: another
--     fact or a decision may change that. REFUSED: it contradicts the books or itself, so a person has to look. Any other error
--     says nothing about the evidence. It fails the command, and the evidence stays as it was.
--   * open_observations (reconciliation) lists what is open about an account, in the order in which it came. A program that starts
--     anew, or another one, goes on from there. What was refused is due again after as much time as had passed since it came, at
--     most five minutes.
--   * close_observation (operations) ends evidence that was refused or waits, with a reason and in the name of a person. It moves
--     no money and changes nothing else: a statement that shows the same is compared as ever. Evidence that the kernel was never
--     asked about cannot be closed, nor can a debit that waits for its payment to be reconstructed.
--   * work_queue has a queue for it, EVIDENCE: who asks the kernel, what waits, and what a person has to look at.
--   * A statement is not compared while the kernel was never asked about evidence of one of its lines that the books do not have.
--     Such a line would look like a contradiction and stop the book.
--
-- A report that is not known to be final (0048) waited in the same memory, and was asked about again after the payment had ended.
-- Then it counted as a contradiction. A rejection stopped the book of a payment that was executed after all, and an execution
-- before a final rejection was recorded as a debit that nobody had seen. Neither is a terminal status. What was said before the
-- evidence that ended the payment, and was never final, is overtaken by it now. What is said afterwards, what is known to be
-- final and what a statement shows stop the book as before.
--
-- Lock order: the row of the evidence comes first, before the book. No command that holds a book locks such a row, so the
-- corrections, which two people make from evidence under the lock of the book, leave its state alone. Asked again, it agrees with
-- the books.
--
-- Not here: evidence that was closed is not opened again, but the same fact in another message is; a program that reads the
-- list by itself, because P0 runs none.

-- ---------------------------------------------------------------------------------------------
-- The inbox
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.state_transition VALUES
  ('evidence', 'OPEN', 'DONE'),
  -- Only within one command: it acted on a debit by stopping the book, and the debit waits for its payment.
  ('evidence', 'DONE', 'OPEN'),
  ('evidence', 'OPEN', 'CLOSED');

CREATE TABLE vr.inbox (
  observation_id      uuid PRIMARY KEY REFERENCES vr.observation,
  tenant_id           uuid NOT NULL,
  perimeter_id        uuid NOT NULL,
  received_at         timestamptz NOT NULL,
  state               text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'DONE', 'CLOSED')),
  attempts            integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  tried_at            timestamptz,
  -- Why the books do not hold it: the last refusal.
  code                text CHECK (code ~ '^VR4[0-9]{2}$' OR code = 'PENDING_RECONSTRUCTION'),
  message             text CHECK (length(message) BETWEEN 1 AND 1000),
  closed_at           timestamptz,
  closed_reason       text CHECK (length(closed_reason) BETWEEN 3 AND 500),
  closed_by_login     name,
  closed_by_person_id uuid REFERENCES vr.person,
  CHECK ((attempts = 0) = (tried_at IS NULL)),
  CHECK ((code IS NULL) = (message IS NULL)),
  -- What is open was refused or never tried; what a person closed had been refused.
  CHECK (CASE state WHEN 'OPEN' THEN (code IS NULL) = (tried_at IS NULL) WHEN 'DONE' THEN code IS NULL ELSE code IS NOT NULL END),
  CHECK (num_nonnulls(closed_at, closed_reason, closed_by_login, closed_by_person_id) = CASE state WHEN 'CLOSED' THEN 4 ELSE 0 END)
);
COMMENT ON TABLE vr.inbox IS 'What became of each verified observation. The observation itself never changes.';

CREATE INDEX inbox_open ON vr.inbox (perimeter_id, received_at, observation_id) WHERE state = 'OPEN';

-- As in 0051 and 0053: a merchant and an account exclude nothing by themselves.
ALTER TABLE vr.inbox ALTER COLUMN tenant_id SET (n_distinct = 1), ALTER COLUMN perimeter_id SET (n_distinct = 1);

-- What the books made of the evidence of before. The owner is bound by row security like everybody, so it is lifted for this one
-- statement, as in 0051 and 0053; no one else sees that, because the tables stay locked until the migration is committed.
DO $$
DECLARE
  t text;
  v_tables constant text[] := ARRAY['bank_receipt', 'collection', 'debit_correction', 'execution_instruction', 'external_movement',
    'fee_correction', 'financial_incident', 'journal', 'observation', 'payment_reversal_evidence', 'prefund_correction', 'reservation'];
BEGIN
  FOREACH t IN ARRAY v_tables LOOP
    EXECUTE format('ALTER TABLE vr.%I NO FORCE ROW LEVEL SECURITY', t);
  END LOOP;
  INSERT INTO vr.inbox (observation_id, tenant_id, perimeter_id, received_at, state)
  SELECT o.observation_id, o.tenant_id, o.perimeter_id, o.received_at,
         CASE WHEN o.observation_id::text IN (SELECT j.evidence_ref FROM vr.journal j WHERE j.evidence_ref IS NOT NULL)
                OR EXISTS (SELECT 1 FROM vr.payment_reversal_evidence e WHERE e.observation_id = o.observation_id)
                OR EXISTS (SELECT 1 FROM vr.financial_incident f
                            WHERE f.observation_id = o.observation_id AND f.kind = 'CONTRADICTS_EXECUTION')
                -- Another message had said the same.
                OR CASE
                     WHEN o.assertion = 'COLLECTION_RELEASE' THEN EXISTS (
                       SELECT 1 FROM vr.collection c WHERE c.perimeter_id = o.perimeter_id AND c.movement_ref = o.related_movement_ref
                                                       AND c.state = 'AVAILABLE' AND c.amount = o.amount)
                     WHEN o.assertion = 'BANK_CREDIT' THEN EXISTS (
                       SELECT 1 FROM vr.bank_receipt r JOIN vr.observation f ON f.observation_id = r.observation_id
                        WHERE f.perimeter_id = o.perimeter_id AND r.movement_ref = o.movement_ref AND r.amount = o.amount)
                     WHEN o.assertion = 'NO_EXECUTION' OR o.assertion = 'FEE' AND o.amount = 0 THEN EXISTS (
                       SELECT 1 FROM vr.execution_instruction i JOIN vr.reservation r ON r.reservation_id = i.reservation_id
                        WHERE i.instruction_id = vr.instruction_named(o.tenant_id, o)
                          AND CASE o.assertion WHEN 'FEE' THEN r.fee_state = 'RESOLVED' AND r.fee_consumed = 0 AND r.fee_excess = 0
                                               ELSE i.state = 'NO_EXECUTION_PROVEN' END)
                     ELSE (vr.recorded_as_said(o)).movement_ref IS NOT NULL END
              THEN 'DONE' ELSE 'OPEN' END
    FROM vr.observation o WHERE o.authenticity = 'VERIFIED';
  FOREACH t IN ARRAY v_tables LOOP
    EXECUTE format('ALTER TABLE vr.%I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
  IF pg_relation_size('vr.inbox') > 0 THEN
    ANALYZE vr.inbox;
  ELSE -- As in 0054: what a plan has to expect of a table that nobody has looked at.
    PERFORM pg_restore_attribute_stats('schemaname', 'vr'::text, 'relname', 'inbox'::text, 'attname', y.name, 'inherited', false,
                                       'null_frac', 0::real, 'avg_width', 16, 'n_distinct', 1::real)
       FROM unnest(ARRAY['tenant_id', 'perimeter_id']) AS y (name);
  END IF;
END $$;

CREATE FUNCTION vr.follow_observation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO vr.inbox (observation_id, tenant_id, perimeter_id, received_at)
  VALUES (NEW.observation_id, NEW.tenant_id, NEW.perimeter_id, NEW.received_at);
  RETURN NULL;
END $$;
CREATE TRIGGER came_in AFTER INSERT ON vr.observation FOR EACH ROW WHEN (NEW.authenticity = 'VERIFIED')
  EXECUTE FUNCTION vr.follow_observation();

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.inbox FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('evidence:state', 'attempts', 'tried_at', 'code', 'message', 'once:closed_at', 'once:closed_reason',
                                   'once:closed_by_login', 'once:closed_by_person_id');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.inbox FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.inbox ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.inbox FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.inbox AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));
REVOKE ALL ON vr.inbox FROM PUBLIC;

-- A refusal that another fact or a decision may change: the account has no book yet, the state does not allow it, or the payment
-- is not reconstructed.
CREATE FUNCTION vr.may_change(p_code text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT p_code IN ('VR403', 'VR412', 'PENDING_RECONSTRUCTION') $$;

-- ---------------------------------------------------------------------------------------------
-- The commands that act on evidence say so
-- ---------------------------------------------------------------------------------------------

-- What it did until now, for the corrections, which act on the books and not on the evidence.
ALTER FUNCTION vr.load_observation(uuid, uuid, text) RENAME TO read_observation;

-- All nine commands begin here. Whoever acts on the same evidence at the same time waits here, before the book.
CREATE FUNCTION vr.load_observation(p_tenant uuid, p_observation uuid, p_assertion text) RETURNS vr.observation
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE o vr.observation := vr.read_observation(p_tenant, p_observation, p_assertion);
BEGIN
  UPDATE vr.inbox x SET state = 'DONE', attempts = x.attempts + 1, tried_at = clock_timestamp(), code = NULL, message = NULL
   WHERE x.observation_id = o.observation_id AND x.state = 'OPEN';
  IF NOT FOUND AND EXISTS (SELECT 1 FROM vr.inbox x WHERE x.observation_id = o.observation_id AND x.state = 'CLOSED') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'operations closed this evidence: it is not recognised any more; the same fact in another message is evidence of its own';
  END IF;
  RETURN o;
END $$;

-- As in 0049, but the evidence of the release is only read: the lock of the book is held here.
CREATE OR REPLACE FUNCTION vr.collection_correction_evidence(p_col vr.collection, p_observation uuid, p_release uuid)
RETURNS vr.observation
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE o vr.observation; r vr.observation; x vr.collection := p_col; v_asset text;
BEGIN
  SELECT b.asset_id INTO STRICT v_asset FROM vr.book b WHERE b.book_id = p_col.book_id;
  SELECT * INTO o FROM vr.observation WHERE observation_id = p_observation AND tenant_id = p_col.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'observation is not in the caller''s scope';
  END IF;
  IF o.assertion <> 'COLLECTION_CREDIT' OR o.source <> 'STATEMENT' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a collection is corrected only from a statement line asserting the collection credit';
  END IF;
  IF o.authenticity <> 'VERIFIED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'unverified evidence cannot correct a collection';
  END IF;
  IF o.perimeter_id <> p_col.perimeter_id OR o.movement_ref <> p_col.movement_ref THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the evidence is about another movement';
  END IF;
  IF o.asset_id <> v_asset THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('observation asset %s does not match book asset %s', o.asset_id, v_asset);
  END IF;
  IF o.payer_ref <> p_col.payer_ref THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'the evidence names another payer; a correction changes only the amount';
  END IF;
  IF o.amount = p_col.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the evidence agrees with the recognised amount: nothing to correct';
  END IF;
  x.amount := o.amount;
  IF vr.pending_money(x) < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402', MESSAGE = format(
      'fees of %s are taken from the pending money of this collection, more than its corrected amount %s; a wrong fee is '
      'corrected first',
      p_col.amount - vr.pending_money(p_col), o.amount);
  END IF;
  IF p_release IS NULL THEN
    IF p_col.state = 'AVAILABLE' AND o.amount > p_col.amount THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412',
        MESSAGE = 'a released collection is raised only with release evidence for the corrected amount';
    END IF;
    RETURN o;
  END IF;
  IF p_col.state <> 'AVAILABLE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'this collection is not released; it is released by its own command after the correction';
  END IF;
  r := vr.read_observation(p_col.tenant_id, p_release, 'COLLECTION_RELEASE');
  IF r.perimeter_id <> p_col.perimeter_id OR r.related_movement_ref <> p_col.movement_ref OR r.asset_id <> v_asset
     OR r.amount <> o.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'the release evidence is not about this collection at the corrected amount';
  END IF;
  RETURN o;
END $$;

-- As in 0035. The debit is announced and stops the book, and it stays open, because the books do not hold it yet.
CREATE OR REPLACE FUNCTION vr.await_reconstruction(p_book vr.book, o vr.observation) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_incident uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM vr.recovery_receipt r
                      WHERE r.tenant_id = p_book.tenant_id AND r.perimeter_id = o.perimeter_id
                        AND r.provider_execution_id = o.provider_execution_id AND r.outcome = 'MISSING_IDENTITY') THEN
    RETURN NULL;
  END IF;
  PERFORM vr.freeze_book(p_book.book_id, 'RECOVERY_PENDING_DEBIT');
  INSERT INTO vr.financial_incident (tenant_id, book_id, kind, observation_id, amount)
  VALUES (p_book.tenant_id, p_book.book_id, 'RECOVERY_PENDING_DEBIT', o.observation_id, o.amount)
  ON CONFLICT (tenant_id, observation_id, kind) DO NOTHING
  RETURNING incident_id INTO v_incident;
  IF v_incident IS NOT NULL THEN
    PERFORM vr.emit(p_book.tenant_id, 'incident.recovery_debit', 'book', p_book.book_id,
                    jsonb_build_object('book_id', p_book.book_id, 'observation_id', o.observation_id,
                                       'provider_execution_id', o.provider_execution_id, 'movement_ref', o.movement_ref,
                                       'amount', o.amount::text));
  END IF;
  UPDATE vr.inbox SET state = 'OPEN', code = 'PENDING_RECONSTRUCTION',
         message = 'this debit belongs to a payment that the restored ledger lacks; it is recognised when that payment is reconstructed'
   WHERE observation_id = o.observation_id;
  RETURN jsonb_build_object('outcome', 'PENDING_RECONSTRUCTION', 'provider_execution_id', o.provider_execution_id,
                            'book_frozen', true, 'replayed', v_incident IS NULL);
END $$;

-- ---------------------------------------------------------------------------------------------
-- A report that was never final and came before the evidence that ended the payment
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr.overtaken(o vr.observation, i vr.execution_instruction, p_final text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.source <> 'STATEMENT' AND NOT vr.guaranteed(i, p_final)
     AND coalesce(o.received_at < (
           SELECT f.received_at FROM vr.observation f WHERE f.observation_id = CASE i.state
             WHEN 'EXECUTED' THEN (SELECT m.first_observation_id FROM vr.movement_in_force m
                                    WHERE m.instruction_id = i.instruction_id AND m.classification = 'EXECUTION')
             WHEN 'NO_EXECUTION_PROVEN' THEN (SELECT j.evidence_ref::uuid FROM vr.reservation r
                                                JOIN vr.journal j ON j.journal_id = r.principal_journal_id
                                               WHERE r.reservation_id = i.reservation_id) END), false)
$$;

-- As in 0048, but a rejection that was not final and came before the execution says nothing against it.
CREATE OR REPLACE FUNCTION vr_api.recognize_no_execution(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  v_instruction uuid; v_journal uuid;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'NO_EXECUTION');
  SELECT i.instruction_id INTO v_instruction FROM vr.execution_instruction i
  WHERE i.tenant_id = c.tenant_id AND i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id;
  IF v_instruction IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'no-execution evidence names an unknown execution identity';
  END IF;
  v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;

  IF v_ins.state = 'NO_EXECUTION_PROVEN' THEN
    RETURN jsonb_build_object('outcome', 'NOT_EXECUTED', 'journal_id', v_res.principal_journal_id,
                              'order_id', v_order.order_id, 'replayed', true);
  END IF;
  IF v_ins.state = 'EXECUTED' THEN
    IF vr.overtaken(o, v_ins, 'REJECTION_IS_FINAL') THEN
      RETURN jsonb_build_object('outcome', 'OVERTAKEN', 'order_id', v_order.order_id);
    END IF;
    PERFORM vr.freeze_book(v_book.book_id, 'CONTRADICTS_EXECUTION');
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = v_order.order_id;
    INSERT INTO vr.financial_incident (tenant_id, book_id, kind, order_id, observation_id)
    VALUES (c.tenant_id, v_book.book_id, 'CONTRADICTS_EXECUTION', v_order.order_id, o.observation_id)
    ON CONFLICT (tenant_id, observation_id, kind) DO NOTHING;
    PERFORM vr.emit(c.tenant_id, 'incident.contradictory_result', 'payment_order', v_order.order_id,
                    jsonb_build_object('order_id', v_order.order_id, 'kind', 'CONTRADICTS_EXECUTION'));
    RETURN jsonb_build_object('outcome', 'CONTRADICTS_EXECUTION', 'order_id', v_order.order_id, 'book_frozen', true);
  END IF;
  IF v_ins.state NOT IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') OR v_res.principal_state <> 'IN_FLIGHT' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('no-execution proof applies only to dispatch-committed instructions, not %s', v_ins.state);
  END IF;

  -- The hold is the last thing that keeps the debt from being paid again: only a rejection that is final releases it.
  IF NOT vr.guaranteed(v_ins, 'REJECTION_IS_FINAL') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'a rejection through this integration is not known to be final: the payment may still be executed, and its '
                'hold stays';
  END IF;

  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J10', 'no-execution:' || v_ins.instruction_id,
    ARRAY['P100', 'M230', 'P130', 'M200'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_ins.amount, v_ins.amount, v_ins.amount, v_ins.amount],
    p_order => v_order.order_id, p_evidence_ref => o.observation_id::text);
  UPDATE vr.execution_instruction SET state = 'NO_EXECUTION_PROVEN', terminal_at = now(), updated_at = now()
   WHERE instruction_id = v_ins.instruction_id;
  UPDATE vr.reservation SET principal_state = 'RELEASED', principal_journal_id = v_journal, updated_at = now()
   WHERE reservation_id = v_res.reservation_id;
  UPDATE vr.payment_order SET state = 'NOT_EXECUTED', updated_at = now() WHERE order_id = v_order.order_id;
  IF v_order.direction = 'REFUND' THEN
    UPDATE vr.collection SET refund_allocated = refund_allocated - v_order.amount, updated_at = now()
     WHERE collection_id = v_order.refund_of_collection_id;
  END IF;
  PERFORM vr.emit(c.tenant_id, 'order.not_executed', 'payment_order', v_order.order_id,
                  jsonb_build_object('order_id', v_order.order_id, 'journal_id', v_journal));
  RETURN jsonb_build_object('outcome', 'NOT_EXECUTED', 'journal_id', v_journal, 'order_id', v_order.order_id,
                            'replayed', false);
END $$;

-- As in 0053, but an execution that was not final and came before the payment ended is no second debit and no contradiction.
CREATE OR REPLACE FUNCTION vr_api.recognize_execution(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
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
      -- contradicts the books stops them at once, final or not, unless what ended the payment came after it.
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
  ELSIF v_ins.state IN ('EXECUTED', 'NO_EXECUTION_PROVEN') AND vr.overtaken(o, v_ins, 'EXECUTION_IS_FINAL') THEN
    RETURN jsonb_build_object('outcome', 'OVERTAKEN', 'order_id', v_order.order_id);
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

-- ---------------------------------------------------------------------------------------------
-- One command for all evidence, the list of what is open, and the decision that ends it
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.recognize_observation(p_observation_id uuid) RETURNS jsonb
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

CREATE FUNCTION vr_api.open_observations(p_perimeter_id uuid, p_all boolean DEFAULT false, p_after uuid DEFAULT NULL,
                                         p_limit integer DEFAULT 100) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  v_from timestamptz := '-infinity'; v_id uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  IF p_all IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one answer lists 1-1000 open observations, those that are due or all';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.funding_perimeter f WHERE f.perimeter_id = p_perimeter_id AND f.tenant_id = c.tenant_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'funding perimeter is not in the caller''s scope';
  END IF;
  IF p_after IS NOT NULL THEN
    SELECT x.received_at, x.observation_id INTO v_from, v_id FROM vr.inbox x
     WHERE x.observation_id = p_after AND x.tenant_id = c.tenant_id AND x.perimeter_id = p_perimeter_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'observation is not in the caller''s scope';
    END IF;
  END IF;
  RETURN (SELECT jsonb_build_object(
            'observations', coalesce(jsonb_agg(y.item ORDER BY y.received_at, y.observation_id) FILTER (WHERE y.place <= p_limit), '[]'),
            'more', count(*) > p_limit)
            FROM (SELECT x.received_at, x.observation_id, row_number() OVER (ORDER BY x.received_at, x.observation_id) AS place,
                         jsonb_build_object('observation_id', x.observation_id, 'assertion', h.assertion, 'received_at',
                                            vr.utc_text(x.received_at), 'attempts', x.attempts, 'tried_at', vr.utc_text(x.tried_at),
                                            'code', x.code) AS item
                    FROM vr.inbox x JOIN vr.observation h ON h.observation_id = x.observation_id
                   WHERE x.perimeter_id = p_perimeter_id AND x.state = 'OPEN'
                     AND (x.received_at, x.observation_id) > (v_from, v_id) AND x.received_at <= 'infinity'
                     AND (p_all OR x.tried_at IS NULL
                          OR x.tried_at + least(x.tried_at - x.received_at, interval '5 minutes') <= clock_timestamp())
                   ORDER BY x.received_at, x.observation_id LIMIT p_limit + 1) y);
END $$;

CREATE FUNCTION vr_api.close_observation(p_observation_id uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['operations']); x vr.inbox;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a reason of 3-500 characters is required';
  END IF;
  SELECT * INTO x FROM vr.inbox y WHERE y.observation_id = p_observation_id AND y.tenant_id = c.tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'no verified observation of this name is in the caller''s scope';
  END IF;
  IF x.state = 'CLOSED' THEN
    IF x.closed_reason <> p_reason OR x.closed_by_login <> session_user THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this evidence was already closed, for another reason or by somebody else';
    END IF;
    RETURN jsonb_build_object('observation_id', x.observation_id, 'closed_at', vr.utc_text(x.closed_at), 'replayed', true);
  END IF;
  IF x.state = 'DONE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the books hold this evidence: there is nothing to close';
  ELSIF x.tried_at IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'nobody has asked the kernel about this evidence yet: it is recognised first';
  ELSIF x.code = 'PENDING_RECONSTRUCTION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'this debit waits for its payment to be reconstructed: it moved money, and the books have to hold it';
  END IF;
  UPDATE vr.inbox y SET state = 'CLOSED', closed_at = clock_timestamp(), closed_reason = p_reason, closed_by_login = session_user,
         closed_by_person_id = c.person_id
   WHERE y.observation_id = x.observation_id RETURNING * INTO STRICT x;
  RETURN jsonb_build_object('observation_id', x.observation_id, 'closed_at', vr.utc_text(x.closed_at), 'replayed', false);
END $$;

-- As in 0052, but first the kernel has to be asked about all evidence of the lines that the books do not have.
CREATE OR REPLACE FUNCTION vr_api.compare_statement(p_statement_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  s vr.statement; v_unread text;
BEGIN
  SELECT * INTO s FROM vr.statement WHERE statement_id = p_statement_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'statement is not in the caller''s scope';
  END IF;
  -- Every recognition and every export of the perimeter waits for the comparison, and the comparison for them.
  PERFORM vr.lock_book_for_perimeter(c.tenant_id, s.perimeter_id, s.asset_id);
  IF NOT EXISTS (SELECT 1 FROM vr.statement_in_force x WHERE x.statement_id = s.statement_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'a later export of this period replaced the statement; compare that one';
  END IF;
  SELECT h.movement_ref INTO v_unread
    FROM vr.inbox x JOIN vr.observation h ON h.observation_id = x.observation_id
   WHERE x.perimeter_id = s.perimeter_id AND x.state = 'OPEN' AND x.tried_at IS NULL
     AND EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.movement_ref = h.movement_ref AND l.statement_id = s.statement_id OFFSET 0)
     AND (vr.recorded_as_said(h)).movement_ref IS NULL
   ORDER BY x.received_at LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'evidence of %s, which this statement shows, is open and no answer to it is kept: recognize_observation comes before the '
      'comparison', v_unread);
  END IF;
  RETURN vr.compare_with_books(s);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The queue
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr.waiting_evidence(p_tenant uuid, p_perimeter uuid, p_at timestamptz, p_result interval, p_review interval)
RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT 'EVIDENCE', 'observation', x.observation_id, h.amount, 0::numeric, x.received_at, d.owner, d.action, d.until,
         h.source, h.received_at,
         jsonb_build_object('assertion', h.assertion, 'asset_id', h.asset_id, 'movement_ref', h.movement_ref,
                            'related_movement_ref', h.related_movement_ref,
                            'provider_execution_id', h.provider_execution_id, 'attempts', x.attempts,
                            'tried_at', vr.utc_text(x.tried_at), 'code', x.code, 'message', x.message)
    FROM vr.inbox x JOIN vr.observation h ON h.observation_id = x.observation_id,
         LATERAL (SELECT v.* FROM (VALUES
           (1, x.tried_at IS NULL,                                            'reconciliation', 'RECOGNIZE',    x.received_at + p_result),
           (2, NOT vr.may_change(x.code) OR x.received_at + p_review <= p_at, 'operations',     'INVESTIGATE',  x.received_at + p_review),
           (3, true,                                                          'reconciliation', 'AWAIT_CHANGE', x.received_at + p_review)
           ) AS v (line, holds, owner, action, until) WHERE v.holds ORDER BY v.line LIMIT 1) d
   WHERE x.tenant_id = p_tenant AND x.perimeter_id = p_perimeter AND x.state = 'OPEN'
$$;

-- As in 0055, with the evidence.
CREATE OR REPLACE FUNCTION vr.work_of_book(t vr.tenant, b vr.book, p_at timestamptz, p_result interval, p_review interval,
                                           p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH w AS MATERIALIZED (
    SELECT * FROM vr.waiting_payments(t, b, p_at, p_result, p_review)
    UNION ALL
    SELECT * FROM vr.waiting_money(b, p_at, p_review)
    UNION ALL
    SELECT * FROM vr.waiting_evidence((b).tenant_id, (b).perimeter_id, p_at, p_result, p_review)
    UNION ALL
    SELECT * FROM vr.waiting_cases(t, b, p_at, p_review)),
  books AS (SELECT jsonb_object_agg(a.name, coalesce(vr.balance_of((b).book_id, a.chart), 0)::text) AS held
              FROM (VALUES ('pending', 'M210'), ('held', 'M220'), ('in_flight', 'M230'), ('settling', 'M240'), ('frozen', 'M250'))
                AS a (name, chart)),
  items AS (SELECT jsonb_build_object(
                     'pending', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'COLLECTION'), 0)::text,
                     'held', (coalesce(sum(w.amount) FILTER (WHERE w.queue = 'NOT_SENT'), 0) + coalesce(sum(w.fee), 0))::text,
                     'in_flight', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'UNKNOWN_RESULT'), 0)::text,
                     -- An approved batch has taken nothing yet.
                     'settling', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'SETTLEMENT' AND w.facts->>'state' <> 'APPROVED'), 0)::text,
                     'frozen', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'FROZEN_FUNDS'), 0)::text) AS held,
                   count(*) AS n
              FROM w)
  SELECT jsonb_build_object(
    'book_id', (b).book_id, 'asset_id', (b).asset_id, 'restriction_state', (b).restriction_state,
    'not_available', books.held, 'explained', items.held, 'adds_up', books.held = items.held,
    'queues', (SELECT coalesce(jsonb_object_agg(q.queue, jsonb_build_object(
                                 'items', q.n, 'to_do', q.due, 'escalated', q.late, 'amount', q.amount::text, 'fee', q.fee::text)), '{}')
                 FROM (SELECT w.queue, count(*) AS n, count(*) FILTER (WHERE w.next_action NOT LIKE 'AWAIT%') AS due,
                              count(*) FILTER (WHERE w.escalate_at <= p_at) AS late, sum(w.fee) AS fee,
                              -- The stop of the merchant and the one of the book hold the same money.
                              coalesce(CASE w.queue WHEN 'STOPPED' THEN max(w.amount) ELSE sum(w.amount) END, 0) AS amount
                         FROM w GROUP BY w.queue) q),
    -- What somebody can do now comes first, then what more money hangs on, then what is due sooner.
    'items', (SELECT coalesce(jsonb_agg(vr.work_json(z.item, p_at) ORDER BY z.place), '[]')
                FROM (SELECT ROW(w.*)::vr.work_item AS item,
                             row_number() OVER (ORDER BY w.next_action LIKE 'AWAIT%', coalesce(w.amount, 0) + w.fee DESC,
                                                         w.escalate_at, w.waits_since, w.queue, w.subject_id) AS place
                        FROM w) z WHERE z.place <= p_limit),
    'more', greatest(items.n - p_limit, 0))
    FROM books, items
$$;

DROP FUNCTION vr.waiting_beside_books(vr.tenant, timestamptz, interval);

CREATE FUNCTION vr.waiting_beside_books(t vr.tenant, p_at timestamptz, p_result interval, p_review interval, p_delivery interval)
RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT 'PROPOSAL', 'approval_proposal', p.proposal_id, p.amount, 0::numeric, p.created_at, 'finance', 'APPROVE', p.expires_at,
         NULL::text, NULL::timestamptz, jsonb_build_object('action', p.action, 'asset_id', p.asset_id)
    FROM vr.open_proposals((t).tenant_id, p_at) p
   WHERE NOT EXISTS (SELECT 1 FROM vr.book x WHERE x.book_id = p.book_id AND x.book_class = 'SERVICING')
  UNION ALL
  -- It has waited too long, or the last thing that happened to it was that a delivery was given up.
  SELECT 'NOTIFICATION', 'notification_channel', c.channel_id, NULL, 0, n.since, 'operations', 'REPAIR',
         CASE WHEN n.since = c.waiting_since THEN n.since + p_delivery ELSE n.since END, NULL, NULL,
         jsonb_build_object('name', c.name, 'waiting', c.waiting, 'given_up', c.given_up)
    FROM vr.channel_backlog((t).tenant_id, NULL, p_at, extract(epoch FROM p_delivery)::integer) c,
         LATERAL (SELECT CASE WHEN c.waiting_since + p_delivery <= p_at THEN c.waiting_since
                              ELSE (SELECT max(x.dead_at) FROM vr.notification_delivery x
                                     WHERE x.channel_id = c.channel_id AND x.state = 'DEAD') END AS since) n
   WHERE c.level = 'BEHIND'
  UNION ALL
  -- An account that has no servicing book yet.
  SELECT e.* FROM vr.funding_perimeter f, LATERAL vr.waiting_evidence(f.tenant_id, f.perimeter_id, p_at, p_result, p_review) e
   WHERE f.tenant_id = (t).tenant_id
     AND NOT EXISTS (SELECT 1 FROM vr.book x WHERE x.perimeter_id = f.perimeter_id AND x.book_class = 'SERVICING')
$$;

CREATE OR REPLACE FUNCTION vr_api.work_queue(p_result_seconds integer DEFAULT 300, p_review_seconds integer DEFAULT 86400,
                                             p_delivery_seconds integer DEFAULT 900, p_limit integer DEFAULT 100) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  t vr.tenant; b vr.book; v_books jsonb := '[]'; v_at timestamptz := clock_timestamp();
BEGIN
  IF p_result_seconds IS NULL OR p_result_seconds NOT BETWEEN 1 AND 604800
     OR p_review_seconds IS NULL OR p_review_seconds NOT BETWEEN 1 AND 604800
     OR p_delivery_seconds IS NULL OR p_delivery_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'what waits is escalated after 1-604800 seconds';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one answer shows at most 1-1000 items of a book';
  END IF;
  SELECT * INTO STRICT t FROM vr.tenant x WHERE x.tenant_id = c.tenant_id;
  FOR b IN SELECT * FROM vr.book x WHERE x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING' ORDER BY x.book_id LOOP
    v_books := v_books || vr.work_of_book(t, b, v_at, make_interval(secs => p_result_seconds), make_interval(secs => p_review_seconds),
                                          p_limit);
  END LOOP;
  RETURN jsonb_build_object(
    'as_of', vr.utc_text(v_at), 'execution_state', t.execution_state, 'books', v_books,
    'beside_books', (SELECT coalesce(jsonb_agg(vr.work_json(ROW(w.*)::vr.work_item, v_at)
                                               ORDER BY w.next_action LIKE 'AWAIT%', w.escalate_at, w.queue, w.subject_id), '[]')
                       FROM vr.waiting_beside_books(t, v_at, make_interval(secs => p_result_seconds),
                                                    make_interval(secs => p_review_seconds),
                                                    make_interval(secs => p_delivery_seconds)) w));
END $$;

REVOKE ALL ON FUNCTION
  vr.follow_observation(),
  vr.may_change(text),
  vr.load_observation(uuid, uuid, text),
  vr.overtaken(vr.observation, vr.execution_instruction, text),
  vr.waiting_evidence(uuid, uuid, timestamptz, interval, interval),
  vr.waiting_beside_books(vr.tenant, timestamptz, interval, interval, interval),
  vr_api.recognize_observation(uuid),
  vr_api.open_observations(uuid, boolean, uuid, integer),
  vr_api.close_observation(uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.recognize_observation(uuid), vr_api.open_observations(uuid, boolean, uuid, integer)
  TO vr_rt_reconciliation;
GRANT EXECUTE ON FUNCTION vr_api.close_observation(uuid, text) TO vr_rt_operations;
