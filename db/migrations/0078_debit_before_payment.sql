-- 0078 — A debit that was heard before its payment came back
--
-- Source: RB05: "Reconstruct missing identities and journals with original recognition keys"; the financial specification: "Correction means a
-- linked reversing journal and corrected journal; both retain original event time and actual recorded time"; "Unknown records go to suspense; never
-- fabricate a payment to make reconciliation green".
--
-- Books that were restored may lack a payment that has left. Its debit waits if somebody has shown before that something is missing (0035, 0077). If
-- nobody has, the kernel takes the debit for what it is at that moment: money that left, and nobody here knows why (X01). That stops the account.
-- When the receipt of the payment comes, two people have to put the payment back, and until now the kernel refused it, because the same money would
-- have been counted twice. But nobody could lift the stop without that payment either (0035). So the account stood still for good.
--
--   * The approval that brings the payment back takes such debits back first (X04), in the same step. Then their money is there again for the hold
--     of the payment, and nothing is counted twice.
--   * It takes back only what carries the name that the receipt names, through the same account, and its answer says what that was (taken_back).
--   * The approval does not decide what such a debit is. Its evidence is open again, all messages that said the same, and the kernel is asked about
--     them like about any other: a debit of the amount executes the payment, a fee is its fee, and anything else is a disputed debit of the
--     payment. The books end as if the evidence had waited for the payment.
--   * Nobody lifts the stop before the books hold each of these debits again.
--   * The movement is gone from the list of movements and stands in vr.withdrawn_debit, with both journals. Nothing else can remove a movement.
--   * A message that says once more what the books hold is known when it arrives (0058). It holds the movement until it is recorded, so an approval
--     that takes the movement back at that moment waits for it and opens it too.
--   * A correction (0042) that was proposed for the journal of such a debit is not approved for the one that holds it afterwards.
--
-- Not here: a debit about which two people have decided since. If they have corrected it (0042), or its return is recorded, the payment does not come
-- back, and the account stays stopped. A return that is only reported can be rejected first (0070), and shown again later.
-- A debit whose payment the books have, but not as sent (UNDISPATCHED_IDENTITY_DEBIT): the correction from the statement gives it to the payment
-- once the receipt has put it in flight (0042). And one whose payment nobody has shown at all: it stays a disputed debit.

CREATE TABLE vr.withdrawn_debit (
  perimeter_id         uuid NOT NULL,
  movement_ref         text NOT NULL,
  tenant_id            uuid NOT NULL,
  book_id              uuid NOT NULL,
  order_id             uuid NOT NULL,
  proposal_id          uuid NOT NULL,
  amount               numeric(38,0) NOT NULL CHECK (amount > 0),
  first_observation_id uuid NOT NULL REFERENCES vr.observation,
  journal_id           uuid NOT NULL UNIQUE,
  reversal_journal_id  uuid NOT NULL UNIQUE,
  recorded_at          timestamptz NOT NULL,
  withdrawn_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (perimeter_id, movement_ref),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  FOREIGN KEY (tenant_id, book_id, order_id) REFERENCES vr.payment_order (tenant_id, book_id, order_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, book_id, journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, reversal_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id)
);
COMMENT ON TABLE vr.withdrawn_debit IS
  'Unexplained debits (X01) that were taken back when their payment came back. What each is now, vr.external_movement says.';
COMMENT ON COLUMN vr.withdrawn_debit.order_id IS 'The payment that came back.';
COMMENT ON COLUMN vr.withdrawn_debit.recorded_at IS 'When it had been recorded as an unexplained one.';
-- As in 0051, 0053 and 0071: a merchant excludes nothing by itself, also while nobody has looked at the table.
ALTER TABLE vr.withdrawn_debit ALTER COLUMN tenant_id SET (n_distinct = 1);
SELECT pg_restore_attribute_stats('schemaname', 'vr'::text, 'relname', 'withdrawn_debit'::text, 'attname', 'tenant_id'::text, 'inherited', false,
                                  'null_frac', 0::real, 'avg_width', 16, 'n_distinct', 1::real);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.withdrawn_debit FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.withdrawn_debit FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.withdrawn_debit ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.withdrawn_debit FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.withdrawn_debit AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));

