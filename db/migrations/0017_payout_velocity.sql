-- 0017 — Payout velocity caps. Payouts that need no checker go out only within the book's caps: so
-- much principal and so many payouts in any window of the book's length. Past a cap a payout waits
-- for a checker, as a high-value one does.
--
-- Source: the threat model, "Payout API key compromise; attacker submits valid-looking withdrawals",
-- its prevention, "velocity caps and merchant customer validation", and its verification, "stolen
-- narrow key cannot cross tenant or raise limit"; the approval envelope, "Ordinary small payouts can use
-- policy-approved merchant API authority within caps after onboarding; routine automation is not a
-- substitute for exceptional review", and its "Mandatory independent approval" for a "risk-limit
-- increase"; the payout workflow, what the payout operator sees: "limit/headroom"; capacity,
-- "Reserve transaction locks account limits and funding rows"; the production configuration,
-- "method/merchant/velocity/exposure caps".
--
-- Before this migration nothing bounded how many payouts below the book's review thresholds (0016)
-- went out on the merchant API's authority alone. Where a book's thresholds let small payouts to new
-- beneficiaries go out unchecked, a stolen API key paid the prefund out in such payouts, each to an
-- account of the thief's, and nobody else had to agree.
--
--   * The caps belong to the servicing book and are fixed when the book is created: payouts that
--     need no checker may take at most payout_velocity_amount in principal and payout_velocity_count
--     payouts within any payout_velocity_seconds. Unless provisioning names them both caps are 0 and
--     the window is 24 hours: every payout needs a checker until onboarding names the caps, as with
--     the review thresholds. The book's guard keeps them immutable and no command changes them;
--     raising one is a risk-limit increase, which needs an independent approval P0 does not offer.
--   * What counts: every payout of the book accepted within the window that needed no checker,
--     whatever became of it, except a cancelled one (cancelled before dispatch, or its hold
--     expired), which never went out. Executed, unknown and unexecuted payouts count alike: a
--     provider's report gives no headroom back. A payout that waits for or had a checker does not
--     count: a person approved it, not the API's authority.
--   * accept_payout reads what counts under the book lock, before the order exists. If the payout
--     would take the principal or the number of payouts past a cap, it needs a checker
--     (over_velocity): the review row, the alert (payout.review_required) and the result say so,
--     beside the other reasons. The flag says whether the payout would pass a cap, also when it
--     needs a checker for another reason.
--   * The book lock makes the payouts of a book wait for each other, so payouts accepted at the
--     same time cannot pass a cap together: each sees the ones accepted before it.
--   * payout_headroom (api) shows the book's thresholds and caps, what counts within the window now
--     and what is left.
--   * The review table refuses a review without a reason, whoever writes it; over_velocity is a
--     reason now.
--
-- What already held, unchanged: a payout under review goes out only with a checker's approval of its
-- digest, and a service login never approves one (0016); the api login reaches only its own tenant's
-- books, beneficiaries and orders (0003, 0007); provisioning alone creates books, one servicing book
-- per funding perimeter.
--
-- Not here: caps per method, per beneficiary or per merchant customer; "merchant customer
-- validation"; separate read, collection and payout scopes for API keys, key rotation and IP
-- constraints (the gateway's and the identity provider's); a command that raises a cap under an
-- independent approval; fees in the caps (a fee pays the provider, not the beneficiary). Books
-- created before this migration get the kernel's caps, 0 and 0; none exist outside tests.

-- ---------------------------------------------------------------------------------------------
-- The book's velocity caps
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.book
  ADD COLUMN payout_velocity_amount numeric(38,0) NOT NULL DEFAULT 0,
  ADD COLUMN payout_velocity_count integer NOT NULL DEFAULT 0,
  ADD COLUMN payout_velocity_seconds integer NOT NULL DEFAULT 86400,
  ADD CONSTRAINT book_payout_velocity
    CHECK (payout_velocity_amount >= 0 AND payout_velocity_count >= 0
           AND payout_velocity_seconds BETWEEN 1 AND 2592000);
COMMENT ON COLUMN vr.book.payout_velocity_amount IS
  'Payouts that need no checker take at most this much principal within the window. Fixed when the book is created.';
COMMENT ON COLUMN vr.book.payout_velocity_count IS
  'At most this many payouts within the window need no checker. Fixed when the book is created.';
COMMENT ON COLUMN vr.book.payout_velocity_seconds IS
  'The length of the window of the payout velocity caps, in seconds. Fixed when the book is created.';

-- ---------------------------------------------------------------------------------------------
-- A third reason for a review
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.payout_review
  ADD COLUMN over_velocity boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT payout_review_reason,
  ADD CONSTRAINT payout_review_reason CHECK (high_value OR new_beneficiary OR over_velocity);
