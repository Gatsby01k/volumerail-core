-- 0002 — Ledger: append-only journals and entries, the single posting function, the outbox and
-- the external-debit exception path.
--
-- Source: financial specification §3 (posting procedure), §5 (journals, deficit example).

CREATE TABLE vr.journal (
  journal_id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL,
  book_id            uuid NOT NULL,
  journal_kind       text NOT NULL REFERENCES vr.journal_kind,
  recognition_key    text NOT NULL CHECK (length(recognition_key) BETWEEN 3 AND 300),
  payload_hash       text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  reverses_journal_id uuid,
  order_id           uuid,
  reference_id       uuid,
  evidence_ref       text,
  occurred_at        timestamptz NOT NULL,
  recorded_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  db_seq             bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  recorded_by        name NOT NULL DEFAULT session_user,
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  UNIQUE (tenant_id, book_id, journal_id),
  UNIQUE (tenant_id, recognition_key),
  FOREIGN KEY (tenant_id, book_id, reverses_journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id)
);

CREATE TABLE vr.entry (
  journal_id uuid NOT NULL,
  line_no    smallint NOT NULL CHECK (line_no > 0),
  tenant_id  uuid NOT NULL,
  book_id    uuid NOT NULL,
  account_id uuid NOT NULL,
  side       char(1) NOT NULL CHECK (side IN ('D', 'C')),
  amount     numeric(38,0) NOT NULL CHECK (amount > 0),
  PRIMARY KEY (journal_id, line_no),
  -- Composite keys: an entry can only reference an account in its own journal's book and tenant.
  FOREIGN KEY (tenant_id, book_id, journal_id) REFERENCES vr.journal (tenant_id, book_id, journal_id),
  FOREIGN KEY (tenant_id, book_id, account_id) REFERENCES vr.account (tenant_id, book_id, account_id)
);
CREATE INDEX entry_account_idx ON vr.entry (account_id);
CREATE INDEX journal_order_idx ON vr.journal (order_id) WHERE order_id IS NOT NULL;

