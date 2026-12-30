-- 0073 — The requests to players among the payments of a merchant
--
-- Source: §9 of the system architecture: "create/get collection, payout and refund" and "cursor pagination"; the workflows, collection:
-- "reconciled collection rate"; the product architecture: "The metric 'payment success' uses a declared denominator: eligible submitted
-- orders, financial execution confirmed, and separately reconciled/settled orders. Invalid customer requests and provider outages must not
-- be silently removed to improve a marketing percentage."
--
-- Until 0073 a merchant could ask what became of one request (0071), if it had kept the id. Its lists, the search and the figures knew only the
-- money that had come. So nobody could say how many of the players who were asked have paid.
--
--   * merchant_payments has a fifth list, REQUEST: what the merchant has asked players for, the newest first. It says of each what
--     collection_intent_status says of it.
--   * find_payments finds a request by the merchant's reference, by the name under which the processor knows it, and by its id. Under the
--     processor's name it also finds the payments that came for it.
--   * payment_figures tells the requests of each day beside the payouts and refunds, and they add up as well. What was accepted was taken back,
--     or was not asked in time, or waits, or was asked. What was asked was paid, or the processor says that no money comes, or nobody knows.
--     A request belongs to the day (UTC) on which it was accepted, whenever its money comes. The paid ones are told apart by what the
--     processor's complete statements say of their money, and what came for all of them is told beside them.
--
-- Not here: what an account got without a request, which the figures do not count, and what waits too long, which operations see.

CREATE INDEX collection_intent_page ON vr.collection_intent (perimeter_id, created_at, intent_id);

-- ---------------------------------------------------------------------------------------------
-- What is told of a request, wherever it is told
-- ---------------------------------------------------------------------------------------------

