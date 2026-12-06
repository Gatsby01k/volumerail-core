-- 0018 — Payout limit changes. A servicing book's payout limits rise only when an operations person
-- proposes the exact new limits and a different person in finance approves that proposal while the
-- book's limits are still the ones it changes; one operations person lowers them at once. Every
-- change is recorded, and a book's limits are always those of its latest recorded change.
--
-- Source: the approval envelope, its "Mandatory independent approval" for a "risk-limit increase",
-- "Changing any sensitive target invalidates approval" and "Checkers see exact destination, amount,
-- reason and exposure, not a vague 'approve action' screen"; the roles, "cannot approve their own
-- high-impact proposal", "two logins belonging to the same person do not constitute independent
-- approval" and "Authorization rechecks current restrictions at consumption, not only when a
-- proposal was created"; the threat model, payout API key compromise, its verification, "stolen
-- narrow key cannot cross tenant or raise limit".
--
-- Before this migration a book's payout limits, the review thresholds (0016) and the velocity caps
-- (0017), were fixed when provisioning created the book, and the book's guard refused any change. A
-- merchant whose payouts outgrew its caps had every further payout reviewed, and a book whose caps
-- proved too loose kept them.
--
--   * The payout limits of a servicing book are its two review thresholds, its two velocity caps and
--     the caps' window. A change names all five. It raises a limit if it raises a threshold or a cap
--     or shortens the window: each lets more payouts go out on the merchant API's authority alone. A
--     change that raises none lowers the limits.
--   * Raising (propose_payout_limits, approve_payout_limits). An operations person proposes the exact
--     new limits of a servicing book of the caller's tenant, with a reason and an evidence reference.
--     The proposal records the book's limits version and its limits before and after, and the result
--     names the limits it raises. A different person, in finance, approves the exact digest before
--     expiry, once. The limits change only if the book is still at the proposal's version. A change
--     that raises a limit also needs the tenant active and the perimeter open, when it is proposed
--     and again when it is approved.
--   * Lowering (lower_payout_limits). One operations person lowers a book's limits at once, as one
--     person pauses a tenant, also while the tenant is paused or the perimeter frozen. The command
--     refuses a change that raises any limit (VR412).
--   * Every change is recorded in vr.payout_limit_change: the book's new limits version, the limits
--     before and after, the limits it raised, the reason, the login and the person that applied it,
--     and for an approval the proposal and its maker. The table refuses, whoever writes it, a raise
--     without a proposal and a change applied by the person who proposed it; the commands report
--     them as the refusals they back.
--   * The book's guard now lets the five limits and their version change, and a second trigger
--     refuses any change of them that is not the book's next recorded change: whoever writes the
--     book, its limits are those of its latest recorded change, or those it was created with.
--   * A change moves the book's limits version, so a proposal made before it no longer applies, after
--     a raise or a lowering alike.
--   * A change applies to the payouts accepted after it. A payout accepted before keeps its review or
--     its lack of one; what counts against the caps is counted as before, over the new window and
--     against the new caps.
--
-- What already held, unchanged: accept_payout reads the limits under the book lock (0017), which
-- every change takes too, so a payout sees a book's limits from before a change or from after it,
-- never a mix. A merchant API login can call none of these commands and write no table: a stolen key
-- can neither propose nor approve a raise.
--
-- Not here: the roles' "risk officer" as a purpose of its own (operations proposes and finance
-- approves, as for a resume); a merchant's request for a raise, which reaches operations outside the
-- kernel; a raise that ends by itself; the cooling period of a settlement destination change (0015),
-- which stays fixed when the book is created. The outbox records approval.proposed and
-- book.payout_limits_changed; nothing delivers them yet.

-- ---------------------------------------------------------------------------------------------
-- The book's payout limits and their version
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.book
  ADD COLUMN payout_limits_version integer NOT NULL DEFAULT 0
    CONSTRAINT book_payout_limits_version CHECK (payout_limits_version >= 0);
COMMENT ON COLUMN vr.book.payout_limits_version IS
  'How many recorded changes (vr.payout_limit_change) the book''s payout limits have had: 0 while they are the ones it was created with.';
COMMENT ON COLUMN vr.book.payout_review_from IS
  'A payout of at least this amount needs a checker, whoever it pays. Set when the book is created; changes only as a recorded change of the book''s payout limits.';
