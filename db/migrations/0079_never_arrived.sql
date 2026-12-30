-- 0079 — A payment that never arrived
--
-- Source: the policy for unknown results: "Seal old authority and record evidence"; the financial specification: "terminal no-execution proof
-- releases principal"; RB02: "Query same identity; retrieve full statement window and verify record coverage" and "If the original may still
-- execute, preserve the hold and escalate to provider".
--
-- A payment counts as sent once the kernel has committed it, because from then on it may leave. It may also stay. Until now only the word of the
-- processor ended such a payment: that it was paid, or that it never will be. Of a payment that the processor never got it says neither. So the
-- money of these stayed held for good:
--
--   * one that was committed, and before it left the books were restored or got another epoch. It is never handed out again;
--   * one that the processor did not take, and nobody sent it again in time;
--   * one whose request was lost on its way together with the answer.
--
-- No time ends them, and nobody decides it. What ends such a payment now is four things together, and all of them are on record:
--
--   1. Nobody sends it any more. The gateway closes the keys of the payment in its own notes and says so (close_sends). From then on the kernel
--      hands the payment out to nobody, whatever key is named and whatever changes. It does that only with a payment that it would not hand out
--      anyway: its epoch is over, its integration was replaced, or the time is over in which the processor takes the same request once.
--   2. Nothing of it is on its way. The gateway knows that of a request that never left, and of one that the processor said it does not take.
--      Of a request without an answer nobody knows it. There the credentials with which it left have to be revoked first, and provisioning puts
--      that on record (prov_record_revocation). The queue says so (REVOKE), once the processor was asked and does not know the payment.
--   3. The processor does not know it. It was asked after that (record_not_found), and its lookup is known to find everything that it has
--      received (LOOKUP_IS_CONSISTENT, 0048).
--   4. Its account shows nothing of it. The statements are complete from an hour before the payment was made to an hour after 2. No line and no
--      message speaks of it, and there is no debit of such an amount that nobody can explain.
--
-- Then recognize_not_received gives back the money and what was held for the fee, in one step: nothing was taken for a payment that never arrived,
-- and the same statements are the last word on that. If something is heard of it later, it contradicts the books as after any other end.
--
-- Whoever asks the processor is told for which payments its "not found" counts (open_questions: not_found_through), and the gateway which payments
-- it has to close (dispatch_work: CLOSE).
--
-- Not here: a payment that the processor has acknowledged once. If it says later that it does not know it, one of the two answers is wrong, and a
-- person has to ask. A processor whose lookup is not known to be consistent, or that says in a letter that it never got a payment: the money stays
-- held. A payment that names no integration, from before 0048. And a request to a player holds no money: people close it (0074).

-- ---------------------------------------------------------------------------------------------
-- What is on record
-- ---------------------------------------------------------------------------------------------

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES ('order.sends_closed', 'payment_order', 1);

ALTER TABLE vr.execution_instruction
  ADD COLUMN sends_closed_at  timestamptz,
  ADD COLUMN may_arrive       boolean,
  ADD COLUMN handed_out_until timestamptz,
  ADD CONSTRAINT execution_instruction_sends_closed CHECK (
    num_nonnulls(sends_closed_at, may_arrive, handed_out_until) IN (0, 3) AND handed_out_until <= sends_closed_at
    AND (sends_closed_at IS NULL OR state NOT IN ('PREPARED', 'CANCELLED_BEFORE_DISPATCH', 'DISPATCH_COMMITTED')));
COMMENT ON COLUMN vr.execution_instruction.sends_closed_at IS
  'Since when the payment is never handed out again: the gateway has closed the keys under which it was.';
COMMENT ON COLUMN vr.execution_instruction.may_arrive IS
  'Whether a request of the payment had left then and may still arrive. False if none left, or the processor answered each that it does not take it.';
COMMENT ON COLUMN vr.execution_instruction.handed_out_until IS 'After this time nothing of the payment was handed out.';
DROP TRIGGER guard ON vr.execution_instruction;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.execution_instruction FOR EACH ROW EXECUTE FUNCTION
  vr.guard_update('instruction:state', 'once:dispatch_committed_at', 'once:dispatch_journal_id', 'terminal_at', 'updated_at',
                  'once:sends_closed_at', 'once:may_arrive', 'once:handed_out_until');
-- What a gateway may still have to do with a payment that was committed, by its epoch. Those that are closed may wait for months. The index of all
-- that was sent and has no end (0068) holds them as well, and all of the older epochs in between. Where a search could use both of them, chance
-- would decide which one it is (0054). So these are looked for by conditions from which the condition of the other one does not follow.
CREATE INDEX execution_instruction_unclosed
  ON vr.execution_instruction (tenant_id, book_id, state, authorization_epoch, dispatch_committed_at, instruction_id)
  WHERE dispatch_committed_at IS NOT NULL AND terminal_at IS NULL AND sends_closed_at IS NULL;

CREATE TABLE vr.revocation (
  revocation_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL,
  perimeter_id      uuid NOT NULL,
  handed_out_before timestamptz NOT NULL,
  evidence_ref      text NOT NULL CHECK (length(evidence_ref) BETWEEN 3 AND 300),
  recorded_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by       name NOT NULL DEFAULT session_user,
  CHECK (handed_out_before <= recorded_at),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id)
);
COMMENT ON TABLE vr.revocation IS
  'Nothing that the gateway was handed out before a time for this account can reach the processor any more: every process that had it has ended, and '
  'the credentials that it could use are revoked.';
CREATE INDEX revocation_until ON vr.revocation (perimeter_id, handed_out_before);

CREATE TABLE vr.not_found (
  answer_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES vr.tenant,
  instruction_id uuid NOT NULL REFERENCES vr.execution_instruction,
  may_arrive     boolean NOT NULL,
  asked_after    timestamptz NOT NULL,
  raw_hash       text NOT NULL CHECK (raw_hash ~ '^[0-9a-f]{64}$'),
  recorded_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by    name NOT NULL DEFAULT session_user,
  UNIQUE (instruction_id, may_arrive),
  CHECK (asked_after <= recorded_at)
);
COMMENT ON TABLE vr.not_found IS 'The processor was asked about a payment that nobody sends any more, and did not know it.';
COMMENT ON COLUMN vr.not_found.may_arrive IS
  'Whether a request could still arrive when it was asked. Then the answer only says what is missing: the credentials have to be revoked. The other '
  'one holds for good.';
