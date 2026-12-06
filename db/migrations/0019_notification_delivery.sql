-- 0019 — Notification delivery: the events of the outbox reach the endpoints subscribed to them, at
-- least once, in a signed envelope.
--
-- Source: VolumeRail Master Foundation v1.2.0.
--   * System architecture §1 (ADR06): "SQL-owned durable jobs/outbox"; a message broker is "Not initially;
--     DB outbox is authoritative"; "Initial deployment units: API/web, execution gateway/worker and
--     reconciliation/notifications worker".
--   * Data model, Inbox/Outbox/Job: "Durable unique message IDs, payload hashes, consumer/version, next action,
--     retries; no money inferred from job success". "Use database time for lease/deadline checks."
--   * §9: "Webhooks have immutable event ID, tenant/resource ID, resource version, schema version and
--     occurred/recorded timestamps. Sign raw body with scoped HMAC key and key ID, include delivery timestamp,
--     support rotation, reject stale/replayed signatures, and treat delivery as at least once." "Event
--     publication is in the same SQL transaction as its source fact. Consumer completion is uniquely recorded
--     with its effects."
--   * Threat model, "Webhook destination SSRF / report injection": "Private/link-local address rejection
--     including redirects/DNS rebinding; separate egress"; containment: "Disable destination, rotate impacted
--     key". Merchant account takeover: "change alerts".
--   * "External notifications link to an authenticated platform case; clicking a message is not an
--     authorization to move funds."
--
-- Before: the outbox recorded every event in the transaction of its fact (0002), and nothing delivered it.
--
-- The catalogue. vr.event_type names each event the kernel records, the type of the resource it is about and
-- the version of its schema (1 for all). The outbox now refuses an event outside the catalogue, or about
-- another type of resource.
--
-- Channels. vr.notification_channel is one https endpoint of a tenant: the IDs of the keys that sign what it
-- receives (the keys stay outside the database, one or two of them so that a rotation can overlap), the
-- event types it subscribes to, and its retries. Provisioning creates a channel; one operations person
-- disables it at once, also while the tenant is paused. Nothing else changes a channel: a new endpoint, new
-- keys or other subscriptions are a new channel. Both changes are events themselves
-- (notification_channel.created, notification_channel.disabled), so another channel can carry the alert.
--
-- The endpoint is checked when the channel is created ("URL changes checked against SSRF"): https only, no
-- credentials, no fragment; a host name with a public suffix, or an address outside the private, loopback,
-- link-local, shared, documentation, multicast and reserved ranges.
--
-- Fan-out. vr.emit now records one delivery for each active channel of the tenant subscribed to the event's
-- type, in the same transaction as the event: a fact that rolls back leaves neither. A channel receives the
-- events recorded after it was created; nothing replays older ones.
--
-- Delivery. A worker of the tenant claims due deliveries (claim_notifications). The worker runs as the
-- reconciliation purpose, as the foundation's "reconciliation/notifications worker". Each claim is an attempt
-- (vr.notification_attempt) under a lease of database time, with a fresh token; claims skip rows that another
-- claim holds, so two workers never hold the same delivery. The worker reports the attempt's outcome with its
-- token (report_notification). Each attempt's outcome is recorded once.
--   * A delivered attempt completes the delivery, whichever attempt it was: the event did reach the endpoint.
--   * A failed attempt schedules the next one after the channel's retry interval, doubled after each attempt
--     and at most a day, or gives up (DEAD) after the channel's attempts. It does so only while it still holds
--     the lease: a late failure changes nothing that a newer attempt holds.
--   * An attempt that never reports loses its lease; the next claim counts it, and a delivery whose attempts
--     are used up is given up at that claim.
-- A disabled channel gets nothing more: no new event fans out to it, and no worker claims its deliveries.
--
-- The envelope. A claim returns the exact body to sign: the event's ID, type and schema version, the tenant,
-- the resource's type and ID, the event's position in the outbox, the time it was recorded (UTC), its
-- payload and the payload's hash. Every attempt of a delivery carries the same body. The worker signs the
-- delivery time and the body with HMAC-SHA256 under each key of the channel that it holds
-- (modules/notifications), and a receiver verifies the signature and drops an event ID it has seen.
--
-- What already held: payloads carry resource references and no credentials, destinations or bank details
-- (0002), and no login or person (0012). No delivery touches money: nothing here posts, reserves or releases.
--
-- Not here: a transport (P0 has no egress: DNS resolution, redirects and connect-time address checks belong to
-- the transport that P1 builds, with its own egress); a merchant admin managing its own channels under
-- step-up; commands that rotate a channel's keys; a version per resource (the position in the outbox orders
-- events as they were written; consumers fetch current state); an alert when a delivery gives up; replaying
-- events recorded before a channel existed.