COMMENT ON COLUMN vr.book.new_beneficiary_review_from IS
  'A payout of at least this amount to a beneficiary no checker has approved needs a checker. Set when the book is created; changes only as a recorded change of the book''s payout limits.';
COMMENT ON COLUMN vr.book.payout_velocity_amount IS
  'Payouts that need no checker take at most this much principal within the window. Set when the book is created; changes only as a recorded change of the book''s payout limits.';
COMMENT ON COLUMN vr.book.payout_velocity_count IS
  'At most this many payouts within the window need no checker. Set when the book is created; changes only as a recorded change of the book''s payout limits.';
COMMENT ON COLUMN vr.book.payout_velocity_seconds IS
  'The length of the window of the payout velocity caps, in seconds. Set when the book is created; changes only as a recorded change of the book''s payout limits.';

-- A book's payout limits as a change records them: amounts as canonical strings of minor units.
CREATE FUNCTION vr.payout_limits(b vr.book) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'payout_review_from', b.payout_review_from::text,
    'new_beneficiary_review_from', b.new_beneficiary_review_from::text,
    'payout_velocity_amount', b.payout_velocity_amount::text,
    'payout_velocity_count', b.payout_velocity_count,
    'payout_velocity_seconds', b.payout_velocity_seconds)
$$;

-- The limits that a change from p_before to p_after raises, in a fixed order. A higher threshold, a
-- higher cap and a shorter window each let more payouts go out on the merchant API's authority alone.
CREATE FUNCTION vr.payout_limits_raised(p_before jsonb, p_after jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN (p_after->>'payout_review_from')::numeric > (p_before->>'payout_review_from')::numeric
         THEN 'payout_review_from' END,
    CASE WHEN (p_after->>'new_beneficiary_review_from')::numeric > (p_before->>'new_beneficiary_review_from')::numeric
         THEN 'new_beneficiary_review_from' END,
    CASE WHEN (p_after->>'payout_velocity_amount')::numeric > (p_before->>'payout_velocity_amount')::numeric
         THEN 'payout_velocity_amount' END,
    CASE WHEN (p_after->>'payout_velocity_count')::integer > (p_before->>'payout_velocity_count')::integer
         THEN 'payout_velocity_count' END,
    CASE WHEN (p_after->>'payout_velocity_seconds')::integer < (p_before->>'payout_velocity_seconds')::integer
         THEN 'payout_velocity_seconds' END], NULL)
$$;

-- New payout limits as a command names them, checked as provisioning checks them (0016, 0017).
CREATE FUNCTION vr.payout_limits_input(p_payout_review_from text, p_new_beneficiary_review_from text,
                                       p_payout_velocity_amount text, p_payout_velocity_count integer,
                                       p_payout_velocity_seconds integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_payout_review_from IS NULL OR p_payout_review_from !~ '^[1-9][0-9]{0,37}$'
     OR p_new_beneficiary_review_from IS NULL OR p_new_beneficiary_review_from !~ '^[1-9][0-9]{0,37}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'payout review thresholds must be positive amounts of integer minor units';
  END IF;
  IF p_new_beneficiary_review_from::numeric > p_payout_review_from::numeric THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a payout to a new beneficiary cannot need a checker only from a higher amount than every payout';
  END IF;
  IF p_payout_velocity_amount IS NULL OR p_payout_velocity_amount !~ '^(0|[1-9][0-9]{0,37})$'
     OR p_payout_velocity_count IS NULL OR p_payout_velocity_count < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'payout velocity caps must be an amount of integer minor units and a number of payouts, 0 or more';
  END IF;
  IF p_payout_velocity_seconds IS NULL OR p_payout_velocity_seconds NOT BETWEEN 1 AND 2592000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'the window of the payout velocity caps must be 1 second to 30 days';
  END IF;
  RETURN jsonb_build_object(
    'payout_review_from', p_payout_review_from, 'new_beneficiary_review_from', p_new_beneficiary_review_from,
    'payout_velocity_amount', p_payout_velocity_amount, 'payout_velocity_count', p_payout_velocity_count,
    'payout_velocity_seconds', p_payout_velocity_seconds);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by six actions. A change of payout limits names the book's
-- limits version and its limits before and after.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE',
                                                                  'PAYOUT_LIMITS')),
  DROP CONSTRAINT approval_proposal_shape,
  ADD COLUMN limits_version integer CHECK (limits_version >= 0),
  ADD COLUMN limits_before jsonb CHECK (jsonb_typeof(limits_before) = 'object'),
  ADD COLUMN limits_after jsonb CHECK (jsonb_typeof(limits_after) = 'object'),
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
    WHEN 'PAYOUT_LIMITS' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NULL AND target_journal_id IS NULL AND amount IS NULL AND corrected_amount IS NULL
         AND evidence_observation_id IS NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    ELSE false
  END),
  ADD CONSTRAINT approval_proposal_limits CHECK (CASE WHEN action = 'PAYOUT_LIMITS'
    THEN num_nonnulls(limits_version, limits_before, limits_after) = 3 AND limits_before <> limits_after
    ELSE num_nonnulls(limits_version, limits_before, limits_after) = 0
  END);

