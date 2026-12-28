-- 0064 — How many payments succeed, and of how many
--
-- Source: the product architecture, "The metric 'payment success' uses a declared denominator: eligible submitted orders, financial
-- execution confirmed, and separately reconciled/settled orders. Invalid customer requests and provider outages must not be silently
-- removed to improve a marketing percentage."
--
-- Until 0064 whoever wanted that figure had to count the payments one by one, and nothing said what to divide by.
--
--   * payment_figures (purpose api, scope read) shows for each account of the caller how many payouts and how many refunds the kernel
--     accepted in a period of at most 366 days and on each day of it, and what became of them.
--   * They add up. What was accepted was cancelled, or was not sent yet, or was sent. What was sent was executed, or was proven not
--     executed, or has no clear answer. So a payment that somebody withdrew and one that the processor never answered stay in the figure.
--     The kernel tells no percentage: whoever makes one sees what it is of.
--   * A payment belongs to the day (UTC) on which these books accepted it, for ever. What became of it can still change, so the figures
--     of a past day can change. How many were accepted on that day cannot.
--   * What came back of the executed ones is told beside them and is not taken off: the money had been paid.
--   * The executed ones are told apart by what the processor's complete statements say: they show them as the books have them, or they
--     contradict them, or they do not reach every execution of that day yet. A day is compared as a whole.
--   * After a restore there is no answer before the tenant has resumed (VR423), as in 0046, 0059 to 0061 and 0063.
--
-- Not here: a request that the kernel refused. It never was a payment, and nothing is written about it. And what players pay: the
-- kernel hears of a collection once it is there, and of none that failed.

-- ---------------------------------------------------------------------------------------------
-- What a book accepted on a day
-- ---------------------------------------------------------------------------------------------

-- Written by the triggers below, under the lock of the book.
CREATE TABLE vr.order_day (
  tenant_id   uuid NOT NULL,
  book_id     uuid NOT NULL,
  day         date NOT NULL,
  direction   text NOT NULL CHECK (direction IN ('PAYOUT', 'REFUND')),
  counted_as  text NOT NULL CHECK (counted_as IN ('ACCEPTED', 'CANCELLED', 'SENT', 'EXECUTED', 'NOT_EXECUTED', 'RETURNED')),
  orders      bigint NOT NULL CHECK (orders >= 0),
  amount      numeric NOT NULL CHECK (amount >= 0 AND amount = trunc(amount)),
  last_seq    bigint,
  heard_until timestamptz,
  PRIMARY KEY (book_id, day, direction, counted_as),
  CHECK (num_nonnulls(last_seq, heard_until) IN (0, 2) AND (last_seq IS NULL OR counted_as = 'EXECUTED')),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id)
);
COMMENT ON TABLE vr.order_day IS 'How many payments a book accepted on a day (UTC), and what they count as by now.';
COMMENT ON COLUMN vr.order_day.amount IS 'What their payees were to get. Of RETURNED: what came back.';
COMMENT ON COLUMN vr.order_day.last_seq IS
  'The greatest db_seq of a debit that executed one of these payments. One that was corrected since still counts, which is only more careful.';
COMMENT ON COLUMN vr.order_day.heard_until IS 'When the kernel heard of the last of these debits: received_at of its first evidence.';

CREATE FUNCTION vr.utc_day(p timestamptz) RETURNS date
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$ SELECT (p AT TIME ZONE 'UTC')::date $$;

-- What a payment counts as now. Nothing that was sent is ever cancelled.
CREATE FUNCTION vr.counts_as(o vr.payment_order) RETURNS TABLE (counted_as text, amount numeric)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT x.counted_as, x.amount
    FROM (VALUES ('ACCEPTED',     (o).amount,          (o).state IS NOT NULL),
                 ('CANCELLED',    (o).amount,          (o).state = 'CANCELLED'),
                 ('SENT',         (o).amount,          (o).state NOT IN ('RESERVED', 'CANCELLED')),
                 ('EXECUTED',     (o).amount,          (o).state = 'EXECUTED'),
                 ('NOT_EXECUTED', (o).amount,          (o).state = 'NOT_EXECUTED'),
                 ('RETURNED',     (o).returned_amount, (o).returned_amount > 0)) AS x (counted_as, amount, does)
   WHERE x.does
$$;

