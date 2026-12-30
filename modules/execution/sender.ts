// The sender: takes one payment, or one request to a player (0071), through the kernel to the processor. It runs as the tenant's gateway
// login, the only one that may ask for either ("Execution gateway alone accesses outbound provider credentials").
//
// The order of the steps is what makes a crash between any two of them safe:
//
//   0. ask the adapter whether this can leave at all. What cannot is not asked for, and its money stays where it is;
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
// Before it asks, and once more before it marks the key, the sender shows the kernel what has left last through the account (check_sends, 0077),
// the second time with what is about to leave. Books that lack any of it were restored. Then nothing leaves, and the kernel has paused the
// merchant until somebody begins a recovery. Nor does anything leave that was permitted before a recovery began. Before books that have lost
// something once, the sender goes back through all of it, so it also finds what a recovery has forgotten.
//
// A player is asked in the same order, by dispatch_collection and record_collection_outcome. No money is held for a request, so it has
// no receipt: if the database was restored from before the send, the notes say so and the request is in doubt.
//
// Two senders of one payment may share the notes, and with them a key and the kernel's answer. The one that marks
// the key sends; the other one does not.
//
// A payment that the kernel does not hand out any more is closed (closeSends, 0079): first in the notes, and then nobody can mark one of
// its keys, also not whoever has the kernel's answer already. What the notes know then goes to the kernel: whether something of it
// may still arrive.
//
// Nothing here says that a payment was executed or not, or that a player has paid. That is evidence (evidence.ts).

import { randomUUID } from 'node:crypto';
import { KernelError, OutcomeUnknownError, type Args, type Command, type Kernel } from '../finance/kernel.ts';
import type { Adapter, Arrival, Instruction, PlayerRequest } from './adapter.ts';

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

/** The last key that was written down for something. `used`: a request may have left under it. `left`: one may have left under it or under
 *  one before it. `closed`: nothing leaves any more, neither under a key of it nor under another one. */
export interface LastKey { key: string; used: boolean; left: boolean; closed: boolean }

/** A key of a payment that is closed. `arrives`: a request has left under it, and the processor has not said that it does not take it. */
export interface ClosedKey { key: string; arrives: boolean }

/** What is written down with a key that is used: through which account this leaves, what it is, and under which authority epoch it was handed out. */
export interface SentAs { perimeter_id: string; kind: 'PAYMENT' | 'REQUEST'; epoch: string }
/** What has left, by the notes: the instruction of a payment, or a request to a player. */
export interface Left { kind: SentAs['kind']; id: string; epoch: string }

/** So many keys the kernel takes at a time. If a payment has more, the first ones are not named, and count as keys under which a request may
 *  still arrive. */
export const CLOSED_KEYS = 1000;

/** So many sends are held against the books at a time, which is as many as the kernel takes: more than ever wait side by side for its answer or to
 *  be written down. Whatever was committed last is among the last ones then, also if others were written down after it. And books that have
 *  handed out so many in a row know all that left before them. */
export const LAST_SENDS = 100;

/**
 * The sender's own notes, on storage that does not share the database's fate. Each call returns once it is kept, and is one
 * step for whoever else writes there. `id` is the instruction of a payment, or a request to a player.
 */
export interface DispatchStore {
  /** Keeps a receipt. The same one again changes nothing. */
  keep(receipt: Receipt): Promise<void>;
  lastKey(id: string): Promise<LastKey | null>;
  /** Writes a new key behind the last one that the sender has seen. False, and nothing is written, if there is another by now, or if all are
   *  closed. */
  writeKey(id: string, key: string, last: string | null): Promise<boolean>;
  /** Marks a key as used, and with the first one of a payment or a request that this has left through the account. If that takes two steps the
   *  mark comes last: after a crash between them what is marked already would be sent later under another key, and have no place among what has
   *  left. False if the key was marked already, because the request of another sender may have left, and false if it is closed. */
  useKey(id: string, key: string, as: SentAs): Promise<boolean>;
  /** Keeps with a key that was used that the processor has said that it does not take this request. */
  notTaken(id: string, key: string): Promise<void>;
  /** Closes a payment for good, in one step: from here on no key of it is marked as used and no other one written. Gives all of its keys, in the
   *  order in which they were written, and the same ones when it is asked again. */
  closeKeys(id: string): Promise<ClosedKey[]>;
  /** What has left last through an account for the first time, at most so many, without the very last `skip`. What is sent again has its old
   *  place: otherwise the repetitions of a bad hour would hide what the books lack. */
  lastLeft(perimeterId: string, most: number, skip: number): Promise<Left[]>;
}

