-- 0026 — Rejecting any proposal. A checker in finance who will not approve a proposal of the approval
-- envelope says so, with a reason: a correction, a settlement destination, a resume, an unfreeze or a change of
-- payout limits is rejected and consumed, and what it proposed never takes effect.
--
-- Source: the approval envelope, "Checkers see exact destination, amount, reason and exposure, not a vague
-- 'approve action' screen" and "single-use consume event"; the approval record of the domain model,
-- "Maker/checker identities, canonical action digest, expiry, references, reason and irreversible audit
-- sequence"; the adjustment workflow, "two distinct actors; digest/expiry/single use" and "Cannot self-check;
-- failed execution retains proposal and no financial effect"; the roles, "cannot approve their own high-impact
-- proposal" and "two logins belonging to the same person do not constitute independent approval".
--
-- Before this migration only a settlement batch proposal could be rejected (0025). Every other proposal of the
-- envelope could only be approved or left to lapse at its expiry. A checker who was shown a wrong correction, an
-- unknown destination, a premature resume or unfreeze or an excessive raise could not record that they had
-- refused it, or why, and until it expired the proposal stayed open to another checker's approval.
--
--   * reject_proposal (purpose finance, which approves every proposal of the envelope): a person other than the
--     maker (VR428) rejects a proposal of the caller's tenant (VR403), naming its exact digest (VR409) and a
--     reason of 3-500 characters (VR422), while it is undecided (VR409). The rejection consumes the proposal as
--     0025 consumes a batch proposal: the consumption records the decision REJECTED with the reason and no
--     result. What the proposal named never takes effect: no reversal or correction journal, no destination
--     version, no resume, no unfreeze, no change of limits. An approval afterwards is refused as consumed
--     (VR409), and so is a second decision. The outbox announces approval.rejected.
--   * A rejection moves nothing and gives no authority, so an expired proposal can still be rejected, and a
--     rejection needs neither an open tenant nor the current authority epoch nor its target as it was proposed.
--   * A settlement batch proposal keeps its own command, reject_settlement_batch (0025); reject_proposal
--     refuses one (VR412), so each proposal has one way to be rejected.
--
-- What already held, unchanged: each proposal is approved once, by a person other than its maker, on its exact
-- digest and before its expiry (0005, 0010, 0011, 0013, 0018, 0024); a consumption never changes (0005); it
-- records APPROVED with exactly one result, or REJECTED with a reason and none (0025).
--
-- Not here: a maker withdrawing a proposal; cancelling an approved batch before its commit; a checker
-- withdrawing an approval; delivering the alerts beyond the outbox and its notification channels (0019).

-- ---------------------------------------------------------------------------------------------
-- reject_proposal (finance)
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.reject_proposal(p_proposal_id uuid, p_payload_digest text, p_reason text) RETURNS jsonb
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
  IF p.action = 'SETTLEMENT_BATCH' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'a settlement batch proposal is rejected with reject_settlement_batch';
  END IF;
  -- The proposal alone. A rejection changes nothing that the approval of its action locks first (the book,
  -- the tenant, the invoice or the epoch); every approval locks the proposal after those and consumes it
  -- under the consumption's primary key. A rejection and an approval of one proposal therefore wait for each
  -- other here, and the second finds the proposal decided.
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
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'decision', a.decision,
                            'rejected_at', a.consumed_at, 'rejection_reason', a.rejection_reason);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and the new command belongs to exactly one
-- purpose group. It adds no column: the consumption's decision and reason are read as granted in 0025.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr_api.reject_proposal(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.reject_proposal(uuid, text, text) TO vr_rt_finance;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

DO $$
BEGIN
  -- The checkers of every action are finance: each approval of the envelope is a finance command, so
  -- reject_proposal reaches the people who approve.
  IF (SELECT count(*) FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace
       WHERE n.nspname = 'vr_api'
         AND f.proname IN ('approve_invoice_reversal', 'approve_prefund_correction', 'approve_settlement_destination',
                           'approve_resume', 'approve_unfreeze', 'approve_payout_limits', 'approve_settlement_batch')
         AND has_function_privilege('vr_rt_finance', f.oid, 'EXECUTE')) <> 7 THEN
    RAISE EXCEPTION '0026: an approval of the envelope is not a finance command';
  END IF;
  IF pg_get_functiondef('vr_api.reject_proposal(uuid,text,text)'::regprocedure)
       NOT LIKE '%vr.require_caller(ARRAY[''finance''])%' THEN
    RAISE EXCEPTION '0026: reject_proposal is not a finance command';
  END IF;
END $$;
