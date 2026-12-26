-- 0045 — What waits too long. A payment without a result, a hold that nobody released, a settlement past its due time and a
-- channel that does not deliver are announced. Nothing else happens to them: time decides nothing about money.
--
-- Source: the reliability target, "Queue backlog, unknown-value ageing, source coverage and overdue settlement matter as much
-- as HTTP uptime" and "Unknown payout age >5 minutes is a proposed investigation trigger, not a declaration of failure"; the
-- merchant settlement workflow, "Partial receipt shows remaining amount; no batch-wide success on one receipt; overdue
-- residual value"; the unknown execution workflow, "Clear 'may have paid'"; staffing, "Automated monitoring can page, pause
-- and collect evidence"; the failure rules, which forbid "time-based failure or hold release". Source coverage is 0044's.
--
-- Before this migration each of these waited in silence. A gateway that died after it was allowed to send left a payment in
-- DISPATCH_COMMITTED for good, and nobody was told. A batch past its due time showed its remainder to whoever looked.
--
--   * check_overdue_work (purpose reconciliation, on a timer; the foundation proposes a "one-minute monitoring interval")
--     looks at every servicing book and every active channel of the tenant. It changes no payment, hold, batch or journal.
--   * RESULT: a payment or refund that was committed for dispatch and is neither executed nor proven not executed, whatever
--     the gateway heard since. It waits since the commitment: an acknowledgement or another poll does not start the time
--     again. After p_result_seconds, 300 by default, order.result_overdue says so. The payment may have been paid; the event
--     says whether its send was ever authorized. One whose execution was taken back (0042) waits again since then.
--   * HOLD: a hold that expired and was not released for as long. It can no longer be dispatched and still takes the money
--     from what is available: order.hold_overdue.
--   * SETTLEMENT: an approved batch whose due time passed and whose bank receipts do not cover it, committed or not:
--     settlement_batch.overdue, with what remains.
--   * Each of these is announced once, by one row of vr.overdue_alert, oldest first and at most p_limit in one call; the rest
--     comes with the next call. A book with news is locked and looked at again, so nothing is announced after its end.
--   * A channel is BEHIND when an event has waited for p_delivery_seconds, 900 by default, or when it gave up on one and has
--     delivered nothing since; otherwise it is CURRENT. notification_channel.backlog_changed announces a change of that, and
--     more events that were given up while it is CURRENT, with their number: the receiver then reads the current state. This
--     event does not count in the backlog of any channel, or a channel that fails would announce itself for ever.
--
-- The seconds are the caller's, because the check decides nothing: the monitoring knows how long its provider takes. The
-- defaults are the foundation's five minutes for a result and the kernel's own fifteen for a delivery.
--
-- Not here: who answers, and the time until somebody does; a fee that stays unresolved, a collection that stays provisional, a
-- proposal or a case that waits for a person; calendars. If nothing calls the check, nothing is announced.

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('order.result_overdue', 'payment_order', 1),
  ('order.hold_overdue', 'payment_order', 1),
  ('settlement_batch.overdue', 'settlement_batch', 1),
  ('notification_channel.backlog_changed', 'notification_channel', 1);

-- ---------------------------------------------------------------------------------------------
-- Payments, holds and settlements
-- ---------------------------------------------------------------------------------------------

-- Without its time an instruction in flight would wait for ever unseen. Every command that commits one sets it.
ALTER TABLE vr.execution_instruction ADD CONSTRAINT execution_instruction_committed
  CHECK ((dispatch_committed_at IS NULL) = (state IN ('PREPARED', 'CANCELLED_BEFORE_DISPATCH')));

-- The orders that still wait for something, among all that ever were.
CREATE INDEX payment_order_open ON vr.payment_order (book_id)
  WHERE state IN ('RESERVED', 'DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN');

ALTER TABLE vr.settlement_batch ADD CONSTRAINT settlement_batch_book UNIQUE (tenant_id, book_id, batch_id);

CREATE TABLE vr.overdue_alert (
  alert_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  book_id       uuid NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('RESULT', 'HOLD', 'SETTLEMENT')),
  order_id      uuid,
  batch_id      uuid,
  amount        numeric(38,0) NOT NULL CHECK (amount > 0),
  waiting_since timestamptz NOT NULL,
  recorded_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT overdue_alert_subject CHECK (num_nonnulls(order_id, batch_id) = 1
                                          AND (kind = 'SETTLEMENT') = (batch_id IS NOT NULL)),
  CONSTRAINT overdue_alert_waited CHECK (waiting_since <= recorded_at),
  CONSTRAINT overdue_alert_order UNIQUE (order_id, kind, waiting_since),
  CONSTRAINT overdue_alert_batch UNIQUE (batch_id),
  FOREIGN KEY (tenant_id, book_id, order_id) REFERENCES vr.payment_order (tenant_id, book_id, order_id),
  FOREIGN KEY (tenant_id, book_id, batch_id) REFERENCES vr.settlement_batch (tenant_id, book_id, batch_id)
);
COMMENT ON TABLE vr.overdue_alert IS
  'What was announced: a payment without a result, a hold that was not released or a settlement past its due time, once each. It decides nothing about the payment, the hold or the settlement.';
