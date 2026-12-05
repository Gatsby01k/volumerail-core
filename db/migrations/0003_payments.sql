-- 0003 — Payments: beneficiaries, idempotency, durable observations, external movements,
-- collections, orders, reservations, immutable instructions and the commands T1–T4.
--
-- Source: system architecture §3–§6 (entities, T1–T4, safe retry table, state machines);
-- financial specification §2, §5, §6; durable contracts §3–§4 (attempt identity, refunds).
--
-- P0 runs exactly one attempt per order (generation = 1). Multi-attempt execution is disabled
-- until it has its own model, contracts and tests (ADR16).

-- ---------------------------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------------------------

-- Immutable beneficiary version. The kernel stores a digest of the encrypted destination, never
-- the destination itself; changing a destination creates a new version.
CREATE TABLE vr.beneficiary_version (
  beneficiary_version_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES vr.tenant,
  method                 text NOT NULL CHECK (method ~ '^[A-Z][A-Z0-9_]{2,40}$'),
  destination_digest     text NOT NULL CHECK (destination_digest ~ '^[0-9a-f]{64}$'),
  created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by             name NOT NULL DEFAULT session_user,
  UNIQUE (tenant_id, beneficiary_version_id)
);

-- Transport idempotency: same tenant + endpoint + key and the same canonical request returns the
-- stored result; a different request with the same key is a conflict.
CREATE TABLE vr.idempotency (
  tenant_id    uuid NOT NULL REFERENCES vr.tenant,
  endpoint     text NOT NULL,
  idem_key     text NOT NULL,
  request_hash text NOT NULL,
  result       jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, endpoint, idem_key)
);

-- Durable inbox of external observations (T3). Delivery identity (source + message id) is
-- separate from economic movement identity (movement_ref). Raw payloads stay outside the kernel;
-- only their hash is kept.
CREATE TABLE vr.observation (
  observation_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES vr.tenant,
  source                text NOT NULL CHECK (source IN ('CALLBACK', 'STATUS_QUERY', 'STATEMENT', 'BANK')),
  message_id            text NOT NULL CHECK (length(message_id) BETWEEN 1 AND 200),
  assertion             text NOT NULL CHECK (assertion IN ('PREFUND_RECEIPT', 'COLLECTION_CREDIT',
                          'COLLECTION_RELEASE', 'COLLECTION_FEE', 'EXECUTED', 'NO_EXECUTION', 'FEE', 'BANK_CREDIT')),
  perimeter_id          uuid NOT NULL,
  asset_id              text NOT NULL REFERENCES vr.asset,
  amount                numeric(38,0) CHECK (amount >= 0),
  movement_ref          text CHECK (length(movement_ref) BETWEEN 1 AND 200),
  provider_execution_id uuid,
  related_movement_ref  text CHECK (length(related_movement_ref) BETWEEN 1 AND 200),
  payer_ref             text CHECK (payer_ref ~ '^[0-9a-f]{64}$'),
  raw_hash              text NOT NULL CHECK (raw_hash ~ '^[0-9a-f]{64}$'),
  authenticity          text NOT NULL CHECK (authenticity IN ('VERIFIED', 'UNVERIFIED')),
  payload_hash          text NOT NULL,
  received_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by           name NOT NULL DEFAULT session_user,
  UNIQUE (tenant_id, source, message_id),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id),
  CHECK (CASE assertion
    WHEN 'PREFUND_RECEIPT'    THEN movement_ref IS NOT NULL AND amount > 0
    WHEN 'COLLECTION_CREDIT'  THEN movement_ref IS NOT NULL AND amount > 0 AND payer_ref IS NOT NULL
    WHEN 'COLLECTION_RELEASE' THEN related_movement_ref IS NOT NULL AND amount > 0
    WHEN 'COLLECTION_FEE'     THEN movement_ref IS NOT NULL AND related_movement_ref IS NOT NULL AND amount > 0
    WHEN 'EXECUTED'           THEN provider_execution_id IS NOT NULL AND movement_ref IS NOT NULL AND amount > 0
    WHEN 'NO_EXECUTION'       THEN provider_execution_id IS NOT NULL AND movement_ref IS NULL AND amount IS NULL
    WHEN 'FEE'                THEN provider_execution_id IS NOT NULL AND amount >= 0 AND (amount = 0) = (movement_ref IS NULL)
    WHEN 'BANK_CREDIT'        THEN movement_ref IS NOT NULL AND amount > 0
  END)
);

-- One economically real external movement, recognised once regardless of how many deliveries
-- (callback, status query, statement) report it.
CREATE TABLE vr.external_movement (
  perimeter_id         uuid NOT NULL,
  movement_ref         text NOT NULL,
  tenant_id            uuid NOT NULL,
  direction            text NOT NULL CHECK (direction IN ('CREDIT', 'DEBIT')),
  amount               numeric(38,0) NOT NULL CHECK (amount > 0),
  asset_id             text NOT NULL REFERENCES vr.asset,
  instruction_id       uuid,
  classification       text NOT NULL CHECK (classification IN
                         ('PREFUND', 'COLLECTION', 'COLLECTION_FEE', 'EXECUTION', 'EXECUTION_FEE', 'EXCEPTION')),
  first_observation_id uuid NOT NULL REFERENCES vr.observation,
  journal_id           uuid,
  recorded_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (perimeter_id, movement_ref),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id)
);

-- Original incoming payment. Refund eligibility comes only from its recognised, released credit
-- and its original payer binding; refunds never take an arbitrary beneficiary.
CREATE TABLE vr.collection (
  collection_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL,
  book_id            uuid NOT NULL,
  perimeter_id       uuid NOT NULL,
  movement_ref       text NOT NULL,
  amount             numeric(38,0) NOT NULL CHECK (amount > 0),
  payer_ref          text NOT NULL CHECK (payer_ref ~ '^[0-9a-f]{64}$'),
  state              text NOT NULL DEFAULT 'PROVISIONAL' CHECK (state IN ('PROVISIONAL', 'AVAILABLE')),
  refund_allocated   numeric(38,0) NOT NULL DEFAULT 0 CHECK (refund_allocated >= 0),
  contradiction_flag boolean NOT NULL DEFAULT false,
  credit_journal_id  uuid NOT NULL,
  release_journal_id uuid,
  created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (refund_allocated <= amount),  -- aggregate refund bound enforced by the database itself
  UNIQUE (tenant_id, collection_id),
  UNIQUE (perimeter_id, movement_ref),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id)
);