-- A movement never changes, and it goes only if it was taken back.
CREATE FUNCTION vr.guard_movement() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND EXISTS (SELECT 1 FROM vr.withdrawn_debit w WHERE w.journal_id = OLD.journal_id
                                     AND w.perimeter_id = OLD.perimeter_id AND w.movement_ref = OLD.movement_ref) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = format('vr.external_movement is append-only: %s is not permitted', TG_OP);
END $$;
DROP TRIGGER append_only ON vr.external_movement;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.external_movement FOR EACH ROW EXECUTE FUNCTION vr.guard_movement();

-- Checked at COMMIT, whoever writes it: a debit that was taken back is reversed, no movement stands on its journal any more, it carries the name of
-- the payment that came back, and its evidence is open, so that somebody asks.
CREATE FUNCTION vr.assert_withdrawn_debit() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vr.journal j JOIN vr.journal x ON x.reverses_journal_id = j.journal_id
                  WHERE j.journal_id = NEW.journal_id AND j.journal_kind = 'X01' AND x.journal_id = NEW.reversal_journal_id AND x.journal_kind = 'X04'
                    AND NEW.amount = (SELECT max(e.amount) FROM vr.entry e WHERE e.journal_id = j.journal_id)
                    AND NEW.amount = (SELECT max(e.amount) FROM vr.entry e WHERE e.journal_id = x.journal_id))
     OR EXISTS (SELECT 1 FROM vr.external_movement m WHERE m.journal_id = NEW.journal_id)
     OR NOT EXISTS (SELECT 1 FROM vr.observation o
                      JOIN vr.execution_instruction i ON i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id
                      JOIN vr.inbox x ON x.observation_id = o.observation_id AND x.state = 'OPEN'
                     WHERE o.observation_id = NEW.first_observation_id AND i.order_id = NEW.order_id AND o.movement_ref = NEW.movement_ref) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('debit %s was taken back, and the books do not show how or for which payment', NEW.movement_ref);
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER withdrawn AFTER INSERT ON vr.withdrawn_debit
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_withdrawn_debit();

-- What the books hold as an unexplained debit under the name that a receipt names, through its account.
CREATE FUNCTION vr.unexplained_debits(r vr.recovery_receipt) RETURNS SETOF vr.external_movement
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.* FROM vr.observation o JOIN vr.external_movement m ON m.perimeter_id = o.perimeter_id AND m.movement_ref = o.movement_ref
   WHERE o.tenant_id = r.tenant_id AND o.perimeter_id = r.perimeter_id AND o.provider_execution_id = r.provider_execution_id
     AND m.first_observation_id = o.observation_id AND m.classification = 'EXCEPTION' AND m.instruction_id IS NULL
   ORDER BY m.db_seq
$$;

-- All messages that name the receipt's payment and one of these movements.
CREATE FUNCTION vr.debits_evidence(r vr.recovery_receipt, p_movements text[]) RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.observation_id FROM vr.observation o
   WHERE o.tenant_id = r.tenant_id AND o.perimeter_id = r.perimeter_id AND o.provider_execution_id = r.provider_execution_id
     AND o.movement_ref = ANY(p_movements)
$$;

-- As in 0058, and what the books say stays until the message is recorded, or the message is open.
CREATE OR REPLACE FUNCTION vr.follow_observation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_known boolean := vr.books_say_so(NEW);
BEGIN
  IF v_known THEN
    PERFORM 1 FROM vr.external_movement m WHERE m.perimeter_id = NEW.perimeter_id AND m.movement_ref = NEW.movement_ref FOR KEY SHARE;
    v_known := FOUND;
  END IF;
  INSERT INTO vr.inbox (observation_id, tenant_id, perimeter_id, received_at, state)
  VALUES (NEW.observation_id, NEW.tenant_id, NEW.perimeter_id, NEW.received_at, CASE WHEN v_known THEN 'DONE' ELSE 'OPEN' END);
  RETURN NULL;
