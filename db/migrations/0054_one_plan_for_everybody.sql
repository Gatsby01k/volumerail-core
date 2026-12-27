-- 0054: a plan does not depend on who asks.
--
-- Source: the operational controls, "internal command API p95 acknowledgement <=500 ms at the declared synthetic load"; the
-- evolution map, "p95 financial lock wait >50 ms or command SLO missed repeatedly at tested load" with "Profile locks, keep
-- ordering and rerun concurrency properties".
--
-- PostgreSQL plans a lookup by how common the value is that somebody asks for. Under row security it knows how common it is among
-- all merchants, and merchants have much in common: the same days, the same amounts, often the same names. 0051 and 0053 told
-- it what a merchant and an account do not exclude. Some lookups still read far more than they needed, depending on what others
-- had in the tables. No result was wrong:
--
--   * Other merchants have statements of the same days. For one of those days a plan expected many statements of a merchant that
--     has most of all statements. Its comparison then read every one of them, or those of all merchants, while it held the book.
--   * The journals of a player's payment are looked up by the payment, and the lookup names the book as well. Next to small
--     merchants a plan also read the index of all journals of the book, each time a payment came in, was released or was charged.
--   * The check of overdue work read the deliveries of all merchants for each of them.
--   * An acceptance asks which refunds of the merchant are open. The index of the open payments of a book (0045) fits that too,
--     although the question names no book. If none had been open when PostgreSQL last looked, a plan could take that index for an
--     empty one, and then every acceptance read the open payments of all merchants.
--   * A session makes its plans when it first uses a command, and in a new database the tables are empty then. The ANALYZE of
--     0051 had told PostgreSQL so. For an empty table every index costs the same, so a payment could be looked up by its merchant
--     instead of its number, among everything that the merchant had, until autovacuum looked at the table.
--
-- So a command, and what is checked at COMMIT, has one plan for all values now. It follows from how many different values there
-- are, and not from how common one of them is, and a big merchant gets the same plan as a small one. While a command runs, a plan
-- neither reads a whole table that has an index, nor puts two indexes together where one of them finds the rows. What a
-- command does is the same: no answer, right or error changes.
--
-- What came after a moment or a number is another matter: without the value a plan has to expect a third of the table, and then
-- the index is no better than reading everything. Where the search says where it ends as well, a plan expects little. So the
-- four searches of that kind have an end now, which lies behind everything there can be. The window of the payouts is still
-- planned for its own beginning.
--
-- In a new database an empty table counts as one that nobody has looked at, and what a plan has to expect there is said at once.
--
-- And whoever was shown the stop of a book asked four times for each statement of its account whether the processor guarantees
-- that its statements are complete. That is asked once now.
--
-- Not here: a plan for what a login reads for itself, without a command.

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'vr_api'::regnamespace
           UNION
           SELECT t.tgfoid::regprocedure FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
            WHERE c.relnamespace = 'vr'::regnamespace AND t.tgdeferrable AND NOT t.tgisinternal LOOP
    EXECUTE format('ALTER FUNCTION %s SET plan_cache_mode = force_generic_plan', f);
    EXECUTE format('ALTER FUNCTION %s SET enable_seqscan = off SET enable_bitmapscan = off', f);
  END LOOP;
END $$;

ALTER FUNCTION vr.payout_velocity_used(uuid, timestamptz) SET plan_cache_mode = force_custom_plan;

-- What 0051 says of the merchant is true of its book. In the journal it excludes nothing by itself, and nothing there is looked up
-- by the book alone.
ALTER TABLE vr.journal ALTER COLUMN book_id SET (n_distinct = 1);
ANALYZE vr.journal;

-- As in 0045, but only for those who name the book.
DROP INDEX vr.payment_order_open;
CREATE INDEX payment_order_open ON vr.payment_order (book_id)
  WHERE state IN ('RESERVED', 'DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN') AND book_id IS NOT NULL;

-- The next three are as in 0052, but each search for what came later has an end.
CREATE OR REPLACE FUNCTION vr.comparison_that_holds(s vr.statement) RETURNS vr.statement_comparison
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE k vr.statement_comparison; v_since timestamptz; v_last constant bigint := 9223372036854775807;
BEGIN
  SELECT * INTO k FROM vr.statement_comparison c WHERE c.statement_id = s.statement_id ORDER BY c.run_no DESC LIMIT 1;
  IF NOT FOUND THEN
    k := vr.comparison_before(s.perimeter_id, s.period_from);
  END IF;
  LOOP
    SELECT min(y.period_from) INTO v_since
      FROM vr.statement z,
           LATERAL (SELECT x.period_from FROM vr.statement x
                     WHERE x.perimeter_id = s.perimeter_id AND x.db_seq > k.seen_until AND x.db_seq <= v_last OFFSET 0) y
     WHERE z.statement_id = k.statement_id AND y.period_from <= z.period_from;
    IF v_since IS NULL THEN
      RETURN k;
    END IF;
    k := vr.comparison_before(s.perimeter_id, v_since);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION vr.not_shown(s vr.statement, OUT movements text[], OUT settlements text[],
                                        OUT seen_until bigint, OUT open_from bigint)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k vr.statement_comparison := vr.comparison_that_holds(s);
  v_from bigint := coalesce(k.open_from, 0); -- everything, unless a comparison says where to go on
  v_movement bigint; v_discharge bigint; v_last constant bigint := 9223372036854775807;
