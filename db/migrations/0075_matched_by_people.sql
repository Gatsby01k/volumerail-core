-- 0075 — Two people say which request a payment answers
--
-- Source: the flows of the system architecture, pay-in: "Expired screen is not proof money did not arrive; late payment allocated or held in
-- suspense"; the workflows, collection: "late-payment investigation path", and reconciliation: "Manual match requires
-- amount/currency/account/reference evidence; correction needs separate approval".
--
-- A payment answers a request if the processor names it (0071). If the processor named none, or one that these books do not know, the money was
-- recorded and the request stayed unclear for good: nobody could say that the one answers the other.
--
--   * When such a payment is recorded, and its payer was asked for money in this account and is not known to have paid, it waits for somebody
--     who says what it answers: work_queue shows it (queue UNMATCHED) with the requests that it may answer. The merchant is told of no guess.
--   * propose_collection_match and approve_collection_match (finance, two people) say that a payment answers a request, or none. No money moves.
--     Both are in one account, and so in one currency. If the amount or the payer is not the one that was asked for, or another payment came
--     before, the first person has to say so, and the second one approves exactly that.
--   * What the processor has said people do not change: neither the request that it named, nor a refusal that is final. A player whom nobody has
--     asked answers nothing, and neither does a payment that came before.
--   * What people have said, two people change in the same way. The request that loses its payment is what is known of it without: refused, or
--     closed, or unknown, and then the processor is asked again. The merchant that took it for paid is told (collection_intent.payment_withdrawn).
--   * Checked at COMMIT, whoever writes it: a payment leaves a request only by such a match, and a request is PAID exactly when a payment
--     answers it.
--
-- Not here: what a merchant gave a player for a payment that answered something else. Its own books hold that.

INSERT INTO vr.state_transition VALUES
  -- Two people took its payment away.
  ('collection_intent', 'PAID', 'UNKNOWN'),
  ('collection_intent', 'PAID', 'NOT_PAID'),
  ('collection_intent', 'PAID', 'CLOSED');

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('collection_intent.payment_withdrawn', 'collection_intent', 1);

-- ---------------------------------------------------------------------------------------------
-- The payments that wait for a request, and what people said of them
-- ---------------------------------------------------------------------------------------------

-- Until now a payment could name its request once. From here on two people may change what people have said, and the checks below hold that.
ALTER TABLE vr.collection
  ADD COLUMN may_answer boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT collection_may_answer CHECK (NOT may_answer OR intent_id IS NULL);
COMMENT ON COLUMN vr.collection.may_answer IS
  'Its payer was asked for money here, and nobody has said yet whether this is the answer. The merchant is not told.';
DROP TRIGGER guard ON vr.collection;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.collection FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('collection:state', 'refund_allocated', 'flag:contradiction_flag', 'amount', 'credit_journal_id',
                  'release_journal_id', 'intent_id', 'may_answer', 'updated_at');
CREATE INDEX collection_unmatched ON vr.collection (tenant_id, book_id, created_at, collection_id) WHERE may_answer;
CREATE INDEX collection_intent_payer ON vr.collection_intent (perimeter_id, payer_ref, created_at, intent_id)
  WHERE state NOT IN ('PAID', 'CANCELLED', 'NOT_ASKED');

