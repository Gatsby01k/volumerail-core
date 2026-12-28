-- 0063 — What became of a player's payment and of a settlement, and the payments of an account page by page
--
-- Source: system architecture §9, "create/get collection, payout and refund; positions; settlement view" and "cursor pagination";
-- the workflows of the product architecture, a refund with "original payment, payer, eligible residual, pending refunds and fee" and a
-- merchant settlement where a "partial receipt shows remaining amount; no batch-wide success on one receipt".
--
-- Until 0063 a merchant could ask about one payout or refund (0046) and about what waits (0060). What became of a player's payment or
-- of a settlement it had to put together from the tables, and nothing told it which payments its account has.
--
--   * collection_status: what the player paid, as last corrected; whether the processor has released it; the fees that were taken from
--     it; what of it was given back, is on its way back, came back, and can still be given back; and whether the processor's complete
--     statements show it and its fees as the books have them.
--   * settlement_status: for the settlement and for each of its lines what was sent, what the processor's statements show of it, what
--     the bank shows of it, what came back, what is said to have come back and is not decided, and what is outstanding.
--   * merchant_payments: the payouts, refunds, collections or settlements of one account, the newest first, at most 100 at a time. The
--     next page goes on after the last payment of this one. Whoever turns the pages sees each payment once that was there when the
--     first page was read, whatever comes in meanwhile: a payment never changes its place.
--   * All three: purpose api, scope read, only what is the caller's. Each answer is of one moment. After a restore there is none before
--     the tenant has resumed (VR423), as in 0046 and 0059 to 0061.

-- A page reads its own payments and no others. The window of the payouts (0017) is found by the same index.
CREATE INDEX payment_order_page ON vr.payment_order (book_id, direction, created_at, order_id);
DROP INDEX vr.payment_order_payout_window;
CREATE INDEX collection_page ON vr.collection (book_id, created_at, collection_id);
CREATE INDEX settlement_batch_page ON vr.settlement_batch (book_id, approved_at, batch_id);

CREATE FUNCTION vr.require_resumed(p_tenant uuid, p_what text) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE t vr.tenant;
BEGIN
  SELECT * INTO STRICT t FROM vr.tenant x WHERE x.tenant_id = p_tenant;
  IF vr.awaits_recovery_resume(t) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('the tenant has not resumed since a recovery: the restored books may lack something, so nobody knows %s until '
                       'two people approve the resume', p_what);
  END IF;
END $$;

-- What a new refund can still give back: nothing before the money is released, and nothing while the evidence about a refund
-- contradicts itself. accept_refund (0047) refuses more than this, and needs an account that may pay and has the money besides.
CREATE FUNCTION vr.refundable(c vr.collection) RETURNS numeric
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT CASE WHEN (c).state = 'AVAILABLE' AND NOT (c).contradiction_flag THEN (c).amount - (c).refund_allocated ELSE 0 END $$;

-- What the complete statements of an account say of one movement in its books, as payment_status asks it for a payment's own (0053).
CREATE FUNCTION vr.statements_say(p_perimeter uuid, p_ref text) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN l.same THEN 'SHOWN' WHEN NOT l.same THEN 'DIFFERENT' WHEN r.received_at < c.until THEN 'MISSING' ELSE 'AWAITED' END
    FROM (SELECT * FROM vr.recorded_movement x WHERE x.perimeter_id = p_perimeter AND x.movement_ref = p_ref OFFSET 0) r
    LEFT JOIN vr.statements_complete(p_perimeter) c ON true,
         LATERAL (SELECT bool_and((y.event_type, y.direction, y.amount) = (r.event_type, r.direction, r.amount)
                                  AND coalesce(y.related_ref = r.related_ref, true)) AS same
                    FROM vr.statement_line y
                   WHERE y.tenant_id = r.tenant_id AND y.movement_ref = p_ref AND EXISTS (
                           SELECT 1 FROM vr.statement_in_force s WHERE s.statement_id = y.statement_id
                              AND s.perimeter_id = p_perimeter AND s.period_from <= c.last_from OFFSET 0)) l
$$;

-- What they show of one line of a settlement. Its name is an argument: written as a cast of the id in a longer statement, a plan
-- would look for it among all lines of the merchant, because row-level security comes before a cast that might tell what it saw.
CREATE FUNCTION vr.settlement_shown(p_perimeter uuid, p_last_from timestamptz, p_name text) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(sum(l.amount), 0) FROM vr.statement_line l
   WHERE l.related_ref = p_name AND l.event_type = 'SETTLEMENT' AND l.direction = 'DEBIT' AND EXISTS (
           SELECT 1 FROM vr.statement_in_force s WHERE s.statement_id = l.statement_id
              AND s.perimeter_id = p_perimeter AND s.period_from <= p_last_from OFFSET 0)
$$;

