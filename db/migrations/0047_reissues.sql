-- 0047 — A payment is paid again only with the permission. A new payment can say which one it pays again, and the kernel
-- refuses it while the money of any attempt at that debt may have left. One that says nothing and looks like a reissue waits
-- for a person.
--
-- Source: the unknown execution workflow, "Query/investigate; resend only existing identity under verified guarantee; manual
-- reissue blocked without proof"; the money movements, on a refund, "No arbitrary beneficiary substitution; unknown refund
-- cannot be reissued as a new payout"; the failures, on a lost callback, never "Reissue because callback timer expired"; the
-- quarantine of old exposure, "No reissue of old unknown orders".
--
-- Before this migration payment_status (0046) told a merchant whether it may pay again, and nothing followed from it: the same
-- payment went out a second time under a new reference.
--
--   * accept_payout and accept_refund can name a payment that the new one pays again. It is one of the same book and direction,
--     and for a refund one of the same original payment. Any attempt at the debt can be named: the kernel keeps the first one,
--     so all of them are found at once.
--   * The new payment is accepted only if every attempt at the debt permits another one (may_pay_again). An attempt that waits
--     or is on its way does not, so one is open at a time. A debit of any of them, however late, means that the debt is paid.
--   * commit_dispatch asks about the other attempts again, and so does authorize_send, which a gateway may reach long after it.
--   * A payout that names nobody, but has the amount, the asset and the beneficiary of one whose money may have left, or the
--     amount and the asset of a refund without a result, needs a checker (possible_reissue): the kernel cannot know whether it
--     is another debt. That holds for one that names another payment too, or an old failed one would hide the one in doubt.
--   * A refund has no checker. An equal one of the same original payment is refused while the first one may have been paid.
--   * payment_status lists the attempts. Each of them may be paid again only if all of them permit it, and one that was not
--     sent is to be cancelled once another one may have been paid.
--   * The first attempt is part of the instruction that is sent, if there was one. So the receipt of a dispatch proves it, and
--     a payment that a restore lost is reconstructed with it (0035). Until then its book is frozen (0008), and no payment of
--     that book may be paid again: the lost one may be a reissue of it.
--
-- Not here: an equal payment that was executed, or that had not been sent when the second one was accepted, which is a new debt
-- as far as the kernel knows; a second payment of another amount or to another destination that does not say what it pays
-- again, so a payout that equals a refund is only noticed while that refund has no result; and a debit that is heard after the
-- second payment was sent.

-- ---------------------------------------------------------------------------------------------
-- The attempts at a debt
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.payment_order
  ADD COLUMN reissue_of_order_id uuid,
  ADD CONSTRAINT payment_order_reissues_another CHECK (reissue_of_order_id <> order_id);
COMMENT ON COLUMN vr.payment_order.reissue_of_order_id IS
  'The first attempt at the debt that this payment pays again. No foreign key: a first attempt that was never sent has no '
  'receipt, so a restored ledger can lack it for good and still hold the attempts that followed.';
CREATE INDEX payment_order_debt ON vr.payment_order (tenant_id, (coalesce(reissue_of_order_id, order_id)));

ALTER TABLE vr.payout_review
  ADD COLUMN possible_reissue boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT payout_review_reason,
  ADD CONSTRAINT payout_review_reason
    CHECK (high_value OR new_beneficiary OR over_velocity OR over_beneficiary_velocity OR possible_reissue);
COMMENT ON COLUMN vr.payout_review.possible_reissue IS
  'An equal payment to the same beneficiary, or an equal refund, may have been paid already, and nothing says that it was not.';
GRANT SELECT (possible_reissue) ON vr.payout_review TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;

-- The payments that may have been paid although no debit is booked for them, by their amount.
CREATE INDEX payment_order_alike ON vr.payment_order (tenant_id, asset_id, amount, direction, state)
  WHERE state NOT IN ('RESERVED', 'EXECUTED');

