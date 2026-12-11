-- 0035 — An order accepted after the backup is reconstructed by two people in finance from its dispatch receipt. Until
-- then a debit of it waits; it is not booked as an unexplained one.
--
-- Source: the runbook of a restore (RB05), "Reconstruct missing identities and journals with original recognition keys"
-- and "Reconcile every affected funding/obligation position"; the recovery targets, "recovery may require reconstructing
-- missing facts from provider statements, merchant records and immutable dispatch receipts"; what it has not established,
-- "missing-order or missing-config recovery must fail closed pending approved reconstruction"; the adjustment workflow
-- of a "finance maker + independent checker", "No freeform balance overwrite; two distinct actors; digest/expiry/single
-- use" and "Cannot self-check; failed execution retains proposal and no financial effect"; the approval envelope,
-- "Checkers see exact destination, amount, reason and exposure, not a vague 'approve action' screen".
--
-- Before this migration the receipt of an order that the backup lacks froze its perimeter for good (0008, 0013): there
-- was no approved reconstruction. The order's debit was booked as an unexplained external one (X01), so the order could
-- not have come back afterwards without counting that debit twice.
--
--   * propose_order_reconstruction (purpose finance) takes a receipt that was a MISSING_IDENTITY and the facts that it
--     does not carry, from the merchant's records: the direction, the merchant's reference and the fee cap, and for a
--     payout its method and beneficiary, for a refund its original payment. The kernel builds the instruction's payload
--     from them as an acceptance does. Its digest must be the one that the receipt names (VR409), so nobody can make up
--     an amount, a destination or a fee cap.
--   * The digest does not cover the merchant's reference, so the proposal shows it to the checker. It matters: a
--     merchant that repeats the request under the same reference is refused (VR409) instead of paying twice.
--   * approve_order_reconstruction (purpose finance, a person other than the maker) approves the exact digest of the
--     proposal, once, before its expiry and under the authority epoch it names (0031). The order comes back under the
--     original order, instruction and provider ids, with the journals of its acceptance (J05) and dispatch (J06) under
--     their original recognition keys, and is UNKNOWN until its evidence, as an order rebuilt from its receipt is (0008).
--   * It happened, so nothing that could refuse a new payment is asked: a pause, a freeze, the roles, the limits, a
--     review. Its instruction names no role versions: it was accepted on the lost primary, under versions that the
--     restored registry may not hold. The table takes an instruction without them only as the one that a receipt showed
--     missing. What the order rested on must be in the ledger again, though. A book with less available than the order
--     reserved (VR402), and a refund whose original payment is not recognised or not released (VR412) or has no such
--     remainder (VR402), refuse the approval. The proposal stays open, to be approved once the missing evidence is
--     recognised.
--   * A debit of an execution that the ledger does not know, a payment or a fee, is no longer an exception while its
--     order may still come back: while the receipt inventory is open, and afterwards while a receipt shows that order
--     missing. It freezes the perimeter, opens an incident and is presented again later (PENDING_RECONSTRUCTION). Then
--     it is the order's execution or fee or, without any receipt, an unexplained debit as before. Two people do not
--     unfreeze a perimeter before such a debit is in the ledger (VR423).
--   * A perimeter frozen by such a receipt is unfrozen by two people (0013) once the ledger holds exactly the instruction
--     that the receipt names. A CONFLICT, and a settlement batch that the backup lacks, keep it frozen as before, and so
--     does a second receipt of the order that contradicts the one it was reconstructed from.
--
-- Not here: a reconstruction of a settlement batch that the backup lacks, or of configuration; a receipt that was lost
-- itself; the check of the merchant's reference, which only people can make; an order whose debit was booked as an
-- exception already, before this migration or before the recovery was declared: its reconstruction is refused (VR412) and
-- its perimeter stays frozen.

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by eight actions. A reconstruction names the receipt and the facts of its order.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.recovery_receipt ADD CONSTRAINT recovery_receipt_key UNIQUE (tenant_id, book_id, receipt_id);

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE',
                                                                  'PAYOUT_LIMITS', 'SETTLEMENT_BATCH',
                                                                  'ORDER_RECONSTRUCTION')),
  DROP CONSTRAINT approval_proposal_shape,
  ADD COLUMN recovery_receipt_id uuid,
  ADD COLUMN order_direction text CHECK (order_direction IN ('PAYOUT', 'REFUND')),
  ADD COLUMN order_merchant_ref text CHECK (length(order_merchant_ref) BETWEEN 1 AND 128),
  ADD COLUMN order_fee_cap numeric(38,0) CHECK (order_fee_cap >= 0),
  ADD COLUMN order_method text CHECK (order_method ~ '^[A-Z][A-Z0-9_]{2,40}$'),
  ADD COLUMN order_beneficiary_digest text CHECK (order_beneficiary_digest ~ '^[0-9a-f]{64}$'),
  ADD COLUMN order_collection_id uuid,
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
    ELSE false
  END),
  -- Only a reconstruction names them, and it names all of them; a refund also its original payment.
  ADD CONSTRAINT approval_proposal_order CHECK (CASE WHEN action = 'ORDER_RECONSTRUCTION'
    THEN num_nonnulls(recovery_receipt_id, order_direction, order_merchant_ref, order_fee_cap, order_method,
                      order_beneficiary_digest) = 6
         AND (order_direction = 'REFUND') = (order_collection_id IS NOT NULL)
    ELSE num_nonnulls(recovery_receipt_id, order_direction, order_merchant_ref, order_fee_cap, order_method,
                      order_beneficiary_digest, order_collection_id) = 0
  END),
  ADD CONSTRAINT approval_proposal_receipt FOREIGN KEY (tenant_id, book_id, recovery_receipt_id)
    REFERENCES vr.recovery_receipt (tenant_id, book_id, receipt_id),
  ADD CONSTRAINT approval_proposal_collection FOREIGN KEY (tenant_id, order_collection_id)
    REFERENCES vr.collection (tenant_id, collection_id);
