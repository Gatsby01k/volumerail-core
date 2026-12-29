// The adapter alone, against answers written by hand: what it sends, what it takes for an answer, and what it refuses to
// read. How it does against a processor with books of its own is in tests/postgres/processor.test.ts.

import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { FakeProcessorV1, toMajor, toMinor } from '../../adapters/fake-processor/v1.ts';
import type { HttpAnswer, HttpRequest, Instruction, Observation, PlayerRequest } from '../../modules/execution/adapter.ts';
import { signatureHeader, type SigningKey } from '../../modules/notifications/signature.ts';

const KEY: SigningKey = ['k-1', randomBytes(32)];
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const PLAYER = '233244000001';

/** An adapter whose requests are answered by `answer`, and the requests it made. */
function adapter(answer: (r: HttpRequest) => HttpAnswer = () => assert.fail('nothing is sent')) {
  const requests: HttpRequest[] = [];
  const a = new FakeProcessorV1({ request: async (r) => { requests.push(r); return answer(r); } },
    { account: 'wallet-1', asset: 'FIAT:GHS', keys: new Map([KEY]), players: new Map([[sha(PLAYER), PLAYER]]) });
  return { a, requests };
}
const says = (status: number, body: unknown): HttpAnswer => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body) });
/** What is neither the processor's word about this one, nor that it does not know it: an address that does not exist, an error, something on the
 *  way, and an answer about another one. */
const UNCLEAR = (about: object, name: string, end: string): HttpAnswer[] => [
  says(404, { error: 'NOT_FOUND' }), says(404, ''), says(404, { ...about, status: end }), says(404, { [name]: 'another', status: 'NOT_FOUND' }),
  says(500, ''), says(500, { ...about, status: 'NOT_FOUND' }), says(503, { ...about, status: end }), says(200, { ...about, [name]: 'another', status: end }),
  says(200, '[]'), says(200, '<html></html>')];

const payment = (o: Partial<Instruction> = {}): Instruction => ({
  instruction_id: randomUUID(), provider_execution_id: `vr-${randomUUID()}`, perimeter_id: randomUUID(),
  integration: 'fake-processor/v1/test-pack', direction: 'PAYOUT', amount: '123456', fee_cap: '50', asset_id: 'FIAT:GHS',
  beneficiary_digest: 'b'.repeat(64), method: 'MOMO', authorization_epoch: 1, original_movement_ref: null, ...o,
});
const request = (o: Partial<PlayerRequest> = {}): PlayerRequest => ({
  intent_id: randomUUID(), provider_execution_id: randomUUID(), perimeter_id: randomUUID(), integration: 'fake-processor/v1/test-pack',
  direction: 'COLLECTION', amount: '123456', asset_id: 'FIAT:GHS', method: 'MOMO', payer_ref: sha(PLAYER), open_until: '2026-12-29T12:00:00.000Z',
  authorization_epoch: 1, ...o,
});

