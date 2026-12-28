-- 0066 — A processor that sets the money aside when it takes a payment, and gives it back if the payment fails
--
-- Source: the financial specification, "Maintain separate numbers: observed external total; observed accessible/available balance; […]
-- external reservations mapped to instructions; dispatched-but-not-yet-reflected debits"; "An external available balance that already
-- excludes a known reservation must not be reduced by that same reservation twice"; the durable contracts, T4: "verify evidence
-- provenance/amount/currency/reference/allowed status mapping".
--
-- Until now a line of a statement said what had happened: EXECUTED, the payment left. A processor that debits the account when it takes
-- the request has a line for a payment that may still fail, and another one when it gives the money back. An adapter could only call the
-- first line an execution, which it is not, or leave both out, and then the statement does not add up.
--
--   * SET_ASIDE (a debit) and SET_ASIDE_RETURNED (a credit) are two more kinds of lines. Both name the payment. Neither is evidence of an
--     execution, and nothing is posted for them: since the dispatch the books hold the amount in flight.
--   * SET_ASIDE shows that the request arrived. So the payment is not sent again, and it waits for its result as before.
--   * The callback that says EXECUTED names the line that set the money aside. They are one debit, so the line shows the execution.
--   * SET_ASIDE_RETURNED is the processor's word that the payment failed. The adapter brings NO_EXECUTION along with it, and a statement is
--     not compared before that is recognised.
--   * No line says that a payment was executed. If one came back again, the statement shows that and not the execution, and it is not
--     compared before the books have it: the evidence worker asks the processor.
--   * The comparison asks each line which payment it is about: one that this account sent, of this amount, once; and no debit of it in the
--     books under another reference. A return needs the line that set the money aside, and a payment that was not executed. Everything
--     else is a difference and stops the account, as any other does (0043).
--   * A payment that failed and whose money did not come back by the end of the period is MISSING. The processor gives the money back at
--     once, so the statement of the same period shows it; one hour is left for the clocks and for a callback that is faster than the line.
--   * The failures of an account are numbered under its lock as its movements are (0052), so a comparison reads those since the last one.
--   * payment_status tells what is set aside for a payment, and merchant_position what the balance of the last statement is already without.
--     Whoever compares that balance with the claim must not take it off again.
--
-- Not here: a processor that sets the fee aside together with the amount, which is another amount here; one that gives back what it set
-- aside and debits the payment anew when it executes it, which is two debits here; the return of money for a payment that the processor had
-- called executed, which stops the account and which nothing posts yet; and the correction (0042) of a debit that was heard with another
-- amount than the one set aside, because no line of the statement asserts the debit.

-- ---------------------------------------------------------------------------------------------
-- The lines
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.statement_line
  DROP CONSTRAINT statement_line_event_type_check,
  ADD CONSTRAINT statement_line_event_type_check CHECK (event_type IN ('PREFUND_RECEIPT', 'COLLECTION_CREDIT', 'COLLECTION_FEE',
    'EXECUTED', 'FEE', 'EXECUTION_REVERSAL', 'SETTLEMENT', 'SETTLEMENT_REVERSAL', 'SET_ASIDE', 'SET_ASIDE_RETURNED')),
  ADD CONSTRAINT statement_line_set_aside CHECK (CASE event_type WHEN 'SET_ASIDE' THEN direction = 'DEBIT' AND related_ref IS NOT NULL
    WHEN 'SET_ASIDE_RETURNED' THEN direction = 'CREDIT' AND related_ref IS NOT NULL ELSE true END);
COMMENT ON COLUMN vr.statement_line.related_ref IS
  'What the line is about, if the export says it: the execution of a debit, of its fee or of money set aside for it, the movement of a '
  'collection''s fee or of a return, the obligation of a settlement.';
CREATE INDEX statement_line_set_aside ON vr.statement_line (tenant_id, related_ref) WHERE event_type IN ('SET_ASIDE', 'SET_ASIDE_RETURNED');

-- A comparison has to find the payments that failed since the last one. Their number is of the sequence that numbers the movements and the
-- statements of the account (0052), and is given under the same lock.
ALTER TABLE vr.execution_instruction ADD COLUMN failed_seq bigint;
COMMENT ON COLUMN vr.execution_instruction.failed_seq IS
  'When it was proven that the payment was not executed, as vr.external_movement.db_seq counts. NULL for any other, and for one from before 0066.';
CREATE UNIQUE INDEX execution_instruction_failed ON vr.execution_instruction (perimeter_id, failed_seq) WHERE failed_seq IS NOT NULL;
CREATE FUNCTION vr.number_failure() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM vr.book b WHERE b.book_id = NEW.book_id FOR UPDATE; -- as vr.number_in_book: before it takes a number
  NEW.failed_seq := nextval('vr.db_sequence');
  RETURN NEW;
END $$;
-- After the trigger named guard, which lets no command write the number itself.
CREATE TRIGGER numbered BEFORE UPDATE OF state ON vr.execution_instruction FOR EACH ROW
  WHEN (NEW.state = 'NO_EXECUTION_PROVEN' AND OLD.state <> 'NO_EXECUTION_PROVEN') EXECUTE FUNCTION vr.number_failure();

-- ---------------------------------------------------------------------------------------------
-- What the statements say was set aside for a payment
-- ---------------------------------------------------------------------------------------------

-- A comparison holds the lock of the book. So each of these is asked once for any number of lines or payments, and not for each of them.

-- The lines about money set aside in the statements in force, each with its account and the beginning of its period.
CREATE VIEW vr.set_aside_line WITH (security_invoker = true) AS
  SELECT l.*, s.perimeter_id, s.period_from
    FROM vr.statement_line l,
         LATERAL (SELECT x.perimeter_id, x.period_from FROM vr.statement_in_force x WHERE x.statement_id = l.statement_id OFFSET 0) s
   WHERE l.event_type IN ('SET_ASIDE', 'SET_ASIDE_RETURNED');

-- The debits of payments that the books have, posted as the execution or as an exception.
CREATE VIEW vr.recorded_debit WITH (security_invoker = true) AS
  SELECT m.instruction_id, m.db_seq, r.*
    FROM vr.external_movement m,
         LATERAL (SELECT * FROM vr.recorded_movement x WHERE x.perimeter_id = m.perimeter_id AND x.movement_ref = m.movement_ref OFFSET 0) r
   WHERE r.event_type = 'EXECUTED';

-- The payments of an account that a statement names. The processor may name one that nobody sent from here, in words of its own.
CREATE FUNCTION vr.payments_named(p_account uuid, p_names text[]) RETURNS SETOF vr.execution_instruction
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT i.*
    FROM (SELECT DISTINCT CASE WHEN u.name ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN u.name::uuid END AS id
            FROM unnest(p_names) AS u (name) OFFSET 0) n,
         LATERAL (SELECT * FROM vr.execution_instruction x WHERE x.perimeter_id = p_account AND x.provider_execution_id = n.id OFFSET 0) i
$$;

