-- 0037 — A credit note for a paid invoice. Two people in finance credit what a merchant should not have been charged after
-- it has paid; what it paid too much is owed back to it, and the repayment is recorded from VolumeRail's own bank.
--
-- Source: the journals of the financial specification, J16 "Linked credit note; original journal retained"; the durable
-- contracts, "Financial changes are typed commands, not a generic balance editor" and "Servicing cash adjustments,
-- paid-invoice credit notes, loss allocations and external payment reversals require other reviewed command types"; the
-- adjustment workflow, "No freeform balance overwrite; two distinct actors; digest/expiry/single use"; the approval
-- envelope, "Changing any sensitive target invalidates approval"; the chart of accounts, C220 "Contractual corporate
-- obligation when recognized".
--
-- Before this migration only an invoice with nothing paid could be corrected, by reversing it whole (0005). Once the
-- merchant had paid any part of it, a wrong charge stayed in the revenue and nothing showed the money owed back.
--
--   * propose_credit_note (purpose finance) names the invoice, the amount to credit, a reason, its evidence and a
--     lifetime. The amount is at most what is not credited yet (VR412). An invoice with nothing paid is refused (VR412):
--     it is reversed whole and issued anew, so each invoice has one way to be corrected.
--   * The proposal also names what was paid and credited when it was made, and its digest covers both. They decide how
--     much of the credit is owed back, so an approval after a payment or another credit note is refused (VR412), and two
--     proposals for the same mistake do not both take effect.
--   * approve_credit_note (purpose finance, another person: VR428) approves that exact digest (VR409) once, before its
--     expiry (VR410) and under its epoch (VR423). It posts R11: the revenue falls by the credit; first the unpaid part of
--     the invoice falls (C110), and the rest is owed back to the merchant (C220). The invoice and J11 stay as they are.
--   * After a credit the merchant owes only what is left: record_invoice_payment refuses more (VR412), and the invoice is
--     PAID once nothing is owed.
--   * record_credit_refund (purpose finance) records the repayment from a debit on VolumeRail's own bank statement (R12),
--     up to what is owed back (VR412). One bank debit is counted once (VR409).
--   * The tables keep the totals of an invoice equal to its credit notes and repayments, what is owed back equal to what
--     the credit notes posted there, its state equal to what is owed, and a repayment within what is owed back.
--   * approve_invoice_reversal now refuses the proposal of another action by its name (VR412), as the other approvals do.
--
-- The kernel's own choices, for the accounting review: money owed back is C220, not a negative receivable; a credit note
-- carries the time it was approved, because it is a document of its own and not a correction of the date of the charge.
--
-- Not here: tax on a credit note (C210), a credit applied to another invoice, one bank transfer that repays several
-- invoices, the instruction to the bank, and a limit on how long money may be owed back.

-- ---------------------------------------------------------------------------------------------
-- R11 and R12
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.journal_kind VALUES
  ('R11', 'CORPORATE', 'Credit note for a paid service invoice (J11): the unpaid part falls, the rest is owed back'),
  ('R12', 'CORPORATE', 'Repayment to the merchant of what a credit note left owed back');
INSERT INTO vr.journal_kind_line VALUES
  ('R11', 'D', 'C400'), ('R11', 'C', 'C110'), ('R11', 'C', 'C220'),
  ('R12', 'D', 'C220'), ('R12', 'C', 'C100');

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('invoice.credited', 'service_invoice', 1),
  ('invoice.refunded', 'service_invoice', 1);

-- ---------------------------------------------------------------------------------------------
-- The invoice, its credit notes and their repayments
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.service_invoice
  ADD COLUMN credited_total numeric(38,0) NOT NULL DEFAULT 0,
  ADD COLUMN refunded_total numeric(38,0) NOT NULL DEFAULT 0,
  ADD CONSTRAINT service_invoice_credited CHECK (credited_total BETWEEN 0 AND amount),
  -- What is owed back is what was paid beyond the invoice after its credit notes; no more is repaid.
  ADD CONSTRAINT service_invoice_refunded
    CHECK (refunded_total BETWEEN 0 AND greatest(paid_total + credited_total - amount, 0)),
  -- Only a paid invoice is credited, and PAID means that nothing of it is owed any more.
  ADD CONSTRAINT service_invoice_state_totals CHECK (CASE state
    WHEN 'PARTIALLY_PAID' THEN paid_total > 0 AND paid_total + credited_total < amount
    WHEN 'PAID' THEN paid_total > 0 AND paid_total + credited_total >= amount
    ELSE paid_total = 0 AND credited_total = 0
  END);
