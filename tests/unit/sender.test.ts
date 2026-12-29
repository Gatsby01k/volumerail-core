// How far back a sender shows its notes to the books (0077). What the kernel answers is played here; the real one is asked in
// tests/postgres/restored-books.test.ts.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { LAST_SENDS, objection, type DispatchStore, type Left } from '../../modules/execution/sender.ts';
import type { Kernel } from '../../modules/finance/kernel.ts';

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
