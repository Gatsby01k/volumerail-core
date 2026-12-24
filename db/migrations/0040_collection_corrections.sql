-- 0040 — The correction of a collection. A player paid the merchant, the kernel recorded one amount, and the processor's
-- own statement shows another. Two people in finance now correct it, as they correct a prefund (0010).
--
-- Source: the financial specification, "Correction means a linked reversing journal and corrected journal; both retain
-- original event time and actual recorded time"; J02, "Authenticated execution evidence plus enforceable claim; no
-- spending", and J03, "Independent matching/accessibility evidence"; the flows, "Authorized aggregate pending/executed
-- refund allocations cannot exceed eligible original amount"; the proof of refunds, "The proof recognizes eligibility only
-- from a matching accessible credit fact with the original payer binding".
--
-- Before this migration the statement was refused (VR409) and nothing could correct the books. A collection recorded too
-- high stayed spendable and refundable above what the player had paid.
--
--   * A finance maker proposes: the collection, the statement line, a reason and a lifetime. Only a verified line of the
--     processor's statement about the same movement, in the same currency and from the same payer, with another amount,
--     corrects a collection. A different person approves that exact digest, once, before its expiry and under its epoch.
--   * The approval posts the corrected J02 and then R02, the exact reversal of the original, linked to it. If the collection
--     was released, it also posts the corrected J03 and R03, the reversal of the release. Each keeps the event time of the
--     journal that it corrects. The corrected journals come first, so the floors judge the net effect.
--   * A released collection is raised only with release evidence for the corrected amount: a credit line alone never makes
--     more money spendable. It is lowered without one.
--   * A collection is never lowered below the refunds that are allocated from it, and never by more than what the merchant
--     still has available. Such an approval is refused (VR402) and the proposal stays open.
--   * The collection shows its corrected amount and the journals in force. Refunds, the release and replays follow it: the
--     statement replays the corrected journal, and the superseded observation is refused as different facts. The external
--     movement keeps what was recorded first.
--   * Checked at COMMIT, whoever writes it: a collection has exactly one credit journal in force, at most one release, both
--     for its amount, and every reversal takes back the whole of what it reverses.
--
-- Two defects are fixed as well.
--
--   * One credit line could answer for two kinds of credit. A line recorded as a collection answered "replayed" when the
--     same amount was reported as a prefund, and the reverse, and a collection answered so for another payer. The books did
--     not change, but the caller learned that a fact was recorded which was not. Now that is VR409.
--   * The correction of a prefund (0010) did not compare the currency of the statement line with that of the book: a line of
--     800 in another currency corrected the prefund to 800 in the book's. Now that is VR422.
--
-- Corrections do not pass the execution gate: they correct the record of a past fact and start no execution.
--
-- Not here: a statement line from another payer; a line recorded as the wrong kind of credit; the correction of a fee or of
-- an execution; a correction beyond what is available, which is a loss and needs its legal allocation (DEP01); a collection
-- released in part.

-- ---------------------------------------------------------------------------------------------
-- R02 and R03, the event
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.journal_kind VALUES
  ('R02', 'SERVICING', 'Linked reversal of a corrected collection (J02)'),
  ('R03', 'SERVICING', 'Linked reversal of the release (J03) of a corrected collection');
INSERT INTO vr.journal_kind_line VALUES
  ('R02', 'D', 'M210'), ('R02', 'C', 'P110'),
  ('R03', 'D', 'P110'), ('R03', 'D', 'M200'), ('R03', 'C', 'P100'), ('R03', 'C', 'M210');

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES ('collection.corrected', 'collection', 1);

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by twelve actions. A correction names its collection, the credit journal (J02) and the
-- release (J03) in force, both amounts, the statement line and the release evidence.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE',
                                                                  'PAYOUT_LIMITS', 'SETTLEMENT_BATCH',
                                                                  'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION',
                                                                  'CREDIT_NOTE', 'PAYMENT_REVERSAL',
                                                                  'COLLECTION_CORRECTION')),
  DROP CONSTRAINT approval_proposal_shape,
  ADD COLUMN collection_id uuid,
  ADD COLUMN release_journal_id uuid,
  ADD COLUMN release_observation_id uuid REFERENCES vr.observation,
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
  ADD CONSTRAINT approval_proposal_collection_correction CHECK (CASE WHEN action = 'COLLECTION_CORRECTION'
    THEN collection_id IS NOT NULL AND (release_observation_id IS NULL OR release_journal_id IS NOT NULL)
    ELSE num_nonnulls(collection_id, release_journal_id, release_observation_id) = 0 END),
  ADD CONSTRAINT approval_proposal_corrected_collection FOREIGN KEY (tenant_id, collection_id)
    REFERENCES vr.collection (tenant_id, collection_id),
  ADD CONSTRAINT approval_proposal_corrected_release FOREIGN KEY (tenant_id, book_id, release_journal_id)
    REFERENCES vr.journal (tenant_id, book_id, journal_id);