-- ---------------------------------------------------------------------------------------------
-- The catalogue of events
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.event_type (
  event_type     text PRIMARY KEY CHECK (event_type ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'),
  aggregate_type text NOT NULL CHECK (aggregate_type ~ '^[a-z][a-z_]*$'),
  schema_version integer NOT NULL CHECK (schema_version > 0),
  UNIQUE (event_type, aggregate_type)
);
COMMENT ON TABLE vr.event_type IS 'Every event the kernel records, the type of resource it is about, and its schema version (contracts/events.json).';

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES
  ('approval.proposed', 'approval_proposal', 1),
  ('bank_receipt.registered', 'bank_receipt', 1),
  ('beneficiary.version_created', 'beneficiary_version', 1),
  ('book.payout_limits_changed', 'book', 1),
  ('book.unfrozen', 'book', 1),
  ('collection.recognized', 'collection', 1),
  ('collection.released', 'collection', 1),
  ('exception.external_debit', 'book', 1),
  ('fee.resolved', 'payment_order', 1),
  ('freeze.applied', 'book', 1),
  ('funding.recorded', 'book', 1),
  ('incident.contradictory_result', 'payment_order', 1),
  ('incident.recovery_receipt', 'book', 1),
  ('invoice.issued', 'service_invoice', 1),
  ('invoice.paid', 'service_invoice', 1),
  ('invoice.reversed', 'service_invoice', 1),
  ('notification_channel.created', 'notification_channel', 1),
  ('notification_channel.disabled', 'notification_channel', 1),
  ('obligation.discharged', 'obligation', 1),
  ('order.cancel_requested', 'payment_order', 1),
  ('order.cancelled', 'payment_order', 1),
  ('order.dispatch_committed', 'payment_order', 1),
  ('order.executed', 'payment_order', 1),
  ('order.hold_expired', 'payment_order', 1),
  ('order.not_executed', 'payment_order', 1),
  ('order.processing', 'payment_order', 1),
  ('order.reserved', 'payment_order', 1),
  ('order.send_authorized', 'payment_order', 1),
  ('order.unknown', 'payment_order', 1),
  ('payout.approved', 'payment_order', 1),
  ('payout.review_required', 'payment_order', 1),
  ('prefund.corrected', 'book', 1),
  ('prefund.recognized', 'book', 1),
  ('settlement.committed', 'obligation', 1),
  ('settlement_destination.approved', 'book', 1),
  ('settlement_destination.revoked', 'book', 1),
  ('tenant.paused', 'tenant', 1),
  ('tenant.resumed', 'tenant', 1);

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.event_type FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.event_type FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- The outbox records only catalogued events, each about the type of resource its catalogue entry names.
ALTER TABLE vr.outbox ADD CONSTRAINT outbox_event_type FOREIGN KEY (event_type, aggregate_type)
  REFERENCES vr.event_type (event_type, aggregate_type);
-- Deliveries refer to an event of their own tenant.
ALTER TABLE vr.outbox ADD CONSTRAINT outbox_tenant_event UNIQUE (tenant_id, event_id);

INSERT INTO vr.state_transition VALUES
  ('notification_channel', 'ACTIVE', 'DISABLED'),
  ('notification_delivery', 'PENDING', 'DELIVERED'),
  ('notification_delivery', 'PENDING', 'DEAD');

-- ---------------------------------------------------------------------------------------------
-- Endpoints
-- ---------------------------------------------------------------------------------------------

-- Whether an address may receive notifications: not private, loopback, link-local, shared (CGNAT),
-- documentation, benchmarking, multicast, reserved, IPv4-mapped or translated.
CREATE FUNCTION vr.public_address(p inet) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY[
        '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
        '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24',
        '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
        '::/96', '::ffff:0:0/96', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', '2001::/23', '2001:db8::/32',
        '2002::/16', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8']::cidr[]) r
     WHERE family(r) = family(p) AND p <<= r)
$$;

-- Why an endpoint cannot receive notifications, or NULL if it can.
CREATE FUNCTION vr.notification_endpoint_problem(p_endpoint text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_bracketed boolean; v_authority text; v_host text; v_port text; v_ip inet;
BEGIN
  IF p_endpoint IS NULL OR length(p_endpoint) > 2048 OR p_endpoint !~ '^https://[^/?#]' THEN
    RETURN 'an endpoint must be an https URL of at most 2048 characters';
  END IF;
  IF p_endpoint ~ '[[:space:][:cntrl:]\\]' THEN
    RETURN 'an endpoint cannot contain spaces, control characters or backslashes';
  END IF;
  IF position('#' IN p_endpoint) > 0 THEN
    RETURN 'an endpoint cannot carry a fragment';
  END IF;
  v_authority := substring(p_endpoint FROM '^https://([^/?#]*)');
  IF position('@' IN v_authority) > 0 THEN
    RETURN 'an endpoint cannot carry credentials';
  END IF;
  v_bracketed := left(v_authority, 1) = '[';
  IF v_bracketed THEN
    v_host := substring(v_authority FROM '^\[([0-9A-Fa-f:.]+)\](?::[0-9]{1,5})?$');
    v_port := substring(v_authority FROM '^\[[0-9A-Fa-f:.]+\]:([0-9]{1,5})$');
  ELSE
    v_host := lower(substring(v_authority FROM '^([A-Za-z0-9.-]+)(?::[0-9]{1,5})?$'));
    v_port := substring(v_authority FROM '^[A-Za-z0-9.-]+:([0-9]{1,5})$');
  END IF;
  IF v_host IS NULL THEN
    RETURN 'an endpoint''s host is malformed';
  END IF;
  IF v_port IS NOT NULL AND v_port::integer NOT BETWEEN 1 AND 65535 THEN
    RETURN 'an endpoint''s port must be 1-65535';
  END IF;
  IF v_bracketed OR v_host ~ '^[0-9.]+$' THEN
    -- An address. Dotted decimal only: other spellings (octal, hexadecimal, shortened) are read differently
    -- by different clients.
    IF NOT v_bracketed AND v_host !~ '^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$' THEN
      RETURN 'an endpoint''s address is malformed';
    END IF;
    BEGIN
      v_ip := v_host::inet;
    EXCEPTION WHEN invalid_text_representation THEN
      RETURN 'an endpoint''s address is malformed';
    END;
    IF v_bracketed <> (family(v_ip) = 6) THEN
      RETURN 'an endpoint''s address is malformed';
    END IF;
    IF NOT vr.public_address(v_ip) THEN
      RETURN 'an endpoint cannot be a private, loopback, link-local or reserved address';
    END IF;
    RETURN NULL;
  END IF;
  v_host := rtrim(v_host, '.');
  IF v_host !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
     OR v_host ~ '(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|arpa)$' THEN
    RETURN 'an endpoint needs a public host name';
  END IF;
  RETURN NULL;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Channels
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.notification_channel (
  channel_id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES vr.tenant,
  name                  text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  endpoint              text NOT NULL CONSTRAINT notification_channel_endpoint
                          CHECK (vr.notification_endpoint_problem(endpoint) IS NULL),
  signing_key_ids       text[] NOT NULL CONSTRAINT notification_channel_keys CHECK (
                          array_ndims(signing_key_ids) = 1 AND cardinality(signing_key_ids) BETWEEN 1 AND 2
                          AND array_to_string(signing_key_ids, ',', '?') ~ '^[A-Za-z0-9_-]{3,64}(,[A-Za-z0-9_-]{3,64})?$'
                          AND (cardinality(signing_key_ids) = 1 OR signing_key_ids[1] <> signing_key_ids[2])),
  event_types           text[] NOT NULL,
  max_attempts          integer NOT NULL DEFAULT 10 CHECK (max_attempts BETWEEN 1 AND 50),
  retry_seconds         integer NOT NULL DEFAULT 30 CHECK (retry_seconds BETWEEN 1 AND 3600),
  state                 text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'DISABLED')),
  disabled_reason       text CHECK (length(disabled_reason) BETWEEN 3 AND 500),
  disabled_at           timestamptz,
  disabled_by_login     name,
  disabled_by_person_id uuid REFERENCES vr.person,
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, channel_id),
  CONSTRAINT notification_channel_disabled CHECK (
    num_nonnulls(disabled_reason, disabled_at, disabled_by_login, disabled_by_person_id)
      = CASE state WHEN 'ACTIVE' THEN 0 ELSE 4 END)
);
COMMENT ON COLUMN vr.notification_channel.signing_key_ids IS
  'IDs of the keys that sign what the channel receives; the keys themselves are held outside the database.';