export type State = 'PREPARED' | 'CANCELLED_BEFORE_DISPATCH' | 'DISPATCH_COMMITTED' | 'ACKNOWLEDGED' | 'UNKNOWN' | 'EXECUTED'
  | 'NO_EXECUTION_PROVEN';
export type RequestState = 'ACCEPTED' | 'CANCELLED' | 'NOT_ASKED' | 'DISPATCH_COMMITTED' | 'ACKNOWLEDGED' | 'UNKNOWN' | 'PAID' | 'NOT_PAID'
  | 'CLOSED';

interface Outcome<S> {
  /** What the kernel holds of it now. */
  state: S;
  /** Whether a request left in this call. If not, and nothing was refused, it has ended or another sender has it. */
  sent: boolean;
  /** Why it has not left: a code of the kernel, or ADAPTER if this cannot leave as it is, in the words of the adapter. */
  refused?: { code: string; message: string };
}
export interface Sent extends Outcome<State> { instruction_id: string }
export interface RequestSent extends Outcome<RequestState> { intent_id: string }

export type Step = 'key written' | 'authorized' | 'receipt kept' | 'key used' | 'submitted' | 'reported';

export interface SenderOptions {
  /** Test hook: runs after each step. If it throws, the sender has died there. */
  after?: (step: Step) => void | Promise<void>;
  /** How often a command whose answer was lost is repeated. */
  attempts?: number;
}
const ATTEMPTS = 5;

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

/** What the kernel hands out for one send. */
type Handed = Instruction | PlayerRequest;

/** The way of a payment through the kernel, or that of a request to a player. */
interface Way<P extends Handed, S extends string> {
  what: string;
  kind: SentAs['kind'];
  /** Its state before it is handed out for the first time. */
  unsent: S;
  read(k: Kernel, id: string): Promise<{ state: S; integration: string | null; perimeter_id: string; receipt?: Receipt }>;
  /** What is to leave, as the books hold it before they hand it out. */
  plan(k: Kernel, id: string): Promise<P>;
  /** Tells a database that was restored from before a send that one may have left. */
  learn(id: string): [Command, Args];
  first: Command;
  again: Command;
  report: Command;
  /** Whether its time can be over after it was handed out, so that the kernel permits nobody to send it any more. */
  timed: boolean;
  submit(adapter: Adapter, payload: P): Promise<Arrival>;
}

const one = async <T extends object>(k: Kernel, sql: string, id: string, what: string): Promise<T> => {
  const r = await k.pool.query<T>(sql, [id]);
  if (r.rowCount !== 1) throw new Error(`the ${what} is not in the scope of this login`);
  return r.rows[0]!;
};

const PAYMENT: Way<Instruction, State> = {
  what: 'payment', kind: 'PAYMENT', unsent: 'PREPARED',
  async read(k, id) {
    const { state, integration, ...identity } = await one<Omit<Receipt, 'receipt_ref' | 'integration'> & { state: State; integration: string | null }>(k,
      `SELECT perimeter_id, order_id, instruction_id, provider_execution_id, amount::text AS amount, payload_digest,
              authorization_epoch::text AS authorization_epoch, payload ->> 'integration' AS integration, state
         FROM vr.execution_instruction WHERE instruction_id = $1`, id, 'instruction');
    const receipt = { receipt_ref: `receipt:${id}`, ...identity, ...(integration === null ? {} : { integration }) };
    return { state, integration, perimeter_id: identity.perimeter_id, receipt };
  },
  plan: async (k, id) => (await one<{ payload: Instruction }>(k, 'SELECT payload FROM vr.execution_instruction WHERE instruction_id = $1', id,
    'instruction')).payload,
  learn: (id) => ['commit_dispatch', [id]],
  first: 'commit_dispatch', again: 'authorize_send', report: 'record_dispatch_outcome', timed: false,
  submit: (adapter, payload) => adapter.submit(payload),
};

const REQUEST: Way<PlayerRequest, RequestState> = {
  what: 'request', kind: 'REQUEST', unsent: 'ACCEPTED',
  read: (k, id) => one(k, 'SELECT state, integration, perimeter_id FROM vr.collection_intent WHERE intent_id = $1', id, 'request'),
  plan: (k, id) => one<PlayerRequest>(k,
    `SELECT i.intent_id, i.provider_execution_id, i.perimeter_id, i.integration, 'COLLECTION' AS direction, i.amount::text AS amount, b.asset_id, i.method,
            i.payer_ref, to_char(i.open_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS open_until,
            i.authorization_epoch::integer AS authorization_epoch
       FROM vr.collection_intent i JOIN vr.book b ON b.tenant_id = i.tenant_id AND b.perimeter_id = i.perimeter_id WHERE i.intent_id = $1`, id, 'request'),
  learn: (id) => ['record_collection_outcome', [id, 'UNKNOWN']],
  first: 'dispatch_collection', again: 'dispatch_collection', report: 'record_collection_outcome', timed: true,
  submit: (adapter, payload) => adapter.askPlayer(payload),
};