COMMENT ON COLUMN vr.approval_proposal.collection_id IS
  'A collection correction: the collection. The original payment of a reconstructed refund is order_collection_id.';
COMMENT ON COLUMN vr.approval_proposal.release_journal_id IS
  'A collection correction: the release (J03) in force when it was proposed; null if the collection was not released.';
COMMENT ON COLUMN vr.approval_proposal.release_observation_id IS
  'A collection correction: the evidence that the corrected amount is accessible; needed to raise a released collection.';

CREATE FUNCTION vr.collection_correction_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'collection_id', p.collection_id, 'target_journal_id', p.target_journal_id,
    'release_journal_id', p.release_journal_id, 'amount', p.amount::text, 'corrected_amount', p.corrected_amount::text,
    'asset_id', p.asset_id, 'evidence_observation_id', p.evidence_observation_id,
    'release_observation_id', p.release_observation_id, 'reason', p.reason, 'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- As in 0038, with the new action.
CREATE OR REPLACE FUNCTION vr.proposing_purpose(p_action text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  CASE p_action
    WHEN 'INVOICE_REVERSAL', 'PREFUND_CORRECTION', 'SETTLEMENT_DESTINATION', 'SETTLEMENT_BATCH',
         'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION', 'CREDIT_NOTE', 'PAYMENT_REVERSAL',
         'COLLECTION_CORRECTION' THEN RETURN 'finance';
    WHEN 'TENANT_RESUME', 'BOOK_UNFREEZE', 'PAYOUT_LIMITS' THEN RETURN 'operations';
  END CASE;
END $$;

-- ---------------------------------------------------------------------------------------------
-- The corrections of a collection, and the collection's amount
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.collection_correction (
  proposal_id                 uuid PRIMARY KEY,
  tenant_id                   uuid NOT NULL,
  book_id                     uuid NOT NULL,
  collection_id               uuid NOT NULL,
  original_credit_journal_id  uuid NOT NULL UNIQUE,
  corrected_credit_journal_id uuid NOT NULL UNIQUE,
  credit_reversal_journal_id  uuid NOT NULL UNIQUE,
  original_release_journal_id  uuid UNIQUE,
  corrected_release_journal_id uuid UNIQUE,
  release_reversal_journal_id  uuid UNIQUE,
  original_amount             numeric(38,0) NOT NULL CHECK (original_amount > 0),
  corrected_amount            numeric(38,0) NOT NULL CHECK (corrected_amount > 0),
  evidence_observation_id     uuid NOT NULL REFERENCES vr.observation,
  release_observation_id      uuid REFERENCES vr.observation,
  corrected_at                timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (corrected_amount <> original_amount),
  CONSTRAINT collection_correction_release CHECK (
    num_nonnulls(original_release_journal_id, corrected_release_journal_id, release_reversal_journal_id) IN (0, 3)
    AND (release_observation_id IS NULL OR original_release_journal_id IS NOT NULL)),
  -- More money becomes spendable only on evidence that it is accessible.
  CONSTRAINT collection_correction_raise CHECK (
    corrected_amount < original_amount OR original_release_journal_id IS NULL OR release_observation_id IS NOT NULL),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  FOREIGN KEY (tenant_id, collection_id) REFERENCES vr.collection (tenant_id, collection_id),
  FOREIGN KEY (tenant_id, book_id, original_credit_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, corrected_credit_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, credit_reversal_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, original_release_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, corrected_release_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, release_reversal_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id)
);
CREATE INDEX collection_correction_collection ON vr.collection_correction (collection_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.collection_correction FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.collection_correction FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The calling tenant reads its own; only the approval writes them. An api login reads them with the read scope (0022).
ALTER TABLE vr.collection_correction ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.collection_correction FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.collection_correction AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));