-- What the processor holds aside for payments of an account by its statements until the one that begins at p_from, and the line that took
-- it. Nothing, once the books have a debit of the payment: then the money is out of both.
CREATE FUNCTION vr.set_aside_held(p_account uuid, p_payments uuid[], p_from timestamptz)
RETURNS TABLE (payment uuid, name text, movement_ref text, amount numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT i.instruction_id, i.name, h.movement_ref, h.amount
    FROM unnest(p_payments) AS u (id),
         LATERAL (SELECT x.instruction_id, x.tenant_id, x.provider_execution_id::text AS name
                    FROM vr.execution_instruction x WHERE x.instruction_id = u.id OFFSET 0) i,
         LATERAL (SELECT (array_agg(l.movement_ref ORDER BY l.period_from, l.line_no) FILTER (WHERE l.event_type = 'SET_ASIDE'))[1] AS movement_ref,
                         sum(CASE l.event_type WHEN 'SET_ASIDE' THEN l.amount ELSE -l.amount END) AS amount
                    FROM vr.set_aside_line l
                   WHERE l.tenant_id = i.tenant_id AND l.related_ref = i.name AND l.perimeter_id = p_account AND l.period_from <= p_from) h
   WHERE h.amount > 0 AND NOT EXISTS (SELECT 1 FROM vr.recorded_debit d WHERE d.instruction_id = i.instruction_id OFFSET 0)
$$;

-- What is wrong with lines about money set aside: UNRECORDED, or DIFFERENT and what the books have instead. A line that they explain is not
-- among them.
CREATE FUNCTION vr.set_aside_wrong(p_account uuid, p_lines vr.set_aside_line[])
RETURNS TABLE (kind text, line_no integer, movement_ref text, event_type text, direction text, amount numeric, related_ref text,
               recorded_event_type text, recorded_direction text, recorded_amount numeric, recorded_related_ref text, period_from timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT w.kind, l.line_no, l.movement_ref, l.event_type, l.direction, l.amount, l.related_ref,
         r.event_type, r.direction, r.amount, r.related_ref, l.period_from
    FROM unnest(p_lines) AS l
    -- The payment, if it was sent from here.
    LEFT JOIN vr.payments_named(p_account, ARRAY(SELECT x.related_ref FROM unnest(p_lines) AS x)) i
           ON i.provider_execution_id::text = l.related_ref AND i.dispatch_committed_at IS NOT NULL
    -- What the books have under the reference of the line, or else the debit that they have for the payment under another one.
    LEFT JOIN LATERAL (SELECT * FROM vr.recorded_movement x WHERE x.perimeter_id = p_account AND x.movement_ref = l.movement_ref OFFSET 0) h ON true
    LEFT JOIN LATERAL (SELECT * FROM vr.recorded_debit x WHERE h.movement_ref IS NULL AND x.instruction_id = i.instruction_id
                        ORDER BY x.db_seq LIMIT 1) d ON true,
         -- What else the statements say of the payment.
         LATERAL (SELECT coalesce(bool_or(x.event_type = l.event_type AND (x.period_from, x.line_no) < (l.period_from, l.line_no)), false) AS again,
                         coalesce(bool_or(x.event_type = 'SET_ASIDE' AND x.period_from <= l.period_from), false) AS taken
                    FROM vr.set_aside_line x
                   WHERE x.tenant_id = l.tenant_id AND x.related_ref = l.related_ref AND x.perimeter_id = p_account) o,
         LATERAL (SELECT CASE
           -- The line and the callback of an execution are one debit.
           WHEN l.event_type = 'SET_ASIDE' AND (h.event_type, h.direction, h.amount, h.related_ref) = ('EXECUTED', l.direction, l.amount, l.related_ref)
             THEN NULL
           WHEN h.movement_ref IS NOT NULL OR d.movement_ref IS NOT NULL THEN 'DIFFERENT'
           -- The money of a payment is set aside once. It comes back once, after it was set aside, and only if the payment failed.
           WHEN i.instruction_id IS NULL OR o.again
                OR (l.event_type = 'SET_ASIDE_RETURNED' AND NOT (o.taken AND i.state = 'NO_EXECUTION_PROVEN')) THEN 'UNRECORDED'
           WHEN l.amount <> i.amount THEN 'DIFFERENT' END AS kind OFFSET 0) w
    LEFT JOIN LATERAL (
      SELECT h.event_type, h.direction, h.amount, h.related_ref WHERE h.movement_ref IS NOT NULL
       UNION ALL
      SELECT d.event_type, d.direction, d.amount, d.related_ref WHERE d.movement_ref IS NOT NULL
       UNION ALL
      SELECT l.event_type, l.direction, i.amount, l.related_ref
       WHERE w.kind = 'DIFFERENT' AND h.movement_ref IS NULL AND d.movement_ref IS NULL) r ON true
   WHERE w.kind IS NOT NULL
$$;

-- ---------------------------------------------------------------------------------------------
-- The comparison
-- ---------------------------------------------------------------------------------------------

-- As vr.statement_breaks, for the lines about money set aside, and for what the processor keeps of the payments p_kept that failed.
CREATE FUNCTION vr.set_aside_breaks(s vr.statement, p_kept uuid[])
RETURNS TABLE (kind text, line_no integer, movement_ref text, event_type text, direction text, amount numeric, related_ref text,
               recorded_event_type text, recorded_direction text, recorded_amount numeric, recorded_related_ref text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT w.kind, w.line_no, w.movement_ref, w.event_type, w.direction, w.amount, w.related_ref, w.recorded_event_type, w.recorded_direction,
         w.recorded_amount, w.recorded_related_ref
    FROM (SELECT array_agg(l) AS lines FROM vr.set_aside_line l WHERE l.statement_id = s.statement_id) a,
         LATERAL vr.set_aside_wrong(s.perimeter_id, a.lines) w
   WHERE a.lines IS NOT NULL
  UNION ALL
  SELECT 'MISSING', NULL, h.movement_ref, NULL, NULL, NULL, NULL, 'SET_ASIDE_RETURNED', 'CREDIT', h.amount, h.name
    FROM vr.set_aside_held(s.perimeter_id, p_kept, s.period_from) h WHERE p_kept IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION vr.statement_breaks(s vr.statement, p_movements text[], p_settlements text[])
RETURNS TABLE (kind text, line_no integer, movement_ref text, event_type text, direction text, amount numeric, related_ref text,
               recorded_event_type text, recorded_direction text, recorded_amount numeric, recorded_related_ref text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH settled AS MATERIALIZED (
    SELECT * FROM (SELECT * FROM vr.statement_line x WHERE x.statement_id = s.statement_id OFFSET 0) l
     WHERE l.event_type = 'SETTLEMENT'),
  owed AS MATERIALIZED (
    SELECT o.* FROM (SELECT DISTINCT l.related_ref AS name FROM settled l) n, LATERAL vr.settlement_until(s, n.name) o)
  SELECT CASE WHEN r.movement_ref IS NOT NULL THEN 'DIFFERENT'
              WHEN vr.return_waits(s.perimeter_id, l) THEN 'WAITING' ELSE 'UNRECORDED' END,
         l.line_no, l.movement_ref, l.event_type, l.direction, l.amount, l.related_ref, r.event_type, r.direction, r.amount,
         r.related_ref
    FROM vr.statement_line l
    LEFT JOIN LATERAL (SELECT * FROM vr.recorded_movement x
                        WHERE x.perimeter_id = s.perimeter_id AND x.movement_ref = l.movement_ref OFFSET 0) r ON true
   WHERE l.statement_id = s.statement_id AND (l.event_type <> 'SETTLEMENT' OR r.movement_ref IS NOT NULL)
     AND l.event_type NOT IN ('SET_ASIDE', 'SET_ASIDE_RETURNED') -- vr.set_aside_breaks
     AND (r.movement_ref IS NULL OR (l.event_type, l.direction, l.amount) <> (r.event_type, r.direction, r.amount)
          OR l.related_ref <> r.related_ref)
  UNION ALL
  SELECT CASE WHEN o.obligation IS NULL THEN 'UNRECORDED' ELSE 'DIFFERENT' END, l.line_no, l.movement_ref, l.event_type,
         l.direction, l.amount, l.related_ref, CASE WHEN o.obligation IS NOT NULL THEN 'SETTLEMENT' END,
         CASE WHEN o.obligation IS NOT NULL THEN 'DEBIT' END, o.amount, o.obligation
    FROM settled l
    LEFT JOIN owed o ON o.obligation = l.related_ref AND l.direction = 'DEBIT'
   WHERE NOT EXISTS (SELECT 1 FROM vr.external_movement m
                      WHERE m.perimeter_id = s.perimeter_id AND m.movement_ref = l.movement_ref OFFSET 0)
     AND (o.obligation IS NULL OR o.sent > o.amount)
  UNION ALL
  SELECT 'MISSING', NULL, r.movement_ref, NULL, NULL, NULL, NULL, r.event_type, r.direction, r.amount, r.related_ref
    FROM unnest(p_movements) AS u (ref),
         LATERAL (SELECT * FROM vr.recorded_movement x
                   WHERE x.perimeter_id = s.perimeter_id AND x.movement_ref = u.ref OFFSET 0) r
  UNION ALL
  SELECT 'MISSING', NULL, o.obligation, NULL, NULL, o.sent, NULL, 'SETTLEMENT', 'DEBIT', o.arrived, o.obligation
    FROM unnest(p_settlements) AS u (name), LATERAL vr.settlement_until(s, u.name) o
$$;

DROP FUNCTION vr.not_shown(vr.statement);
CREATE FUNCTION vr.not_shown(s vr.statement, OUT movements text[], OUT settlements text[], OUT kept uuid[],
                                        OUT seen_until bigint, OUT open_from bigint)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k vr.statement_comparison := vr.comparison_that_holds(s);
  v_from bigint := coalesce(k.open_from, 0); -- everything, unless a comparison says where to go on
  v_movement bigint; v_discharge bigint; v_failed bigint; v_last constant bigint := 9223372036854775807;
  v_after timestamptz; -- the statement of that comparison begins there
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
          SELECT d.obligation_id::text FROM vr.discharge d WHERE d.book_id = s.book_id AND d.db_seq BETWEEN v_from AND v_last
           UNION
          SELECT r.obligation_id::text FROM vr.external_movement x,
                 LATERAL (SELECT y.obligation_id FROM vr.payment_reversal y
                           WHERE y.journal_id = x.journal_id AND y.state = 'POSTED' OFFSET 0) r
           WHERE x.perimeter_id = s.perimeter_id AND x.db_seq BETWEEN v_from AND v_last AND x.classification = 'SETTLEMENT_REVERSAL') c,
         LATERAL vr.settlement_until(s, c.name) u;
  -- Payments that failed: those whose money was missing already, those that failed since, and those that a line since then names.
  v_after := coalesce((SELECT x.period_from FROM vr.statement x WHERE x.statement_id = k.statement_id), '-infinity');
  SELECT array_agg(c.instruction_id) FILTER (WHERE c.terminal_at < s.period_to - interval '1 hour'),
         min(c.failed_seq) FILTER (WHERE c.terminal_at >= s.period_to - interval '1 hour')
    INTO kept, v_failed
    FROM (SELECT x.instruction_id, x.terminal_at, x.failed_seq FROM vr.execution_instruction x
           WHERE x.perimeter_id = s.perimeter_id AND x.failed_seq BETWEEN v_from AND v_last
           UNION
          SELECT x.instruction_id, x.terminal_at, x.failed_seq
            FROM vr.payments_named(s.perimeter_id, ARRAY(
                   SELECT b.recorded_related_ref FROM vr.statement_break b
                    WHERE b.comparison_id = k.comparison_id AND b.kind = 'MISSING' AND b.recorded_event_type = 'SET_ASIDE_RETURNED'
                    UNION ALL
                   SELECT l.related_ref
                     FROM vr.statement_in_force y,
                          LATERAL (SELECT z.related_ref FROM vr.statement_line z
                                    WHERE z.statement_id = y.statement_id AND z.event_type = 'SET_ASIDE' OFFSET 0) l
                    WHERE y.perimeter_id = s.perimeter_id AND y.period_from > v_after AND y.period_from <= s.period_from)) x
           WHERE x.state = 'NO_EXECUTION_PROVEN') c;
  SELECT array_agg(h.payment) INTO kept FROM vr.set_aside_held(s.perimeter_id, kept, s.period_from) h;
  -- Only what this comparison has seen: whatever it could not see has a greater number.
  seen_until := greatest(
    (SELECT x.db_seq FROM vr.external_movement x WHERE x.perimeter_id = s.perimeter_id ORDER BY x.db_seq DESC LIMIT 1),
    (SELECT x.db_seq FROM vr.discharge x WHERE x.book_id = s.book_id ORDER BY x.db_seq DESC LIMIT 1),
    (SELECT x.db_seq FROM vr.statement x WHERE x.perimeter_id = s.perimeter_id ORDER BY x.db_seq DESC LIMIT 1),
    (SELECT x.failed_seq FROM vr.execution_instruction x WHERE x.perimeter_id = s.perimeter_id AND x.failed_seq IS NOT NULL
      ORDER BY x.failed_seq DESC LIMIT 1));
  open_from := least(v_movement, v_discharge, v_failed, seen_until + 1);
END $$;

CREATE OR REPLACE FUNCTION vr.compare_with_books(s vr.statement) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_gaps text[]; v_breaks jsonb; v_hash text; k vr.statement_comparison;
  v_period vr.statement_comparison; v_earlier uuid; v_new integer; v_waiting integer; v_froze boolean;
  n record;
BEGIN
  v_gaps := vr.statement_gaps(s);
  SELECT * INTO n FROM vr.not_shown(s);
  SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.kind, b.movement_ref, b.line_no), '[]') INTO v_breaks
    FROM (SELECT * FROM vr.statement_breaks(s, n.movements, n.settlements)
          UNION ALL SELECT * FROM vr.set_aside_breaks(s, n.kept)) b;
  v_hash := vr.digest(jsonb_build_object('gaps', to_jsonb(v_gaps), 'breaks', v_breaks));
  SELECT count(*) INTO v_waiting FROM jsonb_array_elements(v_breaks) x WHERE x ->> 'kind' = 'WAITING';
  SELECT * INTO k FROM vr.statement_comparison x WHERE x.statement_id = s.statement_id ORDER BY x.run_no DESC LIMIT 1;
  IF k.result_hash = v_hash THEN
    RETURN jsonb_build_object('comparison_id', k.comparison_id, 'state', k.state, 'gaps', to_jsonb(k.gaps),
                              'breaks', k.break_count, 'waiting', v_waiting, 'new_breaks', 0, 'froze', false,
                              'replayed', true);
  END IF;

  -- What was known: the last comparison of this period, in any version, and the last one of the period before it.
  SELECT x.* INTO v_period FROM vr.statement_comparison x JOIN vr.statement y ON y.statement_id = x.statement_id
   WHERE y.perimeter_id = s.perimeter_id AND y.period_from = s.period_from ORDER BY x.run_no DESC LIMIT 1;
  v_earlier := (vr.comparison_before(s.perimeter_id, s.period_from)).comparison_id;
  SELECT coalesce(jsonb_agg(y.item || jsonb_build_object('known', y.known) ORDER BY y.n), '[]'),
         -- What waits for two people is nothing that anybody has to look for.
         count(*) FILTER (WHERE NOT y.known AND y.item ->> 'kind' <> 'WAITING') INTO v_breaks, v_new
    FROM (SELECT x.n, x.item, EXISTS (
                   SELECT 1 FROM vr.statement_break e
                    WHERE e.comparison_id IN (v_period.comparison_id, v_earlier) AND e.movement_ref = x.item ->> 'movement_ref'
                      -- The line may have moved in another version, or be another one in another period.
                      AND to_jsonb(e) - ARRAY['comparison_id', 'break_no', 'tenant_id', 'line_no', 'known'] = x.item - 'line_no'
                 ) AS known
            FROM jsonb_array_elements(v_breaks) WITH ORDINALITY AS x (item, n) OFFSET 0) y;
  v_froze := v_new > 0 OR NOT v_gaps <@ coalesce(v_period.gaps, '{}');
  INSERT INTO vr.statement_comparison (tenant_id, book_id, statement_id, run_no, gaps, break_count, froze, result_hash,
                                       seen_until, open_from)
  VALUES (s.tenant_id, s.book_id, s.statement_id,
          coalesce((SELECT x.run_no FROM vr.statement_comparison x WHERE x.book_id = s.book_id
                     ORDER BY x.run_no DESC LIMIT 1), 0) + 1,
          v_gaps, jsonb_array_length(v_breaks), v_froze, v_hash, n.seen_until, n.open_from)
  RETURNING * INTO k;
  INSERT INTO vr.statement_break (comparison_id, break_no, tenant_id, kind, line_no, movement_ref, event_type, direction, amount,
                                  related_ref, recorded_event_type, recorded_direction, recorded_amount, recorded_related_ref,
                                  known)
  SELECT k.comparison_id, x.n, s.tenant_id, b.*
    FROM jsonb_array_elements(v_breaks) WITH ORDINALITY AS x (item, n),
         LATERAL jsonb_to_record(x.item) AS b (kind text, line_no integer, movement_ref text, event_type text, direction text,
           amount numeric, related_ref text, recorded_event_type text, recorded_direction text, recorded_amount numeric,
           recorded_related_ref text, known boolean);

  IF v_froze THEN
    PERFORM vr.freeze_book(s.book_id, CASE k.state WHEN 'INCOMPLETE' THEN 'statement_incomplete' ELSE 'statement_breaks' END);
    INSERT INTO vr.financial_incident (tenant_id, book_id, kind, comparison_id)
    VALUES (s.tenant_id, s.book_id, CASE k.state WHEN 'INCOMPLETE' THEN 'statement_incomplete' ELSE 'statement_breaks' END,
            k.comparison_id);
  END IF;
  PERFORM vr.emit(s.tenant_id, 'statement.compared', 'statement', s.statement_id,
                  jsonb_build_object('statement_id', s.statement_id, 'comparison_id', k.comparison_id, 'book_id', k.book_id,
                                     'period_from', vr.utc_text(s.period_from), 'period_to', vr.utc_text(s.period_to),
                                     'state', k.state, 'gaps', to_jsonb(k.gaps), 'breaks', k.break_count,
                                     'waiting', v_waiting, 'new_breaks', v_new, 'froze', v_froze));
  RETURN jsonb_build_object('comparison_id', k.comparison_id, 'state', k.state, 'gaps', to_jsonb(k.gaps),
                            'breaks', k.break_count, 'waiting', v_waiting, 'new_breaks', v_new, 'froze', v_froze,
                            'replayed', false);
END $$;

CREATE OR REPLACE FUNCTION vr_api.compare_statement(p_statement_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  s vr.statement; v_unread text;
BEGIN
  SELECT * INTO s FROM vr.statement WHERE statement_id = p_statement_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'statement is not in the caller''s scope';
  END IF;
  -- Every recognition and every export of the perimeter waits for the comparison, and the comparison for them.
  PERFORM vr.lock_book_for_perimeter(c.tenant_id, s.perimeter_id, s.asset_id);
  IF NOT EXISTS (SELECT 1 FROM vr.statement_in_force x WHERE x.statement_id = s.statement_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'a later export of this period replaced the statement; compare that one';
  END IF;
  SELECT coalesce(h.movement_ref, h.provider_execution_id::text) INTO v_unread
    FROM vr.inbox x JOIN vr.observation h ON h.observation_id = x.observation_id
   WHERE x.perimeter_id = s.perimeter_id AND x.state = 'OPEN' AND x.tried_at IS NULL
     AND CASE h.assertion
           -- The books have the end of a payment, or they will have it from the statement that shows its money back.
           WHEN 'NO_EXECUTION' THEN EXISTS (
               SELECT 1 FROM (SELECT * FROM vr.set_aside_line y
                               WHERE y.tenant_id = h.tenant_id AND y.related_ref = h.provider_execution_id::text OFFSET 0) l
                WHERE l.statement_id = s.statement_id AND l.event_type = 'SET_ASIDE_RETURNED')
             AND NOT EXISTS (SELECT 1 FROM vr.execution_instruction i WHERE i.perimeter_id = h.perimeter_id
                                AND i.provider_execution_id = h.provider_execution_id AND i.state = 'NO_EXECUTION_PROVEN')
           ELSE EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.movement_ref = h.movement_ref AND l.statement_id = s.statement_id OFFSET 0)
             AND (vr.recorded_as_said(h)).movement_ref IS NULL END
   ORDER BY x.received_at LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'evidence of %s, which this statement shows, is open and no answer to it is kept: recognize_observation comes before the '
      'comparison', v_unread);
  END IF;
  -- A processor that takes the money when the request arrives has no line that says that a payment was executed. One that came back was.
  SELECT i.provider_execution_id::text INTO v_unread
    FROM vr.payments_named(s.perimeter_id, ARRAY(
           SELECT a.related_ref
             FROM (SELECT * FROM vr.statement_line x WHERE x.statement_id = s.statement_id AND x.event_type = 'EXECUTION_REVERSAL' OFFSET 0) l,
                  LATERAL (SELECT * FROM vr.statement_line y WHERE y.tenant_id = s.tenant_id AND y.movement_ref = l.related_ref OFFSET 0) a
            WHERE a.event_type = 'SET_ASIDE')) i
   WHERE i.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') ORDER BY i.dispatch_committed_at LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'this statement shows the return of payment %s, whose execution the books do not have and no line shows: the processor is asked '
      'before the comparison', v_unread);
  END IF;
  RETURN vr.compare_with_books(s);