COMMENT ON COLUMN vr.not_found.asked_after IS 'The processor was asked after this time, by the clock of the database.';

-- As in 0078.
ALTER TABLE vr.revocation ALTER COLUMN tenant_id SET (n_distinct = 1);
ALTER TABLE vr.not_found ALTER COLUMN tenant_id SET (n_distinct = 1);
SELECT pg_restore_attribute_stats('schemaname', 'vr'::text, 'relname', t, 'attname', 'tenant_id'::text, 'inherited', false,
                                  'null_frac', 0::real, 'avg_width', 16, 'n_distinct', 1::real)
  FROM unnest(ARRAY['revocation', 'not_found']) AS t;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.revocation FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.not_found FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.revocation FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.not_found FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.revocation ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.not_found ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.revocation FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()) OR (SELECT vr.rls_is_provisioner()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()) OR (SELECT vr.rls_is_provisioner()));
CREATE POLICY tenant_scope ON vr.not_found FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.revocation AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));
CREATE POLICY api_read_scope ON vr.not_found AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));

-- ---------------------------------------------------------------------------------------------
-- 1. Nobody sends it any more
-- ---------------------------------------------------------------------------------------------

-- Whether the kernel would never hand a payment out again that was handed out for the first time at p_first, by what is in force now (v). Within its
-- epoch and through its integration that is only one in doubt: one that nobody has reported may still leave.
CREATE FUNCTION vr.goes_out_no_more(i vr.execution_instruction, v vr.integration_version, p_epoch bigint, p_first timestamptz, p_at timestamptz)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN i.authorization_epoch <> p_epoch OR (i.integration IS NOT NULL AND i.integration IS DISTINCT FROM v.integration)
    THEN i.state IN ('DISPATCH_COMMITTED', 'UNKNOWN')
    ELSE i.state = 'UNKNOWN' AND (v.guarantees->>'SAME_REQUEST_ONCE' IS DISTINCT FROM 'YES'
                                  OR coalesce(p_at >= p_first + make_interval(secs => v.resend_seconds), true)) END
$$;

-- Until when a payment may have been committed that was written for another integration than v, the one in force: an hour after v was put in force
-- in its place. The hour is for a command that ran at that moment. Without one in force every payment is such a payment.
CREATE FUNCTION vr.replaced_until(v vr.integration_version) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN v.integration IS NULL THEN 'infinity' ELSE coalesce(
    (SELECT min(x.recorded_at) + interval '1 hour' FROM vr.integration_version x
      WHERE x.fund_holder_party_id = v.fund_holder_party_id AND x.asset_id = v.asset_id AND x.status = 'IN_FORCE'
        AND x.version > (SELECT max(y.version) FROM vr.integration_version y
                          WHERE y.fund_holder_party_id = v.fund_holder_party_id AND y.asset_id = v.asset_id AND y.status = 'IN_FORCE'
                            AND y.integration <> v.integration)), '-infinity') END
$$;

