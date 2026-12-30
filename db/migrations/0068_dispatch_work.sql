-- 0068: the kernel says what a gateway has to do.
--
-- Source: the foundation's "Execution gateway alone accesses outbound provider credentials", "non-idempotent POSTs have no blind
-- automatic replay" and "Every item has an owner, amount/currency, source, evidence age, next safe action and escalation time".
--
-- Whether one payment may go out was the kernel's to say from the beginning (commit_dispatch, authorize_send). Which payments wait
-- for a gateway it did not say. So each gateway had to read the tables and to know what makes a payment ready: that nobody has to
-- approve it any more, that its hold is not over, that a payment without a report was left behind and may be in doubt. That is the
-- same rule a second time, in a program outside of the kernel. And what a login reads for itself is planned as the server likes it:
-- one plan for everybody (0054) and no compiler (0067) hold for commands.
--
-- dispatch_work names the payments of one account for which a command of the gateway has something to do now, and which command:
--
--   SEND          commit_dispatch hands it out for the first time;
--   SEND_AGAIN    it is in doubt, and authorize_send still permits the same request once more (0048). A gateway asks the processor first;
--   REPORT        it was handed out, and nobody said what became of the request: record_dispatch_outcome;
--   RELEASE_HOLD  its time was over before it was sent: expire_hold gives the money back.
--
-- It decides nothing. Each command asks everything again under its locks, and what it asks is what counts. A payment that is not named
-- is one that its command would refuse, whatever the reason is, or that a gateway has taken a moment ago. The queues of operations (0055)
-- and of the merchant (0060) show what the others wait for.

-- What is held, that which ends first before the rest; and what was sent and has no end, in the order in which it was sent. Both as in
-- 0051, where nobody asked for an order.
DROP INDEX vr.reservation_held;
CREATE INDEX reservation_held ON vr.reservation (tenant_id, book_id, expires_at, reservation_id) WHERE principal_state = 'HELD';
DROP INDEX vr.execution_instruction_open;
CREATE INDEX execution_instruction_open ON vr.execution_instruction (tenant_id, book_id, state, dispatch_committed_at, instruction_id)
  WHERE state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN');