COMMENT ON COLUMN vr.overdue_alert.waiting_since IS
  'RESULT: the commitment for dispatch, or the correction that took its execution back. HOLD: the expiry of the hold. SETTLEMENT: the due time of the batch.';

-- What is overdue in a book at p_at, and whether it was announced.
CREATE FUNCTION vr.overdue_work(p_book uuid, p_at timestamptz, p_result_seconds integer)
RETURNS TABLE (kind text, order_id uuid, batch_id uuid, amount numeric, waiting_since timestamptz, facts jsonb,
               announced boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT w.kind, w.order_id, w.batch_id, w.amount, w.since, w.facts,
         CASE WHEN w.kind = 'SETTLEMENT' THEN EXISTS (SELECT 1 FROM vr.overdue_alert a WHERE a.batch_id = w.batch_id)
              ELSE EXISTS (SELECT 1 FROM vr.overdue_alert a
                            WHERE a.order_id = w.order_id AND a.kind = w.kind AND a.waiting_since = w.since) END
    FROM (SELECT 'RESULT' AS kind, o.order_id, NULL::uuid AS batch_id, o.amount, s.since, make_interval(secs => p_result_seconds) AS after,
                 jsonb_build_object('state', o.state, 'waiting_since', vr.utc_text(s.since), 'send_authorized',
                                    EXISTS (SELECT 1 FROM vr.send_authorization z WHERE z.instruction_id = i.instruction_id)) AS facts
            FROM vr.payment_order o
            JOIN vr.execution_instruction i ON i.order_id = o.order_id,
                 LATERAL (SELECT greatest(i.dispatch_committed_at,
                                          (SELECT max(k.corrected_at) FROM vr.debit_correction k
                                            WHERE k.instruction_id = i.instruction_id AND k.original_class = 'EXECUTION'))
                                   AS since) s
           WHERE o.book_id = p_book AND o.state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN')
          UNION ALL
          SELECT 'HOLD', o.order_id, NULL, r.principal_amount + r.fee_cap, r.expires_at, make_interval(secs => p_result_seconds),
                 jsonb_build_object('expired_at', vr.utc_text(r.expires_at))
            FROM vr.payment_order o
            JOIN vr.reservation r ON r.order_id = o.order_id
           WHERE o.book_id = p_book AND o.state = 'RESERVED'
          UNION ALL
          SELECT 'SETTLEMENT', NULL, b.batch_id, b.total - b.discharged_total, b.due_at, make_interval(),
                 jsonb_build_object('state', b.state, 'total', b.total::text, 'due_at', vr.utc_text(b.due_at))
            FROM vr.book x
            JOIN vr.settlement_batch b ON b.tenant_id = x.tenant_id AND b.book_id = x.book_id
           WHERE x.book_id = p_book AND b.state IN ('APPROVED', 'COMMITTED', 'PARTIAL')) w
   WHERE w.since + w.after <= p_at
$$;

-- How much of each kind is overdue, how much money that is, and since when the oldest waits.
CREATE FUNCTION vr.overdue_totals(p_book uuid, p_at timestamptz, p_result_seconds integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_object_agg(t.kind, jsonb_build_object('count', t.n, 'amount', t.amount::text, 'since', vr.utc_text(t.since),
                                                     'not_announced', t.unheard))
    FROM (SELECT k.kind, count(w.kind) AS n, coalesce(sum(w.amount), 0) AS amount, min(w.waiting_since) AS since,
                 count(w.kind) FILTER (WHERE NOT w.announced) AS unheard
            FROM (VALUES ('RESULT'), ('HOLD'), ('SETTLEMENT')) AS k (kind)
            LEFT JOIN vr.overdue_work(p_book, p_at, p_result_seconds) w ON w.kind = k.kind
           GROUP BY k.kind) t
$$;

-- ---------------------------------------------------------------------------------------------
-- Channels
-- ---------------------------------------------------------------------------------------------

-- What a channel did not deliver, and when it last delivered something: read at every check.
CREATE INDEX notification_delivery_undelivered ON vr.notification_delivery (channel_id) WHERE state <> 'DELIVERED';
CREATE INDEX notification_delivery_delivered ON vr.notification_delivery (channel_id, delivered_at) WHERE state = 'DELIVERED';

CREATE TABLE vr.channel_backlog_change (
  channel_id    uuid NOT NULL,
  change_no     integer NOT NULL CHECK (change_no > 0),
  tenant_id     uuid NOT NULL,
  level         text NOT NULL CHECK (level IN ('CURRENT', 'BEHIND')),
  waiting       integer NOT NULL CHECK (waiting >= 0),
  waiting_since timestamptz,
  given_up      integer NOT NULL CHECK (given_up >= 0),
  recorded_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (channel_id, change_no),
  CHECK ((waiting = 0) = (waiting_since IS NULL)),
  CHECK (level = 'CURRENT' OR waiting + given_up > 0),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES vr.notification_channel (tenant_id, channel_id)
);
COMMENT ON TABLE vr.channel_backlog_change IS
  'What was announced: a channel fell BEHIND, is CURRENT again, or gave up on more events while it was CURRENT. The numbers leave out these announcements themselves.';

-- Where each active channel of a tenant stands at p_at, or one of them.
CREATE FUNCTION vr.channel_backlog(p_tenant uuid, p_channel uuid, p_at timestamptz, p_delivery_seconds integer)
RETURNS TABLE (channel_id uuid, name text, level text, waiting integer, waiting_since timestamptz, given_up integer)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ch.channel_id, ch.name,
         CASE WHEN d.waiting_since + make_interval(secs => p_delivery_seconds) <= p_at THEN 'BEHIND'
              WHEN d.given_up > 0 AND NOT EXISTS (SELECT 1 FROM vr.notification_delivery x
                                                   WHERE x.channel_id = ch.channel_id AND x.state = 'DELIVERED'
                                                     AND x.delivered_at > d.given_up_at) THEN 'BEHIND'
              ELSE 'CURRENT' END,
         d.waiting, d.waiting_since, d.given_up
    FROM vr.notification_channel ch,
         LATERAL (SELECT count(*) FILTER (WHERE x.state = 'PENDING')::integer AS waiting,
                         min(x.created_at) FILTER (WHERE x.state = 'PENDING') AS waiting_since,
                         count(*) FILTER (WHERE x.state = 'DEAD')::integer AS given_up, max(x.dead_at) AS given_up_at
                    FROM vr.notification_delivery x JOIN vr.outbox o ON o.event_id = x.event_id
                   WHERE x.channel_id = ch.channel_id AND x.state <> 'DELIVERED'
                     AND o.event_type <> 'notification_channel.backlog_changed') d
   WHERE ch.tenant_id = p_tenant AND ch.state = 'ACTIVE' AND (p_channel IS NULL OR ch.channel_id = p_channel)
$$;

-- Whether this was not announced yet. While a channel is BEHIND, more events that it gives up on are no news.
CREATE FUNCTION vr.backlog_is_news(p_channel uuid, p_level text, p_given_up integer) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce((SELECT x.level <> p_level OR (p_level = 'CURRENT' AND p_given_up > x.given_up)
                     FROM vr.channel_backlog_change x WHERE x.channel_id = p_channel ORDER BY x.change_no DESC LIMIT 1),
                  p_level = 'BEHIND' OR p_given_up > 0)
$$;

-- ---------------------------------------------------------------------------------------------
-- The check
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.check_overdue_work(p_result_seconds integer DEFAULT 300, p_delivery_seconds integer DEFAULT 900,
                                          p_limit integer DEFAULT 100) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  v_book uuid; w record; v_left integer := p_limit; v_announced integer; v_books jsonb := '[]';
  v record; x vr.channel_backlog_change; v_channels jsonb := '[]';
BEGIN
  IF p_result_seconds IS NULL OR p_result_seconds NOT BETWEEN 1 AND 604800
     OR p_delivery_seconds IS NULL OR p_delivery_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'what waits is overdue after 1-604800 seconds';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one check announces at most 1-1000 payments and settlements';
  END IF;

  FOR v_book IN SELECT b.book_id FROM vr.book b
                 WHERE b.tenant_id = c.tenant_id AND b.book_class = 'SERVICING' ORDER BY b.book_id LOOP
    v_announced := 0;
    IF v_left > 0 AND EXISTS (SELECT 1 FROM vr.overdue_work(v_book, clock_timestamp(), p_result_seconds) y
                               WHERE NOT y.announced) THEN
      -- Only a book with news is locked, and looked at again: a result, a receipt or another check may have come first.
      PERFORM vr.lock_servicing_book(c.tenant_id, v_book);
      FOR w IN SELECT * FROM vr.overdue_work(v_book, clock_timestamp(), p_result_seconds) y WHERE NOT y.announced
                ORDER BY y.waiting_since, coalesce(y.order_id, y.batch_id) LIMIT v_left LOOP
        INSERT INTO vr.overdue_alert (tenant_id, book_id, kind, order_id, batch_id, amount, waiting_since)
        VALUES (c.tenant_id, v_book, w.kind, w.order_id, w.batch_id, w.amount, w.waiting_since);
        IF w.kind = 'SETTLEMENT' THEN
          PERFORM vr.emit(c.tenant_id, 'settlement_batch.overdue', 'settlement_batch', w.batch_id,
                          jsonb_build_object('batch_id', w.batch_id, 'book_id', v_book, 'remaining', w.amount::text) || w.facts);
        ELSE
          PERFORM vr.emit(c.tenant_id, CASE w.kind WHEN 'HOLD' THEN 'order.hold_overdue' ELSE 'order.result_overdue' END,
                          'payment_order', w.order_id,
                          jsonb_build_object('order_id', w.order_id, 'book_id', v_book, 'amount', w.amount::text) || w.facts);
        END IF;
        v_announced := v_announced + 1;
      END LOOP;
      v_left := v_left - v_announced;
    END IF;
    v_books := v_books || jsonb_build_object('book_id', v_book, 'announced', v_announced, 'overdue',
                                             vr.overdue_totals(v_book, clock_timestamp(), p_result_seconds));
  END LOOP;

  FOR v IN SELECT * FROM vr.channel_backlog(c.tenant_id, NULL, clock_timestamp(), p_delivery_seconds) y ORDER BY y.channel_id LOOP
    x := NULL;
    IF vr.backlog_is_news(v.channel_id, v.level, v.given_up) THEN
      -- FOR NO KEY UPDATE, as in 0019: the deliveries of events recorded at the same time keep their reference to the channel.
      PERFORM 1 FROM vr.notification_channel ch WHERE ch.channel_id = v.channel_id FOR NO KEY UPDATE;
      SELECT * INTO v FROM vr.channel_backlog(c.tenant_id, v.channel_id, clock_timestamp(), p_delivery_seconds);
      -- One that was disabled meanwhile has no backlog.
      CONTINUE WHEN NOT FOUND;
      IF vr.backlog_is_news(v.channel_id, v.level, v.given_up) THEN
        INSERT INTO vr.channel_backlog_change (channel_id, change_no, tenant_id, level, waiting, waiting_since, given_up)
        SELECT v.channel_id, coalesce(max(y.change_no), 0) + 1, c.tenant_id, v.level, v.waiting, v.waiting_since, v.given_up
          FROM vr.channel_backlog_change y WHERE y.channel_id = v.channel_id
        RETURNING * INTO x;
        PERFORM vr.emit(c.tenant_id, 'notification_channel.backlog_changed', 'notification_channel', x.channel_id,
                        jsonb_build_object('channel_id', x.channel_id, 'name', v.name, 'change_no', x.change_no, 'level', x.level,
                                           'waiting', x.waiting, 'waiting_since', vr.utc_text(x.waiting_since),
                                           'given_up', x.given_up));
      END IF;
    END IF;
    v_channels := v_channels || jsonb_build_object('channel_id', v.channel_id, 'name', v.name, 'level', v.level,
                                                   'waiting', v.waiting, 'waiting_since', vr.utc_text(v.waiting_since),
                                                   'given_up', v.given_up, 'announced', x.change_no IS NOT NULL);
  END LOOP;
  RETURN jsonb_build_object('books', v_books, 'channels', v_channels);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The announcements are history; each tenant reads its own
-- ---------------------------------------------------------------------------------------------

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.overdue_alert
  FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.overdue_alert
  FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.overdue_alert ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.overdue_alert FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.overdue_alert AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.channel_backlog_change
  FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.channel_backlog_change
  FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.channel_backlog_change ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.channel_backlog_change FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.channel_backlog_change AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.overdue_alert, vr.channel_backlog_change FROM PUBLIC;
GRANT SELECT ON vr.overdue_alert, vr.channel_backlog_change TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                                               vr_rt_operations, vr_rt_finance;
REVOKE EXECUTE ON FUNCTION
  vr.overdue_work(uuid, timestamptz, integer),
  vr.overdue_totals(uuid, timestamptz, integer),
  vr.channel_backlog(uuid, uuid, timestamptz, integer),
  vr.backlog_is_news(uuid, text, integer),
  vr_api.check_overdue_work(integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.check_overdue_work(integer, integer, integer) TO vr_rt_reconciliation;
