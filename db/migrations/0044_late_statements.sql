-- 0044 — A late statement. A book goes on only as long as the processor's statements show its account. When the next
-- complete statement is overdue the kernel says so, and when it is overdue for longer nothing new goes out until it is here.
--
-- Source: the reliability target, "ingest every available statement period within one business day" and "source coverage and
-- overdue settlement matter as much as HTTP uptime"; the pilot's boundaries, "missed coverage and unmatched money trigger
-- defined pauses"; the financial specification, "Missing or conflicting material evidence freezes new outgoing instructions
-- in that funding perimeter while reconciliation continues" and "Unknown or stale observations cannot increase
-- availability"; the data model, "Use database time for lease/deadline checks"; the approval envelope, its "Mandatory
-- independent approval" for a "risk-limit increase".
--
-- Before this migration a statement was compared when somebody brought one (0043). Without one nothing happened: a book could
-- pay out for months on callbacks alone.
--
--   * The statements of a perimeter are complete until the end of the last one that follows the first without a hole, each
--     compared and none INCOMPLETE. One with breaks is complete: what differs froze the perimeter already, and two people
--     decide on that. Before the first complete one the time counts from the first movement that the kernel recorded; an
--     account that never moved owes no statement.
--   * Two new payout limits of a servicing book (0018), in seconds since the statements are complete: statement_alert_seconds,
--     when the next one is late, and statement_stop_seconds, when payments stop. Both contain the length of a period: a
--     statement of a day that comes within a day is at most two days old. That is the default of the alert; the stop is two
--     days later, for a weekend. Both defaults are the kernel's own choice. It has no calendar of business days.
--   * Past the stop, vr.require_execution_open refuses (VR423): no payout, refund, dispatch, send, checker's approval or
--     settlement. It reads the database's clock, so it needs no worker to notice. Evidence is recorded and compared as before.
--     The first complete statement that is recent enough opens it again, without a decision of anybody. A freeze is another
--     matter and stays (0013).
--   * Raising either limit takes two people, lowering them one, as with every payout limit. Past the stop two people may
--     still raise these two, and no other one: a processor that cannot give a statement for a while must not lock the money
--     for ever. The change records who, why and on what evidence.
--   * check_statement_coverage (purpose reconciliation, on a timer) looks at every servicing book of the tenant. When a book
--     becomes LATE or STOPPED, or CURRENT again, it records that and sends book.statement_coverage_changed, once. If it does
--     not run, the alert is missing and the stop is not.
--   * Whoever lifts a freeze or a pause sees until when the statements are complete and when payments stop.
--
-- Also corrected (0043): a shorter export of an earlier period left a time without a statement behind it, and the exposure
-- went on saying that everything matched until the end of the last period. The hole is now looked for whenever the statements
-- are read, not only when one of them is compared.
--
-- Not here: calendars of a country or a processor; a hole that two people accept because the processor lost the time in it,
-- which stops the book again when the limits they raised run out, after at most 366 days; the coverage of the settlement
-- bank's statements. A new version of an old period interrupts the statements until it is compared.
-- Books created before this migration get the defaults; none exist outside tests.

INSERT INTO vr.event_type (event_type, aggregate_type, schema_version) VALUES ('book.statement_coverage_changed', 'book', 1);

-- ---------------------------------------------------------------------------------------------
-- Until when the statements are complete
-- ---------------------------------------------------------------------------------------------

-- The statements in force of a perimeter as its last comparisons left them. A hole or an overlap between two of them is
-- looked for here again: a new version of one can open it after the other was compared. Every payment asks this, so it reads
-- the statements in the order of their index and not by vr.statement_in_force, whose plan depends on fresh statistics.
CREATE FUNCTION vr.statement_chain(p_perimeter uuid)
RETURNS TABLE (statement_id uuid, version integer, period_from timestamptz, period_to timestamptz, state text, gaps text[],
               breaks integer)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT y.statement_id, y.version, y.period_from, y.period_to,
         CASE WHEN y.state IS NULL THEN 'NOT_COMPARED' WHEN y.hole IS NOT NULL THEN 'INCOMPLETE' ELSE y.state END,
         CASE WHEN y.state IS NULL THEN '{}'
              ELSE (SELECT coalesce(array_agg(DISTINCT g.gap ORDER BY g.gap), '{}') FROM unnest(y.gaps || y.hole) AS g (gap)
                     WHERE g.gap IS NOT NULL) END,
         coalesce(y.break_count, 0)
    FROM (SELECT s.statement_id, s.version, s.period_from, s.period_to, k.state, k.gaps, k.break_count,
                 CASE WHEN lag(s.period_to) OVER w < s.period_from THEN 'PRIOR_PERIOD'
                      WHEN lag(s.period_to) OVER w > s.period_from THEN 'OVERLAP' END AS hole
            FROM (SELECT DISTINCT ON (z.period_from) z.* FROM vr.statement z WHERE z.perimeter_id = p_perimeter
                   ORDER BY z.period_from, z.version DESC) s
            LEFT JOIN LATERAL (SELECT x.state, x.gaps, x.break_count FROM vr.statement_comparison x
                                WHERE x.statement_id = s.statement_id ORDER BY x.run_no DESC LIMIT 1) k ON true
          WINDOW w AS (ORDER BY s.period_from)) y
