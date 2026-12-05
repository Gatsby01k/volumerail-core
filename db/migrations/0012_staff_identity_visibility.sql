-- 0012 — Staff identities stay private. Merchant-facing logins read their tenant's rows without
-- the logins and persons recorded in them.
--
-- Source: "Person identity is distinct from login … Identity mapping is private" (corrections);
-- "Service principals are distinct from human sessions" (roles, approvals and staffing).
--
-- Before this migration the merchant-facing group (purpose api, vr_rt_api) read whole rows of its
-- tenant (0007 and the grants after it), and some rows name people and logins:
--
--   * approval_proposal and approval_consumption: the maker's and the checker's login and person
--     (0005), which is the mapping of logins to persons itself;
--   * settlement_destination: the login and the person that recorded each version (0011);
--   * journal, observation, send_authorization, recovery_receipt and beneficiary_version: the login
--     that recorded the row. Finance, operations and service logins are among them.
--
-- Here that group keeps every other column of those rows: its table-wide SELECT is replaced by
-- SELECT on the columns that name no one. The other runtime groups keep whole rows. Kernel
-- functions run as vr_owner and are unaffected. None of the functions the group may execute returns
-- an identity, and no outbox payload holds one.
--
-- An identity column is a column of type name (the type of session_user: every login the kernel
-- records is stored as one) or a column of a foreign key to vr.person; every column of vr.person
-- and vr.login_binding counts too. The check at the end fails the migration if a merchant-facing
-- login can read any of them; tests/postgres/migrations.test.ts repeats it after every migration.
--
-- A query by a merchant-facing login that names an identity column, or uses SELECT *, on these
-- tables now fails with 42501 (insufficient privilege). Naming the other columns works as before.

-- ---------------------------------------------------------------------------------------------
-- Column grants for the merchant-facing group
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE r record; v_cols text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('approval_proposal',      ARRAY['maker_login', 'maker_person_id']),
      ('approval_consumption',   ARRAY['checker_login', 'checker_person_id']),
      ('settlement_destination', ARRAY['recorded_by_login', 'recorded_by_person_id']),
      ('journal',                ARRAY['recorded_by']),
      ('observation',            ARRAY['recorded_by']),
      ('send_authorization',     ARRAY['authorized_by']),
      ('recovery_receipt',       ARRAY['recorded_by']),
      ('beneficiary_version',    ARRAY['created_by'])) AS t (relname, hidden)
  LOOP
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_cols
      FROM pg_attribute a
     WHERE a.attrelid = format('vr.%I', r.relname)::regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname::text <> ALL (r.hidden);
    -- Revoking a table privilege also revokes it on each column, so the column grant comes after.
    EXECUTE format('REVOKE SELECT ON vr.%I FROM vr_rt_api', r.relname);
    EXECUTE format('GRANT SELECT (%s) ON vr.%I TO vr_rt_api', v_cols, r.relname);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Check: the migration fails if a merchant-facing login can read an identity column
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE v text;
BEGIN
  SELECT string_agg(format('%s.%s', c.relname, a.attname), ', ' ORDER BY c.relname, a.attnum) INTO v
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
   WHERE n.nspname = 'vr' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped
     AND (a.atttypid = 'name'::regtype
          OR c.oid IN ('vr.person'::regclass, 'vr.login_binding'::regclass)
          OR EXISTS (SELECT 1 FROM pg_constraint f
                      WHERE f.contype = 'f' AND f.conrelid = c.oid AND f.confrelid = 'vr.person'::regclass
                        AND a.attnum = ANY (f.conkey)))
     AND has_column_privilege('vr_rt_api', c.oid, a.attnum, 'SELECT');
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'identity columns readable by merchant-facing logins: %', v;
  END IF;
END $$;
