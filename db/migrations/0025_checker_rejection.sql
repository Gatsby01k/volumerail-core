-- 0025 — Checker rejection. A checker who will not approve says so: a payout under review is rejected with a
-- reason and released at once, and a settlement batch proposal is rejected with a reason and consumed. A
-- rejected payout or proposal can never be approved afterwards, and nothing moves on it.
--
-- Source: the roles, "merchant payout maker, merchant payout checker", "cannot approve their own high-impact
-- proposal" and "two logins belonging to the same person do not constitute independent approval"; the payout
-- workflow, "high-value/new beneficiary per policy requires checker and challenge tied to digest"; the
-- merchant settlement workflow, "merchant finance + checker"; the adjustment workflow, "Cannot self-check;
-- failed execution retains proposal and no financial effect"; the approval envelope, "Checkers see exact
-- destination, amount, reason and exposure, not a vague 'approve action' screen" and "single-use consume
-- event"; the common states, "partial/error distinguishes 'request rejected internally' from 'external result
-- unknown'".
--
-- Before this migration a checker could only approve. A payout nobody approved stayed reserved until its hold
-- ran out, and a batch proposal nobody approved until it expired; neither recorded that a checker had looked
-- and refused, or why. The merchant's maker could cancel the payout; the checker could not stop it, and the
-- reserved funds stayed out of the merchant's available balance meanwhile.
--
--   * reject_payout (purpose api, the checker scope of 0023): a person other than the maker rejects a payout
--     under review, naming its exact instruction digest (VR409) and a reason of 3-500 characters (VR422),
--     while it is still prepared (VR412). The review records the checker, the time and the reason, once. In
--     the same transaction the hold is released as a cancellation releases it (0003, R05): principal and fee
--     cap return to available, the order is CANCELLED and the instruction CANCELLED_BEFORE_DISPATCH, which is
--     never dispatched. The outbox announces payout.rejected. A repeat returns the rejection already given.
--   * A payout is decided once: approving a rejected payout is refused (VR412, it is no longer prepared), and
--     rejecting an approved one too (VR409). A table constraint refuses a review that holds both decisions,
--     whoever writes it, and payout_review_approval now requires a checker and a person for either decision.
--   * A rejection gives no authority, so it needs neither an open tenant nor a running hold nor the current
--     authority epoch: like a cancellation, it only releases. A rejected payout does not make its beneficiary
--     known (0016): only an approval does.
--   * reject_settlement_batch (purpose finance): a person other than the maker rejects a settlement batch
--     proposal, naming its exact digest and a reason. The rejection consumes the proposal: the consumption
--     records the decision REJECTED with the reason and no result. No batch is created and nothing moves; an
--     approval afterwards is refused as a consumed approval (VR409), and so is a second decision. The outbox
--     announces approval.rejected. A rejection moves nothing, so an expired proposal can still be rejected.
--   * Approval consumptions say what was decided: APPROVED with exactly one result, as before, or REJECTED
--     with a reason and none. The approvals of earlier migrations record APPROVED by default.
--
-- What already held, unchanged: a payout under review goes out only with an approval of its exact instruction
-- digest (0016); a checker scope alone neither registers, makes nor cancels a payout (0023); an approved batch
-- commits once, exactly as approved (0024).
--
-- Not here: rejecting the other proposals of the approval envelope (corrections, destinations, resumes,
-- unfreezes, payout limits), which still lapse unapproved at expiry; cancelling an approved batch before its
-- commit; a checker withdrawing an approval before dispatch (the merchant can still cancel the payout);
-- delivering the alerts beyond the outbox and its notification channels (0019).

-- ---------------------------------------------------------------------------------------------
-- The review of a payout records an approval or a rejection, never both
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.payout_review
  ADD COLUMN rejected_at timestamptz,
  ADD COLUMN rejection_reason text CHECK (length(rejection_reason) BETWEEN 3 AND 500),
  -- A decision, approval or rejection, has a checker login and a person; no decision has neither.
  DROP CONSTRAINT payout_review_approval,
  ADD CONSTRAINT payout_review_approval
    CHECK (num_nonnulls(approved_digest, approved_at) IN (0, 2)
           AND num_nonnulls(rejected_at, rejection_reason) IN (0, 2)
           AND num_nonnulls(checker_login, checker_person_id)
               = CASE WHEN approved_at IS NULL AND rejected_at IS NULL THEN 0 ELSE 2 END),
  ADD CONSTRAINT payout_review_one_decision CHECK (approved_at IS NULL OR rejected_at IS NULL);
