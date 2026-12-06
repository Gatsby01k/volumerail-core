-- 0020 — Service logins read no staff identity either. The gateway, evidence and reconciliation groups
-- read their tenant's rows without the logins and persons recorded in them, as the merchant-facing group
-- has since 0012. Operations and finance, whose people propose and approve, keep whole rows.
--
-- Source: VolumeRail Master Foundation v1.2.0.
--   * Corrections: "Person identity is distinct from login" … "Identity mapping is private."
--   * Roles: "Service principals are distinct from human sessions."
--   * Data model: "each authenticated runtime login is bound privately to one tenant and purpose
--     (API/egress/evidence/reconciliation)".
--   * Threat model, "Privilege escalation / self-approval": "Least privilege, scoped RBAC, grants review,
--     separate migration role, external checker".
--   * Deployment: the gateway and the workers "are role-separated processes, not independently owned
--     microservices", and "A sufficiently privileged compromised gateway can submit valid instructions unless
--     provider-side controls stop it."
--
-- Before: 0012 kept every identity column from the merchant-facing group and left the other runtime groups
-- whole rows, and the evidence report recorded that whether the service groups need these columns was not
-- reviewed. They read, in twelve tables, who proposed and who approved (approval_proposal,
-- approval_consumption, payout_review, payout_limit_change), who recorded a settlement destination version
-- (settlement_destination), who disabled a notification channel (notification_channel), the login that
-- recorded a journal, an observation, a send authorization, a recovery receipt or a beneficiary version, and
-- the worker that attempted a delivery (notification_attempt). A compromised gateway or worker could
-- therefore list which logins and persons approve payouts, settlements, corrections and limit changes, staff
-- and merchant checkers alike.
--
-- Reviewed here: no service process needs them. Every command a service group may execute runs as vr_owner,
-- and none of them returns a login or a person; no outbox payload holds one, and the identity test searches
-- the payloads too. The service code in this repository (modules/) reads no table directly: it calls
-- commands.
--
-- Here each service group's table-wide SELECT on a kernel table with an identity column is replaced by
-- SELECT on the columns that name no one. An identity column has 0012's definition: a column of type name
-- (the type of session_user: every login the kernel records is stored as one) or a column of a foreign key
-- to vr.person; every column of vr.person and vr.login_binding counts too, and no runtime group reads those
-- two tables. The tables are found from the catalog, so the twelve above are all there are. The check at
-- the end fails the migration if a merchant-facing or service login can read any identity column;
-- tests/postgres/migrations.test.ts repeats it after the last migration, so a later table is held to it too.
--
-- A query by a service login that names an identity column, or uses SELECT *, on these tables now fails
-- with 42501 (insufficient privilege). Naming the other columns works as before. Kernel functions run as
-- vr_owner and are unaffected.

-- ---------------------------------------------------------------------------------------------
-- Column grants for the service groups
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE t record; g text; v_cols text;
BEGIN
  FOR t IN
    SELECT c.oid AS relid, c.relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'vr' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND EXISTS (SELECT 1 FROM pg_attribute a
                    WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                      AND (a.atttypid = 'name'::regtype
                           OR EXISTS (SELECT 1 FROM pg_constraint f
                                       WHERE f.contype = 'f' AND f.conrelid = c.oid
                                         AND f.confrelid = 'vr.person'::regclass AND a.attnum = ANY (f.conkey))))
     ORDER BY c.relname
  LOOP
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_cols
      FROM pg_attribute a
     WHERE a.attrelid = t.relid AND a.attnum > 0 AND NOT a.attisdropped
       AND a.atttypid <> 'name'::regtype
       AND NOT EXISTS (SELECT 1 FROM pg_constraint f
                        WHERE f.contype = 'f' AND f.conrelid = t.relid
                          AND f.confrelid = 'vr.person'::regclass AND a.attnum = ANY (f.conkey));
    FOREACH g IN ARRAY ARRAY['vr_rt_gateway', 'vr_rt_evidence', 'vr_rt_reconciliation'] LOOP
      CONTINUE WHEN NOT has_table_privilege(g, t.relid, 'SELECT');
      -- Revoking a table privilege also revokes it on each column, so the column grant comes after.
      EXECUTE format('REVOKE SELECT ON vr.%I FROM %I', t.relname, g);
      EXECUTE format('GRANT SELECT (%s) ON vr.%I TO %I', v_cols, t.relname, g);
    END LOOP;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Check: the migration fails if a merchant-facing or service login can read an identity column
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE v text;
BEGIN
  SELECT string_agg(format('%s: %s.%s', g.rolname, c.relname, a.attname), ', '
                    ORDER BY g.rolname, c.relname, a.attnum) INTO v
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
   CROSS JOIN (VALUES ('vr_rt_api'), ('vr_rt_gateway'), ('vr_rt_evidence'), ('vr_rt_reconciliation')) AS g (rolname)
   WHERE n.nspname = 'vr' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped
     AND (a.atttypid = 'name'::regtype
          OR c.oid IN ('vr.person'::regclass, 'vr.login_binding'::regclass)
          OR EXISTS (SELECT 1 FROM pg_constraint f
                      WHERE f.contype = 'f' AND f.conrelid = c.oid AND f.confrelid = 'vr.person'::regclass
                        AND a.attnum = ANY (f.conkey)))
     AND has_column_privilege(g.rolname, c.oid, a.attnum, 'SELECT');
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'identity columns readable by merchant-facing or service logins: %', v;
  END IF;
END $$;