COMMENT ON COLUMN vr.service_invoice.credited_total IS
  'What approved credit notes took off the invoice (vr.credit_note). The merchant owes amount - credited_total - paid_total while that is positive; below zero, it is owed the difference less refunded_total.';
COMMENT ON COLUMN vr.service_invoice.refunded_total IS
  'What VolumeRail''s own bank confirmed as repaid to the merchant (vr.credit_refund).';

DROP TRIGGER guard ON vr.service_invoice;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.service_invoice FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('invoice:state', 'paid_total', 'credited_total', 'refunded_total',
                                   'once:reversal_journal_id', 'updated_at');

CREATE TABLE vr.credit_note (
  proposal_id     uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL,
  book_id         uuid NOT NULL,
  invoice_id      uuid NOT NULL,
  journal_id      uuid NOT NULL UNIQUE,
  amount          numeric(38,0) NOT NULL CHECK (amount > 0),
  receivable_part numeric(38,0) NOT NULL CHECK (receivable_part >= 0),
  refund_part     numeric(38,0) NOT NULL CHECK (refund_part >= 0),
  credited_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (receivable_part + refund_part = amount),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id),
  FOREIGN KEY (tenant_id, book_id, invoice_id) REFERENCES vr.service_invoice (tenant_id, book_id, invoice_id),
  FOREIGN KEY (tenant_id, book_id, journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id)
);
CREATE INDEX credit_note_invoice ON vr.credit_note (invoice_id);

CREATE TABLE vr.credit_refund (
  refund_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  book_id        uuid NOT NULL,
  invoice_id     uuid NOT NULL,
  journal_id     uuid NOT NULL UNIQUE,
  amount         numeric(38,0) NOT NULL CHECK (amount > 0),
  bank_proof_ref text NOT NULL CHECK (length(bank_proof_ref) BETWEEN 3 AND 300),
  refunded_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- One debit on the bank statement repays once.
  CONSTRAINT credit_refund_bank_debit_once UNIQUE (tenant_id, book_id, bank_proof_ref),
  FOREIGN KEY (tenant_id, book_id, invoice_id) REFERENCES vr.service_invoice (tenant_id, book_id, invoice_id),
  FOREIGN KEY (tenant_id, book_id, journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id)
);
CREATE INDEX credit_refund_invoice ON vr.credit_refund (invoice_id);

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.credit_note FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.credit_refund FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.credit_note FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.credit_refund FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The calling tenant reads its own; only the commands below write them. An api login reads them with the read scope
-- (0022).
ALTER TABLE vr.credit_note ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.credit_note FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.credit_note AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));
ALTER TABLE vr.credit_refund ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.credit_refund FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.credit_refund AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));

-- What was paid and credited beyond an invoice's amount: owed back to the merchant, before repayments.
CREATE FUNCTION vr.overpaid(p_amount numeric, p_paid numeric, p_credited numeric) RETURNS numeric
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT greatest(p_paid + p_credited - p_amount, 0) $$;

