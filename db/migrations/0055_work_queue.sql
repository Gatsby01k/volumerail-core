-- 0055 — The work queue. Everything in a merchant's books that waits for somebody, in one answer: what it is about, how much
-- money hangs on it, the last evidence of it, who is next, what may safely be done, and until when.
--
-- Source: the product architecture, "Operations home is a work queue prioritized by financial exposure and required action,
-- then deadline. Unknown results, conflicting evidence, unreceived settlements and compromised credentials are distinct
-- queues. Every item has an owner, amount/currency, source, evidence age, next safe action and escalation time"; staffing,
-- "Before closing the window, reconcile completed traffic, review unknown/committed work and hand unresolved cases to the
-- named after-hours responder"; the reliability target, "Unknown payout age >5 minutes is a proposed investigation trigger,
-- not a declaration of failure" and "Queue backlog, unknown-value ageing, source coverage and overdue settlement matter as
-- much as HTTP uptime".
--
-- Before this migration whoever looked had to know what to ask for: a payment by its number (0046), a stop by its exposure
-- (0013), what is overdue from the check that announces it (0045). What nobody asked for stayed where it was.
--
--   * work_queue (purpose operations) reads every servicing book of the tenant in one snapshot. It takes no lock, writes
--     nothing and announces nothing.
--   * An item is a row of the kernel in a state that is not its end. So nothing has to be put into the queue, and nothing
--     leaves it but by the command, the evidence or the decision that ends that state. contracts/work-queue.json lists the
--     queues with the steps of each:
--       UNKNOWN_RESULT  a payment that was committed and is neither executed nor proven not executed
--       NOT_SENT        a payment that holds its money: a checker decides, it waits for its dispatch, or its hold is over
--       FEE             a payment that has ended, and money is still held for what the processor takes for it
--       RETURN          a payment that is said to have come back
--       COLLECTION      money of a player that is not available yet
--       SETTLEMENT      a batch that was approved, or that has not arrived in full
--       RECEIPT         money that arrived at the bank and is not allocated in full
--       FROZEN_FUNDS    money of the merchant that operations froze
--       CONFLICT        a contradiction that no two people have seen when they lifted a stop
--       RECOVERY        a receipt whose payment or batch the restored books lack or contradict
--       STOPPED         the merchant is paused, or the book is stopped
--       STATEMENT       the statements of the account do not go on where they should
--       PROPOSAL        a proposal that waits for its second person
--       NOTIFICATION    a channel that does not deliver
--   * The next step of a payment is the one that payment_status gives (0046), and says who takes it. Before the merchant has
--     resumed after a recovery that command gives none; then a payment of before waits for the inventory of the receipts, or
--     can only be cancelled.
--   * The queue is checked against the books. Money that a merchant cannot use lies on the accounts of pending collections,
--     holds, payments in flight, settlements and frozen funds. What the items add up to is compared with them, to the unit,
--     in every answer: adds_up. An item that is missing shows there.
--   * What somebody can do now comes first, then what more money hangs on, then what is due sooner. Every book has a list of
--     its own, because amounts of two currencies have no order.
--   * escalate_at is the kernel's own deadline where there is one: the end of a hold, of an approval, the due time of a
--     settlement, the time at which payouts stop for want of statements. An unknown result has p_result_seconds, 300 by
--     default, as in 0045. Everything else has p_review_seconds, a day by default ("ingest every available statement period
--     within one business day").
--   * The owner is the purpose whose command takes the step or ends the wait, and operations where a person has to look. The
--     contract names these commands, and a test asks the catalog whether the owner may call them.
--
-- Not here: who took an item, notes and cases; compromised credentials, because the kernel knows that a login was revoked and
-- not why; the invoices of VolumeRail itself; whether a proposal still fits what it was made for, which its approval says.

-- ---------------------------------------------------------------------------------------------
-- What is open, among all that ever was. As in 0054, only those use them who name the merchant or the book.
-- ---------------------------------------------------------------------------------------------

CREATE INDEX reservation_fee_open ON vr.reservation (tenant_id, book_id)
  WHERE fee_state = 'HELD' AND principal_state IN ('CONSUMED', 'RELEASED') AND fee_cap > 0;
CREATE INDEX collection_pending ON vr.collection (tenant_id, book_id) WHERE state = 'PROVISIONAL';
CREATE INDEX settlement_batch_open ON vr.settlement_batch (tenant_id, book_id)
  WHERE state IN ('APPROVED', 'COMMITTED', 'PARTIAL');
CREATE INDEX bank_receipt_open ON vr.bank_receipt (tenant_id, book_id) WHERE allocated_total < amount;
CREATE INDEX payment_reversal_open ON vr.payment_reversal (tenant_id, book_id) WHERE state IN ('REPORTED', 'VALIDATING');
CREATE INDEX approval_proposal_until ON vr.approval_proposal (tenant_id, expires_at);
CREATE INDEX financial_incident_book ON vr.financial_incident (tenant_id, book_id);
CREATE INDEX recovery_receipt_missing ON vr.recovery_receipt (tenant_id, book_id) WHERE outcome = 'MISSING_IDENTITY';
CREATE INDEX journal_frozen ON vr.journal (tenant_id, book_id) WHERE journal_kind = 'J15';

-- ---------------------------------------------------------------------------------------------
-- What waits
-- ---------------------------------------------------------------------------------------------

-- Proposals that can still be approved. The range has two ends, as every range since 0054.
CREATE FUNCTION vr.open_proposals(p_tenant uuid, p_at timestamptz) RETURNS SETOF vr.approval_proposal
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p.* FROM vr.approval_proposal p
   WHERE p.tenant_id = p_tenant AND p.expires_at > p_at AND p.expires_at <= 'infinity'
     AND (p.authorization_epoch IS NULL OR p.authorization_epoch = (SELECT e.current_epoch FROM vr.authority_epoch e))
     AND NOT EXISTS (SELECT 1 FROM vr.approval_consumption a WHERE a.proposal_id = p.proposal_id)
$$;

-- Why two people could not lift the stop of a book now, in the words of 0039; NULL if they could.
CREATE FUNCTION vr.unfreeze_blocked_by(b vr.book) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM vr.require_unfreezable(b);
  RETURN NULL;
EXCEPTION WHEN SQLSTATE 'VR423' THEN
  RETURN SQLERRM;
END $$;

-- Why finance could not propose to put back what a receipt names, in the words of 0035 and 0036; NULL if it could.
CREATE FUNCTION vr.reconstruction_blocked_by(r vr.recovery_receipt) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF r.kind = 'SETTLEMENT' THEN PERFORM vr.require_missing_batch(r); ELSE PERFORM vr.require_missing_order(r); END IF;
  RETURN NULL;
EXCEPTION WHEN SQLSTATE 'VR412' THEN
  RETURN SQLERRM;
END $$;

-- One item of the queue. fee is the part of a fee cap that is still held for it, beside its amount.
CREATE TYPE vr.work_item AS (
  queue text, subject_type text, subject_id uuid, amount numeric, fee numeric, waits_since timestamptz,
  owner text, next_action text, escalate_at timestamptz, source text, evidence_at timestamptz, facts jsonb);
REVOKE ALL ON TYPE vr.work_item FROM PUBLIC;

-- What the status of an open payment says is next (0046, 0047). Of most of them nobody has said anything, and they are the only
-- attempt at their debt: then it follows from their state. To ask for the whole status of each takes ten times as long, and it is
-- when a processor is silent that thousands wait.
CREATE FUNCTION vr.next_step(o vr.payment_order, i vr.execution_instruction, r vr.reservation, b vr.book, p_integration text,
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

-- Payments: not sent, without a result, and without their fee.
CREATE FUNCTION vr.waiting_payments(t vr.tenant, b vr.book, p_at timestamptz, p_result interval, p_review interval)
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
    UNION ALL
    SELECT 'FEE', o.order_id, o.state, o.direction, 0, r.fee_cap, r.expires_at, i.instruction_id, i.provider_execution_id,
           i.dispatch_committed_at, i.terminal_at, false, NULL
      FROM vr.reservation r
      JOIN vr.payment_order o ON o.order_id = r.order_id
      JOIN vr.execution_instruction i ON i.order_id = r.order_id
     WHERE r.tenant_id = (b).tenant_id AND r.book_id = (b).book_id
       AND r.fee_state = 'HELD' AND r.principal_state IN ('CONSUMED', 'RELEASED') AND r.fee_cap > 0)
  SELECT w.queue, 'payment_order', w.order_id, w.amount, w.fee, w.since, d.owner, d.action, d.until, h.source, h.received_at,
         jsonb_build_object('state', w.state, 'direction', w.direction, 'provider_execution_id', w.provider_execution_id,
                            'dispatch_committed_at', vr.utc_text(w.dispatch_committed_at),
                            'send_authorized', EXISTS (SELECT 1 FROM vr.send_authorization z WHERE z.instruction_id = w.instruction_id),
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

-- Money that is on its way: from a player, back from a payee, to the merchant's bank; and what operations froze.
CREATE FUNCTION vr.waiting_money(b vr.book, p_at timestamptz, p_review interval) RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT 'COLLECTION', 'collection', x.collection_id, vr.pending_money(x), 0::numeric, x.created_at,
         CASE WHEN n.look THEN 'operations' ELSE 'reconciliation' END, CASE WHEN n.look THEN 'INVESTIGATE' ELSE 'AWAIT_RELEASE' END,
         x.created_at + p_review, h.source, h.received_at,
         jsonb_build_object('received', x.amount::text, 'movement_ref', x.movement_ref, 'contradicted', x.contradiction_flag)
    FROM vr.collection x
    LEFT JOIN vr.external_movement m ON m.perimeter_id = x.perimeter_id AND m.movement_ref = x.movement_ref
    LEFT JOIN vr.observation h ON h.observation_id = m.first_observation_id,
         LATERAL (SELECT x.contradiction_flag OR x.created_at + p_review <= p_at AS look) n
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state = 'PROVISIONAL'
  UNION ALL
  SELECT 'RETURN', 'payment_reversal', x.reversal_id, x.amount, 0, x.reported_at, d.owner, d.action, x.reported_at + p_review,
         h.source, h.received_at,
         jsonb_build_object('state', x.state, 'order_id', x.order_id, 'movement_ref', x.movement_ref)
    FROM vr.payment_reversal x
    LEFT JOIN LATERAL (SELECT y.source, y.received_at FROM vr.payment_reversal_evidence e JOIN vr.observation y USING (observation_id)
                        WHERE e.reversal_id = x.reversal_id ORDER BY y.received_at DESC, y.observation_id LIMIT 1) h ON true,
         LATERAL (SELECT v.* FROM (VALUES
           (1, x.state = 'VALIDATING' AND EXISTS (SELECT 1 FROM vr.open_proposals((b).tenant_id, p_at) p
                                                   WHERE p.reversal_id = x.reversal_id), 'finance', 'AWAIT_APPROVAL'),
           (2, x.state = 'VALIDATING',             'finance',        'PROPOSE'),
           (3, x.reported_at + p_review <= p_at,   'operations',     'INVESTIGATE'),
           (4, true,                               'reconciliation', 'AWAIT_STATEMENT')
           ) AS v (line, holds, owner, action) WHERE v.holds ORDER BY v.line LIMIT 1) d
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state IN ('REPORTED', 'VALIDATING')
  UNION ALL
  SELECT 'SETTLEMENT', 'settlement_batch', x.batch_id, x.total - x.discharged_total, 0, coalesce(x.committed_at, x.approved_at),
         d.owner, d.action, d.until, h.source, h.received_at,
         jsonb_build_object('state', x.state, 'total', x.total::text, 'due_at', vr.utc_text(x.due_at))
    FROM vr.settlement_batch x
    JOIN vr.approval_proposal q ON q.proposal_id = x.batch_id
    -- The last money that arrived for it.
    LEFT JOIN LATERAL (SELECT o.source, o.received_at FROM vr.obligation y
                         JOIN vr.discharge z ON z.obligation_id = y.obligation_id
                         JOIN vr.bank_receipt r ON r.receipt_id = z.receipt_id
                         JOIN vr.observation o ON o.observation_id = r.observation_id
                        WHERE y.settlement_batch_id = x.batch_id ORDER BY o.received_at DESC, o.observation_id LIMIT 1) h ON true,
         LATERAL (SELECT v.* FROM (VALUES
           (1, x.state = 'APPROVED' AND vr.restored_pending_inventory(q.authorization_epoch),
               'provisioning', 'AWAIT_RECOVERY', x.expires_at),
           -- Approved under an earlier epoch, a batch can no longer be committed (0030).
           (2, x.state = 'APPROVED' AND (x.expires_at <= p_at OR q.authorization_epoch IS DISTINCT FROM
                                          (SELECT e.current_epoch FROM vr.authority_epoch e)), 'finance', 'CANCEL', x.expires_at),
           (3, x.state = 'APPROVED', 'operations',     'COMMIT',        x.expires_at),
           (4, x.due_at <= p_at,     'operations',     'INVESTIGATE',   x.due_at),
           (5, true,                 'reconciliation', 'AWAIT_RECEIPT', x.due_at)
           ) AS v (line, holds, owner, action, until) WHERE v.holds ORDER BY v.line LIMIT 1) d
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state IN ('APPROVED', 'COMMITTED', 'PARTIAL')
  UNION ALL
  -- Money that no settlement waits for has no place to go.
  SELECT 'RECEIPT', 'bank_receipt', x.receipt_id, x.amount - x.allocated_total, 0, x.created_at,
         CASE WHEN n.owed THEN 'reconciliation' ELSE 'operations' END, CASE WHEN n.owed THEN 'ALLOCATE' ELSE 'INVESTIGATE' END,
         x.created_at + p_review, h.source, h.received_at,
         jsonb_build_object('received', x.amount::text, 'movement_ref', x.movement_ref)
    FROM vr.bank_receipt x JOIN vr.observation h ON h.observation_id = x.observation_id,
         LATERAL (SELECT EXISTS (SELECT 1 FROM vr.settlement_batch y WHERE y.tenant_id = (b).tenant_id AND y.book_id = (b).book_id
                                                                       AND y.state IN ('COMMITTED', 'PARTIAL')) AS owed) n
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.allocated_total < x.amount
  UNION ALL
  -- P0 has no command that gives frozen money back, so a person has to decide what becomes of it.
  SELECT 'FROZEN_FUNDS', 'journal', x.journal_id, e.amount, 0, x.recorded_at, 'operations', 'INVESTIGATE', x.recorded_at + p_review,
         NULL, NULL, jsonb_build_object('reason', x.evidence_ref)
    FROM vr.journal x
    JOIN vr.entry e ON e.journal_id = x.journal_id
    JOIN vr.account a ON a.account_id = e.account_id AND a.chart_code = 'M250'
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.journal_kind = 'J15'
$$;

-- Stops, contradictions, gaps and proposals.
CREATE FUNCTION vr.waiting_cases(t vr.tenant, b vr.book, p_at timestamptz, p_review interval) RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  -- What two people saw when they lifted a stop is decided. The exposure that they approved names it, with all that was decided
  -- before (0013), and whatever comes after it stops the book again.
  WITH undecided AS MATERIALIZED (
    SELECT f.* FROM vr.financial_incident f
     WHERE (b).restriction_state = 'FROZEN' AND f.tenant_id = (b).tenant_id AND f.book_id = (b).book_id
       AND NOT coalesce((SELECT q.exposure -> 'incidents'
                           FROM vr.control_change x JOIN vr.approval_proposal q ON q.proposal_id = x.proposal_id
                          WHERE x.book_id = (b).book_id AND x.kind = 'BOOK_UNFROZEN' ORDER BY x.recorded_at DESC LIMIT 1)
                        @> jsonb_build_array(jsonb_build_object('incident_id', f.incident_id)), false)),
  proposed AS MATERIALIZED (SELECT * FROM vr.open_proposals((t).tenant_id, p_at)),
  -- Everything that cannot leave while the merchant or the book stands still.
  standing AS MATERIALIZED (
    SELECT coalesce(vr.balance_of((b).book_id, 'M200'), 0) + coalesce(vr.balance_of((b).book_id, 'M220'), 0) AS amount),
  progress AS MATERIALIZED (
    SELECT coalesce(g.last_from, '-infinity') AS last_from, g.until
      FROM (VALUES ((b).perimeter_id)) AS a (perimeter_id) LEFT JOIN vr.statement_progress g USING (perimeter_id))
  SELECT 'STOPPED', 'tenant', (t).tenant_id, s.amount, 0::numeric, (t).updated_at, d.owner, d.action, (t).updated_at,
         NULL::text, NULL::timestamptz, jsonb_build_object('reason', (t).paused_reason)
    FROM standing s, LATERAL (SELECT v.* FROM (VALUES
           (1, EXISTS (SELECT 1 FROM vr.recovery r WHERE r.completed_at IS NULL),         'provisioning', 'COMPLETE_RECOVERY'),
           (2, EXISTS (SELECT 1 FROM proposed p WHERE p.action = 'TENANT_RESUME'),        'finance',      'AWAIT_APPROVAL'),
           (3, true,                                                                      'operations',   'PROPOSE')
           ) AS v (line, holds, owner, action) WHERE v.holds ORDER BY v.line LIMIT 1) d
   WHERE (t).execution_state = 'PAUSED'
  UNION ALL
  SELECT 'STOPPED', 'book', (b).book_id, s.amount, 0, n.since, d.owner, d.action, n.since, NULL, NULL,
         jsonb_build_object('reason', (b).restriction_reason, 'blocked_by', k.why,
                            'disputed', coalesce(vr.balance_of((b).book_id, 'X900'), 0)::text,
                            'deficit', coalesce(vr.balance_of((b).book_id, 'X901'), 0)::text)
    FROM standing s,
         LATERAL (SELECT CASE (b).restriction_state WHEN 'FROZEN' THEN vr.unfreeze_blocked_by(b) END AS why OFFSET 0) k,
         LATERAL (SELECT coalesce((SELECT min(u.created_at) FROM undecided u), (b).updated_at) AS since) n,
         LATERAL (SELECT v.* FROM (VALUES
           (1, k.why IS NOT NULL,                                                         'operations',   'INVESTIGATE'),
           (2, EXISTS (SELECT 1 FROM proposed p WHERE p.action = 'BOOK_UNFREEZE' AND p.book_id = (b).book_id), 'finance', 'AWAIT_APPROVAL'),
           (3, true,                                                                      'operations',   'PROPOSE')
           ) AS v (line, holds, owner, action) WHERE v.holds ORDER BY v.line LIMIT 1) d
   WHERE (b).restriction_state = 'FROZEN'
  UNION ALL
  SELECT 'CONFLICT', 'incident', u.incident_id, u.amount, 0, u.created_at, 'operations', 'INVESTIGATE', u.created_at,
         CASE WHEN u.comparison_id IS NOT NULL THEN 'STATEMENT' ELSE h.source END, coalesce(k.compared_at, h.received_at),
         jsonb_build_object('kind', u.kind, 'order_id', u.order_id)
    FROM undecided u
    LEFT JOIN vr.observation h ON h.observation_id = u.observation_id
    LEFT JOIN vr.statement_comparison k ON k.comparison_id = u.comparison_id
   WHERE u.kind <> 'RECOVERY_MISSING_IDENTITY' -- below, by its receipt
  UNION ALL
  -- What the ledger has under the same identities may be something else. Then nobody can put it back, and the book stays stopped.
  SELECT 'RECOVERY', 'recovery_receipt', x.receipt_id, x.amount, 0, x.recorded_at, d.owner, d.action, x.recorded_at + p_review, NULL, NULL,
         jsonb_build_object('kind', x.kind, 'receipt_ref', x.receipt_ref, 'order_id', x.order_id, 'batch_id', x.batch_id,
                            'blocked_by', y.why)
    FROM vr.recovery_receipt x,
         LATERAL (SELECT vr.reconstruction_blocked_by(x) AS why OFFSET 0) y,
         LATERAL (SELECT v.* FROM (VALUES
           (1, y.why IS NOT NULL,                                                              'operations', 'INVESTIGATE'),
           (2, EXISTS (SELECT 1 FROM proposed p WHERE p.recovery_receipt_id = x.receipt_id),   'finance',    'AWAIT_APPROVAL'),
           (3, true,                                                                           'finance',    'PROPOSE')
           ) AS v (line, holds, owner, action) WHERE v.holds ORDER BY v.line LIMIT 1) d
   WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.outcome = 'MISSING_IDENTITY'
     AND (CASE x.kind WHEN 'SETTLEMENT' THEN vr.receipt_batch_held(x) ELSE vr.receipt_order_held(x) END) IS NOT TRUE
  UNION ALL
  -- Only the first thing that keeps the statements from going on. Once they are too late, no payout leaves (0044).
  SELECT 'STATEMENT', 'book', (b).book_id, CASE c.level WHEN 'STOPPED' THEN s.amount END, 0,
         coalesce(c.complete_until, c.alert_at - make_interval(secs => (b).statement_alert_seconds), (n.s).recorded_at),
         CASE d.action WHEN 'INVESTIGATE' THEN 'operations' WHEN 'REQUEST_STATEMENT' THEN 'evidence' ELSE 'reconciliation' END, d.action,
         coalesce(c.stops_at, (n.s).recorded_at + p_review), CASE WHEN z.recorded_at IS NOT NULL THEN 'STATEMENT' END, z.recorded_at,
         jsonb_build_object('level', c.level, 'complete_until', vr.utc_text(c.complete_until),
                            'next_statement_id', (n.s).statement_id, 'next_from', vr.utc_text((n.s).period_from), 'gaps', n.gaps)
    FROM standing s, progress g, vr.statement_coverage(b, p_at) c
    -- The last complete statement, and the one after it.
    LEFT JOIN LATERAL (SELECT x.recorded_at FROM vr.statement x WHERE x.perimeter_id = (b).perimeter_id AND x.period_from = g.last_from
                        ORDER BY x.version DESC LIMIT 1) z ON true
    LEFT JOIN LATERAL (SELECT y.s, y.state, CASE y.state WHEN 'INCOMPLETE' THEN vr.statement_gaps(y.s) END AS gaps
                         FROM (SELECT x AS s, (SELECT k.state FROM vr.statement_comparison k WHERE k.statement_id = x.statement_id
                                                ORDER BY k.run_no DESC LIMIT 1) AS state
                                 FROM vr.statement x WHERE x.perimeter_id = (b).perimeter_id AND x.period_from > g.last_from
                                                       AND x.period_from <= 'infinity'
                                ORDER BY x.period_from, x.version DESC LIMIT 1) y OFFSET 0) n ON true,
         LATERAL (SELECT v.* FROM (VALUES
           -- Never compared, or nothing is missing any more since it was.
           (1, (n.s).statement_id IS NOT NULL AND (n.state IS NULL OR n.gaps = '{}'),     'COMPARE_STATEMENT'),
           -- A page, a line or the period before it.
           (2, (n.s).statement_id IS NOT NULL,                                            'REQUEST_STATEMENT'),
           -- They go on, and the processor does not say that they are complete (0048).
           (3, g.until IS NOT NULL AND c.complete_until IS NULL AND c.level <> 'CURRENT', 'INVESTIGATE'),
           (4, c.level <> 'CURRENT',                                                      'REQUEST_STATEMENT')
           ) AS v (line, holds, action) WHERE v.holds ORDER BY v.line LIMIT 1) d
  UNION ALL
  SELECT 'PROPOSAL', 'approval_proposal', p.proposal_id, p.amount, 0, p.created_at, 'finance', 'APPROVE', p.expires_at, NULL, NULL,
         jsonb_build_object('action', p.action)
    FROM proposed p WHERE p.book_id = (b).book_id
$$;

-- What belongs to no servicing book: a proposal about the whole merchant, and a channel that does not deliver.
CREATE FUNCTION vr.waiting_beside_books(t vr.tenant, p_at timestamptz, p_delivery interval) RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT 'PROPOSAL', 'approval_proposal', p.proposal_id, p.amount, 0::numeric, p.created_at, 'finance', 'APPROVE', p.expires_at,
         NULL::text, NULL::timestamptz, jsonb_build_object('action', p.action, 'asset_id', p.asset_id)
    FROM vr.open_proposals((t).tenant_id, p_at) p
   WHERE NOT EXISTS (SELECT 1 FROM vr.book x WHERE x.book_id = p.book_id AND x.book_class = 'SERVICING')
  UNION ALL
  -- It has waited too long, or the last thing that happened to it was that a delivery was given up.
  SELECT 'NOTIFICATION', 'notification_channel', c.channel_id, NULL, 0, n.since, 'operations', 'REPAIR',
         CASE WHEN n.since = c.waiting_since THEN n.since + p_delivery ELSE n.since END, NULL, NULL,
         jsonb_build_object('name', c.name, 'waiting', c.waiting, 'given_up', c.given_up)
    FROM vr.channel_backlog((t).tenant_id, NULL, p_at, extract(epoch FROM p_delivery)::integer) c,
         LATERAL (SELECT CASE WHEN c.waiting_since + p_delivery <= p_at THEN c.waiting_since
                              ELSE (SELECT max(x.dead_at) FROM vr.notification_delivery x
                                     WHERE x.channel_id = c.channel_id AND x.state = 'DEAD') END AS since) n
   WHERE c.level = 'BEHIND'
$$;

-- ---------------------------------------------------------------------------------------------
-- The queue
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr.work_json(w vr.work_item, p_at timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'queue', (w).queue, 'subject_type', (w).subject_type, 'subject_id', (w).subject_id,
    'amount', (w).amount::text, 'fee', CASE WHEN (w).fee > 0 THEN (w).fee::text END,
    'waits_since', vr.utc_text((w).waits_since), 'owner', (w).owner, 'next_action', (w).next_action,
    'escalate_at', vr.utc_text((w).escalate_at), 'escalated', (w).escalate_at <= p_at,
    'source', (w).source, 'evidence_at', vr.utc_text((w).evidence_at),
    -- Without evidence there is no age, and greatest() alone would say 0.
    'evidence_age_seconds', CASE WHEN (w).evidence_at IS NOT NULL
                                 THEN greatest(floor(extract(epoch FROM p_at - (w).evidence_at)), 0) END,
    'facts', (w).facts)
$$;

-- The queue of one book, and whether its items explain all the money that the merchant cannot use.
CREATE FUNCTION vr.work_of_book(t vr.tenant, b vr.book, p_at timestamptz, p_result interval, p_review interval, p_limit integer)
RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH w AS MATERIALIZED (
    SELECT * FROM vr.waiting_payments(t, b, p_at, p_result, p_review)
    UNION ALL
    SELECT * FROM vr.waiting_money(b, p_at, p_review)
    UNION ALL
    SELECT * FROM vr.waiting_cases(t, b, p_at, p_review)),
  books AS (SELECT jsonb_object_agg(a.name, coalesce(vr.balance_of((b).book_id, a.chart), 0)::text) AS held
              FROM (VALUES ('pending', 'M210'), ('held', 'M220'), ('in_flight', 'M230'), ('settling', 'M240'), ('frozen', 'M250'))
                AS a (name, chart)),
  items AS (SELECT jsonb_build_object(
                     'pending', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'COLLECTION'), 0)::text,
                     'held', (coalesce(sum(w.amount) FILTER (WHERE w.queue = 'NOT_SENT'), 0) + coalesce(sum(w.fee), 0))::text,
                     'in_flight', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'UNKNOWN_RESULT'), 0)::text,
                     -- An approved batch has taken nothing yet.
                     'settling', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'SETTLEMENT' AND w.facts->>'state' <> 'APPROVED'), 0)::text,
                     'frozen', coalesce(sum(w.amount) FILTER (WHERE w.queue = 'FROZEN_FUNDS'), 0)::text) AS held,
                   count(*) AS n
              FROM w)
  SELECT jsonb_build_object(
    'book_id', (b).book_id, 'asset_id', (b).asset_id, 'restriction_state', (b).restriction_state,
    'not_available', books.held, 'explained', items.held, 'adds_up', books.held = items.held,
    'queues', (SELECT coalesce(jsonb_object_agg(q.queue, jsonb_build_object(
                                 'items', q.n, 'to_do', q.due, 'escalated', q.late, 'amount', q.amount::text, 'fee', q.fee::text)), '{}')
                 FROM (SELECT w.queue, count(*) AS n, count(*) FILTER (WHERE w.next_action NOT LIKE 'AWAIT%') AS due,
                              count(*) FILTER (WHERE w.escalate_at <= p_at) AS late, sum(w.fee) AS fee,
                              -- The stop of the merchant and the one of the book hold the same money.
                              coalesce(CASE w.queue WHEN 'STOPPED' THEN max(w.amount) ELSE sum(w.amount) END, 0) AS amount
                         FROM w GROUP BY w.queue) q),
    -- What somebody can do now comes first, then what more money hangs on, then what is due sooner.
    'items', (SELECT coalesce(jsonb_agg(vr.work_json(z.item, p_at) ORDER BY z.place), '[]')
                FROM (SELECT ROW(w.*)::vr.work_item AS item,
                             row_number() OVER (ORDER BY w.next_action LIKE 'AWAIT%', coalesce(w.amount, 0) + w.fee DESC,
                                                         w.escalate_at, w.waits_since, w.queue, w.subject_id) AS place
                        FROM w) z WHERE z.place <= p_limit),
    'more', greatest(items.n - p_limit, 0))
    FROM books, items
