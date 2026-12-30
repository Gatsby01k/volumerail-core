-- 0074 — A request to a player that nobody answers
--
-- Source: the workflows, collection: "Expiry screen does not say 'money cannot arrive'; late-payment investigation path"; the flows of the system
-- architecture, pay-in: "Expired screen is not proof money did not arrive; late payment allocated or held in suspense"; the operations home:
-- "Every item has an owner, amount/currency, source, evidence age, next safe action and escalation time".
--
-- A request that was sent stays open until the processor names a credit or a refusal. If it names neither, the worker asked for ever, no queue
-- showed the request to a person, and nobody could say that no more is expected.
--
--   * work_queue has a queue REQUEST: what has no end although its time is over. First the worker asks the processor; after the time for a
--     review a person has to look. One that nobody has sent stands there until the gateway ends it. What waits for the player within its time
--     is nobody's work, and is not shown. The amounts are what was asked for, and no money of the account.
--   * announce_late_work (0065) tells of these as of everything else that waits too long.
--   * close_collection (operations, one person, who says why) ends the search for an answer, after the time of the request, and only if the
--     player may have been asked. No money moves. The worker asks no more, and the request leaves the queue.
--   * CLOSED says what people do and not what the player did. A credit or a refusal that comes later is recorded as before, and ends the
--     request as if nobody had closed it.
--   * The merchant is told CLOSED, and that money may still arrive. Whether the player is asked again, and may pay twice, it has to decide; and
--     so it is told after a refusal, too, that the processor may take back. In the figures (0073) the request stays unclear.
--
-- Not here: a person says which request a credit answers that names none. That changes what a merchant takes for paid, and needs two people.

INSERT INTO vr.state_transition VALUES
  -- Restored books take it for unsent, and the lost ones may have sent it.
  ('collection_intent', 'ACCEPTED', 'CLOSED'),
  ('collection_intent', 'DISPATCH_COMMITTED', 'CLOSED'),
  ('collection_intent', 'ACKNOWLEDGED', 'CLOSED'),
  ('collection_intent', 'UNKNOWN', 'CLOSED'),
  ('collection_intent', 'CLOSED', 'PAID'),
  ('collection_intent', 'CLOSED', 'NOT_PAID');

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES ('collection_intent.closed', 'collection_intent', 1);

ALTER TABLE vr.collection_intent
  ADD COLUMN closed_at           timestamptz,
  ADD COLUMN closed_reason       text,
  ADD COLUMN closed_by_login     name,
  ADD COLUMN closed_by_person_id uuid REFERENCES vr.person,
  DROP CONSTRAINT collection_intent_state_check,
  ADD CONSTRAINT collection_intent_state_check CHECK (state IN ('ACCEPTED', 'CANCELLED', 'NOT_ASKED', 'DISPATCH_COMMITTED', 'ACKNOWLEDGED',
                                                                'UNKNOWN', 'PAID', 'NOT_PAID', 'CLOSED')),
  DROP CONSTRAINT collection_intent_check3,
  ADD CONSTRAINT collection_intent_ended CHECK (
    (ended_at IS NOT NULL) = (state IN ('CANCELLED', 'NOT_ASKED', 'PAID', 'NOT_PAID', 'CLOSED'))),
  -- Who closed it, when and why stays with it, whatever the processor says later.
  ADD CONSTRAINT collection_intent_closed CHECK (
    num_nonnulls(closed_at, closed_reason, closed_by_login, closed_by_person_id) IN (0, 4)
    AND (state <> 'CLOSED' OR closed_at IS NOT NULL) AND (closed_at IS NULL OR state IN ('CLOSED', 'PAID', 'NOT_PAID')));
COMMENT ON COLUMN vr.collection_intent.closed_reason IS 'Why a person no longer waits for an answer. The merchant is not told.';
-- Who may read a table may also read what is added to it. Who closed a request, and why, is for the staff (0012, 0020).
REVOKE SELECT ON vr.collection_intent FROM vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT (intent_id, tenant_id, perimeter_id, merchant_ref, amount, method, payer_ref, provider_execution_id, integration,
              authorization_epoch, open_until, state, sent_at, ended_at, created_at, updated_at, closed_at)
  ON vr.collection_intent TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