$$;

CREATE INDEX external_movement_recorded ON vr.external_movement (perimeter_id, recorded_at);

ALTER TABLE vr.book
  ADD COLUMN statement_alert_seconds integer NOT NULL DEFAULT 172800,
  ADD COLUMN statement_stop_seconds integer NOT NULL DEFAULT 345600,
  ADD CONSTRAINT book_statement_limits CHECK (statement_alert_seconds BETWEEN 1 AND statement_stop_seconds
                                              AND statement_stop_seconds <= 31622400);
COMMENT ON COLUMN vr.book.statement_alert_seconds IS
  'So long after the statements of the perimeter are complete the next one is late. Set when the book is created; changes only as a recorded change of the book''s payout limits.';
COMMENT ON COLUMN vr.book.statement_stop_seconds IS
  'So long after the statements of the perimeter are complete nothing new goes out. Set when the book is created; changes only as a recorded change of the book''s payout limits.';

-- Where a book stands at p_at.
CREATE FUNCTION vr.statement_coverage(b vr.book, p_at timestamptz, OUT complete_until timestamptz, OUT alert_at timestamptz,
                                      OUT stops_at timestamptz, OUT level text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.complete_until, t.alert_at, t.stops_at,
         CASE WHEN p_at >= t.stops_at THEN 'STOPPED' WHEN p_at >= t.alert_at THEN 'LATE' ELSE 'CURRENT' END
    FROM (SELECT c.complete_until, f.since + make_interval(secs => b.statement_alert_seconds) AS alert_at,
                 f.since + make_interval(secs => b.statement_stop_seconds) AS stops_at
            FROM (SELECT max(x.period_to) FILTER (WHERE x.so_far) AS complete_until
                    FROM (SELECT s.period_to, bool_and(s.state IN ('MATCHED', 'BREAKS')) OVER (ORDER BY s.period_from) AS so_far
                            FROM vr.statement_chain(b.perimeter_id) s) x) c,
                 LATERAL (SELECT coalesce(c.complete_until, (SELECT min(m.recorded_at) FROM vr.external_movement m
                                                              WHERE m.perimeter_id = b.perimeter_id)) AS since) f) t
$$;

-- ---------------------------------------------------------------------------------------------
-- Nothing new goes out past the stop
-- ---------------------------------------------------------------------------------------------

-- The tenant is not paused, the perimeter not frozen and the roles are in force: the body of the gate until now (0009).
CREATE FUNCTION vr.require_execution_authority(p_tenant vr.tenant, p_book vr.book) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_holder uuid; v_at timestamptz;
BEGIN
  IF p_tenant.execution_state <> 'ACTIVE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'tenant execution is paused';
  END IF;
  IF p_book.restriction_state <> 'OPEN' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('funding perimeter is frozen: %s', coalesce(p_book.restriction_reason, 'restricted'));
  END IF;
  IF p_book.book_class = 'SERVICING' THEN
    SELECT f.fund_holder_party_id INTO STRICT v_holder FROM vr.funding_perimeter f WHERE f.perimeter_id = p_book.perimeter_id;
    -- Fence: waits for a role change in progress; a later role change waits for this command.
    PERFORM 1 FROM vr.party p WHERE p.party_id IN (p_book.merchant_party_id, v_holder) ORDER BY p.party_id FOR SHARE;
    v_at := clock_timestamp();
    IF (vr.role_in_force(p_book.merchant_party_id, 'MERCHANT', p_book.asset_id, v_at)).party_role_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR423',
        MESSAGE = format('the merchant holds no MERCHANT role in force for %s', p_book.asset_id);
    END IF;
    IF (vr.role_in_force(v_holder, 'FUND_HOLDER', p_book.asset_id, v_at)).party_role_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'VR423',
        MESSAGE = format('the fund holder holds no FUND_HOLDER role in force for %s', p_book.asset_id);
    END IF;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION vr.require_execution_open(p_tenant vr.tenant, p_book vr.book) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v record;
BEGIN
  PERFORM vr.require_execution_authority(p_tenant, p_book);
  IF p_book.book_class = 'SERVICING' THEN
    v := vr.statement_coverage(p_book, clock_timestamp());
    IF v.level = 'STOPPED' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR423',
        MESSAGE = 'outgoing payments wait for a complete statement of the processor''s account: '
                  || coalesce('the last one ends ' || vr.utc_text(v.complete_until), 'there is none yet');
    END IF;
  END IF;
END $$;

-- What a raise of payout limits needs. Past the stop two people may still raise how long a book goes on without a statement;
-- that is how it goes on when the processor cannot give one.
CREATE FUNCTION vr.require_raise_open(p_tenant vr.tenant, p_book vr.book, p_raised text[]) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_raised <@ ARRAY['statement_alert_seconds', 'statement_stop_seconds'] THEN
    PERFORM vr.require_execution_authority(p_tenant, p_book);
  ELSE
    PERFORM vr.require_execution_open(p_tenant, p_book);
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Nine payout limits (0021 had seven)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr.payout_limits(b vr.book) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'payout_review_from', b.payout_review_from::text,
    'new_beneficiary_review_from', b.new_beneficiary_review_from::text,
    'payout_velocity_amount', b.payout_velocity_amount::text,
    'payout_velocity_count', b.payout_velocity_count,
    'payout_velocity_seconds', b.payout_velocity_seconds,
    'beneficiary_velocity_amount', b.beneficiary_velocity_amount::text,
    'beneficiary_velocity_count', b.beneficiary_velocity_count,
    'statement_alert_seconds', b.statement_alert_seconds,
    'statement_stop_seconds', b.statement_stop_seconds)
