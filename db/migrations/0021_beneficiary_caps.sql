-- 0021 — Payout caps per beneficiary. Payouts that need no checker take at most so much principal, and
-- so many payouts, to one beneficiary within the window of the book's velocity caps. Past either cap a
-- payout to that beneficiary waits for a checker, as one past the book's caps does (0017).
--
-- Source: the threat model, "Payout API key compromise; attacker submits valid-looking withdrawals",
-- its prevention, "velocity caps and merchant customer validation", and its verification, "stolen
-- narrow key cannot cross tenant or raise limit"; the approval envelope, "Ordinary small payouts can use
-- policy-approved merchant API authority within caps after onboarding", and its "Mandatory independent
-- approval" for a "risk-limit increase"; the production configuration, "method/merchant/velocity/exposure
-- caps". The foundation names velocity caps but no cap per beneficiary: a velocity cap along the
-- beneficiary is this kernel's choice.
--
-- Before this migration the book's caps (0017) bounded what payouts that need no checker take from the
-- whole book, not what they send to one beneficiary. A beneficiary that a checker approved once is known
-- (0016), and payouts to it below the review thresholds need no checker. Someone holding a stolen payout
-- key who controls one known beneficiary, a player's account taken over or one in collusion, could send
-- it the book's whole headroom, window after window, and nobody else had to agree.
--
--   * The caps belong to the servicing book: beneficiary_velocity_amount in principal and
--     beneficiary_velocity_count payouts to one beneficiary within the book's payout_velocity_seconds.
--     Unless provisioning names them both are 0: every payout needs a checker until onboarding names the
--     caps, as with the book's caps.
--   * They are payout limits (0018). A change names all seven: the two review thresholds, the book's two
--     caps and their window, and the two caps per beneficiary. Raising a cap per beneficiary is a raise:
--     operations proposes it and a different person in finance approves it. One operations person lowers
--     them at once. Whoever writes the book, they change only as its next recorded change.
--   * A beneficiary is its method and destination digest, whichever beneficiary version names them, as
--     for a known beneficiary (0016): a new version of the same destination does not start new caps.
--   * What counts, as for the book's caps: every payout of the book to that beneficiary accepted within
--     the window that needed no checker, whatever became of it, except a cancelled one (cancelled before
--     dispatch, or its hold expired), which never went out.
--   * accept_payout reads what counts under the book lock, which the book's other payouts wait for, so
--     payouts to one beneficiary accepted at the same time cannot pass its caps together. If the payout
--     would take its beneficiary past a cap it needs a checker (over_beneficiary_velocity): the review
--     row, the alert (payout.review_required) and the result say so, beside the other reasons. The flag
--     says whether the payout would pass a cap per beneficiary, also when it needs a checker for another
--     reason.
--   * payout_headroom (api) shows the caps per beneficiary and, given a beneficiary version, what counts
--     against them within the window now and what is left.
--   * The review table refuses a review without a reason, whoever writes it; over_beneficiary_velocity is
--     a reason now.
--   * A proposal of payout limits made before this migration names five limits, not the book's seven:
--     its approval is refused (VR412).
--
-- What already held, unchanged: a payout under review goes out only with a checker's approval of its
-- digest, and a service login never approves one (0016); the api login reaches only its own tenant's
-- books and beneficiaries (0003, 0007); a merchant login can neither propose, approve nor apply a change of
-- payout limits (0018).
--
-- Not here: caps per method or per merchant customer, and "merchant customer validation"; a window of
-- their own for the caps per beneficiary. The caps per beneficiary do not bound payouts spread over new
-- beneficiaries: each new destination needs a checker from the book's new-beneficiary threshold (0016),
-- and the book's caps bound the payouts together. The payloads of payout.review_required and
-- book.payout_limits_changed gain fields; a field added to a payload keeps the event's schema version, 1.
-- Books created before this migration get caps per beneficiary of 0 and 0; none exist outside tests.

