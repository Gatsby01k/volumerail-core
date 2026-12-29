-- 0070: a payment is found by the name that somebody holds.
--
-- Source: system architecture §9, "create/get collection, payout and refund; positions; settlement view"; product architecture, "Every
-- item has an owner, amount/currency, source, evidence age, next safe action and escalation time".
--
-- payment_status, collection_status and settlement_status (0046, 0063) take the kernel's own id, and merchant_payments goes page by page.
-- Whoever answers a player, a payee or the merchant's own bookkeeper has another name in the hand: the merchant's reference, the name under
-- which the processor knows the payment, the one that it gave to a movement of money, or the bank's for a credit. find_payments takes any of
-- them, and the kernel's ids too, and gives what the lists say of the payment (0063), with the kind of name by which it was found.
--
-- Only the whole name counts, letter by letter. So each kind of name is one look-up for an account, and nobody learns by trying parts of a
-- name. A name that nothing has, or only something of another merchant, gives an empty answer, always the same.

-- Which settlements a credit of the bank has paid.
CREATE INDEX discharge_receipt ON vr.discharge (receipt_id);

-- Everything of a merchant that has a name. Each step asks an index for one row or a few, and gives the next one the ids that it found.
CREATE FUNCTION vr.found_by_name(p_tenant uuid, p_name text, p_id uuid, p_at timestamptz) RETURNS jsonb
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
  ), c AS MATERIALIZED (
    SELECT x.collection_id, 'MOVEMENT' AS found
      FROM m CROSS JOIN LATERAL (
             SELECT y.collection_id FROM vr.collection y WHERE y.perimeter_id = m.perimeter_id AND y.movement_ref = m.credit_ref OFFSET 0) x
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
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('kind', q.kind, 'found_by', q.found, 'book_id', b.book_id, 'asset_id', b.asset_id,
                                               'payment', q.told) ORDER BY q.at DESC, q.id DESC), '[]')
    FROM q JOIN b USING (book_id)
$$;

CREATE FUNCTION vr_api.find_payments(p_name text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  IF p_name IS NULL OR length(p_name) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a payment is found by a whole name of 1-200 characters';
  END IF;
  -- Nothing found means that there is no such payment, and after a restore nobody knows that yet.
  PERFORM vr.require_resumed(c.tenant_id, 'which payment has this name');
  RETURN jsonb_build_object('as_of', vr.utc_text(v_at), 'payments', vr.found_by_name(c.tenant_id, p_name,
    CASE WHEN p_name ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' THEN p_name::uuid END, v_at));
END $$;

REVOKE ALL ON FUNCTION vr.found_by_name(uuid, text, uuid, timestamptz), vr_api.find_payments(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.find_payments(text) TO vr_rt_api;