BEGIN
  SELECT array_agg(m.movement_ref) FILTER (WHERE o.received_at < s.period_to AND NOT EXISTS (
           SELECT 1 FROM vr.statement_line l WHERE l.movement_ref = m.movement_ref AND EXISTS (
                    SELECT 1 FROM vr.statement_in_force x WHERE x.statement_id = l.statement_id
                       AND x.perimeter_id = s.perimeter_id AND x.period_from <= s.period_from OFFSET 0) OFFSET 0)),
         min(m.db_seq) FILTER (WHERE o.received_at >= s.period_to)
    INTO movements, v_movement
    FROM (SELECT x.movement_ref, x.db_seq, x.first_observation_id
            FROM vr.statement_break b,
                 LATERAL (SELECT * FROM vr.external_movement y
                           WHERE y.perimeter_id = s.perimeter_id AND y.movement_ref = b.movement_ref OFFSET 0) x
           WHERE b.comparison_id = k.comparison_id AND b.kind = 'MISSING'
           UNION
          SELECT x.movement_ref, x.db_seq, x.first_observation_id FROM vr.external_movement x
           WHERE x.perimeter_id = s.perimeter_id AND x.db_seq BETWEEN v_from AND v_last) m,
         LATERAL (SELECT * FROM vr.observation r WHERE r.observation_id = m.first_observation_id OFFSET 0) o;
  SELECT array_agg(u.obligation) FILTER (WHERE u.arrived > coalesce(u.sent, 0)), min(u.open_from)
    INTO settlements, v_discharge
    FROM (SELECT b.movement_ref AS name FROM vr.statement_break b
           WHERE b.comparison_id = k.comparison_id AND b.kind = 'MISSING' AND b.recorded_event_type = 'SETTLEMENT'
           UNION
          SELECT d.obligation_id::text FROM vr.discharge d WHERE d.book_id = s.book_id AND d.db_seq BETWEEN v_from AND v_last) c,
         LATERAL vr.settlement_until(s, c.name) u;
  -- Only what this comparison has seen: whatever it could not see has a greater number.
  seen_until := greatest(
    (SELECT x.db_seq FROM vr.external_movement x WHERE x.perimeter_id = s.perimeter_id ORDER BY x.db_seq DESC LIMIT 1),
    (SELECT x.db_seq FROM vr.discharge x WHERE x.book_id = s.book_id ORDER BY x.db_seq DESC LIMIT 1),
    (SELECT x.db_seq FROM vr.statement x WHERE x.perimeter_id = s.perimeter_id ORDER BY x.db_seq DESC LIMIT 1));
  open_from := least(v_movement, v_discharge, seen_until + 1);
END $$;

CREATE OR REPLACE FUNCTION vr.statement_gaps(s vr.statement) RETURNS text[]
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_before vr.statement; v_gaps text[];
BEGIN
  SELECT * INTO v_before FROM vr.statement x
   WHERE x.perimeter_id = s.perimeter_id AND x.period_from < s.period_from ORDER BY x.period_from DESC, x.version DESC LIMIT 1;
  SELECT coalesce(array_agg(g.gap ORDER BY g.gap), '{}') INTO v_gaps FROM (VALUES
    ('UNVERIFIED', s.authenticity <> 'VERIFIED'),
    ('PAGES', cardinality(s.page_hashes) <> s.page_count),
    ('LINES', s.lines_received <> s.line_count),
    ('BALANCE', s.opening_balance + s.credits - s.debits <> s.closing_balance),
    ('PERIOD_OPEN', s.collected_at < s.period_to),
    ('LINE_PERIOD', EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.statement_id = s.statement_id
                               AND NOT (l.occurred_at >= s.period_from AND l.occurred_at < s.period_to))),
    ('DUPLICATE', EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.statement_id = s.statement_id AND EXISTS (
                            SELECT 1 FROM vr.statement_line d
                             WHERE d.movement_ref = l.movement_ref AND (d.statement_id, d.line_no) <> (l.statement_id, l.line_no)
                               AND EXISTS (SELECT 1 FROM vr.statement_in_force x WHERE x.statement_id = d.statement_id
                                              AND x.perimeter_id = s.perimeter_id OFFSET 0) OFFSET 0))),
    -- The first statement of a perimeter begins with nothing: money that was there before has no statement.
    ('PRIOR_PERIOD', CASE WHEN v_before.statement_id IS NULL THEN s.opening_balance <> 0
                          ELSE v_before.period_to < s.period_from END),
    ('OVERLAP', EXISTS (SELECT 1 FROM (SELECT * FROM vr.statement y WHERE y.perimeter_id = s.perimeter_id
                                          AND y.period_to > s.period_from AND y.period_to <= 'infinity' OFFSET 0) x
                         WHERE x.period_from <> s.period_from AND x.period_from < s.period_to AND NOT EXISTS (
                                 SELECT 1 FROM vr.statement n WHERE n.perimeter_id = s.perimeter_id
                                    AND n.period_from = x.period_from AND n.version > x.version OFFSET 0))),
    ('CONTINUITY', EXISTS (SELECT 1 FROM vr.statement_in_force x WHERE x.perimeter_id = s.perimeter_id
                              AND x.period_to = s.period_from AND x.closing_balance <> s.opening_balance
                            UNION ALL
                           SELECT 1 FROM vr.statement_in_force x WHERE x.perimeter_id = s.perimeter_id
                              AND x.period_from = s.period_to AND x.opening_balance <> s.closing_balance))
  ) AS g (gap, found) WHERE g.found;
  RETURN v_gaps;
