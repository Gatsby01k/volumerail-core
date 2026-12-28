-- 0051 — What a command reads does not grow with what a merchant has done before.
--
-- Source: the operational controls, "internal command API p95 acknowledgement <=500 ms at the declared synthetic load"; the
-- evolution map, "p95 financial lock wait >50 ms or command SLO missed repeatedly at tested load" and "Profile locks, keep
-- ordering and rerun concurrency properties".
--
-- Found by counting what each command reads next to a short and a long history (tests/postgres/bounded-reads.test.ts). The
-- answer about one payment read every movement of the merchant's account, and for each of them every correction. A payout added
-- up every payout of its window while it held the book. Pausing a tenant read every payment there ever was. With one merchant
-- the times had looked fine; they grew with each day of work.
--
--   * Under row security a plan is made before PostgreSQL knows the merchant, so it expects one of average size. Next to many
--     small merchants it then reads everything that a big one did, where one lookup would do. A plan no longer counts on the
--     merchant to narrow down what merchants did.
--   * What a payout may still take from the book's window is kept as totals by the minute and by the hour, written with each
--     payout. The sum is the same to the last unit: the first minute of the window is still read payout by payout.
--   * Payments to one destination, attempts at one debt, movements of one payment and work that is open each have an index.
--   * Due notifications are claimed channel by channel, the longest due first, and not in the order of the outbox. For events
--     that nobody has tried to send this is the same order. So the backlog of one channel no longer slows down every claim.
--
-- Not here: compare_statement still reads all lines and movements of its account, and holds the book meanwhile. What has not
-- arrived is counted one by one, by check_overdue_work and by whoever disables a channel. An answer reads one row for each
-- statement of the account.

-- ---------------------------------------------------------------------------------------------
-- What a plan expects of a merchant
-- ---------------------------------------------------------------------------------------------

-- Row security adds the merchant to every condition. Next to a key that excludes nothing, but a plan cannot know that. It
-- expects a merchant of average size, so of a big one it reads everything where one lookup would do. n_distinct = 1 says that
-- the merchant alone excludes nothing. PostgreSQL takes that over with the next ANALYZE, so it comes at once. The tables that
-- say who a merchant is and what it may do (its books, accounts, logins, channels and destinations) keep the average: they are
-- read by merchant.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
      'approval_consumption', 'approval_proposal', 'bank_receipt', 'beneficiary_version', 'collection', 'collection_correction',
      'credit_note', 'credit_refund', 'debit_correction', 'discharge', 'entry', 'execution_instruction', 'external_movement',
      'fee_correction', 'financial_incident', 'idempotency', 'journal', 'notification_attempt', 'notification_delivery',
      'obligation', 'observation', 'outbox', 'overdue_alert', 'payment_order', 'payment_reversal', 'payment_reversal_evidence',
      'payout_review', 'prefund_correction', 'recovery_receipt', 'reservation', 'send_authorization', 'send_exchange',
      'service_invoice', 'settlement_batch', 'statement', 'statement_break', 'statement_comparison', 'statement_line'] LOOP
    EXECUTE format('ALTER TABLE vr.%I ALTER COLUMN tenant_id SET (n_distinct = 1)', t);
    EXECUTE format('ANALYZE vr.%I', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------
-- What a payout may still take from the book's window
-- ---------------------------------------------------------------------------------------------

-- The payouts of a book that count toward its velocity limits, added up by the minute and by the hour in which they were
-- accepted. Written by the triggers below, under the lock of the book.
CREATE TABLE vr.payout_total (
  tenant_id uuid NOT NULL,
  book_id   uuid NOT NULL,
  seconds   integer NOT NULL CHECK (seconds IN (60, 3600)),
  starts_at timestamptz NOT NULL,
  amount    numeric NOT NULL CHECK (amount >= 0 AND amount = trunc(amount)),
  payouts   integer NOT NULL CHECK (payouts >= 0),
  PRIMARY KEY (book_id, seconds, starts_at),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id)
);
COMMENT ON TABLE vr.payout_total IS
  'Payouts that count toward the velocity limits of a book: those that no one had to review and no one cancelled.';

-- The start of the minute or the hour that holds a moment. In UTC: the time zone of a session may be half an hour off.
CREATE FUNCTION vr.total_starts_at(p_seconds integer, p_at timestamptz) RETURNS timestamptz
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$ SELECT date_bin(make_interval(secs => p_seconds), p_at, 'epoch') $$;