COMMENT ON COLUMN vr.approval_proposal.order_merchant_ref IS
  'The merchant''s own reference of the order to reconstruct. The receipt''s digest does not cover it, so the checker compares it with the merchant''s records.';

-- Canonical digest of the exact reconstruction, as vr.correction_digest is for a correction (0010, 0031).
CREATE FUNCTION vr.reconstruction_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'receipt_id', p.recovery_receipt_id, 'direction', p.order_direction, 'merchant_ref', p.order_merchant_ref,
    'amount', p.amount::text, 'fee_cap', p.order_fee_cap::text, 'asset_id', p.asset_id,
    'method', p.order_method, 'beneficiary_digest', p.order_beneficiary_digest, 'collection_id', p.order_collection_id,
    'reason', p.reason, 'evidence_ref', p.evidence_ref, 'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- As in 0028, with the new action.
CREATE OR REPLACE FUNCTION vr.proposing_purpose(p_action text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  CASE p_action
    WHEN 'INVOICE_REVERSAL', 'PREFUND_CORRECTION', 'SETTLEMENT_DESTINATION', 'SETTLEMENT_BATCH',
         'ORDER_RECONSTRUCTION' THEN RETURN 'finance';
    WHEN 'TENANT_RESUME', 'BOOK_UNFREEZE', 'PAYOUT_LIMITS' THEN RETURN 'operations';
  END CASE;
END $$;

-- ---------------------------------------------------------------------------------------------
-- One place records an order, whether it is accepted or reconstructed, and one the dispatch that a receipt shows. The
-- bodies are those of vr.create_order (0003) and reconstruct_dispatch (0008).
-- ---------------------------------------------------------------------------------------------

-- The payload of an instruction: what its digest covers, and so a dispatch receipt too.
CREATE FUNCTION vr.instruction_payload(
  p_instruction uuid, p_provider_id uuid, p_perimeter uuid, p_direction text, p_amount numeric, p_fee_cap numeric,
  p_asset text, p_beneficiary_digest text, p_method text, p_epoch bigint, p_original_movement text
) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'instruction_id', p_instruction, 'provider_execution_id', p_provider_id, 'perimeter_id', p_perimeter,
    'direction', p_direction, 'amount', p_amount::text, 'fee_cap', p_fee_cap::text, 'asset_id', p_asset,
    'beneficiary_digest', p_beneficiary_digest, 'method', p_method, 'authorization_epoch', p_epoch,
    'original_movement_ref', p_original_movement)
$$;

-- An order with its reservation and its instruction under the given ids, and the journal that reserves its money.
CREATE FUNCTION vr.record_order(
  p_tenant uuid, p_book vr.book, p_order uuid, p_instruction uuid, p_provider_id uuid, p_direction text,
  p_merchant_ref text, p_amount numeric, p_fee_cap numeric, p_hash text, p_expires_at timestamptz,
  p_beneficiary vr.beneficiary_version, p_collection vr.collection, p_epoch bigint, p_evidence_ref text
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_reservation uuid := gen_random_uuid();
  v_total       numeric := p_amount + p_fee_cap;
  v_digest      text;
  v_method      text;
  v_journal     uuid;
  v_payload     jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM vr.payment_order o WHERE o.tenant_id = p_tenant AND o.merchant_ref = p_merchant_ref) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'merchant reference is already used by another order';
  END IF;
  IF p_direction = 'PAYOUT' THEN
    v_digest := p_beneficiary.destination_digest; v_method := p_beneficiary.method;
  ELSE
    v_digest := p_collection.payer_ref; v_method := 'ORIGINAL_SOURCE';
  END IF;

  INSERT INTO vr.payment_order (order_id, tenant_id, book_id, direction, merchant_ref, amount, fee_cap, asset_id,
                                beneficiary_version_id, refund_of_collection_id, request_hash)
  VALUES (p_order, p_tenant, p_book.book_id, p_direction, p_merchant_ref, p_amount, p_fee_cap, p_book.asset_id,
          p_beneficiary.beneficiary_version_id, p_collection.collection_id, p_hash);

  v_journal := vr.post_journal(p_tenant, p_book.book_id, 'J05', 'reserve:' || p_order,
    ARRAY['P120', 'M200', 'P100', 'M220'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_total, v_total, v_total, v_total], p_order => p_order, p_evidence_ref => p_evidence_ref);

  INSERT INTO vr.reservation (reservation_id, tenant_id, book_id, order_id, principal_amount, fee_cap, expires_at,
                              reserve_journal_id)
  VALUES (v_reservation, p_tenant, p_book.book_id, p_order, p_amount, p_fee_cap, p_expires_at, v_journal);

  v_payload := vr.instruction_payload(p_instruction, p_provider_id, p_book.perimeter_id, p_direction, p_amount, p_fee_cap,
                                      p_book.asset_id, v_digest, v_method, p_epoch, p_collection.movement_ref);
  INSERT INTO vr.execution_instruction (instruction_id, tenant_id, book_id, order_id, reservation_id, perimeter_id,
                                        provider_execution_id, amount, fee_cap, asset_id, beneficiary_digest,
                                        authorization_epoch, payload, payload_digest)
  VALUES (p_instruction, p_tenant, p_book.book_id, p_order, v_reservation, p_book.perimeter_id,
          p_provider_id, p_amount, p_fee_cap, p_book.asset_id, v_digest, p_epoch, v_payload, vr.digest(v_payload));

  RETURN jsonb_build_object('order_id', p_order, 'instruction_id', p_instruction, 'reservation_id', v_reservation,
                            'provider_execution_id', p_provider_id, 'state', 'RESERVED', 'reserve_journal_id', v_journal);
END $$;