-- Each command that changes one of these holds the book already. record_dispatch_outcome does not (0053), and changes none of them.
CREATE FUNCTION vr.count_order() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- An execution that two people took back (0042) does not count as one any more, and what has come back may have become more.
  UPDATE vr.order_day d SET orders = d.orders - 1, amount = d.amount - x.amount
    FROM (SELECT * FROM vr.counts_as(OLD) EXCEPT SELECT * FROM vr.counts_as(NEW)) x
   WHERE d.book_id = NEW.book_id AND d.day = vr.utc_day(NEW.created_at) AND d.direction = NEW.direction AND d.counted_as = x.counted_as;
  INSERT INTO vr.order_day AS d (tenant_id, book_id, day, direction, counted_as, orders, amount)
  SELECT NEW.tenant_id, NEW.book_id, vr.utc_day(NEW.created_at), NEW.direction, x.counted_as, 1, x.amount
    FROM (SELECT * FROM vr.counts_as(NEW) EXCEPT SELECT * FROM vr.counts_as(OLD)) x
      ON CONFLICT (book_id, day, direction, counted_as) DO UPDATE SET orders = d.orders + 1, amount = d.amount + EXCLUDED.amount;
  RETURN NULL;
END $$;
CREATE TRIGGER counted AFTER INSERT ON vr.payment_order FOR EACH ROW EXECUTE FUNCTION vr.count_order();
CREATE TRIGGER counted_again AFTER UPDATE OF state, returned_amount ON vr.payment_order FOR EACH ROW
  WHEN (OLD.state <> NEW.state OR OLD.returned_amount <> NEW.returned_amount) EXECUTE FUNCTION vr.count_order();

-- How far the statements have to reach before they can show every execution of that day. Each step finds one row by its key: as one
-- statement, planned while the tables are empty, this would go through every payment of the book.
CREATE FUNCTION vr.mark_execution() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m vr.external_movement; o vr.payment_order; v_heard timestamptz;
BEGIN
  SELECT * INTO STRICT m FROM vr.external_movement x WHERE x.perimeter_id = NEW.perimeter_id AND x.movement_ref = NEW.movement_ref;
  SELECT x.received_at INTO STRICT v_heard FROM vr.observation x WHERE x.observation_id = m.first_observation_id;
  SELECT * INTO STRICT o FROM vr.payment_order x
   WHERE x.order_id = (SELECT i.order_id FROM vr.execution_instruction i WHERE i.instruction_id = m.instruction_id);
  UPDATE vr.order_day d SET last_seq = greatest(d.last_seq, m.db_seq), heard_until = greatest(d.heard_until, v_heard)
   WHERE d.book_id = o.book_id AND d.day = vr.utc_day(o.created_at) AND d.direction = o.direction AND d.counted_as = 'EXECUTED';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'an execution belongs to no day of its book';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER execution_marked AFTER INSERT ON vr.external_movement FOR EACH ROW
  WHEN (NEW.classification = 'EXECUTION') EXECUTE FUNCTION vr.mark_execution();
CREATE TRIGGER execution_marked AFTER INSERT ON vr.debit_correction FOR EACH ROW
  WHEN (NEW.corrected_class = 'EXECUTION') EXECUTE FUNCTION vr.mark_execution();

-- The payments of before, as 0051 and 0061 did: row security is lifted for these two statements, and no one else sees that.
ALTER TABLE vr.payment_order NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.execution_instruction NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.external_movement NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.debit_correction NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.observation NO FORCE ROW LEVEL SECURITY;
INSERT INTO vr.order_day (tenant_id, book_id, day, direction, counted_as, orders, amount)
SELECT o.tenant_id, o.book_id, vr.utc_day(o.created_at), o.direction, x.counted_as, count(*), sum(x.amount)
  FROM vr.payment_order o, vr.counts_as(o) x GROUP BY 1, 2, 3, 4, 5;
UPDATE vr.order_day d SET last_seq = x.last_seq, heard_until = x.heard_until
  FROM (SELECT o.book_id, vr.utc_day(o.created_at) AS day, o.direction, max(m.db_seq) AS last_seq, max(r.received_at) AS heard_until
          FROM vr.external_movement m JOIN vr.observation r ON r.observation_id = m.first_observation_id
          JOIN vr.execution_instruction i ON i.instruction_id = m.instruction_id JOIN vr.payment_order o ON o.order_id = i.order_id
         WHERE m.classification = 'EXECUTION' OR EXISTS (
                 SELECT 1 FROM vr.debit_correction k
                  WHERE k.perimeter_id = m.perimeter_id AND k.movement_ref = m.movement_ref AND k.corrected_class = 'EXECUTION')
         GROUP BY 1, 2, 3) x
 WHERE d.book_id = x.book_id AND d.day = x.day AND d.direction = x.direction AND d.counted_as = 'EXECUTED';