-- Canonical digest of the exact change of limits, as vr.control_approval_digest is for a control
-- change (0013).
CREATE FUNCTION vr.limits_approval_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'asset_id', p.asset_id, 'limits_version', p.limits_version::text, 'limits_before', p.limits_before,
    'limits_after', p.limits_after, 'reason', p.reason, 'evidence_ref', p.evidence_ref,
    'maker_person_id', p.maker_person_id,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- ---------------------------------------------------------------------------------------------
-- The record of changes
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.payout_limit_change (
  change_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  book_id         uuid NOT NULL,
  -- The book's limits version after the change: 1 for its first change.
  limits_version  integer NOT NULL CHECK (limits_version > 0),
  limits_before   jsonb NOT NULL CHECK (jsonb_typeof(limits_before) = 'object'),
  limits_after    jsonb NOT NULL CHECK (jsonb_typeof(limits_after) = 'object'),
  raised          text[] NOT NULL GENERATED ALWAYS AS (vr.payout_limits_raised(limits_before, limits_after)) STORED,
  reason          text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  -- The approved proposal and the person who made it; both NULL when one person lowered the limits.
  proposal_id     uuid UNIQUE,
  maker_person_id uuid REFERENCES vr.person,
  -- Who applied the change: the checker of the proposal, or the person who lowered the limits.
  actor_login     name NOT NULL,
  actor_person_id uuid NOT NULL REFERENCES vr.person,
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (book_id, limits_version),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  CONSTRAINT payout_limit_change_changes CHECK (limits_after <> limits_before),
  CONSTRAINT payout_limit_change_proposal CHECK (num_nonnulls(proposal_id, maker_person_id) IN (0, 2)),
  CONSTRAINT payout_limit_change_raise_approved CHECK (raised = '{}' OR proposal_id IS NOT NULL),
  CONSTRAINT payout_limit_change_independent CHECK (actor_person_id <> maker_person_id)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.payout_limit_change FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.payout_limit_change FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The calling tenant reads its own changes; only the commands below write them.
ALTER TABLE vr.payout_limit_change ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.payout_limit_change FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));

-- A consumed approval produced a journal, a destination version, a control change or a change of
-- payout limits.
ALTER TABLE vr.approval_consumption
  ADD COLUMN result_limit_change_id uuid UNIQUE REFERENCES vr.payout_limit_change,
  DROP CONSTRAINT approval_consumption_result,
  ADD CONSTRAINT approval_consumption_result
    CHECK (num_nonnulls(result_journal_id, result_destination_id, result_control_change_id, result_limit_change_id) = 1);

-- ---------------------------------------------------------------------------------------------
-- The book's limits change only as its next recorded change
-- ---------------------------------------------------------------------------------------------

DROP TRIGGER guard ON vr.book;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.book FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('book_restriction:restriction_state', 'restriction_reason', 'updated_at',
                                   'payout_review_from', 'new_beneficiary_review_from', 'payout_velocity_amount',
                                   'payout_velocity_count', 'payout_velocity_seconds', 'payout_limits_version');

-- Whoever writes the book, its limits and their version change only together, to the limits that
-- the change recorded for the next version names.
CREATE FUNCTION vr.require_recorded_payout_limits() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (vr.payout_limits(NEW), NEW.payout_limits_version) IS DISTINCT FROM (vr.payout_limits(OLD), OLD.payout_limits_version)
     AND NOT EXISTS (SELECT 1 FROM vr.payout_limit_change x
                      WHERE x.book_id = NEW.book_id AND x.limits_version = OLD.payout_limits_version + 1
                        AND NEW.payout_limits_version = x.limits_version
                        AND x.limits_before = vr.payout_limits(OLD) AND x.limits_after = vr.payout_limits(NEW)) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = 'the payout limits of a book change only as its next recorded change (vr.payout_limit_change)';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payout_limits_recorded BEFORE UPDATE ON vr.book FOR EACH ROW
  EXECUTE FUNCTION vr.require_recorded_payout_limits();