-- As in 0009, except for a reconstruction. Every instruction names the role versions it was accepted under, and the
-- table refuses one without both roles in force. A reconstructed instruction was accepted on the lost primary, under
-- versions that the restored registry may not hold, and it happened, whatever roles are in force now: it names none.
-- Only the instruction that a receipt showed missing is taken for one, with the ids, the amount, the digest and the
-- epoch that the receipt names.
CREATE OR REPLACE FUNCTION vr.bind_instruction_roles() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b vr.book; v_holder uuid; v_at timestamptz := clock_timestamp();
BEGIN
  IF EXISTS (SELECT 1 FROM vr.recovery_receipt r
              WHERE r.tenant_id = NEW.tenant_id AND r.instruction_id = NEW.instruction_id AND r.order_id = NEW.order_id
                AND r.perimeter_id = NEW.perimeter_id AND r.provider_execution_id = NEW.provider_execution_id
                AND r.amount = NEW.amount AND r.payload_digest = NEW.payload_digest
                AND r.authorization_epoch = NEW.authorization_epoch AND r.outcome = 'MISSING_IDENTITY') THEN
    NEW.merchant_role_id := NULL;
    NEW.fund_holder_role_id := NULL;
    RETURN NEW;
  END IF;
  SELECT * INTO STRICT b FROM vr.book WHERE book_id = NEW.book_id;
  SELECT f.fund_holder_party_id INTO STRICT v_holder FROM vr.funding_perimeter f WHERE f.perimeter_id = b.perimeter_id;
  NEW.merchant_role_id := (vr.role_in_force(b.merchant_party_id, 'MERCHANT', b.asset_id, v_at)).party_role_id;
  NEW.fund_holder_role_id := (vr.role_in_force(v_holder, 'FUND_HOLDER', b.asset_id, v_at)).party_role_id;
  IF NEW.merchant_role_id IS NULL OR NEW.fund_holder_role_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'an instruction needs the merchant''s and the fund holder''s roles in force';
  END IF;
  RETURN NEW;
END $$;

