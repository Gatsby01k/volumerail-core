// How far back a sender shows its notes to the books (0077), and what it says of a payment that it closes (0079). What the kernel answers is
// played here; the real one is asked in tests/postgres/restored-books.test.ts and tests/postgres/never-arrived.test.ts.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CLOSED_KEYS, closeSends, LAST_SENDS, objection, type ClosedKey, type DispatchStore, type Left } from '../../modules/execution/sender.ts';
import { KernelError, OutcomeUnknownError, type Kernel } from '../../modules/finance/kernel.ts';

const LOST = 'the books do not know what has left: the database was restored';
const sent = (n: number): Left => ({ kind: 'PAYMENT', id: String(n), epoch: '1' });

/** Holds so many notes against books that have handed out the first `own` sends themselves and lack those in `missing`. It says which ones they were
 *  shown, as "first-last", and what the sender makes of it. */
async function asked(o: { noted: number; own: number; missing?: number[]; about?: Left }): Promise<{ shown: string[]; why: string | null }> {
  const all = Array.from({ length: o.noted }, (_, n) => sent(n));
  const store = {
    async lastLeft(_: string, most: number, skip: number) {
      const end = Math.max(0, all.length - skip);
      return all.slice(Math.max(0, end - most), end);
    },
  } as unknown as DispatchStore;
  const shown: string[] = [];
  const k = {
    async call(_: string, [, sends]: [string, string]) {
      const ids = (JSON.parse(sends) as Left[]).map((x) => Number(x.id));
      assert.ok(ids.length >= 1 && ids.length <= LAST_SENDS);
      shown.push(`${ids[0]}-${ids.at(-1)}`);
      return { known: !ids.some((n) => o.missing?.includes(n)), show_earlier: ids.some((n) => n >= o.own), authority_epoch: '2' };
    },
  } as unknown as Kernel;
  return { why: await objection(k, store, 'account', o.about), shown };
}

describe('the notes are shown to the books from the end', () => {
  test('only the last hundred, if the books have handed out all of these themselves', async () => {
    assert.deepEqual(await asked({ noted: 500, own: 500, missing: [3] }), { shown: ['400-499'], why: null });
    assert.deepEqual(await asked({ noted: 30, own: 30 }), { shown: ['0-29'], why: null });
    assert.deepEqual(await asked({ noted: 0, own: 0 }), { shown: [], why: null });
  });

  test('back to the first hundred that they have handed out themselves, or to the first send of all, whatever is missing on the way', async () => {
    assert.deepEqual(await asked({ noted: 500, own: 330 }), { shown: ['400-499', '300-399', '200-299'], why: null });
    assert.deepEqual(await asked({ noted: 500, own: 330, missing: [499, 340] }), { shown: ['400-499', '300-399', '200-299'], why: LOST });
    assert.deepEqual(await asked({ noted: 500, own: 330, missing: [340] }), { shown: ['400-499', '300-399', '200-299'], why: LOST });
    assert.deepEqual(await asked({ noted: 250, own: 10, missing: [12] }), { shown: ['150-249', '50-149', '0-49'], why: LOST });
    assert.deepEqual(await asked({ noted: 200, own: 0 }), { shown: ['100-199', '0-99'], why: null });
  });

  test('notes that do not go back are an error, and nothing is waited for', async () => {
    const store = { async lastLeft(_: string, most: number) { return Array.from({ length: most }, (_, n) => sent(n)); } } as unknown as DispatchStore;
    const k = { async call() { return { known: true, show_earlier: true, authority_epoch: '1' }; } } as unknown as Kernel;
    await assert.rejects(objection(k, store, 'account'), /the same sends again/);
  });

  test('once more together with what is about to leave, and then not further back', async () => {
    assert.deepEqual(await asked({ noted: 500, own: 330, about: { ...sent(500), epoch: '2' } }), { shown: ['401-500'], why: null });
    assert.deepEqual(await asked({ noted: 500, own: 500, missing: [500], about: { ...sent(500), epoch: '2' } }), { shown: ['401-500'], why: LOST });
    assert.deepEqual(await asked({ noted: 0, own: 500, about: sent(500) }),
      { shown: ['500-500'], why: 'a recovery has begun since the kernel permitted this' });
  });
});

/** Closes a payment with these keys. The kernel answers with each of these in turn. */
async function closed(keys: ClosedKey[], ...answers: (object | Error)[]) {
  const steps: unknown[] = [];
  const store = { async closeKeys(id: string) { steps.push(`notes ${id}`); return keys; } } as unknown as DispatchStore;
  const k = {
    async call(command: string, args: unknown[]) {
      steps.push([command, ...args]);
      const answer = answers.shift()!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    pool: { query: async () => ({ rowCount: 1, rows: [{ state: 'EXECUTED' }] }) },
  } as unknown as Kernel;
  return { said: await closeSends(k, store, 'p'), steps };
}

describe('a payment is closed in the notes first, and then the kernel hears what they know', () => {
  const never = (key: string): ClosedKey => ({ key, arrives: false });
  const left = (key: string): ClosedKey => ({ key, arrives: true });
  const UNKNOWN = { state: 'UNKNOWN' };

  test('every key under which nothing can arrive, and whether there is another one; of a payment without a key nobody knows it', async () => {
    for (const [keys, named, arrives] of [
      [[never('a'), never('b')], ['a', 'b'], false], [[never('a'), left('b')], ['a'], true], [[left('a'), never('b')], ['b'], true],
      [[left('a')], [], true], [[], [], true]] as const) {
      assert.deepEqual(await closed([...keys], UNKNOWN), { said: { instruction_id: 'p', state: 'UNKNOWN', sent: false },
                                                           steps: ['notes p', ['close_sends', 'p', named, arrives]] });
    }
  });

  test('the kernel takes so many keys at a time: the first ones are left out, and count as others under which something has left', async () => {
    const { steps } = await closed(Array.from({ length: CLOSED_KEYS + 2 }, (_, n) => never(String(n))), UNKNOWN);
    const [, , named] = steps[1] as [string, string, string[]];
    assert.deepEqual([named.length, named[0], named.at(-1)], [CLOSED_KEYS, '2', String(CLOSED_KEYS + 1)]);
  });

  test('an answer that is lost is asked for again, and what the kernel refuses is told with its state', async () => {
    const said = ['close_sends', 'p', ['a'], false];
    const lost = await closed([never('a')], new OutcomeUnknownError('close_sends'), UNKNOWN);
    assert.deepEqual([lost.steps, lost.said.state], [['notes p', said, said], 'UNKNOWN']);
    const no = await closed([never('a')], new KernelError('close_sends', 'VR412', 'not yet'));
    assert.deepEqual(no.said, { instruction_id: 'p', state: 'EXECUTED', sent: false, refused: { code: 'VR412', message: 'close_sends: VR412 not yet' } });
    await assert.rejects(closed([never('a')], new KernelError('close_sends', 'VR403', 'no')), /VR403/);
  });
});