END $$;

-- ---------------------------------------------------------------------------------------------
-- One payment
-- ---------------------------------------------------------------------------------------------

-- The lines about money set aside for a payment that the books do not explain, and money that did not come back when it failed. As in
-- vr.payment_claims, `shown` says whether a complete statement says so.
CREATE FUNCTION vr.set_aside_claims(i vr.execution_instruction, p_account uuid, p_last_from timestamptz, p_until timestamptz)
RETURNS TABLE (movement_ref text, shown boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT w.movement_ref, coalesce(w.period_from <= p_last_from, false)
    FROM (SELECT array_agg(l) AS lines FROM vr.set_aside_line l
           WHERE l.tenant_id = i.tenant_id AND l.related_ref = i.provider_execution_id::text AND l.perimeter_id = p_account) a,
         LATERAL vr.set_aside_wrong(p_account, a.lines) w
   WHERE a.lines IS NOT NULL
  UNION ALL
  SELECT h.movement_ref, true
    FROM vr.set_aside_held(p_account, ARRAY[i.instruction_id], p_last_from) h
   WHERE p_account = i.perimeter_id AND i.state = 'NO_EXECUTION_PROVEN' AND i.terminal_at < p_until - interval '1 hour'
$$;

CREATE OR REPLACE FUNCTION vr.payment_accounts(i vr.execution_instruction) RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT i.perimeter_id
  UNION
  SELECT o.perimeter_id FROM vr.observation o
   WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id = i.provider_execution_id
  UNION
  SELECT s.perimeter_id FROM vr.statement_line l JOIN vr.statement s ON s.statement_id = l.statement_id
   WHERE l.tenant_id = i.tenant_id AND l.event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')
     AND l.related_ref = i.provider_execution_id::text
  UNION
  SELECT s.perimeter_id FROM vr.statement_line l JOIN vr.statement s ON s.statement_id = l.statement_id
   WHERE l.tenant_id = i.tenant_id AND l.event_type IN ('SET_ASIDE', 'SET_ASIDE_RETURNED')
     AND l.related_ref = i.provider_execution_id::text
$$;

CREATE OR REPLACE FUNCTION vr.payment_movements(i vr.execution_instruction, p_account uuid, p_last_from timestamptz, p_until timestamptz)
RETURNS TABLE (movement_ref text, observation_id uuid, event_type text, disputed boolean, amount numeric, returned numeric,
               statement text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH heard AS MATERIALIZED (  -- the debits that the processor's callbacks and exports name for this payment
    SELECT DISTINCT CASE o.assertion WHEN 'EXECUTION_REVERSAL' THEN o.related_movement_ref ELSE o.movement_ref END AS movement_ref
      FROM vr.observation o
     WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id = i.provider_execution_id
       AND o.perimeter_id = p_account AND o.authenticity = 'VERIFIED'),
  taken AS MATERIALIZED (
    SELECT m.movement_ref, m.journal_id FROM vr.movement_in_force m
     WHERE m.perimeter_id = p_account AND m.instruction_id = i.instruction_id
    UNION ALL
    SELECT m.movement_ref, m.journal_id
      FROM heard h, LATERAL (SELECT * FROM vr.movement_in_force x
                              WHERE x.perimeter_id = p_account AND x.movement_ref = h.movement_ref OFFSET 0) m
     WHERE m.instruction_id IS NULL AND m.classification = 'EXCEPTION'),
  returned AS MATERIALIZED (
    SELECT b.debit_journal_id AS journal_id, b.movement_ref, b.amount
      FROM taken t JOIN vr.payment_reversal b ON b.debit_journal_id = t.journal_id AND b.state = 'POSTED')
  SELECT m.movement_ref, m.first_observation_id, r.event_type, m.classification = 'EXCEPTION', r.amount,
         (SELECT coalesce(sum(b.amount), 0) FROM returned b WHERE b.journal_id = m.journal_id),
         CASE WHEN l.same THEN 'SHOWN' WHEN NOT l.same THEN 'DIFFERENT' WHEN r.received_at < p_until THEN 'MISSING'
              ELSE 'AWAITED' END
    -- One lookup for each movement of the payment, whatever else the account has seen.
    FROM (SELECT t.movement_ref FROM taken t UNION SELECT b.movement_ref FROM returned b) x,
         LATERAL (SELECT * FROM vr.movement_in_force y
                   WHERE y.perimeter_id = p_account AND y.movement_ref = x.movement_ref OFFSET 0) m,
         LATERAL (SELECT * FROM vr.recorded_movement y
                   WHERE y.perimeter_id = p_account AND y.movement_ref = x.movement_ref OFFSET 0) r,
         LATERAL (SELECT bool_and((CASE y.event_type WHEN 'SET_ASIDE' THEN 'EXECUTED' ELSE y.event_type END, y.direction, y.amount)
                                    = (r.event_type, r.direction, r.amount)
                                  AND coalesce(y.related_ref = r.related_ref, true)) AS same
                    FROM vr.statement_line y
                   WHERE y.movement_ref = x.movement_ref AND EXISTS (
                           SELECT 1 FROM vr.statement_in_force s WHERE s.statement_id = y.statement_id
                              AND s.perimeter_id = p_account AND s.period_from <= p_last_from OFFSET 0)) l
$$;

CREATE OR REPLACE FUNCTION vr.payment_account(i vr.execution_instruction, p_account uuid)
RETURNS TABLE (until timestamptz, last_from timestamptz, moved boolean, debited numeric, returned numeric, disputed numeric,
               fee_disputed numeric, excepted boolean, open boolean, shown boolean, contradicted boolean, claimed boolean,
               unrecorded boolean, incidents uuid[])
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.until, s.last_from, cardinality(m.refs) > 0, m.debited, m.returned, m.disputed, m.fee_disputed, m.excepted, m.open,
         m.shown, m.contradicted, cardinality(k.refs || a.refs) > 0, k.shown OR a.shown,
         ARRAY(SELECT f.incident_id FROM vr.financial_incident f
                WHERE f.tenant_id = i.tenant_id AND f.observation_id = ANY (m.evidence)
               UNION
               SELECT f.incident_id
                 FROM vr.statement_break b JOIN vr.statement_comparison c ON c.comparison_id = b.comparison_id
                 JOIN vr.statement x ON x.statement_id = c.statement_id
                 JOIN vr.financial_incident f ON f.comparison_id = b.comparison_id
                WHERE x.perimeter_id = p_account AND b.kind <> 'WAITING'
                  AND (b.movement_ref = ANY (m.refs || k.refs || a.refs) OR b.related_ref = ANY (m.refs || i.provider_execution_id::text)))
    FROM vr.statements_complete(p_account) s,
         LATERAL (SELECT coalesce(array_agg(x.movement_ref), '{}') AS refs,
                         coalesce(array_agg(x.observation_id), '{}') AS evidence,
                         coalesce(bool_and(x.statement = 'SHOWN'), true) AS shown,
                         coalesce(bool_or(x.statement IN ('MISSING', 'DIFFERENT')), false) AS contradicted,
                         coalesce(bool_or(x.disputed), false) AS excepted,
                         coalesce(bool_or(x.disputed AND x.amount > x.returned), false) AS open,
                         coalesce(sum(x.amount) FILTER (WHERE x.event_type = 'EXECUTED'), 0) AS debited,
                         coalesce(sum(x.returned) FILTER (WHERE x.event_type = 'EXECUTED'), 0) AS returned,
                         coalesce(sum(x.amount - x.returned)
                                    FILTER (WHERE x.disputed AND x.event_type = 'EXECUTED'), 0) AS disputed,
                         coalesce(sum(x.amount - x.returned)
                                    FILTER (WHERE x.disputed AND x.event_type = 'FEE'), 0) AS fee_disputed
                    FROM vr.payment_movements(i, p_account, s.last_from, s.until) x) m,
         LATERAL (SELECT coalesce(array_agg(x.movement_ref), '{}') AS refs, coalesce(bool_or(x.shown), false) AS shown
                    FROM vr.payment_claims(i, p_account, m.refs, p_account = i.perimeter_id AND i.terminal_at IS NOT NULL
                                                                 AND m.debited = m.returned, s.last_from) x) k,
         LATERAL (SELECT coalesce(array_agg(x.movement_ref), '{}') AS refs, coalesce(bool_or(x.shown), false) AS shown
                    FROM vr.set_aside_claims(i, p_account, s.last_from, s.until) x) a
$$;

CREATE OR REPLACE FUNCTION vr.payment_moved(i vr.execution_instruction) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (EXISTS (SELECT 1 FROM vr.external_movement m WHERE m.instruction_id = i.instruction_id)
          OR EXISTS (SELECT 1 FROM vr.observation o
                      WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id = i.provider_execution_id)
          OR EXISTS (SELECT 1 FROM vr.statement_line l
                      WHERE l.tenant_id = i.tenant_id AND l.event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')
                        AND l.related_ref = i.provider_execution_id::text)
          OR EXISTS (SELECT 1 FROM vr.statement_line l
                      WHERE l.tenant_id = i.tenant_id AND l.event_type IN ('SET_ASIDE', 'SET_ASIDE_RETURNED')
                        AND l.related_ref = i.provider_execution_id::text))
     AND EXISTS (SELECT 1 FROM vr.payment_accounts(i) AS n (account), LATERAL vr.payment_account(i, n.account) x
                  WHERE x.moved OR x.claimed
                     -- Money that was set aside for it shows that the request arrived, whatever became of it.
                     OR EXISTS (SELECT 1 FROM vr.set_aside_line l WHERE l.tenant_id = i.tenant_id
                                   AND l.related_ref = i.provider_execution_id::text AND l.perimeter_id = n.account))
$$;

CREATE OR REPLACE FUNCTION vr.next_step(o vr.payment_order, i vr.execution_instruction, r vr.reservation, b vr.book, p_integration text,
                             p_at timestamptz) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF i.perimeter_id <> b.perimeter_id OR i.integration IS DISTINCT FROM p_integration OR o.reissue_of_order_id IS NOT NULL
     OR EXISTS (SELECT 1 FROM vr.payment_order x WHERE x.tenant_id = o.tenant_id AND x.reissue_of_order_id = o.order_id)
     OR EXISTS (SELECT 1 FROM vr.external_movement x WHERE x.instruction_id = i.instruction_id)
     OR EXISTS (SELECT 1 FROM vr.observation x
                 WHERE x.tenant_id = i.tenant_id AND x.provider_execution_id = i.provider_execution_id)
     OR EXISTS (SELECT 1 FROM vr.statement_line x
                 WHERE x.tenant_id = i.tenant_id AND x.event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')
                   AND x.related_ref = i.provider_execution_id::text)
     OR EXISTS (SELECT 1 FROM vr.statement_line x
                 WHERE x.tenant_id = i.tenant_id AND x.event_type IN ('SET_ASIDE', 'SET_ASIDE_RETURNED')
                   AND x.related_ref = i.provider_execution_id::text)
     OR EXISTS (SELECT 1 FROM vr.recovery_receipt x WHERE x.tenant_id = i.tenant_id) THEN
    RETURN vr.payment_answer(o.tenant_id, o.order_id, p_at) ->> 'next_action';
  END IF;
  RETURN CASE
    WHEN o.state <> 'RESERVED' THEN 'AWAIT_RESULT'
    WHEN r.expires_at <= p_at OR i.authorization_epoch <> (SELECT e.current_epoch FROM vr.authority_epoch e) THEN 'CANCEL'
    WHEN EXISTS (SELECT 1 FROM vr.payout_review x
                  WHERE x.instruction_id = i.instruction_id AND x.approved_at IS NULL AND x.rejected_at IS NULL) THEN 'APPROVE'
    ELSE 'AWAIT_DISPATCH' END;
END $$;

CREATE OR REPLACE FUNCTION vr.payment_view(p_tenant uuid, p_order uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  t vr.tenant; o vr.payment_order; i vr.execution_instruction; r vr.reservation; a record;
  v_until timestamptz; v_last_from timestamptz; v_heard timestamptz; v_restored timestamptz; v_incidents uuid[] := '{}';
  v_debited numeric; v_returned numeric; v_disputed numeric; v_fee_disputed numeric;
  v_shown boolean := true; v_moved boolean := false; v_open boolean := false; v_contradicted boolean := false;
  v_claimed boolean := false; v_unrecorded boolean := false; v_excepted boolean; v_receipt boolean;
  v_sent boolean; v_in_flight boolean; v_review boolean; v_expired boolean; v_forgotten boolean; v_again boolean;
  v_waits boolean;
  v_reconciliation text; v_action text;
BEGIN
  SELECT * INTO STRICT t FROM vr.tenant WHERE tenant_id = p_tenant;
  IF vr.awaits_recovery_resume(t) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'the tenant has not resumed since a recovery: this payment may have been sent or executed after the backup, '
                'so do not pay again; its status waits until two people approve the resume';
  END IF;
  SELECT * INTO o FROM vr.payment_order WHERE order_id = p_order AND tenant_id = p_tenant;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM vr.recovery_receipt x WHERE x.tenant_id = p_tenant AND x.order_id = p_order) THEN
      RAISE EXCEPTION USING ERRCODE = 'VR423',
        MESSAGE = 'a dispatch receipt shows that this payment was sent after the backup, and the restored ledger lacks it: do '
                  'not pay again; its status waits until two people in finance reconstruct it';
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'payment is not in the caller''s scope';
  END IF;
  SELECT * INTO STRICT i FROM vr.execution_instruction WHERE order_id = o.order_id;
  SELECT * INTO STRICT r FROM vr.reservation WHERE reservation_id = i.reservation_id;
  v_sent := i.dispatch_committed_at IS NOT NULL;
  v_in_flight := v_sent AND i.terminal_at IS NULL;

  -- What the processor's accounts say of it. Its own one gives the amounts and the times; a word of any of them counts.
  v_excepted := o.has_financial_exception;
  FOR a IN SELECT n.account = i.perimeter_id AS own, x.*
             FROM vr.payment_accounts(i) AS n (account), LATERAL vr.payment_account(i, n.account) x LOOP
    IF a.own THEN
      v_until := a.until; v_last_from := a.last_from;
      v_debited := a.debited; v_returned := a.returned; v_disputed := a.disputed;
      v_fee_disputed := a.fee_disputed + coalesce(r.fee_excess, 0);
    END IF;
    v_shown := v_shown AND a.shown;
    v_moved := v_moved OR a.moved;
    v_open := v_open OR a.open;
    v_excepted := v_excepted OR a.excepted;
    v_contradicted := v_contradicted OR a.contradicted;
    v_claimed := v_claimed OR a.claimed;
    v_unrecorded := v_unrecorded OR a.unrecorded;
    v_incidents := v_incidents || a.incidents;
  END LOOP;
  SELECT max(e.received_at) INTO v_heard FROM vr.observation e
   WHERE e.tenant_id = p_tenant AND e.provider_execution_id = i.provider_execution_id AND e.authenticity = 'VERIFIED';
  v_receipt := vr.payment_receipt_contradicts(i);
  -- The processor's statement shows a return, and two people have still to post it.
  v_waits := EXISTS (SELECT 1 FROM vr.payment_reversal x WHERE x.order_id = o.order_id AND x.state = 'VALIDATING');
  -- What the lost primary heard of a payment that had been sent is not in the books that a restore brought back.
  v_restored := vr.payment_restored_at(i);
  v_forgotten := v_sent AND v_restored IS NOT NULL AND NOT coalesce(v_restored < v_last_from, false);

  v_reconciliation := CASE
    WHEN v_open OR v_fee_disputed > 0 OR v_contradicted OR v_unrecorded OR v_receipt
         OR (o.state = 'EXECUTED' AND EXISTS (SELECT 1 FROM vr.financial_incident f
                                               WHERE f.order_id = o.order_id AND f.kind = 'CONTRADICTS_EXECUTION'
                                                 AND NOT coalesce(f.created_at < v_last_from, false))) THEN 'CONFLICT'
    WHEN NOT v_sent AND NOT v_claimed AND NOT v_moved THEN 'NOT_APPLICABLE'
    WHEN i.terminal_at IS NOT NULL AND v_shown AND NOT v_claimed AND NOT v_waits
         AND (o.state <> 'NOT_EXECUTED' OR i.terminal_at < v_last_from) THEN 'MATCHED'
    ELSE 'PENDING' END;
  v_again := v_reconciliation <> 'CONFLICT' AND NOT v_claimed
    AND (v_reconciliation = 'MATCHED' OR NOT v_excepted)
    AND CASE WHEN o.state IN ('CANCELLED', 'NOT_EXECUTED')
             THEN NOT EXISTS (SELECT 1 FROM vr.collection x
                               WHERE x.collection_id = o.refund_of_collection_id AND x.contradiction_flag)
             ELSE o.state = 'EXECUTED' AND o.direction = 'PAYOUT' AND o.returned_amount = o.amount END
    AND NOT v_forgotten;

  v_review := o.state = 'RESERVED' AND EXISTS (SELECT 1 FROM vr.payout_review x WHERE x.instruction_id = i.instruction_id
                                                  AND x.approved_at IS NULL AND x.rejected_at IS NULL);
  -- A hold that is over, or that was taken under an earlier epoch, can no longer go out.
  v_expired := r.expires_at <= p_at OR i.authorization_epoch <> (SELECT e.current_epoch FROM vr.authority_epoch e);
  v_action := CASE
    WHEN v_again THEN 'NEW_PAYMENT'
    WHEN v_reconciliation = 'CONFLICT' OR (v_claimed AND NOT v_in_flight) THEN 'INVESTIGATE'
    WHEN v_in_flight THEN 'AWAIT_RESULT'
    WHEN o.state = 'RESERVED' AND v_expired THEN 'CANCEL'
    WHEN v_review THEN 'APPROVE'
    WHEN o.state = 'RESERVED' THEN 'AWAIT_DISPATCH'
    WHEN o.state = 'EXECUTED' AND EXISTS (SELECT 1 FROM vr.payment_reversal x WHERE x.order_id = o.order_id
                                             AND x.state IN ('REPORTED', 'VALIDATING')) THEN 'AWAIT_RETURN'
    WHEN o.state = 'EXECUTED' AND o.returned_amount < o.amount THEN 'NONE'
    ELSE 'INVESTIGATE' END;

  RETURN jsonb_build_object(
    'order_id', o.order_id, 'as_of', vr.utc_text(p_at), 'direction', o.direction, 'merchant_ref', o.merchant_ref,
    'refund_of_collection_id', o.refund_of_collection_id,
    'requested', jsonb_build_object('amount', o.amount::text, 'fee_cap', o.fee_cap::text, 'asset_id', o.asset_id,
                                    'accepted_at', vr.utc_text(o.created_at)),
    'observed', jsonb_build_object('debited', v_debited::text, 'disputed', v_disputed::text, 'returned', v_returned::text,
                                   'set_aside', coalesce((SELECT h.amount FROM vr.set_aside_held(i.perimeter_id, ARRAY[i.instruction_id],
                                                                                                 'infinity') h WHERE v_debited = 0), 0)::text),
    'fee', jsonb_build_object('charged', r.fee_consumed::text, 'disputed', v_fee_disputed::text),
    'has_financial_exception', v_excepted,
    'execution_status', CASE WHEN v_review THEN 'REVIEW' ELSE o.state END,
    'fee_status', CASE WHEN v_fee_disputed > 0 THEN 'DISPUTED' ELSE r.fee_state END,
    'reconciliation_status', v_reconciliation,
    'settlement_status', 'NOT_APPLICABLE',
    'finality_status', CASE WHEN v_sent OR v_moved THEN 'NOT_ESTABLISHED' ELSE 'NOT_APPLICABLE' END,
    'may_pay_again', v_again,
    'next_action', v_action,
    'next_action_by', CASE WHEN v_action IN ('NEW_PAYMENT', 'CANCEL', 'APPROVE') THEN 'MERCHANT'
                           WHEN v_action <> 'NONE' THEN 'VOLUMERAIL' END,
    'exception_refs', (SELECT coalesce(jsonb_agg(f.incident_id ORDER BY f.created_at DESC, f.incident_id), '[]'::jsonb)
                         FROM vr.payment_incidents(i, v_incidents, v_receipt) f),
    'evidence', jsonb_build_object('last_at', vr.utc_text(v_heard),
                                   'age_seconds', CASE WHEN v_heard <= p_at THEN floor(extract(epoch FROM p_at - v_heard))
                                                       WHEN v_heard > p_at THEN 0 END,
                                   'statements_until', vr.utc_text(v_until)),
    'hold_expires_at', CASE WHEN o.state = 'RESERVED' THEN vr.utc_text(r.expires_at) END,
    'dispatch_committed_at', vr.utc_text(i.dispatch_committed_at),
    'cancel_requested_at', vr.utc_text(o.cancel_requested_at));
END $$;

-- ---------------------------------------------------------------------------------------------
-- What a merchant is told of all its payments
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr.statements_say(p_perimeter uuid, p_ref text) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE -- What was set aside is the execution only as long as it did not come back.
              WHEN l.same AND r.event_type = 'EXECUTED' AND EXISTS (
                     SELECT 1 FROM vr.set_aside_line b WHERE b.tenant_id = r.tenant_id AND b.related_ref = r.related_ref
                        AND b.perimeter_id = p_perimeter AND b.event_type = 'SET_ASIDE_RETURNED' AND b.period_from <= c.last_from) THEN 'DIFFERENT'
              WHEN l.same THEN 'SHOWN' WHEN NOT l.same THEN 'DIFFERENT' WHEN r.received_at < c.until THEN 'MISSING' ELSE 'AWAITED' END
    FROM (SELECT * FROM vr.recorded_movement x WHERE x.perimeter_id = p_perimeter AND x.movement_ref = p_ref OFFSET 0) r
    LEFT JOIN vr.statements_complete(p_perimeter) c ON true,
         LATERAL (SELECT bool_and((CASE y.event_type WHEN 'SET_ASIDE' THEN 'EXECUTED' ELSE y.event_type END, y.direction, y.amount)
                                    = (r.event_type, r.direction, r.amount)
                                  AND coalesce(y.related_ref = r.related_ref, true)) AS same
                    FROM vr.statement_line y
                   WHERE y.tenant_id = r.tenant_id AND y.movement_ref = p_ref AND EXISTS (
                           SELECT 1 FROM vr.statement_in_force s WHERE s.statement_id = y.statement_id
                              AND s.perimeter_id = p_perimeter AND s.period_from <= c.last_from OFFSET 0)) l
$$;

CREATE OR REPLACE FUNCTION vr.contradicted_executions(b vr.book, p_comparison uuid, p_from date, p_to date)
RETURNS TABLE (day date, direction text, amount numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH named AS MATERIALIZED (
    SELECT x.movement_ref FROM vr.statement_comparison c JOIN vr.statement_break x ON x.comparison_id = c.comparison_id AND x.kind <> 'MISSING'
     WHERE c.book_id = (b).book_id AND c.break_count > 0
    UNION
    SELECT x.movement_ref FROM vr.statement_break x WHERE x.comparison_id = p_comparison AND x.kind = 'MISSING'
    UNION
    SELECT k.movement_ref FROM vr.debit_correction k WHERE k.perimeter_id = (b).perimeter_id
    UNION  -- executions whose money the processor gave back: the difference names the line that says so
    SELECT m.movement_ref
      FROM vr.payments_named((b).perimeter_id, ARRAY(
             SELECT x.related_ref FROM vr.statement_comparison c JOIN vr.statement_break x ON x.comparison_id = c.comparison_id
              WHERE c.book_id = (b).book_id AND c.break_count > 0 AND x.event_type = 'SET_ASIDE_RETURNED')) i,
           LATERAL (SELECT y.movement_ref FROM vr.external_movement y WHERE y.instruction_id = i.instruction_id OFFSET 0) m)
  SELECT vr.utc_day(o.created_at), o.direction, o.amount
    FROM named n,
         LATERAL (SELECT * FROM vr.movement_in_force x WHERE x.perimeter_id = (b).perimeter_id AND x.movement_ref = n.movement_ref OFFSET 0) m
    JOIN vr.execution_instruction i ON i.instruction_id = m.instruction_id JOIN vr.payment_order o ON o.order_id = i.order_id
   WHERE m.classification = 'EXECUTION' AND vr.utc_day(o.created_at) BETWEEN p_from AND p_to
     AND vr.statements_say((b).perimeter_id, m.movement_ref) <> 'SHOWN'
$$;

CREATE FUNCTION vr.last_comparison(p_statement uuid) RETURNS SETOF vr.statement_comparison
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT * FROM vr.statement_comparison k WHERE k.statement_id = p_statement ORDER BY k.run_no DESC LIMIT 1
$$;

-- What the balance of the last complete statement, which begins at p_last_from and was compared in k, is already without: the money that is
-- set aside in it for payments of which the books hold the amount in flight, and for those that failed and whose money it does not show back.
CREATE FUNCTION vr.set_aside_in(b vr.book, p_last_from timestamptz, k vr.statement_comparison) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(sum(h.amount), 0)
    FROM vr.set_aside_held((b).perimeter_id, ARRAY(
           SELECT x.instruction_id FROM vr.execution_instruction x
            WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')
            UNION
           SELECT x.instruction_id FROM vr.execution_instruction x
            WHERE x.perimeter_id = (b).perimeter_id AND x.failed_seq >= (k).open_from
            UNION
           SELECT x.instruction_id
             FROM vr.payments_named((b).perimeter_id, ARRAY(
                    SELECT y.recorded_related_ref FROM vr.statement_break y
                     WHERE y.comparison_id = (k).comparison_id AND y.kind = 'MISSING' AND y.recorded_event_type = 'SET_ASIDE_RETURNED')) x), p_last_from) h
$$;

CREATE OR REPLACE FUNCTION vr.position_of_book(t vr.tenant, b vr.book, p_at timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH a AS MATERIALIZED (  -- an account that nothing was ever posted to has no row
    SELECT x.chart_code, y.balance FROM vr.account x JOIN vr.account_balance y ON y.account_id = x.account_id
     WHERE x.book_id = (b).book_id),
  m AS (
    SELECT coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M200'), 0) AS available,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M210'), 0) AS pending,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M220'), 0) AS held,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M230'), 0) AS in_flight,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M240'), 0) AS settling,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M250'), 0) AS frozen,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'P100'), 0) AS accessible
      FROM a)
  SELECT jsonb_build_object(
    'book_id', (b).book_id, 'asset_id', (b).asset_id, 'fund_holder', p.name, 'account_ref', f.processor_account_ref,
    'claim', (m.available + m.pending + m.held + m.in_flight + m.settling + m.frozen)::text,
    'available', m.available::text, 'pending', m.pending::text, 'held', m.held::text, 'in_flight', m.in_flight::text,
    'settling', m.settling::text, 'frozen', m.frozen::text, 'missing', greatest(m.available - m.accessible, 0)::text,
    'spendable', CASE WHEN x.reasons = '{}' THEN least(m.available, m.accessible) ELSE 0 END::text,
    'closed_by', to_jsonb(x.reasons),
    'confirmed', (
      SELECT jsonb_build_object('until', vr.utc_text(d.until),
                                'age_seconds', greatest(floor(extract(epoch FROM p_at - d.until)), 0)::bigint,
                                'balance', s.closing_balance::text, 'set_aside', vr.set_aside_in(b, d.last_from, k)::text,
                                'comparison', k.state, 'breaks', k.break_count)
        FROM vr.statements_complete((b).perimeter_id) d,
             LATERAL (SELECT y.statement_id, y.closing_balance FROM vr.statement y
                       WHERE y.perimeter_id = (b).perimeter_id AND y.period_from = d.last_from
                       ORDER BY y.version DESC LIMIT 1) s,
             LATERAL vr.last_comparison(s.statement_id) k),
    'statement_needed_by', (SELECT vr.utc_text(c.stops_at) FROM vr.statement_coverage(b, p_at) c))
    FROM m, vr.funding_perimeter f JOIN vr.party p ON p.party_id = f.fund_holder_party_id,
         LATERAL (SELECT vr.closed_by(t, b, p_at) AS reasons OFFSET 0) x
   WHERE f.perimeter_id = (b).perimeter_id
$$;

REVOKE ALL ON FUNCTION
  vr.number_failure(),
  vr.payments_named(uuid, text[]),
  vr.set_aside_held(uuid, uuid[], timestamptz),
  vr.set_aside_wrong(uuid, vr.set_aside_line[]),
  vr.set_aside_breaks(vr.statement, uuid[]),
  vr.not_shown(vr.statement),
  vr.set_aside_claims(vr.execution_instruction, uuid, timestamptz, timestamptz),
  vr.last_comparison(uuid),
  vr.set_aside_in(vr.book, timestamptz, vr.statement_comparison)
  FROM PUBLIC;
