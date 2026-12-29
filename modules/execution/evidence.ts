// The evidence worker: writes down what an adapter brings and asks the kernel to act on it. Two logins, as the
// kernel separates them: the evidence login records, and the reconciliation login recognises.
//
// Every report is recorded before anything follows from it, and the kernel keeps what became of it (0056). So this
// worker remembers no evidence. What came too early, what a command that failed has left, and what another program had
// recorded before it ended, the kernel lists as open: a fee before its collection, a rejection through an integration
// that is not known to be final or, after a restore, a debit of a payment that the backup did not have.
//
// A message can also be lost. A statement shows every movement, so the worker asks the processor for the rest: that a payment
// failed or cost nothing, that the money of a payer can be used, and whether a player who was asked has paid. What is still open the
// kernel tells it (open_questions, 0069 and 0072).
//
// Whether evidence is refused is the kernel's answer. An error of a command says that it failed, or that nobody knows what
// became of it, and nothing about the evidence, which stays open.

import { KernelError, OutcomeUnknownError, type Kernel } from '../finance/kernel.ts';
import type { Adapter, Answer, Assertion, Observation, StatementExport } from './adapter.ts';

export interface Taken {
  observation_id: string;
  assertion: Assertion;
  /** ACTED: the kernel acted on it. WAITS: not yet. REFUSED: it contradicts what is recorded. CLOSED: a person has decided that
   *  nobody acts on it. KEPT: nobody proved who said it. */
  outcome: 'ACTED' | 'WAITS' | 'REFUSED' | 'CLOSED' | 'KEPT';
  /** The kernel's answer, if it was asked. What the books hold already is done as soon as it is recorded. */
  result?: Record<string, unknown>;
  refused?: { code: string; message: string };
  /** It waits because the command failed, or because nobody knows what became of it. */
  failed?: string;
}

export interface Asked {
  taken: Taken[];
  /** A payment or a request to a player by its provider_execution_id, a credit by its reference. */
  unanswered: { provider_execution_id?: string; movement_ref?: string; why: string }[];
}

export interface Compared {
  statement_id: string;
  state: 'MATCHED' | 'BREAKS' | 'INCOMPLETE';
  gaps: string[];
  breaks: number;
  /** Of the breaks: lines that show the return of a payment and wait for two people to post it. */
  waiting: number;
}

/** What the books do not know yet (contracts/open-questions.json): what became of a payment, what it cost, whether the money of a payer
 *  can be used now, or whether a player who was asked has paid. */
export type Question = { subject_id: string; since: string } & (
  | { about: 'RESULT' | 'FEE' | 'REQUEST'; provider_execution_id: string; movement_ref: null }
  | { about: 'RELEASE'; provider_execution_id: null; movement_ref: string });

/** What the kernel says when it has recorded evidence: OPEN if the books do not hold it yet, nothing if nobody has proved it. */
interface Recorded {
  observation_id: string;
  state: 'OPEN' | 'DONE' | 'CLOSED' | null;
}

/** How many lines of a statement are recorded at once. */
const GROUP = 500;

/** The kernel does not take these facts as they are written: another try would end the same way. */
const malformed = (err: unknown): boolean => err instanceof KernelError && ['VR409', 'VR422'].includes(err.code);

const fields = (o: Observation): Record<string, string | null | undefined> => ({
  source: o.source, message_id: o.message_id, assertion: o.assertion, asset_id: o.asset_id, amount: o.amount, movement_ref: o.movement_ref,
  provider_execution_id: o.provider_execution_id, related_movement_ref: o.related_movement_ref, payer_ref: o.payer_ref,
  raw_hash: o.raw_hash, authenticity: o.authenticity,
});

export class EvidenceWorker {
  private readonly evidence: Kernel;
  private readonly recon: Kernel;
  private readonly perimeterId: string;
  private readonly accountRef: string;
  private readonly questions: number;
  /** The last question of each kind that the kernel named, while more wait behind it. A worker that starts anew begins with the oldest. */
  private last: Record<Question['about'], string | null> = { RESULT: null, FEE: null, RELEASE: null, REQUEST: null };