DROP TRIGGER guard ON vr.collection_intent;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.collection_intent FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('collection_intent:state', 'once:sent_at', 'ended_at', 'updated_at', 'once:closed_at', 'once:closed_reason',
                  'once:closed_by_login', 'once:closed_by_person_id');

-- ---------------------------------------------------------------------------------------------
-- What waits, and for whom
-- ---------------------------------------------------------------------------------------------

-- The requests of an account whose time is over and that have no end. That time says only that nobody asks the player any more.
CREATE FUNCTION vr.waiting_requests(b vr.book, p_at timestamptz, p_result interval, p_review interval) RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT 'REQUEST', 'collection_intent', x.intent_id, x.amount, 0::numeric, x.open_until, d.owner, d.action, d.until, h.source, h.received_at,
         jsonb_build_object('state', x.state, 'provider_execution_id', x.provider_execution_id, 'asked_at', vr.utc_text(x.sent_at))
    FROM (SELECT y.* FROM vr.collection_intent y
           WHERE y.tenant_id = (b).tenant_id AND y.perimeter_id = (b).perimeter_id
             AND y.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') AND y.open_until <= p_at
           UNION ALL
          SELECT y.* FROM vr.collection_intent y
           WHERE y.tenant_id = (b).tenant_id AND y.perimeter_id = (b).perimeter_id AND y.state = 'ACCEPTED' AND y.open_until <= p_at) x
    -- What the processor said of it last, and the books do not hold.
    LEFT JOIN LATERAL (SELECT y.source, y.received_at FROM vr.observation y
                        WHERE y.provider_execution_id = x.provider_execution_id AND y.authenticity = 'VERIFIED'
                        ORDER BY y.received_at DESC, y.observation_id LIMIT 1) h ON true,
         LATERAL (SELECT v.* FROM (VALUES
           (1, x.state = 'ACCEPTED' AND x.authorization_epoch = (SELECT e.current_epoch FROM vr.authority_epoch e),
                                              'gateway',        'EXPIRE',       x.open_until + p_result),
           (2, x.open_until + p_review > p_at, 'reconciliation', 'AWAIT_ANSWER', x.open_until + p_review),
           (3, true,                          'operations',     'INVESTIGATE',  x.open_until + p_review)
           ) AS v (line, holds, owner, action, until) WHERE v.holds ORDER BY v.line LIMIT 1) d
$$;

-- As in 0056, with the requests.
CREATE OR REPLACE FUNCTION vr.work_of_book(t vr.tenant, b vr.book, p_at timestamptz, p_result interval, p_review interval,
                                           p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH w AS MATERIALIZED (
    SELECT * FROM vr.waiting_payments(t, b, p_at, p_result, p_review)
    UNION ALL
    SELECT * FROM vr.waiting_money(b, p_at, p_review)
    UNION ALL
    SELECT * FROM vr.waiting_evidence((b).tenant_id, (b).perimeter_id, p_at, p_result, p_review)
    UNION ALL
    SELECT * FROM vr.waiting_cases(t, b, p_at, p_review)
    UNION ALL
    SELECT * FROM vr.waiting_requests(b, p_at, p_result, p_review)),
  books AS (SELECT jsonb_object_agg(a.name, coalesce(vr.balance_of((b).book_id, a.chart), 0)::text) AS held
              FROM (VALUES ('pending', 'M210'), ('held', 'M220'), ('in_flight', 'M230'), ('settling', 'M240'), ('frozen', 'M250'))
                AS a (name, chart)),
  items AS (SELECT jsonb_build_object(
                     'pending', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'COLLECTION'), 0)::text,
                     'held', (coalesce(sum(w.amount) FILTER (WHERE w.queue = 'NOT_SENT'), 0) + coalesce(sum(w.fee), 0))::text,
                     'in_flight', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'UNKNOWN_RESULT'), 0)::text,
                     -- An approved batch has taken nothing yet.
                     'settling', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'SETTLEMENT' AND w.facts->>'state' <> 'APPROVED'), 0)::text,
                     'frozen', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'FROZEN_FUNDS'), 0)::text) AS held,
                   count(*) AS n
              FROM w)
  SELECT jsonb_build_object(
    'book_id', (b).book_id, 'asset_id', (b).asset_id, 'restriction_state', (b).restriction_state,
    'not_available', books.held, 'explained', items.held, 'adds_up', books.held = items.held,
    'queues', (SELECT coalesce(jsonb_object_agg(q.queue, jsonb_build_object(
                                 'items', q.n, 'to_do', q.due, 'escalated', q.late, 'amount', q.amount::text, 'fee', q.fee::text)), '{}')
                 FROM (SELECT w.queue, count(*) AS n, count(*) FILTER (WHERE w.next_action NOT LIKE 'AWAIT%') AS due,
                              count(*) FILTER (WHERE w.escalate_at <= p_at) AS late, sum(w.fee) AS fee,
                              -- The stop of the merchant and the one of the book hold the same money.
                              coalesce(CASE w.queue WHEN 'STOPPED' THEN max(w.amount) ELSE sum(w.amount) END, 0) AS amount
                         FROM w GROUP BY w.queue) q),
    -- What somebody can do now comes first, then what more money hangs on, then what is due sooner.
    'items', (SELECT coalesce(jsonb_agg(vr.work_json(z.item, p_at) ORDER BY z.place), '[]')
                FROM (SELECT ROW(w.*)::vr.work_item AS item,
                             row_number() OVER (ORDER BY w.next_action LIKE 'AWAIT%', coalesce(w.amount, 0) + w.fee DESC,
                                                         w.escalate_at, w.waits_since, w.queue, w.subject_id) AS place
                        FROM w) z WHERE z.place <= p_limit),
    'more', greatest(items.n - p_limit, 0))
    FROM books, items