-- Until now the amount and the credit journal of a collection never changed, and its release was named once. A correction
-- changes all three; the check below keeps them equal to the journals.
DROP TRIGGER guard ON vr.collection;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.collection FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('collection:state', 'refund_allocated', 'flag:contradiction_flag', 'amount', 'credit_journal_id',
                  'release_journal_id', 'updated_at');
COMMENT ON COLUMN vr.collection.amount IS
  'What the player paid, as last corrected (vr.collection_correction). vr.external_movement keeps what was recorded first.';

CREATE INDEX journal_reference_idx ON vr.journal (reference_id) WHERE reference_id IS NOT NULL;

-- Checked at COMMIT: of the credit journals and releases that name a collection, only the ones it shows are in force, both
-- for its amount, and each other one is reversed in full. SECURITY INVOKER, as vr.assert_journal_balanced is (0002).
CREATE FUNCTION vr.assert_collection_journals() RETURNS trigger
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
     OR (c.release_journal_id IS NULL) <> (v_releases = 0) OR v_wrong IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('collection %s (%s, amount %s) does not match its journals (credits in force %s, releases in force %s, '
                       'not matching: %s)', c.collection_id, c.state, c.amount, v_credits, v_releases, coalesce(v_wrong, 'none'));
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER collection_journals AFTER UPDATE OF state, amount, credit_journal_id, release_journal_id ON vr.collection
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_collection_journals();
CREATE CONSTRAINT TRIGGER collection_journals_new AFTER INSERT ON vr.collection
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_collection_journals();
CREATE CONSTRAINT TRIGGER collection_journals AFTER INSERT ON vr.collection_correction
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_collection_journals();

-- ---------------------------------------------------------------------------------------------
-- One credit line is one fact
-- ---------------------------------------------------------------------------------------------

-- As in 0039, plus: a collection is recognised by its amount and its credit journal in force, so the statement that
-- corrected it replays and its superseded observation conflicts.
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
  IF m.classification = 'COLLECTION' THEN
    SELECT x.amount, x.credit_journal_id INTO STRICT m.amount, m.journal_id FROM vr.collection x
     WHERE x.perimeter_id = p_perimeter AND x.movement_ref = p_ref;
  END IF;
  IF m.tenant_id <> p_tenant OR m.direction <> p_direction OR m.amount <> p_amount
     OR m.instruction_id IS DISTINCT FROM p_instruction
     OR m.classification IN ('EXECUTION_REVERSAL', 'EXCEPTION_REVERSAL') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded with different facts', p_ref);
  END IF;
  RETURN m;
END $$;

-- As in 0003, plus: a line recorded as another kind of credit is not a replay of this prefund.
CREATE OR REPLACE FUNCTION vr_api.recognize_prefund(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; m vr.external_movement; v_journal uuid;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'PREFUND_RECEIPT');
  v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'CREDIT', o.amount, NULL);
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

-- As in 0003, plus: a line recorded as another kind of credit, or from another payer, is not a replay of this collection.
CREATE OR REPLACE FUNCTION vr_api.recognize_collection(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; m vr.external_movement; v_journal uuid; v_collection uuid := gen_random_uuid();
  v_col vr.collection;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'COLLECTION_CREDIT');
  v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'CREDIT', o.amount, NULL);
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

-- As in 0010, plus: the statement line is in the book's currency.
CREATE OR REPLACE FUNCTION vr.prefund_correction_target(p_book vr.book, p_journal uuid, o vr.observation)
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
  IF o.asset_id <> p_book.asset_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('observation asset %s does not match book asset %s', o.asset_id, p_book.asset_id);
  END IF;
  m.journal_id := p_journal;
  m.amount := (SELECT max(e.amount) FROM vr.entry e WHERE e.journal_id = p_journal);
  IF o.amount = m.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the evidence agrees with the recognised amount: nothing to correct';
  END IF;
  RETURN m;
END $$;

-- ---------------------------------------------------------------------------------------------
-- The correction (finance)
-- ---------------------------------------------------------------------------------------------

-- A collection in the caller's scope, locked after its book, as a refund locks it.
CREATE FUNCTION vr.lock_collection(p_tenant uuid, p_collection uuid) RETURNS vr.collection
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.collection;
BEGIN
  SELECT * INTO c FROM vr.collection WHERE collection_id = p_collection AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'collection is not in the caller''s scope';
  END IF;
  PERFORM 1 FROM vr.book WHERE book_id = c.book_id FOR UPDATE;
  SELECT * INTO STRICT c FROM vr.collection WHERE collection_id = p_collection FOR UPDATE;
  RETURN c;