CREATE TABLE vr.payment_order (
  order_id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL,
  book_id                 uuid NOT NULL,
  direction               text NOT NULL CHECK (direction IN ('PAYOUT', 'REFUND')),
  merchant_ref            text NOT NULL CHECK (length(merchant_ref) BETWEEN 1 AND 128),
  amount                  numeric(38,0) NOT NULL CHECK (amount > 0),
  fee_cap                 numeric(38,0) NOT NULL CHECK (fee_cap >= 0),
  asset_id                text NOT NULL REFERENCES vr.asset,
  beneficiary_version_id  uuid,
  refund_of_collection_id uuid,
  request_hash            text NOT NULL,
  state                   text NOT NULL DEFAULT 'RESERVED' CHECK (state IN ('RESERVED', 'CANCELLED',
                            'DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN', 'EXECUTED', 'NOT_EXECUTED')),
  has_financial_exception boolean NOT NULL DEFAULT false,
  cancel_requested_at     timestamptz,
  created_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, order_id),
  UNIQUE (tenant_id, book_id, order_id),
  UNIQUE (tenant_id, merchant_ref),  -- business-order uniqueness beside transport idempotency
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  FOREIGN KEY (tenant_id, beneficiary_version_id) REFERENCES vr.beneficiary_version (tenant_id, beneficiary_version_id),
  FOREIGN KEY (tenant_id, refund_of_collection_id) REFERENCES vr.collection (tenant_id, collection_id),
  CHECK ((direction = 'PAYOUT' AND beneficiary_version_id IS NOT NULL AND refund_of_collection_id IS NULL)
      OR (direction = 'REFUND' AND refund_of_collection_id IS NOT NULL AND beneficiary_version_id IS NULL))
);

-- Capacity reservation. Principal and fee cap resolve independently; the reservation is terminal
-- only when both have resolved. Only a pre-dispatch hold can expire.
CREATE TABLE vr.reservation (
  reservation_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL,
  book_id              uuid NOT NULL,
  order_id             uuid NOT NULL,
  generation           integer NOT NULL DEFAULT 1 CHECK (generation = 1),
  principal_amount     numeric(38,0) NOT NULL CHECK (principal_amount > 0),
  fee_cap              numeric(38,0) NOT NULL CHECK (fee_cap >= 0),
  principal_state      text NOT NULL DEFAULT 'HELD' CHECK (principal_state IN ('HELD', 'IN_FLIGHT', 'CONSUMED', 'RELEASED')),
  fee_state            text NOT NULL DEFAULT 'HELD' CHECK (fee_state IN ('HELD', 'RESOLVED')),
  fee_consumed         numeric(38,0),
  fee_released         numeric(38,0),
  fee_excess           numeric(38,0),
  expires_at           timestamptz NOT NULL,
  reserve_journal_id   uuid NOT NULL,
  principal_journal_id uuid,
  fee_journal_id       uuid,
  created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, order_id, reservation_id),
  UNIQUE (order_id, generation),
  FOREIGN KEY (tenant_id, book_id, order_id) REFERENCES vr.payment_order (tenant_id, book_id, order_id),
  FOREIGN KEY (tenant_id, book_id, reserve_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  CHECK (fee_state <> 'RESOLVED' OR (fee_consumed IS NOT NULL AND fee_released IS NOT NULL AND fee_excess IS NOT NULL
                                     AND fee_consumed + fee_released = fee_cap))
);

-- Immutable execution instruction. Its provider execution id and payload are persisted before
-- any dispatch; resends reuse exactly this identity and payload.
CREATE TABLE vr.execution_instruction (
  instruction_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL,
  book_id               uuid NOT NULL,
  order_id              uuid NOT NULL,
  reservation_id        uuid NOT NULL,
  generation            integer NOT NULL DEFAULT 1 CHECK (generation = 1),
  perimeter_id          uuid NOT NULL,
  provider_execution_id uuid NOT NULL,
  amount                numeric(38,0) NOT NULL CHECK (amount > 0),
  fee_cap               numeric(38,0) NOT NULL CHECK (fee_cap >= 0),
  asset_id              text NOT NULL REFERENCES vr.asset,
  beneficiary_digest    text NOT NULL CHECK (beneficiary_digest ~ '^[0-9a-f]{64}$'),
  authorization_epoch   bigint NOT NULL,
  payload               jsonb NOT NULL,
  payload_digest        text NOT NULL,
  state                 text NOT NULL DEFAULT 'PREPARED' CHECK (state IN ('PREPARED', 'CANCELLED_BEFORE_DISPATCH',
                          'DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN', 'EXECUTED', 'NO_EXECUTION_PROVEN')),
  dispatch_committed_at timestamptz,
  dispatch_journal_id   uuid,
  terminal_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (order_id, generation),                    -- one execution authority per order in P0
  UNIQUE (perimeter_id, provider_execution_id),
  FOREIGN KEY (tenant_id, order_id, reservation_id) REFERENCES vr.reservation (tenant_id, order_id, reservation_id),
  FOREIGN KEY (tenant_id, book_id, order_id) REFERENCES vr.payment_order (tenant_id, book_id, order_id),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id)
);

-- The gateway records send authorization immediately before it transmits the persisted payload.
CREATE TABLE vr.send_authorization (
  instruction_id          uuid PRIMARY KEY REFERENCES vr.execution_instruction,
  tenant_id               uuid NOT NULL REFERENCES vr.tenant,
  authorization_epoch     bigint NOT NULL,
  tenant_control_version  bigint NOT NULL,
  authorized_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  authorized_by           name NOT NULL DEFAULT session_user
);