-- ---------------------------------------------------------------------------------------------
-- The book's caps per beneficiary
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.book
  ADD COLUMN beneficiary_velocity_amount numeric(38,0) NOT NULL DEFAULT 0,
  ADD COLUMN beneficiary_velocity_count integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT book_beneficiary_velocity CHECK (beneficiary_velocity_amount >= 0 AND beneficiary_velocity_count >= 0);
COMMENT ON COLUMN vr.book.beneficiary_velocity_amount IS
  'Payouts that need no checker take at most this much principal to one beneficiary within the window of the book''s velocity caps. Set when the book is created; changes only as a recorded change of the book''s payout limits.';
COMMENT ON COLUMN vr.book.beneficiary_velocity_count IS
  'At most this many payouts to one beneficiary within the window need no checker. Set when the book is created; changes only as a recorded change of the book''s payout limits.';

-- ---------------------------------------------------------------------------------------------
-- A fourth reason for a review
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.payout_review
  ADD COLUMN over_beneficiary_velocity boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT payout_review_reason,
  ADD CONSTRAINT payout_review_reason CHECK (high_value OR new_beneficiary OR over_velocity OR over_beneficiary_velocity);
COMMENT ON COLUMN vr.payout_review.over_beneficiary_velocity IS
  'Had the payout needed no checker, it would have taken its beneficiary past a cap per beneficiary of the book.';

-- What the book's payouts that needed no checker have sent since p_since to the beneficiary that p_ben
-- names: every such payout to the same method and destination digest, whichever version named them,
-- except a cancelled one, which never went out.
CREATE FUNCTION vr.beneficiary_velocity_used(p_book uuid, p_ben vr.beneficiary_version, p_since timestamptz,
                                             OUT used_amount numeric, OUT used_count integer)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(sum(o.amount), 0), count(*)::integer
    FROM vr.payment_order o
    JOIN vr.beneficiary_version b ON b.tenant_id = o.tenant_id AND b.beneficiary_version_id = o.beneficiary_version_id
   WHERE o.book_id = p_book AND o.direction = 'PAYOUT' AND o.created_at > p_since
     AND o.state <> 'CANCELLED'
     AND b.method = p_ben.method AND b.destination_digest = p_ben.destination_digest
     AND NOT EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.order_id = o.order_id)
$$;

-- ---------------------------------------------------------------------------------------------
-- Seven payout limits (0018 had five)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr.payout_limits(b vr.book) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'payout_review_from', b.payout_review_from::text,
    'new_beneficiary_review_from', b.new_beneficiary_review_from::text,
    'payout_velocity_amount', b.payout_velocity_amount::text,
    'payout_velocity_count', b.payout_velocity_count,
    'payout_velocity_seconds', b.payout_velocity_seconds,
    'beneficiary_velocity_amount', b.beneficiary_velocity_amount::text,
    'beneficiary_velocity_count', b.beneficiary_velocity_count)
$$;

-- A higher cap per beneficiary lets more payouts to one beneficiary go out on the merchant API's
-- authority alone, as a higher cap of the book does.
CREATE OR REPLACE FUNCTION vr.payout_limits_raised(p_before jsonb, p_after jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN (p_after->>'payout_review_from')::numeric > (p_before->>'payout_review_from')::numeric
         THEN 'payout_review_from' END,
    CASE WHEN (p_after->>'new_beneficiary_review_from')::numeric > (p_before->>'new_beneficiary_review_from')::numeric
         THEN 'new_beneficiary_review_from' END,
    CASE WHEN (p_after->>'payout_velocity_amount')::numeric > (p_before->>'payout_velocity_amount')::numeric
         THEN 'payout_velocity_amount' END,
    CASE WHEN (p_after->>'payout_velocity_count')::integer > (p_before->>'payout_velocity_count')::integer
         THEN 'payout_velocity_count' END,
    CASE WHEN (p_after->>'payout_velocity_seconds')::integer < (p_before->>'payout_velocity_seconds')::integer
         THEN 'payout_velocity_seconds' END,
    CASE WHEN (p_after->>'beneficiary_velocity_amount')::numeric > (p_before->>'beneficiary_velocity_amount')::numeric
         THEN 'beneficiary_velocity_amount' END,
    CASE WHEN (p_after->>'beneficiary_velocity_count')::integer > (p_before->>'beneficiary_velocity_count')::integer
         THEN 'beneficiary_velocity_count' END], NULL)
