-- 0013 — Two-person resume and unfreeze. A paused tenant resumes, and a frozen funding perimeter
-- opens again, only when an operations person proposes it and a different person in finance
-- approves that exact proposal while what it describes still holds.
--
-- Source: system architecture §5 (pause/resume, authority epoch, recovery fences) and its retry
-- table ("recovery from backup: new epoch, disabled execution, external replay/reconciliation,
-- account-by-account release"); runbook RB05 ("If receipt completeness or provider history is
-- unavailable, remain paused"); the approval envelope of product/operations "Roles, approvals and
-- staffing" (person identity is not login identity; "Changing any sensitive target invalidates
-- approval"); financial specification §5 (X900 holds a disputed debit, X901 a deficit).
--
-- Before this migration a tenant resumed only through prov_resume_tenant, a provisioning test
-- fixture (0006, 0008), and nothing unfroze a perimeter.
--
--   * Resume. An operations person proposes to resume the caller's paused tenant. The proposal
--     records the tenant's control version and its exposure: the authority epoch, the pause
--     reason, and for each book its restriction, incidents, disputed debit (X900), deficit (X901),
--     committed but unresolved instructions and held principal. A different person, in finance,
--     approves the exact digest before expiry, once. The tenant resumes only if it is still paused
--     at that control version, no recovery is open, and its exposure is still the one proposed.
--     The approval takes the epoch row FOR SHARE first: a recovery declared at the same time
--     either waits for the resume and then pauses the tenant again, or is seen by it.
--   * A pause while paused changes no state, but it is a new control decision. pause_tenant now
--     moves the control version and adds the reason, so a resume proposed before it no longer
--     applies. A recovery or an epoch advance changes the exposure's epoch, with the same effect.
--   * Unfreeze. An operations person proposes to unfreeze a frozen servicing book of the tenant,
--     with the book's exposure, which also counts the book's earlier unfreezes. A different person
--     in finance approves it as above. The book opens only if it is still frozen with the same
--     exposure and no recovery is open.
--   * Two freezes are not lifted by an approval. A deficit (X901 above zero): the backing is short
--     until a loss allocation. A gap that a recovery found (RECOVERY_MISSING_IDENTITY,
--     RECOVERY_CONFLICT): it needs an approved reconstruction. P0 implements neither, so both
--     refuse at the proposal and again at the approval (VR423), and such a book stays frozen.
--   * Every lift is recorded in vr.control_change with the reason it lifted and the epoch, and the
--     consumed approval points to it. prov_resume_tenant is dropped.
--
-- Not here: an approval for pausing or freezing (one person stops at once), resuming every tenant
-- after a recovery in one decision (each tenant resumes on its own approval), and alerts. The
-- outbox records approval.proposed, tenant.paused, tenant.resumed and book.unfrozen; nothing
-- delivers them yet.

-- ---------------------------------------------------------------------------------------------
-- The record of lifted controls
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.control_change (
  change_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES vr.tenant,
  kind            text NOT NULL CHECK (kind IN ('TENANT_RESUMED', 'BOOK_UNFROZEN')),
  book_id         uuid,
  -- The tenant's control version after the resume.
  control_version bigint CHECK (control_version > 0),
  -- The pause reason or the restriction reason that the change lifted.
  lifted_reason   text NOT NULL,
  authority_epoch bigint NOT NULL CHECK (authority_epoch > 0),
  proposal_id     uuid NOT NULL UNIQUE,
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  CHECK (CASE kind
    WHEN 'TENANT_RESUMED' THEN book_id IS NULL AND control_version IS NOT NULL
    ELSE book_id IS NOT NULL AND control_version IS NULL
  END)
);
CREATE INDEX control_change_book ON vr.control_change (book_id) WHERE book_id IS NOT NULL;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.control_change FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.control_change FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The calling tenant reads its own control changes; only the approvals below write them.
ALTER TABLE vr.control_change ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.control_change FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));

-- A frozen perimeter may open again.
INSERT INTO vr.state_transition VALUES ('book_restriction', 'FROZEN', 'OPEN');

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by five actions. A resume names no book and no asset; both
-- control actions carry an exposure, and a resume also the control version.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE')),
  DROP CONSTRAINT approval_proposal_shape,
  ALTER COLUMN book_id DROP NOT NULL,
  ALTER COLUMN asset_id DROP NOT NULL,
  ADD COLUMN control_version bigint CHECK (control_version > 0),
  ADD COLUMN exposure jsonb CHECK (jsonb_typeof(exposure) = 'object'),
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
    ELSE false
  END);

