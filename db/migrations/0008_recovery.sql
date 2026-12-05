-- 0008 — Restore from backup: recovery epoch, dispatch-receipt reconstruction, and a fence on
-- restored holds.
--
-- Source: runbook RB05; system architecture §10 (independent dispatch receipts: "after restore,
-- all post-backup receipts are treated as potentially sent"); §5 retry table ("recovery from
-- backup: new epoch, disabled execution, external replay/reconciliation, account-by-account
-- release"); validation strategy (the bounded snapshot-gap proof).
--
-- A restored database cannot tell whether an instruction it holds as PREPARED was dispatched
-- after the backup. The instruction's identity (order, instruction, provider execution id) was
-- persisted at acceptance, so it survives the backup. Its dispatch commitment and its result may
-- be lost. So:
--   1. prov_begin_recovery allocates a new authority epoch and pauses every tenant. Older
--      instructions can no longer be dispatched or sent: the epoch fences them.
--   2. While the recovery's receipt inventory is open, a hold from before the recovery epoch is
--      not released: not by expiry and not by the merchant's cancel. It may already be with the
--      provider. Execution evidence for such an instruction waits for its receipt: the
--      observation stays recorded and is recognised after the reconstruction.
--   3. reconstruct_dispatch takes one receipt from the independent receipt store. Suppose the
--      restored database holds the receipt's identity. Then the dispatch commitment is rebuilt
--      under the original ids and the original recognition key (dispatch:<instruction id>), with
--      the journal commit_dispatch posts. The instruction becomes UNKNOWN: possibly sent,
--      waiting for external evidence. That evidence then resolves it as this order's execution
--      or no-execution.
--   4. Some receipts cannot be rebuilt: the restored database lacks the identity (an order
--      accepted after the backup), or the receipt contradicts it. Such a receipt is recorded,
--      freezes the funding perimeter and opens an incident. It stays fail-closed pending an
--      approved reconstruction, which P0 does not implement.
--   5. The inventory completes only with the number of receipts the store listed for the gap,
--      once every one of them has been presented. Until then no tenant resumes. Afterwards a
--      restored hold without a receipt is known never to have been sent and may be released.
--      Tenants then resume one by one.
--
-- Not covered: lost receipt history, key loss, missing configuration and infrastructure
-- restore. A receipt whose perimeter or tenant the restored database lacks cannot be presented,
-- so the inventory cannot complete and every tenant stays paused.

-- ---------------------------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------------------------

-- One restore. Global like the authority epoch; read only inside kernel functions.
CREATE TABLE vr.recovery (
  recovery_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recovery_epoch  bigint NOT NULL UNIQUE CHECK (recovery_epoch > 1),
  reason          text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  declared_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  declared_by     name NOT NULL DEFAULT session_user,
  listed_receipts integer CHECK (listed_receipts >= 0),
  completed_at    timestamptz,
  completed_by    name,
  CHECK ((completed_at IS NULL) = (completed_by IS NULL) AND (completed_at IS NULL) = (listed_receipts IS NULL))
);
-- At most one receipt inventory is open.
CREATE UNIQUE INDEX recovery_one_open ON vr.recovery ((true)) WHERE completed_at IS NULL;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.recovery FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('once:listed_receipts', 'once:completed_at', 'once:completed_by');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.recovery FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- A dispatch receipt presented during a recovery. It records the identities as the receipt
-- names them: they need not exist in the restored database, which is the point.
CREATE TABLE vr.recovery_receipt (
  receipt_id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recovery_id           uuid NOT NULL REFERENCES vr.recovery,
  tenant_id             uuid NOT NULL REFERENCES vr.tenant,
  book_id               uuid NOT NULL,
  perimeter_id          uuid NOT NULL,
  receipt_ref           text NOT NULL CHECK (length(receipt_ref) BETWEEN 1 AND 200),
  order_id              uuid NOT NULL,
  instruction_id        uuid NOT NULL,
  provider_execution_id uuid NOT NULL,
  amount                numeric(38,0) NOT NULL CHECK (amount > 0),
  payload_digest        text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  authorization_epoch   bigint NOT NULL CHECK (authorization_epoch > 0),
  outcome               text NOT NULL CHECK (outcome IN ('RECONSTRUCTED', 'ALREADY_RECORDED', 'MISSING_IDENTITY', 'CONFLICT')),
  journal_id            uuid,
  payload_hash          text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  recorded_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by           name NOT NULL DEFAULT session_user,
  UNIQUE (recovery_id, tenant_id, receipt_ref),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  FOREIGN KEY (tenant_id, perimeter_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id),
  FOREIGN KEY (tenant_id, book_id, journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  CHECK ((outcome = 'RECONSTRUCTED') = (journal_id IS NOT NULL))
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.recovery_receipt FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.recovery_receipt FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The calling tenant writes and reads its own receipts. The provisioner, acting as the recovery
-- authority, reads them all to complete the inventory and never writes one.
ALTER TABLE vr.recovery_receipt ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.recovery_receipt FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()) OR (SELECT vr.rls_is_provisioner()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));

REVOKE ALL ON vr.recovery, vr.recovery_receipt FROM PUBLIC;
GRANT SELECT ON vr.recovery_receipt TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                       vr_rt_operations, vr_rt_finance;

-- ---------------------------------------------------------------------------------------------
-- The fence
-- ---------------------------------------------------------------------------------------------

-- True while a recovery's receipt inventory is open and the authority predates it: the
-- instruction came from the backup and may have been dispatched after it.
CREATE FUNCTION vr.restored_pending_inventory(p_authorization_epoch bigint) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM vr.recovery r
                  WHERE r.completed_at IS NULL AND r.recovery_epoch > p_authorization_epoch)