CREATE FUNCTION vr.count_payout(o vr.payment_order, p_counts boolean) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_seconds integer; v_starts_at timestamptz;
BEGIN
  FOREACH v_seconds IN ARRAY ARRAY[60, 3600] LOOP
    v_starts_at := vr.total_starts_at(v_seconds, o.created_at);
    IF p_counts THEN
      INSERT INTO vr.payout_total AS t (tenant_id, book_id, seconds, starts_at, amount, payouts)
      VALUES (o.tenant_id, o.book_id, v_seconds, v_starts_at, o.amount, 1)
          ON CONFLICT (book_id, seconds, starts_at)
          DO UPDATE SET amount = t.amount + EXCLUDED.amount, payouts = t.payouts + 1;
    ELSE
      UPDATE vr.payout_total t SET amount = t.amount - o.amount, payouts = t.payouts - 1
       WHERE t.book_id = o.book_id AND t.seconds = v_seconds AND t.starts_at = v_starts_at;
    END IF;
  END LOOP;
END $$;

-- A payout counts from the moment it is accepted until it is cancelled, unless a checker has to approve it.
CREATE FUNCTION vr.follow_payout() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM vr.count_payout(NEW, true);
  ELSIF NOT EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.order_id = NEW.order_id) THEN
    PERFORM vr.count_payout(NEW, false);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION vr.follow_payout_review() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM vr.count_payout(o, false) FROM vr.payment_order o WHERE o.order_id = NEW.order_id AND o.state <> 'CANCELLED';
  RETURN NULL;
END $$;

CREATE TRIGGER payout_accepted AFTER INSERT ON vr.payment_order FOR EACH ROW
  WHEN (NEW.direction = 'PAYOUT' AND NEW.state <> 'CANCELLED') EXECUTE FUNCTION vr.follow_payout();
CREATE TRIGGER payout_cancelled AFTER UPDATE OF state ON vr.payment_order FOR EACH ROW
  WHEN (NEW.direction = 'PAYOUT' AND NEW.state = 'CANCELLED' AND OLD.state <> 'CANCELLED') EXECUTE FUNCTION vr.follow_payout();
CREATE TRIGGER payout_reviewed AFTER INSERT ON vr.payout_review FOR EACH ROW EXECUTE FUNCTION vr.follow_payout_review();

-- The payouts of before. The owner is bound by row security like everybody, so it is lifted for this one statement; no one
-- else sees that, because the table stays locked until the migration is committed.
ALTER TABLE vr.payment_order NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.payout_review NO FORCE ROW LEVEL SECURITY;
INSERT INTO vr.payout_total (tenant_id, book_id, seconds, starts_at, amount, payouts)
SELECT o.tenant_id, o.book_id, s.seconds, vr.total_starts_at(s.seconds, o.created_at), sum(o.amount), count(*)
  FROM vr.payment_order o, (VALUES (60), (3600)) AS s (seconds)
 WHERE o.direction = 'PAYOUT' AND o.state <> 'CANCELLED'
   AND NOT EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.order_id = o.order_id)
 GROUP BY 1, 2, 3, 4;
ALTER TABLE vr.payment_order FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.payout_review FORCE ROW LEVEL SECURITY;

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.payout_total FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('amount', 'payouts');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.payout_total FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.payout_total ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.payout_total FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.payout_total AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));
REVOKE ALL ON vr.payout_total FROM PUBLIC;

-- The window is what came after p_since: the rest of its minute payout by payout, then whole minutes, then whole hours.
CREATE OR REPLACE FUNCTION vr.payout_velocity_used(p_book uuid, p_since timestamptz,
                                                   OUT used_amount numeric, OUT used_count integer)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(sum(x.amount), 0), coalesce(sum(x.payouts), 0)::integer
    FROM (SELECT vr.total_starts_at(60, p_since) + interval '1 minute' AS minute,
                 vr.total_starts_at(3600, p_since) + interval '1 hour' AS hour) w,
         LATERAL (
           SELECT o.amount, 1 AS payouts FROM vr.payment_order o
            WHERE o.book_id = p_book AND o.direction = 'PAYOUT' AND o.created_at > p_since AND o.created_at < w.minute
              AND o.state <> 'CANCELLED'
              AND NOT EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.order_id = o.order_id OFFSET 0)
           UNION ALL
           SELECT t.amount, t.payouts FROM vr.payout_total t
            WHERE t.book_id = p_book AND t.seconds = 60 AND t.starts_at >= w.minute AND t.starts_at < w.hour
           UNION ALL
           SELECT t.amount, t.payouts FROM vr.payout_total t
            WHERE t.book_id = p_book AND t.seconds = 3600 AND t.starts_at >= w.hour) x
