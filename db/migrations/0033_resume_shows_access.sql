-- 0033 — After a restore a tenant's notifications wait until the tenant resumes, and the two people who resume it see
-- every stop that the backup may have undone. The exposure of a resume also names the party roles behind each book, the
-- api logins with their scopes and the notification channels.
--
-- Source: the failure table's recovery from a backup, "New epoch, disabled execution, external replay/reconciliation,
-- account-by-account release"; the runbook of a restore (RB05), "no live outbox replay" and "Obtain finance/security
-- check and per-account resume"; the runbook of a compromise (RB06), "replace credentials and verify scope/limits and
-- reconciliation before resuming"; the threat model's containment of a webhook, "Disable destination, rotate impacted
-- key"; the approval envelope, "Checkers see exact destination, amount, reason and exposure, not a vague 'approve
-- action' screen" and "Changing any sensitive target invalidates approval".
--
-- A restore loses every stop recorded since the backup. 0031 fenced the older proposals and showed the settlement
-- destination, the payout limits and the approved batches. Three stops were still undone without a word: a party role
-- revoked since the backup was in force again, an api login narrowed since then held its old scopes, and a disabled
-- notification channel was active. The channel did not even wait for the resume: claim_notifications asked neither for
-- a pause nor for a recovery, so a worker on the restored database sent the tenant's pending events to it at once.
--
--   * The exposure of a book also names the two roles that its execution needs (0009), the merchant's MERCHANT and the
--     fund holder's FUND_HOLDER: the version in force and those scheduled for later. An unfreeze shows them too.
--   * The exposure of a tenant also names its api logins that hold a scope, with the scopes and the time each was
--     bound, and its active notification channels, with the host of the endpoint, the signing keys and the event types.
--   * A change of any of them after the proposal refuses the approval (VR412), as any other change of the exposure.
--   * The merchant reads an exposure, so an api login appears in it by an id of its own and not by its name (0012).
--     Provisioning gets the id when it binds the login and when it narrows it. The exposure leaves out a role's
--     contract reference and reason, and the path of an endpoint, which may hold a token (0019).
--   * After a recovery nothing goes out to a tenant's channels before the tenant has resumed: claim_notifications is
--     refused (VR423), also for a tenant that was paused before the backup, which the recovery leaves as it is. The
--     deliveries stay pending, and the worker claims them after the resume. The outcome of an earlier attempt is still
--     recorded.
--   * An ordinary pause holds no notification back, as before. A tenant records the authority epoch it was created
--     under, so a tenant created after a recovery is not taken for a restored one when somebody pauses it. A tenant
--     from before this migration counts as older than every recovery.
--   * The claim and the creation of a tenant take the epoch FOR SHARE first: a recovery declared at the same time waits
--     for them or is seen by them.
--   * A resume or an unfreeze proposed before this migration shows less, so it is refused (VR412) and proposed again.
--
-- Not here: the kernel shows what is in force after the restore and cannot know what it was on the lost primary. People
-- compare it with their own records, since neither a revoked role nor a narrowed login is an event, and repeat the
-- stops. Until they do, an api login holds the scopes the backup gives it: before the resume it pays nothing out, but it
-- reads its tenant's rows, registers beneficiaries and cancels. A delivery that the lost primary made after the backup
-- is made again after the resume, with the same event id: at least once, as always. Staff and service logins are not
-- shown, as the kernel has no stop for them: whoever runs the server takes away the role.

-- ---------------------------------------------------------------------------------------------
-- An api login's id, for where its name may not be shown
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.login_binding
  ADD COLUMN login_id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD CONSTRAINT login_binding_login_id UNIQUE (login_id);
COMMENT ON COLUMN vr.login_binding.login_id IS
  'Stands for the login where its name may not be shown: the merchant reads the exposure of a resume (0012, 0033). Only provisioning learns which login it is.';

-- As in 0022, and the result names the login's id.
DROP FUNCTION vr_api.prov_bind_login(name, uuid, text, uuid, text[]);
CREATE FUNCTION vr_api.prov_bind_login(p_login name, p_tenant_id uuid, p_purpose text, p_person_id uuid,
                                       p_scopes text[] DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); b vr.login_binding;
BEGIN
  PERFORM vr.bind_login_checked(p_login, p_tenant_id, p_purpose, p_person_id, p_scopes);
  SELECT * INTO STRICT b FROM vr.login_binding WHERE login_name = p_login;
  RETURN jsonb_build_object('login', b.login_name, 'login_id', b.login_id, 'scopes', to_jsonb(b.scopes));
END $$;

