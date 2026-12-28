-- 0061 — What the processor's fees of a period came to
--
-- Source: product architecture, "Merchant home answers: ... what fees have I incurred?"; T5, "records actual fees/movements".
--
-- Until 0061 a merchant read the fees of the processor one by one among the entries of its accounts. A month of a merchant with a
-- hundred thousand payments is a hundred thousand of them.
--
--   * What the processor took is added up for each day (UTC), by what it was for: a payout, a refund or a collection.
--   * It counts on the day on which the books took it, so what is said of a day that has passed does not change any more, once the
--     commands that were at work at midnight have ended. A line that came late and a correction belong to the day on which they were
--     recorded.
--   * A fee that was taken from pending money and is booked again when that money is released (0049) counts once, on its first day.
--   * What the processor took above the cap of a payment is not in it: nobody has said who bears it (DEP01). merchant_position shows
--     it as missing (0059).
--   * merchant_fees (purpose api, scope read) shows the days of a period of at most 366 days for each account of the caller.
--   * After a restore there is no answer before the tenant has resumed (VR423), as in 0046, 0059 and 0060.
--
-- Not here: what VolumeRail charges. Its invoices are in the platform's book, which a merchant does not read.

-- The fees of a book by the day on which it took them. Written by the trigger below, under the lock of the book.
CREATE TABLE vr.fee_day (
  tenant_id uuid NOT NULL,
  book_id   uuid NOT NULL,
  day       date NOT NULL,
  fee_of    text NOT NULL CHECK (fee_of IN ('PAYOUT', 'REFUND', 'COLLECTION')),
  amount    numeric NOT NULL CHECK (amount = trunc(amount)),  -- below zero if corrections gave back more than was taken that day
  PRIMARY KEY (book_id, day, fee_of),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id)
);
COMMENT ON TABLE vr.fee_day IS
  'What the processor took as fees from a book, by the day on which the book took them, less what corrections gave back.';

-- What a journal adds to the fees of its day: nothing, unless it takes a fee or gives one back.
CREATE FUNCTION vr.fee_of_journal(j vr.journal) RETURNS TABLE (day date, fee_of text, amount numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (j.recorded_at AT TIME ZONE 'UTC')::date,
         CASE WHEN j.journal_kind IN ('J08', 'R08') THEN (SELECT o.direction FROM vr.payment_order o WHERE o.order_id = j.order_id)
              ELSE 'COLLECTION' END,
         CASE WHEN j.journal_kind IN ('R04', 'R08', 'R18') THEN -1 ELSE 1 END
           * (SELECT sum(e.amount) FROM vr.entry e WHERE e.journal_id = j.journal_id AND e.side = 'D')
   WHERE j.journal_kind IN ('J04', 'J08', 'J18', 'R04', 'R08', 'R18')
$$;

-- At COMMIT, because a journal is written before its lines. The writer holds the book until then.
CREATE FUNCTION vr.count_fee() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
BEGIN
  INSERT INTO vr.fee_day AS d (tenant_id, book_id, day, fee_of, amount)
  SELECT NEW.tenant_id, NEW.book_id, x.day, x.fee_of, x.amount FROM vr.fee_of_journal(NEW) x
      ON CONFLICT (book_id, day, fee_of) DO UPDATE SET amount = d.amount + EXCLUDED.amount;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER fee_counted AFTER INSERT ON vr.journal
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.journal_kind IN ('J04', 'J08', 'J18', 'R04', 'R08', 'R18'))
  EXECUTE FUNCTION vr.count_fee();

-- The fees of before, as 0051 did with the payouts: row security is lifted for this one statement, and no one else sees that.
ALTER TABLE vr.journal NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.entry NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.payment_order NO FORCE ROW LEVEL SECURITY;
INSERT INTO vr.fee_day (tenant_id, book_id, day, fee_of, amount)
SELECT j.tenant_id, j.book_id, x.day, x.fee_of, sum(x.amount) FROM vr.journal j, vr.fee_of_journal(j) x GROUP BY 1, 2, 3, 4;
ALTER TABLE vr.journal FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.entry FORCE ROW LEVEL SECURITY;
ALTER TABLE vr.payment_order FORCE ROW LEVEL SECURITY;

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.fee_day FOR EACH ROW EXECUTE FUNCTION vr.guard_update('amount');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.fee_day FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
ALTER TABLE vr.fee_day ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON vr.fee_day FOR ALL USING (tenant_id = (SELECT vr.rls_tenant()))
  WITH CHECK (tenant_id = (SELECT vr.rls_tenant()));
