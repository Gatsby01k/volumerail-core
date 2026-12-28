-- 0052 — A comparison goes on from the last one. The statement of a day is compared with that day, and not with everything that
-- the account has ever seen.
--
-- Source: the operational controls, "internal command API p95 acknowledgement <=500 ms at the declared synthetic load"; the
-- evolution map, "p95 financial lock wait >50 ms or command SLO missed repeatedly at tested load"; the data model, "Auditable
-- time includes `occurred_at`, `observed_at`, `recorded_at`, DB sequence and source watermark; client wall clocks never order
-- financial truth".
--
-- compare_statement holds the book, and every payment of the merchant waits for it. Meanwhile it read each line that the
-- processor had ever shown, each movement of the account and each settlement, although all of it but the last day had been
-- compared before (0043). 0051 left this as it was.
--
--   * Movements, allocations of bank receipts and statements get numbers from one sequence, each while the book is held. So the
--     numbers say what came after what, also when the clock of the server has been set back.
--   * A comparison writes down how far it saw (seen_until). It also writes down where the next one begins (open_from): at the
--     first of what the kernel had heard of, but only after the period, so that no statement could show it yet.
--   * The next one looks at what the last one missed and at everything from open_from on. Nothing else can be missing: what was
--     shown stays shown, unless the processor replaces a statement.
--   * A comparison holds until a statement of its period, or of one before it, comes in again. Then the next one goes on from an
--     earlier one that still holds, and without any it reads everything, as before. That is also what the first comparison
--     after this migration does: the ones before it did not write down how far they saw.
--   * Each line of the statement is looked up by itself, and each settlement that it names once. A processor may number the
--     lines of every account from one on, so a line is looked up among those of its merchant only.
--
-- What a comparison finds stays the same, and so do its answer and its event. The tests keep the definition of 0050, which reads
-- everything, and compare the two for each statement of every book that they check.
--
-- Not here: how far the statements of an account are complete (0044) still follows from every one of them, one row each. The
-- comparison of an old period reads what came after it.

-- ---------------------------------------------------------------------------------------------
-- What came after what
-- ---------------------------------------------------------------------------------------------

CREATE SEQUENCE vr.db_sequence;

-- The rows that are there are numbered as they lie. No comparison goes on from one that knew only them.
ALTER TABLE vr.external_movement ADD COLUMN db_seq bigint NOT NULL DEFAULT nextval('vr.db_sequence');
ALTER TABLE vr.discharge ADD COLUMN db_seq bigint NOT NULL DEFAULT nextval('vr.db_sequence');
ALTER TABLE vr.statement ADD COLUMN db_seq bigint NOT NULL DEFAULT nextval('vr.db_sequence');
ALTER TABLE vr.external_movement ALTER COLUMN db_seq DROP DEFAULT;
ALTER TABLE vr.discharge ALTER COLUMN db_seq DROP DEFAULT;
ALTER TABLE vr.statement ALTER COLUMN db_seq DROP DEFAULT;
COMMENT ON COLUMN vr.external_movement.db_seq IS 'What came after what in this book, whatever the clock said. Given under the lock of the book.';
COMMENT ON COLUMN vr.discharge.db_seq IS 'As vr.external_movement.db_seq, from the same sequence.';
COMMENT ON COLUMN vr.statement.db_seq IS 'As vr.external_movement.db_seq, from the same sequence.';

CREATE UNIQUE INDEX external_movement_in_order ON vr.external_movement (perimeter_id, db_seq);
CREATE UNIQUE INDEX discharge_in_order ON vr.discharge (book_id, db_seq);
CREATE UNIQUE INDEX statement_in_order ON vr.statement (perimeter_id, db_seq);

-- A comparison sees everything up to some number, so none may appear below it later. Each command that writes one of these rows
-- holds the book already. One that did not would wait here, before it takes a number.
CREATE FUNCTION vr.number_in_book() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'external_movement' THEN
    PERFORM 1 FROM vr.book b WHERE b.perimeter_id = NEW.perimeter_id FOR UPDATE;
  ELSE
    PERFORM 1 FROM vr.book b WHERE b.book_id = NEW.book_id FOR UPDATE;
  END IF;
  NEW.db_seq := nextval('vr.db_sequence');
  RETURN NEW;
END $$;
CREATE TRIGGER numbered BEFORE INSERT ON vr.external_movement FOR EACH ROW EXECUTE FUNCTION vr.number_in_book();
CREATE TRIGGER numbered BEFORE INSERT ON vr.discharge FOR EACH ROW EXECUTE FUNCTION vr.number_in_book();
CREATE TRIGGER numbered BEFORE INSERT ON vr.statement FOR EACH ROW EXECUTE FUNCTION vr.number_in_book();

-- These two show whole rows of their tables.
CREATE OR REPLACE VIEW vr.statement_in_force WITH (security_invoker = true) AS
  SELECT s.* FROM vr.statement s
   WHERE NOT EXISTS (SELECT 1 FROM vr.statement n WHERE n.perimeter_id = s.perimeter_id AND n.period_from = s.period_from
                                                    AND n.version > s.version);
