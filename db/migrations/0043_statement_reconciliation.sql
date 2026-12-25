-- 0043 — The statement of a period, and its reconciliation with the books. Until now the kernel took single lines of the
-- processor's statement as observations. It compared a line that it was given with the books, and it could not notice a
-- line that nobody gave it, nor a recorded movement that the statement does not have.
--
-- Source: the financial specification, "Store source file hash, issuer/account, period, pagination/cursor,
-- opening/closing balance, schema version, collection time, row identities and duplicates. File checksum alone does not
-- establish completeness"; "Validate opening + credits - debits = closing in provider-native units; detect missing
-- intervals, changed pages and duplicate IDs"; "Match on processor account/reference/currency/amount/direction and event
-- type, not amount alone. Tolerance for principal is zero"; "never fabricate a payment to make reconciliation green";
-- "Missing or conflicting material evidence freezes new outgoing instructions in that funding perimeter while
-- reconciliation continues"; the screens, "Incomplete export cannot show 'all matched'".
--
--   * record_statement (purpose evidence) stores one export of the processor's account for a period: what it says of
--     itself, the hash of each of its pages, and its lines. An export is evidence, so an incomplete one is stored too. The
--     same export delivered again answers as before, and other content under its reference is refused (VR409).
--   * Another export of the same period is the next version of its statement, and only the latest one is in force. It says
--     how many lines of the version before it lacks or shows otherwise.
--   * compare_statement (purpose reconciliation) compares the statement in force with the books, both ways. It changes no
--     journal, no payment and no movement. It records:
--       - the gaps, why the statement is not the whole period: an unverified source, a page or a line that is not there,
--         balances that its lines do not explain, an export taken before the period ended, a line of another time, a line
--         that is there twice, no statement of the time before, a period that overlaps another one, and a balance that
--         the neighbouring statement does not continue. The statements of a perimeter are one chain from a zero balance.
--       - the breaks: a line that the books do not have (UNRECORDED), one that they have with another amount, direction,
--         event or relation (DIFFERENT), and a movement of the books that neither this statement nor an earlier one shows,
--         although the kernel heard of it before the period ended (MISSING). It cannot have happened after that.
--   * What the books have is what is in force: after the corrections of prefunds, collections, fees and debits.
--   * A settlement leaves the processor's account by a line that names its obligation. All the lines of an obligation are
--     at most its amount, and at least what the bank had received of it before the period ended.
--   * The state is INCOMPLETE with a gap, BREAKS with a break, and MATCHED with neither; no one can write another one.
--   * A gap or a break that the last comparison did not have freezes the perimeter and records an incident. One that was
--     there already does not freeze it again, so a freeze that two people lifted knowing it stays lifted.
--   * A comparison that finds the same as the last one of its statement writes nothing.
--   * Whoever lifts a freeze or a pause sees how far the statements match without a hole, and each one that does not.
--   * Checked whoever writes it: the lines of a statement are what its header counts, and no line is added to it later.
--
-- Not here: a break that two people accept as explained, which stays shown until the books or the statement change; the
-- alert that a period has no statement at all; the statements of the settlement bank; the reconciliation state of a single
-- payment; and the exchange of files with a real processor (RFI08), including whether its clock can run ahead of ours: a
-- movement that we heard of just before the end of a period would then show as MISSING until the next statement.

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('statement.recorded', 'statement', 1),
  ('statement.compared', 'statement', 1);

-- ---------------------------------------------------------------------------------------------
-- The statement of a period and its lines
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.statement (
  statement_id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  book_id         uuid NOT NULL,
  perimeter_id    uuid NOT NULL,
  export_ref      text NOT NULL,
  account_ref     text NOT NULL,
  asset_id        text NOT NULL REFERENCES vr.asset,
  schema_version  text NOT NULL CHECK (schema_version ~ '^[A-Za-z0-9._:-]{1,64}$'),
  period_from     timestamptz NOT NULL CHECK (isfinite(period_from)),
  period_to       timestamptz NOT NULL CHECK (isfinite(period_to)),
  version         integer NOT NULL CHECK (version > 0),
  opening_balance numeric(38,0) NOT NULL,
  closing_balance numeric(38,0) NOT NULL,
  line_count      integer NOT NULL CHECK (line_count >= 0),
  page_count      integer NOT NULL CHECK (page_count > 0),
  page_hashes     text[] NOT NULL CHECK (array_ndims(page_hashes) = 1 AND array_position(page_hashes, NULL) IS NULL
                    AND array_to_string(page_hashes, ',') ~ '^[0-9a-f]{64}(,[0-9a-f]{64})*$'),
  collected_at    timestamptz NOT NULL CHECK (isfinite(collected_at)),
  authenticity    text NOT NULL CHECK (authenticity IN ('VERIFIED', 'UNVERIFIED')),
  lines_received  integer NOT NULL CHECK (lines_received >= 0),
  credits         numeric(38,0) NOT NULL CHECK (credits >= 0),
  debits          numeric(38,0) NOT NULL CHECK (debits >= 0),
  restated_lines  integer NOT NULL CHECK (restated_lines >= 0),
  payload_hash    text NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by     name NOT NULL DEFAULT session_user,
  CHECK (period_from < period_to),
  UNIQUE (tenant_id, statement_id),
  UNIQUE (perimeter_id, export_ref),
  UNIQUE (perimeter_id, period_from, version),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id)
);
COMMENT ON COLUMN vr.statement.line_count IS 'How many lines the export says it has; lines_received is how many came with it.';
COMMENT ON COLUMN vr.statement.page_count IS 'How many pages the export says it has; page_hashes are those that were collected.';
COMMENT ON COLUMN vr.statement.restated_lines IS
  'How many lines of the version before, of the same period, this one lacks or shows otherwise.';