CREATE OR REPLACE FUNCTION vr_api.prov_narrow_login_scopes(p_login name, p_scopes text[]) RETURNS jsonb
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
    RETURN jsonb_build_object('login', b.login_name, 'login_id', b.login_id, 'scopes', to_jsonb(b.scopes),
                              'replayed', true);
  END IF;
  -- The binding refuses scopes that are not fewer (vr.check_scopes_narrowed).
  UPDATE vr.login_binding SET scopes = v_scopes WHERE login_name = p_login;
  RETURN jsonb_build_object('login', b.login_name, 'login_id', b.login_id, 'scopes', to_jsonb(v_scopes),
                            'previous_scopes', to_jsonb(b.scopes), 'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- What a resume or an unfreeze lets execution use again (0013, 0031)
-- ---------------------------------------------------------------------------------------------

-- A party's role for an asset at a moment: the version in force, or null, and every version that counts from then on,
-- the one in effect and those that take effect later. The contract reference and the reason are not the merchant's.
CREATE FUNCTION vr.role_exposure(p_party uuid, p_role text, p_asset text, p_at timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'party_id', p_party,
    'in_force', (vr.role_in_force(p_party, p_role, p_asset, p_at)).version,
    'versions', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                          'version', r.version, 'status', r.status, 'jurisdiction', r.jurisdiction,
                          'valid_from', vr.utc_text(r.valid_from), 'valid_until', vr.utc_text(r.valid_until))
                        ORDER BY r.version), '[]'::jsonb)
                   FROM vr.party_role r
                  WHERE r.party_id = p_party AND r.role = p_role AND r.asset_id = p_asset
                    AND r.version >= coalesce((SELECT max(e.version) FROM vr.party_role e
                                                WHERE e.party_id = p_party AND e.role = p_role AND e.asset_id = p_asset
                                                  AND e.valid_from <= p_at), 0)))
$$;

-- As in 0031, with the two roles the execution gate asks for, both at one moment, as the gate reads them.
CREATE OR REPLACE FUNCTION vr.book_exposure(p_book uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'authority_epoch', (SELECT e.current_epoch FROM vr.authority_epoch e)::text,
    'book_id', b.book_id, 'asset_id', b.asset_id,
    'restriction_state', b.restriction_state, 'restriction_reason', b.restriction_reason,
    'incidents', (SELECT coalesce(jsonb_agg(jsonb_build_object('incident_id', f.incident_id, 'kind', f.kind,
                                                               'order_id', f.order_id, 'amount', f.amount::text)
                                            ORDER BY f.created_at, f.incident_id), '[]'::jsonb)
                    FROM vr.financial_incident f WHERE f.book_id = b.book_id),
    'disputed', coalesce(vr.balance_of(b.book_id, 'X900'), 0)::text,
    'deficit', coalesce(vr.balance_of(b.book_id, 'X901'), 0)::text,
    'committed_unresolved', (SELECT coalesce(jsonb_agg(jsonb_build_object('instruction_id', i.instruction_id,
                                                                          'order_id', i.order_id, 'state', i.state,
                                                                          'amount', i.amount::text)
                                                       ORDER BY i.created_at, i.instruction_id), '[]'::jsonb)
                               FROM vr.execution_instruction i
                              WHERE i.book_id = b.book_id AND i.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN')),
    'held_principal', (SELECT coalesce(sum(r.principal_amount), 0)::text FROM vr.reservation r
                        WHERE r.book_id = b.book_id AND r.principal_state = 'HELD'),
    'unfrozen_before', (SELECT count(*) FROM vr.control_change x WHERE x.book_id = b.book_id),
    'merchant_role', CASE b.book_class WHEN 'SERVICING'
                     THEN vr.role_exposure(b.merchant_party_id, 'MERCHANT', b.asset_id, n.at) END,
    'fund_holder_role', (SELECT vr.role_exposure(h.fund_holder_party_id, 'FUND_HOLDER', b.asset_id, n.at)
                           FROM vr.funding_perimeter h WHERE h.perimeter_id = b.perimeter_id),
    'settlement_destination', (SELECT jsonb_build_object(
                                 'destination_id', d.destination_id, 'version', d.version, 'status', d.status,
                                 'destination_digest', d.destination_digest, 'country', d.country,
                                 'usable_from', CASE d.status WHEN 'APPROVED'
                                                THEN vr.utc_text(vr.destination_usable_from(d)) END)
                                 FROM vr.latest_settlement_destination(b.book_id) d WHERE d.destination_id IS NOT NULL),
    'payout_limits', CASE b.book_class WHEN 'SERVICING'
                     THEN vr.payout_limits(b) || jsonb_build_object('version', b.payout_limits_version) END,
    'approved_batches', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                  'batch_id', s.batch_id, 'total', s.total::text,
                                  'destination_version', q.destination_version,
                                  'authorization_epoch', q.authorization_epoch::text,
                                  'expires_at', vr.utc_text(s.expires_at))
                                ORDER BY s.approved_at, s.batch_id), '[]'::jsonb)
                           FROM vr.settlement_batch s JOIN vr.approval_proposal q ON q.proposal_id = s.batch_id
                          WHERE s.book_id = b.book_id AND s.state = 'APPROVED'))
  FROM vr.book b, (SELECT clock_timestamp() AS at) n WHERE b.book_id = p_book
$$;