-- A new order: fresh ids, a hold that expires, and its event.
CREATE OR REPLACE FUNCTION vr.create_order(
  p_tenant uuid, p_book vr.book, p_direction text, p_merchant_ref text, p_amount numeric, p_fee_cap numeric,
  p_hash text, p_hold_seconds integer, p_beneficiary vr.beneficiary_version, p_collection vr.collection,
  p_epoch bigint
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_order uuid := gen_random_uuid(); v_result jsonb;
BEGIN
  v_result := vr.record_order(p_tenant, p_book, v_order, gen_random_uuid(), gen_random_uuid(), p_direction,
                              p_merchant_ref, p_amount, p_fee_cap, p_hash, now() + make_interval(secs => p_hold_seconds),
                              p_beneficiary, p_collection, p_epoch, NULL);
  PERFORM vr.emit(p_tenant, 'order.reserved', 'payment_order', v_order,
                  jsonb_build_object('order_id', v_order, 'direction', p_direction, 'state', 'RESERVED'));
  RETURN v_result;
END $$;

-- The dispatch of an instruction that the ledger holds as PREPARED, recorded from its receipt. p_source says where the
-- event comes from. The caller holds the locks of the instruction's chain.
CREATE FUNCTION vr.rebuild_dispatch(p_tenant uuid, p_instruction uuid, p_receipt_ref text, p_source jsonb) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_ins vr.execution_instruction; v_journal uuid;
BEGIN
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction;
  -- Exactly the journal commit_dispatch posts, under its original recognition key: if the lost
  -- original ever reappears it is the same journal (same key, same payload), never a second one.
  v_journal := vr.post_journal(p_tenant, v_ins.book_id, 'J06', 'dispatch:' || v_ins.instruction_id,
    ARRAY['P130', 'M220', 'P120', 'M230'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_ins.amount, v_ins.amount, v_ins.amount, v_ins.amount],
    p_order => v_ins.order_id, p_evidence_ref => 'dispatch-receipt:' || p_receipt_ref);
  UPDATE vr.execution_instruction SET state = 'DISPATCH_COMMITTED', dispatch_committed_at = now(),
         dispatch_journal_id = v_journal, updated_at = now()
   WHERE instruction_id = v_ins.instruction_id;
  UPDATE vr.execution_instruction SET state = 'UNKNOWN', updated_at = now() WHERE instruction_id = v_ins.instruction_id;
  UPDATE vr.reservation SET principal_state = 'IN_FLIGHT', updated_at = now() WHERE reservation_id = v_ins.reservation_id;
  UPDATE vr.payment_order SET state = 'DISPATCH_COMMITTED', updated_at = now() WHERE order_id = v_ins.order_id;
  UPDATE vr.payment_order SET state = 'UNKNOWN', updated_at = now() WHERE order_id = v_ins.order_id;
  PERFORM vr.emit(p_tenant, 'order.unknown', 'payment_order', v_ins.order_id,
                  jsonb_build_object('order_id', v_ins.order_id, 'state', 'UNKNOWN', 'reconstructed_from', p_receipt_ref)
                  || p_source);
  RETURN v_journal;
END $$;

-- As in 0008, with the dispatch recorded by vr.rebuild_dispatch.
CREATE OR REPLACE FUNCTION vr_api.reconstruct_dispatch(
  p_receipt_ref text, p_perimeter_id uuid, p_order_id uuid, p_instruction_id uuid,
  p_provider_execution_id uuid, p_amount text, p_payload_digest text, p_authorization_epoch bigint
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  v_recovery vr.recovery; v_amount numeric; v_hash text; v_prior vr.recovery_receipt; v_book vr.book;
  v_instruction uuid; v_ins vr.execution_instruction; v_order vr.payment_order; v_outcome text; v_journal uuid;
BEGIN
  IF p_receipt_ref IS NULL OR length(p_receipt_ref) NOT BETWEEN 1 AND 200 OR p_perimeter_id IS NULL
     OR p_order_id IS NULL OR p_instruction_id IS NULL OR p_provider_execution_id IS NULL
     OR p_payload_digest IS NULL OR p_payload_digest !~ '^[0-9a-f]{64}$'
     OR p_authorization_epoch IS NULL OR p_authorization_epoch < 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a dispatch receipt names its reference, perimeter, order, instruction, provider execution id, '
                'amount, payload digest and authority epoch';
  END IF;
  v_amount := vr.parse_amount(p_amount);

  -- Lock order: epoch → recovery → tenant → book → order → reservation → instruction.
  PERFORM vr.lock_epoch();
  SELECT * INTO v_recovery FROM vr.recovery WHERE completed_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'no recovery is open; dispatch receipts are reconstructed only during one';
  END IF;
  IF p_authorization_epoch >= v_recovery.recovery_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a receipt from before the recovery names an older authority epoch';
  END IF;
  PERFORM vr.lock_tenant(c.tenant_id);
  IF NOT EXISTS (SELECT 1 FROM vr.funding_perimeter f WHERE f.perimeter_id = p_perimeter_id AND f.tenant_id = c.tenant_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'the receipt''s funding perimeter is not in the caller''s scope';
  END IF;

  -- Any instruction the receipt could mean: by its own id, its order, or its provider identity.
  SELECT i.instruction_id INTO v_instruction FROM vr.execution_instruction i
   WHERE i.tenant_id = c.tenant_id
     AND (i.instruction_id = p_instruction_id OR i.order_id = p_order_id
          OR (i.perimeter_id = p_perimeter_id AND i.provider_execution_id = p_provider_execution_id))
   ORDER BY (i.instruction_id = p_instruction_id) DESC, i.created_at
   LIMIT 1;
  IF v_instruction IS NULL THEN
    SELECT * INTO STRICT v_book FROM vr.book
     WHERE tenant_id = c.tenant_id AND perimeter_id = p_perimeter_id AND book_class = 'SERVICING' FOR UPDATE;
  ELSE
    v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
    SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
    SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  END IF;

  v_hash := vr.digest(jsonb_build_object(
    'perimeter_id', p_perimeter_id, 'order_id', p_order_id, 'instruction_id', p_instruction_id,
    'provider_execution_id', p_provider_execution_id, 'amount', v_amount::text,
    'payload_digest', p_payload_digest, 'authorization_epoch', p_authorization_epoch));
  SELECT * INTO v_prior FROM vr.recovery_receipt
   WHERE recovery_id = v_recovery.recovery_id AND tenant_id = c.tenant_id AND receipt_ref = p_receipt_ref;
  IF FOUND THEN
    IF v_prior.payload_hash <> v_hash THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'receipt reference was presented with different content';
    END IF;
    RETURN jsonb_build_object('outcome', v_prior.outcome, 'receipt_id', v_prior.receipt_id, 'order_id', v_prior.order_id,
                              'instruction_id', v_prior.instruction_id, 'journal_id', v_prior.journal_id, 'replayed', true);
  END IF;

  IF v_instruction IS NULL THEN
    v_outcome := 'MISSING_IDENTITY';  -- e.g. an order accepted after the backup
  ELSIF v_ins.instruction_id <> p_instruction_id OR v_ins.order_id <> p_order_id
        OR v_ins.perimeter_id <> p_perimeter_id OR v_ins.provider_execution_id <> p_provider_execution_id
        OR v_ins.amount <> v_amount OR v_ins.payload_digest <> p_payload_digest
        OR v_ins.authorization_epoch <> p_authorization_epoch
        OR v_ins.state = 'CANCELLED_BEFORE_DISPATCH' THEN
    v_outcome := 'CONFLICT';          -- the receipt contradicts what the backup holds
  ELSIF v_ins.state = 'PREPARED' THEN
    v_outcome := 'RECONSTRUCTED';
  ELSE
    v_outcome := 'ALREADY_RECORDED';  -- the ledger already holds the dispatch commitment
  END IF;

  IF v_outcome = 'RECONSTRUCTED' THEN
    v_journal := vr.rebuild_dispatch(c.tenant_id, v_ins.instruction_id, p_receipt_ref,
                                     jsonb_build_object('recovery_id', v_recovery.recovery_id));
  ELSIF v_outcome IN ('MISSING_IDENTITY', 'CONFLICT') THEN
    PERFORM vr.freeze_book(v_book.book_id, 'RECOVERY_' || v_outcome);
    INSERT INTO vr.financial_incident (tenant_id, book_id, kind, order_id, amount)
    VALUES (c.tenant_id, v_book.book_id, 'RECOVERY_' || v_outcome, v_order.order_id, v_amount);
    PERFORM vr.emit(c.tenant_id, 'incident.recovery_receipt', 'book', v_book.book_id,
                    jsonb_build_object('book_id', v_book.book_id, 'kind', v_outcome, 'receipt_ref', p_receipt_ref,
                                       'order_id', p_order_id, 'provider_execution_id', p_provider_execution_id,
                                       'amount', v_amount::text, 'recovery_id', v_recovery.recovery_id));
  END IF;

  INSERT INTO vr.recovery_receipt (recovery_id, tenant_id, book_id, perimeter_id, receipt_ref, order_id, instruction_id,
                                   provider_execution_id, amount, payload_digest, authorization_epoch, outcome,
                                   journal_id, payload_hash)
  VALUES (v_recovery.recovery_id, c.tenant_id, v_book.book_id, p_perimeter_id, p_receipt_ref, p_order_id, p_instruction_id,
          p_provider_execution_id, v_amount, p_payload_digest, p_authorization_epoch, v_outcome, v_journal, v_hash)
  RETURNING * INTO v_prior;
  RETURN jsonb_build_object('outcome', v_outcome, 'receipt_id', v_prior.receipt_id, 'order_id', p_order_id,
                            'instruction_id', p_instruction_id, 'journal_id', v_journal,
                            'book_frozen', v_outcome IN ('MISSING_IDENTITY', 'CONFLICT'), 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The reconstruction (finance): one person proposes, another approves
-- ---------------------------------------------------------------------------------------------

-- What the ledger holds of the order that a dispatch receipt names: NULL if none of its identities, true if exactly the
-- instruction that the receipt names, false if another one under one of its identities (as reconstruct_dispatch looks).
CREATE FUNCTION vr.receipt_order_held(r vr.recovery_receipt) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT bool_or(i.instruction_id = r.instruction_id AND i.order_id = r.order_id AND i.perimeter_id = r.perimeter_id
                 AND i.provider_execution_id = r.provider_execution_id AND i.amount = r.amount
                 AND i.payload_digest = r.payload_digest AND i.authorization_epoch = r.authorization_epoch)
    FROM vr.execution_instruction i
   WHERE i.tenant_id = r.tenant_id
     AND (i.instruction_id = r.instruction_id OR i.order_id = r.order_id
          OR (i.perimeter_id = r.perimeter_id AND i.provider_execution_id = r.provider_execution_id))
$$;

-- The receipt of an order that the ledger still lacks, and whose debit it has not booked as an exception.
CREATE FUNCTION vr.require_missing_order(r vr.recovery_receipt) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF r.kind <> 'DISPATCH' OR r.outcome <> 'MISSING_IDENTITY' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'only the receipt of a payment that the backup lacks is reconstructed by approval; this %s receipt was %s',
      lower(r.kind), r.outcome);
  END IF;
  IF vr.receipt_order_held(r) IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the ledger already holds an order under this receipt''s identities';
  END IF;
  IF EXISTS (SELECT 1 FROM vr.external_movement m JOIN vr.observation o ON o.observation_id = m.first_observation_id
              WHERE m.tenant_id = r.tenant_id AND m.perimeter_id = r.perimeter_id AND m.classification = 'EXCEPTION'
                AND m.instruction_id IS NULL AND o.provider_execution_id = r.provider_execution_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'a debit of this order was already booked as an unexplained one; its reconstruction would count it twice';
  END IF;
END $$;

CREATE FUNCTION vr_api.propose_order_reconstruction(
  p_receipt_id uuid, p_direction text, p_merchant_ref text, p_fee_cap text, p_method text, p_beneficiary_digest text,
  p_original_movement_ref text, p_reason text, p_evidence_ref text, p_ttl_seconds integer
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  r vr.recovery_receipt; v_col vr.collection; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  IF p_direction = 'PAYOUT' AND num_nonnulls(p_method, p_beneficiary_digest) = 2 AND p_original_movement_ref IS NULL THEN
    p.order_method := p_method;
    p.order_beneficiary_digest := p_beneficiary_digest;
  ELSIF p_direction IS DISTINCT FROM 'REFUND' OR num_nonnulls(p_method, p_beneficiary_digest) > 0
        OR p_original_movement_ref IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a PAYOUT names its method and its beneficiary''s digest; a REFUND names only its original payment, '
                'and goes back to its payer';
  END IF;
  p.order_fee_cap := vr.parse_amount(p_fee_cap, true);

  p.authorization_epoch := vr.lock_epoch();
  SELECT * INTO r FROM vr.recovery_receipt WHERE receipt_id = p_receipt_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'receipt is not in the caller''s scope';
  END IF;
  PERFORM vr.require_missing_order(r);
  IF p_direction = 'REFUND' THEN
    SELECT * INTO v_col FROM vr.collection
     WHERE tenant_id = c.tenant_id AND perimeter_id = r.perimeter_id AND movement_ref = p_original_movement_ref;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412',
        MESSAGE = 'the refund''s original payment is not in the ledger; recognise it from its evidence first';
    END IF;
    p.order_method := 'ORIGINAL_SOURCE';
    p.order_beneficiary_digest := v_col.payer_ref;
    p.order_collection_id := v_col.collection_id;
  END IF;

  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := r.book_id;
  p.action := 'ORDER_RECONSTRUCTION';
  p.recovery_receipt_id := r.receipt_id;
  p.order_direction := p_direction;
  p.order_merchant_ref := p_merchant_ref;
  p.amount := r.amount;
  SELECT b.asset_id INTO STRICT p.asset_id FROM vr.book b WHERE b.book_id = r.book_id;
  -- The facts are those of the instruction that was sent, or the receipt names another digest.
  IF vr.digest(vr.instruction_payload(r.instruction_id, r.provider_execution_id, r.perimeter_id, p.order_direction, p.amount,
                                      p.order_fee_cap, p.asset_id, p.order_beneficiary_digest, p.order_method,
                                      r.authorization_epoch, v_col.movement_ref)) <> r.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = 'these facts do not give the payload digest that the receipt names: one of them is not what was sent';
  END IF;
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.reconstruction_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a reconstruction needs a merchant reference of 1-128 characters, a reason of 3-500 and an evidence '
                'reference of 3-300';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'order_id', r.order_id));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'order_id', r.order_id, 'amount', p.amount::text,
                            'fee_cap', p.order_fee_cap::text);
END $$;

CREATE FUNCTION vr_api.approve_order_reconstruction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; v_book vr.book; r vr.recovery_receipt; v_col vr.collection;
  v_ben vr.beneficiary_version; v_available numeric; v_order jsonb; v_journal uuid;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'ORDER_RECONSTRUCTION' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not an order reconstruction', p.action);
  END IF;
  -- Lock order: epoch → tenant → book → original payment → proposal. The order itself is new.
  v_epoch := vr.lock_epoch();
  PERFORM vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, p.book_id);
  IF p.order_collection_id IS NOT NULL THEN
    SELECT * INTO STRICT v_col FROM vr.collection WHERE collection_id = p.order_collection_id FOR UPDATE;
  END IF;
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.reconstruction_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  SELECT * INTO STRICT r FROM vr.recovery_receipt WHERE receipt_id = p.recovery_receipt_id;
  PERFORM vr.require_missing_order(r);

  -- What the order rested on must be in the ledger again. Each refusal leaves the proposal open.
  v_available := least(vr.balance_of(v_book.book_id, 'P100'), vr.balance_of(v_book.book_id, 'M200'));
  IF v_available < p.amount + p.order_fee_cap THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402', MESSAGE = format(
      'the book has %s available and the order had reserved %s; recognise the credit it was paid from, then approve again',
      v_available, p.amount + p.order_fee_cap);
  END IF;
  IF p.order_direction = 'REFUND' THEN
    IF v_col.state <> 'AVAILABLE' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412',
        MESSAGE = 'the refund''s original payment is not released in the ledger; recognise its release, then approve again';
    END IF;
    IF v_col.refund_allocated + p.amount > v_col.amount THEN
      RAISE EXCEPTION USING ERRCODE = 'VR402', MESSAGE = format(
        'the refund exceeds the refundable remainder %s of its original payment', v_col.amount - v_col.refund_allocated);
    END IF;
    UPDATE vr.collection SET refund_allocated = refund_allocated + p.amount, updated_at = now()
     WHERE collection_id = v_col.collection_id;
  ELSE
    -- The backup may lack the beneficiary too. A version is its method and destination, so one of those serves.
    SELECT * INTO v_ben FROM vr.beneficiary_version b
     WHERE b.tenant_id = c.tenant_id AND b.method = p.order_method AND b.destination_digest = p.order_beneficiary_digest
     ORDER BY b.created_at, b.beneficiary_version_id LIMIT 1;
    IF NOT FOUND THEN
      INSERT INTO vr.beneficiary_version (tenant_id, method, destination_digest)
      VALUES (c.tenant_id, p.order_method, p.order_beneficiary_digest) RETURNING * INTO v_ben;
      PERFORM vr.emit(c.tenant_id, 'beneficiary.version_created', 'beneficiary_version', v_ben.beneficiary_version_id,
                      jsonb_build_object('beneficiary_version_id', v_ben.beneficiary_version_id));
    END IF;
  END IF;

  BEGIN
    -- The hold ends where it began: the order has left already.
    v_order := vr.record_order(c.tenant_id, v_book, r.order_id, r.instruction_id, r.provider_execution_id, p.order_direction,
                               p.order_merchant_ref, p.amount, p.order_fee_cap, p.payload_digest, now(), v_ben, v_col,
                               r.authorization_epoch, 'dispatch-receipt:' || r.receipt_ref);
  EXCEPTION WHEN unique_violation THEN
    -- Another book's order took the reference just now, or an id is not this tenant's: refused without saying whose.
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'an id or the merchant reference of this order is already in use';
  END;
  IF (SELECT i.payload_digest FROM vr.execution_instruction i WHERE i.instruction_id = r.instruction_id) <> r.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the reconstructed instruction is not the one that the receipt names';
  END IF;
  v_journal := vr.rebuild_dispatch(c.tenant_id, r.instruction_id, r.receipt_ref,
                                   jsonb_build_object('recovery_id', r.recovery_id, 'proposal_id', p.proposal_id));
  BEGIN
    INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_journal_id)
    VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, v_journal);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this approval was already consumed';
  END;
  RETURN jsonb_build_object('order_id', v_order -> 'order_id', 'instruction_id', v_order -> 'instruction_id',
                            'state', 'UNKNOWN', 'reserve_journal_id', v_order -> 'reserve_journal_id',
                            'dispatch_journal_id', v_journal);
