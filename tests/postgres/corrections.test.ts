// Servicing corrections (0010): a recognised prefund contradicted by the processor's statement is
// corrected by two people, as a linked reversal plus a corrected journal at the original event time.
// Nothing is edited, the evidence decides the amount, an approval is used once, and the floors hold.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, assertBookIntegrity, balances, contradictedPrefund, correctedPrefund, financeFor, journals, lines,
  merchantWorld, observe, outboxTypes, payout, platformWorld, rejectsWith, row, scalar, settle, sleep, uid,
  type Corrected, type Correction,
} from './harness.ts';

const REASON = 'the processor statement shows another amount';

const journalRow = (id: string) => row<{ journal_kind: string; reverses_journal_id: string | null;
  reference_id: string | null; occurred_at: Date; recorded_at: Date }>(
  'SELECT journal_kind, reverses_journal_id, reference_id, occurred_at, recorded_at FROM vr.journal WHERE journal_id = $1', [id]);
const consumed = (proposal: string) =>
  scalar<string>('SELECT count(*)::text FROM vr.approval_consumption WHERE proposal_id = $1', [proposal]);

describe('corrections', () => {
  test('a contradicted prefund is corrected by two people: a corrected journal and a linked reversal at the original event time', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const c = await contradictedPrefund(w, '1000', '900');
    // Before a correction, the contradicting statement cannot change the books.
    await rejectsWith(w.recon.call('recognize_prefund', [c.statement]), 'VR409', /already recorded with different facts/);

    const prop = await f.makerA.call<Correction>('propose_prefund_correction', [c.journalId, c.statement, REASON, 600]);
    assert.equal(prop.amount, '1000');
    assert.equal(prop.corrected_amount, '900');
    await rejectsWith(f.makerA.call('approve_prefund_correction', [prop.proposal_id, prop.payload_digest]), 'VR428');
    await rejectsWith(f.makerA2.call('approve_prefund_correction', [prop.proposal_id, prop.payload_digest]), 'VR428',
      /different people/);
    await rejectsWith(f.checkerB.call('approve_prefund_correction', [prop.proposal_id, '0'.repeat(64)]), 'VR409', /digest/);
    assert.equal(await consumed(prop.proposal_id), '0');

    const r = await f.checkerB.call<Corrected>('approve_prefund_correction', [prop.proposal_id, prop.payload_digest]);
    assert.deepEqual(await lines(r.corrected_journal_id), [['D', 'P100', '900'], ['C', 'M200', '900']]);
    assert.deepEqual(await lines(r.reversal_journal_id), [['D', 'M200', '1000'], ['C', 'P100', '1000']]);
    assert.deepEqual(await lines(c.journalId), [['D', 'P100', '1000'], ['C', 'M200', '1000']], 'the original is retained');
    const [original, corrected, reversal] = await Promise.all(
      [journalRow(c.journalId), journalRow(r.corrected_journal_id), journalRow(r.reversal_journal_id)]);
    assert.equal(corrected.journal_kind, 'J01');
    assert.equal(corrected.reference_id, c.journalId);
    assert.equal(reversal.journal_kind, 'R01');
    assert.equal(reversal.reverses_journal_id, c.journalId);
    assert.equal(reversal.reference_id, r.corrected_journal_id);
    for (const j of [corrected, reversal]) {
      assert.equal(j.occurred_at.getTime(), original.occurred_at.getTime(), 'the original event time');
      assert.ok(j.recorded_at > original.recorded_at, 'its own recording time');
    }
    const b = await balances(w.book);
    assert.equal(b.M200, 900n);
    assert.equal(b.P100, 900n);
    assert.ok((await outboxTypes(w.tenant)).includes('prefund.corrected'));
    await rejectsWith(f.checkerB.call('approve_prefund_correction', [prop.proposal_id, prop.payload_digest]), 'VR409',
      /already consumed/);

    // Replays follow the correction: the statement replays the corrected journal, the superseded
    // callback is refused, and the original cannot be corrected again.
    assert.deepEqual(await w.recon.call('recognize_prefund', [c.statement]),
      { journal_id: r.corrected_journal_id, replayed: true });
    await rejectsWith(w.recon.call('recognize_prefund', [c.callback]), 'VR409', /different facts/);
    await rejectsWith(f.makerA.call('propose_prefund_correction', [c.journalId, c.statement, REASON, 600]), 'VR412',
      /already corrected/);

    // The corrected journal may be corrected in turn, by a later statement line.
    const later = await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: '950', movementRef: c.movementRef });
    const prop2 = await f.checkerB.call<Correction>('propose_prefund_correction', [r.corrected_journal_id, later, REASON, 600]);
    assert.equal(prop2.amount, '900');
    const r2 = await f.makerA.call<Corrected>('approve_prefund_correction', [prop2.proposal_id, prop2.payload_digest]);
    assert.equal((await journalRow(r2.reversal_journal_id)).reverses_journal_id, r.corrected_journal_id);
    assert.equal((await balances(w.book)).M200, 950n);
    assert.deepEqual(await w.recon.call('recognize_prefund', [later]), { journal_id: r2.corrected_journal_id, replayed: true });
    await rejectsWith(w.recon.call('recognize_prefund', [c.statement]), 'VR409', /different facts/);

    // The merchant sees its corrections; another tenant sees none.
    const count = 'SELECT count(*)::int AS n FROM vr.prefund_correction';
    assert.equal((await w.api.pool.query<{ n: number }>(count)).rows[0]!.n, 2);
    const other = await merchantWorld();
    assert.equal((await other.api.pool.query<{ n: number }>(count)).rows[0]!.n, 0);
    await rejectsWith(other.recon.call('recognize_prefund', [c.statement]), 'VR403');
    await assertBookIntegrity(w.book);
  });

  test('a correction rests on a verified statement line about the same movement in the same currency, with another amount', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const c = await contradictedPrefund(w, '1000', '900');
    const propose = (journal: string, evidence: string, reason = REASON, ttl = 600) =>
      f.makerA.call('propose_prefund_correction', [journal, evidence, reason, ttl]);

    const unverified = await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: '800',
                                          movementRef: c.movementRef, authenticity: 'UNVERIFIED' });
    await rejectsWith(propose(c.journalId, unverified), 'VR412', /unverified evidence cannot correct/);
    const callback = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '800', movementRef: c.movementRef });
    await rejectsWith(propose(c.journalId, callback), 'VR422', /statement line/);
    const elsewhere = await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: '800',
                                         movementRef: `prefund-${uid()}` });
    await rejectsWith(propose(c.journalId, elsewhere), 'VR422', /another movement/);
    const currency = await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: '800',
                                        movementRef: c.movementRef, asset: 'FIAT:PEN' });
    await rejectsWith(propose(c.journalId, currency), 'VR422', /asset FIAT:PEN does not match book asset FIAT:GHS/);
    const same = await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: '1000', movementRef: c.movementRef });
    await rejectsWith(propose(c.journalId, same), 'VR422', /nothing to correct/);
    await rejectsWith(propose(c.journalId, c.statement, 'x'), 'VR422', /reason/);
    await rejectsWith(propose(c.journalId, c.statement, REASON, 0), 'VR422', /lifetime/);

    // Only a prefund journal, only in the caller's tenant.
    const p = await payout(w, { amount: '100', feeCap: '5' });
    const reserve = (await journals(w.book, 'J05'))[0]!.journal_id;
    await rejectsWith(propose(reserve, c.statement), 'VR412', /only a recognised prefund \(J01\)/);
    await w.api.call('cancel_order', [p.order_id]);
    const other = await merchantWorld();
    const otherFinance = await financeFor(other.tenant);
    await rejectsWith(otherFinance.makerA.call('propose_prefund_correction', [c.journalId, c.statement, REASON, 600]), 'VR403');

    // Each approval command consumes only its own action.
    const prop = await f.makerA.call<Correction>('propose_prefund_correction', [c.journalId, c.statement, REASON, 600]);
    await rejectsWith(f.checkerB.call('approve_invoice_reversal', [prop.proposal_id, prop.payload_digest]), 'VR412',
      /PREFUND_CORRECTION, not an invoice reversal/);
    const pw = await platformWorld();
    const inv = await pw.makerA.call<{ invoice_id: string }>('issue_service_invoice', [`inv-${uid()}`, pw.book, pw.merchantParty, '500']);
    const rev = await pw.makerA.call<Correction>('propose_invoice_reversal', [inv.invoice_id, 'issued in error', 'ticket-9', 600]);
    await rejectsWith(pw.checkerB.call('approve_prefund_correction', [rev.proposal_id, rev.payload_digest]), 'VR412',
      /INVOICE_REVERSAL, not a prefund correction/);
    assert.equal(await consumed(prop.proposal_id), '0');
    assert.equal((await journals(w.book, 'R01')).length, 0, 'nothing was corrected');
  });

  test('an approval expires, and a target corrected after the proposal refuses it', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const c = await contradictedPrefund(w, '1000', '900');
    const short = await f.makerA.call<Correction>('propose_prefund_correction', [c.journalId, c.statement, REASON, 1]);
    await sleep(1_100);
    await rejectsWith(f.checkerB.call('approve_prefund_correction', [short.proposal_id, short.payload_digest]), 'VR410');

    const first = await f.makerA.call<Correction>('propose_prefund_correction', [c.journalId, c.statement, REASON, 600]);
    const second = await f.makerA.call<Correction>('propose_prefund_correction', [c.journalId, c.statement, REASON, 600]);
    await f.checkerB.call('approve_prefund_correction', [first.proposal_id, first.payload_digest]);
    await rejectsWith(f.checkerB.call('approve_prefund_correction', [second.proposal_id, second.payload_digest]), 'VR412',
      /already corrected/);
    assert.equal(await consumed(second.proposal_id), '0');
    assert.equal((await journals(w.book, 'R01')).length, 1);
  });

  test('a correction never makes a protected balance negative; a refused approval stays open', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const c = await contradictedPrefund(w, '1000', '400');
    const p = await payout(w, { amount: '900', feeCap: '10' });
    assert.equal((await balances(w.book)).M200, 90n);

    const prop = await f.makerA.call<Correction>('propose_prefund_correction', [c.journalId, c.statement, REASON, 600]);
    await rejectsWith(f.checkerB.call('approve_prefund_correction', [prop.proposal_id, prop.payload_digest]), 'VR402');
    assert.equal(await consumed(prop.proposal_id), '0');
    assert.equal((await journals(w.book, 'R01')).length, 0, 'a refused approval posts nothing');
    assert.equal((await balances(w.book)).M200, 90n);

    // Once the reservation is released, the same approval applies.
    await w.api.call('cancel_order', [p.order_id]);
    await f.checkerB.call('approve_prefund_correction', [prop.proposal_id, prop.payload_digest]);
    const b = await balances(w.book);
    assert.equal(b.M200, 400n);
    assert.equal(b.P100, 400n);
    await assertBookIntegrity(w.book);
  });

  test('a correction does not pass the execution gate: it applies while the tenant is paused', async () => {
    const w = await merchantWorld();
    await w.ops.call('pause_tenant', ['statement review']);
    const r = await correctedPrefund(w, '700', '650');
    assert.deepEqual(await lines(r.corrected_journal_id), [['D', 'P100', '650'], ['C', 'M200', '650']]);
    await rejectsWith(payout(w, { amount: '1' }), 'VR423');
  });

  test('concurrent approvals correct a prefund once', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const c = await contradictedPrefund(w, '1000', '900');
    const props = await Promise.all([0, 1, 2].map(() =>
      f.makerA.call<Correction>('propose_prefund_correction', [c.journalId, c.statement, REASON, 600])));
    const { ok, errors } = await settle(props.flatMap((p) => [0, 1, 2].map(() =>
      f.checkerB.call<Corrected>('approve_prefund_correction', [p.proposal_id, p.payload_digest]))));
    assert.equal(ok.length, 1, 'one approval applies');
    assert.equal(errors.length, 8);
    assert.ok(errors.every((e) => e.code === 'VR409' || e.code === 'VR412'),
      `unexpected errors: ${errors.map((e) => `${e.code} ${e.message}`).join('; ')}`);
    assert.equal((await journals(w.book, 'R01')).length, 1);
    assert.equal(await scalar<string>('SELECT count(*)::text FROM vr.approval_consumption a JOIN vr.approval_proposal p USING (proposal_id) WHERE p.target_journal_id = $1',
      [c.journalId]), '1');
    assert.equal((await balances(w.book)).M200, 900n);
    await assertBookIntegrity(w.book, admin);
  });
});
