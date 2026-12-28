-- 0060 — What waits for the merchant itself, and what is on its way to its bank
--
-- Source: product architecture, "Merchant home answers: ... which payments need my action; what is due in settlement; ...", and of
-- the queue of operations: "Every item has an owner, amount/currency, source, evidence age, next safe action and escalation time".
--
-- An event says once that a payment waits for the merchant's checker (payout.review_required, 0016), and none says that a payment can
-- only be cancelled. Until 0060 a merchant that wanted to know what still waits had to ask about each of its payments. The list was in
-- the queue of operations (0055). If nobody asked, the hold ran out and the payment was not made.
--
--   * merchant_work (purpose api, scope read) shows for each account of the caller at a processor what waits for the merchant and
--     for nobody else: exactly the payments that the queue of operations gives to the merchant. There is one rule for both.
--   * A payment comes with its amount and its payee, as register_beneficiary got them, and with what the next command takes:
--     approve_payout and reject_payout the instruction and its digest, cancel_order the order. Whoever may only read learns that
--     something waits, and can do nothing about it.
--   * The one whose hold ends first comes first. After that time the payment does not go out any more, and the hold is released.
--   * The queue's rule for payments (0055) can be asked only about those that were not sent; what it says of each stays as it is.
--   * What was sent to the merchant's bank and has not arrived in full is shown with what is still outstanding, when it is due, and
--     whether that time has come. Together that is what merchant_position calls settling (0059).
--   * No login, no person and no name of an execution is in the answer (0012).
--   * After a restore there is no answer before the tenant has resumed (VR423), as in 0046 and 0059.
--
-- Not here: payments that were not executed and may be paid again, which payment_status says for each and nobody has to do; why a
-- payment has to be cancelled, which payment_status says too; a settlement that two people have approved and nobody has sent yet,
-- because nothing has left for the bank; and what fees a period cost.

-- Payments: not sent, without a result, and without their fee; or only those that were not sent. When a processor is silent thousands
-- wait for a result, and none of them waits for the merchant. Whether a payment may have been sent is counted for each: of an EXISTS
-- PostgreSQL may make one pass over everything that was ever sent, and in a new database it does.
DROP FUNCTION vr.waiting_payments(vr.tenant, vr.book, timestamptz, interval, interval);
CREATE FUNCTION vr.waiting_payments(t vr.tenant, b vr.book, p_at timestamptz, p_result interval, p_review interval,
                                    p_not_sent boolean DEFAULT false)
RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH e AS MATERIALIZED (
    SELECT x.current_epoch AS now, vr.awaits_recovery_resume(t) AS restored,
           (vr.integration_in_force((b).perimeter_id)).integration AS integration FROM vr.authority_epoch x),
  w AS MATERIALIZED (
    SELECT CASE o.state WHEN 'RESERVED' THEN 'NOT_SENT' ELSE 'UNKNOWN_RESULT' END AS queue, o.order_id, o.state, o.direction,
           o.amount, CASE r.fee_state WHEN 'HELD' THEN r.fee_cap ELSE 0 END AS fee, r.expires_at, i.instruction_id,
           i.provider_execution_id, i.dispatch_committed_at,
           -- As in 0045: since the commitment, or since its execution was taken back.
           CASE o.state WHEN 'RESERVED' THEN o.created_at
             ELSE greatest(i.dispatch_committed_at, (SELECT max(k.corrected_at) FROM vr.debit_correction k
                                                      WHERE k.instruction_id = i.instruction_id AND k.original_class = 'EXECUTION'))
           END AS since,
           vr.restored_pending_inventory(i.authorization_epoch) AS inventory,
           CASE WHEN NOT e.restored THEN vr.next_step(o, i, r, b, e.integration, p_at)
                WHEN i.authorization_epoch <> e.now THEN 'CANCEL' END AS said
      FROM vr.payment_order o
      JOIN vr.execution_instruction i ON i.order_id = o.order_id
      JOIN vr.reservation r ON r.reservation_id = i.reservation_id, e
     WHERE o.book_id = (b).book_id AND o.state IN ('RESERVED', 'DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN')
       AND (o.state = 'RESERVED' OR NOT p_not_sent)
    UNION ALL
    SELECT 'FEE', o.order_id, o.state, o.direction, 0, r.fee_cap, r.expires_at, i.instruction_id, i.provider_execution_id,
           i.dispatch_committed_at, i.terminal_at, false, NULL
      FROM vr.reservation r
      JOIN vr.payment_order o ON o.order_id = r.order_id
      JOIN vr.execution_instruction i ON i.order_id = r.order_id
     WHERE r.tenant_id = (b).tenant_id AND r.book_id = (b).book_id AND NOT p_not_sent
       AND r.fee_state = 'HELD' AND r.principal_state IN ('CONSUMED', 'RELEASED') AND r.fee_cap > 0)
  SELECT w.queue, 'payment_order', w.order_id, w.amount, w.fee, w.since, d.owner, d.action, d.until, h.source, h.received_at,
         jsonb_build_object('state', w.state, 'direction', w.direction, 'provider_execution_id', w.provider_execution_id,
                            'dispatch_committed_at', vr.utc_text(w.dispatch_committed_at),
                            'send_authorized', (SELECT count(*) FROM vr.send_authorization z WHERE z.instruction_id = w.instruction_id) > 0,
                            'hold_expires_at', CASE w.state WHEN 'RESERVED' THEN vr.utc_text(w.expires_at) END)
    FROM w
    LEFT JOIN LATERAL (SELECT y.source, y.received_at FROM vr.observation y
                        WHERE y.provider_execution_id = w.provider_execution_id AND y.authenticity = 'VERIFIED'
                        ORDER BY y.received_at DESC, y.observation_id LIMIT 1) h ON true,
         -- The first line that holds says what is next.
         LATERAL (SELECT v.* FROM (VALUES
           -- The lost primary may have sent it, so nobody releases its hold before the receipts are complete (0008).
           (1, 'NOT_SENT',       w.inventory,                'provisioning',   'AWAIT_RECOVERY', w.expires_at),
           (2, 'NOT_SENT',       w.expires_at <= p_at,       'gateway',        'RELEASE_HOLD',   w.expires_at),
           (3, w.queue,          w.said = 'INVESTIGATE',     'operations',     'INVESTIGATE',    greatest(w.since, h.received_at)),
           (4, 'NOT_SENT',       w.said = 'CANCEL',          'merchant',       'CANCEL',         w.expires_at),
           (5, 'NOT_SENT',       w.said = 'APPROVE',         'merchant',       'APPROVE',        w.expires_at),
           (6, 'NOT_SENT',       true,                       'gateway',        'AWAIT_DISPATCH', w.expires_at),
           (7, 'UNKNOWN_RESULT', w.since + p_result <= p_at, 'operations',     'QUERY_RESULT',   w.since + p_result),
           (8, 'UNKNOWN_RESULT', true,                       'reconciliation', 'AWAIT_RESULT',   w.since + p_result),
           (9, 'FEE',            w.since + p_review <= p_at, 'operations',     'INVESTIGATE',    w.since + p_review),
           (10, 'FEE',           true,                       'reconciliation', 'AWAIT_FEE',      w.since + p_review)
           ) AS v (line, queue, holds, owner, action, until) WHERE v.queue = w.queue AND v.holds ORDER BY v.line LIMIT 1) d
$$;

