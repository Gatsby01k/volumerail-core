-- 0022 — Separate read, collection and payout scopes for merchant API logins. An api login holds the
-- scopes provisioning named when it bound the login; each merchant command needs its scope, and a login
-- without the read scope reads none of its tenant's rows. The payout scope is on only when named.
--
-- Source: the threat model, "Payout API key compromise; attacker submits valid-looking withdrawals", its
-- prevention, "Separate read/collection/payout scopes", its containment, "Pause and revoke, reconcile",
-- and its verification, "stolen narrow key cannot cross tenant or raise limit"; the major workflows, for
-- API keys, "narrow scopes" and "payout scope disabled by default".
--
-- Before this migration every api login could call all six merchant commands and read every row of its
-- tenant. A key that only had to read, or only refund, paid out as well when it was stolen.
--
--   * The scopes, on the login's binding:
--       read        its tenant's rows, under row-level security, and payout_headroom;
--       collection  accept_refund, and cancelling a refund. A refund goes back to the original payer
--                   only; the kernel has no merchant command that starts a collection;
--       payout      register_beneficiary, accept_payout, approve_payout, and cancelling a payout.
--     A login bound without naming scopes may only read: the payout scope, like collection, is on only
--     when provisioning names it. Logins of the other purposes have no scopes.
--   * Each merchant command checks its scope first (VR403). What a command reads it reads as the owner,
--     whatever the caller's scopes: a payout login without read still accepts payouts. A restrictive
--     policy on every table with row-level security hides every row from an api login without read when
--     it reads directly. Reference data (assets, chart, journal kinds and lines, event types, state
--     transitions) is the same for every tenant and stays readable.
--   * Scopes are only narrowed, never widened: a wider key is a new login. Provisioning narrows a login's
--     scopes at once (prov_narrow_login_scopes); narrowed to none, the login can do nothing. The binding
--     refuses any other change, whoever writes it: only an api login's scopes change, and only to fewer.
--   * A command holds its login's binding until it ends (FOR SHARE). A narrowing waits for the login's
--     commands in flight, and a command arriving during a narrowing waits for it and then reads the scopes
--     it left (under REPEATABLE READ: a serialization failure, then the retry reads them). When a
--     narrowing returns, no command passes with a scope it removed.
--   * Every binding of an api login and every narrowing is recorded with who made it and when
--     (vr.login_scope_change). No runtime login reads that record or the bindings.
--   * api logins bound before this migration keep all three scopes: they could do everything. Their
--     record says so ('migrated').
--
-- What already held, unchanged: an api login reaches only its own tenant (0003, 0007), sees only the
-- merchant's accounts (0009) and reads no login or person (0012); it can neither propose, approve nor
-- apply a change of payout limits (0018); a payout under review goes out only with the approval of a
-- person other than its maker (0016).
--
-- Not here: step-up authentication when the payout scope is granted, key rotation, IP constraints and a
-- key's last use; a checker right apart from the payout scope (approving needs the payout scope and a
-- person other than the maker); scopes for the other purposes, each of which is one purpose already;
-- removing a binding (a login narrowed to no scopes can do nothing; dropping the role is outside the
-- kernel).

-- ---------------------------------------------------------------------------------------------
-- The scopes on the binding, and their record
-- ---------------------------------------------------------------------------------------------

-- The scopes named, sorted and without repeats. NULL, a NULL scope or an unknown scope is refused.
CREATE FUNCTION vr.api_scopes(p_scopes text[]) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_scopes text[];
BEGIN
  IF p_scopes IS NULL OR array_position(p_scopes, NULL) IS NOT NULL
     OR NOT (p_scopes <@ ARRAY['read', 'collection', 'payout']) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'scopes are a list of read, collection and payout';
  END IF;
  SELECT coalesce(array_agg(DISTINCT s ORDER BY s), ARRAY[]::text[]) INTO v_scopes FROM unnest(p_scopes) AS s;
  RETURN v_scopes;
END $$;

-- The binding was append-only (0001). It still is, except that an api login's scopes may become fewer.
DROP TRIGGER append_only ON vr.login_binding;
ALTER TABLE vr.login_binding ADD COLUMN scopes text[];
UPDATE vr.login_binding SET scopes = ARRAY['collection', 'payout', 'read'] WHERE purpose = 'api';
ALTER TABLE vr.login_binding
  ADD CONSTRAINT login_binding_scopes CHECK ((purpose = 'api') = (scopes IS NOT NULL)),
  ADD CONSTRAINT login_binding_scopes_known CHECK (scopes <@ ARRAY['collection', 'payout', 'read']::text[]);

