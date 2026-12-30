-- 0077 — Books that were restored, and nobody said so
--
-- Source: the failure table, restore and external money: "No fresh submission before gap reconstructed"; the execution gateway: "After restore,
-- all post-backup receipts are treated as potentially sent"; RB05: "If receipt completeness or provider history is unavailable, remain paused
-- and treat exposure as unknown".
--
-- The kernel does that once provisioning has begun a recovery (0008). If nobody begins one, because nobody knows that the database which answers
-- now has lost something, everything goes on. What the merchant repeats is safe (0048, 0076), and so is what the processor names again. What
-- nobody names is not: the books show money that has left, and the merchant can pay with it a second time. No backup is needed for that. A
-- standby that takes over a second behind is enough.
--
--   * The gateway can tell. Its notes are not in the database, and they say what has left last through an account. A sender writes that down only
--     when the kernel has committed the dispatch, so books that have lost nothing know all of it as sent.
--   * The sender holds its notes against the books (check_sends) before it asks for a payment or a player. It does so once more when it has the
--     answer and nothing has left yet, and then what is about to leave is in the list. So nothing leaves on the word of books that lack what the
--     kernel had permitted, nor on a permission from before a recovery.
--   * It shows the last hundred and not only the last one. Of senders that work side by side, one may write down first what was committed last.
--   * Books that were restored are a beginning of those that were lost. So if they have handed out a whole hundred of the sends themselves, they
--     know everything before. If not, the answer asks for the ones before these (show_earlier), also when a receipt has put them back. After a
--     recovery the sender thus goes through the whole gap before the first payment leaves, and what is still missing is found, however long ago.
--   * If the books lack any of them, the same step writes that down (vr.lost_send) and pauses the merchant. Two people cannot resume it before a
--     recovery has made up for it, and from its beginning on everything is as before: the receipts, their inventory, what is rebuilt, the resume.
--   * A recovery that has begun since then makes up for a request to a player: from there on the processor is asked about all of them (0072). A
--     payment left with a receipt, and the recovery must have it. An inventory without it is not complete, however many receipts were counted. So
--     the notes are held against a recovery that somebody has declared as well, and another epoch alone (prov_advance_epoch) makes up for nothing.
--   * Until then the books are treated as after the beginning of a recovery. What was not sent by the books may have been: its money stays held,
--     its debit waits for the receipt, and a request to a player is not withdrawn. The merchant is not told what became of a payment, and its
--     notifications wait (0033).
--   * If something left under a later epoch than that of the books, they are of before a recovery that has begun already. The next one gets an
--     epoch above both.
--
-- It stops the merchant whose gateway noticed it, and no other one: the login of one gateway must not be able to stop somebody else. So nobody is
-- kept from completing an inventory, and the queue says beforehand what is missing in it (lost_sends). Whoever begins a recovery stops them all, as
-- before.
--
-- Not here: a loss that the notes do not show, because nothing had left in the time that is missing. No money has left then either. A settlement:
-- operations commits it, and no program sends one yet, so no notes name it, and its receipt counts only in a recovery that somebody has begun (0032).
-- Whoever loses the notes together with the database: only the processor knows then what has left. And notes that are wrong: there is no other way
-- out than a recovery, for nobody can say from inside whether the notes are wrong or the books.

CREATE TABLE vr.lost_send (
  lost_id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES vr.tenant,
  perimeter_id    uuid NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('PAYMENT', 'REQUEST')),
  subject_id      uuid NOT NULL,
  sent_epoch      bigint NOT NULL CHECK (sent_epoch > 0),
  authority_epoch bigint NOT NULL CHECK (authority_epoch > 0),
  noticed_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  noticed_by      name NOT NULL DEFAULT session_user,
  UNIQUE (tenant_id, perimeter_id, kind, subject_id, sent_epoch),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id)
);
COMMENT ON TABLE vr.lost_send IS 'What had left by the notes of the gateway, and the books did not know as sent: they were restored.';
COMMENT ON COLUMN vr.lost_send.subject_id IS 'The instruction or the request to a player, as the notes name it. The books may have no such row.';
COMMENT ON COLUMN vr.lost_send.sent_epoch IS 'The epoch under which it left.';
COMMENT ON COLUMN vr.lost_send.authority_epoch IS 'The epoch of the books when it was noticed.';
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.lost_send FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.lost_send FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.lost_send ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
-- Provisioning reads them all: the next recovery gets an epoch above every one that they name.
CREATE POLICY tenant_scope ON vr.lost_send FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()) OR (SELECT vr.rls_is_provisioner()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.lost_send AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));

