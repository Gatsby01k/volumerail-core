-- 0032 — A settlement committed after the backup is rebuilt from its receipt. The receipt inventory of a recovery takes
-- the receipts of settlements as well as those of payments, and counts them together.
--
-- Source: the runbook of a restore (RB05), "Inventory dispatch receipts, provider transactions and statements covering
-- the gap", "Reconstruct missing identities and journals with original recognition keys" and "Reconcile every affected
-- funding/obligation position"; the recovery targets, "Before any live provider call, the gateway must obtain an
-- independent durable **dispatch receipt**" and "After restore, all post-backup receipts are treated as potentially
-- sent"; the money flows, where a merchant settlement is a "Merchant-authorized processor settlement to allowlisted
-- merchant bank"; the validation strategy, where what a backup does not hold remains "fail-closed pending approved
-- reconstruction".
--
-- Before this migration the restored ledger did not know a settlement committed after the backup, and no receipt could
-- tell it. The epoch kept the restored batch from a second commit (0030), but the money it had sent looked available
-- again: a payout or a new batch could spend it a second time. And while the inventory was open finance could cancel
-- the batch (0029), although the lost primary may have committed it; a payment has been fenced from that since 0008.
--
--   * reconstruct_settlement (purpose reconciliation) takes the receipt of one settlement during an open recovery. The
--     receipt names its reference, the funding perimeter, the batch and its payload digest, the authority epoch, which
--     is older than the recovery's (VR422), and each line with its obligation id and amount.
--   * RECONSTRUCTED: the backup holds the batch approved, exactly as the receipt names it. The settlement is recorded as
--     commit_settlement records it: each line posts J13 under its original recognition key, with an obligation of the
--     original id, and the batch is COMMITTED. It happened, so nothing that could refuse a new settlement is asked: a
--     pause, a freeze, the destination in force, its cooling, the expiry of the approval. The obligations stay open
--     until bank evidence discharges them, as always.
--   * ALREADY_RECORDED: the ledger holds the settlement itself.
--   * MISSING_IDENTITY: the backup holds no such batch, for it was approved later. CONFLICT: the receipt contradicts the
--     batch it names, by its digest, a line, an obligation, the perimeter or the epoch; the batch was cancelled; or the
--     receipt contradicts an earlier one that is still unfunded. As for a payment (0008), either one freezes the funding
--     perimeter and opens an incident, and no approval lifts that freeze (0013).
--   * UNFUNDED: the batch matches, but the restored book has less available than the settlement took. The credit it was
--     paid from, or the release of a hold, was lost with the primary as well. The receipt is counted, so the inventory
--     can complete and free the holds that were never sent; nothing is posted, the perimeter freezes and an incident is
--     opened. Once the money is there the same receipt is presented again, after the inventory too, and is compared
--     anew: the settlement is rebuilt. Until then no two people unfreeze the perimeter (VR423).
--   * While the inventory is open a batch approved before the recovery is not cancelled (VR423), and neither is one
--     whose receipt is unfunded. Without a receipt it was never sent, and afterwards finance cancels it as before. A
--     cancellation now takes the epoch FOR SHARE first: a recovery declared at the same time waits for it or is seen by
--     it.
--   * prov_complete_recovery_inventory is unchanged: both kinds of receipt are rows of one table, under one reference
--     each, so every receipt the store listed is counted once.
--
-- Not here: the store, the signatures of its receipts and their complete listing, which stay controlled test inputs as
-- in 0008; writing the receipt before a settlement instruction leaves for the processor, which is the work of a gateway
-- that P0 does not have for settlements; an approved reconstruction of a batch the backup does not hold; what the bank
-- had already confirmed on the lost primary, which is registered and allocated again from its evidence; a settlement
-- that the processor proves failed; one whose money is never found, whose perimeter stays frozen.