END $$;

-- The statement line that corrects a collection, checked against the collection as it is now, with the evidence of the
-- release if there is one.
CREATE FUNCTION vr.collection_correction_evidence(p_col vr.collection, p_observation uuid, p_release uuid) RETURNS vr.observation
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE o vr.observation; r vr.observation; v_asset text;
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

-- Maker: propose the correction of a collection to the amount of a statement line.
CREATE FUNCTION vr_api.propose_collection_correction(p_collection_id uuid, p_observation_id uuid,
                                                     p_release_observation_id uuid, p_reason text,
                                                     p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_col vr.collection; o vr.observation; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  p.authorization_epoch := vr.lock_epoch();
  v_col := vr.lock_collection(c.tenant_id, p_collection_id);
  o := vr.collection_correction_evidence(v_col, p_observation_id, p_release_observation_id);
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_col.book_id;
  p.action := 'COLLECTION_CORRECTION';
  p.collection_id := v_col.collection_id;
  p.target_journal_id := v_col.credit_journal_id;
  p.release_journal_id := v_col.release_journal_id;
  p.amount := v_col.amount;
  p.corrected_amount := o.amount;
  p.asset_id := o.asset_id;
  p.reason := p_reason;
  p.evidence_ref := o.observation_id::text;
  p.evidence_observation_id := o.observation_id;
  p.release_observation_id := p_release_observation_id;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.collection_correction_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a correction needs a reason of 3-500 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'collection_id', p.collection_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'collection_id', p.collection_id, 'state', v_col.state,
                            'amount', p.amount::text, 'corrected_amount', p.corrected_amount::text);
END $$;

-- Checker: a different person approves the exact digest before expiry. The corrected journals and the reversals post once,
-- at the event times of the originals, the collection takes its corrected amount, and the proposal is consumed.
CREATE FUNCTION vr_api.approve_collection_correction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; v_col vr.collection; o vr.observation; k vr.collection_correction;
  v_credited timestamptz; v_released timestamptz;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'COLLECTION_CORRECTION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a collection correction', p.action);
  END IF;
  v_epoch := vr.lock_epoch();
  v_col := vr.lock_collection(c.tenant_id, p.collection_id);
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.collection_correction_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  -- The collection as it is now: another correction or a release since the proposal refuses it.
  IF v_col.credit_journal_id <> p.target_journal_id OR v_col.amount <> p.amount
     OR v_col.release_journal_id IS DISTINCT FROM p.release_journal_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE =
      'the collection was corrected or released after the proposal; propose again';
  END IF;
  o := vr.collection_correction_evidence(v_col, p.evidence_observation_id, p.release_observation_id);
  IF o.amount <> p.corrected_amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the evidence does not show the proposed amount';
  END IF;
  IF v_col.refund_allocated > p.corrected_amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402', MESSAGE = format(
      'refunds of %s are allocated from this collection, more than its corrected amount %s',
      v_col.refund_allocated, p.corrected_amount);
  END IF;

  k.proposal_id := p.proposal_id;
  k.tenant_id := c.tenant_id;
  k.book_id := v_col.book_id;
  k.collection_id := v_col.collection_id;
  k.original_credit_journal_id := v_col.credit_journal_id;
  k.original_release_journal_id := v_col.release_journal_id;
  k.original_amount := p.amount;
  k.corrected_amount := p.corrected_amount;
  k.evidence_observation_id := o.observation_id;
  k.release_observation_id := p.release_observation_id;
  -- The corrected journals first, so that the floors judge the net effect.
  SELECT j.occurred_at INTO STRICT v_credited FROM vr.journal j WHERE j.journal_id = v_col.credit_journal_id;
  k.corrected_credit_journal_id := vr.post_journal(c.tenant_id, v_col.book_id, 'J02', 'collection-correction:' || p.proposal_id,
    ARRAY['P110', 'M210'], ARRAY['D', 'C'], ARRAY[p.corrected_amount, p.corrected_amount],
    p_reference => v_col.collection_id, p_evidence_ref => o.observation_id::text, p_occurred_at => v_credited);
  IF v_col.release_journal_id IS NOT NULL THEN
    SELECT j.occurred_at INTO STRICT v_released FROM vr.journal j WHERE j.journal_id = v_col.release_journal_id;
    k.corrected_release_journal_id := vr.post_journal(c.tenant_id, v_col.book_id, 'J03', 'release-correction:' || p.proposal_id,
      ARRAY['P100', 'M210', 'P110', 'M200'], ARRAY['D', 'D', 'C', 'C'],
      ARRAY[p.corrected_amount, p.corrected_amount, p.corrected_amount, p.corrected_amount],
      p_reference => v_col.collection_id, p_evidence_ref => coalesce(p.release_observation_id, o.observation_id)::text,
      p_occurred_at => v_released);
    k.release_reversal_journal_id := vr.post_journal(c.tenant_id, v_col.book_id, 'R03', 'release-reversal:' || p.proposal_id,
      ARRAY['P110', 'M200', 'P100', 'M210'], ARRAY['D', 'D', 'C', 'C'], ARRAY[p.amount, p.amount, p.amount, p.amount],
      p_reference => k.corrected_release_journal_id, p_evidence_ref => o.observation_id::text,
      p_reverses => v_col.release_journal_id, p_occurred_at => v_released);
  END IF;
  k.credit_reversal_journal_id := vr.post_journal(c.tenant_id, v_col.book_id, 'R02', 'collection-reversal:' || p.proposal_id,
    ARRAY['M210', 'P110'], ARRAY['D', 'C'], ARRAY[p.amount, p.amount],
    p_reference => k.corrected_credit_journal_id, p_evidence_ref => o.observation_id::text,
    p_reverses => v_col.credit_journal_id, p_occurred_at => v_credited);
  UPDATE vr.collection SET amount = p.corrected_amount, credit_journal_id = k.corrected_credit_journal_id,
         release_journal_id = k.corrected_release_journal_id, updated_at = now()
   WHERE collection_id = v_col.collection_id;
  k.corrected_at := clock_timestamp();
  INSERT INTO vr.collection_correction VALUES (k.*);
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_journal_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, k.corrected_credit_journal_id);
  PERFORM vr.emit(c.tenant_id, 'collection.corrected', 'collection', v_col.collection_id,
                  jsonb_build_object('collection_id', v_col.collection_id, 'state', v_col.state, 'proposal_id', p.proposal_id,
                                     'amount', p.amount::text, 'corrected_amount', p.corrected_amount::text));
  RETURN jsonb_build_object('collection_id', v_col.collection_id, 'state', v_col.state, 'amount', p.amount::text,
                            'corrected_amount', p.corrected_amount::text,
                            'corrected_credit_journal_id', k.corrected_credit_journal_id,
                            'credit_reversal_journal_id', k.credit_reversal_journal_id,
                            'corrected_release_journal_id', k.corrected_release_journal_id,
                            'release_reversal_journal_id', k.release_reversal_journal_id);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to one purpose group; the
