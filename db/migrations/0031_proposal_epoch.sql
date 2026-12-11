-- 0031 — After a recovery nothing proposed before it takes effect, and the two people who resume a tenant see what
-- the restored backup turns on again. The other proposals of the approval envelope name the authority epoch, as a
-- settlement batch does since 0030, and the exposure of a resume or an unfreeze also names the settlement destination,
-- the payout limits and the approved batches.
--
-- Source: the failure table's recovery from a backup, "New epoch, disabled execution, external replay/reconciliation,
-- account-by-account release"; the runbook of a restore (RB05), "Obtain finance/security check and per-account resume";
-- the roles, "Authorization rechecks current restrictions at consumption, not only when a proposal was created"; the
-- approval envelope, "Checkers see exact destination, amount, reason and exposure, not a vague 'approve action'
-- screen" and "Changing any sensitive target invalidates approval".
--
-- A restore loses every stop recorded since the backup. Before this migration a correction, an invoice reversal, a
-- settlement destination or a change of payout limits that had been rejected or withdrawn since then was undecided
-- again, and a second person could approve it. A destination revoked since then was in force again and limits lowered
-- since then were back at their old values, and nothing in what two people approved to resume the tenant said so.
--
--   * The proposal of a correction, an invoice reversal, a settlement destination or a change of payout limits names
--     the authority epoch in force when it was made, in its row and in its digest. Its approval refuses any other
--     epoch (VR423). Both take the epoch FOR SHARE before any other lock, so a recovery or another advance of the
--     epoch at the same time waits for them or is seen by them.
--   * Any advance of the epoch fences them, by a recovery or by a release cut-over (prov_advance_epoch). What is
--     still wanted is proposed anew, also while the recovery keeps the tenant paused, except a raise of payout
--     limits, which needs an open tenant (0018).
--   * A resume and an unfreeze name the epoch in their exposure (0013), and the column stays empty for them.
--   * Taking authority away needs no epoch: a fenced proposal is still rejected (0026) or withdrawn (0028).
--   * A proposal from before this migration names no epoch and counts as older. It is append-only, so it cannot be
--     given one.
--   * The exposure of a book, which the digest of a resume and of an unfreeze covers, also names the latest version of
--     its settlement destination, its payout limits with the number of their changes, and its batches approved and not
--     yet committed, each with the epoch it was proposed under. A change of any of them after the proposal refuses the
--     approval (VR412), so nobody resumes a tenant over a destination or limits the proposal did not show.
--   * A resume or an unfreeze proposed before this migration shows less, so it is refused (VR412) and proposed again.
--
-- Not here: the kernel shows what is in force after the restore and cannot know what it was on the lost primary; people
-- compare it with the events announced since the backup. The exposure leaves out what provisioning controls, a revoked
-- party role (0009) and the scopes of an api login (0022), and a disabled notification channel (0019): those stops are
-- repeated before the tenants resume.

-- ---------------------------------------------------------------------------------------------
-- The epoch in the proposal, and what refuses another. NOT VALID: proposals made before it name none.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_epoch,
  ADD CONSTRAINT approval_proposal_epoch
    CHECK ((action IN ('TENANT_RESUME', 'BOOK_UNFREEZE')) = (authorization_epoch IS NULL)) NOT VALID;
COMMENT ON COLUMN vr.approval_proposal.authorization_epoch IS
  'The authority epoch the proposal was made under; it is approved, and a settlement batch committed, under no other. Null for a resume and an unfreeze, whose exposure names it, and for a proposal from before 0030 (a batch) or 0031 (the others), which counts as older.';

-- A proposal is approved only under the epoch it was made under. The caller holds the epoch (vr.lock_epoch), so it
-- cannot move before the approval ends.
CREATE FUNCTION vr.require_proposal_epoch(p vr.approval_proposal, p_epoch bigint) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p.authorization_epoch IS DISTINCT FROM p_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('the proposal was made under authority epoch %s; current epoch is %s; propose again',
                       coalesce(p.authorization_epoch::text, 'none'), p_epoch);
  END IF;