$$;

-- A later alert leaves people less time before the stop, so it is a raise too.
CREATE OR REPLACE FUNCTION vr.payout_limits_raised(p_before jsonb, p_after jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN (p_after->>'payout_review_from')::numeric > (p_before->>'payout_review_from')::numeric
         THEN 'payout_review_from' END,
    CASE WHEN (p_after->>'new_beneficiary_review_from')::numeric > (p_before->>'new_beneficiary_review_from')::numeric
         THEN 'new_beneficiary_review_from' END,
    CASE WHEN (p_after->>'payout_velocity_amount')::numeric > (p_before->>'payout_velocity_amount')::numeric
         THEN 'payout_velocity_amount' END,
    CASE WHEN (p_after->>'payout_velocity_count')::integer > (p_before->>'payout_velocity_count')::integer
         THEN 'payout_velocity_count' END,
    CASE WHEN (p_after->>'payout_velocity_seconds')::integer < (p_before->>'payout_velocity_seconds')::integer
         THEN 'payout_velocity_seconds' END,
    CASE WHEN (p_after->>'beneficiary_velocity_amount')::numeric > (p_before->>'beneficiary_velocity_amount')::numeric
         THEN 'beneficiary_velocity_amount' END,
    CASE WHEN (p_after->>'beneficiary_velocity_count')::integer > (p_before->>'beneficiary_velocity_count')::integer
         THEN 'beneficiary_velocity_count' END,
    CASE WHEN (p_after->>'statement_alert_seconds')::integer > (p_before->>'statement_alert_seconds')::integer
         THEN 'statement_alert_seconds' END,
    CASE WHEN (p_after->>'statement_stop_seconds')::integer > (p_before->>'statement_stop_seconds')::integer
         THEN 'statement_stop_seconds' END], NULL)
$$;

DROP FUNCTION vr_api.propose_payout_limits(uuid, text, text, text, integer, integer, text, integer, text, text, integer);
DROP FUNCTION vr_api.lower_payout_limits(uuid, text, text, text, integer, integer, text, integer, text);
DROP FUNCTION vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text, text, integer, integer, text, integer);
DROP FUNCTION vr.payout_limits_input(text, text, text, integer, integer, text, integer);

