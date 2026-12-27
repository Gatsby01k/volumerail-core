-- 0050 — A payment that comes back does not stop the merchant's book. The processor's statement shows the return, and two
-- people in finance decide on it (0038). Until they have, the books do not have that line.
--
-- Source: the state machines of the system architecture, "REPORTED → VALIDATING → POSTED or REJECTED_EVIDENCE"; the financial
-- specification, "Missing or conflicting material evidence freezes new outgoing instructions in that funding perimeter while
-- reconciliation continues"; the screens, "Incomplete export cannot show 'all matched'".
--
-- Found with the fake processor (tests/postgres/processor.test.ts). A return can be proposed only once the processor's own
-- statement shows it, and the comparison of that same statement called its line UNRECORDED and stopped the book. So every
-- payout that came back stopped all payouts of the merchant, until two people had posted the return and two people had lifted
-- the stop, although no evidence was missing and none was in conflict. Meanwhile the answer about the payment said CONFLICT and
-- INVESTIGATE, and not AWAIT_RETURN.
--
--   * A line that the books do not have is WAITING, and not UNRECORDED, when it is exactly what they will have once two people
--     post a case that waits for their decision (VALIDATING): the same reference and amount, and the debit that it names.
--   * It is still a break. The statement does not match, and whoever lifts a stop sees that. But it stops nothing by itself.
--   * When finance rejects the evidence of such a case, nothing explains the line any more. The rejection compares the
--     statements that show it once more, and that stops the book as any line does that the books do not have.
--   * compare_statement also says how many lines wait; new_breaks counts the ones that stop the book.
--   * payment_status says AWAIT_RETURN while two people decide, and PENDING, since the books and the statement do not agree yet.
--
-- Not here: an alert for a return that waits too long for its two people. A return that only a callback has reported explains no
-- line: the evidence worker presents the lines of a statement before it compares them.

-- ---------------------------------------------------------------------------------------------
-- A line that waits for two people
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.statement_break DROP CONSTRAINT statement_break_kind_check, DROP CONSTRAINT statement_break_check;
ALTER TABLE vr.statement_break
  ADD CONSTRAINT statement_break_kind_check CHECK (kind IN ('UNRECORDED', 'WAITING', 'DIFFERENT', 'MISSING')),
  ADD CONSTRAINT statement_break_check CHECK ((line_no IS NULL) = (kind = 'MISSING')
                                              AND (recorded_amount IS NULL) = (kind IN ('UNRECORDED', 'WAITING')));
COMMENT ON COLUMN vr.statement_break.kind IS
  'UNRECORDED: the books do not have this line. WAITING: they will have it once two people post the return that it shows. DIFFERENT: they have it otherwise. MISSING: no statement shows this movement of the books.';

-- Whether a line of a statement is the return that a case waits to have posted, as the books will then show it.
CREATE FUNCTION vr.return_waits(p_perimeter uuid, l vr.statement_line) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM vr.payment_reversal c JOIN vr.observation o ON o.observation_id = c.statement_observation_id
     WHERE c.perimeter_id = p_perimeter AND c.movement_ref = (l).movement_ref AND c.state = 'VALIDATING'
       AND ((l).event_type, (l).direction, (l).amount) = ('EXECUTION_REVERSAL', 'CREDIT', c.amount)
       AND coalesce((l).related_ref = o.related_movement_ref, true))
$$;

CREATE OR REPLACE FUNCTION vr.statement_breaks(s vr.statement)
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
  SELECT CASE WHEN r.movement_ref IS NOT NULL THEN 'DIFFERENT'
              WHEN vr.return_waits(s.perimeter_id, l) THEN 'WAITING' ELSE 'UNRECORDED' END,
         l.line_no, l.movement_ref, l.event_type, l.direction, l.amount, l.related_ref, r.event_type, r.direction, r.amount,
         r.related_ref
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

-- ---------------------------------------------------------------------------------------------
-- The comparison, and a rejection that needs one
-- ---------------------------------------------------------------------------------------------

-- Compares a statement with the books and writes down what does not agree. The caller holds the book.
CREATE FUNCTION vr.compare_with_books(s vr.statement) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_gaps text[]; v_breaks jsonb; v_hash text; k vr.statement_comparison;
  v_period vr.statement_comparison; v_earlier uuid; v_new integer; v_waiting integer; v_froze boolean;