END $$;

-- The digests, as in 0005, 0010, 0011 and 0018, with the epoch.
CREATE OR REPLACE FUNCTION vr.reversal_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'invoice_id', p.invoice_id, 'target_journal_id', p.target_journal_id, 'amount', p.amount::text,
    'asset_id', p.asset_id, 'reason', p.reason, 'evidence_ref', p.evidence_ref,
    'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

CREATE OR REPLACE FUNCTION vr.correction_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'target_journal_id', p.target_journal_id, 'amount', p.amount::text, 'corrected_amount', p.corrected_amount::text,
    'asset_id', p.asset_id, 'evidence_observation_id', p.evidence_observation_id, 'reason', p.reason,
    'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

CREATE OR REPLACE FUNCTION vr.destination_approval_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'asset_id', p.asset_id, 'destination_digest', p.destination_digest, 'destination_country', p.destination_country,
    'destination_version', p.destination_version, 'evidence_ref', p.evidence_ref, 'reason', p.reason,
    'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

CREATE OR REPLACE FUNCTION vr.limits_approval_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'asset_id', p.asset_id, 'limits_version', p.limits_version::text, 'limits_before', p.limits_before,
    'limits_after', p.limits_after, 'reason', p.reason, 'evidence_ref', p.evidence_ref,
    'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- ---------------------------------------------------------------------------------------------
-- The exposure of a book, as in 0013, with what execution uses again once the control is lifted: where settlements go,
-- what pays out without a second person, and the batches approved and not committed.
-- ---------------------------------------------------------------------------------------------

-- A time in a snapshot that two sessions compare: jsonb would write it in each session's own time zone.
CREATE FUNCTION vr.utc_text(p timestamptz) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$;

CREATE OR REPLACE FUNCTION vr.book_exposure(p_book uuid) RETURNS jsonb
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
    'unfrozen_before', (SELECT count(*) FROM vr.control_change x WHERE x.book_id = b.book_id),
    'settlement_destination', (SELECT jsonb_build_object(
                                 'destination_id', d.destination_id, 'version', d.version, 'status', d.status,
                                 'destination_digest', d.destination_digest, 'country', d.country,
                                 'usable_from', CASE d.status WHEN 'APPROVED'
                                                THEN vr.utc_text(vr.destination_usable_from(d)) END)
                                 FROM vr.latest_settlement_destination(b.book_id) d WHERE d.destination_id IS NOT NULL),
    'payout_limits', CASE b.book_class WHEN 'SERVICING'
                     THEN vr.payout_limits(b) || jsonb_build_object('version', b.payout_limits_version) END,
    'approved_batches', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                  'batch_id', s.batch_id, 'total', s.total::text,
                                  'destination_version', q.destination_version,
                                  'authorization_epoch', q.authorization_epoch::text,
                                  'expires_at', vr.utc_text(s.expires_at))
                                ORDER BY s.approved_at, s.batch_id), '[]'::jsonb)
                           FROM vr.settlement_batch s JOIN vr.approval_proposal q ON q.proposal_id = s.batch_id
                          WHERE s.book_id = b.book_id AND s.state = 'APPROVED'))
  FROM vr.book b WHERE b.book_id = p_book
$$;