CREATE TABLE vr.login_scope_change (
  change_id  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  login_name name NOT NULL REFERENCES vr.login_binding,
  change     text NOT NULL CHECK (change IN ('bound', 'narrowed', 'migrated')),
  scopes     text[] NOT NULL CHECK (scopes <@ ARRAY['collection', 'payout', 'read']::text[]),
  changed_by name NOT NULL DEFAULT session_user,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX login_scope_change_login_idx ON vr.login_scope_change (login_name, change_id);
INSERT INTO vr.login_scope_change (login_name, change, scopes)
SELECT login_name, 'migrated', scopes FROM vr.login_binding WHERE purpose = 'api' ORDER BY created_at, login_name;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.login_scope_change
  FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.login_scope_change
  FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- Whoever writes a binding: only the scopes change, never to more, and no binding is deleted.
CREATE FUNCTION vr.check_scopes_narrowed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.scopes IS DISTINCT FROM OLD.scopes AND NOT coalesce(NEW.scopes <@ OLD.scopes, false) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'a login''s scopes can only be narrowed; a wider key is a new login';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.login_binding
  FOR EACH ROW EXECUTE FUNCTION vr.guard_update('scopes');
CREATE TRIGGER scopes_narrowed_only BEFORE UPDATE OF scopes ON vr.login_binding
  FOR EACH ROW EXECUTE FUNCTION vr.check_scopes_narrowed();

-- The record of an api login's scopes: as bound, then after each narrowing, with who and when.
CREATE FUNCTION vr.record_login_scopes() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO vr.login_scope_change (login_name, change, scopes)
  VALUES (NEW.login_name, CASE TG_OP WHEN 'INSERT' THEN 'bound' ELSE 'narrowed' END, NEW.scopes);
  RETURN NULL;
END $$;

CREATE TRIGGER scopes_bound AFTER INSERT ON vr.login_binding
  FOR EACH ROW WHEN (NEW.scopes IS NOT NULL) EXECUTE FUNCTION vr.record_login_scopes();
CREATE TRIGGER scopes_recorded AFTER UPDATE OF scopes ON vr.login_binding
  FOR EACH ROW WHEN (OLD.scopes IS DISTINCT FROM NEW.scopes) EXECUTE FUNCTION vr.record_login_scopes();

-- ---------------------------------------------------------------------------------------------
-- Binding names the scopes; narrowing removes them
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION vr_api.prov_bind_login(name, uuid, text, uuid);
DROP FUNCTION vr.bind_login_checked(name, uuid, text, uuid);

-- As in 0006, and an api login gets the scopes named, or read alone if none are named. Bootstrap binds
-- the first provisioner with it, as before.
CREATE FUNCTION vr.bind_login_checked(p_login name, p_tenant uuid, p_purpose text, p_person uuid,
                                      p_scopes text[] DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r pg_catalog.pg_roles; v_group text; v_other text; v_scopes text[];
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
      RAISE EXCEPTION USING ERRCODE = 'VR422',
        MESSAGE = 'binding is inconsistent: provisioning has no tenant, other purposes need one, finance and operations need a person';
  END;
END $$;

CREATE FUNCTION vr_api.prov_bind_login(p_login name, p_tenant_id uuid, p_purpose text, p_person_id uuid,
                                       p_scopes text[] DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
BEGIN
  PERFORM vr.bind_login_checked(p_login, p_tenant_id, p_purpose, p_person_id, p_scopes);
END $$;

-- Provisioning narrows an api login's scopes at once; p_scopes are the scopes it keeps. Locking the
-- binding waits for the login's commands in flight (vr.require_api_scope). A repeat returns the scopes
-- already kept.
CREATE FUNCTION vr_api.prov_narrow_login_scopes(p_login name, p_scopes text[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); b vr.login_binding; v_scopes text[];
BEGIN
  v_scopes := vr.api_scopes(p_scopes);
  SELECT * INTO b FROM vr.login_binding WHERE login_name = p_login FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('login %s is not bound', p_login);
  END IF;
  IF b.purpose <> 'api' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('only an api login has scopes, not a %s login', b.purpose);
  END IF;
  IF v_scopes = b.scopes THEN
    RETURN jsonb_build_object('login', b.login_name, 'scopes', to_jsonb(b.scopes), 'replayed', true);
  END IF;
  -- The binding refuses scopes that are not fewer (vr.check_scopes_narrowed).
  UPDATE vr.login_binding SET scopes = v_scopes WHERE login_name = p_login;
  RETURN jsonb_build_object('login', b.login_name, 'scopes', to_jsonb(v_scopes), 'previous_scopes', to_jsonb(b.scopes),
                            'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Each merchant command checks its scope
-- ---------------------------------------------------------------------------------------------

-- The caller is an api login holding p_scope. The binding stays locked FOR SHARE until the command ends:
-- a narrowing waits for it, and it waits for a narrowing in progress and then reads the scopes left.
CREATE FUNCTION vr.require_api_scope(p_scope text) RETURNS vr.login_binding
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b vr.login_binding;
BEGIN
  PERFORM vr.require_caller(ARRAY['api']);
  SELECT * INTO STRICT b FROM vr.login_binding WHERE login_name = session_user FOR SHARE;
  IF NOT (p_scope = ANY (b.scopes)) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = format('this login''s scopes do not include %s', p_scope);
  END IF;
  RETURN b;
END $$;

-- The bodies as last defined (register_beneficiary and accept_refund in 0003, approve_payout in 0016,
-- accept_payout and payout_headroom in 0021), with the scope check in place of the purpose check.
CREATE OR REPLACE FUNCTION vr_api.register_beneficiary(p_method text, p_destination_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_api_scope('payout'); v_id uuid;
BEGIN
  IF p_method IS NULL OR p_method !~ '^[A-Z][A-Z0-9_]{2,40}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'method must be an upper-case method code';
  END IF;
  IF p_destination_digest IS NULL OR p_destination_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'destination must be a sha256 digest; raw destinations are never stored in the kernel';
  END IF;
  INSERT INTO vr.beneficiary_version (tenant_id, method, destination_digest)
  VALUES (c.tenant_id, p_method, p_destination_digest) RETURNING beneficiary_version_id INTO v_id;
  PERFORM vr.emit(c.tenant_id, 'beneficiary.version_created', 'beneficiary_version', v_id,
                  jsonb_build_object('beneficiary_version_id', v_id));
  RETURN jsonb_build_object('beneficiary_version_id', v_id);
END $$;

CREATE OR REPLACE FUNCTION vr_api.accept_payout(
  p_idem_key text, p_merchant_ref text, p_book_id uuid, p_amount text, p_fee_cap text,
  p_beneficiary_version_id uuid, p_hold_seconds integer DEFAULT 900
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c        vr.login_binding := vr.require_api_scope('payout');
  v_hash   text := vr.digest(jsonb_build_object('op', 'accept_payout', 'merchant_ref', p_merchant_ref,
                     'book_id', p_book_id, 'amount', p_amount, 'fee_cap', p_fee_cap,
                     'beneficiary_version_id', p_beneficiary_version_id, 'hold_seconds', p_hold_seconds));
  v_amount numeric;
  v_fee    numeric;
  v_tenant vr.tenant;
  v_book   vr.book;
  v_ben    vr.beneficiary_version;
  v_replay jsonb;
  v_result jsonb;
  v_epoch  bigint;
  v_since  timestamptz;
  v_used_amount numeric;
  v_used_count  integer;
  v_ben_used_amount numeric;
  v_ben_used_count  integer;
  v_high   boolean;
  v_new    boolean;
  v_over   boolean;
  v_over_beneficiary boolean;
  v_review jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  v_fee := vr.parse_amount(p_fee_cap, true);
  IF p_merchant_ref IS NULL OR length(p_merchant_ref) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'merchant reference must be 1-128 characters';
  END IF;
  IF p_hold_seconds IS NULL OR p_hold_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'hold must be between 1 second and 1 day';
  END IF;

  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id FOR UPDATE;
  IF NOT FOUND OR v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a servicing book in the caller''s scope';
  END IF;
  v_replay := vr.idem_lookup(c.tenant_id, 'accept_payout', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  SELECT * INTO v_ben FROM vr.beneficiary_version b
  WHERE b.tenant_id = c.tenant_id AND b.beneficiary_version_id = p_beneficiary_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'beneficiary version is not in the caller''s scope';
  END IF;

  -- What the book's payouts that needed no checker have taken from its velocity caps within the
  -- window, before this one, and what they sent to this payout's beneficiary. The book lock above keeps
  -- the book's other payouts waiting until this one commits, and each statement here reads what
  -- committed before it.
  v_since := clock_timestamp() - make_interval(secs => v_book.payout_velocity_seconds);
  SELECT u.used_amount, u.used_count INTO v_used_amount, v_used_count
    FROM vr.payout_velocity_used(v_book.book_id, v_since) u;
  SELECT u.used_amount, u.used_count INTO v_ben_used_amount, v_ben_used_count
    FROM vr.beneficiary_velocity_used(v_book.book_id, v_ben, v_since) u;

  v_result := vr.create_order(c.tenant_id, v_book, 'PAYOUT', p_merchant_ref, v_amount, v_fee, v_hash,
                              p_hold_seconds, v_ben, NULL::vr.collection, v_epoch);

  -- The book's policy decides whether a checker must approve this payout before dispatch.
  v_high := v_amount >= v_book.payout_review_from;
  v_new := v_amount >= v_book.new_beneficiary_review_from
           AND NOT vr.beneficiary_known(c.tenant_id, v_ben.method, v_ben.destination_digest);
  v_over := v_used_amount + v_amount > v_book.payout_velocity_amount
            OR v_used_count + 1 > v_book.payout_velocity_count;
  v_over_beneficiary := v_ben_used_amount + v_amount > v_book.beneficiary_velocity_amount
                        OR v_ben_used_count + 1 > v_book.beneficiary_velocity_count;
  IF v_high OR v_new OR v_over OR v_over_beneficiary THEN
    INSERT INTO vr.payout_review (instruction_id, tenant_id, book_id, order_id, method, beneficiary_digest,
                                  high_value, new_beneficiary, over_velocity, over_beneficiary_velocity,
                                  maker_login, maker_person_id)
    VALUES ((v_result->>'instruction_id')::uuid, c.tenant_id, v_book.book_id, (v_result->>'order_id')::uuid,
            v_ben.method, v_ben.destination_digest, v_high, v_new, v_over, v_over_beneficiary, session_user,
            c.person_id);
    v_review := jsonb_build_object('high_value', v_high, 'new_beneficiary', v_new, 'over_velocity', v_over,
                                   'over_beneficiary_velocity', v_over_beneficiary);
    PERFORM vr.emit(c.tenant_id, 'payout.review_required', 'payment_order', (v_result->>'order_id')::uuid,
                    jsonb_build_object('order_id', v_result->'order_id', 'instruction_id', v_result->'instruction_id',
                                       'amount', v_amount::text) || v_review);
  END IF;
  v_result := v_result || jsonb_build_object('review', v_review);
  PERFORM vr.idem_store(c.tenant_id, 'accept_payout', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

CREATE OR REPLACE FUNCTION vr_api.approve_payout(p_instruction_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('payout');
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

CREATE OR REPLACE FUNCTION vr_api.accept_refund(
  p_idem_key text, p_merchant_ref text, p_collection_id uuid, p_amount text, p_fee_cap text,
  p_hold_seconds integer DEFAULT 900
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c         vr.login_binding := vr.require_api_scope('collection');
  v_hash    text := vr.digest(jsonb_build_object('op', 'accept_refund', 'merchant_ref', p_merchant_ref,
                      'collection_id', p_collection_id, 'amount', p_amount, 'fee_cap', p_fee_cap,
                      'hold_seconds', p_hold_seconds));
  v_amount  numeric;
  v_fee     numeric;
  v_tenant  vr.tenant;
  v_book    vr.book;
  v_book_id uuid;
  v_col     vr.collection;
  v_replay  jsonb;
  v_result  jsonb;
  v_epoch   bigint;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  v_fee := vr.parse_amount(p_fee_cap, true);
  IF p_merchant_ref IS NULL OR length(p_merchant_ref) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'merchant reference must be 1-128 characters';
  END IF;
  IF p_hold_seconds IS NULL OR p_hold_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'hold must be between 1 second and 1 day';
  END IF;

  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  SELECT book_id INTO v_book_id FROM vr.collection WHERE collection_id = p_collection_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'original payment is not in the caller''s scope';
  END IF;
  SELECT * INTO STRICT v_book FROM vr.book WHERE book_id = v_book_id FOR UPDATE;
  SELECT * INTO STRICT v_col FROM vr.collection WHERE collection_id = p_collection_id FOR UPDATE;
  v_replay := vr.idem_lookup(c.tenant_id, 'accept_refund', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  IF v_col.state <> 'AVAILABLE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'a refund needs an original payment whose funds are confirmed accessible';
  END IF;
  IF v_col.contradiction_flag THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'the original payment has a contradictory refund result under investigation';
  END IF;
  IF v_col.refund_allocated + v_amount > v_col.amount THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402',
      MESSAGE = format('refund exceeds the refundable remainder %s of the original payment', v_col.amount - v_col.refund_allocated);
  END IF;

  v_result := vr.create_order(c.tenant_id, v_book, 'REFUND', p_merchant_ref, v_amount, v_fee, v_hash,
                              p_hold_seconds, NULL::vr.beneficiary_version, v_col, v_epoch);
  UPDATE vr.collection SET refund_allocated = refund_allocated + v_amount, updated_at = now()
   WHERE collection_id = v_col.collection_id;
  PERFORM vr.idem_store(c.tenant_id, 'accept_refund', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

CREATE OR REPLACE FUNCTION vr_api.payout_headroom(p_book_id uuid, p_beneficiary_version_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_book vr.book; v_ben vr.beneficiary_version; v_now timestamptz := clock_timestamp(); v_since timestamptz;
  v_used_amount numeric; v_used_count integer; v_result jsonb;
BEGIN
  SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id;
  IF NOT FOUND OR v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a servicing book in the caller''s scope';
  END IF;
  v_since := v_now - make_interval(secs => v_book.payout_velocity_seconds);
  SELECT u.used_amount, u.used_count INTO v_used_amount, v_used_count FROM vr.payout_velocity_used(v_book.book_id, v_since) u;
  v_result := jsonb_build_object(
    'book_id', v_book.book_id, 'as_of', v_now,
    'payout_review_from', v_book.payout_review_from::text,
    'new_beneficiary_review_from', v_book.new_beneficiary_review_from::text,
    'window_seconds', v_book.payout_velocity_seconds,
    'amount_cap', v_book.payout_velocity_amount::text, 'count_cap', v_book.payout_velocity_count,
    'used_amount', v_used_amount::text, 'used_count', v_used_count,
    'headroom_amount', greatest(v_book.payout_velocity_amount - v_used_amount, 0)::text,
    'headroom_count', greatest(v_book.payout_velocity_count - v_used_count, 0),
    'beneficiary_amount_cap', v_book.beneficiary_velocity_amount::text,
    'beneficiary_count_cap', v_book.beneficiary_velocity_count);
  IF p_beneficiary_version_id IS NOT NULL THEN
    SELECT * INTO v_ben FROM vr.beneficiary_version b
     WHERE b.tenant_id = c.tenant_id AND b.beneficiary_version_id = p_beneficiary_version_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'beneficiary version is not in the caller''s scope';
    END IF;
    SELECT u.used_amount, u.used_count INTO v_used_amount, v_used_count
      FROM vr.beneficiary_velocity_used(v_book.book_id, v_ben, v_since) u;
    v_result := v_result || jsonb_build_object('beneficiary', jsonb_build_object(
      'beneficiary_version_id', v_ben.beneficiary_version_id, 'method', v_ben.method,
      'used_amount', v_used_amount::text, 'used_count', v_used_count,
      'headroom_amount', greatest(v_book.beneficiary_velocity_amount - v_used_amount, 0)::text,
      'headroom_count', greatest(v_book.beneficiary_velocity_count - v_used_count, 0)));
  END IF;
  RETURN v_result;
END $$;

-- A login cancels only orders of the kind it may accept: a payout needs the payout scope, a refund the
-- collection scope (the body as in 0003, with that check before the locks).
CREATE OR REPLACE FUNCTION vr_api.cancel_order(p_order_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['api']);
  v_instruction uuid; v_book vr.book; v_order vr.payment_order; v_ins vr.execution_instruction; v_journal uuid;
  v_direction text;
BEGIN
  SELECT o.direction INTO v_direction FROM vr.payment_order o WHERE o.order_id = p_order_id AND o.tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'order is not in the caller''s scope';
  END IF;
  c := vr.require_api_scope(CASE v_direction WHEN 'PAYOUT' THEN 'payout' ELSE 'collection' END);
  PERFORM vr.lock_tenant(c.tenant_id);
  SELECT i.instruction_id INTO v_instruction FROM vr.execution_instruction i
  WHERE i.order_id = p_order_id AND i.tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'order is not in the caller''s scope';
  END IF;
  v_book := vr.lock_instruction_chain(c.tenant_id, v_instruction);
  SELECT * INTO STRICT v_order FROM vr.payment_order WHERE order_id = p_order_id;
  SELECT * INTO STRICT v_ins FROM vr.execution_instruction WHERE instruction_id = v_instruction;

  IF v_order.state = 'CANCELLED' THEN
    RETURN jsonb_build_object('order_id', p_order_id, 'state', 'CANCELLED', 'replayed', true);
  ELSIF v_ins.state = 'PREPARED' THEN
    v_journal := vr.release_precommit(c.tenant_id, v_book.book_id, v_instruction, 'order.cancelled');
    RETURN jsonb_build_object('order_id', p_order_id, 'state', 'CANCELLED', 'journal_id', v_journal, 'replayed', false);
  ELSIF v_order.state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN') THEN
    IF v_order.cancel_requested_at IS NULL THEN
      UPDATE vr.payment_order SET cancel_requested_at = now(), updated_at = now() WHERE order_id = p_order_id;
      PERFORM vr.emit(c.tenant_id, 'order.cancel_requested', 'payment_order', p_order_id,
                      jsonb_build_object('order_id', p_order_id, 'state', v_order.state));
    END IF;
    RETURN jsonb_build_object('order_id', p_order_id, 'state', v_order.state, 'cancellation', 'REQUESTED',
                              'note', 'dispatch was committed; the order may still execute and stays reserved until external evidence');
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('order already has a final result: %s', v_order.state);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Reading directly needs the read scope
-- ---------------------------------------------------------------------------------------------

-- For row-level security, like vr.rls_tenant: false only for an api login without the read scope reading
-- directly. Inside a kernel command (SECURITY DEFINER) the reader is the owner; the policy passes
-- current_user, which inside this function is always the owner.
CREATE FUNCTION vr.rls_api_may_read(p_reader name) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_reader = 'vr_owner'
      OR NOT EXISTS (SELECT 1 FROM vr.login_binding b
                      WHERE b.login_name = session_user AND b.purpose = 'api' AND NOT ('read' = ANY (b.scopes)))
$$;

-- Restrictive: added to the tenant scope of 0007 and the account visibility of 0009, never instead of them.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c
            WHERE c.relnamespace = 'vr'::regnamespace AND c.relkind = 'r' AND c.relrowsecurity ORDER BY 1
  LOOP
    EXECUTE format('CREATE POLICY api_read_scope ON vr.%I AS RESTRICTIVE FOR SELECT
                      USING ((SELECT vr.rls_api_may_read(current_user)))', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC, and each command belongs to exactly one
-- purpose group. The replaced commands keep their grants; the dropped and recreated one gets its own.
-- Policy expressions run with the reader's privileges, so every reading group needs the new lookup.
-- No runtime group reads the record of scopes.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr.api_scopes(text[]), vr.check_scopes_narrowed(), vr.record_login_scopes(),
                           vr.bind_login_checked(name, uuid, text, uuid, text[]),
                           vr_api.prov_bind_login(name, uuid, text, uuid, text[]),
                           vr_api.prov_narrow_login_scopes(name, text[]), vr.require_api_scope(text),
                           vr.rls_api_may_read(name) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.prov_bind_login(name, uuid, text, uuid, text[]),
                          vr_api.prov_narrow_login_scopes(name, text[]) TO vr_rt_provisioning;
GRANT EXECUTE ON FUNCTION vr.rls_api_may_read(name)
  TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations, vr_rt_finance;

-- ---------------------------------------------------------------------------------------------
-- Checks: the migration fails if any of these is violated
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE v text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO v FROM pg_class c
   WHERE c.relnamespace = 'vr'::regnamespace AND c.relkind = 'r' AND c.relrowsecurity
     AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'api_read_scope'
                        AND NOT p.polpermissive AND p.polcmd = 'r');
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'tables with row-level security but no read scope: %', v;
  END IF;
  SELECT string_agg(b.login_name, ', ') INTO v FROM vr.login_binding b
   WHERE b.purpose = 'api' AND NOT EXISTS (SELECT 1 FROM vr.login_scope_change s WHERE s.login_name = b.login_name);
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'api logins without a record of their scopes: %', v;
  END IF;
END $$;
