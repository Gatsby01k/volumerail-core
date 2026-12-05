-- 0006 — Controls: tenant pause, the authority epoch, and provisioning.
--
-- Source: system architecture §5 (pause/resume, authority epoch, recovery fences); durable
-- contracts §1 (book, perimeter and account identity); security model (one login, one tenant,
-- one purpose; runtime logins are unprivileged and never owners).

-- ---------------------------------------------------------------------------------------------
-- Operations: pause
-- ---------------------------------------------------------------------------------------------

-- Pause new execution for the caller's tenant. The tenant row is taken exclusively, so the pause
-- waits for in-flight accept/dispatch/send transactions (which hold it FOR SHARE) and blocks new
-- ones until it commits. A pause never revokes committed authority: those instructions may still
-- execute, so they are returned for the operator to follow up.
CREATE FUNCTION vr_api.pause_tenant(p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  t vr.tenant; v_committed jsonb; v_held numeric; v_changed boolean := false;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a pause needs a reason';
  END IF;
  SELECT * INTO STRICT t FROM vr.tenant WHERE tenant_id = c.tenant_id FOR UPDATE;
  IF t.execution_state = 'ACTIVE' THEN
    UPDATE vr.tenant SET execution_state = 'PAUSED', paused_reason = p_reason,
           control_version = control_version + 1, updated_at = now()
     WHERE tenant_id = t.tenant_id RETURNING * INTO t;
    v_changed := true;
    PERFORM vr.emit(c.tenant_id, 'tenant.paused', 'tenant', c.tenant_id,
                    jsonb_build_object('tenant_id', c.tenant_id, 'control_version', t.control_version));
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('instruction_id', i.instruction_id, 'order_id', i.order_id,
                                               'state', i.state, 'amount', i.amount::text)
                            ORDER BY i.created_at), '[]'::jsonb)
    INTO v_committed
    FROM vr.execution_instruction i
   WHERE i.tenant_id = c.tenant_id AND i.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN');
  SELECT coalesce(sum(r.principal_amount), 0) INTO v_held
    FROM vr.reservation r WHERE r.tenant_id = c.tenant_id AND r.principal_state = 'HELD';
  RETURN jsonb_build_object('tenant_id', t.tenant_id, 'execution_state', t.execution_state,
                            'control_version', t.control_version, 'changed', v_changed,
                            'committed_unresolved', v_committed, 'held_principal', v_held::text);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Login binding
-- ---------------------------------------------------------------------------------------------

