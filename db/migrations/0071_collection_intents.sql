-- 0071 — A merchant asks a player for a payment
--
-- Source: the flows of the system architecture, pay-in: "Merchant creates intent; player authorizes at MNO; processor credits merchant's
-- position", "No payout capacity from intent or acceptance", "Expired screen is not proof money did not arrive; late payment allocated or held
-- in suspense"; the workflows, collection: "Permitted method, amount, expiry, provider-hosted authorization", "Expiry screen does not say
-- 'money cannot arrive'"; §9: "create/get collection, payout and refund", "asynchronous acceptance"; the controls: "An accepted collection
-- intent supplies no funds and no refund right".
--
-- The kernel heard of a player's payment only when its credit was there. A merchant could not ask for one, and nobody could say what a credit
-- was for, or that a player had been asked and has not paid.
--
--   * accept_collection (an API key with the collection scope) records whom the merchant asks, for how much and until when. No money moves and
--     nothing can be spent or given back for it: no journal, no entitlement. cancel_collection takes it back while nobody was asked.
--   * dispatch_collection (gateway) hands the request out, under a key that the gateway writes down before, as for a payout (0048): an answer
--     that was lost is given again under the same key, and another send needs a processor that takes the same request once. Nobody is asked
--     after its time, by a paused merchant, for a frozen account or under an older epoch. record_collection_outcome says what was heard.
--     expire_collection ends a request whose time was over before anybody was asked, as expire_hold ends a payment.
--   * The credit names the request, as an execution names its payment. recognize_collection records the credit as before, whatever it names,
--     and writes down which request it answers. Money that names none, or one that these books do not know, is there all the same.
--   * That no money will come only the processor can say (NO_EXECUTION). Time alone ends nothing: a request that was sent can still be paid.
--   * collection_intent_status says what became of it: what was asked and what came, what differs, whether money can still arrive, and who
--     does what next.
--
-- Not here: what the worker does with it, requests in the lists, the figures and the queue of work, and a request that a restore lost: a credit
-- that names it is recorded without it.

INSERT INTO vr.state_transition VALUES
  ('collection_intent', 'ACCEPTED', 'CANCELLED'),
  ('collection_intent', 'ACCEPTED', 'NOT_ASKED'),
  ('collection_intent', 'ACCEPTED', 'DISPATCH_COMMITTED'),
  ('collection_intent', 'DISPATCH_COMMITTED', 'ACKNOWLEDGED'),
  ('collection_intent', 'DISPATCH_COMMITTED', 'UNKNOWN'),
  ('collection_intent', 'ACKNOWLEDGED', 'UNKNOWN'),
  ('collection_intent', 'UNKNOWN', 'ACKNOWLEDGED'),
  -- The gateway's notes know of a send that these books do not.
  ('collection_intent', 'ACCEPTED', 'UNKNOWN'),
  -- The processor decides, also about a request that restored books believe was never sent.
  ('collection_intent', 'ACCEPTED', 'NOT_PAID'),
  ('collection_intent', 'DISPATCH_COMMITTED', 'NOT_PAID'),
  ('collection_intent', 'ACKNOWLEDGED', 'NOT_PAID'),
  ('collection_intent', 'UNKNOWN', 'NOT_PAID'),
  ('collection_intent', 'ACCEPTED', 'PAID'),
  ('collection_intent', 'CANCELLED', 'PAID'),
  ('collection_intent', 'NOT_ASKED', 'PAID'),
  ('collection_intent', 'DISPATCH_COMMITTED', 'PAID'),
  ('collection_intent', 'ACKNOWLEDGED', 'PAID'),
  ('collection_intent', 'UNKNOWN', 'PAID'),
  ('collection_intent', 'NOT_PAID', 'PAID');

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('collection_intent.accepted', 'collection_intent', 1),
  ('collection_intent.cancelled', 'collection_intent', 1),
  ('collection_intent.not_asked', 'collection_intent', 1),
  ('collection_intent.dispatch_committed', 'collection_intent', 1),
  ('collection_intent.acknowledged', 'collection_intent', 1),
  ('collection_intent.unknown', 'collection_intent', 1),
  ('collection_intent.paid', 'collection_intent', 1),
  ('collection_intent.not_paid', 'collection_intent', 1);