CREATE FUNCTION vr.payout_limits_input(p_payout_review_from text, p_new_beneficiary_review_from text,
                                       p_payout_velocity_amount text, p_payout_velocity_count integer,
                                       p_payout_velocity_seconds integer, p_beneficiary_velocity_amount text,
                                       p_beneficiary_velocity_count integer, p_statement_alert_seconds integer,
                                       p_statement_stop_seconds integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_payout_review_from IS NULL OR p_payout_review_from !~ '^[1-9][0-9]{0,37}$'
     OR p_new_beneficiary_review_from IS NULL OR p_new_beneficiary_review_from !~ '^[1-9][0-9]{0,37}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'payout review thresholds must be positive amounts of integer minor units';
  END IF;
  IF p_new_beneficiary_review_from::numeric > p_payout_review_from::numeric THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a payout to a new beneficiary cannot need a checker only from a higher amount than every payout';
  END IF;
  IF p_payout_velocity_amount IS NULL OR p_payout_velocity_amount !~ '^(0|[1-9][0-9]{0,37})$'
     OR p_payout_velocity_count IS NULL OR p_payout_velocity_count < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'payout velocity caps must be an amount of integer minor units and a number of payouts, 0 or more';
  END IF;
  IF p_payout_velocity_seconds IS NULL OR p_payout_velocity_seconds NOT BETWEEN 1 AND 2592000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'the window of the payout velocity caps must be 1 second to 30 days';
  END IF;
  IF p_beneficiary_velocity_amount IS NULL OR p_beneficiary_velocity_amount !~ '^(0|[1-9][0-9]{0,37})$'
     OR p_beneficiary_velocity_count IS NULL OR p_beneficiary_velocity_count < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'payout caps per beneficiary must be an amount of integer minor units and a number of payouts, 0 or more';
  END IF;
  IF NOT coalesce(p_statement_alert_seconds >= 1 AND p_statement_alert_seconds <= p_statement_stop_seconds
                  AND p_statement_stop_seconds <= 31622400, false) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'payments stop without a statement after at most 366 days, and the alert comes 1 second or more after it ended and no later than the stop';
  END IF;
  RETURN jsonb_build_object(
    'payout_review_from', p_payout_review_from, 'new_beneficiary_review_from', p_new_beneficiary_review_from,
    'payout_velocity_amount', p_payout_velocity_amount, 'payout_velocity_count', p_payout_velocity_count,
    'payout_velocity_seconds', p_payout_velocity_seconds,
    'beneficiary_velocity_amount', p_beneficiary_velocity_amount,
    'beneficiary_velocity_count', p_beneficiary_velocity_count,
    'statement_alert_seconds', p_statement_alert_seconds, 'statement_stop_seconds', p_statement_stop_seconds);
END $$;

DROP TRIGGER guard ON vr.book;
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.book FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('book_restriction:restriction_state', 'restriction_reason', 'updated_at',
                                   'payout_review_from', 'new_beneficiary_review_from', 'payout_velocity_amount',
                                   'payout_velocity_count', 'payout_velocity_seconds', 'beneficiary_velocity_amount',
                                   'beneficiary_velocity_count', 'statement_alert_seconds', 'statement_stop_seconds',
                                   'payout_limits_version');

-- The bodies as in 0021 and 0031, with nine limits and the gate above.
CREATE OR REPLACE FUNCTION vr.change_payout_limits(b vr.book, p_after jsonb, p_reason text, p_proposal_id uuid,
                                                   p_maker_person_id uuid, c vr.login_binding) RETURNS vr.payout_limit_change
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.payout_limit_change; v_constraint text;
BEGIN
  BEGIN
    INSERT INTO vr.payout_limit_change (tenant_id, book_id, limits_version, limits_before, limits_after, reason,
                                        proposal_id, maker_person_id, actor_login, actor_person_id)
    VALUES (b.tenant_id, b.book_id, b.payout_limits_version + 1, vr.payout_limits(b), p_after, p_reason,
            p_proposal_id, p_maker_person_id, session_user, c.person_id)
    RETURNING * INTO x;
  EXCEPTION WHEN check_violation THEN
    -- The table's own constraints, reported as the refusals they back.
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'payout_limit_change_independent' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
    ELSIF v_constraint = 'payout_limit_change_raise_approved' THEN
      RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
        'this change raises %s; a raise needs a second person (propose_payout_limits)',
        array_to_string(vr.payout_limits_raised(vr.payout_limits(b), p_after), ', '));
    END IF;
    RAISE;
  END;
  UPDATE vr.book SET payout_review_from = (p_after->>'payout_review_from')::numeric,
         new_beneficiary_review_from = (p_after->>'new_beneficiary_review_from')::numeric,
         payout_velocity_amount = (p_after->>'payout_velocity_amount')::numeric,
         payout_velocity_count = (p_after->>'payout_velocity_count')::integer,
         payout_velocity_seconds = (p_after->>'payout_velocity_seconds')::integer,
         beneficiary_velocity_amount = (p_after->>'beneficiary_velocity_amount')::numeric,
         beneficiary_velocity_count = (p_after->>'beneficiary_velocity_count')::integer,
         statement_alert_seconds = (p_after->>'statement_alert_seconds')::integer,
         statement_stop_seconds = (p_after->>'statement_stop_seconds')::integer,
         payout_limits_version = x.limits_version, updated_at = now()
   WHERE book_id = b.book_id;
  PERFORM vr.emit(b.tenant_id, 'book.payout_limits_changed', 'book', b.book_id,
                  jsonb_build_object('book_id', b.book_id, 'change_id', x.change_id, 'limits_version', x.limits_version,
                                     'limits_before', x.limits_before, 'limits_after', x.limits_after,
                                     'raised', to_jsonb(x.raised), 'proposal_id', x.proposal_id));
  RETURN x;