COMMENT ON COLUMN vr.payout_review.rejected_at IS
  'When a checker rejected the payout, which released its hold. Set once; never with an approval.';
COMMENT ON COLUMN vr.payout_review.rejection_reason IS 'Why the checker rejected the payout. Set once.';

DROP TRIGGER guard ON vr.payout_review;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.payout_review FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('once:approved_digest', 'once:checker_login', 'once:checker_person_id', 'once:approved_at',
                  'once:rejected_at', 'once:rejection_reason');

-- ---------------------------------------------------------------------------------------------
-- An approval consumption records the decision: APPROVED with one result, or REJECTED with a reason
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_consumption
  ADD COLUMN decision text NOT NULL DEFAULT 'APPROVED' CHECK (decision IN ('APPROVED', 'REJECTED')),
  ADD COLUMN rejection_reason text CHECK (length(rejection_reason) BETWEEN 3 AND 500),
  DROP CONSTRAINT approval_consumption_result,
  ADD CONSTRAINT approval_consumption_result
    CHECK (coalesce(CASE decision
             WHEN 'APPROVED' THEN num_nonnulls(result_journal_id, result_destination_id, result_control_change_id,
                                               result_limit_change_id, result_batch_id) = 1
                                  AND rejection_reason IS NULL
             WHEN 'REJECTED' THEN num_nonnulls(result_journal_id, result_destination_id, result_control_change_id,
                                               result_limit_change_id, result_batch_id) = 0
                                  AND rejection_reason IS NOT NULL
           END, false));
COMMENT ON COLUMN vr.approval_consumption.decision IS
  'APPROVED: the approval produced exactly one result. REJECTED: a checker refused the proposal, with a reason, and nothing resulted.';

-- ---------------------------------------------------------------------------------------------
-- Events
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('approval.rejected', 'approval_proposal', 1),
  ('payout.rejected', 'payment_order', 1);

-- ---------------------------------------------------------------------------------------------
-- The payout checker rejects (purpose 'api', the checker scope)
-- ---------------------------------------------------------------------------------------------

