-- 0016 — Payout review. A payout of a high value, or to a beneficiary no checker has approved, goes
-- out only after a person other than the one who accepted it approves its exact instruction digest.
--
-- Source: the payout workflow, "high-value/new beneficiary per policy requires checker and challenge
-- tied to digest"; the roles, "merchant payout maker, merchant payout checker", "cannot approve their
-- own high-impact proposal", "two logins belonging to the same person do not constitute independent
-- approval", "Service principals are distinct from human sessions" and "Authorization rechecks
-- current restrictions at consumption, not only when a proposal was created"; the approval envelope,
-- "Ordinary small payouts can use policy-approved merchant API authority within caps after
-- onboarding"; the threat model, "Merchant account takeover; stolen session changes payout
-- recipient" and "Payout API key compromise; attacker submits valid-looking withdrawals".
--
-- Before this migration a merchant API login paid any amount to a beneficiary it had registered a
-- moment before, and the gateway dispatched it. A stolen API key or session paid the prefund out to
-- the thief's account, and nobody else had to agree.
--
--   * The review policy belongs to the servicing book and is fixed when the book is created: a payout
--     of at least payout_review_from needs a checker, whoever it pays, and a payout of at least
--     new_beneficiary_review_from needs one if it pays a new beneficiary (1 <= the second <= the
--     first). Unless provisioning names them both are 1: every payout needs a checker until
--     onboarding names the caps. The book's guard keeps them immutable.
--   * A beneficiary is new to a tenant until a checker has approved a payout of that tenant to it: to
--     the same method and destination digest, whichever beneficiary version names them. Payouts that
--     needed no checker never make it known, however many of them executed, so small payouts cannot
--     prepare a destination for larger ones; a review that nobody approved does not either.
--   * accept_payout decides, with the order and under the book lock, whether the payout needs a
--     checker and why (high value, new beneficiary or both). It records that in vr.payout_review with
--     the login and the person that accepted it (the maker; a service login has no person), announces
--     it (payout.review_required) and says so in its result.
--   * approve_payout: a merchant login bound to a person, a human session and never a service login,
--     approves the instruction digest it names: it must be the payout's own, the payout must still
--     be prepared, its hold must still run, and the tenant, the perimeter and the authority epoch must
--     allow new work. The checker is a person other than the maker, whichever logins either uses. The
--     approval is written once into the review row and never changes; table constraints refuse a
--     self-approval, or one without a person, whoever writes it, and the command reports them as the
--     refusals they back.
--   * commit_dispatch refuses (VR412) a payout under review unless the approved digest is the
--     instruction's, and rechecks at that moment, as before, the tenant, the perimeter, the epoch, the
--     hold and the payload. The approval belongs to one instruction, which is dispatched at most once
--     (one instruction per order in P0), so the dispatch consumes it.
--
-- What already held, unchanged: the payload and its digest are fixed at acceptance (0003); a cancelled
-- or expired payout is never dispatched; refunds return only to the original payer.
--
-- Not here: the challenge that shows the checker the amount and the beneficiary (the threat model's
-- "step-up bound to action") is the identity provider's, which binds it to the digest the checker
-- approves here; velocity caps over many payouts below the thresholds; delivering the alerts (nothing
-- delivers outbox events in P0). Payouts accepted before this migration carry no review; none exist
-- outside tests.

-- ---------------------------------------------------------------------------------------------
-- The book's review policy
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.book
  ADD COLUMN payout_review_from numeric(38,0) NOT NULL DEFAULT 1,
  ADD COLUMN new_beneficiary_review_from numeric(38,0) NOT NULL DEFAULT 1,
  ADD CONSTRAINT book_payout_review
    CHECK (new_beneficiary_review_from >= 1 AND new_beneficiary_review_from <= payout_review_from);
COMMENT ON COLUMN vr.book.payout_review_from IS
  'A payout of at least this amount needs a checker, whoever it pays. Fixed when the book is created.';
COMMENT ON COLUMN vr.book.new_beneficiary_review_from IS
  'A payout of at least this amount to a beneficiary no checker has approved needs a checker. Fixed when the book is created.';

