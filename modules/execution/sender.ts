// The sender: takes one payment through the kernel to the processor. It runs as the tenant's gateway login,
// the only one that may ask for a payment ("Execution gateway alone accesses outbound provider credentials").
//
// The order of the steps is what makes a crash between any two of them safe:
//
//   1. write down a send key outside the database, before asking;
//   2. commit_dispatch(key)  from here on the payment may be executed. An answer that is lost is asked for again under the
//                            same key; for a payment that is committed already, authorize_send(key) gives the answer;
//   3. store the receipt, so that a restore of the database knows of the payment;
//   4. mark the key as used: from here on the request may be on its way, and the key is never asked with again;
//   5. submit;
//   6. record_dispatch_outcome.
//
// A sender that starts again finds the last key. If it was not used, nothing has left and the same key gets the
// same answer. If it was used, the request may have arrived: the payment is in doubt (UNKNOWN), and only the
// kernel says whether the same request may go out once more, under another key. If the database knows of no send
// although a key was used, whether the last one or one before it, it was restored from before that send: the dispatch is
// committed and nothing goes out.
//
// Two senders of one payment may share the notes, and with them a key and the kernel's answer. The one that marks
// the key sends; the other one does not.
//
// Nothing here says that a payment was executed or not. That is evidence (evidence.ts).

import { randomUUID } from 'node:crypto';
import { KernelError, OutcomeUnknownError, type Args, type Command, type Kernel } from '../finance/kernel.ts';
import type { Adapter, Arrival, Instruction } from './adapter.ts';

/** What is kept outside the database of a payment that was handed out (dispatch_receipt in contracts/integration.json). */
export interface Receipt {
  receipt_ref: string;
  perimeter_id: string;
  order_id: string;
  instruction_id: string;
  provider_execution_id: string;
  amount: string;
  payload_digest: string;
  authorization_epoch: string;
  integration?: string;
}

/** The last key that was written down for a payment. `used`: a request may have left under it. `left`: one may have left under it or under
 *  one before it. */
export interface LastKey { key: string; used: boolean; left: boolean }

/**
 * The sender's own notes, on storage that does not share the database's fate. Each call returns once it is kept, and is one
 * step for whoever else writes there.
 */
export interface DispatchStore {
  /** Keeps a receipt. The same one again changes nothing. */
  keep(receipt: Receipt): Promise<void>;
  lastKey(instructionId: string): Promise<LastKey | null>;
  /** Writes a new key behind the last one that the sender has seen. False, and nothing is written, if there is another by now. */
  writeKey(instructionId: string, key: string, last: string | null): Promise<boolean>;
  /** Marks a key as used. False if it was marked already: the request of another sender may have left. */
  useKey(instructionId: string, key: string): Promise<boolean>;
}

export type State = 'PREPARED' | 'CANCELLED_BEFORE_DISPATCH' | 'DISPATCH_COMMITTED' | 'ACKNOWLEDGED' | 'UNKNOWN' | 'EXECUTED'
  | 'NO_EXECUTION_PROVEN';

export interface Sent {
  instruction_id: string;
  /** What the kernel holds of the payment now. */
  state: State;
  /** Whether a request left in this call. If not, and nothing was refused, the payment has ended or another sender has it. */
  sent: boolean;
  /** Why the kernel did not hand the payment out. */
  refused?: { code: string; message: string };
}

export type Step = 'key written' | 'authorized' | 'receipt kept' | 'key used' | 'submitted' | 'reported';

export interface SenderOptions {
  /** Test hook: runs after each step. If it throws, the sender has died there. */
  after?: (step: Step) => void | Promise<void>;
  /** How often a command whose answer was lost is repeated. */
  attempts?: number;
}

/** Runs a command whose repetition gives the same answer, again if its answer was lost. */
async function certain<T>(k: Kernel, command: Command, args: Args, attempts: number): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await k.call<T>(command, args);
    } catch (err) {
      if (!(err instanceof OutcomeUnknownError) || i >= attempts) throw err;
    }
  }
}

interface Held extends Omit<Receipt, 'receipt_ref' | 'integration'> { state: State; integration: string | null }

async function read(k: Kernel, instructionId: string): Promise<Held> {
  const r = await k.pool.query<Held>(
    `SELECT perimeter_id, order_id, instruction_id, provider_execution_id, amount::text AS amount, payload_digest,
            authorization_epoch::text AS authorization_epoch, payload ->> 'integration' AS integration, state
       FROM vr.execution_instruction WHERE instruction_id = $1`, [instructionId]);
  if (r.rowCount !== 1) throw new Error('the instruction is not in the scope of this login');
  return r.rows[0]!;
}

export async function send(k: Kernel, adapter: Adapter, store: DispatchStore, instructionId: string,
                           options: SenderOptions = {}): Promise<Sent> {
  const attempts = options.attempts ?? 5;
  const after = async (step: Step): Promise<void> => { await options.after?.(step); };
  const state = async (sent: boolean, refused?: Sent['refused']): Promise<Sent> =>
    ({ instruction_id: instructionId, state: (await read(k, instructionId)).state, sent, ...(refused ? { refused } : {}) });
  try {
    let held = await read(k, instructionId);
    // The kernel holds a payment to the integration it was written for; so does the sender, before it asks for it.
    if (held.integration !== adapter.integration) throw new Error('this payment goes out through another integration');
    let last = await store.lastKey(instructionId);
    if (held.state === 'PREPARED' && last?.left) {
      // The database was restored from before the send, which it knows nothing of. The payment may have been executed.
      await certain(k, 'commit_dispatch', [instructionId], attempts);
      held = await read(k, instructionId);
    }
    if (held.state === 'DISPATCH_COMMITTED' && last?.left) {
      // An earlier run died after the request may have left. What became of it is not known.
      await certain(k, 'record_dispatch_outcome', [instructionId, 'UNKNOWN'], attempts);
      held = await read(k, instructionId);
    }
    if (!['PREPARED', 'DISPATCH_COMMITTED', 'UNKNOWN'].includes(held.state)) return await state(false);

    if (!last || last.used) {
      const key = `send-${randomUUID()}`;
      if (!await store.writeKey(instructionId, key, last?.key ?? null)) return await state(false);
      last = { key, used: false, left: last !== null };
      await after('key written');
    }
    const answer = await certain<{ payload: Instruction }>(k, held.state === 'PREPARED' ? 'commit_dispatch' : 'authorize_send',
      [instructionId, last.key], attempts);
    await after('authorized');
    const { state: _, integration, ...identity } = held;
    await store.keep({ receipt_ref: `receipt:${instructionId}`, ...identity, ...(integration === null ? {} : { integration }) });
    await after('receipt kept');
    if (!await store.useKey(instructionId, last.key)) return await state(false);
    await after('key used');
    let arrival: Arrival;
    try {
      arrival = await adapter.submit(answer.payload);
    } catch {
      arrival = 'UNKNOWN';
    }
    await after('submitted');
    await certain(k, 'record_dispatch_outcome', [instructionId, arrival], attempts);
    await after('reported');
    return await state(true);
  } catch (err) {
    if (err instanceof KernelError && (err.code === 'VR412' || err.code === 'VR423')) {
      return state(false, { code: err.code, message: err.message });
    }
    throw err;
  }
}