CREATE TABLE vr.collection_match (
  match_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  proposal_id    uuid NOT NULL UNIQUE,
  collection_id  uuid NOT NULL,
  from_intent_id uuid,
  intent_id      uuid,
  matched_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  db_seq         bigint GENERATED ALWAYS AS IDENTITY, -- which one is the last: the clock of a server that takes over may be behind
  UNIQUE (tenant_id, match_id),
  CONSTRAINT collection_match_changes CHECK (intent_id IS NULL OR intent_id IS DISTINCT FROM from_intent_id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  FOREIGN KEY (tenant_id, collection_id) REFERENCES vr.collection (tenant_id, collection_id),
  FOREIGN KEY (tenant_id, from_intent_id) REFERENCES vr.collection_intent (tenant_id, intent_id),
  FOREIGN KEY (tenant_id, intent_id) REFERENCES vr.collection_intent (tenant_id, intent_id)
);
COMMENT ON TABLE vr.collection_match IS 'Which request a payment answers, as two people have said it: the last one of a payment is in force.';
COMMENT ON COLUMN vr.collection_match.intent_id IS 'The request that it answers, or null if it answers none.';
CREATE INDEX collection_match_of ON vr.collection_match (collection_id, db_seq);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.collection_match FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.collection_match FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.collection_match ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.collection_match FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.collection_match AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));
-- As in 0051, 0053 and 0071: a merchant excludes nothing by itself, also while nobody has looked at the table.
ALTER TABLE vr.collection_match ALTER COLUMN tenant_id SET (n_distinct = 1);
SELECT pg_restore_attribute_stats('schemaname', 'vr'::text, 'relname', 'collection_match'::text, 'attname', 'tenant_id'::text, 'inherited', false,
                                  'null_frac', 0::real, 'avg_width', 16, 'n_distinct', 1::real);

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by fifteen actions
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE',
                                                                  'PAYOUT_LIMITS', 'SETTLEMENT_BATCH',
                                                                  'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION',
                                                                  'CREDIT_NOTE', 'PAYMENT_REVERSAL',
                                                                  'COLLECTION_CORRECTION', 'FEE_CORRECTION',
                                                                  'DEBIT_CORRECTION', 'COLLECTION_MATCH')),
  DROP CONSTRAINT approval_proposal_shape,
  DROP CONSTRAINT approval_proposal_collection_correction,
  ADD COLUMN from_intent_id uuid,
  ADD COLUMN intent_id uuid,
  ADD COLUMN match_differs text[],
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
    WHEN 'COLLECTION_MATCH' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NULL AND amount IS NOT NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NOT NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    ELSE false
  END),
  ADD CONSTRAINT approval_proposal_collection_correction CHECK (CASE action
    WHEN 'COLLECTION_CORRECTION' THEN collection_id IS NOT NULL AND (release_observation_id IS NULL OR release_journal_id IS NOT NULL)
    WHEN 'COLLECTION_MATCH' THEN collection_id IS NOT NULL AND num_nonnulls(release_journal_id, release_observation_id) = 0
    ELSE num_nonnulls(collection_id, release_journal_id, release_observation_id) = 0 END),
  ADD CONSTRAINT approval_proposal_collection_match CHECK (CASE WHEN action = 'COLLECTION_MATCH'
    THEN match_differs IS NOT NULL AND match_differs <@ ARRAY['AMOUNT', 'PAYER', 'SEVERAL']
         AND CASE WHEN intent_id IS NULL THEN match_differs = '{}' ELSE intent_id IS DISTINCT FROM from_intent_id END
    ELSE num_nonnulls(from_intent_id, intent_id, match_differs) = 0 END),
  ADD CONSTRAINT approval_proposal_answered FOREIGN KEY (tenant_id, from_intent_id) REFERENCES vr.collection_intent (tenant_id, intent_id),
  ADD CONSTRAINT approval_proposal_answers FOREIGN KEY (tenant_id, intent_id) REFERENCES vr.collection_intent (tenant_id, intent_id);
COMMENT ON COLUMN vr.approval_proposal.collection_id IS
  'A collection correction or match: the collection. The original payment of a reconstructed refund is order_collection_id.';
COMMENT ON COLUMN vr.approval_proposal.from_intent_id IS 'A collection match: the request that the payment answered when it was proposed.';
COMMENT ON COLUMN vr.approval_proposal.intent_id IS 'A collection match: the request that the payment answers, or null if it answers none.';
COMMENT ON COLUMN vr.approval_proposal.match_differs IS
  'A collection match: in what the payments of the request will not be what was asked for, as collection_intent_status tells it.';

-- A match is what came of its approval. It moves no money, so there is no journal to name.
ALTER TABLE vr.approval_consumption
  ADD COLUMN result_match_id uuid UNIQUE,
  ADD CONSTRAINT approval_consumption_match FOREIGN KEY (tenant_id, result_match_id) REFERENCES vr.collection_match (tenant_id, match_id),
  DROP CONSTRAINT approval_consumption_result,
  ADD CONSTRAINT approval_consumption_result
    CHECK (coalesce(CASE decision
             WHEN 'APPROVED' THEN num_nonnulls(result_journal_id, result_destination_id, result_control_change_id,
                                               result_limit_change_id, result_batch_id, result_match_id) = 1
                                  AND num_nonnulls(rejection_reason, withdrawal_reason) = 0
             WHEN 'REJECTED' THEN num_nonnulls(result_journal_id, result_destination_id, result_control_change_id,
                                               result_limit_change_id, result_batch_id, result_match_id) = 0
                                  AND rejection_reason IS NOT NULL AND withdrawal_reason IS NULL
             WHEN 'WITHDRAWN' THEN num_nonnulls(result_journal_id, result_destination_id, result_control_change_id,
                                                result_limit_change_id, result_batch_id, result_match_id) = 0
                                   AND rejection_reason IS NULL AND withdrawal_reason IS NOT NULL
             WHEN 'RECONSTRUCTED' THEN num_nonnulls(result_journal_id, result_destination_id, result_control_change_id,
                                                    result_limit_change_id, result_batch_id, result_match_id, rejection_reason,
                                                    withdrawal_reason) = 0
           END, false)
           AND (decision = 'RECONSTRUCTED') = (reconstruction_proposal_id IS NOT NULL));