CREATE TABLE vr.statement_line (
  statement_id uuid NOT NULL,
  line_no      integer NOT NULL CHECK (line_no > 0),
  tenant_id    uuid NOT NULL,
  movement_ref text NOT NULL CHECK (length(movement_ref) BETWEEN 1 AND 200),
  event_type   text NOT NULL CHECK (event_type IN ('PREFUND_RECEIPT', 'COLLECTION_CREDIT', 'COLLECTION_FEE', 'EXECUTED',
                                                   'FEE', 'EXECUTION_REVERSAL', 'SETTLEMENT')),
  direction    text NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount       numeric(38,0) NOT NULL CHECK (amount > 0),
  occurred_at  timestamptz NOT NULL,
  related_ref  text CHECK (length(related_ref) BETWEEN 1 AND 200),
  PRIMARY KEY (statement_id, line_no),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES vr.statement (tenant_id, statement_id)
);
CREATE INDEX statement_line_movement ON vr.statement_line (movement_ref, statement_id);
CREATE INDEX statement_line_settlement ON vr.statement_line (related_ref) WHERE event_type = 'SETTLEMENT';
COMMENT ON COLUMN vr.statement_line.related_ref IS
  'What the line is about, if the export says it: the execution of a debit or of its fee, the movement of a collection''s fee or of a return, the obligation of a settlement.';

-- ---------------------------------------------------------------------------------------------
-- What a comparison found
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.statement_comparison (
  comparison_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  book_id       uuid NOT NULL,
  statement_id  uuid NOT NULL,
  run_no        integer NOT NULL CHECK (run_no > 0),
  gaps          text[] NOT NULL CHECK (array_position(gaps, NULL) IS NULL AND gaps <@ ARRAY['BALANCE', 'CONTINUITY',
                  'DUPLICATE', 'LINES', 'LINE_PERIOD', 'OVERLAP', 'PAGES', 'PERIOD_OPEN', 'PRIOR_PERIOD', 'UNVERIFIED']),
  break_count   integer NOT NULL CHECK (break_count >= 0),
  -- Generated, so that no one writes a state that the gaps and the breaks do not say.
  state         text NOT NULL GENERATED ALWAYS AS (CASE WHEN cardinality(gaps) > 0 THEN 'INCOMPLETE'
                                                        WHEN break_count > 0 THEN 'BREAKS' ELSE 'MATCHED' END) STORED,
  froze         boolean NOT NULL,
  result_hash   text NOT NULL,
  compared_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  compared_by   name NOT NULL DEFAULT session_user,
  UNIQUE (tenant_id, comparison_id),
  UNIQUE (book_id, run_no),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES vr.statement (tenant_id, statement_id)
);
CREATE INDEX statement_comparison_statement ON vr.statement_comparison (statement_id, run_no);

CREATE TABLE vr.statement_break (
  comparison_id        uuid NOT NULL,
  break_no             integer NOT NULL CHECK (break_no > 0),
  tenant_id            uuid NOT NULL,
  kind                 text NOT NULL CHECK (kind IN ('UNRECORDED', 'DIFFERENT', 'MISSING')),
  line_no              integer,
  movement_ref         text NOT NULL,
  event_type           text,
  direction            text,
  amount               numeric(38,0),
  related_ref          text,
  recorded_event_type  text,
  recorded_direction   text,
  recorded_amount      numeric(38,0),
  recorded_related_ref text,
  known                boolean NOT NULL,
  PRIMARY KEY (comparison_id, break_no),
  CHECK ((line_no IS NULL) = (kind = 'MISSING') AND (recorded_amount IS NULL) = (kind = 'UNRECORDED')),
  FOREIGN KEY (tenant_id, comparison_id) REFERENCES vr.statement_comparison (tenant_id, comparison_id)
);
COMMENT ON COLUMN vr.statement_break.known IS
  'The comparison before, of this period or of the one before it, already found the same: it froze the perimeter then.';

