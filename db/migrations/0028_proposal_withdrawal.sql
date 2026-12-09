-- 0028 — A maker withdraws their own proposal. The person who proposed an invoice reversal, a prefund correction,
-- a settlement destination, a settlement batch, a resume, an unfreeze or a change of payout limits takes it back,
-- with a reason, while no one has decided it: the proposal is consumed as withdrawn, and what it proposed never
-- takes effect.
--
-- Source: the approval envelope, "single-use consume event" and "Changing any sensitive target invalidates
-- approval"; the approval record of the domain model, "Maker/checker identities, canonical action digest, expiry,
-- references, reason and irreversible audit sequence"; the roles, "Person identity is distinct from login
-- identity"; verification and acceptance, "immutable maker/checker proposals".
--
-- Before this migration a maker who found their own proposal wrong could not take it back. Until a checker
-- rejected it (0025, 0026) or it lapsed at its expiry, it stayed open to an approval, and the maker could record
-- neither that they no longer stood behind it nor why. A proposal never changes, so a maker who wanted another
-- target proposed again and left the first proposal open beside the second.
--
--   * withdraw_finance_proposal (purpose finance) and withdraw_operations_proposal (purpose operations): the
--     maker of a proposal of the caller's tenant (VR403), in any of their logins of the purpose that proposes its
--     action (otherwise VR412, which names the other command), withdraws it, naming its exact digest (VR409) and a
--     reason of 3-500 characters (VR422), while it is undecided (VR409). Finance proposes, and so withdraws,
--     invoice reversals, prefund corrections, settlement destinations and settlement batches; operations
--     proposes, and so withdraws, resumes, unfreezes and changes of payout limits. Anyone but the maker is refused
--     (VR403): a checker in finance rejects instead (0025, 0026).
--   * The withdrawal consumes the proposal as an approval or a rejection does, under the consumption's primary
--     key: the consumption records the decision WITHDRAWN, who withdrew it and why, and no checker and no result.
--     What the proposal named never takes effect: no reversal or correction journal, no destination version, no
--     batch, no resume, no unfreeze, no change of limits. An approval afterwards is refused as consumed (VR409),
--     and so are a rejection and a second withdrawal. The outbox announces approval.withdrawn.
--   * The table of decisions says who decides, whoever writes it: an approval or a rejection names a checker and
--     no withdrawer, a withdrawal names a withdrawer and no checker (approval_consumption_decided_by), and the
--     withdrawer is the proposal's maker by a foreign key to the proposal itself
--     (approval_consumption_withdrawn_by_maker). The checker of an approval or a rejection is someone else (0027).
--   * A withdrawal moves nothing and gives no authority, so, as a rejection, it needs neither an open tenant nor an
--     open book, and an expired proposal can still be withdrawn.
--   * reject_proposal and reject_settlement_batch now refuse a decided proposal with 'this proposal was already
--     approved, rejected or withdrawn': their message named only an approval or a rejection.
--
-- A defect fixed here, found while writing the withdrawal's tests: a rejection of a resume proposal and its
-- approval at the same time deadlocked. approve_resume (0013) locks the tenant FOR UPDATE and then the proposal.
-- reject_proposal (0026) locked the proposal and then, for its event's outbox row, the tenant FOR KEY SHARE,
-- which waits for that FOR UPDATE. After deadlock_timeout PostgreSQL aborted one of the two with 40P01. The
-- proposal was still decided once, and the kernel client's retry of the same command (modules/finance/kernel.ts)
-- turned the abort into the refusal of a decided proposal, a second late. 0026 said the two wait for each other;
-- its test raced a correction and an invoice reversal, whose approvals do not lock the tenant FOR UPDATE.
-- reject_proposal and the withdrawal now take the tenant FOR KEY SHARE before the proposal.
--
-- What already held, unchanged: a proposal never changes and a consumption never changes (0005); each proposal is
-- decided once (the consumption's primary key, 0005); an approval or a rejection is by a person other than the
-- maker, whichever command writes it (0027).
--
-- Not here: a withdrawal by anyone but the maker (a checker rejects); cancelling an approved batch before its
-- commit; a checker withdrawing an approval; delivering the alerts beyond the outbox and its notification channels
-- (0019).

-- ---------------------------------------------------------------------------------------------
-- A consumption records the decision: APPROVED or REJECTED by a checker, or WITHDRAWN by the maker
-- ---------------------------------------------------------------------------------------------

-- What a withdrawal must repeat of its proposal: who made it (approval_consumption_withdrawn_by_maker, below).
ALTER TABLE vr.approval_proposal
  ADD CONSTRAINT approval_proposal_maker_key UNIQUE (tenant_id, proposal_id, maker_person_id);

ALTER TABLE vr.approval_consumption
  ADD COLUMN withdrawn_by_login name,
  ADD COLUMN withdrawn_by_person_id uuid REFERENCES vr.person,
  ADD COLUMN withdrawal_reason text CHECK (length(withdrawal_reason) BETWEEN 3 AND 500),
  ALTER COLUMN checker_login DROP NOT NULL,
  ALTER COLUMN checker_person_id DROP NOT NULL,
  DROP CONSTRAINT approval_consumption_decision_check,
  ADD CONSTRAINT approval_consumption_decision_check CHECK (decision IN ('APPROVED', 'REJECTED', 'WITHDRAWN')),
  -- A checker approves or rejects; the maker withdraws. Each decision names exactly one of them, login and person.
  ADD CONSTRAINT approval_consumption_decided_by CHECK (CASE decision
    WHEN 'WITHDRAWN' THEN num_nonnulls(checker_login, checker_person_id) = 0
                          AND num_nonnulls(withdrawn_by_login, withdrawn_by_person_id) = 2
    ELSE num_nonnulls(checker_login, checker_person_id) = 2
         AND num_nonnulls(withdrawn_by_login, withdrawn_by_person_id) = 0
  END),
  -- The withdrawer is the person the proposal names as its maker.
  ADD CONSTRAINT approval_consumption_withdrawn_by_maker
    FOREIGN KEY (tenant_id, proposal_id, withdrawn_by_person_id)
    REFERENCES vr.approval_proposal (tenant_id, proposal_id, maker_person_id),
  DROP CONSTRAINT approval_consumption_result,
  ADD CONSTRAINT approval_consumption_result
    CHECK (coalesce(CASE decision
             WHEN 'APPROVED' THEN num_nonnulls(result_journal_id, result_destination_id, result_control_change_id,
                                               result_limit_change_id, result_batch_id) = 1
                                  AND num_nonnulls(rejection_reason, withdrawal_reason) = 0
             WHEN 'REJECTED' THEN num_nonnulls(result_journal_id, result_destination_id, result_control_change_id,
                                               result_limit_change_id, result_batch_id) = 0
                                  AND rejection_reason IS NOT NULL AND withdrawal_reason IS NULL
             WHEN 'WITHDRAWN' THEN num_nonnulls(result_journal_id, result_destination_id, result_control_change_id,
                                                result_limit_change_id, result_batch_id) = 0
                                   AND rejection_reason IS NULL AND withdrawal_reason IS NOT NULL
           END, false));
COMMENT ON COLUMN vr.approval_consumption.decision IS
  'APPROVED: a checker approved the proposal, which produced exactly one result. REJECTED: a checker refused it, with a reason, and nothing resulted. WITHDRAWN: its maker took it back, with a reason, and nothing resulted.';
COMMENT ON COLUMN vr.approval_consumption.withdrawn_by_login IS
  'The login through which the maker withdrew the proposal. Only on a withdrawal, which names no checker.';
COMMENT ON COLUMN vr.approval_consumption.withdrawn_by_person_id IS
  'Who withdrew the proposal: always its maker (approval_consumption_withdrawn_by_maker). Only on a withdrawal.';
COMMENT ON COLUMN vr.approval_consumption.withdrawal_reason IS 'Why the maker withdrew the proposal.';

-- ---------------------------------------------------------------------------------------------
-- The maker withdraws their proposal (purpose finance or operations: the purpose that proposes it)
-- ---------------------------------------------------------------------------------------------

-- The purpose whose command proposes an action of the envelope, and so withdraws it. An action it does not know
-- raises case_not_found.
CREATE FUNCTION vr.proposing_purpose(p_action text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  CASE p_action
    WHEN 'INVOICE_REVERSAL', 'PREFUND_CORRECTION', 'SETTLEMENT_DESTINATION', 'SETTLEMENT_BATCH' THEN RETURN 'finance';
    WHEN 'TENANT_RESUME', 'BOOK_UNFREEZE', 'PAYOUT_LIMITS' THEN RETURN 'operations';
  END CASE;
END $$;

-- The maker withdraws an undecided proposal of their tenant, naming its exact digest and a reason. The withdrawal
-- consumes the proposal: nothing it proposed takes effect, and nothing decides it afterwards.
CREATE FUNCTION vr.withdraw_proposal(p_purpose text, p_proposal_id uuid, p_payload_digest text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY[p_purpose]);
  p vr.approval_proposal; a vr.approval_consumption; v_purpose text; v_constraint text;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a withdrawal needs a reason of 3-500 characters';
  END IF;
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  v_purpose := vr.proposing_purpose(p.action);
  IF v_purpose <> c.purpose THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('a %s proposal is withdrawn with withdraw_%s_proposal', p.action, v_purpose);
  END IF;
  -- The tenant FOR KEY SHARE, then the proposal. The event below takes that share of the tenant for its outbox row
  -- in any case; taken first, it comes before the proposal, in the order approve_resume locks the tenant and the
  -- proposal (0013), so the two wait for each other instead of deadlocking. The share conflicts only with a lock
  -- of the tenant FOR UPDATE, which no other approval takes; the book, the invoice and the epoch that the other
  -- approvals lock first are not locked here. Every approval locks the proposal after those and consumes it under
  -- the consumption's primary key, so the second of two decisions finds the proposal decided.
  PERFORM 1 FROM vr.tenant WHERE tenant_id = c.tenant_id FOR KEY SHARE;
  PERFORM 1 FROM vr.approval_proposal WHERE proposal_id = p_proposal_id FOR UPDATE;

  IF EXISTS (SELECT 1 FROM vr.approval_consumption x WHERE x.proposal_id = p_proposal_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this proposal was already approved, rejected or withdrawn';
  END IF;
  IF c.person_id IS DISTINCT FROM p.maker_person_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'only its maker withdraws a proposal';
  END IF;
  IF p_payload_digest IS DISTINCT FROM p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the withdrawn digest does not match the proposal';
  END IF;

  BEGIN
    INSERT INTO vr.approval_consumption (proposal_id, tenant_id, decision, withdrawn_by_login, withdrawn_by_person_id,
                                         withdrawal_reason)
    VALUES (p_proposal_id, c.tenant_id, 'WITHDRAWN', session_user, c.person_id, p_reason)
    RETURNING * INTO a;
  EXCEPTION
    WHEN unique_violation THEN
      -- One decision per proposal: the table's primary key, reported as the refusal it backs.
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this proposal was already approved, rejected or withdrawn';
    WHEN foreign_key_violation THEN
      -- The withdrawer is the proposal's maker: the table's foreign key, reported as the refusal it backs.
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint = 'approval_consumption_withdrawn_by_maker' THEN
        RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'only its maker withdraws a proposal';
      END IF;
      RAISE;
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.withdrawn', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'decision', a.decision,
                            'withdrawn_at', a.consumed_at, 'withdrawal_reason', a.withdrawal_reason);
END $$;

-- Finance: a reversal, a correction, a destination or a batch that the caller proposed.
CREATE FUNCTION vr_api.withdraw_finance_proposal(p_proposal_id uuid, p_payload_digest text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN vr.withdraw_proposal('finance', p_proposal_id, p_payload_digest, p_reason);
END $$;

-- Operations: a resume, an unfreeze or a change of payout limits that the caller proposed.
CREATE FUNCTION vr_api.withdraw_operations_proposal(p_proposal_id uuid, p_payload_digest text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN vr.withdraw_proposal('operations', p_proposal_id, p_payload_digest, p_reason);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The rejections: a withdrawn proposal is decided too, and a rejection takes the tenant before the proposal
-- ---------------------------------------------------------------------------------------------

-- As in 0025, with the message for a decided proposal.
CREATE OR REPLACE FUNCTION vr_api.reject_settlement_batch(p_proposal_id uuid, p_payload_digest text, p_reason text) RETURNS jsonb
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
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this proposal was already approved, rejected or withdrawn';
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
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this proposal was already approved, rejected or withdrawn';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.rejected', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'decision', a.decision, 'rejected_at', a.consumed_at,
                            'rejection_reason', a.rejection_reason);
END $$;

-- As in 0026, with the message for a decided proposal and the tenant locked before the proposal (see above).
CREATE OR REPLACE FUNCTION vr_api.reject_proposal(p_proposal_id uuid, p_payload_digest text, p_reason text) RETURNS jsonb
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
  -- The tenant FOR KEY SHARE, then the proposal, as a withdrawal takes them (vr.withdraw_proposal, above). Before
  -- 0028 the proposal came first, and a rejection of a resume proposal deadlocked with its approval.
  PERFORM 1 FROM vr.tenant WHERE tenant_id = c.tenant_id FOR KEY SHARE;
  PERFORM 1 FROM vr.approval_proposal WHERE proposal_id = p_proposal_id FOR UPDATE;

  IF EXISTS (SELECT 1 FROM vr.approval_consumption x WHERE x.proposal_id = p_proposal_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this proposal was already approved, rejected or withdrawn';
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
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this proposal was already approved, rejected or withdrawn';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.rejected', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'decision', a.decision,
                            'rejected_at', a.consumed_at, 'rejection_reason', a.rejection_reason);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to exactly one purpose
-- group. The merchant-facing and service groups read the withdrawal's reason, as they read a rejection's (0025);
-- the columns that name who withdrew are identity columns and stay hidden from them (0012, 0020).
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr.proposing_purpose(text),
                           vr.withdraw_proposal(text, uuid, text, text),
                           vr_api.withdraw_finance_proposal(uuid, text, text),
                           vr_api.withdraw_operations_proposal(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.withdraw_finance_proposal(uuid, text, text) TO vr_rt_finance;
GRANT EXECUTE ON FUNCTION vr_api.withdraw_operations_proposal(uuid, text, text) TO vr_rt_operations;
GRANT SELECT (withdrawal_reason) ON vr.approval_consumption
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;

-- ---------------------------------------------------------------------------------------------
-- Events
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('approval.withdrawn', 'approval_proposal', 1);

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE v_actions text[];
BEGIN
  -- The seven actions of the envelope are the ones vr.proposing_purpose knows.
  SELECT array_agg(m[1] ORDER BY m[1]) INTO v_actions
    FROM pg_constraint k, regexp_matches(pg_get_constraintdef(k.oid), '''([A-Z_]+)''', 'g') AS m
   WHERE k.conrelid = 'vr.approval_proposal'::regclass AND k.conname = 'approval_proposal_action_check';
  IF v_actions IS DISTINCT FROM ARRAY['BOOK_UNFREEZE', 'INVOICE_REVERSAL', 'PAYOUT_LIMITS', 'PREFUND_CORRECTION',
                                      'SETTLEMENT_BATCH', 'SETTLEMENT_DESTINATION', 'TENANT_RESUME'] THEN
    RAISE EXCEPTION '0028: the actions of the envelope are not the seven a maker withdraws: %', v_actions;
  END IF;
  -- Each is withdrawn by the purpose group whose command proposes it.
  IF EXISTS (SELECT 1
               FROM (VALUES ('INVOICE_REVERSAL', 'propose_invoice_reversal'),
                            ('PREFUND_CORRECTION', 'propose_prefund_correction'),
                            ('SETTLEMENT_DESTINATION', 'propose_settlement_destination'),
                            ('SETTLEMENT_BATCH', 'propose_settlement_batch'),
                            ('TENANT_RESUME', 'propose_resume'),
                            ('BOOK_UNFREEZE', 'propose_unfreeze'),
                            ('PAYOUT_LIMITS', 'propose_payout_limits')) AS m (action, proposer)
              WHERE NOT EXISTS (
                SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace
                 WHERE n.nspname = 'vr_api' AND f.proname = m.proposer
                   AND has_function_privilege('vr_rt_' || vr.proposing_purpose(m.action), f.oid, 'EXECUTE')
                   AND has_function_privilege('vr_rt_' || vr.proposing_purpose(m.action),
                                              format('vr_api.withdraw_%s_proposal(uuid,text,text)',
                                                     vr.proposing_purpose(m.action))::regprocedure, 'EXECUTE'))) THEN
    RAISE EXCEPTION '0028: an action is not withdrawn by the purpose group that proposes it';
  END IF;
END $$;
