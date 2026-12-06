-- 0023 — A checker scope apart from the payout scope. Approving a payout under review needs the checker
-- scope; the payout scope keeps making payouts. Only a person's login holds the checker scope.
--
-- Source: the roles, "merchant payout maker, merchant payout checker", and "A principal can hold
-- compatible roles, but cannot approve their own high-impact proposal"; team and roles, "Granting
-- payout/checker/admin rights requires step-up and audit; no shared login"; the payout workflow,
-- "high-value/new beneficiary per policy requires checker and challenge tied to digest".
--
-- Since 0022 approving a payout needed the payout scope. Every person who checked payouts could make
-- them too, and every person's key that made payouts could check the payouts of another maker: two
-- makers' keys, stolen or in collusion, made and approved each other's payouts.
--
--   * A fourth scope, checker: approve_payout needs it in place of the payout scope. The payout scope
--     keeps register_beneficiary, accept_payout and cancelling a payout. A checker alone neither
--     registers, makes nor cancels a payout.
--   * Only a person's login holds the checker scope. Binding refuses it to a login without a person
--     (VR422), and a table constraint refuses it whoever writes the binding. A service login never could
--     approve (0016); now it cannot hold the right either, and the scope check refuses its approval first
--     (VR403).
--   * A person may hold both scopes, as compatible roles; approving their own payout stays refused
--     (maker and checker are different people, 0016).
--   * A person's api login that held the payout scope before this migration could approve: it keeps
--     that, now as the checker scope, and its record says so ('migrated'). A login without a person
--     could not approve, and gains nothing.
--   * Scopes are still only narrowed (0022): removing the checker scope takes effect at once and waits
--     for the login's approvals in flight.
--
-- What already held, unchanged: a payout under review goes out only with an approval of its exact
-- instruction digest by a person other than its maker, before its hold runs out and while its tenant
-- and book are open (0016).
--
-- Not here: step-up authentication when the checker scope is granted; a checker rejecting a payout under
-- review (a payout nobody approves is never dispatched, and once its hold runs out it can no longer be
-- approved); rights within the staff purposes, each of which is one purpose already.

-- ---------------------------------------------------------------------------------------------
-- The checker scope, on the binding and in its record
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr.api_scopes(p_scopes text[]) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_scopes text[];
BEGIN
  IF p_scopes IS NULL OR array_position(p_scopes, NULL) IS NOT NULL
     OR NOT (p_scopes <@ ARRAY['read', 'collection', 'payout', 'checker']) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'scopes are a list of read, collection, payout and checker';
  END IF;
  SELECT coalesce(array_agg(DISTINCT s ORDER BY s), ARRAY[]::text[]) INTO v_scopes FROM unnest(p_scopes) AS s;
  RETURN v_scopes;
END $$;

ALTER TABLE vr.login_binding
  DROP CONSTRAINT login_binding_scopes_known,
  ADD CONSTRAINT login_binding_scopes_known CHECK (scopes <@ ARRAY['checker', 'collection', 'payout', 'read']::text[]),
  -- A payout checker is a person (0016): only a person's login holds the checker scope.
  ADD CONSTRAINT login_binding_checker_person
    CHECK (person_id IS NOT NULL OR NOT coalesce('checker' = ANY (scopes), false));
ALTER TABLE vr.login_scope_change
  DROP CONSTRAINT login_scope_change_scopes_check,
  ADD CONSTRAINT login_scope_change_scopes_check CHECK (scopes <@ ARRAY['checker', 'collection', 'payout', 'read']::text[]);

-- A person's api login with the payout scope could approve before this migration: it keeps that as the
-- checker scope. The binding's triggers refuse a wider scope list and would record a narrowing, so they
-- stand aside for this one statement, and the record says 'migrated'. The migration is one transaction.
ALTER TABLE vr.login_binding DISABLE TRIGGER scopes_narrowed_only;
ALTER TABLE vr.login_binding DISABLE TRIGGER scopes_recorded;
UPDATE vr.login_binding SET scopes = vr.api_scopes(scopes || ARRAY['checker'])
 WHERE purpose = 'api' AND person_id IS NOT NULL AND 'payout' = ANY (scopes);
INSERT INTO vr.login_scope_change (login_name, change, scopes)
SELECT login_name, 'migrated', scopes FROM vr.login_binding WHERE 'checker' = ANY (scopes) ORDER BY login_name;
ALTER TABLE vr.login_binding ENABLE TRIGGER scopes_narrowed_only;
ALTER TABLE vr.login_binding ENABLE TRIGGER scopes_recorded;