-- A channel subscribes to catalogued event types, each once.
CREATE FUNCTION vr.check_channel_subscriptions() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_unknown text;
BEGIN
  IF NEW.event_types IS NULL OR cardinality(NEW.event_types) NOT BETWEEN 1 AND 100
     OR array_ndims(NEW.event_types) <> 1 OR array_position(NEW.event_types, NULL) IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a channel subscribes to 1-100 event types';
  END IF;
  IF (SELECT count(DISTINCT e) FROM unnest(NEW.event_types) e) <> cardinality(NEW.event_types) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a channel names each event type once';
  END IF;
  SELECT string_agg(e, ', ' ORDER BY e) INTO v_unknown
    FROM unnest(NEW.event_types) e WHERE NOT EXISTS (SELECT 1 FROM vr.event_type t WHERE t.event_type = e);
  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = format('unknown event types: %s', v_unknown);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER subscriptions BEFORE INSERT ON vr.notification_channel FOR EACH ROW
  EXECUTE FUNCTION vr.check_channel_subscriptions();
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.notification_channel FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('notification_channel:state', 'once:disabled_reason', 'once:disabled_at',
                                   'once:disabled_by_login', 'once:disabled_by_person_id');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.notification_channel FOR EACH STATEMENT
  EXECUTE FUNCTION vr.forbid_mutation();

