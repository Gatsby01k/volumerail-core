-- 0010 — Servicing corrections. The financial specification: "Correction means a linked reversing
-- journal and corrected journal; both retain original event time and actual recorded time." The
-- foundation names servicing cash adjustments as a correction type of their own (ADR11 §4,
-- "Privileged corrections"); this is the first one.
--
-- A recognised prefund (J01) whose amount is contradicted by the processor's statement for the
-- same external movement. Before this migration that statement was refused (VR409: the movement was
-- already recorded with different facts), and nothing could correct the books.
--
--   * A finance maker proposes the correction: the journal, the statement observation, a reason and
--     a lifetime. The proposal uses the approval envelope of 0005, now shared by both actions. Its
--     digest covers the target journal, both amounts, the evidence, the reason and the maker.
--   * A different person approves that exact digest before expiry, once. The approval re-checks the
--     target and the evidence as they are then, so a target corrected meanwhile refuses it.
--   * The approval posts the corrected J01, for the statement's amount, and then R01, the exact
--     reversal of the original, linked to it. Both carry the original's event time; each records
--     its own recording time. The corrected journal comes first, so the floors judge the net
--     effect. A correction larger than the merchant's available entitlement is refused (VR402) and
--     leaves the proposal open: representing that deficit needs loss allocation, which P0 lacks.
--   * vr.prefund_correction links the proposal, the movement and the three journals. A journal is
--     corrected at most once; a corrected journal may itself be corrected later.
--   * Replays follow the correction: the statement replays the corrected journal, and the
--     superseded observation is refused as different facts.
--
-- Corrections do not pass the execution gate (vr.require_execution_open): they correct the record
-- of a past fact and start no execution. They lock the servicing book, as recognitions do.

-- ---------------------------------------------------------------------------------------------
-- R01: the linked reversal of J01. A journal is reversed at most once (J16 already reverses each
-- J11 once).
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.journal_kind VALUES ('R01', 'SERVICING', 'Linked reversal of a corrected prefund (J01)');
INSERT INTO vr.journal_kind_line VALUES ('R01', 'D', 'M200'), ('R01', 'C', 'P100');

CREATE UNIQUE INDEX journal_reversed_once ON vr.journal (reverses_journal_id) WHERE reverses_journal_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------
-- The approval envelope of 0005, shared by invoice reversals and prefund corrections. Each action
-- has exactly its own fields.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION')),
  ALTER COLUMN invoice_id DROP NOT NULL,
  ADD COLUMN corrected_amount numeric(38,0),
  ADD COLUMN evidence_observation_id uuid REFERENCES vr.observation,
  ADD CONSTRAINT approval_proposal_shape CHECK (CASE action
    WHEN 'INVOICE_REVERSAL' THEN invoice_id IS NOT NULL AND corrected_amount IS NULL AND evidence_observation_id IS NULL
    ELSE invoice_id IS NULL AND corrected_amount IS NOT NULL AND evidence_observation_id IS NOT NULL
         AND corrected_amount > 0 AND corrected_amount <> amount
  END);

CREATE TABLE vr.prefund_correction (
  proposal_id             uuid PRIMARY KEY,
  tenant_id               uuid NOT NULL,
  book_id                 uuid NOT NULL,
  perimeter_id            uuid NOT NULL,
  movement_ref            text NOT NULL,
  original_journal_id     uuid NOT NULL UNIQUE,
  reversal_journal_id     uuid NOT NULL UNIQUE,
  corrected_journal_id    uuid NOT NULL UNIQUE,
  original_amount         numeric(38,0) NOT NULL CHECK (original_amount > 0),
  corrected_amount        numeric(38,0) NOT NULL CHECK (corrected_amount > 0),
  evidence_observation_id uuid NOT NULL REFERENCES vr.observation,
  corrected_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (corrected_amount <> original_amount),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  FOREIGN KEY (tenant_id, book_id, original_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, reversal_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, corrected_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (perimeter_id, movement_ref) REFERENCES vr.external_movement (perimeter_id, movement_ref)
);
CREATE INDEX prefund_correction_movement ON vr.prefund_correction (perimeter_id, movement_ref);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.prefund_correction FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.prefund_correction FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The calling tenant reads its own corrections; only the approval command writes them.
ALTER TABLE vr.prefund_correction ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.prefund_correction FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));

-- ---------------------------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------------------------

-- The latest correction of a prefund movement, if any: the one whose corrected journal has not been
-- corrected again.
CREATE FUNCTION vr.latest_prefund_correction(p_perimeter uuid, p_ref text) RETURNS vr.prefund_correction
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.* FROM vr.prefund_correction c
   WHERE c.perimeter_id = p_perimeter AND c.movement_ref = p_ref
     AND NOT EXISTS (SELECT 1 FROM vr.prefund_correction d WHERE d.original_journal_id = c.corrected_journal_id)