$$;

-- ---------------------------------------------------------------------------------------------
-- Payments to one destination
-- ---------------------------------------------------------------------------------------------

-- An instruction names the destination of its payment and is written right after it, in the same transaction.
CREATE INDEX execution_instruction_destination ON vr.execution_instruction (tenant_id, beneficiary_digest, created_at);
-- Payments that did not go through or whose result is open: the state of the order follows that of its instruction.
CREATE INDEX execution_instruction_not_executed ON vr.execution_instruction (tenant_id, beneficiary_digest)
  WHERE state NOT IN ('PREPARED', 'EXECUTED');
CREATE INDEX payment_order_refund ON vr.payment_order (tenant_id, refund_of_collection_id)
  WHERE refund_of_collection_id IS NOT NULL;
CREATE INDEX payment_order_refund_open ON vr.payment_order (tenant_id, asset_id)
  WHERE direction = 'REFUND' AND state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN');
-- Under row security it never got further than the asset: PostgreSQL compares amounts only after the policy.
DROP INDEX vr.payment_order_alike;

CREATE OR REPLACE FUNCTION vr.beneficiary_velocity_used(p_book uuid, p_ben vr.beneficiary_version, p_since timestamptz,
                                                        OUT used_amount numeric, OUT used_count integer)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(sum(o.amount), 0), count(*)::integer
    FROM vr.execution_instruction i,
         LATERAL (SELECT * FROM vr.payment_order x WHERE x.order_id = i.order_id OFFSET 0) o,
         LATERAL (SELECT * FROM vr.beneficiary_version x WHERE x.beneficiary_version_id = o.beneficiary_version_id OFFSET 0) b
   WHERE i.tenant_id = p_ben.tenant_id AND i.beneficiary_digest = p_ben.destination_digest
     -- The minute is for a clock that is set back between the two rows. The payment itself says when it was accepted.
     AND i.created_at > p_since - interval '1 minute'
     AND o.book_id = p_book AND o.direction = 'PAYOUT' AND o.created_at > p_since
     AND o.state <> 'CANCELLED'
     AND b.method = p_ben.method
     AND NOT EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.order_id = o.order_id OFFSET 0)
$$;