$$;

-- As in 0065, with the requests.
CREATE OR REPLACE FUNCTION vr.late_items(t vr.tenant, b vr.book, p_at timestamptz, p_result interval, p_review interval) RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT w.*
    FROM (SELECT * FROM vr.waiting_payments(t, b, p_at, p_result, p_review) WHERE (b).book_id IS NOT NULL
          UNION ALL
          SELECT * FROM vr.waiting_money(b, p_at, p_review) WHERE (b).book_id IS NOT NULL
          UNION ALL
          SELECT * FROM vr.waiting_evidence((b).tenant_id, (b).perimeter_id, p_at, p_result, p_review) WHERE (b).book_id IS NOT NULL
          UNION ALL
          SELECT * FROM vr.waiting_cases(t, b, p_at, p_review) WHERE (b).book_id IS NOT NULL
          UNION ALL
          SELECT * FROM vr.waiting_requests(b, p_at, p_result, p_review) WHERE (b).book_id IS NOT NULL
          UNION ALL
          -- 0045 tells of the channels, whatever their time.
          SELECT * FROM vr.waiting_beside_books(t, p_at, p_result, p_review, interval '1 second') WHERE (b).book_id IS NULL) w
   WHERE NOT vr.announced_elsewhere(ROW(w.*)::vr.work_item) AND vr.late_from(ROW(w.*)::vr.work_item, p_review) <= p_at
$$;

-- ---------------------------------------------------------------------------------------------
-- Nobody waits for an answer any more
-- ---------------------------------------------------------------------------------------------