-- Record the next change of a book's payout limits and apply it. The caller holds the book's lock.
CREATE FUNCTION vr.change_payout_limits(b vr.book, p_after jsonb, p_reason text, p_proposal_id uuid,
                                        p_maker_person_id uuid, c vr.login_binding) RETURNS vr.payout_limit_change
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.payout_limit_change; v_constraint text;
BEGIN
  BEGIN
    INSERT INTO vr.payout_limit_change (tenant_id, book_id, limits_version, limits_before, limits_after, reason,
                                        proposal_id, maker_person_id, actor_login, actor_person_id)
    VALUES (b.tenant_id, b.book_id, b.payout_limits_version + 1, vr.payout_limits(b), p_after, p_reason,
            p_proposal_id, p_maker_person_id, session_user, c.person_id)
    RETURNING * INTO x;
  EXCEPTION WHEN check_violation THEN
    -- The table's own constraints, reported as the refusals they back.
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'payout_limit_change_independent' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
    ELSIF v_constraint = 'payout_limit_change_raise_approved' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
        'this change raises %s; a raise needs a second person (propose_payout_limits)',
        array_to_string(vr.payout_limits_raised(vr.payout_limits(b), p_after), ', '));
    END IF;
    RAISE;
  END;
  UPDATE vr.book SET payout_review_from = (p_after->>'payout_review_from')::numeric,
         new_beneficiary_review_from = (p_after->>'new_beneficiary_review_from')::numeric,
         payout_velocity_amount = (p_after->>'payout_velocity_amount')::numeric,
         payout_velocity_count = (p_after->>'payout_velocity_count')::integer,
         payout_velocity_seconds = (p_after->>'payout_velocity_seconds')::integer,
         payout_limits_version = x.limits_version, updated_at = now()
   WHERE book_id = b.book_id;
  PERFORM vr.emit(b.tenant_id, 'book.payout_limits_changed', 'book', b.book_id,
                  jsonb_build_object('book_id', b.book_id, 'change_id', x.change_id, 'limits_version', x.limits_version,
                                     'limits_before', x.limits_before, 'limits_after', x.limits_after,
                                     'raised', to_jsonb(x.raised), 'proposal_id', x.proposal_id));
  RETURN x;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Raising: an operations maker, a finance checker
-- ---------------------------------------------------------------------------------------------

-- Maker: propose the exact new payout limits of a servicing book of the caller's tenant, as the
-- book is now.
CREATE FUNCTION vr_api.propose_payout_limits(p_book_id uuid, p_payout_review_from text,
                                             p_new_beneficiary_review_from text, p_payout_velocity_amount text,
                                             p_payout_velocity_count integer, p_payout_velocity_seconds integer,
                                             p_reason text, p_evidence_ref text, p_ttl_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_after jsonb := vr.payout_limits_input(p_payout_review_from, p_new_beneficiary_review_from,
                                          p_payout_velocity_amount, p_payout_velocity_count, p_payout_velocity_seconds);
  v_tenant vr.tenant; v_book vr.book; v_raised text[]; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  IF v_after = vr.payout_limits(v_book) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book''s payout limits are already these';
  END IF;
  v_raised := vr.payout_limits_raised(vr.payout_limits(v_book), v_after);
  IF cardinality(v_raised) > 0 THEN
    PERFORM vr.require_execution_open(v_tenant, v_book);
  END IF;
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_book.book_id;
  p.action := 'PAYOUT_LIMITS';
  p.asset_id := v_book.asset_id;
  p.limits_version := v_book.payout_limits_version;
  p.limits_before := vr.payout_limits(v_book);
  p.limits_after := v_after;
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.limits_approval_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a change of payout limits needs a reason of 3-500 characters and an evidence reference of 3-300 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id,
                                     'limits_version', p.limits_version, 'raised', to_jsonb(v_raised)));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'limits_version', p.limits_version,
                            'limits_before', p.limits_before, 'limits_after', p.limits_after,
                            'raised', to_jsonb(v_raised));