$$;

-- As in 0003, plus: a corrected prefund is recognised by the corrected journal of its latest
-- correction, so its statement replays and its superseded observation conflicts.
CREATE OR REPLACE FUNCTION vr.movement_replay(p_tenant uuid, p_perimeter uuid, p_ref text, p_direction text,
                                              p_amount numeric, p_instruction uuid) RETURNS vr.external_movement
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement; k vr.prefund_correction;
BEGIN
  SELECT * INTO m FROM vr.external_movement WHERE perimeter_id = p_perimeter AND movement_ref = p_ref;
  IF NOT FOUND THEN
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

-- The servicing book of a journal in the caller's scope, locked as recognitions lock it.
CREATE FUNCTION vr.lock_journal_book(p_tenant uuid, p_journal uuid) RETURNS vr.book
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_book_id uuid; v_book vr.book;
BEGIN
  SELECT j.book_id INTO v_book_id FROM vr.journal j WHERE j.journal_id = p_journal AND j.tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'journal is not in the caller''s scope';
  END IF;
  SELECT * INTO STRICT v_book FROM vr.book WHERE book_id = v_book_id FOR UPDATE;
  IF v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'only a prefund in a servicing book can be corrected by this command';
  END IF;
  RETURN v_book;
END $$;

-- Evidence for a correction: a verified statement line of the caller's tenant that asserts a
-- prefund receipt.
CREATE FUNCTION vr.load_correction_evidence(p_tenant uuid, p_observation uuid) RETURNS vr.observation
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE o vr.observation;
BEGIN
  SELECT * INTO o FROM vr.observation WHERE observation_id = p_observation AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'observation is not in the caller''s scope';
  END IF;
  IF o.assertion <> 'PREFUND_RECEIPT' OR o.source <> 'STATEMENT' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a prefund is corrected only from a statement line asserting the prefund receipt';
  END IF;
  IF o.authenticity <> 'VERIFIED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'unverified evidence cannot correct a prefund';
  END IF;
  RETURN o;
END $$;

-- The movement a prefund journal currently recognises, with the journal and its amount. Refuses a
-- journal that is not a J01 of this book, a journal already corrected, and evidence about another
-- movement or with the same amount.
CREATE FUNCTION vr.prefund_correction_target(p_book vr.book, p_journal uuid, o vr.observation)
RETURNS vr.external_movement
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE j vr.journal; m vr.external_movement;
BEGIN
  SELECT * INTO j FROM vr.journal WHERE journal_id = p_journal AND tenant_id = p_book.tenant_id AND book_id = p_book.book_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'journal is not in this book';
  END IF;
  IF j.journal_kind <> 'J01' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('only a recognised prefund (J01) can be corrected by this command, not %s', j.journal_kind);
  END IF;
  IF EXISTS (SELECT 1 FROM vr.prefund_correction c WHERE c.original_journal_id = p_journal) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'this prefund was already corrected; correct its corrected journal instead';
  END IF;
  SELECT * INTO m FROM vr.external_movement WHERE journal_id = p_journal;
  IF NOT FOUND THEN
    SELECT e.* INTO m FROM vr.prefund_correction c
      JOIN vr.external_movement e ON e.perimeter_id = c.perimeter_id AND e.movement_ref = c.movement_ref
     WHERE c.corrected_journal_id = p_journal;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'a prefund journal without its external movement';
    END IF;
  END IF;
  IF o.perimeter_id <> m.perimeter_id OR o.movement_ref IS DISTINCT FROM m.movement_ref THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the evidence is about another movement';
  END IF;
  m.journal_id := p_journal;
  m.amount := (SELECT max(e.amount) FROM vr.entry e WHERE e.journal_id = p_journal);
  IF o.amount = m.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the evidence agrees with the recognised amount: nothing to correct';
  END IF;
  RETURN m;
END $$;

-- Canonical digest of the exact correction, as vr.reversal_digest is for an invoice reversal.
CREATE FUNCTION vr.correction_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'target_journal_id', p.target_journal_id, 'amount', p.amount::text, 'corrected_amount', p.corrected_amount::text,
    'asset_id', p.asset_id, 'evidence_observation_id', p.evidence_observation_id, 'reason', p.reason,
    'maker_person_id', p.maker_person_id,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- ---------------------------------------------------------------------------------------------
-- Commands (finance)
-- ---------------------------------------------------------------------------------------------