-- Whether the kernel lets a merchant pay this again, by what is known of the payment alone (0046).
CREATE FUNCTION vr.permits_another(p_tenant uuid, p_order uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (vr.payment_view(p_tenant, p_order, clock_timestamp()) ->> 'may_pay_again')::boolean
$$;

-- The attempts at the debt of a payment, itself among them, in the order in which this ledger got them.
CREATE FUNCTION vr.payment_attempts(p_tenant uuid, p_order uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT x.order_id FROM vr.payment_order x
   WHERE x.tenant_id = p_tenant
     AND coalesce(x.reissue_of_order_id, x.order_id) = (
           SELECT coalesce(o.reissue_of_order_id, o.order_id) FROM vr.payment_order o
            WHERE o.tenant_id = p_tenant AND o.order_id = p_order)
   ORDER BY x.created_at, x.order_id
$$;

-- Whether another attempt at the payment's debt waits, is on its way or may have been paid.
CREATE FUNCTION vr.another_attempt_open(p_tenant uuid, p_order uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM vr.payment_attempts(p_tenant, p_order) a
                  WHERE a <> p_order AND NOT vr.permits_another(p_tenant, a))
$$;

-- The first attempt at the debt that a new payment pays again, if it names one and the kernel permits it.
CREATE FUNCTION vr.require_reissue(p_tenant uuid, p_book vr.book, p_collection uuid, p_named uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE o vr.payment_order;
BEGIN
  IF p_named IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT * INTO o FROM vr.payment_order WHERE order_id = p_named AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'the payment to pay again is not in the caller''s scope';
  END IF;
  -- Only a refund has an original payment, so this tells a payout from a refund too.
  IF o.book_id <> p_book.book_id OR o.refund_of_collection_id IS DISTINCT FROM p_collection THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'a payout pays a payout of its book again, and a refund one of the same original payment';
  END IF;
  IF NOT vr.permits_another(p_tenant, p_named) OR vr.another_attempt_open(p_tenant, p_named) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'this payment, or another attempt at the same debt, waits, is on its way or may have been paid: do not pay '
                'again; its status says what follows';
  END IF;
  RETURN coalesce(o.reissue_of_order_id, o.order_id);
END $$;

-- The receipt of a payment that a restore lost and that nobody has reconstructed. It may be a reissue of another one.
CREATE FUNCTION vr.payment_lost(p_tenant uuid, p_book uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM vr.recovery_receipt r
                  WHERE r.tenant_id = p_tenant AND r.book_id = p_book AND r.kind = 'DISPATCH' AND r.outcome = 'MISSING_IDENTITY'
                    AND vr.receipt_order_held(r) IS NULL)
$$;

-- Whether a payout of this amount to this beneficiary may have been paid and permits no other, or an equal refund has no
-- result, or a restore lost a payment of this amount: its receipt does not name the beneficiary. The payouts that look alike
-- are collected first, because the question about each of them reads all that is known of it.
CREATE FUNCTION vr.perhaps_paid_already(p_tenant uuid, p_asset text, p_amount numeric, p_beneficiary vr.beneficiary_version)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH alike AS MATERIALIZED (
    SELECT o.order_id FROM vr.payment_order o
     WHERE o.tenant_id = p_tenant AND o.asset_id = p_asset AND o.amount = p_amount AND o.direction = 'PAYOUT'
       AND o.state NOT IN ('RESERVED', 'EXECUTED')
       AND EXISTS (SELECT 1 FROM vr.beneficiary_version b
                    WHERE b.tenant_id = o.tenant_id AND b.beneficiary_version_id = o.beneficiary_version_id
                      AND (b.method, b.destination_digest) = (p_beneficiary.method, p_beneficiary.destination_digest)))
  SELECT EXISTS (SELECT 1 FROM vr.payment_order o
                  WHERE o.tenant_id = p_tenant AND o.asset_id = p_asset AND o.amount = p_amount AND o.direction = 'REFUND'
                    AND o.state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN'))
      OR EXISTS (SELECT 1 FROM vr.recovery_receipt r JOIN vr.book b ON b.book_id = r.book_id
                  WHERE r.tenant_id = p_tenant AND b.asset_id = p_asset AND r.amount = p_amount AND r.kind = 'DISPATCH'
                    AND r.outcome = 'MISSING_IDENTITY' AND vr.receipt_order_held(r) IS NULL)
      OR EXISTS (SELECT 1 FROM alike a WHERE NOT vr.permits_another(p_tenant, a.order_id))
$$;

-- Whether a refund of this amount of the same original payment may have been paid and permits no other.
CREATE FUNCTION vr.refund_perhaps_paid_already(p_tenant uuid, p_asset text, p_amount numeric, p_collection uuid)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH alike AS MATERIALIZED (
    SELECT o.order_id FROM vr.payment_order o
     WHERE o.tenant_id = p_tenant AND o.asset_id = p_asset AND o.amount = p_amount AND o.direction = 'REFUND'
       AND o.state NOT IN ('RESERVED', 'EXECUTED') AND o.refund_of_collection_id = p_collection)
  SELECT EXISTS (SELECT 1 FROM alike a WHERE NOT vr.permits_another(p_tenant, a.order_id))
$$;

-- ---------------------------------------------------------------------------------------------
-- The instruction, the order and the two commands that accept it (0022, 0035), with the first attempt
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr_api.accept_payout(text, text, uuid, text, text, uuid, integer);
DROP FUNCTION vr_api.accept_refund(text, text, uuid, text, text, integer);
DROP FUNCTION vr.create_order(uuid, vr.book, text, text, numeric, numeric, text, integer, vr.beneficiary_version,
                              vr.collection, bigint);
DROP FUNCTION vr.record_order(uuid, vr.book, uuid, uuid, uuid, text, text, numeric, numeric, text, timestamptz,
                              vr.beneficiary_version, vr.collection, bigint, text);
DROP FUNCTION vr.instruction_payload(uuid, uuid, uuid, text, numeric, numeric, text, text, text, bigint, text);

CREATE FUNCTION vr.instruction_payload(
  p_instruction uuid, p_provider_id uuid, p_perimeter uuid, p_direction text, p_amount numeric, p_fee_cap numeric,
  p_asset text, p_beneficiary_digest text, p_method text, p_epoch bigint, p_original_movement text,
  p_reissue_of uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'instruction_id', p_instruction, 'provider_execution_id', p_provider_id, 'perimeter_id', p_perimeter,
    'direction', p_direction, 'amount', p_amount::text, 'fee_cap', p_fee_cap::text, 'asset_id', p_asset,
    'beneficiary_digest', p_beneficiary_digest, 'method', p_method, 'authorization_epoch', p_epoch,
    'original_movement_ref', p_original_movement)
    || jsonb_strip_nulls(jsonb_build_object('reissue_of_order_id', p_reissue_of))
$$;

CREATE FUNCTION vr.record_order(
  p_tenant uuid, p_book vr.book, p_order uuid, p_instruction uuid, p_provider_id uuid, p_direction text,
  p_merchant_ref text, p_amount numeric, p_fee_cap numeric, p_hash text, p_expires_at timestamptz,
  p_beneficiary vr.beneficiary_version, p_collection vr.collection, p_epoch bigint, p_evidence_ref text,
  p_reissue_of uuid DEFAULT NULL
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
                                      p_book.asset_id, v_digest, v_method, p_epoch, p_collection.movement_ref, p_reissue_of);
  INSERT INTO vr.execution_instruction (instruction_id, tenant_id, book_id, order_id, reservation_id, perimeter_id,
                                        provider_execution_id, amount, fee_cap, asset_id, beneficiary_digest,
                                        authorization_epoch, payload, payload_digest)
  VALUES (p_instruction, p_tenant, p_book.book_id, p_order, v_reservation, p_book.perimeter_id,
          p_provider_id, p_amount, p_fee_cap, p_book.asset_id, v_digest, p_epoch, v_payload, vr.digest(v_payload));

  RETURN jsonb_build_object('order_id', p_order, 'instruction_id', p_instruction, 'reservation_id', v_reservation,
                            'provider_execution_id', p_provider_id, 'state', 'RESERVED', 'reserve_journal_id', v_journal);
END $$;

CREATE FUNCTION vr.create_order(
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
                              p_beneficiary, p_collection, p_epoch, NULL, p_reissue_of);
  PERFORM vr.emit(p_tenant, 'order.reserved', 'payment_order', v_order,
                  jsonb_build_object('order_id', v_order, 'direction', p_direction, 'state', 'RESERVED')
                  || jsonb_strip_nulls(jsonb_build_object('reissue_of_order_id', p_reissue_of)));
  RETURN v_result;
END $$;

CREATE FUNCTION vr_api.accept_payout(
  p_idem_key text, p_merchant_ref text, p_book_id uuid, p_amount text, p_fee_cap text,
  p_beneficiary_version_id uuid, p_hold_seconds integer DEFAULT 900,
  p_reissue_of_order_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c        vr.login_binding := vr.require_api_scope('payout');
  v_hash   text := vr.digest(jsonb_build_object('op', 'accept_payout', 'merchant_ref', p_merchant_ref,
                     'book_id', p_book_id, 'amount', p_amount, 'fee_cap', p_fee_cap,
                     'beneficiary_version_id', p_beneficiary_version_id, 'hold_seconds', p_hold_seconds)
                     || jsonb_strip_nulls(jsonb_build_object('reissue_of_order_id', p_reissue_of_order_id)));
  v_amount numeric;
  v_fee    numeric;
  v_tenant vr.tenant;
  v_book   vr.book;
  v_ben    vr.beneficiary_version;
  v_replay jsonb;
  v_result jsonb;
  v_epoch  bigint;
  v_since  timestamptz;
  v_used_amount numeric;
  v_used_count  integer;
  v_ben_used_amount numeric;
  v_ben_used_count  integer;
  v_high   boolean;
  v_new    boolean;
  v_over   boolean;
  v_over_beneficiary boolean;
  v_reissue boolean;
  v_first  uuid;
  v_review jsonb;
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

  v_first := vr.require_reissue(c.tenant_id, v_book, NULL, p_reissue_of_order_id);

  -- What the book's payouts that needed no checker have taken from its velocity caps within the
  -- window, before this one, and what they sent to this payout's beneficiary. The book lock above keeps
  -- the book's other payouts waiting until this one commits, and each statement here reads what
  -- committed before it.
  v_since := clock_timestamp() - make_interval(secs => v_book.payout_velocity_seconds);
  SELECT u.used_amount, u.used_count INTO v_used_amount, v_used_count
    FROM vr.payout_velocity_used(v_book.book_id, v_since) u;
  SELECT u.used_amount, u.used_count INTO v_ben_used_amount, v_ben_used_count
    FROM vr.beneficiary_velocity_used(v_book.book_id, v_ben, v_since) u;

  v_result := vr.create_order(c.tenant_id, v_book, 'PAYOUT', p_merchant_ref, v_amount, v_fee, v_hash,
                              p_hold_seconds, v_ben, NULL::vr.collection, v_epoch, v_first);

  -- The book's policy decides whether a checker must approve this payout before dispatch.
  v_high := v_amount >= v_book.payout_review_from;
  v_new := v_amount >= v_book.new_beneficiary_review_from
           AND NOT vr.beneficiary_known(c.tenant_id, v_ben.method, v_ben.destination_digest);
  v_over := v_used_amount + v_amount > v_book.payout_velocity_amount
            OR v_used_count + 1 > v_book.payout_velocity_count;
  v_over_beneficiary := v_ben_used_amount + v_amount > v_book.beneficiary_velocity_amount
                        OR v_ben_used_count + 1 > v_book.beneficiary_velocity_count;
  v_reissue := vr.perhaps_paid_already(c.tenant_id, v_book.asset_id, v_amount, v_ben);
  IF v_high OR v_new OR v_over OR v_over_beneficiary OR v_reissue THEN
    INSERT INTO vr.payout_review (instruction_id, tenant_id, book_id, order_id, method, beneficiary_digest,
                                  high_value, new_beneficiary, over_velocity, over_beneficiary_velocity,
                                  possible_reissue,
                                  maker_login, maker_person_id)
    VALUES ((v_result->>'instruction_id')::uuid, c.tenant_id, v_book.book_id, (v_result->>'order_id')::uuid,
            v_ben.method, v_ben.destination_digest, v_high, v_new, v_over, v_over_beneficiary, v_reissue, session_user,
            c.person_id);
    v_review := jsonb_build_object('high_value', v_high, 'new_beneficiary', v_new, 'over_velocity', v_over,
                                   'over_beneficiary_velocity', v_over_beneficiary, 'possible_reissue', v_reissue);
    PERFORM vr.emit(c.tenant_id, 'payout.review_required', 'payment_order', (v_result->>'order_id')::uuid,
                    jsonb_build_object('order_id', v_result->'order_id', 'instruction_id', v_result->'instruction_id',
                                       'amount', v_amount::text) || v_review);
  END IF;
  v_result := v_result || jsonb_build_object('review', v_review);
  PERFORM vr.idem_store(c.tenant_id, 'accept_payout', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

CREATE FUNCTION vr_api.accept_refund(
  p_idem_key text, p_merchant_ref text, p_collection_id uuid, p_amount text, p_fee_cap text,
  p_hold_seconds integer DEFAULT 900, p_reissue_of_order_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c         vr.login_binding := vr.require_api_scope('collection');
  v_hash    text := vr.digest(jsonb_build_object('op', 'accept_refund', 'merchant_ref', p_merchant_ref,
                      'collection_id', p_collection_id, 'amount', p_amount, 'fee_cap', p_fee_cap,
                      'hold_seconds', p_hold_seconds)
                     || jsonb_strip_nulls(jsonb_build_object('reissue_of_order_id', p_reissue_of_order_id)));
  v_amount  numeric;
  v_fee     numeric;
  v_tenant  vr.tenant;
  v_book    vr.book;
  v_book_id uuid;
  v_col     vr.collection;
  v_replay  jsonb;
  v_result  jsonb;
  v_epoch   bigint;
  v_first   uuid;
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
  v_first := vr.require_reissue(c.tenant_id, v_book, v_col.collection_id, p_reissue_of_order_id);
  IF vr.refund_perhaps_paid_already(c.tenant_id, v_book.asset_id, v_amount, v_col.collection_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'an equal refund of this payment may have been paid and has no result that permits another one: do not pay '
                'again before its status does';
  END IF;
  IF v_col.refund_allocated + v_amount > v_col.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402',
      MESSAGE = format('refund exceeds the refundable remainder %s of the original payment',
                       v_col.amount - v_col.refund_allocated);
  END IF;

  v_result := vr.create_order(c.tenant_id, v_book, 'REFUND', p_merchant_ref, v_amount, v_fee, v_hash,
                              p_hold_seconds, NULL::vr.beneficiary_version, v_col, v_epoch, v_first);
  UPDATE vr.collection SET refund_allocated = refund_allocated + v_amount, updated_at = now()
   WHERE collection_id = v_col.collection_id;
  PERFORM vr.idem_store(c.tenant_id, 'accept_refund', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The dispatch and the send ask again (0016, 0003)
-- ---------------------------------------------------------------------------------------------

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

CREATE OR REPLACE FUNCTION vr_api.authorize_send(p_instruction_id uuid) RETURNS jsonb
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
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('send needs a dispatch-committed instruction, not %s', v_ins.state);
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  IF v_ins.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'instruction belongs to an older authority epoch';
  END IF;
  -- The gateway may come here long after the commit of the dispatch, and a debit of another attempt may have been heard.
  IF vr.another_attempt_open(c.tenant_id, v_ins.order_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'another attempt at the same debt may have been paid: this payment is not sent, and the proof that it was not '
                'executed ends it';
  END IF;
  INSERT INTO vr.send_authorization (instruction_id, tenant_id, authorization_epoch, tenant_control_version)
  VALUES (p_instruction_id, c.tenant_id, v_epoch, v_tenant.control_version);
  PERFORM vr.emit(c.tenant_id, 'order.send_authorized', 'payment_order', v_ins.order_id,
                  jsonb_build_object('order_id', v_ins.order_id, 'instruction_id', p_instruction_id));
  RETURN jsonb_build_object('instruction_id', p_instruction_id, 'authorized', true,
                            'provider_execution_id', v_ins.provider_execution_id, 'payload', v_ins.payload, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- A payment that a restore lost comes back with the first attempt at its debt (0035)
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.approval_proposal
  ADD COLUMN order_reissue_of_order_id uuid,
  ADD CONSTRAINT approval_proposal_reissue CHECK (order_reissue_of_order_id IS NULL OR action = 'ORDER_RECONSTRUCTION');
GRANT SELECT (order_reissue_of_order_id) ON vr.approval_proposal
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
DROP FUNCTION vr_api.propose_order_reconstruction(uuid, text, text, text, text, text, text, text, text, integer);

CREATE OR REPLACE FUNCTION vr.reconstruction_digest(p vr.approval_proposal) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT vr.digest(jsonb_build_object(
    'proposal_id', p.proposal_id, 'action', p.action, 'tenant_id', p.tenant_id, 'book_id', p.book_id,
    'receipt_id', p.recovery_receipt_id, 'direction', p.order_direction, 'merchant_ref', p.order_merchant_ref,
    'amount', p.amount::text, 'fee_cap', p.order_fee_cap::text, 'asset_id', p.asset_id,
    'method', p.order_method, 'beneficiary_digest', p.order_beneficiary_digest, 'collection_id', p.order_collection_id,
    'reason', p.reason, 'evidence_ref', p.evidence_ref, 'maker_person_id', p.maker_person_id,
    'authorization_epoch', p.authorization_epoch::text,
    'expires_at_ms', (extract(epoch FROM p.expires_at) * 1000)::bigint::text)
    || jsonb_strip_nulls(jsonb_build_object('reissue_of_order_id', p.order_reissue_of_order_id)))
$$;

CREATE FUNCTION vr_api.propose_order_reconstruction(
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
                                      r.authorization_epoch, v_col.movement_ref, p_reissue_of_order_id))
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
                               r.authorization_epoch, 'dispatch-receipt:' || r.receipt_ref, p.order_reissue_of_order_id);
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
-- The answer to the merchant (0046), about the whole debt
-- ---------------------------------------------------------------------------------------------

-- STABLE, so that the payment and the other attempts are read at one moment.
CREATE FUNCTION vr.payment_answer(p_tenant uuid, p_order uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v jsonb := vr.payment_view(p_tenant, p_order, p_at);
  v_action text := v ->> 'next_action';
  o vr.payment_order; v_open boolean; v_lost boolean; v_again boolean;
BEGIN
  SELECT * INTO STRICT o FROM vr.payment_order WHERE order_id = p_order AND tenant_id = p_tenant;
  v_open := vr.another_attempt_open(p_tenant, p_order);
  v_lost := vr.payment_lost(p_tenant, o.book_id);
  v_again := (v ->> 'may_pay_again')::boolean AND NOT v_open AND NOT v_lost;
  v_action := CASE
    WHEN v_again THEN 'NEW_PAYMENT'
    -- Nothing of this one left. What follows depends on the other attempts, and says so here only if somebody looks into it.
    WHEN v_action = 'NEW_PAYMENT' AND (v_lost OR EXISTS (
           SELECT 1 FROM vr.payment_attempts(p_tenant, p_order) a
            WHERE vr.payment_view(p_tenant, a, p_at) ->> 'next_action' = 'INVESTIGATE')) THEN 'INVESTIGATE'
    WHEN v_action = 'NEW_PAYMENT' THEN 'NONE'
    WHEN o.state = 'RESERVED' AND v_open THEN 'CANCEL'
    ELSE v_action END;
  RETURN v || jsonb_build_object(
    'reissue_of_order_id', o.reissue_of_order_id,
    'attempts', (SELECT jsonb_agg(a.id ORDER BY a.n) FROM vr.payment_attempts(p_tenant, p_order) WITH ORDINALITY AS a (id, n)),
    'may_pay_again', v_again, 'next_action', v_action,
    'next_action_by', CASE WHEN v_action IN ('NEW_PAYMENT', 'CANCEL', 'APPROVE') THEN 'MERCHANT'
                           WHEN v_action <> 'NONE' THEN 'VOLUMERAIL' END);
END $$;

CREATE OR REPLACE FUNCTION vr_api.payment_status(p_order_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  RETURN vr.payment_answer(c.tenant_id, p_order_id, v_at);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  vr.permits_another(uuid, uuid),
  vr.payment_attempts(uuid, uuid),
  vr.another_attempt_open(uuid, uuid),
  vr.require_reissue(uuid, vr.book, uuid, uuid),
  vr.payment_lost(uuid, uuid),
  vr.perhaps_paid_already(uuid, text, numeric, vr.beneficiary_version),
  vr.refund_perhaps_paid_already(uuid, text, numeric, uuid),
  vr.instruction_payload(uuid, uuid, uuid, text, numeric, numeric, text, text, text, bigint, text, uuid),
  vr.record_order(uuid, vr.book, uuid, uuid, uuid, text, text, numeric, numeric, text, timestamptz, vr.beneficiary_version,
                  vr.collection, bigint, text, uuid),
  vr.create_order(uuid, vr.book, text, text, numeric, numeric, text, integer, vr.beneficiary_version, vr.collection, bigint,
                  uuid),
  vr.payment_answer(uuid, uuid, timestamptz),
  vr_api.accept_payout(text, text, uuid, text, text, uuid, integer, uuid),
  vr_api.accept_refund(text, text, uuid, text, text, integer, uuid),
  vr_api.propose_order_reconstruction(uuid, text, text, text, text, text, text, text, text, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.accept_payout(text, text, uuid, text, text, uuid, integer, uuid),
  vr_api.accept_refund(text, text, uuid, text, text, integer, uuid) TO vr_rt_api;
GRANT EXECUTE ON FUNCTION
  vr_api.propose_order_reconstruction(uuid, text, text, text, text, text, text, text, text, integer, uuid) TO vr_rt_finance;