-- What waits for a gateway in one account at p_at: at most p_limit payments for each of the four, without those in p_leave. One that was
-- committed until p_left_until and not reported counts as left behind. Of those in doubt only the ones committed after p_from (and p_id).
CREATE FUNCTION vr.dispatch_work_of_book(t vr.tenant, b vr.book, p_at timestamptz, p_left_until timestamptz, p_leave uuid[],
                                         p_from timestamptz, p_id uuid, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_closed text[] := vr.closed_by(t, b, p_at);
  v_open boolean := v_closed = '{}';
  v vr.integration_version := vr.integration_in_force(b.perimeter_id);
  v_epoch bigint := (SELECT e.current_epoch FROM vr.authority_epoch e);
  -- The last restore whose receipts are not complete: the lost database may have sent every payment of before (0008).
  v_lost bigint := (SELECT max(r.recovery_epoch) FROM vr.recovery r WHERE r.completed_at IS NULL);
  -- When the last complete statement began. What was reported of a debit since then stops the payment (0046).
  v_shown timestamptz := (vr.statements_complete(b.perimeter_id)).last_from;
  v_payments jsonb; v_more jsonb;
BEGIN
  -- Each part takes the payments in its order from an index and ends after so many. What is easy to know is asked of them first: there may
  -- be many that a command would refuse, and whether the money of one has moved takes a hundred times as long.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'instruction_id', y.instruction_id, 'provider_execution_id', y.provider_execution_id, 'next_action', y.next_action,
                    'until', vr.utc_text(y.until)) ORDER BY y.next_action, y.place) FILTER (WHERE y.place <= p_limit), '[]'),
         coalesce(jsonb_agg(DISTINCT y.next_action) FILTER (WHERE y.place > p_limit), '[]')
    INTO v_payments, v_more
    FROM (SELECT x.*, row_number() OVER (PARTITION BY x.next_action ORDER BY x.due, x.instruction_id) AS place
            FROM (
      (SELECT 'RELEASE_HOLD' AS next_action, i.instruction_id, i.provider_execution_id, h.expires_at AS due, NULL::timestamptz AS until
         FROM (SELECT r.order_id, r.expires_at, r.reservation_id FROM vr.reservation r
                WHERE r.tenant_id = b.tenant_id AND r.book_id = b.book_id AND r.principal_state = 'HELD' AND r.expires_at <= p_at
                ORDER BY r.expires_at, r.reservation_id OFFSET 0) h
         CROSS JOIN LATERAL (SELECT x.* FROM vr.execution_instruction x
                              WHERE x.order_id = h.order_id AND x.instruction_id <> ALL (p_leave)
                                AND coalesce(x.authorization_epoch >= v_lost, true) OFFSET 0) i
        ORDER BY h.expires_at, h.reservation_id LIMIT p_limit + 1)
      UNION ALL
      -- The step that the queue and the status of the payment give it (0055). A payment from before 0048 names no integration.
      (SELECT 'SEND', (h.i).instruction_id, (h.i).provider_execution_id, h.expires_at, h.expires_at
         FROM (SELECT r, x.i, r.expires_at, r.reservation_id FROM vr.reservation r
               CROSS JOIN LATERAL (SELECT i FROM vr.execution_instruction i
                                    WHERE i.order_id = r.order_id AND i.instruction_id <> ALL (p_leave) AND i.authorization_epoch = v_epoch
                                      AND coalesce(i.integration = v.integration, true) OFFSET 0) x
                WHERE v_open AND r.tenant_id = b.tenant_id AND r.book_id = b.book_id AND r.principal_state = 'HELD' AND r.expires_at > p_at
                  AND NOT EXISTS (SELECT 1 FROM vr.payout_review w WHERE w.order_id = r.order_id AND w.approved_at IS NULL OFFSET 0)
                ORDER BY r.expires_at, r.reservation_id OFFSET 0) h
         CROSS JOIN LATERAL (SELECT o FROM vr.payment_order o WHERE o.order_id = (h.r).order_id OFFSET 0) o
        WHERE vr.next_step(o.o, h.i, h.r, b, v.integration, p_at) = 'AWAIT_DISPATCH'
        ORDER BY h.expires_at, h.reservation_id LIMIT p_limit + 1)
      UNION ALL
      -- Committed by a gateway that died before the request was handed out to it: nothing has left.
      (SELECT 'SEND', c.instruction_id, (c.i).provider_execution_id, c.dispatch_committed_at, NULL
         FROM (SELECT i, i.dispatch_committed_at, i.instruction_id FROM vr.execution_instruction i
                WHERE v_open AND i.tenant_id = b.tenant_id AND i.book_id = b.book_id AND i.state = 'DISPATCH_COMMITTED'
                  AND i.dispatch_committed_at <= p_left_until AND i.instruction_id <> ALL (p_leave)
                  AND i.authorization_epoch = v_epoch AND coalesce(i.integration = v.integration, true)
                  AND NOT EXISTS (SELECT 1 FROM vr.send_authorization a WHERE a.instruction_id = i.instruction_id OFFSET 0)
                ORDER BY i.dispatch_committed_at, i.instruction_id OFFSET 0) c
        WHERE NOT vr.payment_moved(c.i) AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      (SELECT 'REPORT', c.instruction_id, c.provider_execution_id, c.dispatch_committed_at, NULL
         FROM (SELECT i.instruction_id, i.provider_execution_id, i.dispatch_committed_at FROM vr.execution_instruction i
                WHERE i.tenant_id = b.tenant_id AND i.book_id = b.book_id AND i.state = 'DISPATCH_COMMITTED'
                  AND i.dispatch_committed_at <= p_left_until AND i.instruction_id <> ALL (p_leave)
                ORDER BY i.dispatch_committed_at, i.instruction_id OFFSET 0) c
         CROSS JOIN LATERAL (SELECT 1 FROM vr.send_authorization a WHERE a.instruction_id = c.instruction_id OFFSET 0) a
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      (SELECT 'SEND_AGAIN', c.instruction_id, (c.i).provider_execution_id, c.dispatch_committed_at, c.until
         FROM (SELECT i, i.dispatch_committed_at, i.instruction_id, a.until
                 FROM vr.execution_instruction i
                CROSS JOIN LATERAL (SELECT x.authorized_at + make_interval(secs => v.resend_seconds) AS until
                                      FROM vr.send_authorization x WHERE x.instruction_id = i.instruction_id OFFSET 0) a
                WHERE v_open AND v.guarantees->>'SAME_REQUEST_ONCE' = 'YES' AND p_at < a.until
                  AND i.tenant_id = b.tenant_id AND i.book_id = b.book_id AND i.state = 'UNKNOWN' AND i.instruction_id <> ALL (p_leave)
                  AND (i.dispatch_committed_at, i.instruction_id) > (p_from, p_id)
                  AND i.authorization_epoch = v_epoch AND coalesce(i.integration = v.integration, true)
                  -- The processor says that it was executed, and no statement has shown since then that it was not.
                  AND NOT EXISTS (SELECT 1 FROM vr.observation x
                                   WHERE x.tenant_id = i.tenant_id AND x.provider_execution_id = i.provider_execution_id
                                     AND x.perimeter_id = i.perimeter_id AND x.assertion = 'EXECUTED'
                                     AND coalesce(x.received_at >= v_shown, true) OFFSET 0)
                ORDER BY i.dispatch_committed_at, i.instruction_id OFFSET 0) c
        WHERE NOT vr.payment_moved(c.i) AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)) x) y;
  RETURN jsonb_build_object('book_id', b.book_id, 'closed_by', to_jsonb(v_closed), 'payments', v_payments, 'more', v_more);
END $$;

-- The other steps are done once a gateway has taken them. A payment in doubt may be with the processor and stay in doubt for hours, and
-- those behind it would never be asked about. So a gateway goes on behind the last one that it was told of (p_again_after).
CREATE FUNCTION vr_api.dispatch_work(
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
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a payment without a report counts as left behind after 0-86400 seconds';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one answer names at most 1-1000 payments for each command';
  END IF;
  IF p_leave IS NULL OR array_position(p_leave, NULL) IS NOT NULL OR cardinality(p_leave) > 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a gateway leaves out at most 1000 payments, and names each of them';
  END IF;
  SELECT * INTO STRICT t FROM vr.tenant x WHERE x.tenant_id = c.tenant_id;
  SELECT * INTO b FROM vr.book x WHERE x.perimeter_id = p_perimeter_id AND x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'funding perimeter is not in the caller''s scope';
  END IF;
  IF p_again_after IS NOT NULL THEN
    SELECT i.dispatch_committed_at, i.instruction_id INTO v_from, v_id FROM vr.execution_instruction i
     WHERE i.instruction_id = p_again_after AND i.tenant_id = c.tenant_id AND i.book_id = b.book_id AND i.dispatch_committed_at IS NOT NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'a gateway goes on behind a payment of this account that was sent';
    END IF;
  END IF;
  RETURN jsonb_build_object('as_of', vr.utc_text(v_at))
         || vr.dispatch_work_of_book(t, b, v_at, v_at - make_interval(secs => p_left_after_seconds), p_leave, v_from, v_id, p_limit);
END $$;

REVOKE ALL ON FUNCTION vr.dispatch_work_of_book(vr.tenant, vr.book, timestamptz, timestamptz, uuid[], timestamptz, uuid, integer),
                       vr_api.dispatch_work(uuid, uuid[], integer, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.dispatch_work(uuid, uuid[], integer, integer, uuid) TO vr_rt_gateway;