ALTER TABLE vr.payment_order FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.execution_instruction FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.external_movement FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.debit_correction FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.observation FORCE ROW LEVEL SECURITY;

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.order_day FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('orders', 'amount', 'last_seq', 'heard_until');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.order_day FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.order_day ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.order_day FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.order_day AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));
REVOKE ALL ON vr.order_day FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- What the statements say of the executed ones
-- ---------------------------------------------------------------------------------------------

-- The comparisons that found something. Most find nothing, and an account has one for each statement.
CREATE INDEX statement_comparison_breaks ON vr.statement_comparison (book_id) WHERE break_count > 0;

-- Up to where the complete statements have been compared, and what the last comparison had seen. Nothing if that one does not hold any
-- more, because a statement of its period or of one before it has come in again (0052).
CREATE FUNCTION vr.compared_until(p_perimeter uuid, OUT until timestamptz, OUT seen_until bigint, OUT comparison_id uuid)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.until, k.seen_until, k.comparison_id
    FROM vr.statements_complete(p_perimeter) c,
         LATERAL (SELECT x AS s FROM vr.statement x WHERE x.perimeter_id = p_perimeter AND x.period_from = c.last_from
                   ORDER BY x.version DESC LIMIT 1) y,
         LATERAL vr.comparison_that_holds(y.s) k
   WHERE k.statement_id = (y.s).statement_id
$$;

-- The executed payments of a period that the statements contradict. Whatever they contradict was found by a comparison or corrected by
-- two people, so only those are asked about, each as it stands now (0063). What no statement shows stands in each later comparison again,
-- so the last one is enough for that.
CREATE FUNCTION vr.contradicted_executions(b vr.book, p_comparison uuid, p_from date, p_to date)
RETURNS TABLE (day date, direction text, amount numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH named AS MATERIALIZED (
    SELECT x.movement_ref FROM vr.statement_comparison c JOIN vr.statement_break x ON x.comparison_id = c.comparison_id AND x.kind <> 'MISSING'
     WHERE c.book_id = (b).book_id AND c.break_count > 0
    UNION
    SELECT x.movement_ref FROM vr.statement_break x WHERE x.comparison_id = p_comparison AND x.kind = 'MISSING'
    UNION
    SELECT k.movement_ref FROM vr.debit_correction k WHERE k.perimeter_id = (b).perimeter_id)
  SELECT vr.utc_day(o.created_at), o.direction, o.amount
    FROM named n,
         LATERAL (SELECT * FROM vr.movement_in_force x WHERE x.perimeter_id = (b).perimeter_id AND x.movement_ref = n.movement_ref OFFSET 0) m
    JOIN vr.execution_instruction i ON i.instruction_id = m.instruction_id JOIN vr.payment_order o ON o.order_id = i.order_id
   WHERE m.classification = 'EXECUTION' AND vr.utc_day(o.created_at) BETWEEN p_from AND p_to
     AND vr.statements_say((b).perimeter_id, m.movement_ref) <> 'SHOWN'
$$;

-- ---------------------------------------------------------------------------------------------
-- The answer
-- ---------------------------------------------------------------------------------------------

-- Every figure of a day or a period, before anything is counted: what is not there is told as well.
CREATE FUNCTION vr.no_figures() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_object_agg(x, '{"orders": 0, "amount": "0"}'::jsonb)
    FROM unnest(ARRAY['accepted', 'cancelled', 'not_sent', 'sent', 'executed', 'not_executed', 'unclear', 'returned',
                      'matched', 'contradicted', 'not_compared']) AS x
$$;

CREATE FUNCTION vr.figures_of_book(b vr.book, p_from date, p_to date) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH k AS MATERIALIZED (SELECT * FROM vr.compared_until((b).perimeter_id)),
  d AS MATERIALIZED (
    SELECT x.day, x.direction, x.counted_as, x.orders, x.amount,
           -- The last execution of that day was there when the statements were compared, and was heard of before the last of them ended.
           coalesce(x.last_seq <= (SELECT k.seen_until FROM k) AND x.heard_until < (SELECT k.until FROM k), false) AS compared
      FROM vr.order_day x WHERE x.book_id = (b).book_id AND x.day BETWEEN p_from AND p_to),
  t AS (
    SELECT d.day, d.direction, w.figure, w.sign * d.orders AS orders, w.sign * d.amount AS amount
      FROM d JOIN (VALUES ('ACCEPTED', 'accepted', 1), ('CANCELLED', 'cancelled', 1), ('SENT', 'sent', 1), ('EXECUTED', 'executed', 1),
                          ('NOT_EXECUTED', 'not_executed', 1), ('RETURNED', 'returned', 1),
                          ('ACCEPTED', 'not_sent', 1), ('CANCELLED', 'not_sent', -1), ('SENT', 'not_sent', -1),
                          ('SENT', 'unclear', 1), ('EXECUTED', 'unclear', -1), ('NOT_EXECUTED', 'unclear', -1)
                  ) AS w (counted_as, figure, sign) USING (counted_as)
    UNION ALL
    SELECT d.day, d.direction, CASE WHEN d.compared THEN 'matched' ELSE 'not_compared' END, d.orders, d.amount
      FROM d WHERE d.counted_as = 'EXECUTED'
    UNION ALL
    SELECT d.day, d.direction, w.figure, w.sign, w.sign * x.amount
      FROM vr.contradicted_executions(b, (SELECT k.comparison_id FROM k), p_from, p_to) x
      JOIN d ON d.day = x.day AND d.direction = x.direction AND d.counted_as = 'EXECUTED' AND d.compared,
           (VALUES ('contradicted', 1), ('matched', -1)) AS w (figure, sign)),
  told AS MATERIALIZED (  -- each day, and without a day the whole period
    SELECT x.day, x.direction,
           vr.no_figures() || jsonb_object_agg(x.figure, jsonb_build_object('orders', x.orders, 'amount', x.amount::text)) AS figures
      FROM (SELECT t.day, t.direction, t.figure, sum(t.orders)::bigint AS orders, sum(t.amount) AS amount
              FROM t GROUP BY GROUPING SETS ((t.day, t.direction, t.figure), (t.direction, t.figure))) x
     GROUP BY x.day, x.direction)
  SELECT jsonb_build_object(
    'book_id', (b).book_id, 'asset_id', (b).asset_id,
    'statements_until', vr.utc_text((vr.statements_complete((b).perimeter_id)).until),
    'payouts', coalesce((SELECT x.figures FROM told x WHERE x.day IS NULL AND x.direction = 'PAYOUT'), vr.no_figures()),
    'refunds', coalesce((SELECT x.figures FROM told x WHERE x.day IS NULL AND x.direction = 'REFUND'), vr.no_figures()),
    'days', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('day', to_char(y.day, 'YYYY-MM-DD'), 'payouts', y.payouts, 'refunds', y.refunds)
                                ORDER BY y.day), '[]')
        FROM (SELECT x.day, coalesce(jsonb_object_agg(x.direction, x.figures) -> 'PAYOUT', vr.no_figures()) AS payouts,
                     coalesce(jsonb_object_agg(x.direction, x.figures) -> 'REFUND', vr.no_figures()) AS refunds
                FROM told x WHERE x.day IS NOT NULL GROUP BY x.day) y))