-- replaced functions keep their grants. No new column names a person or a login.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.collection_correction FROM PUBLIC;
GRANT SELECT ON vr.collection_correction TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                            vr_rt_operations, vr_rt_finance;
GRANT SELECT (collection_id, release_journal_id, release_observation_id) ON vr.approval_proposal
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
REVOKE EXECUTE ON FUNCTION
  vr.collection_correction_digest(vr.approval_proposal),
  vr.assert_collection_journals(),
  vr.lock_collection(uuid, uuid),
  vr.collection_correction_evidence(vr.collection, uuid, uuid),
  vr_api.propose_collection_correction(uuid, uuid, uuid, text, integer),
  vr_api.approve_collection_correction(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  vr_api.propose_collection_correction(uuid, uuid, uuid, text, integer),
  vr_api.approve_collection_correction(uuid, text) TO vr_rt_finance;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

-- As in 0038: every action of the envelope is withdrawn by the purpose group whose command proposes it.
DO $$
DECLARE v_unknown text;
BEGIN
  SELECT string_agg(a.action, ', ' ORDER BY a.action) INTO v_unknown
    FROM (SELECT m[1] AS action FROM pg_constraint k, regexp_matches(pg_get_constraintdef(k.oid), '''([A-Z_]+)''', 'g') AS m
           WHERE k.conrelid = 'vr.approval_proposal'::regclass AND k.conname = 'approval_proposal_action_check') AS a
    LEFT JOIN (VALUES ('INVOICE_REVERSAL', 'propose_invoice_reversal'),
                      ('PREFUND_CORRECTION', 'propose_prefund_correction'),
                      ('COLLECTION_CORRECTION', 'propose_collection_correction'),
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
    RAISE EXCEPTION '0040: not withdrawn by the purpose group that proposes it: %', v_unknown;
  END IF;
END $$;