END $$;

-- Checker: a different person approves the exact digest before expiry, once. The limits change only
-- if the book is still at the proposal's limits version, and a raise only while the tenant is active
-- and the perimeter open.
CREATE FUNCTION vr_api.approve_payout_limits(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_tenant vr.tenant; v_book vr.book; x vr.payout_limit_change;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'PAYOUT_LIMITS' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a change of payout limits', p.action);
  END IF;
  v_tenant := vr.lock_tenant(c.tenant_id);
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.limits_approval_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  IF v_book.payout_limits_version <> p.limits_version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book''s payout limits changed after the proposal; propose again';
  END IF;
  IF cardinality(vr.payout_limits_raised(p.limits_before, p.limits_after)) > 0 THEN
    PERFORM vr.require_execution_open(v_tenant, v_book);
  END IF;

  x := vr.change_payout_limits(v_book, p.limits_after, p.reason, p.proposal_id, p.maker_person_id, c);
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_limit_change_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, x.change_id);
  RETURN jsonb_build_object('book_id', x.book_id, 'change_id', x.change_id, 'limits_version', x.limits_version,
                            'limits', x.limits_after, 'raised', to_jsonb(x.raised));
END $$;

-- ---------------------------------------------------------------------------------------------
-- Lowering: one operations person, at once
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.lower_payout_limits(p_book_id uuid, p_payout_review_from text,
                                           p_new_beneficiary_review_from text, p_payout_velocity_amount text,
                                           p_payout_velocity_count integer, p_payout_velocity_seconds integer,
                                           p_reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_after jsonb := vr.payout_limits_input(p_payout_review_from, p_new_beneficiary_review_from,
                                          p_payout_velocity_amount, p_payout_velocity_count, p_payout_velocity_seconds);
  v_book vr.book; v_raised text[]; x vr.payout_limit_change;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a change of payout limits needs a reason of 3-500 characters';
  END IF;
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  IF v_after = vr.payout_limits(v_book) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book''s payout limits are already these';
  END IF;
  v_raised := vr.payout_limits_raised(vr.payout_limits(v_book), v_after);
  IF cardinality(v_raised) > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'this change raises %s; a raise needs a second person (propose_payout_limits)', array_to_string(v_raised, ', '));
  END IF;
  x := vr.change_payout_limits(v_book, v_after, p_reason, NULL, NULL, c);
  RETURN jsonb_build_object('book_id', x.book_id, 'change_id', x.change_id, 'limits_version', x.limits_version,
                            'limits', x.limits_after, 'raised', to_jsonb(x.raised));
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to exactly
-- one purpose group. As in 0012, the merchant-facing group reads the record of changes without the
-- logins and persons in it, and the new columns of the approval envelope, none of which names one.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.payout_limit_change FROM PUBLIC;
GRANT SELECT ON vr.payout_limit_change TO vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations,
                                          vr_rt_finance;
GRANT SELECT (change_id, tenant_id, book_id, limits_version, limits_before, limits_after, raised, reason, proposal_id,
              recorded_at) ON vr.payout_limit_change TO vr_rt_api;
GRANT SELECT (limits_version, limits_before, limits_after) ON vr.approval_proposal TO vr_rt_api;
GRANT SELECT (result_limit_change_id) ON vr.approval_consumption TO vr_rt_api;
REVOKE EXECUTE ON FUNCTION vr.payout_limits(vr.book),
                           vr.payout_limits_raised(jsonb, jsonb),
                           vr.payout_limits_input(text, text, text, integer, integer),
                           vr.limits_approval_digest(vr.approval_proposal),
                           vr.require_recorded_payout_limits(),
                           vr.change_payout_limits(vr.book, jsonb, text, uuid, uuid, vr.login_binding),
                           vr_api.propose_payout_limits(uuid, text, text, text, integer, integer, text, text, integer),
                           vr_api.approve_payout_limits(uuid, text),
                           vr_api.lower_payout_limits(uuid, text, text, text, integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.propose_payout_limits(uuid, text, text, text, integer, integer, text, text, integer),
                          vr_api.lower_payout_limits(uuid, text, text, text, integer, integer, text)
  TO vr_rt_operations;
GRANT EXECUTE ON FUNCTION vr_api.approve_payout_limits(uuid, text) TO vr_rt_finance;
