-- 0046 — What a merchant may know about a payment. One command answers with what was asked, what was observed and what
-- follows, each on its own, and says whether the merchant may pay again.
--
-- Source: the public API, "Merchant-facing payment exposes immutable requested money, distinct observed principal debit,
-- `has_financial_exception`, `fee_status`, `execution_status`, `reconciliation_status`, `settlement_status`,
-- `finality_status`, next action and evidence age separately" and "the UI must not show unqualified failure or retry
-- permission"; the state machines, "a payment is not reduced to one misleading green status"; the flow of a payout,
-- "External completed result records execution; independent record matching clears reconciliation; legal finality remains
-- method-specific"; the unknown execution workflow, "manual reissue blocked without proof" and "Clear 'may have paid'";
-- the merchant-visible exceptions, "an API view must surface the conflict"; the data model, "client wall clocks never order
-- financial truth".
--
-- Before this migration a merchant read the rows. A payment that was proven not executed and debited afterwards read
-- NOT_EXECUTED there, with a flag beside it; nothing said that it must not be paid again.
--
--   * payment_status (purpose api, scope read) answers for one payout or refund of the caller's tenant. It changes nothing,
--     locks no payment and no book, and reads one moment. A pause or a freeze does not stop it.
--   * execution_status is the state of the payment as recorded: REVIEW while its checker has not decided, then RESERVED,
--     CANCELLED, DISPATCH_COMMITTED, PROCESSING, UNKNOWN, EXECUTED or NOT_EXECUTED. Nothing that comes later rewrites it.
--   * observed is the money that the processor took from the payment's account under its name and what came back of it, with
--     the disputed debits. A fee that is not resolved has no amount: an unknown fee is not a fee of zero.
--   * reconciliation_status compares the books with the statements that are complete from the first one on (0044).
--       - MATCHED: the payment has its result, and those statements show each of its movements as the books have it.
--       - CONFLICT: money of the payment is disputed, on its account or on another one of the merchant; or those statements
--         show another amount, no line, or a line that the books lack or, against verified evidence, have for another payment;
--         or the processor said of an executed payment that it was not; or a dispatch receipt says something else than the
--         books that a restore brought back.
--       - NOT_APPLICABLE: nothing was sent and nothing was heard. Otherwise PENDING.
--   * may_pay_again is true only for a payment that was cancelled before it was sent, that is proven not executed, or, a
--     payout, that came back in full, and only if nothing that the kernel heard says that it took money. It is false with a
--     conflict; while there is evidence of a debit that the books do not have, verified or not, on any account of the
--     merchant; and, once anything about the payment was an exception, until it is MATCHED. For a refund the kernel must also
--     take another one: a refund that came back (0038) and a payer whose refund had a contradictory result need a person.
--   * What was heard is answered by the statements only when a complete one of that account begins after it. A debit that was
--     reported before midnight and booked after it is on the next statement. Another amount than the books ever had for one of
--     the payment's movements counts as heard too. A debit that verified evidence gives to this payment, while the books have
--     it for another one, is answered by a statement that names the other one.
--   * An export need not say which payment a line is about (0043). Such a line is about the payment that evidence gives its
--     debit to. Without evidence a debit of the payment's amount, alone or with a fee within its cap, that the books lack can
--     be the payment's own, so a payment that has no money out by the books is not paid again before somebody explains it. Only
--     the statements from its dispatch to the first complete one that begins after its result can show such a debit, and one
--     that ended less than an hour before the dispatch: the processor's clock is not the kernel's.
--   * next_action and next_action_by say what follows and who does it; exception_refs are the incidents to ask about. A
--     conflict that this answer sees before the next comparison of a statement records it has none yet.
--   * settlement_status is NOT_APPLICABLE: a payout or a refund leaves the merchant's own position. finality_status is
--     NOT_ESTABLISHED as soon as the payment was sent: the kernel holds no rules of a method (DEP05) and claims no finality.
--   * After a restore there is no answer before the tenant has resumed (VR423): the lost primary may have sent the payment or
--     recorded its result. A payment that the backup lacks and whose receipt shows that it was sent is not unknown (VR403),
--     it waits for its reconstruction (VR423).
--   * What the lost primary heard after the backup is not in the restored books: "If receipt completeness or provider history
--     is unavailable, remain paused and treat exposure as unknown". So a payment that was sent under an earlier epoch is not
--     paid again before a complete statement that begins after the recovery was declared, and up to that one every statement
--     can show its debit without a name. A dispatch that the books have only from its receipt has no time but the one when the
--     receipt was presented: there the statements before it are read too.
--   * The answer names no execution identity, no movement and no person: "Detailed provider internals are an authenticated
--     diagnostic view".
--
-- Not here: the same view of a collection, of a settlement and of a merchant's position; a list of payments; a link from a new
-- payment to the one it replaces; a debit under a name that the kernel does not know, which is a break or an exception of the
-- book and of no payment; a debit of the payment from another merchant's account, which row-level security does not show; and
-- an end for a debit that verified evidence gives to two payments while no statement names either.