-- As close_observation (0056) does it for evidence that nobody can act on: one person of operations, who says why. It decides nothing about
-- money, so one is enough.
CREATE FUNCTION vr_api.close_collection(p_intent_id uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['operations']); v_epoch bigint; x vr.collection_intent;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a reason of 3-500 characters is required';
  END IF;
  v_epoch := vr.lock_epoch();
  PERFORM vr.lock_tenant(c.tenant_id);
  x := vr.lock_intent(c.tenant_id, p_intent_id);
  IF x.state = 'CLOSED' THEN
    IF x.closed_reason <> p_reason OR x.closed_by_login <> session_user THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this request was already closed, for another reason or by somebody else';
    END IF;
    RETURN jsonb_build_object('intent_id', x.intent_id, 'state', x.state, 'replayed', true);
  END IF;
  IF x.ended_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('this request has ended: %s, and nobody waits for an answer', x.state);
  ELSIF x.state = 'ACCEPTED' AND x.authorization_epoch = v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'nobody has sent this request: the gateway ends it when its time is over';
  ELSIF clock_timestamp() < x.open_until THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the time of this request is not over: the player may still answer';
  END IF;
  UPDATE vr.collection_intent SET state = 'CLOSED', ended_at = clock_timestamp(), closed_at = clock_timestamp(), closed_reason = p_reason,
         closed_by_login = session_user, closed_by_person_id = c.person_id, updated_at = now() WHERE intent_id = x.intent_id;
  PERFORM vr.emit(c.tenant_id, 'collection_intent.closed', 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', 'CLOSED'));
  RETURN jsonb_build_object('intent_id', x.intent_id, 'state', 'CLOSED', 'replayed', false);
END $$;

-- As in 0071. What a gateway reports late about a request that was closed changes nothing: it says nothing of the player's money.
CREATE OR REPLACE FUNCTION vr_api.record_collection_outcome(p_intent_id uuid, p_outcome text) RETURNS jsonb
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
  IF x.state IN ('PAID', 'NOT_PAID', 'CLOSED') THEN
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

-- As in 0073, with the requests that were closed. Of a refusal that the processor may take back nobody can find out more: the merchant decides.
CREATE OR REPLACE FUNCTION vr.intent_told(x vr.collection_intent, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r record; v_status text; v_arrive boolean; v_next text;
BEGIN
  SELECT coalesce(sum(c.amount), 0) AS received,
         array_remove(ARRAY[CASE WHEN sum(c.amount) <> x.amount THEN 'AMOUNT' END, CASE WHEN bool_or(c.payer_ref <> x.payer_ref) THEN 'PAYER' END,
                            CASE WHEN count(*) > 1 THEN 'SEVERAL' END], NULL) AS differs
    INTO r FROM vr.collection c WHERE c.intent_id = x.intent_id;
  v_status := CASE
    WHEN x.state = 'ACCEPTED' AND x.authorization_epoch <> (SELECT e.current_epoch FROM vr.authority_epoch e) THEN 'UNKNOWN'
    WHEN x.state = 'ACCEPTED' AND p_at >= x.open_until THEN 'NOT_ASKED'
    WHEN x.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED') THEN 'ASKED'
    ELSE x.state END;
  v_arrive := CASE v_status WHEN 'NOT_PAID' THEN NOT vr.refusal_is_final(x) ELSE v_status IN ('ACCEPTED', 'ASKED', 'UNKNOWN', 'CLOSED') END;
  v_next := CASE
    WHEN v_status = 'PAID' THEN CASE WHEN r.differs = '{}' THEN 'NONE' ELSE 'CHECK_PAYMENT' END
    WHEN NOT v_arrive THEN 'ASK_AGAIN'
    WHEN v_status IN ('CLOSED', 'NOT_PAID') THEN 'DECIDE'
    WHEN v_status = 'ACCEPTED' THEN 'AWAIT_DISPATCH'
    WHEN v_status = 'ASKED' AND p_at < x.open_until THEN 'AWAIT_PLAYER'
    ELSE 'INVESTIGATE' END;
  RETURN jsonb_build_object(
    'intent_id', x.intent_id, 'merchant_ref', x.merchant_ref, 'recorded_at', vr.utc_text(x.created_at), 'amount', x.amount::text,
    'method', x.method, 'payer_ref', x.payer_ref, 'open_until', vr.utc_text(x.open_until), 'asked_at', vr.utc_text(x.sent_at),
    'status', v_status, 'received', r.received::text, 'differs', to_jsonb(r.differs), 'may_still_arrive', v_arrive,
    'next_action', v_next, 'next_action_by', CASE v_next WHEN 'ASK_AGAIN' THEN 'MERCHANT' WHEN 'CHECK_PAYMENT' THEN 'MERCHANT'
      WHEN 'DECIDE' THEN 'MERCHANT' WHEN 'AWAIT_PLAYER' THEN 'PLAYER' WHEN 'NONE' THEN NULL ELSE 'VOLUMERAIL' END);
END $$;

REVOKE ALL ON FUNCTION vr.waiting_requests(vr.book, timestamptz, interval, interval), vr_api.close_collection(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.close_collection(uuid, text) TO vr_rt_operations;