$$;

DROP FUNCTION vr_api.propose_payout_limits(uuid, text, text, text, integer, integer, text, text, integer);
DROP FUNCTION vr_api.lower_payout_limits(uuid, text, text, text, integer, integer, text);
DROP FUNCTION vr.payout_limits_input(text, text, text, integer, integer);

-- New payout limits as a command names them. Provisioning checks a new book's limits the same way.
CREATE FUNCTION vr.payout_limits_input(p_payout_review_from text, p_new_beneficiary_review_from text,
                                       p_payout_velocity_amount text, p_payout_velocity_count integer,
                                       p_payout_velocity_seconds integer, p_beneficiary_velocity_amount text,
                                       p_beneficiary_velocity_count integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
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
  IF p_beneficiary_velocity_amount IS NULL OR p_beneficiary_velocity_amount !~ '^(0|[1-9][0-9]{0,37})$'
     OR p_beneficiary_velocity_count IS NULL OR p_beneficiary_velocity_count < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'payout caps per beneficiary must be an amount of integer minor units and a number of payouts, 0 or more';
  END IF;
  RETURN jsonb_build_object(
    'payout_review_from', p_payout_review_from, 'new_beneficiary_review_from', p_new_beneficiary_review_from,
    'payout_velocity_amount', p_payout_velocity_amount, 'payout_velocity_count', p_payout_velocity_count,
    'payout_velocity_seconds', p_payout_velocity_seconds,
    'beneficiary_velocity_amount', p_beneficiary_velocity_amount,
    'beneficiary_velocity_count', p_beneficiary_velocity_count);
END $$;

-- The book's guard lets the caps per beneficiary change too; the trigger of 0018 holds them, with the
-- other limits, to the book's next recorded change.
DROP TRIGGER guard ON vr.book;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.book FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('book_restriction:restriction_state', 'restriction_reason', 'updated_at',
                                   'payout_review_from', 'new_beneficiary_review_from', 'payout_velocity_amount',
                                   'payout_velocity_count', 'payout_velocity_seconds', 'beneficiary_velocity_amount',
                                   'beneficiary_velocity_count', 'payout_limits_version');

-- Record the next change of a book's payout limits and apply it (as in 0018, with seven limits).
CREATE OR REPLACE FUNCTION vr.change_payout_limits(b vr.book, p_after jsonb, p_reason text, p_proposal_id uuid,
                                                   p_maker_person_id uuid, c vr.login_binding) RETURNS vr.payout_limit_change
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.payout_limit_change; v_constraint text;
BEGIN
  BEGIN
    INSERT INTO vr.payout_limit_change (tenant_id, book_id, limits_version, limits_before, limits_after, reason,
                                        proposal_id, maker_person_id, actor_login, actor_person_id)
    VALUES (b.tenant_id, b.book_id, b.payout_limits_version + 1, vr.payout_limits(b), p_after, p_reason,
            p_proposal_id, p_maker_person_id, session_user, c.person_id)
    RETURNING * INTO x;
  EXCEPTION WHEN check_violation THEN
    -- The table's own constraints, reported as the refusals they back.
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'payout_limit_change_independent' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
    ELSIF v_constraint = 'payout_limit_change_raise_approved' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
        'this change raises %s; a raise needs a second person (propose_payout_limits)',
        array_to_string(vr.payout_limits_raised(vr.payout_limits(b), p_after), ', '));
    END IF;
    RAISE;
  END;
  UPDATE vr.book SET payout_review_from = (p_after->>'payout_review_from')::numeric,
         new_beneficiary_review_from = (p_after->>'new_beneficiary_review_from')::numeric,
         payout_velocity_amount = (p_after->>'payout_velocity_amount')::numeric,
         payout_velocity_count = (p_after->>'payout_velocity_count')::integer,
         payout_velocity_seconds = (p_after->>'payout_velocity_seconds')::integer,
         beneficiary_velocity_amount = (p_after->>'beneficiary_velocity_amount')::numeric,
         beneficiary_velocity_count = (p_after->>'beneficiary_velocity_count')::integer,
         payout_limits_version = x.limits_version, updated_at = now()
   WHERE book_id = b.book_id;
  PERFORM vr.emit(b.tenant_id, 'book.payout_limits_changed', 'book', b.book_id,
                  jsonb_build_object('book_id', b.book_id, 'change_id', x.change_id, 'limits_version', x.limits_version,
                                     'limits_before', x.limits_before, 'limits_after', x.limits_after,
                                     'raised', to_jsonb(x.raised), 'proposal_id', x.proposal_id));
  RETURN x;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Raising and lowering name seven limits (the bodies as in 0018)
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.propose_payout_limits(p_book_id uuid, p_payout_review_from text,
                                             p_new_beneficiary_review_from text, p_payout_velocity_amount text,
                                             p_payout_velocity_count integer, p_payout_velocity_seconds integer,
                                             p_beneficiary_velocity_amount text, p_beneficiary_velocity_count integer,
                                             p_reason text, p_evidence_ref text, p_ttl_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_after jsonb := vr.payout_limits_input(p_payout_review_from, p_new_beneficiary_review_from,
                                          p_payout_velocity_amount, p_payout_velocity_count, p_payout_velocity_seconds,
                                          p_beneficiary_velocity_amount, p_beneficiary_velocity_count);
  v_tenant vr.tenant; v_book vr.book; v_raised text[]; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  IF v_after = vr.payout_limits(v_book) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book''s payout limits are already these';
  END IF;
  v_raised := vr.payout_limits_raised(vr.payout_limits(v_book), v_after);
  IF cardinality(v_raised) > 0 THEN
    PERFORM vr.require_execution_open(v_tenant, v_book);
  END IF;
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_book.book_id;
  p.action := 'PAYOUT_LIMITS';
  p.asset_id := v_book.asset_id;
  p.limits_version := v_book.payout_limits_version;
  p.limits_before := vr.payout_limits(v_book);
  p.limits_after := v_after;
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.limits_approval_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a change of payout limits needs a reason of 3-500 characters and an evidence reference of 3-300 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id,
                                     'limits_version', p.limits_version, 'raised', to_jsonb(v_raised)));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'limits_version', p.limits_version,
                            'limits_before', p.limits_before, 'limits_after', p.limits_after,
                            'raised', to_jsonb(v_raised));