$$;

-- What waits for somebody in the books of the caller's merchant. STABLE: everything is read in one snapshot, so the items and the
-- balances are those of one moment.
CREATE FUNCTION vr_api.work_queue(p_result_seconds integer DEFAULT 300, p_review_seconds integer DEFAULT 86400,
                                  p_delivery_seconds integer DEFAULT 900, p_limit integer DEFAULT 100) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  t vr.tenant; b vr.book; v_books jsonb := '[]'; v_at timestamptz := clock_timestamp();
BEGIN
  IF p_result_seconds IS NULL OR p_result_seconds NOT BETWEEN 1 AND 604800
     OR p_review_seconds IS NULL OR p_review_seconds NOT BETWEEN 1 AND 604800
     OR p_delivery_seconds IS NULL OR p_delivery_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'what waits is escalated after 1-604800 seconds';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'one answer shows at most 1-1000 items of a book';
  END IF;
  SELECT * INTO STRICT t FROM vr.tenant x WHERE x.tenant_id = c.tenant_id;
  FOR b IN SELECT * FROM vr.book x WHERE x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING' ORDER BY x.book_id LOOP
    v_books := v_books || vr.work_of_book(t, b, v_at, make_interval(secs => p_result_seconds), make_interval(secs => p_review_seconds),
                                          p_limit);
  END LOOP;
  RETURN jsonb_build_object(
    'as_of', vr.utc_text(v_at), 'execution_state', t.execution_state, 'books', v_books,
    'beside_books', (SELECT coalesce(jsonb_agg(vr.work_json(ROW(w.*)::vr.work_item, v_at)
                                               ORDER BY w.next_action LIKE 'AWAIT%', w.escalate_at, w.queue, w.subject_id), '[]')
                       FROM vr.waiting_beside_books(t, v_at, make_interval(secs => p_delivery_seconds)) w));
END $$;

REVOKE ALL ON FUNCTION
  vr.open_proposals(uuid, timestamptz),
  vr.unfreeze_blocked_by(vr.book),
  vr.reconstruction_blocked_by(vr.recovery_receipt),
  vr.next_step(vr.payment_order, vr.execution_instruction, vr.reservation, vr.book, text, timestamptz),
  vr.waiting_payments(vr.tenant, vr.book, timestamptz, interval, interval),
  vr.waiting_money(vr.book, timestamptz, interval),
  vr.waiting_cases(vr.tenant, vr.book, timestamptz, interval),
  vr.waiting_beside_books(vr.tenant, timestamptz, interval),
  vr.work_json(vr.work_item, timestamptz),
  vr.work_of_book(vr.tenant, vr.book, timestamptz, interval, interval, integer),
  vr_api.work_queue(integer, integer, integer, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.work_queue(integer, integer, integer, integer) TO vr_rt_operations;
