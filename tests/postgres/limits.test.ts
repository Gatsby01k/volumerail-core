// Payout limit changes (0018), after the approval envelope's "Mandatory independent approval" for a
// "risk-limit increase" and "Changing any sensitive target invalidates approval", and the threat
// model's verification for a payout API key compromise, "stolen narrow key cannot cross tenant or
// raise limit". A servicing book's payout limits, the review thresholds (0016), the velocity caps
// (0017) and the caps per beneficiary (0021), rise only when operations proposes the exact new limits
// and a different person in finance approves them; one operations person lowers them at once. Every change is recorded, and the book's
// limits are always those of its latest recorded change.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, beneficiary, bound, executed, financeFor, merchantWorld, outboxTypes, payout, prefund, proposeDestination,
  rejectsWith, resume, row, scalar, sleep, uid, uuid, waitsForLock, type MerchantWorld,
} from './harness.ts';

interface Limits {
  payout_review_from: string;
  new_beneficiary_review_from: string;
  payout_velocity_amount: string;
  payout_velocity_count: number;
  payout_velocity_seconds: number;
  beneficiary_velocity_amount: string;
  beneficiary_velocity_count: number;
  statement_alert_seconds: number;
  statement_stop_seconds: number;
}
interface Proposal {
  proposal_id: string; payload_digest: string; expires_at: string; limits_version: number;
  limits_before: Limits; limits_after: Limits; raised: string[];
}
interface Changed { book_id: string; change_id: string; limits_version: number; limits: Limits; raised: string[] }

const REASON = 'the merchant\'s volume grew; risk review approves larger caps';
/** The limits of the worlds here: thresholds above every payout, caps of 10000 and 10 payouts an hour, and
 *  caps per beneficiary (0021) that no payout here reaches. */
const START: Limits = {
  payout_review_from: '1000000', new_beneficiary_review_from: '500000',
  payout_velocity_amount: '10000', payout_velocity_count: 10, payout_velocity_seconds: 3600,
  beneficiary_velocity_amount: '1000000000', beneficiary_velocity_count: 1000,
  statement_alert_seconds: 172_800, statement_stop_seconds: 345_600,
};
const OVER = { high_value: false, new_beneficiary: false, over_velocity: true, over_beneficiary_velocity: false };

const world = () => merchantWorld({
  payoutReview: { from: START.payout_review_from, newBeneficiaryFrom: START.new_beneficiary_review_from },
  payoutVelocity: { amount: START.payout_velocity_amount, count: START.payout_velocity_count,
                    seconds: START.payout_velocity_seconds },
  beneficiaryVelocity: { amount: START.beneficiary_velocity_amount, count: START.beneficiary_velocity_count },
});
const args = (l: Limits) => [l.payout_review_from, l.new_beneficiary_review_from, l.payout_velocity_amount,
                             l.payout_velocity_count, l.payout_velocity_seconds, l.beneficiary_velocity_amount,
                             l.beneficiary_velocity_count, l.statement_alert_seconds, l.statement_stop_seconds];
const propose = (w: MerchantWorld, l: Limits, ttlSeconds = 600) =>
  w.ops.call<Proposal>('propose_payout_limits', [w.book, ...args(l), REASON, `risk-review-${uid()}`, ttlSeconds]);
const approve = (k: Kernel, p: Proposal) => k.call<Changed>('approve_payout_limits', [p.proposal_id, p.payload_digest]);
const lower = (w: MerchantWorld, l: Limits, reason = 'chargebacks rose; operations lowers the caps') =>
  w.ops.call<Changed>('lower_payout_limits', [w.book, ...args(l), reason]);
/** The book's limits and their version, as the superuser reads them. */
const limitsOf = (w: MerchantWorld) => row<{ limits: Limits; version: number }>(
  'SELECT vr.payout_limits(b) AS limits, b.payout_limits_version AS version FROM vr.book b WHERE book_id = $1', [w.book]);
/** The person behind the world's operations login. */
const opsPerson = (w: MerchantWorld) =>
  scalar<string>('SELECT person_id::text FROM vr.login_binding WHERE login_name = $1', [w.ops.login]);