END $$;

-- As in 0035, except that such a debit is no obstacle by itself any more: the approval takes it back. What was decided about it since, is one.
CREATE OR REPLACE FUNCTION vr.require_missing_order(r vr.recovery_receipt) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_decided text;
BEGIN
  IF r.kind <> 'DISPATCH' OR r.outcome <> 'MISSING_IDENTITY' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'only the receipt of a payment that the backup lacks is reconstructed by approval; this %s receipt was %s',
      lower(r.kind), r.outcome);
  END IF;
  IF vr.receipt_order_held(r) IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the ledger already holds an order under this receipt''s identities';
  END IF;
  SELECT string_agg(m.movement_ref, ', ' ORDER BY m.db_seq) INTO v_decided FROM vr.unexplained_debits(r) m
   WHERE EXISTS (SELECT 1 FROM vr.debit_correction k WHERE k.perimeter_id = m.perimeter_id AND k.movement_ref = m.movement_ref)
      OR EXISTS (SELECT 1 FROM vr.payment_reversal x WHERE x.debit_journal_id = m.journal_id AND x.state <> 'REJECTED_EVIDENCE');
  IF v_decided IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'a debit of this order was booked as an unexplained one, and it was corrected or came back since (%s): it is not taken back, and the '
      'order beside it would count it twice. A return that is only reported can be rejected first', v_decided);
  END IF;
END $$;

-- A debit is taken back as its correction does it (0042): it covers the deficit first, and the rest is accessible again.
CREATE FUNCTION vr.withdraw_debits(p_proposal uuid, r vr.recovery_receipt) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement; j vr.journal; v_covers numeric; v_reversal uuid; v_taken text[] := '{}';
BEGIN
  FOR m IN SELECT * FROM vr.unexplained_debits(r) LOOP
    SELECT * INTO STRICT j FROM vr.journal x WHERE x.journal_id = m.journal_id;
    v_covers := least(m.amount, coalesce(vr.balance_of(j.book_id, 'X901'), 0));
    v_reversal := vr.post_journal(m.tenant_id, j.book_id, 'X04', 'exception-withdrawal:' || j.journal_id,
      ARRAY['X900'] || CASE WHEN v_covers > 0 THEN ARRAY['X901'] ELSE '{}' END || CASE WHEN v_covers < m.amount THEN ARRAY['P100'] ELSE '{}' END,
      ARRAY['C'] || CASE WHEN v_covers > 0 THEN ARRAY['D'] ELSE '{}' END || CASE WHEN v_covers < m.amount THEN ARRAY['D'] ELSE '{}' END,
      ARRAY[m.amount] || CASE WHEN v_covers > 0 THEN ARRAY[v_covers] ELSE '{}' END
                      || CASE WHEN v_covers < m.amount THEN ARRAY[m.amount - v_covers] ELSE '{}' END,
      p_evidence_ref => m.first_observation_id::text, p_reverses => j.journal_id, p_occurred_at => j.occurred_at);
    INSERT INTO vr.withdrawn_debit (perimeter_id, movement_ref, tenant_id, book_id, order_id, proposal_id, amount, first_observation_id, journal_id,
                                    reversal_journal_id, recorded_at)
    VALUES (m.perimeter_id, m.movement_ref, m.tenant_id, j.book_id, r.order_id, p_proposal, m.amount, m.first_observation_id, m.journal_id,
            v_reversal, m.recorded_at);
    DELETE FROM vr.external_movement x WHERE x.perimeter_id = m.perimeter_id AND x.movement_ref = m.movement_ref;
    -- Nobody lifts the stop before the books hold it again.
    INSERT INTO vr.financial_incident (tenant_id, book_id, kind, observation_id, amount)
    VALUES (m.tenant_id, j.book_id, 'RECOVERY_PENDING_DEBIT', m.first_observation_id, m.amount)
    ON CONFLICT (tenant_id, observation_id, kind) DO NOTHING;
    PERFORM vr.emit(m.tenant_id, 'incident.recovery_debit', 'book', j.book_id,
                    jsonb_build_object('book_id', j.book_id, 'observation_id', m.first_observation_id,
                                       'provider_execution_id', r.provider_execution_id, 'movement_ref', m.movement_ref, 'amount', m.amount::text,
                                       'exception_journal_id', j.journal_id, 'reversal_journal_id', v_reversal));
    v_taken := array_append(v_taken, m.movement_ref);
  END LOOP;
  -- From here on they are like debits that waited for their payment (0035), and the kernel has not been asked about them yet. This comes last:
  -- a message that was recorded while a movement was still there is opened as well.
  UPDATE vr.inbox x SET state = 'OPEN', attempts = 0, tried_at = NULL, code = NULL, message = NULL
   WHERE x.state <> 'CLOSED' AND x.observation_id IN (SELECT vr.debits_evidence(r, v_taken));
