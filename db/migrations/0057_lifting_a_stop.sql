-- 0057 — Two people who lift a stop see what has been said and the books do not hold.
--
-- Source: the approval envelope, "Checkers see exact destination, amount, reason and exposure, not a vague 'approve action'
-- screen"; the operator's surfaces, "Resume is scoped, reviewed and evidence-backed; never a universal 'set healthy'".
--
-- A stop of a book is lifted by two people, on an exposure that names each incident, each payment in flight and each statement
-- that does not match (0013, 0043). What the processor had said and the kernel had refused was in none of them, because nothing
-- was kept of a refusal before 0056. A report about a debit that nobody had asked the kernel about was in none of them either:
-- two people could open a book whose money had already left.
--
--   * The exposure of a book names all evidence about its account that the books do not hold, with the kernel's last refusal,
--     and what operations has closed since two people last lifted a stop of this book, with the reason. One person closes
--     evidence; whoever approves sees it. So does whoever approves that a merchant is resumed.
--   * No stop of a book is lifted while the kernel was never asked about evidence of its account (VR423).
--
-- As before, any change of the exposure since the proposal refuses the approval, and so a proposal from before this migration is
-- proposed anew.

CREATE INDEX inbox_closed ON vr.inbox (perimeter_id, closed_at) WHERE state = 'CLOSED';

CREATE FUNCTION vr.evidence_exposure(b vr.book) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('observation_id', o.observation_id, 'assertion', o.assertion,
                                               'movement_ref', o.movement_ref, 'amount', o.amount::text, 'code', y.code,
                                               'closed_reason', y.closed_reason)
                            ORDER BY o.received_at, o.observation_id), '[]'::jsonb)
    FROM (SELECT x.observation_id, x.code, x.closed_reason FROM vr.inbox x WHERE x.perimeter_id = b.perimeter_id AND x.state = 'OPEN'
          UNION ALL
          SELECT x.observation_id, x.code, x.closed_reason FROM vr.inbox x
           WHERE x.perimeter_id = b.perimeter_id AND x.state = 'CLOSED'
             AND x.closed_at > (SELECT coalesce(max(c.recorded_at), '-infinity') FROM vr.control_change c
                                 WHERE c.book_id = b.book_id AND c.kind = 'BOOK_UNFROZEN')) y
    JOIN vr.observation o ON o.observation_id = y.observation_id
$$;

-- As in 0048, with the evidence.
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
    'statements', CASE b.book_class WHEN 'SERVICING' THEN vr.statement_exposure(b.perimeter_id) END,
    'evidence', CASE b.book_class WHEN 'SERVICING' THEN vr.evidence_exposure(b) END,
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
    'integration', vr.integration_facts(vr.integration_known(b.perimeter_id, NULL)),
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

-- As in 0039. Whoever lifts a stop has to know what was said.
CREATE OR REPLACE FUNCTION vr.require_unfreezable(p_book vr.book) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_deficit numeric := coalesce(vr.balance_of(p_book.book_id, 'X901'), 0);
  v_gap text; v_missing text; v_batches text; v_waiting text; v_unfunded text; v_unheard integer;
BEGIN
  IF p_book.restriction_state <> 'FROZEN' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'the funding perimeter is not frozen';
  END IF;
  IF v_deficit > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'the funding perimeter has a deficit of %s; it stays frozen until that money comes back from a disputed debit, or until '
      'a loss allocation, which P0 does not implement',
      v_deficit);
  END IF;
  SELECT string_agg(DISTINCT g.kind, ', ' ORDER BY g.kind) INTO v_gap
    FROM (SELECT f.kind FROM vr.financial_incident f
           WHERE f.book_id = p_book.book_id AND f.kind = 'RECOVERY_CONFLICT'
          UNION ALL
          SELECT 'RECOVERY_CONFLICT' FROM vr.recovery_receipt r
           WHERE r.book_id = p_book.book_id AND r.outcome = 'MISSING_IDENTITY'
             AND NOT (CASE r.kind WHEN 'SETTLEMENT' THEN vr.receipt_batch_held(r)
                                  ELSE vr.receipt_order_held(r) END)) AS g;
  IF v_gap IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a recovery found a gap in this funding perimeter (%s): a receipt that contradicts the ledger; it stays frozen '
      'until an approved reconstruction, which P0 does not implement for it', v_gap);
  END IF;
  SELECT string_agg(format('order %s of receipt %s', r.order_id, r.receipt_ref), ', ' ORDER BY r.recorded_at, r.receipt_id)
    INTO v_missing FROM vr.recovery_receipt r
   WHERE r.book_id = p_book.book_id AND r.kind = 'DISPATCH' AND r.outcome = 'MISSING_IDENTITY'
     AND vr.receipt_order_held(r) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'an order sent after the backup is missing from the ledger (%s); it stays frozen until two people in finance '
      'reconstruct the order', v_missing);
  END IF;
  SELECT string_agg(format('batch %s of receipt %s', r.batch_id, r.receipt_ref), ', ' ORDER BY r.recorded_at, r.receipt_id)
    INTO v_batches FROM vr.recovery_receipt r
   WHERE r.book_id = p_book.book_id AND r.kind = 'SETTLEMENT' AND r.outcome = 'MISSING_IDENTITY'
     AND vr.receipt_batch_held(r) IS NULL;
  IF v_batches IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a settlement batch committed after the backup is missing from the ledger (%s); it stays frozen until two people '
      'in finance reconstruct the batch', v_batches);
  END IF;
  SELECT string_agg(DISTINCT o.movement_ref, ', ') INTO v_waiting
    FROM vr.financial_incident f JOIN vr.observation o ON o.observation_id = f.observation_id
   WHERE f.book_id = p_book.book_id AND f.kind = 'RECOVERY_PENDING_DEBIT'
     AND NOT EXISTS (SELECT 1 FROM vr.external_movement m
                      WHERE m.perimeter_id = o.perimeter_id AND m.movement_ref = o.movement_ref);
  IF v_waiting IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a debit that waited for its order is not in the ledger yet (movement %s); it stays frozen until that evidence is '
      'presented again', v_waiting);
  END IF;
  SELECT string_agg(s.batch_id::text, ', ' ORDER BY s.approved_at, s.batch_id) INTO v_unfunded
    FROM vr.settlement_batch s WHERE s.book_id = p_book.book_id AND vr.unfunded_receipt(s);
  IF v_unfunded IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'a settlement committed after the backup is not in the ledger yet (batch %s); it stays frozen until the money it '
      'took is recognised and its receipt is presented again', v_unfunded);
  END IF;
  SELECT count(*) INTO v_unheard FROM vr.inbox x
   WHERE x.perimeter_id = p_book.perimeter_id AND x.state = 'OPEN' AND x.tried_at IS NULL;
  IF v_unheard > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = format(
      'the kernel was never asked about evidence of this funding perimeter (observations: %s); it stays frozen until '
      'recognize_observation has answered', v_unheard);
  END IF;
END $$;

REVOKE ALL ON FUNCTION vr.evidence_exposure(vr.book) FROM PUBLIC;
