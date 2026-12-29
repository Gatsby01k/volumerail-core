// What the sender and the evidence worker ask of an adapter of a processor, after contracts/integration.json.
//
// An adapter owns the processor's words: its requests, references, signatures, statuses and amounts (system
// architecture §8). It never says what is to happen. It says whether a request arrived, and brings evidence;
// the kernel decides what follows from it.
//
// P0 has no transport. An adapter sends through the one it is given, and only the fake processor of the tests
// is behind it.

/** The payload that authorize_send hands out. */
export interface Instruction {
  instruction_id: string;
  provider_execution_id: string;
  perimeter_id: string;
  /** Left out of a payment that was written before 0048. */
  integration?: string;
  direction: 'PAYOUT' | 'REFUND';
  amount: string;
  fee_cap: string;
  asset_id: string;
  beneficiary_digest: string;
  method: string;
  authorization_epoch: number;
  original_movement_ref: string | null;
  reissue_of_order_id?: string;
}

/** The payload that dispatch_collection hands out: a player is asked for a payment (0071). */
export interface PlayerRequest {
  intent_id: string;
  provider_execution_id: string;
  perimeter_id: string;
  integration: string;
  direction: 'COLLECTION';
  amount: string;
  asset_id: string;
  method: string;
  /** Stands for the player. Only the adapter knows who that is. */
  payer_ref: string;
  /** Until when the player may be asked. What the processor offers for it is at most as long. */
  open_until: string;
  authorization_epoch: number;
}

/**
 * Whether the processor took a request: ACKNOWLEDGED and NOT_TAKEN only by its own word about this one. An error, or
 * silence, is UNKNOWN: it may have arrived, or may still arrive. None of them proves that the payment was not executed, or
 * that the player was not asked, because the same request may have been sent before: that is evidence, and comes separately.
 */
export type Arrival = 'ACKNOWLEDGED' | 'NOT_TAKEN' | 'UNKNOWN';

export type Assertion = 'PREFUND_RECEIPT' | 'COLLECTION_CREDIT' | 'COLLECTION_RELEASE' | 'COLLECTION_FEE' | 'EXECUTED'
  | 'NO_EXECUTION' | 'FEE' | 'BANK_CREDIT' | 'EXECUTION_REVERSAL' | 'SETTLEMENT_REVERSAL';

/** One fact in the kernel's words, as record_observation takes it. */
export interface Observation {
  source: 'CALLBACK' | 'STATUS_QUERY' | 'STATEMENT' | 'BANK';
  /**
   * The adapter's own name for the message: the same for the same message, another one for another. What nobody
   * has proved never takes the name that it claims, or a forgery would hold the place of the real message.
   */
  message_id: string;
  assertion: Assertion;
  /** The processor's account that the fact is about. */
  account_ref: string;
  asset_id: string;
  amount: string | null;
  movement_ref: string | null;
  /** The payment, or the request to a player that a credit answers. Left out if it is no name that the kernel gave. */
  provider_execution_id: string | null;
  related_movement_ref: string | null;
  payer_ref: string | null;
  /** The SHA-256 of the message as it came. */
  raw_hash: string;
  authenticity: 'VERIFIED' | 'UNVERIFIED';
}

export interface StatementLine {
  movement_ref: string;
  event_type: Assertion | 'SETTLEMENT' | 'SET_ASIDE' | 'SET_ASIDE_RETURNED';
  direction: 'CREDIT' | 'DEBIT';
  amount: string;
  occurred_at: string;
  related_ref?: string;
}

/** One export of one period of one account, as record_statement takes it, and its lines as evidence. */
export interface StatementExport {
  export_ref: string;
  account_ref: string;
  asset_id: string;
  schema_version: string;
  period_from: string;
  period_to: string;
  opening_balance: string;
  closing_balance: string;
  /** What the processor says it exported, not what arrived. */
  line_count: number;
  page_count: number;
  page_hashes: string[];
  collected_at: string;
  authenticity: 'VERIFIED' | 'UNVERIFIED';
  lines: StatementLine[];
  observations: Observation[];
}

/** What the processor says of what it was asked about, or its own word that it does not know it, with the SHA-256 of that answer. By
 *  itself this proves nothing, because a request may still be on its way, but it can end a payment (0079). So whatever is neither
 *  of the two is no answer, and the adapter throws: an error, a word that it does not know, or something about another payment. */
export type Answer = { found: true; observations: Observation[] } | { found: false; raw_hash: string };

/** What an adapter throws when it cannot say something to its processor: why, for a person, and without names or numbers. Anything else that
 *  goes wrong is no reason: then nobody knows yet whether it can leave. */
export class CannotLeave extends Error {}

export interface Adapter {
  /** adapter/interface/pack, as provisioning records it. */
  readonly integration: string;
  /**
   * Why this cannot leave at all: nobody knows who is behind the digest, or the processor has no word for it. The sender asks before the kernel
   * hands anything out. Otherwise it would be in doubt from then on, with its money in flight, and nobody could show that it has never left.
   * Nothing is sent here, and null promises nothing.
   */
  obstacle(planned: Instruction | PlayerRequest): Promise<string | null>;
  /** Sends the request once. A repetition is another send, and needs another answer of authorize_send. */
  submit(instruction: Instruction): Promise<Arrival>;
  /** Asks a player for a payment, once. A repetition is another send here too, and needs another answer of dispatch_collection. */
  askPlayer(request: PlayerRequest): Promise<Arrival>;
  /** What a callback says. Nothing, if it says nothing that the kernel has a word for. */
  received(headers: Readonly<Record<string, string>>, body: string): Observation[];
  /** What the processor answers about a payment. No evidence while the payment has not ended. */
  query(providerExecutionId: string): Promise<Answer>;
  /** What the processor answers about a credit of a payer, by its reference: that the money can be used, and what was taken for
   *  it. No evidence while the money cannot be used. */
  queryCollection(movementRef: string): Promise<Answer>;
  /** What the processor answers about a request to a player: the credit of the payment, or that none will come. No evidence while the
   *  player may still pay. */
  queryRequest(providerExecutionId: string): Promise<Answer>;
  /** The export of a period, whole or not at all. */
  statement(from: string, to: string): Promise<StatementExport>;
}

export interface HttpRequest { method: 'GET' | 'POST'; path: string; body?: string }
export interface HttpAnswer { status: number; body: string }
export interface Http {
  /** One request. Rejects if no answer came: the request may have arrived. */
  request(r: HttpRequest): Promise<HttpAnswer>;
}
