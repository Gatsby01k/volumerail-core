// Kernel client: runs one protected vr_api command per transaction for one bound login.
//
// * A command is one message. The server runs it, commits, and answers once for both. So nothing goes over the network while the
//   command holds its locks, and a client that is slow, or has stopped, holds nobody up.
// * Identity is the PostgreSQL login (session_user); a pool serves exactly one login, so a reused
//   connection can never carry another tenant's context.
// * A book has one writer. More sessions than a few only wait for it in the server, and each has plans and memory of its own.
// * Retries on serialization failure (40001) and deadlock (40P01) repeat the SAME command with
//   the SAME identity (idempotency key, instruction id, observation id), so a retry can only
//   replay, never duplicate.
// * If the connection is lost after the command was sent, or the server breaks down, the outcome is unknown: OutcomeUnknownError
//   is thrown and the caller must repeat the same command to learn the result. It never guesses.

import pg from 'pg';
import type { Pool, PoolClient, PoolConfig } from 'pg';

export const COMMANDS = [
  // api
  'register_beneficiary', 'accept_payout', 'accept_refund', 'cancel_order', 'approve_payout', 'reject_payout',
  'payout_headroom', 'payment_status', 'merchant_position', 'merchant_work', 'merchant_fees',
  'collection_status', 'settlement_status', 'merchant_payments', 'find_payments',
  'accept_collection', 'cancel_collection', 'collection_intent_status', 'payment_figures',
  // gateway
  'commit_dispatch', 'authorize_send', 'record_dispatch_outcome', 'expire_hold', 'dispatch_work', 'close_sends',
  'dispatch_collection', 'record_collection_outcome', 'expire_collection', 'collection_work', 'check_sends',
  // evidence
  'record_observation', 'record_observations', 'record_statement', 'record_not_found',
  // reconciliation
  'recognize_prefund', 'recognize_collection', 'release_collection', 'recognize_collection_fee',
  'recognize_execution', 'recognize_no_execution', 'recognize_fee', 'register_bank_receipt', 'allocate_receipt',
  'reconstruct_dispatch', 'reconstruct_settlement', 'claim_notifications', 'report_notification',
  'report_payment_reversal', 'report_settlement_reversal', 'compare_statement', 'check_statement_coverage', 'check_overdue_work',
  'announce_late_work',
  'recognize_observation', 'open_questions', 'open_observations', 'recognize_not_received',
  // operations
  'pause_tenant', 'commit_settlement', 'apply_freeze', 'revoke_settlement_destination', 'propose_resume',
  'propose_unfreeze', 'propose_payout_limits', 'lower_payout_limits', 'disable_notification_channel',
  'withdraw_operations_proposal', 'work_queue', 'close_observation', 'close_collection',
  // finance
  'record_founder_funding', 'issue_service_invoice', 'record_invoice_payment', 'propose_invoice_reversal',
  'approve_invoice_reversal', 'propose_prefund_correction', 'approve_prefund_correction',
  'propose_collection_match', 'approve_collection_match',
  'propose_settlement_destination', 'approve_settlement_destination', 'approve_resume', 'approve_unfreeze',
  'approve_payout_limits', 'propose_settlement_batch', 'approve_settlement_batch', 'reject_settlement_batch',
  'reject_proposal', 'withdraw_finance_proposal', 'cancel_settlement_batch', 'propose_order_reconstruction',
  'approve_order_reconstruction', 'propose_batch_reconstruction', 'approve_batch_reconstruction',
  'propose_credit_note', 'approve_credit_note', 'record_credit_refund',
  'propose_payment_reversal', 'approve_payment_reversal', 'reject_reversal_evidence',
  'propose_collection_correction', 'approve_collection_correction', 'propose_fee_correction', 'approve_fee_correction',
  'propose_debit_correction', 'approve_debit_correction',
  // provisioning
  'prov_create_legal_entity', 'prov_create_party', 'prov_create_person', 'prov_create_tenant', 'prov_bind_login',
  'prov_narrow_login_scopes',
  'prov_create_perimeter', 'prov_create_servicing_book', 'prov_create_corporate_book', 'prov_advance_epoch',
  'prov_begin_recovery', 'prov_complete_recovery_inventory',
  'prov_grant_party_role', 'prov_revoke_party_role', 'prov_create_notification_channel',
  'prov_record_integration', 'prov_retire_integration', 'prov_record_revocation',
] as const;
export type Command = (typeof COMMANDS)[number];
const KNOWN = new Set<string>(COMMANDS);
const PARAM = /^p_[a-z0-9_]{1,60}$/;

export const RETRYABLE = new Set(['40001', '40P01']);

/** Sessions that a client opens at most, unless its configuration says otherwise. The commands above that wait their turn. */
export const SESSIONS = 2;

/** The database refused or failed the command; nothing was committed. */
export class KernelError extends Error {
  override name = 'KernelError';
  readonly code: string;
  readonly command: string;
  constructor(command: string, code: string, message: string, options?: { cause?: unknown }) {
    super(`${command}: ${code} ${message}`, options);
    this.code = code;
    this.command = command;
  }
}

/** The command was sent, and nobody can say whether it was committed. Repeat the same command to learn the outcome. */
export class OutcomeUnknownError extends Error {
  override name = 'OutcomeUnknownError';
  readonly command: string;
  constructor(command: string, options?: { cause?: unknown }) {
    super(`${command}: connection lost after the command was sent; outcome unknown, repeat the same command`, options);
    this.command = command;
  }
}

export type Isolation = 'READ COMMITTED' | 'REPEATABLE READ';