-- Checked at COMMIT: the totals of an invoice are the sums of its credit notes and repayments, and its credit notes
-- recorded as owed back exactly what was paid beyond it. So no payment is taken past what they left to pay. SECURITY
-- INVOKER, as vr.assert_journal_balanced is (0002): it sees exactly what the writer wrote.
CREATE FUNCTION vr.assert_invoice_totals() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE i vr.service_invoice; v_credited numeric; v_owed_back numeric; v_refunded numeric;
BEGIN
  SELECT * INTO i FROM vr.service_invoice WHERE invoice_id = NEW.invoice_id;
  SELECT coalesce(sum(n.amount), 0), coalesce(sum(n.refund_part), 0) INTO v_credited, v_owed_back
    FROM vr.credit_note n WHERE n.invoice_id = NEW.invoice_id;
  SELECT coalesce(sum(r.amount), 0) INTO v_refunded FROM vr.credit_refund r WHERE r.invoice_id = NEW.invoice_id;
  IF i.credited_total <> v_credited OR i.refunded_total <> v_refunded
     OR vr.overpaid(i.amount, i.paid_total, i.credited_total) <> v_owed_back THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('invoice %s does not match its credit notes and repayments (credited %s, notes %s; owed back %s, '
                       'notes %s; repaid %s, repayments %s)', NEW.invoice_id, i.credited_total, v_credited,
                       vr.overpaid(i.amount, i.paid_total, i.credited_total), v_owed_back, i.refunded_total, v_refunded);
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER invoice_totals AFTER INSERT OR UPDATE ON vr.service_invoice
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_invoice_totals();
CREATE CONSTRAINT TRIGGER invoice_totals AFTER INSERT ON vr.credit_note
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_invoice_totals();
CREATE CONSTRAINT TRIGGER invoice_totals AFTER INSERT ON vr.credit_refund
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_invoice_totals();

-- ---------------------------------------------------------------------------------------------
-- The approval envelope, now shared by ten actions. A credit note names the invoice, its J11 and the amount, as a
-- reversal does, and what was paid and credited when it was proposed.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  DROP CONSTRAINT approval_proposal_action_check,
  ADD CONSTRAINT approval_proposal_action_check CHECK (action IN ('INVOICE_REVERSAL', 'PREFUND_CORRECTION',
                                                                  'SETTLEMENT_DESTINATION', 'TENANT_RESUME', 'BOOK_UNFREEZE',
                                                                  'PAYOUT_LIMITS', 'SETTLEMENT_BATCH',
                                                                  'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION',
                                                                  'CREDIT_NOTE')),
  DROP CONSTRAINT approval_proposal_shape,
  ADD COLUMN invoice_paid_total numeric(38,0),
  ADD COLUMN invoice_credited_total numeric(38,0),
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
    WHEN 'CREDIT_NOTE' THEN book_id IS NOT NULL AND asset_id IS NOT NULL
         AND invoice_id IS NOT NULL AND target_journal_id IS NOT NULL AND amount IS NOT NULL
         AND corrected_amount IS NULL AND evidence_observation_id IS NULL
         AND destination_digest IS NULL AND destination_country IS NULL AND destination_version IS NULL
         AND control_version IS NULL AND exposure IS NULL
    ELSE false
  END),
  ADD CONSTRAINT approval_proposal_credit_note CHECK (CASE WHEN action = 'CREDIT_NOTE'
    THEN num_nonnulls(invoice_paid_total, invoice_credited_total) = 2
         AND invoice_paid_total > 0 AND invoice_credited_total >= 0
    ELSE num_nonnulls(invoice_paid_total, invoice_credited_total) = 0
  END);
COMMENT ON COLUMN vr.approval_proposal.invoice_paid_total IS
  'A credit note: what the merchant had paid of the invoice when it was proposed. With the credited total it decides how much of the credit is owed back; a change of either refuses the approval.';
COMMENT ON COLUMN vr.approval_proposal.invoice_credited_total IS
  'A credit note: what earlier credit notes had taken off the invoice when it was proposed.';

CREATE FUNCTION vr.credit_note_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'invoice_id', p.invoice_id, 'target_journal_id', p.target_journal_id, 'amount', p.amount::text,
    'invoice_paid_total', p.invoice_paid_total::text,
    'invoice_credited_total', p.invoice_credited_total::text,
    'asset_id', p.asset_id, 'reason', p.reason, 'evidence_ref', p.evidence_ref,
    'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- As in 0036, with the new action.