-- A payment is looked up among the receipts.
CREATE INDEX recovery_receipt_payment ON vr.recovery_receipt (instruction_id) WHERE instruction_id IS NOT NULL;

-- Whether the books of an account know this as sent. Nothing that was sent goes back to a state in which it was not.
CREATE FUNCTION vr.known_as_sent(p_perimeter uuid, p_kind text, p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE p_kind
    WHEN 'PAYMENT' THEN EXISTS (SELECT 1 FROM vr.execution_instruction i
                                 WHERE i.instruction_id = p_id AND i.perimeter_id = p_perimeter
                                   AND i.state NOT IN ('PREPARED', 'CANCELLED_BEFORE_DISPATCH'))
    ELSE EXISTS (SELECT 1 FROM vr.collection_intent i
                  WHERE i.intent_id = p_id AND i.perimeter_id = p_perimeter AND i.state NOT IN ('ACCEPTED', 'CANCELLED', 'NOT_ASKED')) END
$$;

-- Whether the books of an account have handed this out themselves. What a receipt has put back they know as sent, and so they do a request of which
-- the gateway has told them afterwards. But they had lost it.
CREATE FUNCTION vr.handed_out(p_perimeter uuid, p_kind text, p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE p_kind
    WHEN 'PAYMENT' THEN EXISTS (SELECT 1 FROM vr.send_authorization a JOIN vr.execution_instruction i USING (instruction_id)
                                 WHERE a.instruction_id = p_id AND i.perimeter_id = p_perimeter)
    ELSE EXISTS (SELECT 1 FROM vr.collection_send s JOIN vr.collection_intent i USING (intent_id)
                  WHERE s.intent_id = p_id AND i.perimeter_id = p_perimeter) END
$$;

-- Whether a recovery has made up for what the books of an account do not know as sent.
CREATE FUNCTION vr.made_up_for(p_perimeter uuid, p_kind text, p_id uuid, p_epoch bigint) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE p_kind
    WHEN 'PAYMENT' THEN EXISTS (SELECT 1 FROM vr.recovery_receipt x WHERE x.instruction_id = p_id AND x.perimeter_id = p_perimeter)
    ELSE EXISTS (SELECT 1 FROM vr.recovery r WHERE r.recovery_epoch > p_epoch) END
$$;

-- What the books lack of what the notes say.
CREATE FUNCTION vr.sends_lost(p_perimeter uuid, p_sends jsonb) RETURNS TABLE (kind text, id uuid, epoch bigint)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT x.kind, x.id, max(x.epoch) FROM jsonb_to_recordset(p_sends) AS x (kind text, id uuid, epoch bigint)
   WHERE NOT vr.known_as_sent(p_perimeter, x.kind, x.id) AND NOT vr.made_up_for(p_perimeter, x.kind, x.id, x.epoch)
   GROUP BY x.kind, x.id
$$;

-- What was noticed, and no recovery has made up for it. If the gateway has told the books of a request since (0072), that is not enough: books that
-- were restored may lack more than what has left.
CREATE FUNCTION vr.sends_missing(p_tenant uuid) RETURNS SETOF vr.lost_send
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT l.* FROM vr.lost_send l
   WHERE l.tenant_id = p_tenant AND NOT vr.made_up_for(l.perimeter_id, l.kind, l.subject_id, l.sent_epoch)
$$;

-- True while a merchant stands still because of it. Nobody can have resumed it, so an active one lacks nothing, and what it had lost once is not
-- looked at again for each of its payments.
CREATE FUNCTION vr.recovery_due(p_tenant uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE (SELECT t.execution_state FROM vr.tenant t WHERE t.tenant_id = p_tenant)
    WHEN 'PAUSED' THEN EXISTS (SELECT 1 FROM vr.sends_missing(p_tenant)) ELSE false END
$$;

-- Holds what the notes of a sender say against the books. It writes only if the books lack something.
CREATE FUNCTION vr_api.check_sends(p_perimeter_id uuid, p_sends jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['gateway']);
  v_epoch bigint := (SELECT e.current_epoch FROM vr.authority_epoch e); t vr.tenant; v_lost integer; v_new integer; v_changed boolean;
  v_earlier boolean;
  v_reason constant text := 'the books do not know what has left: the database was restored';
BEGIN
  IF jsonb_typeof(p_sends) IS DISTINCT FROM 'array' OR jsonb_array_length(p_sends) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the notes show 1-100 sends at a time';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_sends) AS e (o)
              WHERE CASE WHEN jsonb_typeof(e.o) <> 'object' THEN true
                         ELSE e.o - ARRAY['kind', 'id', 'epoch'] <> '{}'
                           OR coalesce(e.o ->> 'kind' NOT IN ('PAYMENT', 'REQUEST'), true)
                           OR coalesce(e.o ->> 'id' !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$', true)
                           OR coalesce(e.o ->> 'epoch' !~ '^[1-9][0-9]{0,17}$', true) END) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a send in the notes has a kind (PAYMENT or REQUEST), the id of what left and its epoch';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.funding_perimeter f WHERE f.perimeter_id = p_perimeter_id AND f.tenant_id = c.tenant_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'funding perimeter is not in the caller''s scope';
  END IF;
  -- The next recovery gets an epoch above every one of them, for all merchants. One gateway must not lift it as far as it likes.
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_sends) AS x (epoch bigint) WHERE x.epoch > v_epoch + 1000000) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a send in the notes has an epoch that is far ahead of these books';
  END IF;
  -- What they have handed out themselves they know as sent.
  v_earlier := EXISTS (SELECT 1 FROM jsonb_to_recordset(p_sends) AS x (kind text, id uuid) WHERE NOT vr.handed_out(p_perimeter_id, x.kind, x.id));
  IF NOT v_earlier OR NOT EXISTS (SELECT 1 FROM vr.sends_lost(p_perimeter_id, p_sends)) THEN
    RETURN jsonb_build_object('known', true, 'show_earlier', v_earlier, 'authority_epoch', v_epoch::text);
  END IF;

  -- The epoch first: a recovery that is declared now either waits for this or is seen by it.
  v_epoch := vr.lock_epoch();
  SELECT * INTO STRICT t FROM vr.tenant WHERE tenant_id = c.tenant_id FOR UPDATE;
  SELECT count(*) INTO v_lost FROM vr.sends_lost(p_perimeter_id, p_sends);
  IF v_lost = 0 THEN
    RETURN jsonb_build_object('known', true, 'show_earlier', v_earlier, 'authority_epoch', v_epoch::text);
  END IF;
  INSERT INTO vr.lost_send (tenant_id, perimeter_id, kind, subject_id, sent_epoch, authority_epoch)
  SELECT c.tenant_id, p_perimeter_id, x.kind, x.id, x.epoch, v_epoch FROM vr.sends_lost(p_perimeter_id, p_sends) x
  ON CONFLICT (tenant_id, perimeter_id, kind, subject_id, sent_epoch) DO NOTHING;
  GET DIAGNOSTICS v_new = ROW_COUNT;
  v_changed := t.execution_state = 'ACTIVE';
  IF v_changed OR v_new > 0 THEN
    UPDATE vr.tenant SET execution_state = 'PAUSED',
           paused_reason = CASE WHEN v_changed THEN v_reason WHEN strpos(paused_reason, v_reason) > 0 THEN paused_reason
                                ELSE coalesce(paused_reason || '; ', '') || v_reason END,
           control_version = control_version + 1, updated_at = now()
     WHERE tenant_id = t.tenant_id RETURNING * INTO t;
    PERFORM vr.emit(c.tenant_id, 'tenant.paused', 'tenant', c.tenant_id,
                    jsonb_build_object('tenant_id', c.tenant_id, 'control_version', t.control_version, 'reason', v_reason,
                                       'already_paused', NOT v_changed, 'perimeter_id', p_perimeter_id, 'lost', v_lost));
  END IF;
  RETURN jsonb_build_object('known', false, 'show_earlier', v_earlier, 'authority_epoch', v_epoch::text, 'lost', v_lost,
                            'execution_state', t.execution_state, 'control_version', t.control_version);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Until a recovery has made up for it, the books are treated as after the beginning of one
-- ---------------------------------------------------------------------------------------------

-- As in 0033: the merchant is not told what became of a payment, and its notifications wait.
CREATE OR REPLACE FUNCTION vr.awaits_recovery_resume(t vr.tenant) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.execution_state = 'PAUSED'
     AND (coalesce((SELECT max(r.recovery_epoch) FROM vr.recovery r)
                     > greatest(t.created_epoch,
                                (SELECT max(x.authority_epoch) FROM vr.control_change x
                                  WHERE x.tenant_id = t.tenant_id AND x.kind = 'TENANT_RESUMED')), false)
          OR vr.recovery_due(t.tenant_id))
$$;

-- As in 0008: what was not sent by these books may have been. Only the tenant of the login that asks is looked at.
CREATE OR REPLACE FUNCTION vr.restored_pending_inventory(p_authorization_epoch bigint) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM vr.recovery r
                  WHERE r.completed_at IS NULL AND r.recovery_epoch > p_authorization_epoch)
      OR vr.recovery_due((SELECT vr.rls_tenant()))