CREATE FUNCTION vr.collection_match_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'collection_id', p.collection_id, 'amount', p.amount::text, 'asset_id', p.asset_id,
    'from_intent_id', p.from_intent_id, 'intent_id', p.intent_id, 'differs', to_jsonb(p.match_differs),
    'evidence_observation_id', p.evidence_observation_id, 'reason', p.reason, 'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- As in 0042, with the new action.
CREATE OR REPLACE FUNCTION vr.proposing_purpose(p_action text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  CASE p_action
    WHEN 'INVOICE_REVERSAL', 'PREFUND_CORRECTION', 'SETTLEMENT_DESTINATION', 'SETTLEMENT_BATCH',
         'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION', 'CREDIT_NOTE', 'PAYMENT_REVERSAL',
         'COLLECTION_CORRECTION', 'FEE_CORRECTION', 'DEBIT_CORRECTION', 'COLLECTION_MATCH' THEN RETURN 'finance';
    WHEN 'TENANT_RESUME', 'BOOK_UNFREEZE', 'PAYOUT_LIMITS' THEN RETURN 'operations';
  END CASE;
END $$;

-- ---------------------------------------------------------------------------------------------
-- What a payment may answer
-- ---------------------------------------------------------------------------------------------

-- Why no payment that the kernel heard of at this time answers this request, whatever people say; NULL if one may. Books that were restored may
-- not know when the player was asked. Then it was after the merchant had asked for it.
CREATE FUNCTION vr.unanswerable(x vr.collection_intent, p_heard timestamptz) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN x.state IN ('CANCELLED', 'NOT_ASKED') OR x.state = 'ACCEPTED' AND x.authorization_epoch = (SELECT e.current_epoch FROM vr.authority_epoch e)
      THEN 'nobody has asked this player: the payment answers something else'
    WHEN p_heard < coalesce((SELECT min(e.authorized_at) FROM vr.collection_send e WHERE e.intent_id = x.intent_id), x.created_at)
      THEN 'the payment came before the player was asked: it answers something else'
    WHEN x.state = 'NOT_PAID' AND vr.refusal_is_final(x)
      THEN 'the processor says that no money comes for this request, and what it refuses it does not execute later' END
$$;

-- The requests that a payment without a name may answer: what its payer was asked for in this account, and is not known to have paid. The time of
-- a request says only until when the player is asked, so a week more is allowed for. What is older people can still match, if they find it.
-- First those of the same amount, then the newest.
CREATE FUNCTION vr.may_be_answered(c vr.collection, p_heard timestamptz, p_limit integer) RETURNS SETOF vr.collection_intent
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT i.*
    FROM (SELECT y.* FROM vr.collection_intent y
           WHERE y.perimeter_id = (c).perimeter_id AND y.payer_ref = (c).payer_ref AND y.state NOT IN ('PAID', 'CANCELLED', 'NOT_ASKED')
             AND y.created_at <= p_heard AND y.created_at > p_heard - interval '8 days'
           ORDER BY y.created_at DESC, y.intent_id DESC LIMIT 20) i
   WHERE i.open_until > p_heard - interval '7 days' AND vr.unanswerable(ROW(i.*)::vr.collection_intent, p_heard) IS NULL
   ORDER BY i.amount = (c).amount DESC, i.created_at DESC, i.intent_id DESC LIMIT p_limit
$$;

-- When the kernel first heard of a payment.
CREATE FUNCTION vr.heard_of(c vr.collection) RETURNS vr.observation
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.* FROM vr.external_movement m JOIN vr.observation o ON o.observation_id = m.first_observation_id
   WHERE m.perimeter_id = (c).perimeter_id AND m.movement_ref = (c).movement_ref
$$;

-- Whether people may say that this payment answers this request, or none. Returns in what the payments of the request will then not be what was
-- asked for, in the words of vr.intent_told (0073).
CREATE FUNCTION vr.match_differs(c vr.collection, p_intent uuid) RETURNS text[]
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.collection_intent; r record; v_why text;
BEGIN
  IF c.intent_id IS NOT DISTINCT FROM p_intent AND NOT c.may_answer THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the books say so of this payment already: nothing to change';
  END IF;
  IF EXISTS (SELECT 1 FROM vr.collection_intent i JOIN vr.observation o ON o.provider_execution_id = i.provider_execution_id
                                                  JOIN vr.inbox n ON n.observation_id = o.observation_id
              WHERE i.intent_id = c.intent_id AND o.perimeter_id = c.perimeter_id AND o.movement_ref = c.movement_ref
                AND o.assertion = 'COLLECTION_CREDIT' AND n.state = 'DONE') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the processor itself names the request that this payment answers';
  END IF;
  IF p_intent IS NULL THEN
    RETURN '{}';
  END IF;
  SELECT * INTO x FROM vr.collection_intent i WHERE i.intent_id = p_intent AND i.tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'request to a player is not in the caller''s scope';
  ELSIF x.perimeter_id <> c.perimeter_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the player was asked to pay into another account than this payment came to';
  END IF;
  v_why := vr.unanswerable(x, (vr.heard_of(c)).received_at);
  IF v_why IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = v_why;
  END IF;
  SELECT count(*) AS n, coalesce(sum(y.amount), 0) + c.amount AS received, coalesce(bool_or(y.payer_ref <> x.payer_ref), false) AS strangers
    INTO r FROM vr.collection y WHERE y.intent_id = x.intent_id;
  RETURN array_remove(ARRAY[CASE WHEN r.received <> x.amount THEN 'AMOUNT' END,
                            CASE WHEN r.strangers OR c.payer_ref <> x.payer_ref THEN 'PAYER' END,
                            CASE WHEN r.n > 0 THEN 'SEVERAL' END], NULL);
END $$;

-- ---------------------------------------------------------------------------------------------
-- A request gets a payment, and loses one
-- ---------------------------------------------------------------------------------------------

-- The request is locked, and the payment names it already: what came for the requests of a day is counted before what they are (0073).
CREATE FUNCTION vr.paid_by(x vr.collection_intent, p_collection uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF x.state <> 'PAID' THEN
    UPDATE vr.collection_intent SET state = 'PAID', ended_at = clock_timestamp(), updated_at = now() WHERE intent_id = x.intent_id;
  END IF;
  PERFORM vr.emit(x.tenant_id, 'collection_intent.paid', 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', 'PAID', 'collection_id', p_collection));
END $$;

-- It is still paid if another payment answers it. Otherwise it is what is known of it without one: the processor had refused it, or a person had
-- closed it, or nobody knows. Then the processor is asked again.
CREATE FUNCTION vr.no_longer_paid_by(x vr.collection_intent, p_collection uuid) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_state text;
BEGIN
  v_state := CASE
    WHEN EXISTS (SELECT 1 FROM vr.collection y WHERE y.intent_id = x.intent_id) THEN 'PAID'
    WHEN EXISTS (SELECT 1 FROM vr.observation o JOIN vr.inbox n USING (observation_id)
                  WHERE o.provider_execution_id = x.provider_execution_id AND o.perimeter_id = x.perimeter_id
                    AND o.assertion = 'NO_EXECUTION' AND n.state = 'DONE') THEN 'NOT_PAID'
    WHEN x.closed_at IS NOT NULL THEN 'CLOSED'
    ELSE 'UNKNOWN' END;
  IF v_state <> 'PAID' THEN
    UPDATE vr.collection_intent SET state = v_state, ended_at = CASE WHEN v_state <> 'UNKNOWN' THEN clock_timestamp() END,
           sent_at = CASE WHEN v_state = 'UNKNOWN' THEN coalesce(sent_at, clock_timestamp()) ELSE sent_at END, updated_at = now()
     WHERE intent_id = x.intent_id;
  END IF;
  PERFORM vr.emit(x.tenant_id, 'collection_intent.payment_withdrawn', 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', v_state, 'collection_id', p_collection));
  RETURN v_state;
END $$;

-- As in 0071, and it says what the payment answers also if this message names nothing. Whoever gives a payment its request holds the account, as
-- two people do who match it. Without the account only that is answered which was recorded as it is said now (0053): it has its request already.
CREATE OR REPLACE FUNCTION vr.answers_intent(o vr.observation, p_collection uuid) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.collection_intent; v_named uuid; v_answers uuid;
BEGIN
  SELECT y.intent_id INTO STRICT v_answers FROM vr.collection y WHERE y.collection_id = p_collection;
  IF o.provider_execution_id IS NOT NULL THEN
    SELECT i.intent_id INTO v_named FROM vr.collection_intent i
     WHERE i.tenant_id = o.tenant_id AND i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id;
  END IF;
  IF v_named IS NULL OR v_named = v_answers THEN
    RETURN v_answers;
  ELSIF v_answers IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded as the payment of another request', o.movement_ref);
  END IF;
  x := vr.lock_intent(o.tenant_id, v_named);
  UPDATE vr.collection SET intent_id = v_named, may_answer = false, updated_at = now() WHERE collection_id = p_collection;
  PERFORM vr.paid_by(x, p_collection);
  RETURN v_named;
END $$;

-- As in 0071; a payment without a request waits for somebody who says which one it answers, if its payer was asked for any.
CREATE OR REPLACE FUNCTION vr_api.recognize_collection(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; m vr.external_movement; v_journal uuid; v_collection uuid := gen_random_uuid();
  v_col vr.collection; v_intent uuid;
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
    v_intent := vr.answers_intent(o, v_col.collection_id);
    RETURN jsonb_build_object('collection_id', v_col.collection_id, 'intent_id', v_intent, 'journal_id', m.journal_id, 'replayed', true);
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J02', 'collection:' || o.perimeter_id || ':' || o.movement_ref,
    ARRAY['P110', 'M210'], ARRAY['D', 'C'], ARRAY[o.amount, o.amount],
    p_reference => v_collection, p_evidence_ref => o.observation_id::text);
  INSERT INTO vr.collection (collection_id, tenant_id, book_id, perimeter_id, movement_ref, amount, payer_ref, credit_journal_id)
  VALUES (v_collection, c.tenant_id, v_book.book_id, o.perimeter_id, o.movement_ref, o.amount, o.payer_ref, v_journal) RETURNING * INTO v_col;
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'CREDIT', o.amount, o.asset_id, 'COLLECTION', o.observation_id, v_journal);
  PERFORM vr.emit(c.tenant_id, 'collection.recognized', 'collection', v_collection,
                  jsonb_build_object('collection_id', v_collection, 'state', 'PROVISIONAL'));
  v_intent := vr.answers_intent(o, v_collection);
  IF v_intent IS NULL AND EXISTS (SELECT 1 FROM vr.may_be_answered(v_col, o.received_at, 1)) THEN
    UPDATE vr.collection SET may_answer = true, updated_at = now() WHERE collection_id = v_collection;
  END IF;
  RETURN jsonb_build_object('collection_id', v_collection, 'intent_id', v_intent, 'journal_id', v_journal, 'replayed', false);
END $$;

-- As in 0073, and a payment can leave a request. What came last for the requests of a day stays the last, also if people have taken it away since:
-- the day is taken for compared with the processor's statements rather too late than too early.
CREATE OR REPLACE FUNCTION vr.count_received() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_day date; m vr.external_movement; v_heard timestamptz; v_before numeric := OLD.amount;
BEGIN
  IF OLD.intent_id IS DISTINCT FROM NEW.intent_id THEN
    v_before := NULL;
    IF OLD.intent_id IS NOT NULL THEN
      SELECT vr.utc_day(x.created_at) INTO STRICT v_day FROM vr.collection_intent x WHERE x.intent_id = OLD.intent_id;
      UPDATE vr.intent_day d SET requests = d.requests - 1, amount = d.amount - OLD.amount
       WHERE d.perimeter_id = OLD.perimeter_id AND d.day = v_day AND d.counted_as = 'RECEIVED';
    END IF;
  END IF;
  IF NEW.intent_id IS NOT NULL THEN
    SELECT vr.utc_day(x.created_at) INTO STRICT v_day FROM vr.collection_intent x WHERE x.intent_id = NEW.intent_id;
    SELECT * INTO STRICT m FROM vr.external_movement x WHERE x.perimeter_id = NEW.perimeter_id AND x.movement_ref = NEW.movement_ref;
    SELECT x.received_at INTO STRICT v_heard FROM vr.observation x WHERE x.observation_id = m.first_observation_id;
    INSERT INTO vr.intent_day AS d (tenant_id, perimeter_id, day, counted_as, requests, amount, last_seq, heard_until)
    VALUES (NEW.tenant_id, NEW.perimeter_id, v_day, 'RECEIVED', 1, NEW.amount, m.db_seq, v_heard)
        ON CONFLICT (perimeter_id, day, counted_as) DO UPDATE SET
           requests = d.requests + CASE WHEN v_before IS NULL THEN 1 ELSE 0 END,
           amount = d.amount + EXCLUDED.amount - coalesce(v_before, 0),
           last_seq = greatest(d.last_seq, EXCLUDED.last_seq), heard_until = greatest(d.heard_until, EXCLUDED.heard_until);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER received ON vr.collection;
CREATE TRIGGER received AFTER UPDATE OF intent_id, amount ON vr.collection FOR EACH ROW
  WHEN (OLD.intent_id IS DISTINCT FROM NEW.intent_id OR NEW.intent_id IS NOT NULL AND OLD.amount <> NEW.amount)
  EXECUTE FUNCTION vr.count_received();
COMMENT ON COLUMN vr.intent_day.last_seq IS
  'The greatest db_seq of a credit that came for one of these requests, or that people had taken for one.';

-- ---------------------------------------------------------------------------------------------
-- What waits
-- ---------------------------------------------------------------------------------------------

-- As in 0074, with the payments that may answer a request.
CREATE OR REPLACE FUNCTION vr.waiting_requests(b vr.book, p_at timestamptz, p_result interval, p_review interval) RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT 'REQUEST', 'collection_intent', x.intent_id, x.amount, 0::numeric, x.open_until, d.owner, d.action, d.until, h.source, h.received_at,
         jsonb_build_object('state', x.state, 'provider_execution_id', x.provider_execution_id, 'asked_at', vr.utc_text(x.sent_at))
    FROM (SELECT y.* FROM vr.collection_intent y
           WHERE y.tenant_id = (b).tenant_id AND y.perimeter_id = (b).perimeter_id
             AND y.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') AND y.open_until <= p_at
           UNION ALL
          SELECT y.* FROM vr.collection_intent y
           WHERE y.tenant_id = (b).tenant_id AND y.perimeter_id = (b).perimeter_id AND y.state = 'ACCEPTED' AND y.open_until <= p_at) x
    -- What the processor said of it last, and the books do not hold.
    LEFT JOIN LATERAL (SELECT y.source, y.received_at FROM vr.observation y
                        WHERE y.provider_execution_id = x.provider_execution_id AND y.authenticity = 'VERIFIED'
                        ORDER BY y.received_at DESC, y.observation_id LIMIT 1) h ON true,
         LATERAL (SELECT v.* FROM (VALUES
           (1, x.state = 'ACCEPTED' AND x.authorization_epoch = (SELECT e.current_epoch FROM vr.authority_epoch e),
                                              'gateway',        'EXPIRE',       x.open_until + p_result),
           (2, x.open_until + p_review > p_at, 'reconciliation', 'AWAIT_ANSWER', x.open_until + p_review),
           (3, true,                          'operations',     'INVESTIGATE',  x.open_until + p_review)
           ) AS v (line, holds, owner, action, until) WHERE v.holds ORDER BY v.line LIMIT 1) d
  UNION ALL
  SELECT 'UNMATCHED', 'collection', c.collection_id, c.amount, 0, c.created_at, 'finance',
         CASE WHEN EXISTS (SELECT 1 FROM vr.open_proposals((b).tenant_id, p_at) p
                            WHERE p.action = 'COLLECTION_MATCH' AND p.collection_id = c.collection_id) THEN 'AWAIT_APPROVAL' ELSE 'PROPOSE' END,
         c.created_at + p_review, h.source, h.received_at,
         jsonb_build_object('movement_ref', c.movement_ref, 'requests', (
           SELECT coalesce(jsonb_agg(jsonb_build_object('intent_id', i.intent_id, 'amount', i.amount::text, 'state', i.state,
                                                        'asked_at', vr.utc_text(i.sent_at)) ORDER BY i.ordinality), '[]')
             FROM vr.may_be_answered(c, h.received_at, 3) WITH ORDINALITY AS i))
    FROM vr.collection c, vr.heard_of(c) h
   WHERE c.tenant_id = (b).tenant_id AND c.book_id = (b).book_id AND c.may_answer
$$;

-- ---------------------------------------------------------------------------------------------
-- Two people say it
-- ---------------------------------------------------------------------------------------------

-- Maker: propose which request a payment answers, or that it answers none.
CREATE FUNCTION vr_api.propose_collection_match(p_collection_id uuid, p_intent_id uuid, p_differs text[], p_reason text,
                                                p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_col vr.collection; p vr.approval_proposal; o vr.observation;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  p.authorization_epoch := vr.lock_epoch();
  v_col := vr.lock_collection(c.tenant_id, p_collection_id);
  p.match_differs := vr.match_differs(v_col, p_intent_id);
  IF NOT (coalesce(p_differs, '{}') <@ p.match_differs AND p.match_differs <@ coalesce(p_differs, '{}')) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = CASE WHEN p.match_differs = '{}'
      THEN 'nothing differs from what the player was asked for; the proposal says otherwise'
      ELSE format('what the player was asked for differs in %s: the proposal has to say so', array_to_string(p.match_differs, ', ')) END;
  END IF;
  o := vr.heard_of(v_col);
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_col.book_id;
  p.action := 'COLLECTION_MATCH';
  p.collection_id := v_col.collection_id;
  p.from_intent_id := v_col.intent_id;
  p.intent_id := p_intent_id;
  p.amount := v_col.amount;
  p.asset_id := o.asset_id;
  p.reason := p_reason;
  p.evidence_ref := o.observation_id::text;
  p.evidence_observation_id := o.observation_id;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.collection_match_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a match needs a reason of 3-500 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'collection_id', p.collection_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest, 'expires_at', p.expires_at,
                            'collection_id', p.collection_id, 'amount', p.amount::text, 'from_intent_id', p.from_intent_id,
                            'intent_id', p.intent_id, 'differs', to_jsonb(p.match_differs));
END $$;

-- Checker: a different person approves the exact digest before expiry. The payment and the requests have to be as they were proposed.
CREATE FUNCTION vr_api.approve_collection_match(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; v_col vr.collection; v_match uuid; x vr.collection_intent; v_state text;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'COLLECTION_MATCH' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a collection match', p.action);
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.collection_match_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  IF v_col.intent_id IS DISTINCT FROM p.from_intent_id OR v_col.amount <> p.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the payment was matched, named or corrected after the proposal; propose again';
  END IF;
  -- One after the other, whichever of the two gets the payment.
  PERFORM 1 FROM vr.collection_intent i WHERE i.intent_id IN (p.from_intent_id, p.intent_id) ORDER BY i.intent_id FOR UPDATE;
  IF vr.match_differs(v_col, p.intent_id) <> p.match_differs THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'another payment for this request changed what differs after the proposal; propose again';
  END IF;

  INSERT INTO vr.collection_match (tenant_id, proposal_id, collection_id, from_intent_id, intent_id)
  VALUES (c.tenant_id, p.proposal_id, v_col.collection_id, p.from_intent_id, p.intent_id) RETURNING match_id INTO v_match;
  UPDATE vr.collection SET intent_id = p.intent_id, may_answer = false, updated_at = now() WHERE collection_id = v_col.collection_id;
  IF p.from_intent_id IS NOT NULL THEN
    SELECT * INTO STRICT x FROM vr.collection_intent i WHERE i.intent_id = p.from_intent_id;
    v_state := vr.no_longer_paid_by(x, v_col.collection_id);
  END IF;
  IF p.intent_id IS NOT NULL THEN
    SELECT * INTO STRICT x FROM vr.collection_intent i WHERE i.intent_id = p.intent_id;
    PERFORM vr.paid_by(x, v_col.collection_id);
  END IF;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_match_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, v_match);
  RETURN jsonb_build_object('collection_id', v_col.collection_id, 'from_intent_id', p.from_intent_id, 'from_state', v_state,
                            'intent_id', p.intent_id, 'differs', to_jsonb(p.match_differs));
END $$;

-- ---------------------------------------------------------------------------------------------
-- Checked at COMMIT
-- ---------------------------------------------------------------------------------------------

-- A payment that answered a request answers another one, or none, because the last match of two people says so.
CREATE FUNCTION vr.assert_matched() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE v_answers uuid; v_said uuid;
BEGIN
  SELECT y.intent_id INTO STRICT v_answers FROM vr.collection y WHERE y.collection_id = NEW.collection_id;
  SELECT y.intent_id INTO v_said FROM vr.collection_match y WHERE y.collection_id = NEW.collection_id ORDER BY y.db_seq DESC LIMIT 1;
  IF NOT FOUND OR v_answers IS DISTINCT FROM v_said THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'a payment changes its request only as two people have matched it';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER matched AFTER UPDATE OF intent_id ON vr.collection DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.intent_id IS NOT NULL AND OLD.intent_id IS DISTINCT FROM NEW.intent_id) EXECUTE FUNCTION vr.assert_matched();
CREATE CONSTRAINT TRIGGER matched AFTER INSERT ON vr.collection_match DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION vr.assert_matched();

-- A request is PAID exactly when a payment answers it.
CREATE FUNCTION vr.assert_paid() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE x uuid; v_state text;
BEGIN
  FOREACH x IN ARRAY array_remove(ARRAY[OLD.intent_id, nullif(NEW.intent_id, OLD.intent_id)], NULL) LOOP
    SELECT i.state INTO STRICT v_state FROM vr.collection_intent i WHERE i.intent_id = x;
    IF (v_state = 'PAID') <> EXISTS (SELECT 1 FROM vr.collection y WHERE y.intent_id = x) THEN
      RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = format('a request to a player is %s, and its payments say otherwise', v_state);
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER paid AFTER UPDATE OF intent_id ON vr.collection DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.intent_id IS DISTINCT FROM NEW.intent_id) EXECUTE FUNCTION vr.assert_paid();
CREATE CONSTRAINT TRIGGER paid_new AFTER INSERT ON vr.collection DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.intent_id IS NOT NULL) EXECUTE FUNCTION vr.assert_paid();
CREATE CONSTRAINT TRIGGER paid AFTER UPDATE OF state ON vr.collection_intent DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD.state = 'PAID') <> (NEW.state = 'PAID')) EXECUTE FUNCTION vr.assert_paid();

