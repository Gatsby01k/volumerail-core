// The evidence worker: writes down what an adapter brings and asks the kernel to act on it. Two logins, as the
// kernel separates them: the evidence login records, and the reconciliation login recognises.
//
// Every report is recorded before anything follows from it, so a worker that dies in between loses nothing: the
// same message again is the same observation. What the kernel cannot act on yet waits here and is asked for
// again: a fee that came before its payment, a rejection through an integration that is not known to be final, or, after
// a restore, a debit of a payment that the backup did not have. So does evidence whose command failed or got no answer: only
// the kernel can refuse it.
// A worker that starts anew has an empty list, and the processor's next answer or statement brings the facts again.

import { KernelError, OutcomeUnknownError, type Command, type Kernel } from '../finance/kernel.ts';
import type { Adapter, Answer, Assertion, Observation, StatementExport } from './adapter.ts';

const RECOGNISES: Record<Assertion, Command> = {
  PREFUND_RECEIPT: 'recognize_prefund',
  COLLECTION_CREDIT: 'recognize_collection',
  COLLECTION_RELEASE: 'release_collection',
  COLLECTION_FEE: 'recognize_collection_fee',
  EXECUTED: 'recognize_execution',
  NO_EXECUTION: 'recognize_no_execution',
  FEE: 'recognize_fee',
  BANK_CREDIT: 'register_bank_receipt',
  EXECUTION_REVERSAL: 'report_payment_reversal',
};
/** The kernel's own words. Any other error says that a command failed, or that nobody knows, and nothing about the evidence. */
const REFUSES = /^VR\d{3}$/;
/** The state does not allow it yet, or a stop holds: asked for again later. */
const LATER = new Set(['VR412', 'VR423']);
/** After a restore: the debit belongs to a payment that is not in the database again yet. */
const NOT_BACK = 'PENDING_RECONSTRUCTION';

export interface Taken {
  observation_id: string;
  assertion: Assertion;
  /** ACTED: the kernel answered. WAITS: not yet. REFUSED: it contradicts what is recorded. KEPT: nobody proved who said it. */
  outcome: 'ACTED' | 'WAITS' | 'REFUSED' | 'KEPT';
  result?: Record<string, unknown>;
  refused?: { code: string; message: string };
  /** It waits because the command failed, or because nobody knows what became of it. */
  failed?: string;
}

export interface Asked {
  taken: Taken[];
  unanswered: { provider_execution_id: string; why: string }[];
}

export interface Compared {
  statement_id: string;
  state: 'MATCHED' | 'BREAKS' | 'INCOMPLETE';
  gaps: string[];
  breaks: number;
  /** Of the breaks: lines that show the return of a payment and wait for two people to post it. */
  waiting: number;
}

export class EvidenceWorker {
  /** What the kernel would not act on yet, in the order it came. */
  readonly waiting = new Map<string, Assertion>();

  private readonly evidence: Kernel;
  private readonly recon: Kernel;
  private readonly perimeterId: string;
  private readonly accountRef: string;

  constructor(evidence: Kernel, recon: Kernel, account: { perimeter_id: string; account_ref: string }) {
    this.evidence = evidence;
    this.recon = recon;
    this.perimeterId = account.perimeter_id;
    this.accountRef = account.account_ref;
  }

  async take(observations: readonly Observation[]): Promise<Taken[]> {
    const taken: Taken[] = [];
    for (const o of observations) {
      if (o.account_ref !== this.accountRef) throw new Error('evidence about another account than the one this worker serves');
      const { observation_id } = await this.evidence.call<{ observation_id: string }>('record_observation', {
        p_source: o.source, p_message_id: o.message_id, p_assertion: o.assertion, p_perimeter_id: this.perimeterId,
        p_asset_id: o.asset_id, p_amount: o.amount, p_movement_ref: o.movement_ref,
        p_provider_execution_id: o.provider_execution_id, p_related_movement_ref: o.related_movement_ref,
        p_payer_ref: o.payer_ref, p_raw_hash: o.raw_hash, p_authenticity: o.authenticity,
      });
      taken.push(o.authenticity === 'VERIFIED' ? await this.act(observation_id, o.assertion)
        : { observation_id, assertion: o.assertion, outcome: 'KEPT' });
    }
    return taken;
  }

