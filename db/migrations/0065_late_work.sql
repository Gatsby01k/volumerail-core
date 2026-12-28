-- 0065 — What waits too long is announced, whatever it waits for
--
-- Source: the operations home, "Every item has an owner, amount/currency, source, evidence age, next safe action and escalation time"; the
-- reliability target, "Queue backlog, unknown-value ageing, source coverage and overdue settlement matter as much as HTTP uptime".
--
-- The work queue (0055) knows since when each item waits and when it is escalated, and tells it to whoever looks. Announced were only the
-- results, the holds, the settlements and the channels (0045) and the statements (0044). A payment that nobody sent, an approval whose
-- second person never came, a return, a fee, money of a player that nobody released, evidence that nobody asked about, a contradiction
-- and money of the bank without a settlement waited in silence.
--
--   * announce_late_work (purpose reconciliation, on the timer of check_overdue_work) writes a row of vr.late_work for each item that has
--     waited too long, and changes nothing else: time decides nothing about money. An item is told once, and again when something else has to
--     be done, or by somebody else, than when it was told last.
--   * One event tells of all new items of a queue in one check: how many are new and who has to act on them, how many are late in all, what
--     they come to, and since when the oldest waits. So a processor that stands still does not send a thousand events. book.work_overdue is
--     about an account, tenant.work_overdue about what waits beside the accounts.
--   * Too long is what the queue calls escalated. What has a deadline, the end of a hold or of an approval, is late when half of its time is
--     over, or after the review time if that is sooner: after the deadline nothing is left but to begin again.
--   * The oldest come first, at most p_limit of a queue in one check; the next check goes on. Each queue of each account has a limit of its
--     own, so many late items of one kind never keep back one of another.
--   * It takes no lock on an account, so no payment waits for it. An item that ends at the same moment can still be told.
--   * What 0044 and 0045 announce is not told a second time.

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('book.work_overdue', 'book', 1),
  ('tenant.work_overdue', 'tenant', 1);

CREATE TABLE vr.late_work (
  late_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES vr.tenant (tenant_id),
  book_id      uuid,
  queue        text NOT NULL,
  subject_type text NOT NULL,
  subject_id   uuid NOT NULL,
  waits_since  timestamptz NOT NULL,
  step         integer NOT NULL CHECK (step >= 1),
  owner        text NOT NULL,
  next_action  text NOT NULL,
  amount       numeric,
  fee          numeric NOT NULL,
  late_since   timestamptz NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The stop of the merchant stands in the queue of each of its accounts, and holds other money in each.
  CONSTRAINT late_work_step UNIQUE NULLS NOT DISTINCT (tenant_id, subject_id, queue, waits_since, step, book_id),
  CONSTRAINT late_work_waited CHECK (waits_since <= late_since AND late_since <= recorded_at)
);
COMMENT ON TABLE vr.late_work IS
  'What was announced because it waited too long: a row each time something else had to be done, or by somebody else. Not what 0044 and 0045 tell.';
COMMENT ON COLUMN vr.late_work.book_id IS
  'The account in whose queue it stood; none if it waited beside the accounts. No foreign key: that would lock the account until the check commits.';
-- As in 0054: a merchant excludes nothing, also while nobody has looked at the table.
ALTER TABLE vr.late_work ALTER COLUMN tenant_id SET (n_distinct = 1);
SELECT pg_restore_attribute_stats('schemaname', 'vr'::text, 'relname', 'late_work'::text, 'attname', 'tenant_id'::text, 'inherited', false,
                                  'null_frac', 0::real, 'avg_width', 16, 'n_distinct', 1::real);

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.late_work FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.late_work FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.late_work ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.late_work FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.late_work AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));

-- ---------------------------------------------------------------------------------------------
-- What is late
-- ---------------------------------------------------------------------------------------------