-- A person other than the maker rejects a payout under review, naming its exact instruction digest and a
-- reason, while it is still prepared. The rejection releases the hold at once, as a cancellation does; the
-- payout can then never be approved or dispatched. A repeat returns the rejection already given.
CREATE FUNCTION vr_api.reject_payout(p_instruction_id uuid, p_payload_digest text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('checker');
  v_book vr.book; v_ins vr.execution_instruction; r vr.payout_review; v_journal uuid; v_constraint text;
BEGIN
  IF c.person_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR401',
      MESSAGE = 'a payout checker is a person; a service login may not reject a payout';
  END IF;
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a rejection needs a reason of 3-500 characters';
  END IF;
  PERFORM vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO r FROM vr.payout_review WHERE instruction_id = p_instruction_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'this payout needs no checker';
  END IF;
  IF r.rejected_at IS NOT NULL THEN
    RETURN jsonb_build_object('instruction_id', r.instruction_id, 'order_id', r.order_id, 'state', 'CANCELLED',
                              'rejected_at', r.rejected_at, 'rejection_reason', r.rejection_reason, 'replayed', true);
  END IF;
  IF r.approved_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this payout was already approved; a checker decides once';
  END IF;
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;

  IF v_ins.state <> 'PREPARED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('only a prepared payout can be rejected, not %s', v_ins.state);
  END IF;
  IF c.person_id = r.maker_person_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
  END IF;
  IF p_payload_digest IS DISTINCT FROM v_ins.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the rejected digest does not match the instruction';
  END IF;

  BEGIN
    UPDATE vr.payout_review SET checker_login = session_user, checker_person_id = c.person_id,
           rejected_at = clock_timestamp(), rejection_reason = p_reason
     WHERE instruction_id = p_instruction_id
    RETURNING * INTO r;
  EXCEPTION WHEN check_violation THEN
    -- The table's own constraints, reported as the refusals they back.
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'payout_review_independent' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
    ELSIF v_constraint = 'payout_review_approval' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR401',
        MESSAGE = 'a payout checker is a person; a service login may not reject a payout';
    ELSIF v_constraint = 'payout_review_one_decision' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this payout was already approved; a checker decides once';
    END IF;
    RAISE;
  END;
  -- Nothing was dispatched: principal and fee cap return to available in one journal (R05), and the
  -- instruction is cancelled before dispatch, for good.
  v_journal := vr.release_precommit(c.tenant_id, v_book.book_id, p_instruction_id, 'payout.rejected');
  RETURN jsonb_build_object('instruction_id', r.instruction_id, 'order_id', r.order_id, 'state', 'CANCELLED',
                            'journal_id', v_journal, 'rejected_at', r.rejected_at,
                            'rejection_reason', r.rejection_reason, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The finance checker rejects a settlement batch proposal (purpose 'finance')
-- ---------------------------------------------------------------------------------------------

-- A person other than the maker rejects a settlement batch proposal, naming its exact digest and a reason.
-- The rejection consumes the proposal: no batch is created, nothing moves, and it can never be approved.
CREATE FUNCTION vr_api.reject_settlement_batch(p_proposal_id uuid, p_payload_digest text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; a vr.approval_consumption;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a rejection needs a reason of 3-500 characters';
  END IF;
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'SETTLEMENT_BATCH' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a settlement batch', p.action);
  END IF;
  PERFORM vr.lock_servicing_book(c.tenant_id, p.book_id);
  PERFORM 1 FROM vr.approval_proposal WHERE proposal_id = p_proposal_id FOR UPDATE;

  IF EXISTS (SELECT 1 FROM vr.approval_consumption x WHERE x.proposal_id = p_proposal_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this proposal was already approved or rejected';
  END IF;
  IF c.person_id = p.maker_person_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
  END IF;
  IF p_payload_digest IS DISTINCT FROM p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the rejected digest does not match the proposal';
  END IF;

  BEGIN
    INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, decision,
                                         rejection_reason)
    VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, 'REJECTED', p_reason)
    RETURNING * INTO a;
  EXCEPTION WHEN unique_violation THEN
    -- One decision per proposal: the table's primary key, reported as the refusal it backs.
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this proposal was already approved or rejected';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.rejected', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'decision', a.decision, 'rejected_at', a.consumed_at,
                            'rejection_reason', a.rejection_reason);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to exactly one
-- purpose group. As in 0012 and 0020, the merchant-facing and service groups read the review and the
-- consumptions column by column; the new columns name no one.
-- ---------------------------------------------------------------------------------------------

GRANT SELECT (rejected_at, rejection_reason) ON vr.payout_review
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT (decision, rejection_reason) ON vr.approval_consumption
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
REVOKE EXECUTE ON FUNCTION vr_api.reject_payout(uuid, text, text),
                           vr_api.reject_settlement_batch(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.reject_payout(uuid, text, text) TO vr_rt_api;
GRANT EXECUTE ON FUNCTION vr_api.reject_settlement_batch(uuid, text, text) TO vr_rt_finance;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vr.approval_consumption WHERE decision <> 'APPROVED') THEN
    RAISE EXCEPTION '0025: an approval recorded before this migration is not APPROVED';
  END IF;
  IF EXISTS (SELECT 1 FROM vr.payout_review WHERE approved_at IS NOT NULL AND rejected_at IS NOT NULL) THEN
    RAISE EXCEPTION '0025: a payout review holds two decisions';
  END IF;
  IF pg_get_functiondef('vr_api.reject_payout(uuid,text,text)'::regprocedure) NOT LIKE '%vr.require_api_scope(''checker'')%' THEN
    RAISE EXCEPTION '0025: reject_payout does not check the checker scope';
  END IF;
END $$;