-- As intent_answer had it (0071).
CREATE FUNCTION vr.intent_told(x vr.collection_intent, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r record; v_status text; v_arrive boolean; v_next text;
BEGIN
  SELECT coalesce(sum(c.amount), 0) AS received,
         array_remove(ARRAY[CASE WHEN sum(c.amount) <> x.amount THEN 'AMOUNT' END, CASE WHEN bool_or(c.payer_ref <> x.payer_ref) THEN 'PAYER' END,
                            CASE WHEN count(*) > 1 THEN 'SEVERAL' END], NULL) AS differs
    INTO r FROM vr.collection c WHERE c.intent_id = x.intent_id;
  v_status := CASE
    WHEN x.state = 'ACCEPTED' AND x.authorization_epoch <> (SELECT e.current_epoch FROM vr.authority_epoch e) THEN 'UNKNOWN'
    WHEN x.state = 'ACCEPTED' AND p_at >= x.open_until THEN 'NOT_ASKED'
    WHEN x.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED') THEN 'ASKED'
    ELSE x.state END;
  v_arrive := CASE v_status WHEN 'NOT_PAID' THEN NOT vr.refusal_is_final(x) ELSE v_status IN ('ACCEPTED', 'ASKED', 'UNKNOWN') END;
  v_next := CASE
    WHEN v_status = 'PAID' THEN CASE WHEN r.differs = '{}' THEN 'NONE' ELSE 'CHECK_PAYMENT' END
    WHEN NOT v_arrive THEN 'ASK_AGAIN'
    WHEN v_status = 'ACCEPTED' THEN 'AWAIT_DISPATCH'
    WHEN v_status = 'ASKED' AND p_at < x.open_until THEN 'AWAIT_PLAYER'
    ELSE 'INVESTIGATE' END;
  RETURN jsonb_build_object(
    'intent_id', x.intent_id, 'merchant_ref', x.merchant_ref, 'recorded_at', vr.utc_text(x.created_at), 'amount', x.amount::text,
    'method', x.method, 'payer_ref', x.payer_ref, 'open_until', vr.utc_text(x.open_until), 'asked_at', vr.utc_text(x.sent_at),
    'status', v_status, 'received', r.received::text, 'differs', to_jsonb(r.differs), 'may_still_arrive', v_arrive,
    'next_action', v_next, 'next_action_by', CASE v_next WHEN 'ASK_AGAIN' THEN 'MERCHANT' WHEN 'CHECK_PAYMENT' THEN 'MERCHANT'
      WHEN 'AWAIT_PLAYER' THEN 'PLAYER' WHEN 'NONE' THEN NULL ELSE 'VOLUMERAIL' END);
END $$;

CREATE OR REPLACE FUNCTION vr.intent_answer(p_tenant uuid, p_intent uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.collection_intent; b vr.book;
BEGIN
  PERFORM vr.require_resumed(p_tenant, 'what became of this request');
  SELECT * INTO x FROM vr.collection_intent i WHERE i.intent_id = p_intent AND i.tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'request to a player is not in the caller''s scope';
  END IF;
  SELECT * INTO STRICT b FROM vr.book y WHERE y.perimeter_id = x.perimeter_id AND y.tenant_id = p_tenant;
  RETURN vr.intent_told(x, p_at) || jsonb_build_object(
    'as_of', vr.utc_text(p_at), 'book_id', b.book_id, 'asset_id', b.asset_id,
    'payments', (SELECT coalesce(jsonb_agg(vr.collection_told(c) ORDER BY c.created_at, c.collection_id), '[]')
                   FROM vr.collection c WHERE c.intent_id = x.intent_id));
END $$;

-- ---------------------------------------------------------------------------------------------
-- The list
-- ---------------------------------------------------------------------------------------------

-- As 0063 wrote these three; they know the requests as well.
CREATE OR REPLACE FUNCTION vr.payments_before(p_book uuid, p_kind text, p_at timestamptz, p_id uuid, p_limit integer, p_now timestamptz)
RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp SET enable_sort = off
AS $$
DECLARE v_perimeter uuid;
BEGIN
  IF p_kind = 'COLLECTION' THEN
    RETURN QUERY SELECT vr.collection_told(c) FROM vr.collection c
      WHERE c.book_id = p_book AND (c.created_at, c.collection_id) < (p_at, p_id)
      ORDER BY c.created_at DESC, c.collection_id DESC LIMIT p_limit;
  ELSIF p_kind = 'SETTLEMENT' THEN
    RETURN QUERY SELECT vr.settlement_told(s, p_now) FROM vr.settlement_batch s
      WHERE s.book_id = p_book AND (s.approved_at, s.batch_id) < (p_at, p_id)
      ORDER BY s.approved_at DESC, s.batch_id DESC LIMIT p_limit;
  ELSIF p_kind = 'REQUEST' THEN
    SELECT b.perimeter_id INTO STRICT v_perimeter FROM vr.book b WHERE b.book_id = p_book;
    RETURN QUERY SELECT vr.intent_told(i, p_now) FROM vr.collection_intent i
      WHERE i.perimeter_id = v_perimeter AND (i.created_at, i.intent_id) < (p_at, p_id)
      ORDER BY i.created_at DESC, i.intent_id DESC LIMIT p_limit;
  ELSE
    RETURN QUERY SELECT vr.order_told(o) FROM vr.payment_order o
      WHERE o.book_id = p_book AND o.direction = p_kind AND (o.created_at, o.order_id) < (p_at, p_id)
      ORDER BY o.created_at DESC, o.order_id DESC LIMIT p_limit;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION vr.payments_answer(p_tenant uuid, p_book uuid, p_kind text, p_after uuid, p_limit integer, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b vr.book; v_at timestamptz := 'infinity'; v_id uuid := 'ffffffff-ffff-ffff-ffff-ffffffffffff';
BEGIN
  PERFORM vr.require_resumed(p_tenant, 'which payments the account has');
  SELECT * INTO b FROM vr.book x WHERE x.book_id = p_book AND x.tenant_id = p_tenant AND x.book_class = 'SERVICING';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'account is not in the caller''s scope';
  END IF;
  IF p_after IS NOT NULL THEN
    v_id := p_after;
    v_at := CASE p_kind
      WHEN 'COLLECTION' THEN (SELECT c.created_at FROM vr.collection c WHERE c.collection_id = p_after AND c.book_id = b.book_id)
      WHEN 'SETTLEMENT' THEN (SELECT s.approved_at FROM vr.settlement_batch s WHERE s.batch_id = p_after AND s.book_id = b.book_id)
      WHEN 'REQUEST' THEN (SELECT i.created_at FROM vr.collection_intent i WHERE i.intent_id = p_after AND i.perimeter_id = b.perimeter_id)
      ELSE (SELECT o.created_at FROM vr.payment_order o
             WHERE o.order_id = p_after AND o.book_id = b.book_id AND o.direction = p_kind) END;
    IF v_at IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'the payment that the page goes on after is not in this list';
    END IF;
  END IF;
  -- One more than the page shows says whether there is another page.
  RETURN (SELECT jsonb_build_object(
            'as_of', vr.utc_text(p_at), 'book_id', b.book_id, 'asset_id', b.asset_id, 'kind', p_kind,
            'payments', coalesce(jsonb_agg(x.told ORDER BY x.place) FILTER (WHERE x.place <= p_limit), '[]'),
            'more', count(*) > p_limit)
            FROM vr.payments_before(b.book_id, p_kind, v_at, v_id, p_limit + 1, p_at) WITH ORDINALITY AS x (told, place));
END $$;

CREATE OR REPLACE FUNCTION vr_api.merchant_payments(p_book_id uuid, p_kind text, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 50) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('PAYOUT', 'REFUND', 'COLLECTION', 'SETTLEMENT', 'REQUEST')
     OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'one answer lists 1-100 payouts, refunds, collections, settlements or requests to players: '
                'PAYOUT, REFUND, COLLECTION, SETTLEMENT, REQUEST';
  END IF;
  RETURN vr.payments_answer(c.tenant_id, p_book_id, p_kind, p_after, p_limit, v_at);
END $$;

-- ---------------------------------------------------------------------------------------------
-- The search
-- ---------------------------------------------------------------------------------------------

-- As 0070 wrote it, with the requests, and with what came for one under the processor's name for it.
CREATE OR REPLACE FUNCTION vr.found_by_name(p_tenant uuid, p_name text, p_id uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH b AS MATERIALIZED (
    SELECT x.book_id, x.perimeter_id, x.asset_id FROM vr.book x WHERE x.tenant_id = p_tenant AND x.book_class = 'SERVICING'
  ), m AS MATERIALIZED ( -- a movement of money that is recorded under this name, and what the processor said of it first
    SELECT b.perimeter_id, x.instruction_id, x.credit_ref
      FROM b CROSS JOIN LATERAL (
             SELECT y.instruction_id, (SELECT CASE o.assertion WHEN 'COLLECTION_CREDIT' THEN o.movement_ref
                                                               WHEN 'COLLECTION_FEE' THEN o.related_movement_ref END
                                         FROM vr.observation o WHERE o.observation_id = y.first_observation_id) AS credit_ref
               FROM vr.external_movement y WHERE y.perimeter_id = b.perimeter_id AND y.movement_ref = p_name OFFSET 0) x
  ), r AS MATERIALIZED ( -- what is said to have come back under this name, also while two people have not decided on it
    SELECT x.order_id, x.obligation_id
      FROM b CROSS JOIN LATERAL (
             SELECT y.order_id, y.obligation_id FROM vr.payment_reversal y
              WHERE y.perimeter_id = b.perimeter_id AND y.movement_ref = p_name AND y.state <> 'REJECTED_EVIDENCE' OFFSET 0) x
  ), o AS MATERIALIZED (
    SELECT x.order_id, 'REFERENCE' AS found FROM vr.payment_order x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name
     UNION ALL
    SELECT x.order_id, 'EXECUTION'
      FROM b CROSS JOIN LATERAL (
             SELECT y.order_id FROM vr.execution_instruction y
              WHERE y.perimeter_id = b.perimeter_id AND y.provider_execution_id = p_id OFFSET 0) x
     UNION ALL
    SELECT x.order_id, 'MOVEMENT'
      FROM m CROSS JOIN LATERAL (SELECT y.order_id FROM vr.execution_instruction y WHERE y.instruction_id = m.instruction_id OFFSET 0) x
     UNION ALL SELECT r.order_id, 'MOVEMENT' FROM r WHERE r.order_id IS NOT NULL
     UNION ALL SELECT p_id, 'ID' WHERE p_id IS NOT NULL
     UNION ALL SELECT x.order_id, 'ID' FROM vr.execution_instruction x WHERE x.instruction_id = p_id
  ), i AS MATERIALIZED (
    SELECT x.intent_id, 'REFERENCE' AS found FROM vr.collection_intent x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name
     UNION ALL
    SELECT x.intent_id, 'EXECUTION'
      FROM b CROSS JOIN LATERAL (
             SELECT y.intent_id FROM vr.collection_intent y
              WHERE y.perimeter_id = b.perimeter_id AND y.provider_execution_id = p_id OFFSET 0) x
     UNION ALL SELECT p_id, 'ID' WHERE p_id IS NOT NULL
  ), c AS MATERIALIZED (
    SELECT x.collection_id, 'MOVEMENT' AS found
      FROM m CROSS JOIN LATERAL (
             SELECT y.collection_id FROM vr.collection y WHERE y.perimeter_id = m.perimeter_id AND y.movement_ref = m.credit_ref OFFSET 0) x
     UNION ALL
    SELECT x.collection_id, 'EXECUTION' -- what came for a request, under the processor's name for it
      FROM i CROSS JOIN LATERAL (SELECT y.collection_id FROM vr.collection y WHERE y.intent_id = i.intent_id OFFSET 0) x
     WHERE i.found = 'EXECUTION'
     UNION ALL SELECT p_id, 'ID' WHERE p_id IS NOT NULL
  ), l AS MATERIALIZED ( -- the lines of settlements
    SELECT r.obligation_id, 'MOVEMENT' AS found FROM r WHERE r.obligation_id IS NOT NULL
     UNION ALL SELECT p_id, 'ID' WHERE p_id IS NOT NULL
     UNION ALL
    SELECT d.obligation_id, 'BANK'
      FROM b CROSS JOIN LATERAL (
             SELECT y.receipt_id FROM vr.bank_receipt y WHERE y.book_id = b.book_id AND y.movement_ref = p_name OFFSET 0) x
             CROSS JOIN LATERAL (SELECT y.obligation_id FROM vr.discharge y WHERE y.receipt_id = x.receipt_id OFFSET 0) d
  ), s AS MATERIALIZED (
    SELECT x.batch_id, l.found
      FROM l CROSS JOIN LATERAL (
             SELECT y.settlement_batch_id AS batch_id FROM vr.obligation y WHERE y.obligation_id = l.obligation_id OFFSET 0) x
     UNION ALL SELECT p_id, 'ID' WHERE p_id IS NOT NULL
  ), q AS (
    SELECT x.kind, f.found, x.book_id, x.told, x.at, f.order_id AS id
      FROM (SELECT o.order_id, jsonb_agg(DISTINCT o.found) AS found FROM o GROUP BY o.order_id) f
           CROSS JOIN LATERAL (
             SELECT y.direction AS kind, y.book_id, vr.order_told(y) AS told, y.created_at AS at
               FROM vr.payment_order y WHERE y.order_id = f.order_id AND y.tenant_id = p_tenant OFFSET 0) x
     UNION ALL
    SELECT 'COLLECTION', f.found, x.book_id, x.told, x.at, f.collection_id
      FROM (SELECT c.collection_id, jsonb_agg(DISTINCT c.found) AS found FROM c GROUP BY c.collection_id) f
           CROSS JOIN LATERAL (
             SELECT y.book_id, vr.collection_told(y) AS told, y.created_at AS at
               FROM vr.collection y WHERE y.collection_id = f.collection_id AND y.tenant_id = p_tenant OFFSET 0) x
     UNION ALL
    SELECT 'SETTLEMENT', f.found, x.book_id, x.told, x.at, f.batch_id
      FROM (SELECT s.batch_id, jsonb_agg(DISTINCT s.found) AS found FROM s GROUP BY s.batch_id) f
           CROSS JOIN LATERAL (
             SELECT y.book_id, vr.settlement_told(y, p_at) AS told, y.approved_at AS at
               FROM vr.settlement_batch y WHERE y.batch_id = f.batch_id AND y.tenant_id = p_tenant OFFSET 0) x
     UNION ALL
    SELECT 'REQUEST', f.found, b.book_id, x.told, x.at, f.intent_id
      FROM (SELECT i.intent_id, jsonb_agg(DISTINCT i.found) AS found FROM i GROUP BY i.intent_id) f
           CROSS JOIN LATERAL (
             SELECT y.perimeter_id, vr.intent_told(y, p_at) AS told, y.created_at AS at
               FROM vr.collection_intent y WHERE y.intent_id = f.intent_id AND y.tenant_id = p_tenant OFFSET 0) x
           JOIN b ON b.perimeter_id = x.perimeter_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('kind', q.kind, 'found_by', q.found, 'book_id', b.book_id, 'asset_id', b.asset_id,
                                               'payment', q.told) ORDER BY q.at DESC, q.id DESC), '[]')
    FROM q JOIN b USING (book_id)
$$;

-- ---------------------------------------------------------------------------------------------
-- How many requests an account accepted on a day, and what became of them
-- ---------------------------------------------------------------------------------------------

-- Written by the triggers below. The requests of one account wait for each other here, as its payments wait for the book, and not for its
-- payments. Nobody waits in a ring: a command changes one request, and what came for it is counted before the request is paid.
CREATE TABLE vr.intent_day (
  tenant_id    uuid NOT NULL,
  perimeter_id uuid NOT NULL,
  day          date NOT NULL,
  counted_as   text NOT NULL CHECK (counted_as IN ('ACCEPTED', 'CANCELLED', 'NOT_ASKED', 'ASKED', 'PAID', 'NOT_PAID', 'RECEIVED')),
  requests     bigint NOT NULL CHECK (requests >= 0),
  amount       numeric NOT NULL CHECK (amount >= 0 AND amount = trunc(amount)),
  last_seq     bigint,
  heard_until  timestamptz,
  PRIMARY KEY (perimeter_id, day, counted_as),
  CHECK (num_nonnulls(last_seq, heard_until) IN (0, 2) AND (last_seq IS NULL OR counted_as = 'RECEIVED')),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id)
);
COMMENT ON TABLE vr.intent_day IS 'How many requests to players an account accepted on a day (UTC), and what they count as by now.';
COMMENT ON COLUMN vr.intent_day.requests IS 'How many requests. Of RECEIVED: how many payments came for them.';
COMMENT ON COLUMN vr.intent_day.amount IS 'What the players were asked for. Of RECEIVED: what came, as last corrected.';
COMMENT ON COLUMN vr.intent_day.last_seq IS 'The greatest db_seq of a credit that came for one of these requests.';
COMMENT ON COLUMN vr.intent_day.heard_until IS 'When the kernel heard of the last of these credits: received_at of its first evidence.';

-- What a request counts as now. One that was taken back or not asked in time, and is paid all the same, was asked.
CREATE FUNCTION vr.intent_counts_as(x vr.collection_intent) RETURNS TABLE (counted_as text)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT y.counted_as
    FROM (VALUES ('ACCEPTED',  (x).state IS NOT NULL),
                 ('CANCELLED', (x).state = 'CANCELLED'),
                 ('NOT_ASKED', (x).state = 'NOT_ASKED'),
                 ('ASKED',     (x).state NOT IN ('ACCEPTED', 'CANCELLED', 'NOT_ASKED')),
                 ('PAID',      (x).state = 'PAID'),
                 ('NOT_PAID',  (x).state = 'NOT_PAID')) AS y (counted_as, does)
   WHERE y.does
$$;

CREATE FUNCTION vr.count_intent() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_day date := vr.utc_day(NEW.created_at);
BEGIN
  UPDATE vr.intent_day d SET requests = d.requests - 1, amount = d.amount - NEW.amount
    FROM (SELECT * FROM vr.intent_counts_as(OLD) EXCEPT SELECT * FROM vr.intent_counts_as(NEW)) x
   WHERE d.perimeter_id = NEW.perimeter_id AND d.day = v_day AND d.counted_as = x.counted_as;
  INSERT INTO vr.intent_day AS d (tenant_id, perimeter_id, day, counted_as, requests, amount)
  SELECT NEW.tenant_id, NEW.perimeter_id, v_day, x.counted_as, 1, NEW.amount
    FROM (SELECT * FROM vr.intent_counts_as(NEW) EXCEPT SELECT * FROM vr.intent_counts_as(OLD)) x ORDER BY x.counted_as
      ON CONFLICT (perimeter_id, day, counted_as) DO UPDATE SET requests = d.requests + 1, amount = d.amount + EXCLUDED.amount;
  RETURN NULL;
END $$;
CREATE TRIGGER counted AFTER INSERT ON vr.collection_intent FOR EACH ROW EXECUTE FUNCTION vr.count_intent();
CREATE TRIGGER counted_again AFTER UPDATE OF state ON vr.collection_intent FOR EACH ROW
  WHEN (OLD.state <> NEW.state) EXECUTE FUNCTION vr.count_intent();

-- A credit is there before it names its request (0071), and two people may correct its amount later (0040). As in 0064, each step finds one
-- row by its key.
CREATE FUNCTION vr.count_received() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_day date; m vr.external_movement; v_heard timestamptz;
BEGIN
  SELECT vr.utc_day(x.created_at) INTO STRICT v_day FROM vr.collection_intent x WHERE x.intent_id = NEW.intent_id;
  SELECT * INTO STRICT m FROM vr.external_movement x WHERE x.perimeter_id = NEW.perimeter_id AND x.movement_ref = NEW.movement_ref;
  SELECT x.received_at INTO STRICT v_heard FROM vr.observation x WHERE x.observation_id = m.first_observation_id;
  INSERT INTO vr.intent_day AS d (tenant_id, perimeter_id, day, counted_as, requests, amount, last_seq, heard_until)
  VALUES (NEW.tenant_id, NEW.perimeter_id, v_day, 'RECEIVED', 1, NEW.amount, m.db_seq, v_heard)
      ON CONFLICT (perimeter_id, day, counted_as) DO UPDATE SET
         requests = d.requests + CASE WHEN OLD.intent_id IS NULL THEN 1 ELSE 0 END,
         amount = d.amount + EXCLUDED.amount - CASE WHEN OLD.intent_id IS NULL THEN 0 ELSE OLD.amount END,
         last_seq = greatest(d.last_seq, EXCLUDED.last_seq), heard_until = greatest(d.heard_until, EXCLUDED.heard_until);
  RETURN NULL;
END $$;
CREATE TRIGGER received AFTER UPDATE OF intent_id, amount ON vr.collection FOR EACH ROW
  WHEN (NEW.intent_id IS NOT NULL AND (OLD.intent_id IS NULL OR OLD.amount <> NEW.amount)) EXECUTE FUNCTION vr.count_received();

-- The requests of before, as 0064 did it for the payments: row security is lifted for these two statements, and no one else sees that.
ALTER TABLE vr.collection_intent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.collection NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.external_movement NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.observation NO FORCE ROW LEVEL SECURITY;
INSERT INTO vr.intent_day (tenant_id, perimeter_id, day, counted_as, requests, amount)
SELECT i.tenant_id, i.perimeter_id, vr.utc_day(i.created_at), x.counted_as, count(*), sum(i.amount)
  FROM vr.collection_intent i, vr.intent_counts_as(i) x GROUP BY 1, 2, 3, 4;
INSERT INTO vr.intent_day (tenant_id, perimeter_id, day, counted_as, requests, amount, last_seq, heard_until)
SELECT i.tenant_id, i.perimeter_id, vr.utc_day(i.created_at), 'RECEIVED', count(*), sum(c.amount), max(m.db_seq), max(o.received_at)
  FROM vr.collection_intent i JOIN vr.collection c ON c.intent_id = i.intent_id
  JOIN vr.external_movement m ON m.perimeter_id = c.perimeter_id AND m.movement_ref = c.movement_ref
  JOIN vr.observation o ON o.observation_id = m.first_observation_id GROUP BY 1, 2, 3;
ALTER TABLE vr.collection_intent FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.collection FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.external_movement FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.observation FORCE ROW LEVEL SECURITY;

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.intent_day FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('requests', 'amount', 'last_seq', 'heard_until');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.intent_day FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.intent_day ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.intent_day FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.intent_day AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));
REVOKE ALL ON vr.intent_day FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- The figures
-- ---------------------------------------------------------------------------------------------