export interface KernelOptions {
  /** Attempts for retryable failures (40001/40P01), including the first. Default 5. */
  maxAttempts?: number;
  /** Default READ COMMITTED with explicit row locks. REPEATABLE READ exists to test retries. */
  isolation?: Isolation;
  /** Test hook: runs inside the transaction before the command. With a hook, BEGIN, the command and COMMIT are messages of their own. */
  beforeCommand?: (client: PoolClient, command: Command, attempt: number) => Promise<void>;
  /** Test hook: runs inside the transaction after the command, before COMMIT. */
  beforeCommit?: (client: PoolClient, command: Command, attempt: number) => Promise<void>;
}

export type Args = readonly unknown[] | Readonly<Record<string, unknown>>;

export class Kernel {
  readonly pool: Pool;
  readonly login: string;
  private readonly options: KernelOptions;
  private closed = false;

  constructor(config: PoolConfig & { user: string }, options: KernelOptions = {}) {
    // The level is the client's for the whole session, whatever is set for the login, the database or the server.
    const level = `-c default_transaction_isolation=${(options.isolation ?? 'READ COMMITTED').replace(' ', '\\ ')}`;
    this.pool = new pg.Pool({
      max: SESSIONS, idleTimeoutMillis: 5_000, ...config, options: config.options ? `${config.options} ${level}` : level,
    });
    // An idle client that dies (server restart, terminated backend) must not crash the process.
    this.pool.on('error', () => undefined);
    this.login = config.user;
    this.options = options;
  }

  /** Run one command in its own transaction. Returns the command's JSON (or scalar) result. */
  async call<T = Record<string, unknown>>(command: Command, args: Args = []): Promise<T> {
    if (!KNOWN.has(command)) throw new Error(`unknown kernel command ${String(command)}`);
    const { text, values } = statement(command, args);
    const maxAttempts = this.options.maxAttempts ?? 5;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.once<T>(command, text, values, attempt);
      } catch (err) {
        if (err instanceof KernelError && RETRYABLE.has(err.code) && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, Math.min(200, 5 * 2 ** attempt) + Math.random() * 10));
          continue;
        }
        throw err;
      }
    }
  }

  private async once<T>(command: Command, text: string, values: unknown[], attempt: number): Promise<T> {
    const client = await this.pool.connect().catch((err: Error) => {
      // Nothing was sent, so nothing was committed.
      throw new KernelError(command, err instanceof pg.DatabaseError ? err.code ?? 'XX000' : 'CONN', `not sent: ${err.message}`, { cause: err });
    });
    // A lost connection reaches a checked-out client twice: as the running query's error (handled
    // below) and as an 'error' event, which would crash the process if nobody listened.
    let lost: Error | undefined;
    const onError = (err: Error): void => { lost = err; };
    client.on('error', onError);
    const { beforeCommand, beforeCommit } = this.options;
    /** 'sent': what commits has left, and only its answer says whether it did. */
    let phase: 'begin' | 'hook' | 'command' | 'sent' = 'begin';
    let open = false;
    let broken: Error | undefined;
    try {
      if (!beforeCommand && !beforeCommit) {
        phase = 'sent';
        return (await client.query<{ result: T }>(text, values)).rows[0]!.result;
      }
      await client.query('BEGIN');
      open = true;
      phase = 'hook';
      await beforeCommand?.(client, command, attempt);
      phase = 'command';
      const r = await client.query<{ result: T }>(text, values);
      phase = 'hook';
      await beforeCommit?.(client, command, attempt);
      phase = 'sent';
      await client.query('COMMIT');
      return r.rows[0]!.result;
    } catch (err) {
      if (err instanceof TypeError) {
        // A value that cannot be written: a mistake of the program, and the command has not run.
        broken = err;
        throw err;
      }
      // What the server says has a class of its own. Errors of the network have codes too, and EPIPE looks like an SQLSTATE.
      const refusal = err instanceof pg.DatabaseError ? err : undefined;
      if (phase === 'sent' && (!refusal || refusal.severity === 'PANIC')) {
        // No answer came back, or the server broke down, perhaps while it wrote the commit: it may or may not have committed.
        broken = err as Error;
        throw new OutcomeUnknownError(command, { cause: err });
      }
      if (refusal && refusal.severity !== 'ERROR') {
        broken = refusal; // the session has ended with it
      } else if (open) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          broken = rollbackErr as Error;
        }
      }
      if (refusal) throw new KernelError(command, refusal.code ?? 'XX000', refusal.message, { cause: err });
      if (phase === 'hook') throw err;
      // The connection failed before COMMIT was sent: the server rolls the transaction back.
      throw new KernelError(command, 'CONN', `not committed: ${(err as Error).message}`, { cause: err });
    } finally {
      client.removeListener('error', onError);
      client.release(broken ?? lost);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }
}

/** Build `SELECT vr_api.<command>(...) AS result` with positional or named parameters. */
export function statement(command: Command, args: Args): { text: string; values: unknown[] } {
  if (Array.isArray(args)) {
    const values = [...args];
    return { text: `SELECT vr_api.${command}(${values.map((_, i) => `$${i + 1}`).join(', ')}) AS result`, values };
  }
  const entries = Object.entries(args);
  for (const [k] of entries) {
    if (!PARAM.test(k)) throw new Error(`invalid parameter name ${k}`);
  }
  return {
    text: `SELECT vr_api.${command}(${entries.map(([k], i) => `${k} => $${i + 1}`).join(', ')}) AS result`,
    values: entries.map(([, v]) => v),
  };
}