END $$;

-- Checker: as in 0018, and a proposal that does not name every limit the book has, one made before this
-- migration, is refused.
CREATE OR REPLACE FUNCTION vr_api.approve_payout_limits(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_tenant vr.tenant; v_book vr.book; x vr.payout_limit_change;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'PAYOUT_LIMITS' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a change of payout limits', p.action);
  END IF;
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, p.book_id);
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
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.limits_approval_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  IF v_book.payout_limits_version <> p.limits_version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book''s payout limits changed after the proposal; propose again';
  END IF;
  IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p.limits_after) k)
     IS DISTINCT FROM (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(vr.payout_limits(v_book)) k) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the proposal does not name every payout limit the book has; propose again';
  END IF;
  IF cardinality(vr.payout_limits_raised(p.limits_before, p.limits_after)) > 0 THEN
    PERFORM vr.require_execution_open(v_tenant, v_book);
  END IF;

  x := vr.change_payout_limits(v_book, p.limits_after, p.reason, p.proposal_id, p.maker_person_id, c);
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_limit_change_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, x.change_id);
  RETURN jsonb_build_object('book_id', x.book_id, 'change_id', x.change_id, 'limits_version', x.limits_version,
                            'limits', x.limits_after, 'raised', to_jsonb(x.raised));
END $$;