END $$;

-- As in 0041, except for the key.
CREATE OR REPLACE FUNCTION vr.external_debit_exception(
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
  -- A debit that was taken back, and is disputed again, is a journal of its own: the first key still names the one that was reversed.
  v_key      text := p_key || CASE WHEN EXISTS (
    SELECT 1 FROM vr.journal j WHERE j.tenant_id = p_tenant AND j.recognition_key = p_key
       AND EXISTS (SELECT 1 FROM vr.withdrawn_debit w WHERE w.journal_id = j.journal_id)) THEN ':' || p_observation ELSE '' END;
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
  v_journal := vr.post_journal(p_tenant, p_book, 'X01', v_key, v_charts, v_sides, v_amounts,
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

-- As in 0048, and it takes back what was heard of the payment too early.
CREATE OR REPLACE FUNCTION vr_api.approve_order_reconstruction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; v_book vr.book; r vr.recovery_receipt; v_col vr.collection;
  v_ben vr.beneficiary_version; v_available numeric; v_order jsonb; v_journal uuid;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'ORDER_RECONSTRUCTION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not an order reconstruction', p.action);
  END IF;
  SELECT * INTO STRICT r FROM vr.recovery_receipt WHERE receipt_id = p.recovery_receipt_id;
  -- Lock order: evidence → epoch → tenant → book → original payment → proposal. The order itself is new. Whoever repeats the evidence of a
  -- debit that is taken back waits here, or this waits for the answer.
  PERFORM 1 FROM vr.inbox x
    WHERE x.observation_id IN (SELECT vr.debits_evidence(r, ARRAY(SELECT m.movement_ref FROM vr.unexplained_debits(r) m)))
    ORDER BY x.observation_id FOR UPDATE;
  v_epoch := vr.lock_epoch();
  PERFORM vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, p.book_id);
  IF p.order_collection_id IS NOT NULL THEN
    SELECT * INTO STRICT v_col FROM vr.collection WHERE collection_id = p.order_collection_id FOR UPDATE;
  END IF;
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.reconstruction_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  PERFORM vr.require_missing_order(r);
  -- What was heard of it too early is taken back first: the money that it took is the money that the order had reserved.
  PERFORM vr.withdraw_debits(p.proposal_id, r);

  -- What the order rested on must be in the ledger again. Each refusal leaves the proposal open.
  v_available := least(vr.balance_of(v_book.book_id, 'P100'), vr.balance_of(v_book.book_id, 'M200'));
  IF v_available < p.amount + p.order_fee_cap THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402', MESSAGE = format(
      'the book has %s available and the order had reserved %s; recognise the credit it was paid from, then approve again',
      v_available, p.amount + p.order_fee_cap);
  END IF;
  IF p.order_direction = 'REFUND' THEN
    IF v_col.state <> 'AVAILABLE' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412',
        MESSAGE = 'the refund''s original payment is not released in the ledger; recognise its release, then approve again';
    END IF;
    IF v_col.refund_allocated + p.amount > v_col.amount THEN
      RAISE EXCEPTION USING ERRCODE = 'VR402', MESSAGE = format(
        'the refund exceeds the refundable remainder %s of its original payment', v_col.amount - v_col.refund_allocated);
    END IF;
    UPDATE vr.collection SET refund_allocated = refund_allocated + p.amount, updated_at = now()
     WHERE collection_id = v_col.collection_id;
  ELSE
    -- The backup may lack the beneficiary too. A version is its method and destination, so one of those serves.
    SELECT * INTO v_ben FROM vr.beneficiary_version b
     WHERE b.tenant_id = c.tenant_id AND b.method = p.order_method AND b.destination_digest = p.order_beneficiary_digest
     ORDER BY b.created_at, b.beneficiary_version_id LIMIT 1;
    IF NOT FOUND THEN
      INSERT INTO vr.beneficiary_version (tenant_id, method, destination_digest)
      VALUES (c.tenant_id, p.order_method, p.order_beneficiary_digest) RETURNING * INTO v_ben;
      PERFORM vr.emit(c.tenant_id, 'beneficiary.version_created', 'beneficiary_version', v_ben.beneficiary_version_id,
                      jsonb_build_object('beneficiary_version_id', v_ben.beneficiary_version_id));
    END IF;
  END IF;

  BEGIN
    -- The hold ends where it began: the order has left already.
    v_order := vr.record_order(c.tenant_id, v_book, r.order_id, r.instruction_id, r.provider_execution_id, p.order_direction,
                               p.order_merchant_ref, p.amount, p.order_fee_cap, p.payload_digest, now(), v_ben, v_col,
                               r.authorization_epoch, 'dispatch-receipt:' || r.receipt_ref, p.order_reissue_of_order_id,
                               r.integration);
  EXCEPTION WHEN unique_violation THEN
    -- Another book's order took the reference just now, or an id is not this tenant's: refused without saying whose.
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'an id or the merchant reference of this order is already in use';
  END;
  IF (SELECT i.payload_digest FROM vr.execution_instruction i WHERE i.instruction_id = r.instruction_id)
     <> r.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the reconstructed instruction is not the one that the receipt names';
  END IF;
  v_journal := vr.rebuild_dispatch(c.tenant_id, r.instruction_id, r.receipt_ref,
                                   jsonb_build_object('recovery_id', r.recovery_id, 'proposal_id', p.proposal_id));
  BEGIN
    INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_journal_id)
    VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, v_journal);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this approval was already consumed';
  END;
  RETURN jsonb_build_object('order_id', v_order -> 'order_id', 'instruction_id', v_order -> 'instruction_id',
                            'state', 'UNKNOWN', 'reserve_journal_id', v_order -> 'reserve_journal_id',
                            'dispatch_journal_id', v_journal,
                            'taken_back', (SELECT coalesce(jsonb_agg(jsonb_build_object('movement_ref', w.movement_ref, 'amount', w.amount::text,
                                             'reversal_journal_id', w.reversal_journal_id) ORDER BY w.withdrawn_at), '[]')
                                             FROM vr.withdrawn_debit w WHERE w.proposal_id = p.proposal_id AND w.tenant_id = c.tenant_id));
END $$;

-- As in 0042, and the journal that the proposal names is still the one that holds the debit.
CREATE OR REPLACE FUNCTION vr_api.approve_debit_correction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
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
  IF b.corrected_journal_id <> p.target_journal_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the debit was taken back after the proposal, and it is in another journal now; propose again';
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

REVOKE ALL ON vr.withdrawn_debit FROM PUBLIC;
GRANT SELECT ON vr.withdrawn_debit TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations, vr_rt_finance;
REVOKE ALL ON FUNCTION vr.guard_movement(), vr.assert_withdrawn_debit(), vr.unexplained_debits(vr.recovery_receipt),
  vr.debits_evidence(vr.recovery_receipt, text[]), vr.withdraw_debits(uuid, vr.recovery_receipt) FROM PUBLIC;
