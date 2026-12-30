-- 0076 — What a merchant asks for keeps its names through a restore
--
-- Source: the safe retry and authority table, for an unknown request outcome, forbids "New ID, new beneficiary, new processor or refreshed
-- amount"; the flows of the system architecture, pay-in: "Expired screen is not proof money did not arrive"; the workflows, collection: "Reusing
-- intent after late payment requires safe allocation"; the recovery targets: "recovery may require reconstructing missing facts from provider
-- statements, merchant records and immutable dispatch receipts".
--
-- The names of a payout, a refund (0003) and a request to a player (0071) were drawn at random when the merchant asked for it. Books that were
-- restored from before that moment do not know it. The merchant's program does what it should when it misses an answer, and asks again. That was
-- a new one with other names, so neither the notes of the gateway nor the processor could tell that it had gone out before. A player was asked
-- twice and could pay twice. A payout was paid twice unless somebody had declared the recovery: only then does its receipt stop the account
-- until two people rebuild it (0035).
--
--   * All names follow from the merchant and its own reference, which the kernel uses once for a merchant's payments and once for its requests
--     anyway. So the same reference has the same names, before a restore and after it.
--   * What is there already does the rest. The notes of the gateway know of a send under this name, so nothing goes out again (0048, 0072). The
--     processor is asked what became of it, and its answer decides (0069, 0072). If the notes are lost as well, the processor gets the same
--     request a second time, and one that takes the same request once does nothing.
--   * The books may hold the payment of a player before the merchant asks again, because the processor named it meanwhile. Then the request is
--     paid at once, and nobody asks the player. If two people have given the payment to another request (0075), it stays there, and what the
--     processor says of it next is news: it waits until somebody has looked into it (0056).
--   * They may hold the debit of a payout, as one that nobody could explain. That stopped the account. Once two people have lifted the stop, the
--     merchant's repeated payout is not sent, because its money has moved (0048), and it is told that somebody has to look into it (0047). The
--     name of the debit finds the payout (0070).
--   * The idempotency key is not part of the names: a program may repeat with a new one. Nor is the account: whoever repeats a request for another
--     account asks for the same thing.
--   * The lines of a settlement (0024) got names at random too, when operations committed the batch. If the backup held the batch as approved and
--     operations committed it once more, the bank and the processor's statement knew its lines by other names than the books, and the receipt of
--     the settlement contradicted the books for good (0036). Their names follow from the batch now.
--   * So did a payment of a player when it was recorded (0003). After a restore it was recorded again, under another name. The merchant was told of
--     it as of a second payment, and what it had given the player for the first one it could give once more. A refund that named the payment as the
--     merchant knew it was refused. Its name follows from the account and from the processor's name for the credit now.
--   * What has a name keeps it, and no answer changes.
--
-- Not here: a settlement whose proposal is lost as well. Finance decides on it anew, and that is another batch. And a payee: whoever is registered
-- again is another version, and a payment to the one of before is refused.

-- The form of a version 4 UUID, because processors ask for one. The kernel promises nothing about what is in it.
CREATE FUNCTION vr.lasting_name(p_what text, p_tenant uuid, p_merchant_ref text) RETURNS uuid
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$
  SELECT overlay(overlay(left(d, 32) PLACING '4' FROM 13)
                 PLACING substr('89ab', 1 + get_byte(decode(substr(d, 63, 2), 'hex'), 0) % 4, 1) FROM 17)::uuid
    FROM vr.digest(jsonb_build_array(p_what, p_tenant, p_merchant_ref)) AS d
$$;