CREATE FUNCTION vr_api.lower_payout_limits(p_book_id uuid, p_payout_review_from text,
                                           p_new_beneficiary_review_from text, p_payout_velocity_amount text,
                                           p_payout_velocity_count integer, p_payout_velocity_seconds integer,
                                           p_beneficiary_velocity_amount text, p_beneficiary_velocity_count integer,
                                           p_reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_after jsonb := vr.payout_limits_input(p_payout_review_from, p_new_beneficiary_review_from,
                                          p_payout_velocity_amount, p_payout_velocity_count, p_payout_velocity_seconds,
                                          p_beneficiary_velocity_amount, p_beneficiary_velocity_count);
  v_book vr.book; v_raised text[]; x vr.payout_limit_change;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a change of payout limits needs a reason of 3-500 characters';
  END IF;
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  IF v_after = vr.payout_limits(v_book) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book''s payout limits are already these';
  END IF;
  v_raised := vr.payout_limits_raised(vr.payout_limits(v_book), v_after);
  IF cardinality(v_raised) > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'this change raises %s; a raise needs a second person (propose_payout_limits)', array_to_string(v_raised, ', '));
  END IF;
  x := vr.change_payout_limits(v_book, v_after, p_reason, NULL, NULL, c);
  RETURN jsonb_build_object('book_id', x.book_id, 'change_id', x.change_id, 'limits_version', x.limits_version,
                            'limits', x.limits_after, 'raised', to_jsonb(x.raised));
END $$;

-- ---------------------------------------------------------------------------------------------
-- Provisioning names the caps per beneficiary when it creates a servicing book (the body as in 0017,
-- with the limits checked as a change of them is)
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text, text, integer, integer);