-- ---------------------------------------------------------------------------------------------
-- Deliveries and attempts
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.notification_delivery (
  delivery_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  channel_id      uuid NOT NULL,
  event_id        uuid NOT NULL,
  state           text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'DELIVERED', 'DEAD')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL,
  lease_token     uuid,
  lease_until     timestamptz,
  delivered_at    timestamptz,
  dead_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (channel_id, event_id),
  UNIQUE (tenant_id, delivery_id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES vr.notification_channel (tenant_id, channel_id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES vr.outbox (tenant_id, event_id),
  CONSTRAINT notification_delivery_lease CHECK (
    (lease_token IS NULL) = (lease_until IS NULL) AND (state = 'PENDING' OR lease_token IS NULL)),
  CONSTRAINT notification_delivery_end CHECK (
    (state = 'DELIVERED') = (delivered_at IS NOT NULL) AND (state = 'DEAD') = (dead_at IS NOT NULL))
);
CREATE INDEX notification_delivery_due ON vr.notification_delivery (tenant_id, next_attempt_at) WHERE state = 'PENDING';

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.notification_delivery FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('notification_delivery:state', 'attempts', 'next_attempt_at', 'lease_token',
                                   'lease_until', 'once:delivered_at', 'once:dead_at');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.notification_delivery FOR EACH STATEMENT
  EXECUTE FUNCTION vr.forbid_mutation();

-- One row per claim. The outcome is recorded once, when the worker reports it; an attempt whose worker never
-- reports keeps no outcome.
CREATE TABLE vr.notification_attempt (
  tenant_id        uuid NOT NULL,
  delivery_id      uuid NOT NULL,
  attempt          integer NOT NULL CHECK (attempt > 0),
  lease_token      uuid NOT NULL UNIQUE,
  claimed_by_login name NOT NULL,
  claimed_at       timestamptz NOT NULL,
  lease_until      timestamptz NOT NULL,
  outcome          text CHECK (outcome IN ('DELIVERED', 'FAILED')),
  status_code      integer CHECK (status_code BETWEEN 100 AND 599),
  error            text CHECK (length(error) BETWEEN 1 AND 200),
  reported_at      timestamptz,
  PRIMARY KEY (delivery_id, attempt),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES vr.notification_delivery (tenant_id, delivery_id),
  CONSTRAINT notification_attempt_outcome CHECK (
    (outcome IS NULL) = (reported_at IS NULL)
    AND (outcome IS NOT NULL OR (status_code IS NULL AND error IS NULL))
    AND (outcome IS DISTINCT FROM 'DELIVERED' OR (status_code BETWEEN 200 AND 299 AND error IS NULL))
    AND (outcome IS DISTINCT FROM 'FAILED' OR status_code IS NULL OR status_code NOT BETWEEN 200 AND 299))
);

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.notification_attempt FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('once:outcome', 'once:status_code', 'once:error', 'once:reported_at');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.notification_attempt FOR EACH STATEMENT
  EXECUTE FUNCTION vr.forbid_mutation();

-- Row-level security, keyed on the login's binding like every tenant table. Provisioning creates channels
-- and may record control events (0007), so it reads channels and writes deliveries of any tenant.
ALTER TABLE vr.notification_channel ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.notification_channel FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()) OR (SELECT vr.rls_is_provisioner()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()) OR (SELECT vr.rls_is_provisioner()));
ALTER TABLE vr.notification_delivery ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.notification_delivery FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()) OR (SELECT vr.rls_is_provisioner()));
ALTER TABLE vr.notification_attempt ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.notification_attempt FOR ALL
  USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));