CREATE OR REPLACE FUNCTION vr.perhaps_paid_already(p_tenant uuid, p_asset text, p_amount numeric, p_beneficiary vr.beneficiary_version)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH alike AS MATERIALIZED (
    SELECT o.order_id
      FROM vr.execution_instruction i,
           LATERAL (SELECT * FROM vr.payment_order x WHERE x.order_id = i.order_id OFFSET 0) o,
           LATERAL (SELECT * FROM vr.beneficiary_version x WHERE x.beneficiary_version_id = o.beneficiary_version_id OFFSET 0) b
     WHERE i.tenant_id = p_tenant AND i.beneficiary_digest = p_beneficiary.destination_digest
       AND i.state NOT IN ('PREPARED', 'EXECUTED')
       AND o.asset_id = p_asset AND o.amount = p_amount AND o.direction = 'PAYOUT' AND b.method = p_beneficiary.method)
  SELECT EXISTS (SELECT 1 FROM vr.payment_order o
                  WHERE o.tenant_id = p_tenant AND o.asset_id = p_asset AND o.amount = p_amount AND o.direction = 'REFUND'
                    AND o.state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN'))
      OR EXISTS (SELECT 1 FROM vr.recovery_receipt r JOIN vr.book b ON b.book_id = r.book_id
                  WHERE r.tenant_id = p_tenant AND b.asset_id = p_asset AND r.amount = p_amount AND r.kind = 'DISPATCH'
                    AND r.outcome = 'MISSING_IDENTITY' AND vr.receipt_order_held(r) IS NULL)
      OR EXISTS (SELECT 1 FROM alike a WHERE NOT vr.permits_another(p_tenant, a.order_id))
$$;

-- ---------------------------------------------------------------------------------------------
-- Attempts at one debt, and the movements of one payment
-- ---------------------------------------------------------------------------------------------

CREATE INDEX payment_order_reissue ON vr.payment_order (tenant_id, reissue_of_order_id) WHERE reissue_of_order_id IS NOT NULL;
-- Under row security it never got further than the merchant: PostgreSQL evaluates COALESCE only after the policy.
DROP INDEX vr.payment_order_debt;

-- Every attempt at the debt of a payment, that payment included: the first one, and those that name it.
CREATE OR REPLACE FUNCTION vr.payment_attempts(p_tenant uuid, p_order uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH debt AS MATERIALIZED (
    SELECT coalesce(o.reissue_of_order_id, o.order_id) AS first_id FROM vr.payment_order o
     WHERE o.tenant_id = p_tenant AND o.order_id = p_order)
  SELECT x.order_id
    FROM (SELECT f.order_id, f.created_at FROM vr.payment_order f
           WHERE f.tenant_id = p_tenant AND f.order_id = (SELECT d.first_id FROM debt d)
          UNION ALL
          SELECT r.order_id, r.created_at FROM vr.payment_order r
           WHERE r.tenant_id = p_tenant AND r.reissue_of_order_id = (SELECT d.first_id FROM debt d)) x
   ORDER BY x.created_at, x.order_id
$$;

CREATE OR REPLACE FUNCTION vr.payment_movements(i vr.execution_instruction, p_account uuid, p_complete uuid[], p_until timestamptz)
RETURNS TABLE (movement_ref text, observation_id uuid, event_type text, disputed boolean, amount numeric, returned numeric,
               statement text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH heard AS MATERIALIZED (  -- the debits that the processor's callbacks and exports name for this payment
    SELECT DISTINCT CASE o.assertion WHEN 'EXECUTION_REVERSAL' THEN o.related_movement_ref ELSE o.movement_ref END AS movement_ref
      FROM vr.observation o
     WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id = i.provider_execution_id
       AND o.perimeter_id = p_account AND o.authenticity = 'VERIFIED'),
  taken AS MATERIALIZED (
    SELECT m.movement_ref, m.journal_id FROM vr.movement_in_force m
     WHERE m.perimeter_id = p_account AND m.instruction_id = i.instruction_id
    UNION ALL
    SELECT m.movement_ref, m.journal_id
      FROM heard h, LATERAL (SELECT * FROM vr.movement_in_force x
                              WHERE x.perimeter_id = p_account AND x.movement_ref = h.movement_ref OFFSET 0) m
     WHERE m.instruction_id IS NULL AND m.classification = 'EXCEPTION'),
  returned AS MATERIALIZED (
    SELECT b.debit_journal_id AS journal_id, b.movement_ref, b.amount
      FROM taken t JOIN vr.payment_reversal b ON b.debit_journal_id = t.journal_id AND b.state = 'POSTED')
  SELECT m.movement_ref, m.first_observation_id, r.event_type, m.classification = 'EXCEPTION', r.amount,
         (SELECT coalesce(sum(b.amount), 0) FROM returned b WHERE b.journal_id = m.journal_id),
         CASE WHEN l.same THEN 'SHOWN' WHEN NOT l.same THEN 'DIFFERENT' WHEN r.received_at < p_until THEN 'MISSING'
              ELSE 'AWAITED' END
    -- One lookup for each movement of the payment, whatever else the account has seen.
    FROM (SELECT t.movement_ref FROM taken t UNION SELECT b.movement_ref FROM returned b) x,
         LATERAL (SELECT * FROM vr.movement_in_force y
                   WHERE y.perimeter_id = p_account AND y.movement_ref = x.movement_ref OFFSET 0) m,
         LATERAL (SELECT * FROM vr.recorded_movement y
                   WHERE y.perimeter_id = p_account AND y.movement_ref = x.movement_ref OFFSET 0) r,
         LATERAL (SELECT bool_and((y.event_type, y.direction, y.amount) = (r.event_type, r.direction, r.amount)
                                  AND coalesce(y.related_ref = r.related_ref, true)) AS same
                    FROM vr.statement_line y
                   WHERE y.movement_ref = x.movement_ref AND y.statement_id = ANY (p_complete)) l
$$;

-- Debits that the processor shows without a payment.
CREATE INDEX statement_line_unnamed ON vr.statement_line (statement_id) WHERE event_type = 'EXECUTED' AND related_ref IS NULL;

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
                AND NOT vr.movement_recorded_as(p_account, e.movement_ref, e.assertion, e.amount)))),
  named AS MATERIALIZED (  -- lines that name the payment or one of its debits, and lines of the debits reported for it
    SELECT l FROM vr.statement_line l
     WHERE l.event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL') AND l.related_ref = ANY (p_refs || i.provider_execution_id::text)
    UNION ALL
    SELECT l FROM vr.statement_line l
     WHERE l.event_type IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL') AND l.movement_ref = ANY (ARRAY(SELECT h.debit FROM heard h))
       AND NOT EXISTS (
             SELECT 1 FROM vr.recorded_movement r
              WHERE r.perimeter_id = p_account AND r.movement_ref = l.movement_ref
                AND (r.related_ref = l.related_ref
                     OR r.movement_ref <> ALL (ARRAY(SELECT h.debit FROM heard h WHERE h.verified))) OFFSET 0))
  SELECT h.debit, false FROM heard h WHERE NOT coalesce(h.received_at < p_last_from, false)
  UNION ALL
  SELECT (n.l).movement_ref, (n.l).statement_id = ANY (p_complete)
    FROM named n
   WHERE (n.l).movement_ref <> ALL (p_refs) AND NOT vr.return_waits(p_account, n.l)
     AND EXISTS (SELECT 1 FROM vr.statement_in_force s
                  WHERE s.statement_id = (n.l).statement_id AND s.perimeter_id = p_account OFFSET 0)
  UNION ALL
  SELECT l.movement_ref, false
    FROM vr.statement_in_force s,
         LATERAL (SELECT * FROM vr.statement_line x
                   WHERE x.statement_id = s.statement_id AND x.event_type = 'EXECUTED' AND x.related_ref IS NULL OFFSET 0) l
   WHERE p_unpaid AND s.perimeter_id = p_account
     AND (s.period_to > i.dispatch_committed_at - interval '1 hour'
          OR EXISTS (SELECT 1 FROM vr.recovery_receipt r
                      WHERE r.tenant_id = i.tenant_id AND r.instruction_id = i.instruction_id
                        AND r.outcome IN ('RECONSTRUCTED', 'MISSING_IDENTITY')))
     AND s.period_from <= coalesce((SELECT min(c.period_from) FROM vr.statement c
                                     WHERE c.statement_id = ANY (p_complete)
                                       AND c.period_from > greatest(i.terminal_at, vr.payment_restored_at(i))), 'infinity')
     AND l.direction = 'DEBIT' AND l.amount BETWEEN i.amount AND i.amount + i.fee_cap
     AND NOT EXISTS (SELECT 1 FROM vr.external_movement m WHERE m.perimeter_id = p_account AND m.movement_ref = l.movement_ref OFFSET 0)