-- The gateway has closed the keys of a payment in its notes: nothing leaves under any of them any more. p_closed_keys are those under which nothing
-- has left, or the processor has answered that it does not take the request. p_may_arrive says that there is another one.
-- What is said once stays. A key that the kernel has handed out and the gateway does not name counts as one that has left, and so does a payment
-- of which its notes say nothing at all.
CREATE FUNCTION vr_api.close_sends(p_instruction_id uuid, p_closed_keys text[], p_may_arrive boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  i vr.execution_instruction; e vr.authority_epoch; v_at timestamptz; v_until timestamptz; v_may_arrive boolean; v_doubt boolean;
BEGIN
  IF p_may_arrive IS NULL OR p_closed_keys IS NULL OR array_position(p_closed_keys, NULL) IS NOT NULL OR cardinality(p_closed_keys) > 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a gateway says whether a request of the payment may still arrive, and names the keys that it has closed, at most 1000';
  END IF;
  PERFORM vr.lock_payment(c.tenant_id, p_instruction_id);
  SELECT * INTO STRICT i FROM vr.execution_instruction x WHERE x.instruction_id = p_instruction_id;
  IF i.state IN ('EXECUTED', 'NO_EXECUTION_PROVEN') THEN
    RETURN jsonb_build_object('instruction_id', i.instruction_id, 'state', i.state, 'ignored', true);
  END IF;
  IF i.sends_closed_at IS NOT NULL THEN
    RETURN jsonb_build_object('instruction_id', i.instruction_id, 'state', i.state, 'may_arrive', i.may_arrive, 'replayed', true);
  END IF;
  v_at := clock_timestamp();
  SELECT * INTO STRICT e FROM vr.authority_epoch;
  IF NOT vr.goes_out_no_more(i, vr.integration_in_force(i.perimeter_id), e.current_epoch,
                             (SELECT a.authorized_at FROM vr.send_authorization a WHERE a.instruction_id = i.instruction_id), v_at) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('only a payment that was committed and is never handed out again is closed, and this one is %s', i.state);
  END IF;

  v_may_arrive := p_may_arrive OR cardinality(p_closed_keys) = 0 OR EXISTS (
    SELECT 1 FROM vr.send_exchange x WHERE x.instruction_id = i.instruction_id AND NOT coalesce(x.send_key = ANY (p_closed_keys), false));
  -- An older epoch handed out nothing after it was over, but for a command that ran at that moment. The books may lack what it did hand out.
  SELECT CASE WHEN i.authorization_epoch = e.current_epoch THEN v_at ELSE least(v_at, greatest(e.changed_at, max(x.authorized_at))) END
    INTO v_until FROM vr.send_exchange x WHERE x.instruction_id = i.instruction_id;
  v_doubt := i.state <> 'UNKNOWN';
  UPDATE vr.execution_instruction SET state = 'UNKNOWN', sends_closed_at = v_at, may_arrive = v_may_arrive, handed_out_until = v_until,
         updated_at = now()
   WHERE instruction_id = i.instruction_id;
  IF v_doubt THEN
    UPDATE vr.payment_order SET state = 'UNKNOWN', updated_at = now() WHERE order_id = i.order_id;
    PERFORM vr.emit(c.tenant_id, 'order.unknown', 'payment_order', i.order_id, jsonb_build_object('order_id', i.order_id, 'state', 'UNKNOWN'));
  END IF;
  PERFORM vr.emit(c.tenant_id, 'order.sends_closed', 'payment_order', i.order_id,
                  jsonb_build_object('order_id', i.order_id, 'instruction_id', i.instruction_id, 'may_arrive', v_may_arrive));
  RETURN jsonb_build_object('instruction_id', i.instruction_id, 'state', 'UNKNOWN', 'may_arrive', v_may_arrive, 'replayed', false);
END $$;

-- As in 0048, and what the gateway has closed is not handed out, also not under a key that was given already.
CREATE OR REPLACE FUNCTION vr_api.authorize_send(p_instruction_id uuid, p_send_key text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  v_epoch bigint; v_tenant vr.tenant; v_book vr.book; v_ins vr.execution_instruction; v_authorized timestamptz;
  v_int vr.integration_version; x vr.send_exchange; v_first boolean; v_replayed boolean;
BEGIN
  IF p_send_key IS NOT NULL THEN
    PERFORM vr.check_key('send key', p_send_key);
  END IF;
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;
  SELECT a.authorized_at INTO v_authorized FROM vr.send_authorization a WHERE a.instruction_id = p_instruction_id;
  SELECT * INTO x FROM vr.send_exchange e WHERE e.instruction_id = p_instruction_id AND e.send_key = p_send_key;
  v_replayed := FOUND;
  -- Nothing has left yet: nobody asked before, or the only one who did asks for the answer again.
  v_first := v_authorized IS NULL OR (v_replayed AND x.exchange_no = 1 AND NOT EXISTS (
    SELECT 1 FROM vr.send_exchange e WHERE e.instruction_id = p_instruction_id AND e.exchange_no > 1));

  -- Once a send was reported, the payment may be in doubt and sent again. While it stands as acknowledged, it has arrived.
  IF v_ins.state <> 'DISPATCH_COMMITTED' AND (v_first OR v_ins.state <> 'UNKNOWN') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('send needs a dispatch-committed instruction, not %s', v_ins.state);
  END IF;
  IF v_ins.sends_closed_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the gateway has closed the sends of this payment: it is never handed out again';
  END IF;
  -- An answer that is given again permits a send as much as the first one did, so a stop since then holds for it.
  PERFORM vr.require_execution_open(v_tenant, v_book);
  IF v_ins.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'instruction belongs to an older authority epoch';
  END IF;
  PERFORM vr.require_own_integration(v_ins);
  -- The gateway may come here long after the commit of the dispatch, and a debit may have been heard: of this payment, also one
  -- whose execution two people took back (0042), or of another attempt.
  PERFORM vr.require_not_moved(v_ins);
  IF vr.another_attempt_open(c.tenant_id, v_ins.order_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'another attempt at the same debt may have been paid: this payment is not sent, and the proof that it was not '
                'executed ends it';
  END IF;
  v_int := vr.integration_in_force(v_ins.perimeter_id);
  IF NOT v_first THEN
    IF NOT vr.guaranteed(v_ins, 'SAME_REQUEST_ONCE') THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412',
        MESSAGE = 'this request was handed out before, and the processor is not known to take the same request once: ask for '
                  'its status instead of sending it again';
    END IF;
    IF clock_timestamp() >= v_authorized + make_interval(secs => v_int.resend_seconds) THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412',
        MESSAGE = format('the processor takes the same request once only for %s seconds after it was first sent: ask for its '
                         'status instead of sending it again', v_int.resend_seconds);
    END IF;
  END IF;

  IF NOT v_replayed THEN
    IF v_authorized IS NULL THEN
      INSERT INTO vr.send_authorization (instruction_id, tenant_id, authorization_epoch, tenant_control_version)
      VALUES (p_instruction_id, c.tenant_id, v_epoch, v_tenant.control_version);
    END IF;
    -- A send that was authorised before 0048 has no row here, and it was the first one.
    INSERT INTO vr.send_exchange (instruction_id, exchange_no, tenant_id, send_key, integration_version_id)
    SELECT p_instruction_id, coalesce(max(e.exchange_no), CASE WHEN v_authorized IS NULL THEN 0 ELSE 1 END) + 1, c.tenant_id,
           p_send_key, v_int.integration_version_id
      FROM vr.send_exchange e WHERE e.instruction_id = p_instruction_id
    RETURNING * INTO x;
    PERFORM vr.emit(c.tenant_id, 'order.send_authorized', 'payment_order', v_ins.order_id,
                    jsonb_build_object('order_id', v_ins.order_id, 'instruction_id', p_instruction_id,
                                       'exchange', x.exchange_no));
  END IF;
  RETURN jsonb_build_object('instruction_id', p_instruction_id, 'authorized', true,
                            'provider_execution_id', v_ins.provider_execution_id, 'payload', v_ins.payload,
                            'exchange', x.exchange_no, 'authorized_at', x.authorized_at, 'replayed', v_replayed);
END $$;

-- As in 0068, with the payments that a gateway has to close. One that is closed is not asked for again.
CREATE OR REPLACE FUNCTION vr.dispatch_work_of_book(t vr.tenant, b vr.book, p_at timestamptz, p_left_until timestamptz, p_leave uuid[],
                                         p_from timestamptz, p_id uuid, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_closed text[] := vr.closed_by(t, b, p_at);
  v_open boolean := v_closed = '{}';
  v vr.integration_version := vr.integration_in_force(b.perimeter_id);
  v_epoch bigint := (SELECT e.current_epoch FROM vr.authority_epoch e);
  -- The last restore whose receipts are not complete: the lost database may have sent every payment of before (0008).
  v_lost bigint := (SELECT max(r.recovery_epoch) FROM vr.recovery r WHERE r.completed_at IS NULL);
  -- When the last complete statement began. What was reported of a debit since then stops the payment (0046).
  v_shown timestamptz := (vr.statements_complete(b.perimeter_id)).last_from;
  -- Until when a payment may have been committed that was written for another integration, or whose time for the same request is over.
  v_replaced timestamptz := vr.replaced_until(v);
  v_over timestamptz := CASE WHEN v.guarantees->>'SAME_REQUEST_ONCE' = 'YES' THEN p_at - make_interval(secs => v.resend_seconds) ELSE p_at END;
  -- Not written into the search, because then it could go through the index of everything that was sent (0068).
  v_doubt CONSTANT text := 'UNKNOWN';
  v_payments jsonb; v_more jsonb;
BEGIN
  -- Each part takes the payments in its order from an index and ends after so many. What is easy to know is asked of them first: there may
  -- be many that a command would refuse, and whether the money of one has moved takes a hundred times as long.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'instruction_id', y.instruction_id, 'provider_execution_id', y.provider_execution_id, 'next_action', y.next_action,
                    'until', vr.utc_text(y.until)) ORDER BY y.next_action, y.place) FILTER (WHERE y.place <= p_limit), '[]'),
         coalesce(jsonb_agg(DISTINCT y.next_action) FILTER (WHERE y.place > p_limit), '[]')
    INTO v_payments, v_more
    FROM (SELECT x.*, row_number() OVER (PARTITION BY x.next_action ORDER BY x.due, x.instruction_id) AS place
            FROM (
      (SELECT 'RELEASE_HOLD' AS next_action, i.instruction_id, i.provider_execution_id, h.expires_at AS due, NULL::timestamptz AS until
         FROM (SELECT r.order_id, r.expires_at, r.reservation_id FROM vr.reservation r
                WHERE r.tenant_id = b.tenant_id AND r.book_id = b.book_id AND r.principal_state = 'HELD' AND r.expires_at <= p_at
                ORDER BY r.expires_at, r.reservation_id OFFSET 0) h
         CROSS JOIN LATERAL (SELECT x.* FROM vr.execution_instruction x
                              WHERE x.order_id = h.order_id AND x.instruction_id <> ALL (p_leave)
                                AND coalesce(x.authorization_epoch >= v_lost, true) OFFSET 0) i
        ORDER BY h.expires_at, h.reservation_id LIMIT p_limit + 1)
      UNION ALL
      -- The step that the queue and the status of the payment give it (0055). A payment from before 0048 names no integration.
      (SELECT 'SEND', (h.i).instruction_id, (h.i).provider_execution_id, h.expires_at, h.expires_at
         FROM (SELECT r, x.i, r.expires_at, r.reservation_id FROM vr.reservation r
               CROSS JOIN LATERAL (SELECT i FROM vr.execution_instruction i
                                    WHERE i.order_id = r.order_id AND i.instruction_id <> ALL (p_leave) AND i.authorization_epoch = v_epoch
                                      AND coalesce(i.integration = v.integration, true) OFFSET 0) x
                WHERE v_open AND r.tenant_id = b.tenant_id AND r.book_id = b.book_id AND r.principal_state = 'HELD' AND r.expires_at > p_at
                  AND NOT EXISTS (SELECT 1 FROM vr.payout_review w WHERE w.order_id = r.order_id AND w.approved_at IS NULL OFFSET 0)
                ORDER BY r.expires_at, r.reservation_id OFFSET 0) h
         CROSS JOIN LATERAL (SELECT o FROM vr.payment_order o WHERE o.order_id = (h.r).order_id OFFSET 0) o
        WHERE vr.next_step(o.o, h.i, h.r, b, v.integration, p_at) = 'AWAIT_DISPATCH'
        ORDER BY h.expires_at, h.reservation_id LIMIT p_limit + 1)
      UNION ALL
      -- Committed by a gateway that died before the request was handed out to it: nothing has left.
      (SELECT 'SEND', c.instruction_id, (c.i).provider_execution_id, c.dispatch_committed_at, NULL
         FROM (SELECT i, i.dispatch_committed_at, i.instruction_id FROM vr.execution_instruction i
                WHERE v_open AND i.tenant_id = b.tenant_id AND i.book_id = b.book_id AND i.state = 'DISPATCH_COMMITTED'
                  AND i.dispatch_committed_at <= p_left_until AND i.instruction_id <> ALL (p_leave)
                  AND i.authorization_epoch = v_epoch AND coalesce(i.integration = v.integration, true)
                  AND NOT EXISTS (SELECT 1 FROM vr.send_authorization a WHERE a.instruction_id = i.instruction_id OFFSET 0)
                ORDER BY i.dispatch_committed_at, i.instruction_id OFFSET 0) c
        WHERE NOT vr.payment_moved(c.i) AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- One that is closed is not reported first.
      (SELECT 'REPORT', c.instruction_id, c.provider_execution_id, c.dispatch_committed_at, NULL
         FROM (SELECT i.instruction_id, i.provider_execution_id, i.dispatch_committed_at FROM vr.execution_instruction i
                WHERE i.tenant_id = b.tenant_id AND i.book_id = b.book_id AND i.state = 'DISPATCH_COMMITTED'
                  AND i.dispatch_committed_at <= p_left_until AND i.instruction_id <> ALL (p_leave)
                  AND i.authorization_epoch = v_epoch AND (i.integration IS NULL OR i.integration = v.integration)
                ORDER BY i.dispatch_committed_at, i.instruction_id OFFSET 0) c
         CROSS JOIN LATERAL (SELECT 1 FROM vr.send_authorization a WHERE a.instruction_id = c.instruction_id OFFSET 0) a
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      (SELECT 'SEND_AGAIN', c.instruction_id, (c.i).provider_execution_id, c.dispatch_committed_at, c.until
         FROM (SELECT i, i.dispatch_committed_at, i.instruction_id, a.until
                 FROM vr.execution_instruction i
                CROSS JOIN LATERAL (SELECT x.authorized_at + make_interval(secs => v.resend_seconds) AS until
                                      FROM vr.send_authorization x WHERE x.instruction_id = i.instruction_id OFFSET 0) a
                WHERE v_open AND v.guarantees->>'SAME_REQUEST_ONCE' = 'YES' AND p_at < a.until
                  AND i.tenant_id = b.tenant_id AND i.book_id = b.book_id AND i.state = v_doubt AND i.instruction_id <> ALL (p_leave)
                  AND i.dispatch_committed_at IS NOT NULL AND i.terminal_at IS NULL AND i.sends_closed_at IS NULL
                  AND (i.dispatch_committed_at, i.instruction_id) > (p_from, p_id)
                  AND i.authorization_epoch = v_epoch AND coalesce(i.integration = v.integration, true)
                  -- The processor says that it was executed, and no statement has shown since then that it was not.
                  AND NOT EXISTS (SELECT 1 FROM vr.observation x
                                   WHERE x.tenant_id = i.tenant_id AND x.provider_execution_id = i.provider_execution_id
                                     AND x.perimeter_id = i.perimeter_id AND x.assertion = 'EXECUTED'
                                     AND coalesce(x.received_at >= v_shown, true) OFFSET 0)
                ORDER BY i.dispatch_committed_at, i.instruction_id OFFSET 0) c
        WHERE NOT vr.payment_moved(c.i) AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- Nobody hands it out any more, whatever stands still. All that belong to an older epoch are such payments. The others were committed before
      -- another integration was put in force, or so long ago that the time is over: those that came later are not looked at.
      (SELECT 'CLOSE', c.instruction_id, c.provider_execution_id, c.dispatch_committed_at, NULL
         FROM (VALUES ('DISPATCH_COMMITTED', p_left_until, least(p_left_until, v_replaced)),
                      ('UNKNOWN', p_at, least(p_at, greatest(v_over, v_replaced)))) AS s (state, older, own)
        CROSS JOIN LATERAL (
              (SELECT i.instruction_id, i.provider_execution_id, i.dispatch_committed_at FROM vr.execution_instruction i
                WHERE i.tenant_id = b.tenant_id AND i.book_id = b.book_id AND i.state = s.state
                  AND i.dispatch_committed_at IS NOT NULL AND i.terminal_at IS NULL AND i.sends_closed_at IS NULL
                  AND i.authorization_epoch < v_epoch AND i.dispatch_committed_at <= s.older AND i.instruction_id <> ALL (p_leave)
                ORDER BY i.authorization_epoch, i.dispatch_committed_at, i.instruction_id LIMIT p_limit + 1)
              UNION ALL
              (SELECT i.instruction_id, i.provider_execution_id, i.dispatch_committed_at FROM vr.execution_instruction i
                CROSS JOIN LATERAL (SELECT max(x.authorized_at) AS at FROM vr.send_authorization x WHERE x.instruction_id = i.instruction_id) a
                WHERE i.tenant_id = b.tenant_id AND i.book_id = b.book_id AND i.state = s.state
                  AND i.dispatch_committed_at IS NOT NULL AND i.terminal_at IS NULL AND i.sends_closed_at IS NULL
                  AND i.authorization_epoch = v_epoch AND i.dispatch_committed_at <= s.own AND i.instruction_id <> ALL (p_leave)
                  AND vr.goes_out_no_more(i, v, v_epoch, a.at, p_at)
                ORDER BY i.dispatch_committed_at, i.instruction_id LIMIT p_limit + 1)) c
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)) x) y;
  RETURN jsonb_build_object('book_id', b.book_id, 'closed_by', to_jsonb(v_closed), 'payments', v_payments, 'more', v_more);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 2. Nothing of it is on its way
-- ---------------------------------------------------------------------------------------------

-- Provisioning has revoked the credentials of an account, and every process that had been handed a payment has ended. If p_handed_out_before is left
-- out, it is now: then this is recorded before a gateway starts with new credentials.
CREATE FUNCTION vr_api.prov_record_revocation(p_perimeter_id uuid, p_evidence_ref text, p_handed_out_before timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  v_at timestamptz := clock_timestamp(); v_tenant uuid; r vr.revocation;
BEGIN
  IF p_evidence_ref IS NULL OR length(p_evidence_ref) NOT BETWEEN 3 AND 300 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a revocation has an evidence reference of 3-300 characters';
  END IF;
  IF p_handed_out_before > v_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'nobody knows yet what a gateway will be handed out: the time is not in the future';
  END IF;
  SELECT f.tenant_id INTO v_tenant FROM vr.funding_perimeter f WHERE f.perimeter_id = p_perimeter_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown funding perimeter';
  END IF;
  INSERT INTO vr.revocation (tenant_id, perimeter_id, handed_out_before, evidence_ref)
  VALUES (v_tenant, p_perimeter_id, coalesce(p_handed_out_before, v_at), p_evidence_ref) RETURNING * INTO r;
  RETURN jsonb_build_object('revocation_id', r.revocation_id, 'perimeter_id', r.perimeter_id,
                            'handed_out_before', vr.utc_text(r.handed_out_before), 'recorded_at', vr.utc_text(r.recorded_at));
END $$;

-- Since when nobody sends a payment and nothing of it can arrive any more. NULL while something may.
CREATE FUNCTION vr.nothing_on_its_way(i vr.execution_instruction) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN i.may_arrive THEN
    (SELECT greatest(i.sends_closed_at, x.recorded_at) FROM vr.revocation x
      WHERE x.perimeter_id = i.perimeter_id AND x.handed_out_before >= i.handed_out_until ORDER BY x.recorded_at LIMIT 1)
    ELSE i.sends_closed_at END
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. The processor does not know it
-- ---------------------------------------------------------------------------------------------

-- What the processor answered to whoever asked about a payment after p_asked_after: that it does not know it. It counts only for a payment that
-- nobody sends any more, and only through the integration that the payment was written for. One that has ended needs no answer.
CREATE FUNCTION vr_api.record_not_found(p_perimeter_id uuid, p_provider_execution_id uuid, p_integration text, p_asked_after timestamptz,
                                        p_raw_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['evidence']);
  i vr.execution_instruction; n vr.not_found; v_instruction uuid; v_may_arrive boolean; v_new boolean;
BEGIN
  IF p_integration IS NULL OR p_asked_after IS NULL OR p_raw_hash IS NULL OR p_raw_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'an answer names the integration through which the processor was asked, a time before the question, and the SHA-256 of what it said';
  END IF;
  SELECT x.instruction_id INTO v_instruction FROM vr.execution_instruction x
   WHERE x.tenant_id = c.tenant_id AND x.perimeter_id = p_perimeter_id AND x.provider_execution_id = p_provider_execution_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'no payment of this account in the caller''s scope has that name';
  END IF;
  PERFORM vr.lock_payment(c.tenant_id, v_instruction);
  SELECT * INTO STRICT i FROM vr.execution_instruction x WHERE x.instruction_id = v_instruction;
  IF i.terminal_at IS NOT NULL THEN
    RETURN jsonb_build_object('instruction_id', i.instruction_id, 'state', i.state, 'ignored', true);
  END IF;
  IF i.integration IS DISTINCT FROM p_integration THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('this payment was written for the integration %s: what %s does not find says nothing about it',
                       coalesce(i.integration, 'of an older kernel'), p_integration);
  END IF;
  IF p_asked_after > clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the processor was asked in the past';
  END IF;
  IF NOT coalesce(p_asked_after >= i.sends_closed_at, false) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'when the processor was asked, this payment could still be sent: that it was not found then says nothing';
  END IF;
  v_may_arrive := NOT coalesce(p_asked_after >= vr.nothing_on_its_way(i), false);
  INSERT INTO vr.not_found (tenant_id, instruction_id, may_arrive, asked_after, raw_hash)
  VALUES (c.tenant_id, i.instruction_id, v_may_arrive, p_asked_after, p_raw_hash)
  ON CONFLICT (instruction_id, may_arrive) DO NOTHING RETURNING * INTO n;
  v_new := FOUND;
  IF NOT v_new THEN
    SELECT * INTO STRICT n FROM vr.not_found x WHERE x.instruction_id = i.instruction_id AND x.may_arrive = v_may_arrive;
  END IF;
  RETURN jsonb_build_object('answer_id', n.answer_id, 'instruction_id', i.instruction_id, 'state', i.state, 'may_arrive', v_may_arrive,
                            'replayed', NOT v_new);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 4. Its account shows nothing of it
-- ---------------------------------------------------------------------------------------------

-- Whether the complete statements of its account cover all of the time in which a payment could have been debited, if nothing of it was on its way
-- any more at p_after. An hour on both sides is for the two clocks. One that the books had lost was made again when they were rebuilt (0035), and
-- nobody knows when it had left: only the account itself is older.
CREATE FUNCTION vr.statements_cover(i vr.execution_instruction, p_after timestamptz) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce((vr.statements_complete(i.perimeter_id)).until >= p_after + interval '1 hour'
                  AND (SELECT min(x.period_from) FROM vr.statement x WHERE x.perimeter_id = i.perimeter_id)
                      <= CASE WHEN EXISTS (SELECT 1 FROM vr.recovery_receipt r
                                            WHERE r.instruction_id = i.instruction_id AND r.outcome = 'MISSING_IDENTITY')
                              THEN (SELECT f.created_at FROM vr.funding_perimeter f WHERE f.perimeter_id = i.perimeter_id)
                              ELSE i.created_at END - interval '1 hour', false)
$$;

-- What is still missing before a payment in doubt ends because it never arrived. NULL if nothing is.
CREATE FUNCTION vr.not_received_lacks(i vr.execution_instruction) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_after timestamptz := vr.nothing_on_its_way(i); x vr.execution_instruction := i;
BEGIN
  IF i.sends_closed_at IS NULL THEN
    RETURN 'the gateway has not closed its sends';
  END IF;
  IF v_after IS NULL THEN
    RETURN 'a request of it may still arrive, and no revocation of the credentials with which it left is on record';
  END IF;
  IF NOT vr.guaranteed(i, 'LOOKUP_IS_CONSISTENT') THEN
    RETURN 'the lookup of the processor is not known to find everything that it has received';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.not_found n WHERE n.instruction_id = i.instruction_id AND NOT n.may_arrive) THEN
    RETURN 'the processor was not asked about it since';
  END IF;
  IF NOT vr.statements_cover(i, v_after) THEN
    RETURN 'the complete statements of the account do not cover it';
  END IF;
  -- The gateway has told once that the processor had taken it, or the processor has said something of it, or an account shows it.
  IF EXISTS (SELECT 1 FROM vr.outbox e WHERE e.aggregate_id = i.order_id AND e.event_type = 'order.processing')
     OR EXISTS (SELECT 1 FROM vr.observation o WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id = i.provider_execution_id
                                                 AND o.authenticity = 'VERIFIED')
     OR vr.payment_moved(i) THEN
    RETURN 'something is known of it at the processor';
  END IF;
  -- As for a payment that ended then (0046): a debit that names nobody.
  x.terminal_at := v_after;
  IF EXISTS (SELECT 1 FROM vr.payment_claims(x, i.perimeter_id, '{}', true, (vr.statements_complete(i.perimeter_id)).last_from)) THEN
    RETURN 'there is a debit of such an amount that nobody has explained';
  END IF;
  RETURN NULL;
END $$;

-- Ends a payment that never arrived, and gives back all that was held for it.
CREATE FUNCTION vr_api.recognize_not_received(p_instruction_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  v_book vr.book; i vr.execution_instruction; r vr.reservation; o vr.payment_order; v_lacks text; v_answer text; v_journal uuid; v_fee uuid;
BEGIN
  v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO STRICT i FROM vr.execution_instruction x WHERE x.instruction_id = p_instruction_id;
  SELECT * INTO STRICT r FROM vr.reservation x WHERE x.reservation_id = i.reservation_id;
  SELECT * INTO STRICT o FROM vr.payment_order x WHERE x.order_id = i.order_id;
  IF i.state = 'NO_EXECUTION_PROVEN' THEN
    RETURN jsonb_build_object('outcome', 'NOT_EXECUTED', 'journal_id', r.principal_journal_id, 'order_id', o.order_id, 'replayed', true);
  END IF;
  IF i.state <> 'UNKNOWN' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('only a payment in doubt ends because it never arrived, and this one is %s', i.state);
  END IF;
  v_lacks := vr.not_received_lacks(i);
  IF v_lacks IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'this payment stays in doubt and its money held: ' || v_lacks;
  END IF;

  SELECT n.answer_id::text INTO STRICT v_answer FROM vr.not_found n WHERE n.instruction_id = i.instruction_id AND NOT n.may_arrive;
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J10', 'no-execution:' || i.instruction_id,
    ARRAY['P100', 'M230', 'P130', 'M200'], ARRAY['D', 'D', 'C', 'C'], ARRAY[i.amount, i.amount, i.amount, i.amount],
    p_order => o.order_id, p_evidence_ref => v_answer);
  IF r.fee_cap > 0 THEN
    v_fee := vr.post_journal(c.tenant_id, v_book.book_id, 'J09', 'fee-release:' || i.instruction_id,
      ARRAY['P100', 'M220', 'P120', 'M200'], ARRAY['D', 'D', 'C', 'C'], ARRAY[r.fee_cap, r.fee_cap, r.fee_cap, r.fee_cap],
      p_order => o.order_id, p_evidence_ref => v_answer);
  END IF;
  UPDATE vr.execution_instruction SET state = 'NO_EXECUTION_PROVEN', terminal_at = now(), updated_at = now()
   WHERE instruction_id = i.instruction_id;
  UPDATE vr.reservation SET principal_state = 'RELEASED', principal_journal_id = v_journal, fee_state = 'RESOLVED', fee_consumed = 0,
         fee_released = r.fee_cap, fee_excess = 0, fee_journal_id = v_fee, updated_at = now()
   WHERE reservation_id = r.reservation_id;
  UPDATE vr.payment_order SET state = 'NOT_EXECUTED', updated_at = now() WHERE order_id = o.order_id;
  IF o.direction = 'REFUND' THEN
    UPDATE vr.collection SET refund_allocated = refund_allocated - o.amount, updated_at = now() WHERE collection_id = o.refund_of_collection_id;
  END IF;
  PERFORM vr.emit(c.tenant_id, 'order.not_executed', 'payment_order', o.order_id,
                  jsonb_build_object('order_id', o.order_id, 'journal_id', v_journal));
  PERFORM vr.emit(c.tenant_id, 'fee.resolved', 'payment_order', o.order_id,
                  jsonb_build_object('order_id', o.order_id, 'consumed', '0', 'released', r.fee_cap::text, 'excess', '0'));
  RETURN jsonb_build_object('outcome', 'NOT_EXECUTED', 'journal_id', v_journal, 'fee_journal_id', v_fee, 'order_id', o.order_id,
                            'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- What has to be asked, and who is waited for
-- ---------------------------------------------------------------------------------------------

-- Through which integration a payment is asked about so that "not found" counts: it can end the payment, or it says for the first time that only the
-- credentials are in the way. NULL if it changes nothing.
CREATE FUNCTION vr.not_found_through(i vr.execution_instruction) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_after timestamptz;
BEGIN
  IF i.state <> 'UNKNOWN' OR i.sends_closed_at IS NULL OR NOT vr.guaranteed(i, 'LOOKUP_IS_CONSISTENT') THEN
    RETURN NULL;
  END IF;
  v_after := vr.nothing_on_its_way(i);
  IF v_after IS NULL THEN
    RETURN CASE WHEN NOT EXISTS (SELECT 1 FROM vr.not_found n WHERE n.instruction_id = i.instruction_id) THEN i.integration END;
  END IF;
  RETURN CASE WHEN vr.statements_cover(i, v_after) THEN i.integration END;
END $$;

-- As in 0072, and it says of which payments the answer "not found" counts.
CREATE OR REPLACE FUNCTION vr.open_questions_of_book(b vr.book, p_result_at timestamptz, p_result uuid, p_fee_at timestamptz, p_fee uuid,
                                          p_release_at timestamptz, p_release uuid, p_request_at timestamptz, p_request uuid,
                                          p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH q AS MATERIALIZED (
    SELECT x.*, row_number() OVER (PARTITION BY x.kind ORDER BY x.at, x.id) AS place
      FROM (
        (SELECT 1 AS kind, 'RESULT' AS about, i.instruction_id AS subject, i.provider_execution_id AS execution, NULL::text AS movement,
                i.dispatch_committed_at AS since, i.dispatch_committed_at AS at, i.instruction_id AS id, i.through
           FROM (VALUES ('DISPATCH_COMMITTED'), ('ACKNOWLEDGED'), ('UNKNOWN')) AS s (state)
          CROSS JOIN LATERAL (
                SELECT x.*, vr.not_found_through(x) AS through FROM vr.execution_instruction x
                 WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state = s.state
                   AND x.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')
                   AND (x.dispatch_committed_at, x.instruction_id) > (p_result_at, p_result)
                 ORDER BY x.dispatch_committed_at, x.instruction_id LIMIT p_limit + 1) i)
        UNION ALL
        (SELECT 2, 'FEE', i.instruction_id, i.provider_execution_id, NULL, i.terminal_at, r.created_at, r.reservation_id, NULL
           FROM (SELECT x.* FROM vr.reservation x
                  WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id
                    AND x.fee_state = 'HELD' AND x.principal_state IN ('CONSUMED', 'RELEASED') AND x.fee_cap > 0
                    AND (x.created_at, x.reservation_id) > (p_fee_at, p_fee)
                  ORDER BY x.created_at, x.reservation_id LIMIT p_limit + 1) r
          CROSS JOIN LATERAL (SELECT x.* FROM vr.execution_instruction x WHERE x.order_id = r.order_id OFFSET 0) i)
        UNION ALL
        (SELECT 3, 'RELEASE', x.collection_id, NULL, x.movement_ref, x.created_at, x.created_at, x.collection_id, NULL
           FROM vr.collection x
          WHERE x.tenant_id = (b).tenant_id AND x.book_id = (b).book_id AND x.state = 'PROVISIONAL'
            AND (x.created_at, x.collection_id) > (p_release_at, p_release)
          ORDER BY x.created_at, x.collection_id LIMIT p_limit + 1)
        UNION ALL
        (SELECT 4, 'REQUEST', i.intent_id, i.provider_execution_id, NULL, i.at, i.at, i.intent_id, NULL
           FROM ((SELECT y.intent_id, y.provider_execution_id, y.sent_at AS at
                    FROM (VALUES ('DISPATCH_COMMITTED'), ('ACKNOWLEDGED'), ('UNKNOWN')) AS s (state)
                   CROSS JOIN LATERAL (
                         SELECT x.* FROM vr.collection_intent x
                          WHERE x.tenant_id = (b).tenant_id AND x.perimeter_id = (b).perimeter_id AND x.state = s.state
                            AND x.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')
                            AND (x.sent_at, x.intent_id) > (p_request_at, p_request)
                          ORDER BY x.sent_at, x.intent_id LIMIT p_limit + 1) y)
                  UNION ALL
                 -- Restored books take these for unsent, and the lost ones may have sent them.
                 (SELECT x.intent_id, x.provider_execution_id, x.created_at
                    FROM vr.collection_intent x
                   WHERE x.tenant_id = (b).tenant_id AND x.perimeter_id = (b).perimeter_id AND x.state = 'ACCEPTED'
                     AND x.created_at < (SELECT e.changed_at FROM vr.authority_epoch e)
                     AND x.authorization_epoch < (SELECT e.current_epoch FROM vr.authority_epoch e)
                     AND (x.created_at, x.intent_id) > (p_request_at, p_request)
                   ORDER BY x.created_at, x.intent_id LIMIT p_limit + 1)) i)) x)
  SELECT jsonb_build_object(
    'questions', coalesce(jsonb_agg(jsonb_build_object(
                   'about', q.about, 'subject_id', q.subject, 'provider_execution_id', q.execution, 'movement_ref', q.movement,
                   'since', vr.utc_text(q.since), 'not_found_through', q.through) ORDER BY q.kind, q.place) FILTER (WHERE q.place <= p_limit), '[]'),
    'more', coalesce(jsonb_agg(DISTINCT q.about) FILTER (WHERE q.place > p_limit), '[]'))
    FROM q
$$;

-- Whether only the credentials are in the way of the end of a payment.
CREATE FUNCTION vr.awaits_revocation(i vr.execution_instruction) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT i.state = 'UNKNOWN' AND coalesce(i.may_arrive, false) AND vr.nothing_on_its_way(i) IS NULL
     AND EXISTS (SELECT 1 FROM vr.not_found n WHERE n.instruction_id = i.instruction_id)
$$;

-- As in 0077, and it says who has to revoke the credentials.
CREATE OR REPLACE FUNCTION vr.waiting_payments(t vr.tenant, b vr.book, p_at timestamptz, p_result interval, p_review interval,
                                    p_not_sent boolean DEFAULT false)
RETURNS SETOF vr.work_item
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH e AS MATERIALIZED (
    SELECT x.current_epoch AS now, vr.awaits_recovery_resume(t) AS restored, vr.recovery_due((t).tenant_id) AS due,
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
           e.due OR EXISTS (SELECT 1 FROM vr.recovery y WHERE y.completed_at IS NULL AND y.recovery_epoch > i.authorization_epoch) AS inventory,
           CASE WHEN NOT e.restored THEN vr.next_step(o, i, r, b, e.integration, p_at)
                WHEN i.authorization_epoch <> e.now THEN 'CANCEL' END AS said, vr.awaits_revocation(i) AS revoke
      FROM vr.payment_order o
      JOIN vr.execution_instruction i ON i.order_id = o.order_id
      JOIN vr.reservation r ON r.reservation_id = i.reservation_id, e
     WHERE o.book_id = (b).book_id AND o.state IN ('RESERVED', 'DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN')
       AND (o.state = 'RESERVED' OR NOT p_not_sent)
    UNION ALL
    SELECT 'FEE', o.order_id, o.state, o.direction, 0, r.fee_cap, r.expires_at, i.instruction_id, i.provider_execution_id,
           i.dispatch_committed_at, i.terminal_at, false, NULL, false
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
           (7, 'UNKNOWN_RESULT', w.revoke,                   'provisioning',   'REVOKE',         w.since + p_result),
           (8, 'UNKNOWN_RESULT', w.since + p_result <= p_at, 'operations',     'QUERY_RESULT',   w.since + p_result),
           (9, 'UNKNOWN_RESULT', true,                       'reconciliation', 'AWAIT_RESULT',   w.since + p_result),
           (10, 'FEE',           w.since + p_review <= p_at, 'operations',     'INVESTIGATE',    w.since + p_review),
           (11, 'FEE',           true,                       'reconciliation', 'AWAIT_FEE',      w.since + p_review)
           ) AS v (line, queue, holds, owner, action, until) WHERE v.queue = w.queue AND v.holds ORDER BY v.line LIMIT 1) d
$$;

REVOKE ALL ON vr.revocation, vr.not_found FROM PUBLIC;
GRANT SELECT ON vr.revocation, vr.not_found TO vr_rt_operations, vr_rt_finance;
-- As in 0012: which login it was, and what it refers to, only staff reads.
GRANT SELECT (revocation_id, tenant_id, perimeter_id, handed_out_before, recorded_at) ON vr.revocation
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
GRANT SELECT (answer_id, tenant_id, instruction_id, may_arrive, asked_after, raw_hash, recorded_at) ON vr.not_found
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
REVOKE ALL ON FUNCTION
  vr.goes_out_no_more(vr.execution_instruction, vr.integration_version, bigint, timestamptz, timestamptz),
  vr.replaced_until(vr.integration_version),
  vr.nothing_on_its_way(vr.execution_instruction),
  vr.statements_cover(vr.execution_instruction, timestamptz), vr.not_received_lacks(vr.execution_instruction),
  vr.not_found_through(vr.execution_instruction), vr.awaits_revocation(vr.execution_instruction),
  vr_api.close_sends(uuid, text[], boolean), vr_api.prov_record_revocation(uuid, text, timestamptz),
  vr_api.record_not_found(uuid, uuid, text, timestamptz, text), vr_api.recognize_not_received(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.close_sends(uuid, text[], boolean) TO vr_rt_gateway;
GRANT EXECUTE ON FUNCTION vr_api.prov_record_revocation(uuid, text, timestamptz) TO vr_rt_provisioning;
GRANT EXECUTE ON FUNCTION vr_api.record_not_found(uuid, uuid, text, timestamptz, text) TO vr_rt_evidence;
GRANT EXECUTE ON FUNCTION vr_api.recognize_not_received(uuid) TO vr_rt_reconciliation;