BEGIN
  v_gaps := vr.statement_gaps(s);
  SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.kind, b.movement_ref, b.line_no), '[]') INTO v_breaks
    FROM vr.statement_breaks(s) b;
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
  SELECT x.comparison_id INTO v_earlier FROM vr.statement_comparison x JOIN vr.statement y ON y.statement_id = x.statement_id
   WHERE y.perimeter_id = s.perimeter_id AND y.period_from < s.period_from ORDER BY y.period_from DESC, x.run_no DESC LIMIT 1;
  SELECT coalesce(jsonb_agg(y.item || jsonb_build_object('known', y.known) ORDER BY y.n), '[]'),
         -- What waits for two people is nothing that anybody has to look for.
         count(*) FILTER (WHERE NOT y.known AND y.item ->> 'kind' <> 'WAITING') INTO v_breaks, v_new
    FROM (SELECT x.n, x.item, EXISTS (
                   SELECT 1 FROM vr.statement_break e
                    WHERE e.comparison_id IN (v_period.comparison_id, v_earlier) AND e.movement_ref = x.item ->> 'movement_ref'
                      -- The line may have moved in another version, or be another one in another period.
                      AND to_jsonb(e) - ARRAY['comparison_id', 'break_no', 'tenant_id', 'line_no', 'known'] = x.item - 'line_no'
                 ) AS known
            FROM jsonb_array_elements(v_breaks) WITH ORDINALITY AS x (item, n)) y;
  v_froze := v_new > 0 OR NOT v_gaps <@ coalesce(v_period.gaps, '{}');
  INSERT INTO vr.statement_comparison (tenant_id, book_id, statement_id, run_no, gaps, break_count, froze, result_hash)
  VALUES (s.tenant_id, s.book_id, s.statement_id,
          (SELECT coalesce(max(x.run_no), 0) + 1 FROM vr.statement_comparison x WHERE x.book_id = s.book_id),
          v_gaps, jsonb_array_length(v_breaks), v_froze, v_hash)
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
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  s vr.statement;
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
  RETURN vr.compare_with_books(s);
END $$;

CREATE OR REPLACE FUNCTION vr_api.reject_reversal_evidence(p_reversal_id uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  r vr.payment_reversal; s vr.statement; v_froze boolean := false;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a rejection needs a reason of 3-500 characters';
  END IF;
  r := vr.lock_reversal(c.tenant_id, p_reversal_id);
  IF r.state NOT IN ('REPORTED', 'VALIDATING') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('this reversal case is already decided (%s)', r.state);
  END IF;
  UPDATE vr.payment_reversal SET state = 'REJECTED_EVIDENCE', rejected_by_login = session_user,
         rejected_by_person_id = c.person_id, rejection_reason = p_reason, decided_at = clock_timestamp(), updated_at = now()
   WHERE reversal_id = r.reversal_id;
  PERFORM vr.emit_reversal(r, 'rejected', '{}');
  -- A statement that shows this line was compared while the case explained it. Now nothing does, and the book stops.
  FOR s IN SELECT x.* FROM vr.statement_in_force x
            WHERE x.perimeter_id = r.perimeter_id
              AND EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.statement_id = x.statement_id AND l.movement_ref = r.movement_ref)
              AND EXISTS (SELECT 1 FROM vr.statement_comparison k WHERE k.statement_id = x.statement_id)
            ORDER BY x.period_from LOOP
    v_froze := (vr.compare_with_books(s) ->> 'froze')::boolean OR v_froze;
  END LOOP;
  RETURN jsonb_build_object('reversal_id', r.reversal_id, 'order_id', r.order_id, 'state', 'REJECTED_EVIDENCE',
                            'froze', v_froze);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The answer about a payment
-- ---------------------------------------------------------------------------------------------

-- As in 0046, but a return that waits for two people is no claim that the books do not know.
CREATE OR REPLACE FUNCTION vr.payment_claims(i vr.execution_instruction, p_account uuid, p_refs text[], p_unpaid boolean,
                                  p_complete uuid[], p_last_from timestamptz)