-- What a list says of each payment. What the payment's own answer says besides is put next to it.
CREATE FUNCTION vr.order_told(o vr.payment_order) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'order_id', (o).order_id, 'merchant_ref', (o).merchant_ref, 'recorded_at', vr.utc_text((o).created_at), 'amount', (o).amount::text,
    -- As payment_status says it (0046).
    'execution_status', CASE WHEN (o).state = 'RESERVED' AND EXISTS (
                               SELECT 1 FROM vr.payout_review r
                                WHERE r.order_id = (o).order_id AND r.approved_at IS NULL AND r.rejected_at IS NULL) THEN 'REVIEW'
                             ELSE (o).state END,
    'returned', (o).returned_amount::text, 'has_financial_exception', (o).has_financial_exception,
    'refund_of_collection_id', (o).refund_of_collection_id, 'reissue_of_order_id', (o).reissue_of_order_id)
$$;

CREATE FUNCTION vr.collection_told(c vr.collection) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'collection_id', (c).collection_id, 'movement_ref', (c).movement_ref, 'recorded_at', vr.utc_text((c).created_at),
    'amount', (c).amount::text, 'state', (c).state, 'refundable', vr.refundable(c)::text, 'has_contradiction', (c).contradiction_flag)
$$;

CREATE FUNCTION vr.settlement_told(s vr.settlement_batch, p_at timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'batch_id', (s).batch_id, 'recorded_at', vr.utc_text((s).approved_at), 'total', (s).total::text, 'state', (s).state,
    'arrived', (s).discharged_total::text, 'returned', (s).returned_total::text,
    -- Nothing is outstanding of what was never sent.
    'outstanding', CASE WHEN (s).committed_at IS NULL THEN 0 ELSE (s).total - (s).discharged_total - (s).returned_total END::text,
    'sent_at', vr.utc_text((s).committed_at), 'due_at', vr.utc_text((s).due_at),
    'overdue', (s).state IN ('COMMITTED', 'PARTIAL') AND (s).due_at <= p_at)
$$;

CREATE FUNCTION vr.collection_answer(p_tenant uuid, p_collection uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.collection; f record; r record; m record;
BEGIN
  PERFORM vr.require_resumed(p_tenant, 'what became of this payment');
  SELECT * INTO c FROM vr.collection x WHERE x.collection_id = p_collection AND x.tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'payment is not in the caller''s scope';
  END IF;
  -- The fees in force. One that was taken from pending money and is booked again at the release (0049) counts once.
  SELECT coalesce(sum(e.amount), 0) AS taken, coalesce(sum(e.amount) FILTER (WHERE j.journal_kind = 'J18'), 0) AS from_pending
    INTO f
    FROM vr.journal j JOIN vr.entry e ON e.journal_id = j.journal_id AND e.side = 'D'
   WHERE j.reference_id = c.collection_id AND j.journal_kind IN ('J04', 'J18')
     AND NOT EXISTS (SELECT 1 FROM vr.journal x WHERE x.reverses_journal_id = j.journal_id);
  SELECT coalesce(sum(o.amount - o.returned_amount) FILTER (WHERE o.state = 'EXECUTED'), 0) AS given_back,
         coalesce(sum(o.returned_amount), 0) AS came_back,
         coalesce(sum(o.amount) FILTER (WHERE o.state IN ('RESERVED', 'DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN')), 0) AS open
    INTO r
    FROM vr.payment_order o WHERE o.tenant_id = p_tenant AND o.refund_of_collection_id = c.collection_id;
  SELECT bool_or(x.said IN ('DIFFERENT', 'MISSING')) AS contradicted, bool_and(x.said = 'SHOWN') AS shown
    INTO m
    FROM (SELECT vr.statements_say(y.perimeter_id, y.movement_ref) AS said
            FROM vr.journal j JOIN vr.external_movement y ON y.journal_id = j.journal_id
           WHERE j.reference_id = c.collection_id) x;
  RETURN vr.collection_told(c) || jsonb_build_object(
    'as_of', vr.utc_text(p_at), 'book_id', c.book_id, 'asset_id', (SELECT b.asset_id FROM vr.book b WHERE b.book_id = c.book_id),
    'payer_ref', c.payer_ref, 'corrected', EXISTS (SELECT 1 FROM vr.collection_correction k WHERE k.collection_id = c.collection_id),
    'fees', jsonb_build_object('taken', f.taken::text, 'from_pending', f.from_pending::text),
    'refunds', jsonb_build_object('given_back', r.given_back::text, 'came_back', r.came_back::text, 'open', r.open::text),
    'reconciliation_status', CASE WHEN m.contradicted THEN 'CONFLICT' WHEN m.shown THEN 'MATCHED' ELSE 'PENDING' END,
    'statements_until', vr.utc_text((vr.statements_complete(c.perimeter_id)).until));
END $$;

CREATE FUNCTION vr.settlement_answer(p_tenant uuid, p_batch uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE s vr.settlement_batch; b vr.book; c record; v_lines jsonb;
BEGIN
  PERFORM vr.require_resumed(p_tenant, 'what became of this settlement');
  SELECT * INTO s FROM vr.settlement_batch x WHERE x.batch_id = p_batch AND x.tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'settlement is not in the caller''s scope';
  END IF;
  SELECT * INTO STRICT b FROM vr.book x WHERE x.book_id = s.book_id;
  SELECT * INTO c FROM vr.statements_complete(b.perimeter_id);
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'obligation_id', o.obligation_id, 'amount', o.amount::text, 'shown', x.shown::text, 'arrived', o.discharged_total::text,
           'returned', o.returned_total::text, 'return_waits', x.return_waits::text,
           'outstanding', (o.amount - o.discharged_total - o.returned_total)::text, 'state', o.state,
           'last_arrival_at', vr.utc_text(x.last_arrival_at)) ORDER BY o.batch_line), '[]')
    INTO v_lines
    FROM vr.obligation o,
         LATERAL (
           SELECT vr.settlement_shown(b.perimeter_id, c.last_from, o.obligation_id::text) AS shown,
                  (SELECT coalesce(sum(r.amount), 0) FROM vr.payment_reversal r
                    WHERE r.obligation_id = o.obligation_id AND r.state IN ('REPORTED', 'VALIDATING')) AS return_waits,
                  (SELECT max(d.created_at) FROM vr.discharge d WHERE d.obligation_id = o.obligation_id) AS last_arrival_at) x
   WHERE o.settlement_batch_id = s.batch_id;
  RETURN vr.settlement_told(s, p_at) || jsonb_build_object(
    'as_of', vr.utc_text(p_at), 'book_id', b.book_id, 'asset_id', b.asset_id, 'destination_id', s.settlement_destination_id,
    'destination_digest', (SELECT d.destination_digest FROM vr.settlement_destination d WHERE d.destination_id = s.settlement_destination_id),
    'lines', v_lines, 'statements_until', vr.utc_text(c.until));