END $$;

CREATE FUNCTION vr_api.propose_payout_limits(p_book_id uuid, p_payout_review_from text,
                                             p_new_beneficiary_review_from text, p_payout_velocity_amount text,
                                             p_payout_velocity_count integer, p_payout_velocity_seconds integer,
                                             p_beneficiary_velocity_amount text, p_beneficiary_velocity_count integer,
                                             p_statement_alert_seconds integer, p_statement_stop_seconds integer,
                                             p_reason text, p_evidence_ref text, p_ttl_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_after jsonb := vr.payout_limits_input(p_payout_review_from, p_new_beneficiary_review_from,
                                          p_payout_velocity_amount, p_payout_velocity_count, p_payout_velocity_seconds,
                                          p_beneficiary_velocity_amount, p_beneficiary_velocity_count,
                                          p_statement_alert_seconds, p_statement_stop_seconds);
  v_tenant vr.tenant; v_book vr.book; v_raised text[]; p vr.approval_proposal;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'approval lifetime must be between 1 second and 7 days';
  END IF;
  p.authorization_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  IF v_after = vr.payout_limits(v_book) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book''s payout limits are already these';
  END IF;
  v_raised := vr.payout_limits_raised(vr.payout_limits(v_book), v_after);
  IF cardinality(v_raised) > 0 THEN
    PERFORM vr.require_raise_open(v_tenant, v_book, v_raised);
  END IF;
  p.proposal_id := gen_random_uuid();
  p.tenant_id := c.tenant_id;
  p.book_id := v_book.book_id;
  p.action := 'PAYOUT_LIMITS';
  p.asset_id := v_book.asset_id;
  p.limits_version := v_book.payout_limits_version;
  p.limits_before := vr.payout_limits(v_book);
  p.limits_after := v_after;
  p.reason := p_reason;
  p.evidence_ref := p_evidence_ref;
  p.maker_login := session_user;
  p.maker_person_id := c.person_id;
  p.expires_at := date_trunc('milliseconds', now() + make_interval(secs => p_ttl_seconds));
  p.payload_digest := vr.limits_approval_digest(p);
  p.created_at := clock_timestamp();
  BEGIN
    INSERT INTO vr.approval_proposal VALUES (p.*);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'a change of payout limits needs a reason of 3-500 characters and an evidence reference of 3-300 characters';
  END;
  PERFORM vr.emit(c.tenant_id, 'approval.proposed', 'approval_proposal', p.proposal_id,
                  jsonb_build_object('proposal_id', p.proposal_id, 'action', p.action, 'book_id', p.book_id,
                                     'limits_version', p.limits_version, 'raised', to_jsonb(v_raised)));
  RETURN jsonb_build_object('proposal_id', p.proposal_id, 'payload_digest', p.payload_digest,
                            'expires_at', p.expires_at, 'limits_version', p.limits_version,
                            'limits_before', p.limits_before, 'limits_after', p.limits_after,
                            'raised', to_jsonb(v_raised));
END $$;

CREATE OR REPLACE FUNCTION vr_api.approve_payout_limits(p_proposal_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['finance']);
  p vr.approval_proposal; v_epoch bigint; v_tenant vr.tenant; v_book vr.book; x vr.payout_limit_change;
BEGIN
  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'proposal is not in the caller''s scope';
  END IF;
  IF p.action <> 'PAYOUT_LIMITS' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format('proposal is a %s, not a change of payout limits', p.action);
  END IF;
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, p.book_id);
  PERFORM 1 FROM vr.approval_proposal WHERE proposal_id = p_proposal_id FOR UPDATE;

  IF EXISTS (SELECT 1 FROM vr.approval_consumption a WHERE a.proposal_id = p_proposal_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this approval was already consumed';
  END IF;
  IF c.person_id = p.maker_person_id THEN
    RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
  END IF;
  IF now() >= p.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR410', MESSAGE = 'the approval has expired';
  END IF;
  PERFORM vr.require_proposal_epoch(p, v_epoch);
  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.limits_approval_digest(p) <> p.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the approved digest does not match the proposal';
  END IF;
  IF v_book.payout_limits_version <> p.limits_version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book''s payout limits changed after the proposal; propose again';
  END IF;
  IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p.limits_after) k)
     IS DISTINCT FROM (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(vr.payout_limits(v_book)) k) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = 'the proposal does not name every payout limit the book has; propose again';
  END IF;
  IF cardinality(vr.payout_limits_raised(p.limits_before, p.limits_after)) > 0 THEN
    PERFORM vr.require_raise_open(v_tenant, v_book, vr.payout_limits_raised(p.limits_before, p.limits_after));
  END IF;

  x := vr.change_payout_limits(v_book, p.limits_after, p.reason, p.proposal_id, p.maker_person_id, c);
  INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, result_limit_change_id)
  VALUES (p_proposal_id, c.tenant_id, session_user, c.person_id, x.change_id);
  RETURN jsonb_build_object('book_id', x.book_id, 'change_id', x.change_id, 'limits_version', x.limits_version,
                            'limits', x.limits_after, 'raised', to_jsonb(x.raised));
