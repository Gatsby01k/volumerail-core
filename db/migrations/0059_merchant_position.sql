-- 0059 — A merchant's position. Who holds its money, what of it can go out now, why the rest cannot, and up to when the
-- processor's statements have confirmed it.
--
-- Source: the product architecture, "Merchant home answers: what can I accept/send now; what confirmed funds exist at which
-- processor; what is reserved or restricted" and "Show the named fund holder and position age. Do not display a blended 'global
-- available balance' by adding currencies or merchants"; the workflow of a position, "Fund holder, claim,
-- available/reserved/restricted/transit, timestamp, source" and "Stale/unavailable data never shown as zero or fresh; spendable
-- computation explains restrictions; reconciliation breaks"; liquidity, "Unknown or stale observations cannot increase
-- availability".
--
-- Before this migration a merchant asked about one payment by its number (0046) and read the rows of its accounts. Nothing said
-- that the money on them could not go out, or why.
--
--   * merchant_position (purpose api, scope read) answers for every account of the caller at a processor. It changes nothing,
--     locks no payment and no book, and reads one moment. A pause or a stop does not stop it.
--   * Each account stands for itself. There is no total over two of them, and none over two currencies.
--   * claim is what the merchant is owed by the books, and its six parts add up to it: available, pending, held, in_flight,
--     settling and frozen. Whoever holds the money is named beside it.
--   * spendable is the most that a new payout, refund or settlement can take now, its fee cap included. That is less than
--     available if the processor has taken money that nobody has explained yet: missing says how much of available is not
--     there. The accounts of such debits are not the merchant's to read (0009), and who bears them is not decided (DEP01), so
--     the answer says what follows from the merchant's own accounts and no more.
--   * Spendable is zero while anything closes the book, and closed_by names every reason. The commands name the first one and
--     stop there. What one payout may take besides is asked with payout_headroom.
--   * confirmed is what the processor's own statement says: the balance at the end of the last one that follows the first
--     without a hole, how long ago that was by the database's clock, and what the comparison with the books found. It is null
--     as long as there is none. Nobody has confirmed anything then, and that is not a balance of zero. What the books say
--     after that time rests on the processor's messages.
--   * statement_needed_by is when the next complete statement has to be there at the latest. After it nothing goes out (0044).
--   * After a restore there is no answer before the tenant has resumed (VR423), as for a payment (0046): what the lost primary
--     took or received after the backup is missing.
--
-- Not here: how many payments, collections or settlements each part consists of, and since when, which only the work queue of
-- operations says (0055); the same answer for one collection or one settlement; a list of payments; what fees a period cost; a
-- balance that the processor's API reports between two statements, which P0 does not read; and what can be accepted, since P0
-- creates no payment request for a player.

-- Why nothing goes out of a book now, in the order in which vr.require_execution_open asks.
CREATE FUNCTION vr.closed_by(t vr.tenant, b vr.book, p_at timestamptz) RETURNS text[]
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT array_remove(ARRAY[
           CASE WHEN (t).execution_state <> 'ACTIVE' THEN 'PAUSED' END,
           CASE WHEN (b).restriction_state <> 'OPEN' THEN 'STOPPED' END,
           CASE WHEN (vr.role_in_force((b).merchant_party_id, 'MERCHANT', (b).asset_id, p_at)).party_role_id IS NULL
                THEN 'MERCHANT_ROLE' END,
           CASE WHEN (vr.role_in_force(f.fund_holder_party_id, 'FUND_HOLDER', (b).asset_id, p_at)).party_role_id IS NULL
                THEN 'FUND_HOLDER_ROLE' END,
           CASE WHEN i.guarantees->>'FEE_IS_BOUNDED' IS DISTINCT FROM 'YES'
                  OR i.guarantees->>'REFERENCE_IS_UNIQUE' IS DISTINCT FROM 'YES' THEN 'INTEGRATION' END,
           CASE WHEN c.level = 'STOPPED' THEN 'STATEMENTS' END], NULL)
    FROM vr.funding_perimeter f, vr.integration_in_force((b).perimeter_id) i, vr.statement_coverage(b, p_at) c
   WHERE f.perimeter_id = (b).perimeter_id