CREATE OR REPLACE VIEW vr.movement_in_force WITH (security_invoker = true) AS
  SELECT m.perimeter_id, m.movement_ref, m.tenant_id, m.direction, coalesce(k.corrected_amount, m.amount) AS amount,
         m.asset_id, m.instruction_id, coalesce(k.corrected_class, m.classification) AS classification,
         m.first_observation_id, coalesce(k.corrected_journal_id, m.journal_id) AS journal_id, m.recorded_at, m.db_seq
    FROM vr.external_movement m
    LEFT JOIN LATERAL (SELECT c.corrected_amount, c.corrected_class, c.corrected_journal_id FROM vr.debit_correction c
                        WHERE c.perimeter_id = m.perimeter_id AND c.movement_ref = m.movement_ref
                        ORDER BY c.version DESC LIMIT 1) k ON true;

-- ---------------------------------------------------------------------------------------------
-- The same name in another account
-- ---------------------------------------------------------------------------------------------

-- The processor names its lines, and the next account may have lines of the same names. Row security showed none of those, but
-- they were read. The payments that the lines name are looked up in the same way (0046).
DROP INDEX vr.statement_line_movement, vr.statement_line_payment, vr.statement_break_movement, vr.statement_break_related;
CREATE INDEX statement_line_movement ON vr.statement_line (tenant_id, movement_ref, statement_id);
CREATE INDEX statement_line_payment ON vr.statement_line (tenant_id, related_ref)
  WHERE event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL');
CREATE INDEX statement_break_movement ON vr.statement_break (tenant_id, movement_ref, comparison_id);
CREATE INDEX statement_break_related ON vr.statement_break (tenant_id, related_ref) WHERE related_ref IS NOT NULL;

-- ---------------------------------------------------------------------------------------------
-- What a comparison leaves to the next one
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.statement_comparison
  ADD COLUMN seen_until bigint,
  ADD COLUMN open_from  bigint;
-- Every new one says both. Those from before 0052 stay as they are: NULL.
ALTER TABLE vr.statement_comparison ADD CONSTRAINT statement_comparison_goes_on
  CHECK (seen_until IS NOT NULL AND open_from IS NOT NULL AND open_from <= seen_until + 1) NOT VALID;
COMMENT ON COLUMN vr.statement_comparison.seen_until IS
  'The greatest db_seq in the account and its book that this comparison saw. NULL before 0052.';
COMMENT ON COLUMN vr.statement_comparison.open_from IS
  'Where the next comparison begins: the least db_seq of a movement or an allocation that was received only after the period, otherwise the one after seen_until. NULL before 0052.';

-- The last comparison of the nearest period before some time that has been compared. Only the latest version of a period can be.
CREATE FUNCTION vr.comparison_before(p_perimeter uuid, p_before timestamptz) RETURNS vr.statement_comparison
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_from timestamptz := p_before; v_version integer := 0; v_statement uuid; k vr.statement_comparison;
BEGIN
  -- One statement after another, back from there: the first or second one has been compared already.
  LOOP
    SELECT x.statement_id, x.period_from, x.version INTO v_statement, v_from, v_version FROM vr.statement x
     WHERE x.perimeter_id = p_perimeter AND (x.period_from, x.version) < (v_from, v_version)
     ORDER BY x.period_from DESC, x.version DESC LIMIT 1;
    EXIT WHEN NOT FOUND;
    SELECT * INTO k FROM vr.statement_comparison c WHERE c.statement_id = v_statement ORDER BY c.run_no DESC LIMIT 1;
    EXIT WHEN FOUND;
  END LOOP;
  RETURN k;
END $$;

-- The comparison to go on from: the last one of this statement, or of the nearest period before it, that still holds. It holds
-- as long as no statement of its own period, or of one before it, has come since; after that, one of a period before that
-- statement's does. NULL if there is none. One from before 0052 does not say how far it saw, nor where to go on.
CREATE FUNCTION vr.comparison_that_holds(s vr.statement) RETURNS vr.statement_comparison
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE k vr.statement_comparison; v_since timestamptz;
BEGIN
  SELECT * INTO k FROM vr.statement_comparison c WHERE c.statement_id = s.statement_id ORDER BY c.run_no DESC LIMIT 1;
  IF NOT FOUND THEN
    k := vr.comparison_before(s.perimeter_id, s.period_from);
  END IF;
  LOOP
    SELECT min(y.period_from) INTO v_since
      FROM vr.statement z,
           LATERAL (SELECT x.period_from FROM vr.statement x
                     WHERE x.perimeter_id = s.perimeter_id AND x.db_seq > k.seen_until OFFSET 0) y
     WHERE z.statement_id = k.statement_id AND y.period_from <= z.period_from;
    IF v_since IS NULL THEN
      RETURN k;
    END IF;
    k := vr.comparison_before(s.perimeter_id, v_since);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------
-- What no statement shows
-- ---------------------------------------------------------------------------------------------