-- Binding as in 0022, and only a person's login holds the checker scope. The table constraint stands
-- behind the check and is reported as the same refusal.
CREATE OR REPLACE FUNCTION vr.bind_login_checked(p_login name, p_tenant uuid, p_purpose text, p_person uuid,
                                                 p_scopes text[] DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r pg_catalog.pg_roles; v_group text; v_other text; v_scopes text[]; v_constraint text;
BEGIN
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname = p_login;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('login %s does not exist', p_login);
  END IF;
  IF p_purpose IS NULL OR p_purpose NOT IN
     ('api', 'gateway', 'evidence', 'reconciliation', 'operations', 'finance', 'provisioning') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown purpose';
  END IF;
  IF p_purpose = 'api' THEN
    -- Narrow unless named: a login bound without naming scopes may only read.
    v_scopes := vr.api_scopes(coalesce(p_scopes, ARRAY['read']));
    IF cardinality(v_scopes) = 0 THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'an api login needs at least one scope';
    END IF;
    -- A payout checker is a person: only a person's login holds the checker scope.
    IF 'checker' = ANY (v_scopes) AND p_person IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'only a person''s login holds the checker scope';
    END IF;
  ELSIF p_scopes IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('only an api login has scopes, not a %s login', p_purpose);
  END IF;
  IF NOT r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403',
      MESSAGE = 'a runtime login must be an ordinary login without SUPERUSER, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION';
  END IF;
  IF pg_catalog.pg_has_role(p_login, 'vr_owner', 'MEMBER') OR pg_catalog.pg_has_role(p_login, 'vr_migrator', 'MEMBER') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'a runtime login may not be able to act as the owner or the migrator';
  END IF;
  v_group := 'vr_rt_' || p_purpose;
  IF NOT pg_catalog.pg_has_role(p_login, v_group, 'MEMBER') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = format('login must be a member of %s', v_group);
  END IF;
  SELECT string_agg(g.rolname, ', ') INTO v_other FROM pg_catalog.pg_roles g
   WHERE g.rolname LIKE 'vr\_rt\_%' AND g.rolname <> v_group AND pg_catalog.pg_has_role(p_login, g.oid, 'MEMBER');
  IF v_other IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = format('a login serves exactly one purpose; also a member of %s', v_other);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relowner = r.oid)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE proowner = r.oid)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspowner = r.oid) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'a runtime login may not own database objects';
  END IF;
  BEGIN
    INSERT INTO vr.login_binding (login_name, tenant_id, purpose, person_id, scopes)
    VALUES (p_login, p_tenant, p_purpose, p_person, v_scopes);
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = format('login %s is already bound', p_login);
    WHEN check_violation OR foreign_key_violation THEN
      -- The table's own constraint, reported as the refusal it backs.
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint = 'login_binding_checker_person' THEN
        RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'only a person''s login holds the checker scope';
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'VR422',
        MESSAGE = 'binding is inconsistent: provisioning has no tenant, other purposes need one, finance and operations need a person';
  END;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Approving a payout needs the checker scope
-- ---------------------------------------------------------------------------------------------

-- The body as in 0022, with the checker scope in place of the payout scope.
CREATE OR REPLACE FUNCTION vr_api.approve_payout(p_instruction_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('checker');
  v_epoch bigint; v_tenant vr.tenant; v_book vr.book; v_res vr.reservation; v_ins vr.execution_instruction;
  r vr.payout_review; v_constraint text;
BEGIN
  IF c.person_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR401',
      MESSAGE = 'a payout checker is a person; a service login may not approve a payout';
  END IF;
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);
  SELECT * INTO r FROM vr.payout_review WHERE instruction_id = p_instruction_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'this payout needs no checker';
  END IF;
  IF r.approved_at IS NOT NULL THEN
    RETURN jsonb_build_object('instruction_id', r.instruction_id, 'order_id', r.order_id,
                              'approved_digest', r.approved_digest, 'approved_at', r.approved_at, 'replayed', true);
  END IF;
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = p_instruction_id;
  SELECT * INTO STRICT v_res FROM vr.reservation WHERE reservation_id = v_ins.reservation_id;

  IF v_ins.state <> 'PREPARED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('only a prepared payout can be approved, not %s', v_ins.state);
  END IF;
  IF c.person_id = r.maker_person_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
  END IF;
  IF now() >= v_res.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR410', MESSAGE = 'the payout''s pre-dispatch hold has expired; it can no longer be approved';
  END IF;
  IF p_payload_digest IS DISTINCT FROM v_ins.payload_digest OR vr.digest(v_ins.payload) <> v_ins.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the instruction';
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  IF v_ins.authorization_epoch <> v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('instruction was prepared under authority epoch %s; current epoch is %s', v_ins.authorization_epoch, v_epoch);
  END IF;

  BEGIN
    UPDATE vr.payout_review SET approved_digest = p_payload_digest, checker_login = session_user,
           checker_person_id = c.person_id, approved_at = clock_timestamp()
     WHERE instruction_id = p_instruction_id
    RETURNING * INTO r;
  EXCEPTION WHEN check_violation THEN
    -- The table's own constraints, reported as the refusals they back.
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'payout_review_independent' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
    ELSIF v_constraint = 'payout_review_approval' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR401',
        MESSAGE = 'a payout checker is a person; a service login may not approve a payout';
    END IF;
    RAISE;
  END;
  PERFORM vr.emit(c.tenant_id, 'payout.approved', 'payment_order', r.order_id,
                  jsonb_build_object('order_id', r.order_id, 'instruction_id', r.instruction_id));
  RETURN jsonb_build_object('instruction_id', r.instruction_id, 'order_id', r.order_id,
                            'approved_digest', r.approved_digest, 'approved_at', r.approved_at, 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vr.login_binding WHERE 'checker' = ANY (scopes) AND person_id IS NULL) THEN
    RAISE EXCEPTION '0023: a login without a person holds the checker scope';
  END IF;
  IF EXISTS (SELECT 1 FROM vr.login_binding
              WHERE purpose = 'api' AND person_id IS NOT NULL AND 'payout' = ANY (scopes)
                AND NOT ('checker' = ANY (scopes))) THEN
    RAISE EXCEPTION '0023: a person''s payout login lost the approval it had';
  END IF;
  IF (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'vr.login_binding'::regclass AND NOT tgisinternal
         AND tgname IN ('scopes_narrowed_only', 'scopes_recorded') AND tgenabled = 'O') <> 2 THEN
    RAISE EXCEPTION '0023: the binding''s scope triggers are not enabled';
  END IF;
  IF pg_get_functiondef('vr_api.approve_payout(uuid,text)'::regprocedure) NOT LIKE '%vr.require_api_scope(''checker'')%' THEN
    RAISE EXCEPTION '0023: approve_payout does not check the checker scope';
  END IF;
END $$;