  /**
   * Asks the processor about every payment that was sent and has not ended, and about every one whose fee is not known: a
   * payment that cost nothing has no line in a statement that says so. One that the processor does not answer about, or
   * answers in words that the adapter cannot read, proves nothing and does not hold up the others.
   */
  async ask(adapter: Adapter): Promise<Asked> {
    const open = await this.recon.pool.query<{ id: string }>(
      `SELECT i.provider_execution_id AS id FROM vr.execution_instruction i JOIN vr.reservation r USING (reservation_id)
        WHERE i.perimeter_id = $1 AND i.dispatch_committed_at IS NOT NULL AND (i.terminal_at IS NULL OR r.fee_state = 'HELD')
        ORDER BY i.dispatch_committed_at`, [this.perimeterId]);
    const asked: Asked = { taken: [], unanswered: [] };
    for (const { id } of open.rows) {
      let answer: Answer;
      try {
        answer = await adapter.query(id);
      } catch (err) {
        asked.unanswered.push({ provider_execution_id: id, why: (err as Error).message });
        continue;
      }
      asked.taken.push(...await this.take(answer.observations));
    }
    return asked;
  }

  /** Asks the kernel again for everything that waits. */
  async retry(): Promise<Taken[]> {
    const taken: Taken[] = [];
    for (const [id, assertion] of [...this.waiting]) taken.push(await this.act(id, assertion));
    return taken;
  }

  /**
   * The lines as evidence first: a movement that nobody reported is recorded from the statement, and then they are compared.
   * It fails while a command for something that waits fails. The same statement again goes on from there.
   */
  async statement(s: StatementExport): Promise<{ taken: Taken[]; compared: Compared }> {
    if (s.account_ref !== this.accountRef) throw new Error('a statement of another account than the one this worker serves');
    const taken = await this.take(s.observations);
    const { statement_id } = await this.evidence.call<{ statement_id: string }>('record_statement', {
      p_perimeter_id: this.perimeterId, p_export_ref: s.export_ref, p_account_ref: s.account_ref, p_asset_id: s.asset_id,
      p_schema_version: s.schema_version, p_period_from: s.period_from, p_period_to: s.period_to,
      p_opening_balance: s.opening_balance, p_closing_balance: s.closing_balance, p_line_count: s.line_count,
      p_page_count: s.page_count, p_page_hashes: s.page_hashes, p_collected_at: s.collected_at,
      p_authenticity: s.authenticity, p_lines: JSON.stringify(s.lines),
    });
    const again = await this.retry();
    taken.push(...again);
    // A line whose command failed would look like a break. The same statement again asks for it once more.
    const failed = again.find((t) => t.failed);
    if (failed) throw new Error(`the statement is not compared yet: ${failed.failed}`);
    const c = await this.recon.call<Omit<Compared, 'statement_id'>>('compare_statement', [statement_id]);
    return { taken, compared: { statement_id, state: c.state, gaps: c.gaps, breaks: c.breaks, waiting: c.waiting } };
  }

  private async act(observation_id: string, assertion: Assertion): Promise<Taken> {
    try {
      const result = await this.recon.call(RECOGNISES[assertion], [observation_id]);
      if (result.outcome === NOT_BACK) this.waiting.set(observation_id, assertion);
      else this.waiting.delete(observation_id);
      return { observation_id, assertion, outcome: result.outcome === NOT_BACK ? 'WAITS' : 'ACTED', result };
    } catch (err) {
      if (!(err instanceof KernelError || err instanceof OutcomeUnknownError)) throw err;
      if (!(err instanceof KernelError && REFUSES.test(err.code))) {
        this.waiting.set(observation_id, assertion);
        return { observation_id, assertion, outcome: 'WAITS', failed: err.message };
      }
      const refused = { code: err.code, message: err.message };
      if (LATER.has(err.code)) {
        this.waiting.set(observation_id, assertion);
        return { observation_id, assertion, outcome: 'WAITS', refused };
      }
      this.waiting.delete(observation_id);
      return { observation_id, assertion, outcome: 'REFUSED', refused };
    }
  }
}
