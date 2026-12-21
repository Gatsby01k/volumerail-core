-- 0036 — A settlement batch approved after the backup is reconstructed by two people in finance from its receipt and the
-- records of its approval. Until then nobody decides its proposal, if the backup holds one.
--
-- Source: the runbook of a restore (RB05), "Reconstruct missing identities and journals with original recognition keys"
-- and "Reconcile every affected funding/obligation position"; the recovery targets, "recovery may require reconstructing
-- missing facts from provider statements, merchant records and immutable dispatch receipts"; the validation strategy,
-- where what a backup does not hold remains "fail-closed pending approved reconstruction"; the adjustment workflow of a
-- "finance maker + independent checker", "No freeform balance overwrite; two distinct actors; digest/expiry/single use";
-- the merchant settlement workflow, "immutable batch digest".
--
-- Before this migration the receipt of a settlement whose batch the backup lacks froze its perimeter for good (0032):
-- the batch had been approved after the backup, and no approved reconstruction brought it back. If the backup held the
-- batch's proposal, still undecided, finance could reject it, or its maker withdraw it, while the recovery ran, although
-- the lost primary had approved and committed it.
--
--   * propose_batch_reconstruction (purpose finance) takes a settlement receipt that was a MISSING_IDENTITY and the
--     facts of the batch's proposal that it does not carry, from finance's records: the destination version, the due
--     date, and the reason, the evidence, the maker and the expiry of the batch. The kernel builds the batch's proposal
--     from them and from the receipt, its lines and its epoch included, as propose_settlement_batch records one. Its
--     digest must be the one that the receipt names (VR409), so nobody can make up a line, a destination or a maker.
--     If the backup holds that proposal, it must be undecided and the same (VR412).
--   * approve_batch_reconstruction (purpose finance, a person other than the maker) approves the exact digest of the
--     reconstruction, once, before its expiry and under the authority epoch it names (0031). The batch comes back under
--     its original id, with its proposal, and is committed as commit_settlement commits one: its original obligations,
--     and their journals (J13) under their original recognition keys, as for a settlement rebuilt from its receipt
--     (0032), which now records it in the same place.
--   * Who approved the batch on the lost primary, the receipt does not say, and the kernel does not guess. The batch's
--     proposal is decided RECONSTRUCTED: no checker and no result, only the reconstruction whose approval names the
--     batch as its result, which the table requires. A proposal that the backup lacked comes back without its maker's
--     login, which the receipt does not name either: the table takes a proposal without one only as the batch that a
--     receipt showed missing. Its maker is the person that the digest names.
--   * It happened, so nothing that could refuse a new settlement is asked: a pause, a freeze, the destination in force,
--     its cooling, the expiry of the batch's approval. What it rested on must be in the ledger again, though: the
--     destination version (VR412) and the batch's maker (VR412) in the restored registry, and the money. A book with
--     less available than the batch took refuses the approval (VR402), and the proposal stays open.
--   * A batch proposal that the backup holds is decided by nobody while the receipt inventory is open, if it was made
--     before the recovery: its batch may have been approved and committed on the lost primary (VR423). Once a receipt
--     shows that, only its reconstruction decides it (VR423). A rejection and a withdrawal of a batch proposal take the
--     epoch first, as a cancellation of a batch does (0032), so a recovery declared at the same time waits for them or
--     is seen by them.
--   * A perimeter frozen by such a receipt is unfrozen by two people (0013) once the ledger holds exactly the batch that
--     the receipt names. A batch under one of its identities that is not that one is a contradiction and keeps the
--     perimeter frozen, as a CONFLICT does.
--
-- Not here: a reconstruction of configuration, a destination version or a person among it, which the restored registry
-- must hold; a receipt that was lost itself; who approved a batch on the lost primary; a receipt that contradicts the
-- proposal that the backup holds, whose reconstruction is refused (VR412) and whose perimeter stays frozen; what the
-- bank had confirmed on the lost primary, which is registered and allocated again from its evidence (0032).

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by nine actions. A reconstruction of a batch names the receipt, the batch's lines
-- and destination version, and the facts of the batch's proposal that the receipt does not carry.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE',
                                                                  'PAYOUT_LIMITS', 'SETTLEMENT_BATCH',
                                                                  'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION')),
  DROP CONSTRAINT approval_proposal_shape,
  DROP CONSTRAINT approval_proposal_settlement_batch,
  DROP CONSTRAINT approval_proposal_order,
  ADD COLUMN batch_maker_person_id uuid REFERENCES vr.person,
  ADD COLUMN batch_reason text CHECK (length(batch_reason) BETWEEN 3 AND 500),
  ADD COLUMN batch_evidence_ref text CHECK (length(batch_evidence_ref) BETWEEN 3 AND 300),
  ADD COLUMN batch_expires_at timestamptz,
  ALTER COLUMN maker_login DROP NOT NULL,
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
    ELSE false
  END),
  -- A batch and its reconstruction name a destination version, lines and a due date; the amount is the total of the
  -- lines, as in 0024.
  ADD CONSTRAINT approval_proposal_settlement_batch CHECK (CASE WHEN action IN ('SETTLEMENT_BATCH', 'BATCH_RECONSTRUCTION')
    THEN num_nonnulls(settlement_destination_id, settlement_lines, settlement_due_at) = 3
         AND coalesce(amount = vr.settlement_lines_total(settlement_lines), false)
    ELSE num_nonnulls(settlement_destination_id, settlement_lines, settlement_due_at) = 0
  END),
  -- A reconstruction names the receipt it answers. One of an order names the facts of the order (0035), one of a batch
  -- those of the batch's proposal.
  ADD CONSTRAINT approval_proposal_receipt_named
    CHECK ((recovery_receipt_id IS NOT NULL) = (action IN ('ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION'))),
  ADD CONSTRAINT approval_proposal_order CHECK (CASE WHEN action = 'ORDER_RECONSTRUCTION'
    THEN num_nonnulls(order_direction, order_merchant_ref, order_fee_cap, order_method, order_beneficiary_digest) = 5
         AND (order_direction = 'REFUND') = (order_collection_id IS NOT NULL)
    ELSE num_nonnulls(order_direction, order_merchant_ref, order_fee_cap, order_method, order_beneficiary_digest,
                      order_collection_id) = 0
  END),
  ADD CONSTRAINT approval_proposal_batch CHECK (CASE WHEN action = 'BATCH_RECONSTRUCTION'
    THEN num_nonnulls(batch_maker_person_id, batch_reason, batch_evidence_ref, batch_expires_at) = 4
    ELSE num_nonnulls(batch_maker_person_id, batch_reason, batch_evidence_ref, batch_expires_at) = 0
  END);