-- What names a payment: evidence by its execution, a statement's line by its execution or its debit, and incidents.
CREATE INDEX observation_execution ON vr.observation (provider_execution_id) WHERE provider_execution_id IS NOT NULL;
CREATE INDEX statement_line_payment ON vr.statement_line (related_ref)
  WHERE event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL');
CREATE INDEX statement_break_movement ON vr.statement_break (movement_ref);
CREATE INDEX statement_break_related ON vr.statement_break (related_ref) WHERE related_ref IS NOT NULL;
CREATE INDEX financial_incident_order ON vr.financial_incident (order_id) WHERE order_id IS NOT NULL;

-- The statements of a perimeter that are complete from the first one on, as vr.statement_coverage counts them.
CREATE FUNCTION vr.complete_statements(p_perimeter uuid)
RETURNS TABLE (statement_id uuid, period_from timestamptz, period_to timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.statement_id, s.period_from, s.period_to
    FROM (SELECT c.*, bool_and(c.state IN ('MATCHED', 'BREAKS')) OVER (ORDER BY c.period_from) AS so_far
            FROM vr.statement_chain(p_perimeter) c) s
   WHERE s.so_far
$$;

-- The accounts of the merchant on which the payment is named: its own, and any other on which evidence or a statement names it.
CREATE FUNCTION vr.payment_accounts(i vr.execution_instruction) RETURNS SETOF uuid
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
$$;

-- Every movement of a payment on one account as the books have it now, what came back of it, and what the complete statements
-- of the account, which end at p_until, say about it: SHOWN, DIFFERENT, MISSING although the kernel heard of it before their
-- end, or AWAITED. A disputed debit that the books hold for no payment is this one's if verified evidence says so: on another
-- account every debit of the payment is recorded like that. The returns of its debits are among its movements.
CREATE FUNCTION vr.payment_movements(i vr.execution_instruction, p_account uuid, p_complete uuid[], p_until timestamptz)
RETURNS TABLE (movement_ref text, observation_id uuid, event_type text, disputed boolean, amount numeric, returned numeric,
               statement text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH taken AS MATERIALIZED (
    SELECT m.movement_ref, m.journal_id FROM vr.movement_in_force m
     WHERE m.perimeter_id = p_account
       AND (m.instruction_id = i.instruction_id
            OR (m.instruction_id IS NULL AND m.classification = 'EXCEPTION' AND m.movement_ref = ANY (ARRAY(
                  SELECT CASE o.assertion WHEN 'EXECUTION_REVERSAL' THEN o.related_movement_ref ELSE o.movement_ref END
                    FROM vr.observation o
                   WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id = i.provider_execution_id
                     AND o.perimeter_id = p_account AND o.authenticity = 'VERIFIED'))))),
  returned AS MATERIALIZED (
    SELECT b.debit_journal_id AS journal_id, b.movement_ref, b.amount
      FROM taken t JOIN vr.payment_reversal b ON b.debit_journal_id = t.journal_id AND b.state = 'POSTED')
  SELECT m.movement_ref, m.first_observation_id, r.event_type, m.classification = 'EXCEPTION', r.amount,
         (SELECT coalesce(sum(b.amount), 0) FROM returned b WHERE b.journal_id = m.journal_id),
         CASE WHEN l.same THEN 'SHOWN' WHEN NOT l.same THEN 'DIFFERENT' WHEN r.received_at < p_until THEN 'MISSING'
              ELSE 'AWAITED' END
    FROM (SELECT t.movement_ref FROM taken t UNION SELECT b.movement_ref FROM returned b) x
    JOIN vr.movement_in_force m ON m.perimeter_id = p_account AND m.movement_ref = x.movement_ref
    JOIN vr.recorded_movement r ON r.perimeter_id = p_account AND r.movement_ref = x.movement_ref,
         LATERAL (SELECT bool_and((y.event_type, y.direction, y.amount) = (r.event_type, r.direction, r.amount)
                                  AND coalesce(y.related_ref = r.related_ref, true)) AS same
                    FROM vr.statement_line y
                   WHERE y.movement_ref = x.movement_ref AND y.statement_id = ANY (p_complete)) l
$$;

-- Whether the books have, or had before a correction, this movement of this kind with this amount.
CREATE FUNCTION vr.movement_recorded_as(p_perimeter uuid, p_ref text, p_assertion text, p_amount numeric) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM vr.external_movement m JOIN vr.observation o ON o.observation_id = m.first_observation_id
     WHERE m.perimeter_id = p_perimeter AND m.movement_ref = p_ref AND o.assertion = p_assertion
       AND p_amount IN (SELECT m.amount
                        UNION ALL
                        SELECT k.corrected_amount FROM vr.debit_correction k
                         WHERE k.perimeter_id = p_perimeter AND k.movement_ref = p_ref
                        UNION ALL
                        SELECT k.corrected_amount FROM vr.fee_correction k
                         WHERE k.perimeter_id = p_perimeter AND k.movement_ref = p_ref))
$$;

-- When the books were last restored under the payment: what the lost primary had heard of it by then is not in them.
CREATE FUNCTION vr.payment_restored_at(i vr.execution_instruction) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT max(r.declared_at) FROM vr.recovery r WHERE r.recovery_epoch > i.authorization_epoch
$$;

-- What else says that the payment took money from this account, beside its movements p_refs:
--   * evidence that names it, verified or not, unless a complete statement of the account begins after it: of a debit that the
--     books do not have for it, or of one of its movements as the books never had it;
--   * a line of any statement in force that names the payment or one of its debits, or that shows a debit which evidence gives
--     to the payment, unless the books have that debit for another payment and either the line names that one or the evidence
--     is not verified;
--   * if p_unpaid, because the payment has its result and by the books none of its money is out: a debit of its amount, or of
--     more within its fee cap, that names nobody and that the books lack, on a statement from its dispatch, less an hour
--     between the two clocks, to the first complete one that begins after its result and after the last restore. Nobody knows
--     when a dispatch went out that a restore took from its receipt, so there every earlier statement is read too.
-- shown is true if a complete statement says it of this payment.
CREATE FUNCTION vr.payment_claims(i vr.execution_instruction, p_account uuid, p_refs text[], p_unpaid boolean,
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
     AND l.movement_ref <> ALL (p_refs)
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

-- All that one account says of a payment, and the incidents of the account that are about it.
CREATE FUNCTION vr.payment_account(i vr.execution_instruction, p_account uuid)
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
                WHERE x.perimeter_id = p_account AND (b.movement_ref = ANY (m.refs || k.refs)
                                                      OR b.related_ref = ANY (m.refs || i.provider_execution_id::text)))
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

-- A dispatch receipt that names the payment, or an identity of it, and says something else than the books that a restore
-- brought back (0008, 0035): that it was sent although it was cancelled, or with other facts.
CREATE FUNCTION vr.payment_receipt_contradicts(i vr.execution_instruction) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM vr.recovery_receipt r
                  WHERE r.tenant_id = i.tenant_id AND r.kind = 'DISPATCH'
                    AND (r.instruction_id = i.instruction_id OR r.order_id = i.order_id
                         OR (r.perimeter_id = i.perimeter_id AND r.provider_execution_id = i.provider_execution_id))
                    AND (r.outcome = 'CONFLICT' OR NOT vr.receipt_order_held(r)))