END $$;

-- ---------------------------------------------------------------------------------------------
-- A debit waits while its order may still come back
-- ---------------------------------------------------------------------------------------------

-- The instruction that evidence names. Looked up again under the lock of its book when there was none: its
-- reconstruction may just have been approved.
CREATE FUNCTION vr.instruction_named(p_tenant uuid, o vr.observation) RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT i.instruction_id FROM vr.execution_instruction i
   WHERE i.tenant_id = p_tenant AND i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id
$$;

-- For a debit of an execution that the ledger does not know, under its book's lock: the answer that it waits for its
-- order, or NULL if no order can come back for it, and it is an unexplained debit. A waiting debit is not in the ledger,
-- so it freezes the perimeter, which stays frozen until it is (vr.require_unfreezable).
CREATE FUNCTION vr.await_reconstruction(p_book vr.book, o vr.observation) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_incident uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM vr.recovery_receipt r
                      WHERE r.tenant_id = p_book.tenant_id AND r.perimeter_id = o.perimeter_id
                        AND r.provider_execution_id = o.provider_execution_id AND r.outcome = 'MISSING_IDENTITY') THEN
    RETURN NULL;
  END IF;
  PERFORM vr.freeze_book(p_book.book_id, 'RECOVERY_PENDING_DEBIT');
  INSERT INTO vr.financial_incident (tenant_id, book_id, kind, observation_id, amount)
  VALUES (p_book.tenant_id, p_book.book_id, 'RECOVERY_PENDING_DEBIT', o.observation_id, o.amount)
  ON CONFLICT (tenant_id, observation_id, kind) DO NOTHING
  RETURNING incident_id INTO v_incident;
  IF v_incident IS NOT NULL THEN
    PERFORM vr.emit(p_book.tenant_id, 'incident.recovery_debit', 'book', p_book.book_id,
                    jsonb_build_object('book_id', p_book.book_id, 'observation_id', o.observation_id,
                                       'provider_execution_id', o.provider_execution_id, 'movement_ref', o.movement_ref,
                                       'amount', o.amount::text));
  END IF;
  RETURN jsonb_build_object('outcome', 'PENDING_RECONSTRUCTION', 'provider_execution_id', o.provider_execution_id,
                            'book_frozen', true, 'replayed', v_incident IS NULL);