-- Since when an item of the queue waits too long.
CREATE FUNCTION vr.late_from(w vr.work_item, p_review interval) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT greatest((w).waits_since, CASE
           WHEN (w).queue = 'PROPOSAL' OR (w).next_action IN ('AWAIT_DISPATCH', 'APPROVE', 'CANCEL', 'COMMIT')
           THEN least((w).waits_since + p_review,
                      (w).waits_since + make_interval(secs => extract(epoch FROM (w).escalate_at - (w).waits_since)::double precision / 2))
           ELSE (w).escalate_at END)
$$;

-- check_statement_coverage (0044) tells of the statements; check_overdue_work (0045) of a missing result, a hold that is over, a settlement
-- past its due time and a channel that does not deliver.
CREATE FUNCTION vr.announced_elsewhere(w vr.work_item) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (w).queue IN ('STATEMENT', 'NOTIFICATION')
      OR (w).next_action IN ('RELEASE_HOLD', 'QUERY_RESULT', 'AWAIT_RESULT', 'AWAIT_RECEIPT')
      OR ((w).queue = 'SETTLEMENT' AND (w).next_action = 'INVESTIGATE')
$$;

-- Of what waits in an account, from the same functions as the queue (0055, 0056), whatever is late; without an account, what is late beside them.
CREATE FUNCTION vr.late_items(t vr.tenant, b vr.book, p_at timestamptz, p_result interval, p_review interval) RETURNS SETOF vr.work_item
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
          -- 0045 tells of the channels, whatever their time.
          SELECT * FROM vr.waiting_beside_books(t, p_at, p_result, p_review, interval '1 second') WHERE (b).book_id IS NULL) w
   WHERE NOT vr.announced_elsewhere(ROW(w.*)::vr.work_item) AND vr.late_from(ROW(w.*)::vr.work_item, p_review) <= p_at
$$;

-- ---------------------------------------------------------------------------------------------
-- Telling of it
-- ---------------------------------------------------------------------------------------------