COMMENT ON COLUMN vr.approval_proposal.maker_login IS
  'The login through which the maker proposed. None only for the proposal of a batch that a receipt showed missing: it was made on the lost primary, and the receipt does not name the login (vr.require_maker_login).';
COMMENT ON COLUMN vr.approval_proposal.batch_maker_person_id IS
  'A batch''s reconstruction: the person who proposed the batch, from finance''s records. The receipt''s digest covers it.';

-- As 0005 required, a proposal names the login it was made through. The proposal of a batch that a receipt showed
-- missing was made on the lost primary, through a login that the receipt does not name: the table takes it without one,
-- and only with the id, the book, the lines, the total, the digest and the epoch that the receipt names.
CREATE FUNCTION vr.require_maker_login() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.maker_login IS NULL
     AND NOT (NEW.action = 'SETTLEMENT_BATCH' AND EXISTS (
       SELECT 1 FROM vr.recovery_receipt r
        WHERE r.tenant_id = NEW.tenant_id AND r.book_id = NEW.book_id AND r.kind = 'SETTLEMENT'
          AND r.batch_id = NEW.proposal_id AND r.settlement_lines = NEW.settlement_lines AND r.amount = NEW.amount
          AND r.payload_digest = NEW.payload_digest AND r.authorization_epoch = NEW.authorization_epoch
          AND r.outcome = 'MISSING_IDENTITY')) THEN
    RAISE EXCEPTION USING ERRCODE = 'not_null_violation', SCHEMA = 'vr', TABLE = 'approval_proposal',
      COLUMN = 'maker_login',
      MESSAGE = 'a proposal names the login of its maker; only a batch that a receipt showed missing comes back without it';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER maker_login BEFORE INSERT ON vr.approval_proposal FOR EACH ROW EXECUTE FUNCTION vr.require_maker_login();