$$;

-- The incidents to ask about: those of the payment; those that its accounts name; and if a receipt contradicts it, those of the
-- book's receipts.
CREATE FUNCTION vr.payment_incidents(i vr.execution_instruction, p_incidents uuid[], p_receipt boolean)
RETURNS SETOF vr.financial_incident
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT f.* FROM vr.financial_incident f WHERE f.order_id = i.order_id
  UNION
  SELECT f.* FROM vr.financial_incident f WHERE f.incident_id = ANY (p_incidents)
  UNION
  SELECT f.* FROM vr.financial_incident f
   WHERE p_receipt AND f.book_id = i.book_id AND f.kind IN ('RECOVERY_CONFLICT', 'RECOVERY_MISSING_IDENTITY')
$$;

-- STABLE, so that all its queries read the snapshot of the command's: a result that is recognised meanwhile is in the whole
-- answer or in none of it.
CREATE FUNCTION vr.payment_view(p_tenant uuid, p_order uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  t vr.tenant; o vr.payment_order; i vr.execution_instruction; r vr.reservation; a record;
  v_until timestamptz; v_last_from timestamptz; v_heard timestamptz; v_restored timestamptz; v_incidents uuid[] := '{}';
  v_debited numeric; v_returned numeric; v_disputed numeric; v_fee_disputed numeric;
  v_shown boolean := true; v_moved boolean := false; v_open boolean := false; v_contradicted boolean := false;
  v_claimed boolean := false; v_unrecorded boolean := false; v_excepted boolean; v_receipt boolean;
  v_sent boolean; v_in_flight boolean; v_review boolean; v_expired boolean; v_forgotten boolean; v_again boolean;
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
  -- What the lost primary heard of a payment that had been sent is not in the books that a restore brought back.
  v_restored := vr.payment_restored_at(i);
  v_forgotten := v_sent AND v_restored IS NOT NULL AND NOT coalesce(v_restored < v_last_from, false);

  v_reconciliation := CASE
    WHEN v_open OR v_fee_disputed > 0 OR v_contradicted OR v_unrecorded OR v_receipt
         OR (o.state = 'EXECUTED' AND EXISTS (SELECT 1 FROM vr.financial_incident f
                                               WHERE f.order_id = o.order_id AND f.kind = 'CONTRADICTS_EXECUTION'
                                                 AND NOT coalesce(f.created_at < v_last_from, false))) THEN 'CONFLICT'
    WHEN NOT v_sent AND NOT v_claimed AND NOT v_moved THEN 'NOT_APPLICABLE'
    WHEN i.terminal_at IS NOT NULL AND v_shown AND NOT v_claimed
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

CREATE FUNCTION vr_api.payment_status(p_order_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  RETURN vr.payment_view(c.tenant_id, p_order_id, v_at);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  vr.complete_statements(uuid),
  vr.payment_accounts(vr.execution_instruction),
  vr.payment_movements(vr.execution_instruction, uuid, uuid[], timestamptz),
  vr.movement_recorded_as(uuid, text, text, numeric),
  vr.payment_restored_at(vr.execution_instruction),
  vr.payment_claims(vr.execution_instruction, uuid, text[], boolean, uuid[], timestamptz),
  vr.payment_account(vr.execution_instruction, uuid),
  vr.payment_receipt_contradicts(vr.execution_instruction),
  vr.payment_incidents(vr.execution_instruction, uuid[], boolean),
  vr.payment_view(uuid, uuid, timestamptz),
  vr_api.payment_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.payment_status(uuid) TO vr_rt_api;