-- A runtime login may be bound only if it is an ordinary, unprivileged login that is a member of
-- exactly one purpose group (vr_rt_<purpose>), cannot become the owner or the migrator, and owns
-- nothing in this database. Used by provisioning and, once, by bootstrap for the first
-- provisioner.
CREATE FUNCTION vr.bind_login_checked(p_login name, p_tenant uuid, p_purpose text, p_person uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r pg_catalog.pg_roles; v_group text; v_other text;
BEGIN
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname = p_login;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('login %s does not exist', p_login);
  END IF;
  IF p_purpose IS NULL OR p_purpose NOT IN
     ('api', 'gateway', 'evidence', 'reconciliation', 'operations', 'finance', 'provisioning') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown purpose';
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
    INSERT INTO vr.login_binding (login_name, tenant_id, purpose, person_id) VALUES (p_login, p_tenant, p_purpose, p_person);
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = format('login %s is already bound', p_login);
    WHEN check_violation OR foreign_key_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422',
        MESSAGE = 'binding is inconsistent: provisioning has no tenant, other purposes need one, finance and operations need a person';
  END;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Provisioning (purpose 'provisioning'): identities, perimeters, books and accounts
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION vr_api.prov_create_legal_entity(p_name text, p_jurisdiction text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v_id uuid;
BEGIN
  INSERT INTO vr.legal_entity (name, jurisdiction) VALUES (p_name, p_jurisdiction) RETURNING legal_entity_id INTO v_id;
  RETURN v_id;
EXCEPTION WHEN check_violation OR not_null_violation THEN
  RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'legal entity needs a name and an ISO country code';
END $$;

CREATE FUNCTION vr_api.prov_create_party(p_kind text, p_name text, p_legal_entity_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v_id uuid;
BEGIN
  INSERT INTO vr.party (kind, name, legal_entity_id) VALUES (p_kind, p_name, p_legal_entity_id) RETURNING party_id INTO v_id;
  RETURN v_id;
EXCEPTION WHEN check_violation OR not_null_violation OR foreign_key_violation THEN
  RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'party needs a known kind, a name and an existing legal entity';
END $$;

CREATE FUNCTION vr_api.prov_create_person(p_reference text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v_id uuid;
BEGIN
  INSERT INTO vr.person (reference) VALUES (p_reference) RETURNING person_id INTO v_id;
  RETURN v_id;
EXCEPTION
  WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'person reference already exists';
  WHEN not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'person needs a reference';
END $$;

CREATE FUNCTION vr_api.prov_create_tenant(p_kind text, p_name text, p_merchant_party_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v_id uuid;
BEGIN
  IF p_kind = 'MERCHANT' AND NOT EXISTS (SELECT 1 FROM vr.party p WHERE p.party_id = p_merchant_party_id AND p.kind = 'MERCHANT') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a merchant tenant needs a merchant party';
  END IF;
  BEGIN
    INSERT INTO vr.tenant (kind, name, merchant_party_id) VALUES (p_kind, p_name, p_merchant_party_id) RETURNING tenant_id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'tenant name already exists';
    WHEN check_violation OR not_null_violation OR foreign_key_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'tenant kind and merchant party are inconsistent';
  END;
  RETURN v_id;
END $$;

CREATE FUNCTION vr_api.prov_bind_login(p_login name, p_tenant_id uuid, p_purpose text, p_person_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
BEGIN
  PERFORM vr.bind_login_checked(p_login, p_tenant_id, p_purpose, p_person_id);
END $$;

-- An external account at a named licensed processor (ADR01). One processor account, one tenant.
CREATE FUNCTION vr_api.prov_create_perimeter(p_tenant_id uuid, p_fund_holder_party_id uuid,
                                             p_processor_account_ref text, p_asset_id text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vr.tenant t WHERE t.tenant_id = p_tenant_id AND t.kind = 'MERCHANT') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a funding perimeter belongs to a merchant tenant';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.party p WHERE p.party_id = p_fund_holder_party_id AND p.kind = 'PROCESSOR') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'P0 funds are held only by a named licensed processor';
  END IF;
  IF p_processor_account_ref IS NULL OR length(p_processor_account_ref) NOT BETWEEN 3 AND 200 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'processor account reference must be 3-200 characters';
  END IF;
  BEGIN
    INSERT INTO vr.funding_perimeter (tenant_id, fund_holder_party_id, processor_account_ref, asset_id)
    VALUES (p_tenant_id, p_fund_holder_party_id, p_processor_account_ref, p_asset_id) RETURNING perimeter_id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this processor account is already a funding perimeter';
    WHEN foreign_key_violation OR not_null_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown asset';
  END;
  RETURN v_id;
END $$;

-- Accounts for every enabled chart code of the book class, each with a zero balance row.
CREATE FUNCTION vr.open_accounts(p_tenant uuid, p_book uuid, p_class text, p_subject uuid) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO vr.account (tenant_id, book_id, chart_code, account_role, subject_party_id, normal_side, floor_policy, visibility)
  SELECT p_tenant, p_book, ch.chart_code, ch.account_role, p_subject, ch.normal_side, ch.floor_policy,
         CASE WHEN ch.chart_code LIKE 'X%' OR p_class = 'CORPORATE' THEN 'PLATFORM' ELSE 'TENANT' END
    FROM vr.chart ch WHERE ch.book_class = p_class AND ch.enabled
   ORDER BY ch.chart_code;
  INSERT INTO vr.account_balance (account_id, tenant_id, book_id)
  SELECT a.account_id, a.tenant_id, a.book_id FROM vr.account a WHERE a.book_id = p_book;
$$;

-- SERVICING: memorandum of one merchant's claim at one processor perimeter. Not VolumeRail cash.
CREATE FUNCTION vr_api.prov_create_servicing_book(p_tenant_id uuid, p_recording_entity_id uuid, p_perimeter_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  t vr.tenant; f vr.funding_perimeter; v_id uuid;
BEGIN
  SELECT * INTO t FROM vr.tenant WHERE tenant_id = p_tenant_id;
  SELECT * INTO f FROM vr.funding_perimeter WHERE perimeter_id = p_perimeter_id AND tenant_id = p_tenant_id;
  IF t.tenant_id IS NULL OR f.perimeter_id IS NULL OR t.kind <> 'MERCHANT' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a servicing book needs a merchant tenant and its own funding perimeter';
  END IF;
  BEGIN
    INSERT INTO vr.book (tenant_id, book_class, recording_entity_id, merchant_party_id, perimeter_id, asset_id)
    VALUES (p_tenant_id, 'SERVICING', p_recording_entity_id, t.merchant_party_id, f.perimeter_id, f.asset_id)
    RETURNING book_id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this funding perimeter already has a servicing book';
    WHEN foreign_key_violation OR not_null_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown recording entity';
  END;
  PERFORM vr.open_accounts(p_tenant_id, v_id, 'SERVICING', t.merchant_party_id);
  RETURN v_id;
END $$;

-- CORPORATE: VolumeRail's own books (founder funding, service invoices). Platform tenant only.
CREATE FUNCTION vr_api.prov_create_corporate_book(p_tenant_id uuid, p_recording_entity_id uuid, p_asset_id text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vr.tenant t WHERE t.tenant_id = p_tenant_id AND t.kind = 'PLATFORM') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a corporate book belongs to the platform tenant';
  END IF;
  BEGIN
    INSERT INTO vr.book (tenant_id, book_class, recording_entity_id, asset_id)
    VALUES (p_tenant_id, 'CORPORATE', p_recording_entity_id, p_asset_id) RETURNING book_id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this recording entity already has a corporate book in this asset';
    WHEN foreign_key_violation OR not_null_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown recording entity or asset';
  END;
  PERFORM vr.open_accounts(p_tenant_id, v_id, 'CORPORATE', NULL);
  RETURN v_id;
END $$;

-- Advance the global authority epoch (recovery or release cut-over). Waits for every in-flight
-- command that holds the epoch FOR SHARE; afterwards every older undispatched instruction is
-- fenced and no older dispatch commitment can obtain a send authorization.
CREATE FUNCTION vr_api.prov_advance_epoch() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v_epoch bigint;
BEGIN
  UPDATE vr.authority_epoch SET current_epoch = current_epoch + 1, changed_at = clock_timestamp()
  RETURNING current_epoch INTO v_epoch;
  RETURN v_epoch;
END $$;

-- Test fixture only. Production resume needs an approved operations workflow that P0 does not
-- implement; it is provisioning-only here so tests can exercise pause → resume.
CREATE FUNCTION vr_api.prov_resume_tenant(p_tenant_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); t vr.tenant;
BEGIN
  SELECT * INTO t FROM vr.tenant WHERE tenant_id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown tenant';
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