-- A consumed approval produced a journal, a destination version or a control change.
ALTER TABLE vr.approval_consumption
  ADD COLUMN result_control_change_id uuid UNIQUE REFERENCES vr.control_change,
  DROP CONSTRAINT approval_consumption_result,
  ADD CONSTRAINT approval_consumption_result
    CHECK (num_nonnulls(result_journal_id, result_destination_id, result_control_change_id) = 1);

-- ---------------------------------------------------------------------------------------------
-- Exposure: what lifting a control lets execution meet again. Every list is ordered, so two
-- snapshots of the same state are equal as jsonb and give the same digest. Both run inside the
-- commands below and see the calling tenant only (row-level security).
-- ---------------------------------------------------------------------------------------------

-- One book: its restriction, every incident recorded in it, the disputed debit and the deficit,
-- the instructions committed for dispatch whose outcome is not known yet, the principal still held
-- for instructions not dispatched, how often it was unfrozen before, and the authority epoch.
CREATE FUNCTION vr.book_exposure(p_book uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'authority_epoch', (SELECT e.current_epoch FROM vr.authority_epoch e)::text,
    'book_id', b.book_id, 'asset_id', b.asset_id,
    'restriction_state', b.restriction_state, 'restriction_reason', b.restriction_reason,
    'incidents', (SELECT coalesce(jsonb_agg(jsonb_build_object('incident_id', f.incident_id, 'kind', f.kind,
                                                               'order_id', f.order_id, 'amount', f.amount::text)
                                            ORDER BY f.created_at, f.incident_id), '[]'::jsonb)
                    FROM vr.financial_incident f WHERE f.book_id = b.book_id),
    'disputed', coalesce(vr.balance_of(b.book_id, 'X900'), 0)::text,
    'deficit', coalesce(vr.balance_of(b.book_id, 'X901'), 0)::text,
    'committed_unresolved', (SELECT coalesce(jsonb_agg(jsonb_build_object('instruction_id', i.instruction_id,
                                                                          'order_id', i.order_id, 'state', i.state,
                                                                          'amount', i.amount::text)
                                                       ORDER BY i.created_at, i.instruction_id), '[]'::jsonb)
                               FROM vr.execution_instruction i
                              WHERE i.book_id = b.book_id AND i.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')),
    'held_principal', (SELECT coalesce(sum(r.principal_amount), 0)::text FROM vr.reservation r
                        WHERE r.book_id = b.book_id AND r.principal_state = 'HELD'),
    'unfrozen_before', (SELECT count(*) FROM vr.control_change x WHERE x.book_id = b.book_id))
  FROM vr.book b WHERE b.book_id = p_book
$$;

-- One tenant: its control state and the exposure of each of its books.
CREATE FUNCTION vr.tenant_exposure(p_tenant uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'authority_epoch', (SELECT e.current_epoch FROM vr.authority_epoch e)::text,
    'tenant_id', t.tenant_id, 'execution_state', t.execution_state, 'paused_reason', t.paused_reason,
    'control_version', t.control_version::text,
    'books', (SELECT coalesce(jsonb_agg(vr.book_exposure(b.book_id) - 'authority_epoch' ORDER BY b.book_id), '[]'::jsonb)
                FROM vr.book b WHERE b.tenant_id = t.tenant_id))
  FROM vr.tenant t WHERE t.tenant_id = p_tenant
$$;

-- A frozen book that two people may unfreeze. A deficit and a gap found by a recovery are not
-- lifted by an approval.
CREATE FUNCTION vr.require_unfreezable(p_book vr.book) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_deficit numeric := coalesce(vr.balance_of(p_book.book_id, 'X901'), 0); v_gap text;
BEGIN
  IF p_book.restriction_state <> 'FROZEN' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the funding perimeter is not frozen';
  END IF;
  IF v_deficit > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'the funding perimeter has a deficit of %s; it stays frozen until a loss allocation, which P0 does not implement',
      v_deficit);
  END IF;
  SELECT string_agg(DISTINCT f.kind, ', ' ORDER BY f.kind) INTO v_gap FROM vr.financial_incident f
   WHERE f.book_id = p_book.book_id AND f.kind IN ('RECOVERY_MISSING_IDENTITY', 'RECOVERY_CONFLICT');
  IF v_gap IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a recovery found a gap in this funding perimeter (%s); it stays frozen until an approved reconstruction, '
      'which P0 does not implement', v_gap);
  END IF;
END $$;