END $$;

CREATE FUNCTION vr_api.lower_payout_limits(p_book_id uuid, p_payout_review_from text,
                                           p_new_beneficiary_review_from text, p_payout_velocity_amount text,
                                           p_payout_velocity_count integer, p_payout_velocity_seconds integer,
                                           p_beneficiary_velocity_amount text, p_beneficiary_velocity_count integer,
                                           p_statement_alert_seconds integer, p_statement_stop_seconds integer,
                                           p_reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_after jsonb := vr.payout_limits_input(p_payout_review_from, p_new_beneficiary_review_from,
                                          p_payout_velocity_amount, p_payout_velocity_count, p_payout_velocity_seconds,
                                          p_beneficiary_velocity_amount, p_beneficiary_velocity_count,
                                          p_statement_alert_seconds, p_statement_stop_seconds);
  v_book vr.book; v_raised text[]; x vr.payout_limit_change;
BEGIN
  IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a change of payout limits needs a reason of 3-500 characters';
  END IF;
  v_book := vr.lock_servicing_book(c.tenant_id, p_book_id);
  IF v_after = vr.payout_limits(v_book) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the book''s payout limits are already these';
  END IF;
  v_raised := vr.payout_limits_raised(vr.payout_limits(v_book), v_after);
  IF cardinality(v_raised) > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'this change raises %s; a raise needs a second person (propose_payout_limits)', array_to_string(v_raised, ', '));
  END IF;
  x := vr.change_payout_limits(v_book, v_after, p_reason, NULL, NULL, c);
  RETURN jsonb_build_object('book_id', x.book_id, 'change_id', x.change_id, 'limits_version', x.limits_version,
                            'limits', x.limits_after, 'raised', to_jsonb(x.raised));
END $$;

CREATE FUNCTION vr_api.prov_create_servicing_book(p_tenant_id uuid, p_recording_entity_id uuid, p_perimeter_id uuid,
                                                  p_destination_cooling_seconds integer DEFAULT 86400,
                                                  p_payout_review_from text DEFAULT '1',
                                                  p_new_beneficiary_review_from text DEFAULT '1',
                                                  p_payout_velocity_amount text DEFAULT '0',
                                                  p_payout_velocity_count integer DEFAULT 0,
                                                  p_payout_velocity_seconds integer DEFAULT 86400,
                                                  p_beneficiary_velocity_amount text DEFAULT '0',
                                                  p_beneficiary_velocity_count integer DEFAULT 0,
                                                  p_statement_alert_seconds integer DEFAULT 172800,
                                                  p_statement_stop_seconds integer DEFAULT 345600)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['provisioning']);
  t vr.tenant; f vr.funding_perimeter; v_limits jsonb; v_id uuid;