-- Checked at COMMIT: every journal has at least two entries and balances. Also re-checked when
-- an entry is added later, so an old journal cannot be unbalanced by a new line.
-- SECURITY INVOKER on purpose: it runs as the role that wrote the entries (vr_owner inside a
-- command, or a superuser), so it sees exactly what was written. As a definer function it would
-- read under the owner's forced row security, which shows only the session login's tenant.
CREATE FUNCTION vr.assert_journal_balanced() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_lines integer; v_debits numeric; v_credits numeric;
BEGIN
  SELECT count(*),
         coalesce(sum(e.amount) FILTER (WHERE e.side = 'D'), 0),
         coalesce(sum(e.amount) FILTER (WHERE e.side = 'C'), 0)
    INTO v_lines, v_debits, v_credits
    FROM vr.entry e WHERE e.journal_id = NEW.journal_id;
  IF v_lines < 2 OR v_debits <> v_credits THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('journal %s does not balance (%s lines, debits %s, credits %s)',
                       NEW.journal_id, v_lines, v_debits, v_credits);
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER journal_balanced AFTER INSERT ON vr.journal
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_journal_balanced();
CREATE CONSTRAINT TRIGGER entry_balanced AFTER INSERT ON vr.entry
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vr.assert_journal_balanced();

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.journal FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.entry FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.journal FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.entry FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- Transactional outbox. Written in the same transaction as the fact it reports; carries resource
-- references only — no credentials, destinations or bank details.
CREATE TABLE vr.outbox (
  outbox_id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id       uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  tenant_id      uuid NOT NULL REFERENCES vr.tenant,
  event_type     text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id   uuid NOT NULL,
  payload        jsonb NOT NULL,
  payload_hash   text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX outbox_aggregate_idx ON vr.outbox (aggregate_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.outbox FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.outbox FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

CREATE FUNCTION vr.emit(p_tenant uuid, p_event_type text, p_aggregate_type text, p_aggregate_id uuid, p_payload jsonb)
RETURNS void LANGUAGE sql SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO vr.outbox (tenant_id, event_type, aggregate_type, aggregate_id, payload, payload_hash)
  VALUES (p_tenant, p_event_type, p_aggregate_type, p_aggregate_id, p_payload, vr.digest(p_payload));
$$;

-- The only function that writes journals, entries and balance projections. It is not callable by
-- runtime logins; typed commands in vr_api call it inside their own transaction.
--
-- Procedure (financial specification §3): verify book ownership; check the recognition key and
-- full payload hash; verify kind/side/account policy and that debits equal credits; lock the
-- affected balance rows in ascending account id order; apply the floor policy; insert the
-- journal and entries. The caller has already locked the book and the business rows.
CREATE FUNCTION vr.post_journal(
  p_tenant          uuid,
  p_book            uuid,
  p_kind            text,
  p_recognition_key text,
  p_charts          text[],
  p_sides           text[],
  p_amounts         numeric[],
  p_order           uuid DEFAULT NULL,
  p_reference       uuid DEFAULT NULL,
  p_evidence_ref    text DEFAULT NULL,
  p_reverses        uuid DEFAULT NULL,
  p_occurred_at     timestamptz DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_book     vr.book;
  v_existing vr.journal;
  v_journal  uuid := gen_random_uuid();
  v_n        integer := cardinality(p_charts);
  v_debits   numeric := 0;
  v_credits  numeric := 0;
  v_hash     text;
  v_found    integer;
  r          record;
BEGIN
  IF v_n IS NULL OR v_n < 2 OR cardinality(p_sides) IS DISTINCT FROM v_n
     OR cardinality(p_amounts) IS DISTINCT FROM v_n THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'a journal needs at least two aligned lines';
  END IF;

  SELECT * INTO v_book FROM vr.book b WHERE b.book_id = p_book AND b.tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not in the tenant''s scope';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vr.journal_kind k WHERE k.journal_kind = p_kind AND k.book_class = v_book.book_class) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('journal kind %s cannot be posted to a %s book', p_kind, v_book.book_class);
  END IF;

  FOR i IN 1 .. v_n LOOP
    IF p_sides[i] IS NULL OR p_sides[i] NOT IN ('D', 'C') OR p_amounts[i] IS NULL OR p_amounts[i] <= 0
       OR p_amounts[i] <> trunc(p_amounts[i]) OR p_amounts[i] >= 1e38 THEN
      RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = format('invalid journal line %s', i);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM vr.journal_kind_line l
                   WHERE l.journal_kind = p_kind AND l.side = p_sides[i] AND l.chart_code = p_charts[i]) THEN
      RAISE EXCEPTION USING ERRCODE = 'VR500',
        MESSAGE = format('journal kind %s may not %s %s', p_kind,
                         CASE p_sides[i] WHEN 'D' THEN 'debit' ELSE 'credit' END, p_charts[i]);
    END IF;
    IF p_sides[i] = 'D' THEN v_debits := v_debits + p_amounts[i]; ELSE v_credits := v_credits + p_amounts[i]; END IF;
  END LOOP;
  IF v_debits <> v_credits THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('journal does not balance: debits %s, credits %s', v_debits, v_credits);
  END IF;

  v_hash := vr.digest(jsonb_build_object(
    'book', p_book, 'kind', p_kind, 'reverses', p_reverses,
    'lines', (SELECT jsonb_agg(jsonb_build_array(u.c, u.s, u.a::text) ORDER BY u.ord)
              FROM unnest(p_charts, p_sides, p_amounts) WITH ORDINALITY AS u(c, s, a, ord))));

  -- Same recognition key + same payload returns the original journal; a different payload conflicts.
  SELECT * INTO v_existing FROM vr.journal j WHERE j.tenant_id = p_tenant AND j.recognition_key = p_recognition_key;
  IF FOUND THEN
    IF v_existing.payload_hash = v_hash THEN
      RETURN v_existing.journal_id;
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('recognition key %s was already used for a different journal', p_recognition_key);
  END IF;

  INSERT INTO vr.journal (journal_id, tenant_id, book_id, journal_kind, recognition_key, payload_hash,
                          reverses_journal_id, order_id, reference_id, evidence_ref, occurred_at)
  VALUES (v_journal, p_tenant, p_book, p_kind, p_recognition_key, v_hash,
          p_reverses, p_order, p_reference, p_evidence_ref, coalesce(p_occurred_at, now()));

  INSERT INTO vr.entry (journal_id, line_no, tenant_id, book_id, account_id, side, amount)
  SELECT v_journal, u.ord, p_tenant, p_book, a.account_id, u.s, u.a
  FROM unnest(p_charts, p_sides, p_amounts) WITH ORDINALITY AS u(c, s, a, ord)
  JOIN vr.account a ON a.book_id = p_book AND a.tenant_id = p_tenant AND a.chart_code = u.c
                   AND a.subject_party_id IS NOT DISTINCT FROM v_book.merchant_party_id;
  GET DIAGNOSTICS v_found = ROW_COUNT;
  IF v_found <> v_n THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'a journal line references an account that is not open in this book';
  END IF;

  -- Lock balances in ascending account id order, then apply each account's net movement.
  FOR r IN
    SELECT b.account_id, a.chart_code, a.normal_side, a.floor_policy,
           b.balance AS old_balance, d.debits, d.credits
    FROM vr.account_balance b
    JOIN vr.account a ON a.account_id = b.account_id
    JOIN (SELECT e.account_id,
                 coalesce(sum(e.amount) FILTER (WHERE e.side = 'D'), 0) AS debits,
                 coalesce(sum(e.amount) FILTER (WHERE e.side = 'C'), 0) AS credits
          FROM vr.entry e WHERE e.journal_id = v_journal GROUP BY e.account_id) d
      ON d.account_id = b.account_id
    ORDER BY b.account_id
    FOR UPDATE OF b
  LOOP
    IF r.floor_policy = 'NONNEGATIVE' AND
       r.old_balance + (CASE WHEN r.normal_side = 'D' THEN r.debits - r.credits ELSE r.credits - r.debits END) < 0 THEN
      RAISE EXCEPTION USING ERRCODE = 'VR402',
        MESSAGE = format('insufficient balance in %s for this %s journal', r.chart_code, p_kind);
    END IF;
    UPDATE vr.account_balance
       SET debit_total = debit_total + r.debits,
           credit_total = credit_total + r.credits,
           balance = balance + CASE WHEN r.normal_side = 'D' THEN r.debits - r.credits ELSE r.credits - r.debits END,
           version = version + 1,
           last_journal_id = v_journal
     WHERE account_id = r.account_id;
  END LOOP;

  RETURN v_journal;
END $$;

-- Current balance of one account in a book (caller holds the book lock).
CREATE FUNCTION vr.balance_of(p_book uuid, p_chart text) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT b.balance FROM vr.account_balance b JOIN vr.account a ON a.account_id = b.account_id
  WHERE a.book_id = p_book AND a.chart_code = p_chart
$$;

-- Financial incidents: append-only record of every exception or contradictory result.
CREATE TABLE vr.financial_incident (
  incident_id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  book_id        uuid NOT NULL,
  kind           text NOT NULL,
  order_id       uuid,
  observation_id uuid,
  amount         numeric(38,0),
  journal_id     uuid,
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  UNIQUE (tenant_id, observation_id, kind)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.financial_incident FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.financial_incident FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- Freeze new outgoing work in a funding perimeter (book). Recording and reconciliation continue.
CREATE FUNCTION vr.freeze_book(p_book uuid, p_reason text) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE vr.book SET restriction_state = 'FROZEN', restriction_reason = p_reason, updated_at = now()
  WHERE book_id = p_book AND restriction_state = 'OPEN';
$$;

-- A real external debit that the kernel cannot attribute to an open reservation is recorded, never
-- suppressed (financial specification §5): Dr X900 for the debit, Cr P100 for what accessible
-- backing covers, Cr X901 for the deficit beyond it. The merchant's entitlement (M200) is not
-- reduced: the claim survives as disputed. The perimeter freezes; X900 is never spendable.
CREATE FUNCTION vr.external_debit_exception(
  p_tenant uuid, p_book uuid, p_amount numeric, p_key text, p_kind text,
  p_order uuid, p_observation uuid
) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_cash     numeric := greatest(coalesce(vr.balance_of(p_book, 'P100'), 0), 0);
  v_covered  numeric := least(p_amount, v_cash);
  v_deficit  numeric := p_amount - least(p_amount, v_cash);
  v_charts   text[] := ARRAY['X900'];
  v_sides    text[] := ARRAY['D'];
  v_amounts  numeric[] := ARRAY[p_amount];
  v_journal  uuid;
BEGIN
  IF v_covered > 0 THEN
    -- array_append: `text[] || 'P100'` would parse the literal as an array.
    v_charts := array_append(v_charts, 'P100'); v_sides := array_append(v_sides, 'C');
    v_amounts := array_append(v_amounts, v_covered);
  END IF;
  IF v_deficit > 0 THEN
    v_charts := array_append(v_charts, 'X901'); v_sides := array_append(v_sides, 'C');
    v_amounts := array_append(v_amounts, v_deficit);
  END IF;
  v_journal := vr.post_journal(p_tenant, p_book, 'X01', p_key, v_charts, v_sides, v_amounts,
                               p_order => p_order, p_evidence_ref => p_observation::text);
  PERFORM vr.freeze_book(p_book, p_kind);
  INSERT INTO vr.financial_incident (tenant_id, book_id, kind, order_id, observation_id, amount, journal_id)
  VALUES (p_tenant, p_book, p_kind, p_order, p_observation, p_amount, v_journal)
  ON CONFLICT (tenant_id, observation_id, kind) DO NOTHING;
  PERFORM vr.emit(p_tenant, 'exception.external_debit', 'book', p_book,
                  jsonb_build_object('book_id', p_book, 'kind', p_kind, 'order_id', p_order,
                                     'amount', p_amount::text, 'deficit', v_deficit::text, 'journal_id', v_journal));
  RETURN v_journal;
END $$;