CREATE FUNCTION vr.merchant_work_of_book(t vr.tenant, b vr.book, p_at timestamptz, p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH w AS MATERIALIZED (
    -- The two intervals say when operations have to look, and nothing of what is the merchant's.
    SELECT x.subject_id AS order_id, x.next_action, x.waits_since, x.escalate_at AS until,
           row_number() OVER (ORDER BY x.escalate_at, x.waits_since, x.subject_id) AS place
      FROM vr.waiting_payments(t, b, p_at, interval '1 second', interval '1 second', true) x WHERE x.owner = 'merchant'),
  s AS MATERIALIZED (
    SELECT x.*, row_number() OVER (ORDER BY x.due_at, x.committed_at, x.batch_id) AS place
      FROM vr.settlement_batch x
     WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state IN ('COMMITTED', 'PARTIAL'))
  SELECT jsonb_build_object(
    'book_id', (b).book_id, 'asset_id', (b).asset_id,
    'payments', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'order_id', o.order_id, 'merchant_ref', o.merchant_ref, 'direction', o.direction, 'amount', o.amount::text,
               'fee_cap', o.fee_cap::text, 'method', y.method, 'destination_digest', y.destination_digest, 'next_action', w.next_action,
               'waits_since', vr.utc_text(w.waits_since), 'until', vr.utc_text(w.until), 'instruction_id', i.instruction_id,
               'payload_digest', i.payload_digest,
               'review', CASE WHEN w.next_action = 'APPROVE' THEN jsonb_build_object(
                           'high_value', r.high_value, 'new_beneficiary', r.new_beneficiary, 'over_velocity', r.over_velocity,
                           'over_beneficiary_velocity', r.over_beneficiary_velocity, 'possible_reissue', r.possible_reissue) END)
               ORDER BY w.place), '[]')
        FROM w JOIN vr.payment_order o ON o.order_id = w.order_id
               JOIN vr.execution_instruction i ON i.order_id = o.order_id
               LEFT JOIN vr.beneficiary_version y ON y.tenant_id = o.tenant_id AND y.beneficiary_version_id = o.beneficiary_version_id
               LEFT JOIN vr.payout_review r ON r.instruction_id = i.instruction_id
       WHERE w.place <= p_limit),
    'more_payments', greatest((SELECT count(*) FROM w) - p_limit, 0),
    'settlements', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'batch_id', s.batch_id, 'total', s.total::text, 'arrived', s.discharged_total::text,
               'outstanding', (s.total - s.discharged_total)::text, 'sent_at', vr.utc_text(s.committed_at),
               'due_at', vr.utc_text(s.due_at), 'overdue', s.due_at <= p_at) ORDER BY s.place), '[]')
        FROM s WHERE s.place <= p_limit),
    'more_settlements', greatest((SELECT count(*) FROM s) - p_limit, 0))
$$;

-- STABLE, so all that it reads is of one moment.
CREATE FUNCTION vr.merchant_work_answer(p_tenant uuid, p_at timestamptz, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE t vr.tenant;
BEGIN
  SELECT * INTO STRICT t FROM vr.tenant x WHERE x.tenant_id = p_tenant;
  IF vr.awaits_recovery_resume(t) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'the tenant has not resumed since a recovery: payments may have been made after the backup, so nobody knows what '
                'waits for the merchant until two people approve the resume';
  END IF;
  RETURN jsonb_build_object('as_of', vr.utc_text(p_at), 'books', (
    SELECT coalesce(jsonb_agg(vr.merchant_work_of_book(t, b, p_at, p_limit) ORDER BY b.asset_id, b.book_id), '[]')
      FROM vr.book b WHERE b.tenant_id = p_tenant AND b.book_class = 'SERVICING'));
END $$;

CREATE FUNCTION vr_api.merchant_work(p_limit integer DEFAULT 100) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one answer shows at most 1-1000 payments and settlements of an account';
  END IF;
  RETURN vr.merchant_work_answer(c.tenant_id, v_at, p_limit);
END $$;

REVOKE ALL ON FUNCTION
  vr.waiting_payments(vr.tenant, vr.book, timestamptz, interval, interval, boolean),
  vr.merchant_work_of_book(vr.tenant, vr.book, timestamptz, integer),
  vr.merchant_work_answer(uuid, timestamptz, integer),
  vr_api.merchant_work(integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.merchant_work(integer) TO vr_rt_api;
