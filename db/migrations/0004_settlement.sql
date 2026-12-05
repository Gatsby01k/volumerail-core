-- 0004 — Settlement, obligations, bank receipts and freezes.
--
-- Source: financial specification §2 (merchant settlement, failed settlement), §5 (J13–J15),
-- §7 (one bank receipt = one allocation budget across obligations; partial discharge keeps the
-- residual); durable contracts §4.

CREATE TABLE vr.obligation (
  obligation_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL,
  book_id              uuid NOT NULL,
  kind                 text NOT NULL CHECK (kind = 'MERCHANT_SETTLEMENT'),
  creditor_party_id    uuid NOT NULL REFERENCES vr.party,
  debtor_party_id      uuid NOT NULL REFERENCES vr.party,
  asset_id             text NOT NULL REFERENCES vr.asset,
  amount               numeric(38,0) NOT NULL CHECK (amount > 0),
  discharged_total     numeric(38,0) NOT NULL DEFAULT 0 CHECK (discharged_total >= 0),
  state                text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'PARTIAL', 'DISCHARGED')),
  bank_destination_ref text NOT NULL CHECK (bank_destination_ref ~ '^[0-9a-f]{64}$'),
  source_journal_id    uuid NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (discharged_total <= amount),  -- a closed case never extinguishes an unpaid residual
  UNIQUE (tenant_id, book_id, obligation_id),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  FOREIGN KEY (tenant_id, book_id, source_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id)
);

-- A canonical bank credit with one immutable amount: the total budget for every discharge it backs.
CREATE TABLE vr.bank_receipt (
  receipt_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  book_id         uuid NOT NULL,
  observation_id  uuid NOT NULL REFERENCES vr.observation,
  movement_ref    text NOT NULL,
  asset_id        text NOT NULL REFERENCES vr.asset,
  amount          numeric(38,0) NOT NULL CHECK (amount > 0),
  allocated_total numeric(38,0) NOT NULL DEFAULT 0 CHECK (allocated_total >= 0),
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (allocated_total <= amount),   -- receipt budget enforced by the database itself
  UNIQUE (tenant_id, book_id, receipt_id),
  UNIQUE (book_id, movement_ref),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id)
);

CREATE TABLE vr.discharge (
  discharge_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  book_id        uuid NOT NULL,
  obligation_id  uuid NOT NULL,
  receipt_id     uuid NOT NULL,
  allocation_key text NOT NULL,
  payload_hash   text NOT NULL,
  amount         numeric(38,0) NOT NULL CHECK (amount > 0),
  journal_id     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, allocation_key),
  FOREIGN KEY (tenant_id, book_id, obligation_id) REFERENCES vr.obligation (tenant_id, book_id, obligation_id),
  FOREIGN KEY (tenant_id, book_id, receipt_id) REFERENCES vr.bank_receipt (tenant_id, book_id, receipt_id),
  FOREIGN KEY (tenant_id, book_id, journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id)
);

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.obligation FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('obligation:state', 'discharged_total', 'updated_at');
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.bank_receipt FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('allocated_total', 'updated_at');
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.discharge FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.obligation FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.bank_receipt FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.discharge FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- Totals may only move in their own direction; the CHECKs above bound them.
CREATE FUNCTION vr.guard_monotonic() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Nested: a column of the other table must never be referenced (PL/pgSQL does not short-circuit).
  IF TG_TABLE_NAME = 'obligation' THEN
    IF NEW.discharged_total < OLD.discharged_total THEN
      RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'a discharge cannot be undone by editing the total';
    END IF;
  ELSIF TG_TABLE_NAME = 'bank_receipt' THEN
    IF NEW.allocated_total < OLD.allocated_total THEN
      RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'a receipt allocation cannot be undone by editing the total';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monotonic BEFORE UPDATE ON vr.obligation FOR EACH ROW EXECUTE FUNCTION vr.guard_monotonic();
CREATE TRIGGER monotonic BEFORE UPDATE ON vr.bank_receipt FOR EACH ROW EXECUTE FUNCTION vr.guard_monotonic();