-- Maker: propose the correction of a recognised prefund to the amount of a statement line.
CREATE FUNCTION vr_api.propose_prefund_correction(p_journal_id uuid, p_observation_id uuid, p_reason text,
                                                  p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_book vr.book; o vr.observation; m vr.external_movement; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  v_book := vr.lock_journal_book(c.tenant_id, p_journal_id);
  o := vr.load_correction_evidence(c.tenant_id, p_observation_id);
  m := vr.prefund_correction_target(v_book, p_journal_id, o);
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_book.book_id;
  p.action := 'PREFUND_CORRECTION';
  p.target_journal_id := p_journal_id;
  p.amount := m.amount;
  p.corrected_amount := o.amount;
  p.asset_id := v_book.asset_id;
  p.reason := p_reason;
  p.evidence_ref := o.observation_id::text;
  p.evidence_observation_id := o.observation_id;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.correction_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a correction needs a reason of 3-500 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'journal_id', p_journal_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'amount', p.amount::text,
                            'corrected_amount', p.corrected_amount::text);
END $$;

-- Checker: a different person approves the exact digest before expiry. The corrected J01 and its
-- linked reversal R01 post once, at the original's event time, and the proposal is consumed.
CREATE FUNCTION vr_api.approve_prefund_correction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_book vr.book; o vr.observation; m vr.external_movement;
  v_occurred timestamptz; v_corrected uuid; v_reversal uuid;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'PREFUND_CORRECTION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a prefund correction', p.action);
  END IF;
  v_book := vr.lock_journal_book(c.tenant_id, p.target_journal_id);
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.correction_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  -- The target and the evidence as they are now: a change since the proposal refuses it.
  o := vr.load_correction_evidence(c.tenant_id, p.evidence_observation_id);
  m := vr.prefund_correction_target(v_book, p.target_journal_id, o);
  IF m.amount <> p.amount OR o.amount <> p.corrected_amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the prefund changed after the proposal; propose again';
  END IF;

  SELECT j.occurred_at INTO STRICT v_occurred FROM vr.journal j WHERE j.journal_id = p.target_journal_id;
  v_corrected := vr.post_journal(c.tenant_id, v_book.book_id, 'J01', 'prefund-correction:' || p.proposal_id,
    ARRAY['P100', 'M200'], ARRAY['D', 'C'], ARRAY[p.corrected_amount, p.corrected_amount],
    p_reference => p.target_journal_id, p_evidence_ref => o.observation_id::text, p_occurred_at => v_occurred);
  v_reversal := vr.post_journal(c.tenant_id, v_book.book_id, 'R01', 'prefund-reversal:' || p.proposal_id,
    ARRAY['M200', 'P100'], ARRAY['D', 'C'], ARRAY[p.amount, p.amount],
    p_reference => v_corrected, p_evidence_ref => o.observation_id::text, p_reverses => p.target_journal_id,
    p_occurred_at => v_occurred);
  INSERT INTO vr.prefund_correction (proposal_id, tenant_id, book_id, perimeter_id, movement_ref, original_journal_id,
                                     reversal_journal_id, corrected_journal_id, original_amount, corrected_amount,
                                     evidence_observation_id)
  VALUES (p.proposal_id, c.tenant_id, v_book.book_id, m.perimeter_id, m.movement_ref, p.target_journal_id,
          v_reversal, v_corrected, p.amount, p.corrected_amount, o.observation_id);
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_journal_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, v_corrected);
  PERFORM vr.emit(c.tenant_id, 'prefund.corrected', 'book', v_book.book_id,
                  jsonb_build_object('book_id', v_book.book_id, 'proposal_id', p.proposal_id,
                                     'original_journal_id', p.target_journal_id, 'reversal_journal_id', v_reversal,
                                     'corrected_journal_id', v_corrected, 'amount', p.amount::text,
                                     'corrected_amount', p.corrected_amount::text));
  RETURN jsonb_build_object('corrected_journal_id', v_corrected, 'reversal_journal_id', v_reversal,
                            'amount', p.amount::text, 'corrected_amount', p.corrected_amount::text);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each command belongs to exactly
-- one purpose group. CREATE OR REPLACE keeps the grants of the function it replaces.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.prefund_correction FROM PUBLIC;
GRANT SELECT ON vr.prefund_correction TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                         vr_rt_operations, vr_rt_finance;
REVOKE EXECUTE ON FUNCTION vr.latest_prefund_correction(uuid, text),
                           vr.lock_journal_book(uuid, uuid),
                           vr.load_correction_evidence(uuid, uuid),
                           vr.prefund_correction_target(vr.book, uuid, vr.observation),
                           vr.correction_digest(vr.approval_proposal),
                           vr_api.propose_prefund_correction(uuid, uuid, text, integer),
                           vr_api.approve_prefund_correction(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.propose_prefund_correction(uuid, uuid, text, integer),
                          vr_api.approve_prefund_correction(uuid, text)
  TO vr_rt_finance;