$$;

-- ---------------------------------------------------------------------------------------------
-- What is open now
-- ---------------------------------------------------------------------------------------------

-- A pause, and what two people see before they lift a stop.
CREATE INDEX execution_instruction_open ON vr.execution_instruction (tenant_id, book_id)
  WHERE state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN');
CREATE INDEX reservation_held ON vr.reservation (tenant_id, book_id) WHERE principal_state = 'HELD';
CREATE INDEX login_binding_api ON vr.login_binding (tenant_id) WHERE purpose = 'api';
CREATE INDEX discharge_obligation ON vr.discharge (obligation_id);

-- ---------------------------------------------------------------------------------------------
-- Notifications that are due
-- ---------------------------------------------------------------------------------------------

DROP INDEX vr.notification_delivery_due;
CREATE INDEX notification_delivery_due ON vr.notification_delivery (channel_id, next_attempt_at) WHERE state = 'PENDING';
-- A channel too may be much bigger than the others, and this index holds its deliveries in the order that a claim takes them.
ALTER TABLE vr.notification_delivery ALTER COLUMN channel_id SET (n_distinct = 1);
ANALYZE vr.notification_delivery;

CREATE OR REPLACE FUNCTION vr_api.claim_notifications(p_limit integer DEFAULT 10, p_lease_seconds integer DEFAULT 60)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  t vr.tenant; d vr.notification_delivery; ch vr.notification_channel; o vr.outbox;
  v_token uuid; v_until timestamptz; v_out jsonb := '[]'::jsonb;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a claim takes 1-100 deliveries';
  END IF;
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a lease lasts 1-3600 seconds';
  END IF;
  PERFORM vr.lock_epoch();
  SELECT * INTO STRICT t FROM vr.tenant WHERE tenant_id = c.tenant_id;
  IF vr.awaits_recovery_resume(t) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'the tenant has not resumed since a recovery: its notifications wait until two people approve the resume';
  END IF;
  FOR d IN
    -- What has been due the longest in each channel, and of that what has been due the longest of all. Until this claim ends
    -- others skip what it looked at, so one of them may find less than there is; the next one finds it.
    SELECT x.* FROM vr.notification_channel k,
           LATERAL (SELECT y.* FROM vr.notification_delivery y
                     WHERE y.channel_id = k.channel_id AND y.state = 'PENDING' AND y.next_attempt_at <= now()
                       AND (y.lease_until IS NULL OR y.lease_until <= now())
                     ORDER BY y.next_attempt_at
                     LIMIT p_limit
                       FOR UPDATE SKIP LOCKED) x
     WHERE k.tenant_id = c.tenant_id AND k.state = 'ACTIVE'
     ORDER BY x.next_attempt_at
     LIMIT p_limit
  LOOP
    SELECT * INTO STRICT ch FROM vr.notification_channel WHERE channel_id = d.channel_id;
    IF d.attempts >= ch.max_attempts THEN
      -- The last attempt lost its lease without an outcome: the delivery gives up.
      UPDATE vr.notification_delivery SET state = 'DEAD', dead_at = now(), lease_token = NULL, lease_until = NULL
       WHERE delivery_id = d.delivery_id;
      CONTINUE;
    END IF;
    v_token := gen_random_uuid();
    v_until := now() + make_interval(secs => p_lease_seconds);
    UPDATE vr.notification_delivery SET attempts = d.attempts + 1, lease_token = v_token, lease_until = v_until
     WHERE delivery_id = d.delivery_id;
    INSERT INTO vr.notification_attempt (tenant_id, delivery_id, attempt, lease_token, claimed_by_login, claimed_at,
                                         lease_until)
    VALUES (d.tenant_id, d.delivery_id, d.attempts + 1, v_token, session_user, now(), v_until);
    SELECT * INTO STRICT o FROM vr.outbox WHERE event_id = d.event_id;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'delivery_id', d.delivery_id, 'attempt', d.attempts + 1, 'lease_token', v_token, 'lease_until', v_until,
      'channel_id', ch.channel_id, 'endpoint', ch.endpoint, 'signing_key_ids', to_jsonb(ch.signing_key_ids),
      'event_id', o.event_id, 'signed_at', floor(extract(epoch FROM now()))::bigint,
      'body', vr.notification_envelope(o)::text));
  END LOOP;
  RETURN v_out;