-- J13: the processor has committed a settlement to the merchant's verified bank destination. The
-- obligation stays open until bank evidence discharges it.
CREATE FUNCTION vr_api.commit_settlement(p_idem_key text, p_book_id uuid, p_amount text, p_bank_destination_ref text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_hash text := vr.digest(jsonb_build_object('op', 'commit_settlement', 'book_id', p_book_id, 'amount', p_amount,
                                              'bank_destination_ref', p_bank_destination_ref));
  v_amount numeric; v_tenant vr.tenant; v_book vr.book; v_replay jsonb; v_debtor uuid;
  v_obligation uuid := gen_random_uuid(); v_journal uuid; v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  IF p_bank_destination_ref IS NULL OR p_bank_destination_ref !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'bank destination must be a verified destination digest';
  END IF;
  v_tenant := vr.lock_tenant(c.tenant_id);
  SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id FOR UPDATE;
  IF NOT FOUND OR v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a servicing book in the caller''s scope';
  END IF;
  v_replay := vr.idem_lookup(c.tenant_id, 'commit_settlement', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  SELECT f.fund_holder_party_id INTO STRICT v_debtor FROM vr.funding_perimeter f WHERE f.perimeter_id = v_book.perimeter_id;

  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J13', 'settlement:' || v_obligation,
    ARRAY['P140', 'M200', 'P100', 'M240'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_amount, v_amount, v_amount, v_amount], p_reference => v_obligation);
  INSERT INTO vr.obligation (obligation_id, tenant_id, book_id, kind, creditor_party_id, debtor_party_id, asset_id,
                             amount, bank_destination_ref, source_journal_id)
  VALUES (v_obligation, c.tenant_id, v_book.book_id, 'MERCHANT_SETTLEMENT', v_book.merchant_party_id, v_debtor,
          v_book.asset_id, v_amount, p_bank_destination_ref, v_journal);
  v_result := jsonb_build_object('obligation_id', v_obligation, 'journal_id', v_journal, 'state', 'OPEN');
  PERFORM vr.idem_store(c.tenant_id, 'commit_settlement', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'settlement.committed', 'obligation', v_obligation,
                  jsonb_build_object('obligation_id', v_obligation, 'amount', v_amount::text));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- J15: authorised restriction of available funds. Allowed while execution is paused.
CREATE FUNCTION vr_api.apply_freeze(p_idem_key text, p_book_id uuid, p_amount text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_hash text := vr.digest(jsonb_build_object('op', 'apply_freeze', 'book_id', p_book_id, 'amount', p_amount, 'reason', p_reason));
  v_amount numeric; v_book vr.book; v_replay jsonb; v_journal uuid; v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a freeze needs a reason';
  END IF;
  PERFORM vr.lock_tenant(c.tenant_id);
  SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id FOR UPDATE;
  IF NOT FOUND OR v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a servicing book in the caller''s scope';
  END IF;
  v_replay := vr.idem_lookup(c.tenant_id, 'apply_freeze', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J15', 'freeze:' || p_idem_key,
    ARRAY['P150', 'M200', 'P100', 'M250'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_amount, v_amount, v_amount, v_amount], p_evidence_ref => p_reason);
  v_result := jsonb_build_object('journal_id', v_journal);
  PERFORM vr.idem_store(c.tenant_id, 'apply_freeze', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'freeze.applied', 'book', v_book.book_id,
                  jsonb_build_object('book_id', v_book.book_id, 'amount', v_amount::text, 'journal_id', v_journal));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- Register a verified bank credit as a canonical receipt with its own allocation budget.
CREATE FUNCTION vr_api.register_bank_receipt(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_existing vr.bank_receipt; v_receipt uuid;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'BANK_CREDIT');
  v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  SELECT * INTO v_existing FROM vr.bank_receipt WHERE book_id = v_book.book_id AND movement_ref = o.movement_ref;
  IF FOUND THEN
    IF v_existing.amount <> o.amount THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'bank movement was already registered with a different amount';
    END IF;
    RETURN jsonb_build_object('receipt_id', v_existing.receipt_id, 'replayed', true);
  END IF;
  INSERT INTO vr.bank_receipt (tenant_id, book_id, observation_id, movement_ref, asset_id, amount)
  VALUES (c.tenant_id, v_book.book_id, o.observation_id, o.movement_ref, o.asset_id, o.amount)
  RETURNING receipt_id INTO v_receipt;
  PERFORM vr.emit(c.tenant_id, 'bank_receipt.registered', 'bank_receipt', v_receipt,
                  jsonb_build_object('receipt_id', v_receipt, 'amount', o.amount::text));
  RETURN jsonb_build_object('receipt_id', v_receipt, 'replayed', false);
END $$;

-- J14: discharge part or all of an obligation from a receipt's remaining budget. Receipt and
-- obligation are locked together; the same allocation replays; altered facts conflict.
CREATE FUNCTION vr_api.allocate_receipt(p_receipt_id uuid, p_obligation_id uuid, p_amount text, p_allocation_key text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  v_amount numeric; v_hash text; v_book_id uuid; v_book vr.book; v_receipt vr.bank_receipt; v_obl vr.obligation;
  v_prior vr.discharge; v_journal uuid; v_discharge uuid := gen_random_uuid(); v_remaining numeric;
BEGIN
  PERFORM vr.check_key('allocation key', p_allocation_key);
  v_amount := vr.parse_amount(p_amount);
  v_hash := vr.digest(jsonb_build_object('receipt_id', p_receipt_id, 'obligation_id', p_obligation_id, 'amount', p_amount));
  SELECT r.book_id INTO v_book_id FROM vr.bank_receipt r WHERE r.receipt_id = p_receipt_id AND r.tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'bank receipt is not in the caller''s scope';
  END IF;
  SELECT * INTO STRICT v_book FROM vr.book WHERE book_id = v_book_id FOR UPDATE;
  SELECT * INTO STRICT v_receipt FROM vr.bank_receipt WHERE receipt_id = p_receipt_id FOR UPDATE;
  SELECT * INTO v_obl FROM vr.obligation WHERE obligation_id = p_obligation_id AND tenant_id = c.tenant_id FOR UPDATE;
  IF NOT FOUND OR v_obl.book_id <> v_receipt.book_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'obligation is not in the same book as the receipt';
  END IF;

  SELECT * INTO v_prior FROM vr.discharge WHERE tenant_id = c.tenant_id AND allocation_key = p_allocation_key;
  IF FOUND THEN
    IF v_prior.payload_hash <> v_hash THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'allocation key was already used for a different allocation';
    END IF;
    RETURN jsonb_build_object('discharge_id', v_prior.discharge_id, 'journal_id', v_prior.journal_id,
                              'remaining', (v_obl.amount - v_obl.discharged_total)::text, 'replayed', true);
  END IF;

  IF v_receipt.asset_id <> v_obl.asset_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'receipt and obligation are in different assets';
  END IF;
  IF v_receipt.allocated_total + v_amount > v_receipt.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402',
      MESSAGE = format('bank receipt allocation budget exceeded: %s remaining', v_receipt.amount - v_receipt.allocated_total);
  END IF;
  IF v_obl.discharged_total + v_amount > v_obl.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('allocation exceeds the remaining obligation %s', v_obl.amount - v_obl.discharged_total);
  END IF;

  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J14', 'discharge:' || p_allocation_key,
    ARRAY['M240', 'P140'], ARRAY['D', 'C'], ARRAY[v_amount, v_amount],
    p_reference => v_obl.obligation_id, p_evidence_ref => v_receipt.observation_id::text);
  INSERT INTO vr.discharge (discharge_id, tenant_id, book_id, obligation_id, receipt_id, allocation_key, payload_hash,
                            amount, journal_id)
  VALUES (v_discharge, c.tenant_id, v_book.book_id, v_obl.obligation_id, v_receipt.receipt_id, p_allocation_key, v_hash,
          v_amount, v_journal);
  UPDATE vr.bank_receipt SET allocated_total = allocated_total + v_amount, updated_at = now()
   WHERE receipt_id = v_receipt.receipt_id;
  v_remaining := v_obl.amount - v_obl.discharged_total - v_amount;
  UPDATE vr.obligation SET discharged_total = discharged_total + v_amount,
         state = CASE WHEN v_remaining = 0 THEN 'DISCHARGED' ELSE 'PARTIAL' END, updated_at = now()
   WHERE obligation_id = v_obl.obligation_id;
  PERFORM vr.emit(c.tenant_id, 'obligation.discharged', 'obligation', v_obl.obligation_id,
                  jsonb_build_object('obligation_id', v_obl.obligation_id, 'amount', v_amount::text,
                                     'remaining', v_remaining::text));
  RETURN jsonb_build_object('discharge_id', v_discharge, 'journal_id', v_journal, 'remaining', v_remaining::text,
                            'replayed', false);
END $$;