describe('payout limit changes', () => {
  test('a raise needs two people: operations proposes the exact new limits, a different person in finance approves '
     + 'them, and a stolen payout key can do neither', async () => {
    const w = await world();
    const f = await financeFor(w.tenant);
    await prefund(w, '200000');
    const raised: Limits = { ...START, payout_velocity_amount: '50000', payout_velocity_count: 20 };
    const PROPOSE = 'SELECT vr_api.propose_payout_limits($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)';

    // The merchant's API login, a stolen key among them, can neither propose nor lower; finance cannot propose.
    for (const k of [w.api, f.makerA]) {
      await rejectsWith(k.pool.query(PROPOSE, [w.book, ...args(raised), REASON, 'risk-review-1', 600]), '42501');
    }
    await rejectsWith(w.api.pool.query('SELECT vr_api.lower_payout_limits($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [w.book, ...args({ ...START, payout_velocity_count: 1 }), REASON]), '42501');

    // Operations proposes; the proposal names the limits before and after and what the change raises.
    await rejectsWith(propose(w, raised, 0), 'VR422', /lifetime/);
    await rejectsWith(w.ops.call('propose_payout_limits', [w.book, ...args(raised), 'no', 'risk-review-1', 600]),
      'VR422', /reason/);
    await rejectsWith(propose(w, START), 'VR412', /already these/);
    await rejectsWith(merchantWorld().then((o) => o.ops.call('propose_payout_limits',
      [w.book, ...args(raised), REASON, 'risk-review-1', 600])), 'VR403', /not a servicing book in the caller's scope/);
    const p = await propose(w, raised);
    assert.deepEqual([p.limits_version, p.limits_before, p.limits_after, p.raised],
      [0, START, raised, ['payout_velocity_amount', 'payout_velocity_count']]);
    assert.match(p.payload_digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(await outboxTypes(w.tenant, p.proposal_id), ['approval.proposed']);

    // Until a checker approves it, the book keeps its caps.
    const ben = await beneficiary(w);
    for (let i = 0; i < 5; i++) assert.equal((await payout(w, { amount: '2000', beneficiary: ben })).review, null);
    assert.deepEqual((await payout(w, { amount: '2000', beneficiary: ben })).review, OVER);

    // The stolen key cannot approve, nor can operations, nor the proposer's own person through a finance login.
    for (const k of [w.api, w.ops]) {
      await rejectsWith(k.pool.query('SELECT vr_api.approve_payout_limits($1, $2)', [p.proposal_id, p.payload_digest]),
        '42501');
    }
    const sameAsMaker = await bound('finance', w.tenant, await opsPerson(w));
    await rejectsWith(approve(sameAsMaker, p), 'VR428', /different people/);
    await rejectsWith(f.checkerB.call('approve_payout_limits', [p.proposal_id, '0'.repeat(64)]), 'VR409', /digest/);
    // Another tenant's finance does not see the proposal.
    const theirs = await financeFor((await merchantWorld()).tenant);
    await rejectsWith(approve(theirs.checkerB, p), 'VR403', /not in the caller's scope/);
    assert.deepEqual(await limitsOf(w), { limits: START, version: 0 });

    // A different person in finance approves the exact digest: the caps rise, once.
    const changed = await approve(f.checkerB, p);
    assert.deepEqual([changed.book_id, changed.limits_version, changed.limits, changed.raised],
      [w.book, 1, raised, ['payout_velocity_amount', 'payout_velocity_count']]);
    assert.deepEqual(await limitsOf(w), { limits: raised, version: 1 });
    await rejectsWith(approve(f.checkerB, p), 'VR409', /already consumed/);
    assert.equal((await payout(w, { amount: '2000', beneficiary: ben })).review, null);

    // The record names the change, its proposal, its maker and its checker, and the consumed approval points to it.
    assert.deepEqual(await row(
      `SELECT limits_version, limits_before, limits_after, raised, reason, proposal_id::text AS proposal,
              maker_person_id::text AS maker, actor_login::text AS login, actor_person_id::text AS actor
         FROM vr.payout_limit_change WHERE change_id = $1`, [changed.change_id]), {
      limits_version: 1, limits_before: START, limits_after: raised, raised: ['payout_velocity_amount', 'payout_velocity_count'],
      reason: REASON, proposal: p.proposal_id, maker: await opsPerson(w), login: f.checkerB.login, actor: f.personB,
    });
    assert.equal(await scalar('SELECT result_limit_change_id::text FROM vr.approval_consumption WHERE proposal_id = $1',
      [p.proposal_id]), changed.change_id);
    assert.deepEqual((await admin.query(
      `SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'book.payout_limits_changed'`, [w.tenant]))
      .rows.map((r) => r.payload), [{
      book_id: w.book, change_id: changed.change_id, limits_version: 1, limits_before: START, limits_after: raised,
      raised: ['payout_velocity_amount', 'payout_velocity_count'], proposal_id: p.proposal_id,
    }]);
    // The merchant reads its book's changes without the logins and persons in them.
    assert.deepEqual((await w.api.pool.query(
      'SELECT limits_version, limits_after, raised, proposal_id::text AS proposal FROM vr.payout_limit_change')).rows,
      [{ limits_version: 1, limits_after: raised, raised: ['payout_velocity_amount', 'payout_velocity_count'],
         proposal: p.proposal_id }]);
    await rejectsWith(w.api.pool.query('SELECT actor_login FROM vr.payout_limit_change'), '42501');
  });

  test('what raises a limit: a higher threshold or cap, or a shorter window; one operations person lowers the limits '
     + 'at once, also while the tenant is paused, and a raise waits for an active tenant and an open perimeter', async () => {
    const w = await world();
    const f = await financeFor(w.tenant);
    await prefund(w, '200000');
    const ben = await beneficiary(w);

    // Each of these raises one limit: one person cannot make it, and a proposal names it.
    const raises: [Partial<Limits>, string][] = [
      [{ payout_review_from: '1000001' }, 'payout_review_from'],
      [{ new_beneficiary_review_from: '500001' }, 'new_beneficiary_review_from'],
      [{ payout_velocity_amount: '10001' }, 'payout_velocity_amount'],
      [{ payout_velocity_count: 11 }, 'payout_velocity_count'],
      [{ payout_velocity_seconds: 3599 }, 'payout_velocity_seconds'],
      [{ beneficiary_velocity_amount: '1000000001' }, 'beneficiary_velocity_amount'],
      [{ beneficiary_velocity_count: 1001 }, 'beneficiary_velocity_count'],
      [{ statement_alert_seconds: 172_801 }, 'statement_alert_seconds'],
      [{ statement_stop_seconds: 345_601 }, 'statement_stop_seconds'],
    ];
    for (const [change, name] of raises) {
      await rejectsWith(lower(w, { ...START, ...change }), 'VR412',
        new RegExp(`this change raises ${name}; a raise needs a second person`));
      assert.deepEqual((await propose(w, { ...START, ...change })).raised, [name]);
    }
    // A change that raises one limit and lowers another raises.
    await rejectsWith(lower(w, { ...START, payout_velocity_amount: '20000', payout_velocity_count: 5 }), 'VR412',
      /raises payout_velocity_amount; a raise/);
    await rejectsWith(lower(w, START), 'VR412', /already these/);
    for (const [change, message] of [
      [{ payout_review_from: '0' }, /review thresholds must be positive amounts/],
      [{ new_beneficiary_review_from: '1000001' }, /new beneficiary cannot need a checker only from a higher amount/],
      [{ payout_velocity_amount: '01' }, /payout velocity caps must be/],
      [{ payout_velocity_count: -1 }, /payout velocity caps must be/],
      [{ payout_velocity_seconds: 0 }, /window of the payout velocity caps must be 1 second to 30 days/],
      [{ beneficiary_velocity_amount: '1.5' }, /payout caps per beneficiary must be/],
      [{ beneficiary_velocity_count: -1 }, /payout caps per beneficiary must be/],
      [{ statement_alert_seconds: 0 }, /payments stop without a statement after at most 366 days/],
      [{ statement_stop_seconds: 172_799 }, /no later than the stop/],
      [{ statement_stop_seconds: 366 * 86_400 + 1 }, /at most 366 days/],
      [{ statement_stop_seconds: null as unknown as number }, /at most 366 days/],
    ] as [Partial<Limits>, RegExp][]) {
      await rejectsWith(lower(w, { ...START, ...change }), 'VR422', message);
    }
    await rejectsWith(lower(w, { ...START, payout_velocity_count: 1 }, 'no'), 'VR422', /reason/);
    assert.deepEqual(await limitsOf(w), { limits: START, version: 0 });

    // One person lowers every limit at once; a longer window lowers too. A payout accepted before keeps its
    // lack of a review, and it counts against the new caps.
    const early = await payout(w, { amount: '4000', beneficiary: ben });
    assert.equal(early.review, null);
    const lowered: Limits = {
      payout_review_from: '900000', new_beneficiary_review_from: '400000',
      payout_velocity_amount: '6000', payout_velocity_count: 3, payout_velocity_seconds: 7200,
      beneficiary_velocity_amount: '900000000', beneficiary_velocity_count: 900,
      statement_alert_seconds: 100_000, statement_stop_seconds: 200_000,
    };
    const l1 = await lower(w, lowered);
    assert.deepEqual([l1.limits_version, l1.limits, l1.raised], [1, lowered, []]);
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.payout_review WHERE order_id = $1', [early.order_id]), 0);
    assert.equal((await payout(w, { amount: '2000', beneficiary: ben })).review, null);
    assert.deepEqual((await payout(w, { amount: '1', beneficiary: ben })).review, OVER);
    assert.deepEqual(await row(
      `SELECT proposal_id, maker_person_id, actor_person_id::text AS actor, raised FROM vr.payout_limit_change
        WHERE change_id = $1`, [l1.change_id]), { proposal_id: null, maker_person_id: null, actor: await opsPerson(w), raised: [] });

    // A raise needs the tenant active, when it is proposed and again when it is approved; a lowering does not.
    const raised: Limits = { ...lowered, payout_velocity_amount: '30000' };
    const before = await propose(w, raised);
    await w.ops.call('pause_tenant', ['a payout key leaked']);
    await rejectsWith(approve(f.checkerB, before), 'VR423', /tenant execution is paused/);
    await rejectsWith(propose(w, raised), 'VR423', /tenant execution is paused/);
    const l2 = await lower(w, { ...lowered, payout_velocity_count: 2 });
    assert.equal(l2.limits_version, 2);
    await resume(w, f);
    // The lowering moved the limits, so the earlier proposal no longer applies; a new one does.
    await rejectsWith(approve(f.checkerB, before), 'VR412', /changed after the proposal; propose again/);
    const after = await approve(f.checkerB, await propose(w, { ...raised, payout_velocity_count: 2 }));
    assert.deepEqual([after.limits_version, after.raised], [3, ['payout_velocity_amount']]);

    // A frozen perimeter takes no raise, but one person still lowers its limits.
    const fz = await world();
    await prefund(fz, '5000');
    assert.equal((await executed(fz, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    await rejectsWith(propose(fz, { ...START, payout_velocity_amount: '20000' }), 'VR423', /funding perimeter is frozen/);
    assert.equal((await lower(fz, { ...START, payout_velocity_amount: '0' })).limits_version, 1);
  });

  test('a change invalidates every proposal made before it; an approval is single-use and expires', async () => {
    const w = await world();
    const f = await financeFor(w.tenant);
    const a = await propose(w, { ...START, payout_velocity_amount: '20000' });
    const b = await propose(w, { ...START, payout_velocity_count: 20 });
    await approve(f.checkerB, a);
    // "Changing any sensitive target invalidates approval": b was made for the limits a changed.
    await rejectsWith(approve(f.checkerB, b), 'VR412', /changed after the proposal; propose again/);
    assert.deepEqual(await limitsOf(w), { limits: { ...START, payout_velocity_amount: '20000' }, version: 1 });

    // Two people may also agree on a lowering.
    const down = await approve(f.checkerB, await propose(w, { ...START, payout_velocity_amount: '15000' }));
    assert.deepEqual([down.limits_version, down.raised], [2, []]);

    const short = await propose(w, { ...START, payout_velocity_amount: '25000' }, 1);
    await sleep(1100);
    await rejectsWith(approve(f.checkerB, short), 'VR410', /expired/);

    // An approval of another action is not a change of limits.
    const destination = await proposeDestination(f.makerA, w.book);
    await rejectsWith(f.checkerB.call('approve_payout_limits', [destination.proposal_id, destination.payload_digest]),
      'VR412', /proposal is a SETTLEMENT_DESTINATION, not a change of payout limits/);
    assert.deepEqual(await limitsOf(w), { limits: { ...START, payout_velocity_amount: '15000' }, version: 2 });
  });

  test('the book\'s limits change only as its next recorded change, and the record refuses a raise without an '
     + 'approval or one applied by its maker, whoever writes it', async () => {
    const w = await world();
    const f = await financeFor(w.tenant);
    const UPDATE = 'UPDATE vr.book SET %s WHERE book_id = $1';
    const bare = (set: string) => admin.query(UPDATE.replace('%s', set), [w.book]).then((r) => ({ updated: r.rowCount, set }));

    // A bare update refuses even the superuser: a limit, the version, or both together.
    for (const set of ['payout_review_from = payout_review_from + 1', 'new_beneficiary_review_from = 1',
                       'payout_velocity_amount = 99999', 'payout_velocity_count = 99', 'payout_velocity_seconds = 60',
                       'beneficiary_velocity_amount = 99999', 'beneficiary_velocity_count = 99',
                       'statement_alert_seconds = 1', 'statement_stop_seconds = 31622400', 'payout_limits_version = 1',
                       'payout_velocity_amount = 99999, payout_limits_version = 1']) {
      await rejectsWith(bare(set), 'VR500', /change only as its next recorded change/);
    }
    const l1 = await lower(w, { ...START, payout_velocity_count: 5 });
    // The recorded change does not license another: back to the old limits at the next version.
    await rejectsWith(bare('payout_velocity_count = 10, payout_limits_version = 2'), 'VR500',
      /change only as its next recorded change/);

    // The record of changes, whoever writes it.
    const p = await propose(w, { ...START, payout_velocity_count: 50 });
    const maker = await opsPerson(w);
    const insert = (o: { before?: Limits; after: Limits; proposal: string | null; maker: string | null; actor: string }) =>
      admin.query(`INSERT INTO vr.payout_limit_change (tenant_id, book_id, limits_version, limits_before, limits_after,
                                                       reason, proposal_id, maker_person_id, actor_login, actor_person_id)
                   VALUES ($1, $2, 2, $3, $4, 'forged', $5, $6, 'forger', $7)`,
        [w.tenant, w.book, o.before ?? l1.limits, o.after, o.proposal, o.maker, o.actor]);
    const up = { ...l1.limits, payout_velocity_count: 50 };
    await rejectsWith(insert({ after: up, proposal: null, maker: null, actor: maker }), '23514',
      /payout_limit_change_raise_approved/);
    await rejectsWith(insert({ after: up, proposal: p.proposal_id, maker, actor: maker }), '23514',
      /payout_limit_change_independent/);
    await rejectsWith(insert({ after: up, proposal: p.proposal_id, maker: null, actor: f.personB }), '23514',
      /payout_limit_change_proposal/);
    await rejectsWith(insert({ after: l1.limits, proposal: null, maker: null, actor: maker }), '23514',
      /payout_limit_change_changes/);
    await rejectsWith(admin.query(`UPDATE vr.payout_limit_change SET reason = 'rewritten' WHERE change_id = $1`,
      [l1.change_id]), 'VR500', /append-only/);
    await rejectsWith(admin.query('DELETE FROM vr.payout_limit_change WHERE change_id = $1', [l1.change_id]), 'VR500',
      /append-only/);

    // The book's limits are those of its latest recorded change.
    await approve(f.checkerB, await propose(w, { ...l1.limits, payout_velocity_amount: '12000' }));
    assert.deepEqual(await row(
      `SELECT x.limits_after = vr.payout_limits(b) AS same, x.limits_version = b.payout_limits_version AS version
         FROM vr.book b JOIN LATERAL (SELECT * FROM vr.payout_limit_change c WHERE c.book_id = b.book_id
                                        ORDER BY c.limits_version DESC LIMIT 1) x ON true
        WHERE b.book_id = $1`, [w.book]), { same: true, version: true });
  });

  test('a change and the payouts of the book wait for each other: a payout sees the limits from before the change '
     + 'or from after it', async () => {
    const w = await world();
    await prefund(w, '100000');
    const ben = await beneficiary(w);

    // A lowering is still open when a payout arrives. The payout waits for the book, then reads the new caps.
    const held = await w.ops.pool.connect();
    try {
      await held.query('BEGIN');
      await held.query('SELECT vr_api.lower_payout_limits($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
        [w.book, ...args({ ...START, payout_velocity_count: 0 }), 'a payout key leaked']);
      const next = payout(w, { amount: '100', beneficiary: ben });
      await waitsForLock(w.api);
      await held.query('COMMIT');
      assert.deepEqual((await next).review, OVER);
    } finally {
      await held.query('ROLLBACK').catch(() => undefined);
      held.release();
    }
    assert.deepEqual(await limitsOf(w), { limits: { ...START, payout_velocity_count: 0 }, version: 1 });
  });
});
