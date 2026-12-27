-- 0049 — The fee of a collection that is still pending. A processor may take its fee when the player pays and release the money
-- later. Until now the kernel took such a fee only from money that was already available.
--
-- Source: the financial specification, J02, "Authenticated execution evidence plus enforceable claim; no spending"; J03,
-- "Independent matching/accessibility evidence"; J04, "Actual processor debit; this is not VolumeRail corporate processing
-- expense"; "Unexpected fee, reversal or chargeback above usable entitlement: record actual fact to a designated
-- deficit/exception account with provenance, restrict merchant and processor perimeter".
--
-- Found by the random sequences against a processor with books of its own (tests/postgres/processor.test.ts). A merchant with
-- less available money than the fee got a deficit, although the account at the processor covered the fee with the money of that
-- very collection. The perimeter stopped, and for good: two people cannot lift a stop while there is a deficit, a correction
-- needs another amount, and P0 has no loss allocation.
--
--   * A fee is taken from the available money when that covers it, as before (J04). Otherwise it is taken from the money of its
--     own collection while that is pending (J18), up to what is left of it. Only a fee that neither covers is an exception (X01).
--   * The release gives these fees back to the pending money (R18), releases the whole collection (J03) and books each fee as
--     every other (J04), in one commit. So J18 stands only while the collection is pending, and what the merchant can spend
--     after the release is the money less its fees.
--   * A corrected fee (0041) follows the same rule, and what is taken back goes to where it came from (R04, R18).
--   * A collection is not corrected (0040) below the fees that were taken from its pending money (VR402).
--   * An approval names the journal of the fee. When the collection was released after the proposal, the fee stands in another
--     journal, and the approval is refused (VR412).
--   * Checked at COMMIT, whoever writes it: fees never take more than the pending money of their collection, and none is left on
--     a released one.
--
-- J18 and R18 are the kernel's own choice; the foundation has no journal for a fee before the release.
--
-- Not here: a fee that only the available and the pending money cover together, which is an exception as a whole, as before; a
-- deficit that was recorded before this migration; a collection that is released in parts.

-- ---------------------------------------------------------------------------------------------
-- The journals
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.journal_kind VALUES
  ('J18', 'SERVICING', 'Collection fee debited by the processor, taken from the money of that collection while it is pending'),
  ('R18', 'SERVICING', 'Linked reversal of J18: the collection is released, or its fee is corrected');
INSERT INTO vr.journal_kind_line VALUES
  ('J18', 'D', 'M210'), ('J18', 'C', 'P110'),
  ('R18', 'D', 'P110'), ('R18', 'C', 'M210');

-- ---------------------------------------------------------------------------------------------
-- What is pending, and where a fee is taken from
-- ---------------------------------------------------------------------------------------------

-- The fees that are taken from the pending money of a collection.
CREATE FUNCTION vr.pending_fees(p_collection uuid)
RETURNS TABLE (journal_id uuid, amount numeric, evidence_ref text, db_seq bigint)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT j.journal_id, e.amount, j.evidence_ref, j.db_seq
    FROM vr.journal j JOIN vr.entry e ON e.journal_id = j.journal_id AND e.side = 'C'
   WHERE j.reference_id = p_collection AND j.journal_kind = 'J18'
     AND NOT EXISTS (SELECT 1 FROM vr.journal r WHERE r.reverses_journal_id = j.journal_id)
$$;

-- What is left of the pending money of a collection. A released one has none, and no fee may be left on it.
CREATE FUNCTION vr.pending_money(c vr.collection) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE (c).state WHEN 'PROVISIONAL' THEN (c).amount ELSE 0 END
         - (SELECT coalesce(sum(f.amount), 0) FROM vr.pending_fees((c).collection_id) AS f)
$$;