-- The paid requests of a period whose money the statements contradict, each once: found as the executed payments are (0064), among the
-- credits.
CREATE FUNCTION vr.contradicted_requests(b vr.book, p_comparison uuid, p_from date, p_to date) RETURNS TABLE (day date, amount numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH named AS MATERIALIZED (
    SELECT x.movement_ref FROM vr.statement_comparison c JOIN vr.statement_break x ON x.comparison_id = c.comparison_id AND x.kind <> 'MISSING'
     WHERE c.book_id = (b).book_id AND c.break_count > 0
    UNION
    SELECT x.movement_ref FROM vr.statement_break x WHERE x.comparison_id = p_comparison AND x.kind = 'MISSING'
    UNION
    SELECT c.movement_ref FROM vr.collection_correction k JOIN vr.collection c ON c.collection_id = k.collection_id WHERE k.book_id = (b).book_id),
  r AS MATERIALIZED (
    SELECT DISTINCT c.intent_id
      FROM named n CROSS JOIN LATERAL (
             SELECT x.intent_id, x.movement_ref FROM vr.collection x
              WHERE x.perimeter_id = (b).perimeter_id AND x.movement_ref = n.movement_ref AND x.intent_id IS NOT NULL OFFSET 0) c
     WHERE vr.statements_say((b).perimeter_id, c.movement_ref) <> 'SHOWN')
  SELECT vr.utc_day(i.created_at), i.amount FROM r JOIN vr.collection_intent i ON i.intent_id = r.intent_id
   WHERE vr.utc_day(i.created_at) BETWEEN p_from AND p_to
$$;

CREATE FUNCTION vr.no_request_figures() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_object_agg(x, '{"requests": 0, "amount": "0"}'::jsonb)
    FROM unnest(ARRAY['accepted', 'cancelled', 'not_asked', 'waiting', 'asked', 'paid', 'not_paid', 'unclear', 'received',
                      'matched', 'contradicted', 'not_compared']) AS x
$$;

-- Of each day, and without a day of the whole period.
CREATE FUNCTION vr.request_figures(b vr.book, p_from date, p_to date) RETURNS TABLE (day date, figures jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH k AS MATERIALIZED (SELECT * FROM vr.compared_until((b).perimeter_id)),
  d AS MATERIALIZED (
    SELECT x.day, x.counted_as, x.requests, x.amount,
           -- The last credit for the requests of that day was there when the statements were compared, and was heard of before the last ended.
           coalesce(x.last_seq <= (SELECT k.seen_until FROM k) AND x.heard_until < (SELECT k.until FROM k), false) AS compared
      FROM vr.intent_day x WHERE x.perimeter_id = (b).perimeter_id AND x.day BETWEEN p_from AND p_to),
  t AS (
    SELECT d.day, w.figure, w.sign * d.requests AS requests, w.sign * d.amount AS amount
      FROM d JOIN (VALUES ('ACCEPTED', 'accepted', 1), ('CANCELLED', 'cancelled', 1), ('NOT_ASKED', 'not_asked', 1), ('ASKED', 'asked', 1),
                          ('PAID', 'paid', 1), ('NOT_PAID', 'not_paid', 1), ('RECEIVED', 'received', 1),
                          ('ACCEPTED', 'waiting', 1), ('CANCELLED', 'waiting', -1), ('NOT_ASKED', 'waiting', -1), ('ASKED', 'waiting', -1),
                          ('ASKED', 'unclear', 1), ('PAID', 'unclear', -1), ('NOT_PAID', 'unclear', -1)
                  ) AS w (counted_as, figure, sign) USING (counted_as)
    UNION ALL
    SELECT p.day, CASE WHEN r.compared THEN 'matched' ELSE 'not_compared' END, p.requests, p.amount
      FROM d p JOIN d r ON r.day = p.day AND r.counted_as = 'RECEIVED' WHERE p.counted_as = 'PAID'
    UNION ALL
    SELECT r.day, w.figure, w.sign, w.sign * x.amount
      FROM vr.contradicted_requests(b, (SELECT k.comparison_id FROM k), p_from, p_to) x
      JOIN d r ON r.day = x.day AND r.counted_as = 'RECEIVED' AND r.compared,
           (VALUES ('contradicted', 1), ('matched', -1)) AS w (figure, sign))
  SELECT x.day, vr.no_request_figures() || jsonb_object_agg(x.figure, jsonb_build_object('requests', x.requests, 'amount', x.amount::text))
    FROM (SELECT t.day, t.figure, sum(t.requests)::bigint AS requests, sum(t.amount) AS amount
            FROM t GROUP BY GROUPING SETS ((t.day, t.figure), (t.figure))) x
   GROUP BY x.day
$$;

-- As 0064 wrote it, with the requests beside the payouts and refunds.
CREATE OR REPLACE FUNCTION vr.figures_of_book(b vr.book, p_from date, p_to date) RETURNS jsonb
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
     GROUP BY x.day, x.direction),
  q AS MATERIALIZED (SELECT * FROM vr.request_figures(b, p_from, p_to))
  SELECT jsonb_build_object(
    'book_id', (b).book_id, 'asset_id', (b).asset_id,
    'statements_until', vr.utc_text((vr.statements_complete((b).perimeter_id)).until),
    'payouts', coalesce((SELECT x.figures FROM told x WHERE x.day IS NULL AND x.direction = 'PAYOUT'), vr.no_figures()),
    'refunds', coalesce((SELECT x.figures FROM told x WHERE x.day IS NULL AND x.direction = 'REFUND'), vr.no_figures()),
    'requests', coalesce((SELECT q.figures FROM q WHERE q.day IS NULL), vr.no_request_figures()),
    'days', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
                                  'day', to_char(day, 'YYYY-MM-DD'), 'payouts', coalesce(y.payouts, vr.no_figures()),
                                  'refunds', coalesce(y.refunds, vr.no_figures()), 'requests', coalesce(z.figures, vr.no_request_figures()))
                                ORDER BY day), '[]')
        FROM (SELECT x.day, jsonb_object_agg(x.direction, x.figures) -> 'PAYOUT' AS payouts,
                     jsonb_object_agg(x.direction, x.figures) -> 'REFUND' AS refunds
                FROM told x WHERE x.day IS NOT NULL GROUP BY x.day) y
        FULL JOIN (SELECT q.day, q.figures FROM q WHERE q.day IS NOT NULL) z USING (day)))
$$;

REVOKE ALL ON FUNCTION
  vr.intent_told(vr.collection_intent, timestamptz), vr.intent_counts_as(vr.collection_intent),
  vr.count_intent(), vr.count_received(), vr.contradicted_requests(vr.book, uuid, date, date), vr.no_request_figures(),
  vr.request_figures(vr.book, date, date)
  FROM PUBLIC;