CREATE TABLE vr.collection_intent (
  intent_id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL,
  perimeter_id          uuid NOT NULL,
  merchant_ref          text NOT NULL CHECK (length(merchant_ref) BETWEEN 1 AND 128),
  amount                numeric(38,0) NOT NULL CHECK (amount > 0),
  method                text NOT NULL CHECK (method ~ '^[A-Z][A-Z0-9_]{2,40}$'),
  payer_ref             text NOT NULL CHECK (payer_ref ~ '^[0-9a-f]{64}$'),
  provider_execution_id uuid NOT NULL DEFAULT gen_random_uuid(),
  integration           text NOT NULL,
  authorization_epoch   bigint NOT NULL,
  open_until            timestamptz NOT NULL,
  state                 text NOT NULL DEFAULT 'ACCEPTED' CHECK (state IN ('ACCEPTED', 'CANCELLED', 'NOT_ASKED', 'DISPATCH_COMMITTED',
                          'ACKNOWLEDGED', 'UNKNOWN', 'PAID', 'NOT_PAID')),
  sent_at               timestamptz,
  ended_at              timestamptz,
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, intent_id),
  UNIQUE (tenant_id, merchant_ref),
  UNIQUE (perimeter_id, provider_execution_id),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id),
  CHECK (open_until > created_at),
  CHECK (sent_at IS NOT NULL OR state NOT IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')),
  CHECK (sent_at IS NULL OR state NOT IN ('ACCEPTED', 'CANCELLED', 'NOT_ASKED')),
  CHECK ((ended_at IS NOT NULL) = (state IN ('CANCELLED', 'NOT_ASKED', 'PAID', 'NOT_PAID')))
);
COMMENT ON TABLE vr.collection_intent IS 'What a merchant asks a player for. It is no money: that is a collection.';
COMMENT ON COLUMN vr.collection_intent.provider_execution_id IS
  'The reference under which the processor knows the request: the same one in every send.';
COMMENT ON COLUMN vr.collection_intent.open_until IS 'Until when the player may be asked. A payment can arrive later than that.';

-- Each time that a request was handed out, and under which key of the gateway (0048).
CREATE TABLE vr.collection_send (
  intent_id              uuid NOT NULL,
  send_no                integer NOT NULL CHECK (send_no >= 1),
  tenant_id              uuid NOT NULL,
  send_key               text NOT NULL CHECK (send_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  integration_version_id uuid NOT NULL REFERENCES vr.integration_version,
  authorized_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (intent_id, send_no),
  UNIQUE (intent_id, send_key),
  FOREIGN KEY (tenant_id, intent_id) REFERENCES vr.collection_intent (tenant_id, intent_id)
);

-- As in 0051 and 0053: a merchant and an account exclude nothing by themselves, also while nobody has looked at the tables.
ALTER TABLE vr.collection_intent ALTER COLUMN tenant_id SET (n_distinct = 1), ALTER COLUMN perimeter_id SET (n_distinct = 1);
ALTER TABLE vr.collection_send ALTER COLUMN tenant_id SET (n_distinct = 1);
SELECT pg_restore_attribute_stats('schemaname', 'vr'::text, 'relname', x.t, 'attname', x.a, 'inherited', false,
                                  'null_frac', 0::real, 'avg_width', 16, 'n_distinct', 1::real)
  FROM (VALUES ('collection_intent', 'tenant_id'), ('collection_intent', 'perimeter_id'), ('collection_send', 'tenant_id')) x (t, a);

-- Which request a payment answers. It may be said later than the credit itself, and only once.
ALTER TABLE vr.collection
  ADD COLUMN intent_id uuid,
  ADD FOREIGN KEY (tenant_id, intent_id) REFERENCES vr.collection_intent (tenant_id, intent_id);
CREATE INDEX collection_of_intent ON vr.collection (intent_id) WHERE intent_id IS NOT NULL;
DROP TRIGGER guard ON vr.collection;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.collection FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('collection:state', 'refund_allocated', 'flag:contradiction_flag', 'amount', 'credit_journal_id',
                  'release_journal_id', 'once:intent_id', 'updated_at');

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.collection_intent FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('collection_intent:state', 'once:sent_at', 'ended_at', 'updated_at');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.collection_intent FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.collection_send FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.collection_send FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

ALTER TABLE vr.collection_intent ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.collection_intent FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.collection_intent AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));
ALTER TABLE vr.collection_send ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.collection_send FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.collection_send AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));