-- ---------------------------------------------------------------------------------------------
-- Fan-out: one delivery per subscribed channel, in the transaction of the event
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr.emit(p_tenant uuid, p_event_type text, p_aggregate_type text, p_aggregate_id uuid,
                                   p_payload jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_event uuid := gen_random_uuid();
BEGIN
  INSERT INTO vr.outbox (event_id, tenant_id, event_type, aggregate_type, aggregate_id, payload, payload_hash)
  VALUES (v_event, p_tenant, p_event_type, p_aggregate_type, p_aggregate_id, p_payload, vr.digest(p_payload));
  INSERT INTO vr.notification_delivery (tenant_id, channel_id, event_id, next_attempt_at)
  SELECT ch.tenant_id, ch.channel_id, v_event, clock_timestamp()
    FROM vr.notification_channel ch
   WHERE ch.tenant_id = p_tenant AND ch.state = 'ACTIVE' AND p_event_type = ANY (ch.event_types);
END $$;

-- The body a channel receives for an event: the same on every attempt.
CREATE FUNCTION vr.notification_envelope(o vr.outbox) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'event_id', o.event_id, 'event_type', o.event_type, 'schema_version', t.schema_version,
    'tenant_id', o.tenant_id, 'resource', jsonb_build_object('type', o.aggregate_type, 'id', o.aggregate_id),
    'sequence', o.outbox_id,
    'recorded_at', to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'payload', o.payload, 'payload_hash', o.payload_hash)
    FROM vr.event_type t WHERE t.event_type = o.event_type
$$;

-- ---------------------------------------------------------------------------------------------
-- Commands
-- ---------------------------------------------------------------------------------------------

-- Provisioning: a tenant's channel. Its endpoint, keys and subscriptions never change.
CREATE FUNCTION vr_api.prov_create_notification_channel(
  p_tenant_id uuid, p_name text, p_endpoint text, p_signing_key_ids text[], p_event_types text[],
  p_max_attempts integer DEFAULT 10, p_retry_seconds integer DEFAULT 30)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  v_problem text := vr.notification_endpoint_problem(p_endpoint);
  ch vr.notification_channel;