RETURNS TABLE (movement_ref text, shown boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH heard AS MATERIALIZED (
    SELECT e.debit, e.received_at, e.authenticity = 'VERIFIED' AS verified
      FROM (SELECT o.*, CASE o.assertion WHEN 'EXECUTION_REVERSAL' THEN o.related_movement_ref ELSE o.movement_ref END AS debit
              FROM vr.observation o
             WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id = i.provider_execution_id
               AND o.perimeter_id = p_account AND o.assertion IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')) e
     WHERE e.debit IS NOT NULL
       AND (e.debit <> ALL (p_refs)
            OR (e.movement_ref = ANY (p_refs)
                AND NOT vr.movement_recorded_as(p_account, e.movement_ref, e.assertion, e.amount))))
  SELECT h.debit, false FROM heard h WHERE NOT coalesce(h.received_at < p_last_from, false)
  UNION ALL
  SELECT l.movement_ref, l.statement_id = ANY (p_complete)
    FROM vr.statement_line l JOIN vr.statement_in_force s ON s.statement_id = l.statement_id
   WHERE s.perimeter_id = p_account AND l.event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')
     AND l.movement_ref <> ALL (p_refs) AND NOT vr.return_waits(p_account, l)
     AND (l.related_ref = ANY (p_refs || i.provider_execution_id::text)
          OR (l.movement_ref = ANY (ARRAY(SELECT h.debit FROM heard h)) AND NOT EXISTS (
                SELECT 1 FROM vr.recorded_movement r
                 WHERE r.perimeter_id = p_account AND r.movement_ref = l.movement_ref
                   AND (r.related_ref = l.related_ref
                        OR r.movement_ref <> ALL (ARRAY(SELECT h.debit FROM heard h WHERE h.verified))))))
  UNION ALL
  SELECT l.movement_ref, false
    FROM vr.statement_in_force s JOIN vr.statement_line l ON l.statement_id = s.statement_id
   WHERE p_unpaid AND s.perimeter_id = p_account
     AND (s.period_to > i.dispatch_committed_at - interval '1 hour'
          OR EXISTS (SELECT 1 FROM vr.recovery_receipt r
                      WHERE r.tenant_id = i.tenant_id AND r.instruction_id = i.instruction_id
                        AND r.outcome IN ('RECONSTRUCTED', 'MISSING_IDENTITY')))
     AND s.period_from <= coalesce((SELECT min(c.period_from) FROM vr.statement c
                                     WHERE c.statement_id = ANY (p_complete)
                                       AND c.period_from > greatest(i.terminal_at, vr.payment_restored_at(i))), 'infinity')
     AND l.event_type = 'EXECUTED' AND l.direction = 'DEBIT' AND l.related_ref IS NULL
     AND l.amount BETWEEN i.amount AND i.amount + i.fee_cap
     AND NOT EXISTS (SELECT 1 FROM vr.external_movement m WHERE m.perimeter_id = p_account AND m.movement_ref = l.movement_ref)
$$;

-- As in 0046, but a return that waits has no incident.
CREATE OR REPLACE FUNCTION vr.payment_account(i vr.execution_instruction, p_account uuid)
RETURNS TABLE (until timestamptz, last_from timestamptz, moved boolean, debited numeric, returned numeric, disputed numeric,
               fee_disputed numeric, excepted boolean, open boolean, shown boolean, contradicted boolean, claimed boolean,
               unrecorded boolean, incidents uuid[])
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.until, s.last_from, cardinality(m.refs) > 0, m.debited, m.returned, m.disputed, m.fee_disputed, m.excepted, m.open,
         m.shown, m.contradicted, cardinality(k.refs) > 0, k.shown,
         ARRAY(SELECT f.incident_id FROM vr.financial_incident f
                WHERE f.tenant_id = i.tenant_id AND f.observation_id = ANY (m.evidence)
               UNION
               SELECT f.incident_id
                 FROM vr.statement_break b JOIN vr.statement_comparison c ON c.comparison_id = b.comparison_id
                 JOIN vr.statement x ON x.statement_id = c.statement_id
                 JOIN vr.financial_incident f ON f.comparison_id = b.comparison_id
                WHERE x.perimeter_id = p_account AND b.kind <> 'WAITING'
                  AND (b.movement_ref = ANY (m.refs || k.refs) OR b.related_ref = ANY (m.refs || i.provider_execution_id::text)))
    FROM (SELECT coalesce(array_agg(c.statement_id), '{}') AS complete, max(c.period_to) AS until,
                 max(c.period_from) AS last_from
            FROM vr.complete_statements(p_account) c) s,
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
                    FROM vr.payment_movements(i, p_account, s.complete, s.until) x) m,
         LATERAL (SELECT coalesce(array_agg(x.movement_ref), '{}') AS refs, coalesce(bool_or(x.shown), false) AS shown
                    FROM vr.payment_claims(i, p_account, m.refs, p_account = i.perimeter_id AND i.terminal_at IS NOT NULL
                                                                 AND m.debited = m.returned, s.complete, s.last_from) x) k
$$;

-- As in 0046, but nothing is matched while a return waits.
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
    'observed', jsonb_build_object('debited', v_debited::text, 'disputed', v_disputed::text, 'returned', v_returned::text),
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

REVOKE EXECUTE ON FUNCTION vr.return_waits(uuid, vr.statement_line), vr.compare_with_books(vr.statement) FROM PUBLIC;
