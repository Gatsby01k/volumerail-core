-- 0005 — Corporate book: founder funding, service invoices, invoice payments and the person-level
-- maker/checker correction of an unpaid invoice.
--
-- Source: financial specification §4–§5 (J11, J12, J16, J17); product/operations "Roles,
-- approvals and staffing" (approval envelope, person identity ≠ login identity); durable
-- contracts §4 (privileged corrections are typed commands, not a balance editor).

CREATE TABLE vr.service_invoice (
  invoice_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  book_id             uuid NOT NULL,
  merchant_party_id   uuid NOT NULL REFERENCES vr.party,
  asset_id            text NOT NULL REFERENCES vr.asset,
  amount              numeric(38,0) NOT NULL CHECK (amount > 0),
  paid_total          numeric(38,0) NOT NULL DEFAULT 0 CHECK (paid_total >= 0),
  state               text NOT NULL DEFAULT 'ISSUED' CHECK (state IN ('ISSUED', 'PARTIALLY_PAID', 'PAID', 'REVERSED')),
  issue_journal_id    uuid NOT NULL,
  reversal_journal_id uuid,
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (paid_total <= amount),
  UNIQUE (tenant_id, book_id, invoice_id),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  FOREIGN KEY (tenant_id, book_id, issue_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id)
);

-- Approval envelope: canonical digest of the exact action, maker person, expiry. Single use.
CREATE TABLE vr.approval_proposal (
  proposal_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL,
  book_id           uuid NOT NULL,
  action            text NOT NULL CHECK (action = 'INVOICE_REVERSAL'),
  invoice_id        uuid NOT NULL,
  target_journal_id uuid NOT NULL,
  amount            numeric(38,0) NOT NULL CHECK (amount > 0),
  asset_id          text NOT NULL REFERENCES vr.asset,
  reason            text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  evidence_ref      text NOT NULL CHECK (length(evidence_ref) BETWEEN 3 AND 300),
  maker_login       name NOT NULL,
  maker_person_id   uuid NOT NULL REFERENCES vr.person,
  payload_digest    text NOT NULL,
  expires_at        timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, proposal_id),
  FOREIGN KEY (tenant_id, book_id, invoice_id) REFERENCES vr.service_invoice (tenant_id, book_id, invoice_id)
);

CREATE TABLE vr.approval_consumption (
  proposal_id       uuid PRIMARY KEY,
  tenant_id         uuid NOT NULL,
  checker_login     name NOT NULL,
  checker_person_id uuid NOT NULL REFERENCES vr.person,
  result_journal_id uuid NOT NULL,
  consumed_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES vr.approval_proposal (tenant_id, proposal_id)
);

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.service_invoice FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('invoice:state', 'paid_total', 'once:reversal_journal_id', 'updated_at');
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.approval_proposal FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.approval_consumption FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.service_invoice FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.approval_proposal FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.approval_consumption FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

CREATE FUNCTION vr.lock_corporate_book(p_tenant uuid, p_book uuid) RETURNS vr.book
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_book vr.book;
BEGIN
  SELECT * INTO v_book FROM vr.book WHERE book_id = p_book AND tenant_id = p_tenant FOR UPDATE;
  IF NOT FOUND OR v_book.book_class <> 'CORPORATE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a corporate book in the caller''s scope';
  END IF;
  RETURN v_book;
END $$;

