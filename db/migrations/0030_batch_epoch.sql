-- 0030 — A settlement batch acts only under the authority epoch it was proposed under. A recovery advances the epoch,
-- so a batch restored from a backup is neither approved nor committed afterwards: the lost primary may have committed
-- it already, or cancelled it.
--
-- Source: the failure table's recovery from a backup, "New epoch, disabled execution, external replay/reconciliation,
-- account-by-account release"; the boundary between a restore and external money, "No fresh submission before gap
-- reconstructed"; the runbook of a restore (RB05), "Reconcile every affected funding/obligation position" and "Obtain
-- finance/security check and per-account resume"; the domain model's recovery epoch, "Monotonic deployment/recovery
-- authority".
--
-- Before this migration nothing fenced a restored batch (D28). A payment instruction names the epoch that authorised
-- it, and its dispatch is refused under any other (0003); a batch named none. After a restore, a batch committed or
-- cancelled since the backup was APPROVED again, one approved since was undecided again, and once two people had
-- resumed the tenant operations could commit it, until its approval expired: a merchant could be settled twice.
--
--   * The proposal of a batch names the authority epoch in force when it was made, in its row and in its digest, so
--     the checker approves the epoch with the lines and the destination.
--   * approve_settlement_batch and commit_settlement refuse a batch of another epoch (VR423), as a payment's approval
--     and dispatch do. Both take the epoch FOR SHARE first: a recovery or another advance of the epoch at the same
--     time waits for them, or is seen by them.
--   * Any advance of the epoch, by a recovery or by a release cut-over (prov_advance_epoch), fences every batch not
--     yet committed. What is still owed is proposed and approved anew under the new epoch, also while the recovery
--     keeps the tenant paused; the commit waits for the resume.
--   * Taking authority away needs no epoch: a fenced batch is still cancelled (0029), and a fenced proposal rejected
--     (0025) or withdrawn (0028).
--   * A proposal from before this migration names no epoch and counts as older. It is append-only, so it cannot be
--     given one.
--
-- Not here: the restored ledger does not know a settlement that was committed after the backup, and the kernel takes
-- no receipt for one, as it does for a payment (0008). Two people propose and approve the new batch; that the
-- processor never settled its lines is for them to find in the processor's statement. Other stops recorded since the
-- backup are lost with it too, such as a rejected proposal of another kind, a revoked destination or lowered payout
-- limits. People repeat them before the tenants resume.

-- ---------------------------------------------------------------------------------------------
-- The epoch in the proposal. NOT VALID: batches proposed before it name none, and are refused below.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  ADD COLUMN authorization_epoch bigint CHECK (authorization_epoch > 0),
  ADD CONSTRAINT approval_proposal_epoch
    CHECK ((action = 'SETTLEMENT_BATCH') = (authorization_epoch IS NOT NULL)) NOT VALID;
COMMENT ON COLUMN vr.approval_proposal.authorization_epoch IS
  'The authority epoch a settlement batch was proposed under; it is approved and committed under no other. Null for the other actions, and for a batch proposed before 0030, which counts as older.';

-- As in 0024, with the epoch.
CREATE OR REPLACE FUNCTION vr.settlement_batch_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'asset_id', p.asset_id, 'destination_id', p.settlement_destination_id, 'destination_digest', p.destination_digest,
    'destination_country', p.destination_country, 'destination_version', p.destination_version,
    'lines', (SELECT jsonb_agg(u.x::text ORDER BY u.n) FROM unnest(p.settlement_lines) WITH ORDINALITY AS u (x, n)),
    'total', p.amount::text,
    'due_at_ms', (extract(epoch FROM p.settlement_due_at) * 1000)::bigint::text,
    'reason', p.reason, 'evidence_ref', p.evidence_ref, 'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- ---------------------------------------------------------------------------------------------
