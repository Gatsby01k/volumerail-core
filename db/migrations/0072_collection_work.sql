-- 0072 — What waits to be asked of a player, and what the processor has to be asked about it
--
-- Source: the foundation's "Every item has an owner, amount/currency, source, evidence age, next safe action and escalation time"; the pay-in
-- flow: "late payment allocated or held in suspense"; the workflows, collection: "late-payment investigation path".
--
-- Since 0071 a merchant asks a player for a payment through the kernel. Which requests wait for a gateway only the tables said, and if the
-- processor's word about one was lost, nobody asked for it: a statement shows the money that came, and not that a player has refused.
--
--   * collection_work names the requests of one account for which a command of the gateway has something to do now, as dispatch_work does for
--     payments (0068). It decides nothing, and each command asks everything again under its locks.
--       SEND        dispatch_collection hands it out for the first time;
--       SEND_AGAIN  it is in doubt, and dispatch_collection still permits the same request once more;
--       REPORT      it was handed out, and nobody said what became of it: record_collection_outcome;
--       EXPIRE      its time was over before anybody was asked: expire_collection.
--   * open_questions names a fourth kind (0069), REQUEST: what became of a request that was handed out. After a restore it also names those
--     that the restored books take for unsent, because the lost ones may have sent them.

-- What was not sent, that which ends first before the rest; after a restore those of before it in the order in which they were asked for;
-- and what was handed out and has no end, in the order in which it was.
CREATE INDEX collection_intent_waiting ON vr.collection_intent (tenant_id, perimeter_id, authorization_epoch, open_until, intent_id)
  WHERE state = 'ACCEPTED';
CREATE INDEX collection_intent_unsent ON vr.collection_intent (tenant_id, perimeter_id, created_at, intent_id) WHERE state = 'ACCEPTED';
CREATE INDEX collection_intent_open ON vr.collection_intent (tenant_id, perimeter_id, state, sent_at, intent_id)
  WHERE state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN');

-- Why no player may be asked to pay into an account now, in the words of the merchant's position (0059). What only stops money from going out
-- is not among them: a late statement, and a fee that is not known to be bounded.
CREATE FUNCTION vr.closed_to_players(t vr.tenant, b vr.book, p_at timestamptz) RETURNS text[]
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT array_remove(ARRAY[
           CASE WHEN (t).execution_state <> 'ACTIVE' THEN 'PAUSED' END,
           CASE WHEN (b).restriction_state <> 'OPEN' THEN 'STOPPED' END,
           CASE WHEN (vr.role_in_force((b).merchant_party_id, 'MERCHANT', (b).asset_id, p_at)).party_role_id IS NULL
                THEN 'MERCHANT_ROLE' END,
           CASE WHEN (vr.role_in_force(f.fund_holder_party_id, 'FUND_HOLDER', (b).asset_id, p_at)).party_role_id IS NULL
                THEN 'FUND_HOLDER_ROLE' END,
           CASE WHEN i.guarantees->>'REFERENCE_IS_UNIQUE' IS DISTINCT FROM 'YES' THEN 'INTEGRATION' END], NULL)
    FROM vr.funding_perimeter f, vr.integration_in_force((b).perimeter_id) i
   WHERE f.perimeter_id = (b).perimeter_id
$$;