  /** `questions`: how many questions of each kind one round is about. Some of them stay open for days, so there may be many. */
  constructor(evidence: Kernel, recon: Kernel, account: { perimeter_id: string; account_ref: string }, o: { questions?: number } = {}) {
    this.evidence = evidence;
    this.recon = recon;
    this.perimeterId = account.perimeter_id;
    this.accountRef = account.account_ref;
    this.questions = o.questions ?? 100;
  }

  /** What one message says. Each fact is recorded and acted on by itself, so a good one does not wait for one that is refused. */
  async take(observations: readonly Observation[]): Promise<Taken[]> {
    const taken: Taken[] = [];
    for (const o of this.mine(observations)) {
      const named = Object.fromEntries(Object.entries(fields(o)).map(([name, value]) => [`p_${name}`, value]));
      taken.push(await this.follow(await this.evidence.call<Recorded>('record_observation', { ...named, p_perimeter_id: this.perimeterId }), o));
    }
    return taken;
  }

  /**
   * The lines of a statement. Nearly all of them say what the books hold already, so the kernel is asked only about the others. A
   * group is recorded whole or not at all. If one of its lines is refused, those before it are evidence all the same.
   */
  private async lines(observations: readonly Observation[]): Promise<Taken[]> {
    const taken: Taken[] = [];
    const all = this.mine(observations);
    for (let from = 0; from < all.length; from += GROUP) {
      const group = all.slice(from, from + GROUP);
      let recorded: Recorded[];
      try {
        ({ observations: recorded } = await this.evidence.call<{ observations: Recorded[] }>('record_observations',
          [this.perimeterId, JSON.stringify(group.map(fields))]));
      } catch (err) {
        if (!malformed(err)) throw err;
        taken.push(...await this.take(group));
        continue;
      }
      for (const [i, r] of recorded.entries()) taken.push(await this.follow(r, group[i]!));
    }
    return taken;
  }

  private mine(observations: readonly Observation[]): readonly Observation[] {
    if (observations.some((o) => o.account_ref !== this.accountRef)) throw new Error('evidence about another account than the one this worker serves');
    return observations;
  }

  private async follow({ observation_id, state }: Recorded, { assertion, authenticity }: Observation): Promise<Taken> {
    if (authenticity !== 'VERIFIED') return { observation_id, assertion, outcome: 'KEPT' };
    if (state === 'OPEN') return this.act(observation_id, assertion);
    return { observation_id, assertion, outcome: state === 'CLOSED' ? 'CLOSED' : 'ACTED' };
  }

  /**
   * Asks the processor about payments that were sent and have not ended, and about those whose fee is not known: a payment that cost
   * nothing has no line in a statement that says so. Then about credits whose money cannot be used yet, because no statement shows
   * when it can, and about players who were asked, because none shows that one has refused, or need say which request a credit
   * answers. A round is about a few of each kind: the next ones after the last round, and after the newest the oldest again. One
   * that the processor does not answer about, or answers in words that the adapter or the kernel cannot read, proves nothing and does
   * not hold up the others. `due` leaves out what it is too early to ask about again.
   */
  async ask(adapter: Adapter, o: { due?: (q: Question) => boolean } = {}): Promise<Asked> {
    // A database that was restored may not know the payment behind which this round goes on. So the round after one that failed begins
    // with the oldest.
    const { RESULT, FEE, RELEASE, REQUEST } = this.last;
    this.last = { RESULT: null, FEE: null, RELEASE: null, REQUEST: null };
    const { questions, more } = await this.recon.call<{ questions: Question[]; more: Question['about'][] }>('open_questions', {
      p_perimeter_id: this.perimeterId, p_result_after: RESULT, p_fee_after: FEE, p_release_after: RELEASE, p_request_after: REQUEST,
      p_limit: this.questions });
    for (const about of more) this.last[about] = questions.findLast((q) => q.about === about)!.subject_id;
    const asked: Asked = { taken: [], unanswered: [] };
    for (const q of questions.filter((x) => o.due?.(x) ?? true)) {
      const unanswered = (err: unknown): void => {
        const what = q.about === 'RELEASE' ? { movement_ref: q.movement_ref } : { provider_execution_id: q.provider_execution_id };
        asked.unanswered.push({ ...what, why: (err as Error).message });
      };
      let answer: Answer;
      try {
        answer = await (q.about === 'RELEASE' ? adapter.queryCollection(q.movement_ref)
          : q.about === 'REQUEST' ? adapter.queryRequest(q.provider_execution_id) : adapter.query(q.provider_execution_id));
      } catch (err) {
        unanswered(err);
        continue;
      }
      try {
        asked.taken.push(...await this.take(answer.observations));
      } catch (err) {
        if (!malformed(err)) throw err;
        unanswered(err);
      }
    }
    return asked;
  }