END $$;

-- As in 0048, but whether the statements are guaranteed to be complete is asked once, and not for each of them.
CREATE OR REPLACE FUNCTION vr.statement_chain(p_perimeter uuid)
RETURNS TABLE (statement_id uuid, version integer, period_from timestamptz, period_to timestamptz, state text, gaps text[],
               breaks integer)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT y.statement_id, y.version, y.period_from, y.period_to,
         CASE WHEN y.state IS NULL THEN 'NOT_COMPARED'
              WHEN y.hole IS NOT NULL OR NOT n.known THEN 'INCOMPLETE' ELSE y.state END,
         CASE WHEN y.state IS NULL THEN '{}'
              ELSE (SELECT coalesce(array_agg(DISTINCT g.gap ORDER BY g.gap), '{}')
                      FROM unnest(y.gaps || y.hole || CASE WHEN NOT n.known THEN 'NOT_GUARANTEED' END) AS g (gap)
                     WHERE g.gap IS NOT NULL) END,
         coalesce(y.break_count, 0)
    FROM (SELECT s.statement_id, s.version, s.period_from, s.period_to, k.state, k.gaps, k.break_count,
                 CASE WHEN lag(s.period_to) OVER w < s.period_from THEN 'PRIOR_PERIOD'
                      WHEN lag(s.period_to) OVER w > s.period_from THEN 'OVERLAP' END AS hole
            FROM (SELECT DISTINCT ON (z.period_from) z.* FROM vr.statement z WHERE z.perimeter_id = p_perimeter
                   ORDER BY z.period_from, z.version DESC) s
            LEFT JOIN LATERAL (SELECT x.state, x.gaps, x.break_count FROM vr.statement_comparison x
                                WHERE x.statement_id = s.statement_id ORDER BY x.run_no DESC LIMIT 1) k ON true
          WINDOW w AS (ORDER BY s.period_from)) y,
         (SELECT coalesce((vr.integration_known(p_perimeter, NULL)).guarantees->>'STATEMENT_IS_COMPLETE' = 'YES', false)
                   AS known OFFSET 0) n
$$;

-- For a table that nobody has looked at a plan expects ten pages, and not that it stays empty. What ANALYZE would find out about
-- the columns that say who asks is known: 0051 to 0054 say it. Three more are known as well, for as long as nobody has looked:
-- an account excludes no movement by itself, a journal has about four entries, and few lines have the same name. A table with
-- rows was analyzed when that was said, and keeps what it has.
DO $$
DECLARE x record;
BEGIN
  FOR x IN SELECT c.relname::text AS name, array_agg(a.attname::text) AS columns, array_agg(coalesce(k.expected, 1)::real) AS expected
             FROM pg_class c
             JOIN pg_attribute a ON a.attrelid = c.oid
             LEFT JOIN (VALUES ('external_movement', 'perimeter_id', 1), ('entry', 'journal_id', -0.25),
                               ('statement_line', 'movement_ref', -0.5)) AS k (name, col, expected)
                    ON k.name = c.relname AND k.col = a.attname
            WHERE c.relnamespace = 'vr'::regnamespace AND c.relkind = 'r' AND pg_relation_size(c.oid) = 0
              AND (a.attoptions::text[] @> ARRAY['n_distinct=1'] OR k.name IS NOT NULL)
            GROUP BY c.relname LOOP
    PERFORM pg_clear_relation_stats('vr', x.name);
    PERFORM pg_restore_attribute_stats('schemaname', 'vr'::text, 'relname', x.name, 'attname', y.name, 'inherited', false,
                                       'null_frac', 0::real, 'avg_width', 16, 'n_distinct', y.expected)
       FROM unnest(x.columns, x.expected) AS y (name, expected);
  END LOOP;
END $$;