ALTER TABLE vr.journal ADD FOREIGN KEY (tenant_id, order_id) REFERENCES vr.payment_order (tenant_id, order_id);
ALTER TABLE vr.financial_incident ADD FOREIGN KEY (tenant_id, order_id) REFERENCES vr.payment_order (tenant_id, order_id);
ALTER TABLE vr.financial_incident ADD FOREIGN KEY (observation_id) REFERENCES vr.observation;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['beneficiary_version', 'idempotency', 'observation', 'external_movement', 'send_authorization']
  LOOP
    EXECUTE format('CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.%I
                    FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation()', t);
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.%I
                    FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['collection', 'payment_order', 'reservation', 'execution_instruction']
  LOOP
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.%I
                    FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation()', t);
  END LOOP;
END $$;

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.collection FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('collection:state', 'refund_allocated', 'flag:contradiction_flag', 'once:release_journal_id', 'updated_at');
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.payment_order FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('order:state', 'flag:has_financial_exception', 'once:cancel_requested_at', 'updated_at');
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.reservation FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('principal:principal_state', 'fee:fee_state', 'once:fee_consumed', 'once:fee_released',
                  'once:fee_excess', 'once:principal_journal_id', 'once:fee_journal_id', 'updated_at');
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.execution_instruction FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('instruction:state', 'once:dispatch_committed_at', 'once:dispatch_journal_id', 'once:terminal_at', 'updated_at');

-- ---------------------------------------------------------------------------------------------
-- Internal helpers
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr.idem_lookup(p_tenant uuid, p_endpoint text, p_key text, p_hash text) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r vr.idempotency;
BEGIN
  SELECT * INTO r FROM vr.idempotency i
  WHERE i.tenant_id = p_tenant AND i.endpoint = p_endpoint AND i.idem_key = p_key;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF r.request_hash <> p_hash THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('idempotency key %s was already used for a different %s request', p_key, p_endpoint);
  END IF;
  RETURN r.result || jsonb_build_object('replayed', true);
END $$;

CREATE FUNCTION vr.idem_store(p_tenant uuid, p_endpoint text, p_key text, p_hash text, p_result jsonb) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO vr.idempotency (tenant_id, endpoint, idem_key, request_hash, result)
  VALUES (p_tenant, p_endpoint, p_key, p_hash, p_result);
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION USING ERRCODE = 'VR409',
    MESSAGE = format('idempotency key %s is in use by a concurrent request; retry to read its result', p_key);
END $$;

CREATE FUNCTION vr.lock_tenant(p_tenant uuid) RETURNS vr.tenant
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE t vr.tenant;
BEGIN
  SELECT * INTO STRICT t FROM vr.tenant WHERE tenant_id = p_tenant FOR SHARE;
  RETURN t;
END $$;

CREATE FUNCTION vr.lock_epoch() RETURNS bigint
LANGUAGE sql SET search_path = pg_catalog, pg_temp
AS $$ SELECT current_epoch FROM vr.authority_epoch FOR SHARE $$;

-- Lock order everywhere: epoch → tenant control → book → order → reservation → instruction →
-- parent aggregate / obligation → balance rows (ascending account id, inside post_journal).
CREATE FUNCTION vr.lock_instruction_chain(p_tenant uuid, p_instruction uuid) RETURNS vr.book
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_book vr.book; v_book_id uuid; v_order uuid; v_res uuid;
BEGIN
  SELECT i.book_id, i.order_id, i.reservation_id INTO v_book_id, v_order, v_res
  FROM vr.execution_instruction i WHERE i.instruction_id = p_instruction AND i.tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'instruction is not in the caller''s scope';
  END IF;
  SELECT * INTO STRICT v_book FROM vr.book WHERE book_id = v_book_id FOR UPDATE;
  PERFORM 1 FROM vr.payment_order WHERE order_id = v_order FOR UPDATE;
  PERFORM 1 FROM vr.reservation WHERE reservation_id = v_res FOR UPDATE;
  PERFORM 1 FROM vr.execution_instruction WHERE instruction_id = p_instruction FOR UPDATE;
  RETURN v_book;
END $$;

CREATE FUNCTION vr.lock_book_for_perimeter(p_tenant uuid, p_perimeter uuid, p_asset text) RETURNS vr.book
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_book vr.book;
BEGIN
  SELECT * INTO v_book FROM vr.book
  WHERE tenant_id = p_tenant AND perimeter_id = p_perimeter AND book_class = 'SERVICING' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'no servicing book for this funding perimeter in the caller''s scope';
  END IF;
  IF v_book.asset_id <> p_asset THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('observation asset %s does not match book asset %s', p_asset, v_book.asset_id);
  END IF;
  RETURN v_book;
END $$;

CREATE FUNCTION vr.load_observation(p_tenant uuid, p_observation uuid, p_assertion text) RETURNS vr.observation
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE o vr.observation;
BEGIN
  SELECT * INTO o FROM vr.observation WHERE observation_id = p_observation AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'observation is not in the caller''s scope';
  END IF;
  IF o.assertion <> p_assertion THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('observation asserts %s, not %s', o.assertion, p_assertion);
  END IF;
  IF o.authenticity <> 'VERIFIED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'unverified evidence cannot produce a financial effect';
  END IF;
  RETURN o;
END $$;

-- Same movement identity with the same facts → the earlier recognition; different facts → conflict.
CREATE FUNCTION vr.movement_replay(p_tenant uuid, p_perimeter uuid, p_ref text, p_direction text,
                                   p_amount numeric, p_instruction uuid) RETURNS vr.external_movement
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement;
BEGIN
  SELECT * INTO m FROM vr.external_movement WHERE perimeter_id = p_perimeter AND movement_ref = p_ref;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF m.tenant_id <> p_tenant OR m.direction <> p_direction OR m.amount <> p_amount
     OR m.instruction_id IS DISTINCT FROM p_instruction THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded with different facts', p_ref);
  END IF;
  RETURN m;
END $$;

-- Pre-dispatch release (cancellation or hold expiry): no external effect happened, so principal
-- and the whole fee cap return to available in one journal. Refund budget is released once.
CREATE FUNCTION vr.release_precommit(p_tenant uuid, p_book uuid, p_instruction uuid, p_event text) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  v_total numeric; v_journal uuid;
BEGIN
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  v_total := v_res.principal_amount + v_res.fee_cap;
  v_journal := vr.post_journal(p_tenant, p_book, 'R05', 'release:' || v_ins.instruction_id,
    ARRAY['P100', 'M220', 'P120', 'M200'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_total, v_total, v_total, v_total], p_order => v_order.order_id);
  UPDATE vr.execution_instruction SET state = 'CANCELLED_BEFORE_DISPATCH', terminal_at = now(), updated_at = now()
   WHERE instruction_id = v_ins.instruction_id;
  UPDATE vr.reservation SET principal_state = 'RELEASED', fee_state = 'RESOLVED', fee_consumed = 0,
         fee_released = v_res.fee_cap, fee_excess = 0, principal_journal_id = v_journal, fee_journal_id = v_journal,
         updated_at = now()
   WHERE reservation_id = v_res.reservation_id;
  UPDATE vr.payment_order SET state = 'CANCELLED', updated_at = now() WHERE order_id = v_order.order_id;
  IF v_order.direction = 'REFUND' THEN
    UPDATE vr.collection SET refund_allocated = refund_allocated - v_order.amount, updated_at = now()
     WHERE collection_id = v_order.refund_of_collection_id;
  END IF;
  PERFORM vr.emit(p_tenant, p_event, 'payment_order', v_order.order_id,
                  jsonb_build_object('order_id', v_order.order_id, 'state', 'CANCELLED', 'journal_id', v_journal));
  RETURN v_journal;
END $$;

-- Shared tail of accept_payout / accept_refund: order, J05 reservation and immutable instruction
-- in the caller's transaction. The caller has already locked epoch → tenant → book (→ collection).
CREATE FUNCTION vr.create_order(
  p_tenant uuid, p_book vr.book, p_direction text, p_merchant_ref text, p_amount numeric, p_fee_cap numeric,
  p_hash text, p_hold_seconds integer, p_beneficiary vr.beneficiary_version, p_collection vr.collection,
  p_epoch bigint
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_order       uuid := gen_random_uuid();
  v_reservation uuid := gen_random_uuid();
  v_instruction uuid := gen_random_uuid();
  v_provider_id uuid := gen_random_uuid();
  v_total       numeric := p_amount + p_fee_cap;
  v_epoch       bigint := p_epoch;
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
  VALUES (v_order, p_tenant, p_book.book_id, p_direction, p_merchant_ref, p_amount, p_fee_cap, p_book.asset_id,
          p_beneficiary.beneficiary_version_id, p_collection.collection_id, p_hash);

  v_journal := vr.post_journal(p_tenant, p_book.book_id, 'J05', 'reserve:' || v_order,
    ARRAY['P120', 'M200', 'P100', 'M220'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_total, v_total, v_total, v_total], p_order => v_order);

  INSERT INTO vr.reservation (reservation_id, tenant_id, book_id, order_id, principal_amount, fee_cap, expires_at,
                              reserve_journal_id)
  VALUES (v_reservation, p_tenant, p_book.book_id, v_order, p_amount, p_fee_cap,
          now() + make_interval(secs => p_hold_seconds), v_journal);

  v_payload := jsonb_build_object(
    'instruction_id', v_instruction, 'provider_execution_id', v_provider_id, 'perimeter_id', p_book.perimeter_id,
    'direction', p_direction, 'amount', p_amount::text, 'fee_cap', p_fee_cap::text, 'asset_id', p_book.asset_id,
    'beneficiary_digest', v_digest, 'method', v_method, 'authorization_epoch', v_epoch,
    'original_movement_ref', p_collection.movement_ref);
  INSERT INTO vr.execution_instruction (instruction_id, tenant_id, book_id, order_id, reservation_id, perimeter_id,
                                        provider_execution_id, amount, fee_cap, asset_id, beneficiary_digest,
                                        authorization_epoch, payload, payload_digest)
  VALUES (v_instruction, p_tenant, p_book.book_id, v_order, v_reservation, p_book.perimeter_id,
          v_provider_id, p_amount, p_fee_cap, p_book.asset_id, v_digest, v_epoch, v_payload, vr.digest(v_payload));

  PERFORM vr.emit(p_tenant, 'order.reserved', 'payment_order', v_order,
                  jsonb_build_object('order_id', v_order, 'direction', p_direction, 'state', 'RESERVED'));
  RETURN jsonb_build_object('order_id', v_order, 'instruction_id', v_instruction, 'reservation_id', v_reservation,
                            'provider_execution_id', v_provider_id, 'state', 'RESERVED', 'reserve_journal_id', v_journal);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Merchant API commands (purpose 'api')
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.register_beneficiary(p_method text, p_destination_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['api']); v_id uuid;
BEGIN
  IF p_method IS NULL OR p_method !~ '^[A-Z][A-Z0-9_]{2,40}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'method must be an upper-case method code';
  END IF;
  IF p_destination_digest IS NULL OR p_destination_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'destination must be a sha256 digest; raw destinations are never stored in the kernel';
  END IF;
  INSERT INTO vr.beneficiary_version (tenant_id, method, destination_digest)
  VALUES (c.tenant_id, p_method, p_destination_digest) RETURNING beneficiary_version_id INTO v_id;
  PERFORM vr.emit(c.tenant_id, 'beneficiary.version_created', 'beneficiary_version', v_id,
                  jsonb_build_object('beneficiary_version_id', v_id));
  RETURN jsonb_build_object('beneficiary_version_id', v_id);
END $$;

-- T1 accept and reserve: lock, check current authority and funds, bind the immutable beneficiary
-- and reserve principal + fee cap, create order, reservation, instruction and outbox in one commit.
CREATE FUNCTION vr_api.accept_payout(
  p_idem_key text, p_merchant_ref text, p_book_id uuid, p_amount text, p_fee_cap text,
  p_beneficiary_version_id uuid, p_hold_seconds integer DEFAULT 900
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c        vr.login_binding := vr.require_caller(ARRAY['api']);
  v_hash   text := vr.digest(jsonb_build_object('op', 'accept_payout', 'merchant_ref', p_merchant_ref,
                     'book_id', p_book_id, 'amount', p_amount, 'fee_cap', p_fee_cap,
                     'beneficiary_version_id', p_beneficiary_version_id, 'hold_seconds', p_hold_seconds));
  v_amount numeric;
  v_fee    numeric;
  v_tenant vr.tenant;
  v_book   vr.book;
  v_ben    vr.beneficiary_version;
  v_replay jsonb;
  v_result jsonb;
  v_epoch  bigint;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  v_fee := vr.parse_amount(p_fee_cap, true);
  IF p_merchant_ref IS NULL OR length(p_merchant_ref) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'merchant reference must be 1-128 characters';
  END IF;
  IF p_hold_seconds IS NULL OR p_hold_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'hold must be between 1 second and 1 day';
  END IF;

  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id FOR UPDATE;
  IF NOT FOUND OR v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a servicing book in the caller''s scope';
  END IF;
  v_replay := vr.idem_lookup(c.tenant_id, 'accept_payout', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  SELECT * INTO v_ben FROM vr.beneficiary_version b
  WHERE b.tenant_id = c.tenant_id AND b.beneficiary_version_id = p_beneficiary_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'beneficiary version is not in the caller''s scope';
  END IF;

  v_result := vr.create_order(c.tenant_id, v_book, 'PAYOUT', p_merchant_ref, v_amount, v_fee, v_hash,
                              p_hold_seconds, v_ben, NULL::vr.collection, v_epoch);
  PERFORM vr.idem_store(c.tenant_id, 'accept_payout', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- Refund of an original collection. Recipient comes from the original payer binding; the parent
-- collection is locked so concurrent refunds cannot exceed its eligible amount.
CREATE FUNCTION vr_api.accept_refund(
  p_idem_key text, p_merchant_ref text, p_collection_id uuid, p_amount text, p_fee_cap text,
  p_hold_seconds integer DEFAULT 900
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c         vr.login_binding := vr.require_caller(ARRAY['api']);
  v_hash    text := vr.digest(jsonb_build_object('op', 'accept_refund', 'merchant_ref', p_merchant_ref,
                      'collection_id', p_collection_id, 'amount', p_amount, 'fee_cap', p_fee_cap,
                      'hold_seconds', p_hold_seconds));
  v_amount  numeric;
  v_fee     numeric;
  v_tenant  vr.tenant;
  v_book    vr.book;
  v_book_id uuid;
  v_col     vr.collection;
  v_replay  jsonb;
  v_result  jsonb;
  v_epoch   bigint;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  v_fee := vr.parse_amount(p_fee_cap, true);
  IF p_merchant_ref IS NULL OR length(p_merchant_ref) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'merchant reference must be 1-128 characters';
  END IF;
  IF p_hold_seconds IS NULL OR p_hold_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'hold must be between 1 second and 1 day';
  END IF;

  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  SELECT book_id INTO v_book_id FROM vr.collection WHERE collection_id = p_collection_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'original payment is not in the caller''s scope';
  END IF;
  SELECT * INTO STRICT v_book FROM vr.book WHERE book_id = v_book_id FOR UPDATE;
  SELECT * INTO STRICT v_col FROM vr.collection WHERE collection_id = p_collection_id FOR UPDATE;
  v_replay := vr.idem_lookup(c.tenant_id, 'accept_refund', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  IF v_col.state <> 'AVAILABLE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'a refund needs an original payment whose funds are confirmed accessible';
  END IF;
  IF v_col.contradiction_flag THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'the original payment has a contradictory refund result under investigation';
  END IF;
  IF v_col.refund_allocated + v_amount > v_col.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402',
      MESSAGE = format('refund exceeds the refundable remainder %s of the original payment', v_col.amount - v_col.refund_allocated);
  END IF;

  v_result := vr.create_order(c.tenant_id, v_book, 'REFUND', p_merchant_ref, v_amount, v_fee, v_hash,
                              p_hold_seconds, NULL::vr.beneficiary_version, v_col, v_epoch);
  UPDATE vr.collection SET refund_allocated = refund_allocated + v_amount, updated_at = now()
   WHERE collection_id = v_col.collection_id;
  PERFORM vr.idem_store(c.tenant_id, 'accept_refund', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- Merchant cancellation. Before dispatch commitment it releases the reservation; afterwards it is
-- only recorded — committed work may still execute and is resolved by external evidence.
CREATE FUNCTION vr_api.cancel_order(p_order_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['api']);
  v_instruction uuid; v_book vr.book; v_order vr.payment_order; v_ins vr.execution_instruction; v_journal uuid;
BEGIN
  PERFORM vr.lock_tenant(c.tenant_id);
  SELECT i.instruction_id INTO v_instruction FROM vr.execution_instruction i
  WHERE i.order_id = p_order_id AND i.tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'order is not in the caller''s scope';
  END IF;
  v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = p_order_id;
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;

  IF v_order.state = 'CANCELLED' THEN
    RETURN jsonb_build_object('order_id', p_order_id, 'state', 'CANCELLED', 'replayed', true);
  ELSIF v_ins.state = 'PREPARED' THEN
    v_journal := vr.release_precommit(c.tenant_id, v_book.book_id, v_instruction, 'order.cancelled');
    RETURN jsonb_build_object('order_id', p_order_id, 'state', 'CANCELLED', 'journal_id', v_journal, 'replayed', false);
  ELSIF v_order.state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN') THEN
    IF v_order.cancel_requested_at IS NULL THEN
      UPDATE vr.payment_order SET cancel_requested_at = now(), updated_at = now() WHERE order_id = p_order_id;
      PERFORM vr.emit(c.tenant_id, 'order.cancel_requested', 'payment_order', p_order_id,
                      jsonb_build_object('order_id', p_order_id, 'state', v_order.state));
    END IF;
    RETURN jsonb_build_object('order_id', p_order_id, 'state', v_order.state, 'cancellation', 'REQUESTED',
                              'note', 'dispatch was committed; the order may still execute and stays reserved until external evidence');
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('order already has a final result: %s', v_order.state);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Execution gateway commands (purpose 'gateway')
-- ---------------------------------------------------------------------------------------------

-- T2 commit dispatch authority. After this commit the payment may execute; nothing can promise
-- to cancel it. A replay returns the same commitment without a new journal.
CREATE FUNCTION vr_api.commit_dispatch(p_instruction_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  v_epoch bigint; v_tenant vr.tenant; v_book vr.book;
  v_order vr.payment_order; v_res vr.reservation; v_ins vr.execution_instruction; v_journal uuid;
BEGIN
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;

  IF v_ins.state = 'CANCELLED_BEFORE_DISPATCH' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'instruction was cancelled before dispatch and can never be dispatched';
  END IF;
  IF v_ins.state <> 'PREPARED' THEN
    RETURN jsonb_build_object('instruction_id', v_ins.instruction_id, 'state', v_ins.state,
                              'provider_execution_id', v_ins.provider_execution_id, 'replayed', true);
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  IF v_ins.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('instruction was prepared under authority epoch %s; current epoch is %s', v_ins.authorization_epoch, v_epoch);
  END IF;
  IF now() >= v_res.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'pre-dispatch hold has expired; it must be released, not dispatched';
  END IF;
  IF vr.digest(v_ins.payload) <> v_ins.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'instruction payload digest mismatch';
  END IF;

  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J06', 'dispatch:' || v_ins.instruction_id,
    ARRAY['P130', 'M220', 'P120', 'M230'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_ins.amount, v_ins.amount, v_ins.amount, v_ins.amount], p_order => v_order.order_id);
  UPDATE vr.execution_instruction SET state = 'DISPATCH_COMMITTED', dispatch_committed_at = now(),
         dispatch_journal_id = v_journal, updated_at = now()
   WHERE instruction_id = v_ins.instruction_id;
  UPDATE vr.reservation SET principal_state = 'IN_FLIGHT', updated_at = now() WHERE reservation_id = v_res.reservation_id;
  UPDATE vr.payment_order SET state = 'DISPATCH_COMMITTED', updated_at = now() WHERE order_id = v_order.order_id;
  PERFORM vr.emit(c.tenant_id, 'order.dispatch_committed', 'payment_order', v_order.order_id,
                  jsonb_build_object('order_id', v_order.order_id, 'instruction_id', v_ins.instruction_id));
  RETURN jsonb_build_object('instruction_id', v_ins.instruction_id, 'state', 'DISPATCH_COMMITTED',
                            'provider_execution_id', v_ins.provider_execution_id, 'journal_id', v_journal,
                            'replayed', false);
END $$;

-- Send authorization: re-checked under the same locks immediately before transmission. Returns the
-- persisted payload; the gateway may not build a new one.
CREATE FUNCTION vr_api.authorize_send(p_instruction_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  v_epoch bigint; v_tenant vr.tenant; v_book vr.book; v_ins vr.execution_instruction; v_auth vr.send_authorization;
BEGIN
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;
  SELECT * INTO v_auth FROM vr.send_authorization WHERE instruction_id = p_instruction_id;
  IF FOUND THEN
    RETURN jsonb_build_object('instruction_id', p_instruction_id, 'authorized', true,
                              'provider_execution_id', v_ins.provider_execution_id, 'payload', v_ins.payload,
                              'authorized_at', v_auth.authorized_at, 'replayed', true);
  END IF;
  IF v_ins.state <> 'DISPATCH_COMMITTED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('send needs a dispatch-committed instruction, not %s', v_ins.state);
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  IF v_ins.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'instruction belongs to an older authority epoch';
  END IF;
  INSERT INTO vr.send_authorization (instruction_id, tenant_id, authorization_epoch, tenant_control_version)
  VALUES (p_instruction_id, c.tenant_id, v_epoch, v_tenant.control_version);
  PERFORM vr.emit(c.tenant_id, 'order.send_authorized', 'payment_order', v_ins.order_id,
                  jsonb_build_object('order_id', v_ins.order_id, 'instruction_id', p_instruction_id));
  RETURN jsonb_build_object('instruction_id', p_instruction_id, 'authorized', true,
                            'provider_execution_id', v_ins.provider_execution_id, 'payload', v_ins.payload, 'replayed', false);
END $$;

-- Transport outcome (acknowledged or unknown). No financial effect: an acknowledgement is not
-- execution, and unknown keeps the reservation without any timer.
CREATE FUNCTION vr_api.record_dispatch_outcome(p_instruction_id uuid, p_outcome text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  v_ins vr.execution_instruction; v_order_state text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('ACKNOWLEDGED', 'UNKNOWN') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'outcome must be ACKNOWLEDGED or UNKNOWN';
  END IF;
  PERFORM vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;
  IF v_ins.state IN ('EXECUTED', 'NO_EXECUTION_PROVEN') THEN
    RETURN jsonb_build_object('instruction_id', p_instruction_id, 'state', v_ins.state, 'ignored', true);
  END IF;
  IF v_ins.state IN ('PREPARED', 'CANCELLED_BEFORE_DISPATCH') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'no dispatch commitment exists for this instruction';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.send_authorization WHERE instruction_id = p_instruction_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'a transport outcome needs a recorded send authorization';
  END IF;
  IF v_ins.state = p_outcome THEN
    RETURN jsonb_build_object('instruction_id', p_instruction_id, 'state', v_ins.state, 'replayed', true);
  END IF;
  v_order_state := CASE p_outcome WHEN 'ACKNOWLEDGED' THEN 'PROCESSING' ELSE 'UNKNOWN' END;
  UPDATE vr.execution_instruction SET state = p_outcome, updated_at = now() WHERE instruction_id = p_instruction_id;
  UPDATE vr.payment_order SET state = v_order_state, updated_at = now()
   WHERE order_id = v_ins.order_id AND state <> v_order_state;
  PERFORM vr.emit(c.tenant_id, 'order.' || lower(v_order_state), 'payment_order', v_ins.order_id,
                  jsonb_build_object('order_id', v_ins.order_id, 'state', v_order_state));
  RETURN jsonb_build_object('instruction_id', p_instruction_id, 'state', p_outcome, 'replayed', false);
END $$;

-- Expire an unbound pre-dispatch hold exactly once. Committed or unknown authority never expires.
CREATE FUNCTION vr_api.expire_hold(p_instruction_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_journal uuid;
BEGIN
  v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
  IF v_ins.state = 'CANCELLED_BEFORE_DISPATCH' THEN
    RETURN jsonb_build_object('instruction_id', p_instruction_id, 'state', v_ins.state, 'replayed', true);
  END IF;
  IF v_ins.state <> 'PREPARED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('only a pre-dispatch hold can expire; %s authority stays reserved until external evidence', v_ins.state);
  END IF;
  IF now() < v_res.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the hold has not expired';
  END IF;
  v_journal := vr.release_precommit(c.tenant_id, v_book.book_id, p_instruction_id, 'order.hold_expired');
  RETURN jsonb_build_object('instruction_id', p_instruction_id, 'state', 'CANCELLED_BEFORE_DISPATCH',
                            'journal_id', v_journal, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Evidence intake (purpose 'evidence') — T3 durable observation
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.record_observation(
  p_source text, p_message_id text, p_assertion text, p_perimeter_id uuid, p_asset_id text,
  p_amount text, p_movement_ref text, p_provider_execution_id uuid, p_related_movement_ref text,
  p_payer_ref text, p_raw_hash text, p_authenticity text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['evidence']);
  v_amount numeric; v_hash text; v_id uuid; v_existing vr.observation;
BEGIN
  IF p_assertion = 'NO_EXECUTION' THEN
    IF p_amount IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a no-execution assertion carries no amount';
    END IF;
  ELSE
    v_amount := vr.parse_amount(p_amount, p_assertion = 'FEE');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.funding_perimeter f WHERE f.perimeter_id = p_perimeter_id AND f.tenant_id = c.tenant_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'funding perimeter is not in the caller''s scope';
  END IF;
  v_hash := vr.digest(jsonb_build_object(
    'source', p_source, 'message_id', p_message_id, 'assertion', p_assertion, 'perimeter_id', p_perimeter_id,
    'asset_id', p_asset_id, 'amount', v_amount::text, 'movement_ref', p_movement_ref,
    'provider_execution_id', p_provider_execution_id, 'related_movement_ref', p_related_movement_ref,
    'payer_ref', p_payer_ref, 'raw_hash', p_raw_hash, 'authenticity', p_authenticity));
  BEGIN
    INSERT INTO vr.observation (tenant_id, source, message_id, assertion, perimeter_id, asset_id, amount,
                                movement_ref, provider_execution_id, related_movement_ref, payer_ref,
                                raw_hash, authenticity, payload_hash)
    VALUES (c.tenant_id, p_source, p_message_id, p_assertion, p_perimeter_id, p_asset_id, v_amount,
            p_movement_ref, p_provider_execution_id, p_related_movement_ref, p_payer_ref,
            p_raw_hash, p_authenticity, v_hash)
    ON CONFLICT (tenant_id, source, message_id) DO NOTHING
    RETURNING observation_id INTO v_id;
  EXCEPTION
    WHEN check_violation OR not_null_violation OR foreign_key_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422',
        MESSAGE = 'observation is malformed or misses fields its assertion requires: ' || SQLERRM;
  END;
  IF v_id IS NULL THEN
    SELECT * INTO STRICT v_existing FROM vr.observation
    WHERE tenant_id = c.tenant_id AND source = p_source AND message_id = p_message_id;
    IF v_existing.payload_hash <> v_hash THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'message id was redelivered with different content';
    END IF;
    RETURN jsonb_build_object('observation_id', v_existing.observation_id, 'replayed', true);
  END IF;
  RETURN jsonb_build_object('observation_id', v_id, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Recognition (purpose 'reconciliation') — T4: verified evidence → journals, once
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.recognize_prefund(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; m vr.external_movement; v_journal uuid;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'PREFUND_RECEIPT');
  v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'CREDIT', o.amount, NULL);
  IF m.movement_ref IS NOT NULL THEN
    RETURN jsonb_build_object('journal_id', m.journal_id, 'replayed', true);
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J01', 'prefund:' || o.perimeter_id || ':' || o.movement_ref,
    ARRAY['P100', 'M200'], ARRAY['D', 'C'], ARRAY[o.amount, o.amount], p_evidence_ref => o.observation_id::text);
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'CREDIT', o.amount, o.asset_id, 'PREFUND', o.observation_id, v_journal);
  PERFORM vr.emit(c.tenant_id, 'prefund.recognized', 'book', v_book.book_id,
                  jsonb_build_object('book_id', v_book.book_id, 'amount', o.amount::text, 'journal_id', v_journal));
  RETURN jsonb_build_object('journal_id', v_journal, 'replayed', false);
END $$;

CREATE FUNCTION vr_api.recognize_collection(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; m vr.external_movement; v_journal uuid; v_collection uuid := gen_random_uuid();
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'COLLECTION_CREDIT');
  v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'CREDIT', o.amount, NULL);
  IF m.movement_ref IS NOT NULL THEN
    RETURN jsonb_build_object('collection_id', (SELECT x.collection_id FROM vr.collection x
                                                WHERE x.perimeter_id = o.perimeter_id AND x.movement_ref = o.movement_ref),
                              'journal_id', m.journal_id, 'replayed', true);
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J02', 'collection:' || o.perimeter_id || ':' || o.movement_ref,
    ARRAY['P110', 'M210'], ARRAY['D', 'C'], ARRAY[o.amount, o.amount],
    p_reference => v_collection, p_evidence_ref => o.observation_id::text);
  INSERT INTO vr.collection (collection_id, tenant_id, book_id, perimeter_id, movement_ref, amount, payer_ref, credit_journal_id)
  VALUES (v_collection, c.tenant_id, v_book.book_id, o.perimeter_id, o.movement_ref, o.amount, o.payer_ref, v_journal);
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'CREDIT', o.amount, o.asset_id, 'COLLECTION', o.observation_id, v_journal);
  PERFORM vr.emit(c.tenant_id, 'collection.recognized', 'collection', v_collection,
                  jsonb_build_object('collection_id', v_collection, 'state', 'PROVISIONAL'));
  RETURN jsonb_build_object('collection_id', v_collection, 'journal_id', v_journal, 'replayed', false);
END $$;

CREATE FUNCTION vr_api.release_collection(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_col vr.collection; v_journal uuid;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'COLLECTION_RELEASE');
  v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  SELECT * INTO v_col FROM vr.collection
  WHERE tenant_id = c.tenant_id AND perimeter_id = o.perimeter_id AND movement_ref = o.related_movement_ref FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'release evidence refers to a collection that is not recorded';
  END IF;
  IF o.amount <> v_col.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'P0 releases a collection only in full';
  END IF;
  IF v_col.state = 'AVAILABLE' THEN
    RETURN jsonb_build_object('collection_id', v_col.collection_id, 'journal_id', v_col.release_journal_id, 'replayed', true);
  END IF;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J03', 'release:' || v_col.collection_id,
    ARRAY['P100', 'M210', 'P110', 'M200'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_col.amount, v_col.amount, v_col.amount, v_col.amount],
    p_reference => v_col.collection_id, p_evidence_ref => o.observation_id::text);
  UPDATE vr.collection SET state = 'AVAILABLE', release_journal_id = v_journal, updated_at = now()
   WHERE collection_id = v_col.collection_id;
  PERFORM vr.emit(c.tenant_id, 'collection.released', 'collection', v_col.collection_id,
                  jsonb_build_object('collection_id', v_col.collection_id, 'state', 'AVAILABLE'));
  RETURN jsonb_build_object('collection_id', v_col.collection_id, 'journal_id', v_journal, 'replayed', false);
END $$;

CREATE FUNCTION vr_api.recognize_collection_fee(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_col vr.collection; m vr.external_movement;
  v_journal uuid; v_outcome text; v_class text;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'COLLECTION_FEE');
  v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  SELECT * INTO v_col FROM vr.collection
  WHERE tenant_id = c.tenant_id AND perimeter_id = o.perimeter_id AND movement_ref = o.related_movement_ref FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'fee evidence refers to a collection that is not recorded';
  END IF;
  m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, NULL);
  IF m.movement_ref IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'journal_id', m.journal_id, 'replayed', true);
  END IF;
  IF vr.balance_of(v_book.book_id, 'P100') >= o.amount AND vr.balance_of(v_book.book_id, 'M200') >= o.amount THEN
    v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J04',
      'collection-fee:' || o.perimeter_id || ':' || o.movement_ref, ARRAY['M200', 'P100'], ARRAY['D', 'C'],
      ARRAY[o.amount, o.amount], p_reference => v_col.collection_id, p_evidence_ref => o.observation_id::text);
    v_outcome := 'FEE_RECORDED'; v_class := 'COLLECTION_FEE';
  ELSE
    v_journal := vr.external_debit_exception(c.tenant_id, v_book.book_id, o.amount,
      'exception:' || o.perimeter_id || ':' || o.movement_ref, 'FEE_ABOVE_AVAILABLE', NULL, o.observation_id);
    v_outcome := 'FEE_EXCEPTION'; v_class := 'EXCEPTION';
  END IF;
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_class, o.observation_id, v_journal);
  RETURN jsonb_build_object('outcome', v_outcome, 'journal_id', v_journal, 'replayed', false);
END $$;

-- Execution recognition. The authoritative fact must match the immutable instruction exactly
-- (zero principal tolerance). Any other real debit is recorded as an exception and freezes the
-- perimeter: an extra debit after execution, a debit after proven non-execution, a mismatched
-- amount, or a debit for an identity that was never dispatched.
CREATE FUNCTION vr_api.recognize_execution(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  m vr.external_movement; v_instruction uuid; v_journal uuid; v_outcome text;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'EXECUTED');
  SELECT i.instruction_id INTO v_instruction FROM vr.execution_instruction i
  WHERE i.tenant_id = c.tenant_id AND i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id;
  IF v_instruction IS NOT NULL THEN
    v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
    IF v_book.asset_id <> o.asset_id THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'observation asset does not match the instruction';
    END IF;
    SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
    SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
    SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  ELSE
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  END IF;

  m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, v_instruction);
  IF m.movement_ref IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'classification', m.classification,
                              'journal_id', m.journal_id, 'order_id', v_order.order_id, 'replayed', true);
  END IF;

  IF v_instruction IS NULL THEN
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