-- The merchant's and the processor's account that a journal of a fee takes it from.
CREATE FUNCTION vr.fee_accounts(p_kind text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE p_kind WHEN 'J04' THEN ARRAY['M200', 'P100'] WHEN 'J08' THEN ARRAY['M220', 'P120']
                     WHEN 'J18' THEN ARRAY['M210', 'P110'] END
$$;

-- The journal of a fee as it is now: one that was taken from pending money is booked again when that money is released.
CREATE FUNCTION vr.fee_journal(p_tenant uuid, p_journal uuid) RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce((SELECT j.journal_id FROM vr.journal j
                    WHERE j.tenant_id = p_tenant AND j.recognition_key = 'released-fee:' || p_journal), p_journal)
$$;

-- What the merchant has available for a fee, once the part of it that is an exception now is taken back.
CREATE FUNCTION vr.fee_funds(k vr.fee_correction) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT least(vr.balance_of((k).book_id, 'P100') + (k).corrected_exception
                 - least((k).corrected_exception, coalesce(vr.balance_of((k).book_id, 'X901'), 0)),
               vr.balance_of((k).book_id, 'M200'))
$$;

-- Where the fee of a collection is taken from as a whole, once what is recorded of it now is taken back: the available money
-- (J04), otherwise the pending money of its collection (J18). NULL if neither covers it.
CREATE FUNCTION vr.collection_fee_kind(k vr.fee_correction, p_amount numeric) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_fee     numeric := k.corrected_amount - k.corrected_exception;
  v_pending boolean := EXISTS (SELECT 1 FROM vr.journal j
                                WHERE j.journal_id = k.corrected_fee_journal_id AND j.journal_kind = 'J18');
  x         vr.collection;
BEGIN
  IF p_amount <= vr.fee_funds(k) + (CASE WHEN v_pending THEN 0 ELSE v_fee END) THEN
    RETURN 'J04';
  END IF;
  SELECT * INTO STRICT x FROM vr.collection WHERE collection_id = k.collection_id;
  RETURN CASE WHEN p_amount <= vr.pending_money(x) + CASE WHEN v_pending THEN v_fee ELSE 0 END THEN 'J18' END;
END $$;

-- Checked at COMMIT: a fee is taken only from money that is pending, and never more than there is. The check of a collection
-- below sees the same when it is released or corrected. SECURITY INVOKER, as vr.assert_journal_balanced is (0002).
CREATE FUNCTION vr.assert_pending_fee() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.collection;
BEGIN
  SELECT * INTO c FROM vr.collection WHERE collection_id = NEW.reference_id AND book_id = NEW.book_id;
  IF NOT FOUND OR vr.pending_money(c) < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the fee of journal %s is not covered by the pending money of its collection', NEW.journal_id);
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER pending_fee AFTER INSERT ON vr.journal
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.journal_kind = 'J18') EXECUTE FUNCTION vr.assert_pending_fee();