END $$;

-- The payments that were recorded before a place, the newest first. The place is the time and, for two of one moment, the id. Without
-- a sort a plan can only follow the index, whatever PostgreSQL knows about the table when it makes the plan.
CREATE FUNCTION vr.payments_before(p_book uuid, p_kind text, p_at timestamptz, p_id uuid, p_limit integer, p_now timestamptz)
RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp SET enable_sort = off
AS $$
BEGIN
  IF p_kind = 'COLLECTION' THEN
    RETURN QUERY SELECT vr.collection_told(c) FROM vr.collection c
      WHERE c.book_id = p_book AND (c.created_at, c.collection_id) < (p_at, p_id)
      ORDER BY c.created_at DESC, c.collection_id DESC LIMIT p_limit;
  ELSIF p_kind = 'SETTLEMENT' THEN
    RETURN QUERY SELECT vr.settlement_told(s, p_now) FROM vr.settlement_batch s
      WHERE s.book_id = p_book AND (s.approved_at, s.batch_id) < (p_at, p_id)
      ORDER BY s.approved_at DESC, s.batch_id DESC LIMIT p_limit;
  ELSE
    RETURN QUERY SELECT vr.order_told(o) FROM vr.payment_order o
      WHERE o.book_id = p_book AND o.direction = p_kind AND (o.created_at, o.order_id) < (p_at, p_id)
      ORDER BY o.created_at DESC, o.order_id DESC LIMIT p_limit;
  END IF;
END $$;

CREATE FUNCTION vr.payments_answer(p_tenant uuid, p_book uuid, p_kind text, p_after uuid, p_limit integer, p_at timestamptz) RETURNS jsonb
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

CREATE FUNCTION vr_api.collection_status(p_collection_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  RETURN vr.collection_answer(c.tenant_id, p_collection_id, v_at);
END $$;

CREATE FUNCTION vr_api.settlement_status(p_batch_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  RETURN vr.settlement_answer(c.tenant_id, p_batch_id, v_at);
END $$;

CREATE FUNCTION vr_api.merchant_payments(p_book_id uuid, p_kind text, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 50) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('PAYOUT', 'REFUND', 'COLLECTION', 'SETTLEMENT') OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'one answer lists 1-100 payouts, refunds, collections or settlements: PAYOUT, REFUND, COLLECTION, SETTLEMENT';
  END IF;
  RETURN vr.payments_answer(c.tenant_id, p_book_id, p_kind, p_after, p_limit, v_at);
END $$;

REVOKE ALL ON FUNCTION
  vr.require_resumed(uuid, text), vr.refundable(vr.collection), vr.statements_say(uuid, text),
  vr.settlement_shown(uuid, timestamptz, text), vr.order_told(vr.payment_order),
  vr.collection_told(vr.collection), vr.settlement_told(vr.settlement_batch, timestamptz),
  vr.collection_answer(uuid, uuid, timestamptz), vr.settlement_answer(uuid, uuid, timestamptz),
  vr.payments_before(uuid, text, timestamptz, uuid, integer, timestamptz),
  vr.payments_answer(uuid, uuid, text, uuid, integer, timestamptz),
  vr_api.collection_status(uuid), vr_api.settlement_status(uuid), vr_api.merchant_payments(uuid, text, uuid, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.collection_status(uuid), vr_api.settlement_status(uuid),
  vr_api.merchant_payments(uuid, text, uuid, integer) TO vr_rt_api;