BEGIN
  SELECT * INTO t FROM vr.tenant WHERE tenant_id = p_tenant_id;
  SELECT * INTO f FROM vr.funding_perimeter WHERE perimeter_id = p_perimeter_id AND tenant_id = p_tenant_id;
  IF t.tenant_id IS NULL OR f.perimeter_id IS NULL OR t.kind <> 'MERCHANT' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a servicing book needs a merchant tenant and its own funding perimeter';
  END IF;
  IF p_destination_cooling_seconds IS NULL OR p_destination_cooling_seconds NOT BETWEEN 1 AND 2592000 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'the cooling period of a settlement destination change must be 1 second to 30 days';
  END IF;
  v_limits := vr.payout_limits_input(p_payout_review_from, p_new_beneficiary_review_from, p_payout_velocity_amount,
                                     p_payout_velocity_count, p_payout_velocity_seconds, p_beneficiary_velocity_amount,
                                     p_beneficiary_velocity_count, p_statement_alert_seconds, p_statement_stop_seconds);
  IF (vr.role_in_force(t.merchant_party_id, 'MERCHANT', f.asset_id, clock_timestamp())).party_role_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('the merchant holds no MERCHANT role in force for %s', f.asset_id);
  END IF;
  BEGIN
    INSERT INTO vr.book (tenant_id, book_class, recording_entity_id, merchant_party_id, perimeter_id, asset_id,
                         destination_cooling_seconds, payout_review_from, new_beneficiary_review_from,
                         payout_velocity_amount, payout_velocity_count, payout_velocity_seconds,
                         beneficiary_velocity_amount, beneficiary_velocity_count, statement_alert_seconds,
                         statement_stop_seconds)
    VALUES (p_tenant_id, 'SERVICING', p_recording_entity_id, t.merchant_party_id, f.perimeter_id, f.asset_id,
            p_destination_cooling_seconds, (v_limits->>'payout_review_from')::numeric,
            (v_limits->>'new_beneficiary_review_from')::numeric, (v_limits->>'payout_velocity_amount')::numeric,
            (v_limits->>'payout_velocity_count')::integer, (v_limits->>'payout_velocity_seconds')::integer,
            (v_limits->>'beneficiary_velocity_amount')::numeric, (v_limits->>'beneficiary_velocity_count')::integer,
            (v_limits->>'statement_alert_seconds')::integer, (v_limits->>'statement_stop_seconds')::integer)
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

-- ---------------------------------------------------------------------------------------------
-- The alert
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.statement_coverage_change (
  book_id        uuid NOT NULL,
  change_no      integer NOT NULL CHECK (change_no > 0),
  tenant_id      uuid NOT NULL,
  level          text NOT NULL CHECK (level IN ('CURRENT', 'LATE', 'STOPPED')),
  complete_until timestamptz,
  alert_at       timestamptz NOT NULL,
  stops_at       timestamptz NOT NULL,
  recorded_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (book_id, change_no),
  CHECK (alert_at <= stops_at AND complete_until < alert_at),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id)
);
COMMENT ON TABLE vr.statement_coverage_change IS
  'What was announced: a book became LATE or STOPPED for want of a statement, or CURRENT again. The stop itself follows from the clock, not from this table.';
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.statement_coverage_change
  FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.statement_coverage_change
  FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.statement_coverage_change ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.statement_coverage_change FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.statement_coverage_change AS RESTRICTIVE FOR SELECT
  USING ((SELECT vr.rls_api_may_read(current_user)));

-- Whether this was not announced yet. A book that is current is news only after one that was not.
CREATE FUNCTION vr.coverage_is_news(p_book uuid, p_level text, p_alert_at timestamptz, p_stops_at timestamptz) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce((SELECT CASE WHEN p_level = 'CURRENT' THEN x.level <> 'CURRENT'
                               ELSE (x.level, x.alert_at, x.stops_at) <> (p_level, p_alert_at, p_stops_at) END
                     FROM vr.statement_coverage_change x WHERE x.book_id = p_book ORDER BY x.change_no DESC LIMIT 1),
                  p_level <> 'CURRENT')
$$;