-- Canonical digest of the exact control change, as vr.reversal_digest is for an invoice reversal.
CREATE FUNCTION vr.control_approval_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'asset_id', p.asset_id, 'control_version', p.control_version::text, 'exposure', p.exposure,
    'evidence_ref', p.evidence_ref, 'reason', p.reason, 'maker_person_id', p.maker_person_id,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- ---------------------------------------------------------------------------------------------
-- Pause (operations), as in 0006. A pause while paused moves the control version and adds its
-- reason; it still reports changed = false, because the execution state did not change.
-- CREATE OR REPLACE keeps the grants of the function it replaces.
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr_api.pause_tenant(p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  t vr.tenant; v_committed jsonb; v_held numeric; v_changed boolean;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a pause needs a reason';
  END IF;
  SELECT * INTO STRICT t FROM vr.tenant WHERE tenant_id = c.tenant_id FOR UPDATE;
  v_changed := t.execution_state = 'ACTIVE';
  UPDATE vr.tenant SET execution_state = 'PAUSED',
         paused_reason = CASE WHEN v_changed THEN p_reason ELSE coalesce(paused_reason || '; ', '') || p_reason END,
         control_version = control_version + 1, updated_at = now()
   WHERE tenant_id = t.tenant_id RETURNING * INTO t;
  PERFORM vr.emit(c.tenant_id, 'tenant.paused', 'tenant', c.tenant_id,
                  jsonb_build_object('tenant_id', c.tenant_id, 'control_version', t.control_version,
                                     'reason', p_reason, 'already_paused', NOT v_changed));
  SELECT coalesce(jsonb_agg(jsonb_build_object('instruction_id', i.instruction_id, 'order_id', i.order_id,
                                               'state', i.state, 'amount', i.amount::text)
                            ORDER BY i.created_at), '[]'::jsonb)
    INTO v_committed
    FROM vr.execution_instruction i
   WHERE i.tenant_id = c.tenant_id AND i.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN');
  SELECT coalesce(sum(r.principal_amount), 0) INTO v_held
    FROM vr.reservation r WHERE r.tenant_id = c.tenant_id AND r.principal_state = 'HELD';
  RETURN jsonb_build_object('tenant_id', t.tenant_id, 'execution_state', t.execution_state,
                            'control_version', t.control_version, 'changed', v_changed,
                            'committed_unresolved', v_committed, 'held_principal', v_held::text);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Resume: an operations maker, a finance checker
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr_api.prov_resume_tenant(uuid);

-- Maker: propose to resume the caller's paused tenant, as it is now.
CREATE FUNCTION vr_api.propose_resume(p_reason text, p_evidence_ref text, p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  t vr.tenant; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  t := vr.lock_tenant(c.tenant_id);
  IF t.execution_state <> 'PAUSED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the tenant is not paused';
  END IF;
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.action := 'TENANT_RESUME';
  p.control_version := t.control_version;
  p.exposure := vr.tenant_exposure(c.tenant_id);
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.control_approval_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a resume needs a reason of 3-500 characters and an evidence reference of 3-300 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action,
                                     'control_version', p.control_version));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'control_version', p.control_version, 'exposure', p.exposure);
END $$;

-- Checker: a different person approves the exact digest before expiry, once. The tenant resumes
-- only if it is still paused at the proposal's control version, no recovery is open, and its
-- exposure is the one proposed.
CREATE FUNCTION vr_api.approve_resume(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; t vr.tenant; v_epoch bigint; v_lifted text; x vr.control_change;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'TENANT_RESUME' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a tenant resume', p.action);
  END IF;
  -- The epoch first: a recovery declared now either waits for this resume or is seen by it.
  v_epoch := vr.lock_epoch();
  SELECT * INTO STRICT t FROM vr.tenant WHERE tenant_id = c.tenant_id FOR UPDATE;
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.control_approval_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  IF t.execution_state <> 'PAUSED' OR t.control_version <> p.control_version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the tenant''s control state changed after the proposal; propose again';
  END IF;
  IF EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'a recovery is open: no tenant resumes before its dispatch-receipt inventory is complete';
  END IF;
  IF vr.tenant_exposure(c.tenant_id) IS DISTINCT FROM p.exposure THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the tenant''s exposure changed after the proposal; propose again';
  END IF;

  v_lifted := coalesce(t.paused_reason, 'paused');
  UPDATE vr.tenant SET execution_state = 'ACTIVE', paused_reason = NULL, control_version = control_version + 1,
         updated_at = now()
   WHERE tenant_id = t.tenant_id RETURNING * INTO t;
  INSERT INTO vr.control_change (tenant_id, kind, control_version, lifted_reason, authority_epoch, proposal_id)
  VALUES (c.tenant_id, 'TENANT_RESUMED', t.control_version, v_lifted, v_epoch, p.proposal_id)
  RETURNING * INTO x;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_control_change_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, x.change_id);
  PERFORM vr.emit(c.tenant_id, 'tenant.resumed', 'tenant', c.tenant_id,
                  jsonb_build_object('tenant_id', c.tenant_id, 'control_version', t.control_version,
                                     'proposal_id', p.proposal_id, 'change_id', x.change_id));
  RETURN jsonb_build_object('tenant_id', t.tenant_id, 'execution_state', t.execution_state,
                            'control_version', t.control_version, 'change_id', x.change_id);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Unfreeze: an operations maker, a finance checker