END $$;

-- As in 0008, except that a debit of an unknown execution may wait.
CREATE OR REPLACE FUNCTION vr_api.recognize_execution(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  m vr.external_movement; v_instruction uuid; v_journal uuid; v_outcome text; v_waiting jsonb;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'EXECUTED');
  v_instruction := vr.instruction_named(c.tenant_id, o);
  IF v_instruction IS NULL THEN
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
    v_instruction := vr.instruction_named(c.tenant_id, o);
  END IF;
  IF v_instruction IS NOT NULL THEN
    v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
    IF v_book.asset_id <> o.asset_id THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'observation asset does not match the instruction';
    END IF;
    SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
    SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
    SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  END IF;

  m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, v_instruction);
  IF m.movement_ref IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'classification', m.classification,
                              'journal_id', m.journal_id, 'order_id', v_order.order_id, 'replayed', true);
  END IF;

  IF v_instruction IS NULL THEN
    v_waiting := vr.await_reconstruction(v_book, o);
    IF v_waiting IS NOT NULL THEN
      RETURN v_waiting;
    END IF;
    v_outcome := 'UNKNOWN_IDENTITY_DEBIT';
  ELSIF v_ins.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') AND v_res.principal_state = 'IN_FLIGHT' THEN
    IF o.amount = v_ins.amount THEN
      v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J07', 'execution:' || v_ins.instruction_id,
        ARRAY['M230', 'P130'], ARRAY['D', 'C'], ARRAY[o.amount, o.amount],
        p_order => v_order.order_id, p_evidence_ref => o.observation_id::text);
      UPDATE vr.execution_instruction SET state = 'EXECUTED', terminal_at = now(), updated_at = now()
       WHERE instruction_id = v_ins.instruction_id;
      UPDATE vr.reservation SET principal_state = 'CONSUMED', principal_journal_id = v_journal, updated_at = now()
       WHERE reservation_id = v_res.reservation_id;
      UPDATE vr.payment_order SET state = 'EXECUTED', updated_at = now() WHERE order_id = v_order.order_id;
      INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                        classification, first_observation_id, journal_id)
      VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_ins.instruction_id,
              'EXECUTION', o.observation_id, v_journal);
      PERFORM vr.emit(c.tenant_id, 'order.executed', 'payment_order', v_order.order_id,
                      jsonb_build_object('order_id', v_order.order_id, 'journal_id', v_journal));
      RETURN jsonb_build_object('outcome', 'EXECUTED', 'journal_id', v_journal, 'order_id', v_order.order_id, 'replayed', false);
    END IF;
    v_outcome := 'AMOUNT_MISMATCH';
  ELSIF v_ins.state = 'EXECUTED' THEN
    v_outcome := 'EXTRA_DEBIT';
  ELSIF v_ins.state = 'NO_EXECUTION_PROVEN' THEN
    v_outcome := 'CONTRADICTS_NO_EXECUTION';
  ELSIF v_ins.state = 'PREPARED' AND vr.restored_pending_inventory(v_ins.authorization_epoch) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'this instruction was restored from a backup: its dispatch receipt is reconstructed first, then this '
                'evidence is recognised (the observation stays recorded)';
  ELSE
    v_outcome := 'UNDISPATCHED_IDENTITY_DEBIT';
  END IF;

  v_journal := vr.external_debit_exception(c.tenant_id, v_book.book_id, o.amount,
    'exception:' || o.perimeter_id || ':' || o.movement_ref, v_outcome, v_order.order_id, o.observation_id);
  IF v_order.order_id IS NOT NULL THEN
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = v_order.order_id;
    IF v_outcome = 'CONTRADICTS_NO_EXECUTION' AND v_order.direction = 'REFUND' THEN
      UPDATE vr.collection SET contradiction_flag = true, updated_at = now()
       WHERE collection_id = v_order.refund_of_collection_id;
    END IF;
  END IF;
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_instruction,
          'EXCEPTION', o.observation_id, v_journal);
  RETURN jsonb_build_object('outcome', v_outcome, 'journal_id', v_journal, 'order_id', v_order.order_id,
                            'book_frozen', true, 'replayed', false);