-- As in 0048, with the names of the payment, its instruction and its request to the processor.
CREATE OR REPLACE FUNCTION vr.create_order(
  p_tenant uuid, p_book vr.book, p_direction text, p_merchant_ref text, p_amount numeric, p_fee_cap numeric,
  p_hash text, p_hold_seconds integer, p_beneficiary vr.beneficiary_version, p_collection vr.collection,
  p_epoch bigint, p_reissue_of uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_order uuid := vr.lasting_name('payment', p_tenant, p_merchant_ref); v_result jsonb;
BEGIN
  v_result := vr.record_order(p_tenant, p_book, v_order, vr.lasting_name('instruction', p_tenant, p_merchant_ref),
                              vr.lasting_name('payment at the processor', p_tenant, p_merchant_ref), p_direction,
                              p_merchant_ref, p_amount, p_fee_cap, p_hash, now() + make_interval(secs => p_hold_seconds),
                              p_beneficiary, p_collection, p_epoch, NULL, p_reissue_of,
                              (vr.integration_in_force(p_book.perimeter_id)).integration);
  PERFORM vr.emit(p_tenant, 'order.reserved', 'payment_order', v_order,
                  jsonb_build_object('order_id', v_order, 'direction', p_direction, 'state', 'RESERVED')
                  || jsonb_strip_nulls(jsonb_build_object('reissue_of_order_id', p_reissue_of)));
  RETURN v_result;
END $$;

-- As in 0075, and a payment may be in the books before its request. Whoever gives a payment its request holds the account, as two people do who
-- match it, and what they have said meanwhile stands.
CREATE OR REPLACE FUNCTION vr.answers_intent(o vr.observation, p_collection uuid) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x vr.collection_intent; v_named uuid; v_answers uuid;
BEGIN
  SELECT y.intent_id INTO STRICT v_answers FROM vr.collection y WHERE y.collection_id = p_collection;
  IF o.provider_execution_id IS NOT NULL THEN
    SELECT i.intent_id INTO v_named FROM vr.collection_intent i
     WHERE i.tenant_id = o.tenant_id AND i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id;
  END IF;
  IF v_named IS NOT NULL AND v_answers IS NULL THEN
    v_answers := (vr.lock_collection(o.tenant_id, p_collection)).intent_id;
  END IF;
  IF v_named IS NULL OR v_named = v_answers THEN
    RETURN v_answers;
  ELSIF v_answers IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('external movement %s was already recorded as the payment of another request', o.movement_ref);
  END IF;
  x := vr.lock_intent(o.tenant_id, v_named);
  UPDATE vr.collection SET intent_id = v_named, may_answer = false, updated_at = now() WHERE collection_id = p_collection;
  PERFORM vr.paid_by(x, p_collection);
  RETURN v_named;
END $$;

-- As in 0058. The processor may name a request that the books did not know when they recorded the payment. If two people have given that payment
-- to another request since, this is news, and somebody has to look into it.
CREATE OR REPLACE FUNCTION vr.books_say_so(o vr.observation) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN o.assertion IN ('PREFUND_RECEIPT', 'COLLECTION_CREDIT', 'COLLECTION_FEE', 'EXECUTED', 'FEE')
     AND NOT (o.assertion = 'COLLECTION_CREDIT' AND EXISTS (
       SELECT 1 FROM vr.collection_intent i JOIN vr.collection z ON z.perimeter_id = i.perimeter_id AND z.movement_ref = o.movement_ref
        WHERE i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id
          AND z.intent_id IS DISTINCT FROM i.intent_id))
     AND (vr.recorded_as_said(o)).movement_ref IS NOT NULL;
END $$;

-- As 0071 wrote it, with the names of the request, and with what came for it already.
CREATE OR REPLACE FUNCTION vr_api.accept_collection(p_idem_key text, p_merchant_ref text, p_book_id uuid, p_amount text, p_method text,
                                         p_payer_ref text, p_open_seconds integer DEFAULT 900) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_api_scope('collection');
  v_hash text := vr.digest(jsonb_build_object('op', 'accept_collection', 'merchant_ref', p_merchant_ref, 'book_id', p_book_id,
    'amount', p_amount, 'method', p_method, 'payer_ref', p_payer_ref, 'open_seconds', p_open_seconds));
  v_amount numeric; v_epoch bigint; v_tenant vr.tenant; v_book vr.book; v_int vr.integration_version; x vr.collection_intent;
  v_replay jsonb; v_result jsonb; v_name uuid; v_told boolean; r record;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  v_amount := vr.parse_amount(p_amount);
  IF p_merchant_ref IS NULL OR length(p_merchant_ref) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'merchant reference must be 1-128 characters';
  END IF;
  IF p_method IS NULL OR p_method !~ '^[A-Z][A-Z0-9_]{2,40}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'method must be an upper-case method code';
  END IF;
  IF p_payer_ref IS NULL OR p_payer_ref !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'payer must be a sha256 digest; a raw number is never stored in the kernel';
  END IF;
  IF p_open_seconds IS NULL OR p_open_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'a request must be open for between 1 second and 1 day';
  END IF;

  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  -- No money moves, so nobody else has to wait for this account.
  SELECT * INTO v_book FROM vr.book b WHERE b.book_id = p_book_id AND b.tenant_id = c.tenant_id;
  IF NOT FOUND OR v_book.book_class <> 'SERVICING' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'book is not a servicing book in the caller''s scope';
  END IF;
  v_replay := vr.idem_lookup(c.tenant_id, 'accept_collection', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  v_int := vr.require_collection_open(v_tenant, v_book);
  -- What the processor has told these books of it, if they were restored from before the merchant asked. Whoever gives a payment its request
  -- holds the account, and takes it before anything else that others wait for.
  v_name := vr.lasting_name('request at the processor', c.tenant_id, p_merchant_ref);
  v_told := EXISTS (SELECT 1 FROM vr.observation y WHERE y.provider_execution_id = v_name AND y.perimeter_id = v_book.perimeter_id
                                                     AND y.assertion = 'COLLECTION_CREDIT');
  IF v_told THEN
    PERFORM 1 FROM vr.book b WHERE b.book_id = p_book_id FOR UPDATE;
  END IF;
  BEGIN
    INSERT INTO vr.collection_intent (intent_id, provider_execution_id, tenant_id, perimeter_id, merchant_ref, amount, method, payer_ref,
                                      integration, authorization_epoch, open_until)
    VALUES (vr.lasting_name('request', c.tenant_id, p_merchant_ref), v_name, c.tenant_id, v_book.perimeter_id, p_merchant_ref,
            v_amount, p_method, p_payer_ref, v_int.integration, v_epoch,
            clock_timestamp() + make_interval(secs => p_open_seconds))
    RETURNING * INTO x;
  EXCEPTION WHEN unique_violation THEN
    -- The same request at the same time: the other one has committed by now, and its answer is the answer.
    v_replay := vr.idem_lookup(c.tenant_id, 'accept_collection', p_idem_key, v_hash);
    IF v_replay IS NOT NULL THEN
      RETURN v_replay;
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'VR409',
      MESSAGE = format('merchant reference %s was already used for another request to a player', p_merchant_ref);
  END;
  PERFORM vr.emit(c.tenant_id, 'collection_intent.accepted', 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', x.state));
  -- What two people have given to another request stays there. What the processor says of it next waits for them.
  FOR r IN SELECT y AS told, z.collection_id
             FROM vr.observation y JOIN vr.inbox n USING (observation_id)
             JOIN vr.collection z ON z.perimeter_id = y.perimeter_id AND z.movement_ref = y.movement_ref
            WHERE v_told AND y.provider_execution_id = v_name AND y.perimeter_id = x.perimeter_id AND y.assertion = 'COLLECTION_CREDIT'
              AND n.state = 'DONE' AND z.intent_id IS NULL ORDER BY y.received_at, y.observation_id LOOP
    PERFORM vr.answers_intent(r.told, r.collection_id);
    x.state := 'PAID';
  END LOOP;
  v_result := jsonb_build_object('intent_id', x.intent_id, 'state', x.state, 'provider_execution_id', x.provider_execution_id,
                                 'open_until', vr.utc_text(x.open_until));
  PERFORM vr.idem_store(c.tenant_id, 'accept_collection', p_idem_key, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

REVOKE ALL ON FUNCTION vr.lasting_name(text, uuid, text) FROM PUBLIC;

-- As in 0075, with the name of the payment.
CREATE OR REPLACE FUNCTION vr_api.recognize_collection(p_observation_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['reconciliation']);
  o vr.observation; v_book vr.book; m vr.external_movement; v_journal uuid; v_collection uuid;
  v_col vr.collection; v_intent uuid;
BEGIN
  o := vr.load_observation(c.tenant_id, p_observation_id, 'COLLECTION_CREDIT');
  m := vr.recorded_as_said(o);
  IF m.movement_ref IS NULL THEN
    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);
    m := vr.movement_replay(c.tenant_id, o.perimeter_id, o.movement_ref, 'CREDIT', o.amount, NULL);
  END IF;
  IF m.movement_ref IS NOT NULL THEN
    SELECT * INTO v_col FROM vr.collection x WHERE x.perimeter_id = o.perimeter_id AND x.movement_ref = o.movement_ref;
    IF m.classification <> 'COLLECTION' OR v_col.payer_ref <> o.payer_ref THEN
      RAISE EXCEPTION USING ERRCODE = 'VR409',
        MESSAGE = format('external movement %s was already recorded with different facts', o.movement_ref);
    END IF;
    v_intent := vr.answers_intent(o, v_col.collection_id);
    RETURN jsonb_build_object('collection_id', v_col.collection_id, 'intent_id', v_intent, 'journal_id', m.journal_id, 'replayed', true);
  END IF;
  v_collection := vr.lasting_name('payment of a player', o.tenant_id, o.perimeter_id || ':' || o.movement_ref);
  v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J02', 'collection:' || o.perimeter_id || ':' || o.movement_ref,
    ARRAY['P110', 'M210'], ARRAY['D', 'C'], ARRAY[o.amount, o.amount],
    p_reference => v_collection, p_evidence_ref => o.observation_id::text);
  INSERT INTO vr.collection (collection_id, tenant_id, book_id, perimeter_id, movement_ref, amount, payer_ref, credit_journal_id)
  VALUES (v_collection, c.tenant_id, v_book.book_id, o.perimeter_id, o.movement_ref, o.amount, o.payer_ref, v_journal) RETURNING * INTO v_col;
  INSERT INTO vr.external_movement (perimeter_id, movement_ref, tenant_id, direction, amount, asset_id,
                                    classification, first_observation_id, journal_id)
  VALUES (o.perimeter_id, o.movement_ref, c.tenant_id, 'CREDIT', o.amount, o.asset_id, 'COLLECTION', o.observation_id, v_journal);
  PERFORM vr.emit(c.tenant_id, 'collection.recognized', 'collection', v_collection,
                  jsonb_build_object('collection_id', v_collection, 'state', 'PROVISIONAL'));
  v_intent := vr.answers_intent(o, v_collection);
  IF v_intent IS NULL AND EXISTS (SELECT 1 FROM vr.may_be_answered(v_col, o.received_at, 1)) THEN
    UPDATE vr.collection SET may_answer = true, updated_at = now() WHERE collection_id = v_collection;
  END IF;
  RETURN jsonb_build_object('collection_id', v_collection, 'intent_id', v_intent, 'journal_id', v_journal, 'replayed', false);
END $$;

-- As in 0030, with the names of its lines.
CREATE OR REPLACE FUNCTION vr_api.commit_settlement(p_idem_key text, p_batch_id uuid, p_payload_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan SET enable_seqscan = off SET enable_bitmapscan = off SET jit = off
AS $$
DECLARE
  c vr.login_binding := vr.require_caller(ARRAY['operations']);
  v_hash text := vr.digest(jsonb_build_object('op', 'commit_settlement', 'batch_id', p_batch_id,
                                              'payload_digest', p_payload_digest));
  v_book_id uuid; v_epoch bigint; v_tenant vr.tenant; v_book vr.book; v_replay jsonb; v_debtor uuid;
  b vr.settlement_batch;
  p vr.approval_proposal; v_latest vr.settlement_destination; d vr.settlement_destination;
  v_obligation uuid; v_journal uuid; v_amount numeric; v_lines jsonb := '[]'; v_result jsonb;
BEGIN
  PERFORM vr.check_key('idempotency key', p_idem_key);
  SELECT book_id INTO v_book_id FROM vr.settlement_batch WHERE batch_id = p_batch_id AND tenant_id = c.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR403', MESSAGE = 'settlement batch is not in the caller''s scope';
  END IF;
  v_epoch := vr.lock_epoch();
  v_tenant := vr.lock_tenant(c.tenant_id);
  v_book := vr.lock_servicing_book(c.tenant_id, v_book_id);
  v_replay := vr.idem_lookup(c.tenant_id, 'commit_settlement', p_idem_key, v_hash);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;
  PERFORM vr.require_execution_open(v_tenant, v_book);
  SELECT * INTO STRICT b FROM vr.settlement_batch WHERE batch_id = p_batch_id FOR UPDATE;
  SELECT * INTO STRICT p FROM vr.approval_proposal WHERE proposal_id = p_batch_id;

  -- Once, and never a cancelled one.
  IF b.state <> 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = CASE b.state
      WHEN 'CANCELLED' THEN 'this settlement batch was cancelled'
      ELSE 'this settlement batch was already committed' END;
  END IF;
  -- Under the epoch it was proposed under, as a payment is dispatched: a recovery since then may have restored
  -- this batch from a backup older than its commit or its cancellation.
  IF p.authorization_epoch IS DISTINCT FROM v_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('settlement batch was proposed under authority epoch %s; current epoch is %s',
                       coalesce(p.authorization_epoch::text, 'none'), v_epoch);
  END IF;
  -- Exactly the approved batch: an altered one is refused, and so is a stored one that no longer digests.
  IF p_payload_digest IS DISTINCT FROM b.payload_digest OR vr.settlement_batch_digest(p) <> b.payload_digest THEN
    RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'the batch does not match its approval';
  END IF;
  IF now() >= b.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'VR410', MESSAGE = 'the approval has expired';
  END IF;
  -- What an approval cannot fix, rechecked at consumption under the book lock that every change of the
  -- allowlist takes: the destination is still the version in force, and it has cooled (0015).
  v_latest := vr.latest_settlement_destination(v_book.book_id);
  IF v_latest.status IS DISTINCT FROM 'APPROVED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'the book has no approved settlement destination in force';
  END IF;
  IF now() < vr.destination_usable_from(v_latest) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'settlement destination version %s is cooling until %s; nothing settles before it takes effect', v_latest.version,
      to_char(vr.destination_usable_from(v_latest) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  END IF;
  SELECT * INTO STRICT d FROM vr.settlement_destination WHERE destination_id = b.settlement_destination_id;
  IF d.version <> v_latest.version THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',
      MESSAGE = format('destination version %s was superseded by version %s; review it before settling',
                       d.version, v_latest.version);
  END IF;
  SELECT f.fund_holder_party_id INTO STRICT v_debtor FROM vr.funding_perimeter f WHERE f.perimeter_id = v_book.perimeter_id;

  FOR i IN 1 .. cardinality(p.settlement_lines) LOOP
    v_obligation := vr.lasting_name('settlement line', c.tenant_id, b.batch_id || ':' || i);
    v_amount := p.settlement_lines[i];
    v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J13', 'settlement:' || v_obligation,
      ARRAY['P140', 'M200', 'P100', 'M240'], ARRAY['D', 'D', 'C', 'C'],
      ARRAY[v_amount, v_amount, v_amount, v_amount], p_reference => v_obligation);
    BEGIN
      INSERT INTO vr.obligation (obligation_id, tenant_id, book_id, kind, creditor_party_id, debtor_party_id, asset_id,
                                 amount, bank_destination_ref, settlement_destination_id, source_journal_id,
                                 settlement_batch_id, batch_line)
      VALUES (v_obligation, c.tenant_id, v_book.book_id, 'MERCHANT_SETTLEMENT', v_book.merchant_party_id, v_debtor,
              v_book.asset_id, v_amount, d.destination_digest, d.destination_id, v_journal, b.batch_id, i);
    EXCEPTION WHEN unique_violation THEN
      -- The table's own constraint, reported as the refusal it backs: one obligation per line.
      RAISE EXCEPTION USING ERRCODE = 'VR409', MESSAGE = 'this settlement batch was already committed';
    END;
    v_lines := v_lines || jsonb_build_object('line', i, 'obligation_id', v_obligation, 'journal_id', v_journal,
                                             'amount', v_amount::text, 'state', 'OPEN');
    PERFORM vr.emit(c.tenant_id, 'settlement.committed', 'obligation', v_obligation,
                    jsonb_build_object('obligation_id', v_obligation, 'amount', v_amount::text,
                                       'destination_id', d.destination_id, 'destination_version', d.version,
                                       'batch_id', b.batch_id, 'line', i));
  END LOOP;
  UPDATE vr.settlement_batch SET state = 'COMMITTED', committed_at = now(), updated_at = now()
   WHERE batch_id = b.batch_id;

  v_result := jsonb_build_object('batch_id', b.batch_id, 'state', 'COMMITTED', 'total', b.total::text,
                                 'destination_id', d.destination_id, 'destination_version', d.version,
                                 'lines', v_lines);
  PERFORM vr.idem_store(c.tenant_id, 'commit_settlement', p_idem_key, v_hash, v_result);
  PERFORM vr.emit(c.tenant_id, 'settlement_batch.committed', 'settlement_batch', b.batch_id,
                  jsonb_build_object('batch_id', b.batch_id, 'book_id', b.book_id, 'total', b.total::text,
                                     'lines', cardinality(p.settlement_lines), 'destination_id', d.destination_id,
                                     'destination_version', d.version));
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- As in 0073. A debit that the books could not explain has the name of a payment that the merchant may have repeated since.
CREATE OR REPLACE FUNCTION vr.found_by_name(p_tenant uuid, p_name text, p_id uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  WITH b AS MATERIALIZED (
    SELECT x.book_id, x.perimeter_id, x.asset_id FROM vr.book x WHERE x.tenant_id = p_tenant AND x.book_class = 'SERVICING'
  ), m AS MATERIALIZED ( -- a movement of money that is recorded under this name, and what the processor said of it first
    SELECT b.perimeter_id, x.credit_ref, x.payment
      FROM b CROSS JOIN LATERAL (
             SELECT (SELECT CASE o.assertion WHEN 'COLLECTION_CREDIT' THEN o.movement_ref
                                             WHEN 'COLLECTION_FEE' THEN o.related_movement_ref END
                       FROM vr.observation o WHERE o.observation_id = y.first_observation_id) AS credit_ref,
                    (SELECT o.provider_execution_id FROM vr.observation o WHERE o.observation_id = y.first_observation_id) AS payment
               FROM vr.external_movement y WHERE y.perimeter_id = b.perimeter_id AND y.movement_ref = p_name OFFSET 0) x
  ), r AS MATERIALIZED ( -- what is said to have come back under this name, also while two people have not decided on it
    SELECT x.order_id, x.obligation_id
      FROM b CROSS JOIN LATERAL (
             SELECT y.order_id, y.obligation_id FROM vr.payment_reversal y
              WHERE y.perimeter_id = b.perimeter_id AND y.movement_ref = p_name AND y.state <> 'REJECTED_EVIDENCE' OFFSET 0) x
  ), o AS MATERIALIZED (
    SELECT x.order_id, 'REFERENCE' AS found FROM vr.payment_order x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name
     UNION ALL
    SELECT x.order_id, 'EXECUTION'
      FROM b CROSS JOIN LATERAL (
             SELECT y.order_id FROM vr.execution_instruction y
              WHERE y.perimeter_id = b.perimeter_id AND y.provider_execution_id = p_id OFFSET 0) x
     UNION ALL
    SELECT x.order_id, 'MOVEMENT' -- of the payment that the processor named with it, also if the books did not know that one yet (0076)
      FROM m CROSS JOIN LATERAL (
             SELECT y.order_id FROM vr.execution_instruction y
              WHERE y.perimeter_id = m.perimeter_id AND y.provider_execution_id = m.payment OFFSET 0) x
     UNION ALL SELECT r.order_id, 'MOVEMENT' FROM r WHERE r.order_id IS NOT NULL
     UNION ALL SELECT p_id, 'ID' WHERE p_id IS NOT NULL
     UNION ALL SELECT x.order_id, 'ID' FROM vr.execution_instruction x WHERE x.instruction_id = p_id
  ), i AS MATERIALIZED (
    SELECT x.intent_id, 'REFERENCE' AS found FROM vr.collection_intent x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name
     UNION ALL
    SELECT x.intent_id, 'EXECUTION'
      FROM b CROSS JOIN LATERAL (
             SELECT y.intent_id FROM vr.collection_intent y
              WHERE y.perimeter_id = b.perimeter_id AND y.provider_execution_id = p_id OFFSET 0) x
     UNION ALL SELECT p_id, 'ID' WHERE p_id IS NOT NULL
  ), c AS MATERIALIZED (
    SELECT x.collection_id, 'MOVEMENT' AS found
      FROM m CROSS JOIN LATERAL (
             SELECT y.collection_id FROM vr.collection y WHERE y.perimeter_id = m.perimeter_id AND y.movement_ref = m.credit_ref OFFSET 0) x
     UNION ALL
    SELECT x.collection_id, 'EXECUTION' -- what came for a request, under the processor's name for it
      FROM i CROSS JOIN LATERAL (SELECT y.collection_id FROM vr.collection y WHERE y.intent_id = i.intent_id OFFSET 0) x
     WHERE i.found = 'EXECUTION'
     UNION ALL SELECT p_id, 'ID' WHERE p_id IS NOT NULL
  ), l AS MATERIALIZED ( -- the lines of settlements
    SELECT r.obligation_id, 'MOVEMENT' AS found FROM r WHERE r.obligation_id IS NOT NULL
     UNION ALL SELECT p_id, 'ID' WHERE p_id IS NOT NULL
     UNION ALL
    SELECT d.obligation_id, 'BANK'
      FROM b CROSS JOIN LATERAL (
             SELECT y.receipt_id FROM vr.bank_receipt y WHERE y.book_id = b.book_id AND y.movement_ref = p_name OFFSET 0) x
             CROSS JOIN LATERAL (SELECT y.obligation_id FROM vr.discharge y WHERE y.receipt_id = x.receipt_id OFFSET 0) d
  ), s AS MATERIALIZED (
    SELECT x.batch_id, l.found
      FROM l CROSS JOIN LATERAL (
             SELECT y.settlement_batch_id AS batch_id FROM vr.obligation y WHERE y.obligation_id = l.obligation_id OFFSET 0) x
     UNION ALL SELECT p_id, 'ID' WHERE p_id IS NOT NULL
  ), q AS (
    SELECT x.kind, f.found, x.book_id, x.told, x.at, f.order_id AS id
      FROM (SELECT o.order_id, jsonb_agg(DISTINCT o.found) AS found FROM o GROUP BY o.order_id) f
           CROSS JOIN LATERAL (
             SELECT y.direction AS kind, y.book_id, vr.order_told(y) AS told, y.created_at AS at
               FROM vr.payment_order y WHERE y.order_id = f.order_id AND y.tenant_id = p_tenant OFFSET 0) x
     UNION ALL
    SELECT 'COLLECTION', f.found, x.book_id, x.told, x.at, f.collection_id
      FROM (SELECT c.collection_id, jsonb_agg(DISTINCT c.found) AS found FROM c GROUP BY c.collection_id) f
           CROSS JOIN LATERAL (
             SELECT y.book_id, vr.collection_told(y) AS told, y.created_at AS at
               FROM vr.collection y WHERE y.collection_id = f.collection_id AND y.tenant_id = p_tenant OFFSET 0) x
     UNION ALL
    SELECT 'SETTLEMENT', f.found, x.book_id, x.told, x.at, f.batch_id
      FROM (SELECT s.batch_id, jsonb_agg(DISTINCT s.found) AS found FROM s GROUP BY s.batch_id) f
           CROSS JOIN LATERAL (
             SELECT y.book_id, vr.settlement_told(y, p_at) AS told, y.approved_at AS at
               FROM vr.settlement_batch y WHERE y.batch_id = f.batch_id AND y.tenant_id = p_tenant OFFSET 0) x
     UNION ALL
    SELECT 'REQUEST', f.found, b.book_id, x.told, x.at, f.intent_id
      FROM (SELECT i.intent_id, jsonb_agg(DISTINCT i.found) AS found FROM i GROUP BY i.intent_id) f
           CROSS JOIN LATERAL (
             SELECT y.perimeter_id, vr.intent_told(y, p_at) AS told, y.created_at AS at
               FROM vr.collection_intent y WHERE y.intent_id = f.intent_id AND y.tenant_id = p_tenant OFFSET 0) x
           JOIN b ON b.perimeter_id = x.perimeter_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('kind', q.kind, 'found_by', q.found, 'book_id', b.book_id, 'asset_id', b.asset_id,
                                               'payment', q.told) ORDER BY q.at DESC, q.id DESC), '[]')
    FROM q JOIN b USING (book_id)
$$;
