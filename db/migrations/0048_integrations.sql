-- 0048 — What is known of a processor decides what the kernel does with it. Every payment is written for one integration with
-- the processor, and what is recorded of that integration says which guarantees hold. What is not known is refused.
--
-- Source: the capability record of an adapter, "UNKNOWN is a hard denial of any operation relying on that guarantee."; the
-- table of safe retries, where "Blind POST resend, time-based failure or hold release" is forbidden, and so is "Taking a
-- generic HTTP 4xx or cancellation acknowledgement as that guarantee"; the integration boundary, "Existing orders retain their
-- tuple. Removing a route prevents new instructions while old evidence/query handlers remain readable."; the questions to a
-- provider, "silence is never approval".
--
-- Until now the kernel handed out a payment's request again to whoever asked, and released a hold on any verified rejection.
-- It did not know whether this processor takes the same request once, or whether its rejection is final.
--
--   * An integration is named adapter/interface/pack: its adapter, the version of the processor's interface and the method
--     pack. Provisioning records what is known of it per fund holder and asset, version by version, with an answer for every
--     guarantee: YES, YES_WITH_CONDITIONS, NO, UNKNOWN or NOT_APPLICABLE. One that is not named is UNKNOWN. Only YES permits: a
--     condition belongs into the adapter, which reports only what meets it.
--   * One integration is in force at a time: the one that was put in force last, unless it was retired since. New payments are
--     written for it, and a payment goes out only through the integration that it was written for.
--   * What is decided about a payment that was sent follows the last version of its own integration, also when another one took
--     its place. What is learned of that one is recorded without putting it in force again.
--   * A request is handed out once. The sender names its send, and under the same name it gets the answer again for as long as
--     nobody reported that send. Every other call is a second send and needs the guarantee for one. A stop holds for both.
--   * What has moved money is not sent. Once the books, a report or a statement show a debit, a fee or a return of a payment,
--     on any account of the merchant, it is neither dispatched nor handed out again. Until now two people could lift the freeze
--     that such a debit had caused, and the payment went out although it had been paid.
--
--   Guarantee               What asks for it
--   SAME_REQUEST_ONCE       authorize_send for a second send of the same request, within the time that it is guaranteed for
--   REJECTION_IS_FINAL      recognize_no_execution, which releases the hold
--   EXECUTION_IS_FINAL      recognize_execution before a statement shows the debit
--   REFERENCE_IS_UNIQUE     every command that records a movement of money, and everything that goes out
--   FEE_IS_BOUNDED          everything that goes out: the hold covers the fee only up to its cap
--   STATEMENT_IS_COMPLETE   the statements that count as complete (0044, 0046)
--   CANCELLATION_IS_FINAL   nothing in P0: a payment that was sent is never cancelled
--   LOOKUP_IS_CONSISTENT    nothing in P0: a payment that a query does not find proves nothing

-- ---------------------------------------------------------------------------------------------
-- The guarantees and the versions of what is known
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr.guarantee_names() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ARRAY['SAME_REQUEST_ONCE', 'REJECTION_IS_FINAL', 'EXECUTION_IS_FINAL', 'REFERENCE_IS_UNIQUE', 'FEE_IS_BOUNDED',
               'STATEMENT_IS_COMPLETE', 'CANCELLATION_IS_FINAL', 'LOOKUP_IS_CONSISTENT']
$$;