-- Commands (finance): as in 0024, with the epoch
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr_api.propose_settlement_batch(p_book_id uuid, p_destination_id uuid, p_amounts text[],
                                                p_due_at timestamptz, p_reason text, p_evidence_ref text,
                                                p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_book vr.book; v_latest vr.settlement_destination; d vr.settlement_destination; p vr.approval_proposal;
  v_lines numeric[] := ARRAY[]::numeric[]; v_amount text; v_total numeric;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  IF p_amounts IS NULL OR array_ndims(p_amounts) IS DISTINCT FROM 1 OR cardinality(p_amounts) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a settlement batch has 1-100 lines';
  END IF;
  FOREACH v_amount IN ARRAY p_amounts LOOP
    v_lines := v_lines || vr.parse_amount(v_amount);
  END LOOP;
  -- The kernel's own total: the maker names lines, never a total.
  v_total := vr.settlement_lines_total(v_lines);
  IF v_total >= 1e38 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the total of a settlement batch must fit 38 digits';
  END IF;
  IF p_due_at IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a settlement batch has a due date';
  END IF;
  -- The epoch first, as for a payment: a recovery declared now waits for this proposal and fences it.
  p.authorization_epoch := vr.lock_epoch();
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  -- The batch names the destination in force once it has cooled, judged as commit_settlement judges it;
  -- the approval and the commit check it again.
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF v_latest.status IS DISTINCT FROM 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'the book has no approved settlement destination in force';
  END IF;
  IF now() < vr.destination_usable_from(v_latest) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'settlement destination version %s is cooling until %s; nothing settles before it takes effect', v_latest.version,
      to_char(vr.destination_usable_from(v_latest) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  END IF;
  SELECT * INTO d FROM vr.settlement_destination
   WHERE destination_id = p_destination_id AND book_id = v_book.book_id AND status = 'APPROVED';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'not an approved settlement destination of this book';
  END IF;
  IF d.version <> v_latest.version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('destination version %s was superseded by version %s; review it before settling',
                       d.version, v_latest.version);
  END IF;

  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_book.book_id;
  p.action := 'SETTLEMENT_BATCH';
  p.asset_id := v_book.asset_id;
  p.amount := v_total;
  p.destination_digest := d.destination_digest;
  p.destination_country := d.country;
  p.destination_version := d.version;
  p.settlement_destination_id := d.destination_id;
  p.settlement_lines := v_lines;
  p.settlement_due_at := date_trunc('milliseconds', p_due_at);
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.settlement_batch_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a settlement batch needs a reason of 3-500 characters and evidence of 3-300 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id,
                                     'total', p.amount::text, 'lines', cardinality(v_lines),
                                     'destination_version', p.destination_version, 'due_at', p.settlement_due_at));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'total', p.amount::text,
                            'lines', (SELECT jsonb_agg(u.x::text ORDER BY u.n)
                                        FROM unnest(v_lines) WITH ORDINALITY AS u (x, n)),
                            'destination_id', d.destination_id, 'destination_version', d.version,
                            'due_at', p.settlement_due_at);
END $$;