-- ---------------------------------------------------------------------------------------------
-- The payments of before, the grants, and the check of 0042
-- ---------------------------------------------------------------------------------------------

-- Row security is lifted for this one statement, and no one else sees that.
ALTER TABLE vr.collection_intent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.collection_send NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.collection NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.external_movement NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.observation NO FORCE ROW LEVEL SECURITY;
UPDATE vr.collection c SET may_answer = true
 WHERE c.intent_id IS NULL AND EXISTS (SELECT 1 FROM vr.collection_intent i WHERE i.perimeter_id = c.perimeter_id AND i.payer_ref = c.payer_ref)
   AND EXISTS (SELECT 1 FROM vr.may_be_answered(c, (vr.heard_of(c)).received_at, 1));
ALTER TABLE vr.collection_intent FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.collection_send FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.collection FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.external_movement FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.observation FORCE ROW LEVEL SECURITY;

REVOKE ALL ON vr.collection_match FROM PUBLIC;
GRANT SELECT ON vr.collection_match TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations, vr_rt_finance;
GRANT SELECT (from_intent_id, intent_id, match_differs) ON vr.approval_proposal TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT (result_match_id) ON vr.approval_consumption TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
REVOKE ALL ON FUNCTION
  vr.collection_match_digest(vr.approval_proposal), vr.unanswerable(vr.collection_intent, timestamptz),
  vr.may_be_answered(vr.collection, timestamptz, integer), vr.heard_of(vr.collection), vr.match_differs(vr.collection, uuid),
  vr.paid_by(vr.collection_intent, uuid), vr.no_longer_paid_by(vr.collection_intent, uuid), vr.assert_matched(), vr.assert_paid(),
  vr_api.propose_collection_match(uuid, uuid, text[], text, integer), vr_api.approve_collection_match(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.propose_collection_match(uuid, uuid, text[], text, integer), vr_api.approve_collection_match(uuid, text)
  TO vr_rt_finance;

-- Every action of the envelope is withdrawn by the purpose group whose command proposes it.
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
                      ('COLLECTION_MATCH', 'propose_collection_match'),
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
    RAISE EXCEPTION '0075: not withdrawn by the purpose group that proposes it: %', v_unknown;
  END IF;
END $$;