-- ---------------------------------------------------------------------------------------------
-- The review of a payout and its approval
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.payout_review (
  instruction_id     uuid PRIMARY KEY REFERENCES vr.execution_instruction,
  tenant_id          uuid NOT NULL,
  book_id            uuid NOT NULL,
  order_id           uuid NOT NULL UNIQUE,
  method             text NOT NULL,
  beneficiary_digest text NOT NULL CHECK (beneficiary_digest ~ '^[0-9a-f]{64}$'),
  high_value         boolean NOT NULL,
  new_beneficiary    boolean NOT NULL,
  maker_login        name NOT NULL,
  maker_person_id    uuid REFERENCES vr.person,
  created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  approved_digest    text,
  checker_login      name,
  checker_person_id  uuid REFERENCES vr.person,
  approved_at        timestamptz,
  FOREIGN KEY (tenant_id, book_id, order_id) REFERENCES vr.payment_order (tenant_id, book_id, order_id),
  CONSTRAINT payout_review_reason CHECK (high_value OR new_beneficiary),
  CONSTRAINT payout_review_approval
    CHECK (num_nonnulls(approved_digest, checker_login, checker_person_id, approved_at) IN (0, 4)),
  CONSTRAINT payout_review_independent CHECK (checker_person_id <> maker_person_id)
);
CREATE INDEX payout_review_known ON vr.payout_review (tenant_id, method, beneficiary_digest)
  WHERE approved_at IS NOT NULL;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.payout_review FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('once:approved_digest', 'once:checker_login', 'once:checker_person_id', 'once:approved_at');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.payout_review FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

ALTER TABLE vr.payout_review ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.payout_review FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));

-- Whether a checker has approved a payout of the tenant to this method and destination digest.
CREATE FUNCTION vr.beneficiary_known(p_tenant uuid, p_method text, p_digest text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM vr.payout_review r
                  WHERE r.tenant_id = p_tenant AND r.method = p_method AND r.beneficiary_digest = p_digest
                    AND r.approved_at IS NOT NULL)
$$;

-- ---------------------------------------------------------------------------------------------
-- Provisioning names the review policy when it creates a servicing book (the body as in 0015, plus
-- the policy)
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer);