-- ---------------------------------------------------------------------------------------------
-- What the commands share
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr.lock_intent(p_tenant uuid, p_intent uuid) RETURNS vr.collection_intent
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.collection_intent;
BEGIN
  SELECT * INTO x FROM vr.collection_intent i WHERE i.intent_id = p_intent AND i.tenant_id = p_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'request to a player is not in the caller''s scope';
  END IF;
  RETURN x;
END $$;

-- Whether a player may be asked to pay into this account now, and through which integration. A late statement stops what goes out (0044), not
-- what comes in; a paused merchant and a frozen account ask nobody.
CREATE FUNCTION vr.require_collection_open(p_tenant vr.tenant, p_book vr.book) RETURNS vr.integration_version
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_int vr.integration_version;
BEGIN
  PERFORM vr.require_execution_authority(p_tenant, p_book);
  v_int := vr.integration_in_force(p_book.perimeter_id);
  IF v_int.integration IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format('no integration with the processor is in force for %s', p_book.asset_id);
  END IF;
  IF v_int.guarantees->>'REFERENCE_IS_UNIQUE' IS DISTINCT FROM 'YES' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('%s is not known to guarantee REFERENCE_IS_UNIQUE: a payment through it could not be recorded', v_int.integration);
  END IF;
  RETURN v_int;
END $$;