-- ---------------------------------------------------------------------------------------------
-- One table of receipts, for payments and settlements. Every row so far is a payment's, and the new column says so.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.recovery_receipt
  ADD COLUMN kind text NOT NULL DEFAULT 'DISPATCH' CHECK (kind IN ('DISPATCH', 'SETTLEMENT')),
  ADD COLUMN batch_id uuid,
  ADD COLUMN obligation_ids uuid[],
  ADD COLUMN settlement_lines numeric(38,0)[],
  ALTER COLUMN order_id DROP NOT NULL,
  ALTER COLUMN instruction_id DROP NOT NULL,
  ALTER COLUMN provider_execution_id DROP NOT NULL,
  DROP CONSTRAINT recovery_receipt_outcome_check,
  ADD CONSTRAINT recovery_receipt_outcome_check
    CHECK (outcome IN ('RECONSTRUCTED', 'ALREADY_RECORDED', 'MISSING_IDENTITY', 'CONFLICT', 'UNFUNDED')),
  -- A payment names its order, and a rebuilt one its journal. A settlement names its batch and its lines, whose total
  -- is its amount; the journals of a rebuilt one, one per line, are those of its obligations.
  DROP CONSTRAINT recovery_receipt_check,
  ADD CONSTRAINT recovery_receipt_shape CHECK (CASE kind
    WHEN 'DISPATCH' THEN num_nonnulls(order_id, instruction_id, provider_execution_id) = 3
         AND num_nonnulls(batch_id, obligation_ids, settlement_lines) = 0
         AND (outcome = 'RECONSTRUCTED') = (journal_id IS NOT NULL) AND outcome <> 'UNFUNDED'
    ELSE num_nonnulls(order_id, instruction_id, provider_execution_id, journal_id) = 0
         AND num_nonnulls(batch_id, obligation_ids, settlement_lines) = 3
         AND cardinality(obligation_ids) = cardinality(settlement_lines)
         AND coalesce(amount = vr.settlement_lines_total(settlement_lines), false)
  END);
COMMENT ON COLUMN vr.recovery_receipt.kind IS
  'DISPATCH: the receipt of a payment''s instruction. SETTLEMENT: the receipt of a settlement batch.';
COMMENT ON COLUMN vr.recovery_receipt.outcome IS
  'What the presentation found. RECONSTRUCTED: the backup held the authority, and what it sent was rebuilt. ALREADY_RECORDED: the backup held it as sent. MISSING_IDENTITY, CONFLICT: the backup lacks it or contradicts the receipt, and the perimeter is frozen. UNFUNDED, a settlement only: the book had less available than it took; it is rebuilt once its batch is committed.';
COMMENT ON COLUMN vr.recovery_receipt.obligation_ids IS
  'A settlement''s obligations, one per line in the order of the lines, as the receipt names them.';

-- The receipt of a settlement that is still to be rebuilt: the book could not pay for it when it was presented, and its
-- batch is still only approved.
CREATE FUNCTION vr.unfunded_receipt(p_batch vr.settlement_batch) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_batch.state = 'APPROVED'
     AND EXISTS (SELECT 1 FROM vr.recovery_receipt r WHERE r.batch_id = p_batch.batch_id AND r.outcome = 'UNFUNDED')
$$;