$$;

-- STABLE, so all that it reads is of one moment.
CREATE FUNCTION vr.payment_figures_answer(p_tenant uuid, p_at timestamptz, p_from date, p_to date) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM vr.require_resumed(p_tenant, 'how many payments were sent and executed');
  RETURN jsonb_build_object('as_of', vr.utc_text(p_at), 'from', to_char(p_from, 'YYYY-MM-DD'), 'to', to_char(p_to, 'YYYY-MM-DD'), 'books', (
    SELECT coalesce(jsonb_agg(vr.figures_of_book(b, p_from, p_to) ORDER BY b.asset_id, b.book_id), '[]')
      FROM vr.book b WHERE b.tenant_id = p_tenant AND b.book_class = 'SERVICING'));
END $$;

CREATE FUNCTION vr_api.payment_figures(p_from date, p_to date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR NOT isfinite(p_from) OR NOT isfinite(p_to) OR p_to < p_from OR p_to - p_from >= 366 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a period has a first and a last day and at most 366 days';
  END IF;
  RETURN vr.payment_figures_answer(c.tenant_id, v_at, p_from, p_to);
END $$;

REVOKE ALL ON FUNCTION
  vr.utc_day(timestamptz), vr.counts_as(vr.payment_order), vr.count_order(), vr.mark_execution(),
  vr.compared_until(uuid), vr.contradicted_executions(vr.book, uuid, date, date), vr.no_figures(),
  vr.figures_of_book(vr.book, date, date), vr.payment_figures_answer(uuid, timestamptz, date, date),
  vr_api.payment_figures(date, date)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.payment_figures(date, date) TO vr_rt_api;
