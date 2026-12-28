-- 0058 — A statement in groups. What the books hold already is done when it is recorded, and one command records many facts.
--
-- Source: the state protocol, T3, "durable inbox insert and dedupe commit before acknowledging receipt. A normalization worker
-- links observation to exact provider account/instruction. Out-of-order observations are evidence, not last-write-wins status
-- updates"; the data model, "Inbox/Outbox/Job: Durable unique message IDs, payload hashes, consumer/version, next action, retries;
-- no money inferred from job success".
--
-- A statement repeats what the callbacks have said. Until now each of its lines was recorded in one transaction and the kernel was
-- asked about it in another: about 16 ms a line, and almost three minutes for the 10,000 lines that one period may have. Nearly
-- every answer was the same: the books say so already. Since 0053 that answer takes no lock and changes nothing.
--
--   * Evidence that says word for word what the books hold is DONE in the transaction that records it. It is the comparison with
--     which the five commands for credits, debits and fees begin (vr.recorded_as_said), so nothing is decided here that they would
--     decide in another way. Whatever has another amount, asset, kind, payment, payer or related movement is OPEN as before, and so
--     is every release, rejection, returned payment and receipt at the bank, and a fee of zero.
--   * record_observation says what became of the evidence: its state in the inbox, and none if nobody has proved who said it.
--   * record_observations (evidence) records 1 to 1,000 observations about one account, all or none. Each value is a string or
--     null. A refusal names the place of the observation that caused it, and the answers come in the order in which the
--     observations were given. Both commands record with vr.keep_observation, so neither takes what the other refuses.
--   * The observations of a group came in the order in which they were given: their times differ by a microsecond each. What was
--     said before a payment ended, and was not final, is overtaken; what is said after it is a contradiction (0056).
--
-- Lock order: unchanged. Recording takes no lock on a book. Two programs that record the same messages wait for each other at the
-- unique index, so a group is recorded in the order of its message IDs, whatever the order in which it was given.
--
-- Not here: a group of questions. What is OPEN is asked about one by one, each in a transaction of its own, because each answer may
-- move money and has to stand if the next one fails.

CREATE FUNCTION vr.books_say_so(o vr.observation) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN o.assertion IN ('PREFUND_RECEIPT', 'COLLECTION_CREDIT', 'COLLECTION_FEE', 'EXECUTED', 'FEE')
     AND (vr.recorded_as_said(o)).movement_ref IS NOT NULL;
END $$;
COMMENT ON FUNCTION vr.books_say_so(vr.observation) IS 'Whether the command for this evidence would answer that it is recorded already.';

CREATE OR REPLACE FUNCTION vr.follow_observation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO vr.inbox (observation_id, tenant_id, perimeter_id, received_at, state)
  VALUES (NEW.observation_id, NEW.tenant_id, NEW.perimeter_id, NEW.received_at,
          CASE WHEN vr.books_say_so(NEW) THEN 'DONE' ELSE 'OPEN' END);
  RETURN NULL;
END $$;