-- J17: own founder funding confirmed at VolumeRail's bank. Never client deposits.
CREATE FUNCTION vr_api.record_founder_funding(p_idem_key text, p_book_id uuid, p_amount text, p_bank_proof_ref text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_hash text := vr.digest(jsonb_build_object('op', 'record_founder_funding', 'book_id', p_book_id, 'amount', p_amount,
                                              'bank_proof_ref', p_bank_proof_ref));
  v_amount numeric; v_book vr.book; v_replay jsonb; v_journal uuid; v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  IF p_bank_proof_ref IS NULL OR length(p_bank_proof_ref) NOT BETWEEN 3 AND 300 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'funding needs a bank receipt reference';
  END IF;
  v_book := vr.lock_corporate_book(c.tenant_id, p_book_id);
  v_replay := vr.idem_lookup(c.tenant_id, 'record_founder_funding', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J17', 'funding:' || p_idem_key,
    ARRAY['C100', 'C300'], ARRAY['D', 'C'], ARRAY[v_amount, v_amount], p_evidence_ref => p_bank_proof_ref);
  v_result := jsonb_build_object('journal_id', v_journal);
  PERFORM vr.idem_store(c.tenant_id, 'record_founder_funding', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'funding.recorded', 'book', v_book.book_id,
                  jsonb_build_object('book_id', v_book.book_id, 'amount', v_amount::text, 'journal_id', v_journal));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- J11: VolumeRail's own contracted service fee. Separate from processor fees (J04/J08).
CREATE FUNCTION vr_api.issue_service_invoice(p_idem_key text, p_book_id uuid, p_merchant_party_id uuid, p_amount text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  v_hash text := vr.digest(jsonb_build_object('op', 'issue_service_invoice', 'book_id', p_book_id,
                                              'merchant_party_id', p_merchant_party_id, 'amount', p_amount));
  v_amount numeric; v_book vr.book; v_replay jsonb; v_journal uuid; v_invoice uuid := gen_random_uuid(); v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  v_book := vr.lock_corporate_book(c.tenant_id, p_book_id);
  v_replay := vr.idem_lookup(c.tenant_id, 'issue_service_invoice', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.party p WHERE p.party_id = p_merchant_party_id AND p.kind = 'MERCHANT') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'invoices are issued to a merchant party';
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J11', 'invoice:' || v_invoice,
    ARRAY['C110', 'C400'], ARRAY['D', 'C'], ARRAY[v_amount, v_amount], p_reference => v_invoice);
  INSERT INTO vr.service_invoice (invoice_id, tenant_id, book_id, merchant_party_id, asset_id, amount, issue_journal_id)
  VALUES (v_invoice, c.tenant_id, v_book.book_id, p_merchant_party_id, v_book.asset_id, v_amount, v_journal);
  v_result := jsonb_build_object('invoice_id', v_invoice, 'journal_id', v_journal);
  PERFORM vr.idem_store(c.tenant_id, 'issue_service_invoice', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'invoice.issued', 'service_invoice', v_invoice,
                  jsonb_build_object('invoice_id', v_invoice, 'amount', v_amount::text));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- J12: a confirmed bank receipt pays (part of) an invoice.
CREATE FUNCTION vr_api.record_invoice_payment(p_idem_key text, p_invoice_id uuid, p_amount text, p_bank_proof_ref text)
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
  IF v_inv.paid_total + v_amount > v_inv.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'payment exceeds the unpaid invoice amount';
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J12', 'invoice-payment:' || p_idem_key,
    ARRAY['C100', 'C110'], ARRAY['D', 'C'], ARRAY[v_amount, v_amount],
    p_reference => v_inv.invoice_id, p_evidence_ref => p_bank_proof_ref);
  UPDATE vr.service_invoice SET paid_total = paid_total + v_amount,
         state = CASE WHEN paid_total + v_amount = amount THEN 'PAID' ELSE 'PARTIALLY_PAID' END, updated_at = now()
   WHERE invoice_id = v_inv.invoice_id;
  v_result := jsonb_build_object('journal_id', v_journal, 'invoice_id', v_inv.invoice_id);
  PERFORM vr.idem_store(c.tenant_id, 'record_invoice_payment', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'invoice.paid', 'service_invoice', v_inv.invoice_id,
                  jsonb_build_object('invoice_id', v_inv.invoice_id, 'amount', v_amount::text));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- Canonical digest of the exact action. Expiry is encoded as epoch milliseconds so the digest
-- does not depend on the session time zone of the maker or the checker.
CREATE FUNCTION vr.reversal_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'invoice_id', p.invoice_id, 'target_journal_id', p.target_journal_id, 'amount', p.amount::text,
    'asset_id', p.asset_id, 'reason', p.reason, 'evidence_ref', p.evidence_ref,
    'maker_person_id', p.maker_person_id,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text))
$$;

-- Maker: propose the exact reversal of an unpaid invoice.
CREATE FUNCTION vr_api.propose_invoice_reversal(p_invoice_id uuid, p_reason text, p_evidence_ref text, p_ttl_seconds integer)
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

-- Checker: a different person approves the exact digest before expiry; the reversal posts once
-- (J16, linked to the original J11) and the proposal is consumed.
CREATE FUNCTION vr_api.approve_invoice_reversal(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_inv vr.service_invoice; v_journal uuid;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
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