$$;

-- Shared release of a pre-dispatch hold (cancel before dispatch, hold expiry), now fenced.
CREATE OR REPLACE FUNCTION vr.release_precommit(p_tenant uuid, p_book uuid, p_instruction uuid, p_event text) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  v_total numeric; v_journal uuid;
BEGIN
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  IF vr.restored_pending_inventory(v_ins.authorization_epoch) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'this hold was restored from a backup and may have been dispatched after it; it stays reserved until '
                'the recovery''s dispatch-receipt inventory is complete';
  END IF;
  v_total := v_res.principal_amount + v_res.fee_cap;
  v_journal := vr.post_journal(p_tenant, p_book, 'R05', 'release:' || v_ins.instruction_id,
    ARRAY['P100', 'M220', 'P120', 'M200'], ARRAY['D', 'D', 'C', 'C'],
    ARRAY[v_total, v_total, v_total, v_total], p_order => v_order.order_id);
  UPDATE vr.execution_instruction SET state = 'CANCELLED_BEFORE_DISPATCH', terminal_at = now(), updated_at = now()
   WHERE instruction_id = v_ins.instruction_id;
  UPDATE vr.reservation SET principal_state = 'RELEASED', fee_state = 'RESOLVED', fee_consumed = 0,
         fee_released = v_res.fee_cap, fee_excess = 0, principal_journal_id = v_journal, fee_journal_id = v_journal,
         updated_at = now()
   WHERE reservation_id = v_res.reservation_id;
  UPDATE vr.payment_order SET state = 'CANCELLED', updated_at = now() WHERE order_id = v_order.order_id;
  IF v_order.direction = 'REFUND' THEN
    UPDATE vr.collection SET refund_allocated = refund_allocated - v_order.amount, updated_at = now()
     WHERE collection_id = v_order.refund_of_collection_id;
  END IF;
  PERFORM vr.emit(p_tenant, p_event, 'payment_order', v_order.order_id,
                  jsonb_build_object('order_id', v_order.order_id, 'state', 'CANCELLED', 'journal_id', v_journal));
  RETURN v_journal;
END $$;