-- Every guarantee with its answer, UNKNOWN where none is given. NULL if a name or an answer does not exist.
CREATE FUNCTION vr.guarantee_answers(p_answers jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN jsonb_typeof(p_answers) = 'object' THEN
    CASE WHEN NOT EXISTS (SELECT 1 FROM jsonb_each(p_answers) e
                           WHERE e.key <> ALL (vr.guarantee_names())
                              OR e.value NOT IN ('"YES"', '"YES_WITH_CONDITIONS"', '"NO"', '"UNKNOWN"', '"NOT_APPLICABLE"'))
         THEN (SELECT jsonb_object_agg(g, coalesce(p_answers->g, '"UNKNOWN"')) FROM unnest(vr.guarantee_names()) AS g) END END
$$;

-- The name of an integration: adapter/interface/pack.
CREATE FUNCTION vr.is_integration(p_name text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT p_name COLLATE "C" ~ '^[a-z0-9][a-z0-9._-]{0,39}(/[a-z0-9][a-z0-9._-]{0,39}){2}$' $$;

CREATE TABLE vr.integration_version (
  integration_version_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_holder_party_id   uuid NOT NULL REFERENCES vr.party,
  asset_id               text NOT NULL REFERENCES vr.asset,
  version                integer NOT NULL CHECK (version > 0),
  integration            text NOT NULL CHECK (vr.is_integration(integration)),
  -- IN_FORCE: from here on new payments are written for it. RECORDED: only what is known of it. RETIRED: no longer in force.
  status                 text NOT NULL CHECK (status IN ('IN_FORCE', 'RECORDED', 'RETIRED')),
  guarantees             jsonb NOT NULL CHECK (coalesce(guarantees = vr.guarantee_answers(guarantees), false)),
  resend_seconds         integer CHECK (resend_seconds BETWEEN 1 AND 31536000),
  evidence_ref           text NOT NULL CHECK (length(evidence_ref) BETWEEN 3 AND 300),
  reason                 text CHECK (length(reason) BETWEEN 3 AND 500),
  recorded_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by            name NOT NULL DEFAULT session_user,
  UNIQUE (fund_holder_party_id, asset_id, version),
  -- The same request is taken once for so long after the first send, never for ever.
  CHECK ((guarantees->>'SAME_REQUEST_ONCE' = 'YES') = (resend_seconds IS NOT NULL)),
  CHECK ((status = 'RETIRED') = (reason IS NOT NULL))
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.integration_version FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.integration_version FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
COMMENT ON TABLE vr.integration_version IS
  'What is known of the processor behind a perimeter, version by version. No runtime login reads it, as with the party roles.';

-- What is known today of an integration with a processor in an asset: its last version. Without a name, of the one that was put
-- in force last; that version may have retired it since.
CREATE FUNCTION vr.integration_of(p_fund_holder uuid, p_asset text, p_integration text) RETURNS vr.integration_version
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT v.* FROM vr.integration_version v
   WHERE v.fund_holder_party_id = p_fund_holder AND v.asset_id = p_asset
     AND v.integration = coalesce(p_integration, (
           SELECT x.integration FROM vr.integration_version x
            WHERE x.fund_holder_party_id = p_fund_holder AND x.asset_id = p_asset AND x.status = 'IN_FORCE'
            ORDER BY x.version DESC LIMIT 1))
   ORDER BY v.version DESC LIMIT 1
$$;

-- The same for a perimeter. A payment from before 0048 names no integration: what counts for it is the one put in force last.
CREATE FUNCTION vr.integration_known(p_perimeter uuid, p_integration text) RETURNS vr.integration_version
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT v.* FROM vr.funding_perimeter f, vr.integration_of(f.fund_holder_party_id, f.asset_id, p_integration) v
   WHERE f.perimeter_id = p_perimeter
$$;

-- The integration that new payments are written for, if there is one.
CREATE FUNCTION vr.integration_in_force(p_perimeter uuid) RETURNS vr.integration_version
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT v.* FROM vr.integration_known(p_perimeter, NULL) v WHERE v.status = 'IN_FORCE' $$;

ALTER TABLE vr.execution_instruction
  ADD COLUMN integration text,
  ADD COLUMN integration_version_id uuid REFERENCES vr.integration_version,
  ADD CONSTRAINT execution_instruction_integration CHECK (integration IS NOT DISTINCT FROM payload->>'integration');

-- Whether a guarantee holds for a payment, by what is known today.
CREATE FUNCTION vr.guaranteed(i vr.execution_instruction, p_guarantee text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT coalesce((vr.integration_known(i.perimeter_id, i.integration)).guarantees->>p_guarantee = 'YES', false) $$;

CREATE FUNCTION vr.require_own_integration(i vr.execution_instruction) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_now text := (vr.integration_in_force(i.perimeter_id)).integration;
BEGIN
  IF i.integration IS NOT NULL AND i.integration IS DISTINCT FROM v_now THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('this payment was written for the integration %s, and %s is in force: it is not sent',
                       i.integration, coalesce(v_now, 'none'));
  END IF;
END $$;

-- As in 0044, and an integration is in force whose fees have a bound and whose references are unique.
CREATE OR REPLACE FUNCTION vr.require_execution_open(p_tenant vr.tenant, p_book vr.book) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v record; v_int vr.integration_version; v_missing text;
BEGIN
  PERFORM vr.require_execution_authority(p_tenant, p_book);
  IF p_book.book_class = 'SERVICING' THEN
    v_int := vr.integration_in_force(p_book.perimeter_id);
    IF v_int.integration IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR423',
        MESSAGE = format('no integration with the processor is in force for %s', p_book.asset_id);
    END IF;
    SELECT string_agg(g, ' and ' ORDER BY g) INTO v_missing FROM unnest(ARRAY['FEE_IS_BOUNDED', 'REFERENCE_IS_UNIQUE']) AS g
     WHERE v_int.guarantees->>g IS DISTINCT FROM 'YES';
    IF v_missing IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR423',
        MESSAGE = format('the processor is not known to guarantee %s: nothing goes out through %s', v_missing,
                         v_int.integration);
    END IF;
    v := vr.statement_coverage(p_book, clock_timestamp());
    IF v.level = 'STOPPED' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR423',
        MESSAGE = 'outgoing payments wait for a complete statement of the processor''s account: '
                  || coalesce('the last one ends ' || vr.utc_text(v.complete_until), 'there is none yet');
    END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- The instruction names the integration it was written for (0035, 0047)
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr.record_order(uuid, vr.book, uuid, uuid, uuid, text, text, numeric, numeric, text, timestamptz,
                              vr.beneficiary_version, vr.collection, bigint, text, uuid);
DROP FUNCTION vr.instruction_payload(uuid, uuid, uuid, text, numeric, numeric, text, text, text, bigint, text, uuid);

CREATE FUNCTION vr.instruction_payload(
  p_instruction uuid, p_provider_id uuid, p_perimeter uuid, p_direction text, p_amount numeric, p_fee_cap numeric,
  p_asset text, p_beneficiary_digest text, p_method text, p_epoch bigint, p_original_movement text,
  p_reissue_of uuid DEFAULT NULL, p_integration text DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'instruction_id', p_instruction, 'provider_execution_id', p_provider_id, 'perimeter_id', p_perimeter,
    'direction', p_direction, 'amount', p_amount::text, 'fee_cap', p_fee_cap::text, 'asset_id', p_asset,
    'beneficiary_digest', p_beneficiary_digest, 'method', p_method, 'authorization_epoch', p_epoch,
    'original_movement_ref', p_original_movement)
    || jsonb_strip_nulls(jsonb_build_object('reissue_of_order_id', p_reissue_of, 'integration', p_integration))
$$;

CREATE FUNCTION vr.record_order(
  p_tenant uuid, p_book vr.book, p_order uuid, p_instruction uuid, p_provider_id uuid, p_direction text,
  p_merchant_ref text, p_amount numeric, p_fee_cap numeric, p_hash text, p_expires_at timestamptz,
  p_beneficiary vr.beneficiary_version, p_collection vr.collection, p_epoch bigint, p_evidence_ref text,
  p_reissue_of uuid DEFAULT NULL, p_integration text DEFAULT NULL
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
                                beneficiary_version_id, refund_of_collection_id, request_hash, reissue_of_order_id)
  VALUES (p_order, p_tenant, p_book.book_id, p_direction, p_merchant_ref, p_amount, p_fee_cap, p_book.asset_id,
          p_beneficiary.beneficiary_version_id, p_collection.collection_id, p_hash, p_reissue_of);

  v_journal := vr.post_journal(p_tenant, p_book.book_id, 'J05', 'reserve:' || p_order,
    ARRAY['P120', 'M200', 'P100', 'M220'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_total, v_total, v_total, v_total], p_order => p_order, p_evidence_ref => p_evidence_ref);

  INSERT INTO vr.reservation (reservation_id, tenant_id, book_id, order_id, principal_amount, fee_cap, expires_at,
                              reserve_journal_id)
  VALUES (v_reservation, p_tenant, p_book.book_id, p_order, p_amount, p_fee_cap, p_expires_at, v_journal);

  v_payload := vr.instruction_payload(p_instruction, p_provider_id, p_book.perimeter_id, p_direction, p_amount, p_fee_cap,
                                      p_book.asset_id, v_digest, v_method, p_epoch, p_collection.movement_ref, p_reissue_of,
                                      p_integration);
  INSERT INTO vr.execution_instruction (instruction_id, tenant_id, book_id, order_id, reservation_id, perimeter_id,
                                        provider_execution_id, amount, fee_cap, asset_id, beneficiary_digest,
                                        authorization_epoch, payload, payload_digest)
  VALUES (p_instruction, p_tenant, p_book.book_id, p_order, v_reservation, p_book.perimeter_id,
          p_provider_id, p_amount, p_fee_cap, p_book.asset_id, v_digest, p_epoch, v_payload, vr.digest(v_payload));

  RETURN jsonb_build_object('order_id', p_order, 'instruction_id', p_instruction, 'reservation_id', v_reservation,
                            'provider_execution_id', p_provider_id, 'state', 'RESERVED', 'reserve_journal_id', v_journal);
END $$;

CREATE OR REPLACE FUNCTION vr.create_order(
  p_tenant uuid, p_book vr.book, p_direction text, p_merchant_ref text, p_amount numeric, p_fee_cap numeric,
  p_hash text, p_hold_seconds integer, p_beneficiary vr.beneficiary_version, p_collection vr.collection,
  p_epoch bigint, p_reissue_of uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_order uuid := gen_random_uuid(); v_result jsonb;
BEGIN
  v_result := vr.record_order(p_tenant, p_book, v_order, gen_random_uuid(), gen_random_uuid(), p_direction,
                              p_merchant_ref, p_amount, p_fee_cap, p_hash, now() + make_interval(secs => p_hold_seconds),
                              p_beneficiary, p_collection, p_epoch, NULL, p_reissue_of,
                              (vr.integration_in_force(p_book.perimeter_id)).integration);
  PERFORM vr.emit(p_tenant, 'order.reserved', 'payment_order', v_order,
                  jsonb_build_object('order_id', v_order, 'direction', p_direction, 'state', 'RESERVED')
                  || jsonb_strip_nulls(jsonb_build_object('reissue_of_order_id', p_reissue_of)));
  RETURN v_result;
END $$;

-- The payload says it, and the version that counts at that moment is kept with it. An instruction from before 0048 names none,
-- also when it is rebuilt after a restore. One that names an integration is not rebuilt before that is recorded again.
CREATE FUNCTION vr.bind_instruction_integration() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.integration := NEW.payload->>'integration';
  NEW.integration_version_id := (vr.integration_known(NEW.perimeter_id, NEW.integration)).integration_version_id;
  IF NEW.integration IS NOT NULL AND NEW.integration_version_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('nothing is recorded of the integration %s that this payment was written for', NEW.integration);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bind_integration BEFORE INSERT ON vr.execution_instruction
  FOR EACH ROW EXECUTE FUNCTION vr.bind_instruction_integration();

-- ---------------------------------------------------------------------------------------------
-- The dispatch and the send
-- ---------------------------------------------------------------------------------------------

-- Whether anything says that money of a payment has moved: the books, evidence that names it, verified or not, or a statement,
-- on any account of the merchant. It is what payment_status goes by (0046). Hardly any payment that goes out is named anywhere,
-- so that is asked first.
CREATE FUNCTION vr.payment_moved(i vr.execution_instruction) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (EXISTS (SELECT 1 FROM vr.external_movement m WHERE m.instruction_id = i.instruction_id)
          OR EXISTS (SELECT 1 FROM vr.observation o
                      WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id = i.provider_execution_id)
          OR EXISTS (SELECT 1 FROM vr.statement_line l
                      WHERE l.tenant_id = i.tenant_id AND l.event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')
                        AND l.related_ref = i.provider_execution_id::text))
     AND EXISTS (SELECT 1 FROM vr.payment_accounts(i) AS n (account), LATERAL vr.payment_account(i, n.account) x
                  WHERE x.moved OR x.claimed)
$$;

CREATE FUNCTION vr.require_not_moved(i vr.execution_instruction) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF vr.payment_moved(i) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'a movement of money is recorded or reported for this payment already: it is not sent';
  END IF;
END $$;

-- As in 0047, and only through the integration that the payment was written for, and only while none of its money has moved.
CREATE OR REPLACE FUNCTION vr_api.commit_dispatch(p_instruction_id uuid) RETURNS jsonb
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
      MESSAGE = format('instruction was prepared under authority epoch %s; current epoch is %s',
                       v_ins.authorization_epoch, v_epoch);
  END IF;
  IF now() >= v_res.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'pre-dispatch hold has expired; it must be released, not dispatched';
  END IF;
  IF vr.digest(v_ins.payload) <> v_ins.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'instruction payload digest mismatch';
  END IF;
  PERFORM vr.require_own_integration(v_ins);
  PERFORM vr.require_not_moved(v_ins);
  -- A payment goes out only while nothing says that another attempt at the same debt was paid.
  IF vr.another_attempt_open(c.tenant_id, v_order.order_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'another attempt at the same debt may have been paid: this payment is not sent; cancel it';
  END IF;
  -- A payout under review goes out only with a checker's approval of this exact instruction.
  IF EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.instruction_id = v_ins.instruction_id
                AND r.approved_digest IS DISTINCT FROM v_ins.payload_digest) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'this payout needs a checker''s approval of its instruction digest before dispatch';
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

-- Every send that a payment's request was handed out for. The first one's authorisation is in vr.send_authorization (0003).
CREATE TABLE vr.send_exchange (
  instruction_id         uuid NOT NULL REFERENCES vr.execution_instruction,
  exchange_no            integer NOT NULL CHECK (exchange_no > 0),
  tenant_id              uuid NOT NULL REFERENCES vr.tenant,
  send_key               text CHECK (length(send_key) BETWEEN 8 AND 200),
  integration_version_id uuid NOT NULL REFERENCES vr.integration_version,
  authorized_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  authorized_by          name NOT NULL DEFAULT session_user,
  PRIMARY KEY (instruction_id, exchange_no),
  UNIQUE (instruction_id, send_key)
);

-- As in 0047, and the request is handed out for one send. The sender names it: the same name again means that it lost the
-- answer and has not sent, so it gets the answer again. Everybody else would send the request a second time.
DROP FUNCTION vr_api.authorize_send(uuid);
CREATE FUNCTION vr_api.authorize_send(p_instruction_id uuid, p_send_key text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  v_epoch bigint; v_tenant vr.tenant; v_book vr.book; v_ins vr.execution_instruction; v_authorized timestamptz;
  v_int vr.integration_version; x vr.send_exchange; v_first boolean; v_replayed boolean;
BEGIN
  IF p_send_key IS NOT NULL THEN
    PERFORM vr.check_key('send key', p_send_key);
  END IF;
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;
  SELECT a.authorized_at INTO v_authorized FROM vr.send_authorization a WHERE a.instruction_id = p_instruction_id;
  SELECT * INTO x FROM vr.send_exchange e WHERE e.instruction_id = p_instruction_id AND e.send_key = p_send_key;
  v_replayed := FOUND;
  -- Nothing has left yet: nobody asked before, or the only one who did asks for the answer again.
  v_first := v_authorized IS NULL OR (v_replayed AND x.exchange_no = 1 AND NOT EXISTS (
    SELECT 1 FROM vr.send_exchange e WHERE e.instruction_id = p_instruction_id AND e.exchange_no > 1));

  -- Once a send was reported, the payment may be in doubt and sent again. While it stands as acknowledged, it has arrived.
  IF v_ins.state <> 'DISPATCH_COMMITTED' AND (v_first OR v_ins.state <> 'UNKNOWN') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('send needs a dispatch-committed instruction, not %s', v_ins.state);
  END IF;
  -- An answer that is given again permits a send as much as the first one did, so a stop since then holds for it.
  PERFORM vr.require_execution_open(v_tenant, v_book);
  IF v_ins.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'instruction belongs to an older authority epoch';
  END IF;
  PERFORM vr.require_own_integration(v_ins);
  -- The gateway may come here long after the commit of the dispatch, and a debit may have been heard: of this payment, also one
  -- whose execution two people took back (0042), or of another attempt.
  PERFORM vr.require_not_moved(v_ins);
  IF vr.another_attempt_open(c.tenant_id, v_ins.order_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'another attempt at the same debt may have been paid: this payment is not sent, and the proof that it was not '
                'executed ends it';
  END IF;
  v_int := vr.integration_in_force(v_ins.perimeter_id);
  IF NOT v_first THEN
    IF NOT vr.guaranteed(v_ins, 'SAME_REQUEST_ONCE') THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412',
        MESSAGE = 'this request was handed out before, and the processor is not known to take the same request once: ask for '
                  'its status instead of sending it again';
    END IF;
    IF clock_timestamp() >= v_authorized + make_interval(secs => v_int.resend_seconds) THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412',
        MESSAGE = format('the processor takes the same request once only for %s seconds after it was first sent: ask for its '
                         'status instead of sending it again', v_int.resend_seconds);
    END IF;
  END IF;

  IF NOT v_replayed THEN
    IF v_authorized IS NULL THEN
      INSERT INTO vr.send_authorization (instruction_id, tenant_id, authorization_epoch, tenant_control_version)
      VALUES (p_instruction_id, c.tenant_id, v_epoch, v_tenant.control_version);
    END IF;
    -- A send that was authorised before 0048 has no row here, and it was the first one.
    INSERT INTO vr.send_exchange (instruction_id, exchange_no, tenant_id, send_key, integration_version_id)
    SELECT p_instruction_id, coalesce(max(e.exchange_no), CASE WHEN v_authorized IS NULL THEN 0 ELSE 1 END) + 1, c.tenant_id,
           p_send_key, v_int.integration_version_id
      FROM vr.send_exchange e WHERE e.instruction_id = p_instruction_id
    RETURNING * INTO x;
    PERFORM vr.emit(c.tenant_id, 'order.send_authorized', 'payment_order', v_ins.order_id,
                    jsonb_build_object('order_id', v_ins.order_id, 'instruction_id', p_instruction_id,
                                       'exchange', x.exchange_no));
  END IF;
  RETURN jsonb_build_object('instruction_id', p_instruction_id, 'authorized', true,
                            'provider_execution_id', v_ins.provider_execution_id, 'payload', v_ins.payload,
                            'exchange', x.exchange_no, 'authorized_at', x.authorized_at, 'replayed', v_replayed);
END $$;

-- ---------------------------------------------------------------------------------------------
-- What evidence proves
-- ---------------------------------------------------------------------------------------------

-- As in 0003, and only a final rejection releases the hold.
CREATE OR REPLACE FUNCTION vr_api.recognize_no_execution(p_observation_id uuid) RETURNS jsonb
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

  -- The hold is the last thing that keeps the debt from being paid again: only a rejection that is final releases it.
  IF NOT vr.guaranteed(v_ins, 'REJECTION_IS_FINAL') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'a rejection through this integration is not known to be final: the payment may still be executed, and its '
                'hold stays';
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
  RETURN jsonb_build_object('outcome', 'NOT_EXECUTED', 'journal_id', v_journal, 'order_id', v_order.order_id,
                            'replayed', false);
END $$;

-- As in 0042, and only a final status is an execution before the statement shows it.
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
    PERFORM vr.require_same_debit(m, o);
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
      -- A statement shows money that moved. What a callback or a query says of a payment may still change. Below, a report that
      -- contradicts the books stops them at once, final or not.
      IF o.source <> 'STATEMENT' AND NOT vr.guaranteed(v_ins, 'EXECUTION_IS_FINAL') THEN
        RAISE EXCEPTION USING ERRCODE = 'VR412',
          MESSAGE = 'an execution reported through this integration is not known to be final: the statement decides';
      END IF;
      v_journal := vr.record_execution(v_ins, 'execution:' || v_ins.instruction_id || CASE WHEN EXISTS (
          SELECT 1 FROM vr.debit_correction k WHERE k.instruction_id = v_ins.instruction_id AND k.original_class = 'EXECUTION')
        THEN ':' || o.observation_id ELSE '' END, o.observation_id);
      INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                        classification, first_observation_id, journal_id)
      VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_ins.instruction_id,
              'EXECUTION', o.observation_id, v_journal);
      RETURN jsonb_build_object('outcome', 'EXECUTED', 'journal_id', v_journal, 'order_id', v_order.order_id,
                                'replayed', false);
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

-- A movement is new because nothing recorded has its reference. That is so only if the processor never gives one twice. The
-- table itself asks, because a return is recorded by another way than the rest (0039).
CREATE FUNCTION vr.require_unique_reference() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (vr.integration_known(NEW.perimeter_id, NULL)).guarantees->>'REFERENCE_IS_UNIQUE' IS DISTINCT FROM 'YES' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the processor is not known to give every movement a reference of its own: this one is not recorded';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER unique_reference BEFORE INSERT ON vr.external_movement
  FOR EACH ROW EXECUTE FUNCTION vr.require_unique_reference();

-- As in 0044, and a statement is complete only if the processor lets a missing line be noticed.
CREATE OR REPLACE FUNCTION vr.statement_chain(p_perimeter uuid)
RETURNS TABLE (statement_id uuid, version integer, period_from timestamptz, period_to timestamptz, state text, gaps text[],
               breaks integer)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT y.statement_id, y.version, y.period_from, y.period_to,
         CASE WHEN y.state IS NULL THEN 'NOT_COMPARED'
              WHEN y.hole IS NOT NULL OR NOT n.known THEN 'INCOMPLETE' ELSE y.state END,
         CASE WHEN y.state IS NULL THEN '{}'
              ELSE (SELECT coalesce(array_agg(DISTINCT g.gap ORDER BY g.gap), '{}')
                      FROM unnest(y.gaps || y.hole || CASE WHEN NOT n.known THEN 'NOT_GUARANTEED' END) AS g (gap)
                     WHERE g.gap IS NOT NULL) END,
         coalesce(y.break_count, 0)
    FROM (SELECT s.statement_id, s.version, s.period_from, s.period_to, k.state, k.gaps, k.break_count,
                 CASE WHEN lag(s.period_to) OVER w < s.period_from THEN 'PRIOR_PERIOD'
                      WHEN lag(s.period_to) OVER w > s.period_from THEN 'OVERLAP' END AS hole
            FROM (SELECT DISTINCT ON (z.period_from) z.* FROM vr.statement z WHERE z.perimeter_id = p_perimeter
                   ORDER BY z.period_from, z.version DESC) s
            LEFT JOIN LATERAL (SELECT x.state, x.gaps, x.break_count FROM vr.statement_comparison x
                                WHERE x.statement_id = s.statement_id ORDER BY x.run_no DESC LIMIT 1) k ON true
          WINDOW w AS (ORDER BY s.period_from)) y,
         (SELECT coalesce((vr.integration_known(p_perimeter, NULL)).guarantees->>'STATEMENT_IS_COMPLETE' = 'YES', false)
                   AS known) n
$$;

-- As in 0047, and a payment waits for nothing if it can no longer go out: because its integration was replaced, or because
-- money of it had moved, even if all of that came back.
CREATE OR REPLACE FUNCTION vr.payment_answer(p_tenant uuid, p_order uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v jsonb := vr.payment_view(p_tenant, p_order, p_at);
  v_action text := v ->> 'next_action';
  o vr.payment_order; v_open boolean; v_lost boolean; v_again boolean; v_stays boolean;
BEGIN
  SELECT * INTO STRICT o FROM vr.payment_order WHERE order_id = p_order AND tenant_id = p_tenant;
  v_open := vr.another_attempt_open(p_tenant, p_order);
  v_lost := vr.payment_lost(p_tenant, o.book_id);
  v_stays := EXISTS (SELECT 1 FROM vr.execution_instruction i
                      WHERE i.order_id = p_order AND (i.integration <> (vr.integration_in_force(i.perimeter_id)).integration
                                                      OR (v_action IN ('AWAIT_DISPATCH', 'APPROVE') AND vr.payment_moved(i))));
  v_again := (v ->> 'may_pay_again')::boolean AND NOT v_open AND NOT v_lost;
  v_action := CASE
    WHEN v_again THEN 'NEW_PAYMENT'
    -- Nothing of this one left. What follows depends on the other attempts, and says so here only if somebody looks into it.
    WHEN v_action = 'NEW_PAYMENT' AND (v_lost OR EXISTS (
           SELECT 1 FROM vr.payment_attempts(p_tenant, p_order) a
            WHERE vr.payment_view(p_tenant, a, p_at) ->> 'next_action' = 'INVESTIGATE')) THEN 'INVESTIGATE'
    WHEN v_action = 'NEW_PAYMENT' THEN 'NONE'
    WHEN o.state = 'RESERVED' AND (v_open OR v_stays) THEN 'CANCEL'
    ELSE v_action END;
  RETURN v || jsonb_build_object(
    'reissue_of_order_id', o.reissue_of_order_id,
    'attempts', (SELECT jsonb_agg(a.id ORDER BY a.n) FROM vr.payment_attempts(p_tenant, p_order) WITH ORDINALITY AS a (id, n)),
    'may_pay_again', v_again, 'next_action', v_action,
    'next_action_by', CASE WHEN v_action IN ('NEW_PAYMENT', 'CANCEL', 'APPROVE') THEN 'MERCHANT'
                           WHEN v_action <> 'NONE' THEN 'VOLUMERAIL' END);
END $$;

-- ---------------------------------------------------------------------------------------------
-- After a restore the receipt names the integration, and the digest of what was sent proves it (0035, 0047)
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.recovery_receipt
  ADD COLUMN integration text CHECK (vr.is_integration(integration)),
  DROP CONSTRAINT recovery_receipt_shape,
  ADD CONSTRAINT recovery_receipt_shape CHECK (CASE kind
    WHEN 'DISPATCH' THEN num_nonnulls(order_id, instruction_id, provider_execution_id) = 3
         AND num_nonnulls(batch_id, obligation_ids, settlement_lines) = 0
         AND (outcome = 'RECONSTRUCTED') = (journal_id IS NOT NULL) AND outcome <> 'UNFUNDED'
    ELSE num_nonnulls(order_id, instruction_id, provider_execution_id, journal_id, integration) = 0
         AND num_nonnulls(batch_id, obligation_ids, settlement_lines) = 3
         AND cardinality(obligation_ids) = cardinality(settlement_lines)
         AND coalesce(amount = vr.settlement_lines_total(settlement_lines), false)
  END);
DROP FUNCTION vr_api.reconstruct_dispatch(text, uuid, uuid, uuid, uuid, text, text, bigint);

CREATE FUNCTION vr_api.reconstruct_dispatch(
  p_receipt_ref text, p_perimeter_id uuid, p_order_id uuid, p_instruction_id uuid,
  p_provider_execution_id uuid, p_amount text, p_payload_digest text, p_authorization_epoch bigint,
  p_integration text DEFAULT NULL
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
     OR p_authorization_epoch IS NULL OR p_authorization_epoch < 1 OR NOT vr.is_integration(p_integration) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a dispatch receipt names its reference, perimeter, order, instruction, provider execution id, '
                'amount, payload digest and authority epoch, and an integration only as adapter/interface/pack';
  END IF;
  v_amount := vr.parse_amount(p_amount);

  -- Lock order: epoch → recovery → tenant → book → order → reservation → instruction.
  PERFORM vr.lock_epoch();
  SELECT * INTO v_recovery FROM vr.recovery WHERE completed_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'no recovery is open; dispatch receipts are reconstructed only during one';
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
    'payload_digest', p_payload_digest, 'authorization_epoch', p_authorization_epoch)
    || jsonb_strip_nulls(jsonb_build_object('integration', p_integration)));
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
        -- A receipt may leave the integration out: the digest says it. One that names another contradicts the backup.
        OR (p_integration IS NOT NULL AND v_ins.integration IS DISTINCT FROM p_integration)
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
                                   journal_id, payload_hash, integration)
  VALUES (v_recovery.recovery_id, c.tenant_id, v_book.book_id, p_perimeter_id, p_receipt_ref, p_order_id, p_instruction_id,
          p_provider_execution_id, v_amount, p_payload_digest, p_authorization_epoch, v_outcome, v_journal, v_hash,
          p_integration)
  RETURNING * INTO v_prior;
  RETURN jsonb_build_object('outcome', v_outcome, 'receipt_id', v_prior.receipt_id, 'order_id', p_order_id,
                            'instruction_id', p_instruction_id, 'journal_id', v_journal,
                            'book_frozen', v_outcome IN ('MISSING_IDENTITY', 'CONFLICT'), 'replayed', false);
END $$;

CREATE OR REPLACE FUNCTION vr_api.propose_order_reconstruction(
  p_receipt_id uuid, p_direction text, p_merchant_ref text, p_fee_cap text, p_method text, p_beneficiary_digest text,
  p_original_movement_ref text, p_reason text, p_evidence_ref text, p_ttl_seconds integer,
  p_reissue_of_order_id uuid DEFAULT NULL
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
                                      r.authorization_epoch, v_col.movement_ref, p_reissue_of_order_id, r.integration))
     <> r.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = 'these facts do not give the payload digest that the receipt names: one of them is not what was sent';
  END IF;
  p.order_reissue_of_order_id := p_reissue_of_order_id;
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

CREATE OR REPLACE FUNCTION vr_api.approve_order_reconstruction(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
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
                               r.authorization_epoch, 'dispatch-receipt:' || r.receipt_ref, p.order_reissue_of_order_id,
                               r.integration);
  EXCEPTION WHEN unique_violation THEN
    -- Another book's order took the reference just now, or an id is not this tenant's: refused without saying whose.
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'an id or the merchant reference of this order is already in use';
  END;
  IF (SELECT i.payload_digest FROM vr.execution_instruction i WHERE i.instruction_id = r.instruction_id)
     <> r.payload_digest THEN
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
-- Provisioning: what is known of a processor, version by version
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('integration.recorded', 'integration_version', 1),
  ('integration.retired', 'integration_version', 1);

-- Appends the next version and tells the tenants with a perimeter at the processor in that asset (0034). The caller holds the
-- processor's party FOR NO KEY UPDATE, so the commands in flight under the version before have finished.
CREATE FUNCTION vr.append_integration_version(v vr.integration_version) RETURNS vr.integration_version
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_tenant uuid;
BEGIN
  INSERT INTO vr.integration_version (fund_holder_party_id, asset_id, version, integration, status, guarantees, resend_seconds,
                                      evidence_ref, reason)
  SELECT v.fund_holder_party_id, v.asset_id, coalesce(max(x.version), 0) + 1, v.integration, v.status, v.guarantees,
         v.resend_seconds, v.evidence_ref, v.reason
    FROM vr.integration_version x WHERE x.fund_holder_party_id = v.fund_holder_party_id AND x.asset_id = v.asset_id
  RETURNING * INTO v;
  FOR v_tenant IN SELECT r FROM vr.role_tenants(v.fund_holder_party_id, 'FUND_HOLDER', v.asset_id) AS r ORDER BY r LOOP
    PERFORM vr.emit(v_tenant, CASE v.status WHEN 'RETIRED' THEN 'integration.retired' ELSE 'integration.recorded' END,
                    'integration_version', v.integration_version_id, vr.integration_facts(v));
  END LOOP;
  RETURN v;
END $$;

-- What a tenant may know of a version: not the evidence, not the reason and not who recorded it.
CREATE FUNCTION vr.integration_facts(v vr.integration_version) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN v.integration_version_id IS NOT NULL THEN jsonb_build_object(
    'fund_holder_party_id', v.fund_holder_party_id, 'asset_id', v.asset_id, 'version', v.version,
    'integration', v.integration, 'status', v.status, 'guarantees', v.guarantees, 'resend_seconds', v.resend_seconds) END
$$;

CREATE FUNCTION vr.lock_fund_holder(p_party uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM vr.party p WHERE p.party_id = p_party AND p.kind IN ('PROCESSOR', 'BANK', 'MNO') FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'an integration is with a processor, a bank or a mobile network operator';
  END IF;
END $$;

-- Records what is known of an integration: the answers to its guarantees and the evidence for them. Put in force, new payments
-- are written for it from now on. Otherwise only what is known of it changes. The same again changes nothing.
CREATE FUNCTION vr_api.prov_record_integration(
  p_fund_holder_party_id uuid, p_asset_id text, p_integration text, p_in_force boolean, p_guarantees jsonb,
  p_resend_seconds integer, p_evidence_ref text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  v_now vr.integration_version; v_last vr.integration_version; v vr.integration_version;
BEGIN
  v.fund_holder_party_id := p_fund_holder_party_id;
  v.asset_id := p_asset_id;
  v.integration := p_integration;
  v.status := CASE p_in_force WHEN true THEN 'IN_FORCE' WHEN false THEN 'RECORDED' END;
  v.guarantees := vr.guarantee_answers(p_guarantees);
  v.resend_seconds := p_resend_seconds;
  v.evidence_ref := p_evidence_ref;
  IF v.guarantees IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'answer the guarantees by their names with YES, YES_WITH_CONDITIONS, NO, UNKNOWN or NOT_APPLICABLE';
  END IF;
  IF (v.guarantees->>'SAME_REQUEST_ONCE' = 'YES') <> (p_resend_seconds IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'SAME_REQUEST_ONCE is YES for a number of seconds after the first send, and only then has one';
  END IF;
  PERFORM vr.lock_fund_holder(p_fund_holder_party_id);
  v_now := vr.integration_of(p_fund_holder_party_id, p_asset_id, NULL);
  IF NOT p_in_force AND v_now.status = 'IN_FORCE' AND v_now.integration = p_integration THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'this integration is in force: record it as in force, or retire it first';
  END IF;
  v_last := CASE WHEN p_in_force THEN v_now ELSE vr.integration_of(p_fund_holder_party_id, p_asset_id, p_integration) END;
  IF (v_last.integration, v_last.status, v_last.guarantees, v_last.resend_seconds, v_last.evidence_ref)
     IS NOT DISTINCT FROM (v.integration, v.status, v.guarantees, v.resend_seconds, v.evidence_ref) THEN
    RETURN vr.integration_facts(v_last) || jsonb_build_object('integration_version_id', v_last.integration_version_id,
                                                              'changed', false);
  END IF;
  BEGIN
    v := vr.append_integration_version(v);
  EXCEPTION
    WHEN foreign_key_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown asset';
    WHEN check_violation OR not_null_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422',
        MESSAGE = 'an integration is adapter/interface/pack in lower case, in force or not, with 1 second to a year for a '
                  'second send and an evidence reference of 3-300 characters';
  END;
  RETURN vr.integration_facts(v) || jsonb_build_object('integration_version_id', v.integration_version_id, 'changed', true);
END $$;

-- Nothing goes out through the integration in force from now on. What was sent through it is still decided by its answers.
CREATE FUNCTION vr_api.prov_retire_integration(p_fund_holder_party_id uuid, p_asset_id text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v vr.integration_version;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'reason must be 3-500 characters';
  END IF;
  PERFORM vr.lock_fund_holder(p_fund_holder_party_id);
  v := vr.integration_of(p_fund_holder_party_id, p_asset_id, NULL);
  IF v.integration_version_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'no integration with this processor was ever in force for this asset';
  END IF;
  IF v.status <> 'IN_FORCE' THEN
    RETURN vr.integration_facts(v) || jsonb_build_object('integration_version_id', v.integration_version_id, 'changed', false);
  END IF;
  v.status := 'RETIRED';
  v.reason := p_reason;
  v := vr.append_integration_version(v);
  RETURN vr.integration_facts(v) || jsonb_build_object('integration_version_id', v.integration_version_id, 'changed', true);
END $$;

-- As in 0043, with what a restore brings back of the processor: whoever resumes or unfreezes sees it.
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
    'statements', CASE b.book_class WHEN 'SERVICING' THEN vr.statement_exposure(b.perimeter_id) END,
    'committed_unresolved', (SELECT coalesce(jsonb_agg(jsonb_build_object('instruction_id', i.instruction_id,
                                                                          'order_id', i.order_id, 'state', i.state,
                                                                          'amount', i.amount::text)
                                                       ORDER BY i.created_at, i.instruction_id), '[]'::jsonb)
                               FROM vr.execution_instruction i
                              WHERE i.book_id = b.book_id AND i.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')),
    'held_principal', (SELECT coalesce(sum(r.principal_amount), 0)::text FROM vr.reservation r
                        WHERE r.book_id = b.book_id AND r.principal_state = 'HELD'),
    'unfrozen_before', (SELECT count(*) FROM vr.control_change x WHERE x.book_id = b.book_id),
    'merchant_role', CASE b.book_class WHEN 'SERVICING'
                     THEN vr.role_exposure(b.merchant_party_id, 'MERCHANT', b.asset_id, n.at) END,
    'fund_holder_role', (SELECT vr.role_exposure(h.fund_holder_party_id, 'FUND_HOLDER', b.asset_id, n.at)
                           FROM vr.funding_perimeter h WHERE h.perimeter_id = b.perimeter_id),
    'integration', vr.integration_facts(vr.integration_known(b.perimeter_id, NULL)),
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
  FROM vr.book b, (SELECT clock_timestamp() AS at) n WHERE b.book_id = p_book
$$;

-- ---------------------------------------------------------------------------------------------
-- Access and grants: as in 0007. No runtime login reads what is known of a processor.
-- ---------------------------------------------------------------------------------------------

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.send_exchange FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.send_exchange FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.send_exchange ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.send_exchange FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.send_exchange AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));
REVOKE ALL ON vr.integration_version, vr.send_exchange FROM PUBLIC;
GRANT SELECT ON vr.send_exchange TO vr_rt_operations, vr_rt_finance;
GRANT SELECT (instruction_id, exchange_no, tenant_id, send_key, integration_version_id, authorized_at) ON vr.send_exchange
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT (integration) ON vr.recovery_receipt TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;

REVOKE EXECUTE ON FUNCTION
  vr.guarantee_names(),
  vr.guarantee_answers(jsonb),
  vr.is_integration(text),
  vr.integration_of(uuid, text, text),
  vr.integration_known(uuid, text),
  vr.integration_in_force(uuid),
  vr.guaranteed(vr.execution_instruction, text),
  vr.require_own_integration(vr.execution_instruction),
  vr.payment_moved(vr.execution_instruction),
  vr.require_not_moved(vr.execution_instruction),
  vr.bind_instruction_integration(),
  vr.require_unique_reference(),
  vr.append_integration_version(vr.integration_version),
  vr.integration_facts(vr.integration_version),
  vr.lock_fund_holder(uuid),
  vr.instruction_payload(uuid, uuid, uuid, text, numeric, numeric, text, text, text, bigint, text, uuid, text),
  vr.record_order(uuid, vr.book, uuid, uuid, uuid, text, text, numeric, numeric, text, timestamptz, vr.beneficiary_version,
                  vr.collection, bigint, text, uuid, text),
  vr_api.authorize_send(uuid, text),
  vr_api.reconstruct_dispatch(text, uuid, uuid, uuid, uuid, text, text, bigint, text),
  vr_api.prov_record_integration(uuid, text, text, boolean, jsonb, integer, text),
  vr_api.prov_retire_integration(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.authorize_send(uuid, text) TO vr_rt_gateway;
GRANT EXECUTE ON FUNCTION vr_api.reconstruct_dispatch(text, uuid, uuid, uuid, uuid, text, text, bigint, text)
  TO vr_rt_reconciliation;
GRANT EXECUTE ON FUNCTION vr_api.prov_record_integration(uuid, text, text, boolean, jsonb, integer, text),
                          vr_api.prov_retire_integration(uuid, text, text) TO vr_rt_provisioning;