CREATE POLICY api_read_scope ON vr.fee_day AS RESTRICTIVE FOR SELECT USING ((SELECT vr.rls_api_may_read(current_user)));
REVOKE ALL ON vr.fee_day FROM PUBLIC;

-- The parts of a sum of fees, each a string, and all of them together.
CREATE FUNCTION vr.fees_told(p_payouts numeric, p_refunds numeric, p_collections numeric) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object('payouts', coalesce(p_payouts, 0)::text, 'refunds', coalesce(p_refunds, 0)::text,
                            'collections', coalesce(p_collections, 0)::text,
                            'total', (coalesce(p_payouts, 0) + coalesce(p_refunds, 0) + coalesce(p_collections, 0))::text)
$$;

CREATE FUNCTION vr.merchant_fees_of_book(b vr.book, p_from date, p_to date) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH d AS MATERIALIZED (
    SELECT x.day, sum(x.amount) FILTER (WHERE x.fee_of = 'PAYOUT') AS payouts, sum(x.amount) FILTER (WHERE x.fee_of = 'REFUND') AS refunds,
           sum(x.amount) FILTER (WHERE x.fee_of = 'COLLECTION') AS collections
      FROM vr.fee_day x WHERE x.book_id = (b).book_id AND x.day BETWEEN p_from AND p_to GROUP BY x.day)
  SELECT jsonb_build_object('book_id', (b).book_id, 'asset_id', (b).asset_id,
           'days', coalesce(jsonb_agg(jsonb_build_object('day', to_char(d.day, 'YYYY-MM-DD')) || vr.fees_told(d.payouts, d.refunds, d.collections)
                                      ORDER BY d.day), '[]'))
         || vr.fees_told(sum(d.payouts), sum(d.refunds), sum(d.collections))
    FROM d
$$;

-- STABLE, so all that it reads is of one moment.
CREATE FUNCTION vr.merchant_fees_answer(p_tenant uuid, p_at timestamptz, p_from date, p_to date) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE t vr.tenant;
BEGIN
  SELECT * INTO STRICT t FROM vr.tenant x WHERE x.tenant_id = p_tenant;
  IF vr.awaits_recovery_resume(t) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = 'the tenant has not resumed since a recovery: the processor may have taken fees after the backup, so nobody knows what '
                'they came to until two people approve the resume';
  END IF;
  RETURN jsonb_build_object('as_of', vr.utc_text(p_at), 'from', to_char(p_from, 'YYYY-MM-DD'), 'to', to_char(p_to, 'YYYY-MM-DD'), 'books', (
    SELECT coalesce(jsonb_agg(vr.merchant_fees_of_book(b, p_from, p_to) ORDER BY b.asset_id, b.book_id), '[]')
      FROM vr.book b WHERE b.tenant_id = p_tenant AND b.book_class = 'SERVICING'));
END $$;

CREATE FUNCTION vr_api.merchant_fees(p_from date, p_to date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('read');
  v_at timestamptz := clock_timestamp();
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR NOT isfinite(p_from) OR NOT isfinite(p_to) OR p_to < p_from OR p_to - p_from >= 366 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a period has a first and a last day and at most 366 days';
  END IF;
  RETURN vr.merchant_fees_answer(c.tenant_id, v_at, p_from, p_to);
END $$;

REVOKE ALL ON FUNCTION
  vr.fee_of_journal(vr.journal), vr.count_fee(), vr.fees_told(numeric, numeric, numeric),
  vr.merchant_fees_of_book(vr.book, date, date), vr.merchant_fees_answer(uuid, timestamptz, date, date),
  vr_api.merchant_fees(date, date)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vr_api.merchant_fees(date, date) TO vr_rt_api;