-- What record_observation did in 0003, for both commands. It says what became of the evidence.
CREATE FUNCTION vr.keep_observation(
  p_tenant_id uuid, p_source text, p_message_id text, p_assertion text, p_perimeter_id uuid, p_asset_id text,
  p_amount text, p_movement_ref text, p_provider_execution_id uuid, p_related_movement_ref text,
  p_payer_ref text, p_raw_hash text, p_authenticity text, p_received_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_amount numeric; v_hash text; v_id uuid; v_existing vr.observation; v_replayed boolean := false;
BEGIN
  IF p_assertion = 'NO_EXECUTION' THEN
    IF p_amount IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a no-execution assertion carries no amount';
    END IF;
  ELSE
    v_amount := vr.parse_amount(p_amount, p_assertion = 'FEE');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.funding_perimeter f WHERE f.perimeter_id = p_perimeter_id AND f.tenant_id = p_tenant_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'funding perimeter is not in the caller''s scope';
  END IF;
  v_hash := vr.digest(jsonb_build_object(
    'source', p_source, 'message_id', p_message_id, 'assertion', p_assertion, 'perimeter_id', p_perimeter_id,
    'asset_id', p_asset_id, 'amount', v_amount::text, 'movement_ref', p_movement_ref,
    'provider_execution_id', p_provider_execution_id, 'related_movement_ref', p_related_movement_ref,
    'payer_ref', p_payer_ref, 'raw_hash', p_raw_hash, 'authenticity', p_authenticity));
  INSERT INTO vr.observation (tenant_id, source, message_id, assertion, perimeter_id, asset_id, amount,
                              movement_ref, provider_execution_id, related_movement_ref, payer_ref,
                              raw_hash, authenticity, payload_hash, received_at)
  VALUES (p_tenant_id, p_source, p_message_id, p_assertion, p_perimeter_id, p_asset_id, v_amount,
          p_movement_ref, p_provider_execution_id, p_related_movement_ref, p_payer_ref,
          p_raw_hash, p_authenticity, v_hash, p_received_at)
  ON CONFLICT (tenant_id, source, message_id) DO NOTHING
  RETURNING observation_id INTO v_id;
  IF v_id IS NULL THEN
    SELECT * INTO STRICT v_existing FROM vr.observation
    WHERE tenant_id = p_tenant_id AND source = p_source AND message_id = p_message_id;
    IF v_existing.payload_hash <> v_hash THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'message id was redelivered with different content';
    END IF;
    v_id := v_existing.observation_id;
    v_replayed := true;
  END IF;
  RETURN jsonb_build_object('observation_id', v_id, 'replayed', v_replayed,
                            'state', (SELECT x.state FROM vr.inbox x WHERE x.observation_id = v_id));
END $$;

CREATE OR REPLACE FUNCTION vr_api.record_observation(
  p_source text, p_message_id text, p_assertion text, p_perimeter_id uuid, p_asset_id text,
  p_amount text, p_movement_ref text, p_provider_execution_id uuid, p_related_movement_ref text,
  p_payer_ref text, p_raw_hash text, p_authenticity text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['evidence']);
BEGIN
  RETURN vr.keep_observation(c.tenant_id, p_source, p_message_id, p_assertion, p_perimeter_id, p_asset_id, p_amount, p_movement_ref,
                             p_provider_execution_id, p_related_movement_ref, p_payer_ref, p_raw_hash, p_authenticity, clock_timestamp());
EXCEPTION WHEN check_violation OR not_null_violation OR foreign_key_violation THEN
  RAISE EXCEPTION USING ERRCODE = 'VR422',
    MESSAGE = 'observation is malformed or misses fields its assertion requires: ' || SQLERRM;
END $$;

CREATE FUNCTION vr_api.record_observations(p_perimeter_id uuid, p_observations jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['evidence']);
  v_now timestamptz := clock_timestamp(); x record; v_bad bigint; v_all jsonb[]; v_code text; v_message text;
BEGIN
  IF jsonb_typeof(p_observations) IS DISTINCT FROM 'array' OR jsonb_array_length(p_observations) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one group has 1-1000 observations';
  END IF;
  -- A field that the kernel does not know would be lost without a word, and a number is no amount.
  SELECT min(e.nr) INTO v_bad FROM jsonb_array_elements(p_observations) WITH ORDINALITY AS e (o, nr)
   WHERE CASE WHEN jsonb_typeof(e.o) <> 'object' THEN true
              ELSE e.o - ARRAY['source', 'message_id', 'assertion', 'asset_id', 'amount', 'movement_ref', 'provider_execution_id',
                               'related_movement_ref', 'payer_ref', 'raw_hash', 'authenticity'] <> '{}'
                OR EXISTS (SELECT 1 FROM jsonb_each(e.o) f WHERE jsonb_typeof(f.value) NOT IN ('string', 'null')) END;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('observation %s of the group: it is not an object of strings with the fields of record_observation', v_bad);
  END IF;
  v_all := array_fill(NULL::jsonb, ARRAY[jsonb_array_length(p_observations)]);
  FOR x IN SELECT e.o, e.nr FROM jsonb_array_elements(p_observations) WITH ORDINALITY AS e (o, nr)
            ORDER BY e.o ->> 'source', e.o ->> 'message_id', e.nr LOOP
    v_all[x.nr] := vr.keep_observation(c.tenant_id, x.o ->> 'source', x.o ->> 'message_id', x.o ->> 'assertion', p_perimeter_id,
      x.o ->> 'asset_id', x.o ->> 'amount', x.o ->> 'movement_ref', (x.o ->> 'provider_execution_id')::uuid,
      x.o ->> 'related_movement_ref', x.o ->> 'payer_ref', x.o ->> 'raw_hash', x.o ->> 'authenticity',
      v_now + (x.nr - 1) * interval '1 microsecond');
  END LOOP;
  RETURN jsonb_build_object('observations', to_jsonb(v_all));
EXCEPTION
  WHEN SQLSTATE 'VR409' OR SQLSTATE 'VR422' OR check_violation OR not_null_violation OR foreign_key_violation
    OR invalid_text_representation THEN
    IF x IS NULL THEN
      RAISE; -- the group itself is refused
    END IF;
    GET STACKED DIAGNOSTICS v_code = RETURNED_SQLSTATE, v_message = MESSAGE_TEXT;
    RAISE EXCEPTION USING ERRCODE = CASE WHEN v_code LIKE 'VR%' THEN v_code ELSE 'VR422' END,
      MESSAGE = format('observation %s of the group: %s', x.nr, v_message);
END $$;

REVOKE ALL ON FUNCTION vr.books_say_so(vr.observation),
  vr.keep_observation(uuid, text, text, text, uuid, text, text, text, uuid, text, text, text, text, timestamptz),
  vr_api.record_observations(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.record_observations(uuid, jsonb) TO vr_rt_evidence;