$$;

CREATE FUNCTION vr.position_of_book(t vr.tenant, b vr.book, p_at timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH a AS MATERIALIZED (  -- an account that nothing was ever posted to has no row
    SELECT x.chart_code, y.balance FROM vr.account x JOIN vr.account_balance y ON y.account_id = x.account_id
     WHERE x.book_id = (b).book_id),
  m AS (
    SELECT coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M200'), 0) AS available,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M210'), 0) AS pending,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M220'), 0) AS held,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M230'), 0) AS in_flight,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M240'), 0) AS settling,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'M250'), 0) AS frozen,
           coalesce(sum(a.balance) FILTER (WHERE a.chart_code = 'P100'), 0) AS accessible
      FROM a)
  SELECT jsonb_build_object(
    'book_id', (b).book_id, 'asset_id', (b).asset_id, 'fund_holder', p.name, 'account_ref', f.processor_account_ref,
    'claim', (m.available + m.pending + m.held + m.in_flight + m.settling + m.frozen)::text,
    'available', m.available::text, 'pending', m.pending::text, 'held', m.held::text, 'in_flight', m.in_flight::text,
    'settling', m.settling::text, 'frozen', m.frozen::text, 'missing', greatest(m.available - m.accessible, 0)::text,
    'spendable', CASE WHEN x.reasons = '{}' THEN least(m.available, m.accessible) ELSE 0 END::text,
    'closed_by', to_jsonb(x.reasons),
    'confirmed', (
      SELECT jsonb_build_object('until', vr.utc_text(d.until),
                                'age_seconds', greatest(floor(extract(epoch FROM p_at - d.until)), 0)::bigint,
                                'balance', s.closing_balance::text, 'comparison', k.state, 'breaks', k.break_count)
        FROM vr.statements_complete((b).perimeter_id) d,
             LATERAL (SELECT y.statement_id, y.closing_balance FROM vr.statement y
                       WHERE y.perimeter_id = (b).perimeter_id AND y.period_from = d.last_from
                       ORDER BY y.version DESC LIMIT 1) s,
             LATERAL (SELECT z.state, z.break_count FROM vr.statement_comparison z WHERE z.statement_id = s.statement_id
                       ORDER BY z.run_no DESC LIMIT 1) k),
    'statement_needed_by', (SELECT vr.utc_text(c.stops_at) FROM vr.statement_coverage(b, p_at) c))
    FROM m, vr.funding_perimeter f JOIN vr.party p ON p.party_id = f.fund_holder_party_id,
         LATERAL (SELECT vr.closed_by(t, b, p_at) AS reasons OFFSET 0) x
   WHERE f.perimeter_id = (b).perimeter_id
$$;

-- STABLE, so all that it reads is of one moment.
CREATE FUNCTION vr.position_answer(p_tenant uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE t vr.tenant;
BEGIN
  SELECT * INTO STRICT t FROM vr.tenant x WHERE x.tenant_id = p_tenant;
  IF vr.awaits_recovery_resume(t) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'the tenant has not resumed since a recovery: money may have moved after the backup, so there is no position '
                'until two people approve the resume';
  END IF;
  RETURN jsonb_build_object('as_of', vr.utc_text(p_at), 'books', (
    SELECT coalesce(jsonb_agg(vr.position_of_book(t, b, p_at) ORDER BY b.asset_id, b.book_id), '[]')
      FROM vr.book b WHERE b.tenant_id = p_tenant AND b.book_class = 'SERVICING'));
END $$;

CREATE FUNCTION vr_api.merchant_position() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  RETURN vr.position_answer(c.tenant_id, v_at);
END $$;

REVOKE ALL ON FUNCTION
  vr.closed_by(vr.tenant, vr.book, timestamptz),
  vr.position_of_book(vr.tenant, vr.book, timestamptz),
  vr.position_answer(uuid, timestamptz),
  vr_api.merchant_position()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.merchant_position() TO vr_rt_api;