COMMENT ON COLUMN vr.payout_review.over_velocity IS
  'Had the payout needed no checker, it would have taken the book past a payout velocity cap.';

-- A book's payouts in the order they were accepted.
CREATE INDEX payment_order_payout_window ON vr.payment_order (book_id, created_at) WHERE direction = 'PAYOUT';

-- What the book's payouts that needed no checker have taken from its velocity caps since p_since:
-- every such payout accepted after it, except a cancelled one, which never went out.
CREATE FUNCTION vr.payout_velocity_used(p_book uuid, p_since timestamptz, OUT used_amount numeric,
                                        OUT used_count integer)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(sum(o.amount), 0), count(*)::integer
    FROM vr.payment_order o
   WHERE o.book_id = p_book AND o.direction = 'PAYOUT' AND o.created_at > p_since
     AND o.state <> 'CANCELLED'
     AND NOT EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.order_id = o.order_id)
$$;

-- ---------------------------------------------------------------------------------------------
-- Provisioning names the caps when it creates a servicing book (the body as in 0016, plus the caps)
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text);

CREATE FUNCTION vr_api.prov_create_servicing_book(p_tenant_id uuid, p_recording_entity_id uuid, p_perimeter_id uuid,
                                                  p_destination_cooling_seconds integer DEFAULT 86400,
                                                  p_payout_review_from text DEFAULT '1',
                                                  p_new_beneficiary_review_from text DEFAULT '1',
                                                  p_payout_velocity_amount text DEFAULT '0',
                                                  p_payout_velocity_count integer DEFAULT 0,
                                                  p_payout_velocity_seconds integer DEFAULT 86400)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  t vr.tenant; f vr.funding_perimeter; v_id uuid;
BEGIN
  SELECT * INTO t FROM vr.tenant WHERE tenant_id = p_tenant_id;
  SELECT * INTO f FROM vr.funding_perimeter WHERE perimeter_id = p_perimeter_id AND tenant_id = p_tenant_id;
  IF t.tenant_id IS NULL OR f.perimeter_id IS NULL OR t.kind <> 'MERCHANT' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a servicing book needs a merchant tenant and its own funding perimeter';
  END IF;
  IF p_destination_cooling_seconds IS NULL OR p_destination_cooling_seconds NOT BETWEEN 1 AND 2592000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'the cooling period of a settlement destination change must be 1 second to 30 days';
  END IF;
  IF p_payout_review_from IS NULL OR p_payout_review_from !~ '^[1-9][0-9]{0,37}$'
     OR p_new_beneficiary_review_from IS NULL OR p_new_beneficiary_review_from !~ '^[1-9][0-9]{0,37}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'payout review thresholds must be positive amounts of integer minor units';
  END IF;
  IF p_new_beneficiary_review_from::numeric > p_payout_review_from::numeric THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a payout to a new beneficiary cannot need a checker only from a higher amount than every payout';
  END IF;
  IF p_payout_velocity_amount IS NULL OR p_payout_velocity_amount !~ '^(0|[1-9][0-9]{0,37})$'
     OR p_payout_velocity_count IS NULL OR p_payout_velocity_count < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'payout velocity caps must be an amount of integer minor units and a number of payouts, 0 or more';
  END IF;
  IF p_payout_velocity_seconds IS NULL OR p_payout_velocity_seconds NOT BETWEEN 1 AND 2592000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'the window of the payout velocity caps must be 1 second to 30 days';
  END IF;
  IF (vr.role_in_force(t.merchant_party_id, 'MERCHANT', f.asset_id, clock_timestamp())).party_role_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('the merchant holds no MERCHANT role in force for %s', f.asset_id);
  END IF;
  BEGIN
    INSERT INTO vr.book (tenant_id, book_class, recording_entity_id, merchant_party_id, perimeter_id, asset_id,
                         destination_cooling_seconds, payout_review_from, new_beneficiary_review_from,
                         payout_velocity_amount, payout_velocity_count, payout_velocity_seconds)
    VALUES (p_tenant_id, 'SERVICING', p_recording_entity_id, t.merchant_party_id, f.perimeter_id, f.asset_id,
            p_destination_cooling_seconds, p_payout_review_from::numeric, p_new_beneficiary_review_from::numeric,
            p_payout_velocity_amount::numeric, p_payout_velocity_count, p_payout_velocity_seconds)
    RETURNING book_id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this funding perimeter already has a servicing book';
    WHEN foreign_key_violation OR not_null_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown recording entity';
  END;
  PERFORM vr.open_accounts(p_tenant_id, v_id, 'SERVICING', t.merchant_party_id);
  RETURN v_id;