-- Terminal no-execution proof releases principal only. The fee cap stays held until final fee
-- evidence. A no-execution claim against a recognised execution is a contradiction: it freezes the
-- perimeter and opens an incident, and never reverses the recognised execution.
CREATE FUNCTION vr_api.recognize_no_execution(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  v_instruction uuid; v_journal uuid;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'NO_EXECUTION');
  SELECT i.instruction_id INTO v_instruction FROM vr.execution_instruction i
  WHERE i.tenant_id = c.tenant_id AND i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id;
  IF v_instruction IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'no-execution evidence names an unknown execution identity';
  END IF;
  v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;

  IF v_ins.state = 'NO_EXECUTION_PROVEN' THEN
    RETURN jsonb_build_object('outcome', 'NOT_EXECUTED', 'journal_id', v_res.principal_journal_id,
                              'order_id', v_order.order_id, 'replayed', true);
  END IF;
  IF v_ins.state = 'EXECUTED' THEN
    PERFORM vr.freeze_book(v_book.book_id, 'CONTRADICTS_EXECUTION');
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = v_order.order_id;
    INSERT INTO vr.financial_incident (tenant_id, book_id, kind, order_id, observation_id)
    VALUES (c.tenant_id, v_book.book_id, 'CONTRADICTS_EXECUTION', v_order.order_id, o.observation_id)
    ON CONFLICT (tenant_id, observation_id, kind) DO NOTHING;
    PERFORM vr.emit(c.tenant_id, 'incident.contradictory_result', 'payment_order', v_order.order_id,
                    jsonb_build_object('order_id', v_order.order_id, 'kind', 'CONTRADICTS_EXECUTION'));
    RETURN jsonb_build_object('outcome', 'CONTRADICTS_EXECUTION', 'order_id', v_order.order_id, 'book_frozen', true);
  END IF;
  IF v_ins.state NOT IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') OR v_res.principal_state <> 'IN_FLIGHT' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('no-execution proof applies only to dispatch-committed instructions, not %s', v_ins.state);
  END IF;

  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J10', 'no-execution:' || v_ins.instruction_id,
    ARRAY['P100', 'M230', 'P130', 'M200'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_ins.amount, v_ins.amount, v_ins.amount, v_ins.amount],
    p_order => v_order.order_id, p_evidence_ref => o.observation_id::text);
  UPDATE vr.execution_instruction SET state = 'NO_EXECUTION_PROVEN', terminal_at = now(), updated_at = now()
   WHERE instruction_id = v_ins.instruction_id;
  UPDATE vr.reservation SET principal_state = 'RELEASED', principal_journal_id = v_journal, updated_at = now()
   WHERE reservation_id = v_res.reservation_id;
  UPDATE vr.payment_order SET state = 'NOT_EXECUTED', updated_at = now() WHERE order_id = v_order.order_id;
  IF v_order.direction = 'REFUND' THEN
    UPDATE vr.collection SET refund_allocated = refund_allocated - v_order.amount, updated_at = now()
     WHERE collection_id = v_order.refund_of_collection_id;
  END IF;
  PERFORM vr.emit(c.tenant_id, 'order.not_executed', 'payment_order', v_order.order_id,
                  jsonb_build_object('order_id', v_order.order_id, 'journal_id', v_journal));
  RETURN jsonb_build_object('outcome', 'NOT_EXECUTED', 'journal_id', v_journal, 'order_id', v_order.order_id, 'replayed', false);
END $$;

-- Final fee evidence for an attempt. The actual fee is consumed from the cap (J08) and the unused
-- cap is released exactly once (J09). A fee above the cap consumes the cap and records the excess
-- as an exception; the payment shows a financial exception and the perimeter freezes.
CREATE FUNCTION vr_api.recognize_fee(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  m vr.external_movement; v_instruction uuid;
  v_consumed numeric; v_released numeric; v_excess numeric;
  v_j08 uuid; v_j09 uuid; v_jx uuid;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'FEE');
  SELECT i.instruction_id INTO v_instruction FROM vr.execution_instruction i
  WHERE i.tenant_id = c.tenant_id AND i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id;
  IF v_instruction IS NULL THEN
    IF o.amount = 0 THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'fee evidence names an unknown execution identity';
    END IF;
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
    m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, NULL);
    IF m.movement_ref IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'journal_id', m.journal_id, 'replayed', true);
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