CREATE FUNCTION vr_api.prov_create_servicing_book(p_tenant_id uuid, p_recording_entity_id uuid, p_perimeter_id uuid,
                                                  p_destination_cooling_seconds integer DEFAULT 86400,
                                                  p_payout_review_from text DEFAULT '1',
                                                  p_new_beneficiary_review_from text DEFAULT '1')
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
  IF (vr.role_in_force(t.merchant_party_id, 'MERCHANT', f.asset_id, clock_timestamp())).party_role_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('the merchant holds no MERCHANT role in force for %s', f.asset_id);
  END IF;
  BEGIN
    INSERT INTO vr.book (tenant_id, book_class, recording_entity_id, merchant_party_id, perimeter_id, asset_id,
                         destination_cooling_seconds, payout_review_from, new_beneficiary_review_from)
    VALUES (p_tenant_id, 'SERVICING', p_recording_entity_id, t.merchant_party_id, f.perimeter_id, f.asset_id,
            p_destination_cooling_seconds, p_payout_review_from::numeric, p_new_beneficiary_review_from::numeric)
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
-- T1 decides the review with the order (the body as in 0003, plus the review)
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
  v_high   boolean;
  v_new    boolean;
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

  v_result := vr.create_order(c.tenant_id, v_book, 'PAYOUT', p_merchant_ref, v_amount, v_fee, v_hash,
                              p_hold_seconds, v_ben, NULL::vr.collection, v_epoch);

  -- The book's policy decides whether a checker must approve this payout before dispatch.
  v_high := v_amount >= v_book.payout_review_from;
  v_new := v_amount >= v_book.new_beneficiary_review_from
           AND NOT vr.beneficiary_known(c.tenant_id, v_ben.method, v_ben.destination_digest);
  IF v_high OR v_new THEN
    INSERT INTO vr.payout_review (instruction_id, tenant_id, book_id, order_id, method, beneficiary_digest,
                                  high_value, new_beneficiary, maker_login, maker_person_id)
    VALUES ((v_result->>'instruction_id')::uuid, c.tenant_id, v_book.book_id, (v_result->>'order_id')::uuid,
            v_ben.method, v_ben.destination_digest, v_high, v_new, session_user, c.person_id);
    v_review := jsonb_build_object('high_value', v_high, 'new_beneficiary', v_new);
    PERFORM vr.emit(c.tenant_id, 'payout.review_required', 'payment_order', (v_result->>'order_id')::uuid,
                    jsonb_build_object('order_id', v_result->'order_id', 'instruction_id', v_result->'instruction_id',
                                       'amount', v_amount::text) || v_review);
  END IF;
  v_result := v_result || jsonb_build_object('review', v_review);
  PERFORM vr.idem_store(c.tenant_id, 'accept_payout', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The checker (purpose 'api', bound to a person)
-- ---------------------------------------------------------------------------------------------

-- A person other than the maker approves the exact instruction digest of a payout under review,
-- while it can still be dispatched. A repeat returns the approval already given.
CREATE FUNCTION vr_api.approve_payout(p_instruction_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['api']);
  v_epoch bigint; v_tenant vr.tenant; v_book vr.book; v_res vr.reservation; v_ins vr.execution_instruction;
  r vr.payout_review; v_constraint text;
BEGIN
  IF c.person_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR401',
      MESSAGE = 'a payout checker is a person; a service login may not approve a payout';
  END IF;
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO r FROM vr.payout_review WHERE instruction_id = p_instruction_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'this payout needs no checker';
  END IF;
  IF r.approved_at IS NOT NULL THEN
    RETURN jsonb_build_object('instruction_id', r.instruction_id, 'order_id', r.order_id,
                              'approved_digest', r.approved_digest, 'approved_at', r.approved_at, 'replayed', true);
  END IF;
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;

  IF v_ins.state <> 'PREPARED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('only a prepared payout can be approved, not %s', v_ins.state);
  END IF;
  IF c.person_id = r.maker_person_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
  END IF;
  IF now() >= v_res.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR410', MESSAGE = 'the payout''s pre-dispatch hold has expired; it can no longer be approved';
  END IF;
  IF p_payload_digest IS DISTINCT FROM v_ins.payload_digest OR vr.digest(v_ins.payload) <> v_ins.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the instruction';
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  IF v_ins.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('instruction was prepared under authority epoch %s; current epoch is %s', v_ins.authorization_epoch, v_epoch);
  END IF;

  BEGIN
    UPDATE vr.payout_review SET approved_digest = p_payload_digest, checker_login = session_user,
           checker_person_id = c.person_id, approved_at = clock_timestamp()
     WHERE instruction_id = p_instruction_id
    RETURNING * INTO r;
  EXCEPTION WHEN check_violation THEN
    -- The table's own constraints, reported as the refusals they back.
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'payout_review_independent' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
    ELSIF v_constraint = 'payout_review_approval' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR401',
        MESSAGE = 'a payout checker is a person; a service login may not approve a payout';
    END IF;
    RAISE;
  END;
  PERFORM vr.emit(c.tenant_id, 'payout.approved', 'payment_order', r.order_id,
                  jsonb_build_object('order_id', r.order_id, 'instruction_id', r.instruction_id));
  RETURN jsonb_build_object('instruction_id', r.instruction_id, 'order_id', r.order_id,
                            'approved_digest', r.approved_digest, 'approved_at', r.approved_at, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- T2 dispatches a payout under review only with its approval (the body as in 0003, plus the check)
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
      MESSAGE = format('instruction was prepared under authority epoch %s; current epoch is %s', v_ins.authorization_epoch, v_epoch);
  END IF;
  IF now() >= v_res.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'pre-dispatch hold has expired; it must be released, not dispatched';
  END IF;
  IF vr.digest(v_ins.payload) <> v_ins.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'instruction payload digest mismatch';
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

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to exactly
-- one purpose group. The replaced commands keep their grants. As in 0012, the merchant-facing group
-- reads the review without the logins and persons in it; every other runtime group reads it whole.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.payout_review FROM PUBLIC;
GRANT SELECT ON vr.payout_review TO vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations, vr_rt_finance;
GRANT SELECT (instruction_id, tenant_id, book_id, order_id, method, beneficiary_digest, high_value, new_beneficiary,
              created_at, approved_digest, approved_at) ON vr.payout_review TO vr_rt_api;
REVOKE EXECUTE ON FUNCTION vr.beneficiary_known(uuid, text, text),
                           vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text),
                           vr_api.approve_payout(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text) TO vr_rt_provisioning;
GRANT EXECUTE ON FUNCTION vr_api.approve_payout(uuid, text) TO vr_rt_api;