END $$;

-- ---------------------------------------------------------------------------------------------
-- T1 counts the payout against the caps (the body as in 0016, plus the caps)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr_api.accept_payout(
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
  v_used_amount numeric;
  v_used_count  integer;
  v_high   boolean;
  v_new    boolean;
  v_over   boolean;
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

  -- What the book's payouts that needed no checker have taken from its velocity caps within the
  -- window, before this one. The book lock above keeps the book's other payouts waiting until this
  -- one commits, and each statement here reads what committed before it.
  SELECT u.used_amount, u.used_count INTO v_used_amount, v_used_count
    FROM vr.payout_velocity_used(v_book.book_id,
                                 clock_timestamp() - make_interval(secs => v_book.payout_velocity_seconds)) u;

  v_result := vr.create_order(c.tenant_id, v_book, 'PAYOUT', p_merchant_ref, v_amount, v_fee, v_hash,
                              p_hold_seconds, v_ben, NULL::vr.collection, v_epoch);

  -- The book's policy decides whether a checker must approve this payout before dispatch.
  v_high := v_amount >= v_book.payout_review_from;
  v_new := v_amount >= v_book.new_beneficiary_review_from
           AND NOT vr.beneficiary_known(c.tenant_id, v_ben.method, v_ben.destination_digest);
  v_over := v_used_amount + v_amount > v_book.payout_velocity_amount
            OR v_used_count + 1 > v_book.payout_velocity_count;
  IF v_high OR v_new OR v_over THEN
    INSERT INTO vr.payout_review (instruction_id, tenant_id, book_id, order_id, method, beneficiary_digest,
                                  high_value, new_beneficiary, over_velocity, maker_login, maker_person_id)
    VALUES ((v_result->>'instruction_id')::uuid, c.tenant_id, v_book.book_id, (v_result->>'order_id')::uuid,
            v_ben.method, v_ben.destination_digest, v_high, v_new, v_over, session_user, c.person_id);
    v_review := jsonb_build_object('high_value', v_high, 'new_beneficiary', v_new, 'over_velocity', v_over);
    PERFORM vr.emit(c.tenant_id, 'payout.review_required', 'payment_order', (v_result->>'order_id')::uuid,
                    jsonb_build_object('order_id', v_result->'order_id', 'instruction_id', v_result->'instruction_id',
                                       'amount', v_amount::text) || v_review);
  END IF;
  v_result := v_result || jsonb_build_object('review', v_review);
  PERFORM vr.idem_store(c.tenant_id, 'accept_payout', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The limit and the headroom (purpose 'api')
-- ---------------------------------------------------------------------------------------------

-- What the payout operator sees before paying: the book's review thresholds and velocity caps, what
-- payouts that needed no checker have taken from the caps within the window now, and what is left.
CREATE FUNCTION vr_api.payout_headroom(p_book_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['api']);
  v_book vr.book; v_now timestamptz := clock_timestamp(); v_used_amount numeric; v_used_count integer;
BEGIN
  SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id;
  IF NOT FOUND OR v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a servicing book in the caller''s scope';
  END IF;
  SELECT u.used_amount, u.used_count INTO v_used_amount, v_used_count
    FROM vr.payout_velocity_used(v_book.book_id, v_now - make_interval(secs => v_book.payout_velocity_seconds)) u;
  RETURN jsonb_build_object(
    'book_id', v_book.book_id, 'as_of', v_now,
    'payout_review_from', v_book.payout_review_from::text,
    'new_beneficiary_review_from', v_book.new_beneficiary_review_from::text,
    'window_seconds', v_book.payout_velocity_seconds,
    'amount_cap', v_book.payout_velocity_amount::text, 'count_cap', v_book.payout_velocity_count,
    'used_amount', v_used_amount::text, 'used_count', v_used_count,
    'headroom_amount', greatest(v_book.payout_velocity_amount - v_used_amount, 0)::text,
    'headroom_count', greatest(v_book.payout_velocity_count - v_used_count, 0));
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to exactly
-- one purpose group. The replaced command keeps its grants. As in 0016, the merchant-facing group
-- reads the review without the logins and persons in it.
-- ---------------------------------------------------------------------------------------------

GRANT SELECT (over_velocity) ON vr.payout_review TO vr_rt_api;
REVOKE EXECUTE ON FUNCTION vr.payout_velocity_used(uuid, timestamptz),
                           vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text, text, integer, integer),
                           vr_api.payout_headroom(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text, text, integer, integer)
  TO vr_rt_provisioning;
GRANT EXECUTE ON FUNCTION vr_api.payout_headroom(uuid) TO vr_rt_api;