CREATE OR REPLACE FUNCTION vr.proposing_purpose(p_action text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  CASE p_action
    WHEN 'INVOICE_REVERSAL', 'PREFUND_CORRECTION', 'SETTLEMENT_DESTINATION', 'SETTLEMENT_BATCH',
         'ORDER_RECONSTRUCTION', 'BATCH_RECONSTRUCTION', 'CREDIT_NOTE' THEN RETURN 'finance';
    WHEN 'TENANT_RESUME', 'BOOK_UNFREEZE', 'PAYOUT_LIMITS' THEN RETURN 'operations';
  END CASE;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Commands (finance)
-- ---------------------------------------------------------------------------------------------

-- An invoice in the caller's scope, with its corporate book locked first, as every other invoice command locks them.
CREATE FUNCTION vr.lock_invoice(p_tenant uuid, p_invoice uuid) RETURNS vr.service_invoice
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE i vr.service_invoice;
BEGIN
  SELECT * INTO i FROM vr.service_invoice WHERE invoice_id = p_invoice AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'invoice is not in the caller''s scope';
  END IF;
  PERFORM vr.lock_corporate_book(p_tenant, i.book_id);
  SELECT * INTO STRICT i FROM vr.service_invoice WHERE invoice_id = p_invoice FOR UPDATE;
  RETURN i;
END $$;

-- Maker: propose to credit part or all of an invoice that the merchant has paid at least in part.
CREATE FUNCTION vr_api.propose_credit_note(p_invoice_id uuid, p_amount text, p_reason text, p_evidence_ref text,
                                           p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_amount numeric := vr.parse_amount(p_amount);
  i vr.service_invoice; p vr.approval_proposal; v_refund numeric;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  p.authorization_epoch := vr.lock_epoch();
  i := vr.lock_invoice(c.tenant_id, p_invoice_id);
  IF i.paid_total = 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'nothing of this invoice is paid; it is reversed whole with propose_invoice_reversal, not credited';
  END IF;
  IF i.credited_total + v_amount > i.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the credit exceeds what is not credited yet of this invoice';
  END IF;
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := i.book_id;
  p.action := 'CREDIT_NOTE';
  p.invoice_id := i.invoice_id;
  p.target_journal_id := i.issue_journal_id;
  p.amount := v_amount;
  p.invoice_paid_total := i.paid_total;
  p.invoice_credited_total := i.credited_total;
  p.asset_id := i.asset_id;
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.credit_note_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a credit note needs a reason of 3-500 characters and evidence of 3-300 characters';
  END;
  v_refund := vr.overpaid(i.amount, i.paid_total, i.credited_total + v_amount)
              - vr.overpaid(i.amount, i.paid_total, i.credited_total);
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'invoice_id', p.invoice_id));
  -- What the checker decides on: the credit, and how much of it is money owed back.
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'amount', p.amount::text,
                            'receivable_part', (v_amount - v_refund)::text, 'refund_part', v_refund::text);
END $$;

-- Checker: a different person approves the exact digest before expiry; the credit note posts once.
CREATE FUNCTION vr_api.approve_credit_note(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; i vr.service_invoice;
  v_refund numeric; v_receivable numeric; v_journal uuid;
  v_charts text[] := ARRAY['C400']; v_sides text[] := ARRAY['D']; v_amounts numeric[];
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'CREDIT_NOTE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a credit note', p.action);
  END IF;
  v_epoch := vr.lock_epoch();
  i := vr.lock_invoice(c.tenant_id, p.invoice_id);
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.credit_note_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  -- A payment or another credit note since the proposal changes what the checker saw.
  IF i.paid_total <> p.invoice_paid_total OR i.credited_total <> p.invoice_credited_total THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the invoice changed after the proposal; propose again';
  END IF;

  v_refund := vr.overpaid(i.amount, i.paid_total, i.credited_total + p.amount)
              - vr.overpaid(i.amount, i.paid_total, i.credited_total);
  v_receivable := p.amount - v_refund;
  v_amounts := ARRAY[p.amount];
  IF v_receivable > 0 THEN
    v_charts := array_append(v_charts, 'C110'); v_sides := array_append(v_sides, 'C');
    v_amounts := array_append(v_amounts, v_receivable);
  END IF;
  IF v_refund > 0 THEN
    v_charts := array_append(v_charts, 'C220'); v_sides := array_append(v_sides, 'C');
    v_amounts := array_append(v_amounts, v_refund);
  END IF;
  v_journal := vr.post_journal(c.tenant_id, p.book_id, 'R11', 'credit-note:' || p.proposal_id,
    v_charts, v_sides, v_amounts, p_reference => p.invoice_id, p_evidence_ref => p.evidence_ref);
  INSERT INTO vr.credit_note (proposal_id, tenant_id, book_id, invoice_id, journal_id, amount, receivable_part, refund_part)
  VALUES (p.proposal_id, c.tenant_id, p.book_id, p.invoice_id, v_journal, p.amount, v_receivable, v_refund);
  UPDATE vr.service_invoice SET credited_total = credited_total + p.amount,
         state = CASE WHEN paid_total + credited_total + p.amount >= amount THEN 'PAID' ELSE state END, updated_at = now()
   WHERE invoice_id = p.invoice_id RETURNING * INTO STRICT i;
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_journal_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, v_journal);
  PERFORM vr.emit(c.tenant_id, 'invoice.credited', 'service_invoice', p.invoice_id,
                  jsonb_build_object('invoice_id', p.invoice_id, 'journal_id', v_journal, 'proposal_id', p_proposal_id,
                                     'amount', p.amount::text, 'refund_part', v_refund::text));
  RETURN jsonb_build_object('journal_id', v_journal, 'invoice_id', p.invoice_id, 'state', i.state,
                            'amount', p.amount::text, 'receivable_part', v_receivable::text,
                            'refund_part', v_refund::text);