describe('the adapter of the fake processor', () => {
  test('amounts are exact both ways, up to 38 digits, and nothing that is written otherwise is read', () => {
    const largest = '9'.repeat(38);
    for (const [minor, major] of [['0', '0.00'], ['5', '0.05'], ['100', '1.00'], ['123456', '1234.56'],
                                  ['9007199254740993', '90071992547409.93'], [largest, `${'9'.repeat(36)}.99`]] as const) {
      assert.deepEqual([toMajor(minor), toMinor(major)], [major, minor]);
    }
    for (let i = 0; i < 500; i++) {
      const minor = (BigInt(`0x${randomBytes(15).toString('hex')}`) >> BigInt(i % 100)).toString();
      assert.equal(toMinor(toMajor(minor)), minor);
    }
    for (const x of ['1', '1.0', '1.000', '01.00', '-1.00', '+1.00', ' 1.00', '1.00 ', '1,00', '1,000.00', '1e2', '٣.00', '', `1${largest}.00`,
                     1, 1.5, 100n, null, undefined, ['1.00']]) {
      assert.throws(() => toMinor(x), /not in whole currency with two decimals/, String(x));
    }
    for (const x of ['-1', '01', '1.5', '', ' 1', `1${largest}`]) assert.throws(() => toMajor(x), /canonical string of minor units/, x);
  });

  test('a request says what the kernel handed out, and only the processor\'s word about this payment acknowledges it', async () => {
    const p = payment();
    const refund = payment({ direction: 'REFUND', method: 'ORIGINAL_SOURCE', original_movement_ref: 'm-7' });
    const sent = async (i: Instruction, answer: HttpAnswer) => {
      const { a, requests } = adapter(() => answer);
      return { arrival: await a.submit(i), requests };
    };
    const { requests } = await sent(p, says(202, { payoutId: p.provider_execution_id, status: 'ACCEPTED' }));
    assert.deepEqual(requests.map((r) => [r.method, r.path, JSON.parse(r.body!)]), [['POST', '/v1/payouts', {
      payoutId: p.provider_execution_id, kind: 'PAYOUT', amount: '1234.56', currency: 'GHS', maxFee: '0.50',
      recipient: p.beneficiary_digest, method: 'MOMO',
    }]]);
    const back = await sent(refund, says(202, { payoutId: refund.provider_execution_id, status: 'ACCEPTED' }));
    assert.equal((JSON.parse(back.requests[0]!.body!) as { refundOf: string }).refundOf, 'm-7');

    const mine = p.provider_execution_id;
    for (const [status, body, arrival] of [
      [202, { payoutId: mine, status: 'ACCEPTED' }, 'ACKNOWLEDGED'],
      [200, { payoutId: mine, status: 'DUPLICATE_IGNORED' }, 'ACKNOWLEDGED'],
      // It does not take this one, and says so itself. Nothing else means that: the request may arrive after an error.
      [200, { payoutId: mine, status: 'REJECTED' }, 'NOT_TAKEN'],
      [200, { payoutId: randomUUID(), status: 'REJECTED' }, 'UNKNOWN'],
      [200, { status: 'REJECTED' }, 'UNKNOWN'],
      [400, { payoutId: mine, status: 'REJECTED' }, 'UNKNOWN'],
      [503, { payoutId: mine, status: 'REJECTED' }, 'UNKNOWN'],
      [202, { payoutId: `vr-${randomUUID()}`, status: 'ACCEPTED' }, 'UNKNOWN'],
      [202, { status: 'ACCEPTED' }, 'UNKNOWN'],
      [202, { payoutId: mine, status: 'QUEUED' }, 'UNKNOWN'],
      [202, { payoutId: mine }, 'UNKNOWN'],
      [202, '<html>accepted</html>', 'UNKNOWN'],
      [202, [mine], 'UNKNOWN'],
      [409, { payoutId: mine, status: 'ID_REUSED' }, 'UNKNOWN'],
      [400, { payoutId: mine, status: 'ACCEPTED' }, 'UNKNOWN'],
      [500, { payoutId: mine, status: 'ACCEPTED' }, 'UNKNOWN'],
    ] as const) {
      assert.equal((await sent(p, says(status, body))).arrival, arrival, `${status} ${JSON.stringify(body)}`);
    }
  });

  test('a payment that was written for another integration or in another currency does not leave', async () => {
    const { a, requests } = adapter();
    await assert.rejects(a.submit(payment({ integration: 'fake-processor/v2/test-pack' })), /written for another integration/);
    const { integration: _, ...before } = payment();
    await assert.rejects(a.submit(before), /written for another integration/);
    await assert.rejects(a.submit(payment({ asset_id: 'FIAT:KES' })), /in another currency/);
    await assert.rejects(a.askPlayer(request({ integration: 'fake-processor/v2/test-pack' })), /written for another integration/);
    await assert.rejects(a.askPlayer(request({ asset_id: 'FIAT:KES' })), /in another currency/);
    await assert.rejects(a.askPlayer(request({ payer_ref: sha('somebody else') })), /nobody has told this adapter who the player is/);
    assert.deepEqual(requests, []);
  });

  test('it says beforehand what cannot leave, in the words of the error that a send would end with, and sends nothing', async () => {
    const { a, requests } = adapter();
    for (const x of [payment(), payment({ direction: 'REFUND', original_movement_ref: 'm-7' }), request()]) assert.equal(await a.obstacle(x), null);
    for (const x of [payment({ integration: 'fake-processor/v2/test-pack' }), payment({ asset_id: 'FIAT:KES' })]) {
      const why = await a.obstacle(x);
      assert.ok(why);
      await assert.rejects(a.submit(x), { message: why });
    }
    for (const x of [request({ integration: 'fake-processor/v2/test-pack' }), request({ asset_id: 'FIAT:KES' }), request({ payer_ref: sha('nobody') })]) {
      const why = await a.obstacle(x);
      assert.ok(why && !why.includes(x.payer_ref));
      await assert.rejects(a.askPlayer(x), { message: why });
    }
    // What the kernel never writes, and a store of numbers that does not answer, are no reasons: nobody knows whether it can leave.
    await assert.rejects(a.obstacle(payment({ amount: '1.5' })), /canonical string of minor units/);
    const alone = new FakeProcessorV1({ request: async () => assert.fail('nothing is sent') }, { account: 'wallet-1', asset: 'FIAT:GHS', keys: new Map(),
      players: { get: async () => { throw new Error('the numbers do not answer'); } } });
    await assert.rejects(alone.obstacle(request()), /the numbers do not answer/);
    assert.equal(await alone.obstacle(payment()), null);
    assert.deepEqual(requests, []);
  });

  test('a request to a player names the player and until when, and only the processor\'s word about this request acknowledges it', async () => {
    const r = request();
    const mine = r.provider_execution_id;
    const sent = async (answer: HttpAnswer) => {
      const { a, requests } = adapter(() => answer);
      return { arrival: await a.askPlayer(r), requests };
    };
    const { requests } = await sent(says(202, { requestId: mine, status: 'ACCEPTED' }));
    assert.deepEqual(requests.map((x) => [x.method, x.path, JSON.parse(x.body!)]), [['POST', '/v1/requests', {
      requestId: mine, amount: '1234.56', currency: 'GHS', payer: PLAYER, method: 'MOMO', until: r.open_until }]]);
    for (const [status, body, arrival] of [
      [202, { requestId: mine, status: 'ACCEPTED' }, 'ACKNOWLEDGED'],
      [200, { requestId: mine, status: 'DUPLICATE_IGNORED' }, 'ACKNOWLEDGED'],
      [200, { requestId: mine, status: 'REJECTED' }, 'NOT_TAKEN'],
      [400, { requestId: mine, status: 'REJECTED' }, 'UNKNOWN'],
      [202, { requestId: randomUUID(), status: 'ACCEPTED' }, 'UNKNOWN'],
      [202, { payoutId: mine, status: 'ACCEPTED' }, 'UNKNOWN'],
      [202, { requestId: mine, status: 'DECLINED' }, 'UNKNOWN'],
      [409, { requestId: mine, status: 'ID_REUSED' }, 'UNKNOWN'],
      [500, { requestId: mine, status: 'ACCEPTED' }, 'UNKNOWN'],
    ] as const) {
      assert.equal((await sent(says(status, body))).arrival, arrival, `${status} ${JSON.stringify(body)}`);
    }
  });

  test('COMPLETED and FAILED are the only ends of a payment; every other word, and an answer about another one, says nothing', async () => {
    const mine = `vr-${randomUUID()}`;
    const about = { payoutId: mine, account: 'wallet-1', currency: 'GHS', amount: '10.00', movementId: 'm-1' };
    const asked = async (answer: HttpAnswer) => {
      const r = await adapter(() => answer).a.query(mine);
      return r.found ? [true, ...r.observations.map((o) => [o.assertion, o.amount, o.movement_ref, o.provider_execution_id])] : [false, r.raw_hash];
    };
    for (const status of ['ACCEPTED', 'SENT', 'CANCELLED', 'REVERSED', 'completed', 'FAILED ', '', null, undefined]) {
      assert.deepEqual(await asked(says(200, { ...about, status })), [true], String(status));
    }
    assert.deepEqual(await asked(says(200, { ...about, status: 'COMPLETED', fee: '0.30', feeMovementId: 'm-2' })),
      [true, ['EXECUTED', '1000', 'm-1', mine], ['FEE', '30', 'm-2', mine]]);
    assert.deepEqual(await asked(says(200, { ...about, status: 'FAILED', fee: '0.00' })),
      [true, ['NO_EXECUTION', null, null, mine], ['FEE', '0', null, mine]]);
    const unknown = says(404, { payoutId: mine, status: 'NOT_FOUND' });
    assert.deepEqual(await asked(unknown), [false, sha(unknown.body)]);
    for (const answer of UNCLEAR(about, 'payoutId', 'FAILED')) {
      await assert.rejects(asked(answer), /said nothing about what it was asked/, JSON.stringify(answer));
    }
    // What says that it ended and lacks what belongs to it is not half believed.
    await assert.rejects(asked(says(200, { ...about, status: 'COMPLETED', movementId: undefined })), /left out a field/);
    await assert.rejects(asked(says(200, { ...about, status: 'COMPLETED', amount: '10' })), /two decimals/);
    await assert.rejects(asked(says(200, { ...about, status: 'COMPLETED', currency: 'KES' })), /in another currency/);
  });

  test('PAID, DECLINED and EXPIRED are the only ends of a request to a player: the first is a credit that names it, the others say that none comes',
    async () => {
      const mine = randomUUID();
      const about = { requestId: mine, account: 'wallet-1', currency: 'GHS', amount: '10.00', payer: PLAYER };
      const facts = (o: Observation) => [o.assertion, o.amount, o.movement_ref, o.provider_execution_id, o.payer_ref];
      const asked = async (answer: HttpAnswer) => {
        const r = await adapter(() => answer).a.queryRequest(mine);
        return r.found ? [true, ...r.observations.map(facts)] : [false, r.raw_hash];
      };
      for (const status of ['WAITING', 'paid', 'DECLINED ', 'CANCELLED', '', null, undefined]) {
        assert.deepEqual(await asked(says(200, { ...about, status })), [true], String(status));
      }
      assert.deepEqual(await asked(says(200, { ...about, status: 'PAID', movementId: 'm-1' })), [true, ['COLLECTION_CREDIT', '1000', 'm-1', mine, sha(PLAYER)]]);
      for (const status of ['DECLINED', 'EXPIRED']) {
        assert.deepEqual(await asked(says(200, { ...about, status })), [true, ['NO_EXECUTION', null, null, mine, null]], status);
      }
      const unknown = says(404, { requestId: mine, status: 'NOT_FOUND' });
      assert.deepEqual(await asked(unknown), [false, sha(unknown.body)]);
      for (const answer of UNCLEAR(about, 'requestId', 'DECLINED')) {
        await assert.rejects(asked(answer), /said nothing about what it was asked/, JSON.stringify(answer));
      }
      await assert.rejects(asked(says(200, { ...about, status: 'PAID' })), /left out a field/);
      await assert.rejects(asked(says(200, { ...about, status: 'DECLINED', currency: 'KES' })), /in another currency/);

      // A callback about the credit names the request, too. A payment that nobody asked for through the kernel may name something else, and the
      // money counts all the same: a name that the kernel did not give is left out.
      const { a } = adapter();
      const heard = (event: object) => {
        const body = JSON.stringify({ ...about, eventId: 'ev-1', movementId: 'm-1', ...event });
        return a.received({ 'x-signature': signatureHeader(body, Math.floor(Date.now() / 1000), [KEY]) }, body).map(facts);
      };
      assert.deepEqual(heard({ type: 'collection' }), [['COLLECTION_CREDIT', '1000', 'm-1', mine, sha(PLAYER)]]);
      for (const requestId of [undefined, 'order-77', `vr-${mine}`]) {
        assert.deepEqual(heard({ type: 'collection', requestId }), [['COLLECTION_CREDIT', '1000', 'm-1', null, sha(PLAYER)]], String(requestId));
        assert.deepEqual(heard({ type: 'request', status: 'DECLINED', requestId }), [], String(requestId));
      }
    });

  test('RELEASED is the only word that says that the money of a payer can be used, and it brings the fee along', async () => {
    const about = { movementId: 'm-1', account: 'wallet-1', currency: 'GHS', amount: '10.00', fee: '0.30', feeMovementId: 'm-2' };
    const asked = async (answer: HttpAnswer) => {
      const r = await adapter(() => answer).a.queryCollection('m-1');
      return r.found ? [true, ...r.observations.map((o) => [o.source, o.assertion, o.amount, o.movement_ref, o.related_movement_ref])]
        : [false, r.raw_hash];
    };
    for (const status of ['PENDING', 'CREDITED', 'released', 'RELEASED ', '', null, undefined]) {
      assert.deepEqual(await asked(says(200, { ...about, status })), [true], String(status));
    }
    assert.deepEqual(await asked(says(200, { ...about, status: 'RELEASED' })),
      [true, ['STATUS_QUERY', 'COLLECTION_FEE', '30', 'm-2', 'm-1'], ['STATUS_QUERY', 'COLLECTION_RELEASE', '1000', null, 'm-1']]);
    const unknown = says(404, { movementId: 'm-1', status: 'NOT_FOUND' });
    assert.deepEqual(await asked(unknown), [false, sha(unknown.body)]);
    for (const answer of UNCLEAR(about, 'movementId', 'RELEASED')) {
      await assert.rejects(asked(answer), /said nothing about what it was asked/, JSON.stringify(answer));
    }
    await assert.rejects(asked(says(200, { ...about, status: 'RELEASED', feeMovementId: undefined })), /left out a field/);
    await assert.rejects(asked(says(200, { ...about, status: 'RELEASED', currency: 'KES' })), /in another currency/);
  });

  test('a callback says what it says only with a signature; an event that nobody knows says nothing', () => {
    const { a } = adapter();
    const about = { account: 'wallet-1', currency: 'GHS' };
    const heard = (event: unknown, headers?: Record<string, string>) => {
      const body = typeof event === 'string' ? event : JSON.stringify(event);
      return a.received(headers ?? { 'x-signature': signatureHeader(body, Math.floor(Date.now() / 1000), [KEY]) }, body)
        .map((o) => [o.message_id.split(':')[0], o.authenticity, o.assertion, o.amount]);
    };
    const deposit = { ...about, eventId: 'ev-1', type: 'deposit', movementId: 'm-1', amount: '1.00' };
    assert.deepEqual(heard(deposit), [['event', 'VERIFIED', 'PREFUND_RECEIPT', '100']]);
    assert.deepEqual(heard(deposit, {}), [['unproved', 'UNVERIFIED', 'PREFUND_RECEIPT', '100']]);
    assert.deepEqual(heard({ ...deposit, type: 'deposit.announced' }), []);
    for (const x of ['', 'null', '[]', '"deposit"', '{"type":']) assert.deepEqual([heard(x), heard(x, {})], [[], []], x);
    // A signed message that lacks something stops whoever reads it. A forged one is not worth it.
    const { movementId: _, ...lacks } = deposit;
    assert.throws(() => heard(lacks), /left out a field/);
    assert.deepEqual(heard(lacks, {}), []);
  });

  test('a settlement that came back is evidence; one that left is only a line of the statement', async () => {
    const about = { account: 'wallet-1', currency: 'GHS' };
    const event = JSON.stringify({ ...about, eventId: 'ev-1', type: 'settlement.returned', movementId: 'm-2', relatedId: 's-1', amount: '15.00' });
    const time = '2026-12-01T10:00:00Z';
    const { a } = adapter(() => says(200, {
      ...about, format: 'v1', exportId: 'ex-1', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z', opening: '40.00', closing: '15.00',
      rowCount: 2, pageCount: 1, page: 1, rows: [{ id: 'm-1', type: 'SETTLEMENT', amount: '40.00', time, relatedId: 's-1' },
                                                 { id: 'm-2', type: 'SETTLEMENT_RETURN', amount: '15.00', time, relatedId: 's-1' }] }));
    const facts = (o: Observation) => [o.source, o.assertion, o.amount, o.movement_ref, o.related_movement_ref, o.provider_execution_id];
    assert.deepEqual(a.received({ 'x-signature': signatureHeader(event, Math.floor(Date.now() / 1000), [KEY]) }, event).map(facts),
      [['CALLBACK', 'SETTLEMENT_REVERSAL', '1500', 'm-2', 's-1', null]]);
    const s = await a.statement('2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z');
    assert.deepEqual(s.lines.map((l) => [l.movement_ref, l.event_type, l.direction, l.amount, l.related_ref]),
      [['m-1', 'SETTLEMENT', 'DEBIT', '4000', 's-1'], ['m-2', 'SETTLEMENT_REVERSAL', 'CREDIT', '1500', 's-1']]);
    assert.deepEqual(s.observations.map(facts), [['STATEMENT', 'SETTLEMENT_REVERSAL', '1500', 'm-2', 's-1', null]]);
  });

  test('money that is set aside for a payment is only a line of the statement; money that comes back says that the payment failed, and '
     + 'nothing moved for the books', async () => {
    const about = { account: 'wallet-1', currency: 'GHS' };
    const time = '2026-12-01T10:00:00Z';
    const { a } = adapter(() => says(200, {
      ...about, format: 'v1', exportId: 'ex-1', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z', opening: '40.00', closing: '40.00',
      rowCount: 2, pageCount: 1, page: 1, rows: [{ id: 'm-1', type: 'RESERVE', amount: '15.00', time, payoutId: 'p-1' },
                                                 { id: 'm-2', type: 'RESERVE_RETURN', amount: '15.00', time, payoutId: 'p-1' }] }));
    const s = await a.statement('2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z');
    assert.deepEqual(s.lines.map((l) => [l.movement_ref, l.event_type, l.direction, l.amount, l.related_ref]),
      [['m-1', 'SET_ASIDE', 'DEBIT', '1500', 'p-1'], ['m-2', 'SET_ASIDE_RETURNED', 'CREDIT', '1500', 'p-1']]);
    assert.deepEqual(s.observations.map((o) => [o.source, o.assertion, o.provider_execution_id, o.amount, o.movement_ref, o.related_movement_ref]),
      [['STATEMENT', 'NO_EXECUTION', 'p-1', null, null, null]]);
  });

  test('a statement comes whole or not at all: every page, of one export, with lines that all have a name', async () => {
    type Page = Record<string, unknown> & { rows?: unknown };
    const head = { format: 'v1', exportId: 'ex-1', account: 'wallet-1', currency: 'GHS', from: '2026-12-01T00:00:00Z',
                   to: '2026-12-02T00:00:00Z', opening: '-5.00', closing: '4.70', rowCount: 2, pageCount: 2 };
    const time = '2026-12-01T10:00:00Z';
    const pages = (): Page[] => [
      { ...head, page: 1, rows: [{ id: 'm-1', type: 'COLLECTION', amount: '10.00', time, payer: 'p-1' }] },
      { ...head, page: 2, rows: [{ id: 'm-2', type: 'COLLECTION_FEE', amount: '0.30', time, relatedId: 'm-1' }] },
    ];
    const read = async (change: (p: Page[]) => void = () => undefined) => {
      const ps = pages();
      change(ps);
      const { a, requests } = adapter((r) => {
        const p = ps[Number(new URL(r.path, 'http://x.invalid').searchParams.get('page')) - 1];
        return p ? says(200, p) : says(404, { error: 'NOT_FOUND' });
      });
      return { s: await a.statement(head.from, head.to), requests };
    };
    const { s, requests } = await read();
    assert.deepEqual([s.export_ref, s.opening_balance, s.closing_balance, s.line_count, s.page_count, s.page_hashes.length],
      ['ex-1', '-500', '470', 2, 2, 2]);
    assert.deepEqual(s.lines, [
      { movement_ref: 'm-1', event_type: 'COLLECTION_CREDIT', direction: 'CREDIT', amount: '1000', occurred_at: time },
      { movement_ref: 'm-2', event_type: 'COLLECTION_FEE', direction: 'DEBIT', amount: '30', occurred_at: time, related_ref: 'm-1' },
    ]);
    assert.deepEqual(s.observations.map((o) => [o.source, o.assertion, o.amount, o.movement_ref, o.related_movement_ref]),
      [['STATEMENT', 'COLLECTION_CREDIT', '1000', 'm-1', null], ['STATEMENT', 'COLLECTION_FEE', '30', 'm-2', 'm-1']]);
    assert.match(requests[1]!.path, /page=2&export=ex-1$/, 'the second page is one of the same export');

    // What the processor counted is passed on, also when it is not what arrived: the kernel then sees that a line is missing.
    assert.deepEqual((({ s: x }) => [x.line_count, x.lines.length])(await read((p) => { p[1]!.rows = []; })), [2, 1]);
    for (const [change, why] of [
      [(p) => { p.pop(); }, /page 2 of the statement did not come/],
      [(p) => { p[1]!.page = 1; }, /page 2 of the statement did not come/],
      [(p) => { p[1]!.exportId = 'ex-2'; }, /do not agree on exportId/],
      [(p) => { p[1]!.closing = '4.80'; }, /do not agree on closing/],
      [(p) => { p[1]!.rowCount = 3; }, /do not agree on rowCount/],
      [(p) => { p[1]!.pageCount = 3; }, /do not agree on pageCount/],
      [(p) => { for (const x of p) x.pageCount = '2 pages'; }, /does not say how many pages/],
      [(p) => { for (const x of p) x.pageCount = 0; }, /does not say how many pages/],
      [(p) => { for (const x of p) x.pageCount = 1e9; }, /does not say how many pages/],
      [(p) => { for (const x of p) x.currency = 'KES'; }, /in another currency/],
      [(p) => { for (const x of p) x.format = 'v2'; }, /page 1 of the statement did not come/],
      [(p) => { delete p[1]!.rows; }, /a page of the statement has no rows/],
      [(p) => { (p[1]!.rows as Page[])[0]!.type = 'ADJUSTMENT'; }, /a line of a kind that this adapter does not know/],
      [(p) => { (p[1]!.rows as Page[])[0]!.type = 'constructor'; }, /a line of a kind that this adapter does not know/],
      [(p) => { delete (p[1]!.rows as Page[])[0]!.id; }, /left out a field/],
      [(p) => { delete (p[1]!.rows as Page[])[0]!.relatedId; }, /left out a field/],
      [(p) => { (p[1]!.rows as Page[])[0]!.amount = '-0.30'; }, /two decimals/],
    ] as [(p: Page[]) => void, RegExp][]) {
      await assert.rejects(read(change), why, String(change));
    }
  });
});