-- What waits for a gateway in one account at p_at: at most p_limit requests for each of the four, without those in p_leave. One that was
-- handed out until p_left_until and not reported counts as left behind. Of those in doubt only the ones sent after p_from (and p_id).
CREATE FUNCTION vr.collection_work_of_book(t vr.tenant, b vr.book, p_at timestamptz, p_left_until timestamptz, p_leave uuid[],
                                           p_from timestamptz, p_id uuid, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_closed text[] := vr.closed_to_players(t, b, p_at);
  v_open boolean := v_closed = '{}';
  v vr.integration_version := vr.integration_in_force(b.perimeter_id);
  v_epoch bigint := (SELECT e.current_epoch FROM vr.authority_epoch e);
  -- What was sent before this is not taken as the same request any more. Without the guarantee nothing is sent twice.
  v_again_from timestamptz := CASE WHEN v.guarantees->>'SAME_REQUEST_ONCE' = 'YES' THEN p_at - make_interval(secs => v.resend_seconds) END;
  v_requests jsonb; v_more jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'intent_id', y.intent_id, 'provider_execution_id', y.provider_execution_id, 'next_action', y.next_action,
                    'until', vr.utc_text(y.until)) ORDER BY y.next_action, y.place) FILTER (WHERE y.place <= p_limit), '[]'),
         coalesce(jsonb_agg(DISTINCT y.next_action) FILTER (WHERE y.place > p_limit), '[]')
    INTO v_requests, v_more
    FROM (SELECT x.*, row_number() OVER (PARTITION BY x.next_action ORDER BY x.due, x.intent_id) AS place
            FROM (
      (SELECT 'SEND' AS next_action, i.intent_id, i.provider_execution_id, i.open_until AS due, i.open_until AS until
         FROM vr.collection_intent i
        WHERE v_open AND i.tenant_id = b.tenant_id AND i.perimeter_id = b.perimeter_id AND i.state = 'ACCEPTED'
          AND i.authorization_epoch = v_epoch AND i.open_until > p_at AND i.integration = v.integration AND i.intent_id <> ALL (p_leave)
        ORDER BY i.open_until, i.intent_id LIMIT p_limit + 1)
      UNION ALL
      (SELECT 'EXPIRE', i.intent_id, i.provider_execution_id, i.open_until, NULL::timestamptz
         FROM vr.collection_intent i
        WHERE i.tenant_id = b.tenant_id AND i.perimeter_id = b.perimeter_id AND i.state = 'ACCEPTED'
          AND i.authorization_epoch = v_epoch AND i.open_until <= p_at AND i.intent_id <> ALL (p_leave)
        ORDER BY i.open_until, i.intent_id LIMIT p_limit + 1)
      UNION ALL
      (SELECT 'REPORT', i.intent_id, i.provider_execution_id, i.sent_at, NULL
         FROM vr.collection_intent i
        WHERE i.tenant_id = b.tenant_id AND i.perimeter_id = b.perimeter_id AND i.state = 'DISPATCH_COMMITTED'
          AND i.sent_at <= p_left_until AND i.intent_id <> ALL (p_leave)
        ORDER BY i.sent_at, i.intent_id LIMIT p_limit + 1)
      UNION ALL
      (SELECT 'SEND_AGAIN', i.intent_id, i.provider_execution_id, i.sent_at,
              least(i.open_until, i.sent_at + make_interval(secs => v.resend_seconds))
         FROM vr.collection_intent i
        WHERE v_open AND i.tenant_id = b.tenant_id AND i.perimeter_id = b.perimeter_id AND i.state = 'UNKNOWN'
          AND i.sent_at > v_again_from AND (i.sent_at, i.intent_id) > (p_from, p_id) AND i.open_until > p_at
          AND i.authorization_epoch = v_epoch AND i.integration = v.integration AND i.intent_id <> ALL (p_leave)
          -- The books know of the first send. Of one that only the gateway's notes know, nothing is permitted again.
          AND EXISTS (SELECT 1 FROM vr.collection_send s WHERE s.intent_id = i.intent_id OFFSET 0)
        ORDER BY i.sent_at, i.intent_id LIMIT p_limit + 1)) x) y;
  RETURN jsonb_build_object('book_id', b.book_id, 'closed_by', to_jsonb(v_closed), 'requests', v_requests, 'more', v_more);
END $$;