/** Holds the notes against the books, from what has left last back to where nothing was ever lost. It says why nothing may leave: the books lack
 *  something of it, or what the kernel had permitted before (`about`) was permitted before a recovery. A gateway asks this now and then, also if
 *  it has nothing to send. */
export async function objection(k: Kernel, store: DispatchStore, perimeterId: string, about?: Left, attempts = ATTEMPTS): Promise<string | null> {
  let why: string | null = null;
  let first: string | undefined;
  for (let skip = 0; ; skip += LAST_SENDS) {
    const left = await store.lastLeft(perimeterId, about ? LAST_SENDS - 1 : LAST_SENDS, skip);
    // Otherwise this would go on for ever, just when the database was restored.
    if (first !== undefined && first === left[0]?.id) throw new Error('the notes show the same sends again, and not those that left before them');
    first = left[0]?.id;
    const shown = about ? [...left, about] : left;
    if (!shown.length) return why;
    const books = await certain<{ known: boolean; show_earlier: boolean; authority_epoch: string }>(k, 'check_sends',
      [perimeterId, JSON.stringify(shown)], attempts);
    if (!books.known) why = 'the books do not know what has left: the database was restored';
    else if (about && about.epoch !== books.authority_epoch) why = 'a recovery has begun since the kernel permitted this';
    // With `about` it is the second time, and before it asked for the permission the sender has gone back already.
    if (about || !books.show_earlier || left.length < LAST_SENDS) return why;
  }
}

/** What the kernel would not do is an answer too. Anything else that went wrong is told as it is. */
async function refused<P extends Handed, S extends string>(way: Way<P, S>, k: Kernel, id: string, err: unknown): Promise<Outcome<S>> {
  if (!(err instanceof KernelError && ['VR412', 'VR423'].includes(err.code))) throw err;
  return { state: (await way.read(k, id)).state, sent: false, refused: { code: err.code, message: err.message } };
}