-- ---------------------------------------------------------------------------------------------
-- Present the receipt of a settlement (reconciliation)
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.reconstruct_settlement(
  p_receipt_ref text, p_perimeter_id uuid, p_batch_id uuid, p_payload_digest text,
  p_obligation_ids uuid[], p_amounts text[], p_authorization_epoch bigint
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  v_recovery vr.recovery; v_book vr.book; b vr.settlement_batch; p vr.approval_proposal; d vr.settlement_destination;
  v_prior vr.recovery_receipt; v_lines numeric[] := ARRAY[]::numeric[]; v_amount text; v_total numeric;
  v_recorded uuid[]; v_available numeric; v_hash text; v_again boolean; v_recovery_id uuid; v_outcome text;
  v_debtor uuid; v_journal uuid; v_source jsonb;
BEGIN
  IF p_receipt_ref IS NULL OR length(p_receipt_ref) NOT BETWEEN 1 AND 200 OR p_perimeter_id IS NULL
     OR p_batch_id IS NULL OR p_payload_digest IS NULL OR p_payload_digest !~ '^[0-9a-f]{64}$'
     OR p_authorization_epoch IS NULL OR p_authorization_epoch < 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a settlement receipt names its reference, perimeter, batch, payload digest, lines and authority epoch';
  END IF;
  FOREACH v_amount IN ARRAY coalesce(p_amounts, ARRAY[]::text[]) LOOP
    v_lines := v_lines || vr.parse_amount(v_amount);
  END LOOP;
  v_total := vr.settlement_lines_total(v_lines);
  IF v_total IS NULL OR v_total >= 1e38
     OR array_ndims(p_obligation_ids) IS DISTINCT FROM 1 OR array_lower(p_obligation_ids, 1) <> 1
     OR cardinality(p_obligation_ids) <> cardinality(v_lines)
     OR (SELECT count(DISTINCT u.id) FROM unnest(p_obligation_ids) AS u (id)) <> cardinality(v_lines) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a settlement receipt has 1-100 lines, each with its own obligation id and its amount';
  END IF;

  -- Lock order: epoch → recovery → tenant → book → batch.
  PERFORM vr.lock_epoch();
  SELECT * INTO v_recovery FROM vr.recovery WHERE completed_at IS NULL FOR SHARE;
  PERFORM vr.lock_tenant(c.tenant_id);
  IF NOT EXISTS (SELECT 1 FROM vr.funding_perimeter f WHERE f.perimeter_id = p_perimeter_id AND f.tenant_id = c.tenant_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'the receipt''s funding perimeter is not in the caller''s scope';
  END IF;
  -- Any batch the receipt could mean: by its own id, or by one of its obligations.
  SELECT s.* INTO b FROM vr.settlement_batch s
   WHERE s.tenant_id = c.tenant_id
     AND (s.batch_id = p_batch_id
          OR s.batch_id IN (SELECT o.settlement_batch_id FROM vr.obligation o
                             WHERE o.tenant_id = c.tenant_id AND o.obligation_id = ANY (p_obligation_ids)))
   ORDER BY (s.batch_id = p_batch_id) DESC, s.approved_at
   LIMIT 1;
  v_book := vr.lock_servicing_book(c.tenant_id, coalesce(b.book_id,
    (SELECT k.book_id FROM vr.book k
      WHERE k.tenant_id = c.tenant_id AND k.perimeter_id = p_perimeter_id AND k.book_class = 'SERVICING')));
  IF b.batch_id IS NOT NULL THEN
    SELECT * INTO STRICT b FROM vr.settlement_batch WHERE batch_id = b.batch_id FOR UPDATE;
    SELECT * INTO STRICT p FROM vr.approval_proposal WHERE proposal_id = b.batch_id;
  END IF;

  -- Presented before: in this recovery or, with none open, in the one that found the book short of the money.
  v_hash := vr.digest(jsonb_build_object(
    'kind', 'SETTLEMENT', 'perimeter_id', p_perimeter_id, 'batch_id', p_batch_id, 'payload_digest', p_payload_digest,
    'obligation_ids', to_jsonb(p_obligation_ids), 'lines', to_jsonb(v_lines::text[]),
    'authorization_epoch', p_authorization_epoch));
  SELECT r.* INTO v_prior FROM vr.recovery_receipt r
   WHERE r.tenant_id = c.tenant_id AND r.receipt_ref = p_receipt_ref
     AND CASE WHEN v_recovery.recovery_id IS NULL THEN r.outcome = 'UNFUNDED' ELSE r.recovery_id = v_recovery.recovery_id END
   ORDER BY r.recorded_at DESC
   LIMIT 1;
  v_again := FOUND;
  IF NOT v_again THEN
    IF v_recovery.recovery_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412',
        MESSAGE = 'no recovery is open; settlement receipts are reconstructed only during one';
    END IF;
    IF p_authorization_epoch >= v_recovery.recovery_epoch THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a receipt from before the recovery names an older authority epoch';
    END IF;
  ELSIF v_prior.payload_hash <> v_hash THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'receipt reference was presented with different content';
  ELSIF v_prior.outcome <> 'UNFUNDED' THEN
    RETURN jsonb_build_object('outcome', v_prior.outcome, 'receipt_id', v_prior.receipt_id, 'batch_id', p_batch_id,
                              'total', v_total::text, 'replayed', true);
  END IF;
  -- An unfunded one is compared with the ledger again, each time.
  v_recovery_id := coalesce(v_prior.recovery_id, v_recovery.recovery_id);

  -- What the restored ledger holds of these lines. A batch that is only approved has none yet. A settled one must have
  -- each of them, in order; a cancelled one has none, and so contradicts any receipt.
  SELECT coalesce(array_agg(o.obligation_id ORDER BY o.batch_line), ARRAY[]::uuid[]) INTO v_recorded
    FROM vr.obligation o
   WHERE o.tenant_id = c.tenant_id AND (o.settlement_batch_id = b.batch_id OR o.obligation_id = ANY (p_obligation_ids));
  v_available := least(vr.balance_of(v_book.book_id, 'P100'), vr.balance_of(v_book.book_id, 'M200'));
  IF b.batch_id IS NULL THEN
    v_outcome := 'MISSING_IDENTITY';  -- e.g. a batch approved after the backup
  ELSIF b.batch_id <> p_batch_id OR v_book.perimeter_id <> p_perimeter_id
        -- Exactly the approved batch, as at its commit (0024): also not one whose stored proposal no longer digests.
        OR b.payload_digest <> p_payload_digest OR vr.settlement_batch_digest(p) <> b.payload_digest
        OR p.settlement_lines <> v_lines
        OR p.authorization_epoch IS DISTINCT FROM p_authorization_epoch
        OR v_recorded <> (CASE b.state WHEN 'APPROVED' THEN ARRAY[]::uuid[] ELSE p_obligation_ids END)
        -- A batch settled once, with its own obligations: so says an earlier receipt too that waits for its money.
        OR EXISTS (SELECT 1 FROM vr.recovery_receipt r
                    WHERE r.tenant_id = c.tenant_id AND r.outcome = 'UNFUNDED'
                      AND (r.batch_id = p_batch_id OR r.obligation_ids && p_obligation_ids)
                      AND (r.batch_id <> p_batch_id OR r.obligation_ids <> p_obligation_ids)) THEN
    v_outcome := 'CONFLICT';          -- the receipt contradicts what the ledger holds, or another receipt
  ELSIF b.state <> 'APPROVED' THEN
    v_outcome := 'ALREADY_RECORDED';  -- the ledger already holds the settlement
  ELSIF v_available < v_total THEN
    v_outcome := 'UNFUNDED';          -- the money it took is not back in the restored book yet
  ELSE
    v_outcome := 'RECONSTRUCTED';
  END IF;

  IF v_outcome = 'RECONSTRUCTED' THEN
    -- Exactly what commit_settlement records, under the original ids: if the lost journals ever reappear they are the
    -- same ones (same key, same payload), never a second settlement.
    SELECT * INTO STRICT d FROM vr.settlement_destination WHERE destination_id = b.settlement_destination_id;
    SELECT f.fund_holder_party_id INTO STRICT v_debtor FROM vr.funding_perimeter f WHERE f.perimeter_id = v_book.perimeter_id;
    v_source := jsonb_build_object('reconstructed_from', p_receipt_ref, 'recovery_id', v_recovery_id);
    FOR i IN 1 .. cardinality(v_lines) LOOP
      v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J13', 'settlement:' || p_obligation_ids[i],
        ARRAY['P140', 'M200', 'P100', 'M240'], ARRAY['D', 'D', 'C', 'C'],
        ARRAY[v_lines[i], v_lines[i], v_lines[i], v_lines[i]], p_reference => p_obligation_ids[i],
        p_evidence_ref => 'settlement-receipt:' || p_receipt_ref);
      BEGIN
        INSERT INTO vr.obligation (obligation_id, tenant_id, book_id, kind, creditor_party_id, debtor_party_id, asset_id,
                                   amount, bank_destination_ref, settlement_destination_id, source_journal_id,
                                   settlement_batch_id, batch_line)
        VALUES (p_obligation_ids[i], c.tenant_id, v_book.book_id, 'MERCHANT_SETTLEMENT', v_book.merchant_party_id,
                v_debtor, v_book.asset_id, v_lines[i], d.destination_digest, d.destination_id, v_journal, b.batch_id, i);
      EXCEPTION WHEN unique_violation THEN
        -- Not this tenant's, or the receipt would have been a conflict: a made-up id, refused without saying whose.
        RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'an obligation id of this receipt is already in use';
      END;
      PERFORM vr.emit(c.tenant_id, 'settlement.committed', 'obligation', p_obligation_ids[i],
                      v_source || jsonb_build_object(
                        'obligation_id', p_obligation_ids[i], 'amount', v_lines[i]::text,
                        'destination_id', d.destination_id, 'destination_version', d.version,
                        'batch_id', b.batch_id, 'line', i));
    END LOOP;
    UPDATE vr.settlement_batch SET state = 'COMMITTED', committed_at = now(), updated_at = now()
     WHERE batch_id = b.batch_id;
    PERFORM vr.emit(c.tenant_id, 'settlement_batch.committed', 'settlement_batch', b.batch_id,
                    v_source || jsonb_build_object(
                      'batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text,
                      'lines', cardinality(v_lines), 'destination_id', d.destination_id,
                      'destination_version', d.version));
  ELSIF v_outcome <> 'ALREADY_RECORDED' AND NOT (v_again AND v_outcome = 'UNFUNDED') THEN
    PERFORM vr.freeze_book(v_book.book_id, 'RECOVERY_' || v_outcome);
    INSERT INTO vr.financial_incident (tenant_id, book_id, kind, amount)
    VALUES (c.tenant_id, v_book.book_id, 'RECOVERY_' || v_outcome, v_total);
    PERFORM vr.emit(c.tenant_id, 'incident.recovery_receipt', 'book', v_book.book_id,
                    jsonb_build_object('book_id', v_book.book_id, 'kind', v_outcome, 'receipt_ref', p_receipt_ref,
                                       'batch_id', p_batch_id, 'amount', v_total::text,
                                       'recovery_id', v_recovery_id));
  END IF;

  -- One row per receipt and recovery: presenting an unfunded one again adds none, and the journals name the receipt.
  IF NOT v_again THEN
    INSERT INTO vr.recovery_receipt (recovery_id, tenant_id, book_id, perimeter_id, receipt_ref, kind, batch_id,
                                     obligation_ids, settlement_lines, amount, payload_digest, authorization_epoch,
                                     outcome, payload_hash)
    VALUES (v_recovery_id, c.tenant_id, v_book.book_id, p_perimeter_id, p_receipt_ref, 'SETTLEMENT', p_batch_id,
            p_obligation_ids, v_lines, v_total, p_payload_digest, p_authorization_epoch, v_outcome, v_hash)
    RETURNING * INTO v_prior;
  END IF;
  RETURN jsonb_build_object('outcome', v_outcome, 'receipt_id', v_prior.receipt_id, 'batch_id', p_batch_id,
                            'total', v_total::text,
                            'missing_funds', CASE v_outcome WHEN 'UNFUNDED' THEN (v_total - v_available)::text END,
                            'book_frozen', v_book.restriction_state = 'FROZEN'
                                           OR v_outcome NOT IN ('RECONSTRUCTED', 'ALREADY_RECORDED'),
                            'replayed', v_again AND v_outcome IN ('UNFUNDED', 'ALREADY_RECORDED'));
END $$;

-- ---------------------------------------------------------------------------------------------
-- No cancellation of a batch that may have settled, and no unfreeze while a settlement is still to be rebuilt
-- ---------------------------------------------------------------------------------------------

-- As in 0029, with the fence of a restored hold (0008) and the epoch that makes it safe.
CREATE OR REPLACE FUNCTION vr_api.cancel_settlement_batch(p_batch_id uuid, p_payload_digest text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_book_id uuid; b vr.settlement_batch; v_epoch bigint;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a cancellation needs a reason of 3-500 characters';
  END IF;
  SELECT book_id INTO v_book_id FROM vr.settlement_batch WHERE batch_id = p_batch_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'settlement batch is not in the caller''s scope';
  END IF;
  -- The order of commit_settlement: the epoch, the tenant, the book, the batch. A recovery declared now waits for this
  -- cancellation or is seen by it. The event below needs the tenant FOR KEY SHARE for its outbox row in any case; taken
  -- first, it comes before the book. A commit in flight holds the book until it ends, so a cancellation waits for it
  -- and then finds the batch committed.
  PERFORM vr.lock_epoch();
  PERFORM 1 FROM vr.tenant WHERE tenant_id = c.tenant_id FOR KEY SHARE;
  PERFORM vr.lock_servicing_book(c.tenant_id, v_book_id);
  SELECT * INTO STRICT b FROM vr.settlement_batch WHERE batch_id = p_batch_id FOR UPDATE;

  IF b.state <> 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = CASE b.state
      WHEN 'CANCELLED' THEN 'this settlement batch was already cancelled'
      ELSE 'this settlement batch was already committed' END;
  END IF;
  IF p_payload_digest IS DISTINCT FROM b.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the cancelled digest does not match the batch';
  END IF;
  -- The lost primary may have committed it. Its receipt says so, or the complete inventory says there is none. A batch
  -- from before 0030 names no epoch and counts as older.
  SELECT coalesce(q.authorization_epoch, 0) INTO STRICT v_epoch FROM vr.approval_proposal q WHERE q.proposal_id = b.batch_id;
  IF vr.restored_pending_inventory(v_epoch) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'this settlement batch was restored from a backup and may have been committed after it; it is not '
                'cancelled before the recovery''s receipt inventory is complete';
  END IF;
  IF vr.unfunded_receipt(b) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'a receipt shows that this settlement batch was committed after the backup; it is rebuilt from the '
                'receipt, not cancelled';
  END IF;

  UPDATE vr.settlement_batch
     SET state = 'CANCELLED', cancelled_at = clock_timestamp(), cancelled_by_login = session_user,
         cancelled_by_person_id = c.person_id, cancellation_reason = p_reason, updated_at = now()
   WHERE batch_id = b.batch_id
  RETURNING * INTO b;
  PERFORM vr.emit(c.tenant_id, 'settlement_batch.cancelled', 'settlement_batch', b.batch_id,
                  jsonb_build_object('batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text));
  RETURN jsonb_build_object('batch_id', b.batch_id, 'state', b.state, 'total', b.total::text,
                            'cancelled_at', b.cancelled_at, 'cancellation_reason', b.cancellation_reason);
END $$;

-- As in 0013, and not while a settlement is still to be rebuilt from its receipt.
CREATE OR REPLACE FUNCTION vr.require_unfreezable(p_book vr.book) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_deficit numeric := coalesce(vr.balance_of(p_book.book_id, 'X901'), 0); v_gap text; v_unfunded text;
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
  SELECT string_agg(s.batch_id::text, ', ' ORDER BY s.approved_at, s.batch_id) INTO v_unfunded
    FROM vr.settlement_batch s WHERE s.book_id = p_book.book_id AND vr.unfunded_receipt(s);
  IF v_unfunded IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a settlement committed after the backup is not in the ledger yet (batch %s); it stays frozen until the money it '
      'took is recognised and its receipt is presented again', v_unfunded);
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and the new command belongs to one purpose group; the
-- replaced functions keep their grants. As in 0012 and 0020, the merchant-facing and service groups read a receipt
-- column by column, and the new columns name no one.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr.unfunded_receipt(vr.settlement_batch),
                           vr_api.reconstruct_settlement(text, uuid, uuid, text, uuid[], text[], bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.reconstruct_settlement(text, uuid, uuid, text, uuid[], text[], bigint)
  TO vr_rt_reconciliation;
GRANT SELECT (kind, batch_id, obligation_ids, settlement_lines) ON vr.recovery_receipt
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