CREATE FUNCTION vr_api.prov_create_servicing_book(p_tenant_id uuid, p_recording_entity_id uuid, p_perimeter_id uuid,
                                                  p_destination_cooling_seconds integer DEFAULT 86400,
                                                  p_payout_review_from text DEFAULT '1',
                                                  p_new_beneficiary_review_from text DEFAULT '1',
                                                  p_payout_velocity_amount text DEFAULT '0',
                                                  p_payout_velocity_count integer DEFAULT 0,
                                                  p_payout_velocity_seconds integer DEFAULT 86400,
                                                  p_beneficiary_velocity_amount text DEFAULT '0',
                                                  p_beneficiary_velocity_count integer DEFAULT 0)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  t vr.tenant; f vr.funding_perimeter; v_limits jsonb; v_id uuid;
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
  v_limits := vr.payout_limits_input(p_payout_review_from, p_new_beneficiary_review_from, p_payout_velocity_amount,
                                     p_payout_velocity_count, p_payout_velocity_seconds, p_beneficiary_velocity_amount,
                                     p_beneficiary_velocity_count);
  IF (vr.role_in_force(t.merchant_party_id, 'MERCHANT', f.asset_id, clock_timestamp())).party_role_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('the merchant holds no MERCHANT role in force for %s', f.asset_id);
  END IF;
  BEGIN
    INSERT INTO vr.book (tenant_id, book_class, recording_entity_id, merchant_party_id, perimeter_id, asset_id,
                         destination_cooling_seconds, payout_review_from, new_beneficiary_review_from,
                         payout_velocity_amount, payout_velocity_count, payout_velocity_seconds,
                         beneficiary_velocity_amount, beneficiary_velocity_count)
    VALUES (p_tenant_id, 'SERVICING', p_recording_entity_id, t.merchant_party_id, f.perimeter_id, f.asset_id,
            p_destination_cooling_seconds, (v_limits->>'payout_review_from')::numeric,
            (v_limits->>'new_beneficiary_review_from')::numeric, (v_limits->>'payout_velocity_amount')::numeric,
            (v_limits->>'payout_velocity_count')::integer, (v_limits->>'payout_velocity_seconds')::integer,
            (v_limits->>'beneficiary_velocity_amount')::numeric, (v_limits->>'beneficiary_velocity_count')::integer)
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
-- T1 counts the payout against its beneficiary's caps (the body as in 0017, plus those caps)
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
  v_since  timestamptz;
  v_used_amount numeric;
  v_used_count  integer;
  v_ben_used_amount numeric;
  v_ben_used_count  integer;
  v_high   boolean;
  v_new    boolean;
  v_over   boolean;
  v_over_beneficiary boolean;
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
  -- window, before this one, and what they sent to this payout's beneficiary. The book lock above keeps
  -- the book's other payouts waiting until this one commits, and each statement here reads what
  -- committed before it.
  v_since := clock_timestamp() - make_interval(secs => v_book.payout_velocity_seconds);
  SELECT u.used_amount, u.used_count INTO v_used_amount, v_used_count
    FROM vr.payout_velocity_used(v_book.book_id, v_since) u;
  SELECT u.used_amount, u.used_count INTO v_ben_used_amount, v_ben_used_count
    FROM vr.beneficiary_velocity_used(v_book.book_id, v_ben, v_since) u;

  v_result := vr.create_order(c.tenant_id, v_book, 'PAYOUT', p_merchant_ref, v_amount, v_fee, v_hash,
                              p_hold_seconds, v_ben, NULL::vr.collection, v_epoch);

  -- The book's policy decides whether a checker must approve this payout before dispatch.
  v_high := v_amount >= v_book.payout_review_from;
  v_new := v_amount >= v_book.new_beneficiary_review_from
           AND NOT vr.beneficiary_known(c.tenant_id, v_ben.method, v_ben.destination_digest);
  v_over := v_used_amount + v_amount > v_book.payout_velocity_amount
            OR v_used_count + 1 > v_book.payout_velocity_count;
  v_over_beneficiary := v_ben_used_amount + v_amount > v_book.beneficiary_velocity_amount
                        OR v_ben_used_count + 1 > v_book.beneficiary_velocity_count;
  IF v_high OR v_new OR v_over OR v_over_beneficiary THEN
    INSERT INTO vr.payout_review (instruction_id, tenant_id, book_id, order_id, method, beneficiary_digest,
                                  high_value, new_beneficiary, over_velocity, over_beneficiary_velocity,
                                  maker_login, maker_person_id)
    VALUES ((v_result->>'instruction_id')::uuid, c.tenant_id, v_book.book_id, (v_result->>'order_id')::uuid,
            v_ben.method, v_ben.destination_digest, v_high, v_new, v_over, v_over_beneficiary, session_user,
            c.person_id);
    v_review := jsonb_build_object('high_value', v_high, 'new_beneficiary', v_new, 'over_velocity', v_over,
                                   'over_beneficiary_velocity', v_over_beneficiary);
    PERFORM vr.emit(c.tenant_id, 'payout.review_required', 'payment_order', (v_result->>'order_id')::uuid,
                    jsonb_build_object('order_id', v_result->'order_id', 'instruction_id', v_result->'instruction_id',
                                       'amount', v_amount::text) || v_review);
  END IF;
  v_result := v_result || jsonb_build_object('review', v_review);
  PERFORM vr.idem_store(c.tenant_id, 'accept_payout', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The limits and the headroom, per book and per beneficiary (purpose 'api')
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr_api.payout_headroom(uuid);

-- What the payout operator sees before paying: the book's review thresholds and caps, what payouts that
-- needed no checker have taken from the book's caps within the window now and what is left, and, given a
-- beneficiary version, the same for that beneficiary's caps.
CREATE FUNCTION vr_api.payout_headroom(p_book_id uuid, p_beneficiary_version_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['api']);
  v_book vr.book; v_ben vr.beneficiary_version; v_now timestamptz := clock_timestamp(); v_since timestamptz;
  v_used_amount numeric; v_used_count integer; v_result jsonb;
BEGIN
  SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id;
  IF NOT FOUND OR v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a servicing book in the caller''s scope';
  END IF;
  v_since := v_now - make_interval(secs => v_book.payout_velocity_seconds);
  SELECT u.used_amount, u.used_count INTO v_used_amount, v_used_count FROM vr.payout_velocity_used(v_book.book_id, v_since) u;
  v_result := jsonb_build_object(
    'book_id', v_book.book_id, 'as_of', v_now,
    'payout_review_from', v_book.payout_review_from::text,
    'new_beneficiary_review_from', v_book.new_beneficiary_review_from::text,
    'window_seconds', v_book.payout_velocity_seconds,
    'amount_cap', v_book.payout_velocity_amount::text, 'count_cap', v_book.payout_velocity_count,
    'used_amount', v_used_amount::text, 'used_count', v_used_count,
    'headroom_amount', greatest(v_book.payout_velocity_amount - v_used_amount, 0)::text,
    'headroom_count', greatest(v_book.payout_velocity_count - v_used_count, 0),
    'beneficiary_amount_cap', v_book.beneficiary_velocity_amount::text,
    'beneficiary_count_cap', v_book.beneficiary_velocity_count);
  IF p_beneficiary_version_id IS NOT NULL THEN
    SELECT * INTO v_ben FROM vr.beneficiary_version b
     WHERE b.tenant_id = c.tenant_id AND b.beneficiary_version_id = p_beneficiary_version_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'beneficiary version is not in the caller''s scope';
    END IF;
    SELECT u.used_amount, u.used_count INTO v_used_amount, v_used_count
      FROM vr.beneficiary_velocity_used(v_book.book_id, v_ben, v_since) u;
    v_result := v_result || jsonb_build_object('beneficiary', jsonb_build_object(
      'beneficiary_version_id', v_ben.beneficiary_version_id, 'method', v_ben.method,
      'used_amount', v_used_amount::text, 'used_count', v_used_count,
      'headroom_amount', greatest(v_book.beneficiary_velocity_amount - v_used_amount, 0)::text,
      'headroom_count', greatest(v_book.beneficiary_velocity_count - v_used_count, 0)));
  END IF;
  RETURN v_result;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to exactly
-- one purpose group. The replaced commands keep their grants. As in 0012 and 0020, the merchant-facing
-- and service groups read the review column by column, and the new column names no one.
-- ---------------------------------------------------------------------------------------------

GRANT SELECT (over_beneficiary_velocity) ON vr.payout_review TO vr_rt_api, vr_rt_gateway, vr_rt_evidence,
                                                                  vr_rt_reconciliation;
REVOKE EXECUTE ON FUNCTION vr.beneficiary_velocity_used(uuid, vr.beneficiary_version, timestamptz),
                           vr.payout_limits_input(text, text, text, integer, integer, text, integer),
                           vr_api.propose_payout_limits(uuid, text, text, text, integer, integer, text, integer, text,
                                                        text, integer),
                           vr_api.lower_payout_limits(uuid, text, text, text, integer, integer, text, integer, text),
                           vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text, text, integer,
                                                             integer, text, integer),
                           vr_api.payout_headroom(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.propose_payout_limits(uuid, text, text, text, integer, integer, text, integer, text,
                                                       text, integer),
                          vr_api.lower_payout_limits(uuid, text, text, text, integer, integer, text, integer, text)
  TO vr_rt_operations;
GRANT EXECUTE ON FUNCTION vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text, text, integer,
                                                            integer, text, integer)
  TO vr_rt_provisioning;
GRANT EXECUTE ON FUNCTION vr_api.payout_headroom(uuid, uuid) TO vr_rt_api;
