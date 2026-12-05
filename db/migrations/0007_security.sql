-- 0007 — Security: forced row-level security on every tenant-scoped table, least-privilege grants
-- to the runtime purpose groups, and checks that fail the migration if the model is violated.
--
-- Runtime purpose groups (created by bootstrap, NOLOGIN): vr_rt_api, vr_rt_gateway,
-- vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations, vr_rt_finance, vr_rt_provisioning.
-- A runtime login is a member of exactly one of them and is bound to one tenant and purpose.
--
-- FORCE applies the policies to the owner as well, so even SECURITY DEFINER kernel functions see
-- only the calling login's tenant (session_user is unchanged inside them). Referential integrity
-- checks bypass row security by design.

-- ---------------------------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE t text;
BEGIN
  -- Financial and operational facts: the calling tenant only.
  FOREACH t IN ARRAY ARRAY['journal', 'entry', 'financial_incident', 'beneficiary_version', 'idempotency',
                           'observation', 'external_movement', 'collection', 'payment_order', 'reservation',
                           'execution_instruction', 'send_authorization', 'obligation', 'bank_receipt', 'discharge',
                           'service_invoice', 'approval_proposal', 'approval_consumption']
  LOOP
    EXECUTE format('ALTER TABLE vr.%I ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_scope ON vr.%I FOR ALL
                       USING (tenant_id = (SELECT vr.rls_tenant()))
                       WITH CHECK (tenant_id = (SELECT vr.rls_tenant()))$p$, t);
  END LOOP;
  -- Structure that provisioning creates: the calling tenant, or the provisioner.
  FOREACH t IN ARRAY ARRAY['tenant', 'funding_perimeter', 'book', 'account', 'account_balance']
  LOOP
    EXECUTE format('ALTER TABLE vr.%I ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_scope ON vr.%I FOR ALL
                       USING (tenant_id = (SELECT vr.rls_tenant()) OR (SELECT vr.rls_is_provisioner()))
                       WITH CHECK (tenant_id = (SELECT vr.rls_tenant()) OR (SELECT vr.rls_is_provisioner()))$p$, t);
  END LOOP;
END $$;

-- Outbox: provisioning may append control events (tenant resumed) but never read tenant events.
ALTER TABLE vr.outbox ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.outbox FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()) OR (SELECT vr.rls_is_provisioner()));

-- ---------------------------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON ALL TABLES IN SCHEMA vr FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA vr FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA vr, vr_api FROM PUBLIC;

GRANT USAGE ON SCHEMA vr_api TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                vr_rt_operations, vr_rt_finance, vr_rt_provisioning;

-- Read access (row-level security limits it to the caller's tenant). Policy expressions run with
-- the querying role's privileges, so readers need the two binding lookups.
GRANT USAGE ON SCHEMA vr TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations, vr_rt_finance;
GRANT EXECUTE ON FUNCTION vr.rls_tenant(), vr.rls_is_provisioner()
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations, vr_rt_finance;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    -- reference data
    'asset', 'chart', 'journal_kind', 'journal_kind_line', 'state_transition',
    -- tenant-scoped
    'tenant', 'funding_perimeter', 'book', 'account', 'account_balance', 'journal', 'entry', 'outbox',
    'financial_incident', 'beneficiary_version', 'idempotency', 'observation', 'external_movement', 'collection',
    'payment_order', 'reservation', 'execution_instruction', 'send_authorization', 'obligation', 'bank_receipt',
    'discharge', 'service_invoice', 'approval_proposal', 'approval_consumption']
  LOOP
    EXECUTE format('GRANT SELECT ON vr.%I TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, '
                   'vr_rt_operations, vr_rt_finance', t);
  END LOOP;
END $$;

-- Commands: each vr_api function is executable by exactly one purpose group.
DO $$
DECLARE r record; v_group text;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig, p.proname::text AS name
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'vr_api'
  LOOP
    v_group := CASE
      WHEN r.name IN ('register_beneficiary', 'accept_payout', 'accept_refund', 'cancel_order') THEN 'vr_rt_api'
      WHEN r.name IN ('commit_dispatch', 'authorize_send', 'record_dispatch_outcome', 'expire_hold') THEN 'vr_rt_gateway'
      WHEN r.name IN ('record_observation') THEN 'vr_rt_evidence'
      WHEN r.name IN ('recognize_prefund', 'recognize_collection', 'release_collection', 'recognize_collection_fee',
                      'recognize_execution', 'recognize_no_execution', 'recognize_fee', 'register_bank_receipt',
                      'allocate_receipt') THEN 'vr_rt_reconciliation'
      WHEN r.name IN ('pause_tenant', 'commit_settlement', 'apply_freeze') THEN 'vr_rt_operations'
      WHEN r.name IN ('record_founder_funding', 'issue_service_invoice', 'record_invoice_payment',
                      'propose_invoice_reversal', 'approve_invoice_reversal') THEN 'vr_rt_finance'
      WHEN r.name LIKE 'prov\_%' THEN 'vr_rt_provisioning'
    END;
    IF v_group IS NULL THEN
      RAISE EXCEPTION 'vr_api.% has no purpose group', r.name;
    END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', r.sig, v_group);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Checks: the migration fails if any of these is violated
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE v text;
BEGIN
  -- 1. Every table with a tenant_id has forced row-level security (login_binding is read only
  --    through SECURITY DEFINER caller resolution and is granted to no runtime role).
  SELECT string_agg(c.relname, ', ') INTO v
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'vr' AND c.relkind = 'r' AND c.relname <> 'login_binding'
     AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
     AND NOT (c.relrowsecurity AND c.relforcerowsecurity);
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'tenant-scoped tables without forced row-level security: %', v;
  END IF;

  -- 2. Nothing in vr or vr_api is executable by PUBLIC.
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname IN ('vr', 'vr_api') AND has_function_privilege('public', p.oid, 'EXECUTE');
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'functions executable by PUBLIC: %', v;
  END IF;

  -- 3. Every command is SECURITY DEFINER with a pinned search_path; every kernel function pins it.
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE (n.nspname = 'vr_api' AND NOT p.prosecdef)
      OR (n.nspname IN ('vr', 'vr_api')
          AND NOT coalesce('search_path=pg_catalog, pg_temp' = ANY (p.proconfig), false));
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'functions without SECURITY DEFINER or a pinned search_path: %', v;
  END IF;

  -- 4. vr_owner owns every relation and function in the kernel schemas.
  SELECT string_agg(x, ', ') INTO v FROM (
    SELECT c.relname::text AS x FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('vr', 'vr_api') AND c.relowner <> 'vr_owner'::regrole
    UNION ALL
    SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('vr', 'vr_api') AND p.proowner <> 'vr_owner'::regrole) s;
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'kernel objects not owned by vr_owner: %', v;
  END IF;

  -- 5. No runtime group can write any kernel table directly.
  SELECT string_agg(format('%s:%s', g.rolname, c.relname), ', ') INTO v
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   CROSS JOIN pg_roles g
   WHERE n.nspname = 'vr' AND c.relkind IN ('r', 'p', 'v') AND g.rolname LIKE 'vr\_rt\_%'
     AND (has_table_privilege(g.oid, c.oid, 'INSERT') OR has_table_privilege(g.oid, c.oid, 'UPDATE')
          OR has_table_privilege(g.oid, c.oid, 'DELETE') OR has_table_privilege(g.oid, c.oid, 'TRUNCATE'));
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'runtime groups with direct write access: %', v;
  END IF;
END $$;