END $$;

-- As in 0003, except that a fee of an unknown execution may wait.
CREATE OR REPLACE FUNCTION vr_api.recognize_fee(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  m vr.external_movement; v_instruction uuid;
  v_consumed numeric; v_released numeric; v_excess numeric;
  v_j08 uuid; v_j09 uuid; v_jx uuid; v_waiting jsonb;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'FEE');
  v_instruction := vr.instruction_named(c.tenant_id, o);
  IF v_instruction IS NULL THEN
    IF o.amount = 0 THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'fee evidence names an unknown execution identity';
    END IF;
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
    v_instruction := vr.instruction_named(c.tenant_id, o);
  END IF;
  IF v_instruction IS NULL THEN
    m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, NULL);
    IF m.movement_ref IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'journal_id', m.journal_id, 'replayed', true);
    END IF;
    v_waiting := vr.await_reconstruction(v_book, o);
    IF v_waiting IS NOT NULL THEN
      RETURN v_waiting;
    END IF;
    v_jx := vr.external_debit_exception(c.tenant_id, v_book.book_id, o.amount,
      'exception:' || o.perimeter_id || ':' || o.movement_ref, 'UNKNOWN_IDENTITY_FEE', NULL, o.observation_id);
    INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id,
                                      classification, first_observation_id, journal_id)
    VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, 'EXCEPTION', o.observation_id, v_jx);
    RETURN jsonb_build_object('outcome', 'UNKNOWN_IDENTITY_FEE', 'journal_id', v_jx, 'book_frozen', true, 'replayed', false);
  END IF;

  v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  IF v_ins.state IN ('PREPARED', 'CANCELLED_BEFORE_DISPATCH') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'fee evidence needs a dispatched instruction';
  END IF;
  IF o.movement_ref IS NOT NULL THEN
    m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, v_instruction);
    IF m.movement_ref IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'journal_id', m.journal_id,
                                'order_id', v_order.order_id, 'replayed', true);
    END IF;
  END IF;

  IF v_res.fee_state = 'RESOLVED' THEN
    IF o.amount = 0 THEN
      IF v_res.fee_consumed = 0 AND v_res.fee_excess = 0 THEN
        RETURN jsonb_build_object('outcome', 'FEE_RESOLVED', 'consumed', '0', 'released', v_res.fee_released::text,
                                  'excess', '0', 'order_id', v_order.order_id, 'replayed', true);
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the attempt fee was already resolved with a different amount';
    END IF;
    -- A distinct additional fee debit after resolution is an unexpected external charge.
    v_jx := vr.external_debit_exception(c.tenant_id, v_book.book_id, o.amount,
      'exception:' || o.perimeter_id || ':' || o.movement_ref, 'EXTRA_FEE_DEBIT', v_order.order_id, o.observation_id);
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = v_order.order_id;
    INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                      classification, first_observation_id, journal_id)
    VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_instruction,
            'EXCEPTION', o.observation_id, v_jx);
    RETURN jsonb_build_object('outcome', 'EXTRA_FEE_DEBIT', 'journal_id', v_jx, 'order_id', v_order.order_id,
                              'book_frozen', true, 'replayed', false);
  END IF;

  v_consumed := least(o.amount, v_res.fee_cap);
  v_released := v_res.fee_cap - v_consumed;
  v_excess := o.amount - v_consumed;
  IF v_consumed > 0 THEN
    v_j08 := vr.post_journal(c.tenant_id, v_book.book_id, 'J08', 'fee:' || v_ins.instruction_id,
      ARRAY['M220', 'P120'], ARRAY['D', 'C'], ARRAY[v_consumed, v_consumed],
      p_order => v_order.order_id, p_evidence_ref => o.observation_id::text);
  END IF;
  IF v_released > 0 THEN
    v_j09 := vr.post_journal(c.tenant_id, v_book.book_id, 'J09', 'fee-release:' || v_ins.instruction_id,
      ARRAY['P100', 'M220', 'P120', 'M200'], ARRAY['D', 'D', 'C', 'C'],
      ARRAY[v_released, v_released, v_released, v_released],
      p_order => v_order.order_id, p_evidence_ref => o.observation_id::text);
  END IF;
  IF v_excess > 0 THEN
    v_jx := vr.external_debit_exception(c.tenant_id, v_book.book_id, v_excess,
      'fee-excess:' || v_ins.instruction_id, 'FEE_ABOVE_CAP', v_order.order_id, o.observation_id);
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = v_order.order_id;
  END IF;
  UPDATE vr.reservation SET fee_state = 'RESOLVED', fee_consumed = v_consumed, fee_released = v_released,
         fee_excess = v_excess, fee_journal_id = coalesce(v_j08, v_j09, v_jx), updated_at = now()
   WHERE reservation_id = v_res.reservation_id;
  IF o.movement_ref IS NOT NULL THEN
    INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                      classification, first_observation_id, journal_id)
    VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_instruction,
            'EXECUTION_FEE', o.observation_id, coalesce(v_j08, v_jx));
  END IF;
  PERFORM vr.emit(c.tenant_id, 'fee.resolved', 'payment_order', v_order.order_id,
                  jsonb_build_object('order_id', v_order.order_id, 'consumed', v_consumed::text,
                                     'released', v_released::text, 'excess', v_excess::text));
  RETURN jsonb_build_object('outcome', CASE WHEN v_excess > 0 THEN 'FEE_ABOVE_CAP' ELSE 'FEE_RESOLVED' END,
                            'consumed', v_consumed::text, 'released', v_released::text, 'excess', v_excess::text,
                            'fee_journal_id', v_j08, 'release_journal_id', v_j09, 'exception_journal_id', v_jx,
                            'order_id', v_order.order_id, 'book_frozen', v_excess > 0, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- No unfreeze while an order is missing or a debit waits
-- ---------------------------------------------------------------------------------------------

-- As in 0032. A missing order keeps the perimeter frozen only until it is reconstructed, and so does a debit that waited
-- for it until it is in the ledger. A conflict and a missing settlement stay as they were, and a receipt of a missing
-- order that the order reconstructed from another receipt contradicts is a conflict too.
CREATE OR REPLACE FUNCTION vr.require_unfreezable(p_book vr.book) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_deficit numeric := coalesce(vr.balance_of(p_book.book_id, 'X901'), 0);
  v_gap text; v_missing text; v_waiting text; v_unfunded text;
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
          SELECT CASE r.kind WHEN 'SETTLEMENT' THEN 'RECOVERY_MISSING_IDENTITY' ELSE 'RECOVERY_CONFLICT' END
            FROM vr.recovery_receipt r
           WHERE r.book_id = p_book.book_id AND r.outcome = 'MISSING_IDENTITY'
             AND (r.kind = 'SETTLEMENT' OR NOT vr.receipt_order_held(r))) AS g;
  IF v_gap IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a recovery found a gap in this funding perimeter (%s): a receipt that contradicts the ledger, or a settlement that '
      'the backup lacks; it stays frozen until an approved reconstruction, which P0 does not implement for it', v_gap);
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
-- Events
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('incident.recovery_debit', 'book', 1);

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to one purpose group; the
-- replaced functions keep their grants. As in 0012 and 0020, the merchant-facing and service groups read the approval
-- envelope column by column, and the new columns name no one.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  vr.reconstruction_digest(vr.approval_proposal),
  vr.instruction_payload(uuid, uuid, uuid, text, numeric, numeric, text, text, text, bigint, text),
  vr.record_order(uuid, vr.book, uuid, uuid, uuid, text, text, numeric, numeric, text, timestamptz,
                  vr.beneficiary_version, vr.collection, bigint, text),
  vr.rebuild_dispatch(uuid, uuid, text, jsonb),
  vr.receipt_order_held(vr.recovery_receipt),
  vr.require_missing_order(vr.recovery_receipt),
  vr.instruction_named(uuid, vr.observation),
  vr.await_reconstruction(vr.book, vr.observation),
  vr_api.propose_order_reconstruction(uuid, text, text, text, text, text, text, text, text, integer),
  vr_api.approve_order_reconstruction(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  vr_api.propose_order_reconstruction(uuid, text, text, text, text, text, text, text, text, integer),
  vr_api.approve_order_reconstruction(uuid, text) TO vr_rt_finance;
GRANT SELECT (recovery_receipt_id, order_direction, order_merchant_ref, order_fee_cap, order_method,
              order_beneficiary_digest, order_collection_id) ON vr.approval_proposal
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

-- As in 0028: every action of the envelope is withdrawn by the purpose group whose command proposes it.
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
                      ('TENANT_RESUME', 'propose_resume'),
                      ('BOOK_UNFREEZE', 'propose_unfreeze'),
                      ('PAYOUT_LIMITS', 'propose_payout_limits')) AS m (action, proposer) USING (action)
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace
      WHERE n.nspname = 'vr_api' AND f.proname = m.proposer
        AND has_function_privilege('vr_rt_' || vr.proposing_purpose(a.action), f.oid, 'EXECUTE'));
  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION '0035: not withdrawn by the purpose group that proposes it: %', v_unknown;
  END IF;
END $$;