-- ---------------------------------------------------------------------------------------------
-- A decision lost with the primary: the batch's proposal is decided by the reconstruction that brought the batch back
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_consumption
  ADD COLUMN reconstruction_proposal_id uuid,
  DROP CONSTRAINT approval_consumption_decision_check,
  ADD CONSTRAINT approval_consumption_decision_check
    CHECK (decision IN ('APPROVED', 'REJECTED', 'WITHDRAWN', 'RECONSTRUCTED')),
  -- A checker approves or rejects; the maker withdraws (0028). A decision that was lost with the primary names neither.
  DROP CONSTRAINT approval_consumption_decided_by,
  ADD CONSTRAINT approval_consumption_decided_by CHECK (CASE decision
    WHEN 'WITHDRAWN' THEN num_nonnulls(checker_login, checker_person_id) = 0
                          AND num_nonnulls(withdrawn_by_login, withdrawn_by_person_id) = 2
    WHEN 'RECONSTRUCTED' THEN num_nonnulls(checker_login, checker_person_id, withdrawn_by_login,
                                           withdrawn_by_person_id) = 0
    ELSE num_nonnulls(checker_login, checker_person_id) = 2
         AND num_nonnulls(withdrawn_by_login, withdrawn_by_person_id) = 0
  END),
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
             WHEN 'RECONSTRUCTED' THEN num_nonnulls(result_journal_id, result_destination_id, result_control_change_id,
                                                    result_limit_change_id, result_batch_id, rejection_reason,
                                                    withdrawal_reason) = 0
           END, false)
           AND (decision = 'RECONSTRUCTED') = (reconstruction_proposal_id IS NOT NULL)),
  -- What a reconstructed decision must repeat of the approval that brought its batch back (below).
  ADD CONSTRAINT approval_consumption_batch_key UNIQUE (tenant_id, proposal_id, result_batch_id),
  -- A batch's proposal is decided RECONSTRUCTED only by the approved reconstruction whose result is that batch.
  ADD CONSTRAINT approval_consumption_reconstruction
    FOREIGN KEY (tenant_id, reconstruction_proposal_id, proposal_id)
    REFERENCES vr.approval_consumption (tenant_id, proposal_id, result_batch_id);
COMMENT ON COLUMN vr.approval_consumption.decision IS
  'APPROVED: a checker approved the proposal, which produced exactly one result. REJECTED: a checker refused it, with a reason, and nothing resulted. WITHDRAWN: its maker took it back, with a reason, and nothing resulted. RECONSTRUCTED: a batch''s proposal whose approval was lost with the primary; the approved reconstruction that brought the batch back decided it, and who approved the batch is not known.';
COMMENT ON COLUMN vr.approval_consumption.reconstruction_proposal_id IS
  'A RECONSTRUCTED decision: the reconstruction whose approval brought the batch back (approval_consumption_reconstruction).';

-- Canonical digest of the exact reconstruction of a batch, as vr.reconstruction_digest is for an order's (0035).
CREATE FUNCTION vr.batch_reconstruction_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'receipt_id', p.recovery_receipt_id, 'asset_id', p.asset_id, 'destination_id', p.settlement_destination_id,
    'destination_digest', p.destination_digest, 'destination_country', p.destination_country,
    'destination_version', p.destination_version,
    'lines', (SELECT jsonb_agg(u.x::text ORDER BY u.n) FROM unnest(p.settlement_lines) WITH ORDINALITY AS u (x, n)),
    'total', p.amount::text,
    'due_at_ms', (extract(epoch FROM p.settlement_due_at) * 1000)::bigint::text,
    'batch_reason', p.batch_reason, 'batch_evidence_ref', p.batch_evidence_ref,
    'batch_maker_person_id', p.batch_maker_person_id,
    'batch_expires_at_ms', (extract(epoch FROM p.batch_expires_at) * 1000)::bigint::text,
    'reason', p.reason, 'evidence_ref', p.evidence_ref, 'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- As in 0035, with the new action.