CREATE OR REPLACE FUNCTION vr_api.approve_settlement_batch(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; v_book vr.book; v_latest vr.settlement_destination;
  b vr.settlement_batch;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'SETTLEMENT_BATCH' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a settlement batch', p.action);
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
  -- Before the digest: a proposal from before 0030 names no epoch, and its digest covers none.
  IF p.authorization_epoch IS DISTINCT FROM v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('settlement batch was proposed under authority epoch %s; current epoch is %s',
                       coalesce(p.authorization_epoch::text, 'none'), v_epoch);
  END IF;
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.settlement_batch_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  -- The allowlist as it is now: a change since the proposal refuses it.
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF v_latest.status IS DISTINCT FROM 'APPROVED' OR v_latest.destination_id <> p.settlement_destination_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the settlement destination changed after the proposal; propose the batch again';
  END IF;

  INSERT INTO vr.settlement_batch (batch_id, tenant_id, book_id, settlement_destination_id, total, due_at,
                                   payload_digest, expires_at)
  VALUES (p.proposal_id, c.tenant_id, v_book.book_id, p.settlement_destination_id, p.amount, p.settlement_due_at,
          p.payload_digest, p.expires_at)
  RETURNING * INTO b;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_batch_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, b.batch_id);
  PERFORM vr.emit(c.tenant_id, 'settlement_batch.approved', 'settlement_batch', b.batch_id,
                  jsonb_build_object('batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text,
                                     'lines', cardinality(p.settlement_lines),
                                     'destination_id', p.settlement_destination_id,
                                     'destination_version', p.destination_version, 'due_at', b.due_at,
                                     'expires_at', b.expires_at));
  RETURN jsonb_build_object('batch_id', b.batch_id, 'state', b.state, 'total', b.total::text, 'due_at', b.due_at,
                            'expires_at', b.expires_at, 'destination_version', p.destination_version);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Commands (operations): as in 0029, with the epoch
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr_api.commit_settlement(p_idem_key text, p_batch_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_hash text := vr.digest(jsonb_build_object('op', 'commit_settlement', 'batch_id', p_batch_id,
                                              'payload_digest', p_payload_digest));
  v_book_id uuid; v_epoch bigint; v_tenant vr.tenant; v_book vr.book; v_replay jsonb; v_debtor uuid;
  b vr.settlement_batch;
  p vr.approval_proposal; v_latest vr.settlement_destination; d vr.settlement_destination;
  v_obligation uuid; v_journal uuid; v_amount numeric; v_lines jsonb := '[]'; v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  SELECT book_id INTO v_book_id FROM vr.settlement_batch WHERE batch_id = p_batch_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'settlement batch is not in the caller''s scope';
  END IF;
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, v_book_id);
  v_replay := vr.idem_lookup(c.tenant_id, 'commit_settlement', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  SELECT * INTO STRICT b FROM vr.settlement_batch WHERE batch_id = p_batch_id FOR UPDATE;
  SELECT * INTO STRICT p FROM vr.approval_proposal WHERE proposal_id = p_batch_id;

  -- Once, and never a cancelled one.
  IF b.state <> 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = CASE b.state
      WHEN 'CANCELLED' THEN 'this settlement batch was cancelled'
      ELSE 'this settlement batch was already committed' END;
  END IF;
  -- Under the epoch it was proposed under, as a payment is dispatched: a recovery since then may have restored
  -- this batch from a backup older than its commit or its cancellation.
  IF p.authorization_epoch IS DISTINCT FROM v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('settlement batch was proposed under authority epoch %s; current epoch is %s',
                       coalesce(p.authorization_epoch::text, 'none'), v_epoch);
  END IF;
  -- Exactly the approved batch: an altered one is refused, and so is a stored one that no longer digests.
  IF p_payload_digest IS DISTINCT FROM b.payload_digest OR vr.settlement_batch_digest(p) <> b.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the batch does not match its approval';
  END IF;
  IF now() >= b.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR410', MESSAGE = 'the approval has expired';
  END IF;
  -- What an approval cannot fix, rechecked at consumption under the book lock that every change of the
  -- allowlist takes: the destination is still the version in force, and it has cooled (0015).
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF v_latest.status IS DISTINCT FROM 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'the book has no approved settlement destination in force';
  END IF;
  IF now() < vr.destination_usable_from(v_latest) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'settlement destination version %s is cooling until %s; nothing settles before it takes effect', v_latest.version,
      to_char(vr.destination_usable_from(v_latest) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  END IF;
  SELECT * INTO STRICT d FROM vr.settlement_destination WHERE destination_id = b.settlement_destination_id;
  IF d.version <> v_latest.version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('destination version %s was superseded by version %s; review it before settling',
                       d.version, v_latest.version);
  END IF;
  SELECT f.fund_holder_party_id INTO STRICT v_debtor FROM vr.funding_perimeter f WHERE f.perimeter_id = v_book.perimeter_id;

  FOR i IN 1 .. cardinality(p.settlement_lines) LOOP
    v_obligation := gen_random_uuid();
    v_amount := p.settlement_lines[i];
    v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J13', 'settlement:' || v_obligation,
      ARRAY['P140', 'M200', 'P100', 'M240'], ARRAY['D', 'D', 'C', 'C'],
      ARRAY[v_amount, v_amount, v_amount, v_amount], p_reference => v_obligation);
    BEGIN
      INSERT INTO vr.obligation (obligation_id, tenant_id, book_id, kind, creditor_party_id, debtor_party_id, asset_id,
                                 amount, bank_destination_ref, settlement_destination_id, source_journal_id,
                                 settlement_batch_id, batch_line)
      VALUES (v_obligation, c.tenant_id, v_book.book_id, 'MERCHANT_SETTLEMENT', v_book.merchant_party_id, v_debtor,
              v_book.asset_id, v_amount, d.destination_digest, d.destination_id, v_journal, b.batch_id, i);
    EXCEPTION WHEN unique_violation THEN
      -- The table's own constraint, reported as the refusal it backs: one obligation per line.
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this settlement batch was already committed';
    END;
    v_lines := v_lines || jsonb_build_object('line', i, 'obligation_id', v_obligation, 'journal_id', v_journal,
                                             'amount', v_amount::text, 'state', 'OPEN');
    PERFORM vr.emit(c.tenant_id, 'settlement.committed', 'obligation', v_obligation,
                    jsonb_build_object('obligation_id', v_obligation, 'amount', v_amount::text,
                                       'destination_id', d.destination_id, 'destination_version', d.version,
                                       'batch_id', b.batch_id, 'line', i));
  END LOOP;
  UPDATE vr.settlement_batch SET state = 'COMMITTED', committed_at = now(), updated_at = now()
   WHERE batch_id = b.batch_id;

  v_result := jsonb_build_object('batch_id', b.batch_id, 'state', 'COMMITTED', 'total', b.total::text,
                                 'destination_id', d.destination_id, 'destination_version', d.version,
                                 'lines', v_lines);
  PERFORM vr.idem_store(c.tenant_id, 'commit_settlement', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'settlement_batch.committed', 'settlement_batch', b.batch_id,
                  jsonb_build_object('batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text,
                                     'lines', cardinality(p.settlement_lines), 'destination_id', d.destination_id,
                                     'destination_version', d.version));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: the replaced functions keep theirs. As in 0012 and 0020, the merchant-facing and service groups read the
-- approval envelope column by column, and the new column names no one.
-- ---------------------------------------------------------------------------------------------

GRANT SELECT (authorization_epoch) ON vr.approval_proposal
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