BEGIN
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = v_problem;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.tenant t WHERE t.tenant_id = p_tenant_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'unknown tenant';
  END IF;
  BEGIN
    INSERT INTO vr.notification_channel (tenant_id, name, endpoint, signing_key_ids, event_types, max_attempts,
                                         retry_seconds)
    VALUES (p_tenant_id, p_name, p_endpoint, p_signing_key_ids, p_event_types, p_max_attempts, p_retry_seconds)
    RETURNING * INTO ch;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the tenant already has a channel of this name';
    WHEN check_violation OR not_null_violation THEN
      RAISE EXCEPTION USING ERRCODE = 'VR422',
        MESSAGE = 'a channel needs a name of 3-63 lowercase letters, digits or hyphens, one or two different '
                  'signing key IDs of 3-64 letters, digits, hyphens or underscores, 1-50 attempts and a retry '
                  'interval of 1-3600 seconds';
  END;
  PERFORM vr.emit(ch.tenant_id, 'notification_channel.created', 'notification_channel', ch.channel_id,
                  jsonb_build_object('channel_id', ch.channel_id, 'name', ch.name,
                                     'endpoint_host', substring(ch.endpoint FROM '^https://([^/?#]*)'),
                                     'signing_key_ids', to_jsonb(ch.signing_key_ids),
                                     'event_types', to_jsonb(ch.event_types)));
  RETURN jsonb_build_object('channel_id', ch.channel_id, 'tenant_id', ch.tenant_id, 'name', ch.name,
                            'signing_key_ids', to_jsonb(ch.signing_key_ids), 'event_types', to_jsonb(ch.event_types),
                            'max_attempts', ch.max_attempts, 'retry_seconds', ch.retry_seconds, 'state', ch.state);
END $$;