-- ---------------------------------------------------------------------------------------------
-- The merchant asks, and takes back
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.accept_collection(p_idem_key text, p_merchant_ref text, p_book_id uuid, p_amount text, p_method text,
                                         p_payer_ref text, p_open_seconds integer DEFAULT 900) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('collection');
  v_hash text := vr.digest(jsonb_build_object('op', 'accept_collection', 'merchant_ref', p_merchant_ref, 'book_id', p_book_id,
    'amount', p_amount, 'method', p_method, 'payer_ref', p_payer_ref, 'open_seconds', p_open_seconds));
  v_amount numeric; v_epoch bigint; v_tenant vr.tenant; v_book vr.book; v_int vr.integration_version; x vr.collection_intent;
  v_replay jsonb; v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  IF p_merchant_ref IS NULL OR length(p_merchant_ref) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'merchant reference must be 1-128 characters';
  END IF;
  IF p_method IS NULL OR p_method !~ '^[A-Z][A-Z0-9_]{2,40}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'method must be an upper-case method code';
  END IF;
  IF p_payer_ref IS NULL OR p_payer_ref !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'payer must be a sha256 digest; a raw number is never stored in the kernel';
  END IF;
  IF p_open_seconds IS NULL OR p_open_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a request must be open for between 1 second and 1 day';
  END IF;

  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  -- No money moves, so nobody else has to wait for this account.
  SELECT * INTO v_book FROM vr.book b WHERE b.book_id = p_book_id AND b.tenant_id = c.tenant_id;
  IF NOT FOUND OR v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a servicing book in the caller''s scope';
  END IF;
  v_replay := vr.idem_lookup(c.tenant_id, 'accept_collection', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  v_int := vr.require_collection_open(v_tenant, v_book);
  BEGIN
    INSERT INTO vr.collection_intent (tenant_id, perimeter_id, merchant_ref, amount, method, payer_ref, integration, authorization_epoch,
                                      open_until)
    VALUES (c.tenant_id, v_book.perimeter_id, p_merchant_ref, v_amount, p_method, p_payer_ref, v_int.integration, v_epoch,
            clock_timestamp() + make_interval(secs => p_open_seconds))
    RETURNING * INTO x;
  EXCEPTION WHEN unique_violation THEN
    -- The same request at the same time: the other one has committed by now, and its answer is the answer.
    v_replay := vr.idem_lookup(c.tenant_id, 'accept_collection', p_idem_key, v_hash);
    IF v_replay IS NOT NULL THEN
      RETURN v_replay;
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('merchant reference %s was already used for another request to a player', p_merchant_ref);
  END;
  PERFORM vr.emit(c.tenant_id, 'collection_intent.accepted', 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', x.state));
  v_result := jsonb_build_object('intent_id', x.intent_id, 'state', x.state, 'provider_execution_id', x.provider_execution_id,
                                 'open_until', vr.utc_text(x.open_until));
  PERFORM vr.idem_store(c.tenant_id, 'accept_collection', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- The merchant takes it back while nobody was asked. Afterwards only the processor can say that no money comes, and so it is for a request from
-- before a restore: it may have been sent in the time that these books lost.
CREATE FUNCTION vr_api.cancel_collection(p_intent_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE c vr.login_binding := vr.require_api_scope('collection'); v_epoch bigint; x vr.collection_intent;
BEGIN
  v_epoch := vr.lock_epoch();
  PERFORM vr.lock_tenant(c.tenant_id);
  x := vr.lock_intent(c.tenant_id, p_intent_id);
  IF x.state = 'CANCELLED' THEN
    RETURN jsonb_build_object('intent_id', x.intent_id, 'state', x.state, 'replayed', true);
  END IF;
  IF x.state IN ('NOT_ASKED', 'PAID', 'NOT_PAID') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('this request has ended already: %s', x.state);
  END IF;
  IF x.state <> 'ACCEPTED' OR x.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the player may have been asked already: only the processor can say that no money comes';
  END IF;
  UPDATE vr.collection_intent SET state = 'CANCELLED', ended_at = clock_timestamp(), updated_at = now() WHERE intent_id = x.intent_id;
  PERFORM vr.emit(c.tenant_id, 'collection_intent.cancelled', 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', 'CANCELLED'));
  RETURN jsonb_build_object('intent_id', x.intent_id, 'state', 'CANCELLED', 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The gateway asks the player
-- ---------------------------------------------------------------------------------------------

-- Hands the request out for one send, as authorize_send does for a payment (0048). The same key gets the same answer: the gateway has not sent
-- yet. Another key is another send, which would ask the player twice unless the processor takes the same request once.
CREATE FUNCTION vr_api.dispatch_collection(p_intent_id uuid, p_send_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  v_epoch bigint; v_tenant vr.tenant; v_book vr.book; v_int vr.integration_version; x vr.collection_intent; s vr.collection_send;
  v_replayed boolean; v_sends integer; v_since timestamptz; v_first boolean;
BEGIN
  PERFORM vr.check_key('send key', p_send_key);
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  x := vr.lock_intent(c.tenant_id, p_intent_id);
  SELECT * INTO STRICT v_book FROM vr.book b WHERE b.perimeter_id = x.perimeter_id AND b.tenant_id = c.tenant_id;
  SELECT * INTO s FROM vr.collection_send e WHERE e.intent_id = x.intent_id AND e.send_key = p_send_key;
  v_replayed := FOUND;
  SELECT count(*), min(e.authorized_at) INTO v_sends, v_since FROM vr.collection_send e WHERE e.intent_id = x.intent_id;
  -- Nothing has left yet: nobody asked before, or the only one who did asks for the answer again.
  v_first := v_sends = 0 OR v_replayed AND v_sends = 1;

  IF x.state NOT IN ('ACCEPTED', 'DISPATCH_COMMITTED') AND (v_first OR x.state <> 'UNKNOWN') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('a request to a player is not sent when it is %s', x.state);
  END IF;
  -- An answer that is given again permits a send as much as the first one did, so whatever has ended since then ends it too.
  IF clock_timestamp() >= x.open_until THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the time of this request is over: the player is not asked any more';
  END IF;
  v_int := vr.require_collection_open(v_tenant, v_book);
  IF x.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'request belongs to an older authority epoch: it may have been sent already';
  END IF;
  IF x.integration <> v_int.integration THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('this request was written for the integration %s, and %s is in force: it is not sent',
                                                              x.integration, v_int.integration);
  END IF;
  IF NOT v_first THEN
    IF v_int.guarantees->>'SAME_REQUEST_ONCE' IS DISTINCT FROM 'YES' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'this request was handed out before, and the processor is not known to take the same '
                                                         'request once: ask for its status instead of sending it again';
    END IF;
    IF clock_timestamp() >= v_since + make_interval(secs => v_int.resend_seconds) THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('the processor takes the same request once only for %s seconds after it was '
        'first sent: ask for its status instead of sending it again', v_int.resend_seconds);
    END IF;
  END IF;

  IF NOT v_replayed THEN
    INSERT INTO vr.collection_send (intent_id, send_no, tenant_id, send_key, integration_version_id)
    VALUES (x.intent_id, v_sends + 1, c.tenant_id, p_send_key, v_int.integration_version_id) RETURNING * INTO s;
  END IF;
  IF x.state = 'ACCEPTED' THEN
    UPDATE vr.collection_intent SET state = 'DISPATCH_COMMITTED', sent_at = s.authorized_at, updated_at = now() WHERE intent_id = x.intent_id;
    PERFORM vr.emit(c.tenant_id, 'collection_intent.dispatch_committed', 'collection_intent', x.intent_id,
                    jsonb_build_object('intent_id', x.intent_id, 'state', 'DISPATCH_COMMITTED'));
  END IF;
  RETURN jsonb_build_object('intent_id', x.intent_id, 'authorized', true, 'provider_execution_id', x.provider_execution_id,
    'payload', jsonb_build_object('intent_id', x.intent_id, 'provider_execution_id', x.provider_execution_id, 'perimeter_id', x.perimeter_id,
      'integration', x.integration, 'direction', 'COLLECTION', 'amount', x.amount::text, 'asset_id', v_book.asset_id, 'method', x.method,
      'payer_ref', x.payer_ref, 'open_until', vr.utc_text(x.open_until), 'authorization_epoch', x.authorization_epoch),
    'exchange', s.send_no, 'authorized_at', s.authorized_at, 'replayed', v_replayed);
END $$;

-- What the gateway heard when it sent the request. It says nothing about money. If its own notes say that a request may have left which these
-- books take for unsent, they were restored from before that send: the request is in doubt from then on. Nobody sends it again, because the
-- books do not know when it was sent first, and time does not end it.
CREATE FUNCTION vr_api.record_collection_outcome(p_intent_id uuid, p_outcome text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['gateway']); x vr.collection_intent;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('ACKNOWLEDGED', 'UNKNOWN') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'outcome must be ACKNOWLEDGED or UNKNOWN';
  END IF;
  PERFORM vr.lock_tenant(c.tenant_id);
  x := vr.lock_intent(c.tenant_id, p_intent_id);
  IF x.state IN ('PAID', 'NOT_PAID') THEN
    RETURN jsonb_build_object('intent_id', x.intent_id, 'state', x.state, 'ignored', true);
  END IF;
  IF x.state IN ('CANCELLED', 'NOT_ASKED') OR x.state = 'ACCEPTED' AND p_outcome <> 'UNKNOWN' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'this request was not handed out to be sent';
  END IF;
  IF x.state = p_outcome THEN
    RETURN jsonb_build_object('intent_id', x.intent_id, 'state', x.state, 'replayed', true);
  END IF;
  UPDATE vr.collection_intent SET state = p_outcome, sent_at = coalesce(sent_at, clock_timestamp()), updated_at = now()
   WHERE intent_id = x.intent_id;
  PERFORM vr.emit(c.tenant_id, 'collection_intent.' || lower(p_outcome), 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', p_outcome));
  RETURN jsonb_build_object('intent_id', x.intent_id, 'state', p_outcome, 'replayed', false);
END $$;

-- Its time was over before anybody was asked. That has to be written down: of what is still ACCEPTED in books that were restored nobody knows
-- whether it was sent in the time that they lost, and what has ended here was not.
CREATE FUNCTION vr_api.expire_collection(p_intent_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['gateway']); v_epoch bigint; x vr.collection_intent;
BEGIN
  v_epoch := vr.lock_epoch();
  PERFORM vr.lock_tenant(c.tenant_id);
  x := vr.lock_intent(c.tenant_id, p_intent_id);
  IF x.state = 'NOT_ASKED' THEN
    RETURN jsonb_build_object('intent_id', x.intent_id, 'state', x.state, 'replayed', true);
  END IF;
  IF x.state <> 'ACCEPTED' OR x.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'time ends only a request that was not sent: the player may have been asked, or it has ended already';
  END IF;
  IF clock_timestamp() < x.open_until THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the time of this request is not over';
  END IF;
  UPDATE vr.collection_intent SET state = 'NOT_ASKED', ended_at = clock_timestamp(), updated_at = now() WHERE intent_id = x.intent_id;
  PERFORM vr.emit(c.tenant_id, 'collection_intent.not_asked', 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', 'NOT_ASKED'));
  RETURN jsonb_build_object('intent_id', x.intent_id, 'state', 'NOT_ASKED', 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- What the processor says of it
-- ---------------------------------------------------------------------------------------------

-- A credit names the request that it answers. If it names none, or one that these books do not know, the money is recorded without one. The
-- first message about a credit may not name the request, and a later one does.
CREATE FUNCTION vr.answers_intent(o vr.observation, p_collection uuid) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.collection_intent; v_answers uuid;
BEGIN
  IF o.provider_execution_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT * INTO x FROM vr.collection_intent i
   WHERE i.tenant_id = o.tenant_id AND i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT y.intent_id INTO STRICT v_answers FROM vr.collection y WHERE y.collection_id = p_collection;
  IF v_answers <> x.intent_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded as the payment of another request', o.movement_ref);
  END IF;
  IF v_answers IS NULL THEN
    UPDATE vr.collection SET intent_id = x.intent_id, updated_at = now() WHERE collection_id = p_collection;
    IF x.state <> 'PAID' THEN
      UPDATE vr.collection_intent SET state = 'PAID', ended_at = clock_timestamp(), updated_at = now() WHERE intent_id = x.intent_id;
    END IF;
    PERFORM vr.emit(o.tenant_id, 'collection_intent.paid', 'collection_intent', x.intent_id,
                    jsonb_build_object('intent_id', x.intent_id, 'state', 'PAID', 'collection_id', p_collection));
  END IF;
  RETURN x.intent_id;
END $$;

-- The processor says that no money comes for a request. If its money is in the books, a refusal that is not known to be final and that is older
-- than the credit is overtaken by it (0056). Otherwise one of the two is wrong: the evidence stays open, and a person has to look at it.
CREATE FUNCTION vr.no_payment_of_intent(o vr.observation) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.collection_intent;
BEGIN
  SELECT * INTO x FROM vr.collection_intent i
   WHERE i.tenant_id = o.tenant_id AND i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'no-execution evidence names an unknown execution identity';
  END IF;
  IF x.state = 'PAID' THEN
    IF NOT vr.refusal_is_final(x) AND o.received_at < (
         SELECT max(f.received_at) FROM vr.collection y
           JOIN vr.external_movement m ON m.perimeter_id = y.perimeter_id AND m.movement_ref = y.movement_ref
           JOIN vr.observation f ON f.observation_id = m.first_observation_id
          WHERE y.intent_id = x.intent_id) THEN
      RETURN jsonb_build_object('outcome', 'OVERTAKEN', 'intent_id', x.intent_id);
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the books hold a payment for this request, and the processor says that there is none';
  END IF;
  IF x.state IN ('CANCELLED', 'NOT_ASKED', 'NOT_PAID') THEN
    RETURN jsonb_build_object('outcome', 'NOT_PAID', 'intent_id', x.intent_id, 'replayed', true);
  END IF;
  UPDATE vr.collection_intent SET state = 'NOT_PAID', ended_at = clock_timestamp(), updated_at = now() WHERE intent_id = x.intent_id;
  PERFORM vr.emit(o.tenant_id, 'collection_intent.not_paid', 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', 'NOT_PAID'));
  RETURN jsonb_build_object('outcome', 'NOT_PAID', 'intent_id', x.intent_id, 'replayed', false);
END $$;

CREATE FUNCTION vr.refusal_is_final(x vr.collection_intent) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT coalesce((vr.integration_known(x.perimeter_id, x.integration)).guarantees->>'REJECTION_IS_FINAL' = 'YES', false) $$;

-- As 0053 wrote it; it also says which request the credit answers.
CREATE OR REPLACE FUNCTION vr_api.recognize_collection(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; m vr.external_movement; v_journal uuid; v_collection uuid := gen_random_uuid();
  v_col vr.collection; v_intent uuid;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'COLLECTION_CREDIT');
  m := vr.recorded_as_said(o);
  IF m.movement_ref IS NULL THEN
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
    m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'CREDIT', o.amount, NULL);
  END IF;
  IF m.movement_ref IS NOT NULL THEN
    SELECT * INTO v_col FROM vr.collection x WHERE x.perimeter_id = o.perimeter_id AND x.movement_ref = o.movement_ref;
    IF m.classification <> 'COLLECTION' OR v_col.payer_ref <> o.payer_ref THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409',
        MESSAGE = format('external movement %s was already recorded with different facts', o.movement_ref);
    END IF;
    v_intent := vr.answers_intent(o, v_col.collection_id);
    RETURN jsonb_build_object('collection_id', v_col.collection_id, 'intent_id', v_intent, 'journal_id', m.journal_id, 'replayed', true);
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
  v_intent := vr.answers_intent(o, v_collection);
  RETURN jsonb_build_object('collection_id', v_collection, 'intent_id', v_intent, 'journal_id', v_journal, 'replayed', false);
END $$;

-- As 0056 wrote it; what names no payment may name a request to a player.
CREATE OR REPLACE FUNCTION vr_api.recognize_no_execution(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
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
    RETURN vr.no_payment_of_intent(o);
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
    IF vr.overtaken(o, v_ins, 'REJECTION_IS_FINAL') THEN
      RETURN jsonb_build_object('outcome', 'OVERTAKEN', 'order_id', v_order.order_id);
    END IF;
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

-- As 0063 wrote it, and which request the payment answers.
CREATE OR REPLACE FUNCTION vr.collection_told(c vr.collection) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'collection_id', (c).collection_id, 'movement_ref', (c).movement_ref, 'recorded_at', vr.utc_text((c).created_at),
    'amount', (c).amount::text, 'state', (c).state, 'refundable', vr.refundable(c)::text, 'has_contradiction', (c).contradiction_flag,
    'intent_id', (c).intent_id)
$$;

-- ---------------------------------------------------------------------------------------------
-- What became of it
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr.intent_answer(p_tenant uuid, p_intent uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.collection_intent; b vr.book; r record; v_status text; v_arrive boolean; v_next text;
BEGIN
  PERFORM vr.require_resumed(p_tenant, 'what became of this request');
  SELECT * INTO x FROM vr.collection_intent i WHERE i.intent_id = p_intent AND i.tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'request to a player is not in the caller''s scope';
  END IF;
  SELECT * INTO STRICT b FROM vr.book y WHERE y.perimeter_id = x.perimeter_id AND y.tenant_id = p_tenant;
  SELECT coalesce(sum(c.amount), 0) AS received, coalesce(jsonb_agg(vr.collection_told(c) ORDER BY c.created_at, c.collection_id), '[]') AS payments,
         array_remove(ARRAY[CASE WHEN sum(c.amount) <> x.amount THEN 'AMOUNT' END, CASE WHEN bool_or(c.payer_ref <> x.payer_ref) THEN 'PAYER' END,
                            CASE WHEN count(*) > 1 THEN 'SEVERAL' END], NULL) AS differs
    INTO r FROM vr.collection c WHERE c.intent_id = x.intent_id;
  v_status := CASE
    WHEN x.state = 'ACCEPTED' AND x.authorization_epoch <> (SELECT e.current_epoch FROM vr.authority_epoch e) THEN 'UNKNOWN'
    WHEN x.state = 'ACCEPTED' AND p_at >= x.open_until THEN 'NOT_ASKED'
    WHEN x.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED') THEN 'ASKED'
    ELSE x.state END;
  v_arrive := CASE v_status WHEN 'NOT_PAID' THEN NOT vr.refusal_is_final(x) ELSE v_status IN ('ACCEPTED', 'ASKED', 'UNKNOWN') END;
  v_next := CASE
    WHEN v_status = 'PAID' THEN CASE WHEN r.differs = '{}' THEN 'NONE' ELSE 'CHECK_PAYMENT' END
    WHEN NOT v_arrive THEN 'ASK_AGAIN'
    WHEN v_status = 'ACCEPTED' THEN 'AWAIT_DISPATCH'
    WHEN v_status = 'ASKED' AND p_at < x.open_until THEN 'AWAIT_PLAYER'
    ELSE 'INVESTIGATE' END;
  RETURN jsonb_build_object(
    'intent_id', x.intent_id, 'merchant_ref', x.merchant_ref, 'as_of', vr.utc_text(p_at), 'book_id', b.book_id, 'asset_id', b.asset_id,
    'amount', x.amount::text, 'method', x.method, 'payer_ref', x.payer_ref, 'recorded_at', vr.utc_text(x.created_at),
    'open_until', vr.utc_text(x.open_until), 'asked_at', vr.utc_text(x.sent_at), 'status', v_status,
    'received', r.received::text, 'payments', r.payments, 'differs', to_jsonb(r.differs), 'may_still_arrive', v_arrive,
    'next_action', v_next, 'next_action_by', CASE v_next WHEN 'ASK_AGAIN' THEN 'MERCHANT' WHEN 'CHECK_PAYMENT' THEN 'MERCHANT'
      WHEN 'AWAIT_PLAYER' THEN 'PLAYER' WHEN 'NONE' THEN NULL ELSE 'VOLUMERAIL' END);
END $$;

CREATE FUNCTION vr_api.collection_intent_status(p_intent_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE c vr.login_binding := vr.require_api_scope('read');
BEGIN
  RETURN vr.intent_answer(c.tenant_id, p_intent_id, clock_timestamp());
END $$;

GRANT SELECT ON vr.collection_intent, vr.collection_send TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations,
  vr_rt_finance;
REVOKE ALL ON FUNCTION vr.lock_intent(uuid, uuid), vr.require_collection_open(vr.tenant, vr.book),
  vr_api.accept_collection(text, text, uuid, text, text, text, integer), vr_api.cancel_collection(uuid), vr_api.dispatch_collection(uuid, text),
  vr_api.record_collection_outcome(uuid, text), vr_api.expire_collection(uuid), vr.answers_intent(vr.observation, uuid),
  vr.no_payment_of_intent(vr.observation), vr.refusal_is_final(vr.collection_intent), vr.intent_answer(uuid, uuid, timestamptz),
  vr_api.collection_intent_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.accept_collection(text, text, uuid, text, text, text, integer), vr_api.cancel_collection(uuid),
  vr_api.collection_intent_status(uuid) TO vr_rt_api;
GRANT EXECUTE ON FUNCTION vr_api.dispatch_collection(uuid, text), vr_api.record_collection_outcome(uuid, text), vr_api.expire_collection(uuid)
  TO vr_rt_gateway;