CREATE FUNCTION vr_api.collection_work(
  p_perimeter_id uuid, p_leave uuid[] DEFAULT '{}', p_left_after_seconds integer DEFAULT 120, p_limit integer DEFAULT 16,
  p_again_after uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  t vr.tenant; b vr.book; v_at timestamptz := clock_timestamp();
  v_from timestamptz := '-infinity'; v_id uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  IF p_left_after_seconds IS NULL OR p_left_after_seconds NOT BETWEEN 0 AND 86400 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a request without a report counts as left behind after 0-86400 seconds';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one answer names at most 1-1000 requests for each command';
  END IF;
  IF p_leave IS NULL OR array_position(p_leave, NULL) IS NOT NULL OR cardinality(p_leave) > 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a gateway leaves out at most 1000 requests, and names each of them';
  END IF;
  SELECT * INTO STRICT t FROM vr.tenant x WHERE x.tenant_id = c.tenant_id;
  SELECT * INTO b FROM vr.book x WHERE x.perimeter_id = p_perimeter_id AND x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'funding perimeter is not in the caller''s scope';
  END IF;
  IF p_again_after IS NOT NULL THEN
    SELECT i.sent_at, i.intent_id INTO v_from, v_id FROM vr.collection_intent i
     WHERE i.intent_id = p_again_after AND i.tenant_id = c.tenant_id AND i.perimeter_id = b.perimeter_id AND i.sent_at IS NOT NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'a gateway goes on behind a request of this account that was sent';
    END IF;
  END IF;
  RETURN jsonb_build_object('as_of', vr.utc_text(v_at))
         || vr.collection_work_of_book(t, b, v_at, v_at - make_interval(secs => p_left_after_seconds), p_leave, v_from, v_id, p_limit);
END $$;

DROP FUNCTION vr_api.open_questions(uuid, uuid, uuid, uuid, integer);
DROP FUNCTION vr.open_questions_of_book(vr.book, timestamptz, uuid, timestamptz, uuid, timestamptz, uuid, integer);

-- As 0069 wrote it, with the requests: at most p_limit questions of each kind, those behind a payment sent at p_result_at, a reservation of
-- p_fee_at, a credit of p_release_at and a request of p_request_at.
-- The names in the comparisons are plain ones: row-level security lets an index use a condition only if nothing in it could tell anybody
-- what is in a row, and PostgreSQL does not count COALESCE among what cannot. With one, the answer read everything before that place.
CREATE FUNCTION vr.open_questions_of_book(b vr.book, p_result_at timestamptz, p_result uuid, p_fee_at timestamptz, p_fee uuid,
                                          p_release_at timestamptz, p_release uuid, p_request_at timestamptz, p_request uuid,
                                          p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH q AS MATERIALIZED (
    SELECT x.*, row_number() OVER (PARTITION BY x.kind ORDER BY x.at, x.id) AS place
      FROM (
        (SELECT 1 AS kind, 'RESULT' AS about, i.instruction_id AS subject, i.provider_execution_id AS execution, NULL::text AS movement,
                i.dispatch_committed_at AS since, i.dispatch_committed_at AS at, i.instruction_id AS id
           FROM (VALUES ('DISPATCH_COMMITTED'), ('ACKNOWLEDGED'), ('UNKNOWN')) AS s (state)
          CROSS JOIN LATERAL (
                SELECT x.* FROM vr.execution_instruction x
                 WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state = s.state
                   AND x.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')
                   AND (x.dispatch_committed_at, x.instruction_id) > (p_result_at, p_result)
                 ORDER BY x.dispatch_committed_at, x.instruction_id LIMIT p_limit + 1) i)
        UNION ALL
        (SELECT 2, 'FEE', i.instruction_id, i.provider_execution_id, NULL, i.terminal_at, r.created_at, r.reservation_id
           FROM (SELECT x.* FROM vr.reservation x
                  WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id
                    AND x.fee_state = 'HELD' AND x.principal_state IN ('CONSUMED', 'RELEASED') AND x.fee_cap > 0
                    AND (x.created_at, x.reservation_id) > (p_fee_at, p_fee)
                  ORDER BY x.created_at, x.reservation_id LIMIT p_limit + 1) r
          CROSS JOIN LATERAL (SELECT x.* FROM vr.execution_instruction x WHERE x.order_id = r.order_id OFFSET 0) i)
        UNION ALL
        (SELECT 3, 'RELEASE', x.collection_id, NULL, x.movement_ref, x.created_at, x.created_at, x.collection_id
           FROM vr.collection x
          WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state = 'PROVISIONAL'
            AND (x.created_at, x.collection_id) > (p_release_at, p_release)
          ORDER BY x.created_at, x.collection_id LIMIT p_limit + 1)
        UNION ALL
        (SELECT 4, 'REQUEST', i.intent_id, i.provider_execution_id, NULL, i.at, i.at, i.intent_id
           FROM ((SELECT y.intent_id, y.provider_execution_id, y.sent_at AS at
                    FROM (VALUES ('DISPATCH_COMMITTED'), ('ACKNOWLEDGED'), ('UNKNOWN')) AS s (state)
                   CROSS JOIN LATERAL (
                         SELECT x.* FROM vr.collection_intent x
                          WHERE x.tenant_id = (b).tenant_id AND x.perimeter_id = (b).perimeter_id AND x.state = s.state
                            AND x.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')
                            AND (x.sent_at, x.intent_id) > (p_request_at, p_request)
                          ORDER BY x.sent_at, x.intent_id LIMIT p_limit + 1) y)
                  UNION ALL
                 -- Restored books take these for unsent, and the lost ones may have sent them.
                 (SELECT x.intent_id, x.provider_execution_id, x.created_at
                    FROM vr.collection_intent x
                   WHERE x.tenant_id = (b).tenant_id AND x.perimeter_id = (b).perimeter_id AND x.state = 'ACCEPTED'
                     AND x.created_at < (SELECT e.changed_at FROM vr.authority_epoch e)
                     AND x.authorization_epoch < (SELECT e.current_epoch FROM vr.authority_epoch e)
                     AND (x.created_at, x.intent_id) > (p_request_at, p_request)
                   ORDER BY x.created_at, x.intent_id LIMIT p_limit + 1)) i)) x)
  SELECT jsonb_build_object(
    'questions', coalesce(jsonb_agg(jsonb_build_object(
                   'about', q.about, 'subject_id', q.subject, 'provider_execution_id', q.execution, 'movement_ref', q.movement,
                   'since', vr.utc_text(q.since)) ORDER BY q.kind, q.place) FILTER (WHERE q.place <= p_limit), '[]'),
    'more', coalesce(jsonb_agg(DISTINCT q.about) FILTER (WHERE q.place > p_limit), '[]'))
    FROM q
$$;

-- Many questions stay open for hours or days: the processor has the payment, or the money of a payer is pending there. So whoever asks goes
-- on behind the last question of each kind that it was told of, and begins with the oldest again when no more wait.
CREATE FUNCTION vr_api.open_questions(
  p_perimeter_id uuid, p_result_after uuid DEFAULT NULL, p_fee_after uuid DEFAULT NULL, p_release_after uuid DEFAULT NULL,
  p_limit integer DEFAULT 100, p_request_after uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  b vr.book; v_at timestamptz := clock_timestamp();
  -- Everything is behind these, and a question that the caller names takes their place.
  v_result_at timestamptz := '-infinity'; v_result uuid := '00000000-0000-0000-0000-000000000000';
  v_fee_at timestamptz := '-infinity'; v_fee uuid := '00000000-0000-0000-0000-000000000000';
  v_release_at timestamptz := '-infinity'; v_release uuid := '00000000-0000-0000-0000-000000000000';
  v_request_at timestamptz := '-infinity'; v_request uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one answer names at most 1-1000 questions of each kind';
  END IF;
  SELECT * INTO b FROM vr.book x WHERE x.perimeter_id = p_perimeter_id AND x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'funding perimeter is not in the caller''s scope';
  END IF;
  IF p_result_after IS NOT NULL THEN
    SELECT x.dispatch_committed_at, x.instruction_id INTO v_result_at, v_result FROM vr.execution_instruction x
     WHERE x.instruction_id = p_result_after AND x.tenant_id = c.tenant_id AND x.book_id = b.book_id;
  END IF;
  IF p_fee_after IS NOT NULL THEN
    SELECT r.created_at, r.reservation_id INTO v_fee_at, v_fee
      FROM vr.execution_instruction x JOIN vr.reservation r ON r.reservation_id = x.reservation_id
     WHERE x.instruction_id = p_fee_after AND x.tenant_id = c.tenant_id AND x.book_id = b.book_id;
  END IF;
  IF p_release_after IS NOT NULL THEN
    SELECT x.created_at, x.collection_id INTO v_release_at, v_release FROM vr.collection x
     WHERE x.collection_id = p_release_after AND x.tenant_id = c.tenant_id AND x.book_id = b.book_id;
  END IF;
  IF p_request_after IS NOT NULL THEN
    SELECT coalesce(x.sent_at, x.created_at), x.intent_id INTO v_request_at, v_request FROM vr.collection_intent x
     WHERE x.intent_id = p_request_after AND x.tenant_id = c.tenant_id AND x.perimeter_id = b.perimeter_id;
  END IF;
  -- Not found, or a payment that was never sent.
  IF num_nulls(v_result_at, v_fee_at, v_release_at, v_request_at) > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'the questions go on behind a payment, a credit or a request of this account';
  END IF;
  RETURN jsonb_build_object('as_of', vr.utc_text(v_at), 'book_id', b.book_id)
         || vr.open_questions_of_book(b, v_result_at, v_result, v_fee_at, v_fee, v_release_at, v_release,
                                      v_request_at, v_request, p_limit);
END $$;

REVOKE ALL ON FUNCTION vr.closed_to_players(vr.tenant, vr.book, timestamptz),
                       vr.collection_work_of_book(vr.tenant, vr.book, timestamptz, timestamptz, uuid[], timestamptz, uuid, integer),
                       vr_api.collection_work(uuid, uuid[], integer, integer, uuid),
                       vr.open_questions_of_book(vr.book, timestamptz, uuid, timestamptz, uuid, timestamptz, uuid, timestamptz, uuid, integer),
                       vr_api.open_questions(uuid, uuid, uuid, uuid, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.collection_work(uuid, uuid[], integer, integer, uuid) TO vr_rt_gateway;
GRANT EXECUTE ON FUNCTION vr_api.open_questions(uuid, uuid, uuid, uuid, integer, uuid) TO vr_rt_reconciliation;