-- ---------------------------------------------------------------------------------------------
-- Commands: as in 0005, 0010, 0011, 0015 and 0021, with the epoch. It comes first, as for a payment and a batch: a
-- recovery declared now waits for the command or is seen by it.
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr_api.propose_invoice_reversal(p_invoice_id uuid, p_reason text, p_evidence_ref text, p_ttl_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_book_id uuid; v_inv vr.service_invoice; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  SELECT i.book_id INTO v_book_id FROM vr.service_invoice i WHERE i.invoice_id = p_invoice_id AND i.tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'invoice is not in the caller''s scope';
  END IF;
  p.authorization_epoch := vr.lock_epoch();
  PERFORM vr.lock_corporate_book(c.tenant_id, v_book_id);
  SELECT * INTO STRICT v_inv FROM vr.service_invoice WHERE invoice_id = p_invoice_id FOR UPDATE;
  IF v_inv.state <> 'ISSUED' OR v_inv.paid_total <> 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'only an unpaid, unreversed invoice can be reversed by this command';
  END IF;
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_inv.book_id;
  p.action := 'INVOICE_REVERSAL';
  p.invoice_id := v_inv.invoice_id;
  p.target_journal_id := v_inv.issue_journal_id;
  p.amount := v_inv.amount;
  p.asset_id := v_inv.asset_id;
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.reversal_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a reversal needs a reason and an evidence reference';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'invoice_id', p.invoice_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'amount', p.amount::text);
END $$;

CREATE OR REPLACE FUNCTION vr_api.approve_invoice_reversal(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; v_inv vr.service_invoice; v_journal uuid;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  v_epoch := vr.lock_epoch();
  PERFORM vr.lock_corporate_book(c.tenant_id, p.book_id);
  SELECT * INTO STRICT v_inv FROM vr.service_invoice WHERE invoice_id = p.invoice_id FOR UPDATE;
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.reversal_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  IF v_inv.state <> 'ISSUED' OR v_inv.paid_total <> 0 OR v_inv.issue_journal_id <> p.target_journal_id
     OR v_inv.amount <> p.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the invoice changed after the proposal; propose again';
  END IF;

  v_journal := vr.post_journal(c.tenant_id, p.book_id, 'J16', 'reversal:' || p.invoice_id,
    ARRAY['C400', 'C110'], ARRAY['D', 'C'], ARRAY[p.amount, p.amount],
    p_reference => p.invoice_id, p_evidence_ref => p.evidence_ref, p_reverses => p.target_journal_id);
  UPDATE vr.service_invoice SET state = 'REVERSED', reversal_journal_id = v_journal, updated_at = now()
   WHERE invoice_id = p.invoice_id;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_journal_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, v_journal);
  PERFORM vr.emit(c.tenant_id, 'invoice.reversed', 'service_invoice', p.invoice_id,
                  jsonb_build_object('invoice_id', p.invoice_id, 'journal_id', v_journal, 'proposal_id', p_proposal_id));
  RETURN jsonb_build_object('journal_id', v_journal, 'invoice_id', p.invoice_id, 'state', 'REVERSED');
END $$;

CREATE OR REPLACE FUNCTION vr_api.propose_prefund_correction(p_journal_id uuid, p_observation_id uuid, p_reason text,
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
  p.authorization_epoch := vr.lock_epoch();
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

CREATE OR REPLACE FUNCTION vr_api.approve_prefund_correction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; v_book vr.book; o vr.observation; m vr.external_movement;
  v_occurred timestamptz; v_corrected uuid; v_reversal uuid;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'PREFUND_CORRECTION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a prefund correction', p.action);
  END IF;
  v_epoch := vr.lock_epoch();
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
  PERFORM vr.require_proposal_epoch(p, v_epoch);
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

CREATE OR REPLACE FUNCTION vr_api.propose_settlement_destination(p_book_id uuid, p_destination_digest text, p_country text,
                                                      p_ownership_evidence_ref text, p_reason text,
                                                      p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_book vr.book; v_latest vr.settlement_destination; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  IF p_destination_digest IS NULL OR p_destination_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'destination must be a sha256 digest; raw destinations are never stored in the kernel';
  END IF;
  IF p_country IS NULL OR p_country !~ '^[A-Z]{2}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'country must be a two-letter country code';
  END IF;
  p.authorization_epoch := vr.lock_epoch();
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_book.book_id;
  p.action := 'SETTLEMENT_DESTINATION';
  p.asset_id := v_book.asset_id;
  p.destination_digest := p_destination_digest;
  p.destination_country := p_country;
  p.destination_version := coalesce(v_latest.version, 0) + 1;
  p.reason := p_reason;
  p.evidence_ref := p_ownership_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.destination_approval_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a destination needs ownership evidence of 3-300 characters and a reason of 3-500 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id,
                                     'destination_version', p.destination_version));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'destination_version', p.destination_version,
                            'replaces_version', v_latest.version);