-- Writes down what is new and tells of it with one event for each queue. Two checks at the same time never tell the same: the second one waits
-- for the first at the unique key, and then has nothing new. Both write in the order of the subjects, whatever seconds they were given.
CREATE FUNCTION vr.announce_late(p_tenant uuid, p_book uuid, p_late vr.work_item[], p_review interval, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_announced bigint := 0; v_late jsonb := '{}'; q record;
BEGIN
  FOR q IN
    WITH late AS MATERIALIZED (
      SELECT n.*, CASE WHEN n.news THEN row_number() OVER (PARTITION BY n.queue, n.news ORDER BY n.late_since, n.subject_id) END AS place
        FROM (SELECT w.*, vr.late_from(ROW(w.*)::vr.work_item, p_review) AS late_since, coalesce(x.step, 0) AS told_steps,
                     x.step IS NULL OR (x.owner, x.next_action) <> (w.owner, w.next_action) AS news
                FROM unnest(p_late) w
                -- What was told of it last.
                LEFT JOIN LATERAL (SELECT y.step, y.owner, y.next_action FROM vr.late_work y
                                    WHERE y.tenant_id = p_tenant AND y.subject_id = w.subject_id AND y.queue = w.queue
                                      AND y.waits_since = w.waits_since AND y.book_id IS NOT DISTINCT FROM p_book
                                    ORDER BY y.step DESC LIMIT 1) x ON true) n),
    told AS (
      INSERT INTO vr.late_work (tenant_id, book_id, queue, subject_type, subject_id, waits_since, step, owner, next_action, amount, fee, late_since)
      SELECT p_tenant, p_book, l.queue, l.subject_type, l.subject_id, l.waits_since, l.told_steps + 1, l.owner, l.next_action, l.amount, l.fee,
             l.late_since
        FROM late l WHERE l.place <= p_limit ORDER BY l.subject_id, l.queue
          ON CONFLICT ON CONSTRAINT late_work_step DO NOTHING
      RETURNING queue, owner, next_action),
    steps AS (SELECT t.queue, t.owner, t.next_action, count(*) AS new FROM told t GROUP BY t.queue, t.owner, t.next_action)
    SELECT l.queue, count(*) AS late, min(l.waits_since) AS since, sum(l.fee) AS fee,
           -- The stop of the merchant and the one of the account hold the same money, as in vr.work_of_book.
           CASE l.queue WHEN 'STOPPED' THEN max(l.amount) ELSE sum(l.amount) END AS amount,
           count(*) FILTER (WHERE l.place > p_limit) AS left_over,
           coalesce((SELECT sum(s.new) FROM steps s WHERE s.queue = l.queue), 0)::bigint AS new,
           (SELECT jsonb_agg(jsonb_build_object('owner', s.owner, 'next_action', s.next_action, 'new', s.new) ORDER BY s.owner, s.next_action)
              FROM steps s WHERE s.queue = l.queue) AS steps
      FROM late l GROUP BY l.queue ORDER BY l.queue
  LOOP
    v_announced := v_announced + q.new;
    v_late := v_late || jsonb_build_object(q.queue, jsonb_build_object(
      'count', q.late, 'amount', q.amount::text, 'fee', q.fee::text, 'waiting_since', vr.utc_text(q.since), 'left_for_the_next', q.left_over));
    IF q.new > 0 THEN
      PERFORM vr.emit(p_tenant, CASE WHEN p_book IS NULL THEN 'tenant.work_overdue' ELSE 'book.work_overdue' END,
                      CASE WHEN p_book IS NULL THEN 'tenant' ELSE 'book' END, coalesce(p_book, p_tenant),
                      jsonb_build_object('queue', q.queue, 'new', q.new, 'steps', q.steps, 'late', q.late, 'amount', q.amount::text,
                                         'fee', q.fee::text, 'waiting_since', vr.utc_text(q.since)));
    END IF;
  END LOOP;
  RETURN jsonb_build_object('announced', v_announced, 'late', v_late);
END $$;

CREATE FUNCTION vr_api.announce_late_work(
  p_result_seconds integer DEFAULT 300, p_review_seconds integer DEFAULT 86400, p_limit integer DEFAULT 100
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  t vr.tenant; b vr.book; v_books jsonb := '[]'; v_at timestamptz := clock_timestamp(); v_result interval; v_review interval;
BEGIN
  IF p_result_seconds IS NULL OR p_result_seconds NOT BETWEEN 1 AND 604800
     OR p_review_seconds IS NULL OR p_review_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'what waits is late after 1-604800 seconds';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one check tells of at most 1-1000 items of a queue';
  END IF;
  v_result := make_interval(secs => p_result_seconds); v_review := make_interval(secs => p_review_seconds);
  SELECT * INTO STRICT t FROM vr.tenant x WHERE x.tenant_id = c.tenant_id;
  FOR b IN SELECT * FROM vr.book x WHERE x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING' ORDER BY x.book_id LOOP
    v_books := v_books || (jsonb_build_object('book_id', b.book_id) || vr.announce_late(c.tenant_id, b.book_id, ARRAY(
      SELECT ROW(w.*)::vr.work_item FROM vr.late_items(t, b, v_at, v_result, v_review) w), v_review, p_limit));
  END LOOP;
  RETURN jsonb_build_object('as_of', vr.utc_text(v_at), 'books', v_books, 'beside_books', vr.announce_late(c.tenant_id, NULL, ARRAY(
    SELECT ROW(w.*)::vr.work_item FROM vr.late_items(t, NULL, v_at, v_result, v_review) w), v_review, p_limit));
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.late_work FROM PUBLIC;
GRANT SELECT ON vr.late_work TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations, vr_rt_finance;
REVOKE ALL ON FUNCTION
  vr.late_from(vr.work_item, interval), vr.announced_elsewhere(vr.work_item),
  vr.late_items(vr.tenant, vr.book, timestamptz, interval, interval),
  vr.announce_late(uuid, uuid, vr.work_item[], interval, integer), vr_api.announce_late_work(integer, integer, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.announce_late_work(integer, integer, integer) TO vr_rt_reconciliation;

-- What is late when this is applied is told by the first check.