-- As in 0013, with what reaches the tenant from outside, the api logins that can do anything, and what its events reach,
-- the channels that receive them.
CREATE OR REPLACE FUNCTION vr.tenant_exposure(p_tenant uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'authority_epoch', (SELECT e.current_epoch FROM vr.authority_epoch e)::text,
    'tenant_id', t.tenant_id, 'execution_state', t.execution_state, 'paused_reason', t.paused_reason,
    'control_version', t.control_version::text,
    'books', (SELECT coalesce(jsonb_agg(vr.book_exposure(b.book_id) - 'authority_epoch' ORDER BY b.book_id), '[]'::jsonb)
                FROM vr.book b WHERE b.tenant_id = t.tenant_id),
    'api_logins', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                            'login_id', l.login_id, 'scopes', to_jsonb(l.scopes), 'bound_at', vr.utc_text(l.created_at))
                          ORDER BY l.created_at, l.login_id), '[]'::jsonb)
                     FROM vr.login_binding l
                    WHERE l.tenant_id = t.tenant_id AND l.purpose = 'api' AND cardinality(l.scopes) > 0),
    'notification_channels', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                       'channel_id', k.channel_id, 'name', k.name,
                                       'endpoint_host', substring(k.endpoint FROM '^https://([^/?#]*)'),
                                       'signing_key_ids', to_jsonb(k.signing_key_ids),
                                       'event_types', to_jsonb(k.event_types))
                                     ORDER BY k.name), '[]'::jsonb)
                                FROM vr.notification_channel k
                               WHERE k.tenant_id = t.tenant_id AND k.state = 'ACTIVE'))
  FROM vr.tenant t WHERE t.tenant_id = p_tenant
$$;

-- ---------------------------------------------------------------------------------------------
-- After a recovery a tenant's notifications wait for its resume
-- ---------------------------------------------------------------------------------------------

ALTER TABLE vr.tenant ADD COLUMN created_epoch bigint NOT NULL DEFAULT 0 CHECK (created_epoch >= 0);
-- The default was for the tenants that exist; a new one names its epoch.
ALTER TABLE vr.tenant ALTER COLUMN created_epoch DROP DEFAULT;
COMMENT ON COLUMN vr.tenant.created_epoch IS
  'The authority epoch the tenant was created under: a recovery of a later epoch found it in the backup. 0 for a tenant from before 0033, which counts as older than every recovery.';

-- As in 0006, under the epoch in force. The caller holds it, so the tenant is either paused by a recovery declared now
-- or created after it.
CREATE OR REPLACE FUNCTION vr_api.prov_create_tenant(p_kind text, p_name text, p_merchant_party_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c vr.login_binding := vr.require_caller(ARRAY['provisioning']); v_epoch bigint; v_id uuid;
BEGIN
  IF p_kind = 'MERCHANT' AND NOT EXISTS (SELECT 1 FROM vr.party p WHERE p.party_id = p_merchant_party_id AND p.kind = 'MERCHANT') THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a merchant tenant needs a merchant party';
  END IF;
  v_epoch := vr.lock_epoch();
  BEGIN
    INSERT INTO vr.tenant (kind, name, merchant_party_id, created_epoch)
    VALUES (p_kind, p_name, p_merchant_party_id, v_epoch) RETURNING tenant_id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'tenant name already exists';
    WHEN check_violation OR not_null_violation OR foreign_key_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'tenant kind and merchant party are inconsistent';
  END;
  RETURN v_id;
END $$;

-- True while two people have not yet resumed the tenant since the last recovery that found it. Only the approval of a
-- resume makes a paused tenant active (0013), and it records the epoch it was given under, so an active tenant is
-- through with every recovery.
CREATE FUNCTION vr.awaits_recovery_resume(t vr.tenant) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.execution_state = 'PAUSED'
     AND coalesce((SELECT max(r.recovery_epoch) FROM vr.recovery r)
                    > greatest(t.created_epoch,
                               (SELECT max(x.authority_epoch) FROM vr.control_change x
                                 WHERE x.tenant_id = t.tenant_id AND x.kind = 'TENANT_RESUMED')), false)
$$;

-- As in 0019, and not while the tenant waits for its resume after a recovery. The epoch comes first: a recovery declared
-- now either waits for this claim or is seen by it.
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
    SELECT x.* FROM vr.notification_delivery x
      JOIN vr.notification_channel k ON k.channel_id = x.channel_id
      JOIN vr.outbox e ON e.event_id = x.event_id
     WHERE x.tenant_id = c.tenant_id AND x.state = 'PENDING' AND x.next_attempt_at <= now()
       AND (x.lease_until IS NULL OR x.lease_until <= now()) AND k.state = 'ACTIVE'
     ORDER BY e.outbox_id
     LIMIT p_limit
       FOR UPDATE OF x SKIP LOCKED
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

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007, nothing new is executable by PUBLIC. prov_bind_login was created anew, so it gets its grant again;
-- the replaced functions keep theirs. No runtime login reads the bindings, so none reads the new id there.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION vr.role_exposure(uuid, text, text, timestamptz),
                           vr.awaits_recovery_resume(vr.tenant),
                           vr_api.prov_bind_login(name, uuid, text, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.prov_bind_login(name, uuid, text, uuid, text[]) TO vr_rt_provisioning;