-- ---------------------------------------------------------------------------------------------

-- Maker: propose to unfreeze a frozen servicing book of the caller's tenant, as it is now.
CREATE FUNCTION vr_api.propose_unfreeze(p_book_id uuid, p_reason text, p_evidence_ref text, p_ttl_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_book vr.book; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  PERFORM vr.require_unfreezable(v_book);
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_book.book_id;
  p.action := 'BOOK_UNFREEZE';
  p.asset_id := v_book.asset_id;
  p.exposure := vr.book_exposure(v_book.book_id);
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.control_approval_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'an unfreeze needs a reason of 3-500 characters and an evidence reference of 3-300 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'exposure', p.exposure);
END $$;

-- Checker: a different person approves the exact digest before expiry, once. The book opens only
-- if it may still be unfrozen, no recovery is open, and its exposure is the one proposed.
CREATE FUNCTION vr_api.approve_unfreeze(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_book vr.book; v_epoch bigint; x vr.control_change;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'BOOK_UNFREEZE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not an unfreeze', p.action);
  END IF;
  -- The epoch first, as for a resume.
  v_epoch := vr.lock_epoch();
  v_book := vr.lock_servicing_book(c.tenant_id, p.book_id);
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.control_approval_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  PERFORM vr.require_unfreezable(v_book);
  IF EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'a recovery is open: no perimeter is unfrozen before its dispatch-receipt inventory is complete';
  END IF;
  IF vr.book_exposure(v_book.book_id) IS DISTINCT FROM p.exposure THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the funding perimeter''s exposure changed after the proposal; propose again';
  END IF;

  UPDATE vr.book SET restriction_state = 'OPEN', restriction_reason = NULL, updated_at = now()
   WHERE book_id = v_book.book_id;
  INSERT INTO vr.control_change (tenant_id, kind, book_id, lifted_reason, authority_epoch, proposal_id)
  VALUES (c.tenant_id, 'BOOK_UNFROZEN', v_book.book_id, coalesce(v_book.restriction_reason, 'restricted'), v_epoch,
          p.proposal_id)
  RETURNING * INTO x;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_control_change_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, x.change_id);
  PERFORM vr.emit(c.tenant_id, 'book.unfrozen', 'book', v_book.book_id,
                  jsonb_build_object('book_id', v_book.book_id, 'lifted_reason', x.lifted_reason,
                                     'proposal_id', p.proposal_id, 'change_id', x.change_id));
  RETURN jsonb_build_object('book_id', v_book.book_id, 'restriction_state', 'OPEN', 'change_id', x.change_id);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each command belongs to exactly
-- one purpose group. The merchant-facing group reads columns, not tables, of the approval
-- envelope (0012), so it is granted the new columns, none of which names a login or a person.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.control_change FROM PUBLIC;
GRANT SELECT ON vr.control_change TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                     vr_rt_operations, vr_rt_finance;
GRANT SELECT (control_version, exposure) ON vr.approval_proposal TO vr_rt_api;
GRANT SELECT (result_control_change_id) ON vr.approval_consumption TO vr_rt_api;
REVOKE EXECUTE ON FUNCTION vr.book_exposure(uuid),
                           vr.tenant_exposure(uuid),
                           vr.require_unfreezable(vr.book),
                           vr.control_approval_digest(vr.approval_proposal),
                           vr_api.propose_resume(text, text, integer),
                           vr_api.approve_resume(uuid, text),
                           vr_api.propose_unfreeze(uuid, text, text, integer),
                           vr_api.approve_unfreeze(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.propose_resume(text, text, integer),
                          vr_api.propose_unfreeze(uuid, text, text, integer)
  TO vr_rt_operations;
GRANT EXECUTE ON FUNCTION vr_api.approve_resume(uuid, text),
                          vr_api.approve_unfreeze(uuid, text)
  TO vr_rt_finance;