-- ---------------------------------------------------------------------------------------------
-- The recognition of a fee and the release
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr_api.recognize_collection_fee(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_col vr.collection; m vr.external_movement;
  k vr.fee_correction; v_kind text; v_journal uuid; v_outcome text; v_class text;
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

-- What was taken from the pending money for fees goes back to it, the money is released as a whole, and each fee is booked from
-- the available money under its own evidence.
CREATE OR REPLACE FUNCTION vr_api.release_collection(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_col vr.collection; v_journal uuid;
  v_fees uuid[]; v_amounts numeric[]; v_evidence text[];
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'COLLECTION_RELEASE');
  v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  SELECT * INTO v_col FROM vr.collection
  WHERE tenant_id = c.tenant_id AND perimeter_id = o.perimeter_id AND movement_ref = o.related_movement_ref FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'release evidence refers to a collection that is not recorded';
  END IF;
  IF o.amount <> v_col.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'P0 releases a collection only in full';
  END IF;
  IF v_col.state = 'AVAILABLE' THEN
    RETURN jsonb_build_object('collection_id', v_col.collection_id, 'journal_id', v_col.release_journal_id, 'replayed', true);
  END IF;
  SELECT array_agg(f.journal_id ORDER BY f.db_seq), array_agg(f.amount ORDER BY f.db_seq),
         array_agg(f.evidence_ref ORDER BY f.db_seq)
    INTO v_fees, v_amounts, v_evidence FROM vr.pending_fees(v_col.collection_id) AS f;
  FOR i IN 1 .. coalesce(cardinality(v_fees), 0) LOOP
    PERFORM vr.post_journal(c.tenant_id, v_book.book_id, 'R18', 'pending-fee:' || v_fees[i],
      ARRAY['P110', 'M210'], ARRAY['D', 'C'], ARRAY[v_amounts[i], v_amounts[i]],
      p_reference => v_col.collection_id, p_evidence_ref => o.observation_id::text, p_reverses => v_fees[i]);
  END LOOP;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J03', 'release:' || v_col.collection_id,
    ARRAY['P100', 'M210', 'P110', 'M200'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_col.amount, v_col.amount, v_col.amount, v_col.amount],
    p_reference => v_col.collection_id, p_evidence_ref => o.observation_id::text);
  FOR i IN 1 .. coalesce(cardinality(v_fees), 0) LOOP
    PERFORM vr.post_journal(c.tenant_id, v_book.book_id, 'J04', 'released-fee:' || v_fees[i],
      ARRAY['M200', 'P100'], ARRAY['D', 'C'], ARRAY[v_amounts[i], v_amounts[i]],
      p_reference => v_col.collection_id, p_evidence_ref => v_evidence[i]);
  END LOOP;
  UPDATE vr.collection SET state = 'AVAILABLE', release_journal_id = v_journal, updated_at = now()
   WHERE collection_id = v_col.collection_id;
  PERFORM vr.emit(c.tenant_id, 'collection.released', 'collection', v_col.collection_id,
                  jsonb_build_object('collection_id', v_col.collection_id, 'state', 'AVAILABLE'));
  RETURN jsonb_build_object('collection_id', v_col.collection_id, 'journal_id', v_journal, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The fee that is in force, its replay and its correction
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr.fee_in_force(p_perimeter uuid, p_ref text, p_before integer DEFAULT NULL) RETURNS vr.fee_correction
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE k vr.fee_correction; m vr.external_movement; f vr.observation; v_instruction uuid;
BEGIN
  SELECT * INTO k FROM vr.fee_correction c
   WHERE c.perimeter_id = p_perimeter AND c.movement_ref = p_ref AND (p_before IS NULL OR c.version < p_before)
   ORDER BY c.version DESC LIMIT 1;
  IF FOUND THEN
    k.corrected_fee_journal_id := vr.fee_journal(k.tenant_id, k.corrected_fee_journal_id);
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
      k.corrected_fee_journal_id := vr.fee_journal(m.tenant_id, m.journal_id);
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
    m.journal_id := vr.fee_journal(m.tenant_id, m.journal_id);
  END IF;
  IF m.tenant_id <> p_tenant OR m.direction <> p_direction OR m.amount <> p_amount
     OR m.instruction_id IS DISTINCT FROM p_instruction
     OR m.classification IN ('EXECUTION_REVERSAL', 'EXCEPTION_REVERSAL') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded with different facts', p_ref);
  END IF;
  RETURN m;
END $$;

CREATE OR REPLACE FUNCTION vr.fee_exception(k vr.fee_correction, p_amount numeric) RETURNS numeric
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_funds numeric := k.corrected_amount - k.corrected_exception + vr.fee_funds(k); v_cap numeric;
BEGIN
  IF k.order_id IS NULL THEN
    RETURN CASE WHEN vr.collection_fee_kind(k, p_amount) IS NULL THEN p_amount ELSE 0 END;
  END IF;
  SELECT r.fee_cap INTO STRICT v_cap FROM vr.reservation r WHERE r.order_id = k.order_id;
  RETURN p_amount - least(p_amount, v_cap, v_funds);
END $$;

CREATE OR REPLACE FUNCTION vr.assert_fee_correction() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b vr.fee_correction := vr.fee_in_force(NEW.perimeter_id, NEW.movement_ref, NEW.version); v_wrong text;
        v_fees text[] := CASE WHEN NEW.order_id IS NULL THEN ARRAY['J04', 'J18'] ELSE ARRAY['J08'] END;
        v_was_kind text := (SELECT j.journal_kind FROM vr.journal j WHERE j.journal_id = NEW.original_fee_journal_id);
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
  SELECT string_agg(array_to_string(x.kinds, ' or '), ', ' ORDER BY x.kinds) INTO v_wrong
    FROM (VALUES (NEW.corrected_fee_journal_id, v_fees, v_is, NULL::uuid),
                 (NEW.fee_reversal_journal_id, ARRAY['R' || right(v_was_kind, 2)], v_was, NEW.original_fee_journal_id),
                 (NEW.corrected_exception_journal_id, ARRAY['X01'], NEW.corrected_exception, NULL),
                 (NEW.exception_reversal_journal_id, ARRAY['X03'], NEW.original_exception,
                  NEW.original_exception_journal_id),
                 (NEW.release_journal_id, ARRAY[CASE WHEN v_is < v_was THEN 'J09' ELSE 'R09' END],
                  abs(v_is - v_was), NULL))
         AS x (journal_id, kinds, amount, reverses)
   WHERE x.journal_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM vr.journal j
                      WHERE j.journal_id = x.journal_id AND j.journal_kind = ANY (x.kinds)
                        AND j.reverses_journal_id IS NOT DISTINCT FROM x.reverses
                        AND j.order_id IS NOT DISTINCT FROM NEW.order_id
                        AND x.amount = (SELECT max(e.amount) FROM vr.entry e WHERE e.journal_id = j.journal_id));
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the correction %s of fee %s does not match its journals (%s)', NEW.version, NEW.movement_ref, v_wrong);
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION vr_api.approve_fee_correction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; o vr.observation; b vr.fee_correction; k vr.fee_correction;
  v_exception numeric; v_was numeric; v_is numeric; v_change numeric; v_covers numeric; v_at timestamptz; v_cap numeric;
  v_kind text; v_was_kind text;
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
  IF coalesce(b.corrected_fee_journal_id, b.corrected_exception_journal_id) <> p.target_journal_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the collection of this fee was released after the proposal; propose again';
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
  -- Where the fee is taken from, decided before anything is taken back.
  v_kind := CASE WHEN k.order_id IS NULL THEN vr.collection_fee_kind(b, k.corrected_amount) ELSE 'J08' END;
  SELECT j.journal_kind INTO v_was_kind FROM vr.journal j WHERE j.journal_id = k.original_fee_journal_id;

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
        'R' || right(v_was_kind, 2), 'fee-reversal:' || p.proposal_id,
        ARRAY[(vr.fee_accounts(v_was_kind))[2], (vr.fee_accounts(v_was_kind))[1]], ARRAY['D', 'C'],
        ARRAY[v_was, v_was],
        p_order => k.order_id, p_reference => k.collection_id, p_evidence_ref => o.observation_id::text,
        p_reverses => k.original_fee_journal_id, p_occurred_at => v_at);
      k.corrected_fee_journal_id := NULL;
    END IF;
    IF v_is > 0 THEN
      k.corrected_fee_journal_id := vr.post_journal(c.tenant_id, k.book_id,
        v_kind, 'fee-correction:' || p.proposal_id, vr.fee_accounts(v_kind), ARRAY['D', 'C'],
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
-- A collection and the fees on its pending money
-- ---------------------------------------------------------------------------------------------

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
  r := vr.load_observation(p_col.tenant_id, p_release, 'COLLECTION_RELEASE');
  IF r.perimeter_id <> p_col.perimeter_id OR r.related_movement_ref <> p_col.movement_ref OR r.asset_id <> v_asset
     OR r.amount <> o.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'the release evidence is not about this collection at the corrected amount';
  END IF;
  RETURN o;
END $$;

CREATE OR REPLACE FUNCTION vr.assert_collection_journals() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.collection; v_credits integer; v_releases integer; v_wrong text;
BEGIN
  SELECT * INTO STRICT c FROM vr.collection WHERE collection_id = NEW.collection_id;
  SELECT count(*) FILTER (WHERE x.kind = 'J02' AND x.reversed IS NULL),
         count(*) FILTER (WHERE x.kind = 'J03' AND x.reversed IS NULL),
         string_agg(format('%s of %s', x.kind, x.amount), ', ' ORDER BY x.kind, x.amount)
           FILTER (WHERE CASE WHEN x.reversed IS NULL THEN x.amount <> c.amount OR x.journal_id IS DISTINCT FROM
                                CASE x.kind WHEN 'J02' THEN c.credit_journal_id ELSE c.release_journal_id END
                              ELSE x.reversed <> x.amount END)
    INTO v_credits, v_releases, v_wrong
    FROM (SELECT j.journal_id, j.journal_kind AS kind,
                 (SELECT max(e.amount) FROM vr.entry e WHERE e.journal_id = j.journal_id) AS amount,
                 (SELECT max(e.amount) FROM vr.journal r JOIN vr.entry e ON e.journal_id = r.journal_id
                   WHERE r.reverses_journal_id = j.journal_id) AS reversed
            FROM vr.journal j
           WHERE j.tenant_id = c.tenant_id AND j.book_id = c.book_id AND j.reference_id = c.collection_id
             AND j.journal_kind IN ('J02', 'J03')) AS x;
  IF v_credits <> 1 OR v_releases <> (CASE c.state WHEN 'AVAILABLE' THEN 1 ELSE 0 END)
     OR (c.release_journal_id IS NULL) <> (v_releases = 0) OR v_wrong IS NOT NULL OR vr.pending_money(c) < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('collection %s (%s, amount %s) does not match its journals (credits in force %s, releases in force %s, '
                       'left of its pending money %s, not matching: %s)', c.collection_id, c.state, c.amount, v_credits, v_releases,
                       vr.pending_money(c), coalesce(v_wrong, 'none'));
  END IF;
  RETURN NULL;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC. Every new function is internal, and the replaced ones keep their
-- grants.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  vr.pending_fees(uuid),
  vr.pending_money(vr.collection),
  vr.fee_accounts(text),
  vr.fee_journal(uuid, uuid),
  vr.fee_funds(vr.fee_correction),
  vr.collection_fee_kind(vr.fee_correction, numeric),
  vr.assert_pending_fee() FROM PUBLIC;