$$;

-- As in 0056: the debit or the fee of a payment that the books lack waits for its receipt.
CREATE OR REPLACE FUNCTION vr.await_reconstruction(p_book vr.book, o vr.observation) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_incident uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL) AND NOT vr.recovery_due(p_book.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM vr.recovery_receipt r
                      WHERE r.tenant_id = p_book.tenant_id AND r.perimeter_id = o.perimeter_id
                        AND r.provider_execution_id = o.provider_execution_id AND r.outcome = 'MISSING_IDENTITY') THEN
    RETURN NULL;
  END IF;
  PERFORM vr.freeze_book(p_book.book_id, 'RECOVERY_PENDING_DEBIT');
  INSERT INTO vr.financial_incident (tenant_id, book_id, kind, observation_id, amount)
  VALUES (p_book.tenant_id, p_book.book_id, 'RECOVERY_PENDING_DEBIT', o.observation_id, o.amount)
  ON CONFLICT (tenant_id, observation_id, kind) DO NOTHING
  RETURNING incident_id INTO v_incident;
  IF v_incident IS NOT NULL THEN
    PERFORM vr.emit(p_book.tenant_id, 'incident.recovery_debit', 'book', p_book.book_id,
                    jsonb_build_object('book_id', p_book.book_id, 'observation_id', o.observation_id,
                                       'provider_execution_id', o.provider_execution_id, 'movement_ref', o.movement_ref,
                                       'amount', o.amount::text));
  END IF;
  UPDATE vr.inbox SET state = 'OPEN', code = 'PENDING_RECONSTRUCTION',
         message = 'this debit belongs to a payment that the restored ledger lacks; it is recognised when that payment is reconstructed'
   WHERE observation_id = o.observation_id;
  RETURN jsonb_build_object('outcome', 'PENDING_RECONSTRUCTION', 'provider_execution_id', o.provider_execution_id,
                            'book_frozen', true, 'replayed', v_incident IS NULL);
