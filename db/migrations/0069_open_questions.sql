-- 0069: the kernel says what a processor has to be asked about.
--
-- Source: the foundation's "Query/investigate; resend only existing identity under verified guarantee", "Recognize once from trusted
-- query/evidence; reconcile" and "Every item has an owner, amount/currency, source, evidence age, next safe action and escalation time".
--
-- A message can be lost, and a statement does not say everything: that a payment failed or cost nothing, or that the money of a payer
-- can be used now. So the evidence worker asks the processor. What it asks about it had read from the tables itself: every payment
-- without an end or without a known fee at once, however many there were, and the credits with a cursor of its own. That is the same as
-- with the gateway before 0068: the kernel's rule once more, outside of the kernel, by a query that has no plan of its own (0054, 0067).
--
-- open_questions names what the books do not know yet about one account:
--
--   RESULT   a payment that was sent and has not ended: what became of it;
--   FEE      one that has ended while money is still held for its fee: what it cost, or that it cost nothing;
--   RELEASE  money of a payer that cannot be used yet: whether it can be used now.
--
-- They are what waits in the queues UNKNOWN_RESULT, FEE and COLLECTION (0055), whoever takes the next step there. An answer of the
-- processor is evidence like any other: it is recorded, and the kernel says what follows from it (0056).

-- The oldest first in each of them. The payments without an end have such an index since 0068.
DROP INDEX vr.reservation_fee_open;
CREATE INDEX reservation_fee_open ON vr.reservation (tenant_id, book_id, created_at, reservation_id)
  WHERE fee_state = 'HELD' AND principal_state IN ('CONSUMED', 'RELEASED') AND fee_cap > 0;
DROP INDEX vr.collection_pending;
CREATE INDEX collection_pending ON vr.collection (tenant_id, book_id, created_at, collection_id) WHERE state = 'PROVISIONAL';