END $$;

-- R12: a debit on VolumeRail's own bank statement repaid the merchant what credit notes left owed back.
CREATE FUNCTION vr_api.record_credit_refund(p_idem_key text, p_invoice_id uuid, p_amount text, p_bank_proof_ref text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_hash text := vr.digest(jsonb_build_object('op', 'record_credit_refund', 'invoice_id', p_invoice_id,
                                              'amount', p_amount, 'bank_proof_ref', p_bank_proof_ref));
  v_amount numeric; i vr.service_invoice; v_replay jsonb; v_owed numeric; v_journal uuid; v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  IF p_bank_proof_ref IS NULL OR length(p_bank_proof_ref) NOT BETWEEN 3 AND 300 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a repayment needs a bank debit reference';
  END IF;
  i := vr.lock_invoice(c.tenant_id, p_invoice_id);
  v_replay := vr.idem_lookup(c.tenant_id, 'record_credit_refund', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  IF EXISTS (SELECT 1 FROM vr.credit_refund r WHERE r.tenant_id = c.tenant_id AND r.book_id = i.book_id
                                                AND r.bank_proof_ref = p_bank_proof_ref) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this bank debit was already recorded as a repayment';
  END IF;
  v_owed := vr.overpaid(i.amount, i.paid_total, i.credited_total) - i.refunded_total;
  IF v_amount > v_owed THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the repayment exceeds what is owed back for this invoice';
  END IF;
  v_journal := vr.post_journal(c.tenant_id, i.book_id, 'R12', 'credit-refund:' || p_idem_key,
    ARRAY['C220', 'C100'], ARRAY['D', 'C'], ARRAY[v_amount, v_amount],
    p_reference => i.invoice_id, p_evidence_ref => p_bank_proof_ref);
  INSERT INTO vr.credit_refund (tenant_id, book_id, invoice_id, journal_id, amount, bank_proof_ref)
  VALUES (c.tenant_id, i.book_id, i.invoice_id, v_journal, v_amount, p_bank_proof_ref);
  UPDATE vr.service_invoice SET refunded_total = refunded_total + v_amount, updated_at = now()
   WHERE invoice_id = i.invoice_id;
  v_result := jsonb_build_object('journal_id', v_journal, 'invoice_id', i.invoice_id,
                                 'still_owed', (v_owed - v_amount)::text);
  PERFORM vr.idem_store(c.tenant_id, 'record_credit_refund', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'invoice.refunded', 'service_invoice', i.invoice_id,
                  jsonb_build_object('invoice_id', i.invoice_id, 'amount', v_amount::text));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- J12, as in 0005: a payment is at most what the credit notes left to pay.
CREATE OR REPLACE FUNCTION vr_api.record_invoice_payment(p_idem_key text, p_invoice_id uuid, p_amount text, p_bank_proof_ref text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_hash text := vr.digest(jsonb_build_object('op', 'record_invoice_payment', 'invoice_id', p_invoice_id,
                                              'amount', p_amount, 'bank_proof_ref', p_bank_proof_ref));
  v_amount numeric; v_book_id uuid; v_book vr.book; v_inv vr.service_invoice; v_replay jsonb; v_journal uuid; v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  IF p_bank_proof_ref IS NULL OR length(p_bank_proof_ref) NOT BETWEEN 3 AND 300 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a payment needs a bank receipt reference';
  END IF;
  SELECT i.book_id INTO v_book_id FROM vr.service_invoice i WHERE i.invoice_id = p_invoice_id AND i.tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'invoice is not in the caller''s scope';
  END IF;
  v_book := vr.lock_corporate_book(c.tenant_id, v_book_id);
  SELECT * INTO STRICT v_inv FROM vr.service_invoice WHERE invoice_id = p_invoice_id FOR UPDATE;
  v_replay := vr.idem_lookup(c.tenant_id, 'record_invoice_payment', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  IF v_inv.state = 'REVERSED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'invoice was reversed';
  END IF;
  IF v_inv.paid_total + v_inv.credited_total + v_amount > v_inv.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'payment exceeds the unpaid invoice amount';
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J12', 'invoice-payment:' || p_idem_key,
    ARRAY['C100', 'C110'], ARRAY['D', 'C'], ARRAY[v_amount, v_amount],
    p_reference => v_inv.invoice_id, p_evidence_ref => p_bank_proof_ref);
  UPDATE vr.service_invoice SET paid_total = paid_total + v_amount,
         state = CASE WHEN paid_total + credited_total + v_amount = amount THEN 'PAID' ELSE 'PARTIALLY_PAID' END,
         updated_at = now()
   WHERE invoice_id = v_inv.invoice_id;
  v_result := jsonb_build_object('journal_id', v_journal, 'invoice_id', v_inv.invoice_id);
  PERFORM vr.idem_store(c.tenant_id, 'record_invoice_payment', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'invoice.paid', 'service_invoice', v_inv.invoice_id,
                  jsonb_build_object('invoice_id', v_inv.invoice_id, 'amount', v_amount::text));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- As in 0031, and only for a reversal: a credit note names an invoice too.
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
  IF p.action <> 'INVOICE_REVERSAL' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not an invoice reversal', p.action);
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

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to one purpose group; the
-- replaced functions keep their grants. As in 0012 and 0020, the merchant-facing and service groups read the approval
-- envelope column by column.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.credit_note, vr.credit_refund FROM PUBLIC;
GRANT SELECT ON vr.credit_note, vr.credit_refund TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                                    vr_rt_operations, vr_rt_finance;
REVOKE EXECUTE ON FUNCTION
  vr.assert_invoice_totals(),
  vr.credit_note_digest(vr.approval_proposal),
  vr.overpaid(numeric, numeric, numeric),
  vr.lock_invoice(uuid, uuid),
  vr_api.propose_credit_note(uuid, text, text, text, integer),
  vr_api.approve_credit_note(uuid, text),
  vr_api.record_credit_refund(text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  vr_api.propose_credit_note(uuid, text, text, text, integer),
  vr_api.approve_credit_note(uuid, text),
  vr_api.record_credit_refund(text, uuid, text, text) TO vr_rt_finance;
GRANT SELECT (invoice_paid_total, invoice_credited_total) ON vr.approval_proposal
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

-- As in 0036: every action of the envelope is withdrawn by the purpose group whose command proposes it.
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
                      ('CREDIT_NOTE', 'propose_credit_note'),
                      ('TENANT_RESUME', 'propose_resume'),
                      ('BOOK_UNFREEZE', 'propose_unfreeze'),
                      ('PAYOUT_LIMITS', 'propose_payout_limits')) AS m (action, proposer) USING (action)
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace
      WHERE n.nspname = 'vr_api' AND f.proname = m.proposer
        AND has_function_privilege('vr_rt_' || vr.proposing_purpose(a.action), f.oid, 'EXECUTE'));
  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION '0037: not withdrawn by the purpose group that proposes it: %', v_unknown;
  END IF;
END $$;