-- Execution recognition, unchanged except for one branch: evidence for a restored PREPARED
-- instruction waits for its receipt instead of becoming an undispatched-identity exception.
CREATE OR REPLACE FUNCTION vr_api.recognize_execution(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; v_ins vr.execution_instruction; v_res vr.reservation; v_order vr.payment_order;
  m vr.external_movement; v_instruction uuid; v_journal uuid; v_outcome text;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'EXECUTED');
  SELECT i.instruction_id INTO v_instruction FROM vr.execution_instruction i
  WHERE i.tenant_id = c.tenant_id AND i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id;
  IF v_instruction IS NOT NULL THEN
    v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
    IF v_book.asset_id <> o.asset_id THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'observation asset does not match the instruction';
    END IF;
    SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
    SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;
    SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  ELSE
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
  END IF;

  m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'DEBIT', o.amount, v_instruction);
  IF m.movement_ref IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'classification', m.classification,
                              'journal_id', m.journal_id, 'order_id', v_order.order_id, 'replayed', true);
  END IF;

  IF v_instruction IS NULL THEN
    v_outcome := 'UNKNOWN_IDENTITY_DEBIT';
  ELSIF v_ins.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') AND v_res.principal_state = 'IN_FLIGHT' THEN
    IF o.amount = v_ins.amount THEN
      v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J07', 'execution:' || v_ins.instruction_id,
        ARRAY['M230', 'P130'], ARRAY['D', 'C'], ARRAY[o.amount, o.amount],
        p_order => v_order.order_id, p_evidence_ref => o.observation_id::text);
      UPDATE vr.execution_instruction SET state = 'EXECUTED', terminal_at = now(), updated_at = now()
       WHERE instruction_id = v_ins.instruction_id;
      UPDATE vr.reservation SET principal_state = 'CONSUMED', principal_journal_id = v_journal, updated_at = now()
       WHERE reservation_id = v_res.reservation_id;
      UPDATE vr.payment_order SET state = 'EXECUTED', updated_at = now() WHERE order_id = v_order.order_id;
      INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                        classification, first_observation_id, journal_id)
      VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_ins.instruction_id,
              'EXECUTION', o.observation_id, v_journal);
      PERFORM vr.emit(c.tenant_id, 'order.executed', 'payment_order', v_order.order_id,
                      jsonb_build_object('order_id', v_order.order_id, 'journal_id', v_journal));
      RETURN jsonb_build_object('outcome', 'EXECUTED', 'journal_id', v_journal, 'order_id', v_order.order_id, 'replayed', false);
    END IF;
    v_outcome := 'AMOUNT_MISMATCH';
  ELSIF v_ins.state = 'EXECUTED' THEN
    v_outcome := 'EXTRA_DEBIT';
  ELSIF v_ins.state = 'NO_EXECUTION_PROVEN' THEN
    v_outcome := 'CONTRADICTS_NO_EXECUTION';
  ELSIF v_ins.state = 'PREPARED' AND vr.restored_pending_inventory(v_ins.authorization_epoch) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'this instruction was restored from a backup: its dispatch receipt is reconstructed first, then this '
                'evidence is recognised (the observation stays recorded)';
  ELSE
    v_outcome := 'UNDISPATCHED_IDENTITY_DEBIT';
  END IF;

  v_journal := vr.external_debit_exception(c.tenant_id, v_book.book_id, o.amount,
    'exception:' || o.perimeter_id || ':' || o.movement_ref, v_outcome, v_order.order_id, o.observation_id);
  IF v_order.order_id IS NOT NULL THEN
    UPDATE vr.payment_order SET has_financial_exception = true, updated_at = now() WHERE order_id = v_order.order_id;
    IF v_outcome = 'CONTRADICTS_NO_EXECUTION' AND v_order.direction = 'REFUND' THEN
      UPDATE vr.collection SET contradiction_flag = true, updated_at = now()
       WHERE collection_id = v_order.refund_of_collection_id;
    END IF;
  END IF;
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id, instruction_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'DEBIT', o.amount, o.asset_id, v_instruction,
          'EXCEPTION', o.observation_id, v_journal);
  RETURN jsonb_build_object('outcome', v_outcome, 'journal_id', v_journal, 'order_id', v_order.order_id,
                            'book_frozen', true, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Commands
-- ---------------------------------------------------------------------------------------------

-- Declare a restore. Provisioning stands in for the independently controlled recovery
-- authority. The epoch row is taken exclusively first, so the declaration waits for every
-- in-flight command (they hold the epoch FOR SHARE) and blocks new ones until it commits.
CREATE FUNCTION vr_api.prov_begin_recovery(p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  v_epoch bigint; v_recovery uuid; v_tenant uuid; v_version bigint; v_paused integer := 0;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a recovery needs a reason';
  END IF;
  UPDATE vr.authority_epoch SET current_epoch = current_epoch + 1, changed_at = clock_timestamp()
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

-- Present one receipt from the independent receipt store (reconciliation, during an open
-- recovery). The receipt names the identities that the gateway was authorised to send.
CREATE FUNCTION vr_api.reconstruct_dispatch(
  p_receipt_ref text, p_perimeter_id uuid, p_order_id uuid, p_instruction_id uuid,
  p_provider_execution_id uuid, p_amount text, p_payload_digest text, p_authorization_epoch bigint
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  v_recovery vr.recovery; v_amount numeric; v_hash text; v_prior vr.recovery_receipt; v_book vr.book;
  v_instruction uuid; v_ins vr.execution_instruction; v_order vr.payment_order; v_outcome text; v_journal uuid;
BEGIN
  IF p_receipt_ref IS NULL OR length(p_receipt_ref) NOT BETWEEN 1 AND 200 OR p_perimeter_id IS NULL
     OR p_order_id IS NULL OR p_instruction_id IS NULL OR p_provider_execution_id IS NULL
     OR p_payload_digest IS NULL OR p_payload_digest !~ '^[0-9a-f]{64}$'
     OR p_authorization_epoch IS NULL OR p_authorization_epoch < 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a dispatch receipt names its reference, perimeter, order, instruction, provider execution id, '
                'amount, payload digest and authority epoch';
  END IF;
  v_amount := vr.parse_amount(p_amount);

  -- Lock order: epoch → recovery → tenant → book → order → reservation → instruction.
  PERFORM vr.lock_epoch();
  SELECT * INTO v_recovery FROM vr.recovery WHERE completed_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'no recovery is open; dispatch receipts are reconstructed only during one';
  END IF;
  IF p_authorization_epoch >= v_recovery.recovery_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a receipt from before the recovery names an older authority epoch';
  END IF;
  PERFORM vr.lock_tenant(c.tenant_id);
  IF NOT EXISTS (SELECT 1 FROM vr.funding_perimeter f WHERE f.perimeter_id = p_perimeter_id AND f.tenant_id = c.tenant_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'the receipt''s funding perimeter is not in the caller''s scope';
  END IF;

  -- Any instruction the receipt could mean: by its own id, its order, or its provider identity.
  SELECT i.instruction_id INTO v_instruction FROM vr.execution_instruction i
   WHERE i.tenant_id = c.tenant_id
     AND (i.instruction_id = p_instruction_id OR i.order_id = p_order_id
          OR (i.perimeter_id = p_perimeter_id AND i.provider_execution_id = p_provider_execution_id))
   ORDER BY (i.instruction_id = p_instruction_id) DESC, i.created_at
   LIMIT 1;
  IF v_instruction IS NULL THEN
    SELECT * INTO STRICT v_book FROM vr.book
     WHERE tenant_id = c.tenant_id AND perimeter_id = p_perimeter_id AND book_class = 'SERVICING' FOR UPDATE;
  ELSE
    v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
    SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;
    SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = v_ins.order_id;
  END IF;

  v_hash := vr.digest(jsonb_build_object(
    'perimeter_id', p_perimeter_id, 'order_id', p_order_id, 'instruction_id', p_instruction_id,
    'provider_execution_id', p_provider_execution_id, 'amount', v_amount::text,
    'payload_digest', p_payload_digest, 'authorization_epoch', p_authorization_epoch));
  SELECT * INTO v_prior FROM vr.recovery_receipt
   WHERE recovery_id = v_recovery.recovery_id AND tenant_id = c.tenant_id AND receipt_ref = p_receipt_ref;
  IF FOUND THEN
    IF v_prior.payload_hash <> v_hash THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'receipt reference was presented with different content';
    END IF;
    RETURN jsonb_build_object('outcome', v_prior.outcome, 'receipt_id', v_prior.receipt_id, 'order_id', v_prior.order_id,
                              'instruction_id', v_prior.instruction_id, 'journal_id', v_prior.journal_id, 'replayed', true);
  END IF;

  IF v_instruction IS NULL THEN
    v_outcome := 'MISSING_IDENTITY';  -- e.g. an order accepted after the backup
  ELSIF v_ins.instruction_id <> p_instruction_id OR v_ins.order_id <> p_order_id
        OR v_ins.perimeter_id <> p_perimeter_id OR v_ins.provider_execution_id <> p_provider_execution_id
        OR v_ins.amount <> v_amount OR v_ins.payload_digest <> p_payload_digest
        OR v_ins.authorization_epoch <> p_authorization_epoch
        OR v_ins.state = 'CANCELLED_BEFORE_DISPATCH' THEN
    v_outcome := 'CONFLICT';          -- the receipt contradicts what the backup holds
  ELSIF v_ins.state = 'PREPARED' THEN
    v_outcome := 'RECONSTRUCTED';
  ELSE
    v_outcome := 'ALREADY_RECORDED';  -- the backup already holds the dispatch commitment
  END IF;

  IF v_outcome = 'RECONSTRUCTED' THEN
    -- Exactly the journal commit_dispatch posts, under its original recognition key: if the lost
    -- original ever reappears it is the same journal (same key, same payload), never a second one.
    v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J06', 'dispatch:' || v_ins.instruction_id,
      ARRAY['P130', 'M220', 'P120', 'M230'], ARRAY['D', 'D', 'C', 'C'],
      ARRAY[v_ins.amount, v_ins.amount, v_ins.amount, v_ins.amount],
      p_order => v_order.order_id, p_evidence_ref => 'dispatch-receipt:' || p_receipt_ref);
    UPDATE vr.execution_instruction SET state = 'DISPATCH_COMMITTED', dispatch_committed_at = now(),
           dispatch_journal_id = v_journal, updated_at = now()
     WHERE instruction_id = v_ins.instruction_id;
    UPDATE vr.execution_instruction SET state = 'UNKNOWN', updated_at = now() WHERE instruction_id = v_ins.instruction_id;
    UPDATE vr.reservation SET principal_state = 'IN_FLIGHT', updated_at = now() WHERE reservation_id = v_ins.reservation_id;
    UPDATE vr.payment_order SET state = 'DISPATCH_COMMITTED', updated_at = now() WHERE order_id = v_order.order_id;
    UPDATE vr.payment_order SET state = 'UNKNOWN', updated_at = now() WHERE order_id = v_order.order_id;
    PERFORM vr.emit(c.tenant_id, 'order.unknown', 'payment_order', v_order.order_id,
                    jsonb_build_object('order_id', v_order.order_id, 'state', 'UNKNOWN',
                                       'reconstructed_from', p_receipt_ref, 'recovery_id', v_recovery.recovery_id));
  ELSIF v_outcome IN ('MISSING_IDENTITY', 'CONFLICT') THEN
    PERFORM vr.freeze_book(v_book.book_id, 'RECOVERY_' || v_outcome);
    INSERT INTO vr.financial_incident (tenant_id, book_id, kind, order_id, amount)
    VALUES (c.tenant_id, v_book.book_id, 'RECOVERY_' || v_outcome, v_order.order_id, v_amount);
    PERFORM vr.emit(c.tenant_id, 'incident.recovery_receipt', 'book', v_book.book_id,
                    jsonb_build_object('book_id', v_book.book_id, 'kind', v_outcome, 'receipt_ref', p_receipt_ref,
                                       'order_id', p_order_id, 'provider_execution_id', p_provider_execution_id,
                                       'amount', v_amount::text, 'recovery_id', v_recovery.recovery_id));
  END IF;

  INSERT INTO vr.recovery_receipt (recovery_id, tenant_id, book_id, perimeter_id, receipt_ref, order_id, instruction_id,
                                   provider_execution_id, amount, payload_digest, authorization_epoch, outcome,
                                   journal_id, payload_hash)
  VALUES (v_recovery.recovery_id, c.tenant_id, v_book.book_id, p_perimeter_id, p_receipt_ref, p_order_id, p_instruction_id,
          p_provider_execution_id, v_amount, p_payload_digest, p_authorization_epoch, v_outcome, v_journal, v_hash)
  RETURNING * INTO v_prior;
  RETURN jsonb_build_object('outcome', v_outcome, 'receipt_id', v_prior.receipt_id, 'order_id', p_order_id,
                            'instruction_id', p_instruction_id, 'journal_id', v_journal,
                            'book_frozen', v_outcome IN ('MISSING_IDENTITY', 'CONFLICT'), 'replayed', false);
END $$;

-- Declare the receipt inventory complete. Provisioning stands in for the recovery authority and
-- its finance/security check. p_listed_receipts is the number of receipts that the independent
-- store listed for the gap; every one must have been presented. Afterwards a restored hold
-- without a receipt is known never to have been sent and may be released, and tenants may
-- resume one by one. A perimeter frozen by the inventory stays frozen: its gap needs an approved
-- reconstruction.
CREATE FUNCTION vr_api.prov_complete_recovery_inventory(p_recovery_id uuid, p_listed_receipts integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  v_recovery vr.recovery; v_presented integer; v_outcomes jsonb;
BEGIN
  SELECT * INTO v_recovery FROM vr.recovery WHERE recovery_id = p_recovery_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown recovery';
  END IF;
  IF p_listed_receipts IS NULL OR p_listed_receipts < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'the inventory names how many receipts the store listed';
  END IF;
  IF v_recovery.completed_at IS NOT NULL THEN
    IF v_recovery.listed_receipts <> p_listed_receipts THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the inventory was completed with a different receipt count';
    END IF;
    RETURN jsonb_build_object('recovery_id', p_recovery_id, 'listed_receipts', p_listed_receipts,
                              'completed_at', v_recovery.completed_at, 'replayed', true);
  END IF;
  SELECT count(*)::integer INTO v_presented FROM vr.recovery_receipt WHERE recovery_id = p_recovery_id;
  SELECT coalesce(jsonb_object_agg(outcome, n), '{}'::jsonb) INTO v_outcomes
    FROM (SELECT outcome, count(*) AS n FROM vr.recovery_receipt WHERE recovery_id = p_recovery_id GROUP BY outcome) s;
  IF v_presented <> p_listed_receipts THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('the receipt store listed %s receipts for the gap and %s were presented; the inventory stays open',
                       p_listed_receipts, v_presented);
  END IF;
  UPDATE vr.recovery SET listed_receipts = p_listed_receipts, completed_at = clock_timestamp(), completed_by = session_user
   WHERE recovery_id = p_recovery_id RETURNING * INTO v_recovery;
  RETURN jsonb_build_object('recovery_id', p_recovery_id, 'listed_receipts', p_listed_receipts, 'outcomes', v_outcomes,
                            'completed_at', v_recovery.completed_at, 'replayed', false);
END $$;

-- Test fixture resume (see 0006), now refused while a recovery's receipt inventory is open.
CREATE OR REPLACE FUNCTION vr_api.prov_resume_tenant(p_tenant_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); t vr.tenant;
BEGIN
  SELECT * INTO t FROM vr.tenant WHERE tenant_id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown tenant';
  END IF;
  IF EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'a recovery is open: no tenant resumes before its dispatch-receipt inventory is complete';
  END IF;
  IF t.execution_state = 'PAUSED' THEN
    UPDATE vr.tenant SET execution_state = 'ACTIVE', paused_reason = NULL, control_version = control_version + 1,
           updated_at = now()
     WHERE tenant_id = p_tenant_id RETURNING * INTO t;
    PERFORM vr.emit(p_tenant_id, 'tenant.resumed', 'tenant', p_tenant_id,
                    jsonb_build_object('tenant_id', p_tenant_id, 'control_version', t.control_version));
  END IF;
  RETURN jsonb_build_object('tenant_id', t.tenant_id, 'execution_state', t.execution_state,
                            'control_version', t.control_version);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, each command is executable by exactly one purpose group; nothing new is
-- executable by PUBLIC. CREATE OR REPLACE keeps the grants of the functions it replaces.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr.restored_pending_inventory(bigint),
                           vr_api.prov_begin_recovery(text),
                           vr_api.reconstruct_dispatch(text, uuid, uuid, uuid, uuid, text, text, bigint),
                           vr_api.prov_complete_recovery_inventory(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.prov_begin_recovery(text), vr_api.prov_complete_recovery_inventory(uuid, integer)
  TO vr_rt_provisioning;
GRANT EXECUTE ON FUNCTION vr_api.reconstruct_dispatch(text, uuid, uuid, uuid, uuid, text, text, bigint)
  TO vr_rt_reconciliation;