CREATE FUNCTION vr_api.check_statement_coverage() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  v_book vr.book; v record; x vr.statement_coverage_change; v_books jsonb := '[]';
BEGIN
  FOR v_book IN SELECT * FROM vr.book b WHERE b.tenant_id = c.tenant_id AND b.book_class = 'SERVICING' ORDER BY b.book_id LOOP
    x := NULL;
    v := vr.statement_coverage(v_book, clock_timestamp());
    IF vr.coverage_is_news(v_book.book_id, v.level, v.alert_at, v.stops_at) THEN
      -- Only a book with news is locked, and looked at again: a statement or another check may have come first.
      v_book := vr.lock_servicing_book(c.tenant_id, v_book.book_id);
      v := vr.statement_coverage(v_book, clock_timestamp());
      IF vr.coverage_is_news(v_book.book_id, v.level, v.alert_at, v.stops_at) THEN
        INSERT INTO vr.statement_coverage_change (book_id, change_no, tenant_id, level, complete_until, alert_at, stops_at)
        SELECT v_book.book_id, coalesce(max(y.change_no), 0) + 1, c.tenant_id, v.level, v.complete_until, v.alert_at, v.stops_at
          FROM vr.statement_coverage_change y WHERE y.book_id = v_book.book_id
        RETURNING * INTO x;
        PERFORM vr.emit(c.tenant_id, 'book.statement_coverage_changed', 'book', x.book_id,
                        jsonb_build_object('book_id', x.book_id, 'change_no', x.change_no, 'level', x.level,
                                           'complete_until', vr.utc_text(x.complete_until),
                                           'alert_at', vr.utc_text(x.alert_at), 'stops_at', vr.utc_text(x.stops_at)));
      END IF;
    END IF;
    v_books := v_books || jsonb_build_object('book_id', v_book.book_id, 'level', v.level,
                                             'complete_until', vr.utc_text(v.complete_until),
                                             'alert_at', vr.utc_text(v.alert_at), 'stops_at', vr.utc_text(v.stops_at),
                                             'announced', x.change_no IS NOT NULL);
  END LOOP;
  RETURN jsonb_build_object('books', v_books);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Whoever lifts a freeze or a pause sees it (vr.book_exposure takes it from here, 0043)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION vr.statement_exposure(p_perimeter uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'complete_until', (SELECT vr.utc_text(c.complete_until) FROM vr.book b, vr.statement_coverage(b, now()) c
                        WHERE b.perimeter_id = p_perimeter AND b.book_class = 'SERVICING'),
    'stops_at', (SELECT vr.utc_text(c.stops_at) FROM vr.book b, vr.statement_coverage(b, now()) c
                  WHERE b.perimeter_id = p_perimeter AND b.book_class = 'SERVICING'),
    'matched_until', vr.utc_text(max(x.period_to) FILTER (WHERE x.matched_so_far)),
    'open', coalesce(jsonb_agg(jsonb_build_object('statement_id', x.statement_id, 'version', x.version,
                                                  'period_from', vr.utc_text(x.period_from), 'period_to', vr.utc_text(x.period_to),
                                                  'state', x.state, 'gaps', to_jsonb(x.gaps), 'breaks', x.breaks)
                               ORDER BY x.period_from) FILTER (WHERE x.state <> 'MATCHED'), '[]'::jsonb))
    FROM (SELECT s.*, bool_and(s.state = 'MATCHED') OVER (ORDER BY s.period_from) AS matched_so_far
            FROM vr.statement_chain(p_perimeter) s) x
$$;

-- ---------------------------------------------------------------------------------------------
-- Grants: as in 0007. The replaced functions keep theirs; the ones created anew get those of 0021 back.
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON vr.statement_coverage_change FROM PUBLIC;
GRANT SELECT ON vr.statement_coverage_change TO vr_rt_api, vr_rt_gateway, vr_rt_evidence, vr_rt_reconciliation,
                                                vr_rt_operations, vr_rt_finance;
REVOKE EXECUTE ON FUNCTION
  vr.statement_chain(uuid),
  vr.statement_coverage(vr.book, timestamptz),
  vr.require_execution_authority(vr.tenant, vr.book),
  vr.require_raise_open(vr.tenant, vr.book, text[]),
  vr.payout_limits_input(text, text, text, integer, integer, text, integer, integer, integer),
  vr.coverage_is_news(uuid, text, timestamptz, timestamptz),
  vr_api.propose_payout_limits(uuid, text, text, text, integer, integer, text, integer, integer, integer, text, text, integer),
  vr_api.lower_payout_limits(uuid, text, text, text, integer, integer, text, integer, integer, integer, text),
  vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text, text, integer, integer, text, integer, integer,
                                    integer),
  vr_api.check_statement_coverage() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  vr_api.propose_payout_limits(uuid, text, text, text, integer, integer, text, integer, integer, integer, text, text, integer),
  vr_api.lower_payout_limits(uuid, text, text, text, integer, integer, text, integer, integer, integer, text)
  TO vr_rt_operations;
GRANT EXECUTE ON FUNCTION
  vr_api.prov_create_servicing_book(uuid, uuid, uuid, integer, text, text, text, integer, integer, text, integer, integer,
                                    integer) TO vr_rt_provisioning;
GRANT EXECUTE ON FUNCTION vr_api.check_statement_coverage() TO vr_rt_reconciliation;