END $$;

-- As in 0071: the player may have been asked already.
CREATE OR REPLACE FUNCTION vr_api.cancel_collection(p_intent_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE c vr.login_binding := vr.require_api_scope('collection'); v_epoch bigint; x vr.collection_intent;
BEGIN
  v_epoch := vr.lock_epoch();
  PERFORM vr.lock_tenant(c.tenant_id);
  x := vr.lock_intent(c.tenant_id, p_intent_id);
  IF x.state = 'CANCELLED' THEN
    RETURN jsonb_build_object('intent_id', x.intent_id, 'state', x.state, 'replayed', true);
  END IF;
  IF x.state IN ('NOT_ASKED', 'PAID', 'NOT_PAID') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('this request has ended already: %s', x.state);
  END IF;
  IF x.state <> 'ACCEPTED' OR x.authorization_epoch <> v_epoch OR vr.recovery_due(c.tenant_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the player may have been asked already: only the processor can say that no money comes';
  END IF;
  UPDATE vr.collection_intent SET state = 'CANCELLED', ended_at = clock_timestamp(), updated_at = now() WHERE intent_id = x.intent_id;
  PERFORM vr.emit(c.tenant_id, 'collection_intent.cancelled', 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', 'CANCELLED'));
  RETURN jsonb_build_object('intent_id', x.intent_id, 'state', 'CANCELLED', 'replayed', false);
END $$;

-- As in 0013. A proposal from before it was noticed is void, for the pause has given the merchant another control version.
CREATE OR REPLACE FUNCTION vr_api.propose_resume(p_reason text, p_evidence_ref text, p_ttl_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  t vr.tenant; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  t := vr.lock_tenant(c.tenant_id);
  IF t.execution_state <> 'PAUSED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the tenant is not paused';
  END IF;
  IF vr.recovery_due(c.tenant_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'the books do not know what has left: nobody resumes the tenant before a recovery has made up for it';
  END IF;
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.action := 'TENANT_RESUME';
  p.control_version := t.control_version;
  p.exposure := vr.tenant_exposure(c.tenant_id);
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.control_approval_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a resume needs a reason of 3-500 characters and an evidence reference of 3-300 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action,
                                     'control_version', p.control_version));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'control_version', p.control_version, 'exposure', p.exposure);
END $$;

-- As in 0008, and the epoch is above every one under which something is known to have left.
CREATE OR REPLACE FUNCTION vr_api.prov_begin_recovery(p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  v_epoch bigint; v_recovery uuid; v_tenant uuid; v_version bigint; v_paused integer := 0;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a recovery needs a reason';
  END IF;
  UPDATE vr.authority_epoch SET current_epoch = greatest(current_epoch, (SELECT max(l.sent_epoch) FROM vr.lost_send l)) + 1,
         changed_at = clock_timestamp()
  RETURNING current_epoch INTO v_epoch;
  IF EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'a recovery is already open; complete its receipt inventory first';
  END IF;
  INSERT INTO vr.recovery (recovery_epoch, reason) VALUES (v_epoch, p_reason) RETURNING recovery_id INTO v_recovery;
  FOR v_tenant, v_version IN
    UPDATE vr.tenant SET execution_state = 'PAUSED', paused_reason = 'recovery: ' || p_reason,
           control_version = control_version + 1, updated_at = now()
     WHERE execution_state = 'ACTIVE'
    RETURNING tenant_id, control_version
  LOOP
    PERFORM vr.emit(v_tenant, 'tenant.paused', 'tenant', v_tenant,
                    jsonb_build_object('tenant_id', v_tenant, 'control_version', v_version, 'recovery_id', v_recovery));
    v_paused := v_paused + 1;
  END LOOP;
  RETURN jsonb_build_object('recovery_id', v_recovery, 'recovery_epoch', v_epoch, 'paused_tenants', v_paused);
END $$;

-- As in 0060. Whether a recovery is due holds for all of them, so it is asked once: much may be lost, and much may wait.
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

-- As in 0055, and it says who has to begin a recovery, and how much of what has left is missing in the books and among the receipts.
CREATE OR REPLACE FUNCTION vr.waiting_cases(t vr.tenant, b vr.book, p_at timestamptz, p_review interval) RETURNS SETOF vr.work_item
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
         NULL::text, NULL::timestamptz,
         jsonb_build_object('reason', (t).paused_reason, 'lost_sends', (SELECT count(*) FROM vr.sends_missing((t).tenant_id)))
    FROM standing s, LATERAL (SELECT v.* FROM (VALUES
           (1, EXISTS (SELECT 1 FROM vr.recovery r WHERE r.completed_at IS NULL),         'provisioning', 'COMPLETE_RECOVERY'),
           (2, vr.recovery_due((t).tenant_id),                                            'provisioning', 'BEGIN_RECOVERY'),
           (3, EXISTS (SELECT 1 FROM proposed p WHERE p.action = 'TENANT_RESUME'),        'finance',      'AWAIT_APPROVAL'),
           (4, true,                                                                      'operations',   'PROPOSE')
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

REVOKE ALL ON vr.lost_send FROM PUBLIC;
GRANT SELECT ON vr.lost_send TO vr_rt_operations, vr_rt_finance;
-- As in 0012: which login it was, only staff reads.
GRANT SELECT (lost_id, tenant_id, perimeter_id, kind, subject_id, sent_epoch, authority_epoch, noticed_at)
  ON vr.lost_send TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation;
REVOKE ALL ON FUNCTION vr.known_as_sent(uuid, text, uuid), vr.handed_out(uuid, text, uuid), vr.made_up_for(uuid, text, uuid, bigint),
  vr.sends_lost(uuid, jsonb), vr.sends_missing(uuid), vr.recovery_due(uuid), vr_api.check_sends(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.check_sends(uuid, jsonb) TO vr_rt_gateway;