-- At most p_limit questions of each kind, those behind a payment sent at p_result_at, a reservation of p_fee_at and a credit of p_release_at.
-- The names in the comparisons are plain ones: row-level security lets an index use a condition only if nothing in it could tell anybody
-- what is in a row, and PostgreSQL does not count COALESCE among what cannot. With one, the answer read everything before that place.
CREATE FUNCTION vr.open_questions_of_book(b vr.book, p_result_at timestamptz, p_result uuid, p_fee_at timestamptz, p_fee uuid,
                                          p_release_at timestamptz, p_release uuid, p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH q AS MATERIALIZED (
    SELECT x.*, row_number() OVER (PARTITION BY x.kind ORDER BY x.at, x.id) AS place
      FROM (
        (SELECT 1 AS kind, 'RESULT' AS about, i.instruction_id AS subject, i.provider_execution_id AS execution, NULL::text AS movement,
                i.dispatch_committed_at AS since, i.dispatch_committed_at AS at, i.instruction_id AS id
           FROM (VALUES ('DISPATCH_COMMITTED'), ('ACKNOWLEDGED'), ('UNKNOWN')) AS s (state)
          CROSS JOIN LATERAL (
                SELECT x.* FROM vr.execution_instruction x
                 WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state = s.state
                   AND x.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')
                   AND (x.dispatch_committed_at, x.instruction_id) > (p_result_at, p_result)
                 ORDER BY x.dispatch_committed_at, x.instruction_id LIMIT p_limit + 1) i)
        UNION ALL
        (SELECT 2, 'FEE', i.instruction_id, i.provider_execution_id, NULL, i.terminal_at, r.created_at, r.reservation_id
           FROM (SELECT x.* FROM vr.reservation x
                  WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id
                    AND x.fee_state = 'HELD' AND x.principal_state IN ('CONSUMED', 'RELEASED') AND x.fee_cap > 0
                    AND (x.created_at, x.reservation_id) > (p_fee_at, p_fee)
                  ORDER BY x.created_at, x.reservation_id LIMIT p_limit + 1) r
          CROSS JOIN LATERAL (SELECT x.* FROM vr.execution_instruction x WHERE x.order_id = r.order_id OFFSET 0) i)
        UNION ALL
        (SELECT 3, 'RELEASE', x.collection_id, NULL, x.movement_ref, x.created_at, x.created_at, x.collection_id
           FROM vr.collection x
          WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state = 'PROVISIONAL'
            AND (x.created_at, x.collection_id) > (p_release_at, p_release)
          ORDER BY x.created_at, x.collection_id LIMIT p_limit + 1)) x)
  SELECT jsonb_build_object(
    'questions', coalesce(jsonb_agg(jsonb_build_object(
                   'about', q.about, 'subject_id', q.subject, 'provider_execution_id', q.execution, 'movement_ref', q.movement,
                   'since', vr.utc_text(q.since)) ORDER BY q.kind, q.place) FILTER (WHERE q.place <= p_limit), '[]'),
    'more', coalesce(jsonb_agg(DISTINCT q.about) FILTER (WHERE q.place > p_limit), '[]'))
    FROM q
$$;

-- Many questions stay open for hours or days: the processor has the payment, or the money of a payer is pending there. So whoever asks goes
-- on behind the last question of each kind that it was told of, and begins with the oldest again when no more wait.
CREATE FUNCTION vr_api.open_questions(
  p_perimeter_id uuid, p_result_after uuid DEFAULT NULL, p_fee_after uuid DEFAULT NULL, p_release_after uuid DEFAULT NULL,
  p_limit integer DEFAULT 100
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  b vr.book; v_at timestamptz := clock_timestamp();
  -- Everything is behind these, and a question that the caller names takes their place.
  v_result_at timestamptz := '-infinity'; v_result uuid := '00000000-0000-0000-0000-000000000000';
  v_fee_at timestamptz := '-infinity'; v_fee uuid := '00000000-0000-0000-0000-000000000000';
  v_release_at timestamptz := '-infinity'; v_release uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one answer names at most 1-1000 questions of each kind';
  END IF;
  SELECT * INTO b FROM vr.book x WHERE x.perimeter_id = p_perimeter_id AND x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'funding perimeter is not in the caller''s scope';
  END IF;
  IF p_result_after IS NOT NULL THEN
    SELECT x.dispatch_committed_at, x.instruction_id INTO v_result_at, v_result FROM vr.execution_instruction x
     WHERE x.instruction_id = p_result_after AND x.tenant_id = c.tenant_id AND x.book_id = b.book_id;
  END IF;
  IF p_fee_after IS NOT NULL THEN
    SELECT r.created_at, r.reservation_id INTO v_fee_at, v_fee
      FROM vr.execution_instruction x JOIN vr.reservation r ON r.reservation_id = x.reservation_id
     WHERE x.instruction_id = p_fee_after AND x.tenant_id = c.tenant_id AND x.book_id = b.book_id;
  END IF;
  IF p_release_after IS NOT NULL THEN
    SELECT x.created_at, x.collection_id INTO v_release_at, v_release FROM vr.collection x
     WHERE x.collection_id = p_release_after AND x.tenant_id = c.tenant_id AND x.book_id = b.book_id;
  END IF;
  -- Not found, or never sent.
  IF num_nulls(v_result_at, v_fee_at, v_release_at) > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'the questions go on behind a payment or a credit of this account';
  END IF;
  RETURN jsonb_build_object('as_of', vr.utc_text(v_at), 'book_id', b.book_id)
         || vr.open_questions_of_book(b, v_result_at, v_result, v_fee_at, v_fee, v_release_at, v_release, p_limit);
END $$;

REVOKE ALL ON FUNCTION vr.open_questions_of_book(vr.book, timestamptz, uuid, timestamptz, uuid, timestamptz, uuid, integer),
                       vr_api.open_questions(uuid, uuid, uuid, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.open_questions(uuid, uuid, uuid, uuid, integer) TO vr_rt_reconciliation;