-- Operations: disable a channel at once ("Disable destination, rotate impacted key"), also while the
-- tenant is paused. Its pending deliveries stay pending and are not claimed.
CREATE FUNCTION vr_api.disable_notification_channel(p_channel_id uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  ch vr.notification_channel; v_pending integer;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'reason must be 3-500 characters';
  END IF;
  -- FOR NO KEY UPDATE: events being recorded at the same time keep their deliveries' references to the channel.
  SELECT * INTO ch FROM vr.notification_channel
   WHERE channel_id = p_channel_id AND tenant_id = c.tenant_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'channel is not in the caller''s scope';
  END IF;
  IF ch.state = 'DISABLED' THEN
    RETURN jsonb_build_object('channel_id', ch.channel_id, 'state', ch.state, 'changed', false);
  END IF;
  UPDATE vr.notification_channel
     SET state = 'DISABLED', disabled_reason = p_reason, disabled_at = now(), disabled_by_login = session_user,
         disabled_by_person_id = c.person_id
   WHERE channel_id = ch.channel_id;
  SELECT count(*) INTO v_pending FROM vr.notification_delivery
   WHERE channel_id = ch.channel_id AND state = 'PENDING';
  PERFORM vr.emit(c.tenant_id, 'notification_channel.disabled', 'notification_channel', ch.channel_id,
                  jsonb_build_object('channel_id', ch.channel_id, 'name', ch.name, 'pending', v_pending));
  RETURN jsonb_build_object('channel_id', ch.channel_id, 'state', 'DISABLED', 'changed', true, 'pending', v_pending);
END $$;

-- The notifications worker: claim due deliveries of the caller's tenant under a lease. Rows another claim
-- holds are skipped; a lease that has run out may be claimed again, and counts as an attempt.
CREATE FUNCTION vr_api.claim_notifications(p_limit integer DEFAULT 10, p_lease_seconds integer DEFAULT 60)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  d vr.notification_delivery; ch vr.notification_channel; o vr.outbox;
  v_token uuid; v_until timestamptz; v_out jsonb := '[]'::jsonb;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a claim takes 1-100 deliveries';
  END IF;
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a lease lasts 1-3600 seconds';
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

-- The notifications worker: the outcome of one attempt, named by its lease token.
CREATE FUNCTION vr_api.report_notification(p_delivery_id uuid, p_lease_token uuid, p_delivered boolean,
                                           p_status_code integer DEFAULT NULL, p_error text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  d vr.notification_delivery; a vr.notification_attempt; ch vr.notification_channel;
  v_outcome text := CASE WHEN p_delivered THEN 'DELIVERED' ELSE 'FAILED' END;
BEGIN
  IF p_delivered IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'an attempt was delivered or it failed';
  END IF;
  SELECT * INTO d FROM vr.notification_delivery
   WHERE delivery_id = p_delivery_id AND tenant_id = c.tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'delivery is not in the caller''s scope';
  END IF;
  SELECT * INTO a FROM vr.notification_attempt WHERE delivery_id = d.delivery_id AND lease_token = p_lease_token;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'no attempt of this delivery holds this lease';
  END IF;
  IF a.outcome IS NOT NULL THEN
    IF a.outcome = v_outcome AND a.status_code IS NOT DISTINCT FROM p_status_code
       AND a.error IS NOT DISTINCT FROM p_error THEN
      RETURN jsonb_build_object('delivery_id', d.delivery_id, 'attempt', a.attempt, 'outcome', a.outcome,
                                'state', d.state, 'attempts', d.attempts, 'next_attempt_at', d.next_attempt_at,
                                'replayed', true);
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the outcome of this attempt is already recorded';
  END IF;
  BEGIN
    UPDATE vr.notification_attempt
       SET outcome = v_outcome, status_code = p_status_code, error = p_error, reported_at = now()
     WHERE delivery_id = a.delivery_id AND attempt = a.attempt;
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a delivered attempt reports a 2xx status and no error; a failed one reports no 2xx status and '
                'at most 200 characters of error';
  END;
  IF d.state = 'PENDING' THEN
    IF p_delivered THEN
      UPDATE vr.notification_delivery
         SET state = 'DELIVERED', delivered_at = now(), lease_token = NULL, lease_until = NULL
       WHERE delivery_id = d.delivery_id
       RETURNING * INTO d;
    ELSIF d.lease_token = p_lease_token THEN
      SELECT * INTO STRICT ch FROM vr.notification_channel WHERE channel_id = d.channel_id;
      IF d.attempts >= ch.max_attempts THEN
        UPDATE vr.notification_delivery SET state = 'DEAD', dead_at = now(), lease_token = NULL, lease_until = NULL
         WHERE delivery_id = d.delivery_id
         RETURNING * INTO d;
      ELSE
        UPDATE vr.notification_delivery
           SET next_attempt_at = now() + make_interval(secs => least(86400,
                                   ch.retry_seconds * power(2, least(d.attempts, 20) - 1))),
               lease_token = NULL, lease_until = NULL
         WHERE delivery_id = d.delivery_id
         RETURNING * INTO d;
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('delivery_id', d.delivery_id, 'attempt', a.attempt, 'outcome', v_outcome,
                            'state', d.state, 'attempts', d.attempts, 'next_attempt_at', d.next_attempt_at,
                            'replayed', false);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.event_type, vr.notification_channel, vr.notification_delivery, vr.notification_attempt FROM PUBLIC;
GRANT SELECT ON vr.event_type TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations,
                                 vr_rt_finance;
GRANT SELECT ON vr.notification_channel, vr.notification_delivery, vr.notification_attempt
  TO vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation, vr_rt_operations, vr_rt_finance;
-- The merchant reads its channels without the people who disabled them, and its deliveries. Attempts name
-- the worker's login, so the merchant reads none.
GRANT SELECT (channel_id, tenant_id, name, endpoint, signing_key_ids, event_types, max_attempts, retry_seconds, state,
              disabled_reason, disabled_at, created_at) ON vr.notification_channel TO vr_rt_api;
GRANT SELECT ON vr.notification_delivery TO vr_rt_api;

REVOKE EXECUTE ON FUNCTION
  vr.public_address(inet), vr.notification_endpoint_problem(text), vr.check_channel_subscriptions(),
  vr.notification_envelope(vr.outbox),
  vr_api.prov_create_notification_channel(uuid, text, text, text[], text[], integer, integer),
  vr_api.disable_notification_channel(uuid, text), vr_api.claim_notifications(integer, integer),
  vr_api.report_notification(uuid, uuid, boolean, integer, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.prov_create_notification_channel(uuid, text, text, text[], text[], integer, integer)
  TO vr_rt_provisioning;
GRANT EXECUTE ON FUNCTION vr_api.disable_notification_channel(uuid, text) TO vr_rt_operations;
GRANT EXECUTE ON FUNCTION vr_api.claim_notifications(integer, integer),
                          vr_api.report_notification(uuid, uuid, boolean, integer, text) TO vr_rt_reconciliation;