  /**
   * Asks the kernel about what is open, in the order in which it came: what is due, or all of it. It does not matter which
   * program had recorded it. What fails stays open and does not hold up the others.
   */
  async retry(o: { all?: boolean } = {}): Promise<Taken[]> {
    const taken: Taken[] = [];
    let after: string | null = null;
    for (let more = true; more;) {
      const page: { observations: { observation_id: string; assertion: Assertion }[]; more: boolean } =
        await this.recon.call('open_observations', [this.perimeterId, o.all ?? false, after]);
      for (const x of page.observations) taken.push(await this.act(x.observation_id, x.assertion));
      after = page.observations.at(-1)?.observation_id ?? null;
      more = page.more;
    }
    return taken;
  }

  /**
   * The lines as evidence first: a movement that nobody reported is recorded from the statement, and then they are compared.
   * It fails while a command for something that is open fails. The same statement again goes on from there.
   *
   * No line of a processor that takes the money when the request arrives says that a payment was executed (0066), also not if it
   * came back since. With an adapter the worker asks about those; the kernel does not compare the statement before it knows.
   */
  async statement(s: StatementExport, adapter?: Adapter): Promise<{ taken: Taken[]; compared: Compared }> {
    if (s.account_ref !== this.accountRef) throw new Error('a statement of another account than the one this worker serves');
    const taken = await this.lines(s.observations);
    const returned = s.observations.filter((o, i) => o.assertion === 'EXECUTION_REVERSAL' && taken[i]!.outcome === 'WAITS');
    for (const { provider_execution_id: payment } of adapter ? returned : []) {
      if (payment !== null) taken.push(...await this.take((await adapter!.query(payment)).observations));
    }
    const { statement_id } = await this.evidence.call<{ statement_id: string }>('record_statement', {
      p_perimeter_id: this.perimeterId, p_export_ref: s.export_ref, p_account_ref: s.account_ref, p_asset_id: s.asset_id,
      p_schema_version: s.schema_version, p_period_from: s.period_from, p_period_to: s.period_to,
      p_opening_balance: s.opening_balance, p_closing_balance: s.closing_balance, p_line_count: s.line_count,
      p_page_count: s.page_count, p_page_hashes: s.page_hashes, p_collected_at: s.collected_at,
      p_authenticity: s.authenticity, p_lines: JSON.stringify(s.lines),
    });
    const again = await this.retry({ all: true });
    taken.push(...again);
    // A line whose command failed would look like a break. The kernel does not compare what it was never asked about; here it may
    // have been asked before. The same statement again asks once more.
    const failed = again.find((t) => t.failed);
    if (failed) throw new Error(`the statement is not compared yet: ${failed.failed}`);
    const c = await this.recon.call<Omit<Compared, 'statement_id'>>('compare_statement', [statement_id]);
    return { taken, compared: { statement_id, state: c.state, gaps: c.gaps, breaks: c.breaks, waiting: c.waiting } };
  }

  private async act(observation_id: string, assertion: Assertion): Promise<Taken> {
    try {
      const { outcome, result, refused } =
        await this.recon.call<Pick<Taken, 'outcome' | 'result' | 'refused'>>('recognize_observation', [observation_id]);
      return { observation_id, assertion, outcome, ...(result && { result }), ...(refused && { refused }) };
    } catch (err) {
      if (!(err instanceof KernelError || err instanceof OutcomeUnknownError)) throw err;
      return { observation_id, assertion, outcome: 'WAITS', failed: err.message };
    }
  }
}