CREATE OR REPLACE FUNCTION vr.proposing_purpose(p_action text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  CASE p_action
    WHEN 'INVOICE_REVERSAL', 'PREFUND_CORRECTION', 'SETTLEMENT_DESTINATION', 'SETTLEMENT_BATCH',
         'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION' THEN RETURN 'finance';
    WHEN 'TENANT_RESUME', 'BOOK_UNFREEZE', 'PAYOUT_LIMITS' THEN RETURN 'operations';
  END CASE;
END $$;

-- ---------------------------------------------------------------------------------------------
-- One place records a settlement that a receipt shows: rebuilt from it (0032) or reconstructed by approval
-- ---------------------------------------------------------------------------------------------

-- The commit of a batch that the ledger holds as approved, recorded from its receipt: exactly what commit_settlement
-- records (0030), under the original obligations and their recognition keys, so the lost journals, if they ever
-- reappear, are the same ones (same key, same payload), never a second settlement. p_source says where the events come
-- from. The caller holds the locks of the book and the batch.
CREATE FUNCTION vr.rebuild_settlement(p_tenant uuid, p_book vr.book, p_batch_id uuid, p_obligation_ids uuid[],
                                      p_receipt_ref text, p_source jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  b vr.settlement_batch; q vr.approval_proposal; d vr.settlement_destination; v_debtor uuid; v_journal uuid;
  v_source jsonb := jsonb_build_object('reconstructed_from', p_receipt_ref) || p_source; v_lines jsonb := '[]';
BEGIN
  SELECT * INTO STRICT b FROM vr.settlement_batch WHERE batch_id = p_batch_id;
  SELECT * INTO STRICT q FROM vr.approval_proposal WHERE proposal_id = p_batch_id;
  SELECT * INTO STRICT d FROM vr.settlement_destination WHERE destination_id = b.settlement_destination_id;
  SELECT f.fund_holder_party_id INTO STRICT v_debtor FROM vr.funding_perimeter f WHERE f.perimeter_id = p_book.perimeter_id;
  FOR i IN 1 .. cardinality(q.settlement_lines) LOOP
    v_journal := vr.post_journal(p_tenant, p_book.book_id, 'J13', 'settlement:' || p_obligation_ids[i],
      ARRAY['P140', 'M200', 'P100', 'M240'], ARRAY['D', 'D', 'C', 'C'],
      ARRAY[q.settlement_lines[i], q.settlement_lines[i], q.settlement_lines[i], q.settlement_lines[i]],
      p_reference => p_obligation_ids[i], p_evidence_ref => 'settlement-receipt:' || p_receipt_ref);
    BEGIN
      INSERT INTO vr.obligation (obligation_id, tenant_id, book_id, kind, creditor_party_id, debtor_party_id, asset_id,
                                 amount, bank_destination_ref, settlement_destination_id, source_journal_id,
                                 settlement_batch_id, batch_line)
      VALUES (p_obligation_ids[i], p_tenant, p_book.book_id, 'MERCHANT_SETTLEMENT', p_book.merchant_party_id, v_debtor,
              p_book.asset_id, q.settlement_lines[i], d.destination_digest, d.destination_id, v_journal, b.batch_id, i);
    EXCEPTION WHEN unique_violation THEN
      -- Not this tenant's, or the receipt would have been a conflict: a made-up id, refused without saying whose.
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'an obligation id of this receipt is already in use';
    END;
    v_lines := v_lines || jsonb_build_object('line', i, 'obligation_id', p_obligation_ids[i], 'journal_id', v_journal,
                                             'amount', q.settlement_lines[i]::text, 'state', 'OPEN');
    PERFORM vr.emit(p_tenant, 'settlement.committed', 'obligation', p_obligation_ids[i],
                    v_source || jsonb_build_object(
                      'obligation_id', p_obligation_ids[i], 'amount', q.settlement_lines[i]::text,
                      'destination_id', d.destination_id, 'destination_version', d.version,
                      'batch_id', b.batch_id, 'line', i));
  END LOOP;
  UPDATE vr.settlement_batch SET state = 'COMMITTED', committed_at = now(), updated_at = now()
   WHERE batch_id = b.batch_id;
  PERFORM vr.emit(p_tenant, 'settlement_batch.committed', 'settlement_batch', b.batch_id,
                  v_source || jsonb_build_object(
                    'batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text,
                    'lines', cardinality(q.settlement_lines), 'destination_id', d.destination_id,
                    'destination_version', d.version));
  RETURN v_lines;
END $$;

-- As in 0032, with the settlement recorded by vr.rebuild_settlement.
CREATE OR REPLACE FUNCTION vr_api.reconstruct_settlement(
  p_receipt_ref text, p_perimeter_id uuid, p_batch_id uuid, p_payload_digest text,
  p_obligation_ids uuid[], p_amounts text[], p_authorization_epoch bigint
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  v_recovery vr.recovery; v_book vr.book; b vr.settlement_batch; p vr.approval_proposal;
  v_prior vr.recovery_receipt; v_lines numeric[] := ARRAY[]::numeric[]; v_amount text; v_total numeric;
  v_recorded uuid[]; v_available numeric; v_hash text; v_again boolean; v_recovery_id uuid; v_outcome text;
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
    -- Exactly what commit_settlement records, under the original ids (vr.rebuild_settlement).
    PERFORM vr.rebuild_settlement(c.tenant_id, v_book, b.batch_id, p_obligation_ids, p_receipt_ref,
                                  jsonb_build_object('recovery_id', v_recovery_id));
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
-- The reconstruction (finance): one person proposes, another approves
-- ---------------------------------------------------------------------------------------------

-- What the ledger holds of the batch that a settlement receipt names: NULL if none of its identities, true if exactly
-- the batch that the receipt names, committed, with its lines, its obligations and its epoch, false if another one or
-- that one otherwise (as reconstruct_settlement looks, 0032).
CREATE FUNCTION vr.receipt_batch_held(r vr.recovery_receipt) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT bool_or(s.batch_id = r.batch_id AND s.book_id = r.book_id AND s.payload_digest = r.payload_digest
                 AND s.state IN ('COMMITTED', 'PARTIAL', 'RECEIVED')
                 AND q.settlement_lines = r.settlement_lines
                 AND q.authorization_epoch IS NOT DISTINCT FROM r.authorization_epoch
                 AND ARRAY(SELECT o.obligation_id FROM vr.obligation o
                            WHERE o.settlement_batch_id = s.batch_id ORDER BY o.batch_line) = r.obligation_ids)
    FROM vr.settlement_batch s JOIN vr.approval_proposal q ON q.proposal_id = s.batch_id
   WHERE s.tenant_id = r.tenant_id
     AND (s.batch_id = r.batch_id
          OR s.batch_id IN (SELECT o.settlement_batch_id FROM vr.obligation o
                             WHERE o.tenant_id = r.tenant_id AND o.obligation_id = ANY (r.obligation_ids)))
$$;

-- The receipt of a batch that the ledger still lacks. If the backup holds the batch's proposal, it is the one that the
-- receipt names, and undecided.
CREATE FUNCTION vr.require_missing_batch(r vr.recovery_receipt) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE q vr.approval_proposal;
BEGIN
  IF r.kind <> 'SETTLEMENT' OR r.outcome <> 'MISSING_IDENTITY' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'only the receipt of a settlement batch that the backup lacks is reconstructed by approval; this %s receipt was %s',
      lower(r.kind), r.outcome);
  END IF;
  IF vr.receipt_batch_held(r) IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the ledger already holds a batch under this receipt''s identities';
  END IF;
  SELECT * INTO q FROM vr.approval_proposal WHERE proposal_id = r.batch_id;
  IF FOUND AND (q.action <> 'SETTLEMENT_BATCH' OR q.book_id <> r.book_id OR q.payload_digest <> r.payload_digest
                OR vr.settlement_batch_digest(q) <> q.payload_digest
                OR EXISTS (SELECT 1 FROM vr.approval_consumption a WHERE a.proposal_id = q.proposal_id)) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the backup holds the batch''s proposal decided or with other facts: the receipt contradicts it';
  END IF;
END $$;

-- The proposal of the batch that a reconstruction brings back: the facts it names and those of the receipt, as
-- propose_settlement_batch records them (0030). Nobody knows its maker's login.
CREATE FUNCTION vr.reconstructed_batch(p vr.approval_proposal, r vr.recovery_receipt) RETURNS vr.approval_proposal
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE q vr.approval_proposal;
BEGIN
  q.proposal_id := r.batch_id;
  q.tenant_id := p.tenant_id;
  q.book_id := p.book_id;
  q.action := 'SETTLEMENT_BATCH';
  q.asset_id := p.asset_id;
  q.amount := r.amount;
  q.settlement_lines := r.settlement_lines;
  q.settlement_destination_id := p.settlement_destination_id;
  q.destination_digest := p.destination_digest;
  q.destination_country := p.destination_country;
  q.destination_version := p.destination_version;
  q.settlement_due_at := p.settlement_due_at;
  q.reason := p.batch_reason;
  q.evidence_ref := p.batch_evidence_ref;
  q.maker_person_id := p.batch_maker_person_id;
  q.authorization_epoch := r.authorization_epoch;
  q.expires_at := p.batch_expires_at;
  q.payload_digest := vr.settlement_batch_digest(q);
  q.created_at := clock_timestamp();
  RETURN q;
END $$;

CREATE FUNCTION vr_api.propose_batch_reconstruction(
  p_receipt_id uuid, p_destination_id uuid, p_due_at timestamptz, p_batch_reason text, p_batch_evidence_ref text,
  p_batch_maker_person_id uuid, p_batch_expires_at timestamptz, p_reason text, p_evidence_ref text, p_ttl_seconds integer
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  r vr.recovery_receipt; d vr.settlement_destination; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  IF num_nonnulls(p_destination_id, p_due_at, p_batch_maker_person_id, p_batch_expires_at) < 4 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a reconstruction names the batch''s destination version, due date, maker and expiry';
  END IF;

  p.authorization_epoch := vr.lock_epoch();
  SELECT * INTO r FROM vr.recovery_receipt WHERE receipt_id = p_receipt_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'receipt is not in the caller''s scope';
  END IF;
  PERFORM vr.require_missing_batch(r);
  -- Any approved version of the book's allowlist, in force or not: the batch named the one in force when it was made.
  SELECT * INTO d FROM vr.settlement_destination
   WHERE destination_id = p_destination_id AND book_id = r.book_id AND status = 'APPROVED';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the batch''s destination version is not in the restored registry of its book';
  END IF;

  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := r.book_id;
  p.action := 'BATCH_RECONSTRUCTION';
  p.recovery_receipt_id := r.receipt_id;
  SELECT b.asset_id INTO STRICT p.asset_id FROM vr.book b WHERE b.book_id = r.book_id;
  p.amount := r.amount;
  p.settlement_lines := r.settlement_lines;
  p.settlement_destination_id := d.destination_id;
  p.destination_digest := d.destination_digest;
  p.destination_country := d.country;
  p.destination_version := d.version;
  p.settlement_due_at := date_trunc('milliseconds', p_due_at);
  p.batch_reason := p_batch_reason;
  p.batch_evidence_ref := p_batch_evidence_ref;
  p.batch_maker_person_id := p_batch_maker_person_id;
  p.batch_expires_at := date_trunc('milliseconds', p_batch_expires_at);
  -- The facts are those of the batch that was approved, or the receipt names another digest.
  IF (vr.reconstructed_batch(p, r)).payload_digest <> r.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = 'these facts do not give the payload digest that the receipt names: one of them is not what was approved';
  END IF;
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.batch_reconstruction_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION
    WHEN check_violation OR not_null_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422',
        MESSAGE = 'a reconstruction needs the batch''s reason of 3-500 characters and evidence reference of 3-300, and '
                  'a reason and an evidence reference of its own, as long';
    WHEN foreign_key_violation THEN
      -- The digest names the maker, so the receipt says who it was; the restored registry does not know them.
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the batch''s maker is not in the restored registry';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'batch_id', r.batch_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'batch_id', r.batch_id, 'total', p.amount::text,
                            'destination_version', p.destination_version);
END $$;

CREATE FUNCTION vr_api.approve_batch_reconstruction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; q vr.approval_proposal; v_epoch bigint; v_book vr.book; r vr.recovery_receipt;
  v_restored boolean; v_available numeric; v_lines jsonb;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'BATCH_RECONSTRUCTION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a batch reconstruction', p.action);
  END IF;
  SELECT * INTO STRICT r FROM vr.recovery_receipt WHERE receipt_id = p.recovery_receipt_id;
  -- Lock order: epoch → tenant → book → the batch's proposal → this proposal. The batch itself is new.
  v_epoch := vr.lock_epoch();
  PERFORM vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, p.book_id);
  PERFORM 1 FROM vr.approval_proposal WHERE proposal_id = r.batch_id FOR UPDATE;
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.batch_reconstruction_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  PERFORM vr.require_missing_batch(r);
  -- The batch's proposal as it was made: as the backup holds it, or rebuilt from the facts and the receipt.
  SELECT * INTO q FROM vr.approval_proposal WHERE proposal_id = r.batch_id;
  v_restored := FOUND;
  IF NOT v_restored THEN
    q := vr.reconstructed_batch(p, r);
  END IF;
  IF q.payload_digest <> r.payload_digest OR (vr.reconstructed_batch(p, r)).payload_digest <> r.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the reconstructed batch is not the one that the receipt names';
  END IF;

  -- What the batch rested on must be in the ledger again. The refusal leaves the proposal open.
  v_available := least(vr.balance_of(v_book.book_id, 'P100'), vr.balance_of(v_book.book_id, 'M200'));
  IF v_available < q.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402', MESSAGE = format(
      'the book has %s available and the batch took %s; recognise the credit it was paid from, then approve again',
      v_available, q.amount);
  END IF;

  BEGIN
    IF NOT v_restored THEN
      INSERT INTO vr.approval_proposal VALUES (q.*);
    END IF;
    INSERT INTO vr.settlement_batch (batch_id, tenant_id, book_id, settlement_destination_id, total, due_at,
                                     payload_digest, expires_at)
    VALUES (q.proposal_id, c.tenant_id, v_book.book_id, q.settlement_destination_id, q.amount, q.settlement_due_at,
            q.payload_digest, q.expires_at);
  EXCEPTION WHEN unique_violation THEN
    -- Another tenant's proposal or batch under this id: a made-up id, refused without saying whose.
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the id of this batch is already in use';
  END;
  v_lines := vr.rebuild_settlement(c.tenant_id, v_book, q.proposal_id, r.obligation_ids, r.receipt_ref,
                                   jsonb_build_object('recovery_id', r.recovery_id, 'proposal_id', p.proposal_id));
  BEGIN
    INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_batch_id)
    VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, q.proposal_id);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this approval was already consumed';
  END;
  -- Who approved the batch on the lost primary is not known: its proposal is decided by this reconstruction.
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, decision, reconstruction_proposal_id)
  VALUES (q.proposal_id, c.tenant_id, 'RECONSTRUCTED', p_proposal_id);
  RETURN jsonb_build_object('batch_id', q.proposal_id, 'state', 'COMMITTED', 'total', q.amount::text,
                            'destination_id', q.settlement_destination_id,
                            'destination_version', q.destination_version, 'lines', v_lines);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Nobody decides a batch proposal whose batch the lost primary may have approved and committed