END $$;

CREATE OR REPLACE FUNCTION vr_api.approve_settlement_destination(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_book vr.book; v_latest vr.settlement_destination; d vr.settlement_destination;
  v_epoch bigint; v_cooling integer;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'SETTLEMENT_DESTINATION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a settlement destination', p.action);
  END IF;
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
  PERFORM vr.require_proposal_epoch(p, v_epoch);
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.destination_approval_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  -- The allowlist as it is now: an approval or a revocation since the proposal refuses it.
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF coalesce(v_latest.version, 0) <> p.destination_version - 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the settlement destination changed after the proposal; propose again';
  END IF;
  -- A version that replaces another waits the book's cooling period from this approval; the book's
  -- first destination replaces nothing.
  v_cooling := CASE WHEN p.destination_version = 1 THEN 0 ELSE v_book.destination_cooling_seconds END;

  INSERT INTO vr.settlement_destination (tenant_id, book_id, version, status, merchant_party_id, asset_id,
                                         destination_digest, country, ownership_evidence_ref, proposal_id,
                                         recorded_by_login, recorded_by_person_id, cooling_seconds, effective_at)
  VALUES (c.tenant_id, v_book.book_id, p.destination_version, 'APPROVED', v_book.merchant_party_id, v_book.asset_id,
          p.destination_digest, p.destination_country, p.evidence_ref, p.proposal_id,
          session_user, c.person_id, v_cooling, clock_timestamp())
  RETURNING * INTO d;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_destination_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, d.destination_id);
  -- The change alert: what changed, what it replaces and when it takes effect.
  PERFORM vr.emit(c.tenant_id, 'settlement_destination.approved', 'book', v_book.book_id,
                  jsonb_build_object('book_id', v_book.book_id, 'destination_id', d.destination_id,
                                     'version', d.version, 'proposal_id', p.proposal_id,
                                     'replaces_version', v_latest.version, 'cooling_seconds', d.cooling_seconds,
                                     'usable_from', vr.destination_usable_from(d)));
  RETURN jsonb_build_object('destination_id', d.destination_id, 'version', d.version, 'book_id', v_book.book_id,
                            'cooling_seconds', d.cooling_seconds, 'usable_from', vr.destination_usable_from(d));
END $$;

CREATE OR REPLACE FUNCTION vr_api.propose_payout_limits(p_book_id uuid, p_payout_review_from text,
                                             p_new_beneficiary_review_from text, p_payout_velocity_amount text,
                                             p_payout_velocity_count integer, p_payout_velocity_seconds integer,
                                             p_beneficiary_velocity_amount text, p_beneficiary_velocity_count integer,
                                             p_reason text, p_evidence_ref text, p_ttl_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_after jsonb := vr.payout_limits_input(p_payout_review_from, p_new_beneficiary_review_from,
                                          p_payout_velocity_amount, p_payout_velocity_count, p_payout_velocity_seconds,
                                          p_beneficiary_velocity_amount, p_beneficiary_velocity_count);
  v_tenant vr.tenant; v_book vr.book; v_raised text[]; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  p.authorization_epoch := vr.lock_epoch();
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

CREATE OR REPLACE FUNCTION vr_api.approve_payout_limits(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; v_tenant vr.tenant; v_book vr.book; x vr.payout_limit_change;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'PAYOUT_LIMITS' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a change of payout limits', p.action);
  END IF;
  v_epoch := vr.lock_epoch();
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
  PERFORM vr.require_proposal_epoch(p, v_epoch);
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.limits_approval_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  IF v_book.payout_limits_version <> p.limits_version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book''s payout limits changed after the proposal; propose again';
  END IF;
  IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p.limits_after) k)
     IS DISTINCT FROM (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(vr.payout_limits(v_book)) k) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the proposal does not name every payout limit the book has; propose again';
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
-- Grants: the replaced functions keep theirs; the new ones are the owner's, as every helper is.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr.require_proposal_epoch(vr.approval_proposal, bigint),
                           vr.utc_text(timestamptz) FROM PUBLIC;