-- A settlement, by the name that a statement gives it: what is owed, what left the processor in the statements until this one, and
-- what the bank had received when the period ended. `open_from`: the first allocation of what the bank received later.
CREATE FUNCTION vr.settlement_until(s vr.statement, p_name text)
RETURNS TABLE (obligation text, amount numeric, sent numeric, arrived numeric, open_from bigint)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.obligation_id::text, o.amount, l.sent, d.arrived, d.open_from
    FROM vr.obligation o,
         LATERAL (SELECT sum(x.amount) AS sent FROM vr.statement_line x
                   WHERE x.related_ref = p_name AND x.event_type = 'SETTLEMENT' AND x.direction = 'DEBIT' AND EXISTS (
                           SELECT 1 FROM vr.statement_in_force y WHERE y.statement_id = x.statement_id
                              AND y.perimeter_id = s.perimeter_id AND y.period_from <= s.period_from OFFSET 0)) l,
         LATERAL (SELECT sum(x.amount) FILTER (WHERE r.received_at < s.period_to) AS arrived,
                         min(x.db_seq) FILTER (WHERE r.received_at >= s.period_to) AS open_from
                    FROM vr.discharge x JOIN vr.bank_receipt b ON b.receipt_id = x.receipt_id
                    JOIN vr.observation r ON r.observation_id = b.observation_id
                   WHERE x.obligation_id = o.obligation_id) d
   WHERE o.book_id = s.book_id
     AND o.obligation_id = CASE WHEN p_name ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN p_name::uuid END
$$;

-- What the kernel had heard of before the period ended and no statement shows until then: movements, and settlements of which the
-- bank has received more than has left the processor. It looks at what the comparison before this one missed and at everything
-- from its open_from on: whatever is missing now was missing then, or was open, or has come since.
CREATE FUNCTION vr.not_shown(s vr.statement, OUT movements text[], OUT settlements text[], OUT seen_until bigint,
                             OUT open_from bigint)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k vr.statement_comparison := vr.comparison_that_holds(s);
  v_from bigint := coalesce(k.open_from, 0); -- everything, unless a comparison says where to go on
  v_movement bigint; v_discharge bigint;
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
           WHERE x.perimeter_id = s.perimeter_id AND x.db_seq >= v_from) m,
         LATERAL (SELECT * FROM vr.observation r WHERE r.observation_id = m.first_observation_id OFFSET 0) o;
  SELECT array_agg(u.obligation) FILTER (WHERE u.arrived > coalesce(u.sent, 0)), min(u.open_from)
    INTO settlements, v_discharge
    FROM (SELECT b.movement_ref AS name FROM vr.statement_break b
           WHERE b.comparison_id = k.comparison_id AND b.kind = 'MISSING' AND b.recorded_event_type = 'SETTLEMENT'
           UNION
          SELECT d.obligation_id::text FROM vr.discharge d WHERE d.book_id = s.book_id AND d.db_seq >= v_from) c,
         LATERAL vr.settlement_until(s, c.name) u;
  -- Only what this comparison has seen: whatever it could not see has a greater number.
  seen_until := greatest(
    (SELECT x.db_seq FROM vr.external_movement x WHERE x.perimeter_id = s.perimeter_id ORDER BY x.db_seq DESC LIMIT 1),
    (SELECT x.db_seq FROM vr.discharge x WHERE x.book_id = s.book_id ORDER BY x.db_seq DESC LIMIT 1),
    (SELECT x.db_seq FROM vr.statement x WHERE x.perimeter_id = s.perimeter_id ORDER BY x.db_seq DESC LIMIT 1));
  open_from := least(v_movement, v_discharge, seen_until + 1);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The comparison
-- ---------------------------------------------------------------------------------------------

CREATE INDEX statement_period_end ON vr.statement (perimeter_id, period_to);

-- As in 0043. The movement of a line is looked up line by line, and of the other statements only the neighbours are read.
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
    ('OVERLAP', EXISTS (SELECT 1 FROM (SELECT * FROM vr.statement y
                                        WHERE y.perimeter_id = s.perimeter_id AND y.period_to > s.period_from OFFSET 0) x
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

-- As in 0050, for what vr.not_shown found. A settlement may leave in many lines, and it is looked at once.
DROP FUNCTION vr.statement_breaks(vr.statement);
CREATE FUNCTION vr.statement_breaks(s vr.statement, p_movements text[], p_settlements text[])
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

-- As in 0050, and it writes down where the next one goes on. The caller holds the book.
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
    FROM vr.statement_breaks(s, n.movements, n.settlements) b;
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

REVOKE EXECUTE ON FUNCTION
  vr.number_in_book(), vr.comparison_before(uuid, timestamptz), vr.comparison_that_holds(vr.statement),
  vr.settlement_until(vr.statement, text), vr.not_shown(vr.statement), vr.statement_breaks(vr.statement, text[], text[])
  FROM PUBLIC;

-- Whoever reads these rows column by column (0043) reads the new ones too.
GRANT SELECT (db_seq) ON vr.statement TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT (seen_until, open_from) ON vr.statement_comparison TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;

-- What the plans know of the new columns.
ANALYZE vr.external_movement, vr.discharge, vr.statement, vr.statement_comparison;