async function go<P extends Handed, S extends string>(way: Way<P, S>, k: Kernel, adapter: Adapter, store: DispatchStore, id: string,
                                                      options: SenderOptions): Promise<Outcome<S>> {
  const attempts = options.attempts ?? ATTEMPTS;
  const after = async (step: Step): Promise<void> => { await options.after?.(step); };
  const now = async (sent: boolean): Promise<Outcome<S>> => ({ state: (await way.read(k, id)).state, sent });
  const stays = async (why: string): Promise<Outcome<S>> => ({ ...await now(false), refused: { code: 'VR423', message: `check_sends: VR423 ${why}` } });
  const cannot = async (why: string): Promise<Outcome<S>> => ({ ...await now(false), refused: { code: 'ADAPTER', message: why } });
  let account = '';
  let left = false;
  try {
    let held = await way.read(k, id);
    // The kernel holds a payment to the integration it was written for; so does the sender, before it asks for it.
    if (held.integration !== adapter.integration) throw new Error(`this ${way.what} goes out through another integration`);
    account = held.perimeter_id;
    const lost = await objection(k, store, account, undefined, attempts);
    if (lost !== null) return await stays(lost);
    let last = await store.lastKey(id);
    if (held.state === way.unsent && last?.left) {
      // The database was restored from before the send, which it knows nothing of. The request may have arrived.
      await certain(k, ...way.learn(id), attempts);
      held = await way.read(k, id);
    }
    if (held.state === 'DISPATCH_COMMITTED' && (last?.left || last?.closed)) {
      // An earlier run died after the request may have left. What became of it is not known. Or it was closed, and the database was restored
      // from before that: then the kernel does not hand it out any more once it is in doubt and its time is over.
      await certain(k, way.report, [id, 'UNKNOWN'], attempts);
      held = await way.read(k, id);
    }
    if (![way.unsent, 'DISPATCH_COMMITTED', 'UNKNOWN'].includes(held.state)) return await now(false);
    if (last?.closed) return { ...await now(false), refused: { code: 'VR412', message: `the sends of this ${way.what} are closed: nothing of it leaves` } };
    const obstacle = await adapter.obstacle(await way.plan(k, id));
    // What was handed out already and has not left is asked for all the same: if its time is over, the kernel says so, and it ends.
    if (obstacle !== null && held.state !== 'DISPATCH_COMMITTED') return await cannot(obstacle);

    if (!last || last.used) {
      const key = `send-${randomUUID()}`;
      if (!await store.writeKey(id, key, last?.key ?? null)) return await now(false);
      last = { key, used: false, left: last !== null, closed: false };
      await after('key written');
    }
    const { payload } = await certain<{ payload: P }>(k, held.state === way.unsent ? way.first : way.again, [id, last.key], attempts);
    await after('authorized');
    if (held.receipt) {
      await store.keep(held.receipt);
      await after('receipt kept');
    }
    if (obstacle !== null) return await cannot(obstacle);
    // Other books may answer by now than those that permitted it a moment ago.
    const as: SentAs = { perimeter_id: account, kind: way.kind, epoch: String(payload.authorization_epoch) };
    const why = await objection(k, store, account, { kind: as.kind, id, epoch: as.epoch }, attempts);
    if (why !== null) return await stays(why);
    if (!await store.useKey(id, last.key, as)) return await now(false);
    await after('key used');
    left = true;
    let arrival: Arrival;
    try {
      arrival = await way.submit(adapter, payload);
    } catch {
      arrival = 'UNKNOWN';
    }
    await after('submitted');
    if (arrival === 'NOT_TAKEN') await store.notTaken(id, last.key);
    // It may have arrived under another key, so it is in doubt all the same.
    await certain(k, way.report, [id, arrival === 'ACKNOWLEDGED' ? arrival : 'UNKNOWN'], attempts);
    await after('reported');
    return await now(true);
  } catch (err) {
    // The kernel had permitted it and does not take the report: other books answer by now, and they lack it. They hear of it at once.
    if (left && err instanceof KernelError) await objection(k, store, account, undefined, attempts);
    const outcome = await refused(way, k, id, err);
    if (left) return { ...outcome, sent: true };
    if (!way.timed || outcome.state !== 'DISPATCH_COMMITTED' || outcome.refused?.code !== 'VR412') return outcome;
    // It was handed out and has not left, and its time is over. Somebody else may be about to send it under the same key, so nobody can say
    // that the player was not asked: it is in doubt, and no longer in the hands of the gateway.
    await certain(k, way.report, [id, 'UNKNOWN'], attempts);
    return { ...outcome, state: (await way.read(k, id)).state };
  }
}

/** Sends a payment once, if the kernel permits it. */
export async function send(k: Kernel, adapter: Adapter, store: DispatchStore, instructionId: string,
                           options: SenderOptions = {}): Promise<Sent> {
  return { instruction_id: instructionId, ...await go(PAYMENT, k, adapter, store, instructionId, options) };
}

/** Asks a player once, if the kernel permits it. */
export async function sendRequest(k: Kernel, adapter: Adapter, store: DispatchStore, intentId: string,
                                  options: SenderOptions = {}): Promise<RequestSent> {
  return { intent_id: intentId, ...await go(REQUEST, k, adapter, store, intentId, options) };
}

/** Closes a payment that the kernel does not hand out any more: only one that dispatch_work names for CLOSE, because nobody sends it after that.
 *  If the sender dies in between, or the kernel refuses, it is named again, and the notes say the same. */
export async function closeSends(k: Kernel, store: DispatchStore, instructionId: string, attempts = ATTEMPTS): Promise<Sent> {
  const keys = await store.closeKeys(instructionId);
  const closed = keys.filter((x) => !x.arrives).map((x) => x.key).slice(-CLOSED_KEYS);
  try {
    const { state } = await certain<{ state: State }>(k, 'close_sends', [instructionId, closed, keys.length === 0 || keys.some((x) => x.arrives)],
      attempts);
    return { instruction_id: instructionId, state, sent: false };
  } catch (err) {
    return { instruction_id: instructionId, ...await refused(PAYMENT, k, instructionId, err) };
  }
}

/** Ends a request whose time was over before the player was asked. If the notes know of a send, the database was restored from before it: then
 *  the player may have been asked, and the request is in doubt. */
export async function endRequest(k: Kernel, store: DispatchStore, intentId: string, attempts = ATTEMPTS): Promise<RequestSent> {
  const left = (await store.lastKey(intentId))?.left ?? false;
  const end: [Command, Args] = left ? REQUEST.learn(intentId) : ['expire_collection', [intentId]];
  try {
    return { intent_id: intentId, state: (await certain<{ state: RequestState }>(k, ...end, attempts)).state, sent: false };
  } catch (err) {
    return { intent_id: intentId, ...await refused(REQUEST, k, intentId, err) };
  }
}