-- ---------------------------------------------------------------------------------------------

-- A batch proposal that the backup holds is decided by nobody while its batch may have been approved and committed on
-- the lost primary: until the receipt inventory is complete if it was made before the recovery, and for good once a
-- receipt shows it, which only its reconstruction answers. A proposal from before 0030 names no epoch and counts as
-- older. The caller holds the epoch.
CREATE FUNCTION vr.require_batch_decidable(p vr.approval_proposal) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p.action <> 'SETTLEMENT_BATCH' THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM vr.recovery_receipt r
              WHERE r.tenant_id = p.tenant_id AND r.kind = 'SETTLEMENT' AND r.batch_id = p.proposal_id
                AND r.outcome = 'MISSING_IDENTITY') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'a receipt shows that this batch was approved and committed after the backup; two people in finance '
                'reconstruct it, and nobody decides its proposal';
  END IF;
  IF vr.restored_pending_inventory(coalesce(p.authorization_epoch, 0)) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'this batch proposal was restored from a backup, and its batch may have been approved and committed after '
                'it; it is not decided before the recovery''s receipt inventory is complete';
  END IF;
END $$;

-- As in 0028, and a batch proposal only while nothing shows that its batch may have settled.
CREATE OR REPLACE FUNCTION vr.withdraw_proposal(p_purpose text, p_proposal_id uuid, p_payload_digest text, p_reason text)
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
  -- A batch proposal takes the epoch first, as a cancellation of a batch does (0032): a recovery declared now waits
  -- for this withdrawal or is seen by it.
  IF p.action = 'SETTLEMENT_BATCH' THEN
    PERFORM vr.lock_epoch();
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
  PERFORM vr.require_batch_decidable(p);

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