ALTER TABLE vr.financial_incident
  ADD COLUMN comparison_id uuid UNIQUE,
  ADD FOREIGN KEY (tenant_id, comparison_id) REFERENCES vr.statement_comparison (tenant_id, comparison_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['statement', 'statement_line', 'statement_comparison', 'statement_break'] LOOP
    EXECUTE format('CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.%I FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation()', t);
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.%I FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation()', t);
    -- The calling tenant reads its own; only the commands write them. An api login reads them with the read scope (0022).
    EXECUTE format('ALTER TABLE vr.%I ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_scope ON vr.%I FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
                      WITH CHECK (tenant_id = (SELECT vr.rls_tenant()))', t);
    EXECUTE format('CREATE POLICY api_read_scope ON vr.%I AS RESTRICTIVE FOR SELECT
                      USING ((SELECT vr.rls_api_may_read(current_user)))', t);
  END LOOP;
END $$;

-- The lines of a statement are what its header counts. Checked when lines are written, all of a statement in one INSERT, so
-- none is added later; and at COMMIT for the header, so none is left out.
CREATE FUNCTION vr.check_statement_lines(p_statement uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_wrong text;
BEGIN
  SELECT format('%s lines, credits %s, debits %s', l.n, l.credits, l.debits) INTO v_wrong
    FROM vr.statement s,
         LATERAL (SELECT count(*) AS n, coalesce(sum(x.amount) FILTER (WHERE x.direction = 'CREDIT'), 0) AS credits,
                         coalesce(sum(x.amount) FILTER (WHERE x.direction = 'DEBIT'), 0) AS debits
                    FROM vr.statement_line x WHERE x.statement_id = s.statement_id) l
   WHERE s.statement_id = p_statement
     AND (s.lines_received, s.credits, s.debits) IS DISTINCT FROM (l.n, l.credits, l.debits);
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the lines of statement %s are not what it counts (%s)', p_statement, v_wrong);
  END IF;
END $$;
CREATE FUNCTION vr.check_comparison_breaks(p_comparison uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_count integer;
BEGIN
  SELECT count(b.break_no) INTO v_count FROM vr.statement_break b WHERE b.comparison_id = p_comparison;
  IF v_count IS DISTINCT FROM (SELECT k.break_count FROM vr.statement_comparison k WHERE k.comparison_id = p_comparison) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('the breaks of comparison %s are not what it counts (%s)', p_comparison, v_count);
  END IF;
END $$;
CREATE FUNCTION vr.assert_statement() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'statement' THEN PERFORM vr.check_statement_lines(NEW.statement_id);
    WHEN 'statement_line' THEN PERFORM vr.check_statement_lines(x.statement_id) FROM (SELECT DISTINCT statement_id FROM written) x;
    WHEN 'statement_comparison' THEN PERFORM vr.check_comparison_breaks(NEW.comparison_id);
    WHEN 'statement_break' THEN PERFORM vr.check_comparison_breaks(x.comparison_id) FROM (SELECT DISTINCT comparison_id FROM written) x;
  END CASE;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER counted AFTER INSERT ON vr.statement
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_statement();
CREATE TRIGGER counted AFTER INSERT ON vr.statement_line REFERENCING NEW TABLE AS written
  FOR EACH STATEMENT EXECUTE FUNCTION vr.assert_statement();
CREATE CONSTRAINT TRIGGER counted AFTER INSERT ON vr.statement_comparison
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_statement();
CREATE TRIGGER counted AFTER INSERT ON vr.statement_break REFERENCING NEW TABLE AS written
  FOR EACH STATEMENT EXECUTE FUNCTION vr.assert_statement();

-- The latest version of each period.
CREATE VIEW vr.statement_in_force WITH (security_invoker = true) AS
  SELECT s.* FROM vr.statement s
   WHERE NOT EXISTS (SELECT 1 FROM vr.statement n WHERE n.perimeter_id = s.perimeter_id AND n.period_from = s.period_from
                                                    AND n.version > s.version);

-- Every external movement as the books have it now, after each kind of correction, with what the processor said it is and
-- when the kernel first heard of it. As vr.movement_replay reads them (0042).
CREATE VIEW vr.recorded_movement WITH (security_invoker = true) AS
  SELECT m.perimeter_id, m.movement_ref, m.tenant_id, m.direction,
         coalesce(p.corrected_amount, x.amount, f.corrected_amount, m.amount) AS amount, o.assertion AS event_type,
         CASE WHEN o.assertion IN ('EXECUTED', 'FEE') THEN o.provider_execution_id::text
              ELSE o.related_movement_ref END AS related_ref,
         o.received_at
    FROM vr.movement_in_force m
    JOIN vr.observation o ON o.observation_id = m.first_observation_id
    LEFT JOIN LATERAL vr.latest_prefund_correction(m.perimeter_id, m.movement_ref) p ON true
    LEFT JOIN vr.collection x ON x.perimeter_id = m.perimeter_id AND x.movement_ref = m.movement_ref
                             AND m.classification = 'COLLECTION'
    LEFT JOIN LATERAL (SELECT c.corrected_amount FROM vr.fee_correction c
                        WHERE c.perimeter_id = m.perimeter_id AND c.movement_ref = m.movement_ref
                        ORDER BY c.version DESC LIMIT 1) f ON true;

-- ---------------------------------------------------------------------------------------------
-- The export of a period is evidence
-- ---------------------------------------------------------------------------------------------

-- The lines of an export: objects of strings, each amount a string of minor units, each time with its offset.
CREATE FUNCTION vr.statement_rows(p_lines jsonb)
RETURNS TABLE (line_no integer, movement_ref text, event_type text, direction text, amount numeric, occurred_at timestamptz,
               related_ref text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_bad bigint;
BEGIN
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the lines of a statement are a JSON array';
  END IF;
  IF jsonb_array_length(p_lines) > 10000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a statement has at most 10000 lines; export shorter periods';
  END IF;
  SELECT min(x.n) INTO v_bad FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS x (line, n)
   WHERE CASE WHEN jsonb_typeof(x.line) <> 'object' THEN true
              ELSE x.line - ARRAY['movement_ref', 'event_type', 'direction', 'amount', 'occurred_at', 'related_ref'] <> '{}'
                OR EXISTS (SELECT 1 FROM jsonb_each(x.line) f WHERE jsonb_typeof(f.value) <> 'string')
                OR NOT x.line ?& ARRAY['movement_ref', 'event_type', 'direction', 'amount', 'occurred_at']
                OR x.line ->> 'amount' !~ '^[1-9][0-9]{0,37}$'
                OR x.line ->> 'occurred_at' !~ '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?(Z|[+-]\d\d:\d\d)$' END;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('line %s of the statement is malformed', v_bad);
  END IF;
  RETURN QUERY
    SELECT x.n::integer, x.line ->> 'movement_ref', x.line ->> 'event_type', x.line ->> 'direction',
           (x.line ->> 'amount')::numeric, (x.line ->> 'occurred_at')::timestamptz, x.line ->> 'related_ref'
      FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS x (line, n) ORDER BY x.n;
END $$;

CREATE FUNCTION vr_api.record_statement(
  p_perimeter_id uuid, p_export_ref text, p_account_ref text, p_asset_id text, p_schema_version text,
  p_period_from timestamptz, p_period_to timestamptz, p_opening_balance text, p_closing_balance text,
  p_line_count integer, p_page_count integer, p_page_hashes text[], p_collected_at timestamptz, p_authenticity text,
  p_lines jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['evidence']);
  v_book vr.book; s vr.statement; v_before uuid; v_hash text; v_account text;
BEGIN
  PERFORM vr.check_key('export reference', p_export_ref);
  -- An account can be overdrawn, so a balance has a sign, which an amount never has.
  IF NOT coalesce(p_opening_balance ~ '^(0|-?[1-9][0-9]{0,37})$' AND p_closing_balance ~ '^(0|-?[1-9][0-9]{0,37})$', false) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a balance must be a canonical string of integer minor units';
  END IF;
  IF p_collected_at > clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'an export cannot have been collected in the future';
  END IF;
  -- Times as numbers: jsonb would write them in the session's time zone.
  v_hash := vr.digest(jsonb_build_object(
    'account_ref', p_account_ref, 'asset_id', p_asset_id, 'schema_version', p_schema_version,
    'period_from', extract(epoch FROM p_period_from)::text, 'period_to', extract(epoch FROM p_period_to)::text,
    'opening_balance', p_opening_balance, 'closing_balance', p_closing_balance, 'line_count', p_line_count,
    'page_count', p_page_count, 'page_hashes', to_jsonb(p_page_hashes),
    'collected_at', extract(epoch FROM p_collected_at)::text, 'authenticity', p_authenticity, 'lines', p_lines));
  -- One export at a time: the version of a period follows from those before it.
  v_book := vr.lock_book_for_perimeter(c.tenant_id, p_perimeter_id, p_asset_id);
  SELECT * INTO s FROM vr.statement x WHERE x.perimeter_id = p_perimeter_id AND x.export_ref = p_export_ref;
  IF FOUND THEN
    IF s.payload_hash <> v_hash THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'export reference was redelivered with different content';
    END IF;
    RETURN jsonb_build_object('statement_id', s.statement_id, 'version', s.version, 'restated_lines', s.restated_lines,
                              'replayed', true);
  END IF;
  SELECT f.processor_account_ref INTO STRICT v_account FROM vr.funding_perimeter f WHERE f.perimeter_id = p_perimeter_id;
  IF p_account_ref IS DISTINCT FROM v_account THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the statement is of another account than the perimeter''s';
  END IF;

  SELECT x.statement_id, x.version INTO v_before, s.version FROM vr.statement_in_force x
   WHERE x.perimeter_id = p_perimeter_id AND x.period_from = p_period_from;
  BEGIN
    WITH l AS MATERIALIZED (SELECT * FROM vr.statement_rows(p_lines))
    INSERT INTO vr.statement (tenant_id, book_id, perimeter_id, export_ref, account_ref, asset_id, schema_version, period_from,
                              period_to, version, opening_balance, closing_balance, line_count, page_count, page_hashes,
                              collected_at, authenticity, lines_received, credits, debits, restated_lines, payload_hash)
    SELECT c.tenant_id, v_book.book_id, p_perimeter_id, p_export_ref, p_account_ref, p_asset_id, p_schema_version,
           p_period_from, p_period_to, coalesce(s.version, 0) + 1, p_opening_balance::numeric, p_closing_balance::numeric,
           p_line_count, p_page_count, p_page_hashes, p_collected_at, p_authenticity,
           (SELECT count(*) FROM l),
           (SELECT coalesce(sum(l.amount), 0) FROM l WHERE l.direction = 'CREDIT'),
           (SELECT coalesce(sum(l.amount), 0) FROM l WHERE l.direction = 'DEBIT'),
           (SELECT count(*) FROM (SELECT b.movement_ref, b.event_type, b.direction, b.amount, b.occurred_at, b.related_ref
                                    FROM vr.statement_line b WHERE b.statement_id = v_before
                                  EXCEPT ALL
                                  SELECT l.movement_ref, l.event_type, l.direction, l.amount, l.occurred_at, l.related_ref
                                    FROM l) AS gone),
           v_hash
    RETURNING * INTO s;
    INSERT INTO vr.statement_line (statement_id, line_no, tenant_id, movement_ref, event_type, direction, amount, occurred_at,
                                   related_ref)
    SELECT s.statement_id, l.line_no, c.tenant_id, l.movement_ref, l.event_type, l.direction, l.amount, l.occurred_at, l.related_ref
      FROM vr.statement_rows(p_lines) l;
  EXCEPTION
    WHEN check_violation OR not_null_violation OR numeric_value_out_of_range OR datetime_field_overflow
         OR invalid_datetime_format THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the statement is malformed: ' || SQLERRM;
  END;
  PERFORM vr.emit(c.tenant_id, 'statement.recorded', 'statement', s.statement_id,
                  jsonb_build_object('statement_id', s.statement_id, 'book_id', s.book_id, 'version', s.version,
                                     'period_from', vr.utc_text(s.period_from), 'period_to', vr.utc_text(s.period_to),
                                     'lines', s.lines_received, 'restated_lines', s.restated_lines));
  RETURN jsonb_build_object('statement_id', s.statement_id, 'version', s.version, 'restated_lines', s.restated_lines,
                            'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The comparison
-- ---------------------------------------------------------------------------------------------

-- Why a statement is not the whole of its period.
CREATE FUNCTION vr.statement_gaps(s vr.statement) RETURNS text[]
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_before vr.statement; v_gaps text[];
BEGIN
  SELECT * INTO v_before FROM vr.statement_in_force x
   WHERE x.perimeter_id = s.perimeter_id AND x.period_from < s.period_from ORDER BY x.period_from DESC LIMIT 1;
  SELECT coalesce(array_agg(g.gap ORDER BY g.gap), '{}') INTO v_gaps FROM (VALUES
    ('UNVERIFIED', s.authenticity <> 'VERIFIED'),
    ('PAGES', cardinality(s.page_hashes) <> s.page_count),
    ('LINES', s.lines_received <> s.line_count),
    ('BALANCE', s.opening_balance + s.credits - s.debits <> s.closing_balance),
    ('PERIOD_OPEN', s.collected_at < s.period_to),
    ('LINE_PERIOD', EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.statement_id = s.statement_id
                               AND NOT (l.occurred_at >= s.period_from AND l.occurred_at < s.period_to))),
    ('DUPLICATE', EXISTS (SELECT 1 FROM vr.statement_line l JOIN vr.statement_line d ON d.movement_ref = l.movement_ref
                            JOIN vr.statement_in_force x ON x.statement_id = d.statement_id AND x.perimeter_id = s.perimeter_id
                           WHERE l.statement_id = s.statement_id AND (d.statement_id, d.line_no) <> (l.statement_id, l.line_no))),
    -- The first statement of a perimeter begins with nothing: money that was there before has no statement.
    ('PRIOR_PERIOD', CASE WHEN v_before.statement_id IS NULL THEN s.opening_balance <> 0
                          ELSE v_before.period_to < s.period_from END),
    ('OVERLAP', EXISTS (SELECT 1 FROM vr.statement_in_force x
                         WHERE x.perimeter_id = s.perimeter_id AND x.period_from <> s.period_from
                           AND x.period_from < s.period_to AND x.period_to > s.period_from)),
    ('CONTINUITY', EXISTS (SELECT 1 FROM vr.statement_in_force x
                            WHERE x.perimeter_id = s.perimeter_id
                              AND ((x.period_to = s.period_from AND x.closing_balance <> s.opening_balance)
                                   OR (x.period_from = s.period_to AND x.opening_balance <> s.closing_balance))))
  ) AS g (gap, found) WHERE g.found;
  RETURN v_gaps;
END $$;

-- Where a statement in force and the books say different things.
CREATE FUNCTION vr.statement_breaks(s vr.statement)
RETURNS TABLE (kind text, line_no integer, movement_ref text, event_type text, direction text, amount numeric, related_ref text,
               recorded_event_type text, recorded_direction text, recorded_amount numeric, recorded_related_ref text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH shown AS MATERIALIZED (  -- what the processor showed until the end of this period
    SELECT l.* FROM vr.statement_line l JOIN vr.statement_in_force x ON x.statement_id = l.statement_id
     WHERE x.perimeter_id = s.perimeter_id AND x.period_from <= s.period_from),
  owed AS MATERIALIZED (  -- each settlement: what is owed, what left the processor and what the bank had received by then
    SELECT o.obligation_id::text AS obligation, o.amount,
           (SELECT sum(l.amount) FROM shown l
             WHERE l.event_type = 'SETTLEMENT' AND l.direction = 'DEBIT' AND l.related_ref = o.obligation_id::text) AS sent,
           (SELECT sum(d.amount) FROM vr.discharge d JOIN vr.bank_receipt b ON b.receipt_id = d.receipt_id
              JOIN vr.observation r ON r.observation_id = b.observation_id
             WHERE d.obligation_id = o.obligation_id AND r.received_at < s.period_to) AS arrived
      FROM vr.obligation o WHERE o.book_id = s.book_id)
  SELECT CASE WHEN r.movement_ref IS NULL THEN 'UNRECORDED' ELSE 'DIFFERENT' END, l.line_no, l.movement_ref, l.event_type,
         l.direction, l.amount, l.related_ref, r.event_type, r.direction, r.amount, r.related_ref
    FROM vr.statement_line l
    LEFT JOIN vr.recorded_movement r ON r.perimeter_id = s.perimeter_id AND r.movement_ref = l.movement_ref
   WHERE l.statement_id = s.statement_id AND (l.event_type <> 'SETTLEMENT' OR r.movement_ref IS NOT NULL)
     AND (r.movement_ref IS NULL OR (l.event_type, l.direction, l.amount) <> (r.event_type, r.direction, r.amount)
          OR l.related_ref <> r.related_ref)
  UNION ALL
  SELECT CASE WHEN o.obligation IS NULL THEN 'UNRECORDED' ELSE 'DIFFERENT' END, l.line_no, l.movement_ref, l.event_type,
         l.direction, l.amount, l.related_ref, CASE WHEN o.obligation IS NOT NULL THEN 'SETTLEMENT' END,
         CASE WHEN o.obligation IS NOT NULL THEN 'DEBIT' END, o.amount, o.obligation
    FROM vr.statement_line l
    LEFT JOIN owed o ON o.obligation = l.related_ref AND l.direction = 'DEBIT'
   WHERE l.statement_id = s.statement_id AND l.event_type = 'SETTLEMENT'
     AND NOT EXISTS (SELECT 1 FROM vr.external_movement m WHERE m.perimeter_id = s.perimeter_id AND m.movement_ref = l.movement_ref)
     AND (o.obligation IS NULL OR o.sent > o.amount)
  UNION ALL
  SELECT 'MISSING', NULL, r.movement_ref, NULL, NULL, NULL, NULL, r.event_type, r.direction, r.amount, r.related_ref
    FROM vr.recorded_movement r
   WHERE r.perimeter_id = s.perimeter_id AND r.received_at < s.period_to
     AND NOT EXISTS (SELECT 1 FROM shown l WHERE l.movement_ref = r.movement_ref)
  UNION ALL
  SELECT 'MISSING', NULL, o.obligation, NULL, NULL, o.sent, NULL, 'SETTLEMENT', 'DEBIT', o.arrived, o.obligation
    FROM owed o WHERE o.arrived > coalesce(o.sent, 0)
$$;

CREATE FUNCTION vr_api.compare_statement(p_statement_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  s vr.statement; v_book vr.book; v_gaps text[]; v_breaks jsonb; v_hash text; k vr.statement_comparison;
  v_period vr.statement_comparison; v_earlier uuid; v_new integer; v_froze boolean;
BEGIN
  SELECT * INTO s FROM vr.statement WHERE statement_id = p_statement_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'statement is not in the caller''s scope';
  END IF;
  -- Every recognition and every export of the perimeter waits for the comparison, and the comparison for them.
  v_book := vr.lock_book_for_perimeter(c.tenant_id, s.perimeter_id, s.asset_id);
  IF NOT EXISTS (SELECT 1 FROM vr.statement_in_force x WHERE x.statement_id = s.statement_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'a later export of this period replaced the statement; compare that one';
  END IF;

  v_gaps := vr.statement_gaps(s);
  SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.kind, b.movement_ref, b.line_no), '[]') INTO v_breaks
    FROM vr.statement_breaks(s) b;
  v_hash := vr.digest(jsonb_build_object('gaps', to_jsonb(v_gaps), 'breaks', v_breaks));
  SELECT * INTO k FROM vr.statement_comparison x WHERE x.statement_id = s.statement_id ORDER BY x.run_no DESC LIMIT 1;
  IF k.result_hash = v_hash THEN
    RETURN jsonb_build_object('comparison_id', k.comparison_id, 'state', k.state, 'gaps', to_jsonb(k.gaps),
                              'breaks', k.break_count, 'new_breaks', 0, 'froze', false, 'replayed', true);
  END IF;

  -- What was known: the last comparison of this period, in any version, and the last one of the period before it.
  SELECT x.* INTO v_period FROM vr.statement_comparison x JOIN vr.statement y ON y.statement_id = x.statement_id
   WHERE y.perimeter_id = s.perimeter_id AND y.period_from = s.period_from ORDER BY x.run_no DESC LIMIT 1;
  SELECT x.comparison_id INTO v_earlier FROM vr.statement_comparison x JOIN vr.statement y ON y.statement_id = x.statement_id
   WHERE y.perimeter_id = s.perimeter_id AND y.period_from < s.period_from ORDER BY y.period_from DESC, x.run_no DESC LIMIT 1;
  SELECT coalesce(jsonb_agg(y.item || jsonb_build_object('known', y.known) ORDER BY y.n), '[]'),
         count(*) FILTER (WHERE NOT y.known) INTO v_breaks, v_new
    FROM (SELECT x.n, x.item, EXISTS (
                   SELECT 1 FROM vr.statement_break e
                    WHERE e.comparison_id IN (v_period.comparison_id, v_earlier) AND e.movement_ref = x.item ->> 'movement_ref'
                      -- The line may have moved in another version, or be another one in another period.
                      AND to_jsonb(e) - ARRAY['comparison_id', 'break_no', 'tenant_id', 'line_no', 'known'] = x.item - 'line_no'
                 ) AS known
            FROM jsonb_array_elements(v_breaks) WITH ORDINALITY AS x (item, n)) y;
  v_froze := v_new > 0 OR NOT v_gaps <@ coalesce(v_period.gaps, '{}');
  INSERT INTO vr.statement_comparison (tenant_id, book_id, statement_id, run_no, gaps, break_count, froze, result_hash)
  VALUES (c.tenant_id, v_book.book_id, s.statement_id,
          (SELECT coalesce(max(x.run_no), 0) + 1 FROM vr.statement_comparison x WHERE x.book_id = v_book.book_id),
          v_gaps, jsonb_array_length(v_breaks), v_froze, v_hash)
  RETURNING * INTO k;
  INSERT INTO vr.statement_break (comparison_id, break_no, tenant_id, kind, line_no, movement_ref, event_type, direction, amount,
                                  related_ref, recorded_event_type, recorded_direction, recorded_amount, recorded_related_ref,
                                  known)
  SELECT k.comparison_id, x.n, c.tenant_id, b.*
    FROM jsonb_array_elements(v_breaks) WITH ORDINALITY AS x (item, n),
         LATERAL jsonb_to_record(x.item) AS b (kind text, line_no integer, movement_ref text, event_type text, direction text,
           amount numeric, related_ref text, recorded_event_type text, recorded_direction text, recorded_amount numeric,
           recorded_related_ref text, known boolean);

  IF v_froze THEN
    PERFORM vr.freeze_book(v_book.book_id, CASE k.state WHEN 'INCOMPLETE' THEN 'statement_incomplete' ELSE 'statement_breaks' END);
    INSERT INTO vr.financial_incident (tenant_id, book_id, kind, comparison_id)
    VALUES (c.tenant_id, v_book.book_id, CASE k.state WHEN 'INCOMPLETE' THEN 'statement_incomplete' ELSE 'statement_breaks' END,
            k.comparison_id);
  END IF;
  PERFORM vr.emit(c.tenant_id, 'statement.compared', 'statement', s.statement_id,
                  jsonb_build_object('statement_id', s.statement_id, 'comparison_id', k.comparison_id, 'book_id', k.book_id,
                                     'period_from', vr.utc_text(s.period_from), 'period_to', vr.utc_text(s.period_to),
                                     'state', k.state, 'gaps', to_jsonb(k.gaps), 'breaks', k.break_count,
                                     'new_breaks', v_new, 'froze', v_froze));
  RETURN jsonb_build_object('comparison_id', k.comparison_id, 'state', k.state, 'gaps', to_jsonb(k.gaps),
                            'breaks', k.break_count, 'new_breaks', v_new, 'froze', v_froze, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Whoever lifts a freeze or a pause sees the statements
-- ---------------------------------------------------------------------------------------------

-- How far the statements of a perimeter match one after another, and each one in force that does not match.
CREATE FUNCTION vr.statement_exposure(p_perimeter uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'matched_until', vr.utc_text(max(x.period_to) FILTER (WHERE x.matched_so_far)),
    'open', coalesce(jsonb_agg(jsonb_build_object('statement_id', x.statement_id, 'version', x.version,
                                                  'period_from', vr.utc_text(x.period_from), 'period_to', vr.utc_text(x.period_to),
                                                  'state', x.state, 'gaps', x.gaps, 'breaks', x.breaks)
                               ORDER BY x.period_from) FILTER (WHERE x.state <> 'MATCHED'), '[]'::jsonb))
    FROM (SELECT s.statement_id, s.version, s.period_from, s.period_to, coalesce(k.state, 'NOT_COMPARED') AS state,
                 coalesce(to_jsonb(k.gaps), '[]'::jsonb) AS gaps, coalesce(k.break_count, 0) AS breaks,
                 bool_and(coalesce(k.state = 'MATCHED', false)) OVER (ORDER BY s.period_from) AS matched_so_far
            FROM vr.statement_in_force s
            LEFT JOIN LATERAL (SELECT y.state, y.gaps, y.break_count FROM vr.statement_comparison y
                                WHERE y.statement_id = s.statement_id ORDER BY y.run_no DESC LIMIT 1) k ON true
           WHERE s.perimeter_id = p_perimeter) x
$$;

-- As in 0033, with the statements.
CREATE OR REPLACE FUNCTION vr.book_exposure(p_book uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'authority_epoch', (SELECT e.current_epoch FROM vr.authority_epoch e)::text,
    'book_id', b.book_id, 'asset_id', b.asset_id,
    'restriction_state', b.restriction_state, 'restriction_reason', b.restriction_reason,
    'incidents', (SELECT coalesce(jsonb_agg(jsonb_build_object('incident_id', f.incident_id, 'kind', f.kind,
                                                               'order_id', f.order_id, 'amount', f.amount::text)
                                            ORDER BY f.created_at, f.incident_id), '[]'::jsonb)
                    FROM vr.financial_incident f WHERE f.book_id = b.book_id),
    'disputed', coalesce(vr.balance_of(b.book_id, 'X900'), 0)::text,
    'deficit', coalesce(vr.balance_of(b.book_id, 'X901'), 0)::text,
    'statements', CASE b.book_class WHEN 'SERVICING' THEN vr.statement_exposure(b.perimeter_id) END,
    'committed_unresolved', (SELECT coalesce(jsonb_agg(jsonb_build_object('instruction_id', i.instruction_id,
                                                                          'order_id', i.order_id, 'state', i.state,
                                                                          'amount', i.amount::text)
                                                       ORDER BY i.created_at, i.instruction_id), '[]'::jsonb)
                               FROM vr.execution_instruction i
                              WHERE i.book_id = b.book_id AND i.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')),
    'held_principal', (SELECT coalesce(sum(r.principal_amount), 0)::text FROM vr.reservation r
                        WHERE r.book_id = b.book_id AND r.principal_state = 'HELD'),
    'unfrozen_before', (SELECT count(*) FROM vr.control_change x WHERE x.book_id = b.book_id),
    'merchant_role', CASE b.book_class WHEN 'SERVICING'
                     THEN vr.role_exposure(b.merchant_party_id, 'MERCHANT', b.asset_id, n.at) END,
    'fund_holder_role', (SELECT vr.role_exposure(h.fund_holder_party_id, 'FUND_HOLDER', b.asset_id, n.at)
                           FROM vr.funding_perimeter h WHERE h.perimeter_id = b.perimeter_id),
    'settlement_destination', (SELECT jsonb_build_object(
                                 'destination_id', d.destination_id, 'version', d.version, 'status', d.status,
                                 'destination_digest', d.destination_digest, 'country', d.country,
                                 'usable_from', CASE d.status WHEN 'APPROVED'
                                                THEN vr.utc_text(vr.destination_usable_from(d)) END)
                                 FROM vr.latest_settlement_destination(b.book_id) d WHERE d.destination_id IS NOT NULL),
    'payout_limits', CASE b.book_class WHEN 'SERVICING'
                     THEN vr.payout_limits(b) || jsonb_build_object('version', b.payout_limits_version) END,
    'approved_batches', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                  'batch_id', s.batch_id, 'total', s.total::text,
                                  'destination_version', q.destination_version,
                                  'authorization_epoch', q.authorization_epoch::text,
                                  'expires_at', vr.utc_text(s.expires_at))
                                ORDER BY s.approved_at, s.batch_id), '[]'::jsonb)
                           FROM vr.settlement_batch s JOIN vr.approval_proposal q ON q.proposal_id = s.batch_id
                          WHERE s.book_id = b.book_id AND s.state = 'APPROVED'))
  FROM vr.book b, (SELECT clock_timestamp() AS at) n WHERE b.book_id = p_book
$$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each new command belongs to one purpose group; the
-- replaced function keeps its grants. The login that recorded an export or compared it is read only by operations and
-- finance (0012, 0020). The views are the kernel's own.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.statement, vr.statement_line, vr.statement_comparison, vr.statement_break, vr.statement_in_force,
              vr.recorded_movement FROM PUBLIC;
GRANT SELECT ON vr.statement, vr.statement_comparison TO vr_rt_operations, vr_rt_finance;
GRANT SELECT (statement_id, tenant_id, book_id, perimeter_id, export_ref, account_ref, asset_id, schema_version, period_from,
              period_to, version, opening_balance, closing_balance, line_count, page_count, page_hashes, collected_at,
              authenticity, lines_received, credits, debits, restated_lines, payload_hash, recorded_at)
  ON vr.statement TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT (comparison_id, tenant_id, book_id, statement_id, run_no, gaps, break_count, state, froze, result_hash, compared_at)
  ON vr.statement_comparison TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT ON vr.statement_line, vr.statement_break TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                                         vr_rt_operations, vr_rt_finance;
REVOKE EXECUTE ON FUNCTION
  vr.check_statement_lines(uuid),
  vr.check_comparison_breaks(uuid),
  vr.assert_statement(),
  vr.statement_rows(jsonb),
  vr.statement_gaps(vr.statement),
  vr.statement_breaks(vr.statement),
  vr.statement_exposure(uuid),
  vr_api.record_statement(uuid, text, text, text, text, timestamptz, timestamptz, text, text, integer, integer, text[],
                          timestamptz, text, jsonb),
  vr_api.compare_statement(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  vr_api.record_statement(uuid, text, text, text, text, timestamptz, timestamptz, text, text, integer, integer, text[],
                          timestamptz, text, jsonb) TO vr_rt_evidence;
GRANT EXECUTE ON FUNCTION vr_api.compare_statement(uuid) TO vr_rt_reconciliation;