END $$;

-- What has not arrived is counted, so each of those deliveries is read, and with it the one event that it carries.
CREATE OR REPLACE FUNCTION vr.channel_backlog(p_tenant uuid, p_channel uuid, p_at timestamptz, p_delivery_seconds integer)
RETURNS TABLE (channel_id uuid, name text, level text, waiting integer, waiting_since timestamptz, given_up integer)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ch.channel_id, ch.name,
         CASE WHEN d.waiting_since + make_interval(secs => p_delivery_seconds) <= p_at THEN 'BEHIND'
              WHEN d.given_up > 0 AND NOT EXISTS (SELECT 1 FROM vr.notification_delivery x
                                                   WHERE x.channel_id = ch.channel_id AND x.state = 'DELIVERED'
                                                     AND x.delivered_at > d.given_up_at) THEN 'BEHIND'
              ELSE 'CURRENT' END,
         d.waiting, d.waiting_since, d.given_up
    FROM vr.notification_channel ch,
         LATERAL (SELECT count(*) FILTER (WHERE x.state = 'PENDING')::integer AS waiting,
                         min(x.created_at) FILTER (WHERE x.state = 'PENDING') AS waiting_since,
                         count(*) FILTER (WHERE x.state = 'DEAD')::integer AS given_up, max(x.dead_at) AS given_up_at
                    FROM vr.notification_delivery x,
                         LATERAL (SELECT y.event_type FROM vr.outbox y WHERE y.event_id = x.event_id OFFSET 0) o
                   WHERE x.channel_id = ch.channel_id AND x.state <> 'DELIVERED'
                     AND o.event_type <> 'notification_channel.backlog_changed') d
   WHERE ch.tenant_id = p_tenant AND ch.state = 'ACTIVE' AND (p_channel IS NULL OR ch.channel_id = p_channel)
$$;

REVOKE EXECUTE ON FUNCTION
  vr.total_starts_at(integer, timestamptz),
  vr.count_payout(vr.payment_order, boolean),
  vr.follow_payout(),
  vr.follow_payout_review() FROM PUBLIC;