-- As in 0028, and only while nothing shows that the batch may have settled.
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
  -- The epoch first, as a cancellation of a batch takes it (0032): a recovery declared now waits for this rejection or
  -- is seen by it.
  PERFORM vr.lock_epoch();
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
  PERFORM vr.require_batch_decidable(p);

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

-- ---------------------------------------------------------------------------------------------
-- No unfreeze while a batch is missing
-- ---------------------------------------------------------------------------------------------

-- As in 0035. A missing batch keeps the perimeter frozen only until it is reconstructed, as a missing order does. A
-- conflict stays as it was, and so does a receipt of a missing batch or order that the ledger now contradicts.
CREATE OR REPLACE FUNCTION vr.require_unfreezable(p_book vr.book) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_deficit numeric := coalesce(vr.balance_of(p_book.book_id, 'X901'), 0);
  v_gap text; v_missing text; v_batches text; v_waiting text; v_unfunded text;
BEGIN
  IF p_book.restriction_state <> 'FROZEN' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the funding perimeter is not frozen';
  END IF;
  IF v_deficit > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'the funding perimeter has a deficit of %s; it stays frozen until a loss allocation, which P0 does not implement',
      v_deficit);
  END IF;
  SELECT string_agg(DISTINCT g.kind, ', ' ORDER BY g.kind) INTO v_gap
    FROM (SELECT f.kind FROM vr.financial_incident f
           WHERE f.book_id = p_book.book_id AND f.kind = 'RECOVERY_CONFLICT'
          UNION ALL
          SELECT 'RECOVERY_CONFLICT' FROM vr.recovery_receipt r
           WHERE r.book_id = p_book.book_id AND r.outcome = 'MISSING_IDENTITY'
             AND NOT (CASE r.kind WHEN 'SETTLEMENT' THEN vr.receipt_batch_held(r)
                                  ELSE vr.receipt_order_held(r) END)) AS g;
  IF v_gap IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a recovery found a gap in this funding perimeter (%s): a receipt that contradicts the ledger; it stays frozen '
      'until an approved reconstruction, which P0 does not implement for it', v_gap);
  END IF;
  SELECT string_agg(format('order %s of receipt %s', r.order_id, r.receipt_ref), ', ' ORDER BY r.recorded_at, r.receipt_id)
    INTO v_missing FROM vr.recovery_receipt r
   WHERE r.book_id = p_book.book_id AND r.kind = 'DISPATCH' AND r.outcome = 'MISSING_IDENTITY'
     AND vr.receipt_order_held(r) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'an order sent after the backup is missing from the ledger (%s); it stays frozen until two people in finance '
      'reconstruct the order', v_missing);
  END IF;
  SELECT string_agg(format('batch %s of receipt %s', r.batch_id, r.receipt_ref), ', ' ORDER BY r.recorded_at, r.receipt_id)
    INTO v_batches FROM vr.recovery_receipt r
   WHERE r.book_id = p_book.book_id AND r.kind = 'SETTLEMENT' AND r.outcome = 'MISSING_IDENTITY'
     AND vr.receipt_batch_held(r) IS NULL;
  IF v_batches IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a settlement batch committed after the backup is missing from the ledger (%s); it stays frozen until two people '
      'in finance reconstruct the batch', v_batches);
  END IF;
  SELECT string_agg(DISTINCT o.movement_ref, ', ') INTO v_waiting
    FROM vr.financial_incident f JOIN vr.observation o ON o.observation_id = f.observation_id
   WHERE f.book_id = p_book.book_id AND f.kind = 'RECOVERY_PENDING_DEBIT'
     AND NOT EXISTS (SELECT 1 FROM vr.external_movement m
                      WHERE m.perimeter_id = o.perimeter_id AND m.movement_ref = o.movement_ref);
  IF v_waiting IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a debit that waited for its order is not in the ledger yet (movement %s); it stays frozen until that evidence is '
      'presented again', v_waiting);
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
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to one purpose group; the
-- replaced functions keep their grants. As in 0012 and 0020, the merchant-facing and service groups read the approval
-- envelope column by column: the new columns, except the one that names a person.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  vr.require_maker_login(),
  vr.batch_reconstruction_digest(vr.approval_proposal),
  vr.rebuild_settlement(uuid, vr.book, uuid, uuid[], text, jsonb),
  vr.receipt_batch_held(vr.recovery_receipt),
  vr.require_missing_batch(vr.recovery_receipt),
  vr.reconstructed_batch(vr.approval_proposal, vr.recovery_receipt),
  vr.require_batch_decidable(vr.approval_proposal),
  vr_api.propose_batch_reconstruction(uuid, uuid, timestamptz, text, text, uuid, timestamptz, text, text, integer),
  vr_api.approve_batch_reconstruction(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  vr_api.propose_batch_reconstruction(uuid, uuid, timestamptz, text, text, uuid, timestamptz, text, text, integer),
  vr_api.approve_batch_reconstruction(uuid, text) TO vr_rt_finance;
GRANT SELECT (batch_reason, batch_evidence_ref, batch_expires_at) ON vr.approval_proposal
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT (reconstruction_proposal_id) ON vr.approval_consumption
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

-- As in 0035: every action of the envelope is withdrawn by the purpose group whose command proposes it.
DO $$
DECLARE v_unknown text;
BEGIN
  SELECT string_agg(a.action, ', ' ORDER BY a.action) INTO v_unknown
    FROM (SELECT m[1] AS action FROM pg_constraint k, regexp_matches(pg_get_constraintdef(k.oid), '''([A-Z_]+)''', 'g') AS m
           WHERE k.conrelid = 'vr.approval_proposal'::regclass AND k.conname = 'approval_proposal_action_check') AS a
    LEFT JOIN (VALUES ('INVOICE_REVERSAL', 'propose_invoice_reversal'),
                      ('PREFUND_CORRECTION', 'propose_prefund_correction'),
                      ('SETTLEMENT_DESTINATION', 'propose_settlement_destination'),
                      ('SETTLEMENT_BATCH', 'propose_settlement_batch'),
                      ('ORDER_RECONSTRUCTION', 'propose_order_reconstruction'),
                      ('BATCH_RECONSTRUCTION', 'propose_batch_reconstruction'),
                      ('TENANT_RESUME', 'propose_resume'),
                      ('BOOK_UNFREEZE', 'propose_unfreeze'),
                      ('PAYOUT_LIMITS', 'propose_payout_limits')) AS m (action, proposer) USING (action)
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace
      WHERE n.nspname = 'vr_api' AND f.proname = m.proposer
        AND has_function_privilege('vr_rt_' || vr.proposing_purpose(a.action), f.oid, 'EXECUTE'));
  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION '0036: not withdrawn by the purpose group that proposes it: %', v_unknown;
  END IF;
END $$;
