// Deliberately unsafe variants of the kernel, run by scripts/unsafe-variants.ts.
//
// Each variant edits one guard (or one layered pair of guards) of the migrated kernel in a
// disposable copy of the database. Then it runs the acceptance tests that must notice:
//   killed  a probe fails; that failure is the retained counterexample;
//   held    every probe still passes, because another control keeps the property (defence in
//           depth). The variant names that control.
//
// The edits find their text in pg_get_functiondef output, which keeps the function body exactly
// as written in db/migrations. A variant whose text no longer occurs exactly once stops the run:
// the guard has changed and the variant must be reviewed with it. A grant edit gives a runtime
// group back SELECT on a whole table, as a careless later grant would. An index edit drops an index, or puts
// another one in its place, and a statistics edit lets plans expect a merchant, or an account, of average size in a table again:
// nothing becomes wrong, only slower with every day of work. A source edit changes a file of the sender, the
// evidence worker, the adapter or the report about a merchant's month in a copy of the sources, or a migration, for a probe that
// makes a new database from them.

export interface FunctionEdit {
  kind: 'function';
  /** regprocedure signature, e.g. vr_api.cancel_order(uuid) */
  fn: string;
  find: string;
  replace: string;
}

export interface PolicyEdit {
  kind: 'policy';
  table: string;
  policy: string;
  /** new USING expression */
  using: string;
}

export interface GrantEdit {
  kind: 'grant';
  /** a kernel table, e.g. vr.journal */
  table: string;
  /** the runtime group that regains SELECT on every column, e.g. vr_rt_api */
  role: string;
}

export interface IndexEdit {
  kind: 'index';
  /** an index of the kernel, e.g. vr.execution_instruction_open, that is gone */
  index: string;
  /** the index that is there in its place */
  instead?: string;
}

export interface StatisticsEdit {
  kind: 'statistics';
  /** a kernel table, e.g. vr.journal, that loses what 0051 says of its merchants */
  table: string;
  /** the column by which it is read, if that is not the merchant */
  column?: string;
}

export interface SourceEdit {
  kind: 'source';
  /** a file of the runtime, from the root of the repository, e.g. modules/execution/sender.ts; or a migration, for a probe that
   *  makes a new database of its own */
  file: string;
  find: string;
  replace: string;
}

export type Edit = FunctionEdit | PolicyEdit | GrantEdit | IndexEdit | StatisticsEdit | SourceEdit;

export interface Probe {
  file: string;
  /** the test's name, or a unique part of it */
  test: string;
  /** it writes a long history, which takes more than a tenth of the server's disk: never two of them at a time */
  large?: true;
}

export interface UnsafeVariant {
  id: string;
  title: string;
  /** the property the variant breaks */
  property: string;
  /** the foundation's own unsafe control this variant mirrors, if any */
  foundation?: string;
  edits: Edit[];
  probes: Probe[];
  expect: 'killed' | 'held';
  /** for 'held': the control that still keeps the property */
  heldBy?: string;
}

const T = {
  exceptions: 'tests/postgres/exceptions.test.ts',
  settlement: 'tests/postgres/settlement.test.ts',
  payout: 'tests/postgres/payout.test.ts',
  ledger: 'tests/postgres/ledger.test.ts',
  corporate: 'tests/postgres/corporate.test.ts',
  roles: 'tests/postgres/roles.test.ts',
  workQueue: 'tests/postgres/work-queue.test.ts',
  concurrency: 'tests/postgres/concurrency.test.ts',
  model: 'tests/postgres/model.test.ts',
  recovery: 'tests/postgres/recovery.test.ts',
  registry: 'tests/postgres/registry.test.ts',
  corrections: 'tests/postgres/corrections.test.ts',
  destinations: 'tests/postgres/destinations.test.ts',
  identities: 'tests/postgres/identities.test.ts',
  resume: 'tests/postgres/resume.test.ts',
  backing: 'tests/postgres/backing.test.ts',
  cooling: 'tests/postgres/cooling.test.ts',
  review: 'tests/postgres/review.test.ts',
  velocity: 'tests/postgres/velocity.test.ts',
  limits: 'tests/postgres/limits.test.ts',
  notifications: 'tests/postgres/notifications.test.ts',
  beneficiaryCaps: 'tests/postgres/beneficiary-caps.test.ts',
  scopes: 'tests/postgres/scopes.test.ts',
  checker: 'tests/postgres/checker.test.ts',
  batches: 'tests/postgres/batches.test.ts',
  rejection: 'tests/postgres/rejection.test.ts',
  withdrawal: 'tests/postgres/withdrawal.test.ts',
  cancellation: 'tests/postgres/cancellation.test.ts',
  epochs: 'tests/postgres/epochs.test.ts',
  settlementReceipts: 'tests/postgres/settlement-receipts.test.ts',
  accessEvents: 'tests/postgres/access-events.test.ts',
  orderReconstruction: 'tests/postgres/order-reconstruction.test.ts',
  batchReconstruction: 'tests/postgres/batch-reconstruction.test.ts',
  creditNotes: 'tests/postgres/credit-notes.test.ts',
  paymentReversals: 'tests/postgres/payment-reversals.test.ts',
  disputedReturns: 'tests/postgres/disputed-returns.test.ts',
  collectionCorrections: 'tests/postgres/collection-corrections.test.ts',
  feeCorrections: 'tests/postgres/fee-corrections.test.ts',
  debitCorrections: 'tests/postgres/debit-corrections.test.ts',
  statements: 'tests/postgres/statements.test.ts',
  lateStatements: 'tests/postgres/late-statements.test.ts',
  overdue: 'tests/postgres/overdue.test.ts',
  paymentStatus: 'tests/postgres/payment-status.test.ts',
  reissues: 'tests/postgres/reissues.test.ts',
  integrations: 'tests/postgres/integrations.test.ts',
  pendingFees: 'tests/postgres/pending-fees.test.ts',
  waitingReturns: 'tests/postgres/waiting-returns.test.ts',
  processor: 'tests/postgres/processor.test.ts',
  inbox: 'tests/postgres/inbox.test.ts',
  migrations: 'tests/postgres/migrations.test.ts',
  adapter: 'tests/contract/adapter.test.ts',
  boundedReads: 'tests/postgres/bounded-reads.test.ts',
  continued: 'tests/postgres/continued-comparison.test.ts',
  completeStatements: 'tests/postgres/complete-statements.test.ts',
  heldBooks: 'tests/postgres/held-books.test.ts',
  durability: 'tests/postgres/durability.test.ts',
  client: 'tests/unit/kernel-client.test.ts',
  worker: 'tests/unit/evidence-worker.test.ts',
  month: 'tests/unit/month-check.test.ts',
  groups: 'tests/postgres/evidence-groups.test.ts',
  position: 'tests/postgres/merchant-position.test.ts',
  home: 'tests/postgres/merchant-work.test.ts',
  fees: 'tests/postgres/merchant-fees.test.ts',
  figures: 'tests/postgres/payment-figures.test.ts',
  late: 'tests/postgres/late-work.test.ts',
  setAside: 'tests/postgres/set-aside.test.ts',
  dispatchWork: 'tests/postgres/dispatch-work.test.ts', openQuestions: 'tests/postgres/open-questions.test.ts',
  settlementReturns: 'tests/postgres/settlement-returns.test.ts',
  lists: 'tests/postgres/merchant-lists.test.ts', named: 'tests/postgres/find-payments.test.ts',
  intents: 'tests/postgres/collection-intents.test.ts', requestWork: 'tests/postgres/collection-work.test.ts',
  players: 'tests/postgres/asking-players.test.ts', unanswered: 'tests/postgres/closed-requests.test.ts',
  matched: 'tests/postgres/matched-payments.test.ts', restored: 'tests/postgres/restored-books.test.ts',
  neverArrived: 'tests/postgres/never-arrived.test.ts', sender: 'tests/unit/sender.test.ts',
} as const;

const MODEL: Probe = { file: T.model, test: 'match the abstract model step by step' };
const MODEL_OF_PLAYERS: Probe = { file: T.model, test: 'in which players pay' };
const RESTORE: Probe = { file: T.recovery, test: 'receipts rebuild surviving orders under their original identities' };
const RECONSTRUCT = 'vr_api.reconstruct_dispatch(text,uuid,uuid,uuid,uuid,text,text,bigint,text)';
// Since 0035 the dispatch that a receipt shows is recorded by one function, for a surviving order and a reconstructed one.
const REBUILD_DISPATCH = 'vr.rebuild_dispatch(uuid,uuid,text,jsonb)';
const GATE = 'vr.require_execution_open(vr.tenant,vr.book)';
// Since 0044 the gate asks for a complete statement as well; what it asked before is here.
const AUTHORITY_GATE = 'vr.require_execution_authority(vr.tenant,vr.book)';
const CORRECTION_EVIDENCE = { file: T.corrections, test: 'a correction rests on a verified statement line about the same movement' };
const APPROVE_DESTINATION = 'vr_api.approve_settlement_destination(uuid,text)';
const DESTINATION_CHANGE = { file: T.destinations, test: 'a change of destination needs its own approval' };
const NO_IDENTITY_READ = { file: T.identities, test: 'nothing a merchant or service login can read names a login or a person' };
const SERVICE_PRINCIPALS = 'Roles: "Service principals are distinct from human sessions."; corrections: "Identity mapping is '
                         + 'private."';
const APPROVE_RESUME = 'vr_api.approve_resume(uuid,text)';
const APPROVE_UNFREEZE = 'vr_api.approve_unfreeze(uuid,text)';
const UNFREEZABLE = 'vr.require_unfreezable(vr.book)';
const RESUME = { file: T.resume, test: 'a paused tenant resumes only when operations proposes' };
const RESUME_COVERS = { file: T.resume, test: 'an approval covers the tenant as proposed' };
const UNFREEZE = { file: T.resume, test: 'a frozen perimeter is unfrozen by two people over its exposure' };
const CONTROLS_IN_RECOVERY = { file: T.resume, test: 'while a recovery is open nothing resumes and no perimeter is unfrozen' };
const STALE_APPROVAL = 'Approval envelope: "Changing any sensitive target invalidates approval"';
const CONTROL_RACE = { file: T.resume, test: 'a recovery declared at the same time cannot miss each other' };
const CREATE_PERIMETER = 'vr_api.prov_create_perimeter(uuid,uuid,text,text,text,text)';
const BACKING_KIND = { file: T.backing, test: 'a perimeter says what its account reference identifies' };
const COUNT_ONCE = { file: T.backing, test: 'one external account is counted once' };
const BACKING_CAP = { file: T.backing, test: 'a reservation is limited by the accessible backing' };
const COOLING_POLICY = 'Threat model, merchant account takeover: "allowlist/cooling policy and limits; change alerts"';
const SESSION_THEFT = { file: T.cooling, test: 'session theft + changed destination' };
const PROPOSE_BATCH = 'vr_api.propose_settlement_batch(uuid,uuid,text[],timestamp with time zone,text,text,integer)';
const APPROVE_BATCH = 'vr_api.approve_settlement_batch(uuid,text)';
const COMMIT_SETTLEMENT = 'vr_api.commit_settlement(text,uuid,text)';
const TAMPERING = 'Threat model, settlement instruction tampering: "Allowlisted verified bank; batch digest; distinct reviewer"';
const ALTERED = { file: T.batches, test: 'altered batch after approval' };
const BATCH_ONCE = { file: T.batches, test: 'operations commits it once' };
const PARTIAL_RECEIPT = { file: T.batches, test: 'no batch-wide success on one receipt' };
const REJECT_PAYOUT = 'vr_api.reject_payout(uuid,text,text)';
const REJECT_BATCH = 'vr_api.reject_settlement_batch(uuid,text,text)';
const SELF_CHECK = 'Adjustment workflow: "Cannot self-check"';
const PAYOUT_REJECTED = { file: T.rejection, test: 'a checker rejects a payout under review with a reason' };
const BATCH_REJECTED = { file: T.rejection, test: 'a finance checker rejects a settlement batch proposal' };
const REJECT_PROPOSAL = 'vr_api.reject_proposal(uuid,text,text)';
const PROPOSAL_REJECTED = { file: T.rejection, test: 'a finance checker rejects any other proposal of the envelope' };
const CHECK_INDEPENDENT = 'vr.check_independent_decision()';
const TABLE_REFUSES = { file: T.rejection, test: 'the table of decisions itself refuses one by the proposal' };
const TABLE_RULE: FunctionEdit = {
  kind: 'function', fn: CHECK_INDEPENDENT,
  find: '  IF NEW.checker_person_id = v_maker THEN',
  replace: '  IF false THEN -- UNSAFE: the table records a decision by the proposal\'s maker',
};
const TABLE_RULE_HOLDS = 'the table of decisions refuses a decision whose checker is the proposal\'s maker '
                       + '(approval_consumption_independent, 0027), whichever command writes it, and reports it as the '
                       + 'same refusal (VR428)';
const WITHDRAW = 'vr.withdraw_proposal(text,uuid,text,text)';
const WITHDRAWN = { file: T.withdrawal, test: 'a maker withdraws their own proposal with a reason and its exact digest' };
const NO_AUTHORITY = { file: T.withdrawal, test: 'a withdrawal gives no authority' };
const NO_DEADLOCK = { file: T.withdrawal, test: 'a rejection or a withdrawal of a resume and its approval at the same time' };
const RESUME_RACE = 'Decisions on one proposal at the same time wait for each other: none is aborted as a deadlock, and the '
                  + 'second finds the proposal decided';
const CANCEL_BATCH = 'vr_api.cancel_settlement_batch(uuid,text,text)';
const BATCH_CANCELLED = { file: T.cancellation, test: 'any one person in finance cancels an approved batch before its commit' };
const CANCELLED_ANYWAY = { file: T.cancellation, test: 'a cancellation gives no authority' };
const CANCEL_RACE = { file: T.cancellation, test: 'a commit and a cancellation of one batch at the same time' };
const CANCELLED_WHOLE = { file: T.cancellation, test: 'the table keeps a cancellation whole and final' };
const REVOKED_AUTHORITY = 'Runbook of a pause and suspension (RB01): "Revoke undispatched authority"';
const NO_EARLY_PROMISE = 'Safe retry and authority table, a payment a merchant cancels after its commitment, forbidden action: '
                       + '"Promise cancellation or refund reserved principal early"';
const COMMITS_CANCELLED: FunctionEdit = {
  kind: 'function', fn: COMMIT_SETTLEMENT,
  find: "  IF b.state <> 'APPROVED' THEN",
  replace: "  IF b.state NOT IN ('APPROVED', 'CANCELLED') THEN -- UNSAFE: a cancelled batch commits",
};
const BATCH_DIGEST = 'vr.settlement_batch_digest(vr.approval_proposal)';
const BATCH_EPOCH = { file: T.batches, test: 'the authority epoch fences a batch proposed or approved under an older one' };
const BATCH_RESTORED = { file: T.recovery, test: 'a settlement batch proposed before the recovery settles nothing after it' };
const RESTORED_MONEY = 'Boundary between a restore and external money: "No fresh submission before gap reconstructed"';
const STOPS_LOST = { file: T.recovery, test: 'a stop recorded after the backup is lost with the primary' };
const RECONSTRUCT_SETTLEMENT = 'vr_api.reconstruct_settlement(text,uuid,uuid,text,uuid[],text[],bigint)';
const SETTLEMENT_REBUILT = { file: T.settlementReceipts, test: 'a settlement committed after the backup is rebuilt from its receipt' };
const RECEIPT_UNFUNDED = { file: T.settlementReceipts, test: 'a receipt the restored book cannot pay for yet is counted' };
const RECEIPT_CHECKED = { file: T.settlementReceipts, test: 'a receipt is checked against the backup' };
const CANCEL_RECOVERY_RACE = { file: T.settlementReceipts, test: 'a cancellation of a batch and a recovery declared at the same time' };
const ORIGINAL_KEYS = 'RB05: "Reconstruct missing identities and journals with original recognition keys"';
const POTENTIALLY_SENT = 'Recovery targets: "After restore, all post-backup receipts are treated as potentially sent"';
const NO_INVENTED_IDENTITY = 'Validation strategy: "Missing order/config … remain fail-closed pending approved reconstruction"';
const EVERY_POSITION = 'RB05: "Reconcile every affected funding/obligation position"';
const PROPOSAL_EPOCH = { file: T.epochs, test: 'after an advance no proposal made before it is approved' };
const PROPOSAL_EPOCH_RACE = { file: T.epochs, test: 'an approval and an advance at the same time cannot miss each other' };
const RECHECKED = 'Roles: "Authorization rechecks current restrictions at consumption, not only when a proposal was created"';
const BOOK_EXPOSURE = 'vr.book_exposure(uuid)';
const APPROVE_CREDIT_NOTE = 'vr_api.approve_credit_note(uuid,text)';
const CREDIT_REFUND = 'vr_api.record_credit_refund(text,uuid,text,text)';
const CREDITED = { file: T.creditNotes, test: 'two people credit a paid invoice' };
const CREDIT_SPLIT = { file: T.creditNotes, test: 'a credit takes the unpaid part first' };
const CREDIT_SCOPE = { file: T.creditNotes, test: 'an unpaid or reversed invoice is not credited' };
const CREDIT_APPROVAL = { file: T.creditNotes, test: 'the approval takes another person, the exact digest' };
const CREDIT_TABLES = { file: T.creditNotes, test: 'the tables refuse totals without their credit notes' };
const LINKED_CREDIT = 'J16: "Linked credit note; original journal retained"';
const APPROVE_REVERSAL = 'vr_api.approve_payment_reversal(uuid,text)';
const REPORT_REVERSAL = 'vr_api.report_payment_reversal(uuid)';
const MOVEMENT_REPLAY = 'vr.movement_replay(uuid,uuid,text,text,numeric,uuid)';
const MOVEMENT_NOW = 'vr.movement_now(uuid,text)';
const REVERSAL_DIGEST = 'vr.payment_reversal_digest(vr.approval_proposal)';
const RETURNED = { file: T.paymentReversals, test: 'a report opens the case, the statement confirms it' };
const RETURN_SCOPE = { file: T.paymentReversals, test: 'only what an execution took is returned' };
const RETURN_LINE = { file: T.paymentReversals, test: 'one credit line is counted once' };
const RETURN_APPROVAL = { file: T.paymentReversals, test: 'the approval takes another person, the exact digest' };
const RETURNED_REFUND = { file: T.paymentReversals, test: 'a returned refund raises the claim and keeps its budget' };
const RETURN_TABLES = { file: T.paymentReversals, test: 'the tables refuse a return without its case' };
const DISPUTED = { file: T.disputedReturns, test: 'it covers the deficit first, then the money is accessible again' };
const DISPUTED_KINDS = { file: T.disputedReturns, test: 'each debit of an execution that was recorded as an exception' };
const DISPUTED_SCOPE = { file: T.disputedReturns, test: 'a return names a disputed debit of its own execution' };
const DISPUTED_LINE = { file: T.disputedReturns, test: 'one credit line is counted once, also when the debit names no execution' };
const DISPUTED_RACE = { file: T.disputedReturns, test: 'two returns at the same time share one deficit' };
const DISPUTED_TABLES = { file: T.disputedReturns, test: 'the tables refuse a case that does not match its debit' };
const APPROVE_COLLECTION = 'vr_api.approve_collection_correction(uuid,text)';
const COLLECTION_DIGEST = 'vr.collection_correction_digest(vr.approval_proposal)';
const COLLECTION_EVIDENCE = 'vr.collection_correction_evidence(vr.collection,uuid,uuid)';
const COLLECTION_JOURNALS = 'vr.assert_collection_journals()';
const COLLECTED = { file: T.collectionCorrections, test: 'a released collection recorded too high is corrected by two people' };
const COLLECTED_LATER = { file: T.collectionCorrections, test: 'a collection that is not released is corrected up or down' };
const COLLECTED_RAISE = { file: T.collectionCorrections, test: 'a released collection is raised only with verified release evidence' };
const COLLECTED_EVIDENCE = { file: T.collectionCorrections, test: 'a correction rests on a verified statement line about the same payment' };
const COLLECTED_APPROVAL = { file: T.collectionCorrections, test: 'another person approves the exact digest, once' };
const COLLECTED_LINE = { file: T.collectionCorrections, test: 'one credit line is one fact' };
const COLLECTED_TABLES = { file: T.collectionCorrections, test: 'the tables refuse a collection that does not match its journals' };
const RELEASE_EVIDENCE = 'J03 collection release: "Independent matching/accessibility evidence"';
const ORIGINAL_PAYER = 'Proof of refunds: "The proof recognizes eligibility only from a matching accessible credit fact with '
                     + 'the original payer binding"';
const APPROVE_FEE = 'vr_api.approve_fee_correction(uuid,text)';
const FEE_DIGEST = 'vr.fee_correction_digest(vr.approval_proposal)';
const FEE_EVIDENCE = 'vr.check_fee_evidence(vr.fee_correction,vr.observation)';
const FEE_EXCEPTION = 'vr.fee_exception(vr.fee_correction,numeric)';
const SAME_DEBIT = 'vr.require_same_debit(vr.external_movement,vr.observation)';
const FEE_LOWERED = { file: T.feeCorrections, test: 'the fee of a payment recorded too high is corrected by two people' };
const FEE_RAISED = { file: T.feeCorrections, test: 'a fee recorded too low takes back its released cap' };
const FEE_SPENT = { file: T.feeCorrections, test: 'a fee is corrected within its cap also when the released cap was spent' };
const FEE_ABOUT = { file: T.feeCorrections, test: 'a correction rests on a verified statement line about the same fee' };
const FEE_APPROVAL = { file: T.feeCorrections, test: 'another person approves the exact digest, once' };
const FEE_KNOWN = { file: T.feeCorrections, test: 'two people approve an exception knowingly' };
const DEBIT_LINE = { file: T.feeCorrections, test: 'one debit line is one fact' };
const FEE_TABLES = { file: T.feeCorrections, test: 'the tables refuse a fee that does not match its journals' };
const APPROVE_DEBIT = 'vr_api.approve_debit_correction(uuid,text)';
const DEBIT_DIGEST = 'vr.debit_correction_digest(vr.approval_proposal)';
const DEBIT_EVIDENCE = 'vr.check_debit_evidence(vr.debit_correction,vr.observation)';
const DEBIT_OUTCOME = 'vr.debit_outcome(vr.debit_correction,vr.observation)';
const DEBIT_TAKEN_BACK = { file: T.debitCorrections, test: 'a payment whose debit was another amount than ordered is not executed by it' };
const DEBIT_EXECUTES = { file: T.debitCorrections, test: 'a payment whose debit was reported wrong first is executed' };
const DEBIT_SECOND = { file: T.debitCorrections, test: 'a line that was taken for the execution is corrected away' };
const DEBIT_REFUND = { file: T.debitCorrections, test: 'evidence decides a payment whose execution was taken back' };
const DEBIT_ABOUT = { file: T.debitCorrections, test: 'a correction rests on a verified statement line about the same debit' };
const DEBIT_APPROVAL = { file: T.debitCorrections, test: 'another person approves the exact digest, once' };
const DEBIT_KNOWN = { file: T.debitCorrections, test: 'two people approve an execution knowingly' };
const DEBIT_RETURNED = { file: T.debitCorrections, test: 'a debit with a return is not corrected' };
const DEBIT_TABLES = { file: T.debitCorrections, test: 'the tables refuse an execution that its journal and its debit do not show' };
// The statement of a period and its reconciliation (0043).
const STATEMENT_BREAKS = { file: T.statements, test: 'a line that the books do not have, or have otherwise, is a break' };
const STATEMENT_MISSING = { file: T.statements, test: 'a recorded movement that no statement shows is missing' };
const STATEMENT_HOLES = { file: T.statements, test: 'a statement with a hole is incomplete, whatever its lines say' };
const STATEMENT_VERSIONS = { file: T.statements, test: 'another export of a period replaces its statement' };
const STATEMENT_SETTLED = { file: T.statements, test: 'a settlement leaves the account by lines that name it' };
const STATEMENT_CORRECTED = { file: T.statements, test: 'the books are compared as they are after every correction' };
const STATEMENT_EXPOSED = { file: T.statements, test: 'whoever lifts a freeze sees how far the statements match' };
const STATEMENT_RECORDS = { file: T.statements, test: 'evidence records an export, reconciliation compares it' };
const STATEMENT_TABLES = { file: T.statements, test: 'the tables refuse lines and breaks that their headers do not count' };
const FEE_KEY = 'J08: "Evidence-linked processor charge, recognition key distinct from principal"';
const FEE_DEFICIT = 'Financial specification: "Protected available accounts stay nonnegative. A factual external deficit is not '
                  + 'erased by rejecting a journal; it is represented in the exception model."';
const RECOVERY_CLAIM = 'Financial specification: "first debit discharges the intended entitlement; additional debit is an '
                     + 'exception/recovery claim under contract"';
const REVERSAL_STATES = 'State machines, Reversal: "REPORTED → VALIDATING → POSTED or REJECTED_EVIDENCE"';
const ONE_LINE = 'Financial specification: "recorded once per **distinct external financial line**"';
const TYPED_COMMANDS = 'Durable contracts: "Financial changes are typed commands, not a generic balance editor"';
const EXPOSURE_NAMES = { file: T.resume, test: 'the exposure names the settlement destination, the payout limits and the approved batches' };
const SHOWN = 'Approval envelope: "Checkers see exact destination, amount, reason and exposure, not a vague \'approve '
            + 'action\' screen"';
const TENANT_EXPOSURE = 'vr.tenant_exposure(uuid)';
const ROLE_EXPOSURE = 'vr.role_exposure(uuid,text,text,timestamp with time zone)';
const ACCESS_SHOWN = { file: T.resume, test: 'the exposure names the party roles, the api logins and the notification channels' };
const SCOPE_VERIFIED = 'Runbook of a compromise (RB06): "replace credentials and verify scope/limits and reconciliation '
                     + 'before resuming"';
const AWAITS_RESUME = 'vr.awaits_recovery_resume(vr.tenant)';
const NOTHING_SENT = { file: T.recovery, test: 'a restored tenant sends no notification before it resumes' };
const CLAIM_RACE = { file: T.recovery, test: 'a claim of notifications or a new tenant and a recovery declared at the same time' };
const ONE_BY_ONE = 'Failure table, recovery from a backup: "New epoch, disabled execution, external replay/reconciliation, '
                 + 'account-by-account release"';
const PER_ACCOUNT = 'RB05: "Obtain finance/security check and per-account resume"';
const CREATE_TENANT = 'vr_api.prov_create_tenant(text,text,uuid)';
const APPEND_ROLE = 'vr.append_role_version(uuid,text,text,text,timestamp with time zone,timestamp with time zone,text,text,text)';
const ROLE_TENANTS = 'vr.role_tenants(uuid,text,text)';
const BIND_LOGIN = 'vr_api.prov_bind_login(name,uuid,text,uuid,text[])';
const NARROW_LOGIN = 'vr_api.prov_narrow_login_scopes(name,text[])';
const CHANGE_ALERTS = 'Threat model, merchant account takeover: "change alerts"';
const ROLE_TOLD = { file: T.accessEvents, test: 'a change of a party role is told once to each tenant it concerns' };
const LOGIN_TOLD = { file: T.accessEvents, test: 'an api login bound to a tenant and each narrowing of its scopes is told' };
const CREATION_RACE = { file: T.accessEvents, test: 'a tenant or a perimeter in creation and a role change at the same time' };
const PROPOSE_RECONSTRUCTION =
  'vr_api.propose_order_reconstruction(uuid,text,text,text,text,text,text,text,text,integer,uuid)';
const APPROVE_RECONSTRUCTION = 'vr_api.approve_order_reconstruction(uuid,text)';
const TAKE_BACK = 'vr.withdraw_debits(uuid,vr.recovery_receipt)';
const UNEXPLAINED = 'vr.unexplained_debits(vr.recovery_receipt)';
const MISSING_ORDER = 'vr.require_missing_order(vr.recovery_receipt)';
const DEBIT_EXCEPTION = 'vr.external_debit_exception(uuid,uuid,numeric,text,text,uuid,uuid,timestamptz)';
const LINKED_CORRECTION = 'Posting: "Correction means a linked reversing journal and corrected journal; both retain original event time and '
                        + 'actual recorded time"';
const RECONSTRUCTION_DIGEST = 'vr.reconstruction_digest(vr.approval_proposal)';
const AWAIT_RECONSTRUCTION = 'vr.await_reconstruction(vr.book,vr.observation)';
const RECOGNIZE_EXECUTION = 'vr_api.recognize_execution(uuid)';
const RECOGNIZE_FEE = 'vr_api.recognize_fee(uuid)';
const ORDER_REBUILT = { file: T.orderReconstruction, test: 'payouts and a refund accepted after the backup come back' };
const FACTS = { file: T.orderReconstruction, test: 'only facts that give the receipt\'s digest are taken' };
const ENVELOPE = { file: T.orderReconstruction, test: 'one person proposes and another approves, once' };
const RESTED_ON = { file: T.orderReconstruction, test: 'what the order rested on must be in the ledger again' };
const WAITS = { file: T.orderReconstruction, test: 'a debit waits while its order may come back' };
const EXACT = { file: T.orderReconstruction, test: 'the perimeter is unfrozen when the ledger holds exactly what each receipt' };
const BOOKED = { file: T.orderReconstruction, test: 'a debit that was booked as an unexplained one before the recovery' };
const MONEY_BACK = { file: T.orderReconstruction, test: 'its money is there for its order again' };
const DECIDED_SINCE = { file: T.orderReconstruction, test: 'what two people have decided about it since stays' };
const ONLY_ITS_NAME = { file: T.orderReconstruction, test: 'only what has the name that the receipt gives' };
const STATEMENT_MEANWHILE = { file: T.orderReconstruction, test: 'a report that may still change waits for the statement' };
const RECONSTRUCTION_RACE = { file: T.orderReconstruction, test: 'evidence and an approval at the same time cannot miss each other' };
const MISSING_FACTS = 'Recovery targets: "recovery may require reconstructing missing facts from provider statements, '
                    + 'merchant records and immutable dispatch receipts"';
const ADJUSTMENT = 'Adjustment workflow: "No freeform balance overwrite; two distinct actors; digest/expiry/single use"';
const FAIL_CLOSED = 'Validation strategy: "Missing order/config, lost receipt history, key loss and cloud restore remain '
                  + 'fail-closed pending approved reconstruction and full drill"';
const ONE_DECISION = 'the primary key of approval_consumption, one decision per proposal, refuses the second decision, and '
                   + 'the command reports it as the same refusal (VR409)';
const PROPOSE_BATCH_RECONSTRUCTION = 'vr_api.propose_batch_reconstruction(uuid,uuid,timestamp with time zone,text,text,uuid,'
                                   + 'timestamp with time zone,text,text,integer)';
const APPROVE_BATCH_RECONSTRUCTION = 'vr_api.approve_batch_reconstruction(uuid,text)';
const BATCH_RECONSTRUCTION_DIGEST = 'vr.batch_reconstruction_digest(vr.approval_proposal)';
const REQUIRE_MISSING_BATCH = 'vr.require_missing_batch(vr.recovery_receipt)';
const RECEIPT_BATCH_HELD = 'vr.receipt_batch_held(vr.recovery_receipt)';
const BATCH_DECIDABLE = 'vr.require_batch_decidable(vr.approval_proposal)';
const REBUILD_SETTLEMENT = 'vr.rebuild_settlement(uuid,vr.book,uuid,uuid[],text,jsonb)';
const BATCH_REBUILT = { file: T.batchReconstruction, test: 'a batch approved and committed after the backup comes back' };
const BATCH_FACTS = { file: T.batchReconstruction, test: 'only facts that give the receipt\'s digest are taken' };
const BATCH_ENVELOPE = { file: T.batchReconstruction, test: 'one person proposes and another approves, once' };
const BATCH_RESTED_ON = { file: T.batchReconstruction, test: 'what the batch rested on must be in the ledger again' };
const UNDECIDED = { file: T.batchReconstruction, test: 'a batch proposal that the backup holds is decided by nobody' };
const DECISION_RACE = { file: T.batchReconstruction, test: 'a rejection or a withdrawal of a batch proposal and a recovery' };
const EXACT_BATCH = { file: T.batchReconstruction, test: 'the perimeter is unfrozen only when the ledger holds exactly' };
const COOLS_FROM_APPROVAL = { file: T.cooling, test: 'a replacement waits the book\'s cooling period from its approval' };
const BOOK_COOLING = { file: T.cooling, test: 'the cooling period is the book\'s' };
const REVIEW_POLICY = 'Payout workflow: "high-value/new beneficiary per policy requires checker and challenge tied to digest"';
const INDEPENDENT = 'Roles: "cannot approve their own high-impact proposal"; "two logins belonging to the same person do not '
                  + 'constitute independent approval"';
const APPROVE_PAYOUT = 'vr_api.approve_payout(uuid,text)';
const ACCEPT_PAYOUT = 'vr_api.accept_payout(text,text,uuid,text,text,uuid,integer,uuid)';
const ACCEPT_REFUND = 'vr_api.accept_refund(text,text,uuid,text,text,integer,uuid)';
const PAYOUT_THEFT = { file: T.review, test: 'session theft + new beneficiary' };
const EXACT_DIGEST = { file: T.review, test: 'the checker approves the exact instruction digest' };
const STAYS_NEW = { file: T.review, test: 'a beneficiary stays new until a checker approves a payout to it' };
const COMPARE_STATEMENT = 'vr_api.compare_statement(uuid)';
const COMPARE_WITH_BOOKS = 'vr.compare_with_books(vr.statement)';
const RECORD_STATEMENT = 'vr_api.record_statement(uuid,text,text,text,text,timestamp with time zone,timestamp with time zone,'
                       + 'text,text,integer,integer,text[],timestamp with time zone,text,jsonb)';
const STATEMENT_GAPS_FN = 'vr.statement_gaps(vr.statement)';
const STATEMENT_BREAKS_FN = 'vr.statement_breaks(vr.statement,text[],text[])';
const NOT_SHOWN = 'vr.not_shown(vr.statement)';
const COMPARISON_THAT_HOLDS = 'vr.comparison_that_holds(vr.statement)';
const WHOLE_STATEMENT = 'Financial specification: "Validate opening + credits - debits = closing in provider-native units; '
                      + 'detect missing intervals, changed pages and duplicate IDs"';
const CHECKSUM = 'Financial specification: "File checksum alone does not establish completeness"';
const NO_TOLERANCE = 'Financial specification: "Match on processor account/reference/currency/amount/direction and event type, '
                   + 'not amount alone. Tolerance for principal is zero"';
const MISSING_EVIDENCE = 'Financial specification: "Missing or conflicting material evidence freezes new outgoing instructions '
                       + 'in that funding perimeter while reconciliation continues"';
const NOT_ALL_MATCHED = 'Screens, reconciliation: "Incomplete export cannot show \'all matched\'"';
const COVERAGE_PAUSES = 'P3, failures: "missed coverage and unmatched money trigger defined pauses"';
const EVERY_PERIOD = 'Operational controls: "ingest every available statement period within one business day"';
const SOURCE_COVERAGE = 'Operational controls: "source coverage and overdue settlement matter as much as HTTP uptime"';
const DATABASE_TIME = 'Data model: "Use database time for lease/deadline checks"';
const OTHER_CLOCKS = 'Data model: "client wall clocks never order financial truth"';
const COVERAGE = 'vr.statement_coverage(vr.book,timestamp with time zone)';
const STATEMENT_CHAIN = 'vr.statement_chain(uuid)';
const RAISE_GATE = 'vr.require_raise_open(vr.tenant,vr.book,text[])';
const COVERAGE_NEWS = 'vr.coverage_is_news(uuid,text,timestamp with time zone,timestamp with time zone)';
const CHECK_COVERAGE = 'vr_api.check_statement_coverage()';
const PAST_STOP = { file: T.lateStatements, test: 'past the stop nothing new goes out, by any command' };
const ONLY_COMPLETE = { file: T.lateStatements, test: 'only complete statements count, one after another' };
const LEAVES_HOLE = { file: T.lateStatements, test: 'a shorter export of an earlier period leaves a hole' };
const FIRST_MOVEMENT = { file: T.lateStatements, test: 'without any statement the time counts from the first movement' };
const GO_ON_LONGER = { file: T.lateStatements, test: 'two people let a book go on without a statement for longer' };
const TOLD_ONCE = { file: T.lateStatements, test: 'each change is announced once' };
const OWN_BOOKS = { file: T.lateStatements, test: 'reconciliation checks the books of its own tenant' };
const WAITS_TOO_LONG = 'Operational controls: "Queue backlog, unknown-value ageing, source coverage and overdue settlement '
                     + 'matter as much as HTTP uptime"';
const UNKNOWN_AGE = 'Operational controls: "Unknown payout age >5 minutes is a proposed investigation trigger, not a '
                  + 'declaration of failure"';
const OVERDUE_RESIDUAL = 'Screens, merchant settlement: "Partial receipt shows remaining amount; no batch-wide success on one '
                       + 'receipt; overdue residual value"';
const OVERDUE_WORK = 'vr.overdue_work(uuid,timestamp with time zone,integer)';
const CHANNEL_BACKLOG = 'vr.channel_backlog(uuid,uuid,timestamp with time zone,integer)';
const BACKLOG_NEWS = 'vr.backlog_is_news(uuid,text,integer)';
const CHECK_OVERDUE = 'vr_api.check_overdue_work(integer,integer,integer)';
const NO_RESULT = { file: T.overdue, test: 'a payment without a result is announced once' };
const WAITS_AGAIN = { file: T.overdue, test: 'a payment whose execution was taken back waits again' };
const RESULT_RACE = { file: T.overdue, test: 'a result that comes while the check runs is not followed by an alert' };
const EXPIRED_HOLD = { file: T.overdue, test: 'a hold that expired and was not released is announced' };
const PAST_DUE = { file: T.overdue, test: 'a settlement past its due time is announced with what remains' };
const SO_MANY = { file: T.overdue, test: 'one check announces at most so many' };
const FALLS_BEHIND = { file: T.overdue, test: 'a channel that falls behind is announced once' };
const CHANNEL_RACE = { file: T.overdue, test: 'two checks at once announce one change of a channel' };
const OWN_ALERTS = { file: T.overdue, test: 'only the reconciliation login of a tenant checks' };
const NO_RETRY = 'Public API: "the UI must not show unqualified failure or retry permission"';
const LATE_DEBIT = 'Public API: "An external debit after a prior no-execution certificate preserves historical state but '
                 + 'forces reconciliation CONFLICT, an exception reference and a clear next action"';
const ANSWERED_APART = 'Public API: "Merchant-facing payment exposes immutable requested money, distinct observed principal '
                     + 'debit"';
const ONE_GREEN = 'State machines: "a payment is not reduced to one misleading green status"';
const NO_REISSUE = 'Major workflows, unknown execution: "manual reissue blocked without proof"';
const SURFACED = 'Merchant-visible exceptions: "an API view must surface the conflict"';
const MATCH_CLEARS = 'Money and obligation flows, payout: "independent record matching clears reconciliation; legal '
                   + 'finality remains method-specific"';
const PROVIDER_INTERNALS = 'Public API: "Detailed provider internals are an authenticated diagnostic view"';
const PAYMENT_STATUS = 'vr_api.payment_status(uuid)';
const PAYMENT_VIEW = 'vr.payment_view(uuid,uuid,timestamp with time zone)';
const PAYMENT_ACCOUNTS = 'vr.payment_accounts(vr.execution_instruction)';
const PAYMENT_ACCOUNT = 'vr.payment_account(vr.execution_instruction,uuid)';
const PAYMENT_MOVEMENTS = 'vr.payment_movements(vr.execution_instruction,uuid,timestamp with time zone,timestamp with time zone)';
const PAYMENT_CLAIMS = 'vr.payment_claims(vr.execution_instruction,uuid,text[],boolean,timestamp with time zone)';
const PAYMENT_RECEIPT = 'vr.payment_receipt_contradicts(vr.execution_instruction)';
const PAYMENT_INCIDENTS = 'vr.payment_incidents(vr.execution_instruction,uuid[],boolean)';
const FOLLOW_STATEMENTS = 'vr.follow_statements(uuid,uuid,timestamp with time zone)';
const FOLLOW_STATEMENT = 'vr.follow_statement()';
const STATEMENTS_COMPLETE = 'vr.statements_complete(uuid)';
const WHOLE_LIFE = { file: T.paymentStatus, test: 'one payout from its review to its match' };
const AFTER_PROOF = { file: T.paymentStatus, test: 'a payment proven not executed may be paid again at once' };
const NOBODY_DECIDED = { file: T.paymentStatus, test: 'evidence that nobody decided takes the permission' };
const ELSEWHERE = { file: T.paymentStatus, test: 'a debit under the payment\'s name on another account of the merchant' };
const UNNAMED_LINES = { file: T.paymentStatus, test: 'where a statement does not say which payment a line is about' };
const OTHERWISE_HEARD = { file: T.paymentStatus, test: 'evidence that says something else than the books is not decided' };
const OTHER_CLOCK = { file: T.paymentStatus, test: 'a debit without a name can be on a statement that ended just before' };
const FOR_NOBODY = { file: T.paymentStatus, test: 'a debit that the books hold for nobody is the payment\'s' };
const LATE_RESULT = { file: T.paymentStatus, test: 'a result that is recognised after the statements should have shown it' };
const NEVER_SENT = { file: T.paymentStatus, test: 'a payment that never went out may be paid again once it is over' };
const DISPUTED_MONEY = { file: T.paymentStatus, test: 'money that nobody ordered is disputed until it is corrected' };
const SHOWN_OTHERWISE = { file: T.paymentStatus, test: 'a complete statement that shows a payment otherwise is a conflict' };
const CALLED_NOT_EXECUTED = { file: T.paymentStatus, test: 'an executed payment that the processor calls not executed' };
const NOT_WHOLE = { file: T.paymentStatus, test: 'a statement that is not compared, not verified' };
const BEHIND_HOLE = { file: T.paymentStatus, test: 'a statement behind a hole proves nothing' };
const CAME_BACK = { file: T.paymentStatus, test: 'a payout that came back is paid again only when all of it did' };
const REFUND_AGAIN = { file: T.paymentStatus, test: 'a refund that was not executed is made again' };
const WHO_ASKS = { file: T.paymentStatus, test: 'only a key of the merchant that may read asks' };
const RESTORED_ANSWER = { file: T.paymentStatus, test: 'after a restore nothing is said before the resume' };
const ONE_MOMENT = { file: T.paymentStatus, test: 'the answer waits for no recognition' };
const WITH_FEE = { file: T.paymentStatus, test: 'a debit without a name can hold the fee of its payment too' };
const FORGOTTEN = { file: T.paymentStatus, test: 'after a restore the books lack what the lost primary heard' };
const LOST_TIME = { file: T.paymentStatus, test: 'a debit without a name on a statement of the time that a restore lost' };
const RESTORED_AT = 'vr.payment_restored_at(vr.execution_instruction)';
const NO_REFUND_REISSUE = 'Money and obligation flows, refund: "unknown refund cannot be reissued as a new payout"';
const OLD_ORDERS = 'Migration, quarantine of old exposure: "No reissue of old unknown orders"';
const NEXT_STEP = 'Major workflows, unknown execution: "explicit next action and owner"';
const COMMIT_DISPATCH = 'vr_api.commit_dispatch(uuid,text)';
const AUTHORIZE_SEND = 'vr_api.authorize_send(uuid,text)';
const REQUIRE_REISSUE = 'vr.require_reissue(uuid,vr.book,uuid,uuid)';
const PAYMENT_ATTEMPTS = 'vr.payment_attempts(uuid,uuid)';
const PAYMENT_LOST = 'vr.payment_lost(uuid,uuid)';
const PAID_ALREADY = 'vr.perhaps_paid_already(uuid,text,numeric,vr.beneficiary_version)';
const REFUND_PAID_ALREADY = 'vr.refund_perhaps_paid_already(uuid,text,numeric,uuid)';
const PAYMENT_ANSWER = 'vr.payment_answer(uuid,uuid,timestamp with time zone)';
const INSTRUCTION_PAYLOAD = 'vr.instruction_payload(uuid,uuid,uuid,text,numeric,numeric,text,text,text,bigint,text,uuid,'
                          + 'text)';
const CREATE_ORDER = 'vr.create_order(uuid,vr.book,text,text,numeric,numeric,text,integer,vr.beneficiary_version,vr.collection,'
                   + 'bigint,uuid)';
const RECORD_ORDER = 'vr.record_order(uuid,vr.book,uuid,uuid,uuid,text,text,numeric,numeric,text,timestamp with time zone,'
                   + 'vr.beneficiary_version,vr.collection,bigint,text,uuid,text)';
const AFTER_THE_PROOF = { file: T.reissues, test: 'a payment that waits or was sent is not paid again before the proof' };
const OVERTAKEN = { file: T.reissues, test: 'a debit of the first payment that is heard before the second one goes out stops it' };
const IN_HAND = { file: T.reissues, test: 'a send that its sender still has in hand is answered again' };
const ONE_DEBT = { file: T.reissues, test: 'the attempts are one debt, whichever of them is named' };
const ITS_KIND = { file: T.reissues, test: 'a payment pays one of its own book and direction again' };
const SAME_REQUEST = { file: T.reissues, test: 'the same request is answered again, and the same key with another payment' };
const ONE_AT_A_TIME = { file: T.reissues, test: 'requests at the same time: one pays the debt again' };
const LOOKS_ALIKE = { file: T.reissues, test: 'an equal payout to the same destination waits for a checker' };
const LATE_WORD = { file: T.reissues, test: 'a debit that is heard after the proof counts like a payment on its way' };
const NOT_HIDDEN = { file: T.reissues, test: 'a payment that names an old failed one does not hide' };
const UNKNOWN_REFUND = { file: T.reissues, test: 'an unknown refund is not sent again' };
const REFUNDS_COUNTED = 'Proof of refunds: "The original payment aggregate counts every active refund allocation, including unknown and '
  + 'executed refunds"';
const REFUND_GIVEN_BACK = 'Proof of refunds: "It releases an allocation once after pre-dispatch cancellation or verified no-future-execution '
  + 'closure"';
const LOST_REISSUE = { file: T.reissues, test: 'a lost reissue comes back only with the first attempt' };
const FIRST_LOST = { file: T.reissues, test: 'a first attempt that was never sent stays lost' };

// What is known of a processor (0048).
const HARD_DENIAL = 'Safe retry and authority table: "UNKNOWN is a hard denial of any operation relying on that guarantee."';
const BLIND_RESEND = 'Safe retry and authority table, forbidden: "Blind POST resend, time-based failure or hold release"';
const RESEND_WINDOW = 'Safe retry and authority table: "optionally resend identical payload/identity within verified contract '
                    + 'window"';
const GENERIC_REJECTION = 'Safe retry and authority table, forbidden: "Taking a generic HTTP 4xx or cancellation acknowledgement '
                        + 'as that guarantee"';
const ANY_REPORT = 'Execution protocol, T4: "`ACCEPTED`/HTTP 200 cannot trigger principal discharge."';
const LATER_SUCCESS = 'Safe retry and authority table: "Preserve evidence, freeze, investigate external breach/possible '
                    + 'duplicate"';
const RECOGNIZE_ONCE = 'Safe retry and authority table, provider completed: "Recognize once from trusted query/evidence; '
                     + 'reconcile"';
const ITS_TUPLE = 'Integration boundary: "Existing orders retain their tuple."';
const ROUTE_REMOVED = 'Integration boundary: "Removing a route prevents new instructions while old evidence/query handlers '
                    + 'remain readable."';
const SILENCE = 'Provider answers: "silence is never approval"';
const GUARANTEE_ANSWERS = 'vr.guarantee_answers(jsonb)';
const INTEGRATION_OF = 'vr.integration_of(uuid,text,text)';
const IN_FORCE = 'vr.integration_in_force(uuid)';
const GUARANTEED = 'vr.guaranteed(vr.execution_instruction,text)';
const BIND_INTEGRATION = 'vr.bind_instruction_integration()';
const UNIQUE_REFERENCE = 'vr.require_unique_reference()';
const APPEND_VERSION = 'vr.append_integration_version(vr.integration_version)';
const INTEGRATION_FACTS = 'vr.integration_facts(vr.integration_version)';
const LOCK_FUND_HOLDER = 'vr.lock_fund_holder(uuid)';
const RECORD_INTEGRATION = 'vr_api.prov_record_integration(uuid,text,text,boolean,jsonb,integer,text)';
const RECOGNIZE_NO_EXECUTION = 'vr_api.recognize_no_execution(uuid)';
const ALL_OUTGOING = { file: T.integrations, test: 'nothing goes out, by any command, unless fees are known to have a bound' };
const NO_RECORD = { file: T.integrations, test: 'without a record of the processor nothing goes out' };
const OWN_REFERENCE = { file: T.integrations, test: 'no command records a movement whose reference may not be its own' };
const ONE_SENDER = { file: T.integrations, test: 'a request is handed out for one send' };
const SENT_AGAIN = { file: T.integrations, test: 'under the guarantee the same request goes out again' };
const REPORTED_SEND = { file: T.integrations, test: 'what was reported of a send is not handed out as the first one again' };
const FIRST_IN_HAND = { file: T.integrations, test: 'the sender of the first request gets it again only while nobody else' };
const SENT_BEFORE = { file: T.integrations, test: 'a send that was authorised before 0048 is the first one' };
const STOPPED_IN_HAND = { file: T.integrations, test: 'a stop holds for a send whose sender still has it in hand' };
const FINAL_REJECTION = { file: T.integrations, test: 'a rejection releases the hold only if it is known to be final' };
const FINAL_EXECUTION = { file: T.integrations, test: 'a callback or a query executes a payment only if it is known to be final' };
const LINE_MISSED = { file: T.integrations, test: 'a statement counts as complete only if a missing line of it would be noticed' };
const NO_OTHER = { file: T.integrations, test: 'it goes out through no other' };
const OWN_ANSWERS = { file: T.integrations, test: 'what was sent follows what is known of its own integration today' };
const ONE_CURRENCY = { file: T.integrations, test: 'a record holds for one processor and one currency' };
const ONLY_TRUE = { file: T.integrations, test: 'only what can be true is recorded' };
const SENDS_APART = { file: T.integrations, test: 'its versions and the sends are only ever added to' };
const TENANTS_HEAR = { file: T.integrations, test: 'every tenant with an account at that processor in that currency hears' };
const CHANGE_WAITS = { file: T.integrations, test: 'a change waits for what is on its way out' };
const RESTORED_RECEIPT = { file: T.integrations, test: 'the receipt names it, the digest proves it' };
const HAS_MOVED = { file: T.integrations, test: 'what the books have stops the dispatch and every send' };
const SAID_TO_MOVE = { file: T.integrations, test: 'a report is enough, verified or not' };
// The fee of a collection that is still pending (0049).
const ABOVE_ENTITLEMENT = 'Financial specification: "Unexpected fee, reversal or chargeback above usable entitlement: record '
                        + 'actual fact to a designated deficit/exception account with provenance"';
const PROCESSOR_DEBIT = 'Journals, J04: "Actual processor debit; this is not VolumeRail corporate processing expense"';
const INDEPENDENT_RELEASE = 'Journals, J03: "Independent matching/accessibility evidence"';
const NOT_DELETED = 'Financial specification: "Reversals are not deletes."';
const STALE_FEE = 'Approval envelope: "Changing any sensitive target invalidates approval."';
const PENDING_MONEY = 'vr.pending_money(vr.collection)';
const FEE_KIND = 'vr.collection_fee_kind(vr.fee_correction,numeric)';
const RELEASE = 'vr_api.release_collection(uuid)';
const FEE_IN_FORCE = 'vr.fee_in_force(uuid,text,integer)';
const ASSERT_PENDING_FEE = 'vr.assert_pending_fee()';
const PENDING_FEE = { file: T.pendingFees, test: 'is taken from its pending money, stops nothing' };
const OWN_PENDING = { file: T.pendingFees, test: 'takes the available money first' };
const CORRECTED_WHERE_IT_STANDS = { file: T.pendingFees, test: 'is corrected where it stands' };
const CORRECTED_AFTER_RELEASE = { file: T.pendingFees, test: 'is corrected after the release like every other fee' };
const STALE_AFTER_RELEASE = { file: T.pendingFees, test: 'a correction that two people saw before the release' };
const NOT_BELOW_ITS_FEES = { file: T.pendingFees, test: 'a collection is corrected with its fee on it, but not below it' };
const PENDING_AT_COMMIT = { file: T.pendingFees, test: 'is checked at COMMIT, whoever writes it' };

// The return of a payment that two people still have to post (0050).
const CONFLICTING_EVIDENCE = 'Financial specification: "Missing or conflicting material evidence freezes new outgoing '
                           + 'instructions in that funding perimeter while reconciliation continues"';
const TWO_DECIDE = 'State machines: "REPORTED → VALIDATING → POSTED or REJECTED_EVIDENCE"';
const RETURN_WAITS = 'vr.return_waits(uuid,vr.statement_line)';
const REJECT_RETURN = 'vr_api.reject_reversal_evidence(uuid,text)';
const WAITING_RETURN = { file: T.waitingReturns, test: 'stops nothing and is shown until they have posted it' };
const EXACT_LINE = { file: T.waitingReturns, test: 'only the line that the case explains exactly waits' };
const REJECTED_RETURN = { file: T.waitingReturns, test: 'stops the book when finance rejects its evidence, once' };

// The sender, the adapter of the fake processor and the evidence worker: sources, not functions of the database.
const SENDER = 'modules/execution/sender.ts';
const SENT_IS_HELD = 'Reservations: "A **dispatch-committed** or unknown payment reservation never expires because a lease or SLA expires"';
const WORKER = 'modules/execution/evidence.ts';
const ADAPTER = 'adapters/fake-processor/v1.ts';
const STALE_PROCESS = 'Network boundary: "Database fencing prevents a stale process from committing a new dispatch; it cannot '
                    + 'retract bytes already in flight or force a provider to honor an internal epoch."';
const DISPATCH_RECEIPT = 'Recovery: "Before any live provider call, the gateway must obtain an independent durable dispatch '
                       + 'receipt"';
const SENT_PERHAPS = 'Recovery: "After restore, all post-backup receipts are treated as potentially sent."';
const AUTHENTICATED = 'Execution protocol, T3: "authenticate callback before it can produce financial effects"';
const OUT_OF_ORDER = 'Execution protocol, T3: "Out-of-order observations are evidence, not last-write-wins status updates."';
const MISSING_PAGES = 'Reconciliation: "detect missing intervals, changed pages and duplicate IDs"';
const INTEGER_MONEY = 'Financial specification: "Money uses positive bounded integer minor units"';
const DIES_ONCE = { file: T.processor, test: 'goes on without a second payment (the processor executes whatever arrives)' };
const TWO_SENDERS = { file: T.processor, test: 'send it once, wherever they meet (the processor executes whatever arrives)' };
const LOST_ANSWER = { file: T.processor, test: 'an answer that is lost, a request that is late and an error on the way' };
const OTHER_INTEGRATION = { file: T.processor, test: 'a payment that was written for another integration does not go out' };
const FORGED = { file: T.processor, test: 'a callback that nobody signed moves no money' };
const PROVES_NOTHING = { file: T.processor, test: 'a payment that is only being processed, is not found or was refused on the way' };
const RELEASE_WITH_ITS_FEE = { file: T.processor, test: 'a fee that the processor takes before it releases the money' };
const OUT_OF_ORDER_PROBE = { file: T.processor, test: 'callbacks come twice and in another order' };
const RESTORED_SENDER = { file: T.processor, test: 'the receipts that the sender kept say what may have left' };
const ASKED_FOR = { file: T.processor, test: 'what no callback said is asked for' };
const ONLY_ENDS = { file: T.adapter, test: 'COMPLETED and FAILED are the only ends of a payment' };
const ACKNOWLEDGES = { file: T.adapter, test: 'word about this payment acknowledges it' };
const WHOLE_EXPORT = { file: T.adapter, test: 'a statement comes whole or not at all' };
const EXACT_AMOUNTS = { file: T.adapter, test: 'amounts are exact both ways' };

const PAYMENT_MOVED = 'vr.payment_moved(vr.execution_instruction)';
const UNKNOWN_EXPOSURE = 'RB05: "If receipt completeness or provider history is unavailable, remain paused and treat exposure as '
  + 'unknown"';

const VELOCITY_CAPS = 'Threat model, payout API key compromise: "velocity caps and merchant customer validation"';
const WITHIN_CAPS = 'Approval envelope: "Ordinary small payouts can use policy-approved merchant API authority within caps '
                  + 'after onboarding"';
const KEY_THEFT = { file: T.velocity, test: 'payout API key compromise' };
const WHAT_COUNTS = { file: T.velocity, test: 'what counts: every payout accepted in the window' };
const WINDOW = { file: T.velocity, test: 'the window: what payouts took leaves the caps' };
const TO_THE_UNIT = { file: T.velocity, test: 'the window counts to the unit wherever it begins' };
const VELOCITY_USED = 'vr.payout_velocity_used(uuid,timestamp with time zone)';
const FOLLOW_PAYOUT = 'vr.follow_payout()';
const BENEFICIARY_WINDOW = { file: T.beneficiaryCaps, test: 'the window is the book\'s: what payouts sent a beneficiary' };
const TOGETHER = { file: T.velocity, test: 'payouts accepted at the same time cannot pass the caps together' };
const RISK_LIMIT = 'Approval envelope: "Mandatory independent approval: financial corrections, new settlement destination, '
                 + 'resumed compromised execution, risk-limit increase, release under exceptional evidence and route activation"';
const LOWER_LIMITS = 'vr_api.lower_payout_limits(uuid,text,text,text,integer,integer,text,integer,integer,integer,text)';
const KEY_THEFT_KNOWN = { file: T.beneficiaryCaps, test: 'payout API key compromise with a known beneficiary' };
const PER_BENEFICIARY = { file: T.beneficiaryCaps, test: 'what counts against a beneficiary\'s caps' };
const BENEFICIARY_USED = 'vr.beneficiary_velocity_used(uuid,vr.beneficiary_version,timestamp with time zone)';
const WITHDRAWALS = 'Threat model: "Payout API key compromise; attacker submits valid-looking withdrawals"';
const APPROVE_LIMITS = 'vr_api.approve_payout_limits(uuid,text)';
const TWO_PEOPLE = { file: T.limits, test: 'a raise needs two people' };
const WHAT_RAISES = { file: T.limits, test: 'what raises a limit' };
const INVALIDATES = { file: T.limits, test: 'a change invalidates every proposal made before it' };
const RECORDED = { file: T.limits, test: 'the book\'s limits change only as its next recorded change' };
const EMIT = 'vr.emit(uuid,text,text,uuid,jsonb)';
const SCOPES = 'Threat model, payout API key compromise: "Separate read/collection/payout scopes"';
const SCOPE_DEFAULT = 'Major workflows, API keys: "payout scope disabled by default"';
const REVOKE = 'Threat model, payout API key compromise: "Pause and revoke, reconcile"';
const DEFAULT_READ = { file: T.scopes, test: 'payout scope disabled by default' };
const NARROW_KEY = { file: T.scopes, test: 'payout API key compromise with a narrow key' };
const NO_READ = { file: T.scopes, test: 'without the read scope a login reads none of its tenant' };
const ONLY_NARROWED = { file: T.scopes, test: 'scopes are named at binding and only narrowed afterwards' };
const IN_FLIGHT = { file: T.scopes, test: 'a narrowing waits for the login\'s commands in flight' };
const MAKER_CHECKER = 'Roles: "merchant payout maker, merchant payout checker"';
const SEPARATE_RIGHTS = { file: T.checker, test: 'merchant payout maker and checker are separate rights' };
const CHECKER_PERSON = { file: T.checker, test: 'only a person\'s login holds the checker scope' };
const CLAIM = 'vr_api.claim_notifications(integer,integer)';
const REPORT = 'vr_api.report_notification(uuid,uuid,boolean,integer,text)';
const ENDPOINT_CHECK = 'vr.notification_endpoint_problem(text)';
const SAME_TRANSACTION = 'Event contracts: "Event publication is in the same SQL transaction as its source fact."';
const AT_LEAST_ONCE = 'Event contracts: "Sign raw body with scoped HMAC key and key ID, include delivery timestamp, support '
                    + 'rotation, reject stale/replayed signatures, and treat delivery as at least once."';
const RETRIES = 'Core entities, Inbox/Outbox/Job: "Durable unique message IDs, payload hashes, consumer/version, next action, '
              + 'retries; no money inferred from job success"';
const SSRF = 'Threat model, webhook destination SSRF: "Private/link-local address rejection including redirects/DNS '
           + 'rebinding; separate egress"';
const DISABLE_DESTINATION = 'Threat model, webhook destination SSRF: "Disable destination, rotate impacted key"';
const FAN_OUT = { file: T.notifications, test: 'an event reaches each channel subscribed to its type' };
const BACKOFF = { file: T.notifications, test: 'a failed attempt waits its backoff' };
const LONGEST_DUE = { file: T.notifications, test: 'a claim takes what has been due the longest' };
const NOT_IN_TIME = 'Operational controls: "internal command API p95 acknowledgement <=500 ms at the declared synthetic load"; '
                  + 'evolution map: "p95 financial lock wait >50 ms or command SLO missed repeatedly at tested load"';
const EXPECTED: Probe = { file: T.boundedReads, test: 'is planned as if the merchant alone excluded nothing' };
const ONE_PLAN_FOR_EVERYBODY = 'db/migrations/0054_one_plan_for_everybody.sql';
const BOUNDED: Probe = { file: T.boundedReads, test: 'does not grow with what the merchant has done before', large: true };
const ONE_PERIOD: Probe = { file: T.boundedReads, test: 'a comparison reads its own period, and a payment the statements around it', large: true };
const ONE_PLAN: Probe = { file: T.boundedReads, test: 'has one plan for all values' };
const QUIET_MOMENT: Probe = { file: T.boundedReads, test: 'an acceptance reads no payment of others' };
const NEW_DATABASE: Probe = { file: T.boundedReads, test: 'nor in a new database', large: true };
// The kernel client sends a command as one message, and the server commits it before it answers.
const CLIENT = 'modules/finance/kernel.ts';
const POSTING = 'Financial specification §3 (posting procedure): "Retry serialization/deadlock failures with bounded jitter using the same '
              + 'command identity; perform no network calls inside the transaction or a database retry closure"';
const NAME_OF_THE_BANK: Probe = { file: T.boundedReads, test: 'a name of the bank is looked up', large: true };
const SAME_NAMES: Probe = { file: T.boundedReads, test: 'a line is looked up among those of its merchant', large: true };
const DB_SEQUENCE = 'Data model: "Auditable time includes `occurred_at`, `observed_at`, `recorded_at`, DB sequence and source '
                  + 'watermark; client wall clocks never order financial truth"';
const STAYS_MISSING = { file: T.continued, test: 'what no statement shows is missing in each one after it, until one shows it' };
const HEARD_LATER = { file: T.continued, test: 'what the kernel hears of after a period, and before its comparison' };
const COMES_AGAIN = { file: T.continued, test: 'a statement that comes in again counts for every period after it' };
const BANK_HAS_IT = { file: T.continued, test: 'what the bank received and the processor never sent is missing until a statement shows it' };
const NOT_SEEN_YET = { file: T.continued, test: 'a comparison that could not see a movement yet leaves it to the next one' };
const IN_ORDER = { file: T.continued, test: 'whoever writes a movement, a statement or an allocation waits for the book' };
const LOCKED_FACTS = 'Execution protocol, T4: "lock order, reservation, related accounts/obligation and recognition key"';
const COMMON_BOUNDARY = 'Revocation and merchant-visible exceptions: "New creation, dispatch commitment and send authorization check '
                      + 'the current tenant execution control under a common lock boundary"';
const LOCK_PAYMENT = 'vr.lock_payment(uuid,uuid)';
const RECORD_OUTCOME = 'vr_api.record_dispatch_outcome(uuid,text)';
const AS_SAID = 'vr.recorded_as_said(vr.observation)';
const EVIDENCE_MEANWHILE = { file: T.heldBooks, test: 'evidence of what is recorded already is answered while the book is held' };
const OUTCOME_MEANWHILE = { file: T.heldBooks, test: 'the outcome of a send is recorded while the book is held' };
const RESULT_STANDS = { file: T.heldBooks, test: 'the outcome of a send and the result of the payment wait for each other' };
const ROWS_IN_ORDER = { file: T.heldBooks, test: 'the rows of a payment are taken in one order' };
const FIRST_SEND = { file: T.heldBooks, test: 'with a send key it commits the dispatch and answers as authorize_send does' };
const STOP_FOR_ALL = { file: T.heldBooks, test: 'what is refused commits nothing, and a stop holds for whoever asks again' };
const FORGOTTEN_SEND = { file: T.processor, test: 'what the notes know as sent is held as in flight and not sent again' };
const EARLIER_KEY = { file: T.processor, test: 'also if the kernel had refused another send before the loss' };
const WEEKS = { file: T.completeStatements, test: 'seeded weeks' };
const LAST_EXPORT = { file: T.completeStatements, test: 'a statement goes on from the last export of the one before it' };
const AT_ONCE = { file: T.completeStatements, test: 'two that are written at the same time wait for each other' };
const LOOKED_FOR = { file: T.paymentStatus, test: 'such a debit is looked for in every statement' };
const LEASE = { file: T.notifications, test: 'a worker that dies loses its lease' };
const CONTAINMENT = { file: T.notifications, test: 'a stolen payout key can neither add, disable' };
const ENDPOINT = { file: T.notifications, test: 'a channel\'s endpoint is a public https address' };
// 0055
const OPERATIONS_HOME = 'Product architecture: "Operations home is a work queue prioritized by financial exposure and required action, '
                      + 'then deadline"; "Every item has an owner, amount/currency, source, evidence age, next safe action and escalation time"';
const STEP_OF_PAYMENT = 'vr.next_step(vr.payment_order,vr.execution_instruction,vr.reservation,vr.book,text,timestamp with time zone)';
const WAITING_PAYMENTS = 'vr.waiting_payments(vr.tenant,vr.book,timestamp with time zone,interval,interval,boolean)';
const OPEN_SINCE = 'EXISTS (SELECT 1 FROM vr.recovery y WHERE y.completed_at IS NULL AND y.recovery_epoch > i.authorization_epoch)';
const WAITING_MONEY = 'vr.waiting_money(vr.book,timestamp with time zone,interval)';
const WAITING_CASES = 'vr.waiting_cases(vr.tenant,vr.book,timestamp with time zone,interval)';
const WORK_OF_BOOK = 'vr.work_of_book(vr.tenant,vr.book,timestamp with time zone,interval,interval,integer)';
const WORK_QUEUE = 'vr_api.work_queue(integer,integer,integer,integer)';
const ALL_THAT_WAITS = { file: T.workQueue, test: 'shows everything that waits, once' };
const QUEUE_STEPS = { file: T.workQueue, test: 'the next step changes with time' };
const AS_ITS_STATUS = { file: T.workQueue, test: 'the next step of a payment is the one that its status gives' };
const QUEUE_ORDER = { file: T.workQueue, test: 'what somebody can do now comes first' };
const LIFTED = { file: T.workQueue, test: 'a stop says whether two people could lift it' };
const NEXT_STATEMENT = { file: T.workQueue, test: 'the statements wait where they do not go on' };
const BEFORE_THE_RESTORE = { file: T.workQueue, test: 'nobody decides a payment of before until' };
const OWN_QUEUE = { file: T.workQueue, test: 'is for operations, of its own merchant' };
const WHAT_CAME_BACK = { file: T.workQueue, test: 'what came back waits for the statement' };
const EACH_ITS_OWN = { file: T.workQueue, test: 'every account of a merchant has a list of its own' };
// 0056
const INBOX = 'db/migrations/0056_inbox.sql';
const FOLLOW = 'vr.follow_observation()';
const BOOKS_SAY_SO = 'vr.books_say_so(vr.observation)';
const RECORD_GROUP = 'vr_api.record_observations(uuid,jsonb)';
const LOAD_EVIDENCE = 'vr.load_observation(uuid,uuid,text)';
const MAY_CHANGE = 'vr.may_change(text)';
const REPORT_OVERTAKEN = 'vr.overtaken(vr.observation,vr.execution_instruction,text)';
const RECOGNIZE_ANY = 'vr_api.recognize_observation(uuid)';
const OPEN_EVIDENCE = 'vr_api.open_observations(uuid,boolean,uuid,integer)';
const CLOSE_EVIDENCE = 'vr_api.close_observation(uuid,text)';
const WAITING_EVIDENCE = 'vr.waiting_evidence(uuid,uuid,timestamp with time zone,interval,interval)';
const WAITING_BESIDE = 'vr.waiting_beside_books(vr.tenant,timestamp with time zone,interval,interval,interval)';
// A merchant's position (0059).
const POSITION = 'vr.position_of_book(vr.tenant,vr.book,timestamp with time zone)';
const LAST_COMPARISON = 'vr.last_comparison(uuid)';
const CLOSED_BY = 'vr.closed_by(vr.tenant,vr.book,timestamp with time zone)';
const EXPLAINS = 'Position: "Stale/unavailable data never shown as zero or fresh; spendable computation explains restrictions"';
const PART_BY_PART = { file: T.position, test: 'part by part, and the most that can go out' };
const TAKEN_WITHOUT_REASON = { file: T.position, test: 'money that the processor took without a reason' };
const EACH_REASON = { file: T.position, test: 'each reason by itself, as the command that is refused says it' };
const BEFORE_THE_FIRST = { file: T.position, test: 'nobody has confirmed anything before the first complete statement' };
const AS_OLD_AS_THE_LAST = { file: T.position, test: 'it is as old as the last statement that follows the others without a hole' };
// What waits for a merchant (0060), as 0077 writes it.
const MERCHANT_WORK = 'db/migrations/0079_never_arrived.sql';
/** Since 0062 what waits for a merchant names what came back of a settlement: that function is written again there. */
const WORK_WITH_RETURNS = 'db/migrations/0062_returned_settlement.sql';
const MERCHANT_LIST = 'vr.merchant_work_of_book(vr.tenant,vr.book,timestamp with time zone,integer)';
const MERCHANT_ANSWER = 'vr.merchant_work_answer(uuid,timestamp with time zone,integer)';
const NEEDS_ME = 'Product architecture, merchant home: "which payments need my action; what is due in settlement"';
const FOR_THE_CHECKER = { file: T.home, test: 'a payment that needs a checker comes with what the checker\'s commands take' };
const FIRST_TO_END = { file: T.home, test: 'the one whose hold ends first comes first' };
const TO_BE_CANCELLED = { file: T.home, test: 'a payment that can no longer go out waits to be cancelled' };
const A_LIST_OF_ITS_OWN = { file: T.home, test: 'every account has a list of its own' };
const ON_ITS_WAY = { file: T.home, test: 'what was sent, what of it has arrived, and whether the rest is late' };
const WHO_MAY_ASK = { file: T.home, test: 'a key of the merchant that may read, and nobody else; what it is asked has to make sense' };
// What the fees of a period came to (0061).
const FEE_OF_JOURNAL = 'vr.fee_of_journal(vr.journal)';
const FEES_OF_BOOK = 'vr.merchant_fees_of_book(vr.book,date,date)';
const FEES_ANSWER = 'vr.merchant_fees_answer(uuid,timestamp with time zone,date,date)';
const MERCHANT_FEES = 'vr_api.merchant_fees(date,date)';
const MY_FEES = 'Product architecture, merchant home: "what fees have I incurred?"';
const BY_KIND = { file: T.fees, test: 'is added up by what it was for' };
const ONCE = { file: T.fees, test: 'a fee that was taken from pending money counts once' };
const OWN_DAY = { file: T.fees, test: 'what is said of a day that has passed does not change' };
const PERIOD = { file: T.fees, test: 'a period has its first and its last day in it' };
const OWN_FEES = { file: T.fees, test: 'each account has fees of its own' };
const WHO_MAY_ASK_FEES = { file: T.fees, test: 'a key of the merchant that may read, and nobody else; a period has a first and a last day' };
const FEES_AFTER_RESTORE = { file: T.fees, test: 'after a restore nobody knows what the fees came to' };
const REPORT_BACK = 'vr_api.report_settlement_reversal(uuid)';
const ALLOCATE = 'vr_api.allocate_receipt(uuid,uuid,text,text)';
const FOLLOW_BATCH = 'vr.follow_batch_discharge()';
const RECOMPUTED_BATCH = 'vr.check_settlement_batch()';
const RETURNS_POSTED = 'vr.assert_settlement_returns()';
const SETTLEMENT_UNTIL = 'vr.settlement_until(vr.statement,text)';
const FAILED_SETTLEMENT = 'Flows, failed settlement: "Residual payable/claim stays open for unreceived part"';
const ONLY_EVIDENCED = 'Flows, failed settlement: "Only evidenced received amount discharged"';
const REMAINING_VISIBLE = 'State machines, settlement: "remaining obligation always visible"';
const BACK_WAITS = { file: T.settlementReturns, test: 'its line waits for two people and stops nothing' };
const BACK_AT_MOST = { file: T.settlementReturns, test: 'never more comes back than is on its way' };
const BACK_ONCE = { file: T.settlementReturns, test: 'one credit is counted once: as the return of a settlement' };
const BACK_AFTER_ALL = { file: T.settlementReturns, test: 'if the bank shows the money after all' };
const BACK_SHOWN = { file: T.settlementReturns, test: 'a callback only reports it' };
const BACK_OWN = { file: T.settlementReturns, test: 'a return names a settlement of its own account' };
const BACK_OUTSTANDING = { file: T.settlementReturns, test: 'name the same amount, and nothing once all is decided' };
const BACK_TABLES = { file: T.settlementReturns, test: 'a total without its case' };
const BACK_RESTORED = { file: T.settlementReturns, test: 'two people put back a settlement that the backup lacked' };
const HAD_LEFT = { file: T.continued, test: 'what came back of a settlement had left the account' };
const BACK_TOLD = { file: T.adapter, test: 'a settlement that came back is evidence' };
const DURABLE_INBOX = 'Execution protocol, T3: "durable inbox insert and dedupe commit before acknowledging receipt"';
const NEXT_ACTION = 'Data model, Inbox/Outbox/Job: "Durable unique message IDs, payload hashes, consumer/version, next action, retries; no '
                  + 'money inferred from job success"';
const TERMINAL = 'Execution protocol, T3: "A contradictory terminal status opens an incident and freezes affected scope"';
const WORD_FOR_WORD = { file: T.groups, test: 'what the books hold word for word is done when it is recorded' };
const NEVER_BY_THEMSELVES = { file: T.groups, test: 'fees of zero and what nobody has proved are never done by themselves' };
const WHOLE_OR_NOT = { file: T.groups, test: 'a group is recorded whole or not at all' };
const CAME_IN_ORDER = { file: T.groups, test: 'the facts of a group came in the order in which they were given' };
const IN_THEIR_ORDER = { file: T.groups, test: 'the answers come in the order of the group' };
const BEFORE_THE_REFUSED = { file: T.worker, test: 'if one line of a group is refused, those before it are recorded' };
const ONLY_THE_OTHERS = { file: T.worker, test: 'the lines of a statement go in groups' };
const UNTIL_ACTED_ON = { file: T.inbox, test: 'it is open until a command has acted on it' };
const NOTHING_LOST = { file: T.inbox, test: 'a program that ends loses nothing' };
const REJECTED_FIRST = { file: T.inbox, test: "a rejection before the statement's debit (NO)" };
const EXECUTED_FIRST = { file: T.inbox, test: 'an execution before a final rejection (NO)' };
const FINAL_OR_SHOWN = { file: T.inbox, test: 'a report that is known to be final, and what a statement shows' };
const REFUSAL_KEPT = { file: T.inbox, test: 'a refusal is an answer and is kept' };
const FAILURE_SAYS_NOTHING = { file: T.inbox, test: 'a command that fails says nothing about the evidence' };
const LISTED_IN_ORDER = { file: T.inbox, test: 'the list has what is open about one account' };
const CLOSED_BY_A_PERSON = { file: T.inbox, test: 'a person ends evidence that the kernel refused' };
const STILL_SAID = { file: T.inbox, test: 'closing what was said against a payment does not allow it to be paid again' };
const USABLE = 'Flows, pay-in: "Execution evidence creates provisional claim; statement/contractual accessibility releases usable '
             + 'position"';
const NOBODY_HEARD = { file: T.processor, test: 'money of a payer that can be used is released although nobody heard that it can' };
const A_FEW_THINGS = { file: T.processor, test: 'the worker asks about a few things at a time' };
const RELEASED_AGAIN = { file: T.processor, test: 'money of a payer that could be used after the backup, and was paid out then, is there again' };
const ONLY_RELEASED = { file: T.adapter, test: 'RELEASED is the only word that says that the money of a payer can be used' };
const SAID_IS_SHOWN = { file: T.resume, test: 'whoever lifts a stop sees what was said and the books do not hold' };
const EVIDENCE_ONCE = { file: T.inbox, test: 'the same evidence at the same time is acted on once' };
const CORRECTED_MEANWHILE = { file: T.inbox, test: 'two people correct the books from evidence while the kernel is asked about it' };
const ASKED_BEFORE = { file: T.inbox, test: 'a statement is not compared before the kernel was asked' };
const EVIDENCE_WAITS = { file: T.workQueue, test: 'what was said and the books do not hold' };
const PENDING_STAYS_OPEN = { file: T.orderReconstruction, test: 'a debit waits while its order may come back' };
const WORKER_PAGES = { file: T.worker, test: 'it asks again about all that is open' };
const WORKER_STATEMENT = { file: T.worker, test: 'a statement is not compared while a command for one of its lines fails' };
const UPGRADED_EVIDENCE = { file: T.migrations, test: '0056 applies over evidence in every state' };
// What became of a player's payment and of a settlement, and the payments page by page (0063).
const COLLECTION_ANSWER = 'vr.collection_answer(uuid,uuid,timestamp with time zone)';
const SETTLEMENT_ANSWER = 'vr.settlement_answer(uuid,uuid,timestamp with time zone)';
const SETTLEMENT_TOLD = 'vr.settlement_told(vr.settlement_batch,timestamp with time zone)';
const PAYMENTS_BEFORE = 'vr.payments_before(uuid,text,timestamp with time zone,uuid,integer,timestamp with time zone)';
const PAYMENTS_ANSWER = 'vr.payments_answer(uuid,uuid,text,uuid,integer,timestamp with time zone)';
const MERCHANT_PAYMENTS = 'vr_api.merchant_payments(uuid,text,uuid,integer)';
const REFUND_SHOWS = 'Refund: "Original payment, payer, eligible residual, pending refunds and fee"';
const SHOWS_THE_REST = 'Merchant settlement: "Partial receipt shows remaining amount; no batch-wide success on one receipt"';
const PAGES = 'System architecture, §9: "create/get collection, payout and refund; positions; settlement view" and "cursor pagination"';
const WHAT_IS_LEFT = { file: T.lists, test: 'it is released or not, it cost what was taken for it' };
const CORRECTED_AMOUNT = { file: T.lists, test: 'its amount is the one that two people corrected' };
const NOTHING_MORE = { file: T.lists, test: 'while the evidence about a refund contradicts itself' };
const STATEMENTS_ASKED = { file: T.lists, test: 'the processor\'s statements are asked about the payment and about its fee' };
const ONE_MOMENT_OF_IT = { file: T.lists, test: 'its answer is of one moment' };
const LINE_BY_LINE = { file: T.lists, test: 'each of its lines says what left, what arrived, what came back' };
const UNTIL_IT_ARRIVES = { file: T.lists, test: 'it is overdue from the moment when it should have arrived' };
const EACH_ONCE = { file: T.lists, test: 'each is shown once, the newest first' };
const LISTS_OF_THEIR_OWN = { file: T.lists, test: 'payouts, refunds, payments of players and settlements are lists of their own' };
const ABOUT_ITS_OWN = { file: T.lists, test: 'a merchant asks about its own, with a key that may read' };
const LISTS_AFTER_RESTORE = { file: T.lists, test: 'nobody knows what became of a payment before the merchant has resumed' };
// How many payments succeed, and of how many (0064).
const COUNTS_AS = 'vr.counts_as(vr.payment_order)';
const COUNT_ORDER = 'vr.count_order()';
const MARK_EXECUTION = 'vr.mark_execution()';
const COMPARED_UNTIL = 'vr.compared_until(uuid)';
const CONTRADICTED = 'vr.contradicted_executions(vr.book,uuid,date,date)';
const FIGURES_OF_BOOK = 'vr.figures_of_book(vr.book,date,date)';
const FIGURES_ANSWER = 'vr.payment_figures_answer(uuid,timestamp with time zone,date,date)';
const PAYMENT_FIGURES = 'vr_api.payment_figures(date,date)';
const FIGURES_MIGRATION = 'db/migrations/0064_payment_figures.sql';
const DECLARED = 'Product architecture: "The metric \'payment success\' uses a declared denominator: eligible submitted orders, financial '
  + 'execution confirmed, and separately reconciled/settled orders"';
const NOTHING_REMOVED = 'Product architecture: "Invalid customer requests and provider outages must not be silently removed to improve a '
  + 'marketing percentage"';
const EVERY_PAYOUT = { file: T.figures, test: 'of every payout that was accepted the merchant is told what became of it' };
const ITS_DAY = { file: T.figures, test: 'a payment belongs to the day on which it was accepted' };
const REFUNDS_APART = { file: T.figures, test: 'refunds are told apart from payouts, and each account of the merchant for itself' };
const CAME_BACK_BESIDE = { file: T.figures, test: 'what came back is told beside the executed ones and is not taken off' };
const TAKEN_BACK = { file: T.figures, test: 'an execution that two people took back is unclear again' };
const SHOWN_OR_NOT = { file: T.figures, test: 'they show them as the books have them, or show another amount, or leave them out' };
const WHOLE_DAY = { file: T.figures, test: 'a day counts as a whole' };
const AFTER_COMPARISON = { file: T.figures, test: 'an execution that was recorded after the comparison is not compared' };
const IN_AGAIN = { file: T.figures, test: 'a statement that comes in again takes back what was compared with it' };
const CORRECTED_SINCE = { file: T.figures, test: 'a debit that two people corrected afterwards is asked about as it stands now' };
const FIGURES_KEY = { file: T.figures, test: 'a key of the merchant that may read, and nobody else' };
const FIGURES_AFTER_RESTORE = { file: T.figures, test: 'nobody knows how many were sent and executed before the merchant has resumed' };
const UPGRADED_FIGURES = { file: T.migrations, test: '0064 applies over payments in every state' };
// What waits too long for somebody (0065).
const LATE_FROM = 'vr.late_from(vr.work_item,interval)';
const TOLD_ELSEWHERE = 'vr.announced_elsewhere(vr.work_item)';
const LATE_ITEMS = 'vr.late_items(vr.tenant,vr.book,timestamp with time zone,interval,interval)';
const TELL_LATE = 'vr.announce_late(uuid,uuid,vr.work_item[],interval,integer)';
const LATE_WORK = 'vr_api.announce_late_work(integer,integer,integer)';
const LATE_ONCE = { file: T.late, test: 'is told once, with who has to act' };
const BEFORE_THE_DEADLINE = { file: T.late, test: 'what has a deadline is told before it' };
const ANOTHER_STEP = { file: T.late, test: 'is told again when somebody else has to act' };
const FORTY = { file: T.late, test: 'forty of one kind make one event' };
const TWO_CHECKS = { file: T.late, test: 'two checks at the same time tell of each thing once' };
const BY_ONE_OF_THREE = { file: T.late, test: 'what the older checks tell is not told a second time' };
const TOLD_BESIDE = { file: T.late, test: 'what waits beside the accounts is told of the merchant' };
const TOLD_BY_ACCOUNT = { file: T.late, test: 'every account of a merchant is told of by itself' };
const TOLD_ITS_OWN = { file: T.late, test: 'is for the reconciliation, of its own merchant' };

// Money that a processor sets aside when it takes a payment (0066).
const STATUS_MAPPING = 'Execution protocol, T4: "verify evidence provenance/amount/currency/reference/allowed status mapping"';
const ALREADY_WITHOUT = 'Financial specification: "An external available balance that already excludes a known reservation must not be reduced by '
                      + 'that same reservation twice"';
const SET_ASIDE_WRONG = 'vr.set_aside_wrong(uuid,vr.set_aside_line[])';
const SET_ASIDE_HELD = 'vr.set_aside_held(uuid,uuid[],timestamp with time zone)';
const SET_ASIDE_CLAIMS = 'vr.set_aside_claims(vr.execution_instruction,uuid,timestamp with time zone,timestamp with time zone)';
const SET_ASIDE_IN = 'vr.set_aside_in(vr.book,timestamp with time zone,vr.statement_comparison)';
const PAYMENTS_NAMED = 'vr.payments_named(uuid,text[])';
const NUMBER_FAILURE = 'vr.number_failure()';
// What waits for a gateway (0068).
const GATEWAY_WORK =
  'vr.dispatch_work_of_book(vr.tenant,vr.book,timestamp with time zone,timestamp with time zone,uuid[],timestamp with time zone,uuid,integer)';
const DISPATCH_MIGRATION = 'db/migrations/0079_never_arrived.sql';
const DISPATCH_WORK = 'vr_api.dispatch_work(uuid,uuid[],integer,integer,uuid)';
const QUESTIONS_OF_BOOK = 'vr.open_questions_of_book(vr.book,timestamptz,uuid,timestamptz,uuid,timestamptz,uuid,timestamptz,uuid,integer)';
const OPEN_QUESTIONS = 'vr_api.open_questions(uuid,uuid,uuid,uuid,integer,uuid)';
const LOST_MESSAGE = 'Safe retry and authority table, callback lost: "Recognize once from trusted query/evidence; reconcile"';
const FROM_SENT_TO_KNOWN = { file: T.openQuestions, test: 'a payment from the moment it was sent until it has an end' };
const MAY_HAVE_COST = { file: T.openQuestions, test: 'a payment that is proven not executed may still have cost something' };
const UNTIL_IT_CAN_BE_USED = { file: T.openQuestions, test: 'a credit until its money can be used' };
const THE_OLDEST_FIRST = { file: T.openQuestions, test: 'the oldest first, at most so many of each kind' };
const OF_ITS_OWN_MERCHANT = { file: T.openQuestions, test: 'a worker asks about one account of its own merchant' };
// A merchant asks a player for a payment (0071).
const ACCEPT_COLLECTION = 'vr_api.accept_collection(text,text,uuid,text,text,text,integer)';
const CANCEL_COLLECTION = 'vr_api.cancel_collection(uuid)';
const DISPATCH_COLLECTION = 'vr_api.dispatch_collection(uuid,text)';
const RECOGNIZE_COLLECTION = 'vr_api.recognize_collection(uuid)';
const EXPIRE_COLLECTION = 'vr_api.expire_collection(uuid)';
const COLLECTION_OPEN = 'vr.require_collection_open(vr.tenant,vr.book)';
const LOCK_INTENT = 'vr.lock_intent(uuid,uuid)';
const ANSWERS_INTENT = 'vr.answers_intent(vr.observation,uuid)';
const NO_PAYMENT = 'vr.no_payment_of_intent(vr.observation)';
const INTENT_ANSWER = 'vr.intent_answer(uuid,uuid,timestamptz)';
const INTENT_TOLD = 'vr.intent_told(vr.collection_intent,timestamptz)';
const PAY_IN = 'Pay-in: "Merchant creates intent; player authorizes at MNO; processor credits merchant\'s position"';

const EXPIRED_SCREEN = 'Pay-in: "Expired screen is not proof money did not arrive; late payment allocated or held in suspense"';
const ASKED_ONCE = { file: T.intents, test: 'it goes out once: a lost answer is given again under the same key' };
const ASKED_IN_DOUBT = { file: T.intents, test: 'a first send in doubt is not handed out again under its own key' };
const ASKED_AT_ONCE = { file: T.intents, test: 'the same request twice at the same time is one request' };
const NOBODY_ASKED = { file: T.intents, test: 'nobody is asked after its time, by a paused merchant' };
const NAMES_NO_REQUEST = { file: T.intents, test: 'money that names no request, or one that nobody knows, is recorded' };
const WHAT_DIFFERS = { file: T.intents, test: 'what differs from the request is said' };
const NOT_FINAL = { file: T.intents, test: 'a refusal that is not known to be final leaves it open whether money comes' };
const FINAL_REFUSAL = { file: T.intents, test: 'a final refusal contradicts the money also when it is older' };
const WHO_ASKS_PLAYERS = { file: T.intents, test: 'a key asks with the collection scope and looks with the read scope' };
const ONE_OF_MANY_PLAYERS = { file: T.boundedReads, test: 'what came for one request is looked up' };
const ASKED_BEFORE_RESTORE = { file: T.intents, test: 'it may have been sent in the time that the books lost' };
// The gateway asks players, and the worker asks the processor about them (0072).
const REQUESTS_OF_BOOK = 'vr.collection_work_of_book(vr.tenant,vr.book,timestamptz,timestamptz,uuid[],timestamptz,uuid,integer)';
const COLLECTION_WORK = 'vr_api.collection_work(uuid,uuid[],integer,integer,uuid)';
const CLOSED_TO_PLAYERS = 'vr.closed_to_players(vr.tenant,vr.book,timestamptz)';
const COLLECTION_OUTCOME = 'vr_api.record_collection_outcome(uuid,text)';
const REQUEST_NAMED = { file: T.requestWork, test: 'a request is named with the command that takes it' };
const REQUESTS_IN_ORDER = { file: T.requestWork, test: 'what ends first comes first, each step has a limit of its own' };
const NO_PLAYER_ASKED = { file: T.requestWork, test: 'while no player may be asked the answer says why' };
const MONEY_MAY_COME = { file: T.requestWork, test: 'what stops only money from going out does not stop a request for money' };
const ASKED_AGAIN = { file: T.requestWork, test: 'a request in doubt goes out again only while the processor takes the same request once' };
const ONLY_NOTED = { file: T.requestWork, test: 'a send that only the notes of the gateway know is not permitted again' };
const REQUESTS_OF_ITS_OWN = { file: T.requestWork, test: 'a gateway asks about one account of its own merchant' };
const REQUESTS_BEFORE = { file: T.requestWork, test: 'nobody is asked for what was made before, and time does not end it' };
const PLAYERS_ASKED_ABOUT = { file: T.openQuestions, test: 'a player who was asked, from the moment the request was handed out' };
const TOLD_OF_REQUESTS = { file: T.boundedReads, test: 'of the requests to players too a gateway and a worker are told of the first ones' };
const NOTES_KNOW = { file: T.players, test: 'the processor says what became of it although nobody began a recovery' };
const NOT_SENT_IN_TIME = { file: T.players, test: 'a sender dies before it has asked, and the time ends' };
const TIME_ENDS = { file: T.players, test: 'time ends a request that nobody has sent' };
const BY_ITS_NAME = { file: T.worker, test: 'each question goes to the processor under the name that it knows' };
const ENDS_OF_A_REQUEST = { file: T.adapter, test: 'PAID, DECLINED and EXPIRED are the only ends of a request to a player' };
// The names of a payment and of a request follow from the merchant's reference (0076).
const NAMES_OF_REQUEST = `VALUES (vr.lasting_name('request', c.tenant_id, p_merchant_ref), v_name,`;
const ASKED_AGAIN_AFTER_RESTORE = { file: T.players, test: 'the merchant asks again for what the backup does not have' };
const PAID_BEFORE_ASKED_AGAIN = { file: T.players, test: 'the processor names the payments before the merchant asks again' };
const PAYOUT_ASKED_AGAIN = { file: T.processor, test: 'the merchant repeats what the backup lacks: each payout has the names of before' };
const GIVEN_AWAY_MEANWHILE = { file: T.matched, test: 'two people give a payment to another request while the merchant repeats the one' };
const NO_NEW_IDENTITY = 'Safe retry and authority table, for an unknown request outcome: "Query status; optionally resend identical payload/identity within '
  + 'verified contract window"; its forbidden action: "New ID, new beneficiary, new processor or refreshed amount".';
const NAMES_THE_PLAYER = { file: T.adapter, test: 'a request to a player names the player and until when' };
const NOBODY_KNOWS_THE_PLAYER = { file: T.players, test: 'a sender dies before it has asked, and then nobody knows who the player is' };
const NOT_FOR_THIS_ONE = { file: T.adapter, test: 'a payment that was written for another integration or in another currency does not leave' };
// What players were asked for is listed, found and counted by day (0073).
const COUNTS_INTENT_AS = 'vr.intent_counts_as(vr.collection_intent)';
const COUNT_INTENT = 'vr.count_intent()';
const COUNT_RECEIVED = 'vr.count_received()';
const CONTRADICTED_REQUESTS = 'vr.contradicted_requests(vr.book,uuid,date,date)';
const FIGURES_OF_REQUESTS = 'vr.request_figures(vr.book,date,date)';
const REQUESTS_MIGRATION = 'db/migrations/0073_requests_listed.sql';
const REQUESTS_LISTED = { file: T.lists, test: 'what players were asked for is a list of its own' };
const REQUEST_BY_NAME = { file: T.named, test: 'a request to a player by the merchant\'s reference' };
const EVERY_REQUEST = { file: T.figures, test: 'of every request that was accepted the merchant is told what became of it' };
const REQUEST_DAY = { file: T.figures, test: 'a request belongs to the day on which it was accepted' };
const REQUESTS_APART = { file: T.figures, test: 'requests that come in and end at the same time are all there' };
const REQUESTS_SHOWN = { file: T.figures, test: 'the statements show what came for a request' };
const REQUEST_CORRECTED = { file: T.figures, test: 'what came is told as last corrected' };
const UPGRADED_REQUESTS = { file: T.migrations, test: '0073 applies over requests to players in every state' };
// A payment is found by the name that somebody holds (0070).
const FOUND_BY_NAME = 'vr.found_by_name(uuid,text,uuid,timestamptz)';
const FIND_PAYMENTS = 'vr_api.find_payments(text)';
const BY_EACH_NAME = { file: T.named, test: 'a payout by the merchant\'s reference, by the processor\'s name for it' };
const BY_THE_BANK = { file: T.named, test: 'a settlement by the bank\'s name for a credit' };
const ONE_NAME = { file: T.named, test: 'one name may belong to several payments' };
const NOT_A_PART = { file: T.named, test: 'nothing is found by a part of a name' };
const FINDS_ITS_OWN = { file: T.named, test: 'a merchant finds its own, with a key that may read' };
const NO_SUCH_PAYMENT = { file: T.named, test: 'nobody says that there is no such payment before the merchant has resumed' };
const TOLD_OF_A_HUNDRED = { file: T.boundedReads, test: 'a worker is told of the oldest questions' };
const NO_BLIND_REPLAY = 'Network boundary: "non-idempotent POSTs have no blind automatic replay"';
const FROM_READY_TO_ARRIVED = { file: T.dispatchWork, test: 'from the moment it may go out until its request has arrived' };
const WAITS_FOR_A_PERSON = { file: T.dispatchWork, test: 'a payment that waits for a person does not wait for the gateway' };
const ENDS_FIRST = { file: T.dispatchWork, test: 'what ends first comes first' };
const CLOSED_FOR_NOW = { file: T.dispatchWork, test: 'while the account is closed nothing goes out' };
const WHILE_IT_IS_TAKEN_ONCE = { file: T.dispatchWork, test: 'only while the processor takes the same request once' };
const NEVER_HANDED_OUT = { file: T.dispatchWork, test: 'a payment that was committed and never handed out has not left' };
const ITS_OWN_ACCOUNT = { file: T.dispatchWork, test: 'a gateway asks about one account of its own merchant' };
const SENT_BY_THE_LOST = { file: T.dispatchWork, test: 'the lost database may have sent it' };
const FROM_BEFORE_0048 = { file: T.migrations, test: '0048 applies over payments in every state' };
const TOLD_OF_SIXTEEN = { file: T.boundedReads, test: 'a gateway is told what ends first, and not by looking at all that waits' };
const ASIDE_FOR_NOW = { file: T.setAside, test: 'for a payment on its way it is explained and nothing is posted' };
const ONE_DEBIT = { file: T.setAside, test: 'the execution names the line that took the money: they are one debit' };
const COMES_BACK = { file: T.setAside, test: 'money that comes back ends the payment' };
const ONLY_THAT_STATEMENT = { file: T.setAside, test: 'keeps only the statement waiting that shows its money back' };
const NOT_BACK = { file: T.setAside, test: 'if the payment failed and the money does not come back, it is missing' };
const NOT_EXPLAINED = { file: T.setAside, test: 'a line that no payment explains is a difference' };
const TAKEN_ELSEWHERE = { file: T.setAside, test: 'money that another account of the merchant is without' };
const BACK_AFTER = { file: T.setAside, test: 'money comes back after it was taken' };
const AS_OF_THE_BALANCE = { file: T.setAside, test: 'is told as of the statement that the balance is from' };
const FAILED_AND_PAID = { file: T.setAside, test: 'a payment that is executed after it failed' };
const PAID_AND_BACK = { file: T.setAside, test: 'a payment that was executed, and whose money came back' };
const FAILURES_NUMBERED = { file: T.setAside, test: 'a failure is numbered when it is recognised, under the lock of the book' };
const GOES_ON_FROM = { file: T.setAside, test: 'a comparison that goes on from an earlier one also asks for payments that failed before it' };
const TAKES_AT_ONCE = { file: T.processor, test: 'one that takes the money when the request arrives' };
const PAID_AND_RETURNED = { file: T.processor, test: 'and one that was executed and came back before anybody said so' };
const ASIDE_TOLD = { file: T.adapter, test: 'money that is set aside for a payment is only a line of the statement' };
// Nobody answers a request to a player, and a person ends the search (0074).
const WAITING_REQUESTS = 'vr.waiting_requests(vr.book,timestamptz,interval,interval)';
const CLOSE_COLLECTION = 'vr_api.close_collection(uuid,text)';
const EVERY_ITEM = 'Operations home: "Every item has an owner, amount/currency, source, evidence age, next safe action and escalation time"';
const LATE_PAYMENT = 'Workflows, collection: "Expiry screen does not say \'money cannot arrive\'; late-payment investigation path"';
const WAITS_FOR_ANSWER = { file: T.unanswered, test: 'waits in the queue of operations from the end of its time on' };
const WAITS_FOR_GATEWAY = { file: T.unanswered, test: 'one that nobody has sent waits there until the gateway ends it' };
const SEARCH_ENDED = { file: T.unanswered, test: 'a person ends the search: nobody asks the processor any more' };
const TOLD_NOT_WHY = { file: T.unanswered, test: 'the merchant is told that it was closed, in its list, its figures and by an event' };
const NOT_CLOSED = { file: T.unanswered, test: 'what the player may still answer, what has ended and what belongs to somebody else' };
const CLOSED_TOO_EARLY = { file: T.unanswered, test: 'whatever the processor says later counts as if nobody had closed it' };
const MAY_BE_TAKEN_BACK = { file: T.unanswered, test: 'after a refusal that the processor may take back, too, the merchant decides' };
const LATE_REQUESTS = { file: T.unanswered, test: 'that nobody ends it or answers it is told as everything else that waits too long' };
const EACH_ACCOUNT = { file: T.unanswered, test: 'each account of a merchant shows its own requests' };
const BEFORE_A_RESTORE = { file: T.unanswered, test: 'waits for an answer although the books take it for unsent' };
// Two people say which request a payment answers (0075).
const MATCH_DIFFERS = 'vr.match_differs(vr.collection,uuid)';
const UNANSWERABLE = 'vr.unanswerable(vr.collection_intent,timestamptz)';
const MAY_BE_ANSWERED = 'vr.may_be_answered(vr.collection,timestamptz,integer)';
const NO_LONGER_PAID = 'vr.no_longer_paid_by(vr.collection_intent,uuid)';
const PROPOSE_MATCH = 'vr_api.propose_collection_match(uuid,uuid,text[],text,integer)';
const APPROVE_MATCH = 'vr_api.approve_collection_match(uuid,text)';
const ASSERT_MATCHED = 'vr.assert_matched()';
const ASSERT_PAID = 'vr.assert_paid()';
const MATCHES_MIGRATION = 'db/migrations/0075_matched_by_people.sql';
const MANUAL_MATCH = 'Workflows, reconciliation: "Manual match requires amount/currency/account/reference evidence; correction needs separate approval"';
const SAFE_ALLOCATION = 'Workflows, collection: "Reusing intent after late payment requires safe allocation"';
const WAITS_FOR_TWO = { file: T.matched, test: 'a payment that names no request waits for them if its payer was asked' };
const OFFERED = { file: T.matched, test: 'it says which requests the payment may answer' };
const SAID_DIFFERS = { file: T.matched, test: 'what differs from what the player was asked for has to be said' };
const CANNOT_SAY = { file: T.matched, test: 'what people cannot say' };
const ROOM_LEFT = { file: T.matched, test: 'a refusal that is not known to be final leaves room for the payment after all' };
const ANSWERS_NOTHING = { file: T.matched, test: 'they may also say that it answers nothing' };
const TAKEN_AWAY = { file: T.matched, test: 'two people take back what two people have said' };
const MOVES = { file: T.matched, test: 'a payment moves from one request to another, also of another day' };
const LATER_MESSAGE = { file: T.matched, test: 'a message of the processor that comes later agrees' };
const BEGINS_AGAIN = { file: T.matched, test: 'what changes between the two people makes the first one begin again' };
const MESSAGE_AND_CHECKER = { file: T.matched, test: 'the second person and the message that names the request at the same time' };
const LATE_MATCHES = { file: T.matched, test: 'that nobody says it is told as everything else that waits too long' };
const MATCHED_ONLY = { file: T.matched, test: 'a payment changes its request only as two people have matched it' };
const UNSENT_IN_BOOKS = { file: T.matched, test: 'may answer a request that the books take for unsent' };
// A payment that never arrived (0079).
const GOES_OUT_NO_MORE = 'vr.goes_out_no_more(vr.execution_instruction,vr.integration_version,bigint,timestamptz,timestamptz)';
const REPLACED_UNTIL = 'vr.replaced_until(vr.integration_version)';
const CLOSE_SENDS = 'vr_api.close_sends(uuid,text[],boolean)';
const RECORD_REVOCATION = 'vr_api.prov_record_revocation(uuid,text,timestamptz)';
const NOTHING_ON_ITS_WAY = 'vr.nothing_on_its_way(vr.execution_instruction)';
const RECORD_NOT_FOUND = 'vr_api.record_not_found(uuid,uuid,text,timestamptz,text)';
const STATEMENTS_COVER = 'vr.statements_cover(vr.execution_instruction,timestamptz)';
const NOT_RECEIVED_LACKS = 'vr.not_received_lacks(vr.execution_instruction)';
const NOT_RECEIVED = 'vr_api.recognize_not_received(uuid)';
const NOT_FOUND_THROUGH = 'vr.not_found_through(vr.execution_instruction)';
const AWAITS_REVOCATION = 'vr.awaits_revocation(vr.execution_instruction)';
const ONLY_A_PROOF = 'Reservations: "terminal no-execution proof releases principal"';
const NO_LATE_REQUEST = 'Execution protocol, a hard race: "Because an old request can arrive late, alternate execution requires **external '
  + 'no-execution/terminal guarantees**, not only local lease revocation."';
const SEAL_OLD_AUTHORITY = 'Safe retry and authority table: "Seal old authority and record evidence"';
const FULL_WINDOW = 'RB02: "Query same identity; retrieve full statement window and verify record coverage."';
const PRESERVE_THE_HOLD = 'RB02: "If the original may still execute, preserve the hold and escalate to provider."';
const REVOKE_CREDENTIALS = 'RB05: "Disable intake/execution and revoke old gateway authorization/credentials as needed."';
const REFUSED_AT_ONCE = { file: T.neverArrived, test: 'one that the processor refuses goes out again while it takes the same request once' };
const LATE_REQUEST = { file: T.neverArrived, test: 'a request without an answer may arrive after days' };
const HAS_THE_PERMISSION = { file: T.neverArrived, test: 'whoever has the permission of the kernel already does not send what was closed' };
const WHICH_IS_MISSING = { file: T.neverArrived, test: 'the kernel says which one is missing' };
const WHOLE_WINDOW = { file: T.neverArrived, test: 'the statements are complete from an hour before the payment was made' };
const EVER_SAID = { file: T.neverArrived, test: 'a payment of which the processor has ever said something does not end like that' };
const NAMES_NOBODY = { file: T.neverArrived, test: 'a debit of such an amount that names nobody may be of this payment' };
const CLOSES_ONLY = { file: T.neverArrived, test: 'a gateway closes what was committed and is never handed out again, and nothing else' };
const CLOSES_REPLACED = { file: T.neverArrived, test: 'a payment whose integration was replaced is closed also before anybody has said' };
const KEYS_NOT_NAMED = { file: T.neverArrived, test: 'a key that the kernel handed out and the gateway does not name counts as one that has left' };
const REVOKED_BEFORE = { file: T.neverArrived, test: 'a revocation counts for what was handed out before it' };
const ASKED_SINCE = { file: T.neverArrived, test: 'that a payment was not found is taken from whoever asked after its close' };
const GIVES_BACK = { file: T.neverArrived, test: 'gives back the money, all that was held for the fee' };
const WAITS_FOR_THE_OTHER = { file: T.neverArrived, test: 'whoever closes a payment or ends it waits for whoever is at work with it' };
const REBUILT_PAYMENT = { file: T.neverArrived, test: 'one that never left ends once the statements cover it' };
const CLOSED_FOR_GOOD = { file: T.neverArrived, test: 'what was closed stays closed on the books of before' };
const REVOKED_AFTER_RESTORE = { file: T.neverArrived, test: 'after a restore nothing of before was handed out any more' };
const OTHER_THAN_IN_FORCE = { file: T.dispatchWork, test: 'a payment that was written for another integration than the one in force is closed' };
const SAYS_WHAT_IT_CLOSES = { file: T.sender, test: 'every key under which nothing can arrive, and whether there is another one' };
const ONE_LOGIN = { file: T.neverArrived, test: 'each command belongs to one login, and to payments of its own merchant' };
const NOBODY_SENDS_THEM = { file: T.boundedReads, test: 'a gateway does not look at what nobody sends any more' };
const TELLS_THE_KERNEL = { file: T.worker, test: 'that the processor does not know a payment goes to the kernel if it asked for that' };
const LOOKED_UP_BY_PAYER = { file: T.boundedReads, test: 'which request a payment answers is looked up by its payer' };
const WAITS_SINCE_BEFORE = { file: T.migrations, test: '0075 applies over payments with and without a request' };
const CHECK_SENDS = 'vr_api.check_sends(uuid,jsonb)';
const NOTHING_MORE_LEAVES = { file: T.restored, test: 'what left after the backup is in the notes: nothing more leaves' };
const NOT_SENT_BY_THESE = { file: T.restored, test: 'what was not sent by these books is lost' };
const MAKES_UP = { file: T.restored, test: 'another epoch alone does not, nor an inventory without the receipt of the payment' };
const MANY_RECEIPTS = { file: T.restored, test: 'among many receipts that of a payment is looked up' };
const FURTHER_BACK = { file: T.restored, test: 'more has left since the backup than the notes show at a time' };
const MADE_UP_FOR = 'vr.made_up_for(uuid,text,uuid,bigint)';
const HANDED_OUT = 'vr.handed_out(uuid,text,uuid)';

// The report about one month of a merchant's payments. It reads files and no database.
const MONTH = {
  csv: 'modules/month-check/csv.ts', files: 'modules/month-check/files.ts', statement: 'modules/month-check/statement.ts',
  check: 'modules/month-check/check.ts', page: 'modules/month-check/page.ts', script: 'scripts/month-check.ts',
} as const;
const UNKNOWN_IS_NO_SUCCESS = 'Paid merchant experiment: "Missing source coverage counts as unknown, not a success"';
const UNKNOWN_IS_NOT_FAILED = 'Paid merchant experiment: "Never label an unknown payment as failed to improve conversion"';
const LABELLED = 'Paid merchant experiment: "Independently label disagreements"';
const NO_IDENTITY = 'Paid merchant experiment: "No customer credentials or unnecessary full identity data"';
const FEWER_MINUTES = 'Paid merchant experiment: "at least 30% fewer investigation minutes at equal or better financial accuracy"';
const ESCAPED_EXPORTS = 'Threat model, report injection: "escaped exports"';
const SUSPENSE = 'Financial specification: "Unknown records go to suspense"';
const ANY_ORDER = { file: T.month, test: 'the lines of one second may stand in any order' };
const SMALL_ACCOUNTS = { file: T.month, test: 'small accounts are read as they were' };
const SIX_HOURS = { file: T.month, test: 'a statement that writes down every six hours what has happened' };
const ITS_OWN_WAY = { file: T.month, test: 'a line without a sign goes the way of its type' };
const WHICHEVER_LINE = { file: T.month, test: 'whichever line is missing from a small account, or whichever two' };
const KNOWN_FOR_SURE = { file: T.month, test: 'a payment is not proved while the balance is not known for sure' };
const EITHER = { file: T.month, test: 'where a line without a sign could explain a gap by itself' };
const STAYS_TRUE = { file: T.month, test: 'what the report calls proved stays true when lines are missing from the statement' };
const NOT_PROVED = { file: T.month, test: 'a payment is not proved, and the report says why' };
const FROM_BALANCE_TO_BALANCE = { file: T.month, test: 'a missing line is noticed by the balances' };
const EVERY_DISAGREEMENT = { file: T.month, test: 'every way in which the two sides can disagree has its name and its sum' };
const MADE_AGAIN = { file: T.month, test: 'a payout that was made again counts once as paid twice' };
const REFUSED_FILES = { file: T.month, test: 'what is not known, not needed or not whole is refused' };
const FOREIGN_FILES = { file: T.month, test: 'files that do not belong together are refused' };
const READ_IN_TWO_WAYS = { file: T.month, test: 'an amount or a time that can be read in two ways is not read' };
const AT_THE_BANK = { file: T.month, test: 'settlements are found at the bank by their reference or their sum' };
const SAME_AMOUNT = { file: T.month, test: 'settlements of the same amount are told apart' };
const BANK_SAYS = { file: T.month, test: 'of the bank the page says only what the bank' };
const SAID_FIRST = { file: T.month, test: 'the page says first what is proved' };
const TRUE_AND_ADDS_UP = { file: T.month, test: 'whatever went and came back, the finding is true of it' };
const ONLY_TEXT = { file: T.month, test: 'nothing from a file can act in the page or in a spreadsheet' };
const TIME_OF_THE_TEAM = { file: T.month, test: 'time counts as answered only where the statement had the answer' };
const NEVER_COMMITTED = { file: T.month, test: 'a folder that git could commit is refused' };
const NOTES_STAY = { file: T.month, test: 'a new run never erases what the team has written into the list' };

const POST_JOURNAL =
  'vr.post_journal(uuid,uuid,text,text,text[],text[],numeric[],uuid,uuid,text,uuid,timestamp with time zone)';
// Both floor checks: the one in the posting and the one of the balance row.
const NO_FLOORS: FunctionEdit[] = [
  {
    kind: 'function', fn: POST_JOURNAL,
    find: "    IF r.floor_policy = 'NONNEGATIVE' AND",
    replace: "    -- UNSAFE: no floor on protected balances\n    IF false AND r.floor_policy = 'NONNEGATIVE' AND",
  },
  {
    kind: 'function', fn: 'vr.check_balance_row()',
    find: "  IF v_floor = 'NONNEGATIVE' AND NEW.balance < 0 THEN",
    replace: '  IF false THEN -- UNSAFE: no floor on protected balances',
  },
];

// Releasing in-flight principal without no-execution evidence: the unsafe step shared by U03/U04.
const releaseInFlight = (key: string, order: string, reservation: string) => `
    v_journal := vr.post_journal(c.tenant_id, v_book.book_id, 'J10', '${key}:' || v_ins.instruction_id,
      ARRAY['P100', 'M230', 'P130', 'M200'], ARRAY['D', 'D', 'C', 'C'],
      ARRAY[v_ins.amount, v_ins.amount, v_ins.amount, v_ins.amount], p_order => ${order});
    UPDATE vr.execution_instruction SET state = 'NO_EXECUTION_PROVEN', terminal_at = now(), updated_at = now()
     WHERE instruction_id = v_ins.instruction_id;
    UPDATE vr.reservation SET principal_state = 'RELEASED', principal_journal_id = v_journal, updated_at = now()
     WHERE reservation_id = ${reservation};
    UPDATE vr.payment_order SET state = 'NOT_EXECUTED', updated_at = now() WHERE order_id = ${order};`;

const LISTED_TO_0070: UnsafeVariant[] = [
  {
    id: 'U01',
    title: 'A second real debit after execution is answered as a replay',
    property: 'Every real external debit is recorded; none is suppressed',
    foundation: 'SQL mutation suppressing a second real external debit (rejected at SQL19)',
    edits: [{
      kind: 'function', fn: 'vr_api.recognize_execution(uuid)',
      find: `  ELSIF v_ins.state = 'EXECUTED' THEN
    v_outcome := 'EXTRA_DEBIT';`,
      replace: `  ELSIF v_ins.state = 'EXECUTED' THEN
    -- UNSAFE: a second real debit after execution is answered as a replay and never recorded
    RETURN jsonb_build_object('outcome', 'ALREADY_RECORDED', 'order_id', v_order.order_id, 'replayed', true);`,
    }],
    probes: [{ file: T.exceptions, test: 'a second debit after execution and a debit for an unknown identity are exceptions' }],
    expect: 'killed',
  },
  {
    id: 'U02',
    title: 'A bank receipt is allocated without checking its remaining budget',
    property: 'One bank receipt is one allocation budget across obligations',
    foundation: 'Receipt-budget suppression (rejected at SQL35)',
    edits: [{
      kind: 'function', fn: 'vr_api.allocate_receipt(uuid,uuid,text,text)',
      find: '  IF v_receipt.allocated_total + v_amount > v_receipt.amount THEN',
      replace: '  IF false THEN -- UNSAFE: the receipt budget is not checked',
    }],
    probes: [{ file: T.settlement, test: 'one bank receipt is one allocation budget across obligations, under concurrency' }],
    expect: 'killed',
  },
  {
    id: 'U03',
    title: 'Committed authority is released when its hold time runs out',
    property: 'Dispatch-committed or unknown authority stays reserved until external evidence',
    foundation: 'TLC model with time-based release/reroute (violated NoExternalOverspend)',
    edits: [{
      kind: 'function', fn: 'vr_api.expire_hold(uuid)',
      find: `  IF v_ins.state <> 'PREPARED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',`,
      replace: `  IF v_ins.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') AND now() >= v_res.expires_at THEN
    -- UNSAFE: time-based release of committed authority, without no-execution evidence${
        releaseInFlight('unsafe-timer', 'v_ins.order_id', 'v_res.reservation_id')}
    RETURN jsonb_build_object('instruction_id', p_instruction_id, 'state', 'NO_EXECUTION_PROVEN',
                              'journal_id', v_journal, 'replayed', false);
  END IF;
  IF v_ins.state <> 'PREPARED' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412',`,
    }],
    probes: [{ file: T.payout, test: 'a pre-dispatch hold expires exactly once; dispatch-committed or unknown authority never expires' }],
    expect: 'killed',
  },
  {
    id: 'U04',
    title: "The merchant's cancel releases principal after dispatch commitment",
    property: 'After dispatch commitment nothing but external evidence releases principal',
    foundation: 'Unsafe release model; here the abstract model of tests/postgres/model.test.ts is the checker',
    edits: [{
      kind: 'function', fn: 'vr_api.cancel_order(uuid)',
      find: "  ELSIF v_order.state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN') THEN",
      replace: `  ELSIF v_order.state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN') THEN
    -- UNSAFE: cancellation releases committed principal although the payment may still execute${
        releaseInFlight('unsafe-cancel', 'p_order_id', 'v_ins.reservation_id')}
    RETURN jsonb_build_object('order_id', p_order_id, 'state', 'NOT_EXECUTED', 'journal_id', v_journal, 'replayed', false);`,
    }],
    probes: [
      { file: T.payout, test: 'cancel after dispatch commitment is only recorded; principal waits for evidence, fee cap for fee evidence' },
      MODEL,
    ],
    expect: 'killed',
  },
  {
    id: 'U05',
    title: 'A reused idempotency key replays the first result for a different request',
    property: 'Same key and request replays; same key with another request conflicts',
    edits: [{
      kind: 'function', fn: 'vr.idem_lookup(uuid,text,text,text)',
      find: '  IF r.request_hash <> p_hash THEN',
      replace: '  IF false THEN -- UNSAFE: the request behind a reused key is not compared',
    }],
    probes: [{ file: T.payout, test: 'idempotency: same key and request replays, same key with another request conflicts' }],
    expect: 'killed',
  },
  {
    id: 'U06',
    title: 'A recognition key returns the original journal for a different payload',
    property: 'A recognition key identifies one journal payload; a different payload conflicts',
    edits: [{
      kind: 'function', fn: POST_JOURNAL,
      find: `    IF v_existing.payload_hash = v_hash THEN
      RETURN v_existing.journal_id;
    END IF;`,
      replace: '    RETURN v_existing.journal_id; -- UNSAFE: the payload behind a recognition key is not compared',
    }],
    probes: [{ file: T.ledger, test: 'posting enforces kind policy, book class, floors and recognition keys' }],
    expect: 'killed',
  },
  {
    id: 'U07',
    title: 'A send is authorized while the tenant is paused',
    property: 'Pause blocks sends; it is re-checked at send time',
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '  PERFORM vr.require_execution_open(v_tenant, v_book);',
      replace: '  -- UNSAFE: the send does not re-check pause or freeze',
    }],
    probes: [{ file: T.payout, test: 'pause blocks new reservations, dispatch and sends' }],
    expect: 'killed',
  },
  {
    id: 'U08',
    title: 'An instruction committed under an older authority epoch is sent',
    property: 'The authority epoch fences instructions prepared or committed before it advanced',
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '  IF v_ins.authorization_epoch <> v_epoch THEN',
      replace: '  IF false THEN -- UNSAFE: the authority epoch is not compared at send',
    }],
    probes: [{ file: T.payout, test: 'the authority epoch fences instructions prepared or committed under an older epoch' }],
    expect: 'killed',
  },
  {
    id: 'U09',
    title: 'The maker approves their own reversal',
    property: 'Maker and checker are different people, not different logins',
    edits: [{
      kind: 'function', fn: 'vr_api.approve_invoice_reversal(uuid,text)',
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker may approve their own proposal',
    }],
    probes: [{ file: T.corporate, test: 'a reversal needs a second person, the exact digest, and consumes the approval once' }],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U10',
    title: 'Row-level security on payment orders lets every tenant read every order',
    property: 'Each tenant sees and touches only its own rows',
    edits: [{ kind: 'policy', table: 'vr.payment_order', policy: 'tenant_scope', using: 'true' }],
    probes: [{ file: T.roles, test: 'forced row-level security: each tenant sees and touches only its own rows' }],
    expect: 'killed',
  },
  {
    id: 'U11',
    title: 'Protected balances may go negative (both floor checks removed)',
    property: 'No protected balance becomes negative; reservations never overdraw',
    edits: NO_FLOORS,
    probes: [{ file: T.concurrency, test: '40 concurrent reservations against one balance' }, MODEL],
    expect: 'killed',
  },
  {
    id: 'U12',
    title: 'The floor check in the posting function is removed',
    property: 'No protected balance becomes negative; reservations never overdraw',
    edits: [{
      kind: 'function', fn: POST_JOURNAL,
      find: "    IF r.floor_policy = 'NONNEGATIVE' AND",
      replace: "    -- UNSAFE: no floor on protected balances\n    IF false AND r.floor_policy = 'NONNEGATIVE' AND",
    }],
    probes: [{ file: T.concurrency, test: '40 concurrent reservations against one balance' }],
    expect: 'held',
    heldBy: 'the balance-row trigger vr.check_balance_row still refuses a negative protected balance (VR402)',
  },
  {
    id: 'U13',
    title: 'A hold restored from a backup is released while its receipt may be outstanding',
    property: 'After a restore, nothing that may have been sent is released before the receipt inventory completes',
    foundation: 'Time-based or merchant release of restored authority (forbidden by the retry table and RB05)',
    edits: [{
      kind: 'function', fn: 'vr.release_precommit(uuid,uuid,uuid,text)',
      find: '  IF vr.restored_pending_inventory(v_ins.authorization_epoch) THEN',
      replace: '  IF false THEN -- UNSAFE: a restored hold is released like any other',
    }],
    probes: [RESTORE],
    expect: 'killed',
  },
  {
    id: 'U14',
    title: "Evidence for a restored instruction is booked before its receipt is reconstructed",
    property: "After a restore, a surviving order's execution is recognised as that order's, under its original keys",
    edits: [{
      kind: 'function', fn: 'vr_api.recognize_execution(uuid)',
      find: "  ELSIF v_ins.state = 'PREPARED' AND vr.restored_pending_inventory(v_ins.authorization_epoch) THEN",
      replace: '  ELSIF false THEN -- UNSAFE: restored evidence does not wait for its receipt',
    }],
    probes: [RESTORE],
    expect: 'killed',
  },
  {
    id: 'U15',
    title: 'A tenant resumes while the receipt inventory is open',
    property: 'No tenant resumes before the inventory is complete; resume is per account afterwards',
    foundation: 'RB05: "If receipt completeness or provider history is unavailable, remain paused"',
    edits: [{
      kind: 'function', fn: APPROVE_RESUME,
      find: '  IF EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL) THEN',
      replace: '  IF false THEN -- UNSAFE: resume ignores the open recovery',
    }],
    probes: [RESTORE],
    expect: 'killed',
  },
  {
    id: 'U16',
    title: 'A reconstructed dispatch gets a fresh recognition key',
    property: 'Reconstruction preserves the original identity and recognition key',
    foundation: 'RB05: "Reconstruct missing identities and journals with original recognition keys"',
    edits: [{
      kind: 'function', fn: REBUILD_DISPATCH,
      find: "'J06', 'dispatch:' || v_ins.instruction_id,",
      replace: "'J06', 'reconstructed:' || gen_random_uuid(), -- UNSAFE: a new identity for the lost dispatch",
    }],
    probes: [RESTORE, ORDER_REBUILT],
    expect: 'killed',
  },
  {
    id: 'U17',
    title: 'The receipt inventory completes without every listed receipt',
    property: 'Releases and resume wait for a complete receipt inventory',
    edits: [{
      kind: 'function', fn: 'vr_api.prov_complete_recovery_inventory(uuid,integer)',
      find: '  IF v_presented <> p_listed_receipts THEN',
      replace: '  IF false THEN -- UNSAFE: the inventory is not counted',
    }],
    probes: [RESTORE],
    expect: 'killed',
  },
  {
    id: 'U18',
    title: 'A receipt for an order missing from the backup leaves the perimeter open',
    property: 'Missing-order recovery fails closed pending an approved reconstruction',
    foundation: 'Validation strategy: "Missing order/config … remain fail-closed pending approved reconstruction"',
    edits: [{
      kind: 'function', fn: RECONSTRUCT,
      find: "    PERFORM vr.freeze_book(v_book.book_id, 'RECOVERY_' || v_outcome);",
      replace: '    -- UNSAFE: a receipt without a restorable identity does not freeze the perimeter',
    }],
    probes: [RESTORE],
    expect: 'killed',
  },
  {
    id: 'U19',
    title: 'A revoked fund-holder role still authorizes execution',
    property: "Execution needs the merchant's and the fund holder's roles in force (ADR11 registry)",
    foundation: 'ADR11: "No provider country list or source-code connector grants merchant eligibility"',
    edits: [{
      kind: 'function', fn: AUTHORITY_GATE,
      find: "    IF (vr.role_in_force(v_holder, 'FUND_HOLDER', p_book.asset_id, v_at)).party_role_id IS NULL THEN",
      replace: "    IF false THEN -- UNSAFE: the fund holder's role is not checked",
    }],
    probes: [{ file: T.registry, test: "execution needs the merchant's and the fund holder's roles in force" }],
    expect: 'killed',
  },
  {
    id: 'U20',
    title: 'A role change does not wait for commands in flight',
    property: 'Once a role change has taken effect, nothing commits under the previous version',
    edits: [{
      kind: 'function', fn: AUTHORITY_GATE,
      find: '    PERFORM 1 FROM vr.party p WHERE p.party_id IN (p_book.merchant_party_id, v_holder) ORDER BY p.party_id FOR SHARE;',
      replace: '    -- UNSAFE: a role change does not wait for commands in flight',
    }],
    probes: [{ file: T.registry, test: 'a role change waits for commands in flight' }],
    expect: 'killed',
  },
  {
    id: 'U21',
    title: "A merchant API login reads the book's platform-only accounts",
    property: 'Merchant users see their own authorized position, not every account of the book (ADR11)',
    foundation: 'ADR11: "they do not gain visibility into every entry in the entity book"',
    edits: [{ kind: 'policy', table: 'vr.account', policy: 'account_visibility', using: 'true' }],
    probes: [{ file: T.registry, test: 'a merchant API login sees only accounts visible' }],
    expect: 'killed',
  },
  {
    id: 'U22',
    title: 'The maker approves their own correction',
    property: 'A servicing correction needs a second person, not a second login',
    foundation: 'Approval envelope: "Mandatory independent approval: financial corrections"',
    edits: [{
      kind: 'function', fn: 'vr_api.approve_prefund_correction(uuid,text)',
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker may approve their own correction',
    }],
    probes: [{ file: T.corrections, test: 'a contradicted prefund is corrected by two people' }],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U23',
    title: 'Unverified evidence corrects a prefund',
    property: 'A correction takes its amount from verified evidence, never from an operator',
    foundation: 'Adjustment: "No freeform balance overwrite"',
    edits: [{
      kind: 'function', fn: 'vr.load_correction_evidence(uuid,uuid)',
      find: "  IF o.authenticity <> 'VERIFIED' THEN",
      replace: '  IF false THEN -- UNSAFE: unverified evidence may correct a prefund',
    }],
    probes: [CORRECTION_EVIDENCE],
    expect: 'killed',
  },
  {
    id: 'U24',
    title: "A statement line about another movement corrects a prefund",
    property: 'A correction rests on evidence about the same external movement',
    edits: [{
      kind: 'function', fn: 'vr.prefund_correction_target(vr.book,uuid,vr.observation)',
      find: '  IF o.perimeter_id <> m.perimeter_id OR o.movement_ref IS DISTINCT FROM m.movement_ref THEN',
      replace: '  IF false THEN -- UNSAFE: the evidence may be about another movement',
    }],
    probes: [CORRECTION_EVIDENCE],
    expect: 'killed',
  },
  {
    id: 'U25',
    title: 'The maker approves their own settlement destination',
    property: 'A new settlement destination needs a second person, not a second login',
    foundation: 'Approval envelope: "Mandatory independent approval: … new settlement destination"',
    edits: [{
      kind: 'function', fn: APPROVE_DESTINATION,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker may approve their own destination',
    }],
    probes: [{ file: T.destinations, test: 'a new settlement destination is allowlisted by a finance maker and a different person' }],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U26',
    title: 'A stale approval replaces a newer settlement destination',
    property: 'An approval covers the change it was proposed for; a change since then invalidates it',
    foundation: 'Approval envelope: "Changing any sensitive target invalidates approval"',
    edits: [{
      kind: 'function', fn: APPROVE_DESTINATION,
      find: '  IF coalesce(v_latest.version, 0) <> p.destination_version - 1 THEN',
      replace: '  IF false THEN -- UNSAFE: the approval does not check what it replaces',
    }, {
      kind: 'function', fn: APPROVE_DESTINATION,
      find: "  VALUES (c.tenant_id, v_book.book_id, p.destination_version, 'APPROVED', v_book.merchant_party_id, v_book.asset_id,",
      replace: "  VALUES (c.tenant_id, v_book.book_id, coalesce(v_latest.version, 0) + 1, 'APPROVED', v_book.merchant_party_id, "
        + 'v_book.asset_id, -- UNSAFE: applied as the next version, whatever it replaces',
    }],
    probes: [DESTINATION_CHANGE],
    expect: 'killed',
  },
  {
    id: 'U27',
    title: 'A settlement goes to a superseded destination',
    property: 'A settlement goes only to the destination version in force',
    foundation: TAMPERING,
    edits: [{
      kind: 'function', fn: COMMIT_SETTLEMENT,
      find: '  IF d.version <> v_latest.version THEN',
      replace: '  IF false THEN -- UNSAFE: an approved batch commits to the version it named, superseded or not',
    }],
    probes: [ALTERED],
    expect: 'killed',
  },
  {
    id: 'U28',
    title: 'An approval trusts the stored digest of a mutated destination proposal',
    property: 'An approval covers exactly the destination its proposal named',
    foundation: 'RT-D02: "Approval survives destination mutation"',
    edits: [{
      kind: 'function', fn: APPROVE_DESTINATION,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.destination_approval_digest(p) <> p.payload_digest THEN',
      replace: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest THEN -- UNSAFE: the stored proposal is not digested again',
    }],
    probes: [{ file: T.destinations, test: 'an approval covers the exact destination' }],
    expect: 'killed',
  },
  {
    id: 'U29',
    title: 'A merchant login reads who made and who approved each proposal',
    property: 'The mapping of logins to persons stays private to staff',
    foundation: 'Corrections: "Person identity is distinct from login … Identity mapping is private"',
    edits: [
      { kind: 'grant', table: 'vr.approval_proposal', role: 'vr_rt_api' },
      { kind: 'grant', table: 'vr.approval_consumption', role: 'vr_rt_api' },
    ],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U30',
    title: 'A merchant login reads which login recorded each journal',
    property: 'Merchant logins read no login that recorded a row',
    foundation: 'Threat model, privilege escalation: "Least privilege, scoped RBAC, grants review"',
    edits: [{ kind: 'grant', table: 'vr.journal', role: 'vr_rt_api' }],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U31',
    title: 'The proposer approves their own resume',
    property: "A paused tenant resumes only on a second person's approval",
    edits: [{
      kind: 'function', fn: APPROVE_RESUME,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the proposer may approve their own resume',
    }],
    probes: [RESUME],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U32',
    title: 'A pause while paused leaves an earlier resume proposal valid',
    property: 'A resume covers the control state it was proposed for; a later pause invalidates it',
    edits: [{
      kind: 'function', fn: 'vr_api.pause_tenant(text)',
      find: '   WHERE tenant_id = t.tenant_id RETURNING * INTO t;',
      replace: '   WHERE tenant_id = t.tenant_id AND v_changed RETURNING * INTO t; -- UNSAFE: a pause while paused changes nothing',
    }],
    probes: [RESUME_COVERS],
    expect: 'killed',
  },
  {
    id: 'U33',
    title: "A resume is approved after the tenant's exposure changed",
    property: 'A resume covers the exposure it was proposed for',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_RESUME,
      find: '  IF vr.tenant_exposure(c.tenant_id) IS DISTINCT FROM p.exposure THEN',
      replace: '  IF false THEN -- UNSAFE: the tenant may have changed since the proposal',
    }],
    probes: [RESUME_COVERS],
    expect: 'killed',
  },
  {
    id: 'U34',
    title: 'An approval trusts the stored digest of an edited resume proposal',
    property: 'A resume covers exactly what its proposal described',
    edits: [{
      kind: 'function', fn: APPROVE_RESUME,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.control_approval_digest(p) <> p.payload_digest THEN',
      replace: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest THEN -- UNSAFE: the stored proposal is not digested again',
    }],
    probes: [RESUME_COVERS],
    expect: 'killed',
  },
  {
    id: 'U35',
    title: 'The proposer approves their own unfreeze',
    property: "A frozen perimeter opens only on a second person's approval",
    edits: [{
      kind: 'function', fn: APPROVE_UNFREEZE,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the proposer may approve their own unfreeze',
    }],
    probes: [UNFREEZE],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U36',
    title: 'Two people unfreeze a perimeter with a deficit',
    property: 'A deficit keeps the perimeter frozen until its money comes back or a loss allocation',
    edits: [{
      kind: 'function', fn: UNFREEZABLE,
      find: '  IF v_deficit > 0 THEN',
      replace: '  IF false THEN -- UNSAFE: an approval lifts a freeze over a deficit',
    }],
    probes: [UNFREEZE],
    expect: 'killed',
  },
  {
    id: 'U37',
    title: 'Two people unfreeze a perimeter with a gap that a recovery found',
    property: 'A recovery gap keeps the perimeter frozen until an approved reconstruction',
    edits: [{
      kind: 'function', fn: UNFREEZABLE,
      find: '  IF v_gap IS NOT NULL THEN',
      replace: '  IF false THEN -- UNSAFE: an approval lifts a freeze over a recovery gap',
    }],
    // A missing order (0035) and a missing batch (0036) have an approved reconstruction: what is left of a gap is a
    // contradiction.
    probes: [EXACT, EXACT_BATCH],
    expect: 'killed',
  },
  {
    id: 'U38',
    title: "An unfreeze is approved after the perimeter's exposure changed",
    property: 'An unfreeze covers the exposure it was proposed for',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_UNFREEZE,
      find: '  IF vr.book_exposure(v_book.book_id) IS DISTINCT FROM p.exposure THEN',
      replace: '  IF false THEN -- UNSAFE: the perimeter may have changed since the proposal',
    }],
    probes: [UNFREEZE],
    expect: 'killed',
  },
  {
    id: 'U39',
    title: 'A perimeter is unfrozen while the receipt inventory is open',
    property: 'No perimeter is unfrozen before the inventory is complete',
    edits: [{
      kind: 'function', fn: APPROVE_UNFREEZE,
      find: '  IF EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL) THEN',
      replace: '  IF false THEN -- UNSAFE: a perimeter is unfrozen while the receipt inventory is open',
    }],
    probes: [CONTROLS_IN_RECOVERY],
    expect: 'killed',
  },
  {
    id: 'U40',
    title: 'A resume reads the authority epoch without locking it',
    property: 'A resume and a recovery declared at the same time cannot miss each other',
    edits: [{
      kind: 'function', fn: APPROVE_RESUME,
      find: '  v_epoch := vr.lock_epoch();',
      replace: '  v_epoch := (SELECT e.current_epoch FROM vr.authority_epoch e); -- UNSAFE: the epoch is read, not locked',
    }],
    probes: [CONTROL_RACE],
    expect: 'killed',
  },
  {
    id: 'U41',
    title: 'An unfreeze reads the authority epoch without locking it',
    property: 'An unfreeze and a recovery declared at the same time cannot miss each other',
    edits: [{
      kind: 'function', fn: APPROVE_UNFREEZE,
      find: '  v_epoch := vr.lock_epoch();',
      replace: '  v_epoch := (SELECT e.current_epoch FROM vr.authority_epoch e); -- UNSAFE: the epoch is read, not locked',
    }],
    probes: [CONTROL_RACE],
    expect: 'killed',
  },
  {
    id: 'U42',
    title: 'A second perimeter counts the same processor account under a respelled reference',
    property: 'One external account is counted by one funding perimeter',
    foundation: 'Evolution model: "a deliberately unsafe copied-backing counterexample"',
    edits: [{
      kind: 'function', fn: 'vr.account_key(text)',
      find: `SELECT upper(regexp_replace(p_ref COLLATE "C", '[^A-Za-z0-9]', '', 'g'))`,
      replace: 'SELECT p_ref -- UNSAFE: references are compared as written',
    }],
    probes: [COUNT_ONCE],
    expect: 'killed',
  },
  {
    id: 'U43',
    title: 'Provisioning accepts a virtual allocation or cash as a funding perimeter',
    property: 'Only a direct enforceable claim is a perimeter; shared-pool and custody backing stay disabled',
    foundation: 'System architecture §3: "custody/shared-pool access requires its own accepted profile"',
    edits: [{
      kind: 'function', fn: CREATE_PERIMETER,
      find: "  IF p_backing_kind <> 'ENFORCEABLE_CLAIM' THEN",
      replace: '  IF false THEN -- UNSAFE: a virtual allocation or cash is accepted as a perimeter',
    }],
    probes: [BACKING_KIND],
    expect: 'held',
    heldBy: 'the table constraint funding_perimeter_entry_profile still refuses the row, and the command reports it '
          + 'as the same refusal (VR422)',
  },
  {
    id: 'U44',
    title: 'A reservation checks the merchant\'s entitlement but not the accessible backing',
    property: 'A reservation is limited by the accessible backing as well as by the entitlement',
    foundation: '§2: "New allocation checks both the customer\'s remaining entitlement and the shared accessible funding budget"',
    edits: [{
      kind: 'function', fn: 'vr.open_accounts(uuid,uuid,text,uuid)',
      find: 'ch.normal_side, ch.floor_policy,',
      replace: "ch.normal_side, CASE WHEN ch.chart_code = 'P100' THEN 'NONE' ELSE ch.floor_policy END, "
             + '-- UNSAFE: the accessible backing has no floor',
    }],
    probes: [BACKING_CAP],
    expect: 'killed',
  },
  {
    id: 'U45',
    title: 'A replacement settlement destination is in force from its approval',
    property: 'A changed destination takes effect only after the cooling period; nothing settles before then',
    foundation: COOLING_POLICY,
    edits: [{
      kind: 'function', fn: PROPOSE_BATCH,
      find: '  IF now() < vr.destination_usable_from(v_latest) THEN',
      replace: '  IF false THEN -- UNSAFE: a batch names a new destination from its approval',
    }, {
      kind: 'function', fn: COMMIT_SETTLEMENT,
      find: '  IF now() < vr.destination_usable_from(v_latest) THEN',
      replace: '  IF false THEN -- UNSAFE: a new destination is in force from its approval',
    }],
    probes: [SESSION_THEFT],
    expect: 'killed',
  },
  {
    id: 'U46',
    title: 'A replacement settlement destination waits a token second instead of the book\'s cooling period',
    property: 'A changed destination waits the cooling period its book was created with',
    foundation: COOLING_POLICY,
    edits: [{
      kind: 'function', fn: APPROVE_DESTINATION,
      find: 'ELSE v_book.destination_cooling_seconds END;',
      replace: "ELSE 1 END; -- UNSAFE: a token second instead of the book's cooling period",
    }],
    probes: [BOOK_COOLING],
    expect: 'killed',
  },
  {
    id: 'U47',
    title: 'The cooling period of a settlement destination counts from its proposal',
    property: 'The cooling period starts at the approval that gives the destination its authority',
    foundation: COOLING_POLICY,
    edits: [{
      kind: 'function', fn: APPROVE_DESTINATION,
      find: 'session_user, c.person_id, v_cooling, clock_timestamp())',
      replace: 'session_user, c.person_id, v_cooling, p.created_at) -- UNSAFE: the cooling counts from the proposal',
    }],
    probes: [COOLS_FROM_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U48',
    title: 'A payout under review is dispatched without its approval',
    property: 'A payout under review goes out only with a checker\'s approval of its exact instruction digest',
    foundation: REVIEW_POLICY,
    edits: [{
      kind: 'function', fn: COMMIT_DISPATCH,
      find: 'IF EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.instruction_id = v_ins.instruction_id',
      replace: 'IF false AND EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.instruction_id = v_ins.instruction_id '
             + '-- UNSAFE: the gateway dispatches a payout nobody approved',
    }],
    probes: [PAYOUT_THEFT],
    expect: 'killed',
  },
  {
    id: 'U49',
    title: 'The maker of a payout approves it',
    property: 'The checker of a payout is a person other than its maker, whichever logins either uses',
    foundation: INDEPENDENT,
    edits: [{
      kind: 'function', fn: APPROVE_PAYOUT,
      find: '  IF c.person_id = r.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker approves their own payout',
    }],
    probes: [PAYOUT_THEFT],
    expect: 'held',
    heldBy: 'the table constraint payout_review_independent still refuses the approval, and the command reports it as '
          + 'the same refusal (VR428)',
  },
  {
    id: 'U50',
    title: 'A service login approves a payout',
    property: 'A payout checker is a human session: a login bound to a person, never a service login',
    foundation: 'Roles: "Service principals are distinct from human sessions"',
    edits: [{
      kind: 'function', fn: APPROVE_PAYOUT,
      find: '  IF c.person_id IS NULL THEN',
      replace: '  IF false THEN -- UNSAFE: a service login approves payouts',
    }],
    probes: [PAYOUT_THEFT],
    expect: 'held',
    heldBy: 'a service login holds no checker scope, so the scope check refuses its approval first (VR403): binding '
          + 'refuses that scope to a login without a person, and so does the table constraint login_binding_checker_person '
          + '(0023). The table constraint payout_review_approval stands behind both',
  },
  {
    id: 'U51',
    title: 'An approval names any digest, not the instruction\'s',
    property: 'A checker approves the payout\'s exact instruction digest',
    foundation: REVIEW_POLICY,
    edits: [{
      kind: 'function', fn: APPROVE_PAYOUT,
      find: '  IF p_payload_digest IS DISTINCT FROM v_ins.payload_digest OR vr.digest(v_ins.payload) <> v_ins.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: an approval of any digest is recorded',
    }],
    probes: [EXACT_DIGEST],
    expect: 'killed',
  },
  {
    id: 'U52',
    title: 'A payout is approved after its hold has run out',
    property: 'A payout is approved only while it can still be dispatched',
    foundation: 'Approval envelope: "effective/expiry time and single-use consume event"',
    edits: [{
      kind: 'function', fn: APPROVE_PAYOUT,
      find: '  IF now() >= v_res.expires_at THEN',
      replace: '  IF false THEN -- UNSAFE: an expired payout is approved',
    }],
    probes: [EXACT_DIGEST],
    expect: 'killed',
  },
  {
    id: 'U53',
    title: 'A payout is approved while its tenant is paused',
    property: 'An approval gives new authority, so it is refused while the tenant is paused or the perimeter frozen',
    foundation: 'Roles: "Authorization rechecks current restrictions at consumption, not only when a proposal was created"',
    edits: [{
      kind: 'function', fn: APPROVE_PAYOUT,
      find: '  PERFORM vr.require_execution_open(v_tenant, v_book);',
      replace: '  -- UNSAFE: the approval ignores a pause or a freeze',
    }],
    probes: [EXACT_DIGEST],
    expect: 'killed',
  },
  {
    id: 'U54',
    title: 'A review that nobody approved makes its beneficiary known',
    property: 'A beneficiary is known to a tenant only once a checker has approved a payout to it',
    foundation: REVIEW_POLICY,
    edits: [{
      kind: 'function', fn: 'vr.beneficiary_known(uuid,text,text)',
      find: 'AND r.approved_at IS NOT NULL)',
      replace: ') -- UNSAFE: a pending review makes the beneficiary known',
    }],
    probes: [STAYS_NEW],
    expect: 'killed',
  },
  {
    id: 'U55',
    title: 'A payout of exactly the high-value threshold needs no checker',
    property: 'A payout of at least the book\'s high-value threshold needs a checker',
    foundation: REVIEW_POLICY,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: 'v_high := v_amount >= v_book.payout_review_from;',
      replace: 'v_high := v_amount > v_book.payout_review_from; -- UNSAFE: the threshold itself needs no checker',
    }],
    probes: [STAYS_NEW],
    expect: 'killed',
  },
  {
    id: 'U56',
    title: 'A payout to a new beneficiary needs no checker',
    property: 'A payout of at least the book\'s new-beneficiary threshold to a beneficiary no checker has approved needs a checker',
    foundation: 'Threat model: "Merchant account takeover; stolen session changes payout recipient"',
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: 'v_new := v_amount >= v_book.new_beneficiary_review_from',
      replace: 'v_new := false AND v_amount >= v_book.new_beneficiary_review_from -- UNSAFE: new beneficiaries are paid unchecked',
    }],
    probes: [PAYOUT_THEFT],
    expect: 'killed',
  },
  {
    id: 'U57',
    title: 'Payouts past the amount cap need no checker',
    property: 'Payouts that need no checker take at most the book\'s amount cap within its window',
    foundation: VELOCITY_CAPS,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: 'v_over := v_used_amount + v_amount > v_book.payout_velocity_amount',
      replace: 'v_over := false AND v_used_amount + v_amount > v_book.payout_velocity_amount -- UNSAFE: the amount cap is ignored',
    }],
    probes: [KEY_THEFT],
    expect: 'killed',
  },
  {
    id: 'U58',
    title: 'An accepted payout takes nothing from the caps',
    property: 'A payout that needed no checker counts against the caps from its acceptance until it is cancelled',
    foundation: WITHDRAWALS,
    edits: [{
      kind: 'function', fn: FOLLOW_PAYOUT,
      find: 'PERFORM vr.count_payout(NEW, true);',
      replace: 'NULL; -- UNSAFE: the totals never learn of it',
    }],
    probes: [KEY_THEFT],
    expect: 'killed',
  },
  {
    id: 'U59',
    title: 'Payouts past the count cap need no checker',
    property: 'At most the book\'s count cap of payouts within its window need no checker',
    foundation: VELOCITY_CAPS,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: 'OR v_used_count + 1 > v_book.payout_velocity_count;',
      replace: '; -- UNSAFE: the count cap is ignored',
    }],
    probes: [WINDOW],
    expect: 'killed',
  },
  {
    id: 'U60',
    title: 'The caps leave out the payout being accepted',
    property: 'A payout needs no checker only if what it takes, added to what the window already took, stays within the caps',
    foundation: WITHIN_CAPS,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: 'v_over := v_used_amount + v_amount > v_book.payout_velocity_amount',
      replace: 'v_over := v_used_amount > v_book.payout_velocity_amount -- UNSAFE: the payout itself is not counted',
    }],
    probes: [WHAT_COUNTS],
    expect: 'killed',
  },
  {
    id: 'U61',
    title: 'Payouts of one book do not wait for each other',
    property: 'Payouts accepted at the same time cannot pass the caps together',
    foundation: 'Capacity: "Reserve transaction locks account limits and funding rows"',
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: 'SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id FOR UPDATE;',
      replace: 'SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id; '
             + '-- UNSAFE: payouts of a book read the caps side by side',
    }],
    probes: [TOGETHER],
    expect: 'killed',
  },
  {
    id: 'U62',
    title: 'One operations person raises a book\'s payout limits',
    property: 'A change that raises a payout limit takes effect only with a second person\'s approval',
    foundation: RISK_LIMIT,
    edits: [{
      kind: 'function', fn: LOWER_LIMITS,
      find: '  IF cardinality(v_raised) > 0 THEN',
      replace: '  IF false AND cardinality(v_raised) > 0 THEN -- UNSAFE: the lowering command takes raises too',
    }],
    probes: [WHAT_RAISES],
    expect: 'held',
    heldBy: 'vr.payout_limit_change refuses a raise without an approved proposal (payout_limit_change_raise_approved), '
          + 'whoever writes it, and the command reports it as the same VR412',
  },
  {
    id: 'U63',
    title: 'The proposer approves their own raise',
    property: 'The checker of a change of payout limits is a person other than its maker, whichever logins either uses',
    foundation: INDEPENDENT,
    edits: [{
      kind: 'function', fn: APPROVE_LIMITS,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false AND c.person_id = p.maker_person_id THEN -- UNSAFE: the maker\'s person may approve',
    }],
    probes: [TWO_PEOPLE],
    expect: 'held',
    heldBy: 'vr.payout_limit_change refuses a change applied by the person who proposed it (payout_limit_change_independent), '
          + 'whoever writes it, and the command reports it as VR428',
  },
  {
    id: 'U64',
    title: 'A shorter window passes as a lowering',
    property: 'Shortening the window of the velocity caps raises them, as raising a cap does',
    foundation: RISK_LIMIT,
    edits: [{
      kind: 'function', fn: 'vr.payout_limits_raised(jsonb,jsonb)',
      find: "(p_after->>'payout_velocity_seconds')::integer < (p_before->>'payout_velocity_seconds')::integer",
      replace: "(p_after->>'payout_velocity_seconds')::integer > (p_before->>'payout_velocity_seconds')::integer "
             + '/* UNSAFE: the window\'s direction is reversed */',
    }],
    probes: [WHAT_RAISES],
    expect: 'killed',
  },
  {
    id: 'U65',
    title: 'A proposal outlives a change of the limits it was made for',
    property: 'An approval of new payout limits applies only to the limits it was proposed against',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_LIMITS,
      find: '  IF v_book.payout_limits_version <> p.limits_version THEN',
      replace: '  IF false AND v_book.payout_limits_version <> p.limits_version THEN -- UNSAFE: a stale proposal still applies',
    }],
    probes: [INVALIDATES],
    expect: 'killed',
  },
  {
    id: 'U66',
    title: 'A raise is approved while the tenant is paused',
    property: 'A raise takes effect only while the tenant is active and the perimeter open',
    foundation: 'Roles: "Authorization rechecks current restrictions at consumption, not only when a proposal was created"',
    edits: [{
      kind: 'function', fn: APPROVE_LIMITS,
      find: '  IF cardinality(vr.payout_limits_raised(p.limits_before, p.limits_after)) > 0 THEN',
      replace: '  IF false AND cardinality(vr.payout_limits_raised(p.limits_before, p.limits_after)) > 0 THEN '
             + '-- UNSAFE: restrictions are checked only at the proposal',
    }],
    probes: [WHAT_RAISES],
    expect: 'killed',
  },
  {
    id: 'U67',
    title: 'A book\'s limits change without a recorded change',
    property: 'Whoever writes the book, its payout limits are those of its latest recorded change',
    foundation: 'Threat model, payout API key compromise: "stolen narrow key cannot cross tenant or raise limit"',
    edits: [{
      kind: 'function', fn: 'vr.require_recorded_payout_limits()',
      find: '  IF (vr.payout_limits(NEW), NEW.payout_limits_version) IS DISTINCT FROM '
          + '(vr.payout_limits(OLD), OLD.payout_limits_version)',
      replace: '  IF false AND (vr.payout_limits(NEW), NEW.payout_limits_version) IS DISTINCT FROM '
             + '(vr.payout_limits(OLD), OLD.payout_limits_version) -- UNSAFE: the book takes any limits',
    }],
    probes: [RECORDED],
    expect: 'killed',
  },
  {
    id: 'U68',
    title: 'A merchant login reads who changed its payout limits',
    property: 'The mapping of logins to persons stays private to staff',
    foundation: 'Corrections: "Person identity is distinct from login … Identity mapping is private"',
    edits: [{ kind: 'grant', table: 'vr.payout_limit_change', role: 'vr_rt_api' }],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U69',
    title: 'An event is recorded without its deliveries',
    property: 'Every event reaches each active channel subscribed to its type, in the transaction of its fact',
    foundation: SAME_TRANSACTION,
    edits: [{
      kind: 'function', fn: EMIT,
      find: "   WHERE ch.tenant_id = p_tenant AND ch.state = 'ACTIVE'",
      replace: "   WHERE false AND ch.tenant_id = p_tenant AND ch.state = 'ACTIVE' /* UNSAFE: no fan-out */",
    }],
    probes: [FAN_OUT],
    expect: 'killed',
  },
  {
    id: 'U70',
    title: 'A disabled channel still receives new events',
    property: 'A disabled channel gets no delivery of a later event',
    foundation: DISABLE_DESTINATION,
    edits: [{
      kind: 'function', fn: EMIT,
      find: "ch.tenant_id = p_tenant AND ch.state = 'ACTIVE' AND",
      replace: 'ch.tenant_id = p_tenant /* UNSAFE: disabled channels too */ AND',
    }],
    probes: [CONTAINMENT],
    expect: 'killed',
  },
  {
    id: 'U71',
    title: 'A worker sends the pending deliveries of a disabled channel',
    property: 'Once a channel is disabled, nothing more is sent to its endpoint',
    foundation: DISABLE_DESTINATION,
    edits: [{
      kind: 'function', fn: CLAIM,
      find: " AND k.state = 'ACTIVE'",
      replace: ' /* UNSAFE: disabled channels too */',
    }],
    probes: [CONTAINMENT],
    expect: 'killed',
  },
  {
    id: 'U72',
    title: 'A worker claims a delivery that another worker holds',
    property: 'A delivery is held by one attempt at a time, until its lease runs out in database time',
    foundation: 'Core entities: "Use database time for lease/deadline checks."',
    edits: [{
      kind: 'function', fn: CLAIM,
      find: 'AND (y.lease_until IS NULL OR y.lease_until <= now())',
      replace: '/* UNSAFE: a held lease is ignored */',
    }],
    probes: [LEASE],
    expect: 'killed',
  },
  {
    id: 'U73',
    title: 'A failed delivery is sent again at once',
    property: 'A failed attempt is retried only after its backoff, which doubles with each attempt',
    foundation: RETRIES,
    edits: [{
      kind: 'function', fn: CLAIM,
      find: ' AND y.next_attempt_at <= now()',
      replace: ' /* UNSAFE: no backoff */',
    }],
    probes: [BACKOFF],
    expect: 'killed',
  },
  {
    id: 'U74',
    title: 'A late failure takes over a delivery that another worker holds',
    property: 'Only the attempt that holds the lease reschedules a delivery; a stale failure changes nothing',
    foundation: AT_LEAST_ONCE,
    edits: [{
      kind: 'function', fn: REPORT,
      find: '    ELSIF d.lease_token = p_lease_token THEN',
      replace: '    ELSIF true THEN -- UNSAFE: any attempt reschedules',
    }],
    probes: [LEASE],
    expect: 'killed',
  },
  {
    id: 'U75',
    title: 'The last failed attempt does not end its delivery',
    property: 'A delivery gives up when its last allowed attempt fails',
    foundation: RETRIES,
    edits: [{
      kind: 'function', fn: REPORT,
      find: '      IF d.attempts >= ch.max_attempts THEN',
      replace: '      IF false AND d.attempts >= ch.max_attempts THEN -- UNSAFE: retries never end',
    }],
    probes: [BACKOFF],
    expect: 'killed',
  },
  {
    id: 'U76',
    title: 'A delivery whose last attempt lost its lease goes out again',
    property: 'A delivery makes at most its channel\'s attempts, also when a worker dies holding the last one',
    foundation: RETRIES,
    edits: [{
      kind: 'function', fn: CLAIM,
      find: '    IF d.attempts >= ch.max_attempts THEN',
      replace: '    IF false AND d.attempts >= ch.max_attempts THEN -- UNSAFE: one more attempt',
    }],
    probes: [LEASE],
    expect: 'killed',
  },
  {
    id: 'U77',
    title: 'A channel points at a private or loopback address',
    property: 'An endpoint given as an address is a public one',
    foundation: SSRF,
    edits: [{
      kind: 'function', fn: ENDPOINT_CHECK,
      find: '    IF NOT vr.public_address(v_ip) THEN',
      replace: '    IF false AND NOT vr.public_address(v_ip) THEN -- UNSAFE: any address',
    }],
    probes: [ENDPOINT],
    expect: 'killed',
  },
  {
    id: 'U78',
    title: 'A channel points at an internal host name',
    property: 'An endpoint given as a name is a public host name, not a local or internal one',
    foundation: SSRF,
    edits: [{
      kind: 'function', fn: ENDPOINT_CHECK,
      find: "\n     OR v_host ~ '(^|\\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|arpa)$'",
      replace: ' /* UNSAFE: internal names too */',
    }],
    probes: [ENDPOINT],
    expect: 'killed',
  },
  {
    id: 'U79',
    title: 'A worker reaches another tenant\'s deliveries',
    property: 'A notifications worker claims and reports only its own tenant\'s deliveries',
    foundation: 'Core entities: "each authenticated runtime login is bound privately to one tenant and purpose '
              + '(API/egress/evidence/reconciliation)"',
    edits: [{
      kind: 'function', fn: CLAIM,
      find: 'WHERE k.tenant_id = c.tenant_id AND ',
      replace: 'WHERE /* UNSAFE: any tenant */ ',
    }, {
      kind: 'function', fn: REPORT,
      find: ' AND tenant_id = c.tenant_id FOR UPDATE',
      replace: ' /* UNSAFE: any tenant */ FOR UPDATE',
    }],
    probes: [CONTAINMENT],
    expect: 'held',
    heldBy: 'row-level security on vr.notification_channel and vr.notification_delivery, forced on the kernel\'s owner, still '
          + 'shows a worker only its own tenant\'s: the claim finds nothing of another tenant, and the report answers VR403',
  },
  {
    id: 'U80',
    title: 'A merchant login reads which worker attempted a delivery',
    property: 'The mapping of logins to persons stays private to staff',
    foundation: 'Corrections: "Person identity is distinct from login … Identity mapping is private"',
    edits: [{ kind: 'grant', table: 'vr.notification_attempt', role: 'vr_rt_api' }],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U81',
    title: 'The gateway reads who proposed each approval',
    property: 'Service logins read no login and no person; only staff map logins to persons',
    foundation: SERVICE_PRINCIPALS,
    edits: [{ kind: 'grant', table: 'vr.approval_proposal', role: 'vr_rt_gateway' }],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U82',
    title: 'The evidence service reads which merchant person checked a payout',
    property: 'Service logins read no login and no person; only staff map logins to persons',
    foundation: SERVICE_PRINCIPALS,
    edits: [{ kind: 'grant', table: 'vr.payout_review', role: 'vr_rt_evidence' }],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U83',
    title: 'The notifications worker reads who disabled a channel',
    property: 'Service logins read no login and no person; only staff map logins to persons',
    foundation: SERVICE_PRINCIPALS,
    edits: [{ kind: 'grant', table: 'vr.notification_channel', role: 'vr_rt_reconciliation' }],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U84',
    title: 'Payouts to one beneficiary past its amount cap need no checker',
    property: 'Payouts that need no checker send one beneficiary at most the book\'s amount cap per beneficiary within '
            + 'the window',
    foundation: VELOCITY_CAPS,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: 'v_over_beneficiary := v_ben_used_amount + v_amount > v_book.beneficiary_velocity_amount',
      replace: 'v_over_beneficiary := false AND v_ben_used_amount + v_amount > v_book.beneficiary_velocity_amount '
             + '-- UNSAFE: the amount cap per beneficiary is ignored',
    }],
    probes: [KEY_THEFT_KNOWN],
    expect: 'killed',
  },
  {
    id: 'U85',
    title: 'Payouts to one beneficiary past its count cap need no checker',
    property: 'At most the book\'s count cap per beneficiary of payouts to one beneficiary within the window need no checker',
    foundation: VELOCITY_CAPS,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: 'OR v_ben_used_count + 1 > v_book.beneficiary_velocity_count;',
      replace: '; -- UNSAFE: the count cap per beneficiary is ignored',
    }],
    probes: [PER_BENEFICIARY],
    expect: 'killed',
  },
  {
    id: 'U86',
    title: 'Each version of a beneficiary has caps of its own',
    property: 'A beneficiary\'s caps count the payouts to its method and destination, whichever version names them',
    foundation: WITHDRAWALS,
    edits: [{
      kind: 'function', fn: BENEFICIARY_USED,
      find: 'AND b.method = p_ben.method',
      replace: 'AND o.beneficiary_version_id = p_ben.beneficiary_version_id -- UNSAFE: a new version starts new caps',
    }],
    probes: [PER_BENEFICIARY],
    expect: 'killed',
  },
  {
    id: 'U87',
    title: 'A payout counts against its beneficiary\'s caps only once it is dispatched',
    property: 'A payout that needed no checker counts against its beneficiary\'s caps from its acceptance until it is '
            + 'cancelled',
    foundation: WITHDRAWALS,
    edits: [{
      kind: 'function', fn: BENEFICIARY_USED,
      find: "AND o.state <> 'CANCELLED'",
      replace: "AND o.state NOT IN ('CANCELLED', 'RESERVED') -- UNSAFE: payouts not yet dispatched take nothing",
    }],
    probes: [KEY_THEFT_KNOWN],
    expect: 'killed',
  },
  {
    id: 'U88',
    title: 'A higher amount cap per beneficiary passes as a lowering',
    property: 'Raising a cap per beneficiary raises the book\'s payout limits, as raising a cap of the book does',
    foundation: RISK_LIMIT,
    edits: [{
      kind: 'function', fn: 'vr.payout_limits_raised(jsonb,jsonb)',
      find: "(p_after->>'beneficiary_velocity_amount')::numeric > (p_before->>'beneficiary_velocity_amount')::numeric",
      replace: "(p_after->>'beneficiary_velocity_amount')::numeric < (p_before->>'beneficiary_velocity_amount')::numeric "
             + '/* UNSAFE: the cap\'s direction is reversed */',
    }],
    probes: [WHAT_RAISES],
    expect: 'killed',
  },
  {
    id: 'U89',
    title: 'A login bound without naming scopes pays out',
    property: 'An api login holds the payout scope only if provisioning named it when it bound the login',
    foundation: SCOPE_DEFAULT,
    edits: [{
      kind: 'function', fn: 'vr.bind_login_checked(name,uuid,text,uuid,text[])',
      find: "v_scopes := vr.api_scopes(coalesce(p_scopes, ARRAY['read']));",
      replace: "v_scopes := vr.api_scopes(coalesce(p_scopes, ARRAY['collection', 'payout', 'read'])); "
             + '-- UNSAFE: every scope unless named',
    }],
    probes: [DEFAULT_READ],
    expect: 'killed',
  },
  {
    id: 'U90',
    title: 'A key without the payout scope accepts payouts',
    property: 'accept_payout needs the payout scope',
    foundation: SCOPES,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: "vr.require_api_scope('payout')",
      replace: "vr.require_api_scope('read') /* UNSAFE: a reading key pays out */",
    }],
    probes: [DEFAULT_READ],
    expect: 'killed',
  },
  {
    id: 'U91',
    title: 'A key without the payout scope registers beneficiaries',
    property: 'register_beneficiary needs the payout scope',
    foundation: SCOPES,
    edits: [{
      kind: 'function', fn: 'vr_api.register_beneficiary(text,text)',
      find: "vr.require_api_scope('payout')",
      replace: "vr.require_api_scope('read') /* UNSAFE: a reading key adds payout destinations */",
    }],
    probes: [DEFAULT_READ],
    expect: 'killed',
  },
  {
    id: 'U92',
    title: 'A person\'s key without the checker scope approves payouts',
    property: 'approve_payout needs the checker scope, besides a person other than the maker',
    foundation: MAKER_CHECKER,
    edits: [{
      kind: 'function', fn: 'vr_api.approve_payout(uuid,text)',
      find: "vr.require_api_scope('checker')",
      replace: "vr.require_api_scope('read') /* UNSAFE: a reading person checks payouts */",
    }],
    probes: [DEFAULT_READ],
    expect: 'killed',
  },
  {
    id: 'U93',
    title: 'A collection key cancels the merchant\'s payouts',
    property: 'A login cancels only orders of the kind it may accept: a payout needs the payout scope',
    foundation: SCOPES,
    edits: [{
      kind: 'function', fn: 'vr_api.cancel_order(uuid)',
      find: "c := vr.require_api_scope(CASE v_direction WHEN 'PAYOUT' THEN 'payout' ELSE 'collection' END);",
      replace: "c := vr.require_api_scope('collection'); -- UNSAFE: the order's kind is ignored",
    }],
    probes: [NARROW_KEY],
    expect: 'killed',
  },
  {
    id: 'U94',
    title: 'A key without the collection scope refunds',
    property: 'accept_refund needs the collection scope',
    foundation: SCOPES,
    edits: [{
      kind: 'function', fn: ACCEPT_REFUND,
      find: "vr.require_api_scope('collection')",
      replace: "vr.require_api_scope('read') /* UNSAFE: a reading key refunds */",
    }],
    probes: [DEFAULT_READ],
    expect: 'killed',
  },
  {
    id: 'U95',
    title: 'A key without the read scope reads its tenant\'s rows',
    property: 'An api login without the read scope reads none of its tenant\'s rows directly',
    foundation: SCOPES,
    edits: [{
      kind: 'function', fn: 'vr.rls_api_may_read(name)',
      find: "AND NOT ('read' = ANY (b.scopes))",
      replace: 'AND false /* UNSAFE: the read scope is ignored */',
    }],
    probes: [NO_READ],
    expect: 'killed',
  },
  {
    id: 'U96',
    title: 'A key without the read scope reads the ledger\'s lines',
    property: 'An api login without the read scope reads none of its tenant\'s rows directly',
    foundation: SCOPES,
    edits: [{ kind: 'policy', table: 'vr.entry', policy: 'api_read_scope', using: 'true' }],
    probes: [NO_READ],
    expect: 'held',
    heldBy: 'the account visibility on vr.entry (0009) shows an api login a line only through its account, read as the '
          + 'login itself, and the read scope on vr.account still hides every account from a key without read (U99 '
          + 'removes that one)',
  },
  {
    id: 'U97',
    title: 'A narrowing widens a login\'s scopes',
    property: 'A login\'s scopes are only narrowed, whoever writes the binding; a wider key is a new login',
    foundation: REVOKE,
    edits: [{
      kind: 'function', fn: 'vr.check_scopes_narrowed()',
      find: 'AND NOT coalesce(NEW.scopes <@ OLD.scopes, false)',
      replace: 'AND false /* UNSAFE: scopes may widen */',
    }],
    probes: [ONLY_NARROWED],
    expect: 'killed',
  },
  {
    id: 'U98',
    title: 'A narrowing does not wait for the login\'s commands in flight',
    property: 'When a narrowing returns, no command of the login passes with a scope it removed',
    foundation: REVOKE,
    edits: [{
      kind: 'function', fn: 'vr.require_api_scope(text)',
      find: 'WHERE login_name = session_user FOR SHARE;',
      replace: 'WHERE login_name = session_user; -- UNSAFE: no lock against a narrowing',
    }],
    probes: [IN_FLIGHT],
    expect: 'killed',
  },
  {
    id: 'U99',
    title: 'A key without the read scope reads its tenant\'s accounts',
    property: 'An api login without the read scope reads none of its tenant\'s rows directly',
    foundation: SCOPES,
    edits: [{ kind: 'policy', table: 'vr.account', policy: 'api_read_scope', using: 'true' }],
    probes: [NO_READ],
    expect: 'killed',
  },
  {
    id: 'U100',
    title: 'A maker\'s key approves payouts',
    property: 'Approving a payout needs the checker scope; the payout scope makes payouts and approves none',
    foundation: MAKER_CHECKER,
    edits: [{
      kind: 'function', fn: APPROVE_PAYOUT,
      find: "vr.require_api_scope('checker')",
      replace: "vr.require_api_scope('payout') /* UNSAFE: a maker approves payouts */",
    }],
    probes: [SEPARATE_RIGHTS],
    expect: 'killed',
  },
  {
    id: 'U101',
    title: 'A checker\'s key accepts payouts',
    property: 'Making a payout needs the payout scope; the checker scope approves payouts and makes none',
    foundation: MAKER_CHECKER,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: "vr.require_api_scope('payout')",
      replace: "vr.require_api_scope('checker') /* UNSAFE: a checker makes payouts */",
    }],
    probes: [SEPARATE_RIGHTS],
    expect: 'killed',
  },
  {
    id: 'U102',
    title: 'A service login is bound with the checker scope',
    property: 'Only a person\'s login holds the checker scope',
    foundation: 'Roles: "Service principals are distinct from human sessions"',
    edits: [{
      kind: 'function', fn: 'vr.bind_login_checked(name,uuid,text,uuid,text[])',
      find: "    IF 'checker' = ANY (v_scopes) AND p_person IS NULL THEN",
      replace: '    IF false THEN -- UNSAFE: a service login holds the checker scope',
    }],
    probes: [CHECKER_PERSON],
    expect: 'held',
    heldBy: 'the table constraint login_binding_checker_person still refuses the binding, and the command reports it as '
          + 'the same refusal (VR422)',
  },
  {
    id: 'U103',
    title: 'Operations commits a settlement batch under any digest',
    property: 'Operations commits exactly the approved batch: the digest it names must be the approved one',
    foundation: TAMPERING,
    edits: [{
      kind: 'function', fn: COMMIT_SETTLEMENT,
      find: '  IF p_payload_digest IS DISTINCT FROM b.payload_digest OR vr.settlement_batch_digest(p) <> b.payload_digest THEN',
      replace: "  IF vr.settlement_batch_digest(p) <> b.payload_digest THEN -- UNSAFE: the caller's digest is not compared",
    }],
    probes: [ALTERED],
    expect: 'killed',
  },
  {
    id: 'U104',
    title: 'A commit trusts the stored digest of an edited settlement batch',
    property: 'A batch edited after its approval no longer matches it and commits nothing',
    foundation: 'Threat model, settlement instruction tampering: "altered batch after approval test"',
    edits: [{
      kind: 'function', fn: COMMIT_SETTLEMENT,
      find: '  IF p_payload_digest IS DISTINCT FROM b.payload_digest OR vr.settlement_batch_digest(p) <> b.payload_digest THEN',
      replace: '  IF p_payload_digest IS DISTINCT FROM b.payload_digest THEN -- UNSAFE: the stored batch is not digested again',
    }],
    probes: [ALTERED],
    expect: 'killed',
  },
  {
    id: 'U105',
    title: 'The maker approves their own settlement batch',
    property: 'A settlement batch needs a second person, not a second login',
    foundation: INDEPENDENT,
    edits: [{
      kind: 'function', fn: APPROVE_BATCH,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker approves their own batch',
    }],
    probes: [BATCH_ONCE],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U106',
    title: 'An approval of a settlement batch ignores a destination change since its proposal',
    property: 'A batch is approved only while the destination it names is still the one in force',
    foundation: 'Merchant settlement workflow: "New bank/country/currency invalidates previous approval"',
    edits: [{
      kind: 'function', fn: APPROVE_BATCH,
      find: '  IF v_latest.status IS DISTINCT FROM \'APPROVED\' OR v_latest.destination_id <> p.settlement_destination_id THEN',
      replace: '  IF false THEN -- UNSAFE: the allowlist is judged as it was at the proposal',
    }],
    probes: [ALTERED],
    expect: 'killed',
  },
  {
    id: 'U107',
    title: 'An approved settlement batch commits twice',
    property: 'An approved batch commits once',
    foundation: 'Approval envelope: "single-use consume event"',
    edits: [{
      kind: 'function', fn: COMMIT_SETTLEMENT,
      find: "  IF b.state <> 'APPROVED' THEN",
      replace: '  IF false THEN -- UNSAFE: a committed batch commits again',
    }],
    probes: [BATCH_ONCE, ALTERED],
    expect: 'held',
    heldBy: 'the table constraint obligation_batch_line, one obligation per line of a batch, refuses the second commit, and '
          + 'the command reports it as the same refusal (VR409)',
  },
  {
    id: 'U108',
    title: 'A settlement batch is received on its first receipt',
    property: 'A batch is received only when every line is discharged in full; one receipt does not complete it',
    foundation: 'Merchant settlement workflow: "Partial receipt shows remaining amount; no batch-wide success on one receipt"',
    edits: [{
      kind: 'function', fn: 'vr.follow_batch_discharge()',
      find: 'SET discharged_total = x.arrived,',
      replace: 'SET discharged_total = s.total /* UNSAFE: one receipt completes the batch */,',
    }, {
      kind: 'function', fn: 'vr.follow_batch_discharge()',
      find: "CASE WHEN x.arrived = s.total THEN 'RECEIVED'",
      replace: "CASE WHEN true /* UNSAFE: received on any receipt */ THEN 'RECEIVED'",
    }, {
      kind: 'function', fn: 'vr.check_settlement_batch()',
      find: '     OR (v_discharged, v_returned) <> (b.discharged_total, b.returned_total) THEN',
      replace: '     OR v_returned <> b.returned_total THEN -- UNSAFE: what was received is not recomputed',
    }],
    probes: [PARTIAL_RECEIPT],
    expect: 'killed',
  },
  {
    id: 'U109',
    title: 'What a settlement batch received is not recomputed from its lines',
    property: 'A batch\'s received total is the sum of what its lines received, recomputed at the end of every transaction',
    foundation: 'Settlement: "Batch totals are independently recomputed; one partial line cannot mark the whole batch complete."',
    edits: [{
      kind: 'function', fn: 'vr.check_settlement_batch()',
      find: '     OR (v_discharged, v_returned) <> (b.discharged_total, b.returned_total) THEN',
      replace: '     OR v_returned <> b.returned_total THEN -- UNSAFE: what was received is not recomputed',
    }],
    probes: [PARTIAL_RECEIPT],
    expect: 'killed',
  },
  {
    id: 'U110',
    title: 'A rejected payout keeps its hold',
    property: 'A rejected payout is released at once: principal and fee cap return to available, and its instruction is '
            + 'cancelled before dispatch, for good',
    foundation: 'Common states: "partial/error distinguishes \'request rejected internally\' from \'external result unknown\'"',
    edits: [{
      kind: 'function', fn: REJECT_PAYOUT,
      find: "  v_journal := vr.release_precommit(c.tenant_id, v_book.book_id, p_instruction_id, 'payout.rejected');",
      replace: '  v_journal := NULL; -- UNSAFE: the rejection is recorded and the hold stays reserved',
    }],
    probes: [PAYOUT_REJECTED],
    expect: 'killed',
  },
  {
    id: 'U111',
    title: 'A reading key rejects payouts',
    property: 'Rejecting a payout needs the checker scope: a key that only reads cannot cancel the payouts under review',
    foundation: MAKER_CHECKER,
    edits: [{
      kind: 'function', fn: REJECT_PAYOUT,
      find: "vr.require_api_scope('checker')",
      replace: "vr.require_api_scope('read') /* UNSAFE: a reading key rejects payouts */",
    }],
    probes: [PAYOUT_REJECTED],
    expect: 'killed',
  },
  {
    id: 'U112',
    title: 'The maker of a payout rejects it',
    property: 'The checker of a payout, approving or rejecting, is a person other than its maker, whichever logins either uses',
    foundation: SELF_CHECK,
    edits: [{
      kind: 'function', fn: REJECT_PAYOUT,
      find: '  IF c.person_id = r.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker rejects their own payout',
    }],
    probes: [PAYOUT_REJECTED],
    expect: 'held',
    heldBy: 'the table constraint payout_review_independent still refuses the rejection, and the command reports it as '
          + 'the same refusal (VR428)',
  },
  {
    id: 'U113',
    title: 'A finance maker rejects their own settlement batch',
    property: 'The checker of a batch proposal, approving or rejecting, is a person other than its maker',
    foundation: SELF_CHECK,
    edits: [{
      kind: 'function', fn: REJECT_BATCH,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker rejects their own batch',
    }],
    probes: [BATCH_REJECTED],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U114',
    title: 'A settlement batch proposal is decided twice',
    property: 'A proposal is decided once: an approved batch is not rejected afterwards, nor a rejected proposal again',
    foundation: 'Approval envelope: "single-use consume event"',
    edits: [{
      kind: 'function', fn: REJECT_BATCH,
      find: '  IF EXISTS (SELECT 1 FROM vr.approval_consumption x WHERE x.proposal_id = p_proposal_id) THEN',
      replace: '  IF false THEN -- UNSAFE: a decided proposal is decided again',
    }],
    probes: [BATCH_REJECTED],
    expect: 'held',
    heldBy: 'the primary key of approval_consumption, one decision per proposal, refuses the second decision, and the '
          + 'command reports it as the same refusal (VR409)',
  },
  {
    id: 'U115',
    title: 'A rejection of a settlement batch names any digest',
    property: 'A checker decides on the exact digest of the proposal it was shown',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: REJECT_BATCH,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: a rejection names any digest',
    }],
    probes: [BATCH_REJECTED],
    expect: 'killed',
  },
  {
    id: 'U116',
    title: 'A maker rejects their own proposal',
    property: 'The checker of any proposal, approving or rejecting, is a person other than its maker, whichever logins '
            + 'either uses',
    foundation: INDEPENDENT,
    edits: [{
      kind: 'function', fn: REJECT_PROPOSAL,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker rejects their own proposal',
    }],
    probes: [PROPOSAL_REJECTED],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U117',
    title: 'A rejection of a proposal names any digest',
    property: 'A checker decides on the exact digest of the proposal it was shown',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: REJECT_PROPOSAL,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: a rejection names any digest',
    }],
    probes: [PROPOSAL_REJECTED],
    expect: 'killed',
  },
  {
    id: 'U118',
    title: 'A proposal is rejected after its decision',
    property: 'A proposal is decided once: an approved proposal is not rejected afterwards, nor a rejected one again',
    foundation: 'Approval envelope: "single-use consume event"',
    edits: [{
      kind: 'function', fn: REJECT_PROPOSAL,
      find: '  IF EXISTS (SELECT 1 FROM vr.approval_consumption x WHERE x.proposal_id = p_proposal_id) THEN',
      replace: '  IF false THEN -- UNSAFE: a decided proposal is decided again',
    }],
    probes: [PROPOSAL_REJECTED],
    expect: 'held',
    heldBy: 'the primary key of approval_consumption, one decision per proposal, refuses the second decision, and the '
          + 'command reports it as the same refusal (VR409)',
  },
  {
    id: 'U119',
    title: 'A finance checker rejects another tenant\'s proposal',
    property: 'A checker decides only the proposals of their own tenant',
    foundation: 'Core entities: "each authenticated runtime login is bound privately to one tenant and purpose '
              + '(API/egress/evidence/reconciliation)"',
    edits: [{
      kind: 'function', fn: REJECT_PROPOSAL,
      find: '  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;',
      replace: '  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id; -- UNSAFE: any tenant',
    }],
    probes: [PROPOSAL_REJECTED],
    expect: 'held',
    heldBy: 'row-level security on vr.approval_proposal, forced on the kernel\'s owner, still shows a finance login only '
          + 'its own tenant\'s proposals: the command finds none of another tenant\'s and answers VR403',
  },
  {
    id: 'U120',
    title: 'The table records a decision by the proposal\'s maker',
    property: 'A decision on a proposal of the envelope is by a person other than its maker, whoever writes it',
    foundation: 'Threat model, privilege escalation / self-approval: "role chaining and self-checker negative tests"',
    edits: [TABLE_RULE],
    probes: [TABLE_REFUSES],
    expect: 'killed',
  },
  {
    id: 'U129',
    title: 'A person other than the maker withdraws a proposal',
    property: 'Only its maker withdraws a proposal; anyone else who will not see it approved rejects it as a checker',
    foundation: 'Domain model, approval record: "Maker/checker identities, canonical action digest, expiry, references, '
              + 'reason and irreversible audit sequence"',
    edits: [{
      kind: 'function', fn: WITHDRAW,
      find: '  IF c.person_id IS DISTINCT FROM p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: anyone withdraws the maker\'s proposal',
    }],
    probes: [WITHDRAWN, NO_AUTHORITY],
    expect: 'held',
    heldBy: 'the table of decisions takes a withdrawal only from the proposal\'s maker: a foreign key from the '
          + 'withdrawer to the proposal\'s own maker (approval_consumption_withdrawn_by_maker, 0028), whichever command '
          + 'writes it, which the command reports as the same refusal (VR403)',
  },
  {
    id: 'U130',
    title: 'A withdrawal names any digest',
    property: 'A maker withdraws the exact proposal they name, by its digest',
    foundation: 'Domain model, approval record: "Maker/checker identities, canonical action digest, expiry, references, '
              + 'reason and irreversible audit sequence"',
    edits: [{
      kind: 'function', fn: WITHDRAW,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: a withdrawal names any digest',
    }],
    probes: [WITHDRAWN],
    expect: 'killed',
  },
  {
    id: 'U131',
    title: 'A decided proposal is withdrawn',
    property: 'A proposal is decided once: an approved or rejected proposal is not withdrawn afterwards, nor a withdrawn '
            + 'one again',
    foundation: 'Approval envelope: "single-use consume event"',
    edits: [{
      kind: 'function', fn: WITHDRAW,
      find: '  IF EXISTS (SELECT 1 FROM vr.approval_consumption x WHERE x.proposal_id = p_proposal_id) THEN',
      replace: '  IF false THEN -- UNSAFE: a decided proposal is withdrawn',
    }],
    probes: [WITHDRAWN, NO_AUTHORITY],
    expect: 'held',
    heldBy: 'the primary key of approval_consumption, one decision per proposal, refuses the second decision, and the '
          + 'command reports it as the same refusal (VR409)',
  },
  {
    id: 'U132',
    title: 'A maker withdraws through a login of another tenant',
    property: 'A proposal is withdrawn only through a login of its own tenant, even by its maker',
    foundation: 'Core entities: "each authenticated runtime login is bound privately to one tenant and purpose '
              + '(API/egress/evidence/reconciliation)"',
    edits: [{
      kind: 'function', fn: WITHDRAW,
      find: '  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id AND tenant_id = c.tenant_id;',
      replace: '  SELECT * INTO p FROM vr.approval_proposal WHERE proposal_id = p_proposal_id; -- UNSAFE: any tenant',
    }],
    probes: [WITHDRAWN],
    expect: 'held',
    heldBy: 'row-level security on vr.approval_proposal, forced on the kernel\'s owner, still shows a login only its own '
          + 'tenant\'s proposals: the command finds none of another tenant\'s and answers VR403',
  },
  {
    id: 'U133',
    title: 'A maker withdraws through a login of a purpose that did not propose it',
    property: 'A proposal is withdrawn through the purpose whose command proposes its action',
    foundation: 'Threat model, privilege escalation / self-approval: "Least privilege, scoped RBAC, grants review, '
              + 'separate migration role, external checker"',
    edits: [{
      kind: 'function', fn: WITHDRAW,
      find: '  IF v_purpose <> c.purpose THEN',
      replace: '  IF false THEN -- UNSAFE: any purpose withdraws',
    }],
    probes: [WITHDRAWN],
    expect: 'killed',
  },
  {
    id: 'U134',
    title: 'A withdrawal locks the proposal before the tenant',
    property: RESUME_RACE,
    edits: [{
      kind: 'function', fn: WITHDRAW,
      find: '  PERFORM 1 FROM vr.tenant WHERE tenant_id = c.tenant_id FOR KEY SHARE;',
      replace: '  -- UNSAFE: the proposal is locked before the tenant',
    }],
    probes: [NO_DEADLOCK],
    expect: 'killed',
  },
  {
    id: 'U135',
    title: 'A rejection locks the proposal before the tenant, as before 0028',
    property: RESUME_RACE,
    edits: [{
      kind: 'function', fn: REJECT_PROPOSAL,
      find: '  PERFORM 1 FROM vr.tenant WHERE tenant_id = c.tenant_id FOR KEY SHARE;',
      replace: '  -- UNSAFE: the proposal is locked before the tenant',
    }],
    probes: [NO_DEADLOCK],
    expect: 'killed',
  },
  {
    id: 'U136',
    title: 'A cancelled settlement batch commits',
    property: 'Nothing commits from a cancelled batch: the authority its approval gave is gone',
    foundation: REVOKED_AUTHORITY,
    edits: [COMMITS_CANCELLED],
    probes: [CANCEL_RACE],
    expect: 'held',
    heldBy: 'the batch\'s state machine: the guard on vr.settlement_batch refuses CANCELLED → COMMITTED (VR412), and the '
          + 'commit is rolled back whole, its journals and obligations with it',
  },
  {
    id: 'U137',
    title: 'A cancelled settlement batch commits, and nothing guards its row',
    property: 'Nothing commits from a cancelled batch: the authority its approval gave is gone',
    foundation: REVOKED_AUTHORITY,
    edits: [COMMITS_CANCELLED, {
      kind: 'function', fn: COMMIT_SETTLEMENT,
      find: "  UPDATE vr.settlement_batch SET state = 'COMMITTED', committed_at = now(), updated_at = now()",
      replace: "  UPDATE vr.settlement_batch SET state = 'COMMITTED', committed_at = now(), updated_at = now(),\n"
             + '         cancelled_at = NULL, cancelled_by_login = NULL, cancelled_by_person_id = NULL,\n'
             + '         cancellation_reason = NULL -- UNSAFE: the commit undoes the cancellation',
    }, {
      kind: 'function', fn: 'vr.guard_update()',
      find: "  IF TG_OP = 'DELETE' THEN",
      replace: "  IF TG_TABLE_NAME = 'settlement_batch' THEN RETURN NEW; END IF; -- UNSAFE: nothing guards a batch's row\n"
             + "  IF TG_OP = 'DELETE' THEN",
    }],
    probes: [CANCEL_RACE],
    expect: 'killed',
  },
  {
    id: 'U138',
    title: 'A committed settlement batch is cancelled',
    property: 'A batch is cancelled before its commit or not at all: what operations committed stays owed',
    foundation: NO_EARLY_PROMISE,
    edits: [{
      kind: 'function', fn: CANCEL_BATCH,
      find: "  IF b.state <> 'APPROVED' THEN",
      replace: '  IF false THEN -- UNSAFE: a committed batch is cancelled',
    }],
    probes: [CANCEL_RACE],
    expect: 'held',
    heldBy: 'the batch\'s state machine: the guard on vr.settlement_batch refuses COMMITTED → CANCELLED (VR412). Behind it, a '
          + 'cancelled batch has no commit time (settlement_batch_state) and no obligation (the recomputation at the end '
          + 'of the transaction)',
  },
  {
    id: 'U139',
    title: 'A cancellation does not lock the batch or its book',
    property: 'A cancellation and a commit at the same time leave one outcome',
    foundation: 'Runbook of a pause and suspension (RB01): "Acquire the same scope lock used by dispatch commitment"',
    edits: [{
      kind: 'function', fn: CANCEL_BATCH,
      find: '  PERFORM vr.lock_servicing_book(c.tenant_id, v_book_id);',
      replace: '  -- UNSAFE: a commit in flight is not waited for',
    }, {
      kind: 'function', fn: CANCEL_BATCH,
      find: '  SELECT * INTO STRICT b FROM vr.settlement_batch WHERE batch_id = p_batch_id FOR UPDATE;',
      replace: '  SELECT * INTO STRICT b FROM vr.settlement_batch WHERE batch_id = p_batch_id; -- UNSAFE: the batch is not locked',
    }],
    probes: [CANCEL_RACE],
    expect: 'held',
    heldBy: 'the cancellation\'s own UPDATE waits for the batch\'s row, which the commit has written, and the batch\'s state '
          + 'machine then refuses COMMITTED → CANCELLED (VR412)',
  },
  {
    id: 'U140',
    title: 'A cancellation names any digest',
    property: 'A batch is cancelled by its exact digest, as it was approved',
    foundation: 'Domain model, approval record: "Maker/checker identities, canonical action digest, expiry, references, '
              + 'reason and irreversible audit sequence"',
    edits: [{
      kind: 'function', fn: CANCEL_BATCH,
      find: '  IF p_payload_digest IS DISTINCT FROM b.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: a cancellation names any digest',
    }],
    probes: [BATCH_CANCELLED],
    expect: 'killed',
  },
  {
    id: 'U141',
    title: 'A finance login of another tenant cancels a batch',
    property: 'A batch is cancelled only through a login of its own tenant',
    foundation: 'Core entities: "each authenticated runtime login is bound privately to one tenant and purpose '
              + '(API/egress/evidence/reconciliation)"',
    edits: [{
      kind: 'function', fn: CANCEL_BATCH,
      find: '  SELECT book_id INTO v_book_id FROM vr.settlement_batch WHERE batch_id = p_batch_id AND tenant_id = c.tenant_id;',
      replace: '  SELECT book_id INTO v_book_id FROM vr.settlement_batch WHERE batch_id = p_batch_id; -- UNSAFE: any tenant',
    }],
    probes: [BATCH_CANCELLED],
    expect: 'held',
    heldBy: 'row-level security on vr.settlement_batch, forced on the kernel\'s owner, still shows a login only its own '
          + 'tenant\'s batches: the command finds none of another tenant\'s and answers VR403',
  },
  {
    id: 'U142',
    title: 'A batch is cancelled only while its tenant and its book are open',
    property: 'An approved batch is taken back while the tenant is paused or the book is frozen, before anything could commit '
            + 'from it again',
    foundation: REVOKED_AUTHORITY,
    edits: [{
      kind: 'function', fn: CANCEL_BATCH,
      find: '  PERFORM vr.lock_servicing_book(c.tenant_id, v_book_id);',
      replace: '  PERFORM vr.require_execution_open(vr.lock_tenant(c.tenant_id),\n'
             + '                                    vr.lock_servicing_book(c.tenant_id, v_book_id)); -- UNSAFE: only when open',
    }],
    probes: [CANCELLED_ANYWAY],
    expect: 'killed',
  },
  {
    id: 'U143',
    title: 'An obligation is written into a cancelled batch',
    property: 'A cancelled batch owes nothing: it is recomputed at the end of every transaction that writes an obligation',
    foundation: 'Settlement: "Batch totals are independently recomputed; one partial line cannot mark the whole batch complete."',
    edits: [{
      kind: 'function', fn: 'vr.check_settlement_batch()',
      find: "  IF (CASE WHEN b.state IN ('APPROVED', 'CANCELLED') THEN cardinality(v_amounts) <> 0",
      replace: "  IF (CASE WHEN b.state = 'CANCELLED' THEN false /* UNSAFE: a cancelled batch is not recomputed */\n"
             + "           WHEN b.state = 'APPROVED' THEN cardinality(v_amounts) <> 0",
    }],
    probes: [CANCELLED_WHOLE],
    expect: 'killed',
  },
  {
    id: 'U144',
    title: 'A merchant login reads who cancelled its settlement batch',
    property: 'The mapping of logins to persons stays private to staff',
    foundation: 'Corrections: "Person identity is distinct from login … Identity mapping is private"',
    edits: [{ kind: 'grant', table: 'vr.settlement_batch', role: 'vr_rt_api' }],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U145',
    title: 'A settlement batch approved before a recovery is committed after it',
    property: 'A batch restored from a backup settles nothing: the lost primary may have committed it already, or '
            + 'cancelled it',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: COMMIT_SETTLEMENT,
      find: '  IF p.authorization_epoch IS DISTINCT FROM v_epoch THEN',
      replace: '  IF false THEN -- UNSAFE: a batch of an older epoch commits',
    }],
    probes: [BATCH_RESTORED],
    expect: 'killed',
  },
  {
    id: 'U146',
    title: 'A settlement batch proposed before a recovery is approved after it',
    property: 'A proposal restored from a backup is not approved: the lost primary may have approved and committed it',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: APPROVE_BATCH,
      find: '  IF p.authorization_epoch IS DISTINCT FROM v_epoch THEN',
      replace: '  IF false THEN -- UNSAFE: a proposal of an older epoch is approved',
    }],
    probes: [BATCH_RESTORED],
    expect: 'killed',
  },
  {
    id: 'U147',
    title: 'A settlement commit reads the authority epoch without holding it',
    property: 'A commit and an advance of the epoch at the same time wait for each other: nothing commits under an epoch '
            + 'that is over',
    foundation: 'Dispatch authority (T2): "gateway locks instruction, scope/epoch and reservation"',
    edits: [{
      kind: 'function', fn: COMMIT_SETTLEMENT,
      find: '  v_epoch := vr.lock_epoch();',
      replace: '  SELECT current_epoch INTO STRICT v_epoch FROM vr.authority_epoch; -- UNSAFE: the epoch is not held',
    }],
    probes: [BATCH_EPOCH],
    expect: 'killed',
  },
  {
    id: 'U148',
    title: 'The digest of a settlement batch leaves out its epoch',
    property: 'The checker approves a batch with the epoch it was proposed under: an older batch given the current one no '
            + 'longer digests',
    foundation: 'Settlement: "distinct approval and immutable instruction hash"',
    edits: [{
      kind: 'function', fn: BATCH_DIGEST,
      find: "    'authorization_epoch', p.authorization_epoch::text,",
      replace: '    -- UNSAFE: the digest leaves out the epoch',
    }],
    probes: [BATCH_EPOCH],
    expect: 'killed',
  },
  {
    id: 'U161',
    title: 'The exposure leaves out the settlement destination',
    property: 'The two people who resume a tenant approve where its settlements go: a destination that a restore brought '
            + 'back in force is shown, and a change of it since the proposal refuses the approval',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: BOOK_EXPOSURE,
      find: 'FROM vr.latest_settlement_destination(b.book_id) d WHERE d.destination_id IS NOT NULL),',
      replace: 'FROM vr.latest_settlement_destination(b.book_id) d WHERE false), -- UNSAFE: the destination is not shown',
    }],
    probes: [EXPOSURE_NAMES],
    expect: 'killed',
  },
  {
    id: 'U162',
    title: 'The exposure leaves out the payout limits',
    property: 'The two people who resume a tenant approve what pays out without a second person: limits that a restore '
            + 'raised back are shown, and a change of them since the proposal refuses the approval',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: BOOK_EXPOSURE,
      find: "    'payout_limits', CASE b.book_class WHEN 'SERVICING'",
      replace: "    'payout_limits', CASE b.book_class WHEN 'NONE' -- UNSAFE: the limits are not shown",
    }],
    probes: [EXPOSURE_NAMES],
    expect: 'killed',
  },
  {
    id: 'U163',
    title: 'The exposure leaves out the approved batches',
    property: 'The two people who resume a tenant see which settlement batches are approved and not yet committed, and a '
            + 'change of them since the proposal refuses the approval',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: BOOK_EXPOSURE,
      find: "WHERE s.book_id = b.book_id AND s.state = 'APPROVED'))",
      replace: 'WHERE false)) -- UNSAFE: the batches are not shown',
    }],
    probes: [EXPOSURE_NAMES],
    expect: 'killed',
  },
  {
    id: 'U164',
    title: 'A settlement rebuilt from its receipt gets new obligations',
    property: 'Reconstruction keeps the original obligations and recognition keys of a settlement, so the bank evidence '
            + 'of the lost one still finds what it discharges',
    foundation: ORIGINAL_KEYS,
    // Since 0036 one function records a settlement that a receipt shows, rebuilt from it or reconstructed by approval.
    edits: [{
      kind: 'function', fn: REBUILD_SETTLEMENT,
      find: '  FOR i IN 1 .. cardinality(q.settlement_lines) LOOP',
      replace: '  FOR i IN 1 .. cardinality(q.settlement_lines) LOOP\n'
             + '    p_obligation_ids[i] := gen_random_uuid(); -- UNSAFE: a new identity for the lost settlement',
    }],
    probes: [SETTLEMENT_REBUILT, BATCH_REBUILT],
    expect: 'killed',
  },
  {
    id: 'U165',
    title: 'A receipt that names another digest than the approved batch settles it',
    property: 'A receipt settles only the batch two people approved: its digest is the batch\'s, and the stored proposal '
            + 'still digests to it',
    foundation: 'Settlement: "distinct approval and immutable instruction hash"',
    edits: [{
      kind: 'function', fn: RECONSTRUCT_SETTLEMENT,
      find: '        OR b.payload_digest <> p_payload_digest OR vr.settlement_batch_digest(p) <> b.payload_digest',
      replace: '        -- UNSAFE: the digest is not compared',
    }],
    probes: [RECEIPT_CHECKED],
    expect: 'killed',
  },
  {
    id: 'U166',
    title: 'A receipt whose lines are not the approved ones is not a contradiction',
    property: 'A receipt whose lines differ from the approved batch is recorded as a conflict and freezes the perimeter',
    foundation: TAMPERING,
    edits: [{
      kind: 'function', fn: RECONSTRUCT_SETTLEMENT,
      find: '        OR p.settlement_lines <> v_lines',
      replace: '        -- UNSAFE: the lines are not compared',
    }],
    probes: [RECEIPT_CHECKED],
    expect: 'killed',
  },
  {
    id: 'U167',
    title: 'A receipt of another authority epoch settles the batch',
    property: 'A receipt settles a batch only under the epoch it was proposed under: one approved since the recovery '
            + 'began waits for the resume and for operations',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: RECONSTRUCT_SETTLEMENT,
      find: '        OR p.authorization_epoch IS DISTINCT FROM p_authorization_epoch',
      replace: '        -- UNSAFE: the epoch is not compared',
    }],
    probes: [RECEIPT_CHECKED],
    expect: 'killed',
  },
  {
    id: 'U168',
    title: 'A receipt with other obligations than the recorded ones is not a contradiction',
    property: 'One batch settles once: a receipt with other obligations, or for a cancelled batch, is a conflict and '
            + 'freezes the perimeter',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: RECONSTRUCT_SETTLEMENT,
      find: "        OR v_recorded <> (CASE b.state WHEN 'APPROVED' THEN ARRAY[]::uuid[] ELSE p_obligation_ids END)",
      replace: '        -- UNSAFE: the recorded obligations are not compared',
    }],
    probes: [RECEIPT_CHECKED],
    expect: 'killed',
  },
  {
    id: 'U169',
    title: 'A receipt for a settlement missing from the backup leaves the perimeter open',
    property: 'A settlement the backup does not hold as approved fails closed pending an approved reconstruction',
    foundation: NO_INVENTED_IDENTITY,
    edits: [{
      kind: 'function', fn: RECONSTRUCT_SETTLEMENT,
      find: "    PERFORM vr.freeze_book(v_book.book_id, 'RECOVERY_' || v_outcome);",
      replace: '    -- UNSAFE: the money of a settlement nobody can rebuild stays available',
    }],
    probes: [SETTLEMENT_REBUILT],
    expect: 'killed',
  },
  {
    id: 'U170',
    title: 'The receipt inventory counts only the receipts of payments',
    property: 'Releases and resume wait for every receipt the store listed, of payments and settlements alike',
    foundation: 'RB05: "If receipt completeness or provider history is unavailable, remain paused"',
    edits: [{
      kind: 'function', fn: 'vr_api.prov_complete_recovery_inventory(uuid,integer)',
      find: '  SELECT count(*)::integer INTO v_presented FROM vr.recovery_receipt WHERE recovery_id = p_recovery_id;',
      replace: '  SELECT count(*)::integer INTO v_presented FROM vr.recovery_receipt WHERE recovery_id = p_recovery_id\n'
             + "     AND kind = 'DISPATCH'; -- UNSAFE: the receipts of settlements are not counted",
    }],
    probes: [SETTLEMENT_REBUILT],
    expect: 'killed',
  },
  {
    id: 'U171',
    title: 'A restored settlement batch is cancelled while its receipt may be outstanding',
    property: 'After a restore, a batch that may have settled is not taken back before the receipt inventory completes',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: CANCEL_BATCH,
      find: '  IF vr.restored_pending_inventory(v_epoch) THEN',
      replace: '  IF false THEN -- UNSAFE: a restored batch is cancelled like any other',
    }],
    probes: [SETTLEMENT_REBUILT],
    expect: 'killed',
  },
  {
    id: 'U172',
    title: 'A settlement batch is cancelled although its receipt shows that it settled',
    property: 'A batch whose receipt waits for its money is rebuilt from the receipt and never cancelled',
    foundation: EVERY_POSITION,
    edits: [{
      kind: 'function', fn: CANCEL_BATCH,
      find: '  IF vr.unfunded_receipt(b) THEN',
      replace: '  IF false THEN -- UNSAFE: the receipt of the batch is ignored',
    }],
    probes: [RECEIPT_UNFUNDED],
    expect: 'killed',
  },
  {
    id: 'U173',
    title: 'A cancellation of a settlement batch does not hold the authority epoch',
    property: 'A cancellation and a recovery declared at the same time wait for each other: no batch that may have '
            + 'settled is cancelled because its recovery was not seen yet',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: CANCEL_BATCH,
      find: '  PERFORM vr.lock_epoch();',
      replace: '  -- UNSAFE: a recovery being declared is neither waited for nor seen',
    }],
    probes: [CANCEL_RECOVERY_RACE],
    expect: 'killed',
  },
  {
    id: 'U174',
    title: 'A receipt the restored book cannot pay for is refused instead of counted',
    property: 'The money one merchant still lacks keeps neither the inventory open nor every other tenant paused: the '
            + 'receipt is counted and freezes the merchant\'s own perimeter',
    foundation: 'Failure table, recovery from a backup: "account-by-account release"',
    edits: [{
      kind: 'function', fn: RECONSTRUCT_SETTLEMENT,
      find: '  ELSIF v_available < v_total THEN',
      replace: '  ELSIF v_available < v_total THEN\n'
             + "    RAISE EXCEPTION USING ERRCODE = 'VR402', MESSAGE = 'insufficient balance'; -- UNSAFE: the receipt is never counted",
    }],
    probes: [RECEIPT_UNFUNDED],
    expect: 'killed',
  },
  {
    id: 'U175',
    title: 'Two people unfreeze a perimeter whose settlement is still to be rebuilt',
    property: 'A perimeter stays frozen while a receipt shows a settlement that its ledger does not hold yet',
    foundation: EVERY_POSITION,
    edits: [{
      kind: 'function', fn: UNFREEZABLE,
      find: '  IF v_unfunded IS NOT NULL THEN',
      replace: '  IF false THEN -- UNSAFE: an approval lifts a freeze over a settlement to be rebuilt',
    }],
    probes: [RECEIPT_UNFUNDED],
    expect: 'killed',
  },
  {
    id: 'U176',
    title: 'A receipt of the authority epoch in force is taken',
    property: 'Receipts are of authority from before the recovery: what is approved since then is committed by operations, '
            + 'after the resume',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: RECONSTRUCT_SETTLEMENT,
      find: '    IF p_authorization_epoch >= v_recovery.recovery_epoch THEN',
      replace: '    IF false THEN -- UNSAFE: the receipt may name the epoch in force',
    }],
    probes: [RECEIPT_CHECKED],
    expect: 'killed',
  },
  {
    id: 'U177',
    title: 'A receipt reference presented with different content is answered as the first one',
    property: 'One reference names one receipt: presented with other content, or as a receipt of the other kind, it is '
            + 'refused',
    foundation: 'Recovery targets: "Retrying receipt persistence is idempotent by instruction ID and digest"',
    edits: [{
      kind: 'function', fn: RECONSTRUCT_SETTLEMENT,
      find: '  ELSIF v_prior.payload_hash <> v_hash THEN',
      replace: '  ELSIF false THEN -- UNSAFE: the content of a known reference is not compared',
    }],
    probes: [SETTLEMENT_REBUILT],
    expect: 'killed',
  },
  {
    id: 'U178',
    title: 'A settlement missing from the backup freezes the perimeter without an incident',
    property: 'What a recovery found missing is on record, with its amount',
    foundation: NO_INVENTED_IDENTITY,
    edits: [{
      kind: 'function', fn: RECONSTRUCT_SETTLEMENT,
      find: "    VALUES (c.tenant_id, v_book.book_id, 'RECOVERY_' || v_outcome, v_total);",
      replace: "    SELECT c.tenant_id, v_book.book_id, 'RECOVERY_' || v_outcome, v_total WHERE false; -- UNSAFE: not recorded",
    }],
    probes: [SETTLEMENT_REBUILT],
    expect: 'killed',
  },
  {
    id: 'U179',
    title: 'Two receipts contradict each other while one of them waits for its money, and both are taken',
    property: 'One batch settled once, with its own obligations: a receipt that contradicts an earlier one is a '
            + 'conflict, also before the earlier one is rebuilt',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: RECONSTRUCT_SETTLEMENT,
      find: '                      AND (r.batch_id <> p_batch_id OR r.obligation_ids <> p_obligation_ids)) THEN',
      replace: '                      AND false) THEN -- UNSAFE: two receipts are not compared with each other',
    }],
    probes: [RECEIPT_CHECKED],
    expect: 'killed',
  },
  {
    id: 'U180',
    title: 'A worker on the restored database sends the pending notifications at once',
    property: 'After a recovery nothing goes out to a tenant\'s channels before two people have resumed it: a channel '
            + 'disabled since the backup is active again',
    foundation: ONE_BY_ONE,
    edits: [{
      kind: 'function', fn: CLAIM,
      find: '  IF vr.awaits_recovery_resume(t) THEN',
      replace: '  IF false THEN -- UNSAFE: nobody asks whether the tenant has resumed since a recovery',
    }],
    probes: [NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U181',
    title: 'The notifications go out as soon as the receipt inventory is complete',
    property: 'A complete inventory releases no tenant: the notifications of each wait for its own two people',
    foundation: PER_ACCOUNT,
    edits: [{
      kind: 'function', fn: AWAITS_RESUME,
      find: '(SELECT max(r.recovery_epoch) FROM vr.recovery r)',
      replace: '(SELECT max(r.recovery_epoch) FROM vr.recovery r WHERE r.completed_at IS NULL) -- UNSAFE: an open recovery only\n',
    }],
    probes: [NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U182',
    title: 'Only the notifications of a tenant that the recovery itself paused wait',
    property: 'A tenant that was paused before the backup came from it like every other, and the recovery leaves its '
            + 'pause as it is',
    foundation: ONE_BY_ONE,
    edits: [{
      kind: 'function', fn: AWAITS_RESUME,
      find: "  SELECT t.execution_state = 'PAUSED'",
      replace: "  SELECT t.paused_reason LIKE 'recovery: %' -- UNSAFE: an earlier pause is not counted",
    }],
    probes: [NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U183',
    title: 'Every pause holds the notifications back',
    property: 'The merchant learns of an ordinary pause while it lasts',
    edits: [{
      kind: 'function', fn: AWAITS_RESUME,
      find: '     AND (coalesce((SELECT max(r.recovery_epoch) FROM vr.recovery r)',
      replace: '     -- UNSAFE: a pause is enough\n      OR (coalesce((SELECT max(r.recovery_epoch) FROM vr.recovery r)',
    }],
    probes: [NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U184',
    title: 'A tenant created after the recovery is taken for a restored one',
    property: 'A recovery holds back what came from the backup, and a tenant created after it did not',
    edits: [{
      kind: 'function', fn: AWAITS_RESUME,
      find: 'greatest(t.created_epoch,',
      replace: 'greatest(0, -- UNSAFE: the epoch it was created under is ignored\n',
    }],
    probes: [NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U185',
    title: 'A pause after the resume holds the notifications back again',
    property: 'The approval of the resume ends the wait: a later pause does not start it anew',
    edits: [{
      kind: 'function', fn: AWAITS_RESUME,
      find: "x.kind = 'TENANT_RESUMED'",
      replace: 'false -- UNSAFE: the resume is not counted\n',
    }],
    probes: [NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U186',
    title: 'A claim of notifications does not hold the authority epoch',
    property: 'A claim and a recovery declared at the same time wait for each other: once the recovery is declared, no '
            + 'claim that missed it goes through',
    foundation: ONE_BY_ONE,
    edits: [{
      kind: 'function', fn: CLAIM,
      find: '  PERFORM vr.lock_epoch();',
      replace: '  -- UNSAFE: a recovery being declared is neither waited for nor seen',
    }],
    probes: [CLAIM_RACE],
    expect: 'killed',
  },
  {
    id: 'U187',
    title: 'A tenant is created without holding the authority epoch',
    property: 'A recovery finds and pauses every tenant created under an older epoch, also one whose creation was in '
            + 'flight when it was declared',
    foundation: ONE_BY_ONE,
    edits: [{
      kind: 'function', fn: CREATE_TENANT,
      find: '  v_epoch := vr.lock_epoch();',
      replace: '  SELECT current_epoch INTO STRICT v_epoch FROM vr.authority_epoch; -- UNSAFE: the epoch is not held',
    }],
    probes: [CLAIM_RACE],
    expect: 'killed',
  },
  {
    id: 'U188',
    title: 'The exposure leaves out the api logins',
    property: 'The two people who resume a tenant approve who can act for the merchant: a login whose scopes a restore '
            + 'brought back is shown, and a change of it since the proposal refuses the approval',
    foundation: SCOPE_VERIFIED,
    edits: [{
      kind: 'function', fn: TENANT_EXPOSURE,
      find: 'AND cardinality(l.scopes) > 0),',
      replace: 'AND false), -- UNSAFE: the api logins are not shown',
    }],
    probes: [ACCESS_SHOWN, NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U189',
    title: 'The exposure leaves out the notification channels',
    property: 'The two people who resume a tenant approve where its events go: a channel that a restore brought back is '
            + 'shown, and a change of it since the proposal refuses the approval',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: TENANT_EXPOSURE,
      find: "WHERE k.tenant_id = t.tenant_id AND k.state = 'ACTIVE'))",
      replace: 'WHERE false)) -- UNSAFE: the channels are not shown',
    }],
    probes: [ACCESS_SHOWN, NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U190',
    title: 'The exposure leaves out the merchant\'s role',
    property: 'The two people who resume a tenant or unfreeze a book approve under which roles it pays: a role that a '
            + 'restore brought back in force is shown, and a change of it since the proposal refuses the approval',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: BOOK_EXPOSURE,
      find: "    'merchant_role', CASE b.book_class WHEN 'SERVICING'",
      replace: "    'merchant_role', CASE b.book_class WHEN 'NONE' -- UNSAFE: the role is not shown",
    }],
    probes: [ACCESS_SHOWN, NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U191',
    title: 'The exposure leaves out the fund holder\'s role',
    property: 'The two people who resume a tenant or unfreeze a book see whether the holder of its money still has the '
            + 'role to hold it, and a change of it since the proposal refuses the approval',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: BOOK_EXPOSURE,
      find: 'FROM vr.funding_perimeter h WHERE h.perimeter_id = b.perimeter_id),',
      replace: 'FROM vr.funding_perimeter h WHERE false), -- UNSAFE: the role is not shown',
    }],
    probes: [ACCESS_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U192',
    title: 'The exposure leaves out a version of a role that is scheduled for later',
    property: 'The two people see what takes effect after the resume as well: a version scheduled since the proposal '
            + 'refuses the approval',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: ROLE_EXPOSURE,
      find: '                    AND r.version >= coalesce(',
      replace: '                    AND r.valid_from <= p_at -- UNSAFE: only what is in effect is shown\n'
             + '                    AND r.version >= coalesce(',
    }],
    probes: [ACCESS_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U193',
    title: 'The exposure names the api logins',
    property: 'The merchant and the service logins read an exposure, so a login appears in it by an id that only '
            + 'provisioning can resolve',
    foundation: SERVICE_PRINCIPALS,
    edits: [{
      kind: 'function', fn: TENANT_EXPOSURE,
      find: "'login_id', l.login_id",
      replace: "'login_id', l.login_name -- UNSAFE: the login's name\n",
    }],
    probes: [NO_IDENTITY_READ, ACCESS_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U194',
    title: 'The exposure shows the whole address of a notification channel',
    property: 'An exposure is copied into a proposal and shown to the people who decide on it: it names the endpoint by '
            + 'its host, because the path may hold a token',
    edits: [{
      kind: 'function', fn: TENANT_EXPOSURE,
      find: "substring(k.endpoint FROM '^https://([^/?#]*)')",
      replace: 'k.endpoint -- UNSAFE: with its path\n',
    }],
    probes: [ACCESS_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U195',
    title: 'A change of a party role is announced to nobody',
    property: 'Every version of a role is announced to the tenants it concerns: after a restore the people who resume them '
            + 'know from the announcements that the role shown in force had been revoked',
    foundation: CHANGE_ALERTS,
    edits: [{
      kind: 'function', fn: APPEND_ROLE,
      find: 'FROM vr.role_tenants(p_party, p_role, p_asset) AS r ORDER BY r LOOP',
      replace: 'FROM vr.role_tenants(p_party, p_role, p_asset) AS r WHERE false LOOP -- UNSAFE: nobody is told',
    }],
    probes: [ROLE_TOLD, NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U196',
    title: 'A change of a fund holder\'s role is announced to nobody',
    property: 'A merchant hears that its processor\'s role was revoked, because its payouts are refused from then on',
    foundation: CHANGE_ALERTS,
    edits: [{
      kind: 'function', fn: ROLE_TENANTS,
      find: "   WHERE p_role = 'FUND_HOLDER' AND",
      replace: '   WHERE false AND -- UNSAFE: only a merchant\'s own role is announced\n        ',
    }],
    probes: [ROLE_TOLD],
    expect: 'killed',
  },
  {
    id: 'U197',
    title: 'A fund holder\'s role is announced to every tenant with money there, whatever its asset',
    property: 'A role is held for one asset: a tenant hears only of the asset in which it has a perimeter at the fund holder',
    edits: [{
      kind: 'function', fn: ROLE_TENANTS,
      find: ' AND h.asset_id = p_asset',
      replace: ' -- UNSAFE: in whatever asset\n',
    }],
    probes: [ROLE_TOLD],
    expect: 'killed',
  },
  {
    id: 'U198',
    title: 'A merchant\'s role is announced to every merchant',
    property: 'A tenant hears of no other merchant: its agreement with the platform, and when it ended, are its own',
    edits: [{
      kind: 'function', fn: ROLE_TENANTS,
      find: ' AND t.merchant_party_id = p_party',
      replace: ' AND t.merchant_party_id IS NOT NULL -- UNSAFE: every merchant is told\n',
    }],
    probes: [ROLE_TOLD],
    expect: 'killed',
  },
  {
    id: 'U199',
    title: 'A tenant is told of a change once for each of its perimeters',
    property: 'One change is one event for a tenant, however many accounts it has at the fund holder',
    edits: [{
      kind: 'function', fn: ROLE_TENANTS,
      find: '  UNION\n',
      replace: '  UNION ALL -- UNSAFE: a tenant counts once for each perimeter\n',
    }],
    probes: [ROLE_TOLD],
    expect: 'killed',
  },
  {
    id: 'U200',
    title: 'The event of a revoked role carries the reason',
    property: 'The merchants of a processor read the event of its role: why the platform revoked it, and under which '
            + 'agreement it was held, is not theirs',
    edits: [{
      kind: 'function', fn: APPEND_ROLE,
      find: "                                       'jurisdiction', v_row.jurisdiction,",
      replace: "                                       'reason', v_row.reason, -- UNSAFE: the platform's own reason\n"
             + "                                       'jurisdiction', v_row.jurisdiction,",
    }],
    probes: [ROLE_TOLD],
    expect: 'killed',
  },
  {
    id: 'U201',
    title: 'The registry records the owner of the function as who changed a role',
    property: 'Each version names the provisioning login that recorded it, not the role its command runs as',
    foundation: 'Major workflows, team/roles: "Granting payout/checker/admin rights requires step-up and audit"',
    edits: [{
      kind: 'function', fn: APPEND_ROLE,
      find: '                               valid_from, valid_until)',
      replace: '                               valid_from, valid_until, recorded_by) -- UNSAFE: not the login',
    }, {
      kind: 'function', fn: APPEND_ROLE,
      find: '            p_reason, v_from, p_until)',
      replace: '            p_reason, v_from, p_until, current_user) -- UNSAFE: the owner',
    }],
    probes: [{ file: T.registry, test: 'party roles are explicit versions' }],
    expect: 'killed',
  },
  {
    id: 'U202',
    title: 'An api login is bound to a tenant without a word to it',
    property: 'A merchant hears of every new key to its tenant, also of one nobody there asked for',
    foundation: CHANGE_ALERTS,
    edits: [{
      kind: 'function', fn: BIND_LOGIN,
      find: "  IF b.purpose = 'api' THEN",
      replace: '  IF false THEN -- UNSAFE: the binding is not announced',
    }],
    probes: [LOGIN_TOLD],
    expect: 'killed',
  },
  {
    id: 'U203',
    title: 'A narrowing of an api login is announced to nobody',
    property: 'Every narrowing is announced to the login\'s tenant: after a restore the people who resume it know from the '
            + 'announcements that the scopes shown had been taken away',
    foundation: CHANGE_ALERTS,
    edits: [{
      kind: 'function', fn: NARROW_LOGIN,
      find: "  PERFORM vr.emit(b.tenant_id, 'api_login.narrowed', 'api_login', b.login_id,\n"
          + "                  jsonb_build_object('login_id', b.login_id, 'scopes', to_jsonb(v_scopes),\n"
          + "                                     'previous_scopes', to_jsonb(b.scopes)));",
      replace: '  -- UNSAFE: the narrowing is recorded and not announced',
    }],
    probes: [LOGIN_TOLD, NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U204',
    title: 'The event of a narrowing carries the scopes as they were',
    property: 'The event names the scopes the login keeps: compared with the old ones, what a restore shows would look '
            + 'unchanged',
    edits: [{
      kind: 'function', fn: NARROW_LOGIN,
      find: "                  jsonb_build_object('login_id', b.login_id, 'scopes', to_jsonb(v_scopes),",
      replace: "                  jsonb_build_object('login_id', b.login_id, 'scopes', to_jsonb(b.scopes), -- UNSAFE: as they were",
    }],
    probes: [LOGIN_TOLD, NOTHING_SENT],
    expect: 'killed',
  },
  {
    id: 'U205',
    title: 'Naming the scopes a login already holds is announced as a narrowing',
    property: 'An event says that something changed, and a repeat changes nothing',
    edits: [{
      kind: 'function', fn: NARROW_LOGIN,
      find: '  IF v_scopes = b.scopes THEN',
      replace: "  IF v_scopes = b.scopes THEN\n"
             + "    PERFORM vr.emit(b.tenant_id, 'api_login.narrowed', 'api_login', b.login_id, -- UNSAFE: nothing has changed\n"
             + "                    jsonb_build_object('login_id', b.login_id, 'scopes', to_jsonb(b.scopes),\n"
             + "                                       'previous_scopes', to_jsonb(b.scopes)));",
    }],
    probes: [LOGIN_TOLD],
    expect: 'killed',
  },
  {
    id: 'U206',
    title: 'The event of a binding names the api login',
    property: 'The merchant and the service logins read the events, so a login appears in them by an id that only '
            + 'provisioning can resolve',
    foundation: SERVICE_PRINCIPALS,
    edits: [{
      kind: 'function', fn: BIND_LOGIN,
      find: "                    jsonb_build_object('login_id', b.login_id,",
      replace: "                    jsonb_build_object('login', b.login_name, 'login_id', b.login_id, -- UNSAFE: its name\n"
             + '                                      ',
    }],
    probes: [NO_IDENTITY_READ, LOGIN_TOLD],
    expect: 'killed',
  },
  {
    id: 'U207',
    title: 'A perimeter is created without holding its fund holder',
    property: 'A change of the fund holder\'s role tells every tenant with money there, also one whose perimeter was in '
            + 'creation when the role changed',
    foundation: CHANGE_ALERTS,
    edits: [{
      kind: 'function', fn: CREATE_PERIMETER,
      find: "AND p.kind = 'PROCESSOR' FOR SHARE;",
      replace: "AND p.kind = 'PROCESSOR'; -- UNSAFE: the fund holder is not held",
    }],
    probes: [CREATION_RACE],
    expect: 'killed',
  },
  {
    id: 'U208',
    title: 'A tenant is created without holding its merchant',
    property: 'A change of the merchant\'s role tells every tenant of the merchant, also one that was in creation when the '
            + 'role changed',
    foundation: CHANGE_ALERTS,
    edits: [{
      kind: 'function', fn: CREATE_TENANT,
      find: "AND p.kind = 'MERCHANT' FOR SHARE;",
      replace: "AND p.kind = 'MERCHANT'; -- UNSAFE: the merchant is not held",
    }],
    probes: [CREATION_RACE],
    expect: 'killed',
  },
  {
    id: 'U209',
    title: 'The facts of a reconstruction are not checked against the receipt',
    property: 'An order comes back only as it was sent: the facts from the merchant\'s records give the payload digest that '
            + 'the immutable receipt names',
    foundation: MISSING_FACTS,
    edits: [{
      kind: 'function', fn: PROPOSE_RECONSTRUCTION,
      find: '  IF vr.digest(vr.instruction_payload(r.instruction_id,',
      replace: '  -- UNSAFE: the facts are not checked against the receipt\n'
             + '  IF false AND vr.digest(vr.instruction_payload(r.instruction_id,',
    }],
    probes: [FACTS],
    expect: 'killed',
  },
  {
    id: 'U210',
    title: 'The approval does not compare the rebuilt instruction with the receipt',
    property: 'An order comes back only as it was sent',
    foundation: MISSING_FACTS,
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  IF (SELECT i.payload_digest FROM vr.execution_instruction i WHERE i.instruction_id = r.instruction_id)\n'
          + '     <> r.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: the rebuilt instruction is not compared with the receipt',
    }],
    probes: [FACTS, ENVELOPE, ORDER_REBUILT],
    expect: 'held',
    heldBy: 'propose_order_reconstruction takes only facts that give the receipt\'s payload digest, and the proposal\'s '
          + 'digest covers each of them: the approval rebuilds the instruction from exactly those facts',
  },
  {
    id: 'U211',
    title: 'The maker approves their own reconstruction',
    property: 'An order comes back on two people\'s approval, not on two logins of one person',
    foundation: ADJUSTMENT,
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker may approve their own reconstruction',
    }],
    probes: [ENVELOPE],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U213',
    title: 'A reconstruction proposed under an older authority epoch is approved',
    property: 'A proposal acts only under the epoch it was made under',
    foundation: RECHECKED,
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  PERFORM vr.require_proposal_epoch(p, v_epoch);',
      replace: '  -- UNSAFE: a proposal of an older epoch is approved',
    }],
    probes: [ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U214',
    title: 'The approval of a reconstruction reads the authority epoch without holding it',
    property: 'An approval and an advance of the epoch at the same time wait for each other: nothing is approved under an '
            + 'epoch that is over',
    foundation: RECHECKED,
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  v_epoch := vr.lock_epoch();',
      replace: '  SELECT current_epoch INTO STRICT v_epoch FROM vr.authority_epoch; -- UNSAFE: the epoch is not held',
    }],
    probes: [RECONSTRUCTION_RACE],
    expect: 'killed',
  },
  {
    id: 'U215',
    title: 'The digest of a reconstruction leaves out its epoch',
    property: 'The checker approves a proposal with the epoch it was made under: an older one given the current epoch no '
            + 'longer digests',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: RECONSTRUCTION_DIGEST,
      find: "    'authorization_epoch', p.authorization_epoch::text,",
      replace: '    -- UNSAFE: the digest leaves out the epoch',
    }],
    probes: [ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U216',
    title: 'An expired reconstruction is approved',
    property: 'An approval acts only before its expiry',
    foundation: ADJUSTMENT,
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  IF now() >= p.expires_at THEN',
      replace: '  IF false THEN -- UNSAFE: an expired proposal is approved',
    }],
    probes: [ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U217',
    title: 'A reconstruction is approved under any digest',
    property: 'The checker approves the exact proposal, by its digest',
    foundation: ADJUSTMENT,
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.reconstruction_digest(p) <> p.payload_digest THEN',
      replace: '  IF vr.reconstruction_digest(p) <> p.payload_digest THEN -- UNSAFE: the checker\'s digest is not compared',
    }],
    probes: [ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U218',
    title: 'A reconstruction edited in the store is approved',
    property: 'What is approved is what was proposed: a fact changed afterwards no longer digests',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.reconstruction_digest(p) <> p.payload_digest THEN',
      replace: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest THEN -- UNSAFE: the stored proposal is not digested again',
    }],
    probes: [ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U219',
    title: 'The digest of a reconstruction leaves out the merchant\'s reference',
    property: 'The one fact that the receipt does not cover is approved as the checker saw it',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: RECONSTRUCTION_DIGEST,
      find: "    'receipt_id', p.recovery_receipt_id, 'direction', p.order_direction, 'merchant_ref', p.order_merchant_ref,",
      replace: "    'receipt_id', p.recovery_receipt_id, 'direction', p.order_direction, -- UNSAFE: not the merchant's reference",
    }],
    probes: [ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U220',
    title: 'A decided reconstruction is approved',
    property: 'A proposal is decided once: a withdrawn, rejected or approved reconstruction is not approved afterwards',
    foundation: 'Approval envelope: "single-use consume event"',
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  IF EXISTS (SELECT 1 FROM vr.approval_consumption a WHERE a.proposal_id = p_proposal_id) THEN',
      replace: '  IF false THEN -- UNSAFE: a decided proposal is approved',
    }],
    probes: [ENVELOPE],
    expect: 'held',
    heldBy: ONE_DECISION,
  },
  {
    id: 'U221',
    title: 'A reconstruction is approved over an order that the ledger holds again',
    property: 'An order comes back once',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  PERFORM vr.require_missing_order(r);',
      replace: '  -- UNSAFE: the order is not looked for again',
    }],
    probes: [ENVELOPE, EXACT],
    expect: 'held',
    heldBy: 'the ledger\'s own keys, one order and one instruction per id and one instruction per provider execution id in a '
          + 'perimeter, refuse a second one, and the command reports it as a conflict (VR409)',
  },
  {
    id: 'U222',
    title: 'A debit of an unknown execution is booked while its order may come back',
    property: 'A debit that comes before its reconstructed order is counted once, as the order\'s execution',
    foundation: 'RB05: "Reconcile every affected funding/obligation position"',
    edits: [{
      kind: 'function', fn: RECOGNIZE_EXECUTION,
      find: '    v_waiting := vr.await_reconstruction(v_book, o);',
      replace: '    v_waiting := NULL; -- UNSAFE: the debit does not wait for its order',
    }],
    probes: [WAITS, RESTORE],
    expect: 'killed',
  },
  {
    id: 'U223',
    title: 'A fee of an unknown execution is booked while its order may come back',
    property: 'A fee that comes before its reconstructed order is counted once, as the order\'s fee',
    foundation: 'RB05: "Reconcile every affected funding/obligation position"',
    edits: [{
      kind: 'function', fn: RECOGNIZE_FEE,
      find: '    v_waiting := vr.await_reconstruction(v_book, o);',
      replace: '    v_waiting := NULL; -- UNSAFE: the fee does not wait for its order',
    }],
    probes: [WAITS],
    expect: 'killed',
  },
  {
    id: 'U224',
    title: 'A waiting debit leaves the perimeter open',
    property: 'Money that left and is not in the ledger keeps its perimeter frozen',
    foundation: FAIL_CLOSED,
    edits: [{
      kind: 'function', fn: AWAIT_RECONSTRUCTION,
      find: "  PERFORM vr.freeze_book(p_book.book_id, 'RECOVERY_PENDING_DEBIT');",
      replace: '  -- UNSAFE: a waiting debit does not freeze the perimeter',
    }],
    probes: [WAITS],
    expect: 'killed',
  },
  {
    id: 'U225',
    title: 'A debit waits for its order only while the receipt inventory is open',
    property: 'A debit of an order that a receipt shows missing waits for it also after the inventory',
    foundation: 'RB05: "Reconcile every affected funding/obligation position"',
    edits: [{
      kind: 'function', fn: AWAIT_RECONSTRUCTION,
      find: "                        AND r.provider_execution_id = o.provider_execution_id AND r.outcome = 'MISSING_IDENTITY') THEN",
      replace: '                        AND false) THEN -- UNSAFE: a receipt of the missing order is not looked for',
    }],
    probes: [WAITS],
    expect: 'killed',
  },
  {
    id: 'U226',
    title: 'A debit that no receipt explains waits for an order',
    property: 'After the inventory a debit that no receipt explains is in the ledger as an unexplained one, and does not wait '
            + 'for ever',
    edits: [{
      kind: 'function', fn: AWAIT_RECONSTRUCTION,
      find: '  IF NOT EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL)',
      replace: '  IF false AND NOT EXISTS (SELECT 1 FROM vr.recovery WHERE completed_at IS NULL) -- UNSAFE: every unknown debit waits',
    }],
    probes: [WAITS],
    expect: 'killed',
  },
  {
    id: 'U227',
    title: 'Two people unfreeze a perimeter while an order is missing',
    property: 'A missing order keeps its perimeter frozen until two people in finance reconstruct it',
    foundation: FAIL_CLOSED,
    edits: [{
      kind: 'function', fn: UNFREEZABLE,
      find: '  IF v_missing IS NOT NULL THEN',
      replace: '  IF false THEN -- UNSAFE: an approval lifts a freeze over a missing order',
    }],
    probes: [WAITS, BOOKED, RESTORE],
    expect: 'killed',
  },
  {
    id: 'U228',
    title: 'Two people unfreeze a perimeter while a debit waits for its order',
    property: 'Money that left and is not in the ledger keeps its perimeter frozen',
    foundation: FAIL_CLOSED,
    edits: [{
      kind: 'function', fn: UNFREEZABLE,
      find: '  IF v_waiting IS NOT NULL THEN',
      replace: '  IF false THEN -- UNSAFE: an approval lifts a freeze over a waiting debit',
    }],
    probes: [WAITS, RESTORE],
    expect: 'killed',
  },
  {
    id: 'U229',
    title: 'A receipt is answered by any order under its identities',
    property: 'A receipt that contradicts the order reconstructed from another one keeps the perimeter frozen',
    foundation: FAIL_CLOSED,
    edits: [{
      kind: 'function', fn: 'vr.receipt_order_held(vr.recovery_receipt)',
      find: '  SELECT bool_or(i.instruction_id = r.instruction_id AND i.order_id = r.order_id AND i.perimeter_id = r.perimeter_id',
      replace: '  SELECT bool_or(true) -- UNSAFE: any order under the receipt\'s identities answers it\n'
             + '    OR bool_or(i.instruction_id = r.instruction_id AND i.order_id = r.order_id AND i.perimeter_id = r.perimeter_id',
    }],
    probes: [EXACT],
    expect: 'killed',
  },
  {
    id: 'U230',
    title: 'An order is reconstructed over a debit already booked as an unexplained one',
    property: 'A debit is counted once: its order does not come back beside the exception that already holds it',
    foundation: 'RB05: "Reconcile every affected funding/obligation position"',
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  PERFORM vr.withdraw_debits(p.proposal_id, r);',
      replace: '  -- UNSAFE: a debit booked as an exception is counted again by its order',
    }],
    probes: [BOOKED],
    expect: 'killed',
  },
  {
    id: 'U231',
    title: 'A reconstructed refund does not use its original payment\'s remainder',
    property: 'A refund that comes back is counted against its original payment, as it was when it was accepted',
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '    UPDATE vr.collection SET refund_allocated = refund_allocated + p.amount, updated_at = now()\n'
          + '     WHERE collection_id = v_col.collection_id;',
      replace: '    -- UNSAFE: the refund\'s remainder is not used',
    }],
    probes: [ORDER_REBUILT, RESTED_ON],
    expect: 'killed',
  },
  {
    id: 'U232',
    title: 'A refund is reconstructed over an original payment that is not released',
    property: 'What the order rested on is in the ledger again before the order comes back',
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: "    IF v_col.state <> 'AVAILABLE' THEN",
      replace: '    IF false THEN -- UNSAFE: the original payment need not be released',
    }],
    probes: [RESTED_ON],
    expect: 'killed',
  },
  {
    id: 'U233',
    title: 'A reconstructed order gets a new id',
    property: 'Reconstruction preserves the original identity and recognition key',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '    v_order := vr.record_order(c.tenant_id, v_book, r.order_id, r.instruction_id,',
      replace: '    v_order := vr.record_order(c.tenant_id, v_book, gen_random_uuid(), r.instruction_id, -- UNSAFE: a new order id\n'
             + '                              ',
    }],
    probes: [ORDER_REBUILT, RESTORE],
    expect: 'killed',
  },
  {
    id: 'U234',
    title: 'Execution evidence is not looked up again under the lock of its book',
    property: 'Evidence and an approval at the same time cannot miss each other: evidence that waited for the approval is the '
            + 'order\'s',
    edits: [{
      kind: 'function', fn: RECOGNIZE_EXECUTION,
      find: '    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);\n'
          + '    v_instruction := vr.instruction_named(c.tenant_id, o);',
      replace: '    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id); -- UNSAFE: not looked up again',
    }],
    probes: [RECONSTRUCTION_RACE],
    expect: 'killed',
  },
  {
    id: 'U235',
    title: 'Fee evidence is not looked up again under the lock of its book',
    property: 'Evidence and an approval at the same time cannot miss each other: a fee that waited for the approval is the '
            + 'order\'s',
    edits: [{
      kind: 'function', fn: RECOGNIZE_FEE,
      find: '    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id);\n'
          + '    v_instruction := vr.instruction_named(c.tenant_id, o);',
      replace: '    v_book := vr.lock_book_for_perimeter(c.tenant_id, o.perimeter_id, o.asset_id); -- UNSAFE: not looked up again',
    }],
    probes: [RECONSTRUCTION_RACE],
    expect: 'killed',
  },
  {
    id: 'U236',
    title: 'A clash with another order\'s id or reference reaches the checker as the database\'s error',
    property: 'An id that is another tenant\'s, or a reference that another book took meanwhile, is refused as a conflict, '
            + 'without the database\'s detail of whose key it is',
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  EXCEPTION WHEN unique_violation THEN\n'
          + '    -- Another book\'s order took the reference just now',
      replace: "  EXCEPTION WHEN sqlstate 'VR999' THEN -- UNSAFE: the database's own error reaches the caller\n"
             + '    -- Another book\'s order took the reference just now',
    }],
    probes: [RESTED_ON, RECONSTRUCTION_RACE],
    expect: 'killed',
  },
  {
    id: 'U237',
    title: 'Any instruction is taken for a reconstruction, and names no roles',
    property: 'An instruction names the role versions it was accepted under; only the one that a receipt showed missing '
            + 'names none',
    foundation: 'ADR11: "No provider country list or source-code connector grants merchant eligibility"',
    edits: [{
      kind: 'function', fn: 'vr.bind_instruction_roles()',
      find: '  IF EXISTS (SELECT 1 FROM vr.recovery_receipt r',
      replace: '  IF true OR EXISTS (SELECT 1 FROM vr.recovery_receipt r -- UNSAFE: every instruction is taken for a reconstruction',
    }],
    probes: [{ file: T.registry, test: 'an instruction records the role versions it was accepted under' }],
    expect: 'killed',
  },
  {
    id: 'U238',
    title: 'A batch\'s reconstruction is proposed from any facts',
    property: 'Only the facts of the batch that finance approved are taken: they give the digest that its receipt names',
    foundation: TAMPERING,
    edits: [{
      kind: 'function', fn: PROPOSE_BATCH_RECONSTRUCTION,
      find: '  IF (vr.reconstructed_batch(p, r)).payload_digest <> r.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: any facts are taken for the batch',
    }],
    probes: [BATCH_FACTS],
    expect: 'killed',
  },
  {
    id: 'U239',
    title: 'The approval does not compare the reconstructed batch with the receipt',
    property: 'The batch that comes back is the one that the receipt names',
    foundation: MISSING_FACTS,
    edits: [{
      kind: 'function', fn: APPROVE_BATCH_RECONSTRUCTION,
      find: '  IF q.payload_digest <> r.payload_digest OR (vr.reconstructed_batch(p, r)).payload_digest <> r.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: the batch is not compared with its receipt again',
    }],
    probes: [BATCH_FACTS, BATCH_ENVELOPE, EXACT_BATCH],
    expect: 'held',
    heldBy: 'propose_batch_reconstruction takes only facts that give the receipt\'s payload digest (U238), the '
          + 'reconstruction\'s own digest covers them (U245), and a batch proposal that the backup holds must already be '
          + 'the one that the receipt names (vr.require_missing_batch, U260)',
  },
  {
    id: 'U240',
    title: 'The maker approves their own reconstruction of a batch',
    property: 'The checker of a batch\'s reconstruction is a person other than its maker',
    foundation: ADJUSTMENT,
    edits: [{
      kind: 'function', fn: APPROVE_BATCH_RECONSTRUCTION,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker approves their own reconstruction',
    }],
    probes: [BATCH_REBUILT, BATCH_ENVELOPE],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U242',
    title: 'A batch\'s reconstruction proposed under an older authority epoch is approved',
    property: 'The authority that a reconstruction was proposed under is still the one in force when it is approved',
    foundation: RECHECKED,
    edits: [{
      kind: 'function', fn: APPROVE_BATCH_RECONSTRUCTION,
      find: '  PERFORM vr.require_proposal_epoch(p, v_epoch);',
      replace: '  -- UNSAFE: a reconstruction proposed under an older authority is approved',
    }],
    probes: [BATCH_ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U243',
    title: 'The digest of a batch\'s reconstruction leaves out its epoch',
    property: 'The epoch is part of what the checker approves',
    foundation: RECHECKED,
    edits: [{
      kind: 'function', fn: BATCH_RECONSTRUCTION_DIGEST,
      find: "    'authorization_epoch', p.authorization_epoch::text,",
      replace: '    -- UNSAFE: the authority epoch is not approved',
    }],
    probes: [BATCH_ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U244',
    title: 'The digest of a batch\'s reconstruction leaves out the batch\'s maker',
    property: 'Each fact that the receipt does not carry is approved as the checker saw it',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: BATCH_RECONSTRUCTION_DIGEST,
      find: "    'batch_maker_person_id', p.batch_maker_person_id,",
      replace: "    -- UNSAFE: not the batch's maker",
    }],
    probes: [BATCH_FACTS],
    expect: 'killed',
  },
  {
    id: 'U245',
    title: 'A batch\'s reconstruction is approved under any digest',
    property: 'The checker approves the exact reconstruction',
    foundation: ADJUSTMENT,
    edits: [{
      kind: 'function', fn: APPROVE_BATCH_RECONSTRUCTION,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.batch_reconstruction_digest(p) <> p.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: any digest is approved',
    }],
    probes: [BATCH_FACTS, BATCH_ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U246',
    title: 'A batch\'s reconstruction edited in the store is approved',
    property: 'What is approved is what was proposed: the stored facts digest to the approved digest',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_BATCH_RECONSTRUCTION,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.batch_reconstruction_digest(p) <> p.payload_digest THEN',
      replace: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest THEN -- UNSAFE: the stored facts are not digested again',
    }],
    probes: [BATCH_FACTS],
    expect: 'killed',
  },
  {
    id: 'U247',
    title: 'An expired reconstruction of a batch is approved',
    property: 'An approval is used before it expires',
    foundation: ADJUSTMENT,
    edits: [{
      kind: 'function', fn: APPROVE_BATCH_RECONSTRUCTION,
      find: '  IF now() >= p.expires_at THEN',
      replace: '  IF false THEN -- UNSAFE: an expired approval is used',
    }],
    probes: [BATCH_ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U248',
    title: 'A decided reconstruction of a batch is approved',
    property: 'A proposal is decided once: a withdrawn, rejected or approved reconstruction is not approved afterwards',
    foundation: 'Approval envelope: "single-use consume event"',
    edits: [{
      kind: 'function', fn: APPROVE_BATCH_RECONSTRUCTION,
      find: '  IF EXISTS (SELECT 1 FROM vr.approval_consumption a WHERE a.proposal_id = p_proposal_id) THEN',
      replace: '  IF false THEN -- UNSAFE: a decided proposal is approved',
    }],
    probes: [BATCH_ENVELOPE],
    expect: 'held',
    heldBy: ONE_DECISION,
  },
  {
    id: 'U249',
    title: 'A reconstruction is approved over a batch that the ledger holds again',
    property: 'A batch comes back once',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: APPROVE_BATCH_RECONSTRUCTION,
      find: '  PERFORM vr.require_missing_batch(r);',
      replace: '  -- UNSAFE: the batch is not looked for again',
    }],
    probes: [BATCH_ENVELOPE, EXACT_BATCH],
    expect: 'held',
    heldBy: 'the batch takes the receipt\'s id, and the table\'s key refuses a second one, as the obligations\' key refuses '
          + 'an id in use (vr.rebuild_settlement); the command reports either as a conflict (VR409)',
  },
  {
    id: 'U250',
    title: 'A batch\'s reconstruction is proposed over a batch that the ledger holds',
    property: 'Only the receipt of a batch that the ledger lacks is reconstructed: one whose identities another batch '
            + 'answers is a contradiction',
    foundation: NO_INVENTED_IDENTITY,
    edits: [{
      kind: 'function', fn: REQUIRE_MISSING_BATCH,
      find: '  IF vr.receipt_batch_held(r) IS NOT NULL THEN',
      replace: '  IF false THEN -- UNSAFE: a batch that the ledger holds is reconstructed again',
    }],
    probes: [BATCH_REBUILT, EXACT_BATCH],
    expect: 'killed',
  },
  {
    id: 'U251',
    title: 'Two people unfreeze a perimeter while a settlement batch is missing',
    property: 'A perimeter whose receipt shows a batch that the ledger lacks stays frozen until the batch is reconstructed',
    foundation: FAIL_CLOSED,
    edits: [{
      kind: 'function', fn: UNFREEZABLE,
      find: '  IF v_batches IS NOT NULL THEN',
      replace: '  IF false THEN -- UNSAFE: a perimeter is unfrozen while a batch is missing',
    }],
    probes: [BATCH_REBUILT, SETTLEMENT_REBUILT],
    expect: 'killed',
  },
  {
    id: 'U252',
    title: 'A settlement receipt is answered by any batch under its identities',
    property: 'The ledger answers a receipt only with the batch that it names',
    foundation: EVERY_POSITION,
    edits: [{
      kind: 'function', fn: RECEIPT_BATCH_HELD,
      find: '  SELECT bool_or(s.batch_id = r.batch_id AND s.book_id = r.book_id AND s.payload_digest = r.payload_digest',
      replace: '  SELECT bool_or(true -- UNSAFE: any batch under one of its identities answers the receipt',
    }],
    probes: [EXACT_BATCH],
    expect: 'killed',
  },
  {
    id: 'U253',
    title: 'Any proposal is stored without its maker\'s login',
    property: 'A proposal names the login it was made through; only the batch that a receipt showed missing comes back '
            + 'without it, as the receipt names it',
    foundation: INDEPENDENT,
    edits: [{
      kind: 'function', fn: 'vr.require_maker_login()',
      find: "     AND NOT (NEW.action = 'SETTLEMENT_BATCH' AND EXISTS (",
      replace: "     AND false AND NOT (NEW.action = 'SETTLEMENT_BATCH' AND EXISTS ( -- UNSAFE: any proposal without a login",
    }],
    probes: [BATCH_ENVELOPE],
    expect: 'killed',
  },
  {
    id: 'U254',
    title: 'A batch proposal is decided after a receipt showed that its batch settled',
    property: 'Once a receipt shows that a batch was approved and committed after the backup, only its reconstruction '
            + 'decides its proposal',
    foundation: NO_INVENTED_IDENTITY,
    edits: [{
      kind: 'function', fn: BATCH_DECIDABLE,
      find: '  IF EXISTS (SELECT 1 FROM vr.recovery_receipt r',
      replace: '  IF false AND EXISTS (SELECT 1 FROM vr.recovery_receipt r -- UNSAFE: a batch that a receipt shows settled is decided',
    }],
    probes: [UNDECIDED],
    expect: 'killed',
  },
  {
    id: 'U255',
    title: 'A restored batch proposal is decided while the receipt inventory is open',
    property: 'A batch proposal from before a recovery is decided by nobody while its batch may have settled after the '
            + 'backup',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: BATCH_DECIDABLE,
      find: '  IF vr.restored_pending_inventory(coalesce(p.authorization_epoch, 0)) THEN',
      replace: '  IF false THEN -- UNSAFE: a restored batch proposal is decided while the inventory is open',
    }],
    probes: [UNDECIDED, DECISION_RACE],
    expect: 'killed',
  },
  {
    id: 'U256',
    title: 'A maker withdraws a batch proposal whatever its batch did',
    property: 'A withdrawal of a batch proposal waits, as a rejection does, while its batch may have settled',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: WITHDRAW,
      find: '  PERFORM vr.require_batch_decidable(p);',
      replace: '  -- UNSAFE: a batch proposal is withdrawn whatever its batch did',
    }],
    probes: [UNDECIDED],
    expect: 'killed',
  },
  {
    id: 'U257',
    title: 'A checker rejects a batch proposal whatever its batch did',
    property: 'A rejection of a batch proposal waits while its batch may have settled',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: REJECT_BATCH,
      find: '  PERFORM vr.require_batch_decidable(p);',
      replace: '  -- UNSAFE: a batch proposal is rejected whatever its batch did',
    }],
    probes: [UNDECIDED],
    expect: 'killed',
  },
  {
    id: 'U258',
    title: 'A rejection of a batch proposal does not take the authority epoch',
    property: 'A rejection and a recovery declared at the same time cannot miss each other',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: REJECT_BATCH,
      find: '  PERFORM vr.lock_epoch();',
      replace: '  -- UNSAFE: the epoch is not taken first',
    }],
    probes: [DECISION_RACE],
    expect: 'killed',
  },
  {
    id: 'U259',
    title: 'A withdrawal of a batch proposal does not take the authority epoch',
    property: 'A withdrawal and a recovery declared at the same time cannot miss each other',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: WITHDRAW,
      find: '    PERFORM vr.lock_epoch();',
      replace: '    NULL; -- UNSAFE: the epoch is not taken first',
    }],
    probes: [DECISION_RACE],
    expect: 'killed',
  },
  {
    id: 'U260',
    title: 'A batch is reconstructed over the proposal that the backup holds, whatever that says',
    property: 'A receipt that contradicts the batch proposal that the backup holds, or one decided, is not reconstructed',
    foundation: NO_INVENTED_IDENTITY,
    edits: [{
      kind: 'function', fn: REQUIRE_MISSING_BATCH,
      find: "  IF FOUND AND (q.action <> 'SETTLEMENT_BATCH' OR q.book_id <> r.book_id OR q.payload_digest <> r.payload_digest",
      replace: "  IF false AND (q.action <> 'SETTLEMENT_BATCH' OR q.book_id <> r.book_id OR q.payload_digest <> r.payload_digest "
             + '-- UNSAFE: whatever proposal the backup holds under the batch\'s id',
    }],
    probes: [EXACT_BATCH],
    expect: 'killed',
  },
  {
    id: 'U261',
    title: 'A batch is reconstructed from money that the restored book does not have, and the floors are gone too',
    property: 'What the batch was paid from must be in the ledger again: the approval waits for the credit to be recognised',
    foundation: EVERY_POSITION,
    edits: [{
      kind: 'function', fn: APPROVE_BATCH_RECONSTRUCTION,
      find: '  IF v_available < q.amount THEN',
      replace: '  IF false THEN -- UNSAFE: a batch is rebuilt from money the book does not have',
    }, ...NO_FLOORS],
    probes: [BATCH_RESTED_ON],
    expect: 'killed',
  },
  {
    id: 'U262',
    title: 'Any receipt is taken for a batch\'s reconstruction',
    property: 'Only the receipt of a settlement batch that the ledger lacks is reconstructed by approval',
    foundation: NO_INVENTED_IDENTITY,
    edits: [{
      kind: 'function', fn: PROPOSE_BATCH_RECONSTRUCTION,
      find: '  PERFORM vr.require_missing_batch(r);',
      replace: '  -- UNSAFE: any receipt is taken',
    }],
    probes: [BATCH_FACTS, BATCH_REBUILT],
    expect: 'killed',
  },
  {
    id: 'U266',
    title: 'The maker approves their own credit note',
    property: 'A credit note needs a second person, not a second login',
    foundation: 'Approval envelope: "Mandatory independent approval: financial corrections"',
    edits: [{
      kind: 'function', fn: APPROVE_CREDIT_NOTE,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker may approve their own credit note',
    }],
    probes: [CREDIT_APPROVAL],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U268',
    title: 'A credit note is proposed for more than the invoice has left to credit',
    property: 'An invoice is credited at most once over: all its credit notes together are at most its amount',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr_api.propose_credit_note(uuid,text,text,text,integer)',
      find: '  IF i.credited_total + v_amount > i.amount THEN',
      replace: '  IF false THEN -- UNSAFE: the credit is not compared with what is left to credit',
    }],
    probes: [CREDIT_SPLIT],
    expect: 'killed',
  },
  {
    id: 'U269',
    title: 'A credit note is approved over a payment or another credit note made since its proposal',
    property: 'The checker approved an exact split between debt and money owed back: two proposals for one mistake do not '
            + 'both take effect',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_CREDIT_NOTE,
      find: '  IF i.paid_total <> p.invoice_paid_total OR i.credited_total <> p.invoice_credited_total THEN',
      replace: '  IF false THEN -- UNSAFE: the invoice may have changed since the proposal',
    }],
    probes: [CREDIT_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U270',
    title: 'The digest of a credit note leaves out what was paid',
    property: 'What the merchant had paid decides how much is owed back, so the checker approves it with the amount',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: 'vr.credit_note_digest(vr.approval_proposal)',
      find: "    'invoice_paid_total', p.invoice_paid_total::text,",
      replace: '    -- UNSAFE: the digest leaves out what was paid',
    }],
    probes: [CREDIT_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U271',
    title: 'A credit note takes everything off the receivable, and nothing is owed back',
    property: 'A credit beyond the unpaid part of its invoice is owed to the merchant; it does not take off what another '
            + 'invoice is owed',
    foundation: LINKED_CREDIT,
    edits: [{
      kind: 'function', fn: APPROVE_CREDIT_NOTE,
      find: '  v_receivable := p.amount - v_refund;',
      replace: '  v_refund := 0; v_receivable := p.amount; -- UNSAFE: the whole credit is taken off the receivable',
    }],
    probes: [CREDITED, CREDIT_SPLIT],
    expect: 'killed',
  },
  {
    id: 'U272',
    title: 'A payment is taken for what a credit note already took off the invoice',
    property: 'After a credit note the merchant pays only what is left',
    foundation: LINKED_CREDIT,
    edits: [{
      kind: 'function', fn: 'vr_api.record_invoice_payment(text,uuid,text,text)',
      find: '  IF v_inv.paid_total + v_inv.credited_total + v_amount > v_inv.amount THEN',
      replace: '  IF v_inv.paid_total + v_amount > v_inv.amount THEN -- UNSAFE: the payment does not count the credit notes',
    }, {
      kind: 'function', fn: 'vr_api.record_invoice_payment(text,uuid,text,text)',
      find: "paid_total + credited_total + v_amount = amount THEN 'PAID'",
      replace: "paid_total + credited_total + v_amount >= amount THEN 'PAID'",
    }],
    probes: [CREDIT_SPLIT],
    expect: 'killed',
  },
  {
    id: 'U273',
    title: 'More is repaid than the credit notes left owed back',
    property: 'A repayment is at most what is owed back for its invoice',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: CREDIT_REFUND,
      find: '  IF v_amount > v_owed THEN',
      replace: '  IF false THEN -- UNSAFE: the repayment is not compared with what is owed back',
    }],
    probes: [CREDITED],
    expect: 'killed',
  },
  {
    id: 'U274',
    title: 'The totals of an invoice need no credit note or repayment behind them',
    property: 'Whoever writes them, the credited and repaid totals are the sums of recorded credit notes and repayments',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr.assert_invoice_totals()',
      find: '  SELECT * INTO i FROM vr.service_invoice WHERE invoice_id = NEW.invoice_id;',
      replace: '  RETURN NULL; -- UNSAFE: the totals are not compared with the credit notes and repayments',
    }],
    probes: [CREDIT_TABLES],
    expect: 'killed',
  },
  {
    id: 'U275',
    title: 'Every tenant reads the credit notes of every other',
    property: 'Each tenant sees only its own credit notes',
    edits: [{ kind: 'policy', table: 'vr.credit_note', policy: 'tenant_scope', using: 'true' }],
    probes: [CREDIT_SCOPE],
    expect: 'killed',
  },
  {
    id: 'U276',
    title: 'The maker approves their own payment reversal',
    property: 'A payment reversal needs a second person, not a second login',
    foundation: 'Approval envelope: "Mandatory independent approval: financial corrections"',
    edits: [{
      kind: 'function', fn: APPROVE_REVERSAL,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker may approve their own reversal',
    }],
    probes: [RETURN_APPROVAL],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U278',
    title: 'Any message of the provider confirms that a payment came back',
    property: 'Only a line of the processor\'s own statement shows that the money is there; a callback or a status is a report',
    foundation: REVERSAL_STATES,
    edits: [{
      kind: 'function', fn: REPORT_REVERSAL,
      find: "  IF r.state = 'REPORTED' AND o.source = 'STATEMENT' THEN",
      replace: "  IF r.state = 'REPORTED' THEN -- UNSAFE: any source confirms the return",
    }],
    probes: [RETURNED],
    expect: 'killed',
  },
  {
    id: 'U279',
    title: 'The return of a payment proven not executed is taken',
    property: 'The money of a payment that was not executed is available again already; a return of it would count it twice',
    foundation: 'State machines, Execution attempt: "only external evidence decides committed outcome"',
    edits: [{
      kind: 'function', fn: REPORT_REVERSAL,
      find: "  IF v_order.state = 'NOT_EXECUTED' THEN",
      replace: '  IF false THEN -- UNSAFE: a payment that was not executed may come back',
    }, {
      kind: 'function', fn: REPORT_REVERSAL,
      find: "  ELSIF v_order.state <> 'EXECUTED' THEN",
      replace: "  ELSIF v_order.state NOT IN ('EXECUTED', 'NOT_EXECUTED') THEN",
    }, {
      kind: 'function', fn: REPORT_REVERSAL,
      find: "    SELECT * INTO STRICT e FROM vr.movement_in_force\n"
          + "     WHERE instruction_id = v_instruction AND classification = 'EXECUTION';",
      replace: "    SELECT * INTO e FROM vr.external_movement\n"
             + "     WHERE instruction_id = v_instruction AND classification = 'EXECUTION';\n"
             + '    IF NOT FOUND THEN\n'
             + "      e.journal_id := v_ins.dispatch_journal_id; e.classification := 'EXECUTION'; e.amount := v_order.amount;\n"
             + '    END IF;',
    }],
    probes: [RETURN_SCOPE],
    expect: 'killed',
  },
  {
    id: 'U280',
    title: 'The return of a debit that the ledger does not hold is taken as the return of the payment',
    property: 'A return names the debit that comes back: another debit of the same execution is recognised before its return',
    foundation: RECOVERY_CLAIM,
    edits: [{
      kind: 'function', fn: REPORT_REVERSAL,
      find: '  IF o.related_movement_ref <> e.movement_ref THEN',
      replace: '  IF false THEN -- UNSAFE: the return may name any debit',
    }],
    probes: [RETURN_SCOPE],
    expect: 'killed',
  },
  {
    id: 'U281',
    title: 'More comes back than the payment took',
    property: 'The returns of a payment are together at most its amount',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: REPORT_REVERSAL,
      find: '  IF v_reported + o.amount > e.amount THEN',
      replace: '  IF false THEN -- UNSAFE: the return is not compared with the debit',
    }],
    probes: [RETURNED, RETURN_SCOPE],
    expect: 'killed',
  },
  {
    id: 'U282',
    title: 'Only posted returns count towards what a payment can return',
    property: 'Open cases count too, so two of them are not both decided past the payment',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: REPORT_REVERSAL,
      find: "WHERE x.debit_journal_id = e.journal_id AND x.state <> 'REJECTED_EVIDENCE';",
      replace: "WHERE x.debit_journal_id = e.journal_id AND x.state = 'POSTED'; -- UNSAFE: open cases are not counted",
    }],
    probes: [RETURN_SCOPE],
    expect: 'killed',
  },
  {
    id: 'U283',
    title: 'A credit reported as a return is recognised as new money before its case is decided',
    property: 'While a case is open, its credit line is not recognised as anything else',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: MOVEMENT_REPLAY,
      find: "    IF p_direction = 'CREDIT' THEN",
      replace: '    IF false THEN -- UNSAFE: an open case does not hold its credit line',
    }],
    probes: [RETURN_LINE],
    expect: 'killed',
  },
  {
    id: 'U284',
    title: 'A credit already recognised as new money is reported as a return',
    property: 'A line recognised as a prefund or a collection is not a return as well',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: REPORT_REVERSAL,
      find: '    IF EXISTS (SELECT 1 FROM vr.external_movement m',
      replace: '    IF false AND EXISTS (SELECT 1 FROM vr.external_movement m -- UNSAFE: a recognised line may be a return',
    }],
    probes: [RETURN_LINE, DISPUTED_LINE],
    expect: 'killed',
  },
  {
    id: 'U285',
    title: 'The digest of a payment reversal leaves out its case',
    property: 'The checker approves the return of one payment, not of another of the same amount',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: REVERSAL_DIGEST,
      find: "    'reversal_id', p.reversal_id, 'target_journal_id', p.target_journal_id,",
      replace: "    'target_journal_id', p.target_journal_id, -- UNSAFE: the digest leaves out the case\n   ",
    }],
    probes: [RETURN_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U286',
    title: 'A returned refund frees its refund budget by itself',
    property: 'The payer is not refunded again without a command that decides it',
    foundation: 'Refund eligibility and budget: "An executed refund keeps the budget consumed"',
    edits: [{
      kind: 'function', fn: APPROVE_REVERSAL,
      find: '  INSERT INTO vr.approval_consumption',
      replace: '  UPDATE vr.collection SET refund_allocated = refund_allocated - r.amount -- UNSAFE: the budget is freed\n'
             + '   WHERE collection_id = (SELECT y.refund_of_collection_id FROM vr.payment_order y WHERE y.order_id = r.order_id);\n'
             + '  INSERT INTO vr.approval_consumption',
    }],
    probes: [RETURNED_REFUND],
    expect: 'killed',
  },
  {
    id: 'U287',
    title: 'A posted return is not recorded as an external movement, and nothing compares it',
    property: 'The credit line of a posted return is not recognised again as new money',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: APPROVE_REVERSAL,
      find: "  VALUES (r.perimeter_id, r.movement_ref, c.tenant_id, 'CREDIT', r.amount, p.asset_id, r.instruction_id,\n"
          + "          r.debit_class || '_REVERSAL', r.statement_observation_id, v_journal);",
      replace: "  SELECT r.perimeter_id, r.movement_ref, c.tenant_id, 'CREDIT', r.amount, p.asset_id, r.instruction_id,\n"
             + "         r.debit_class || '_REVERSAL', r.statement_observation_id, v_journal WHERE false; -- UNSAFE: no movement",
    }, {
      kind: 'function', fn: 'vr.assert_order_returns()',
      find: '  SELECT o.returned_amount INTO v_shown FROM vr.payment_order o WHERE o.order_id = NEW.order_id;',
      replace: '  RETURN NULL; -- UNSAFE: the returns are not compared with their cases and movements',
    }],
    probes: [RETURN_LINE],
    expect: 'killed',
  },
  {
    id: 'U288',
    title: 'The returned amount of a payment needs no posted case behind it',
    property: 'Whoever writes it, what a payment shows as returned is the sum of its posted cases, each with its movement',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr.assert_order_returns()',
      find: '  SELECT o.returned_amount INTO v_shown FROM vr.payment_order o WHERE o.order_id = NEW.order_id;',
      replace: '  RETURN NULL; -- UNSAFE: the returns are not compared with their cases and movements',
    }],
    probes: [RETURN_TABLES],
    expect: 'killed',
  },
  {
    id: 'U289',
    title: 'Every tenant reads the reversal cases of every other',
    property: 'Each tenant sees only the returns of its own payments',
    edits: [{ kind: 'policy', table: 'vr.payment_reversal', policy: 'tenant_scope', using: 'true' }],
    probes: [RETURN_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U293',
    title: 'The return of a disputed debit is posted as the return of a payment',
    property: 'A disputed debit never lowered the merchant\'s claim, so its return does not raise it',
    foundation: RECOVERY_CLAIM,
    edits: [{
      kind: 'function', fn: APPROVE_REVERSAL,
      find: "    v_covers := least(r.amount, v_deficit);\n"
          + "    v_journal := vr.post_journal(c.tenant_id, r.book_id, 'X02', 'disputed-return:' || r.reversal_id,",
      replace: "    v_covers := 0;\n"
             + "    v_journal := vr.post_journal(c.tenant_id, r.book_id, 'R07', 'disputed-return:' || r.reversal_id,",
    }, {
      kind: 'function', fn: APPROVE_REVERSAL,
      find: "      ARRAY['X900'] || CASE",
      replace: "      ARRAY['M200'] || CASE -- UNSAFE: the claim is raised, and the debit stays disputed\n                    ",
    }],
    probes: [DISPUTED_KINDS],
    expect: 'killed',
  },
  {
    id: 'U294',
    title: 'The money of a returned debit is accessible while the perimeter has a deficit',
    property: 'What comes back covers the deficit first: no money is spendable while the backing is short',
    foundation: 'Financial specification, X901: "External debit exceeding accessible backing, represented outside protected '
              + 'cash"',
    edits: [{
      kind: 'function', fn: APPROVE_REVERSAL,
      find: '    v_covers := least(r.amount, v_deficit);',
      replace: '    v_covers := 0; -- UNSAFE: the deficit is left as it is',
    }],
    probes: [DISPUTED],
    expect: 'killed',
  },
  {
    id: 'U295',
    title: 'The returns of every debit of an execution count against each of them',
    property: 'Each debit can come back whole: the return of one does not use up what another took',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: REPORT_REVERSAL,
      find: "WHERE x.debit_journal_id = e.journal_id AND x.state <> 'REJECTED_EVIDENCE';",
      replace: "WHERE x.instruction_id = v_instruction AND x.state <> 'REJECTED_EVIDENCE'; -- UNSAFE: all debits together",
    }],
    probes: [DISPUTED_SCOPE],
    expect: 'killed',
  },
  {
    id: 'U296',
    title: 'A posted return answers for a prefund of the same line',
    property: 'The credit line of a posted return is not recognised again as new money, also when no payment tells it apart',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: MOVEMENT_REPLAY,
      find: "     OR m.classification IN ('EXECUTION_REVERSAL', 'EXCEPTION_REVERSAL', 'SETTLEMENT_REVERSAL') THEN",
      replace: '     THEN -- UNSAFE: a return with the facts of a prefund replays as one',
    }],
    probes: [DISPUTED_LINE],
    expect: 'held',
    heldBy: 'the recognition of a prefund and of a collection compares what the line was recorded as (0040)',
  },
  {
    id: 'U297',
    title: 'A return may name a disputed debit of any execution',
    property: 'The evidence names the execution and its debit, and the ledger holds that debit for that execution',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: REPORT_REVERSAL,
      find: "     AND m.classification = 'EXCEPTION' AND d.provider_execution_id = o.provider_execution_id;",
      replace: "     AND m.classification = 'EXCEPTION'; -- UNSAFE: the execution of the debit is not compared",
    }],
    probes: [DISPUTED_SCOPE],
    expect: 'killed',
  },
  {
    id: 'U298',
    title: 'The return of a debit without a payment does not hold its perimeter',
    property: 'Two returns at the same time read the deficit one after the other, so both of them can be recorded',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr.lock_reversal(uuid,uuid)',
      find: '    PERFORM 1 FROM vr.book WHERE book_id = r.book_id FOR UPDATE;',
      replace: '    NULL; -- UNSAFE: the perimeter is not held',
    }],
    probes: [DISPUTED_RACE],
    expect: 'killed',
  },
  {
    id: 'U299',
    title: 'Nothing compares the returns of a disputed debit with the debit',
    property: 'Whoever writes them, the returns of a disputed debit are at most that debit, and each posted one is counted as '
            + 'an external movement',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr.assert_debit_returns()',
      find: '  SELECT m.amount INTO v_debit FROM vr.movement_in_force m',
      replace: '  RETURN NULL; -- UNSAFE: the returns are not compared with the debit\n'
             + '  SELECT m.amount INTO v_debit FROM vr.movement_in_force m',
    }],
    probes: [DISPUTED_TABLES],
    expect: 'killed',
  },
  {
    id: 'U300',
    title: 'The return of a disputed debit is told as the return of its payment',
    property: 'Who reads the events of a payment does not take the return of another debit for the return of the payment',
    foundation: 'Flows, Disputed payment: "Final settlement history stays final; later incident recorded as a new financial '
              + 'event"',
    edits: [{
      kind: 'function', fn: 'vr.emit_reversal(vr.payment_reversal,text,jsonb)',
      find: "  IF r.debit_class = 'EXECUTION' THEN",
      replace: '  IF r.order_id IS NOT NULL THEN -- UNSAFE: every return with a payment is an event of the payment',
    }],
    probes: [DISPUTED],
    expect: 'killed',
  },
  {
    id: 'U301',
    title: 'The maker approves their own correction of a collection',
    property: 'The correction of a collection needs a second person, not a second login',
    foundation: 'Approval envelope: "Mandatory independent approval: financial corrections"',
    edits: [{
      kind: 'function', fn: APPROVE_COLLECTION,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker may approve their own correction',
    }],
    probes: [COLLECTED_APPROVAL],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U303',
    title: 'The correction of a collection is approved under any digest',
    property: 'The checker approves exactly what was proposed, and it is still what the store holds',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_COLLECTION,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.collection_correction_digest(p) <> p.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: the digest is not compared',
    }],
    probes: [COLLECTED_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U304',
    title: 'The digest of a collection\'s correction leaves out its release',
    property: 'The checker approves the release that is corrected and the evidence behind it, not only the amounts',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: COLLECTION_DIGEST,
      find: "    'release_journal_id', p.release_journal_id, 'amount'",
      replace: "    -- UNSAFE: the digest leaves out the release\n    'amount'",
    }, {
      kind: 'function', fn: COLLECTION_DIGEST,
      find: "    'release_observation_id', p.release_observation_id, 'reason'",
      replace: "    'reason'",
    }],
    probes: [COLLECTED_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U305',
    title: 'Any message of the provider corrects a collection',
    property: 'Only a line of the processor\'s own statement corrects what a player paid',
    foundation: 'Adjustment: "No freeform balance overwrite"',
    edits: [{
      kind: 'function', fn: COLLECTION_EVIDENCE,
      find: "  IF o.assertion <> 'COLLECTION_CREDIT' OR o.source <> 'STATEMENT' THEN",
      replace: "  IF o.assertion <> 'COLLECTION_CREDIT' THEN -- UNSAFE: any source corrects a collection",
    }],
    probes: [COLLECTED_EVIDENCE],
    expect: 'killed',
  },
  {
    id: 'U306',
    title: 'A statement line from another payer corrects a collection',
    property: 'A correction changes only the amount: a refund still goes to the one who paid',
    foundation: ORIGINAL_PAYER,
    edits: [{
      kind: 'function', fn: COLLECTION_EVIDENCE,
      find: '  IF o.payer_ref <> p_col.payer_ref THEN',
      replace: '  IF false THEN -- UNSAFE: the payer is not compared',
    }],
    probes: [COLLECTED_EVIDENCE],
    expect: 'killed',
  },
  {
    id: 'U307',
    title: 'A statement line in another currency corrects a collection',
    property: 'A correction is in the currency of the book that it corrects',
    edits: [{
      kind: 'function', fn: COLLECTION_EVIDENCE,
      find: '  IF o.asset_id <> v_asset THEN',
      replace: '  IF false THEN -- UNSAFE: the currency is not compared',
    }],
    probes: [COLLECTED_EVIDENCE],
    expect: 'killed',
  },
  {
    id: 'U308',
    title: 'A statement line in another currency corrects a prefund',
    property: 'A correction is in the currency of the book that it corrects',
    edits: [{
      kind: 'function', fn: 'vr.prefund_correction_target(vr.book,uuid,vr.observation)',
      find: '  IF o.asset_id <> p_book.asset_id THEN',
      replace: '  IF false THEN -- UNSAFE: the currency is not compared',
    }],
    probes: [CORRECTION_EVIDENCE],
    expect: 'killed',
  },
  {
    id: 'U309',
    title: 'A credit line alone raises a released collection',
    property: 'More money becomes spendable only on evidence that it is accessible',
    foundation: RELEASE_EVIDENCE,
    edits: [{
      kind: 'function', fn: COLLECTION_EVIDENCE,
      find: "    IF p_col.state = 'AVAILABLE' AND o.amount > p_col.amount THEN",
      replace: '    IF false THEN -- UNSAFE: no release evidence is asked for',
    }],
    probes: [COLLECTED_RAISE],
    expect: 'killed',
  },
  {
    id: 'U310',
    title: 'Release evidence for another amount raises a released collection',
    property: 'The evidence shows that the corrected amount is accessible, not some other one',
    foundation: RELEASE_EVIDENCE,
    edits: [{
      kind: 'function', fn: COLLECTION_EVIDENCE,
      find: '     OR r.amount <> o.amount THEN',
      replace: '     THEN -- UNSAFE: the released amount is not compared',
    }],
    probes: [COLLECTED_RAISE],
    expect: 'killed',
  },
  {
    id: 'U311',
    title: 'A corrected collection keeps its old amount, and nothing compares it with its journals',
    property: 'Refunds of a corrected collection are at most its corrected amount',
    foundation: 'Flows, Refund: "Authorized aggregate pending/executed refund allocations cannot exceed eligible original amount"',
    edits: [{
      kind: 'function', fn: APPROVE_COLLECTION,
      find: '  UPDATE vr.collection SET amount = p.corrected_amount, credit_journal_id = k.corrected_credit_journal_id,',
      replace: '  UPDATE vr.collection SET credit_journal_id = k.corrected_credit_journal_id, -- UNSAFE: the amount is left as it was',
    }, {
      kind: 'function', fn: COLLECTION_JOURNALS,
      find: '  SELECT * INTO STRICT c FROM vr.collection WHERE collection_id = NEW.collection_id;',
      replace: '  RETURN NULL;',
    }],
    probes: [COLLECTED],
    expect: 'killed',
  },
  {
    id: 'U312',
    title: 'Nothing compares a collection with its journals',
    property: 'Whoever writes it, a collection has one credit journal and at most one release in force, both for its amount',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: COLLECTION_JOURNALS,
      find: '  SELECT * INTO STRICT c FROM vr.collection WHERE collection_id = NEW.collection_id;',
      replace: '  RETURN NULL; -- UNSAFE: the collection is not compared with its journals',
    }],
    probes: [COLLECTED_TABLES],
    expect: 'killed',
  },
  {
    id: 'U313',
    title: 'The superseded observation of a corrected collection still replays',
    property: 'After a correction the statement is the recorded fact, and the observation it replaced is a conflict',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: MOVEMENT_NOW,
      find: "  IF m.classification = 'COLLECTION' THEN",
      replace: '  IF false THEN -- UNSAFE: replays do not follow the correction',
    }],
    probes: [COLLECTED],
    expect: 'killed',
  },
  {
    id: 'U314',
    title: 'A line recorded as a collection answers for a prefund',
    property: 'One credit line is one fact: reported as another kind of credit, it is a conflict and not a replay',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: 'vr_api.recognize_prefund(uuid)',
      find: "    IF m.classification <> 'PREFUND' THEN",
      replace: '    IF false THEN -- UNSAFE: any credit of the same amount replays',
    }],
    probes: [COLLECTED_LINE],
    expect: 'killed',
  },
  {
    id: 'U315',
    title: 'A line recorded as a collection answers for another payer',
    property: 'The payer of a collection is part of the fact, and refunds go to that payer',
    foundation: ORIGINAL_PAYER,
    edits: [{
      kind: 'function', fn: 'vr_api.recognize_collection(uuid)',
      find: "    IF m.classification <> 'COLLECTION' OR v_col.payer_ref <> o.payer_ref THEN",
      replace: "    IF m.classification <> 'COLLECTION' THEN -- UNSAFE: the payer is not compared",
    }],
    probes: [COLLECTED_LINE],
    expect: 'killed',
  },
  {
    id: 'U316',
    title: 'The correction of a collection is approved after its release',
    property: 'A collection released since the proposal is not what the checker saw: spendable money would change unseen',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_COLLECTION,
      find: '  IF v_col.credit_journal_id <> p.target_journal_id OR v_col.amount <> p.amount\n'
          + '     OR v_col.release_journal_id IS DISTINCT FROM p.release_journal_id THEN',
      replace: '  IF v_col.credit_journal_id <> p.target_journal_id OR v_col.amount <> p.amount THEN -- UNSAFE: a release is not noticed',
    }],
    probes: [COLLECTED_LATER],
    expect: 'killed',
  },
  {
    id: 'U317',
    title: 'A corrected collection is dated when it is corrected',
    property: 'The corrected journal and the reversal keep the original event time',
    foundation: 'Financial specification: "both retain original event time and actual recorded time"',
    edits: [{
      kind: 'function', fn: APPROVE_COLLECTION,
      find: '  SELECT j.occurred_at INTO STRICT v_credited FROM vr.journal j WHERE j.journal_id = v_col.credit_journal_id;',
      replace: '  v_credited := clock_timestamp(); -- UNSAFE: the original event time is lost',
    }],
    probes: [COLLECTED],
    expect: 'killed',
  },
  {
    id: 'U321',
    title: 'Every tenant reads the corrections of collections of every other',
    property: 'Each tenant sees only the corrections of its own collections',
    edits: [{ kind: 'policy', table: 'vr.collection_correction', policy: 'tenant_scope', using: 'true' }],
    probes: [COLLECTED],
    expect: 'killed',
  },
  {
    id: 'U322',
    title: 'A posted return answers for a prefund of the same line, and the recognition does not compare them either',
    property: 'The credit line of a posted return is not recognised again as new money, also when no payment tells it apart',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: MOVEMENT_REPLAY,
      find: "     OR m.classification IN ('EXECUTION_REVERSAL', 'EXCEPTION_REVERSAL', 'SETTLEMENT_REVERSAL') THEN",
      replace: '     THEN -- UNSAFE: a return with the facts of a prefund replays as one',
    }, {
      kind: 'function', fn: 'vr_api.recognize_prefund(uuid)',
      find: "    IF m.classification <> 'PREFUND' THEN",
      replace: '    IF false THEN -- UNSAFE: any credit of the same amount replays',
    }],
    probes: [DISPUTED_LINE],
    expect: 'killed',
  },
  {
    id: 'U323',
    title: 'The maker approves their own correction of a fee',
    property: 'The correction of a fee needs a second person, not a second login',
    foundation: 'Approval envelope: "Mandatory independent approval: financial corrections"',
    edits: [{
      kind: 'function', fn: APPROVE_FEE,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker may approve their own correction',
    }],
    probes: [FEE_APPROVAL],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U325',
    title: 'The correction of a fee is approved under any digest',
    property: 'The checker approves exactly what was proposed, and it is still what the store holds',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_FEE,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.fee_correction_digest(p) <> p.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: the digest is not compared',
    }],
    probes: [FEE_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U326',
    title: 'The digest of a fee\'s correction leaves out its exception',
    property: 'The checker approves how much of the fee will be disputed, not only its amount',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: FEE_DIGEST,
      find: '\'corrected_amount\', p.corrected_amount::text, \'exception_amount\', p.exception_amount::text,',
      replace: '\'corrected_amount\', p.corrected_amount::text, -- UNSAFE: the digest leaves out the exception',
    }],
    probes: [FEE_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U327',
    title: 'Any message of the provider corrects a fee',
    property: 'Only a line of the processor\'s own statement corrects what the processor took',
    foundation: 'RB03: "Post only an approved evidence-linked correction; never edit balances or suppress a source line"',
    edits: [{
      kind: 'function', fn: 'vr.load_fee_statement(uuid,uuid)',
      find: '  IF o.assertion NOT IN (\'FEE\', \'COLLECTION_FEE\') OR o.source <> \'STATEMENT\' THEN',
      replace: '  IF o.assertion NOT IN (\'FEE\', \'COLLECTION_FEE\') THEN -- UNSAFE: any source corrects a fee',
    }],
    probes: [FEE_ABOUT],
    expect: 'killed',
  },
  {
    id: 'U328',
    title: 'The fee line of another payment corrects a fee',
    property: 'A correction changes only the amount: the fee stays that of its payment or collection',
    edits: [{
      kind: 'function', fn: FEE_EVIDENCE,
      find: '  IF k.order_id IS NOT NULL AND (o.assertion <> \'FEE\' OR NOT EXISTS (',
      replace: '  IF false AND k.order_id IS NOT NULL AND (o.assertion <> \'FEE\' OR NOT EXISTS ( -- UNSAFE: the payment is not compared',
    }],
    probes: [FEE_ABOUT],
    expect: 'killed',
  },
  {
    id: 'U329',
    title: 'A statement line in another currency corrects a fee',
    property: 'A correction is in the currency of the book that it corrects',
    edits: [{
      kind: 'function', fn: FEE_EVIDENCE,
      find: '  IF o.asset_id <> v_asset THEN',
      replace: '  IF false THEN -- UNSAFE: the currency is not compared',
    }],
    probes: [FEE_ABOUT],
    expect: 'killed',
  },
  {
    id: 'U330',
    title: 'A correction disputes more of a fee than its two people saw',
    property: 'An exception and the freeze of the perimeter come only with the size that was approved',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: APPROVE_FEE,
      find: '  IF v_exception <> p.exception_amount THEN',
      replace: '  IF false THEN -- UNSAFE: the exception may have changed since the proposal',
    }],
    probes: [FEE_KNOWN],
    expect: 'killed',
  },
  {
    id: 'U331',
    title: 'A correction proposed before another one is approved after it',
    property: 'A fee corrected since the proposal is not what the checker saw, also when its amount is the same again',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_FEE,
      find: '  IF b.version <> p.fee_version OR b.corrected_amount <> p.amount THEN',
      replace: '  IF b.corrected_amount <> p.amount THEN -- UNSAFE: the version of the fee is not compared',
    }],
    probes: [FEE_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U332',
    title: 'A corrected fee is taken above its cap',
    property: 'The merchant\'s claim is lowered by a fee only within the cap that was accepted',
    foundation: RECOVERY_CLAIM,
    edits: [{
      kind: 'function', fn: FEE_EXCEPTION,
      find: '  RETURN p_amount - least(p_amount, v_cap, v_funds);',
      replace: '  RETURN p_amount - least(p_amount, v_funds); -- UNSAFE: the cap is not looked at',
    }],
    probes: [FEE_RAISED],
    expect: 'killed',
  },
  {
    id: 'U333',
    title: 'A corrected fee is taken from money that is no longer there',
    property: 'What the released cap no longer covers is a deficit with its incident and freeze, and not a refused fact',
    foundation: FEE_DEFICIT,
    edits: [{
      kind: 'function', fn: FEE_EXCEPTION,
      find: '  RETURN p_amount - least(p_amount, v_cap, v_funds);',
      replace: '  RETURN p_amount - least(p_amount, v_cap); -- UNSAFE: the available money is not looked at',
    }],
    probes: [FEE_SPENT],
    expect: 'killed',
  },
  {
    id: 'U334',
    title: 'A corrected fee is dated when it is corrected',
    property: 'The corrected journals and the reversals keep the original event time',
    foundation: 'Financial specification: "both retain original event time and actual recorded time"',
    edits: [{
      kind: 'function', fn: APPROVE_FEE,
      find: '  SELECT j.occurred_at INTO STRICT v_at FROM vr.journal j WHERE j.journal_id = p.target_journal_id;',
      replace: '  v_at := clock_timestamp(); -- UNSAFE: the original event time is lost',
    }],
    probes: [FEE_LOWERED],
    expect: 'killed',
  },
  {
    id: 'U335',
    title: 'The superseded observation of a corrected fee still replays',
    property: 'After a correction the statement is the recorded fact, and the observation it replaced is a conflict',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: MOVEMENT_NOW,
      find: '  IF m.direction = \'DEBIT\' THEN',
      replace: '  IF false THEN -- UNSAFE: replays do not follow the correction',
    }],
    probes: [FEE_LOWERED],
    expect: 'killed',
  },
  {
    id: 'U336',
    title: 'The line of a payment\'s fee answers for the payment',
    property: 'A payment is executed on evidence of its own debit, and never reported as recorded because its fee was',
    foundation: FEE_KEY,
    edits: [{
      kind: 'function', fn: SAME_DEBIT,
      find: '  IF f.assertion <> o.assertion OR f.provider_execution_id',
      replace: '  IF -- UNSAFE: the kind of the debit is not compared\n     f.provider_execution_id',
    }],
    probes: [DEBIT_LINE],
    expect: 'killed',
  },
  {
    id: 'U337',
    title: 'The debit of one unknown execution answers for another',
    property: 'One debit line is one fact: it does not account for the debit of another execution',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: SAME_DEBIT,
      find: ' OR f.provider_execution_id IS DISTINCT FROM o.provider_execution_id\n',
      replace: ' -- UNSAFE: the execution is not compared\n',
    }],
    probes: [DEBIT_LINE],
    expect: 'killed',
  },
  {
    id: 'U338',
    title: 'The fee of one collection answers for another',
    property: 'One debit line is one fact: it does not account for the fee of another collection',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: SAME_DEBIT,
      find: '     OR (o.assertion = \'COLLECTION_FEE\' AND f.related_movement_ref <> o.related_movement_ref) THEN',
      replace: '     THEN -- UNSAFE: the collection is not compared',
    }],
    probes: [DEBIT_LINE],
    expect: 'killed',
  },
  {
    id: 'U339',
    title: 'A fee in another currency is taken from the cap',
    property: 'A fee is recorded in the book\'s currency, and one in another currency is refused',
    edits: [{
      kind: 'function', fn: RECOGNIZE_FEE,
      find: '  IF v_book.asset_id <> o.asset_id THEN',
      replace: '  IF false THEN -- UNSAFE: the currency is not compared',
    }],
    probes: [DEBIT_LINE],
    expect: 'killed',
  },
  {
    id: 'U340',
    title: 'Nothing compares the fee of a payment with its journals',
    property: 'Whoever writes it, what a fee consumed, released and exceeded is what its journals say',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr.assert_fee_journals()',
      find: '  SELECT * INTO STRICT r FROM vr.reservation WHERE reservation_id = NEW.reservation_id;',
      replace: '  RETURN NULL; -- UNSAFE: the fee is not compared with its journals',
    }],
    probes: [FEE_TABLES],
    expect: 'killed',
  },
  {
    id: 'U341',
    title: 'Nothing compares the correction of a fee with its journals',
    property: 'Whoever writes it, a correction starts from the fee in force and names journals of its own amounts',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr.assert_fee_correction()',
      find: '  IF (b.version, b.order_id,',
      replace: '  RETURN NULL; -- UNSAFE: the correction is not compared with its journals\n  IF (b.version, b.order_id,',
    }],
    probes: [FEE_TABLES],
    expect: 'killed',
  },
  {
    id: 'U342',
    title: 'A disputed part that is taken back leaves the deficit',
    property: 'Money that was never gone first covers the deficit of the perimeter, and only the rest is accessible',
    foundation: FEE_DEFICIT,
    edits: [{
      kind: 'function', fn: APPROVE_FEE,
      find: '    v_covers := least(k.original_exception, coalesce(vr.balance_of(k.book_id, \'X901\'), 0));',
      replace: '    v_covers := 0; -- UNSAFE: the deficit is not covered',
    }],
    probes: [FEE_SPENT],
    expect: 'killed',
  },
  {
    id: 'U343',
    title: 'Every tenant reads the corrections of fees of every other',
    property: 'Each tenant sees only the corrections of its own fees',
    edits: [{ kind: 'policy', table: 'vr.fee_correction', policy: 'tenant_scope', using: 'true' }],
    probes: [FEE_LOWERED],
    expect: 'killed',
  },
  {
    id: 'U347',
    title: 'The maker approves their own correction of a debit',
    property: 'The correction of a debit needs a second person, not a second login',
    foundation: 'Approval envelope: "Mandatory independent approval: financial corrections"',
    edits: [{
      kind: 'function', fn: APPROVE_DEBIT,
      find: '  IF c.person_id = p.maker_person_id THEN',
      replace: '  IF false THEN -- UNSAFE: the maker may approve their own correction',
    }],
    probes: [DEBIT_APPROVAL],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U349',
    title: 'The correction of a debit is approved under any digest',
    property: 'The checker approves exactly what was proposed, and it is still what the store holds',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_DEBIT,
      find: '  IF p_payload_digest IS DISTINCT FROM p.payload_digest OR vr.debit_correction_digest(p) <> p.payload_digest THEN',
      replace: '  IF false THEN -- UNSAFE: the digest is not compared',
    }],
    probes: [DEBIT_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U350',
    title: 'The digest of a debit\'s correction leaves out the version of the debit',
    property: 'The checker approves the correction of one debit in force, not of whatever the line is later',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: DEBIT_DIGEST,
      find: '\'debit_version\', p.debit_version::text,',
      replace: '-- UNSAFE: the digest leaves out the version',
    }],
    probes: [DEBIT_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U351',
    title: 'Any message of the provider corrects a debit',
    property: 'Only a line of the processor\'s own statement takes back what was recorded as executed',
    foundation: 'RB03: "Post only an approved evidence-linked correction; never edit balances or suppress a source line"',
    edits: [{
      kind: 'function', fn: 'vr.load_debit_statement(uuid,uuid)',
      find: ' OR o.source <> \'STATEMENT\' OR',
      replace: ' OR -- UNSAFE: any source corrects a debit\n    ',
    }],
    probes: [DEBIT_ABOUT],
    expect: 'killed',
  },
  {
    id: 'U352',
    title: 'The debit line of another execution corrects a payment',
    property: 'A correction changes the amount of a debit, and never whose debit it is',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: DEBIT_EVIDENCE,
      find: '  IF f.assertion <> o.assertion OR f.provider_execution_id <> o.provider_execution_id THEN',
      replace: '  IF false THEN -- UNSAFE: the execution is not compared',
    }],
    probes: [DEBIT_ABOUT],
    expect: 'killed',
  },
  {
    id: 'U353',
    title: 'A statement line in another currency corrects a debit',
    property: 'A correction is in the currency of the book that it corrects',
    edits: [{
      kind: 'function', fn: DEBIT_EVIDENCE,
      find: '  IF o.asset_id <> v_asset THEN',
      replace: '  IF false THEN -- UNSAFE: the currency is not compared',
    }],
    probes: [DEBIT_ABOUT],
    expect: 'killed',
  },
  {
    id: 'U354',
    title: 'A correction disputes a debit that its two people saw executing a payment',
    property: 'What the correction records of the payment is what was approved, or it is proposed again',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: APPROVE_DEBIT,
      find: '  IF v_exception <> p.exception_amount THEN',
      replace: '  IF false THEN -- UNSAFE: the outcome may have changed since the proposal',
    }],
    probes: [DEBIT_KNOWN],
    expect: 'killed',
  },
  {
    id: 'U355',
    title: 'A correction of a debit proposed before another one is approved after it',
    property: 'A debit corrected since the proposal is not what the checker saw, also when its amount is the same again',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: APPROVE_DEBIT,
      find: '  IF b.version <> p.debit_version THEN',
      replace: '  IF b.corrected_amount <> p.amount THEN -- UNSAFE: the version of the debit is not compared',
    }],
    probes: [DEBIT_APPROVAL],
    expect: 'killed',
  },
  {
    id: 'U356',
    title: 'A payment stays executed by a debit of another amount',
    property: 'Only a debit of the ordered amount executes a payment; any other one is disputed and the result stays unknown',
    foundation: 'J07: "Unique authoritative execution fact, not ACCEPTED acknowledgement"',
    edits: [{
      kind: 'function', fn: DEBIT_OUTCOME,
      find: '    RETURN CASE WHEN o.amount = i.amount THEN \'EXECUTED\' ELSE \'AMOUNT_MISMATCH\' END;',
      replace: '    RETURN \'EXECUTED\'; -- UNSAFE: the amount is not compared with the order',
    }],
    probes: [DEBIT_TAKEN_BACK],
    expect: 'killed',
  },
  {
    id: 'U357',
    title: 'A second debit executes a payment that already has its execution',
    property: 'One debit discharges a payment, also after a correction; every other one is disputed',
    foundation: RECOVERY_CLAIM,
    edits: [{
      kind: 'function', fn: DEBIT_OUTCOME,
      find: '  IF k.corrected_class = \'EXECUTION\' OR v_principal = \'IN_FLIGHT\' THEN',
      replace: '  IF true THEN -- UNSAFE: whether the payment is still in flight is not looked at',
    }],
    probes: [DEBIT_SECOND],
    expect: 'killed',
  },
  {
    id: 'U358',
    title: 'A corrected debit is dated when it is corrected',
    property: 'The corrected journal and the reversal keep the original event time',
    foundation: 'Financial specification: "both retain original event time and actual recorded time"',
    edits: [{
      kind: 'function', fn: APPROVE_DEBIT,
      find: '  SELECT j.occurred_at INTO STRICT v_at FROM vr.journal j WHERE j.journal_id = k.original_journal_id;',
      replace: '  v_at := clock_timestamp(); -- UNSAFE: the original event time is lost',
    }],
    probes: [DEBIT_TAKEN_BACK],
    expect: 'killed',
  },
  {
    id: 'U359',
    title: 'The superseded observation of a corrected debit still replays',
    property: 'After a correction the statement is the recorded fact, and the observation it replaced is a conflict',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: MOVEMENT_NOW,
      find: '  SELECT * INTO m FROM vr.movement_in_force WHERE',
      replace: '  SELECT * INTO m FROM vr.external_movement WHERE -- UNSAFE: replays do not follow the correction\n   ',
    }],
    probes: [DEBIT_TAKEN_BACK],
    expect: 'killed',
  },
  {
    id: 'U360',
    title: 'An execution after one that was taken back gets the reversed journal',
    property: 'Each execution that is in force has a journal of its own that nothing reversed',
    foundation: 'J07: "Unique authoritative execution fact, not ACCEPTED acknowledgement"',
    edits: [{
      kind: 'function', fn: RECOGNIZE_EXECUTION,
      find: 'k.original_class = \'EXECUTION\')',
      replace: 'k.original_class = \'EXECUTION\' AND false) -- UNSAFE: the key of the first execution again\n       ',
    }],
    probes: [DEBIT_SECOND],
    expect: 'killed',
  },
  {
    id: 'U361',
    title: 'A disputed debit that is taken back leaves the deficit',
    property: 'Money that was never gone first covers the deficit of the perimeter, and only the rest is accessible',
    foundation: FEE_DEFICIT,
    edits: [{
      kind: 'function', fn: APPROVE_DEBIT,
      find: '    v_covers := least(k.original_amount, coalesce(vr.balance_of(k.book_id, \'X901\'), 0));',
      replace: '    v_covers := 0; -- UNSAFE: the deficit is not covered',
    }],
    probes: [DEBIT_EXECUTES],
    expect: 'killed',
  },
  {
    id: 'U362',
    title: 'A debit whose return is recorded is corrected',
    property: 'The return of a debit rests on its journal: a correction would take the same money back twice',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: DEBIT_EVIDENCE,
      find: '  IF FOUND THEN\n    RAISE EXCEPTION USING ERRCODE = \'VR412\', MESSAGE = format(',
      replace: '  IF false THEN -- UNSAFE: the returns of the debit are not looked at\n    RAISE EXCEPTION USING ERRCODE = \'VR412\', MESSAGE = format(',
    }, {
      kind: 'function', fn: 'vr.assert_debit_correction()',
      find: '  IF EXISTS (SELECT 1 FROM vr.payment_reversal r',
      replace: '  IF false AND EXISTS (SELECT 1 FROM vr.payment_reversal r',
    }],
    probes: [DEBIT_RETURNED],
    expect: 'killed',
  },
  {
    id: 'U363',
    title: 'A return is compared with the debit as it was recognised',
    property: 'What comes back is at most what the debit in force took, and it is told as what the debit is now',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: REPORT_REVERSAL,
      find: '  SELECT m.* INTO e FROM vr.movement_in_force m JOIN',
      replace: '  SELECT m.* INTO e FROM vr.external_movement m JOIN',
    }],
    probes: [DEBIT_RETURNED],
    expect: 'killed',
  },
  {
    id: 'U364',
    title: 'A corrected debit after proof of no execution leaves the refund budget open',
    property: 'A refund that was proven not executed and was debited after all blocks another refund of that collection',
    foundation: 'Execution attempt: "only external evidence decides committed outcome"',
    edits: [{
      kind: 'function', fn: APPROVE_DEBIT,
      find: '    IF v_outcome = \'CONTRADICTS_NO_EXECUTION\' THEN',
      replace: '    IF false THEN -- UNSAFE: the collection is not marked as contradicted',
    }],
    probes: [DEBIT_REFUND],
    expect: 'killed',
  },
  {
    id: 'U365',
    title: 'Nothing compares an executed payment with its debit and its journal',
    property: 'Whoever writes it, a payment is executed in its order, its instruction, its reservation, one debit and one journal, or in none',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr.assert_execution()',
      find: '  IF v_order IS NULL THEN',
      replace: '  RETURN NULL; -- UNSAFE: the execution is not compared\n  IF v_order IS NULL THEN',
    }],
    probes: [DEBIT_TABLES],
    expect: 'killed',
  },
  {
    id: 'U366',
    title: 'Nothing compares the correction of a debit with its journals',
    property: 'Whoever writes it, a correction starts from the debit in force and names journals of its own amounts',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr.assert_debit_correction()',
      find: '  IF (b.version, b.order_id,',
      replace: '  RETURN NULL; -- UNSAFE: the correction is not compared with its journals\n  IF (b.version, b.order_id,',
    }],
    probes: [DEBIT_TABLES],
    expect: 'killed',
  },
  {
    id: 'U367',
    title: 'Every tenant reads the corrections of debits of every other',
    property: 'Each tenant sees only the corrections of its own debits',
    edits: [{ kind: 'policy', table: 'vr.debit_correction', policy: 'tenant_scope', using: 'true' }],
    probes: [DEBIT_TAKEN_BACK],
    expect: 'killed',
  },
  {
    id: 'U371',
    title: 'A statement with holes says that everything matches',
    property: 'A statement matches only if it is the whole of its period',
    foundation: NOT_ALL_MATCHED,
    edits: [{
      kind: 'function', fn: COMPARE_WITH_BOOKS,
      find: '  v_gaps := vr.statement_gaps(s);',
      replace: '  v_gaps := \'{}\'; -- UNSAFE: the statement is taken as whole',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U372',
    title: 'An export of an unverified source counts as a statement',
    property: 'What nobody vouches for never shows that the books are right',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: '    (\'UNVERIFIED\', s.authenticity <> \'VERIFIED\'',
      replace: '    -- UNSAFE: the source is not looked at\n    (\'UNVERIFIED\', false AND s.authenticity <> \'VERIFIED\'',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U373',
    title: 'An export without one of its pages is whole',
    property: 'Each page that the export says it has was collected',
    foundation: CHECKSUM,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: '    (\'PAGES\', cardinality(s.page_hashes)',
      replace: '    -- UNSAFE: the pages are not counted\n    (\'PAGES\', false AND cardinality(s.page_hashes)',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U374',
    title: 'An export without one of its lines is whole',
    property: 'As many lines came as the export says it has',
    foundation: CHECKSUM,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: '    (\'LINES\', s.lines_received',
      replace: '    -- UNSAFE: the lines are not counted\n    (\'LINES\', false AND s.lines_received',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U375',
    title: 'Nobody adds up a statement',
    property: 'The opening balance and the lines give the closing balance, to the last unit',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: '    (\'BALANCE\', s.opening_balance',
      replace: '    -- UNSAFE: nobody adds up\n    (\'BALANCE\', false AND s.opening_balance',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U376',
    title: 'An export taken before its period ended is whole',
    property: 'What happens after the export was taken is not in it',
    foundation: NOT_ALL_MATCHED,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: '    (\'PERIOD_OPEN\', s.collected_at',
      replace: '    -- UNSAFE: an export may be early\n    (\'PERIOD_OPEN\', false AND s.collected_at',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U377',
    title: 'A line of another time is in the statement',
    property: 'Each line happened within the period, from its beginning until just before its end',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: '    (\'LINE_PERIOD\', EXISTS',
      replace: '    -- UNSAFE: a line may be of any time\n    (\'LINE_PERIOD\', false AND EXISTS',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U378',
    title: 'A movement is in the statements twice',
    property: 'One movement is one line of one statement',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: '    (\'DUPLICATE\', EXISTS',
      replace: '    -- UNSAFE: a line may be there twice\n    (\'DUPLICATE\', false AND EXISTS',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U379',
    title: 'A statement matches after a time that no statement covers',
    property: 'The statements are one chain from the first movement on',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: 'ELSE v_before.period_to < s.period_from END',
      replace: 'ELSE false END -- UNSAFE: the hole before the period is not seen\n',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U380',
    title: 'Money that was there before the first statement is not asked about',
    property: 'The first statement begins with nothing, or its opening balance has a history that nobody showed',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: 'WHEN v_before.statement_id IS NULL THEN s.opening_balance <> 0',
      replace: 'WHEN v_before.statement_id IS NULL THEN false /* UNSAFE: the money before is not asked about */',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U381',
    title: 'Two statements tell of the same time',
    property: 'A period is in one statement',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: '    (\'OVERLAP\', EXISTS',
      replace: '    -- UNSAFE: periods may overlap\n    (\'OVERLAP\', false AND EXISTS',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U382',
    title: 'A statement begins with another balance than the one before it ended with',
    property: 'Neighbouring statements continue one balance',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: '    (\'CONTINUITY\', EXISTS',
      replace: '    -- UNSAFE: balances need not continue\n    (\'CONTINUITY\', false AND EXISTS',
    }],
    probes: [STATEMENT_HOLES],
    expect: 'killed',
  },
  {
    id: 'U383',
    title: 'A line that the books do not have is passed over',
    property: 'Every line of the processor is in the books, or it is shown',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: STATEMENT_BREAKS_FN,
      find: '     AND (r.movement_ref IS NULL OR (l.event_type',
      replace: '     AND (false /* UNSAFE: an unknown line is passed over */ OR (l.event_type',
    }],
    probes: [STATEMENT_BREAKS],
    expect: 'killed',
  },
  {
    id: 'U384',
    title: 'Another amount matches',
    property: 'A movement matches only with the same amount',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: STATEMENT_BREAKS_FN,
      find: '(l.event_type, l.direction, l.amount) <> (r.event_type, r.direction, r.amount)',
      replace: '(l.event_type, l.direction) <> (r.event_type, r.direction) /* UNSAFE: any amount matches */',
    }],
    probes: [STATEMENT_BREAKS],
    expect: 'killed',
  },
  {
    id: 'U385',
    title: 'A line matches by its reference and its amount alone',
    property: 'A movement matches only as the same event, in the same direction',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: STATEMENT_BREAKS_FN,
      find: '(l.event_type, l.direction, l.amount) <> (r.event_type, r.direction, r.amount)',
      replace: 'l.amount <> r.amount /* UNSAFE: any event and direction match */',
    }],
    probes: [STATEMENT_BREAKS],
    expect: 'killed',
  },
  {
    id: 'U386',
    title: 'The debit of another execution matches',
    property: 'A debit matches only for the execution that the books name, if the statement names one',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: STATEMENT_BREAKS_FN,
      find: '          OR l.related_ref <> r.related_ref)',
      replace: '          OR false) /* UNSAFE: any execution matches */',
    }],
    probes: [STATEMENT_BREAKS],
    expect: 'killed',
  },
  {
    id: 'U387',
    title: 'A recorded movement that no statement shows is passed over',
    property: 'What the books recorded, the processor shows, or it is missing',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: 'FILTER (WHERE o.received_at < s.period_to AND NOT EXISTS (',
      replace: 'FILTER (WHERE false /* UNSAFE: nothing is missing */ AND NOT EXISTS (',
    }],
    probes: [STATEMENT_MISSING],
    expect: 'killed',
  },
  {
    id: 'U388',
    title: 'A movement of the next period is missing in this one',
    property: 'A statement answers only for what the kernel heard of before the period ended',
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: 'FILTER (WHERE o.received_at < s.period_to AND NOT EXISTS (',
      replace: 'FILTER (WHERE NOT EXISTS ( /* UNSAFE: whenever it was heard of */',
    }],
    probes: [STATEMENT_MISSING],
    expect: 'killed',
  },
  {
    id: 'U389',
    title: 'A statement is compared with what was recorded before the corrections',
    property: 'The books are what is in force, after every correction',
    edits: [{
      kind: 'function', fn: STATEMENT_BREAKS_FN,
      find: 'LEFT JOIN LATERAL (SELECT * FROM vr.recorded_movement x\n',
      replace: 'LEFT JOIN LATERAL (SELECT x.movement_ref, x.event_type, x.direction, x.related_ref, m.amount -- UNSAFE: as first recorded\n'
             + '                         FROM vr.recorded_movement x JOIN vr.external_movement m USING (perimeter_id, movement_ref)\n',
    }],
    probes: [STATEMENT_CORRECTED],
    expect: 'killed',
  },
  {
    id: 'U390',
    title: 'More leaves the account for a settlement than is owed',
    property: 'All the lines of an obligation are at most its amount',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: STATEMENT_BREAKS_FN,
      find: '     AND (o.obligation IS NULL OR o.sent > o.amount)',
      replace: '     AND o.obligation IS NULL /* UNSAFE: any amount leaves */',
    }],
    probes: [STATEMENT_SETTLED],
    expect: 'killed',
  },
  {
    id: 'U391',
    title: 'The bank received a settlement that the processor does not show',
    property: 'What arrived has left the account by a line of its statement',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: 'FILTER (WHERE u.arrived > coalesce(u.sent, 0))',
      replace: 'FILTER (WHERE false /* UNSAFE: what arrived is not compared */)',
    }],
    probes: [STATEMENT_SETTLED],
    expect: 'killed',
  },
  {
    id: 'U392',
    title: 'Nothing stops when the statement and the books differ',
    property: 'What a comparison finds anew freezes the perimeter until two people lift it',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: COMPARE_WITH_BOOKS,
      find: '    PERFORM vr.freeze_book(',
      replace: '    -- UNSAFE: the perimeter stays open\n    PERFORM concat(',
    }],
    probes: [STATEMENT_BREAKS],
    expect: 'killed',
  },
  {
    id: 'U393',
    title: 'What two people have seen freezes the perimeter again',
    property: 'A freeze that two people lifted knowing a break comes back only with another finding',
    edits: [{
      kind: 'function', fn: COMPARE_WITH_BOOKS,
      find: '  v_froze := v_new > 0 OR',
      replace: '  v_froze := jsonb_array_length(v_breaks) > 0 /* UNSAFE: known or not */ OR',
    }],
    probes: [STATEMENT_BREAKS],
    expect: 'killed',
  },
  {
    id: 'U394',
    title: 'A statement that was replaced is compared',
    property: 'Only the latest export of a period speaks for it',
    edits: [{
      kind: 'function', fn: COMPARE_STATEMENT,
      find: '  IF NOT EXISTS (SELECT 1 FROM vr.statement_in_force x WHERE x.statement_id = s.statement_id) THEN',
      replace: '  IF false THEN -- UNSAFE: any version is compared',
    }],
    probes: [STATEMENT_VERSIONS],
    expect: 'killed',
  },
  {
    id: 'U395',
    title: 'A comparison does not wait for the movement being recorded',
    property: 'A comparison and a recognition of one perimeter come one after the other',
    edits: [{
      kind: 'function', fn: COMPARE_STATEMENT,
      find: '  PERFORM vr.lock_book_for_perimeter(c.tenant_id, s.perimeter_id, s.asset_id);',
      replace: '  -- UNSAFE: the book is not locked',
    }],
    probes: [STATEMENT_VERSIONS],
    expect: 'killed',
  },
  {
    id: 'U396',
    title: 'An export delivered again with other content passes for the first one',
    property: 'One reference is one export; other content under it is a conflict',
    foundation: CHECKSUM,
    edits: [{
      kind: 'function', fn: RECORD_STATEMENT,
      find: '    IF s.payload_hash <> v_hash THEN',
      replace: '    IF false THEN -- UNSAFE: the content is not compared',
    }],
    probes: [STATEMENT_VERSIONS],
    expect: 'killed',
  },
  {
    id: 'U397',
    title: 'The statement of another account is recorded',
    property: 'A statement is of the account that the perimeter names',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: RECORD_STATEMENT,
      find: '  IF p_account_ref IS DISTINCT FROM v_account THEN',
      replace: '  IF false THEN -- UNSAFE: the account is not compared',
    }],
    probes: [STATEMENT_RECORDS],
    expect: 'killed',
  },
  {
    id: 'U398',
    title: 'Whoever lifts a freeze is not told of the statements',
    property: 'Two people lift a freeze knowing which statements do not match',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: BOOK_EXPOSURE,
      find: 'CASE b.book_class WHEN \'SERVICING\' THEN vr.statement_exposure(b.perimeter_id) END,',
      replace: 'NULL, -- UNSAFE: the statements are not shown',
    }],
    probes: [STATEMENT_EXPOSED],
    expect: 'killed',
  },
  {
    id: 'U399',
    title: 'The statements match beyond one that does not',
    property: 'What is shown as matched has no hole before it',
    foundation: NOT_ALL_MATCHED,
    edits: [{
      kind: 'function', fn: 'vr.statement_exposure(uuid)',
      find: 'FILTER (WHERE x.matched_so_far)',
      replace: 'FILTER (WHERE x.state = \'MATCHED\' /* UNSAFE: a hole before it is not seen */)',
    }],
    probes: [STATEMENT_EXPOSED],
    expect: 'killed',
  },
  {
    id: 'U400',
    title: 'A line is added to a statement that was recorded',
    property: 'Whoever writes it, the lines of a statement are what its header counts',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr.check_statement_lines(uuid)',
      find: '  IF FOUND THEN',
      replace: '  IF false THEN -- UNSAFE: the lines are not counted',
    }],
    probes: [STATEMENT_TABLES],
    expect: 'killed',
  },
  {
    id: 'U401',
    title: 'A comparison says less than it found',
    property: 'Whoever writes it, the breaks of a comparison are what it counts',
    foundation: TYPED_COMMANDS,
    edits: [{
      kind: 'function', fn: 'vr.check_comparison_breaks(uuid)',
      find: '  IF v_count IS DISTINCT FROM',
      replace: '  RETURN; -- UNSAFE: the breaks are not counted\n  IF v_count IS DISTINCT FROM',
    }],
    probes: [STATEMENT_TABLES],
    expect: 'killed',
  },
  {
    id: 'U402',
    title: 'Every tenant reads the statements of every other',
    property: 'Each tenant sees only the statements of its own account',
    edits: [{ kind: 'policy', table: 'vr.statement', policy: 'tenant_scope', using: 'true' }],
    probes: [STATEMENT_RECORDS],
    expect: 'killed',
  },
  {
    id: 'U403',
    title: 'Money goes out however old the last statement is',
    property: 'A book pays only as long as complete statements show the processor\'s account',
    foundation: COVERAGE_PAUSES,
    edits: [{
      kind: 'function', fn: GATE,
      find: '    IF v.level = \'STOPPED\' THEN',
      replace: '    IF false THEN -- UNSAFE: nobody asks for a statement',
    }],
    probes: [PAST_STOP],
    expect: 'killed',
  },
  {
    id: 'U404',
    title: 'The stop is measured when the command began',
    property: 'The database\'s clock decides once the book is held: a payout that waited until the stop was over is refused',
    foundation: DATABASE_TIME,
    edits: [{
      kind: 'function', fn: GATE,
      find: 'clock_timestamp()',
      replace: 'now() /* UNSAFE: the time at which the command began */',
    }],
    probes: [FIRST_MOVEMENT],
    expect: 'killed',
  },
  {
    id: 'U405',
    title: 'A statement with a hole keeps the book going',
    property: 'Only a complete statement shows the account: not one whose pages are missing',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENTS,
      find: "EXIT WHEN NOT FOUND OR v_state = 'INCOMPLETE'",
      replace: 'EXIT WHEN NOT FOUND /* UNSAFE: a hole in it does not matter */',
    }],
    probes: [ONLY_COMPLETE, NOT_WHOLE],
    expect: 'killed',
  },
  {
    id: 'U406',
    title: 'A statement keeps the book going before anybody compared it',
    property: 'A statement shows the account once it was compared with the books',
    foundation: EVERY_PERIOD,
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENTS,
      find: "EXIT WHEN NOT FOUND OR v_state = 'INCOMPLETE'",
      replace: "EXIT WHEN v_state = 'INCOMPLETE' /* UNSAFE: compared or not */",
    }],
    probes: [ONLY_COMPLETE, NOT_WHOLE],
    expect: 'killed',
  },
  {
    id: 'U407',
    title: 'A statement with breaks holds the money after two people decided on them',
    property: 'What differs freezes the perimeter, and two people lift that; the stop is only for a statement that is not '
            + 'here',
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENTS,
      find: "v_state = 'INCOMPLETE'",
      replace: "v_state <> 'MATCHED' /* UNSAFE: breaks count as no statement */",
    }],
    probes: [ONLY_COMPLETE],
    expect: 'killed',
  },
  {
    id: 'U408',
    title: 'A later statement covers for an earlier one',
    property: 'The statements are complete until the first that is not',
    foundation: EVERY_PERIOD,
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENTS,
      find: 'EXIT WHEN NOT FOUND OR v_next <> v_until',
      replace: 'EXIT WHEN NOT FOUND /* UNSAFE: whatever is missing before it */',
    }],
    probes: [LEAVES_HOLE, BEHIND_HOLE],
    expect: 'killed',
  },
  {
    id: 'U409',
    title: 'Whoever decides is not shown a time without a statement',
    property: 'A new version of a statement that leaves a hole behind it ends what the statements show, whenever the later '
            + 'one was compared',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'function', fn: STATEMENT_CHAIN,
      find: 'WHEN y.hole IS NOT NULL OR NOT n.known THEN \'INCOMPLETE\'',
      replace: 'WHEN NOT n.known /* UNSAFE: only the last comparison knows of holes */ THEN \'INCOMPLETE\'',
    }],
    probes: [LEAVES_HOLE],
    expect: 'killed',
  },
  {
    id: 'U410',
    title: 'Whoever decides is shown an earlier version of a statement',
    property: 'A period is shown by the last export of it',
    edits: [{
      kind: 'function', fn: STATEMENT_CHAIN,
      find: 'ORDER BY z.period_from, z.version DESC',
      replace: 'ORDER BY z.period_from, z.version /* UNSAFE: the first export counts */',
    }],
    probes: [LEAVES_HOLE],
    expect: 'killed',
  },
  {
    id: 'U411',
    title: 'A book that never had a statement is never late',
    property: 'Without any statement the time counts from the first movement',
    foundation: EVERY_PERIOD,
    edits: [{
      kind: 'function', fn: COVERAGE,
      find: '(SELECT min(m.recorded_at)',
      replace: '(SELECT min(NULL::timestamptz) /* UNSAFE: nothing to count from */',
    }],
    probes: [FIRST_MOVEMENT],
    expect: 'killed',
  },
  {
    id: 'U412',
    title: 'Each movement gives a book without a statement more time',
    property: 'Without any statement the time counts from the first movement, not from the last',
    foundation: EVERY_PERIOD,
    edits: [{
      kind: 'function', fn: COVERAGE,
      find: 'min(m.recorded_at)',
      replace: 'max(m.recorded_at) /* UNSAFE: the last one */',
    }],
    probes: [FIRST_MOVEMENT],
    expect: 'killed',
  },
  {
    id: 'U413',
    title: 'Any limit is raised past the stop, together with the two of the statements',
    property: 'Past the stop only the time without a statement may be raised',
    foundation: COVERAGE_PAUSES,
    edits: [{
      kind: 'function', fn: RAISE_GATE,
      find: '  IF p_raised <@ ARRAY[',
      replace: '  IF p_raised && ARRAY[ -- UNSAFE: one of the two is enough\n                    ',
    }],
    probes: [GO_ON_LONGER],
    expect: 'killed',
  },
  {
    id: 'U414',
    title: 'A raise proposed in time is approved past the stop',
    property: 'The gate is asked again when the second person approves',
    foundation: RECHECKED,
    edits: [{
      kind: 'function', fn: APPROVE_LIMITS,
      find: '    PERFORM vr.require_raise_open(v_tenant, v_book, vr.payout_limits_raised(p.limits_before, p.limits_after));',
      replace: '    PERFORM vr.require_execution_authority(v_tenant, v_book); -- UNSAFE: the statements are not asked for '
             + 'again',
    }],
    probes: [GO_ON_LONGER],
    expect: 'killed',
  },
  {
    id: 'U415',
    title: 'A book that stopped for want of a statement cannot be given more time',
    property: 'Two people may let a book go on when the processor cannot give a statement',
    edits: [{
      kind: 'function', fn: RAISE_GATE,
      find: '  IF p_raised <@ ARRAY[\'statement_alert_seconds\', \'statement_stop_seconds\'] THEN',
      replace: '  IF false THEN -- UNSAFE: past the stop there is no way on',
    }],
    probes: [GO_ON_LONGER],
    expect: 'killed',
  },
  {
    id: 'U416',
    title: 'One person lets a book go on longer without a statement',
    property: 'A later stop raises the payout limits of the book, so it takes two people',
    foundation: RISK_LIMIT,
    edits: [{
      kind: 'function', fn: 'vr.payout_limits_raised(jsonb,jsonb)',
      find: '(p_after->>\'statement_stop_seconds\')::integer > (p_before->>\'statement_stop_seconds\')::integer',
      replace: '(p_after->>\'statement_stop_seconds\')::integer < (p_before->>\'statement_stop_seconds\')::integer /* '
             + 'UNSAFE: the other way round */',
    }],
    probes: [WHAT_RAISES],
    expect: 'killed',
  },
  {
    id: 'U417',
    title: 'One person puts off the alert',
    property: 'A later alert leaves less time before the stop, so it takes two people',
    foundation: RISK_LIMIT,
    edits: [{
      kind: 'function', fn: 'vr.payout_limits_raised(jsonb,jsonb)',
      find: '(p_after->>\'statement_alert_seconds\')::integer > (p_before->>\'statement_alert_seconds\')::integer',
      replace: '(p_after->>\'statement_alert_seconds\')::integer < (p_before->>\'statement_alert_seconds\')::integer /* '
             + 'UNSAFE: the other way round */',
    }],
    probes: [WHAT_RAISES],
    expect: 'killed',
  },
  {
    id: 'U418',
    title: 'A late statement is announced to nobody',
    property: 'A book that is late, stopped or current again is told of to whoever subscribed',
    foundation: SOURCE_COVERAGE,
    edits: [{
      kind: 'function', fn: CHECK_COVERAGE,
      find: '        PERFORM vr.emit(c.tenant_id, \'book.statement_coverage_changed\', \'book\', x.book_id,\n              '
          + '          jsonb_build_object(\'book_id\', x.book_id, \'change_no\', x.change_no, \'level\', x.level,\n        '
          + '                                   \'complete_until\', vr.utc_text(x.complete_until),\n                       '
          + '                    \'alert_at\', vr.utc_text(x.alert_at), \'stops_at\', vr.utc_text(x.stops_at)));',
      replace: '        -- UNSAFE: nobody is told',
    }],
    probes: [TOLD_ONCE],
    expect: 'killed',
  },
  {
    id: 'U419',
    title: 'The same delay is announced at every check',
    property: 'Each change is announced once',
    edits: [{
      kind: 'function', fn: COVERAGE_NEWS,
      find: 'ELSE (x.level, x.alert_at, x.stops_at) <> (p_level, p_alert_at, p_stops_at) END',
      replace: 'ELSE true /* UNSAFE: said before or not */ END',
    }],
    probes: [TOLD_ONCE],
    expect: 'killed',
  },
  {
    id: 'U420',
    title: 'Nobody hears that a book goes on again',
    property: 'A book that is current after it was late or stopped is announced too',
    edits: [{
      kind: 'function', fn: COVERAGE_NEWS,
      find: 'WHEN p_level = \'CURRENT\' THEN x.level <> \'CURRENT\'',
      replace: 'WHEN p_level = \'CURRENT\' THEN false /* UNSAFE: good news is not news */',
    }],
    probes: [TOLD_ONCE],
    expect: 'killed',
  },
  {
    id: 'U421',
    title: 'Two checks at once announce one change twice',
    property: 'A check that waited for the book looks again',
    edits: [{
      kind: 'function', fn: CHECK_COVERAGE,
      find: '      IF vr.coverage_is_news(v_book.book_id, v.level, v.alert_at, v.stops_at) THEN\n        INSERT',
      replace: '      IF true THEN -- UNSAFE: what the other check wrote is not looked at\n        INSERT',
    }],
    probes: [TOLD_ONCE],
    expect: 'killed',
  },
  {
    id: 'U422',
    title: 'Whoever lifts a freeze is not told when payments stop',
    property: 'Two people lift a freeze knowing until when the statements reach and when payments stop',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: 'vr.statement_exposure(uuid)',
      find: '\'stops_at\', (SELECT vr.utc_text(c.stops_at)',
      replace: '\'stops_at\', (SELECT NULL::text /* UNSAFE: the stop is not shown */',
    }],
    probes: [ONLY_COMPLETE],
    expect: 'killed',
  },
  {
    id: 'U423',
    title: 'Every tenant reads how late the statements of every other are',
    property: 'Each tenant sees only the changes of its own books',
    edits: [{ kind: 'policy', table: 'vr.statement_coverage_change', policy: 'tenant_scope', using: 'true' }],
    probes: [OWN_BOOKS],
    expect: 'killed',
  },
  {
    id: 'U424',
    title: 'A payment whose gateway died before the send waits unheard',
    property: 'Every payment that was committed for dispatch is waited for, whatever the gateway did next',
    foundation: UNKNOWN_AGE,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'o.state IN (\'DISPATCH_COMMITTED\', \'PROCESSING\', \'UNKNOWN\')',
      replace: 'o.state IN (\'PROCESSING\', \'UNKNOWN\') /* UNSAFE: only what was sent */',
    }],
    probes: [NO_RESULT],
    expect: 'killed',
  },
  {
    id: 'U425',
    title: 'An acknowledgement passes for a result',
    property: 'A payment that the provider acknowledged is neither executed nor proven not executed',
    foundation: UNKNOWN_AGE,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'o.state IN (\'DISPATCH_COMMITTED\', \'PROCESSING\', \'UNKNOWN\')',
      replace: 'o.state IN (\'DISPATCH_COMMITTED\', \'UNKNOWN\') /* UNSAFE: the provider answered */',
    }],
    probes: [SO_MANY],
    expect: 'killed',
  },
  {
    id: 'U426',
    title: 'A refund without a result waits unheard',
    property: 'A refund waits for its result as a payout does',
    foundation: UNKNOWN_AGE,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'o.state IN (\'DISPATCH_COMMITTED\', \'PROCESSING\', \'UNKNOWN\')',
      replace: 'o.state IN (\'DISPATCH_COMMITTED\', \'PROCESSING\', \'UNKNOWN\') AND o.direction = \'PAYOUT\' /* UNSAFE */',
    }],
    probes: [NO_RESULT],
    expect: 'killed',
  },
  {
    id: 'U427',
    title: 'Every poll of the provider starts the time again',
    property: 'A payment waits since its commitment for dispatch',
    foundation: UNKNOWN_AGE,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'greatest(i.dispatch_committed_at,',
      replace: 'greatest(i.updated_at /* UNSAFE: since the last poll */,',
    }],
    probes: [NO_RESULT],
    expect: 'killed',
  },
  {
    id: 'U428',
    title: 'A payment whose execution was taken back waits unheard',
    property: 'A payment that lost its execution waits again since then, and is announced again',
    foundation: UNKNOWN_AGE,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'WHERE k.instruction_id = i.instruction_id AND k.original_class = \'EXECUTION\'',
      replace: 'WHERE false /* UNSAFE: the correction does not count */',
    }],
    probes: [WAITS_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U429',
    title: 'The alert says that a payment was sent which never was',
    property: 'Whoever investigates sees whether the send was ever authorized',
    foundation: UNKNOWN_AGE,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'EXISTS (SELECT 1 FROM vr.send_authorization z WHERE z.instruction_id = i.instruction_id)',
      replace: 'true /* UNSAFE: not looked up */',
    }],
    probes: [NO_RESULT],
    expect: 'killed',
  },
  {
    id: 'U430',
    title: 'Time decides that a payment is unknown',
    property: 'An alert changes nothing about a payment: it is no result',
    foundation: UNKNOWN_AGE,
    edits: [{
      kind: 'function', fn: CHECK_OVERDUE,
      find: '        ELSE\n          PERFORM vr.emit(c.tenant_id, CASE w.kind WHEN \'HOLD\'',
      replace: '        ELSE\n          UPDATE vr.payment_order SET state = \'UNKNOWN\' WHERE order_id = w.order_id AND state = \'DISPATCH_COMMITTED\'; -- UNSAFE\n          PERFORM vr.emit(c.tenant_id, CASE w.kind WHEN \'HOLD\'',
    }],
    probes: [NO_RESULT],
    expect: 'killed',
  },
  {
    id: 'U431',
    title: 'What was announced is announced at every check',
    property: 'A payment is announced once for each time that it waits',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'AND a.waiting_since = w.since) END',
      replace: 'AND a.waiting_since = w.since AND false /* UNSAFE: what was said is forgotten */) END',
    }],
    probes: [NO_RESULT],
    expect: 'killed',
  },
  {
    id: 'U432',
    title: 'A result and its alert cross each other',
    property: 'A book with news is locked and looked at again: no alert follows the result',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: CHECK_OVERDUE,
      find: '      PERFORM vr.lock_servicing_book(c.tenant_id, v_book);',
      replace: '      -- UNSAFE: the book is not locked',
    }],
    probes: [RESULT_RACE],
    expect: 'killed',
  },
  {
    id: 'U433',
    title: 'A hold that nobody releases waits unheard',
    property: 'An expired hold that still takes money from what is available is announced',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'o.state = \'RESERVED\'',
      replace: 'false /* UNSAFE: holds are not looked at */',
    }],
    probes: [EXPIRED_HOLD],
    expect: 'killed',
  },
  {
    id: 'U434',
    title: 'A hold in time is announced as overdue',
    property: 'A hold waits for its release only since it expired',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'r.expires_at, make_interval(secs => p_result_seconds)',
      replace: 'r.created_at /* UNSAFE */, make_interval(secs => p_result_seconds)',
    }],
    probes: [EXPIRED_HOLD],
    expect: 'killed',
  },
  {
    id: 'U435',
    title: 'An expired hold is announced without its fee cap',
    property: 'The alert names all the money that the hold takes',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'r.principal_amount + r.fee_cap',
      replace: 'r.principal_amount /* UNSAFE: the fee is held too */',
    }],
    probes: [EXPIRED_HOLD],
    expect: 'killed',
  },
  {
    id: 'U436',
    title: 'The monitoring that names no time pages at once',
    property: 'Without another word from the monitoring five minutes pass before an alert',
    foundation: UNKNOWN_AGE,
    edits: [{
      kind: 'function', fn: CHECK_OVERDUE,
      find: 'p_result_seconds integer DEFAULT 300',
      replace: 'p_result_seconds integer DEFAULT 1 /* UNSAFE */',
    }],
    probes: [EXPIRED_HOLD],
    expect: 'killed',
  },
  {
    id: 'U437',
    title: 'A settlement that nobody committed is never late',
    property: 'An approved batch is overdue after its due time, committed or not',
    foundation: OVERDUE_RESIDUAL,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'b.state IN (\'APPROVED\', \'COMMITTED\', \'PARTIAL\')',
      replace: 'b.state IN (\'COMMITTED\', \'PARTIAL\') /* UNSAFE: only what was sent */',
    }],
    probes: [PAST_DUE],
    expect: 'killed',
  },
  {
    id: 'U438',
    title: 'One receipt hides that the rest is late',
    property: 'A batch that arrived in part is overdue with its remainder',
    foundation: OVERDUE_RESIDUAL,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'b.state IN (\'APPROVED\', \'COMMITTED\', \'PARTIAL\')',
      replace: 'b.state IN (\'APPROVED\', \'COMMITTED\') /* UNSAFE: money arrived */',
    }],
    probes: [PAST_DUE],
    expect: 'killed',
  },
  {
    id: 'U439',
    title: 'A cancelled settlement is late for ever',
    property: 'A cancelled batch owes nothing',
    foundation: OVERDUE_RESIDUAL,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'b.state IN (\'APPROVED\', \'COMMITTED\', \'PARTIAL\')',
      replace: 'b.state <> \'RECEIVED\' /* UNSAFE: also a cancelled one */',
    }],
    probes: [PAST_DUE],
    expect: 'killed',
  },
  {
    id: 'U440',
    title: 'An overdue settlement is announced with its whole total',
    property: 'The alert names what remains after the receipts',
    foundation: OVERDUE_RESIDUAL,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'b.total - b.discharged_total - b.returned_total, b.due_at',
      replace: 'b.total /* UNSAFE: receipts do not count */ - b.returned_total, b.due_at',
    }],
    probes: [PAST_DUE],
    expect: 'killed',
  },
  {
    id: 'U441',
    title: 'A late settlement is given the time of a payment on top',
    property: 'A batch is overdue at its own due time',
    foundation: OVERDUE_RESIDUAL,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'b.due_at, make_interval()',
      replace: 'b.due_at, make_interval(secs => p_result_seconds) /* UNSAFE */',
    }],
    probes: [PAST_DUE],
    expect: 'killed',
  },
  {
    id: 'U442',
    title: 'One check announces without an end',
    property: 'One check holds a book for at most so many announcements',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: CHECK_OVERDUE,
      find: 'LIMIT v_left LOOP',
      replace: 'LOOP -- UNSAFE: all at once',
    }],
    probes: [SO_MANY],
    expect: 'killed',
  },
  {
    id: 'U443',
    title: 'The oldest payment is announced last',
    property: 'The oldest is announced first',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: CHECK_OVERDUE,
      find: 'ORDER BY y.waiting_since,',
      replace: 'ORDER BY y.waiting_since DESC /* UNSAFE */,',
    }],
    probes: [SO_MANY],
    expect: 'killed',
  },
  {
    id: 'U444',
    title: 'A channel that fails announces itself for ever',
    property: 'The announcement of a backlog does not count in any backlog',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: CHANNEL_BACKLOG,
      find: 'AND o.event_type <> \'notification_channel.backlog_changed\'',
      replace: '/* UNSAFE: every event counts */',
    }],
    probes: [FALLS_BEHIND],
    expect: 'killed',
  },
  {
    id: 'U445',
    title: 'A channel that gave up on everything passes for current',
    property: 'A channel that delivered nothing since it gave up is behind, also when nothing waits',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: CHANNEL_BACKLOG,
      find: 'WHEN d.given_up > 0 AND NOT EXISTS',
      replace: 'WHEN false /* UNSAFE */ AND NOT EXISTS',
    }],
    probes: [FALLS_BEHIND],
    expect: 'killed',
  },
  {
    id: 'U446',
    title: 'An event that is lost between two checks is lost in silence',
    property: 'Whoever reads a channel hears that it gave up on an event, also when the next one arrived',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: BACKLOG_NEWS,
      find: 'OR (p_level = \'CURRENT\' AND p_given_up > x.given_up)',
      replace: '/* UNSAFE: only the level counts */',
    }],
    probes: [FALLS_BEHIND],
    expect: 'killed',
  },
  {
    id: 'U447',
    title: 'Every check announces a channel that is behind',
    property: 'A channel that stays behind is announced once',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: BACKLOG_NEWS,
      find: 'SELECT x.level <> p_level OR',
      replace: 'SELECT x.level <> p_level OR p_level = \'BEHIND\' /* UNSAFE */ OR',
    }],
    probes: [FALLS_BEHIND],
    expect: 'killed',
  },
  {
    id: 'U448',
    title: 'A channel that was disabled is behind for ever',
    property: 'Only an active channel owes a delivery',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: CHANNEL_BACKLOG,
      find: 'AND ch.state = \'ACTIVE\'',
      replace: '/* UNSAFE: also a disabled one */',
    }],
    probes: [FALLS_BEHIND],
    expect: 'killed',
  },
  {
    id: 'U449',
    title: 'Two checks at once announce one channel twice',
    property: 'A check that waited for the channel looks again',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: CHECK_OVERDUE,
      find: '      IF vr.backlog_is_news(v.channel_id, v.level, v.given_up) THEN\n        INSERT',
      replace: '      IF true THEN -- UNSAFE: what the other check wrote is not looked at\n        INSERT',
    }],
    probes: [CHANNEL_RACE],
    expect: 'killed',
  },
  {
    id: 'U450',
    title: 'Two checks at once read one channel before either wrote',
    property: 'A check holds the channel that it has news about: another one waits and then sees it',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: CHECK_OVERDUE,
      find: '      PERFORM 1 FROM vr.notification_channel ch WHERE ch.channel_id = v.channel_id FOR NO KEY UPDATE;',
      replace: '      -- UNSAFE: the channel is not held',
    }],
    probes: [CHANNEL_RACE],
    expect: 'killed',
  },
  {
    id: 'U451',
    title: 'The check of one tenant covers every tenant',
    property: 'A reconciliation login checks the books of its own tenant',
    edits: [{
      kind: 'function', fn: CHECK_OVERDUE,
      find: 'WHERE b.tenant_id = c.tenant_id AND b.book_class = \'SERVICING\'',
      replace: 'WHERE b.book_class = \'SERVICING\' /* UNSAFE: of every tenant */',
    }],
    probes: [OWN_ALERTS],
    expect: 'held',
    heldBy: 'row-level security on vr.book, forced on the kernel\'s owner, still shows a login only its own tenant\'s books',
  },
  {
    id: 'U452',
    title: 'Every tenant reads which payments of every other wait',
    property: 'Each tenant sees only the announcements about its own books',
    edits: [{ kind: 'policy', table: 'vr.overdue_alert', policy: 'tenant_scope', using: 'true' }],
    probes: [OWN_ALERTS],
    expect: 'killed',
  },
  {
    id: 'U453',
    title: 'Every tenant reads how far the channels of every other are behind',
    property: 'Each tenant sees only the announcements about its own channels',
    edits: [{ kind: 'policy', table: 'vr.channel_backlog_change', policy: 'tenant_scope', using: 'true' }],
    probes: [OWN_ALERTS],
    expect: 'killed',
  },
  {
    id: 'U454',
    title: 'The state alone gives the permission to pay again',
    property: 'A payment is paid again only when nothing says that it took money, whatever its state',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'v_reconciliation <> \'CONFLICT\' AND NOT v_claimed\n    AND (v_reconciliation = \'MATCHED\' OR NOT v_excepted)\n'
          + '    AND CASE WHEN',
      replace: 'CASE /* UNSAFE: the state decides */ WHEN',
    }],
    probes: [AFTER_PROOF],
    expect: 'killed',
  },
  {
    id: 'U455',
    title: 'A conflict leaves the permission to pay again',
    property: 'A payment that a lost primary may have sent is not paid again, although the backup says that it was cancelled',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'v_again := v_reconciliation <> \'CONFLICT\' AND NOT v_claimed',
      replace: 'v_again := NOT v_claimed /* UNSAFE: whatever the conflict */',
    }],
    probes: [RESTORED_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U456',
    title: 'Evidence that nobody decided leaves the permission to pay again',
    property: 'Whoever says that the payment took money takes the permission until it is decided',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'v_again := v_reconciliation <> \'CONFLICT\' AND NOT v_claimed',
      replace: 'v_again := v_reconciliation <> \'CONFLICT\' /* UNSAFE: only what is recognised counts */',
    }],
    probes: [NOBODY_DECIDED],
    expect: 'killed',
  },
  {
    id: 'U457',
    title: 'An exception that is over gives the permission back at once',
    property: 'After an exception the payment is paid again only when the statements show all that happened to it',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: '(v_reconciliation = \'MATCHED\' OR NOT v_excepted)',
      replace: 'true /* UNSAFE: the return is enough */',
    }],
    probes: [AFTER_PROOF],
    expect: 'killed',
  },
  {
    id: 'U458',
    title: 'A payment whose result nobody knows may be paid again',
    property: 'No answer is no proof: only the evidence of a result ends the wait',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'CASE WHEN o.state IN (\'CANCELLED\', \'NOT_EXECUTED\')\n',
      replace: 'CASE WHEN o.state IN (\'CANCELLED\', \'NOT_EXECUTED\', \'UNKNOWN\') /* UNSAFE: nobody answered */\n',
    }],
    probes: [WHOLE_LIFE],
    expect: 'killed',
  },
  {
    id: 'U459',
    title: 'A part that came back gives the permission for the whole',
    property: 'A payout is paid again only when all of it came back',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'o.returned_amount = o.amount END',
      replace: 'o.returned_amount > 0 END /* UNSAFE: a part is enough */',
    }],
    probes: [CAME_BACK],
    expect: 'killed',
  },
  {
    id: 'U460',
    title: 'A refund that came back gives the permission to pay again',
    property: 'The answer permits only what the kernel takes: a refund that came back needs a person',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'o.direction = \'PAYOUT\' AND o.returned_amount',
      replace: 'o.returned_amount /* UNSAFE: of a refund too */',
    }],
    probes: [CAME_BACK],
    expect: 'killed',
  },
  {
    id: 'U461',
    title: 'A payer whose refund had a contradictory result gets another one',
    property: 'The answer permits only what the kernel takes: no refund after a contradictory one',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'AND x.contradiction_flag)',
      replace: 'AND false) /* UNSAFE: the contradiction does not count */',
    }],
    probes: [REFUND_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U462',
    title: 'A disputed debit is no conflict',
    property: 'Money that nobody ordered is a conflict until it is corrected or comes back',
    foundation: LATE_DEBIT,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'WHEN v_open OR v_fee_disputed > 0',
      replace: 'WHEN v_fee_disputed > 0 /* UNSAFE: the debit does not count */',
    }],
    probes: [AFTER_PROOF],
    expect: 'killed',
  },
  {
    id: 'U463',
    title: 'A disputed fee is no conflict',
    property: 'A fee above its cap and a second fee are conflicts until they are corrected or come back',
    foundation: SURFACED,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'WHEN v_open OR v_fee_disputed > 0',
      replace: 'WHEN v_disputed > 0 /* UNSAFE: a fee does not count */',
    }],
    probes: [DISPUTED_MONEY],
    expect: 'killed',
  },
  {
    id: 'U464',
    title: 'What a fee took above its cap is left out',
    property: 'The answer shows what the provider took above the cap',
    foundation: SURFACED,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: ' + coalesce(r.fee_excess, 0)',
      replace: ' /* UNSAFE: only a second fee is disputed */',
    }],
    probes: [DISPUTED_MONEY],
    expect: 'killed',
  },
  {
    id: 'U465',
    title: 'A statement that shows the payment otherwise is no conflict',
    property: 'The payment is as the processor\'s complete statements show it, or it is a conflict',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: ' OR v_contradicted OR v_unrecorded',
      replace: ' OR v_unrecorded /* UNSAFE: another amount does not count */',
    }],
    probes: [SHOWN_OTHERWISE],
    expect: 'killed',
  },
  {
    id: 'U466',
    title: 'A line that the books lack is no conflict',
    property: 'What only a complete statement says of the payment is a conflict',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: ' OR v_contradicted OR v_unrecorded',
      replace: ' OR v_contradicted /* UNSAFE: what the books lack does not count */',
    }],
    probes: [SHOWN_OTHERWISE],
    expect: 'killed',
  },
  {
    id: 'U467',
    title: 'A receipt that the restored ledger does not explain is ignored',
    property: 'A payment that the lost primary sent is a conflict where the backup says otherwise',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: ' OR v_receipt\n',
      replace: ' /* UNSAFE: the receipt does not count */\n',
    }],
    probes: [RESTORED_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U468',
    title: 'An executed payment that the processor calls not executed stays green',
    property: 'Two results of the processor that exclude each other are a conflict',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'f.kind = \'CONTRADICTS_EXECUTION\'',
      replace: 'false /* UNSAFE: the first result stands */',
    }],
    probes: [CALLED_NOT_EXECUTED],
    expect: 'killed',
  },
  {
    id: 'U469',
    title: 'The statement of the same day settles two results that exclude each other',
    property: 'Only a complete statement that begins after the contradiction settles it',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'f.created_at < v_last_from',
      replace: 'f.created_at < v_until /* UNSAFE: it ends after it */',
    }],
    probes: [CALLED_NOT_EXECUTED],
    expect: 'killed',
  },
  {
    id: 'U470',
    title: 'A payment proven not executed matches the statement of that day',
    property: 'A debit that was booked after midnight is on the next statement: only that one matches the proof',
    foundation: MATCH_CLEARS,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'i.terminal_at < v_last_from',
      replace: 'i.terminal_at < v_until /* UNSAFE: it ends after it */',
    }],
    probes: [AFTER_PROOF],
    expect: 'killed',
  },
  {
    id: 'U471',
    title: 'A payment without a result is matched',
    property: 'There is nothing to match before the payment has its result',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'WHEN i.terminal_at IS NOT NULL AND v_shown',
      replace: 'WHEN v_shown /* UNSAFE: no debit is a match too */',
    }],
    probes: [WHOLE_LIFE],
    expect: 'killed',
  },
  {
    id: 'U472',
    title: 'A payment is matched although evidence about it is open',
    property: 'Evidence that nobody decided keeps the payment open',
    foundation: MATCH_CLEARS,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'WHEN i.terminal_at IS NOT NULL AND v_shown AND NOT v_claimed',
      replace: 'WHEN i.terminal_at IS NOT NULL AND v_shown /* UNSAFE: only what is recognised counts */',
    }],
    probes: [NOBODY_DECIDED],
    expect: 'killed',
  },
  {
    id: 'U473',
    title: 'What was heard of a cancelled payment is not told',
    property: 'A payment that was never sent has something to compare as soon as anybody says that it took money',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'WHEN NOT v_sent AND NOT v_claimed AND NOT v_moved',
      replace: 'WHEN NOT v_sent AND NOT v_moved /* UNSAFE: it was never sent */',
    }],
    probes: [NOBODY_DECIDED],
    expect: 'killed',
  },
  {
    id: 'U474',
    title: 'A movement that no statement shows yet is matched',
    property: 'Only the line of a complete statement matches a movement',
    foundation: MATCH_CLEARS,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVEMENTS,
      find: 'ELSE \'AWAITED\' END',
      replace: 'ELSE \'SHOWN\' END /* UNSAFE: the books are enough */',
    }],
    probes: [WHOLE_LIFE],
    expect: 'killed',
  },
  {
    id: 'U475',
    title: 'A debit that the statement lacks waits for the next one',
    property: 'A movement that was heard of before the end of the statements and is on none of them is a conflict',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVEMENTS,
      find: ' WHEN r.received_at < p_until THEN \'MISSING\'',
      replace: ' /* UNSAFE: it will come */',
    }],
    probes: [SHOWN_OTHERWISE, LATE_RESULT],
    expect: 'killed',
  },
  {
    id: 'U476',
    title: 'The amount of the line is not compared',
    property: 'A line matches a movement only with the same amount',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVEMENTS,
      find: `y.direction, y.amount)
                                    = (r.event_type, r.direction, r.amount)`,
      replace: `y.direction)
                                    = (r.event_type, r.direction) /* UNSAFE: whatever the amount */`,
    }],
    probes: [SHOWN_OTHERWISE],
    expect: 'killed',
  },
  {
    id: 'U477',
    title: 'The payment that the line names is not compared',
    property: 'A line that names another payment does not match this one',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVEMENTS,
      find: ' AND coalesce(y.related_ref = r.related_ref, true)',
      replace: ' /* UNSAFE: whichever payment it names */',
    }],
    probes: [SHOWN_OTHERWISE],
    expect: 'killed',
  },
  {
    id: 'U478',
    title: 'A corrected debit is answered as it was first recorded',
    property: 'A debit that was corrected to another amount is disputed: the payment has no result',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVEMENTS,
      find: 'LATERAL (SELECT * FROM vr.movement_in_force y',
      replace: 'LATERAL (SELECT * FROM vr.external_movement y /* UNSAFE: before its correction */',
    }],
    probes: [SHOWN_OTHERWISE],
    expect: 'killed',
  },
  {
    id: 'U479',
    title: 'Evidence that could not be verified does not count',
    property: 'Whoever says that the payment took money is heard before it is paid again',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'AND o.assertion IN (\'EXECUTED\', \'FEE\', \'EXECUTION_REVERSAL\')) e',
      replace: 'AND o.assertion IN (\'EXECUTED\', \'FEE\', \'EXECUTION_REVERSAL\')\n             AND o.authenticity = '
             + '\'VERIFIED\' /* UNSAFE: the rest is noise */) e',
    }],
    probes: [NOBODY_DECIDED],
    expect: 'killed',
  },
  {
    id: 'U480',
    title: 'A fee or a return of a payment is no sign of its debit',
    property: 'A fee and a return say that the payment took money',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'AND o.assertion IN (\'EXECUTED\', \'FEE\', \'EXECUTION_REVERSAL\')) e',
      replace: 'AND o.assertion = \'EXECUTED\' /* UNSAFE: only a debit counts */) e',
    }],
    probes: [NOBODY_DECIDED],
    expect: 'killed',
  },
  {
    id: 'U481',
    title: 'The statement of the same day answers what was heard',
    property: 'Only a complete statement that begins after the evidence shows that no debit came',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_ACCOUNT,
      find: 'm.debited = m.returned, s.last_from)',
      replace: 'm.debited = m.returned, s.until /* UNSAFE: it ends after it */)',
    }],
    probes: [NOBODY_DECIDED],
    expect: 'killed',
  },
  {
    id: 'U482',
    title: 'A statement that nobody compared yet is not read',
    property: 'A line that names the payment counts from the moment that it is recorded',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'WHERE x.statement_id = (n.l).statement_id AND ',
      replace: 'WHERE x.statement_id = (n.l).statement_id AND x.period_from <= p_last_from /* UNSAFE */ AND ',
    }],
    probes: [SHOWN_OTHERWISE],
    expect: 'killed',
  },
  {
    id: 'U483',
    title: 'The return of a debit that the books lack is not told',
    property: 'A line that names a debit of the payment is about the payment',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'l.related_ref = ANY (p_refs || i.provider_execution_id::text)',
      replace: 'l.related_ref = i.provider_execution_id::text /* UNSAFE: only its own lines */',
    }],
    probes: [SHOWN_OTHERWISE],
    expect: 'killed',
  },
  {
    id: 'U484',
    title: 'Any statement matches a payment, whole or not',
    property: 'Only a complete statement matches a payment',
    foundation: NOT_ALL_MATCHED,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVEMENTS,
      find: ' AND s.period_from <= p_last_from',
      replace: ' /* UNSAFE: whole or not */',
    }],
    probes: [NOT_WHOLE, BEHIND_HOLE],
    expect: 'killed',
  },
  {
    id: 'U485',
    title: 'A line is a conflict of its payment before anybody compared its statement',
    property: 'Only a complete statement says that the books lack a movement; until then the line waits to be looked into',
    foundation: NOT_ALL_MATCHED,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'coalesce(s.period_from <= p_last_from, false)',
      replace: 'true /* UNSAFE: compared or not */',
    }],
    probes: [SHOWN_OTHERWISE],
    expect: 'killed',
  },
  {
    id: 'U486',
    title: 'The next statement ends the search for a debit without a name, whole or not',
    property: 'What a statement does not show, only a complete one after the result shows',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'c.period_from <= p_last_from\n                        AND c.period_from > greatest(',
      replace: 'true /* UNSAFE: whole or not */\n                        AND c.period_from > greatest(',
    }],
    probes: [LOOKED_FOR],
    expect: 'killed',
  },
  {
    id: 'U487',
    title: 'Only a receipt that names the order counts',
    property: 'A receipt that names the payment\'s execution is about the payment, whichever order it names',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: PAYMENT_RECEIPT,
      find: '(r.instruction_id = i.instruction_id OR r.order_id = i.order_id\n                         OR (r.perimeter_id = '
          + 'i.perimeter_id AND r.provider_execution_id = i.provider_execution_id))',
      replace: 'r.order_id = i.order_id /* UNSAFE: its own receipts only */',
    }],
    probes: [RESTORED_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U488',
    title: 'A second receipt of a rebuilt payment is forgotten',
    property: 'A payment that was rebuilt from one receipt is a conflict as long as another one says something else',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: PAYMENT_RECEIPT,
      find: '(r.outcome = \'CONFLICT\' OR NOT vr.receipt_order_held(r))',
      replace: 'r.outcome = \'CONFLICT\' /* UNSAFE: as it was presented */',
    }],
    probes: [RESTORED_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U489',
    title: 'The backup answers before the resume',
    property: 'After a restore nobody hears of a payment before the receipts are complete and two people resume',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'IF vr.awaits_recovery_resume(t) THEN',
      replace: 'IF false THEN -- UNSAFE: the backup is what there is',
    }],
    probes: [RESTORED_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U490',
    title: 'A payment that the backup lost is called unknown',
    property: 'A payment that a receipt shows is not unknown: whoever hears so would pay again',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'IF EXISTS (SELECT 1 FROM vr.recovery_receipt x WHERE x.tenant_id = p_tenant AND x.order_id = p_order) THEN',
      replace: 'IF false THEN -- UNSAFE: nobody looks for its receipt',
    }],
    probes: [RESTORED_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U491',
    title: 'A payment of an earlier epoch waits to be sent',
    property: 'A hold that was taken before the restore can no longer be sent: it is cancelled first',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: ' OR i.authorization_epoch <> (SELECT e.current_epoch FROM vr.authority_epoch e)',
      replace: ' /* UNSAFE: whatever its epoch */',
    }],
    probes: [RESTORED_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U492',
    title: 'A payment whose hold is over waits to be sent',
    property: 'A hold that is over can no longer be sent: it is cancelled first',
    foundation: LATE_DEBIT,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'r.expires_at <= p_at OR i.authorization_epoch',
      replace: 'i.authorization_epoch /* UNSAFE: whatever the time */',
    }],
    probes: [NEVER_SENT],
    expect: 'killed',
  },
  {
    id: 'U493',
    title: 'A debit rewrites what was proven',
    property: 'The state of the payment stays as it was proven; the debit is told beside it',
    foundation: LATE_DEBIT,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'WHEN v_review THEN \'REVIEW\' ELSE o.state END',
      replace: 'WHEN v_review THEN \'REVIEW\' WHEN v_debited > 0 THEN \'EXECUTED\' /* UNSAFE: the last word */ ELSE o.state '
             + 'END',
    }],
    probes: [AFTER_PROOF],
    expect: 'killed',
  },
  {
    id: 'U494',
    title: 'What was debited is shown as what was asked',
    property: 'What the merchant asked never changes; what was debited is told beside it',
    foundation: ANSWERED_APART,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: '\'amount\', o.amount::text',
      replace: '\'amount\', (CASE WHEN v_debited > 0 THEN v_debited ELSE o.amount END)::text /* UNSAFE */',
    }],
    probes: [DISPUTED_MONEY],
    expect: 'killed',
  },
  {
    id: 'U495',
    title: 'A fee that nobody knows reads as no fee',
    property: 'A fee that is not resolved has no amount',
    foundation: ANSWERED_APART,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'r.fee_consumed::text',
      replace: 'coalesce(r.fee_consumed, 0)::text /* UNSAFE: not known is nothing */',
    }],
    probes: [WHOLE_LIFE],
    expect: 'killed',
  },
  {
    id: 'U496',
    title: 'An executed payment reads as final',
    property: 'The kernel holds no rules of a payment method, so it claims no finality',
    foundation: MATCH_CLEARS,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'CASE WHEN v_sent OR v_moved',
      replace: 'CASE WHEN o.state = \'EXECUTED\' THEN \'FINAL\' /* UNSAFE */ WHEN v_sent OR v_moved',
    }],
    probes: [WHOLE_LIFE],
    expect: 'killed',
  },
  {
    id: 'U497',
    title: 'Evidence that could not be verified is shown as evidence',
    property: 'The age of the evidence is that of what was verified',
    foundation: ANSWERED_APART,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: ' AND e.authenticity = \'VERIFIED\'',
      replace: ' /* UNSAFE: verified or not */',
    }],
    probes: [NOBODY_DECIDED],
    expect: 'killed',
  },
  {
    id: 'U498',
    title: 'A conflict with a statement has no reference',
    property: 'A conflict names the incidents to ask about, those of the statements too',
    foundation: LATE_DEBIT,
    edits: [{
      kind: 'function', fn: PAYMENT_ACCOUNT,
      find: 'WHERE x.perimeter_id = p_account AND b.kind',
      replace: 'WHERE false /* UNSAFE */ AND b.kind',
    }],
    probes: [SHOWN_OTHERWISE],
    expect: 'killed',
  },
  {
    id: 'U499',
    title: 'A conflict with a receipt has no reference',
    property: 'A conflict names the incidents to ask about, those of the receipts too',
    foundation: LATE_DEBIT,
    edits: [{
      kind: 'function', fn: PAYMENT_INCIDENTS,
      find: 'WHERE p_receipt AND f.book_id = i.book_id',
      replace: 'WHERE false /* UNSAFE */ AND f.book_id = i.book_id',
    }],
    probes: [RESTORED_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U500',
    title: 'The answer names the execution at the provider',
    property: 'The merchant\'s answer holds nothing of the provider\'s own records',
    foundation: PROVIDER_INTERNALS,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: '\'order_id\', o.order_id, \'as_of\'',
      replace: '\'order_id\', o.order_id, \'provider_execution_id\', i.provider_execution_id /* UNSAFE */, \'as_of\'',
    }],
    probes: [WHO_ASKS],
    expect: 'killed',
  },
  {
    id: 'U501',
    title: 'The answer is put together from several moments',
    property: 'A result that comes while the answer is read is in all of it or in none',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: '\n STABLE\n',
      replace: '\n VOLATILE /* UNSAFE: each question sees another moment */\n',
    }],
    probes: [ONE_MOMENT],
    expect: 'killed',
  },
  {
    id: 'U502',
    title: 'The question waits for whoever holds the payment',
    property: 'Asking for a payment waits for no recognition and holds none up',
    edits: [{
      kind: 'function', fn: PAYMENT_STATUS,
      find: '  RETURN vr.payment_answer(',
      replace: '  PERFORM 1 FROM vr.payment_order o WHERE o.order_id = p_order_id FOR SHARE; -- UNSAFE: it holds the '
             + 'payment\n  RETURN vr.payment_answer(',
    }],
    probes: [ONE_MOMENT],
    expect: 'killed',
  },
  {
    id: 'U503',
    title: 'The question looks for the payment in every tenant',
    property: 'A merchant hears only of its own payments and receipts',
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'WHERE order_id = p_order AND tenant_id = p_tenant',
      replace: 'WHERE order_id = p_order /* UNSAFE: of every tenant */',
    }, {
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'WHERE x.tenant_id = p_tenant AND x.order_id = p_order',
      replace: 'WHERE x.order_id = p_order /* UNSAFE: of every tenant */',
    }],
    probes: [WHO_ASKS, RESTORED_ANSWER],
    expect: 'held',
    heldBy: 'row-level security on vr.payment_order and vr.recovery_receipt, forced on the kernel\'s owner, still shows a '
          + 'login only its own tenant\'s rows',
  },
  {
    id: 'U504',
    title: 'Evidence on another account is not heard',
    property: 'Whoever says on any account of the merchant that the payment took money takes the permission',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_ACCOUNTS,
      find: 'WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id',
      replace: 'WHERE false /* UNSAFE: only its own account */ AND o.provider_execution_id',
    }],
    probes: [ELSEWHERE],
    expect: 'killed',
  },
  {
    id: 'U505',
    title: 'A statement of another account is not read',
    property: 'A line on any account of the merchant that names the payment is about the payment',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: PAYMENT_ACCOUNTS,
      find: `WHERE l.tenant_id = i.tenant_id AND l.event_type IN ('EXECUTED'`,
      replace: `WHERE false /* UNSAFE: only its own account */ AND l.event_type IN ('EXECUTED'`,
    }],
    probes: [ELSEWHERE],
    expect: 'killed',
  },
  {
    id: 'U506',
    title: 'What another account took for the payment is nobody\'s money',
    property: 'A debit that verified evidence gives to the payment is a conflict, also if the books of its account '
            + 'record it for nobody',
    foundation: SURFACED,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVEMENTS,
      find: 'WHERE m.instruction_id IS NULL AND m.classification = \'EXCEPTION\'',
      replace: 'WHERE false /* UNSAFE: it has no order */ AND m.classification = \'EXCEPTION\'',
    }],
    probes: [ELSEWHERE],
    expect: 'killed',
  },
  {
    id: 'U507',
    title: 'What another account took and gave back is forgotten at once',
    property: 'After an exception on any account the payment is paid again only when the statements show all that happened',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: ' OR NOT v_excepted)',
      replace: ' OR NOT o.has_financial_exception /* UNSAFE: only what its own account recorded */)',
    }],
    probes: [ELSEWHERE],
    expect: 'killed',
  },
  {
    id: 'U508',
    title: 'A conflict on another account has no reference',
    property: 'A conflict names the incidents to ask about, those of the other accounts too',
    foundation: LATE_DEBIT,
    edits: [{
      kind: 'function', fn: PAYMENT_ACCOUNT,
      find: 'WHERE f.tenant_id = i.tenant_id AND f.observation_id',
      replace: 'WHERE false /* UNSAFE */ AND f.observation_id',
    }],
    probes: [ELSEWHERE],
    expect: 'killed',
  },
  {
    id: 'U509',
    title: 'Evidence that nobody verified gives the payment a debit of nobody',
    property: 'Only verified evidence says whose debit it was: the amounts are what was observed',
    foundation: ANSWERED_APART,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVEMENTS,
      find: ' AND o.authenticity = \'VERIFIED\'',
      replace: ' /* UNSAFE: verified or not */',
    }],
    probes: [FOR_NOBODY],
    expect: 'killed',
  },
  {
    id: 'U510',
    title: 'The return of a debit of nobody is enough',
    property: 'The return of a debit is shown by a complete statement before the payment is paid again',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVEMENTS,
      find: ' UNION SELECT b.movement_ref FROM returned b',
      replace: ' /* UNSAFE: whether it came back or not */',
    }],
    probes: [FOR_NOBODY],
    expect: 'killed',
  },
  {
    id: 'U511',
    title: 'A line that does not say its payment is about nobody',
    property: 'A debit that evidence gives to the payment is its own when a statement shows it, whether the line '
            + 'names the payment or not',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'AND l.movement_ref = ANY (ARRAY(SELECT h.debit FROM heard h))',
      replace: 'AND false /* UNSAFE: the line names nobody */',
    }],
    probes: [UNNAMED_LINES],
    expect: 'killed',
  },
  {
    id: 'U512',
    title: 'A debit that nobody can explain keeps no payment from being paid again',
    property: 'A debit of its amount without a name can be of any payment that has no money out: it is explained first',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'WHERE p_unpaid AND',
      replace: 'WHERE false /* UNSAFE: the line names nobody */ AND',
    }],
    probes: [UNNAMED_LINES],
    expect: 'killed',
  },
  {
    id: 'U513',
    title: 'A debit that nobody can explain is looked for only until the day of the result',
    property: 'A debit that was booked after midnight is on the next statement: that one is read too',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'coalesce((SELECT c.period_from FROM vr.statement c\n'
          + '                      WHERE c.perimeter_id = p_account AND c.period_from <= p_last_from\n'
          + '                        AND c.period_from > greatest(i.terminal_at, vr.payment_restored_at(i))\n'
          + "                      ORDER BY c.period_from LIMIT 1), 'infinity')",
      replace: 'i.terminal_at /* UNSAFE: the next one is another day */',
    }],
    probes: [UNNAMED_LINES],
    expect: 'killed',
  },
  {
    id: 'U514',
    title: 'A payout that came back cannot have been debited twice',
    property: 'A debit without a name can also be the second one of a payout that came back',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_ACCOUNT,
      find: 'm.debited = m.returned, s.last_from',
      replace: 'm.debited = 0 /* UNSAFE: it has its debit */, s.last_from',
    }],
    probes: [UNNAMED_LINES],
    expect: 'killed',
  },
  {
    id: 'U515',
    title: 'What is said on the accounts of every merchant is heard',
    property: 'A merchant hears nothing that was said on another merchant\'s account',
    edits: [{
      kind: 'function', fn: PAYMENT_ACCOUNTS,
      find: 'WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id',
      replace: 'WHERE /* UNSAFE: of every tenant */ o.provider_execution_id',
    }, {
      kind: 'function', fn: PAYMENT_ACCOUNTS,
      find: `WHERE l.tenant_id = i.tenant_id AND l.event_type IN ('EXECUTED'`,
      replace: `WHERE /* UNSAFE: of every tenant */ l.event_type IN ('EXECUTED'`,
    }, {
      kind: 'function', fn: PAYMENT_ACCOUNTS,
      find: `WHERE l.tenant_id = i.tenant_id AND l.event_type IN ('SET_ASIDE'`,
      replace: `WHERE /* UNSAFE: of every tenant */ l.event_type IN ('SET_ASIDE'`,
    }, {
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'WHERE o.tenant_id = i.tenant_id AND o.provider_execution_id',
      replace: 'WHERE /* UNSAFE: of every tenant */ o.provider_execution_id',
    }],
    probes: [WHO_ASKS],
    expect: 'held',
    heldBy: 'row-level security on vr.observation and vr.statement_line, forced on the kernel\'s owner, still shows a login only '
          + 'what was said on its own tenant\'s accounts',
  },
  {
    id: 'U516',
    title: 'The clock of the processor is the clock of the kernel',
    property: 'A debit right after midnight can be on the statement of the day before: that one is read too',
    foundation: OTHER_CLOCKS,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: ' - interval \'1 hour\'',
      replace: ' /* UNSAFE: not before the dispatch */',
    }],
    probes: [OTHER_CLOCK],
    expect: 'killed',
  },
  {
    id: 'U517',
    title: 'Another amount of a debit that the books have is no news',
    property: 'Evidence that says more of a payment\'s own debit than the books ever had takes the permission until the statements '
            + 'show it',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'AND NOT vr.movement_recorded_as(p_account, e.movement_ref, e.assertion, e.amount)',
      replace: 'AND false /* UNSAFE: the books have it */',
    }],
    probes: [OTHERWISE_HEARD],
    expect: 'killed',
  },
  {
    id: 'U518',
    title: 'The books are right about whose debit it was',
    property: 'A debit that verified evidence gives to one payment and the books to another one is a conflict until a statement '
            + 'names the payment',
    foundation: LATE_DEBIT,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'OR r.movement_ref <> ALL (ARRAY(SELECT h.debit FROM heard h WHERE h.verified))',
      replace: 'OR true /* UNSAFE: the books have it for another one */',
    }],
    probes: [OTHERWISE_HEARD],
    expect: 'killed',
  },
  {
    id: 'U519',
    title: 'A dispatch went out when its receipt was presented',
    property: 'Nobody knows when a dispatch went out that a restore took from its receipt: a debit without a name on any '
            + 'statement can be its own',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'r.outcome IN (\'RECONSTRUCTED\', \'MISSING_IDENTITY\')',
      replace: 'false /* UNSAFE: the books have a time */',
    }],
    probes: [FORGOTTEN],
    expect: 'killed',
  },
  {
    id: 'U520',
    title: 'Every receipt says that nobody knows when the payment went out',
    property: 'A dispatch that the backup holds has its time, and older statements show other debits',
    foundation: OTHER_CLOCKS,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'r.outcome IN (\'RECONSTRUCTED\', \'MISSING_IDENTITY\')',
      replace: 'true /* UNSAFE: whatever the backup holds */',
    }],
    probes: [FORGOTTEN],
    expect: 'killed',
  },
  {
    id: 'U521',
    title: 'A debit that holds the fee too is of another payment',
    property: 'A debit without a name can hold the payment and its fee in one line',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'l.amount BETWEEN i.amount AND i.amount + i.fee_cap',
      replace: 'l.amount = i.amount /* UNSAFE: the amount alone */',
    }],
    probes: [WITH_FEE],
    expect: 'killed',
  },
  {
    id: 'U522',
    title: 'Any larger debit without a name can be the payment\'s',
    property: 'A debit above the amount and the whole fee cap keeps no payment from being paid again',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'l.amount BETWEEN i.amount AND i.amount + i.fee_cap',
      replace: 'l.amount >= i.amount /* UNSAFE: whatever the cap */',
    }],
    probes: [WITH_FEE],
    expect: 'killed',
  },
  {
    id: 'U523',
    title: 'A restored ledger knows all that was heard',
    property: 'What the lost primary heard after the backup is not in the restored books: a payment that was sent waits for a '
            + 'complete statement after the recovery',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: ' AND NOT v_forgotten',
      replace: ' /* UNSAFE: the books are all there is */',
    }],
    probes: [FORGOTTEN],
    expect: 'killed',
  },
  {
    id: 'U524',
    title: 'A statement that began before the recovery tells what the lost primary heard',
    property: 'A debit that was reported before the recovery and booked after the statement ended is on the next one',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'v_restored < v_last_from',
      replace: 'v_restored < v_until /* UNSAFE: it reaches past it */',
    }],
    probes: [FORGOTTEN],
    expect: 'killed',
  },
  {
    id: 'U525',
    title: 'After a restore a payment that was never sent waits too',
    property: 'The inventory of the receipts shows what was sent: a payment without one took no money',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: 'v_forgotten := v_sent AND',
      replace: 'v_forgotten := /* UNSAFE: sent or not */',
    }],
    probes: [FORGOTTEN],
    expect: 'killed',
  },
  {
    id: 'U526',
    title: 'A payment accepted after the recovery waits for its statements',
    property: 'The restored books heard everything about a payment of their own epoch',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: RESTORED_AT,
      find: 'r.recovery_epoch > i.authorization_epoch',
      replace: 'r.recovery_epoch > 0 /* UNSAFE: whatever its epoch */',
    }],
    probes: [FORGOTTEN],
    expect: 'killed',
  },
  {
    id: 'U527',
    title: 'The statements that had closed a payment before a restore still close it',
    property: 'A debit without a name on a statement of the lost time can be of any payment that had been sent: the lost '
            + 'primary may have heard whose it was',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'greatest(i.terminal_at, vr.payment_restored_at(i))',
      replace: 'i.terminal_at /* UNSAFE: whatever was lost */',
    }],
    probes: [LOST_TIME],
    expect: 'killed',
  },
  {
    id: 'U528',
    title: 'A payment is paid again on request',
    property: 'A payment is paid again only with the permission',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: REQUIRE_REISSUE,
      find: '  IF NOT vr.permits_another(p_tenant, p_named) OR vr.another_attempt_open(p_tenant, p_named) THEN',
      replace: '  IF false THEN -- UNSAFE: nobody asks whether it may be paid again',
    }],
    probes: [AFTER_THE_PROOF],
    expect: 'killed',
  },
  {
    id: 'U529',
    title: 'Only the payment that is named has to permit another one',
    property: 'A debit of any attempt means that the debt is paid, whichever one is named',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: REQUIRE_REISSUE,
      find: ' OR vr.another_attempt_open(p_tenant, p_named) THEN',
      replace: ' THEN -- UNSAFE: the other attempts are not asked',
    }],
    probes: [ONE_DEBT],
    expect: 'killed',
  },
  {
    id: 'U530',
    title: 'Only the other attempts have to permit another one',
    property: 'The payment that is named has the proof itself',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: REQUIRE_REISSUE,
      find: '  IF NOT vr.permits_another(p_tenant, p_named) OR vr.another_attempt_open(',
      replace: '  IF vr.another_attempt_open( -- UNSAFE: the one that is named is not asked\n'
             + '    ',
    }],
    probes: [AFTER_THE_PROOF],
    expect: 'killed',
  },
  {
    id: 'U531',
    title: 'A payout pays one of another account again',
    property: 'A reissue belongs to the book of the first payment, which holds what is known of it',
    edits: [{
      kind: 'function', fn: REQUIRE_REISSUE,
      find: 'o.book_id <> p_book.book_id OR ',
      replace: '/* UNSAFE: of any book */ ',
    }],
    probes: [ITS_KIND],
    expect: 'killed',
  },
  {
    id: 'U532',
    title: 'A refund pays any refund or payout again',
    property: 'A refund goes back for its own original payment, and what it pays again did too',
    foundation: NO_REFUND_REISSUE,
    edits: [{
      kind: 'function', fn: REQUIRE_REISSUE,
      find: ' OR o.refund_of_collection_id IS DISTINCT FROM p_collection THEN',
      replace: ' THEN -- UNSAFE: of any original payment',
    }],
    probes: [ITS_KIND],
    expect: 'killed',
  },
  {
    id: 'U533',
    title: 'The payment to pay again is looked for in every tenant',
    property: 'A merchant names only payments of its own',
    edits: [{
      kind: 'function', fn: REQUIRE_REISSUE,
      find: 'WHERE order_id = p_named AND tenant_id = p_tenant',
      replace: 'WHERE order_id = p_named /* UNSAFE: of every tenant */',
    }],
    probes: [ITS_KIND],
    expect: 'held',
    heldBy: 'row-level security on vr.payment_order, forced on the kernel\'s owner, still shows a login only its '
          + 'own tenant\'s rows',
  },
  {
    id: 'U534',
    title: 'The kernel keeps the payment that was named, not the first one',
    property: 'All attempts at a debt are found from each of them',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: REQUIRE_REISSUE,
      find: '  RETURN coalesce(o.reissue_of_order_id, o.order_id);',
      replace: '  RETURN o.order_id; -- UNSAFE: the attempts become a chain',
    }],
    probes: [ONE_DEBT],
    expect: 'killed',
  },
  {
    id: 'U535',
    title: 'The ledger does not keep what a payment pays again',
    property: 'All attempts at a debt are found from each of them',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: RECORD_ORDER,
      find: 'p_collection.collection_id, p_hash, p_reissue_of);',
      replace: 'p_collection.collection_id, p_hash, NULL); -- UNSAFE: nobody knows the first one',
    }],
    probes: [AFTER_THE_PROOF],
    expect: 'killed',
  },
  {
    id: 'U536',
    title: 'Two reissues of one book do not wait for each other',
    property: 'One attempt at a debt is open at a time',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: 'SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id FOR UPDATE;',
      replace: 'SELECT * INTO v_book FROM vr.book WHERE book_id = p_book_id AND tenant_id = c.tenant_id; -- '
             + 'UNSAFE: they ask about the debt side by side',
    }],
    probes: [ONE_AT_A_TIME],
    expect: 'killed',
  },
  {
    id: 'U537',
    title: 'A payout\'s key does not cover what it pays again',
    property: 'The same key with another payment to pay again is another request',
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: 'jsonb_build_object(\'reissue_of_order_id\', p_reissue_of_order_id)',
      replace: 'jsonb_build_object(\'reissue_of_order_id\', NULL) /* UNSAFE */',
    }],
    probes: [SAME_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U538',
    title: 'A refund\'s key does not cover what it pays again',
    property: 'The same key with another payment to pay again is another request',
    edits: [{
      kind: 'function', fn: ACCEPT_REFUND,
      find: 'jsonb_build_object(\'reissue_of_order_id\', p_reissue_of_order_id)',
      replace: 'jsonb_build_object(\'reissue_of_order_id\', NULL) /* UNSAFE */',
    }],
    probes: [SAME_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U539',
    title: 'The event does not say that a payment pays another one again',
    property: 'Whoever hears of a reissue hears what it reissues',
    edits: [{
      kind: 'function', fn: CREATE_ORDER,
      find: 'jsonb_build_object(\'reissue_of_order_id\', p_reissue_of)',
      replace: '\'{}\'::jsonb /* UNSAFE */',
    }],
    probes: [AFTER_THE_PROOF],
    expect: 'killed',
  },
  {
    id: 'U540',
    title: 'The dispatch does not ask about the other attempts',
    property: 'A payment goes out only while nothing says that its debt was paid',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: COMMIT_DISPATCH,
      find: '  IF vr.another_attempt_open(c.tenant_id, v_order.order_id) THEN',
      replace: '  IF false THEN -- UNSAFE: the acceptance asked once',
    }],
    probes: [OVERTAKEN],
    expect: 'killed',
  },
  {
    id: 'U541',
    title: 'The send does not ask about the other attempts',
    property: 'A gateway that stopped after the commit sends nothing for a debt that was paid since',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '  IF vr.another_attempt_open(c.tenant_id, v_ins.order_id) THEN',
      replace: '  IF false THEN -- UNSAFE: the dispatch asked once',
    }],
    probes: [OVERTAKEN],
    expect: 'killed',
  },
  {
    id: 'U542',
    title: 'An answer that is given again does not ask about the other attempts',
    property: 'A sender that still has the request in hand sends nothing for a debt that was paid since',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '  IF vr.another_attempt_open(c.tenant_id, v_ins.order_id) THEN',
      replace: '  IF NOT v_replayed AND vr.another_attempt_open(c.tenant_id, v_ins.order_id) THEN -- UNSAFE: as if it '
             + 'had left',
    }],
    probes: [IN_HAND],
    expect: 'killed',
  },
  {
    id: 'U543',
    title: 'Nobody looks at a payout that may be a reissue',
    property: 'A payout that looks like one in doubt waits for a person',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: '  v_reissue := vr.perhaps_paid_already(c.tenant_id, v_book.asset_id, v_amount, v_ben);',
      replace: '  v_reissue := false; -- UNSAFE: only the merchant\'s own word counts',
    }],
    probes: [LOOKS_ALIKE],
    expect: 'killed',
  },
  {
    id: 'U544',
    title: 'A payment that names another one hides the one in doubt',
    property: 'Naming an old failed payment does not answer for an equal one on its way',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: ACCEPT_PAYOUT,
      find: '  v_reissue := vr.perhaps_paid_already(',
      replace: '  v_reissue := p_reissue_of_order_id IS NULL AND vr.perhaps_paid_already( -- UNSAFE: its word is '
             + 'taken\n'
             + '    ',
    }],
    probes: [NOT_HIDDEN],
    expect: 'killed',
  },
  {
    id: 'U545',
    title: 'An unknown refund goes out again as a payout',
    property: 'A payout that equals a refund without a result waits for a person',
    foundation: NO_REFUND_REISSUE,
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'AND o.direction = \'REFUND\'',
      replace: 'AND false /* UNSAFE: refunds are not looked at */',
    }],
    probes: [UNKNOWN_REFUND],
    expect: 'killed',
  },
  {
    id: 'U546',
    title: 'Only a refund with an unclear answer is unknown',
    property: 'A refund has no result until evidence decides it, whatever the provider answered',
    foundation: NO_REFUND_REISSUE,
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'o.state IN (\'DISPATCH_COMMITTED\', \'PROCESSING\', \'UNKNOWN\')',
      replace: 'o.state = \'UNKNOWN\' /* UNSAFE: the provider took it, so it is well */',
    }],
    probes: [UNKNOWN_REFUND],
    expect: 'killed',
  },
  {
    id: 'U547',
    title: 'An equal payout that ended is taken at its word',
    property: 'A debit that is heard after the proof counts like a payment on its way',
    foundation: LATE_DEBIT,
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'FROM alike a WHERE NOT vr.permits_another(p_tenant, a.order_id)',
      replace: 'FROM alike a JOIN vr.payment_order o USING (order_id) WHERE o.state NOT IN (\'CANCELLED\', '
             + '\'NOT_EXECUTED\') /* UNSAFE */',
    }],
    probes: [LATE_WORD],
    expect: 'killed',
  },
  {
    id: 'U548',
    title: 'Another version of a destination is another beneficiary',
    property: 'A destination is its method and its number, however often it was registered',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'AND b.method = p_beneficiary.method',
      replace: 'AND o.beneficiary_version_id = p_beneficiary.beneficiary_version_id /* UNSAFE */',
    }],
    probes: [LOOKS_ALIKE],
    expect: 'killed',
  },
  {
    id: 'U549',
    title: 'An equal payout to anybody waits for a person',
    property: 'Only a payment to the same destination can be the same debt',
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'AND i.beneficiary_digest = p_beneficiary.destination_digest',
      replace: '/* UNSAFE: to anybody */',
    }],
    probes: [LOOKS_ALIKE],
    expect: 'killed',
  },
  {
    id: 'U550',
    title: 'The same number at another operator is the same destination',
    property: 'Only a payment to the same destination can be the same debt',
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'AND b.method = p_beneficiary.method',
      replace: '/* UNSAFE: by any method */',
    }],
    probes: [LOOKS_ALIKE],
    expect: 'killed',
  },
  {
    id: 'U551',
    title: 'A payout of any amount waits for a person',
    property: 'Only an equal payment looks like the same debt',
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'AND o.amount = p_amount AND o.direction = \'PAYOUT\'',
      replace: '/* UNSAFE: of any amount */ AND o.direction = \'PAYOUT\'',
    }],
    probes: [LOOKS_ALIKE],
    expect: 'killed',
  },
  {
    id: 'U552',
    title: 'An equal amount of another currency is the same debt',
    property: 'Only an equal payment looks like the same debt',
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'AND o.asset_id = p_asset AND o.amount = p_amount AND o.direction = \'REFUND\'',
      replace: '/* UNSAFE: of any currency */ AND o.amount = p_amount AND o.direction = \'REFUND\'',
    }],
    probes: [UNKNOWN_REFUND],
    expect: 'killed',
  },
  {
    id: 'U553',
    title: 'A payout that was not sent may have been paid',
    property: 'Nobody can have been paid by a payment that waits',
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'AND i.state NOT IN (\'PREPARED\', \'EXECUTED\')',
      replace: 'AND i.state <> \'EXECUTED\' /* UNSAFE */',
    }],
    probes: [LOOKS_ALIKE],
    expect: 'killed',
  },
  {
    id: 'U554',
    title: 'A payout that was paid is one in doubt',
    property: 'An equal payment that was executed is a debt of its own',
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'AND i.state NOT IN (\'PREPARED\', \'EXECUTED\')',
      replace: 'AND i.state <> \'PREPARED\' /* UNSAFE */',
    }],
    probes: [LOOKS_ALIKE],
    expect: 'killed',
  },
  {
    id: 'U555',
    title: 'A payment that a restore lost is not looked at',
    property: 'A receipt says that an equal payment went out, although the ledger lacks it',
    foundation: OLD_ORDERS,
    edits: [{
      kind: 'function', fn: PAID_ALREADY,
      find: 'AND r.outcome = \'MISSING_IDENTITY\'',
      replace: 'AND false /* UNSAFE: the ledger knows best */',
    }],
    probes: [LOST_REISSUE],
    expect: 'killed',
  },
  {
    id: 'U556',
    title: 'An equal refund goes out while the first one may have been paid',
    property: 'An unknown refund is not sent again',
    foundation: NO_REFUND_REISSUE,
    edits: [{
      kind: 'function', fn: ACCEPT_REFUND,
      find: '  IF vr.refund_perhaps_paid_already(',
      replace: '  IF false AND vr.refund_perhaps_paid_already( -- UNSAFE: the remainder of the original payment is '
             + 'enough\n'
             + '    ',
    }],
    probes: [UNKNOWN_REFUND],
    expect: 'killed',
  },
  {
    id: 'U557',
    title: 'A refund of another payment holds this one up',
    property: 'Only a refund of the same original payment can be the same debt',
    edits: [{
      kind: 'function', fn: REFUND_PAID_ALREADY,
      find: ' AND o.refund_of_collection_id = p_collection)',
      replace: ' /* UNSAFE: of any original payment */)',
    }],
    probes: [UNKNOWN_REFUND],
    expect: 'killed',
  },
  {
    id: 'U558',
    title: 'A refund of another amount holds this one up',
    property: 'A payment is refunded in parts, and only an equal part looks like the same debt',
    edits: [{
      kind: 'function', fn: REFUND_PAID_ALREADY,
      find: 'AND o.amount = p_amount AND',
      replace: '/* UNSAFE: of any amount */ AND',
    }],
    probes: [UNKNOWN_REFUND],
    expect: 'killed',
  },
  {
    id: 'U559',
    title: 'The answer about a payment forgets the other attempts',
    property: 'A payment whose debt is open elsewhere may not be paid again',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_ANSWER,
      find: '  v_open := vr.another_attempt_open(p_tenant, p_order);',
      replace: '  v_open := false; -- UNSAFE: each payment for itself',
    }],
    probes: [AFTER_THE_PROOF],
    expect: 'killed',
  },
  {
    id: 'U560',
    title: 'An overtaken payment still says that it waits to be sent',
    property: 'A payment that will never go out is to be cancelled, and says so',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: PAYMENT_ANSWER,
      find: '    WHEN o.state = \'RESERVED\' AND (v_open OR v_stays) THEN \'CANCEL\'\n',
      replace: '    WHEN o.state = \'RESERVED\' AND v_stays THEN \'CANCEL\' -- UNSAFE: the dispatch will tell\n',
    }],
    probes: [OVERTAKEN],
    expect: 'killed',
  },
  {
    id: 'U561',
    title: 'A debt in doubt says that nothing is left to do',
    property: 'The debt may be paid, whichever attempt is asked about, and somebody looks into it',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: PAYMENT_ANSWER,
      find: '    WHEN v_action = \'NEW_PAYMENT\' AND (v_lost OR EXISTS (',
      replace: '    WHEN false AND (v_lost OR EXISTS ( -- UNSAFE: nobody is told',
    }],
    probes: [OVERTAKEN],
    expect: 'killed',
  },
  {
    id: 'U562',
    title: 'The first attempt is not one of the attempts',
    property: 'All attempts at a debt are found from each of them',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: PAYMENT_ATTEMPTS,
      find: 'WHERE f.tenant_id = p_tenant AND ',
      replace: 'WHERE false /* UNSAFE: only those that say so */ AND ',
    }],
    probes: [AFTER_THE_PROOF],
    expect: 'killed',
  },
  {
    id: 'U563',
    title: 'The answer about a payment forgets one that a restore lost',
    property: 'The payment that a receipt proves may be a reissue of any payment of its book',
    foundation: OLD_ORDERS,
    edits: [{
      kind: 'function', fn: PAYMENT_ANSWER,
      find: '  v_lost := vr.payment_lost(p_tenant, o.book_id);',
      replace: '  v_lost := false; -- UNSAFE: the restored ledger looks complete',
    }],
    probes: [LOST_REISSUE],
    expect: 'killed',
  },
  {
    id: 'U564',
    title: 'A lost payment holds up every account of the merchant',
    property: 'A reissue is always of the same book, so the others know all their attempts',
    edits: [{
      kind: 'function', fn: PAYMENT_LOST,
      find: 'AND r.book_id = p_book AND',
      replace: '/* UNSAFE: of any book */ AND',
    }],
    probes: [LOST_REISSUE],
    expect: 'killed',
  },
  {
    id: 'U565',
    title: 'A payment that was reconstructed is still lost',
    property: 'Once the lost payment is back, the ledger knows what it paid again',
    edits: [{
      kind: 'function', fn: PAYMENT_LOST,
      find: '\n'
          + '                    AND vr.receipt_order_held(r) IS NULL)',
      replace: ' /* UNSAFE: for ever */)',
    }],
    probes: [LOST_REISSUE],
    expect: 'killed',
  },
  {
    id: 'U566',
    title: 'The instruction does not say what it pays again',
    property: 'The receipt of a dispatch proves the first attempt',
    foundation: OLD_ORDERS,
    edits: [{
      kind: 'function', fn: INSTRUCTION_PAYLOAD,
      find: 'jsonb_build_object(\'reissue_of_order_id\', p_reissue_of, ',
      replace: 'jsonb_build_object(/* UNSAFE */ ',
    }],
    probes: [IN_HAND],
    expect: 'killed',
  },
  {
    id: 'U567',
    title: 'The checker of a reconstruction does not approve what it pays again',
    property: 'The second person approves every fact of the payment, the first attempt too',
    foundation: MISSING_FACTS,
    edits: [{
      kind: 'function', fn: RECONSTRUCTION_DIGEST,
      find: 'jsonb_build_object(\'reissue_of_order_id\', p.order_reissue_of_order_id)',
      replace: '\'{}\'::jsonb /* UNSAFE */',
    }],
    probes: [LOST_REISSUE],
    expect: 'killed',
  },
  {
    id: 'U568',
    title: 'A lost reissue waits for a first attempt that nothing can bring back',
    property: 'A first attempt that was never sent has no receipt, and what followed it comes back all the same',
    foundation: MISSING_FACTS,
    edits: [{
      kind: 'function', fn: APPROVE_RECONSTRUCTION,
      find: '  BEGIN\n'
          + '    -- The hold ends where it began: the order has left already.',
      replace: '  -- UNSAFE: only after the first attempt\n'
             + '  IF p.order_reissue_of_order_id IS NOT NULL\n'
             + '     AND NOT EXISTS (SELECT 1 FROM vr.payment_order o WHERE o.order_id = '
             + 'p.order_reissue_of_order_id) THEN\n'
             + '    RAISE EXCEPTION USING ERRCODE = \'VR412\', MESSAGE = \'reconstruct the first attempt first\';\n'
             + '  END IF;\n'
             + '  BEGIN\n'
             + '    -- The hold ends where it began: the order has left already.',
    }],
    probes: [FIRST_LOST],
    expect: 'killed',
  },
  {
    id: 'U569',
    title: 'A payment goes out though nothing is recorded of the processor',
    property: 'Nothing goes out without an integration in force',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'function', fn: GATE,
      find: '    IF v_int.integration IS NULL THEN',
      replace: '    IF false THEN -- UNSAFE: no record is no objection',
    }],
    probes: [NO_RECORD],
    expect: 'killed',
  },
  {
    id: 'U570',
    title: 'A payment goes out though its fee may have no bound',
    property: 'The hold covers the fee, so a fee is known to stay within its cap',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'function', fn: GATE,
      find: 'ARRAY[\'FEE_IS_BOUNDED\', \'REFERENCE_IS_UNIQUE\']',
      replace: 'ARRAY[\'REFERENCE_IS_UNIQUE\'] /* UNSAFE */',
    }],
    probes: [ALL_OUTGOING],
    expect: 'killed',
  },
  {
    id: 'U571',
    title: 'A payment goes out though its debit may carry the reference of another',
    property: 'A debit is recognised by a reference of its own',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'function', fn: GATE,
      find: 'ARRAY[\'FEE_IS_BOUNDED\', \'REFERENCE_IS_UNIQUE\']',
      replace: 'ARRAY[\'FEE_IS_BOUNDED\'] /* UNSAFE */',
    }],
    probes: [ALL_OUTGOING],
    expect: 'killed',
  },
  {
    id: 'U572',
    title: 'A guarantee under conditions opens the way out',
    property: 'Only YES permits: the adapter meets the condition, or the answer is not YES',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'function', fn: GATE,
      find: '     WHERE v_int.guarantees->>g IS DISTINCT FROM \'YES\';',
      replace: '     WHERE v_int.guarantees->>g NOT IN (\'YES\', \'YES_WITH_CONDITIONS\'); -- UNSAFE',
    }],
    probes: [ALL_OUTGOING],
    expect: 'killed',
  },
  {
    id: 'U573',
    title: 'What nobody answered counts as a yes',
    property: 'A guarantee that is not named is UNKNOWN',
    foundation: SILENCE,
    edits: [{
      kind: 'function', fn: GUARANTEE_ANSWERS,
      find: 'coalesce(p_answers->g, \'"UNKNOWN"\')',
      replace: 'coalesce(p_answers->g, (CASE g WHEN \'SAME_REQUEST_ONCE\' THEN \'"UNKNOWN"\' ELSE \'"YES"\' '
             + 'END)::jsonb /* UNSAFE */)',
    }],
    probes: [ALL_OUTGOING],
    expect: 'killed',
  },
  {
    id: 'U574',
    title: 'A guarantee under conditions permits a second send',
    property: 'Only YES permits: the adapter meets the condition, or the answer is not YES',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'function', fn: GUARANTEED,
      find: '= \'YES\', false)',
      replace: 'IN (\'YES\', \'YES_WITH_CONDITIONS\') /* UNSAFE */, false)',
    }],
    probes: [ONE_SENDER],
    expect: 'killed',
  },
  {
    id: 'U575',
    title: 'Any rejection releases the hold',
    property: 'The hold ends with a rejection that is final, or not at all',
    foundation: GENERIC_REJECTION,
    edits: [{
      kind: 'function', fn: RECOGNIZE_NO_EXECUTION,
      find: '  IF NOT vr.guaranteed(v_ins, \'REJECTION_IS_FINAL\') THEN',
      replace: '  IF false THEN -- UNSAFE: any rejection will do',
    }],
    probes: [FINAL_REJECTION],
    expect: 'killed',
  },
  {
    id: 'U576',
    title: 'Any callback executes the payment',
    property: 'A payment is executed by a report that is final, or by the statement',
    foundation: ANY_REPORT,
    edits: [{
      kind: 'function', fn: RECOGNIZE_EXECUTION,
      find: '      IF o.source <> \'STATEMENT\' AND NOT vr.guaranteed(v_ins, \'EXECUTION_IS_FINAL\') THEN',
      replace: '      IF false THEN -- UNSAFE: every report is the last word',
    }],
    probes: [FINAL_EXECUTION],
    expect: 'killed',
  },
  {
    id: 'U577',
    title: 'A report that contradicts the books waits until it is final',
    property: 'A debit that the books do not expect stops them at once',
    foundation: LATER_SUCCESS,
    edits: [{
      kind: 'function', fn: RECOGNIZE_EXECUTION,
      find: 'AND v_res.principal_state = \'IN_FLIGHT\' THEN\n'
          + '    IF o.amount = v_ins.amount THEN',
      replace: 'AND v_res.principal_state = \'IN_FLIGHT\' THEN\n'
             + '    IF o.source <> \'STATEMENT\' AND NOT vr.guaranteed(v_ins, \'EXECUTION_IS_FINAL\') THEN -- '
             + 'UNSAFE: before it is compared\n'
             + '      RAISE EXCEPTION USING ERRCODE = \'VR412\', MESSAGE = \'not known to be final\';\n'
             + '    END IF;\n'
             + '    IF o.amount = v_ins.amount THEN',
    }],
    probes: [FINAL_EXECUTION],
    expect: 'killed',
  },
  {
    id: 'U578',
    title: 'A movement is recorded though another one may have its reference',
    property: 'A movement is new because nothing recorded has its reference',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'function', fn: UNIQUE_REFERENCE,
      find: '  IF (vr.integration_known(NEW.perimeter_id, NULL)).guarantees->>\'REFERENCE_IS_UNIQUE\' IS '
          + 'DISTINCT FROM \'YES\' THEN',
      replace: '  IF false THEN -- UNSAFE: a reference is a reference',
    }],
    probes: [OWN_REFERENCE],
    expect: 'killed',
  },
  {
    id: 'U579',
    title: 'Only the commands that recognise evidence ask for a reference of its own',
    property: 'A return that two people approve is a movement like every other',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'function', fn: UNIQUE_REFERENCE,
      find: '  IF (vr.integration_known(NEW.perimeter_id, NULL)).guarantees->>\'REFERENCE_IS_UNIQUE\' IS '
          + 'DISTINCT FROM \'YES\' THEN',
      replace: '  IF NEW.classification !~ \'_REVERSAL$\' /* UNSAFE: whoever approves has looked */\n'
             + '     AND (vr.integration_known(NEW.perimeter_id, NULL)).guarantees->>\'REFERENCE_IS_UNIQUE\' IS '
             + 'DISTINCT FROM \'YES\' THEN',
    }],
    probes: [OWN_REFERENCE],
    expect: 'killed',
  },
  {
    id: 'U580',
    title: 'A statement counts as complete though a missing line would not be noticed',
    property: 'What a statement does not show, it shows only if it is complete',
    foundation: CHECKSUM,
    edits: [{
      kind: 'function', fn: STATEMENTS_COMPLETE,
      find: "     AND (vr.integration_known(p_perimeter, NULL)).guarantees->>'STATEMENT_IS_COMPLETE' = 'YES'",
      replace: '     -- UNSAFE: whatever is known of the processor',
    }],
    probes: [LINE_MISSED],
    expect: 'killed',
  },
  {
    id: 'U581',
    title: 'A payment is dispatched through another integration than its own',
    property: 'A payment goes out only through the integration that it was written for',
    foundation: ITS_TUPLE,
    edits: [{
      kind: 'function', fn: COMMIT_DISPATCH,
      find: '  PERFORM vr.require_own_integration(v_ins);',
      replace: '  -- UNSAFE: whatever is in force',
    }],
    probes: [NO_OTHER],
    expect: 'killed',
  },
  {
    id: 'U582',
    title: 'A committed payment is sent through another integration than its own',
    property: 'A payment goes out only through the integration that it was written for',
    foundation: ITS_TUPLE,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '  PERFORM vr.require_own_integration(v_ins);',
      replace: '  -- UNSAFE: the dispatch asked',
    }],
    probes: [NO_OTHER],
    expect: 'killed',
  },
  {
    id: 'U583',
    title: 'A payment does not say which integration it was written for',
    property: 'Every payment names its integration',
    foundation: ITS_TUPLE,
    edits: [{
      kind: 'function', fn: CREATE_ORDER,
      find: '(vr.integration_in_force(p_book.perimeter_id)).integration',
      replace: 'NULL /* UNSAFE */',
    }],
    probes: [NO_OTHER],
    expect: 'killed',
  },
  {
    id: 'U584',
    title: 'A payment that was sent follows the answers of whatever is in force',
    property: 'What was sent is decided by what is known of its own integration',
    foundation: ITS_TUPLE,
    edits: [{
      kind: 'function', fn: GUARANTEED,
      find: 'vr.integration_known(i.perimeter_id, i.integration)',
      replace: 'vr.integration_known(i.perimeter_id, NULL) /* UNSAFE */',
    }],
    probes: [OWN_ANSWERS],
    expect: 'killed',
  },
  {
    id: 'U585',
    title: 'A payment follows what was known when it was written',
    property: 'What is learned of a processor counts for every payment that is still open',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'function', fn: GUARANTEED,
      find: 'coalesce((vr.integration_known(i.perimeter_id, i.integration)).guarantees->>p_guarantee = '
          + '\'YES\', false)',
      replace: 'coalesce((SELECT v.guarantees->>p_guarantee = \'YES\' FROM vr.integration_version v\n'
             + '           WHERE v.integration_version_id = i.integration_version_id), false) /* UNSAFE: once '
             + 'known, always known */',
    }],
    probes: [FINAL_REJECTION],
    expect: 'killed',
  },
  {
    id: 'U586',
    title: 'A payment whose integration was replaced still says that it waits to be sent',
    property: 'A payment that will never go out is to be cancelled, and says so',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: PAYMENT_ANSWER,
      find: '(i.integration <> (vr.integration_in_force(i.perimeter_id)).integration\n',
      replace: '(false -- UNSAFE: the dispatch will tell\n',
    }],
    probes: [NO_OTHER],
    expect: 'killed',
  },
  {
    id: 'U587',
    title: 'The same request is sent again though it may be paid twice',
    property: 'A second send needs a processor that takes the same request once',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '    IF NOT vr.guaranteed(v_ins, \'SAME_REQUEST_ONCE\') THEN',
      replace: '    IF false THEN -- UNSAFE: it is the same request',
    }],
    probes: [ONE_SENDER],
    expect: 'killed',
  },
  {
    id: 'U588',
    title: 'A request is sent again after the processor may have forgotten the first one',
    property: 'The same request is taken once only for the time that is guaranteed',
    foundation: RESEND_WINDOW,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '    IF clock_timestamp() >= v_authorized + make_interval(secs => v_int.resend_seconds) THEN',
      replace: '    IF false THEN -- UNSAFE: once is for ever',
    }],
    probes: [SENT_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U589',
    title: 'The time for a second send begins again with every send',
    property: 'The processor counts from the first request that it got',
    foundation: RESEND_WINDOW,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '    IF clock_timestamp() >= v_authorized + make_interval(secs => v_int.resend_seconds) THEN',
      replace: '    IF clock_timestamp() >= (SELECT max(e.authorized_at) FROM vr.send_exchange e WHERE '
             + 'e.instruction_id = p_instruction_id)\n'
             + '                            + make_interval(secs => v_int.resend_seconds) THEN -- UNSAFE: '
             + 'since the last one',
    }],
    probes: [SENT_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U590',
    title: 'The first sender gets the request again after another one may have sent it',
    property: 'Nothing has left only while nobody else was given the request',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: ' AND NOT EXISTS (\n'
          + '    SELECT 1 FROM vr.send_exchange e WHERE e.instruction_id = p_instruction_id AND '
          + 'e.exchange_no > 1));',
      replace: '); -- UNSAFE: it was the first',
    }],
    probes: [FIRST_IN_HAND],
    expect: 'killed',
  },
  {
    id: 'U591',
    title: 'A sender that gives no name gets the request again',
    property: 'Whoever does not name its send cannot say that it has not sent',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: 'AND e.send_key = p_send_key;',
      replace: 'AND e.send_key IS NOT DISTINCT FROM p_send_key; -- UNSAFE: no name is a name',
    }],
    probes: [ONE_SENDER],
    expect: 'killed',
  },
  {
    id: 'U592',
    title: 'An answer that is given again passes no stop',
    property: 'A pause holds for a sender that still has the request in hand',
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '  PERFORM vr.require_execution_open(v_tenant, v_book);',
      replace: '  IF NOT v_replayed THEN -- UNSAFE: it was allowed before\n'
             + '    PERFORM vr.require_execution_open(v_tenant, v_book);\n'
             + '  END IF;',
    }],
    probes: [STOPPED_IN_HAND],
    expect: 'killed',
  },
  {
    id: 'U593',
    title: 'A request that has arrived is sent again',
    property: 'What the processor has acknowledged is not sent again',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '  IF v_ins.state <> \'DISPATCH_COMMITTED\' AND (v_first OR v_ins.state <> \'UNKNOWN\') THEN',
      replace: '  IF v_ins.state <> \'DISPATCH_COMMITTED\' AND (v_first OR v_ins.state NOT IN (\'UNKNOWN\', '
             + '\'ACKNOWLEDGED\')) THEN -- UNSAFE',
    }],
    probes: [REPORTED_SEND],
    expect: 'killed',
  },
  {
    id: 'U594',
    title: 'A send that was reported is handed out as the first one again',
    property: 'A sender that reported its send has sent',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '  IF v_ins.state <> \'DISPATCH_COMMITTED\' AND (v_first OR v_ins.state <> \'UNKNOWN\') THEN',
      replace: '  IF v_ins.state NOT IN (\'DISPATCH_COMMITTED\', \'UNKNOWN\') THEN -- UNSAFE: the name is the same',
    }],
    probes: [REPORTED_SEND],
    expect: 'killed',
  },
  {
    id: 'U595',
    title: 'A send from before 0048 is forgotten',
    property: 'A payment that was authorised for a send may have left',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '  v_first := v_authorized IS NULL OR (',
      replace: '  v_first := NOT EXISTS (SELECT 1 FROM vr.send_exchange e WHERE e.instruction_id = '
             + 'p_instruction_id) /* UNSAFE */ OR (',
    }],
    probes: [SENT_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U596',
    title: 'A receipt that names another integration than the backup is taken',
    property: 'A receipt that contradicts the restored ledger freezes its book',
    foundation: FAIL_CLOSED,
    edits: [{
      kind: 'function', fn: RECONSTRUCT,
      find: '        OR (p_integration IS NOT NULL AND v_ins.integration IS DISTINCT FROM p_integration)\n',
      replace: '        -- UNSAFE: only the digest counts\n',
    }],
    probes: [RESTORED_RECEIPT],
    expect: 'killed',
  },
  {
    id: 'U597',
    title: 'A receipt is presented again with another integration',
    property: 'The same receipt reference always says the same',
    foundation: FAIL_CLOSED,
    edits: [{
      kind: 'function', fn: RECONSTRUCT,
      find: 'jsonb_build_object(\'integration\', p_integration)',
      replace: '\'{}\'::jsonb /* UNSAFE */',
    }],
    probes: [RESTORED_RECEIPT],
    expect: 'killed',
  },
  {
    id: 'U598',
    title: 'A payment comes back though nothing is known of its integration',
    property: 'A payment that names an integration is rebuilt after that is recorded again',
    foundation: MISSING_FACTS,
    edits: [{
      kind: 'function', fn: BIND_INTEGRATION,
      find: '  IF NEW.integration IS NOT NULL AND NEW.integration_version_id IS NULL THEN',
      replace: '  IF false THEN -- UNSAFE: nobody notices',
    }],
    probes: [RESTORED_RECEIPT],
    expect: 'killed',
  },
  {
    id: 'U599',
    title: 'Whoever resumes does not see what the restore knows of the processor',
    property: 'The person who approves a resume sees which integration it opens',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: BOOK_EXPOSURE,
      find: '    \'integration\', vr.integration_facts(vr.integration_known(b.perimeter_id, NULL)),',
      replace: '    -- UNSAFE: not shown',
    }],
    probes: [RESTORED_RECEIPT],
    expect: 'killed',
  },
  {
    id: 'U600',
    title: 'A retired integration still sends',
    property: 'Nothing goes out through an integration that was retired',
    foundation: ROUTE_REMOVED,
    edits: [{
      kind: 'function', fn: IN_FORCE,
      find: 'WHERE v.status = \'IN_FORCE\'',
      replace: 'WHERE true /* UNSAFE */',
    }],
    probes: [ONE_CURRENCY],
    expect: 'killed',
  },
  {
    id: 'U601',
    title: 'What is learned of an old integration takes the new one out of force',
    property: 'What is only recorded changes nothing about what is in force',
    foundation: ROUTE_REMOVED,
    edits: [{
      kind: 'function', fn: INTEGRATION_OF,
      find: ' AND x.status = \'IN_FORCE\'',
      replace: ' /* UNSAFE */',
    }],
    probes: [OWN_ANSWERS],
    expect: 'killed',
  },
  {
    id: 'U602',
    title: 'What is learned of the integration in force takes it out of force',
    property: 'The integration in force stays so until it is replaced or retired',
    edits: [{
      kind: 'function', fn: RECORD_INTEGRATION,
      find: '  IF NOT p_in_force AND v_now.status = \'IN_FORCE\' AND v_now.integration = p_integration THEN',
      replace: '  IF false THEN -- UNSAFE: nobody is told',
    }],
    probes: [ONLY_TRUE],
    expect: 'killed',
  },
  {
    id: 'U603',
    title: 'A guarantee that does not exist is dropped without a word',
    property: 'Whoever misspells a guarantee hears of it',
    edits: [{
      kind: 'function', fn: GUARANTEE_ANSWERS,
      find: 'e.key <> ALL (vr.guarantee_names())',
      replace: 'false /* UNSAFE */',
    }],
    probes: [ONLY_TRUE],
    expect: 'killed',
  },
  {
    id: 'U604',
    title: 'A change of what is known does not wait for what is on its way out',
    property: 'What goes out after a change was decided by it',
    edits: [{
      kind: 'function', fn: LOCK_FUND_HOLDER,
      find: ' FOR NO KEY UPDATE;',
      replace: '; -- UNSAFE: nobody waits',
    }],
    probes: [CHANGE_WAITS],
    expect: 'killed',
  },
  {
    id: 'U605',
    title: 'The tenants do not hear that their processor changed',
    property: 'Every tenant with an account at the processor hears of the change',
    edits: [{
      kind: 'function', fn: APPEND_VERSION,
      find: '  FOR v_tenant IN SELECT r FROM vr.role_tenants(v.fund_holder_party_id, \'FUND_HOLDER\', '
          + 'v.asset_id) AS r ORDER BY r LOOP',
      replace: '  FOR v_tenant IN SELECT NULL::uuid WHERE false LOOP -- UNSAFE: nobody is told',
    }],
    probes: [TENANTS_HEAR],
    expect: 'killed',
  },
  {
    id: 'U606',
    title: 'The tenants read what the processor answered to us',
    property: 'A tenant hears the answers and not the evidence for them',
    foundation: PROVIDER_INTERNALS,
    edits: [{
      kind: 'function', fn: INTEGRATION_FACTS,
      find: '\'resend_seconds\', v.resend_seconds)',
      replace: '\'resend_seconds\', v.resend_seconds, \'evidence_ref\', v.evidence_ref /* UNSAFE */)',
    }],
    probes: [TENANTS_HEAR],
    expect: 'killed',
  },
  {
    id: 'U607',
    title: 'What is known in one currency counts in another',
    property: 'A processor is asked about every currency, and each answer holds for its own',
    foundation: HARD_DENIAL,
    edits: [
      { kind: 'function', fn: INTEGRATION_OF, find: ' AND v.asset_id = p_asset', replace: ' /* UNSAFE: any currency */' },
      { kind: 'function', fn: INTEGRATION_OF, find: ' AND x.asset_id = p_asset', replace: ' /* UNSAFE: any currency */' },
    ],
    probes: [ONE_CURRENCY],
    expect: 'killed',
  },
  {
    id: 'U608',
    title: 'Every tenant reads the sends of every other',
    property: 'Each tenant sees only the sends of its own payments',
    edits: [{ kind: 'policy', table: 'vr.send_exchange', policy: 'tenant_scope', using: 'true' }],
    probes: [SENDS_APART],
    expect: 'killed',
  },
  // What has moved money is not sent.
  {
    id: 'U609',
    title: 'A payment that was debited before its dispatch goes out once its freeze is lifted',
    property: 'A payment whose money has moved is not dispatched',
    foundation: LATER_SUCCESS,
    edits: [{
      kind: 'function', fn: COMMIT_DISPATCH,
      find: '  PERFORM vr.require_not_moved(v_ins);',
      replace: '  -- UNSAFE: the freeze was reason enough',
    }],
    probes: [HAS_MOVED, SAID_TO_MOVE],
    expect: 'killed',
  },
  {
    id: 'U610',
    title: 'A payment that was debited with another amount, or whose execution was taken back, is sent again',
    property: 'The request of a payment whose money has moved is not handed out, whatever is known of the processor',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: '  PERFORM vr.require_not_moved(v_ins);',
      replace: '  -- UNSAFE: the guarantee covers it',
    }],
    probes: [HAS_MOVED, SAID_TO_MOVE],
    expect: 'killed',
  },
  {
    id: 'U611',
    title: 'A payment goes out although its debit was reported, because nobody has recorded it',
    property: 'A report that nobody decided stops the payment that it names',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVED,
      find: 'x.moved OR x.claimed',
      replace: 'x.moved /* UNSAFE: only what is recorded */',
    }],
    probes: [SAID_TO_MOVE],
    expect: 'killed',
  },
  {
    id: 'U612',
    title: 'A statement that names a payment does not stop it unless the kernel heard of the debit itself',
    property: 'A statement is evidence of the payments that its lines name',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVED,
      find: `IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')
                        AND l.related_ref = i.provider_execution_id::text)`,
      replace: `IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')
                        AND false) /* UNSAFE: a statement comes too late anyway */`,
    }],
    probes: [SAID_TO_MOVE],
    expect: 'killed',
  },
  {
    id: 'U613',
    title: 'A payment goes out after its money came back',
    property: 'A payment that was debited has been sent, also when all of it came back: it is paid again under a new identity',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVED,
      find: 'x.moved OR x.claimed',
      replace: 'x.open OR x.claimed /* UNSAFE: nothing of it is out */',
    }],
    probes: [HAS_MOVED],
    expect: 'killed',
  },
  {
    id: 'U614',
    title: 'A payment that will never go out because its money had moved says that it waits to be sent',
    property: 'A payment that will never go out is to be cancelled, and says so',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: PAYMENT_ANSWER,
      find: 'vr.payment_moved(i)',
      replace: 'false /* UNSAFE: the dispatch will tell */',
    }],
    probes: [HAS_MOVED],
    expect: 'killed',
  },
  {
    id: 'U615',
    title: 'A fee is taken from pending money that another fee has taken already',
    property: 'The fees of a pending collection take no more than its own money',
    foundation: ABOVE_ENTITLEMENT,
    edits: [{
      kind: 'function', fn: PENDING_MONEY,
      find: '(SELECT coalesce(sum(f.amount), 0) FROM vr.pending_fees((c).collection_id) AS f)',
      replace: '0 /* UNSAFE: the whole collection each time */',
    }],
    probes: [OWN_PENDING],
    expect: 'killed',
  },
  {
    id: 'U616',
    title: 'Money that was released still counts as pending',
    property: 'A fee is taken from pending money only while it is pending',
    foundation: ABOVE_ENTITLEMENT,
    edits: [{
      kind: 'function', fn: PENDING_MONEY,
      find: `CASE (c).state WHEN 'PROVISIONAL' THEN (c).amount ELSE 0 END`,
      replace: '(c).amount /* UNSAFE: in whatever state */',
    }],
    probes: [PENDING_AT_COMMIT],
    expect: 'killed',
  },
  {
    id: 'U617',
    title: 'A fee is taken from the pending money although the available money covers it',
    property: 'A fee is taken from the available money when that covers it',
    foundation: PROCESSOR_DEBIT,
    edits: [{
      kind: 'function', fn: FEE_KIND,
      find: 'IF p_amount <= vr.fee_funds(k) + (CASE WHEN v_pending THEN 0 ELSE v_fee END) THEN',
      replace: 'IF false THEN -- UNSAFE: the pending money first',
    }],
    probes: [OWN_PENDING],
    expect: 'killed',
  },
  {
    id: 'U618',
    title: 'A corrected fee does not find the money that it had taken itself',
    property: 'A corrected fee is covered by what is left and by what it gives back',
    foundation: PROCESSOR_DEBIT,
    edits: [{
      kind: 'function', fn: FEE_KIND,
      find: 'vr.pending_money(x) + CASE WHEN v_pending THEN v_fee ELSE 0 END',
      replace: 'vr.pending_money(x) /* UNSAFE: without the old fee */',
    }],
    probes: [CORRECTED_WHERE_IT_STANDS],
    expect: 'killed',
  },
  {
    id: 'U619',
    title: 'A release leaves the fees where they were taken from',
    property: 'Nothing of a released collection is left on the pending accounts',
    foundation: INDEPENDENT_RELEASE,
    edits: [{
      kind: 'function', fn: RELEASE,
      find: `  FOR i IN 1 .. coalesce(cardinality(v_fees), 0) LOOP
    PERFORM vr.post_journal(c.tenant_id, v_book.book_id, 'R18',`,
      replace: `  FOR i IN 1 .. 0 LOOP -- UNSAFE: the fees were booked already
    PERFORM vr.post_journal(c.tenant_id, v_book.book_id, 'R18',`,
    }],
    probes: [PENDING_AT_COMMIT],
    expect: 'killed',
  },
  {
    id: 'U620',
    title: 'A release forgets the fees that it gave back',
    property: 'What the merchant can spend after a release is the money less its fees',
    foundation: PROCESSOR_DEBIT,
    edits: [{
      kind: 'function', fn: RELEASE,
      find: `  FOR i IN 1 .. coalesce(cardinality(v_fees), 0) LOOP
    PERFORM vr.post_journal(c.tenant_id, v_book.book_id, 'J04',`,
      replace: `  FOR i IN 1 .. 0 LOOP -- UNSAFE: they were taken once
    PERFORM vr.post_journal(c.tenant_id, v_book.book_id, 'J04',`,
    }],
    probes: [PENDING_FEE],
    expect: 'killed',
  },
  {
    id: 'U621',
    title: 'After the release a fee is corrected where it no longer stands',
    property: 'A correction takes back the journal that is in force',
    foundation: NOT_DELETED,
    edits: [{
      kind: 'function', fn: FEE_IN_FORCE,
      find: 'k.corrected_fee_journal_id := vr.fee_journal(m.tenant_id, m.journal_id);',
      replace: 'k.corrected_fee_journal_id := m.journal_id; -- UNSAFE: as it was recorded',
    }],
    probes: [CORRECTED_AFTER_RELEASE],
    expect: 'killed',
  },
  {
    id: 'U622',
    title: 'After the release a fee that was corrected before it is corrected where it no longer stands',
    property: 'A correction takes back the journal that is in force',
    foundation: NOT_DELETED,
    edits: [{
      kind: 'function', fn: FEE_IN_FORCE,
      find: 'k.corrected_fee_journal_id := vr.fee_journal(k.tenant_id, k.corrected_fee_journal_id);',
      replace: 'NULL; -- UNSAFE: as the last correction left it',
    }],
    probes: [CORRECTED_AFTER_RELEASE],
    expect: 'killed',
  },
  {
    id: 'U623',
    title: 'The same evidence after the release is answered with a journal that was taken back',
    property: 'A replay answers with the journal that is in force',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: MOVEMENT_NOW,
      find: 'm.journal_id := vr.fee_journal(m.tenant_id, m.journal_id);',
      replace: 'NULL; -- UNSAFE: as it was recorded',
    }],
    probes: [PENDING_FEE],
    expect: 'killed',
  },
  {
    id: 'U624',
    title: 'What a corrected fee gives back goes to the available money, wherever it came from',
    property: 'A corrected fee gives back what it took to where it was',
    foundation: NOT_DELETED,
    edits: [{
      kind: 'function', fn: APPROVE_FEE,
      find: 'SELECT j.journal_kind INTO v_was_kind FROM vr.journal j WHERE j.journal_id = k.original_fee_journal_id;',
      replace: `v_was_kind := CASE WHEN k.order_id IS NULL THEN 'J04' ELSE 'J08' END; -- UNSAFE: every fee is one`,
    }],
    probes: [CORRECTED_WHERE_IT_STANDS],
    expect: 'killed',
  },
  {
    id: 'U625',
    title: 'A correction is approved after the collection was released',
    property: 'Two people approve the correction of the fee that they saw',
    foundation: STALE_FEE,
    edits: [{
      kind: 'function', fn: APPROVE_FEE,
      find: 'IF coalesce(b.corrected_fee_journal_id, b.corrected_exception_journal_id) <> p.target_journal_id THEN',
      replace: 'IF false THEN -- UNSAFE: it is the same fee',
    }],
    probes: [STALE_AFTER_RELEASE],
    expect: 'killed',
  },
  {
    id: 'U626',
    title: 'A collection is corrected below the fees that were taken from it, and the floors are gone too',
    property: 'A collection is not corrected below the fees on its pending money',
    foundation: ABOVE_ENTITLEMENT,
    edits: [{
      kind: 'function', fn: COLLECTION_EVIDENCE,
      find: 'IF vr.pending_money(x) < 0 THEN',
      replace: 'IF false THEN -- UNSAFE: the fees are looked at later',
    }, ...NO_FLOORS],
    probes: [NOT_BELOW_ITS_FEES],
    expect: 'killed',
  },
  {
    id: 'U627',
    title: 'The commit of a collection does not look at its fees',
    property: 'At COMMIT a collection has at least the fees that were taken from it, whoever writes it',
    foundation: ABOVE_ENTITLEMENT,
    edits: [{
      kind: 'function', fn: COLLECTION_JOURNALS,
      find: 'OR vr.pending_money(c) < 0 THEN',
      replace: 'THEN -- UNSAFE: only its own journals',
    }],
    probes: [PENDING_AT_COMMIT],
    expect: 'killed',
  },
  {
    id: 'U628',
    title: 'The commit of a fee does not look at the pending money',
    property: 'At COMMIT a fee on pending money is covered by its collection, whoever writes it',
    foundation: ABOVE_ENTITLEMENT,
    edits: [{
      kind: 'function', fn: ASSERT_PENDING_FEE,
      find: 'IF NOT FOUND OR vr.pending_money(c) < 0 THEN',
      replace: 'IF false THEN -- UNSAFE: whoever writes it has looked',
    }],
    probes: [PENDING_AT_COMMIT],
    expect: 'killed',
  },
  {
    id: 'U629',
    title: 'The sender asks again with the key of a request that may have left',
    property: 'A request that may have left goes out again only if the kernel allows another send',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'source', file: SENDER,
      find: `if (held.state === 'DISPATCH_COMMITTED' && (last?.left || last?.closed)) {`,
      replace: 'if (false) { // UNSAFE: it will not have left',
    }, {
      kind: 'source', file: SENDER,
      find: 'if (!last || last.used) {',
      replace: 'if (!last) { // UNSAFE: the key is there already',
    }],
    probes: [DIES_ONCE],
    expect: 'killed',
  },
  {
    id: 'U630',
    title: 'The sender goes on when the kernel refuses',
    property: 'A payment is sent only on an answer of commit_dispatch or authorize_send to its key',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'source', file: SENDER,
      find: `[id, last.key], attempts);
    await after('authorized');`,
      replace: `[id, last.key], attempts)
      .catch(async () => ({ payload: (await k.pool.query<{ payload: Instruction }>( // UNSAFE: it was committed, so it may go
        'SELECT payload FROM vr.execution_instruction WHERE instruction_id = $1', [id])).rows[0]!.payload }));
    await after('authorized');`,
    }],
    probes: [DIES_ONCE],
    expect: 'killed',
  },
  {
    id: 'U631',
    title: 'The sender writes its key down after it has asked',
    property: 'An answer that was lost with the sender is asked for again under the same key',
    foundation: RESEND_WINDOW,
    edits: [{
      kind: 'source', file: SENDER,
      find: `      if (!await store.writeKey(id, key, last?.key ?? null)) return await now(false);
`,
      replace: `      // UNSAFE: the key is written down when there is an answer
`,
    }, {
      kind: 'source', file: SENDER,
      find: `    await after('authorized');
`,
      replace: `    await after('authorized');
    if (!(await store.lastKey(id))) await store.writeKey(id, last.key, null);
`,
    }],
    probes: [DIES_ONCE],
    expect: 'killed',
  },
  {
    id: 'U632',
    title: 'The sender marks its key as used once the request has left',
    property: 'Before a request leaves, the notes say that it may have',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'source', file: SENDER,
      find: `    if (!await store.useKey(id, last.key, as)) return await now(false);
    await after('key used');
`,
      replace: `    // UNSAFE: the key is marked when the request has left
`,
    }, {
      kind: 'source', file: SENDER,
      find: `    await after('submitted');
`,
      replace: `    await after('submitted');
    await store.useKey(id, last.key, as);
`,
    }],
    probes: [DIES_ONCE],
    expect: 'killed',
  },
  {
    id: 'U633',
    title: 'The sender keeps the receipt once the request has left',
    property: 'Before a request leaves, its receipt is kept outside the database',
    foundation: DISPATCH_RECEIPT,
    edits: [{
      kind: 'source', file: SENDER,
      find: `      await store.keep(held.receipt);
`,
      replace: `      // UNSAFE: the receipt is kept when the request has left
`,
    }, {
      kind: 'source', file: SENDER,
      find: `    await after('submitted');
`,
      replace: `    await after('submitted');
    if (held.receipt) await store.keep(held.receipt);
`,
    }],
    probes: [DIES_ONCE],
    expect: 'killed',
  },
  {
    id: 'U634',
    title: 'The sender takes silence for a yes',
    property: 'A request whose answer did not come is in doubt',
    foundation: SILENCE,
    edits: [{
      kind: 'source', file: SENDER,
      find: `      arrival = 'UNKNOWN';
`,
      replace: `      arrival = 'ACKNOWLEDGED'; // UNSAFE: it will have arrived
`,
    }],
    probes: [LOST_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U635',
    title: 'The sender takes a payment that was written for another integration',
    property: 'A payment goes out only through the integration it was written for',
    foundation: ITS_TUPLE,
    edits: [{
      kind: 'source', file: SENDER,
      find: `    if (held.integration !== adapter.integration) throw new Error(\`this \${way.what} goes out through another integration\`);
`,
      replace: `    // UNSAFE: the kernel knows where it goes
`,
    }],
    probes: [OTHER_INTEGRATION],
    expect: 'killed',
  },
  {
    id: 'U636',
    title: 'The adapter believes a callback without its signature',
    property: 'What nobody proved changes no money',
    foundation: AUTHENTICATED,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `verdict.ok ? 'VERIFIED' : 'UNVERIFIED'`,
      replace: `'VERIFIED' /* UNSAFE: it names our account */`,
    }],
    probes: [FORGED],
    expect: 'killed',
  },
  {
    id: 'U637',
    title: 'What nobody proved takes the name that it claims',
    property: 'A forged callback does not take the place of the real one',
    foundation: AUTHENTICATED,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `const name = verdict.ok ? \`event:\${text(event.eventId)}\` : \`unproved:\${sha256(body)}\`;`,
      replace: `const name = \`event:\${text(event.eventId)}\`; // UNSAFE: whoever sent it`,
    }],
    probes: [FORGED],
    expect: 'killed',
  },
  {
    id: 'U638',
    title: 'A payment that the processor does not find counts as not executed',
    property: 'Only the processor\'s word that a payment failed says that it was not executed',
    foundation: GENERIC_REJECTION,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `'payoutId', providerExecutionId);
    if (!said) return { found: false, raw_hash: sha256(body) };`,
      replace: `'payoutId', providerExecutionId);
    if (!said) { // UNSAFE: it never arrived
      const failed = { type: 'payout', payoutId: providerExecutionId, status: 'FAILED', account: this.o.account, currency: this.currency };
      return { found: true, observations: this.facts(failed, \`query:\${sha256(body)}\`, 'STATUS_QUERY', body, 'VERIFIED') };
    }`,
    }],
    probes: [PROVES_NOTHING],
    expect: 'killed',
  },
  {
    id: 'U639',
    title: 'Every status but COMPLETED counts as a failure',
    property: 'A status that the adapter does not know is no result',
    foundation: GENERIC_REJECTION,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `else if (m.status === 'FAILED') add(`,
      replace: 'else if (true /* UNSAFE: it was not paid */) add(',
    }],
    probes: [PROVES_NOTHING, ONLY_ENDS],
    expect: 'killed',
  },
  {
    id: 'U640',
    title: 'Any answer counts as an acknowledgement',
    property: 'Only the processor\'s word that it has this request acknowledges it',
    foundation: ANY_REPORT,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `if (said?.[name] !== id) return 'UNKNOWN';`,
      replace: "if (a.status > 0) return 'ACKNOWLEDGED'; // UNSAFE: something answered",
    }],
    probes: [LOST_ANSWER, ACKNOWLEDGES],
    expect: 'killed',
  },
  {
    id: 'U641',
    title: 'A release does not say what it cost first',
    property: 'A fee that the processor has taken is known before the money can be spent',
    foundation: ABOVE_ENTITLEMENT,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `        if (fee !== '0') add('COLLECTION_FEE', { ...about, amount: fee, movement_ref: text(m.feeMovementId) });
`,
      replace: `        if (false && fee) add('COLLECTION_FEE', about); // UNSAFE: the fee has a message of its own
`,
    }],
    probes: [RELEASE_WITH_ITS_FEE],
    expect: 'killed',
  },
  {
    id: 'U642',
    title: 'The adapter reads the pages of a statement that came',
    property: 'A statement with a missing page is refused whole',
    foundation: MISSING_PAGES,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `if (!page || page.format !== 'v1' || page.page !== n) throw new Error(\`page \${n} of the statement did not come\`);`,
      replace: `if (!page || page.format !== 'v1' || page.page !== n) break; // UNSAFE: better than nothing`,
    }],
    probes: [WHOLE_EXPORT],
    expect: 'killed',
  },
  {
    id: 'U643',
    title: 'The adapter counts the lines of a statement itself',
    property: 'The kernel hears how many lines the processor exported, not how many arrived',
    foundation: MISSING_PAGES,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: 'line_count: Number(head.rowCount)',
      replace: 'line_count: lines.length /* UNSAFE: as many as came */',
    }],
    probes: [WHOLE_EXPORT],
    expect: 'killed',
  },
  {
    id: 'U644',
    title: 'The adapter leaves out a line that it cannot name',
    property: 'A statement with a line that the adapter does not know is refused whole',
    foundation: MISSING_PAGES,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `if (!kind) throw new Error('the statement has a line of a kind that this adapter does not know');`,
      replace: 'if (!kind) continue; // UNSAFE: the others are fine',
    }],
    probes: [WHOLE_EXPORT],
    expect: 'killed',
  },
  {
    id: 'U645',
    title: 'Amounts go through floating point',
    property: 'An amount is the same number in the processor\'s words and in the kernel\'s',
    foundation: INTEGER_MONEY,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: 'return (BigInt(m[1]!) * 100n + BigInt(m[2]!)).toString();',
      replace: 'return String(Math.round(Number(major) * 100)); // UNSAFE: exact enough',
    }],
    probes: [EXACT_AMOUNTS],
    expect: 'killed',
  },
  {
    id: 'U646',
    title: 'What the kernel cannot act on yet is forgotten',
    property: 'Evidence that came too early is acted on later',
    foundation: OUT_OF_ORDER,
    edits: [{
      kind: 'function', fn: OPEN_EVIDENCE,
      find: `AND (p_all OR x.tried_at IS NULL
                          OR x.tried_at + least(x.tried_at - x.received_at, interval '5 minutes') <= clock_timestamp())`,
      replace: 'AND x.tried_at IS NULL /* UNSAFE: the kernel has answered */',
    }],
    probes: [OUT_OF_ORDER_PROBE],
    expect: 'killed',
  },
  {
    id: 'U647',
    title: 'A debit whose payment is not back after a restore counts as done',
    property: 'A debit that waits for its payment after a restore is presented again',
    foundation: SENT_PERHAPS,
    edits: [{
      kind: 'function', fn: 'vr.await_reconstruction(vr.book,vr.observation)',
      find: 'WHERE observation_id = o.observation_id;',
      replace: 'WHERE false; -- UNSAFE: the kernel answered',
    }],
    probes: [RESTORED_SENDER],
    expect: 'killed',
  },
  {
    id: 'U648',
    title: 'The worker does not ask what a payment cost',
    property: 'The rest of a fee cap is free once the processor has said that it took nothing',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'source', file: WORKER,
      find: 'questions.filter((x) => o.due?.(x) ?? true)',
      replace: "questions.filter((x) => x.about !== 'FEE' /* UNSAFE: the payment has ended */ && (o.due?.(x) ?? true))",
    }],
    probes: [ASKED_FOR],
    expect: 'killed',
  },
  {
    id: 'U649',
    title: 'One payment that gets no answer stops the asking',
    property: 'A payment that the processor does not answer about does not hold up the others',
    foundation: SILENCE,
    edits: [{
      kind: 'source', file: WORKER,
      find: `        unanswered(err);
        continue;
`,
      replace: `        unanswered(err);
        break; // UNSAFE: it does not answer today
`,
    }],
    probes: [ASKED_FOR],
    expect: 'killed',
  },
  {
    id: 'U650',
    title: 'Two senders that share an answer both send',
    property: 'Of two senders of one payment only the one that marks the key sends',
    foundation: STALE_PROCESS,
    edits: [{
      kind: 'source', file: SENDER,
      find: 'if (!await store.useKey(id, last.key, as)) return await now(false);',
      replace: 'await store.useKey(id, last.key, as); // UNSAFE: the kernel gave it to us',
    }],
    probes: [TWO_SENDERS],
    expect: 'killed',
  },
  {
    id: 'U651',
    title: 'A return waits whatever amount the statement shows',
    property: 'Only the line that the case explains exactly waits',
    foundation: CONFLICTING_EVIDENCE,
    edits: [{
      kind: 'function', fn: RETURN_WAITS,
      find: "((l).event_type, (l).direction, (l).amount) = (o.assertion, 'CREDIT', c.amount)",
      replace: 'true /* UNSAFE: its reference is enough */',
    }],
    probes: [EXACT_LINE],
    expect: 'killed',
  },
  {
    id: 'U652',
    title: 'A return of one debit waits for the return of another',
    property: 'Only the line that the case explains exactly waits',
    foundation: CONFLICTING_EVIDENCE,
    edits: [{
      kind: 'function', fn: RETURN_WAITS,
      find: 'coalesce((l).related_ref = o.related_movement_ref, true)',
      replace: 'true /* UNSAFE: some debit came back */',
    }],
    probes: [EXACT_LINE],
    expect: 'killed',
  },
  {
    id: 'U653',
    title: 'A return whose evidence was rejected still explains its line',
    property: 'A line that nothing explains any more stops the book',
    foundation: CONFLICTING_EVIDENCE,
    edits: [{
      kind: 'function', fn: RETURN_WAITS,
      find: 'c.state = \'VALIDATING\'',
      replace: 'c.state <> \'POSTED\' /* UNSAFE: somebody had an explanation */',
    }],
    probes: [REJECTED_RETURN],
    expect: 'killed',
  },
  {
    id: 'U654',
    title: 'A rejection leaves the comparison as it was',
    property: 'A line that nothing explains any more stops the book',
    foundation: CONFLICTING_EVIDENCE,
    edits: [{
      kind: 'function', fn: REJECT_RETURN,
      find: '    v_froze := (vr.compare_with_books(s) ->> \'froze\')::boolean OR v_froze;',
      replace: '    NULL; -- UNSAFE: the next comparison will find it',
    }],
    probes: [REJECTED_RETURN],
    expect: 'killed',
  },
  {
    id: 'U655',
    title: 'A line that waits is not shown',
    property: 'A statement matches only when the books have every line of it',
    foundation: NOT_ALL_MATCHED,
    edits: [{
      kind: 'function', fn: STATEMENT_BREAKS_FN,
      find: 'WHERE l.statement_id = s.statement_id AND (l.event_type <> \'SETTLEMENT\' OR r.movement_ref IS NOT NULL)',
      replace: 'WHERE l.statement_id = s.statement_id AND (l.event_type <> \'SETTLEMENT\' OR r.movement_ref IS NOT NULL)\n     AND NOT (r.movement_ref IS NULL AND vr.return_waits(s.perimeter_id, l)) -- UNSAFE: two people know of it\n',
    }],
    probes: [WAITING_RETURN],
    expect: 'killed',
  },
  {
    id: 'U656',
    title: 'Every payment that comes back stops the book',
    property: 'A return that two people decide on stops nothing by itself',
    foundation: TWO_DECIDE,
    edits: [{
      kind: 'function', fn: COMPARE_WITH_BOOKS,
      find: ' AND y.item ->> \'kind\' <> \'WAITING\'',
      replace: ' /* UNSAFE: a break is a break */',
    }],
    probes: [WAITING_RETURN],
    expect: 'killed',
  },
  {
    id: 'U657',
    title: 'A payment is matched while its return waits',
    property: 'The answer about a payment says that its return is not decided',
    foundation: TWO_DECIDE,
    edits: [{
      kind: 'function', fn: PAYMENT_VIEW,
      find: ' AND NOT v_waits',
      replace: ' /* UNSAFE: the debit is there */',
    }],
    probes: [WAITING_RETURN],
    expect: 'killed',
  },
  {
    id: 'U658',
    title: 'A return that waits is a conflict of its payment',
    property: 'The answer about a payment says that its return is not decided',
    foundation: TWO_DECIDE,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: ' AND NOT vr.return_waits(p_account, n.l)',
      replace: ' /* UNSAFE: the books do not have it */',
    }],
    probes: [WAITING_RETURN],
    expect: 'killed',
  },
  {
    id: 'U659',
    title: 'A payment that came back gets the incident of another line',
    property: 'An answer about a payment names only its own incidents',
    foundation: LATE_DEBIT,
    edits: [{
      kind: 'function', fn: PAYMENT_ACCOUNT,
      find: ' AND b.kind <> \'WAITING\'',
      replace: ' /* UNSAFE: it is in the same comparison */',
    }],
    probes: [EXACT_LINE],
    expect: 'killed',
  },
  {
    id: 'U660',
    title: 'A cancelled payout goes on taking from the caps',
    property: 'A payout that never went out leaves the caps: they hold what other payouts may still take',
    foundation: WITHIN_CAPS,
    edits: [{
      kind: 'function', fn: FOLLOW_PAYOUT,
      find: 'PERFORM vr.count_payout(NEW, false);',
      replace: 'NULL; -- UNSAFE: the totals keep it',
    }],
    probes: [WHAT_COUNTS],
    expect: 'killed',
  },
  {
    id: 'U661',
    title: 'A payout that a checker has to approve takes from the caps',
    property: 'The caps limit the payouts that no person has approved, and no other',
    foundation: WITHIN_CAPS,
    edits: [{
      kind: 'function', fn: 'vr.follow_payout_review()',
      find: "PERFORM vr.count_payout(o, false) FROM vr.payment_order o WHERE o.order_id = NEW.order_id AND o.state <> 'CANCELLED';",
      replace: 'NULL; -- UNSAFE: the totals keep it',
    }],
    probes: [WHAT_COUNTS],
    expect: 'killed',
  },
  {
    id: 'U662',
    title: 'A payout gives back what it never took',
    property: 'Cancelling a payout that waits for a checker leaves the caps as they are',
    foundation: WITHIN_CAPS,
    edits: [{
      kind: 'function', fn: FOLLOW_PAYOUT,
      find: 'ELSIF NOT EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.order_id = NEW.order_id) THEN',
      replace: 'ELSE -- UNSAFE: whoever had to approve it',
    }],
    probes: [WHAT_COUNTS],
    expect: 'killed',
  },
  {
    id: 'U663',
    title: 'The window begins with a whole minute',
    property: 'What payouts took leaves the caps once the window has passed, to the unit',
    foundation: VELOCITY_CAPS,
    edits: [{
      kind: 'function', fn: VELOCITY_USED,
      find: "vr.total_starts_at(60, p_since) + interval '1 minute' AS minute",
      replace: 'vr.total_starts_at(60, p_since) /* UNSAFE: with what came before it */ AS minute',
    }],
    probes: [TO_THE_UNIT],
    expect: 'killed',
  },
  {
    id: 'U664',
    title: 'The first minute of the window is left out',
    property: 'Every payout accepted within the window counts',
    foundation: VELOCITY_CAPS,
    edits: [{
      kind: 'function', fn: VELOCITY_USED,
      find: 'AND o.created_at > p_since AND o.created_at < w.minute',
      replace: 'AND false -- UNSAFE: the totals will do\n',
    }],
    probes: [TO_THE_UNIT],
    expect: 'killed',
  },
  {
    id: 'U665',
    title: 'The first hour of the window is counted twice',
    property: 'Every payout accepted within the window counts once',
    foundation: VELOCITY_CAPS,
    edits: [{
      kind: 'function', fn: VELOCITY_USED,
      find: 't.seconds = 3600 AND t.starts_at >= w.hour',
      replace: "t.seconds = 3600 AND t.starts_at >= w.hour - interval '1 hour' /* UNSAFE */",
    }],
    probes: [TO_THE_UNIT],
    expect: 'killed',
  },
  {
    id: 'U666',
    title: 'An hour begins when the clock of the session says so',
    property: 'What payouts took is the same whatever time zone a login has',
    foundation: VELOCITY_CAPS,
    edits: [{
      kind: 'function', fn: 'vr.total_starts_at(integer,timestamp with time zone)',
      find: "date_bin(make_interval(secs => p_seconds), p_at, 'epoch')",
      replace: "date_trunc(CASE p_seconds WHEN 60 THEN 'minute' ELSE 'hour' END, p_at) /* UNSAFE */",
    }],
    probes: [TO_THE_UNIT],
    expect: 'killed',
  },
  {
    id: 'U667',
    title: 'A payout that never went out takes from the caps while the window begins in its minute',
    property: 'The first minute of the window counts what the totals count',
    foundation: WITHIN_CAPS,
    edits: [{
      kind: 'function', fn: VELOCITY_USED,
      find: "AND o.state <> 'CANCELLED'",
      replace: '/* UNSAFE: cancelled or not */',
    }],
    probes: [TO_THE_UNIT],
    expect: 'killed',
  },
  {
    id: 'U668',
    title: 'A payout that a checker has to approve takes from the caps while the window begins in its minute',
    property: 'The first minute of the window counts what the totals count',
    foundation: WITHIN_CAPS,
    edits: [{
      kind: 'function', fn: VELOCITY_USED,
      find: 'AND NOT EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.order_id = o.order_id OFFSET 0)',
      replace: '-- UNSAFE: whoever has to approve it',
    }],
    probes: [WHAT_COUNTS],
    expect: 'killed',
  },
  {
    id: 'U669',
    title: 'What a beneficiary got counts by when its instruction was written',
    property: 'A payout counts from the moment that it was accepted, also if the clock is set back right after it',
    foundation: WITHDRAWALS,
    edits: [{
      kind: 'function', fn: BENEFICIARY_USED,
      find: "AND i.created_at > p_since - interval '1 minute'",
      replace: 'AND i.created_at > p_since /* UNSAFE */',
    }],
    probes: [BENEFICIARY_WINDOW],
    expect: 'killed',
  },
  {
    id: 'U670',
    title: 'What a beneficiary got leaves its caps a minute late',
    property: 'What payouts sent a beneficiary leaves its caps once the window has passed',
    foundation: WITHDRAWALS,
    edits: [{
      kind: 'function', fn: BENEFICIARY_USED,
      find: 'AND o.created_at > p_since',
      replace: '/* UNSAFE: the instruction is as old */',
    }],
    probes: [BENEFICIARY_WINDOW],
    expect: 'killed',
  },
  {
    id: 'U671',
    title: 'Only the first attempt at a debt is known',
    property: 'All attempts at a debt are found from each of them',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: PAYMENT_ATTEMPTS,
      find: 'WHERE r.tenant_id = p_tenant AND ',
      replace: 'WHERE false /* UNSAFE: the others name it */ AND ',
    }],
    probes: [AFTER_THE_PROOF],
    expect: 'killed',
  },
  {
    id: 'U672',
    title: 'One channel after another gets its notifications',
    property: 'The backlog of one channel holds up no other',
    foundation: RETRIES,
    edits: [{
      kind: 'function', fn: CLAIM,
      find: 'ORDER BY x.next_attempt_at',
      replace: 'ORDER BY k.name /* UNSAFE: the first one first */',
    }],
    probes: [LONGEST_DUE],
    expect: 'killed',
  },
  {
    id: 'U673',
    title: 'The newest notification of a channel goes first',
    property: 'A claim takes what has been due the longest',
    foundation: RETRIES,
    edits: [{
      kind: 'function', fn: CLAIM,
      find: 'ORDER BY y.next_attempt_at',
      replace: 'ORDER BY y.next_attempt_at DESC /* UNSAFE */',
    }],
    probes: [LONGEST_DUE],
    expect: 'killed',
  },
  {
    id: 'U674',
    title: 'Every payout adds up all payouts of the window',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: VELOCITY_USED,
      find: ' AND o.created_at < w.minute',
      replace: ' /* UNSAFE: the sum is right, and longer every day */',
    }, {
      kind: 'function', fn: VELOCITY_USED,
      find: 'WHERE t.book_id = p_book AND t.seconds = 60',
      replace: 'WHERE false /* UNSAFE: no totals by the minute */ AND t.seconds = 60',
    }, {
      kind: 'function', fn: VELOCITY_USED,
      find: 'WHERE t.book_id = p_book AND t.seconds = 3600',
      replace: 'WHERE false /* UNSAFE: nor by the hour */ AND t.seconds = 3600',
    }],
    probes: [TO_THE_UNIT, BOUNDED],
    expect: 'killed',
  },
  {
    id: 'U675',
    title: 'A plan expects a merchant of average size in the journal',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'statistics', table: 'vr.journal' }],
    probes: [BOUNDED],
    expect: 'held',
    heldBy: 'a plan does not count on the book in the journal either (0054, U721); without both, one expects few rows again (U727)',
  },
  {
    id: 'U676',
    title: 'What is held for payments is looked for among all of them',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.reservation_held' }],
    probes: [BOUNDED],
    expect: 'killed',
  },
  {
    id: 'U677',
    title: 'What is due is looked for among all notifications',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.notification_delivery_due' }],
    probes: [BOUNDED],
    expect: 'killed',
  },
  {
    id: 'U678',
    title: 'What was missing before is not looked for again',
    property: 'What no statement shows is missing in each one after it, until one shows it',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: "WHERE b.comparison_id = k.comparison_id AND b.kind = 'MISSING'\n           UNION\n          SELECT x.movement_ref",
      replace: "WHERE false -- UNSAFE: the last comparison has said so already\n           UNION\n          SELECT x.movement_ref",
    }],
    probes: [STAYS_MISSING],
    expect: 'killed',
  },
  {
    id: 'U679',
    title: 'What the kernel heard of after the period is forgotten',
    property: 'A comparison leaves to the next one what it had heard of too late to ask for',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: '  open_from := least(v_movement, v_discharge, v_failed, seen_until + 1);',
      replace: '  open_from := seen_until + 1; -- UNSAFE: as if everything had been compared',
    }],
    probes: [HEARD_LATER],
    expect: 'killed',
  },
  {
    id: 'U680',
    title: 'A comparison holds although an earlier statement has come in again',
    property: 'What another version of a statement no longer shows is missing in every period after it',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: COMPARISON_THAT_HOLDS,
      find: '    IF v_since IS NULL THEN',
      replace: '    IF true THEN -- UNSAFE: whatever has come since',
    }],
    probes: [COMES_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U681',
    title: 'A comparison holds although its own statement has come in again',
    property: 'What another version of a statement no longer shows is missing, whether that version was compared or not',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: COMPARISON_THAT_HOLDS,
      find: 'AND y.period_from <= z.period_from;',
      replace: 'AND y.period_from < z.period_from; -- UNSAFE: only an earlier period counts',
    }],
    probes: [COMES_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U682',
    title: 'A settlement that was missing is not looked for again',
    property: 'What the bank received and the processor never sent is missing until a statement shows it',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: "AND b.kind = 'MISSING' AND b.recorded_event_type = 'SETTLEMENT'",
      replace: "AND b.kind = 'MISSING' AND false -- UNSAFE: settlements are not looked for again\n",
    }],
    probes: [BANK_HAS_IT],
    expect: 'killed',
  },
  {
    id: 'U683',
    title: 'What the bank received after the period is forgotten',
    property: 'A comparison leaves to the next one what the bank had received too late to ask for',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: 'vr.settlement_until(vr.statement,text)',
      find: 'min(x.db_seq) FILTER (WHERE r.received_at >= s.period_to) AS open_from',
      replace: 'min(x.db_seq) FILTER (WHERE false /* UNSAFE: nothing is left open */) AS open_from',
    }],
    probes: [BANK_HAS_IT],
    expect: 'killed',
  },
  {
    id: 'U684',
    title: 'A comparison says that it saw what it could not see',
    property: 'Whatever a comparison did not see comes after what it says that it saw',
    foundation: DB_SEQUENCE,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: '  seen_until := greatest(\n',
      replace: '  seen_until := greatest((SELECT q.last_value FROM vr.db_sequence q), -- UNSAFE: the last number that anybody took\n',
    }],
    probes: [NOT_SEEN_YET],
    expect: 'killed',
  },
  {
    id: 'U685',
    title: 'A movement takes its number before it has the book',
    property: 'No number appears below one that a comparison has seen',
    foundation: DB_SEQUENCE,
    edits: [{
      kind: 'function', fn: 'vr.number_in_book()',
      find: '    PERFORM 1 FROM vr.book b WHERE b.perimeter_id = NEW.perimeter_id FOR UPDATE;',
      replace: '    NULL; -- UNSAFE: the writer will have it, sooner or later',
    }],
    probes: [IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U686',
    title: 'An allocation or a statement takes its number before it has the book',
    property: 'No number appears below one that a comparison has seen',
    foundation: DB_SEQUENCE,
    edits: [{
      kind: 'function', fn: 'vr.number_in_book()',
      find: '    PERFORM 1 FROM vr.book b WHERE b.book_id = NEW.book_id FOR UPDATE;',
      replace: '    NULL; -- UNSAFE: the writer will have it, sooner or later',
    }],
    probes: [IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U687',
    title: 'Every comparison begins at the beginning',
    property: 'A comparison reads its own period, and not everything that the account has seen',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: '  v_from bigint := coalesce(k.open_from, 0);',
      replace: '  v_from bigint := -9223372036854775808; -- UNSAFE: the beginning, wherever the last one ended\n',
    }],
    probes: [ONE_PERIOD],
    expect: 'killed',
  },
  {
    id: 'U688',
    title: 'What came since the last comparison is looked for among all statements',
    property: 'A comparison reads its own period, and not everything that the account has seen',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.statement_in_order' }],
    probes: [ONE_PERIOD],
    expect: 'killed',
  },
  {
    id: 'U689',
    title: 'A line is looked up among the lines of all merchants',
    property: 'What another account calls its lines costs this one nothing',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'index', index: 'vr.statement_line_movement',
      instead: 'CREATE INDEX statement_line_movement ON vr.statement_line (movement_ref, statement_id)',
    }],
    probes: [SAME_NAMES],
    expect: 'killed',
  },
  {
    id: 'U690',
    title: 'The outcome of a send holds nothing',
    property: 'What a payment has come to stands, whatever a sender reports of its request',
    foundation: OUT_OF_ORDER,
    edits: [{
      kind: 'function', fn: LOCK_PAYMENT,
      find: '  PERFORM 1 FROM vr.payment_order WHERE order_id = v_order FOR UPDATE;\n'
          + '  PERFORM 1 FROM vr.execution_instruction WHERE instruction_id = p_instruction FOR UPDATE;',
      replace: '  -- UNSAFE: it moves no money, so it holds nothing',
    }],
    probes: [RESULT_STANDS],
    expect: 'killed',
  },
  {
    id: 'U691',
    title: 'The outcome of a send takes the instruction before the order',
    property: 'Whoever holds rows of a payment has taken them in one order',
    foundation: LOCKED_FACTS,
    edits: [{
      kind: 'function', fn: LOCK_PAYMENT,
      find: '  PERFORM 1 FROM vr.payment_order WHERE order_id = v_order FOR UPDATE;\n'
          + '  PERFORM 1 FROM vr.execution_instruction WHERE instruction_id = p_instruction FOR UPDATE;',
      replace: '  PERFORM 1 FROM vr.execution_instruction WHERE instruction_id = p_instruction FOR UPDATE; -- UNSAFE: the other way round\n'
             + '  PERFORM 1 FROM vr.payment_order WHERE order_id = v_order FOR UPDATE;',
    }],
    probes: [ROWS_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U692',
    title: 'The outcome of a send waits for the book',
    property: 'A book is held by what changes its money, and by nobody else',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: RECORD_OUTCOME,
      find: '  PERFORM vr.lock_payment(c.tenant_id, p_instruction_id);',
      replace: '  PERFORM vr.lock_instruction_chain(c.tenant_id, p_instruction_id); -- UNSAFE: as everybody else',
    }],
    probes: [OUTCOME_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U693',
    title: 'Evidence of what is recorded already waits for the book',
    property: 'A book is held by what changes its money, and by nobody else',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: AS_SAID,
      find: '  IF m.amount = o.amount AND',
      replace: '  IF false AND -- UNSAFE: only who holds the book may say so\n     m.amount = o.amount AND',
    }],
    probes: [EVIDENCE_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U694',
    title: 'Evidence with another amount is answered as recorded',
    property: 'What contradicts the books is refused, also when its movement is recorded already',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: AS_SAID,
      find: '  IF m.amount = o.amount AND m.asset_id',
      replace: '  IF m.asset_id -- UNSAFE: the reference says which movement it is\n    ',
    }],
    probes: [EVIDENCE_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U695',
    title: 'Evidence in another currency is answered as recorded',
    property: 'What contradicts the books is refused, also when its movement is recorded already',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: AS_SAID,
      find: ' AND m.asset_id = o.asset_id',
      replace: ' /* UNSAFE: the reference says which movement it is */',
    }],
    probes: [EVIDENCE_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U696',
    title: 'Evidence of something else is answered as recorded',
    property: 'What contradicts the books is refused, also when its movement is recorded already',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: AS_SAID,
      find: ' AND f.assertion = o.assertion',
      replace: ' -- UNSAFE: a debit is a debit',
    }],
    probes: [EVIDENCE_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U697',
    title: 'Evidence that names another execution is answered as recorded',
    property: 'What contradicts the books is refused, also when its movement is recorded already',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: AS_SAID,
      find: '                    AND f.provider_execution_id IS NOT DISTINCT FROM o.provider_execution_id\n',
      replace: '                    -- UNSAFE: whose debit it was is recorded already\n',
    }],
    probes: [EVIDENCE_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U698',
    title: 'The fee of another collection is answered as recorded',
    property: 'What contradicts the books is refused, also when its movement is recorded already',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: AS_SAID,
      find: '                    AND f.related_movement_ref IS NOT DISTINCT FROM o.related_movement_ref\n',
      replace: '                    -- UNSAFE: a fee is a fee\n',
    }],
    probes: [EVIDENCE_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U699',
    title: 'A collection from another payer is looked up as recorded',
    property: 'What says something else than the books is decided while the book is held',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: AS_SAID,
      find: '                    AND f.payer_ref IS NOT DISTINCT FROM o.payer_ref',
      replace: '                    -- UNSAFE: money is money\n                   ',
    }],
    probes: [EVIDENCE_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U700',
    title: 'What the books could not explain is answered as recorded for a payment that has its name',
    property: 'What contradicts the books is refused, also when its movement is recorded already',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: AS_SAID,
      find: ' AND m.instruction_id IS NOT DISTINCT FROM vr.instruction_named(o.tenant_id, o)',
      replace: ' /* UNSAFE: both name the same execution */',
    }],
    probes: [EVIDENCE_MEANWHILE, BOOKED],
    expect: 'held',
    heldBy: 'an instruction keeps the name that the processor knows it by, and what is booked as an unexplained debit is taken back '
          + 'before its order comes back (0078), so what names the same execution names the same payment',
  },
  {
    id: 'U701',
    title: 'The commit of a dispatch gives the payload again without asking what holds now',
    property: 'A stop holds for whoever asks next, also under the same key',
    foundation: COMMON_BOUNDARY,
    edits: [{
      kind: 'function', fn: COMMIT_DISPATCH,
      find: '    IF p_send_key IS NOT NULL THEN\n      RETURN vr_api.authorize_send(p_instruction_id, p_send_key);\n    END IF;',
      replace: '    IF p_send_key IS NOT NULL THEN -- UNSAFE: it was handed out, so it may be handed out again\n'
             + "      RETURN jsonb_build_object('instruction_id', p_instruction_id, 'authorized', true, 'provider_execution_id',\n"
             + "        v_ins.provider_execution_id, 'payload', v_ins.payload, 'exchange', 1, 'replayed', true);\n    END IF;",
    }],
    probes: [STOP_FOR_ALL],
    expect: 'killed',
  },
  {
    id: 'U702',
    title: 'The commit of a dispatch hands out the payload and does not write the send down',
    property: 'Every request that is handed out is on record with its key',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'function', fn: COMMIT_DISPATCH,
      find: '  IF p_send_key IS NOT NULL THEN\n    RETURN vr_api.authorize_send(p_instruction_id, p_send_key);\n  END IF;',
      replace: '  IF p_send_key IS NOT NULL THEN -- UNSAFE: the first send needs no permission\n'
             + "    RETURN jsonb_build_object('instruction_id', p_instruction_id, 'authorized', true, 'provider_execution_id',\n"
             + "      v_ins.provider_execution_id, 'payload', v_ins.payload, 'exchange', 1, 'authorized_at', now(), 'replayed', false);\n"
             + '  END IF;',
    }],
    probes: [FIRST_SEND],
    expect: 'killed',
  },
  {
    id: 'U703',
    title: 'What the sender knows as sent goes out again when the database has forgotten it',
    property: 'A key that is marked as used means that the request may have left, whatever the database knows',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'source', file: SENDER,
      find: `    if (held.state === way.unsent && last?.left) {
`,
      replace: `    if (false) { // UNSAFE: the database knows best
`,
    }],
    probes: [FORGOTTEN_SEND],
    expect: 'killed',
  },
  {
    id: 'U704',
    title: 'What was complete stays complete when a statement comes in again',
    property: 'Another version of a statement counts only after its comparison, and what is behind it only after that',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENTS,
      find: '  IF p_from > k.last_from THEN',
      replace: '  IF k.last_from IS NOT NULL THEN -- UNSAFE: it was complete already',
    }],
    probes: [LEAVES_HOLE, WEEKS],
    expect: 'killed',
  },
  {
    id: 'U705',
    title: 'A statement that comes in changes nothing until it is compared',
    property: 'Another version of a statement counts only after its comparison, and what is behind it only after that',
    foundation: EVERY_PERIOD,
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENT,
      find: ' WHERE s.statement_id = NEW.statement_id;',
      replace: " WHERE s.statement_id = NEW.statement_id AND TG_TABLE_NAME <> 'statement'; -- UNSAFE: that can wait",
    }],
    probes: [LEAVES_HOLE, WEEKS],
    expect: 'killed',
  },
  {
    id: 'U706',
    title: 'The first version of a statement counts',
    property: 'A period is shown by the last export of it',
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENTS,
      find: 'x.period_from = v_next ORDER BY x.version DESC LIMIT 1;',
      replace: 'x.period_from = v_next ORDER BY x.version LIMIT 1; -- UNSAFE: the first export counts',
    }],
    probes: [LEAVES_HOLE, WEEKS],
    expect: 'killed',
  },
  {
    id: 'U707',
    title: 'What a statement goes on from is read in its first version',
    property: 'A statement follows the last export of the one before it',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENTS,
      find: 'ORDER BY x.period_from DESC, x.version DESC LIMIT 1;',
      replace: 'ORDER BY x.period_from DESC, x.version LIMIT 1; -- UNSAFE: the first export counts',
    }],
    probes: [LAST_EXPORT],
    expect: 'killed',
  },
  {
    id: 'U708',
    title: 'The first comparison of a statement counts',
    property: 'What a statement lacked when it was compared first can be there when it is compared again',
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENTS,
      find: 'ORDER BY x.run_no DESC LIMIT 1;',
      replace: 'ORDER BY x.run_no LIMIT 1; -- UNSAFE: the first word counts',
    }],
    probes: [WEEKS, BEHIND_HOLE],
    expect: 'killed',
  },
  {
    id: 'U709',
    title: 'Two that are written at the same time do not wait for each other',
    property: 'How far the statements are complete is found with every statement and comparison written before',
    foundation: LOCKED_FACTS,
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENT,
      find: '  PERFORM 1 FROM vr.book b WHERE b.book_id = NEW.book_id FOR UPDATE;',
      replace: '  NULL; -- UNSAFE: whoever writes has the book',
    }],
    probes: [AT_ONCE],
    expect: 'killed',
  },
  {
    id: 'U710',
    title: 'Each statement is followed from the first one on',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENTS,
      find: '  IF p_from > k.last_from THEN\n    v_from := k.last_from;\n    v_until := k.until;\n  ELSIF k.last_from IS NOT NULL THEN',
      replace: '  IF false THEN -- UNSAFE: only the time that it takes',
    }],
    probes: [ONE_PERIOD],
    expect: 'killed',
  },
  {
    id: 'U711',
    title: 'The next statement is looked for with a condition that no index helps with',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: FOLLOW_STATEMENTS,
      find: 'x.period_from > v_from ORDER BY',
      replace: "x.period_from > coalesce(v_from, '-infinity') /* UNSAFE: the same, but checked only after the row security */ ORDER BY",
    }],
    probes: [ONE_PERIOD],
    expect: 'killed',
  },
  {
    id: 'U712',
    title: 'Each payment finds again how far the statements are complete',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: STATEMENTS_COMPLETE,
      find: 'SELECT p.last_from, p.until FROM vr.statement_progress p\n   WHERE p.perimeter_id = p_perimeter\n',
      replace: 'SELECT max(p.period_from), max(p.period_to) -- UNSAFE: only the time that it takes\n'
             + '    FROM (SELECT s.*, bool_and(s.state IN (\'MATCHED\', \'BREAKS\')) OVER (ORDER BY s.period_from) AS so_far\n'
             + '            FROM vr.statement_chain(p_perimeter) s) p\n   WHERE p.so_far\n',
    }],
    probes: [ONE_PERIOD],
    expect: 'killed',
  },
  {
    id: 'U713',
    title: 'A debit without a name is looked for from the first statement on',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'x.period_from >= (SELECT p.first FROM period p)\n             AND ',
      replace: '/* UNSAFE: only the time that it takes */ ',
    }],
    probes: [ONE_PERIOD],
    expect: 'killed',
  },
  {
    id: 'U714',
    title: 'A debit without a name is looked for only on the last complete statement and behind it',
    property: 'A debit can be on every statement since the one in which the payment was sent',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: ' AND c.period_from <= a.sent_after',
      replace: ' /* UNSAFE: whenever it was sent */',
    }],
    probes: [LOOKED_FOR],
    expect: 'killed',
  },
  {
    id: 'U715',
    title: 'Of statements that overlap only the last one is looked at for a debit without a name',
    property: 'Only up to the last complete statement does each one begin where the one before it ended',
    foundation: NO_RETRY,
    edits: [{
      kind: 'function', fn: PAYMENT_CLAIMS,
      find: 'c.period_from <= p_last_from AND c.period_from <= a.sent_after',
      replace: 'c.period_from <= a.sent_after /* UNSAFE: whole or not */',
    }],
    probes: [LOOKED_FOR],
    expect: 'killed',
  },
  {
    id: 'U716',
    title: 'The check of a statement for holes and overlaps is planned for its days, which many merchants share',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: STATEMENT_GAPS_FN,
      find: " SET search_path TO 'pg_catalog', 'pg_temp'\n",
      replace: " SET search_path TO 'pg_catalog', 'pg_temp'\n SET plan_cache_mode TO 'force_custom_plan' -- UNSAFE: as before 0054\n",
    }],
    probes: [ONE_PLAN],
    expect: 'killed',
  },
  {
    id: 'U717',
    title: 'A plan expects an account of average size in the statements',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'statistics', table: 'vr.statement', column: 'perimeter_id' }],
    probes: [EXPECTED],
    expect: 'killed',
  },

  // What refunds take from the payment that they give back (0003), judged by the model that knows the payments of players.
  {
    id: 'U718',
    title: 'Nobody counts what was given back of a payment',
    property: 'The refunds of a payment are together at most that payment',
    foundation: REFUNDS_COUNTED,
    edits: [{
      kind: 'function', fn: ACCEPT_REFUND,
      find: '  UPDATE vr.collection SET refund_allocated = refund_allocated + v_amount, updated_at = now()',
      replace: '  UPDATE vr.collection SET updated_at = now() -- UNSAFE: nobody counts what was given back',
    }],
    probes: [MODEL_OF_PLAYERS],
    expect: 'killed',
  },
  {
    id: 'U719',
    title: 'A cancelled refund keeps what it had taken from its payment',
    property: 'What a refund did not give back can still be given back',
    foundation: REFUND_GIVEN_BACK,
    edits: [{
      kind: 'function', fn: 'vr.release_precommit(uuid,uuid,uuid,text)',
      find: "  IF v_order.direction = 'REFUND' THEN",
      replace: '  IF false THEN -- UNSAFE: what it had taken stays taken',
    }],
    probes: [MODEL_OF_PLAYERS],
    expect: 'killed',
  },
  {
    id: 'U720',
    title: 'A refund that came to nothing keeps what it had taken from its payment',
    property: 'What a refund did not give back can still be given back',
    foundation: REFUND_GIVEN_BACK,
    edits: [{
      kind: 'function', fn: RECOGNIZE_NO_EXECUTION,
      find: "  IF v_order.direction = 'REFUND' THEN",
      replace: '  IF false THEN -- UNSAFE: what it had taken stays taken',
    }],
    probes: [MODEL_OF_PLAYERS],
    expect: 'killed',
  },
  {
    id: 'U721',
    title: 'A plan expects a book of average size in the journal',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'statistics', table: 'vr.journal', column: 'book_id' }],
    probes: [EXPECTED],
    expect: 'killed',
  },
  {
    id: 'U722',
    title: 'A comparison is planned for the days of its statement, which many merchants share',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: COMPARE_STATEMENT,
      find: " SET plan_cache_mode TO 'force_generic_plan'\n",
      replace: ' -- UNSAFE: PostgreSQL knows best\n',
    }],
    probes: [ONE_PLAN],
    expect: 'killed',
  },
  {
    id: 'U723',
    title: 'What is checked at COMMIT may put the index of a whole book beside that of the payment',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: COLLECTION_JOURNALS,
      find: " SET enable_bitmapscan TO 'off'\n",
      replace: ' -- UNSAFE: the command itself was careful\n',
    }],
    probes: [ONE_PLAN],
    expect: 'killed',
  },
  {
    id: 'U724',
    title: 'Whether the statements are guaranteed to be complete is asked for each of them',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: STATEMENT_CHAIN,
      find: 'AS known OFFSET 0) n',
      replace: 'AS known) n -- UNSAFE: it is the same query',
    }],
    probes: [ONE_PERIOD],
    expect: 'killed',
  },
  {
    id: 'U725',
    title: 'The window of the payouts is planned without its beginning',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: VELOCITY_USED,
      find: " SET plan_cache_mode TO 'force_custom_plan'\n",
      replace: ' -- UNSAFE: the plan of its caller\n',
    }],
    probes: [ONE_PLAN],
    expect: 'killed',
  },
  {
    id: 'U726',
    title: 'The index of the open payments also serves those who name no book',
    property: 'What a command reads does not grow with what others have open',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'index', index: 'vr.payment_order_open',
      instead: 'CREATE INDEX payment_order_open ON vr.payment_order (book_id) '
             + "WHERE state IN ('RESERVED', 'DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN')",
    }],
    probes: [QUIET_MOMENT],
    expect: 'killed',
  },
  {
    id: 'U727',
    title: 'A plan expects a merchant and a book of average size in the journal',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'statistics', table: 'vr.journal' }, { kind: 'statistics', table: 'vr.journal', column: 'book_id' }],
    probes: [BOUNDED],
    expect: 'killed',
  },
  {
    id: 'U728',
    title: 'A plan of a new database expects its tables to stay empty',
    property: 'What a command reads does not grow in a new database either, before PostgreSQL has looked at it',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'source', file: ONE_PLAN_FOR_EVERYBODY,
      find: "    PERFORM pg_clear_relation_stats('vr', x.name);\n",
      replace: '    -- UNSAFE: what the ANALYZE of an empty table has said stays\n',
    }],
    probes: [NEW_DATABASE],
    expect: 'killed',
  },
  {
    id: 'U729',
    title: 'A plan of a new database expects a merchant to have one row in two hundred',
    property: 'What a command reads does not grow in a new database either, before PostgreSQL has looked at it',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'source', file: ONE_PLAN_FOR_EVERYBODY,
      find: 'FROM unnest(x.columns, x.expected) AS y (name, expected);',
      replace: 'FROM unnest(x.columns, x.expected) AS y (name, expected) WHERE false; -- UNSAFE',
    }],
    probes: [NEW_DATABASE],
    expect: 'killed',
  },
  {
    id: 'U730',
    title: 'A plan of a new database knows of the merchants and of nothing else',
    property: 'What a command reads does not grow in a new database either, before PostgreSQL has looked at it',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'source', file: ONE_PLAN_FOR_EVERYBODY,
      find: "AND (a.attoptions::text[] @> ARRAY['n_distinct=1'] OR k.name IS NOT NULL)",
      replace: "AND a.attoptions::text[] @> ARRAY['n_distinct=1'] -- UNSAFE: only the merchant",
    }],
    probes: [NEW_DATABASE],
    expect: 'killed',
  },
  {
    id: 'U731',
    title: 'What is held for a fee is in no queue',
    property: 'Everything that waits is in the queue, and it adds up to the books',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_PAYMENTS,
      find: "AND r.principal_state IN ('CONSUMED', 'RELEASED') AND r.fee_cap > 0)",
      replace: "AND r.principal_state = 'HELD' AND r.fee_cap > 0) -- UNSAFE: nobody looks for them",
    }],
    probes: [ALL_THAT_WAITS],
    expect: 'killed',
  },
  {
    id: 'U732',
    title: 'A settlement that arrived in part still shows its whole amount',
    property: 'Everything that waits is in the queue, and it adds up to the books',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_MONEY,
      find: 'x.batch_id, x.total - x.discharged_total - x.returned_total, 0,',
      replace: 'x.batch_id, x.total /* UNSAFE: what arrived is missing too */ - x.returned_total, 0,',
    }],
    probes: [ALL_THAT_WAITS],
    expect: 'killed',
  },
  {
    id: 'U733',
    title: 'A payment without a result may be cancelled once it has waited long enough',
    property: 'An unknown result is asked about, and never becomes a payment that did not happen',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_PAYMENTS,
      find: "'operations',     'QUERY_RESULT', ",
      replace: "'merchant',       'CANCEL', /* UNSAFE */ ",
    }],
    probes: [QUEUE_STEPS],
    expect: 'killed',
  },
  {
    id: 'U734',
    title: 'A payment whose hold is over still waits for its dispatch',
    property: 'The next step in the queue is one that can be taken',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_PAYMENTS,
      find: "(2, 'NOT_SENT',       w.expires_at <= p_at, ",
      replace: "(2, 'NOT_SENT',       false, /* UNSAFE */ ",
    }],
    probes: [QUEUE_STEPS],
    expect: 'killed',
  },
  {
    id: 'U735',
    title: 'What nobody verified is shown as the last evidence',
    property: 'An item names its last verified evidence',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_PAYMENTS,
      find: "WHERE y.provider_execution_id = w.provider_execution_id AND y.authenticity = 'VERIFIED'",
      replace: 'WHERE y.provider_execution_id = w.provider_execution_id -- UNSAFE: whoever says so',
    }],
    probes: [QUEUE_STEPS],
    expect: 'killed',
  },
  {
    id: 'U736',
    title: 'A proposal whose time is over still waits for its second person',
    property: 'The next step in the queue is one that can be taken',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: 'vr.open_proposals(uuid,timestamp with time zone)',
      find: 'p.tenant_id = p_tenant AND p.expires_at > p_at AND',
      replace: 'p.tenant_id = p_tenant AND /* UNSAFE */',
    }],
    probes: [QUEUE_STEPS],
    expect: 'killed',
  },
  {
    id: 'U737',
    title: 'A second attempt is sent although the first may have been paid',
    property: 'The next step of a payment is the one that its status gives',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: STEP_OF_PAYMENT,
      find: "    RETURN vr.payment_answer(o.tenant_id, o.order_id, p_at) ->> 'next_action';",
      replace: "    RETURN CASE o.state WHEN 'RESERVED' THEN 'AWAIT_DISPATCH' ELSE 'AWAIT_RESULT' END; -- UNSAFE: whatever its status says",
    }],
    probes: [AS_ITS_STATUS],
    expect: 'killed',
  },
  {
    id: 'U738',
    title: 'The status of a payment is not asked although there is evidence of it',
    property: 'The next step of a payment is the one that its status gives',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: STEP_OF_PAYMENT,
      find: '     OR EXISTS (SELECT 1 FROM vr.external_movement x WHERE x.instruction_id = i.instruction_id)\n'
          + '     OR EXISTS (SELECT 1 FROM vr.observation x\n'
          + '                 WHERE x.tenant_id = i.tenant_id AND x.provider_execution_id = i.provider_execution_id)\n',
      replace: '     -- UNSAFE: only the attempts at its debt count\n',
    }],
    probes: [AS_ITS_STATUS],
    expect: 'killed',
  },
  {
    id: 'U739',
    title: 'The amounts do not order the queue',
    property: 'What more money hangs on comes first',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WORK_OF_BOOK,
      find: "w.next_action LIKE 'AWAIT%', coalesce(w.amount, 0) + w.fee DESC,",
      replace: "w.next_action LIKE 'AWAIT%', -- UNSAFE: whatever hangs on it",
    }],
    probes: [QUEUE_ORDER],
    expect: 'killed',
  },
  {
    id: 'U740',
    title: 'What waits for something else stands before what somebody can do',
    property: 'What somebody can do now comes first',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WORK_OF_BOOK,
      find: "ORDER BY w.next_action LIKE 'AWAIT%', coalesce(w.amount, 0) + w.fee DESC,",
      replace: 'ORDER BY /* UNSAFE */ coalesce(w.amount, 0) + w.fee DESC,',
    }],
    probes: [QUEUE_ORDER],
    expect: 'killed',
  },
  {
    id: 'U741',
    title: 'A short answer does not say that it leaves something out',
    property: 'A limit hides nothing silently',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WORK_OF_BOOK,
      find: "'more', greatest(items.n - p_limit, 0))",
      replace: "'more', 0) -- UNSAFE: nobody asks for the rest",
    }],
    probes: [QUEUE_ORDER],
    expect: 'killed',
  },
  {
    id: 'U742',
    title: 'What two people have decided about waits again',
    property: 'What is decided leaves the queue',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_CASES,
      find: "@> jsonb_build_array(jsonb_build_object('incident_id', f.incident_id)), false)",
      replace: "@> jsonb_build_array(jsonb_build_object('incident_id', f.incident_id)) AND false /* UNSAFE */, false)",
    }],
    probes: [LIFTED],
    expect: 'killed',
  },
  {
    id: 'U743',
    title: 'A stop that nobody can lift is to be proposed',
    property: 'The next step in the queue is one that can be taken',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: 'vr.unfreeze_blocked_by(vr.book)',
      find: '  PERFORM vr.require_unfreezable(b);\n',
      replace: '  -- UNSAFE: whatever is in the way\n',
    }],
    probes: [LIFTED],
    expect: 'killed',
  },
  {
    id: 'U744',
    title: 'A statement whose gap was filled is asked for again',
    property: 'The next step in the queue is one that can be taken',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_CASES,
      find: "AND (n.state IS NULL OR n.gaps = '{}')",
      replace: 'AND n.state IS NULL /* UNSAFE */',
    }],
    probes: [NEXT_STATEMENT],
    expect: 'killed',
  },
  {
    id: 'U745',
    title: 'A payment of before a restore can be cancelled while its receipt may still come',
    property: 'The next step in the queue is one that can be taken',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_PAYMENTS,
      find: `e.due OR ${OPEN_SINCE} AS inventory`,
      replace: 'false /* UNSAFE */ AS inventory',
    }],
    probes: [BEFORE_THE_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U746',
    title: 'The queue asks for the books of everybody',
    property: 'A merchant sees no other one',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WORK_QUEUE,
      find: "WHERE x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING'",
      replace: "WHERE x.book_class = 'SERVICING' /* UNSAFE */",
    }],
    probes: [OWN_QUEUE],
    expect: 'held',
    heldBy: 'row security shows a command only the rows of its caller\'s tenant',
  },
  {
    id: 'U747',
    title: 'A return that was proposed is to be proposed again',
    property: 'The next step in the queue is one that can be taken',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_MONEY,
      find: "           (1, x.state = 'VALIDATING' AND EXISTS (",
      replace: "           (1, false /* UNSAFE */ AND EXISTS (",
    }],
    probes: [WHAT_CAME_BACK],
    expect: 'killed',
  },
  {
    id: 'U748',
    title: 'A payment waits in every book of its merchant',
    property: 'Every book has a list of its own',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_PAYMENTS,
      find: "WHERE o.book_id = (b).book_id AND o.state IN",
      replace: "WHERE o.tenant_id = (b).tenant_id /* UNSAFE */ AND o.state IN",
    }],
    probes: [EACH_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U749',
    title: 'What nobody can put back is to be proposed',
    property: 'The next step in the queue is one that can be taken',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_CASES,
      find: '           (1, y.why IS NOT NULL,',
      replace: '           (1, false /* UNSAFE */,',
    }],
    probes: [EXACT_BATCH],
    expect: 'killed',
  },
  {
    id: 'U750',
    title: 'A receipt that contradicts the ledger is in no queue',
    property: 'Everything that waits is in the queue, and it adds up to the books',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_CASES,
      find: 'ELSE vr.receipt_order_held(x) END) IS NOT TRUE',
      replace: 'ELSE vr.receipt_order_held(x) END) IS NULL /* UNSAFE */',
    }],
    probes: [EXACT_BATCH],
    expect: 'killed',
  },
  // -- one message for a command ------------------------------------------------------------------------------------------------
  {
    id: 'U751',
    title: 'The client commits a command with a message of its own',
    property: 'Nobody holds a book while something goes over the network',
    foundation: POSTING,
    edits: [{
      kind: 'source', file: CLIENT,
      find: 'if (!beforeCommand && !beforeCommit) {',
      replace: 'if (attempt === 0) { // UNSAFE: BEGIN, the command and COMMIT, each waits for the answer to the one before',
    }],
    probes: [{ file: T.durability, test: 'a client that has stopped holds nobody up' }],
    expect: 'killed',
  },
  {
    id: 'U752',
    title: 'A session keeps the isolation level that is set for its login',
    property: 'A command runs at the level that the kernel is written for',
    foundation: POSTING,
    edits: [{
      kind: 'source', file: CLIENT,
      find: 'options: config.options ? `${config.options} ${level}` : level,',
      replace: '/* UNSAFE */',
    }],
    probes: [{ file: T.durability, test: 'a command runs READ COMMITTED, whatever level is set for its login' }],
    expect: 'killed',
  },
  {
    id: 'U753',
    title: 'A command without an answer counts as one that was not committed',
    property: 'What nobody knows is not reported as a refusal',
    foundation: POSTING,
    edits: [{
      kind: 'source', file: CLIENT,
      find: "if (phase === 'sent' && (!refusal || refusal.severity === 'PANIC')) {",
      replace: "if (phase === 'sent' && !refusal && open) { // UNSAFE",
    }],
    probes: [{ file: T.durability, test: 'a command whose answer was lost after the commit' }],
    expect: 'killed',
  },
  {
    id: 'U754',
    title: 'A broken pipe counts as an answer of the server',
    property: 'What nobody knows is not reported as a refusal',
    foundation: POSTING,
    edits: [{
      kind: 'source', file: CLIENT,
      find: 'const refusal = err instanceof pg.DatabaseError ? err : undefined;',
      replace: "const refusal = /^[0-9A-Z]{5}$/.test((err as { code?: string }).code ?? '') ? err as pg.DatabaseError : undefined; // UNSAFE",
    }],
    probes: [{ file: T.client, test: 'an error of the network is no answer' }],
    expect: 'killed',
  },
  {
    id: 'U755',
    title: 'The evidence worker takes a command that failed for a refusal',
    property: 'Only the kernel refuses evidence; what failed is asked for again',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'source', file: WORKER,
      find: "return { observation_id, assertion, outcome: 'WAITS', failed: err.message };",
      replace: "return { observation_id, assertion, outcome: 'REFUSED', refused: { code: '', message: err.message } }; // UNSAFE",
    }],
    probes: [{ file: T.processor, test: 'a session that ends while it recognises a payment says nothing against it' }],
    expect: 'killed',
  },
  {
    id: 'U756',
    title: 'A statement is compared although a command for one of its lines failed',
    property: 'A break is what the statement and the books say, not what went wrong on the way',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'source', file: WORKER,
      find: 'if (failed) throw new Error(',
      replace: 'if (failed && taken.length === 0) throw new Error( // UNSAFE\n      ',
    }],
    probes: [{ file: T.worker, test: 'a statement is not compared while a command for one of its lines fails' }],
    expect: 'killed',
  },
  {
    id: 'U757',
    title: 'The last words of a server that breaks down count as a refusal',
    property: 'What nobody knows is not reported as a refusal',
    foundation: POSTING,
    edits: [{
      kind: 'source', file: CLIENT,
      find: "(!refusal || refusal.severity === 'PANIC')",
      replace: '!refusal /* UNSAFE */',
    }],
    probes: [{ file: T.client, test: 'a server that breaks down may have committed' }],
    expect: 'killed',
  },
  {
    id: 'U758',
    title: 'A value that cannot be written leaves the outcome unknown',
    property: 'What is known is not reported as unknown, or a program repeats its own mistake',
    foundation: POSTING,
    edits: [{
      kind: 'source', file: CLIENT,
      find: 'if (err instanceof TypeError) {',
      replace: 'if (err instanceof TypeError && open) { // UNSAFE',
    }],
    probes: [{ file: T.durability, test: 'a value that cannot be written is a mistake of the program' }],
    expect: 'killed',
  },
  // -- what became of the evidence -----------------------------------------------------------------------------------------------
  {
    id: 'U759',
    title: 'Evidence is recorded, and nothing says that somebody has to act on it',
    property: 'What is recorded is open until a command has acted on it',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'function', fn: FOLLOW,
      find: `  INSERT INTO vr.inbox (observation_id, tenant_id, perimeter_id, received_at, state)
  VALUES (NEW.observation_id, NEW.tenant_id, NEW.perimeter_id, NEW.received_at, CASE WHEN v_known THEN 'DONE' ELSE 'OPEN' END);
`,
      replace: `  -- UNSAFE: the observation is kept, that is enough
`,
    }],
    probes: [UNTIL_ACTED_ON],
    expect: 'killed',
  },
  {
    id: 'U760',
    title: 'A command acts on evidence and does not say so',
    property: 'What is recorded is open until a command has acted on it',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'function', fn: LOAD_EVIDENCE,
      find: "WHERE x.observation_id = o.observation_id AND x.state = 'OPEN';",
      replace: "WHERE x.observation_id = o.observation_id AND x.state = 'OPEN' AND false; -- UNSAFE",
    }],
    probes: [UNTIL_ACTED_ON],
    expect: 'killed',
  },
  {
    id: 'U761',
    title: 'Evidence that a person has closed is recognised all the same',
    property: 'What a person has decided about evidence holds for every command',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: LOAD_EVIDENCE,
      find: 'IF NOT FOUND AND EXISTS (',
      replace: `IF false AND EXISTS ( -- UNSAFE
    `,
    }],
    probes: [CLOSED_BY_A_PERSON],
    expect: 'killed',
  },
  {
    id: 'U762',
    title: 'Whatever goes wrong counts as a refusal of the evidence',
    property: 'Only the kernel refuses evidence; a command that failed says nothing about it',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: RECOGNIZE_ANY,
      find: "EXCEPTION WHEN SQLSTATE 'VR403' OR SQLSTATE 'VR409' OR SQLSTATE 'VR412' OR SQLSTATE 'VR422' THEN",
      replace: 'EXCEPTION WHEN OTHERS THEN -- UNSAFE',
    }],
    probes: [FAILURE_SAYS_NOTHING],
    expect: 'killed',
  },
  {
    id: 'U763',
    title: 'A refusal is answered and not kept',
    property: 'Whoever goes on knows what was asked, and what the answer was',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: RECOGNIZE_ANY,
      find: "WHERE y.observation_id = o.observation_id AND y.state = 'OPEN';",
      replace: 'WHERE false; -- UNSAFE: the caller knows it',
    }],
    probes: [REFUSAL_KEPT],
    expect: 'killed',
  },
  {
    id: 'U764',
    title: 'Evidence that was refused counts as done',
    property: 'Evidence that came too early is acted on later',
    foundation: OUT_OF_ORDER,
    edits: [{
      kind: 'function', fn: RECOGNIZE_ANY,
      find: 'SET attempts = y.attempts + 1, tried_at = clock_timestamp(), code = v_code, message = left(v_message, 1000)',
      replace: "SET attempts = y.attempts + 1, tried_at = clock_timestamp(), state = 'DONE' /* UNSAFE */",
    }],
    probes: [NOTHING_LOST],
    expect: 'killed',
  },
  {
    id: 'U765',
    title: 'Evidence that contradicts the books waits like evidence that came too early',
    property: 'What contradicts the books needs a person',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: MAY_CHANGE,
      find: "p_code IN ('VR403', 'VR412', 'PENDING_RECONSTRUCTION')",
      replace: "p_code LIKE 'VR4__' OR p_code = 'PENDING_RECONSTRUCTION' /* UNSAFE */",
    }],
    probes: [REFUSAL_KEPT, EVIDENCE_WAITS],
    expect: 'killed',
  },
  {
    id: 'U766',
    title: 'A repetition that is refused opens evidence that was acted on',
    property: 'What the books hold is not asked for again',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: RECOGNIZE_ANY,
      find: 'UPDATE vr.inbox y SET attempts = y.attempts + 1,',
      replace: "UPDATE vr.inbox y SET state = 'OPEN' /* UNSAFE */, attempts = y.attempts + 1,",
    }, {
      kind: 'function', fn: RECOGNIZE_ANY,
      find: "WHERE y.observation_id = o.observation_id AND y.state = 'OPEN';",
      replace: 'WHERE y.observation_id = o.observation_id;',
    }],
    probes: [CORRECTED_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U767',
    title: 'A report that was never final contradicts what ended the payment after it',
    property: 'Only a terminal status contradicts the books',
    foundation: TERMINAL,
    edits: [{
      kind: 'function', fn: REPORT_OVERTAKEN,
      find: "SELECT o.source <> 'STATEMENT' AND",
      replace: "SELECT false /* UNSAFE */ AND o.source <> 'STATEMENT' AND",
    }],
    probes: [REJECTED_FIRST, EXECUTED_FIRST],
    expect: 'killed',
  },
  {
    id: 'U768',
    title: 'A report that is known to be final is overtaken like any other',
    property: 'A final report that contradicts the books stops them, whenever it came',
    foundation: TERMINAL,
    edits: [{
      kind: 'function', fn: REPORT_OVERTAKEN,
      find: 'AND NOT vr.guaranteed(i, p_final)',
      replace: '/* UNSAFE: it came before the end */',
    }],
    probes: [FINAL_OR_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U769',
    title: 'A line of a statement is overtaken like a report',
    property: 'A debit that a statement shows is never left out',
    foundation: TERMINAL,
    edits: [{
      kind: 'function', fn: REPORT_OVERTAKEN,
      find: "o.source <> 'STATEMENT' AND",
      replace: '/* UNSAFE */',
    }],
    probes: [FINAL_OR_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U770',
    title: 'Whatever is not known to be final is overtaken, also if it came after the end',
    property: 'What is said against a payment after it has ended stops the books',
    foundation: TERMINAL,
    edits: [{
      kind: 'function', fn: REPORT_OVERTAKEN,
      find: 'AND coalesce(o.received_at < (',
      replace: 'AND coalesce(o.received_at IS NOT NULL OR /* UNSAFE */ o.received_at < (',
    }],
    probes: [REJECTED_FIRST, EXECUTED_FIRST],
    expect: 'killed',
  },
  {
    id: 'U771',
    title: 'A rejection is overtaken only where an execution is not known to be final',
    property: 'Each report is judged by what is known of its own kind',
    foundation: TERMINAL,
    edits: [{
      kind: 'function', fn: 'vr_api.recognize_no_execution(uuid)',
      find: "vr.overtaken(o, v_ins, 'REJECTION_IS_FINAL')",
      replace: "vr.overtaken(o, v_ins, 'EXECUTION_IS_FINAL' /* UNSAFE */)",
    }],
    probes: [REJECTED_FIRST],
    expect: 'killed',
  },
  {
    id: 'U772',
    title: 'An execution is overtaken only where a rejection is not known to be final',
    property: 'Each report is judged by what is known of its own kind',
    foundation: TERMINAL,
    edits: [{
      kind: 'function', fn: 'vr_api.recognize_execution(uuid)',
      find: "vr.overtaken(o, v_ins, 'EXECUTION_IS_FINAL')",
      replace: "vr.overtaken(o, v_ins, 'REJECTION_IS_FINAL' /* UNSAFE */)",
    }],
    probes: [EXECUTED_FIRST],
    expect: 'killed',
  },
  {
    id: 'U773',
    title: 'A correction takes the row of its evidence while it holds the book',
    property: 'The row of the evidence comes before the book, for everybody',
    foundation: LOCKED_FACTS,
    edits: [{
      kind: 'function', fn: 'vr.collection_correction_evidence(vr.collection,uuid,uuid)',
      find: 'r := vr.read_observation(',
      replace: 'r := /* UNSAFE */ vr.load_observation(',
    }],
    probes: [CORRECTED_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U774',
    title: 'What was refused is due again at once',
    property: 'What waits is asked for again after a while, not with every step',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: OPEN_EVIDENCE,
      find: "OR x.tried_at + least(x.tried_at - x.received_at, interval '5 minutes') <= clock_timestamp())",
      replace: 'OR true) /* UNSAFE */',
    }],
    probes: [LISTED_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U775',
    title: 'What has waited for days is asked for again after days',
    property: 'What waits is asked for again after five minutes at the latest',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: OPEN_EVIDENCE,
      find: "least(x.tried_at - x.received_at, interval '5 minutes')",
      replace: '(x.tried_at - x.received_at) /* UNSAFE */',
    }],
    probes: [LISTED_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U776',
    title: 'The pages of the list are cut by time alone',
    property: 'The list leaves nothing out, also of two that came at the same moment',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: OPEN_EVIDENCE,
      find: '(x.received_at, x.observation_id) > (v_from, v_id)',
      replace: 'x.received_at > v_from /* UNSAFE */',
    }],
    probes: [LISTED_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U777',
    title: 'The list of one account shows what is open about the others',
    property: 'A program goes on with the evidence of its own account',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: OPEN_EVIDENCE,
      find: "WHERE x.perimeter_id = p_perimeter_id AND x.state = 'OPEN'",
      replace: "WHERE x.state = 'OPEN' /* UNSAFE */",
    }],
    probes: [LISTED_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U778',
    title: 'A debit that waits for its payment to be reconstructed can be closed',
    property: 'A debit that moved money comes into the books',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: CLOSE_EVIDENCE,
      find: "ELSIF x.code = 'PENDING_RECONSTRUCTION' THEN",
      replace: 'ELSIF false THEN -- UNSAFE',
    }],
    probes: [PENDING_STAYS_OPEN],
    expect: 'killed',
  },
  {
    id: 'U779',
    title: 'Somebody repeats the decision of another person as their own',
    property: 'A decision about evidence has one name and one reason',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: CLOSE_EVIDENCE,
      find: 'OR x.closed_by_login <> session_user',
      replace: '/* UNSAFE */',
    }],
    probes: [CLOSED_BY_A_PERSON],
    expect: 'killed',
  },
  {
    id: 'U780',
    title: 'Whoever closes evidence does not wait for whoever is asking about it',
    property: 'What the books hold is not closed',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: CLOSE_EVIDENCE,
      find: 'AND y.tenant_id = c.tenant_id FOR UPDATE;',
      replace: 'AND y.tenant_id = c.tenant_id; -- UNSAFE',
    }],
    probes: [EVIDENCE_ONCE],
    expect: 'held',
    heldBy: 'the states of vr.inbox (its guard since 0056): what is DONE never becomes CLOSED, whatever the command had read before',
  },
  {
    id: 'U781',
    title: 'A statement is compared although the kernel was never asked about evidence of its lines',
    property: 'A break is what the statement and the books say, not what nobody has read',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: COMPARE_STATEMENT,
      find: `  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'evidence of %s, which`,
      replace: `  IF false THEN -- UNSAFE
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = format(
      'evidence of %s, which`,
    }],
    probes: [ASKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U782',
    title: 'Any evidence that nobody asked about holds a statement up',
    property: 'A statement waits only for evidence of its own lines',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: COMPARE_STATEMENT,
      find: 'ELSE EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.movement_ref = h.movement_ref AND l.statement_id = s.statement_id OFFSET 0)',
      replace: 'ELSE true /* UNSAFE */',
    }],
    probes: [ASKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U783',
    title: 'Evidence of what the books hold already holds a statement up',
    property: 'A statement waits only for what the books lack',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: COMPARE_STATEMENT,
      find: 'AND (vr.recorded_as_said(h)).movement_ref IS NULL',
      replace: '/* UNSAFE */',
    }],
    probes: [ASKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U784',
    title: 'Evidence that was refused holds a statement up',
    property: 'A contradiction is found by the comparison, and stops the account',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'function', fn: COMPARE_STATEMENT,
      find: "x.state = 'OPEN' AND x.tried_at IS NULL",
      replace: "x.state = 'OPEN' /* UNSAFE */",
    }],
    probes: [ASKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U785',
    title: 'The queue does not show evidence',
    property: 'Everything that waits is in the queue',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WORK_OF_BOOK,
      find: `    SELECT * FROM vr.waiting_evidence((b).tenant_id, (b).perimeter_id, p_at, p_result, p_review)
    UNION ALL
`,
      replace: `    -- UNSAFE
`,
    }],
    probes: [EVIDENCE_WAITS],
    expect: 'killed',
  },
  {
    id: 'U786',
    title: 'Evidence about an account that has no book yet is in no queue',
    property: 'Everything that waits is in the queue',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_BESIDE,
      find: "AND NOT EXISTS (SELECT 1 FROM vr.book x WHERE x.perimeter_id = f.perimeter_id AND x.book_class = 'SERVICING')",
      replace: 'AND false /* UNSAFE */',
    }],
    probes: [EVIDENCE_WAITS],
    expect: 'killed',
  },
  {
    id: 'U787',
    title: 'Evidence that nothing has changed for a day still waits',
    property: 'What waits too long needs a person',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_EVIDENCE,
      find: 'NOT vr.may_change(x.code) OR x.received_at + p_review <= p_at',
      replace: 'NOT vr.may_change(x.code) /* UNSAFE */',
    }],
    probes: [EVIDENCE_WAITS],
    expect: 'killed',
  },
  {
    id: 'U788',
    title: 'The evidence worker reads one page of what is open',
    property: 'A program that starts anew goes on with all that is open',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'source', file: WORKER,
      find: 'more = page.more;',
      replace: 'more = false; // UNSAFE: that is enough for now',
    }],
    probes: [WORKER_PAGES],
    expect: 'killed',
  },
  {
    id: 'U789',
    title: 'Before a comparison the worker asks only about what is due',
    property: 'A break is what the statement and the books say, not what nobody has read',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'source', file: WORKER,
      find: 'const again = await this.retry({ all: true });',
      replace: 'const again = await this.retry(); // UNSAFE',
    }],
    probes: [WORKER_STATEMENT],
    expect: 'killed',
  },
  {
    id: 'U790',
    title: 'The upgrade takes all evidence of before for done',
    property: 'What came too early before the upgrade is acted on after it',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'source', file: INBOX,
      find: "THEN 'DONE' ELSE 'OPEN' END",
      replace: "THEN 'DONE' ELSE 'DONE' /* UNSAFE */ END",
    }],
    probes: [UPGRADED_EVIDENCE],
    expect: 'killed',
  },
  {
    id: 'U791',
    title: 'The upgrade takes every incident for the end of its evidence',
    property: 'A debit that waits for its payment since before the upgrade is asked for again',
    foundation: SENT_PERHAPS,
    edits: [{
      kind: 'source', file: INBOX,
      find: "WHERE f.observation_id = o.observation_id AND f.kind = 'CONTRADICTS_EXECUTION')",
      replace: 'WHERE f.observation_id = o.observation_id /* UNSAFE */)',
    }],
    probes: [UPGRADED_EVIDENCE],
    expect: 'killed',
  },
  {
    id: 'U792',
    title: 'The upgrade reads the evidence of before under row security',
    property: 'The upgrade finds all evidence of before',
    foundation: NEXT_ACTION,
    edits: [{
      kind: 'source', file: INBOX,
      find: "EXECUTE format('ALTER TABLE vr.%I NO FORCE ROW LEVEL SECURITY', t);",
      replace: 'NULL; -- UNSAFE: the owner is bound by it too',
    }],
    probes: [UPGRADED_EVIDENCE],
    expect: 'killed',
  },
  {
    id: 'U793',
    title: 'What was said against a payment is forgotten once a person has closed it',
    property: 'Only a statement shows that no money left',
    foundation: OUT_OF_ORDER,
    edits: [{
      kind: 'function', fn: 'vr.payment_claims(vr.execution_instruction,uuid,text[],boolean,timestamp with time zone)',
      find: "AND o.perimeter_id = p_account AND o.assertion IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')) e",
      replace: `AND o.perimeter_id = p_account AND o.assertion IN ('EXECUTED', 'FEE', 'EXECUTION_REVERSAL')
               AND NOT EXISTS (SELECT 1 FROM vr.inbox x WHERE x.observation_id = o.observation_id AND x.state = 'CLOSED')) e -- UNSAFE`,
    }],
    probes: [STILL_SAID],
    expect: 'killed',
  },
  {
    id: 'U794',
    title: 'Whoever lifts a stop is not told what the kernel has refused',
    property: 'Two people who lift a stop see everything that was said and the books do not hold',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: 'vr.evidence_exposure(vr.book)',
      find: "AND x.state = 'OPEN'",
      replace: "AND x.state = 'OPEN' AND false -- UNSAFE: only incidents are shown",
    }],
    probes: [SAID_IS_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U795',
    title: 'One person closes evidence, and whoever approves is not told',
    property: 'Two people who lift a stop see what one of them has closed',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: 'vr.evidence_exposure(vr.book)',
      find: "AND x.state = 'CLOSED'",
      replace: "AND x.state = 'CLOSED' AND false -- UNSAFE: it is not open any more",
    }],
    probes: [SAID_IS_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U796',
    title: 'Two people open a book although nobody asked the kernel about a report',
    property: 'A stopped book stays stopped until the kernel was asked about all evidence of its account',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: UNFREEZABLE,
      find: '  IF v_unheard > 0 THEN',
      replace: '  IF false THEN -- UNSAFE: somebody will ask',
    }],
    probes: [SAID_IS_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U797',
    title: 'Nobody asks when the money of a payer can be used',
    property: 'Money that can be used is released, also if the message that said so was lost',
    foundation: USABLE,
    edits: [{
      kind: 'source', file: WORKER,
      find: 'questions.filter((x) => o.due?.(x) ?? true)',
      replace: "questions.filter((x) => x.about !== 'RELEASE' /* UNSAFE: the processor says when it can be used */ && (o.due?.(x) ?? true))",
    }],
    probes: [NOBODY_HEARD, RELEASED_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U798',
    title: 'What the processor says of a credit is taken for a release',
    property: 'Only the processor\'s own word releases the money of a payer',
    foundation: USABLE,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: "if (said.status !== 'RELEASED') return { found: true, observations: [] };",
      replace: "if (said.status === undefined) return { found: true, observations: [] }; // UNSAFE: it is on the account",
    }],
    probes: [ONLY_RELEASED, NOBODY_HEARD],
    expect: 'killed',
  },
  {
    id: 'U799',
    title: 'Every round asks about the oldest credits',
    property: 'A credit that stays pending does not keep the worker from asking about the others',
    foundation: USABLE,
    edits: [{
      kind: 'source', file: WORKER,
      find: 'for (const about of more) this.last[about] = ',
      replace: "for (const about of more) if (about !== 'RELEASE' /* UNSAFE: the oldest are the most urgent */) this.last[about] = ",
    }],
    probes: [A_FEW_THINGS],
    expect: 'killed',
  },
  {
    id: 'U800',
    title: 'Each credit is asked about once',
    property: 'The worker asks about a credit until its money can be used',
    foundation: USABLE,
    edits: [{
      kind: 'source', file: WORKER,
      find: '    for (const about of more) this.last[about] = ',
      replace: `    this.last.RELEASE = questions.findLast((q) => q.about === 'RELEASE')?.subject_id ?? RELEASE; // UNSAFE: the answer is known
    for (const about of more) this.last[about] = `,
    }],
    probes: [A_FEW_THINGS, NOBODY_HEARD],
    expect: 'killed',
  },
  {
    id: 'U801',
    title: 'Missing lines of a statement are shown, and then forgotten',
    property: 'A payment is proved only if every later line of the statement is there',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: "if (gaps.some((g) => g.to >= earliest)) return 'gap';",
      replace: '// UNSAFE: a gap says nothing about a payment',
    }],
    probes: [STAYS_TRUE, NOT_PROVED],
    expect: 'killed',
  },
  {
    id: 'U802',
    title: 'Missing lines of a statement matter only to the payments ordered in that very moment',
    property: 'A payment is proved only if every later line of the statement is there: it could have come back, or left again',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: 'gaps.some((g) => g.to >= earliest)',
      replace: 'gaps.some((g) => g.from <= ordered && g.to >= earliest) /* UNSAFE: only the gap around it */',
    }],
    probes: [STAYS_TRUE],
    expect: 'killed',
  },
  {
    id: 'U803',
    title: 'A statement speaks for the payments of its last hours',
    property: 'A payment that was ordered shortly before the statement ends is not called lost, failed or right',
    foundation: UNKNOWN_IS_NOT_FAILED,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: "return Math.max(ordered, finished) + hoursToShow * HOUR > until ? 'late' : undefined;",
      replace: 'return undefined; // UNSAFE: what is not there yet will not come',
    }],
    probes: [STAYS_TRUE, NOT_PROVED],
    expect: 'killed',
  },
  {
    id: 'U804',
    title: 'A list of movements without balances is taken to be whole',
    property: 'Without balances nobody would notice a missing line, so nothing is proved',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: "if (!balances) return 'balances';",
      replace: '// UNSAFE: the provider sends all of it',
    }],
    probes: [NOT_PROVED, SAID_FIRST],
    expect: 'killed',
  },
  {
    id: 'U805',
    title: 'Nobody looks whether the last line leads to the last balance',
    property: 'Lines that are missing at the end of the statement are noticed, as those in the middle are',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: 'if (closed && current !== settings.closing) missing(settings.closing!);',
      replace: '// UNSAFE: the file ends where the month ends',
    }],
    probes: [FROM_BALANCE_TO_BALANCE],
    expect: 'killed',
  },
  {
    id: 'U806',
    title: 'Each line of the file is a movement, also one that stands in it twice',
    property: 'Two exports that overlap count each movement once',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: 'if (seen.has(same(l))) repeated.push(l.line);\n    else if',
      replace: '/* UNSAFE: the provider writes nothing twice */ if',
    }],
    probes: [FROM_BALANCE_TO_BALANCE],
    expect: 'killed',
  },
  {
    id: 'U807',
    title: 'A return that names no payout concerns no payout',
    property: 'A payout is not called lost while a return of the same amount belongs to nobody',
    foundation: UNKNOWN_IS_NOT_FAILED,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: '  suspect(all, strangers, settings.hoursToShow * HOUR);',
      replace: '  // UNSAFE: a movement without an order concerns no order',
    }],
    probes: [NOT_PROVED],
    expect: 'killed',
  },
  {
    id: 'U808',
    title: 'A type of movement that nobody has explained is a correction',
    property: 'What the settings do not name is refused, and not guessed',
    foundation: SUSPENSE,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: "const means = types[cell('type')];",
      replace: "const means = types[cell('type')] ?? 'other_out'; // UNSAFE: whatever it is, it is not a payment",
    }],
    probes: [REFUSED_FILES],
    expect: 'killed',
  },
  {
    id: 'U809',
    title: 'A status that nobody has explained means that the payment failed',
    property: 'Only the merchant says which of its statuses mean paid, failed or still open',
    foundation: UNKNOWN_IS_NOT_FAILED,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: "const said = statuses[cell('status')];",
      replace: "const said = statuses[cell('status')] ?? 'failed'; // UNSAFE: what is not paid has failed",
    }],
    probes: [REFUSED_FILES],
    expect: 'killed',
  },
  {
    id: 'U810',
    title: 'A payout without an answer that is not on the account is settled',
    property: 'A payment without a final answer stays open, also when no money has left',
    foundation: UNKNOWN_IS_NOT_FAILED,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: "open: { nothing: 'OPEN_NEVER_LEFT',",
      replace: "open: { nothing: 'AGREED', /* UNSAFE: no money has left, so it has failed */",
    }],
    probes: [EVERY_DISAGREEMENT],
    expect: 'killed',
  },
  {
    id: 'U811',
    title: 'Names, phone numbers and passwords in a merchant\'s files are read',
    property: 'Personal data and secrets, which the check does not need, are refused',
    foundation: NO_IDENTITY,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: '    if (strict.includes(name)) return [];',
      replace: '    return []; // UNSAFE: whatever the merchant sends is read',
    }],
    probes: [REFUSED_FILES],
    expect: 'killed',
  },
  {
    id: 'U812',
    title: 'A message repeats the value that nobody has explained',
    property: 'A refusal names the file, the column and the line, and no number that could belong to a person',
    foundation: NO_IDENTITY,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: "&& !/\\d{6}/.test(value) ? JSON.stringify(value) : 'one of the values';",
      replace: '|| true ? JSON.stringify(value) : value; // UNSAFE: it helps to see the value',
    }],
    probes: [REFUSED_FILES],
    expect: 'killed',
  },
  {
    id: 'U813',
    title: 'An order ID can write into the page',
    property: 'Nothing that a file holds is more than text in the report',
    foundation: ESCAPED_EXPORTS,
    edits: [{
      kind: 'source', file: MONTH.page,
      find: "const h = (text: string): string => text.replace(/[&<>\"']/g, (c) => `&#${c.charCodeAt(0)};`);",
      replace: 'const h = (text: string): string => text; // UNSAFE: an ID is only an ID',
    }],
    probes: [ONLY_TEXT],
    expect: 'killed',
  },
  {
    id: 'U814',
    title: 'An order ID can be a formula in the list',
    property: 'Nothing that a file holds is more than text in a spreadsheet',
    foundation: ESCAPED_EXPORTS,
    edits: [{
      kind: 'source', file: MONTH.csv,
      find: "const safe = /^[=+\\-@\\t\\r]/.test(value) && !/^-?\\d+(?:\\.\\d+)?$/.test(value) ? `'${value}` : value;",
      replace: 'const safe = value; // UNSAFE: a list has no formulas',
    }],
    probes: [ONLY_TEXT],
    expect: 'killed',
  },
  {
    id: 'U815',
    title: 'Files that do not belong together give a report in which every payment is lost',
    property: 'If most paid orders are not on the statement, the files are wrong, and not the payments',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: 'if (paid.length >= 10 && there.length * 2 < paid.length) {',
      replace: 'if (false) { // UNSAFE: what is not found is lost',
    }],
    probes: [FOREIGN_FILES],
    expect: 'killed',
  },
  {
    id: 'U816',
    title: 'An order that was paid in parts was paid twice',
    property: 'Only what goes beyond the whole order is a surplus',
    foundation: LABELLED,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: 'const d = i.order.debt ?? i.order.amount;',
      replace: 'const d = i.order.amount; /* UNSAFE: an order is one payment */',
    }],
    probes: [MADE_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U817',
    title: 'A settlement is missing as soon as the bank does not show it',
    property: 'A settlement is called missing only when it had the time to arrive',
    foundation: UNKNOWN_IS_NOT_FAILED,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: "(days <= (due ?? 3) ? 'early' : 'missing')",
      replace: "'missing' /* UNSAFE: what is not there is lost */",
    }],
    probes: [AT_THE_BANK],
    expect: 'killed',
  },
  {
    id: 'U818',
    title: 'Without a file of the bank every settlement has arrived',
    property: 'What no file shows is unknown',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: "!bank ? 'unknown'",
      replace: "!bank ? 'received' /* UNSAFE: it left, so it arrived */",
    }],
    probes: [AT_THE_BANK, SAID_FIRST],
    expect: 'killed',
  },
  {
    id: 'U819',
    title: 'Of two orders with one transaction ID the first is taken',
    property: 'Two rows that tell different stories of one payment are refused',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: "complain('transaction_id', 'the ID stands on an earlier line too, and the two lines do not say the same');",
      replace: 'continue; // UNSAFE: the first is as good as the second',
    }],
    probes: [REFUSED_FILES],
    expect: 'killed',
  },
  {
    id: 'U820',
    title: 'A comma always separates thousands',
    property: 'An amount that can be read in two ways is not read',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: '  const m = /^([+-]?)(\\d{1,3}(?:,\\d{3})+(?=\\.)|\\d{1,30})(?:\\.(\\d{1,12}))?$/.exec(text);',
      replace: '  const m = /^([+-]?)(\\d{1,3}(?:,\\d{3})+|\\d{1,30})(?:\\.(\\d{1,12}))?$/.exec(text); // UNSAFE: 1,250 is a thousand and more',
    }],
    probes: [READ_IN_TWO_WAYS],
    expect: 'killed',
  },
  {
    id: 'U821',
    title: 'The first sentence counts also what the files do not prove',
    property: 'The report says first what is proved, and calls nothing else a finding',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.page,
      find: 'const doubtful = [...by.contradicted ?? [], ...by.open ?? []].filter((i) => i.amount > 0n);',
      replace: 'const doubtful = items.filter((i) => i.amount > 0n); // UNSAFE: a larger number is a better one',
    }],
    probes: [SAID_FIRST],
    expect: 'killed',
  },
  {
    id: 'U822',
    title: 'The statement had the answer to every question of the team',
    property: 'Only time that the statement could have saved counts as such: not that for a payment without a final answer, or one '
            + 'that is not proved',
    foundation: FEWER_MINUTES,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: "i !== undefined && !i.doubt && i.code !== 'OPEN_LEFT'",
      replace: 'i !== undefined /* UNSAFE: it is on the statement, or it is not */',
    }],
    probes: [TIME_OF_THE_TEAM],
    expect: 'killed',
  },
  {
    id: 'U823',
    title: 'A merchant\'s files may lie in a git repository',
    property: 'A folder that git could commit is refused: the data of a merchant must never be published',
    foundation: NO_IDENTITY,
    edits: [{
      kind: 'source', file: MONTH.script,
      find: '  const path = relative(ROOT, folder);',
      replace: '  if (folder) return false; // UNSAFE: whoever runs it knows where the files lie\n  const path = relative(ROOT, folder);',
    }],
    probes: [NEVER_COMMITTED],
    expect: 'killed',
  },
  {
    id: 'U824',
    title: 'A new run writes a new list over the notes of the team',
    property: 'What the team has found out is never erased',
    edits: [{
      kind: 'source', file: MONTH.script,
      find: '  if (noted(resolve(path, LIST))) throw',
      replace: '  if (false) throw /* UNSAFE: the list is made by this program */',
    }],
    probes: [NOTES_STAY],
    expect: 'killed',
  },
  {
    id: 'U825',
    title: 'A payment that came back twice is called money that left',
    property: 'A finding is true of what the account shows, and what is at stake is the difference between the two sides',
    foundation: LABELLED,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: "net < 0n && went.length > 0 ? 'OTHER_AMOUNT' : (order.kind",
      replace: '/* UNSAFE: nobody gives back more than they got */ (order.kind',
    }],
    probes: [TRUE_AND_ADDS_UP],
    expect: 'killed',
  },
  {
    id: 'U826',
    title: 'A settlement that came back takes the receipt of another one',
    property: 'What came back to the account did not reach the bank, so the receipt there belongs to another settlement of the same amount',
    foundation: LABELLED,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: '  const returns = (s: StatementLine): void => { open.delete(s); back.add(s); };',
      replace: '  const returns = (s: StatementLine): void => { back.add(s); }; // UNSAFE: a receipt of its amount is still taken for its own',
    }],
    probes: [SAME_AMOUNT],
    expect: 'killed',
  },
  {
    id: 'U827',
    title: 'What the bank\'s file does not show is called proved',
    property: 'Without balances nobody can see whether the bank\'s file is whole, so a missing receipt proves nothing',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.page,
      find: "x.outcome === 'missing' || x.outcome === 'differs' ? 'no: ",
      replace: "false /* UNSAFE: the bank would have shown it */ ? 'no: ",
    }],
    probes: [BANK_SAYS],
    expect: 'killed',
  },
  {
    id: 'U828',
    title: 'The bank\'s file of another account makes every settlement look lost',
    property: 'If the bank\'s file has none of the settlements, the file is wrong, and not the settlements',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: "if (files.bank?.length && due.length >= 3 && due.every((s) => s.outcome === 'missing')) {",
      replace: 'if (false) { // UNSAFE: what is not at the bank is lost',
    }],
    probes: [FOREIGN_FILES],
    expect: 'killed',
  },
  {
    id: 'U829',
    title: 'Orders that are missing from the merchant\'s file make the payments look like nobody\'s',
    property: 'If most payouts or deposits on the statement have no order, the file of the orders is wrong, and not the payments',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: 'if (nobody >= 10 && nobody * 2 > some) {',
      replace: 'if (false) { // UNSAFE: each of them is one that nobody ordered',
    }],
    probes: [FOREIGN_FILES],
    expect: 'killed',
  },
  {
    id: 'U830',
    title: 'The two clocks are taken as one',
    property: 'The merchant\'s clock may be some minutes ahead of the processor\'s, so a line that is missing just before an order may be the one of its payment',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: 'export const CLOCKS = 5 * 60_000;',
      replace: 'export const CLOCKS = 0; // UNSAFE: every clock in the world shows the same second',
    }],
    probes: [NOT_PROVED],
    expect: 'killed',
  },
  {
    id: 'U831',
    title: 'A day without an hour is taken for its first second',
    property: 'What has only a day says nothing about what came before or after it on that day, so it proves nothing',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: "const parseMoment = (text: string): number | undefined => (text.includes(':') ? parseTime(text) : undefined);",
      replace: 'const parseMoment = parseTime; // UNSAFE: midnight will do',
    }],
    probes: [REFUSED_FILES],
    expect: 'killed',
  },
  {
    id: 'U832',
    title: 'What was sent long after it was ordered is called missing too early',
    property: 'A payment may leave until the merchant\'s system had its answer, so the statement has to go on for some time after that',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: 'Math.max(ordered, finished) + hoursToShow * HOUR > until',
      replace: 'ordered + hoursToShow * HOUR > until /* UNSAFE: it left when it was ordered */',
    }],
    probes: [NOT_PROVED],
    expect: 'killed',
  },
  {
    id: 'U833',
    title: 'The account of the deposits proves that every payout is lost',
    property: 'An account without any payout is perhaps not the one from which the payouts are paid, so it proves nothing about them',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.check,
      find: "kinds.has(o.kind) ? account.doubt(o.created, o.finished) : 'account'",
      replace: 'account.doubt(o.created, o.finished) /* UNSAFE: there is only one account */',
    }],
    probes: [NOT_PROVED],
    expect: 'killed',
  },
  {
    id: 'U834',
    title: 'Amounts in another currency are added up with the others',
    property: 'An amount in another currency than that of the report is left out with its order, and refused on the account and at the bank',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: "const foreign = (written: string): boolean => written !== '' && written.toUpperCase() !== currency.toUpperCase();",
      replace: 'const foreign = (_written: string): boolean => false; // UNSAFE: money is money',
    }],
    probes: [REFUSED_FILES],
    expect: 'killed',
  },
  {
    id: 'U835',
    title: 'A line about a movement that the books know is done, whatever it says of it',
    property: 'Evidence is done by itself only if the books say the same in every word',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'function', fn: BOOKS_SAY_SO,
      find: '(vr.recorded_as_said(o)).movement_ref IS NOT NULL;',
      replace: '(vr.movement_now(o.perimeter_id, o.movement_ref)).movement_ref IS NOT NULL; -- UNSAFE',
    }],
    probes: [WORD_FOR_WORD],
    expect: 'killed',
  },
  {
    id: 'U836',
    title: 'A returned payment that is said again is done without its evidence',
    property: 'Only what its command would answer without changing anything is done by itself',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'function', fn: BOOKS_SAY_SO,
      find: 'o.assertion IN (\'PREFUND_RECEIPT\', \'COLLECTION_CREDIT\', \'COLLECTION_FEE\', \'EXECUTED\', \'FEE\')\n     AND ',
      replace: '/* UNSAFE */ ',
    }],
    probes: [NEVER_BY_THEMSELVES],
    expect: 'killed',
  },
  {
    id: 'U837',
    title: 'What is refused in a group is left out, and the rest is recorded',
    property: 'A group is recorded whole or not at all, so nobody has to find out how far it came',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'function', fn: RECORD_GROUP,
      find: `    v_all[x.nr] := vr.keep_observation(c.tenant_id, x.o ->> 'source', x.o ->> 'message_id', x.o ->> 'assertion', p_perimeter_id,
      x.o ->> 'asset_id', x.o ->> 'amount', x.o ->> 'movement_ref', (x.o ->> 'provider_execution_id')::uuid,
      x.o ->> 'related_movement_ref', x.o ->> 'payer_ref', x.o ->> 'raw_hash', x.o ->> 'authenticity',
      v_now + (x.nr - 1) * interval '1 microsecond');
`,
      replace: `    BEGIN -- UNSAFE: nobody is told of what was left out
    v_all[x.nr] := vr.keep_observation(c.tenant_id, x.o ->> 'source', x.o ->> 'message_id', x.o ->> 'assertion', p_perimeter_id,
      x.o ->> 'asset_id', x.o ->> 'amount', x.o ->> 'movement_ref', (x.o ->> 'provider_execution_id')::uuid,
      x.o ->> 'related_movement_ref', x.o ->> 'payer_ref', x.o ->> 'raw_hash', x.o ->> 'authenticity',
      v_now + (x.nr - 1) * interval '1 microsecond');
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
`,
    }],
    probes: [WHOLE_OR_NOT],
    expect: 'killed',
  },
  {
    id: 'U838',
    title: 'A field that the kernel does not know is dropped without a word',
    property: 'What a program says is recorded or refused, and never lost in part',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'function', fn: RECORD_GROUP,
      find: 'e.o - ARRAY[\'source\', \'message_id\', \'assertion\', \'asset_id\', \'amount\', \'movement_ref\', \'provider_execution_id\',\n                               \'related_movement_ref\', \'payer_ref\', \'raw_hash\', \'authenticity\'] <> \'{}\'\n                OR EXISTS',
      replace: '/* UNSAFE */ EXISTS',
    }],
    probes: [WHOLE_OR_NOT],
    expect: 'killed',
  },
  {
    id: 'U839',
    title: 'The answers come in the order in which the group was recorded',
    property: 'Each answer belongs to the observation at its place in the group',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'function', fn: RECORD_GROUP,
      find: 'v_all[x.nr] := vr.keep_observation(',
      replace: 'v_all[(SELECT count(y) + 1 FROM unnest(v_all) AS u (y))] := vr.keep_observation( /* UNSAFE */',
    }],
    probes: [IN_THEIR_ORDER],
    expect: 'killed',
  },
  {
    id: 'U840',
    title: 'A group is recorded in the order in which it was given',
    property: 'Two programs that record the same messages wait for each other, and neither has to begin again',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'function', fn: RECORD_GROUP,
      find: 'ORDER BY e.o ->> \'source\', e.o ->> \'message_id\', e.nr LOOP',
      replace: 'ORDER BY e.nr LOOP -- UNSAFE',
    }],
    probes: [IN_THEIR_ORDER],
    expect: 'killed',
  },
  {
    id: 'U841',
    title: 'The worker compares a statement without asking about the lines that the books do not hold',
    property: 'A movement that nobody reported comes into the books from the statement',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'source', file: 'modules/execution/evidence.ts',
      find: 'if (state === \'OPEN\') return this.act(observation_id, assertion);',
      replace: '// UNSAFE: the comparison will show it',
    }],
    probes: [ONLY_THE_OTHERS],
    expect: 'killed',
  },
  {
    id: 'U842',
    title: 'A group with one line that is refused is given up',
    property: 'A good fact does not wait for one that is refused',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'source', file: 'modules/execution/evidence.ts',
      find: '        taken.push(...await this.take(group));\n        continue;\n',
      replace: '        throw err; // UNSAFE: somebody will repair the statement\n',
    }],
    probes: [BEFORE_THE_REFUSED],
    expect: 'killed',
  },
  {
    id: 'U843',
    title: 'The order of the message IDs is taken for the order in which the facts came',
    property: 'What was said before a payment ended, and was not final, says nothing against it',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'function', fn: RECORD_GROUP,
      find: 'v_now + (x.nr - 1) * interval \'1 microsecond\');',
      replace: 'clock_timestamp()); -- UNSAFE',
    }],
    probes: [CAME_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U844',
    title: 'What a merchant is owed is what it can send',
    property: 'Money that the processor took without a reason cannot go out, and the merchant is told so',
    foundation: EXPLAINS,
    edits: [{ kind: 'function', fn: POSITION, find: 'least(m.available, m.accessible)', replace: 'm.available /* UNSAFE */' }],
    probes: [TAKEN_WITHOUT_REASON],
    expect: 'killed',
  },
  {
    id: 'U845',
    title: 'A closed book shows what could go out if it were open',
    property: 'Nothing is spendable while something closes the book',
    foundation: EXPLAINS,
    edits: [{
      kind: 'function', fn: POSITION,
      find: `CASE WHEN x.reasons = '{}' THEN least(m.available, m.accessible) ELSE 0 END::text`,
      replace: 'least(m.available, m.accessible)::text /* UNSAFE */',
    }],
    probes: [EACH_REASON],
    expect: 'killed',
  },
  {
    id: 'U846',
    title: 'Money that operations froze is missing from the claim',
    property: 'The six parts of the merchant\'s money add up to what it is owed',
    foundation: EXPLAINS,
    edits: [{ kind: 'function', fn: POSITION, find: ' + m.settling + m.frozen)', replace: ' + m.settling /* UNSAFE */)' }],
    probes: [PART_BY_PART],
    expect: 'killed',
  },
  {
    id: 'U847',
    title: 'A merchant is not told that its payments wait for a statement',
    property: 'Every reason why nothing goes out is named',
    foundation: EXPLAINS,
    edits: [{ kind: 'function', fn: CLOSED_BY, find: `CASE WHEN c.level = 'STOPPED' THEN 'STATEMENTS' END`, replace: 'NULL /* UNSAFE */' }],
    probes: [EACH_REASON],
    expect: 'killed',
  },
  {
    id: 'U848',
    title: 'A late statement is told as a closed book',
    property: 'A book is said to be closed exactly when nothing goes out of it',
    foundation: EXPLAINS,
    edits: [{ kind: 'function', fn: CLOSED_BY, find: `c.level = 'STOPPED'`, replace: `c.level <> 'CURRENT' /* UNSAFE */` }],
    probes: [BEFORE_THE_FIRST],
    expect: 'killed',
  },
  {
    id: 'U849',
    title: 'A merchant is not told that the licence of whoever holds its money has ended',
    property: 'Every reason why nothing goes out is named',
    foundation: EXPLAINS,
    edits: [{
      kind: 'function', fn: CLOSED_BY,
      find: `(vr.role_in_force(f.fund_holder_party_id, 'FUND_HOLDER', (b).asset_id, p_at)).party_role_id IS NULL`,
      replace: 'false /* UNSAFE */',
    }],
    probes: [EACH_REASON],
    expect: 'killed',
  },
  {
    id: 'U850',
    title: 'It is not said that the processor may pay one reference twice',
    property: 'Every reason why nothing goes out is named',
    foundation: EXPLAINS,
    edits: [{
      kind: 'function', fn: CLOSED_BY,
      find: `OR i.guarantees->>'REFERENCE_IS_UNIQUE' IS DISTINCT FROM 'YES'`,
      replace: '/* UNSAFE */',
    }],
    probes: [{ file: T.position, test: 'what is not known of the processor closes a book' }],
    expect: 'killed',
  },
  {
    id: 'U851',
    title: 'An account that no statement has shown is confirmed with a balance of zero',
    property: 'What nobody has confirmed is not known, and not zero',
    foundation: EXPLAINS,
    edits: [{
      kind: 'function', fn: POSITION,
      find: 'LATERAL vr.last_comparison(s.statement_id) k),',
      replace: `LATERAL vr.last_comparison(s.statement_id) k
      UNION ALL
      SELECT jsonb_build_object('until', vr.utc_text(p_at), 'age_seconds', 0, 'balance', '0', 'set_aside', '0', 'comparison', 'MATCHED', 'breaks', 0) -- UNSAFE
       LIMIT 1),`,
    }],
    probes: [BEFORE_THE_FIRST],
    expect: 'killed',
  },
  {
    id: 'U852',
    title: 'A balance that was confirmed days ago is shown as one of now',
    property: 'What is confirmed comes with its age, by the clock of the database',
    foundation: EXPLAINS,
    edits: [{ kind: 'function', fn: POSITION, find: 'greatest(floor(extract(epoch FROM p_at - d.until)), 0)::bigint', replace: '0 /* UNSAFE */' }],
    probes: [BEFORE_THE_FIRST],
    expect: 'killed',
  },
  {
    id: 'U853',
    title: 'The newest statement confirms the balance, whatever is missing before it',
    property: 'Only a statement that follows the first one without a hole confirms anything',
    foundation: EXPLAINS,
    edits: [{
      kind: 'function', fn: POSITION,
      find: `y.period_from = d.last_from
                       ORDER BY y.version DESC`,
      replace: `d.until IS NOT NULL
                       ORDER BY y.period_from DESC, y.version DESC /* UNSAFE */`,
    }],
    probes: [AS_OLD_AS_THE_LAST],
    expect: 'killed',
  },
  {
    id: 'U854',
    title: 'A statement that the processor has replaced still confirms the balance',
    property: 'The last version of a statement counts',
    foundation: EXPLAINS,
    edits: [{ kind: 'function', fn: POSITION, find: 'ORDER BY y.version DESC', replace: 'ORDER BY y.version /* UNSAFE */' }],
    probes: [AS_OLD_AS_THE_LAST],
    expect: 'killed',
  },
  {
    id: 'U855',
    title: 'The first comparison of a statement is the one that is told',
    property: 'What the last comparison found is what the merchant is told',
    foundation: EXPLAINS,
    edits: [{ kind: 'function', fn: LAST_COMPARISON, find: 'ORDER BY k.run_no DESC', replace: 'ORDER BY k.run_no /* UNSAFE */' }],
    probes: [{ file: T.position, test: 'a statement that contradicts the books is shown with its differences' }],
    expect: 'killed',
  },
  {
    id: 'U856',
    title: 'After a restore a merchant is shown the money of the backup',
    property: 'After a restore there is no position before two people have resumed the merchant',
    foundation: 'Recovery: "remain paused and treat exposure as unknown"',
    edits: [{
      kind: 'function', fn: 'vr.position_answer(uuid,timestamp with time zone)',
      find: 'IF vr.awaits_recovery_resume(t) THEN', replace: 'IF false THEN -- UNSAFE',
    }],
    probes: [{ file: T.position, test: 'after a restore there is no position before the merchant has resumed' }],
    expect: 'killed',
  },
  {
    id: 'U857',
    title: 'The answer names the accounts of every merchant',
    property: 'A merchant sees its own accounts and nobody else\'s',
    foundation: 'Product: "Do not display a blended \'global available balance\' by adding currencies or merchants"',
    edits: [{
      kind: 'function', fn: 'vr.position_answer(uuid,timestamp with time zone)',
      find: `b.tenant_id = p_tenant AND`, replace: '/* UNSAFE */',
    }],
    probes: [{ file: T.position, test: 'every account stands for itself' }],
    expect: 'held',
    heldBy: 'row-level security on vr.book, forced on the kernel\'s owner, still shows a login only its own tenant\'s books',
  },
  {
    id: 'U858',
    title: 'A key that may only pay learns what the merchant has',
    property: 'Whoever may not read learns nothing of the money',
    foundation: 'API keys: "narrow scopes"',
    edits: [{
      kind: 'function', fn: 'vr_api.merchant_position()',
      find: `vr.require_api_scope('read')`, replace: `vr.require_caller(ARRAY['api']) /* UNSAFE */`,
    }],
    probes: [{ file: T.position, test: 'a key of the merchant that may read, and nobody else' }],
    expect: 'killed',
  },
  {
    id: 'U859',
    title: 'Less can go out than there is, and nothing says that money is missing',
    property: 'What of the available money is not there is said',
    foundation: EXPLAINS,
    edits: [{ kind: 'function', fn: POSITION, find: 'greatest(m.available - m.accessible, 0)', replace: '0 /* UNSAFE */' }],
    probes: [TAKEN_WITHOUT_REASON],
    expect: 'killed',
  },
  {
    id: 'U860',
    title: 'The answer names the accounts of every merchant, and row-level security hides none of them',
    property: 'A merchant sees its own accounts and nobody else\'s',
    foundation: 'Product: "Do not display a blended \'global available balance\' by adding currencies or merchants"',
    edits: [
      {
        kind: 'function', fn: 'vr.position_answer(uuid,timestamp with time zone)',
        find: `b.tenant_id = p_tenant AND`, replace: '/* UNSAFE */',
      },
      { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' },
    ],
    probes: [{ file: T.position, test: 'every account stands for itself' }],
    expect: 'killed',
  },
  {
    id: 'U861',
    title: 'A merchant is told of payments that wait for somebody else',
    property: 'What waits for the merchant is in its list, and nothing else',
    foundation: NEEDS_ME,
    edits: [{ kind: 'function', fn: MERCHANT_LIST, find: `x.owner = 'merchant'`, replace: 'true /* UNSAFE */' }],
    probes: [FOR_THE_CHECKER],
    expect: 'killed',
  },
  {
    id: 'U862',
    title: 'A payment that only the merchant can cancel is not in its list',
    property: 'What waits for the merchant is in its list, and nothing else',
    foundation: NEEDS_ME,
    edits: [{ kind: 'function', fn: MERCHANT_LIST, find: `x.owner = 'merchant'`, replace: `x.next_action = 'APPROVE' /* UNSAFE */` }],
    probes: [TO_BE_CANCELLED],
    expect: 'killed',
  },
  {
    id: 'U863',
    title: 'The payment that was accepted first comes first, whenever its hold ends',
    property: 'The payment whose hold ends first comes first',
    foundation: NEEDS_ME,
    edits: [{
      kind: 'function', fn: MERCHANT_LIST,
      find: 'ORDER BY x.escalate_at, x.waits_since, x.subject_id',
      replace: 'ORDER BY x.waits_since, x.subject_id /* UNSAFE */',
    }],
    probes: [FIRST_TO_END],
    expect: 'killed',
  },
  {
    id: 'U864',
    title: 'A short answer does not say that more payments wait',
    property: 'Whatever an answer leaves out is counted',
    foundation: NEEDS_ME,
    edits: [{ kind: 'function', fn: MERCHANT_LIST, find: 'greatest((SELECT count(*) FROM w) - p_limit, 0)', replace: '0 /* UNSAFE */' }],
    probes: [FIRST_TO_END],
    expect: 'killed',
  },
  {
    id: 'U865',
    title: 'A payment comes without the digest that its checker has to name',
    property: 'The answer has all that the next command takes',
    foundation: NEEDS_ME,
    edits: [{ kind: 'function', fn: MERCHANT_LIST, find: 'i.payload_digest', replace: 'NULL /* UNSAFE */' }],
    probes: [FOR_THE_CHECKER],
    expect: 'killed',
  },
  {
    id: 'U866',
    title: 'A payment that has to be cancelled seems to wait for a checker',
    property: 'Only a payment that waits for a checker says why',
    foundation: NEEDS_ME,
    edits: [{
      kind: 'function', fn: MERCHANT_LIST,
      find: `CASE WHEN w.next_action = 'APPROVE' THEN`,
      replace: 'CASE WHEN true /* UNSAFE */ THEN',
    }],
    probes: [TO_BE_CANCELLED],
    expect: 'killed',
  },
  {
    id: 'U867',
    title: 'A settlement that nobody has sent is on its way',
    property: 'Only what has left for the bank is on its way',
    foundation: NEEDS_ME,
    edits: [{
      kind: 'function', fn: MERCHANT_LIST,
      find: `x.state IN ('COMMITTED', 'PARTIAL')`,
      replace: `x.state IN ('APPROVED', 'COMMITTED', 'PARTIAL') /* UNSAFE */`,
    }],
    probes: [ON_ITS_WAY],
    expect: 'killed',
  },
  {
    id: 'U868',
    title: 'What has arrived is still outstanding',
    property: 'What is outstanding is what was sent less what has arrived',
    foundation: NEEDS_ME,
    edits: [{ kind: 'function', fn: MERCHANT_LIST, find: '(s.total - s.discharged_total - s.returned_total)::text',
              replace: '(s.total /* UNSAFE */ - s.returned_total)::text' }],
    probes: [ON_ITS_WAY],
    expect: 'killed',
  },
  {
    id: 'U869',
    title: 'A settlement is never late',
    property: 'Money that should have arrived and has not is told as late',
    foundation: NEEDS_ME,
    edits: [{ kind: 'function', fn: MERCHANT_LIST, find: 's.due_at <= p_at', replace: 'false /* UNSAFE */' }],
    probes: [ON_ITS_WAY],
    expect: 'killed',
  },
  {
    id: 'U870',
    title: 'The settlement that was sent first comes first, whenever it is due',
    property: 'The settlement that is due first comes first',
    foundation: NEEDS_ME,
    edits: [{
      kind: 'function', fn: MERCHANT_LIST,
      find: 'ORDER BY x.due_at, x.committed_at, x.batch_id',
      replace: 'ORDER BY x.committed_at, x.batch_id /* UNSAFE */',
    }],
    probes: [ON_ITS_WAY],
    expect: 'killed',
  },
  {
    id: 'U871',
    title: 'A short answer does not say that more settlements are on their way',
    property: 'Whatever an answer leaves out is counted',
    foundation: NEEDS_ME,
    edits: [{ kind: 'function', fn: MERCHANT_LIST, find: 'greatest((SELECT count(*) FROM s) - p_limit, 0)', replace: '0 /* UNSAFE */' }],
    probes: [ON_ITS_WAY],
    expect: 'killed',
  },
  {
    id: 'U872',
    title: 'The settlements of one account stand in the list of every account',
    property: 'Every account has a list of its own',
    foundation: NEEDS_ME,
    edits: [{ kind: 'function', fn: MERCHANT_LIST, find: 'AND x.book_id = (b).book_id', replace: '/* UNSAFE */' }],
    probes: [A_LIST_OF_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U873',
    title: 'After a restore a merchant is told what waited when the backup was made',
    property: 'After a restore there is no list before two people have resumed the merchant',
    foundation: 'Recovery: "remain paused and treat exposure as unknown"',
    edits: [{ kind: 'function', fn: MERCHANT_ANSWER, find: 'IF vr.awaits_recovery_resume(t) THEN', replace: 'IF false THEN -- UNSAFE' }],
    probes: [{ file: T.home, test: 'after a restore nobody knows what waits before the merchant has resumed' }],
    expect: 'killed',
  },
  {
    id: 'U874',
    title: 'The answer has a list for the accounts of every merchant',
    property: 'A merchant sees its own payments and nobody else\'s',
    foundation: NEEDS_ME,
    edits: [{ kind: 'function', fn: MERCHANT_ANSWER, find: 'b.tenant_id = p_tenant AND', replace: '/* UNSAFE */' }],
    probes: [A_LIST_OF_ITS_OWN],
    expect: 'held',
    heldBy: 'row-level security on vr.book, forced on the kernel\'s owner, still shows a login only its own tenant\'s books',
  },
  {
    id: 'U875',
    title: 'The answer has a list for the accounts of every merchant, and row-level security hides none of them',
    property: 'A merchant sees its own payments and nobody else\'s',
    foundation: NEEDS_ME,
    edits: [
      { kind: 'function', fn: MERCHANT_ANSWER, find: 'b.tenant_id = p_tenant AND', replace: '/* UNSAFE */' },
      { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' },
    ],
    probes: [A_LIST_OF_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U876',
    title: 'A key that may only pay learns what waits for the merchant',
    property: 'Whoever may not read learns nothing of the payments',
    foundation: 'API keys: "narrow scopes"',
    edits: [{
      kind: 'function', fn: 'vr_api.merchant_work(integer)',
      find: `vr.require_api_scope('read')`,
      replace: `vr.require_caller(ARRAY['api']) /* UNSAFE */`,
    }],
    probes: [WHO_MAY_ASK],
    expect: 'killed',
  },
  {
    id: 'U877',
    title: 'One answer may be as long as somebody asks for',
    property: 'One answer shows at most a thousand payments of an account',
    edits: [{
      kind: 'function', fn: 'vr_api.merchant_work(integer)',
      find: 'p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000',
      replace: 'p_limit IS NULL /* UNSAFE */',
    }],
    probes: [WHO_MAY_ASK],
    expect: 'killed',
  },
  {
    id: 'U878',
    title: 'A checker is not told to whom the money goes',
    property: 'The answer has all that somebody needs to decide',
    foundation: NEEDS_ME,
    edits: [{ kind: 'function', fn: MERCHANT_LIST, find: 'y.destination_digest,', replace: 'NULL /* UNSAFE */,' }],
    probes: [FOR_THE_CHECKER],
    expect: 'killed',
  },
  {
    id: 'U879',
    title: 'Whether one payment may have been sent is looked up among all that were ever sent',
    property: 'What a command reads does not grow in a new database either, before PostgreSQL has looked at it',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'source', file: MERCHANT_WORK,
      find: '(SELECT count(*) FROM vr.send_authorization z WHERE z.instruction_id = w.instruction_id) > 0',
      replace: 'EXISTS (SELECT 1 FROM vr.send_authorization z WHERE z.instruction_id = w.instruction_id) /* UNSAFE */',
    }],
    probes: [NEW_DATABASE],
    expect: 'killed',
  },
  {
    id: 'U880',
    title: 'A merchant that asks what waits for it reads every payment that waits for others',
    property: 'What a command reads does not grow in a new database either, before PostgreSQL has looked at it',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'source', file: WORK_WITH_RETURNS, find: `interval '1 second', true)`, replace: `interval '1 second', false /* UNSAFE */)` }],
    probes: [NEW_DATABASE],
    expect: 'killed',
  },
  {
    id: 'U881',
    title: 'A fee counts on the day of its payment, whenever the books took it',
    property: 'What a merchant was told of a day that has passed does not change',
    foundation: MY_FEES,
    edits: [{ kind: 'function', fn: FEE_OF_JOURNAL, find: 'j.recorded_at AT', replace: 'j.occurred_at /* UNSAFE */ AT' }],
    probes: [OWN_DAY],
    expect: 'killed',
  },
  {
    id: 'U882',
    title: 'What a correction gives back stays a fee',
    property: 'The fees of a period are what the processor took less what corrections gave back',
    foundation: MY_FEES,
    edits: [{ kind: 'function', fn: FEE_OF_JOURNAL, find: `IN ('R04', 'R08', 'R18') THEN -1`, replace: `IN ('R04', 'R18') /* UNSAFE */ THEN -1` }],
    probes: [OWN_DAY],
    expect: 'killed',
  },
  {
    id: 'U883',
    title: 'The release of a payment of a player costs its fee again',
    property: 'A fee counts once, on the day on which it was taken',
    foundation: MY_FEES,
    edits: [{ kind: 'function', fn: FEE_OF_JOURNAL, find: `IN ('R04', 'R08', 'R18') THEN -1`, replace: `IN ('R04', 'R08') /* UNSAFE */ THEN -1` }],
    probes: [ONCE],
    expect: 'killed',
  },
  {
    id: 'U884',
    title: 'What a refund cost is told as the cost of a payout',
    property: 'A fee is told with what it was for',
    foundation: MY_FEES,
    edits: [{ kind: 'function', fn: FEE_OF_JOURNAL, find: 'SELECT o.direction FROM', replace: `SELECT 'PAYOUT' /* UNSAFE */ FROM` }],
    probes: [BY_KIND],
    expect: 'killed',
  },
  {
    id: 'U885',
    title: 'The last fee of a day takes the place of those before it',
    property: 'Every fee that the books take is in the sum of its day',
    foundation: MY_FEES,
    edits: [{ kind: 'function', fn: 'vr.count_fee()', find: 'SET amount = d.amount + EXCLUDED.amount', replace: 'SET amount = EXCLUDED.amount /* UNSAFE */' }],
    probes: [BY_KIND],
    expect: 'killed',
  },
  {
    id: 'U886',
    title: 'A period ends before its last day',
    property: 'A period has its first and its last day in it',
    foundation: MY_FEES,
    edits: [{ kind: 'function', fn: FEES_OF_BOOK, find: 'x.day BETWEEN p_from AND p_to', replace: 'x.day >= p_from AND x.day < p_to /* UNSAFE */' }],
    probes: [PERIOD],
    expect: 'killed',
  },
  {
    id: 'U887',
    title: 'The fees of one account are told for every account of the merchant',
    property: 'Accounts and currencies stand for themselves',
    foundation: 'Product: "Do not display a blended \'global available balance\' by adding currencies or merchants"',
    edits: [{ kind: 'function', fn: FEES_OF_BOOK, find: 'x.book_id = (b).book_id', replace: 'x.tenant_id = (b).tenant_id /* UNSAFE */' }],
    probes: [OWN_FEES],
    expect: 'killed',
  },
  {
    id: 'U888',
    title: 'After a restore a merchant is told what the fees came to when the backup was made',
    property: 'After a restore nobody is told anything about the books before the merchant has resumed',
    edits: [{ kind: 'function', fn: FEES_ANSWER, find: 'IF vr.awaits_recovery_resume(t) THEN', replace: 'IF false /* UNSAFE */ THEN' }],
    probes: [FEES_AFTER_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U889',
    title: 'A key that may only pay learns what the merchant\'s payments cost',
    property: 'A key does only what its scopes name',
    edits: [{ kind: 'function', fn: MERCHANT_FEES, find: `vr.require_api_scope('read')`, replace: `vr.require_api_scope('payout') /* UNSAFE */` }],
    probes: [WHO_MAY_ASK_FEES],
    expect: 'killed',
  },
  {
    id: 'U890',
    title: 'A period may be as long as somebody asks for',
    property: 'One answer tells at most the days of a year',
    edits: [{ kind: 'function', fn: MERCHANT_FEES, find: ' OR p_to - p_from >= 366', replace: ' /* UNSAFE */' }],
    probes: [WHO_MAY_ASK_FEES],
    expect: 'killed',
  },
  {
    id: 'U891',
    title: 'The answer about fees names the accounts of every merchant',
    property: 'Nobody learns anything about another merchant',
    edits: [{ kind: 'function', fn: FEES_ANSWER, find: 'b.tenant_id = p_tenant AND ', replace: '/* UNSAFE */ ' }],
    probes: [OWN_FEES],
    expect: 'held',
    heldBy: 'row-level security on vr.book, forced on the kernel\'s owner, still shows a login only its own tenant\'s books',
  },
  {
    id: 'U892',
    title: 'The answer about fees names the accounts of every merchant, and row-level security hides none of them',
    property: 'Nobody learns anything about another merchant',
    edits: [
      { kind: 'function', fn: FEES_ANSWER, find: 'b.tenant_id = p_tenant AND ', replace: '/* UNSAFE */ ' },
      { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' },
    ],
    probes: [OWN_FEES],
    expect: 'killed',
  },
  {
    id: 'U893',
    title: 'Whatever is said to have come back is a case',
    property: 'What arrived and what came back are together at most what was sent',
    foundation: ONLY_EVIDENCED,
    edits: [{
      kind: 'function', fn: REPORT_BACK,
      find: 'IF x.discharged_total + v_reported + o.amount > x.amount THEN',
      replace: 'IF false /* UNSAFE */ THEN',
    }],
    probes: [BACK_AT_MOST],
    expect: 'killed',
  },
  {
    id: 'U894',
    title: 'What is reported and not decided yet does not count',
    property: 'What arrived and what came back are together at most what was sent',
    foundation: REVERSAL_STATES,
    edits: [{
      kind: 'function', fn: REPORT_BACK,
      find: `k.obligation_id = x.obligation_id AND k.state <> 'REJECTED_EVIDENCE'`,
      replace: `k.obligation_id = x.obligation_id AND k.state = 'POSTED' /* UNSAFE */`,
    }],
    probes: [BACK_AT_MOST],
    expect: 'killed',
  },
  {
    id: 'U895',
    title: 'The money of one account comes back to another one of the same merchant',
    property: 'What comes back to an account had left that account',
    foundation: FAILED_SETTLEMENT,
    edits: [{
      kind: 'function', fn: REPORT_BACK,
      find: 'WHERE y.book_id = v_book.book_id AND y.obligation_id =',
      replace: 'WHERE /* UNSAFE */ y.obligation_id =',
    }],
    probes: [BACK_OWN],
    expect: 'killed',
  },
  {
    id: 'U896',
    title: 'A callback is enough for two people to decide',
    property: `Nobody decides about a return that the processor's statement does not show`,
    foundation: REVERSAL_STATES,
    edits: [{
      kind: 'function', fn: REPORT_BACK,
      find: `IF r.state = 'REPORTED' AND o.source = 'STATEMENT' THEN`,
      replace: `IF r.state = 'REPORTED' /* UNSAFE */ THEN`,
    }],
    probes: [BACK_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U897',
    title: 'Money that the books have as something else came back from the bank as well',
    property: 'One credit line of the processor is counted once',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: REPORT_BACK,
      find: 'WHERE m.perimeter_id = o.perimeter_id AND m.movement_ref = o.movement_ref)',
      replace: 'WHERE false /* UNSAFE */)',
    }],
    probes: [BACK_ONCE],
    expect: 'killed',
  },
  {
    id: 'U898',
    title: 'A credit that is already reported may have been another one',
    property: 'One credit line of the processor is counted once',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: REPORT_BACK,
      find: 'IF r.obligation_id IS DISTINCT FROM x.obligation_id OR r.amount <> o.amount THEN',
      replace: 'IF false /* UNSAFE */ THEN',
    }],
    probes: [BACK_ONCE],
    expect: 'killed',
  },
  {
    id: 'U899',
    title: 'Two people post what the bank has received since',
    property: 'What arrived and what came back are together at most what was sent',
    foundation: ONLY_EVIDENCED,
    edits: [{
      kind: 'function', fn: APPROVE_REVERSAL,
      find: 'IF x.discharged_total + x.returned_total + r.amount > x.amount THEN',
      replace: 'IF false /* UNSAFE */ THEN',
    }],
    probes: [BACK_AFTER_ALL],
    expect: 'killed',
  },
  {
    id: 'U900',
    title: 'A receipt of the bank pays for what had come back',
    property: 'What arrived and what came back are together at most what was sent',
    foundation: ONLY_EVIDENCED,
    edits: [{
      kind: 'function', fn: ALLOCATE,
      find: 'IF v_obl.discharged_total + v_obl.returned_total + v_amount > v_obl.amount THEN',
      replace: 'IF v_obl.discharged_total + v_amount > v_obl.amount /* UNSAFE */ THEN',
    }],
    probes: [BACK_AT_MOST],
    expect: 'killed',
  },
  {
    id: 'U901',
    title: 'What came back is still on its way to the bank',
    property: `What came back is the merchant's money at the processor, and is on its way no more`,
    foundation: FAILED_SETTLEMENT,
    edits: [{
      kind: 'function', fn: APPROVE_REVERSAL,
      find: `ARRAY['P100', 'M240', 'P140', 'M200'], ARRAY['D', 'D', 'C', 'C'], ARRAY[r.amount, r.amount, r.amount, r.amount],`,
      replace: `ARRAY['P100', 'M200'], ARRAY['D', 'C'], ARRAY[r.amount, r.amount], /* UNSAFE */`,
    }],
    probes: [BACK_WAITS],
    expect: 'killed',
  },
  {
    id: 'U902',
    title: 'The return of a settlement is told as the return of a disputed debit',
    property: 'Whoever reads the events of a settlement learns that its money came back',
    foundation: REMAINING_VISIBLE,
    edits: [{
      kind: 'function', fn: 'vr.emit_reversal(vr.payment_reversal,text,jsonb)',
      find: `ELSIF r.debit_class = 'SETTLEMENT' THEN`,
      replace: 'ELSIF false /* UNSAFE */ THEN',
    }],
    probes: [BACK_WAITS],
    expect: 'killed',
  },
  {
    id: 'U903',
    title: 'Only the return of a payment may wait',
    property: 'A return that two people have not decided yet stops nothing',
    foundation: REVERSAL_STATES,
    edits: [{
      kind: 'function', fn: RETURN_WAITS,
      find: `(o.assertion, 'CREDIT', c.amount)`,
      replace: `('EXECUTION_REVERSAL' /* UNSAFE */, 'CREDIT', c.amount)`,
    }],
    probes: [BACK_WAITS],
    expect: 'killed',
  },
  {
    id: 'U904',
    title: 'The credit of a settlement that came back is new money of the merchant as well',
    property: 'One credit line of the processor is counted once',
    foundation: ONE_LINE,
    edits: [
      {
      kind: 'function', fn: MOVEMENT_REPLAY,
      find: `'EXCEPTION_REVERSAL', 'SETTLEMENT_REVERSAL')`,
      replace: `'EXCEPTION_REVERSAL') /* UNSAFE */`,
    },
      {
      kind: 'function', fn: 'vr_api.recognize_prefund(uuid)',
      find: `IF m.classification <> 'PREFUND' THEN`,
      replace: 'IF false /* UNSAFE */ THEN',
    },
    ],
    probes: [BACK_ONCE],
    expect: 'killed',
  },
  {
    id: 'U905',
    title: 'A statement may show that money came back and not that it had left',
    property: 'What came back had left the account, and a statement has to show that it left',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: SETTLEMENT_UNTIL,
      find: 'coalesce(d.arrived, 0) + coalesce(k.back, 0)',
      replace: 'coalesce(d.arrived, 0) /* UNSAFE */',
    }],
    probes: [HAD_LEFT],
    expect: 'killed',
  },
  {
    id: 'U906',
    title: 'A comparison does not look again at a settlement of which something came back',
    property: 'What came back had left the account, and a statement has to show that it left',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: `AND x.classification = 'SETTLEMENT_REVERSAL'`,
      replace: 'AND false /* UNSAFE */',
    }],
    probes: [HAD_LEFT],
    expect: 'killed',
  },
  {
    id: 'U907',
    title: 'A statement has to explain what came back after it',
    property: 'A statement is asked only for what had happened when its period ended',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: SETTLEMENT_UNTIL,
      find: `AND x.state = 'POSTED' AND r.received_at < s.period_to`,
      replace: `AND x.state = 'POSTED' /* UNSAFE */`,
    }],
    probes: [HAD_LEFT],
    expect: 'killed',
  },
  {
    id: 'U908',
    title: 'What came back of a settlement batch is not recomputed from its lines',
    property: 'What came back of a batch is the sum of what came back of its lines, whoever writes it',
    foundation: REMAINING_VISIBLE,
    edits: [{
      kind: 'function', fn: RECOMPUTED_BATCH,
      find: '(v_discharged, v_returned) <> (b.discharged_total, b.returned_total)',
      replace: 'v_discharged <> b.discharged_total /* UNSAFE */',
    }],
    probes: [BACK_TABLES],
    expect: 'killed',
  },
  {
    id: 'U909',
    title: 'The batch does not follow what came back of its lines, and nobody compares them',
    property: 'What came back of a batch is the sum of what came back of its lines',
    foundation: REMAINING_VISIBLE,
    edits: [
      {
      kind: 'function', fn: FOLLOW_BATCH,
      find: 'y.returned_total + NEW.returned_total - OLD.returned_total',
      replace: 'y.returned_total /* UNSAFE */',
    },
      {
      kind: 'function', fn: RECOMPUTED_BATCH,
      find: '(v_discharged, v_returned) <> (b.discharged_total, b.returned_total)',
      replace: 'v_discharged <> b.discharged_total /* UNSAFE */',
    },
    ],
    probes: [BACK_WAITS],
    expect: 'killed',
  },
  {
    id: 'U910',
    title: 'Money comes back without a case',
    property: 'What came back of a settlement is what two people have posted, whoever writes it',
    foundation: REVERSAL_STATES,
    edits: [{
      kind: 'function', fn: RETURNS_POSTED,
      find: 'IF v_shown <> v_posted OR v_uncounted IS NOT NULL THEN',
      replace: 'IF v_uncounted IS NOT NULL /* UNSAFE */ THEN',
    }],
    probes: [BACK_TABLES],
    expect: 'killed',
  },
  {
    id: 'U911',
    title: 'A case is posted, and its credit is not among the movements of the account',
    property: 'One credit line of the processor is counted once, and a posted return has its line',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: RETURNS_POSTED,
      find: 'IF v_shown <> v_posted OR v_uncounted IS NOT NULL THEN',
      replace: 'IF v_shown <> v_posted /* UNSAFE */ THEN',
    }],
    probes: [BACK_TABLES],
    expect: 'killed',
  },
  {
    id: 'U912',
    title: 'What came back is taken back by writing another total',
    property: 'A return that is posted stays posted',
    foundation: REVERSAL_STATES,
    edits: [{
      kind: 'function', fn: 'vr.guard_monotonic()',
      find: ' OR NEW.returned_total < OLD.returned_total',
      replace: ' /* UNSAFE */',
    }],
    probes: [BACK_TABLES],
    expect: 'killed',
  },
  {
    id: 'U913',
    title: 'A merchant is told that money is still on its way which it has back',
    property: 'What came back is not outstanding any more, wherever somebody is told what is',
    foundation: NEEDS_ME,
    edits: [{
      kind: 'function', fn: MERCHANT_LIST,
      find: '(s.total - s.discharged_total - s.returned_total)::text',
      replace: '(s.total - s.discharged_total)::text /* UNSAFE */',
    }],
    probes: [BACK_OUTSTANDING],
    expect: 'killed',
  },
  {
    id: 'U914',
    title: 'A merchant is not told how much came back',
    property: 'A merchant sees what became of the money that was sent',
    foundation: NEEDS_ME,
    edits: [{
      kind: 'function', fn: MERCHANT_LIST,
      find: `'returned', s.returned_total::text,`,
      replace: `'returned', '0' /* UNSAFE */,`,
    }],
    probes: [BACK_OUTSTANDING],
    expect: 'killed',
  },
  {
    id: 'U915',
    title: 'The queue of operations still names what came back',
    property: 'What came back is not outstanding any more, wherever somebody is told what is',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: WAITING_MONEY,
      find: 'x.total - x.discharged_total - x.returned_total',
      replace: 'x.total - x.discharged_total /* UNSAFE */',
    }],
    probes: [BACK_OUTSTANDING],
    expect: 'killed',
  },
  {
    id: 'U916',
    title: 'What came back is announced as late',
    property: 'What came back is not outstanding any more, wherever somebody is told what is',
    foundation: OVERDUE_RESIDUAL,
    edits: [{
      kind: 'function', fn: OVERDUE_WORK,
      find: 'b.total - b.discharged_total - b.returned_total',
      replace: 'b.total - b.discharged_total /* UNSAFE */',
    }],
    probes: [BACK_OUTSTANDING],
    expect: 'killed',
  },
  {
    id: 'U917',
    title: 'A ledger that holds a settlement which came back is said to lack it',
    property: 'Two people open an account again once the ledger holds every settlement of its receipts',
    foundation: RESTORED_MONEY,
    edits: [{ kind: 'function', fn: RECEIPT_BATCH_HELD, find: `'RECEIVED', 'FAILED_PROVEN')`, replace: `'RECEIVED') /* UNSAFE */` }],
    probes: [BACK_RESTORED],
    expect: 'killed',
  },
  {
    id: 'U918',
    title: 'The adapter reports money that the bank sent back as a deposit',
    property: 'What came back of a settlement is no new money of the merchant',
    foundation: ONE_LINE,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `add('SETTLEMENT_REVERSAL', { amount: toMinor(m.amount), movement_ref: text(m.movementId), related_movement_ref: text(m.relatedId) });`,
      replace: `add('PREFUND_RECEIPT', { amount: toMinor(m.amount), movement_ref: text(m.movementId) }); // UNSAFE: money came in`,
    }],
    probes: [BACK_TOLD],
    expect: 'killed',
  },
  {
    id: 'U919',
    title: 'What a player\'s payment cost is told twice once the payment is released',
    property: 'A fee counts once, also if it was taken from pending money and booked again at the release',
    foundation: REFUND_SHOWS,
    edits: [{
      kind: 'function', fn: COLLECTION_ANSWER,
      find: ` AND NOT EXISTS (SELECT 1 FROM vr.journal x WHERE x.reverses_journal_id = j.journal_id)`,
      replace: ` /* UNSAFE */`,
    }],
    probes: [WHAT_IS_LEFT],
    expect: 'killed',
  },
  {
    id: 'U920',
    title: 'A refund that came back is still told as given back',
    property: 'What was given back is what the player still has',
    foundation: REFUND_SHOWS,
    edits: [{
      kind: 'function', fn: COLLECTION_ANSWER,
      find: `sum(o.amount - o.returned_amount) FILTER`,
      replace: `sum(o.amount) /* UNSAFE */ FILTER`,
    }],
    probes: [CORRECTED_AMOUNT],
    expect: 'killed',
  },
  {
    id: 'U921',
    title: 'A refund without a clear answer is not told as one that may still be paid',
    property: 'A refund whose result is unknown may have been paid',
    foundation: REFUND_SHOWS,
    edits: [{ kind: 'function', fn: COLLECTION_ANSWER, find: `'PROCESSING', 'UNKNOWN'))`, replace: `'PROCESSING') /* UNSAFE */)` }],
    probes: [WHAT_IS_LEFT],
    expect: 'killed',
  },
  {
    id: 'U922',
    title: 'The merchant is told that it can give back money that nobody can',
    property: 'What can be given back is what a refund would be accepted for',
    foundation: REFUND_SHOWS,
    edits: [{ kind: 'function', fn: 'vr.refundable(vr.collection)', find: ` AND NOT (c).contradiction_flag`, replace: ` /* UNSAFE */` }],
    probes: [NOTHING_MORE],
    expect: 'killed',
  },
  {
    id: 'U923',
    title: 'Money that the processor has not released can be given back',
    property: 'What can be given back is what a refund would be accepted for',
    foundation: REFUND_SHOWS,
    edits: [{ kind: 'function', fn: 'vr.refundable(vr.collection)', find: `(c).state = 'AVAILABLE' AND `, replace: `/* UNSAFE */ ` }],
    probes: [WHAT_IS_LEFT],
    expect: 'killed',
  },
  {
    id: 'U924',
    title: 'A payment whose fee the statement leaves out only waits for the statement',
    property: 'A complete statement that leaves something out contradicts the books',
    foundation: ONE_GREEN,
    edits: [{ kind: 'function', fn: COLLECTION_ANSWER, find: `x.said IN ('DIFFERENT', 'MISSING')`, replace: `x.said IN ('DIFFERENT') /* UNSAFE */` }],
    probes: [STATEMENTS_ASKED],
    expect: 'killed',
  },
  {
    id: 'U925',
    title: 'Nobody asks the statement about the fee',
    property: 'A payment matches only if its fee does',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: COLLECTION_ANSWER,
      find: `WHERE j.reference_id = c.collection_id) x`,
      replace: `WHERE j.reference_id = c.collection_id AND y.classification = 'COLLECTION' /* UNSAFE */) x`,
    }],
    probes: [STATEMENTS_ASKED],
    expect: 'killed',
  },
  {
    id: 'U926',
    title: 'A statement that nobody has compared confirms a payment',
    property: 'Only a complete statement that was compared confirms anything',
    foundation: ONE_GREEN,
    edits: [{ kind: 'function', fn: 'vr.statements_say(uuid,text)', find: ` AND s.period_from <= c.last_from`, replace: ` /* UNSAFE */` }],
    probes: [STATEMENTS_ASKED],
    expect: 'killed',
  },
  {
    id: 'U927',
    title: 'What became of a payment is put together from several moments',
    property: 'A correction that comes while the answer is read is in all of it or in none',
    edits: [{
      kind: 'function', fn: COLLECTION_ANSWER,
      find: '\n STABLE\n',
      replace: '\n VOLATILE /* UNSAFE: each question sees another moment */\n',
    }],
    probes: [ONE_MOMENT_OF_IT],
    expect: 'killed',
  },
  {
    id: 'U928',
    title: 'What came back of a settlement is still outstanding',
    property: 'What is outstanding has neither arrived nor come back',
    foundation: SHOWS_THE_REST,
    edits: [{ kind: 'function', fn: SETTLEMENT_TOLD, find: ` - (s).returned_total END`, replace: ` /* UNSAFE */ END` }],
    probes: [LINE_BY_LINE],
    expect: 'killed',
  },
  {
    id: 'U929',
    title: 'A settlement that was never sent is outstanding',
    property: 'Nothing is outstanding of what was never sent',
    foundation: SHOWS_THE_REST,
    edits: [{
      kind: 'function', fn: SETTLEMENT_TOLD,
      find: `CASE WHEN (s).committed_at IS NULL THEN 0`,
      replace: `CASE WHEN false /* UNSAFE */ THEN 0`,
    }],
    probes: [LINE_BY_LINE],
    expect: 'killed',
  },
  {
    id: 'U930',
    title: 'Money is told as returned before two people have decided it',
    property: 'What is said to have come back is outstanding until two people have decided',
    foundation: SHOWS_THE_REST,
    edits: [{
      kind: 'function', fn: SETTLEMENT_ANSWER,
      find: `'returned', o.returned_total::text`,
      replace: `'returned', (o.returned_total + x.return_waits)::text /* UNSAFE */`,
    }],
    probes: [LINE_BY_LINE],
    expect: 'killed',
  },
  {
    id: 'U931',
    title: 'What two versions of a statement show counts twice',
    property: 'Of the versions of a statement the last one counts',
    foundation: SHOWS_THE_REST,
    edits: [{
      kind: 'function', fn: 'vr.settlement_shown(uuid,timestamp with time zone,text)',
      find: `vr.statement_in_force`,
      replace: `vr.statement /* UNSAFE */`,
    }],
    probes: [LINE_BY_LINE],
    expect: 'killed',
  },
  {
    id: 'U932',
    title: 'A settlement that has arrived is overdue for ever',
    property: 'It is overdue only while something is outstanding',
    foundation: SHOWS_THE_REST,
    edits: [{ kind: 'function', fn: SETTLEMENT_TOLD, find: `(s).state IN ('COMMITTED', 'PARTIAL') AND `, replace: `/* UNSAFE */ ` }],
    probes: [UNTIL_IT_ARRIVES],
    expect: 'killed',
  },
  {
    id: 'U933',
    title: 'Of two payments of one moment the next page leaves one out',
    property: 'Whoever turns the pages sees each payment once',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: PAYMENTS_BEFORE,
      find: `(o.created_at, o.order_id) < (p_at, p_id)`,
      replace: `o.created_at < p_at /* UNSAFE */`,
    }],
    probes: [EACH_ONCE],
    expect: 'killed',
  },
  {
    id: 'U934',
    title: 'The last payment of a page begins the next one as well',
    property: 'Whoever turns the pages sees each payment once',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: PAYMENTS_BEFORE,
      find: `(o.created_at, o.order_id) < (p_at, p_id)`,
      replace: `(o.created_at, o.order_id) <= (p_at, p_id) /* UNSAFE */`,
    }],
    probes: [EACH_ONCE],
    expect: 'killed',
  },
  {
    id: 'U935',
    title: 'A full page never says that there is another one',
    property: 'A list that ends says so, and one that goes on says that',
    foundation: PAGES,
    edits: [{ kind: 'function', fn: PAYMENTS_ANSWER, find: `v_id, p_limit + 1, p_at)`, replace: `v_id, p_limit /* UNSAFE */, p_at)` }],
    probes: [EACH_ONCE],
    expect: 'killed',
  },
  {
    id: 'U936',
    title: 'Refunds are listed among the payouts',
    property: 'A list shows what it was asked for',
    foundation: PAGES,
    edits: [{ kind: 'function', fn: PAYMENTS_BEFORE, find: ` AND o.direction = p_kind`, replace: ` /* UNSAFE */` }],
    probes: [LISTS_OF_THEIR_OWN],
    expect: 'killed',
  },
  {
    id: 'U937',
    title: 'A page goes on after a payment of another account',
    property: 'The next page follows the last one of the same list',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: PAYMENTS_ANSWER,
      find: `o.order_id = p_after AND o.book_id = b.book_id`,
      replace: `o.order_id = p_after /* UNSAFE */`,
    }],
    probes: [LISTS_OF_THEIR_OWN],
    expect: 'killed',
  },
  {
    id: 'U938',
    title: 'A payout that a checker has to decide looks as if it were on its way',
    property: 'A payment that waits for a person says so in the list too',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: 'vr.order_told(vr.payment_order)',
      find: `WHEN (o).state = 'RESERVED' AND EXISTS`,
      replace: `WHEN false /* UNSAFE */ AND EXISTS`,
    }],
    probes: [LISTS_OF_THEIR_OWN],
    expect: 'killed',
  },
  {
    id: 'U939',
    title: 'After a restore a merchant is shown the payments of the backup as if they were all',
    property: 'After a restore nobody is told anything about the books before the merchant has resumed',
    edits: [{
      kind: 'function', fn: 'vr.require_resumed(uuid,text)',
      find: `IF vr.awaits_recovery_resume(t) THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [LISTS_AFTER_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U940',
    title: 'A key that may only pay reads the merchant\'s payments',
    property: 'A key does only what its scopes name',
    edits: [{
      kind: 'function', fn: MERCHANT_PAYMENTS,
      find: `vr.require_api_scope('read')`,
      replace: `vr.require_api_scope('payout') /* UNSAFE */`,
    }],
    probes: [ABOUT_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U941',
    title: 'One page may show as many payments as somebody asks for',
    property: 'One answer lists at most a hundred payments',
    edits: [{ kind: 'function', fn: MERCHANT_PAYMENTS, find: ` OR p_limit NOT BETWEEN 1 AND 100`, replace: ` /* UNSAFE */` }],
    probes: [ABOUT_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U942',
    title: 'The status of a payment is looked up among those of every merchant',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: COLLECTION_ANSWER,
      find: `x.collection_id = p_collection AND x.tenant_id = p_tenant`,
      replace: `x.collection_id = p_collection /* UNSAFE */`,
    }],
    probes: [ABOUT_ITS_OWN],
    expect: 'held',
    heldBy: 'row-level security on vr.collection, forced on the kernel\'s owner, still shows a login only its own tenant\'s payments',
  },
  {
    id: 'U943',
    title: 'The status of a payment is looked up among those of every merchant, and row-level security hides none of them',
    property: 'Nobody learns anything about another merchant',
    edits: [
      { kind: 'function', fn: COLLECTION_ANSWER, find: `x.collection_id = p_collection AND x.tenant_id = p_tenant`, replace: `x.collection_id = p_collection /* UNSAFE */` },
      { kind: 'policy', table: 'vr.collection', policy: 'tenant_scope', using: 'true' },
    ],
    probes: [ABOUT_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U944',
    title: 'A merchant names the account of another one and is shown a list',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: PAYMENTS_ANSWER,
      find: `x.book_id = p_book AND x.tenant_id = p_tenant`,
      replace: `x.book_id = p_book /* UNSAFE */`,
    }],
    probes: [ABOUT_ITS_OWN],
    expect: 'held',
    heldBy: 'row-level security on vr.book, forced on the kernel\'s owner, still shows a login only its own tenant\'s books',
  },
  {
    id: 'U945',
    title: 'A merchant names the account of another one and is shown a list, and row-level security does not hide the account',
    property: 'Nobody learns anything about another merchant',
    edits: [
      { kind: 'function', fn: PAYMENTS_ANSWER, find: `x.book_id = p_book AND x.tenant_id = p_tenant`, replace: `x.book_id = p_book /* UNSAFE */` },
      { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' },
    ],
    probes: [ABOUT_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U946',
    title: 'A page is found by reading every payment of the account',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.payment_order_page' }],
    probes: [BOUNDED],
    expect: 'killed',
  },
  {
    id: 'U947',
    title: 'A payment that the merchant withdrew is taken out of what was accepted',
    property: 'Whatever was accepted stays in the denominator',
    foundation: NOTHING_REMOVED,
    edits: [{ kind: 'function', fn: COUNTS_AS, find: `(o).state IS NOT NULL`, replace: `(o).state <> 'CANCELLED' /* UNSAFE */` }],
    probes: [EVERY_PAYOUT],
    expect: 'killed',
  },
  {
    id: 'U948',
    title: 'A payment that the processor never answered is told as not sent yet',
    property: 'An outage of the processor is seen in the figures',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'function', fn: COUNTS_AS,
      find: `(o).state NOT IN ('RESERVED', 'CANCELLED')`,
      replace: `(o).state IN ('EXECUTED', 'NOT_EXECUTED') /* UNSAFE */`,
    }],
    probes: [EVERY_PAYOUT],
    expect: 'killed',
  },
  {
    id: 'U949',
    title: 'A payment that the processor proved not to be executed has no result',
    property: 'What was sent was executed, or not executed, or is unclear',
    foundation: DECLARED,
    edits: [{ kind: 'function', fn: COUNTS_AS, find: `(o).state = 'NOT_EXECUTED'`, replace: `false /* UNSAFE */` }],
    probes: [EVERY_PAYOUT],
    expect: 'killed',
  },
  {
    id: 'U950',
    title: 'A payment counts as executed once it was sent',
    property: 'Executed is what the processor has shown to be paid',
    foundation: DECLARED,
    edits: [{
      kind: 'function', fn: COUNTS_AS,
      find: `(o).state = 'EXECUTED'`,
      replace: `(o).state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN', 'EXECUTED') /* UNSAFE */`,
    }],
    probes: [EVERY_PAYOUT],
    expect: 'killed',
  },
  {
    id: 'U951',
    title: 'What becomes of a payment counts on the day on which it happens',
    property: 'A payment belongs to the day on which it was accepted, for ever',
    foundation: DECLARED,
    edits: [{
      kind: 'function', fn: COUNT_ORDER,
      find: `NEW.book_id, vr.utc_day(NEW.created_at), NEW.direction`,
      replace: `NEW.book_id, vr.utc_day(clock_timestamp()) /* UNSAFE */, NEW.direction`,
    }],
    probes: [ITS_DAY],
    expect: 'killed',
  },
  {
    id: 'U952',
    title: 'Refunds are counted among the payouts',
    property: 'What a merchant pays out and what it gives back are told apart',
    foundation: DECLARED,
    edits: [{
      kind: 'function', fn: FIGURES_OF_BOOK,
      find: `SELECT x.day, x.direction, x.counted_as, x.orders, x.amount,`,
      replace: `SELECT x.day, 'PAYOUT' /* UNSAFE */ AS direction, x.counted_as, x.orders, x.amount,`,
    }],
    probes: [REFUNDS_APART],
    expect: 'killed',
  },
  {
    id: 'U953',
    title: 'What came back is taken off what was paid',
    property: 'A payment that came back had been paid, and is told as that',
    foundation: DECLARED,
    edits: [{
      kind: 'function', fn: COUNTS_AS,
      find: `('EXECUTED',     (o).amount,         `,
      replace: `('EXECUTED',     (o).amount - (o).returned_amount /* UNSAFE */,`,
    }],
    probes: [CAME_BACK_BESIDE],
    expect: 'killed',
  },
  {
    id: 'U954',
    title: 'A payment that comes back in two parts counts as two',
    property: 'Each payment counts once in each figure',
    foundation: DECLARED,
    edits: [{
      kind: 'function', fn: COUNT_ORDER,
      find: `SET orders = d.orders - 1, amount = d.amount - x.amount`,
      replace: `SET orders = d.orders - 0 /* UNSAFE */, amount = d.amount - x.amount`,
    }],
    probes: [CAME_BACK_BESIDE],
    expect: 'killed',
  },
  {
    id: 'U955',
    title: 'An execution that two people took back stays in the figures',
    property: 'Executed is what the books show as paid now',
    foundation: DECLARED,
    edits: [{
      kind: 'function', fn: COUNT_ORDER,
      find: `AND d.counted_as = x.counted_as;`,
      replace: `AND d.counted_as = x.counted_as AND x.counted_as <> 'EXECUTED' /* UNSAFE */;`,
    }],
    probes: [TAKEN_BACK],
    expect: 'killed',
  },
  {
    id: 'U956',
    title: 'What a statement shows with another amount is told as confirmed',
    property: 'Matched is only what a complete statement shows as the books have it',
    foundation: ONE_GREEN,
    edits: [{ kind: 'function', fn: CONTRADICTED, find: `m.movement_ref) <> 'SHOWN'`, replace: `m.movement_ref) = 'MISSING' /* UNSAFE */` }],
    probes: [SHOWN_OR_NOT],
    expect: 'killed',
  },
  {
    id: 'U957',
    title: 'What a complete statement leaves out is told as confirmed',
    property: 'A complete statement that leaves something out contradicts the books',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: CONTRADICTED,
      find: `x.comparison_id = p_comparison AND x.kind = 'MISSING'`,
      replace: `x.comparison_id = p_comparison AND false /* UNSAFE */`,
    }],
    probes: [SHOWN_OR_NOT],
    expect: 'killed',
  },
  {
    id: 'U958',
    title: 'What only an earlier comparison found is forgotten',
    property: 'What a statement contradicts stays contradicted until it is put right',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: CONTRADICTED,
      find: `WHERE c.book_id = (b).book_id AND c.break_count > 0
    UNION
`,
      replace: `WHERE c.comparison_id = p_comparison /* UNSAFE */
    UNION
`,
    }],
    probes: [SHOWN_OR_NOT],
    expect: 'killed',
  },
  {
    id: 'U959',
    title: 'A debit that two people corrected is not asked about again',
    property: 'What the statements say is asked about the books as they are now',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: CONTRADICTED,
      find: `FROM vr.debit_correction k WHERE k.perimeter_id = (b).perimeter_id`,
      replace: `FROM vr.debit_correction k WHERE false /* UNSAFE */`,
    }],
    probes: [CORRECTED_SINCE],
    expect: 'killed',
  },
  {
    id: 'U960',
    title: 'An execution that no comparison has seen is told as confirmed',
    property: 'Only what was there when the statements were compared was compared',
    foundation: ONE_GREEN,
    edits: [{ kind: 'function', fn: FIGURES_OF_BOOK, find: `x.last_seq <= (SELECT k.seen_until FROM k) AND `, replace: `/* UNSAFE */ ` }],
    probes: [AFTER_COMPARISON],
    expect: 'killed',
  },
  {
    id: 'U961',
    title: 'An execution that no statement reaches yet is told as confirmed',
    property: 'Only what the complete statements reach was compared',
    foundation: ONE_GREEN,
    edits: [{ kind: 'function', fn: FIGURES_OF_BOOK, find: ` AND x.heard_until < (SELECT k.until FROM k)`, replace: ` /* UNSAFE */` }],
    probes: [WHOLE_DAY],
    expect: 'killed',
  },
  {
    id: 'U962',
    title: 'A comparison counts although a statement before it has come in again',
    property: 'What was compared with a version that is gone is compared again',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: COMPARED_UNTIL,
      find: `LATERAL vr.comparison_that_holds(y.s) k`,
      replace: `LATERAL (SELECT * FROM vr.statement_comparison x WHERE x.statement_id = (y.s).statement_id /* UNSAFE */
                                                             ORDER BY x.run_no DESC LIMIT 1) k`,
    }],
    probes: [IN_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U963',
    title: 'The comparison of an older statement stands for the last one',
    property: 'What was compared with a version that is gone is compared again',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: COMPARED_UNTIL,
      find: `WHERE k.statement_id = (y.s).statement_id`,
      replace: `WHERE k.comparison_id IS NOT NULL /* UNSAFE */`,
    }],
    probes: [IN_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U964',
    title: 'After a restore a merchant is told how many of its payments were executed as if the backup were all',
    property: 'After a restore nobody is told anything about the books before the merchant has resumed',
    edits: [{
      kind: 'function', fn: FIGURES_ANSWER,
      find: `PERFORM vr.require_resumed(p_tenant, 'how many payments were sent and executed');`,
      replace: `-- UNSAFE: nobody asks whether the merchant has resumed`,
    }],
    probes: [FIGURES_AFTER_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U965',
    title: 'A key that may only pay reads how many payments succeed',
    property: 'A key does only what its scopes name',
    edits: [{ kind: 'function', fn: PAYMENT_FIGURES, find: `vr.require_api_scope('read')`, replace: `vr.require_api_scope('payout') /* UNSAFE */` }],
    probes: [FIGURES_KEY],
    expect: 'killed',
  },
  {
    id: 'U966',
    title: 'A merchant asks about as many days as it likes',
    property: 'One answer is about at most 366 days',
    edits: [{ kind: 'function', fn: PAYMENT_FIGURES, find: ` OR p_to - p_from >= 366`, replace: ` /* UNSAFE */` }],
    probes: [FIGURES_KEY],
    expect: 'killed',
  },
  {
    id: 'U967',
    title: 'The figures are those of every merchant',
    property: 'Nobody learns anything about another merchant',
    edits: [{ kind: 'function', fn: FIGURES_ANSWER, find: `b.tenant_id = p_tenant AND `, replace: `/* UNSAFE */ ` }],
    probes: [REFUNDS_APART],
    expect: 'held',
    heldBy: 'row-level security on vr.book, forced on the kernel\'s owner, still shows a login only its own tenant\'s books',
  },
  {
    id: 'U968',
    title: 'The figures are those of every merchant, and row-level security does not hide their accounts',
    property: 'Nobody learns anything about another merchant',
    edits: [
      { kind: 'function', fn: FIGURES_ANSWER, find: `b.tenant_id = p_tenant AND `, replace: `/* UNSAFE */ ` },
      { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' },
    ],
    probes: [REFUNDS_APART],
    expect: 'killed',
  },
  {
    id: 'U969',
    title: 'The payments of before are not counted',
    property: 'Whoever asks about a day before the upgrade is told of all its payments',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'source', file: FIGURES_MIGRATION,
      find: `FROM vr.payment_order o, vr.counts_as(o) x GROUP BY`,
      replace: `FROM vr.payment_order o, vr.counts_as(o) x WHERE o.state <> 'CANCELLED' /* UNSAFE */ GROUP BY`,
    }],
    probes: [UPGRADED_FIGURES],
    expect: 'killed',
  },
  {
    id: 'U970',
    title: 'The executions of before do not say until when the statements have to reach',
    property: 'A day before the upgrade is compared as any other',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'source', file: FIGURES_MIGRATION,
      find: `WHERE m.classification = 'EXECUTION' OR EXISTS (`,
      replace: `WHERE false /* UNSAFE */ OR EXISTS (`,
    }],
    probes: [UPGRADED_FIGURES],
    expect: 'killed',
  },
  {
    id: 'U971',
    title: 'Only the first execution of a day says how far the statements have to reach',
    property: 'A day is compared once the statements reach its last execution',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: MARK_EXECUTION,
      find: `SET last_seq = greatest(d.last_seq, m.db_seq), heard_until = greatest(d.heard_until, v_heard)`,
      replace: `SET last_seq = coalesce(d.last_seq, m.db_seq), heard_until = coalesce(d.heard_until, v_heard) /* UNSAFE */`,
    }],
    probes: [WHOLE_DAY],
    expect: 'killed',
  },
  {
    id: 'U972',
    title: 'What the statements contradict is found by reading every comparison of the account',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.statement_comparison_breaks' }],
    probes: [ONE_PERIOD],
    expect: 'killed',
  },
  {
    id: 'U973',
    title: 'What has a deadline is told once the deadline is over',
    property: 'Whoever has to approve, to send or to commit hears of it while it can still be done',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: LATE_FROM,
      find: `WHEN (w).queue = 'PROPOSAL' OR (w).next_action IN ('AWAIT_DISPATCH', 'APPROVE', 'CANCEL', 'COMMIT')`,
      replace: `WHEN false /* UNSAFE */`,
    }],
    probes: [BEFORE_THE_DEADLINE],
    expect: 'killed',
  },
  {
    id: 'U974',
    title: 'What may wait for a week is told after half a week, whatever the review time',
    property: 'Nothing waits in silence for longer than whoever watches allows',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: LATE_FROM,
      find: `THEN least((w).waits_since + p_review,`,
      replace: `THEN least(NULL::timestamptz /* UNSAFE */,`,
    }],
    probes: [BEFORE_THE_DEADLINE],
    expect: 'killed',
  },
  {
    id: 'U975',
    title: 'Payments that nobody sent, and fees that nobody named, wait in silence',
    property: 'Whatever the queue shows as late is told',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: LATE_ITEMS,
      find: `FROM vr.waiting_payments(t, b, p_at, p_result, p_review) WHERE (b).book_id IS NOT NULL`,
      replace: `FROM vr.waiting_payments(t, b, p_at, p_result, p_review) WHERE false /* UNSAFE */`,
    }],
    probes: [BEFORE_THE_DEADLINE],
    expect: 'killed',
  },
  {
    id: 'U976',
    title: 'Money of players that nobody released, and returns that nobody decided, wait in silence',
    property: 'Whatever the queue shows as late is told',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: LATE_ITEMS,
      find: `FROM vr.waiting_money(b, p_at, p_review) WHERE (b).book_id IS NOT NULL`,
      replace: `FROM vr.waiting_money(b, p_at, p_review) WHERE false /* UNSAFE */`,
    }],
    probes: [LATE_ONCE],
    expect: 'killed',
  },
  {
    id: 'U977',
    title: 'Evidence that nobody asked the kernel about waits in silence',
    property: 'Whatever the queue shows as late is told',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: LATE_ITEMS,
      find: `FROM vr.waiting_evidence((b).tenant_id, (b).perimeter_id, p_at, p_result, p_review) WHERE (b).book_id IS NOT NULL`,
      replace: `FROM vr.waiting_evidence((b).tenant_id, (b).perimeter_id, p_at, p_result, p_review) WHERE false /* UNSAFE */`,
    }],
    probes: [LATE_ONCE],
    expect: 'killed',
  },
  {
    id: 'U978',
    title: 'Stops, contradictions and proposals wait in silence',
    property: 'Whatever the queue shows as late is told',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: LATE_ITEMS,
      find: `FROM vr.waiting_cases(t, b, p_at, p_review) WHERE (b).book_id IS NOT NULL`,
      replace: `FROM vr.waiting_cases(t, b, p_at, p_review) WHERE false /* UNSAFE */`,
    }],
    probes: [ANOTHER_STEP],
    expect: 'killed',
  },
  {
    id: 'U979',
    title: 'What waits beside the accounts waits in silence',
    property: 'Whatever the queue shows as late is told',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: LATE_ITEMS,
      find: `interval '1 second') WHERE (b).book_id IS NULL)`,
      replace: `interval '1 second') WHERE false /* UNSAFE */)`,
    }],
    probes: [TOLD_BESIDE],
    expect: 'killed',
  },
  {
    id: 'U980',
    title: 'A missing result and a settlement past its due time are told by two checks',
    property: 'Each item that is late is told by one check',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: TOLD_ELSEWHERE,
      find: `SELECT (w).queue IN ('STATEMENT', 'NOTIFICATION')`,
      replace: `SELECT false /* UNSAFE */ AND (w).queue IN ('STATEMENT', 'NOTIFICATION')`,
    }, {
      kind: 'function', fn: TOLD_ELSEWHERE,
      find: `OR (w).next_action IN ('RELEASE_HOLD', 'QUERY_RESULT', 'AWAIT_RESULT', 'AWAIT_RECEIPT')`,
      replace: `OR false /* UNSAFE */`,
    }, {
      kind: 'function', fn: TOLD_ELSEWHERE,
      find: `OR ((w).queue = 'SETTLEMENT' AND (w).next_action = 'INVESTIGATE')`,
      replace: `OR false /* UNSAFE */`,
    }],
    probes: [BY_ONE_OF_THREE],
    expect: 'killed',
  },
  {
    id: 'U981',
    title: 'A processor that contradicts itself about a payment is taken for one that is silent',
    property: 'A contradiction is told of, whether or not the result was late before',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: TOLD_ELSEWHERE,
      find: `(w).queue IN ('STATEMENT', 'NOTIFICATION')`,
      replace: `(w).queue IN ('STATEMENT', 'NOTIFICATION', 'UNKNOWN_RESULT' /* UNSAFE */)`,
    }],
    probes: [BY_ONE_OF_THREE],
    expect: 'killed',
  },
  {
    id: 'U982',
    title: 'Every check tells of everything that is late',
    property: 'Each step is told once',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `x.step IS NULL OR (x.owner, x.next_action) <> (w.owner, w.next_action) AS news`,
      replace: `true /* UNSAFE */ AS news`,
    }],
    probes: [LATE_ONCE],
    expect: 'killed',
  },
  {
    id: 'U983',
    title: 'An item is told once, and never again when somebody else has to act',
    property: 'Whoever has to act next hears of it',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `x.step IS NULL OR (x.owner, x.next_action) <> (w.owner, w.next_action) AS news`,
      replace: `x.step IS NULL /* UNSAFE */ AS news`,
    }],
    probes: [ANOTHER_STEP],
    expect: 'killed',
  },
  {
    id: 'U984',
    title: 'What is to be done next is not told if the same one has to do it',
    property: 'Whoever has to act next hears of what is to be done',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `(x.owner, x.next_action) <> (w.owner, w.next_action)`,
      replace: `x.owner <> w.owner /* UNSAFE */`,
    }],
    probes: [ANOTHER_STEP],
    expect: 'killed',
  },
  {
    id: 'U985',
    title: 'A short check tells of the newest first',
    property: 'What has waited longest is told first',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `ORDER BY n.late_since, n.subject_id)`,
      replace: `ORDER BY n.late_since DESC /* UNSAFE */, n.subject_id)`,
    }],
    probes: [FORTY],
    expect: 'killed',
  },
  {
    id: 'U986',
    title: 'All queues share one limit, so many late items of one kind keep back those of another',
    property: 'No kind of work waits for another one to be told',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `PARTITION BY n.queue, n.news`,
      replace: `PARTITION BY n.news /* UNSAFE */`,
    }],
    probes: [FORTY],
    expect: 'killed',
  },
  {
    id: 'U987',
    title: 'The limit of a check is ignored',
    property: 'One check writes no more than it was asked to',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `FROM late l WHERE l.place <= p_limit`,
      replace: `FROM late l WHERE l.news /* UNSAFE */`,
    }],
    probes: [FORTY],
    expect: 'killed',
  },
  {
    id: 'U988',
    title: 'Every late item sends an event of its own',
    property: 'A processor that stands still does not send an event for each of its payments',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `'waiting_since', vr.utc_text(q.since)));`,
      replace: `'waiting_since', vr.utc_text(q.since))) FROM generate_series(1, q.new) /* UNSAFE */;`,
    }],
    probes: [FORTY],
    expect: 'killed',
  },
  {
    id: 'U989',
    title: 'The event of a short check says that nothing else is late',
    property: 'An event tells how much is late in all',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `SELECT l.queue, count(*) AS late,`,
      replace: `SELECT l.queue, count(*) FILTER (WHERE l.place <= p_limit) /* UNSAFE */ AS late,`,
    }],
    probes: [FORTY],
    expect: 'killed',
  },
  {
    id: 'U990',
    title: 'A short check does not say what it leaves to the next',
    property: 'Whoever runs the check knows that there is more to tell',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `count(*) FILTER (WHERE l.place > p_limit) AS left_over`,
      replace: `0 /* UNSAFE */ AS left_over`,
    }],
    probes: [FORTY],
    expect: 'killed',
  },
  {
    id: 'U991',
    title: 'The event says that work waits since the last item came',
    property: 'An event tells since when the oldest waits',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `min(l.waits_since) AS since`,
      replace: `max(l.waits_since) /* UNSAFE */ AS since`,
    }],
    probes: [LATE_ONCE],
    expect: 'killed',
  },
  {
    id: 'U992',
    title: 'A queue that is late sends an event with every check, whether or not something is new',
    property: 'Each step is told once',
    foundation: WAITS_TOO_LONG,
    edits: [{ kind: 'function', fn: TELL_LATE, find: `IF q.new > 0 THEN`, replace: `IF true /* UNSAFE */ THEN` }],
    probes: [LATE_ONCE],
    expect: 'killed',
  },
  {
    id: 'U993',
    title: 'The stop of the merchant and the one of its account count the same money twice',
    property: 'What an event says is late is money that stands in the books',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `CASE l.queue WHEN 'STOPPED' THEN max(l.amount) ELSE sum(l.amount) END AS amount`,
      replace: `sum(l.amount) /* UNSAFE */ AS amount`,
    }],
    probes: [TOLD_BY_ACCOUNT],
    expect: 'killed',
  },
  {
    id: 'U994',
    title: 'The stop of a merchant is told for the first of its accounts only',
    property: 'Every account is told of with the money that stands still in it',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `AND y.waits_since = w.waits_since AND y.book_id IS NOT DISTINCT FROM p_book`,
      replace: `AND y.waits_since = w.waits_since /* UNSAFE */`,
    }],
    probes: [TOLD_BY_ACCOUNT],
    expect: 'killed',
  },
  {
    id: 'U995',
    title: 'Two checks at the same time collide',
    property: 'A check that comes second has nothing to add, and does not fail',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `ON CONFLICT ON CONSTRAINT late_work_step DO NOTHING`,
      replace: `/* UNSAFE */`,
    }],
    probes: [TWO_CHECKS],
    expect: 'killed',
  },
  {
    id: 'U996',
    title: 'Two checks write in an order that follows from their own seconds, so each may wait for the other',
    property: 'Checks at the same time never wait in a circle',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: TELL_LATE,
      find: `WHERE l.place <= p_limit ORDER BY l.subject_id, l.queue`,
      replace: `WHERE l.place <= p_limit ORDER BY l.late_since /* UNSAFE */`,
    }],
    probes: [TWO_CHECKS],
    expect: 'killed',
  },
  {
    id: 'U997',
    title: 'The check holds the account until it is over',
    property: 'No payment waits for a check',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: LATE_WORK,
      find: `AND x.book_class = 'SERVICING' ORDER BY x.book_id LOOP`,
      replace: `AND x.book_class = 'SERVICING' ORDER BY x.book_id FOR UPDATE /* UNSAFE */ LOOP`,
    }],
    probes: [TWO_CHECKS],
    expect: 'killed',
  },
  {
    id: 'U998',
    title: 'Evidence that nobody asked about is told after the time that a person has, not after the one of a result',
    property: 'What programs do is late sooner than what people do',
    foundation: WAITS_TOO_LONG,
    edits: [{
      kind: 'function', fn: LATE_WORK,
      find: `v_result := make_interval(secs => p_result_seconds);`,
      replace: `v_result := make_interval(secs => p_review_seconds) /* UNSAFE */;`,
    }],
    probes: [LATE_ONCE],
    expect: 'killed',
  },
  {
    id: 'U999',
    title: 'The check looks at the accounts of every merchant',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: LATE_WORK,
      find: `FROM vr.book x WHERE x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING'`,
      replace: `FROM vr.book x WHERE x.book_class = 'SERVICING' /* UNSAFE */`,
    }],
    probes: [TOLD_ITS_OWN],
    expect: 'held',
    heldBy: 'row-level security on vr.book, forced on the kernel\'s owner, still shows a login only its own tenant\'s books',
  },
  {
    id: 'U1000',
    title: 'The check looks at the accounts of every merchant, and row-level security does not hide them',
    property: 'Nobody learns anything about another merchant',
    edits: [
      {
        kind: 'function', fn: LATE_WORK,
        find: `FROM vr.book x WHERE x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING'`,
        replace: `FROM vr.book x WHERE x.book_class = 'SERVICING' /* UNSAFE */`,
      },
      { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' },
    ],
    probes: [TOLD_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U1001',
    title: 'What was told of one merchant is read by the logins of another',
    property: 'Nobody learns anything about another merchant',
    edits: [{ kind: 'policy', table: 'vr.late_work', policy: 'tenant_scope', using: 'true' }],
    probes: [TOLD_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U1002',
    title: 'The adapter takes the line that sets the money aside for the execution',
    property: 'What the processor sets aside is no evidence that a payment was executed',
    foundation: STATUS_MAPPING,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `if (kind.event === 'SETTLEMENT' || kind.event === 'SET_ASIDE') continue;`,
      replace: `if (kind.event === 'SETTLEMENT') continue; // UNSAFE`,
    }],
    probes: [ASIDE_TOLD, TAKES_AT_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1003',
    title: 'The adapter does not say that a payment failed when its money comes back',
    property: 'What a statement says of the end of a payment reaches the books',
    foundation: STATUS_MAPPING,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `if (kind.event === 'SETTLEMENT' || kind.event === 'SET_ASIDE') continue;`,
      replace: `if (kind.event === 'SETTLEMENT' || kind.event.startsWith('SET_ASIDE')) continue; // UNSAFE`,
    }],
    probes: [ASIDE_TOLD, TAKES_AT_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1004',
    title: 'A payment whose money the processor has set aside is sent again',
    property: 'A payment that the processor has taken does not go out a second time',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVED,
      find: 'OR EXISTS (SELECT 1 FROM vr.set_aside_line l WHERE l.tenant_id',
      replace: 'OR EXISTS (SELECT 1 FROM vr.set_aside_line l WHERE false /* UNSAFE */ AND l.tenant_id',
    }],
    probes: [ASIDE_FOR_NOW],
    expect: 'killed',
  },
  {
    id: 'U1005',
    title: 'More may be set aside for a payment than its amount',
    property: 'A line about money set aside is explained by the payment that it names, or it is a difference',
    foundation: NO_TOLERANCE,
    edits: [{ kind: 'function', fn: SET_ASIDE_WRONG, find: 'WHEN l.amount <> i.amount THEN', replace: 'WHEN false /* UNSAFE */ THEN' }],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1006',
    title: 'Money may be set aside for a payment that nobody has sent',
    property: 'A line about money set aside is explained by the payment that it names, or it is a difference',
    foundation: NO_TOLERANCE,
    edits: [{ kind: 'function', fn: SET_ASIDE_WRONG, find: 'AND i.dispatch_committed_at IS NOT NULL', replace: '/* UNSAFE */' }],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1007',
    title: 'A payment from another account explains the line',
    property: 'A line about money set aside is explained by the payment that it names, or it is a difference',
    foundation: NO_TOLERANCE,
    edits: [{ kind: 'function', fn: PAYMENTS_NAMED, find: 'WHERE x.perimeter_id = p_account AND ', replace: 'WHERE /* UNSAFE */ ' }],
    probes: [TAKEN_ELSEWHERE],
    expect: 'killed',
  },
  {
    id: 'U1008',
    title: 'A payment of another merchant explains the line, and row-level security does not hide it',
    property: 'Nobody learns anything about another merchant',
    foundation: NO_TOLERANCE,
    edits: [
      { kind: 'function', fn: PAYMENTS_NAMED, find: 'WHERE x.perimeter_id = p_account AND ', replace: 'WHERE /* UNSAFE */ ' },
      { kind: 'policy', table: 'vr.execution_instruction', policy: 'tenant_scope', using: 'true' },
    ],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1009',
    title: 'The money of one payment may be taken twice, and may come back twice',
    property: 'A line about money set aside is explained by the payment that it names, or it is a difference',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: SET_ASIDE_WRONG,
      find: 'WHEN i.instruction_id IS NULL OR o.again',
      replace: 'WHEN i.instruction_id IS NULL /* UNSAFE */',
    }],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1010',
    title: 'The money of a payment that has not failed may come back',
    property: 'A line about money set aside is explained by the payment that it names, or it is a difference',
    foundation: STATUS_MAPPING,
    edits: [{
      kind: 'function', fn: SET_ASIDE_WRONG,
      find: `NOT (o.taken AND i.state = 'NO_EXECUTION_PROVEN')`,
      replace: 'NOT o.taken /* UNSAFE */',
    }],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1011',
    title: 'Money comes back that no statement has set aside',
    property: 'A line about money set aside is explained by the payment that it names, or it is a difference',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: SET_ASIDE_WRONG,
      find: `NOT (o.taken AND i.state = 'NO_EXECUTION_PROVEN')`,
      replace: `i.state <> 'NO_EXECUTION_PROVEN' /* UNSAFE */`,
    }],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1012',
    title: 'Money comes back that only a later statement sets aside',
    property: 'A line about money set aside is explained by the payment that it names, or it is a difference',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: SET_ASIDE_WRONG,
      find: `x.event_type = 'SET_ASIDE' AND x.period_from <= l.period_from`,
      replace: `x.event_type = 'SET_ASIDE' /* UNSAFE */`,
    }],
    probes: [BACK_AFTER],
    expect: 'killed',
  },
  {
    id: 'U1013',
    title: 'The debit that the books have for the payment under another reference is not asked about',
    property: 'One payment leaves the account once',
    foundation: ONE_LINE,
    edits: [{
      kind: 'function', fn: SET_ASIDE_WRONG,
      find: 'WHERE h.movement_ref IS NULL AND x.instruction_id = i.instruction_id',
      replace: 'WHERE false /* UNSAFE */ AND x.instruction_id = i.instruction_id',
    }],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1014',
    title: 'The line and the execution are one debit whatever their amounts are',
    property: 'A line about money set aside is explained by the payment that it names, or it is a difference',
    foundation: NO_TOLERANCE,
    edits: [{
      kind: 'function', fn: SET_ASIDE_WRONG,
      find: `(h.event_type, h.direction, h.amount, h.related_ref) = ('EXECUTED', l.direction, l.amount, l.related_ref)`,
      replace: `(h.event_type, h.direction, h.related_ref) = ('EXECUTED', l.direction, l.related_ref) /* UNSAFE */`,
    }],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1015',
    title: 'The statement is compared as if the execution that names the line were another debit',
    property: 'The statement that shows a debit confirms the payment',
    foundation: MATCH_CLEARS,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVEMENTS,
      find: `CASE y.event_type WHEN 'SET_ASIDE' THEN 'EXECUTED' ELSE y.event_type END`,
      replace: 'y.event_type /* UNSAFE */',
    }],
    probes: [ONE_DEBIT],
    expect: 'killed',
  },
  {
    id: 'U1016',
    title: 'Money that did not come back is not missed',
    property: 'Money that a processor keeps of a payment that failed is found by the next statement',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: COMPARE_WITH_BOOKS,
      find: 'vr.set_aside_breaks(s, n.kept)',
      replace: `vr.set_aside_breaks(s, '{}' /* UNSAFE */)`,
    }],
    probes: [NOT_BACK],
    expect: 'killed',
  },
  {
    id: 'U1017',
    title: 'Money is missed before the processor had an hour to give it back',
    property: 'What the clocks and a fast callback explain stops nobody',
    foundation: DATABASE_TIME,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: `c.terminal_at < s.period_to - interval '1 hour'`,
      replace: 'c.terminal_at < s.period_to /* UNSAFE */',
    }],
    probes: [NOT_BACK],
    expect: 'killed',
  },
  {
    id: 'U1018',
    title: 'A failure for which it was too early is not looked at again',
    property: 'Money that a processor keeps of a payment that failed is found by the next statement',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: `min(c.failed_seq) FILTER (WHERE c.terminal_at >= s.period_to - interval '1 hour')`,
      replace: 'NULL::bigint /* UNSAFE */',
    }],
    probes: [NOT_BACK],
    expect: 'killed',
  },
  {
    id: 'U1019',
    title: 'Money that was missing is forgotten by the next statement',
    property: 'What is missing stays missing until a statement shows it',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: `WHERE b.comparison_id = k.comparison_id AND b.kind = 'MISSING' AND b.recorded_event_type = 'SET_ASIDE_RETURNED'`,
      replace: 'WHERE false /* UNSAFE */',
    }],
    probes: [NOT_BACK],
    expect: 'killed',
  },
  {
    id: 'U1020',
    title: 'Only the payments that this statement names are asked about, and not those of the statements before it',
    property: 'Money that a processor keeps of a payment that failed is found by the next statement',
    foundation: MISSING_EVIDENCE,
    edits: [{
      kind: 'function', fn: NOT_SHOWN,
      find: 'AND y.period_from > v_after AND y.period_from <= s.period_from)) x',
      replace: 'AND y.statement_id = s.statement_id /* UNSAFE */)) x',
    }],
    probes: [GOES_ON_FROM],
    expect: 'killed',
  },
  {
    id: 'U1021',
    title: 'A failure has no number',
    property: 'Money that a processor keeps of a payment that failed is found by the next statement',
    foundation: DB_SEQUENCE,
    edits: [{
      kind: 'function', fn: NUMBER_FAILURE,
      find: `NEW.failed_seq := nextval('vr.db_sequence');`,
      replace: 'NEW.failed_seq := NULL; -- UNSAFE',
    }],
    probes: [FAILURES_NUMBERED],
    expect: 'killed',
  },
  {
    id: 'U1022',
    title: 'A failure takes its number without the lock of the book',
    property: 'What a comparison has not seen has a greater number than what it has',
    foundation: LOCKED_FACTS,
    edits: [{
      kind: 'function', fn: NUMBER_FAILURE,
      find: 'PERFORM 1 FROM vr.book b WHERE b.book_id = NEW.book_id FOR UPDATE;',
      replace: '-- UNSAFE:',
    }],
    probes: [FAILURES_NUMBERED],
    expect: 'killed',
  },
  {
    id: 'U1023',
    title: 'A statement is compared before anybody has read that the payment failed',
    property: 'Evidence comes before the comparison that needs it',
    foundation: DURABLE_INBOX,
    edits: [{
      kind: 'function', fn: COMPARE_STATEMENT,
      find: `WHEN 'NO_EXECUTION' THEN EXISTS (`,
      replace: `WHEN 'NO_EXECUTION' THEN false /* UNSAFE */ AND EXISTS (`,
    }],
    probes: [COMES_BACK],
    expect: 'killed',
  },
  {
    id: 'U1024',
    title: 'Word of any failure keeps every statement waiting that names the payment',
    property: 'What a statement does not show does not keep it waiting',
    foundation: EVERY_PERIOD,
    edits: [{
      kind: 'function', fn: COMPARE_STATEMENT,
      find: `WHERE l.statement_id = s.statement_id AND l.event_type = 'SET_ASIDE_RETURNED')`,
      replace: 'WHERE l.statement_id = s.statement_id /* UNSAFE */)',
    }],
    probes: [ONLY_THAT_STATEMENT],
    expect: 'killed',
  },
  {
    id: 'U1025',
    title: 'A statement that shows the return of a payment is compared before the books have the payment',
    property: 'What the processor has not said yet stops nobody',
    foundation: OUT_OF_ORDER,
    edits: [{
      kind: 'function', fn: COMPARE_STATEMENT,
      find: `WHERE i.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') ORDER BY i.dispatch_committed_at LIMIT 1;`,
      replace: 'WHERE false /* UNSAFE */ LIMIT 1;',
    }],
    probes: [PAID_AND_RETURNED],
    expect: 'killed',
  },
  {
    id: 'U1026',
    title: 'The worker does not ask about a payment whose return is all that the statement shows',
    property: 'What no line says is asked for',
    foundation: OUT_OF_ORDER,
    edits: [{
      kind: 'source', file: WORKER,
      find: 'of adapter ? returned : [])',
      replace: 'of [] as typeof returned /* UNSAFE */)',
    }],
    probes: [PAID_AND_RETURNED],
    expect: 'killed',
  },
  {
    id: 'U1027',
    title: 'Money is still set aside although the books have the debit',
    property: 'The merchant is told what the balance of the statement is already without',
    foundation: ALREADY_WITHOUT,
    edits: [{
      kind: 'function', fn: SET_ASIDE_HELD,
      find: 'AND NOT EXISTS (SELECT 1 FROM vr.recorded_debit d WHERE d.instruction_id = i.instruction_id OFFSET 0)',
      replace: '/* UNSAFE */',
    }],
    probes: [FAILED_AND_PAID],
    expect: 'killed',
  },
  {
    id: 'U1028',
    title: 'The merchant is not told that the money of a payment that failed is not back',
    property: 'The merchant is told what the balance of the statement is already without',
    foundation: ALREADY_WITHOUT,
    edits: [{ kind: 'function', fn: SET_ASIDE_IN, find: 'AND x.failed_seq >= (k).open_from', replace: 'AND false /* UNSAFE */' }],
    probes: [NOT_BACK],
    expect: 'killed',
  },
  {
    id: 'U1029',
    title: 'The merchant is not told of money that was missing before',
    property: 'The merchant is told what the balance of the statement is already without',
    foundation: ALREADY_WITHOUT,
    edits: [{
      kind: 'function', fn: SET_ASIDE_IN,
      find: `WHERE y.comparison_id = (k).comparison_id AND y.kind = 'MISSING' AND y.recorded_event_type = 'SET_ASIDE_RETURNED'`,
      replace: 'WHERE false /* UNSAFE */',
    }],
    probes: [NOT_BACK],
    expect: 'killed',
  },
  {
    id: 'U1030',
    title: 'What is set aside is told as of now, and the balance as of its statement',
    property: 'The merchant is told what the balance of the statement is already without',
    foundation: ALREADY_WITHOUT,
    edits: [{ kind: 'function', fn: SET_ASIDE_IN, find: ', p_last_from) h', replace: `, 'infinity' /* UNSAFE */) h` }],
    probes: [AS_OF_THE_BALANCE],
    expect: 'killed',
  },
  {
    id: 'U1031',
    title: 'A payment is not told of a line about it that nothing explains',
    property: 'A merchant sees that its payment is contradicted',
    foundation: SURFACED,
    edits: [{ kind: 'function', fn: SET_ASIDE_CLAIMS, find: 'WHERE a.lines IS NOT NULL', replace: 'WHERE false /* UNSAFE */' }],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1032',
    title: 'A payment that failed may be paid again while its money is missing',
    property: 'Nobody pays again before the difference is explained',
    foundation: SURFACED,
    edits: [{
      kind: 'function', fn: SET_ASIDE_CLAIMS,
      find: 'WHERE p_account = i.perimeter_id AND ',
      replace: 'WHERE false /* UNSAFE */ AND ',
    }],
    probes: [NOT_BACK],
    expect: 'killed',
  },
  {
    id: 'U1033',
    title: 'A payment is not told of a line in the statement of another account',
    property: 'A merchant sees that its payment is contradicted',
    foundation: SURFACED,
    edits: [{
      kind: 'function', fn: PAYMENT_ACCOUNTS,
      find: `WHERE l.tenant_id = i.tenant_id AND l.event_type IN ('SET_ASIDE', 'SET_ASIDE_RETURNED')`,
      replace: 'WHERE false /* UNSAFE */',
    }],
    probes: [TAKEN_ELSEWHERE],
    expect: 'killed',
  },
  {
    id: 'U1034',
    title: 'The queue does not look at the lines about money set aside',
    property: 'The queue and the status of a payment say the same',
    foundation: OPERATIONS_HOME,
    edits: [{
      kind: 'function', fn: STEP_OF_PAYMENT,
      find: `WHERE x.tenant_id = i.tenant_id AND x.event_type IN ('SET_ASIDE', 'SET_ASIDE_RETURNED')`,
      replace: 'WHERE false /* UNSAFE */ AND x.tenant_id = i.tenant_id',
    }],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1035',
    title: 'An execution counts as confirmed although its money came back',
    property: 'What the statements contradict is no confirmed success',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: 'vr.statements_say(uuid,text)',
      find: `WHEN l.same AND r.event_type = 'EXECUTED' AND EXISTS (`,
      replace: 'WHEN false /* UNSAFE */ AND EXISTS (',
    }],
    probes: [PAID_AND_BACK],
    expect: 'killed',
  },
  {
    id: 'U1036',
    title: 'The figures do not look for executions whose money came back',
    property: 'What the statements contradict is no confirmed success',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: CONTRADICTED,
      find: `AND x.event_type = 'SET_ASIDE_RETURNED')) i,`,
      replace: 'AND false /* UNSAFE */)) i,',
    }],
    probes: [PAID_AND_BACK],
    expect: 'killed',
  },
  {
    id: 'U1037',
    title: 'A payment that two lines name is found twice',
    property: 'A difference is counted once',
    foundation: ONE_LINE,
    edits: [{ kind: 'function', fn: PAYMENTS_NAMED, find: 'SELECT DISTINCT CASE', replace: 'SELECT /* UNSAFE */ CASE' }],
    probes: [NOT_EXPLAINED],
    expect: 'killed',
  },
  {
    id: 'U1038',
    title: 'A line in the statement of another account counts for the payment',
    property: 'What is set aside is told of the account that it was taken from',
    foundation: ALREADY_WITHOUT,
    edits: [{ kind: 'function', fn: SET_ASIDE_HELD, find: 'AND l.perimeter_id = p_account AND', replace: '/* UNSAFE */ AND' }],
    probes: [TAKEN_ELSEWHERE],
    expect: 'killed',
  },
  {
    id: 'U1039',
    title: 'The payments that failed are found by reading every payment of the account',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.execution_instruction_failed' }],
    probes: [ONE_PERIOD],
    expect: 'killed',
  },
  {
    id: 'U1040',
    title: 'What was set aside for a payment is found by reading every line of the merchant',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.statement_line_set_aside' }],
    probes: [ONE_PERIOD],
    expect: 'killed',
  },
  {
    id: 'U1041',
    title: 'Whether a payment has left is asked of its movements and its reports, and not of what was set aside for it',
    property: 'A payment that the processor has taken does not go out a second time',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: PAYMENT_MOVED,
      find: `IN ('SET_ASIDE', 'SET_ASIDE_RETURNED')
                        AND l.related_ref = i.provider_execution_id::text)`,
      replace: `IN ('SET_ASIDE', 'SET_ASIDE_RETURNED')
                        AND false) /* UNSAFE: nobody looks there */`,
    }],
    probes: [ASIDE_FOR_NOW],
    expect: 'killed',
  },
  {
    id: 'U1042',
    title: 'The queue of work is compiled before it runs, by a server that does so with costly queries',
    property: 'A command does not wait until a query is compiled',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: WORK_QUEUE,
      find: " SET jit TO 'off'\n",
      replace: ' -- UNSAFE: the server knows best what to compile\n',
    }],
    probes: [ONE_PLAN],
    expect: 'killed',
  },
  {
    id: 'U1043',
    title: 'What waits for a person\'s approval is not passed over',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: MAKER_CHECKER,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'AND NOT EXISTS (SELECT 1 FROM vr.payout_review w WHERE w.order_id = r.order_id AND w.approved_at IS NULL OFFSET 0)',
      replace: '/* UNSAFE */',
    }],
    probes: [WAITS_FOR_A_PERSON],
    expect: 'held',
    heldBy: 'the step that the queue and the status give the payment is asked as well, and that is APPROVE',
  },
  {
    id: 'U1044',
    title: 'A gateway is told to send what a person has not approved',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: MAKER_CHECKER,
    edits: [
      {
        kind: 'function', fn: GATEWAY_WORK,
        find: 'AND NOT EXISTS (SELECT 1 FROM vr.payout_review w WHERE w.order_id = r.order_id AND w.approved_at IS NULL OFFSET 0)',
        replace: '/* UNSAFE */',
      },
      {
        kind: 'function', fn: GATEWAY_WORK,
        find: `WHERE vr.next_step(o.o, h.i, h.r, b, v.integration, p_at) = 'AWAIT_DISPATCH'`,
        replace: 'WHERE true /* UNSAFE */',
      },
    ],
    probes: [WAITS_FOR_A_PERSON],
    expect: 'killed',
  },
  {
    id: 'U1045',
    title: 'The step that the queue gives a payment is not asked before a gateway is told to send it',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `WHERE vr.next_step(o.o, h.i, h.r, b, v.integration, p_at) = 'AWAIT_DISPATCH'`,
      replace: 'WHERE true /* UNSAFE */',
    }],
    probes: [HAS_MOVED, SAID_TO_MOVE],
    expect: 'killed',
  },
  {
    id: 'U1046',
    title: 'A gateway is told to send from an account that is closed',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: REVOKED_AUTHORITY,
    edits: [{ kind: 'function', fn: GATEWAY_WORK, find: 'WHERE v_open AND r.tenant_id', replace: 'WHERE /* UNSAFE */ r.tenant_id' }],
    probes: [CLOSED_FOR_NOW],
    expect: 'killed',
  },
  {
    id: 'U1047',
    title: 'A gateway is told to send what it had committed before the account was closed',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: REVOKED_AUTHORITY,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `WHERE v_open AND i.tenant_id = b.tenant_id AND i.book_id = b.book_id AND i.state = 'DISPATCH_COMMITTED'`,
      replace: `WHERE /* UNSAFE */ i.tenant_id = b.tenant_id AND i.book_id = b.book_id AND i.state = 'DISPATCH_COMMITTED'`,
    }],
    probes: [CLOSED_FOR_NOW],
    expect: 'killed',
  },
  {
    id: 'U1048',
    title: 'A gateway is told to send again from an account that is closed',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: REVOKED_AUTHORITY,
    edits: [{ kind: 'function', fn: GATEWAY_WORK, find: 'WHERE v_open AND v.guarantees', replace: 'WHERE /* UNSAFE */ v.guarantees' }],
    probes: [CLOSED_FOR_NOW],
    expect: 'killed',
  },
  {
    id: 'U1049',
    title: 'A gateway is told to send again without a look at what the processor guarantees',
    property: 'A request goes out again only if the processor is known to take the same one once, and while it does',
    foundation: NO_BLIND_REPLAY,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `WHERE v_open AND v.guarantees->>'SAME_REQUEST_ONCE' = 'YES'`,
      replace: 'WHERE v_open /* UNSAFE */',
    }],
    probes: [WHILE_IT_IS_TAKEN_ONCE],
    expect: 'held',
    heldBy: 'an integration has a time in which the same request is taken once only together with a YES, and without that time nothing is named',
  },
  {
    id: 'U1050',
    title: 'A gateway is told to send again for a day, whatever the processor guarantees',
    property: 'A request goes out again only if the processor is known to take the same one once, and while it does',
    foundation: NO_BLIND_REPLAY,
    edits: [
      {
        kind: 'function', fn: GATEWAY_WORK,
        find: `WHERE v_open AND v.guarantees->>'SAME_REQUEST_ONCE' = 'YES'`,
        replace: 'WHERE v_open /* UNSAFE */',
      },
      {
        kind: 'function', fn: GATEWAY_WORK,
        find: 'make_interval(secs => v.resend_seconds) AS until',
        replace: 'make_interval(secs => coalesce(v.resend_seconds, 86400)) /* UNSAFE */ AS until',
      },
    ],
    probes: [WHILE_IT_IS_TAKEN_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1051',
    title: 'A gateway is told to send again when the processor no longer knows the first request',
    property: 'A request goes out again only if the processor is known to take the same one once, and while it does',
    foundation: NO_BLIND_REPLAY,
    edits: [{ kind: 'function', fn: GATEWAY_WORK, find: ' AND p_at < a.until', replace: ' /* UNSAFE */' }],
    probes: [WHILE_IT_IS_TAKEN_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1052',
    title: 'After a restore a gateway is told to send what one had committed before',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `AND i.authorization_epoch = v_epoch AND coalesce(i.integration = v.integration, true)
                  AND NOT EXISTS (SELECT 1 FROM vr.send_authorization`,
      replace: `AND true /* UNSAFE */ AND coalesce(i.integration = v.integration, true)
                  AND NOT EXISTS (SELECT 1 FROM vr.send_authorization`,
    }],
    probes: [SENT_BY_THE_LOST],
    expect: 'killed',
  },
  {
    id: 'U1053',
    title: 'After a restore a gateway is told to send again what was in doubt before',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `AND i.authorization_epoch = v_epoch AND coalesce(i.integration = v.integration, true)
                  -- The processor says`,
      replace: `AND true /* UNSAFE */ AND coalesce(i.integration = v.integration, true)
                  -- The processor says`,
    }],
    probes: [SENT_BY_THE_LOST],
    expect: 'killed',
  },
  {
    id: 'U1054',
    title: 'A gateway is told to send what was committed for another integration',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `AND i.authorization_epoch = v_epoch AND coalesce(i.integration = v.integration, true)
                  AND NOT EXISTS (SELECT 1 FROM vr.send_authorization`,
      replace: `AND i.authorization_epoch = v_epoch AND true /* UNSAFE */
                  AND NOT EXISTS (SELECT 1 FROM vr.send_authorization`,
    }],
    probes: [NO_OTHER],
    expect: 'killed',
  },
  {
    id: 'U1055',
    title: 'A gateway is told to send again, through one integration, what went out through another',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `AND i.authorization_epoch = v_epoch AND coalesce(i.integration = v.integration, true)
                  -- The processor says`,
      replace: `AND i.authorization_epoch = v_epoch AND true /* UNSAFE */
                  -- The processor says`,
    }],
    probes: [NO_OTHER],
    expect: 'killed',
  },
  {
    id: 'U1056',
    title: 'What waits since before 0048 and names no integration is forgotten',
    property: 'Whatever a command of the gateway would take is named',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'source', file: DISPATCH_MIGRATION,
      find: 'coalesce(i.integration = v.integration, true) OFFSET 0) x',
      replace: 'i.integration = v.integration /* UNSAFE */ OFFSET 0) x',
    }],
    probes: [FROM_BEFORE_0048],
    expect: 'killed',
  },
  {
    id: 'U1057',
    title: 'What was committed before 0048 and names no integration is forgotten',
    property: 'Whatever a command of the gateway would take is named',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'source', file: DISPATCH_MIGRATION,
      find: `AND i.authorization_epoch = v_epoch AND coalesce(i.integration = v.integration, true)
                  AND NOT EXISTS (SELECT 1 FROM vr.send_authorization`,
      replace: `AND i.authorization_epoch = v_epoch AND i.integration = v.integration /* UNSAFE */
                  AND NOT EXISTS (SELECT 1 FROM vr.send_authorization`,
    }],
    probes: [FROM_BEFORE_0048],
    expect: 'killed',
  },
  {
    id: 'U1058',
    title: 'What is in doubt since before 0048 and names no integration is forgotten',
    property: 'Whatever a command of the gateway would take is named',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'source', file: DISPATCH_MIGRATION,
      find: `AND i.authorization_epoch = v_epoch AND coalesce(i.integration = v.integration, true)
                  -- The processor says`,
      replace: `AND i.authorization_epoch = v_epoch AND i.integration = v.integration /* UNSAFE */
                  -- The processor says`,
    }],
    probes: [FROM_BEFORE_0048],
    expect: 'killed',
  },
  {
    id: 'U1059',
    title: 'A gateway is told to send what it had committed although the money has moved',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `WHERE NOT vr.payment_moved(c.i) AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- One that is closed`,
      replace: `WHERE true /* UNSAFE */ AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- One that is closed`,
    }],
    probes: [HAS_MOVED, SAID_TO_MOVE],
    expect: 'killed',
  },
  {
    id: 'U1060',
    title: 'A gateway is told to send again although the money has moved',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `WHERE NOT vr.payment_moved(c.i) AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- Nobody hands it out`,
      replace: `WHERE true /* UNSAFE */ AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- Nobody hands it out`,
    }],
    probes: [HAS_MOVED],
    expect: 'killed',
  },
  {
    id: 'U1061',
    title: 'A gateway is told to send what it had committed although another attempt may have been paid',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `WHERE NOT vr.payment_moved(c.i) AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- One that is closed`,
      replace: `WHERE NOT vr.payment_moved(c.i) AND true /* UNSAFE */
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- One that is closed`,
    }],
    probes: [OVERTAKEN],
    expect: 'killed',
  },
  {
    id: 'U1062',
    title: 'A gateway is told to send again although another attempt may have been paid',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: NO_REISSUE,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `WHERE NOT vr.payment_moved(c.i) AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- Nobody hands it out`,
      replace: `WHERE NOT vr.payment_moved(c.i) AND true /* UNSAFE */
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- Nobody hands it out`,
    }],
    probes: [IN_HAND],
    expect: 'killed',
  },
  {
    id: 'U1063',
    title: 'What the processor has reported once stops a payment for good, also when a complete statement does not show it',
    property: 'Whatever a command of the gateway would take is named',
    foundation: NEXT_STEP,
    edits: [{ kind: 'function', fn: GATEWAY_WORK, find: 'AND coalesce(x.received_at >= v_shown, true)', replace: '/* UNSAFE */' }],
    probes: [SAID_TO_MOVE],
    expect: 'killed',
  },
  {
    id: 'U1064',
    title: 'A request that a gateway has in its hands counts as left behind',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: NO_BLIND_REPLAY,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `AND i.dispatch_committed_at <= p_left_until AND i.instruction_id <> ALL (p_leave)
                  AND i.authorization_epoch = v_epoch AND (i.integration IS NULL OR`,
      replace: `AND i.dispatch_committed_at <= p_at /* UNSAFE */ AND i.instruction_id <> ALL (p_leave)
                  AND i.authorization_epoch = v_epoch AND (i.integration IS NULL OR`,
    }],
    probes: [FROM_READY_TO_ARRIVED],
    expect: 'killed',
  },
  {
    id: 'U1065',
    title: 'A payment that a gateway has just committed counts as left behind',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: NO_BLIND_REPLAY,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `AND i.dispatch_committed_at <= p_left_until AND i.instruction_id <> ALL (p_leave)
                  AND i.authorization_epoch = v_epoch AND coalesce(`,
      replace: `AND i.dispatch_committed_at <= p_at /* UNSAFE */ AND i.instruction_id <> ALL (p_leave)
                  AND i.authorization_epoch = v_epoch AND coalesce(`,
    }],
    probes: [NEVER_HANDED_OUT],
    expect: 'killed',
  },
  {
    id: 'U1066',
    title: 'A request that was handed out counts as one that never left',
    property: 'A request goes out again only if the processor is known to take the same one once, and while it does',
    foundation: NO_BLIND_REPLAY,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'AND NOT EXISTS (SELECT 1 FROM vr.send_authorization a WHERE a.instruction_id = i.instruction_id OFFSET 0)',
      replace: '/* UNSAFE */',
    }],
    probes: [CLOSED_FOR_NOW, NEVER_HANDED_OUT],
    expect: 'killed',
  },
  {
    id: 'U1067',
    title: 'A payment whose gateway died before the request was handed to it is named to nobody',
    property: 'Whatever a command of the gateway would take is named',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `WHERE NOT vr.payment_moved(c.i) AND NOT vr.another_attempt_open((c.i).tenant_id, (c.i).order_id)
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- One that is closed`,
      replace: `WHERE false /* UNSAFE */
        ORDER BY c.dispatch_committed_at, c.instruction_id LIMIT p_limit + 1)
      UNION ALL
      -- One that is closed`,
    }],
    probes: [NEVER_HANDED_OUT],
    expect: 'killed',
  },
  {
    id: 'U1068',
    title: 'A gateway is told to give back a hold for a payment that the lost database may have sent',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'AND coalesce(x.authorization_epoch >= v_lost, true) OFFSET 0) i',
      replace: '/* UNSAFE */ OFFSET 0) i',
    }],
    probes: [SENT_BY_THE_LOST],
    expect: 'killed',
  },
  {
    id: 'U1069',
    title: 'What a gateway has in its hands is named to it again',
    property: 'A gateway with many payments in its hands is told of the others',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'WHERE i.order_id = r.order_id AND i.instruction_id <> ALL (p_leave) AND',
      replace: 'WHERE i.order_id = r.order_id /* UNSAFE */ AND',
    }],
    probes: [ENDS_FIRST],
    expect: 'killed',
  },
  {
    id: 'U1070',
    title: 'What ends last comes first',
    property: 'What ends first is named first, and whoever is told of a part learns that there is more',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'ORDER BY x.due, x.instruction_id)',
      replace: 'ORDER BY x.due DESC /* UNSAFE */, x.instruction_id)',
    }],
    probes: [ENDS_FIRST],
    expect: 'killed',
  },
  {
    id: 'U1071',
    title: 'The answer does not say that more waits',
    property: 'What ends first is named first, and whoever is told of a part learns that there is more',
    foundation: NEXT_STEP,
    edits: [{ kind: 'function', fn: GATEWAY_WORK, find: 'FILTER (WHERE y.place > p_limit)', replace: 'FILTER (WHERE false /* UNSAFE */)' }],
    probes: [ENDS_FIRST],
    expect: 'killed',
  },
  {
    id: 'U1072',
    title: 'A gateway may ask about an account of any merchant',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: DISPATCH_WORK,
      find: `AND x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING'`,
      replace: `/* UNSAFE */ AND x.book_class = 'SERVICING'`,
    }],
    probes: [ITS_OWN_ACCOUNT],
    expect: 'held',
    heldBy: 'row-level security on vr.book, forced on the kernel\'s owner, still shows a login only its own tenant\'s books',
  },
  {
    id: 'U1073',
    title: 'A gateway may ask about an account of any merchant, and row-level security does not hide it',
    property: 'Nobody learns anything about another merchant',
    edits: [
      {
        kind: 'function', fn: DISPATCH_WORK,
        find: `AND x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING'`,
        replace: `/* UNSAFE */ AND x.book_class = 'SERVICING'`,
      },
      { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' },
    ],
    probes: [ITS_OWN_ACCOUNT],
    expect: 'killed',
  },
  {
    id: 'U1074',
    title: 'What is held is found without an order',
    property: 'What a command reads does not grow with what waits',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'index', index: 'vr.reservation_held',
      instead: `CREATE INDEX reservation_held ON vr.reservation (tenant_id, book_id) WHERE principal_state = 'HELD'`,
    }],
    probes: [TOLD_OF_SIXTEEN],
    expect: 'killed',
  },
  {
    id: 'U1075',
    title: 'What was sent and has no end is found without an order',
    property: 'What a command reads does not grow with what waits',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'index', index: 'vr.execution_instruction_open',
      instead: 'CREATE INDEX execution_instruction_open ON vr.execution_instruction (tenant_id, book_id) '
             + 'WHERE state IN (\'DISPATCH_COMMITTED\', \'ACKNOWLEDGED\', \'UNKNOWN\')',
    }],
    probes: [TOLD_OF_SIXTEEN],
    expect: 'killed',
  },
  {
    id: 'U1076',
    title: 'What waits for a person is asked for its step, payment by payment',
    property: 'What a command reads does not grow with what waits',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'AND NOT EXISTS (SELECT 1 FROM vr.payout_review w WHERE w.order_id = r.order_id AND w.approved_at IS NULL OFFSET 0)',
      replace: '/* UNSAFE */',
    }],
    probes: [TOLD_OF_SIXTEEN],
    expect: 'killed',
  },
  {
    id: 'U1077',
    title: 'What the processor calls executed is asked for its money, payment by payment',
    property: 'What a command reads does not grow with what waits',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: `AND NOT EXISTS (SELECT 1 FROM vr.observation x
                                   WHERE x.tenant_id = i.tenant_id AND x.provider_execution_id = i.provider_execution_id
                                     AND x.perimeter_id = i.perimeter_id AND x.assertion = 'EXECUTED'
                                     AND coalesce(x.received_at >= v_shown, true) OFFSET 0)`,
      replace: '/* UNSAFE */',
    }],
    probes: [TOLD_OF_SIXTEEN],
    expect: 'killed',
  },
  {
    id: 'U1078',
    title: 'A gateway that goes on behind a payment in doubt is told of the ones before it again',
    property: 'A gateway goes through all payments in doubt, and the old ones do not hide the others',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'AND (i.dispatch_committed_at, i.instruction_id) > (p_from, p_id)',
      replace: '/* UNSAFE */',
    }],
    probes: [ENDS_FIRST],
    expect: 'killed',
  },
  {
    id: 'U1079',
    title: 'Nobody asks what became of a payment in doubt',
    property: 'What the books do not know yet is asked about, and nothing else',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'function', fn: QUESTIONS_OF_BOOK,
      find: `('ACKNOWLEDGED'), ('UNKNOWN')) AS s (state)
          CROSS JOIN LATERAL (
                SELECT x.*, vr.not_found_through(x) AS through FROM vr.execution_instruction x`,
      replace: `('ACKNOWLEDGED') /* UNSAFE */) AS s (state)
          CROSS JOIN LATERAL (
                SELECT x.*, vr.not_found_through(x) AS through FROM vr.execution_instruction x`,
    }],
    probes: [FROM_SENT_TO_KNOWN],
    expect: 'killed',
  },
  {
    id: 'U1080',
    title: 'Nobody asks what became of a payment that the processor has accepted',
    property: 'What the books do not know yet is asked about, and nothing else',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'function', fn: QUESTIONS_OF_BOOK,
      find: `('ACKNOWLEDGED'), ('UNKNOWN')) AS s (state)
          CROSS JOIN LATERAL (
                SELECT x.*, vr.not_found_through(x) AS through FROM vr.execution_instruction x`,
      replace: `('UNKNOWN') /* UNSAFE */) AS s (state)
          CROSS JOIN LATERAL (
                SELECT x.*, vr.not_found_through(x) AS through FROM vr.execution_instruction x`,
    }],
    probes: [FROM_SENT_TO_KNOWN],
    expect: 'killed',
  },
  {
    id: 'U1081',
    title: 'The fee of a payment that may cost nothing is asked for, for good',
    property: 'What the books do not know yet is asked about, and nothing else',
    foundation: LOST_MESSAGE,
    edits: [{ kind: 'function', fn: QUESTIONS_OF_BOOK, find: ' AND x.fee_cap > 0', replace: ' /* UNSAFE */' }],
    probes: [MAY_HAVE_COST],
    expect: 'killed',
  },
  {
    id: 'U1082',
    title: 'The fee of a payment is asked for before it has ended',
    property: 'What the books do not know yet is asked about, and nothing else',
    foundation: LOST_MESSAGE,
    edits: [{ kind: 'function', fn: QUESTIONS_OF_BOOK, find: ` AND x.principal_state IN ('CONSUMED', 'RELEASED')`, replace: ' /* UNSAFE */' }],
    probes: [FROM_SENT_TO_KNOWN],
    expect: 'killed',
  },
  {
    id: 'U1083',
    title: 'Money that can be used is asked about',
    property: 'What the books do not know yet is asked about, and nothing else',
    foundation: LOST_MESSAGE,
    edits: [{ kind: 'function', fn: QUESTIONS_OF_BOOK, find: ` AND x.state = 'PROVISIONAL'`, replace: ' /* UNSAFE */' }],
    probes: [UNTIL_IT_CAN_BE_USED],
    expect: 'killed',
  },
  {
    id: 'U1084',
    title: 'Whoever goes on behind a payment without an end is told of the ones before it again',
    property: 'Every question is asked in its turn, however long others stay open',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'function', fn: QUESTIONS_OF_BOOK,
      find: 'AND (x.dispatch_committed_at, x.instruction_id) > (p_result_at, p_result)',
      replace: '/* UNSAFE */',
    }],
    probes: [THE_OLDEST_FIRST],
    expect: 'killed',
  },
  {
    id: 'U1085',
    title: 'Whoever goes on behind a fee that is not known is told of the ones before it again',
    property: 'Every question is asked in its turn, however long others stay open',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'function', fn: QUESTIONS_OF_BOOK,
      find: 'AND (x.created_at, x.reservation_id) > (p_fee_at, p_fee)',
      replace: '/* UNSAFE */',
    }],
    probes: [THE_OLDEST_FIRST],
    expect: 'killed',
  },
  {
    id: 'U1086',
    title: 'Whoever goes on behind a credit that is pending is told of the ones before it again',
    property: 'Every question is asked in its turn, however long others stay open',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'function', fn: QUESTIONS_OF_BOOK,
      find: 'AND (x.created_at, x.collection_id) > (p_release_at, p_release)',
      replace: '/* UNSAFE */',
    }],
    probes: [THE_OLDEST_FIRST],
    expect: 'killed',
  },
  {
    id: 'U1087',
    title: 'The answer does not say that more questions are open',
    property: 'Every question is asked in its turn, however long others stay open',
    foundation: LOST_MESSAGE,
    edits: [{ kind: 'function', fn: QUESTIONS_OF_BOOK, find: 'FILTER (WHERE q.place > p_limit)', replace: 'FILTER (WHERE false /* UNSAFE */)' }],
    probes: [THE_OLDEST_FIRST],
    expect: 'killed',
  },
  {
    id: 'U1088',
    title: 'The worker begins with the oldest questions each time',
    property: 'Every question is asked in its turn, however long others stay open',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'source', file: 'modules/execution/evidence.ts',
      find: '    for (const about of more) this.last[about] = questions.findLast((q) => q.about === about)!.subject_id;',
      replace: '    // UNSAFE: the older ones will be answered soon',
    }],
    probes: [A_FEW_THINGS],
    expect: 'killed',
  },
  {
    id: 'U1089',
    title: 'After a restore the worker goes on behind a payment that the database does not know',
    property: 'Every question is asked in its turn, however long others stay open',
    foundation: LOST_MESSAGE,
    edits: [
      {
        kind: 'source', file: 'modules/execution/evidence.ts',
        find: `    this.last = { RESULT: null, FEE: null, RELEASE: null, REQUEST: null };
`,
        replace: '',
      },
      {
        kind: 'source', file: 'modules/execution/evidence.ts',
        find: '    for (const about of more) this.last[about] = questions.findLast((q) => q.about === about)!.subject_id;',
        replace: `    this.last = { RESULT: null, FEE: null, RELEASE: null, REQUEST: null }; // UNSAFE: only when the kernel has answered
    for (const about of more) this.last[about] = questions.findLast((q) => q.about === about)!.subject_id;`,
      },
    ],
    probes: [{ file: T.worker, test: 'after a round that failed it begins with the oldest again' }],
    expect: 'killed',
  },
  {
    id: 'U1090',
    title: 'An answer that the kernel does not take ends the round',
    property: 'Every question is asked in its turn, however long others stay open',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'source', file: 'modules/execution/evidence.ts',
      find: `        if (!malformed(err)) throw err;
        unanswered(err);`,
      replace: '        throw err; // UNSAFE: somebody has to look at it',
    }],
    probes: [{ file: T.worker, test: 'an answer of the processor that the kernel does not take' }],
    expect: 'killed',
  },
  {
    id: 'U1091',
    title: 'A worker may ask about an account of any merchant',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: OPEN_QUESTIONS,
      find: `AND x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING'`,
      replace: `/* UNSAFE */ AND x.book_class = 'SERVICING'`,
    }],
    probes: [OF_ITS_OWN_MERCHANT],
    expect: 'held',
    heldBy: 'row-level security on vr.book, forced on the kernel\'s owner, still shows a login only its own tenant\'s books',
  },
  {
    id: 'U1092',
    title: 'A worker may ask about an account of any merchant, and row-level security does not hide it',
    property: 'Nobody learns anything about another merchant',
    edits: [
      {
        kind: 'function', fn: OPEN_QUESTIONS,
        find: `AND x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING'`,
        replace: `/* UNSAFE */ AND x.book_class = 'SERVICING'`,
      },
      { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' },
    ],
    probes: [OF_ITS_OWN_MERCHANT],
    expect: 'killed',
  },
  {
    id: 'U1093',
    title: 'The questions go on behind a credit of another account',
    property: 'Every question is asked in its turn, however long others stay open',
    edits: [{
      kind: 'function', fn: OPEN_QUESTIONS,
      find: 'WHERE x.collection_id = p_release_after AND x.tenant_id = c.tenant_id AND x.book_id = b.book_id',
      replace: 'WHERE x.collection_id = p_release_after AND x.tenant_id = c.tenant_id /* UNSAFE */',
    }],
    probes: [OF_ITS_OWN_MERCHANT],
    expect: 'killed',
  },
  {
    id: 'U1094',
    title: 'Payments whose fee is not known are found without an order',
    property: 'What a command reads does not grow with what its merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'index', index: 'vr.reservation_fee_open',
      instead: 'CREATE INDEX reservation_fee_open ON vr.reservation (tenant_id, book_id) '
             + `WHERE fee_state = 'HELD' AND principal_state IN ('CONSUMED', 'RELEASED') AND fee_cap > 0`,
    }],
    probes: [TOLD_OF_A_HUNDRED],
    expect: 'killed',
  },
  {
    id: 'U1095',
    title: 'Credits whose money cannot be used yet are found without an order',
    property: 'What a command reads does not grow with what its merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'index', index: 'vr.collection_pending',
      instead: `CREATE INDEX collection_pending ON vr.collection (tenant_id, book_id) WHERE state = 'PROVISIONAL'`,
    }],
    probes: [TOLD_OF_A_HUNDRED],
    expect: 'killed',
  },
  {
    id: 'U1096',
    title: 'The place behind which the answer goes on is worked out in the comparison',
    property: 'What a command reads does not grow with what its merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: QUESTIONS_OF_BOOK,
      find: 'AND (x.created_at, x.collection_id) > (p_release_at, p_release)',
      replace: `AND (x.created_at, x.collection_id) > (coalesce(p_release_at, '-infinity') /* UNSAFE */, p_release)`,
    }],
    probes: [TOLD_OF_A_HUNDRED],
    expect: 'killed',
  },
  {
    id: 'U1097',
    title: 'Of the payments with one name only the newest is found',
    property: 'Whoever has a name of a payment finds it, and everything else that has this name',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `FROM q JOIN b USING (book_id)`,
      replace: `FROM (SELECT * FROM q ORDER BY q.at DESC, q.id DESC LIMIT 1) q /* UNSAFE */ JOIN b USING (book_id)`,
    }],
    probes: [ONE_NAME],
    expect: 'killed',
  },
  {
    id: 'U1098',
    title: 'A name that looks like an id of the kernel is not looked for among the references of the merchant',
    property: 'Whoever has a name of a payment finds it, and everything else that has this name',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `FROM vr.payment_order x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name`,
      replace: `FROM vr.payment_order x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name AND p_id IS NULL /* UNSAFE */`,
    }],
    probes: [ONE_NAME],
    expect: 'killed',
  },
  {
    id: 'U1099',
    title: 'What was taken for the payment of a player names a payment of another account',
    property: 'Whoever has a name of a payment finds it, and everything else that has this name',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE y.perimeter_id = m.perimeter_id AND y.movement_ref = m.credit_ref`,
      replace: `WHERE y.perimeter_id IN (SELECT b.perimeter_id FROM b) /* UNSAFE */ AND y.movement_ref = m.credit_ref`,
    }],
    probes: [ONE_NAME],
    expect: 'killed',
  },
  {
    id: 'U1100',
    title: 'What is said to have come back is found only once two people have decided on it',
    property: 'Whoever has a name of a payment finds it, and everything else that has this name',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `y.movement_ref = p_name AND y.state <> 'REJECTED_EVIDENCE'`,
      replace: `y.movement_ref = p_name AND y.state = 'POSTED' /* UNSAFE */`,
    }],
    probes: [BY_EACH_NAME, BY_THE_BANK],
    expect: 'killed',
  },
  {
    id: 'U1101',
    title: 'What finance has rejected is still said to belong to the payment',
    property: 'Whoever has a name of a payment finds it, and everything else that has this name',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: ` AND y.state <> 'REJECTED_EVIDENCE'`,
      replace: ` /* UNSAFE */`,
    }],
    probes: [NOT_A_PART],
    expect: 'killed',
  },
  {
    id: 'U1102',
    title: 'The beginning of a name is enough',
    property: 'Nobody learns anything by trying parts of a name',
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `FROM vr.payment_order x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name`,
      replace: `FROM vr.payment_order x WHERE x.tenant_id = p_tenant AND starts_with(x.merchant_ref, p_name) /* UNSAFE */`,
    }],
    probes: [NOT_A_PART],
    expect: 'killed',
  },
  {
    id: 'U1103',
    title: 'After a restore a merchant is told that there is no such payment',
    property: 'After a restore nobody is told anything about the books before the merchant has resumed',
    edits: [{
      kind: 'function', fn: FIND_PAYMENTS,
      find: `PERFORM vr.require_resumed(c.tenant_id, 'which payment has this name');`,
      replace: `-- UNSAFE: what is there can be shown`,
    }],
    probes: [NO_SUCH_PAYMENT],
    expect: 'killed',
  },
  {
    id: 'U1104',
    title: 'A key that may only pay finds the payments of the merchant',
    property: 'A key does only what its scopes name',
    edits: [{
      kind: 'function', fn: FIND_PAYMENTS,
      find: `vr.require_api_scope('read')`,
      replace: `vr.require_api_scope('payout') /* UNSAFE */`,
    }],
    probes: [FINDS_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U1105',
    title: 'A payment of any merchant is found by its name',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE x.tenant_id = p_tenant AND x.book_class = 'SERVICING'`,
      replace: `WHERE /* UNSAFE */ x.book_class = 'SERVICING'`,
    }, {
      kind: 'function', fn: FOUND_BY_NAME,
      find: `FROM vr.payment_order x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name`,
      replace: `FROM vr.payment_order x WHERE /* UNSAFE */ x.merchant_ref = p_name`,
    }, {
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE y.order_id = f.order_id AND y.tenant_id = p_tenant`,
      replace: `WHERE y.order_id = f.order_id /* UNSAFE */`,
    }],
    probes: [FINDS_ITS_OWN],
    expect: 'held',
    heldBy: 'row-level security on the payments and the books, forced on the kernel\'s owner, still shows a login only those of its own tenant',
  },
  {
    id: 'U1106',
    title: 'A payment of any merchant is found by its name, and row-level security does not hide it',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE x.tenant_id = p_tenant AND x.book_class = 'SERVICING'`,
      replace: `WHERE /* UNSAFE */ x.book_class = 'SERVICING'`,
    }, {
      kind: 'function', fn: FOUND_BY_NAME,
      find: `FROM vr.payment_order x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name`,
      replace: `FROM vr.payment_order x WHERE /* UNSAFE */ x.merchant_ref = p_name`,
    }, {
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE y.order_id = f.order_id AND y.tenant_id = p_tenant`,
      replace: `WHERE y.order_id = f.order_id /* UNSAFE */`,
    }, { kind: 'policy', table: 'vr.payment_order', policy: 'tenant_scope', using: 'true' }, { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' }],
    probes: [FINDS_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U1107',
    title: 'Which settlements a credit of the bank has paid is found by reading them all',
    property: 'What a command reads does not grow with what its merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.discharge_receipt' }],
    probes: [NAME_OF_THE_BANK],
    expect: 'killed',
  },
  {
    id: 'U1108',
    title: 'The sender looks at the last of its keys only',
    property: 'A key that is marked as used means that the request may have left, whatever the database knows',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'source', file: SENDER,
      find: `    if (held.state === way.unsent && last?.left) {
`,
      replace: `    if (held.state === way.unsent && last?.used) { // UNSAFE: a refused key was written behind it
`,
    }],
    probes: [EARLIER_KEY],
    expect: 'killed',
  },
];

// What is newer. The type checker gives up on one list of so many.
const LISTED_SINCE_0071: UnsafeVariant[] = [
  {
    id: 'U1109',
    title: 'A request to a player is sent again through a processor that may ask the player twice',
    property: 'A player is asked once for one payment',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'function', fn: DISPATCH_COLLECTION,
      find: `IF v_int.guarantees->>'SAME_REQUEST_ONCE' IS DISTINCT FROM 'YES' THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [ASKED_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1110',
    title: 'A request to a player is sent again when the processor no longer knows the first one',
    property: 'A player is asked once for one payment',
    foundation: BLIND_RESEND,
    edits: [{
      kind: 'function', fn: DISPATCH_COLLECTION,
      find: `IF clock_timestamp() >= v_since + make_interval(secs => v_int.resend_seconds) THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [ASKED_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1111',
    title: 'A request in doubt is handed out again under the key of its first send',
    property: 'A key gets its answer again only while nothing was reported under it',
    edits: [{
      kind: 'function', fn: DISPATCH_COLLECTION,
      find: `AND (v_first OR x.state <> 'UNKNOWN') THEN`,
      replace: `AND x.state <> 'UNKNOWN' /* UNSAFE */ THEN`,
    }],
    probes: [ASKED_IN_DOUBT],
    expect: 'killed',
  },
  {
    id: 'U1112',
    title: 'A lost answer is given again after the time of the request',
    property: 'What stops a request holds for whoever asks next, also under the same key',
    edits: [{
      kind: 'function', fn: DISPATCH_COLLECTION,
      find: `IF clock_timestamp() >= x.open_until THEN`,
      replace: `IF NOT v_replayed /* UNSAFE */ AND clock_timestamp() >= x.open_until THEN`,
    }],
    probes: [NOBODY_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1113',
    title: 'A paused merchant and a frozen account still ask players',
    property: 'What stops a request holds for whoever asks next, also under the same key',
    edits: [{
      kind: 'function', fn: COLLECTION_OPEN,
      find: `  PERFORM vr.require_execution_authority(p_tenant, p_book);`,
      replace: `  -- UNSAFE: no stop is asked for`,
    }],
    probes: [NOBODY_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1114',
    title: 'A request goes out through another integration than it was written for',
    property: 'What is known of one integration says nothing about another',
    edits: [{
      kind: 'function', fn: DISPATCH_COLLECTION,
      find: `IF x.integration <> v_int.integration THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [NOBODY_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1115',
    title: 'The same request at the same time is refused instead of answered',
    property: 'The same key with the same request gets the same answer',
    edits: [{
      kind: 'function', fn: ACCEPT_COLLECTION,
      find: `    v_replay := vr.idem_lookup(c.tenant_id, 'accept_collection', p_idem_key, v_hash);
    IF v_replay IS NOT NULL THEN
      RETURN v_replay;
    END IF;
    RAISE`,
      replace: `    RAISE /* UNSAFE */`,
    }],
    probes: [ASKED_AT_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1116',
    title: 'A request from before a restore is sent',
    property: 'After a restore nobody takes a request for unsent because the restored books do not know of the send',
    edits: [{
      kind: 'function', fn: DISPATCH_COLLECTION,
      find: `IF x.authorization_epoch <> v_epoch THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [ASKED_BEFORE_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1117',
    title: 'A request from before a restore is taken back',
    property: 'After a restore nobody takes a request for unsent because the restored books do not know of the send',
    edits: [{
      kind: 'function', fn: CANCEL_COLLECTION,
      find: `IF x.state <> 'ACCEPTED' OR x.authorization_epoch <> v_epoch OR vr.recovery_due(c.tenant_id) THEN`,
      replace: `IF x.state <> 'ACCEPTED' /* UNSAFE */ OR vr.recovery_due(c.tenant_id) THEN`,
    }],
    probes: [ASKED_BEFORE_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1118',
    title: 'A request from before a restore ends with its time',
    property: 'After a restore nobody takes a request for unsent because the restored books do not know of the send',
    edits: [{
      kind: 'function', fn: EXPIRE_COLLECTION,
      find: `IF x.state <> 'ACCEPTED' OR x.authorization_epoch <> v_epoch THEN`,
      replace: `IF x.state <> 'ACCEPTED' /* UNSAFE */ THEN`,
    }],
    probes: [ASKED_BEFORE_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1119',
    title: 'A merchant is told that a request from before a restore was not sent',
    property: 'After a restore nobody takes a request for unsent because the restored books do not know of the send',
    edits: [{
      kind: 'function', fn: INTENT_TOLD,
      find: `    WHEN x.state = 'ACCEPTED' AND x.authorization_epoch <> (SELECT e.current_epoch FROM vr.authority_epoch e) THEN 'UNKNOWN'
`,
      replace: ``,
    }],
    probes: [ASKED_BEFORE_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1120',
    title: 'A merchant is told of its requests before it has resumed after a restore',
    property: 'After a restore nobody is told anything about the books before the merchant has resumed',
    edits: [{
      kind: 'function', fn: INTENT_ANSWER,
      find: `  PERFORM vr.require_resumed(p_tenant, 'what became of this request');`,
      replace: `  -- UNSAFE: whether the merchant has resumed is not asked`,
    }],
    probes: [ASKED_BEFORE_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1121',
    title: 'Money that names a request which these books do not know is not recorded',
    property: 'What a player paid is recorded, whatever the request',
    foundation: PAY_IN,
    edits: [{
      kind: 'function', fn: ANSWERS_INTENT,
      find: `  IF v_named IS NULL OR v_named = v_answers THEN`,
      replace: `  IF v_named IS NULL AND o.provider_execution_id IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'VR412', MESSAGE = 'UNSAFE: an unknown request';
  ELSIF v_named IS NULL OR v_named = v_answers THEN`,
    }],
    probes: [NAMES_NO_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U1122',
    title: 'A payment is said to answer a second request',
    property: 'A payment answers the request that it names, and no other',
    foundation: PAY_IN,
    edits: [{
      kind: 'function', fn: ANSWERS_INTENT,
      find: `ELSIF v_answers IS NOT NULL THEN`,
      replace: `ELSIF false /* UNSAFE */ THEN`,
    }],
    probes: [NAMES_NO_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U1123',
    title: 'Only the first message about a payment can say which request it answers',
    property: 'A payment answers the request that it names, and no other',
    foundation: PAY_IN,
    edits: [{
      kind: 'function', fn: RECOGNIZE_COLLECTION,
      find: `v_intent := vr.answers_intent(o, v_col.collection_id);`,
      replace: `v_intent := v_col.intent_id; -- UNSAFE: a later message says nothing`,
    }],
    probes: [NAMES_NO_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U1124',
    title: 'A merchant is not told that somebody else has paid',
    property: 'What came is held against what was asked for',
    edits: [{
      kind: 'function', fn: INTENT_TOLD,
      find: `CASE WHEN bool_or(c.payer_ref <> x.payer_ref) THEN 'PAYER' END`,
      replace: `NULL /* UNSAFE */`,
    }],
    probes: [WHAT_DIFFERS],
    expect: 'killed',
  },
  {
    id: 'U1125',
    title: 'The time of a request ends it although the player was asked',
    property: 'Only the processor can say that no money comes',
    foundation: EXPIRED_SCREEN,
    edits: [{
      kind: 'function', fn: INTENT_TOLD,
      find: `WHEN x.state = 'ACCEPTED' AND p_at >= x.open_until THEN 'NOT_ASKED'`,
      replace: `WHEN x.state <> 'PAID' /* UNSAFE */ AND p_at >= x.open_until THEN 'NOT_ASKED'`,
    }],
    probes: [NOBODY_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1126',
    title: 'A request ends before its time',
    property: 'A player has the whole time of a request',
    edits: [{
      kind: 'function', fn: EXPIRE_COLLECTION,
      find: `IF clock_timestamp() < x.open_until THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [NOBODY_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1127',
    title: 'A refusal that is not known to be final lets the merchant ask again',
    property: 'Only the processor can say that no money comes',
    foundation: EXPIRED_SCREEN,
    edits: [{
      kind: 'function', fn: INTENT_TOLD,
      find: `CASE v_status WHEN 'NOT_PAID' THEN NOT vr.refusal_is_final(x) ELSE`,
      replace: `CASE v_status WHEN 'NOT_PAID' THEN false /* UNSAFE */ ELSE`,
    }],
    probes: [NOT_FINAL],
    expect: 'killed',
  },
  {
    id: 'U1128',
    title: 'A refusal that the money has overtaken stands against it for good',
    property: 'An older message that is not final gives way to the money',
    edits: [{
      kind: 'function', fn: NO_PAYMENT,
      find: `IF NOT vr.refusal_is_final(x) AND o.received_at < (`,
      replace: `IF false /* UNSAFE */ AND o.received_at < (`,
    }],
    probes: [NOT_FINAL],
    expect: 'killed',
  },
  {
    id: 'U1129',
    title: 'Every refusal of a request that was paid is put aside',
    property: 'Evidence that contradicts the books waits for a person',
    edits: [{
      kind: 'function', fn: NO_PAYMENT,
      find: `IF NOT vr.refusal_is_final(x) AND o.received_at < (`,
      replace: `IF true /* UNSAFE */ OR o.received_at < (`,
    }],
    probes: [NOT_FINAL, FINAL_REFUSAL],
    expect: 'killed',
  },
  {
    id: 'U1130',
    title: 'A key that may only pay out asks players',
    property: 'A key does only what its scopes name',
    edits: [{
      kind: 'function', fn: ACCEPT_COLLECTION,
      find: `vr.require_api_scope('collection')`,
      replace: `vr.require_api_scope('payout') /* UNSAFE */`,
    }],
    probes: [WHO_ASKS_PLAYERS],
    expect: 'killed',
  },
  {
    id: 'U1131',
    title: 'Whoever knows its id learns of a request of any merchant, or sends it',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: LOCK_INTENT,
      find: `WHERE i.intent_id = p_intent AND i.tenant_id = p_tenant FOR UPDATE`,
      replace: `WHERE i.intent_id = p_intent /* UNSAFE */ FOR UPDATE`,
    }, {
      kind: 'function', fn: INTENT_ANSWER,
      find: `WHERE i.intent_id = p_intent AND i.tenant_id = p_tenant;`,
      replace: `WHERE i.intent_id = p_intent /* UNSAFE */;`,
    }],
    probes: [WHO_ASKS_PLAYERS],
    expect: 'held',
    heldBy: 'row-level security on the requests, forced on the kernel\'s owner, still shows a login only those of its own tenant',
  },
  {
    id: 'U1132',
    title: 'Whoever knows its id learns of a request of any merchant, or sends it, and row-level security does not hide it',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: LOCK_INTENT,
      find: `WHERE i.intent_id = p_intent AND i.tenant_id = p_tenant FOR UPDATE`,
      replace: `WHERE i.intent_id = p_intent /* UNSAFE */ FOR UPDATE`,
    }, {
      kind: 'function', fn: INTENT_ANSWER,
      find: `WHERE i.intent_id = p_intent AND i.tenant_id = p_tenant;`,
      replace: `WHERE i.intent_id = p_intent /* UNSAFE */;`,
    }, { kind: 'policy', table: 'vr.collection_intent', policy: 'tenant_scope', using: 'true' }],
    probes: [WHO_ASKS_PLAYERS],
    expect: 'killed',
  },
  {
    id: 'U1133',
    title: 'What came for a request is found by reading every payment of a player',
    property: 'What a command reads does not grow with what its merchant has done before',
    edits: [{ kind: 'index', index: 'vr.collection_of_intent' }],
    probes: [ONE_OF_MANY_PLAYERS],
    expect: 'killed',
  },
  {
    id: 'U1134',
    title: 'A gateway is told to ask a player for an account that is closed',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: REVOKED_AUTHORITY,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: `WHERE v_open AND i.tenant_id = b.tenant_id AND i.perimeter_id = b.perimeter_id AND i.state = 'ACCEPTED'`,
      replace: `WHERE /* UNSAFE */ i.tenant_id = b.tenant_id AND i.perimeter_id = b.perimeter_id AND i.state = 'ACCEPTED'`,
    }],
    probes: [NO_PLAYER_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1135',
    title: 'A gateway is told to ask a player again for an account that is closed',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: REVOKED_AUTHORITY,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: `WHERE v_open AND i.tenant_id = b.tenant_id AND i.perimeter_id = b.perimeter_id AND i.state = 'UNKNOWN'`,
      replace: `WHERE /* UNSAFE */ i.tenant_id = b.tenant_id AND i.perimeter_id = b.perimeter_id AND i.state = 'UNKNOWN'`,
    }],
    probes: [NO_PLAYER_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1136',
    title: 'A gateway is told to ask a player when the time of the request is over',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND i.open_until > p_at AND i.integration = v.integration',
      replace: '/* UNSAFE */ AND i.integration = v.integration',
    }],
    probes: [REQUESTS_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U1137',
    title: 'A gateway is told to ask a player again when the time of the request is over',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND (i.sent_at, i.intent_id) > (p_from, p_id) AND i.open_until > p_at',
      replace: 'AND (i.sent_at, i.intent_id) > (p_from, p_id) /* UNSAFE */',
    }],
    probes: [ASKED_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1138',
    title: 'After a restore a gateway is told to ask for what the lost database may have asked for',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND i.authorization_epoch = v_epoch AND i.open_until > p_at',
      replace: '/* UNSAFE */ AND i.open_until > p_at',
    }],
    probes: [REQUESTS_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1139',
    title: 'After a restore a gateway is told to ask again for what was in doubt before',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND i.authorization_epoch = v_epoch AND i.integration = v.integration',
      replace: '/* UNSAFE */ AND i.integration = v.integration',
    }],
    probes: [REQUESTS_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1140',
    title: 'A gateway is told to end a request that the lost database may have sent',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND i.authorization_epoch = v_epoch AND i.open_until <= p_at',
      replace: '/* UNSAFE */ AND i.open_until <= p_at',
    }],
    probes: [REQUESTS_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1141',
    title: 'A gateway is told to end a request whose time is not over',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND i.open_until <= p_at',
      replace: '/* UNSAFE */',
    }],
    probes: [REQUEST_NAMED],
    expect: 'killed',
  },
  {
    id: 'U1142',
    title: 'A gateway is told to ask a player through another integration than the request was written for',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: ITS_TUPLE,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND i.open_until > p_at AND i.integration = v.integration',
      replace: 'AND i.open_until > p_at /* UNSAFE */',
    }],
    probes: [ASKED_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1143',
    title: 'A gateway is told to ask a player again through another integration than the first time',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: ITS_TUPLE,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND i.authorization_epoch = v_epoch AND i.integration = v.integration',
      replace: 'AND i.authorization_epoch = v_epoch /* UNSAFE */',
    }],
    probes: [ASKED_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1144',
    title: 'A request to a player that a gateway has in its hands counts as left behind',
    property: 'What a gateway is told to do is what its command would do, and nothing else',
    foundation: NO_BLIND_REPLAY,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND i.sent_at <= p_left_until',
      replace: '/* UNSAFE */',
    }],
    probes: [REQUEST_NAMED],
    expect: 'killed',
  },
  {
    id: 'U1145',
    title: 'A gateway is told to ask a player again for a day, whatever the processor guarantees',
    property: 'A request goes out again only if the processor is known to take the same one once, and while it does',
    foundation: NO_BLIND_REPLAY,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: `CASE WHEN v.guarantees->>'SAME_REQUEST_ONCE' = 'YES' THEN p_at - make_interval(secs => v.resend_seconds) END`,
      replace: `p_at - interval '1 day' /* UNSAFE */`,
    }],
    probes: [ASKED_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1146',
    title: 'A gateway is told to ask a player again when the processor no longer knows the first request',
    property: 'A request goes out again only if the processor is known to take the same one once, and while it does',
    foundation: NO_BLIND_REPLAY,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND i.sent_at > v_again_from',
      replace: 'AND v_again_from IS NOT NULL /* UNSAFE */',
    }],
    probes: [ASKED_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1147',
    title: 'A gateway is told to repeat a send that only its own notes know',
    property: 'A request goes out again only if the processor is known to take the same one once, and while it does',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND EXISTS (SELECT 1 FROM vr.collection_send s WHERE s.intent_id = i.intent_id OFFSET 0)',
      replace: '/* UNSAFE */',
    }],
    probes: [ONLY_NOTED],
    expect: 'killed',
  },
  {
    id: 'U1148',
    title: 'A request that a gateway has in its hands is named to it again',
    property: 'A gateway with many requests in its hands is told of the others',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: `AND i.integration = v.integration AND i.intent_id <> ALL (p_leave)
        ORDER BY`,
      replace: `AND i.integration = v.integration /* UNSAFE */
        ORDER BY`,
    }],
    probes: [REQUESTS_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U1149',
    title: 'The request that ends last comes first',
    property: 'What ends first is named first, and whoever is told of a part learns that there is more',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'PARTITION BY x.next_action ORDER BY x.due, x.intent_id',
      replace: 'PARTITION BY x.next_action ORDER BY x.due DESC /* UNSAFE */, x.intent_id',
    }],
    probes: [REQUESTS_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U1150',
    title: 'The answer does not say that more requests wait',
    property: 'What ends first is named first, and whoever is told of a part learns that there is more',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'FILTER (WHERE y.place > p_limit)',
      replace: 'FILTER (WHERE false /* UNSAFE */)',
    }],
    probes: [REQUESTS_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U1151',
    title: 'A gateway that goes on behind a request in doubt is told of the ones before it again',
    property: 'A gateway goes through all requests in doubt, and the old ones do not hide the others',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'AND (i.sent_at, i.intent_id) > (p_from, p_id)',
      replace: '/* UNSAFE */',
    }],
    probes: [REQUESTS_IN_ORDER],
    expect: 'killed',
  },
  {
    id: 'U1152',
    title: 'A gateway is told to ask players for a paused merchant',
    property: 'While no player may be asked the gateway is told why, and of nothing that its command would refuse',
    foundation: REVOKED_AUTHORITY,
    edits: [{
      kind: 'function', fn: CLOSED_TO_PLAYERS,
      find: `CASE WHEN (t).execution_state <> 'ACTIVE' THEN 'PAUSED' END`,
      replace: 'NULL::text /* UNSAFE */',
    }],
    probes: [NO_PLAYER_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1153',
    title: 'A gateway is told to ask players to pay into a frozen account',
    property: 'While no player may be asked the gateway is told why, and of nothing that its command would refuse',
    foundation: REVOKED_AUTHORITY,
    edits: [{
      kind: 'function', fn: CLOSED_TO_PLAYERS,
      find: `CASE WHEN (b).restriction_state <> 'OPEN' THEN 'STOPPED' END`,
      replace: 'NULL::text /* UNSAFE */',
    }],
    probes: [NO_PLAYER_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1154',
    title: 'A gateway is told to ask players for a merchant whose agreement has ended',
    property: 'While no player may be asked the gateway is told why, and of nothing that its command would refuse',
    foundation: REVOKED_AUTHORITY,
    edits: [{
      kind: 'function', fn: CLOSED_TO_PLAYERS,
      find: `CASE WHEN (vr.role_in_force((b).merchant_party_id, 'MERCHANT', (b).asset_id, p_at)).party_role_id IS NULL
                THEN 'MERCHANT_ROLE' END`,
      replace: 'NULL::text /* UNSAFE */',
    }],
    probes: [NO_PLAYER_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1155',
    title: 'A gateway is told to ask players to pay to a processor whose agreement has ended',
    property: 'While no player may be asked the gateway is told why, and of nothing that its command would refuse',
    foundation: REVOKED_AUTHORITY,
    edits: [{
      kind: 'function', fn: CLOSED_TO_PLAYERS,
      find: `CASE WHEN (vr.role_in_force(f.fund_holder_party_id, 'FUND_HOLDER', (b).asset_id, p_at)).party_role_id IS NULL
                THEN 'FUND_HOLDER_ROLE' END`,
      replace: 'NULL::text /* UNSAFE */',
    }],
    probes: [NO_PLAYER_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1156',
    title: 'A gateway is told to ask players through a processor whose references are not known to be unique',
    property: 'While no player may be asked the gateway is told why, and of nothing that its command would refuse',
    foundation: REVOKED_AUTHORITY,
    edits: [{
      kind: 'function', fn: CLOSED_TO_PLAYERS,
      find: `CASE WHEN i.guarantees->>'REFERENCE_IS_UNIQUE' IS DISTINCT FROM 'YES' THEN 'INTEGRATION' END`,
      replace: 'NULL::text /* UNSAFE */',
    }],
    probes: [NO_PLAYER_ASKED],
    expect: 'killed',
  },
  {
    id: 'U1157',
    title: 'What only stops money from going out also stops requests for money',
    property: 'Nothing that only concerns payouts keeps a player from paying',
    foundation: PAY_IN,
    edits: [{
      kind: 'function', fn: REQUESTS_OF_BOOK,
      find: 'v_closed text[] := vr.closed_to_players(t, b, p_at);',
      replace: 'v_closed text[] := vr.closed_by(t, b, p_at); -- UNSAFE',
    }],
    probes: [MONEY_MAY_COME],
    expect: 'killed',
  },
  {
    id: 'U1158',
    title: 'A gateway may ask about the requests of any merchant',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: COLLECTION_WORK,
      find: `AND x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING'`,
      replace: `/* UNSAFE */ AND x.book_class = 'SERVICING'`,
    }],
    probes: [REQUESTS_OF_ITS_OWN],
    expect: 'held',
    heldBy: 'row-level security on vr.book, forced on the kernel\'s owner, still shows a login only its own tenant\'s books',
  },
  {
    id: 'U1159',
    title: 'A gateway may ask about the requests of any merchant, and row-level security does not hide them',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: COLLECTION_WORK,
      find: `AND x.tenant_id = c.tenant_id AND x.book_class = 'SERVICING'`,
      replace: `/* UNSAFE */ AND x.book_class = 'SERVICING'`,
    }, { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' }],
    probes: [REQUESTS_OF_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U1160',
    title: 'A gateway goes on behind a request of another account',
    property: 'What a gateway goes on behind belongs to the account that it asks about',
    edits: [{
      kind: 'function', fn: COLLECTION_WORK,
      find: 'AND i.perimeter_id = b.perimeter_id AND i.sent_at IS NOT NULL',
      replace: '/* UNSAFE */ AND i.sent_at IS NOT NULL',
    }],
    probes: [REQUESTS_OF_ITS_OWN],
    expect: 'killed',
  },
  {
    id: 'U1161',
    title: 'Requests that nobody has sent are found by reading all of them',
    property: 'What a command reads does not grow with what waits',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.collection_intent_waiting' }],
    probes: [TOLD_OF_REQUESTS],
    expect: 'killed',
  },
  {
    id: 'U1162',
    title: 'Requests of before a restore are found by reading all that nobody has sent',
    property: 'What a command reads does not grow with what waits',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.collection_intent_unsent' }],
    probes: [TOLD_OF_REQUESTS],
    expect: 'killed',
  },
  {
    id: 'U1163',
    title: 'Requests that were sent and have no end are found by reading every request',
    property: 'What a command reads does not grow with what waits',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.collection_intent_open' }],
    probes: [TOLD_OF_REQUESTS],
    expect: 'killed',
  },
  {
    id: 'U1164',
    title: 'Nobody asks whether a player whom the processor has asked has paid',
    property: 'What the books do not know yet is asked about, and nothing else',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'function', fn: QUESTIONS_OF_BOOK,
      find: `FROM (VALUES ('DISPATCH_COMMITTED'), ('ACKNOWLEDGED'), ('UNKNOWN')) AS s (state)
                   CROSS JOIN LATERAL (
                         SELECT x.* FROM vr.collection_intent x`,
      replace: `FROM (VALUES ('DISPATCH_COMMITTED'), ('UNKNOWN')) AS s (state) -- UNSAFE: it has the request
                   CROSS JOIN LATERAL (
                         SELECT x.* FROM vr.collection_intent x`,
    }],
    probes: [PLAYERS_ASKED_ABOUT],
    expect: 'killed',
  },
  {
    id: 'U1165',
    title: 'After a restore nobody asks about the requests that the books take for unsent',
    property: 'What the books do not know yet is asked about, and nothing else',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: QUESTIONS_OF_BOOK,
      find: 'AND x.authorization_epoch < (SELECT e.current_epoch FROM vr.authority_epoch e)',
      replace: 'AND false /* UNSAFE */',
    }],
    probes: [REQUESTS_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1166',
    title: 'A worker that goes on behind a request is told of the older ones again',
    property: 'Every question is asked in its turn, however long others stay open',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'function', fn: QUESTIONS_OF_BOOK,
      find: 'AND (x.sent_at, x.intent_id) > (p_request_at, p_request)',
      replace: '/* UNSAFE */',
    }],
    probes: [THE_OLDEST_FIRST],
    expect: 'killed',
  },
  {
    id: 'U1167',
    title: 'A worker goes on behind a request of another account',
    property: 'What a worker goes on behind belongs to the account that it asks about',
    edits: [{
      kind: 'function', fn: OPEN_QUESTIONS,
      find: 'WHERE x.intent_id = p_request_after AND x.tenant_id = c.tenant_id AND x.perimeter_id = b.perimeter_id;',
      replace: 'WHERE x.intent_id = p_request_after AND x.tenant_id = c.tenant_id /* UNSAFE */;',
    }],
    probes: [OF_ITS_OWN_MERCHANT],
    expect: 'killed',
  },
  {
    id: 'U1168',
    title: 'A gateway cannot say that a request may have left which the books take for unsent',
    property: 'What the notes of a gateway know outlives the database',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: COLLECTION_OUTCOME,
      find: `IF x.state IN ('CANCELLED', 'NOT_ASKED') OR x.state = 'ACCEPTED' AND p_outcome <> 'UNKNOWN' THEN`,
      replace: `IF x.state IN ('CANCELLED', 'NOT_ASKED', 'ACCEPTED' /* UNSAFE */) THEN`,
    }],
    probes: [NOTES_KNOW],
    expect: 'killed',
  },
  {
    id: 'U1169',
    title: 'Time ends a request although the notes know that it may have left',
    property: 'What the notes of a gateway know outlives the database',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'source', file: SENDER,
      find: `  const left = (await store.lastKey(intentId))?.left ?? false;
`,
      replace: `  const left = false; // UNSAFE: the database knows best
`,
    }],
    probes: [TIME_ENDS],
    expect: 'killed',
  },
  {
    id: 'U1170',
    title: 'The worker asks about a request to a player as if it were a payment',
    property: 'What the books do not know yet is asked about, and nothing else',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'source', file: WORKER,
      find: `q.about === 'REQUEST' ? adapter.queryRequest(q.provider_execution_id) : `,
      replace: '/* UNSAFE */ ',
    }],
    probes: [BY_ITS_NAME],
    expect: 'killed',
  },
  {
    id: 'U1171',
    title: 'Every round about requests begins with the oldest',
    property: 'Every question is asked in its turn, however long others stay open',
    foundation: LOST_MESSAGE,
    edits: [{
      kind: 'source', file: WORKER,
      find: 'p_request_after: REQUEST,',
      replace: 'p_request_after: null, // UNSAFE: the others wait behind them',
    }],
    probes: [BY_ITS_NAME],
    expect: 'killed',
  },
  {
    id: 'U1172',
    title: 'A payment that names something else than a request of the kernel stops the worker',
    property: 'What a player paid is recorded, whatever it names',
    foundation: PAY_IN,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v) ? v : null;`,
      replace: `  typeof v === 'string' ? v : null; // UNSAFE: the kernel will know it`,
    }],
    probes: [ENDS_OF_A_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U1173',
    title: 'Every word about a request that was not paid counts as a refusal',
    property: 'Only the processor can say that no money comes, and only in the words that mean it',
    foundation: EXPIRED_SCREEN,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `} else if ((m.status === 'DECLINED' || m.status === 'EXPIRED') && provider_execution_id !== null) {`,
      replace: '} else if (provider_execution_id !== null) { // UNSAFE: it was not paid',
    }],
    probes: [ENDS_OF_A_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U1174',
    title: 'The processor is not told until when a player may agree',
    property: 'A player has the time that the merchant has set, and no more',
    edits: [{
      kind: 'source', file: ADAPTER,
      find: '                            method: r.method, until: r.open_until });',
      replace: '                            method: r.method }); // UNSAFE: until whenever it likes',
    }],
    probes: [NAMES_THE_PLAYER],
    expect: 'killed',
  },
  {
    id: 'U1175',
    title: 'Somebody whom the adapter does not know is asked all the same',
    property: 'A request goes to the player whom the merchant meant, or to nobody',
    edits: [{
      kind: 'source', file: ADAPTER,
      find: `    if (payer === undefined) throw new CannotLeave('nobody has told this adapter who the player is');
`,
      replace: `    // UNSAFE: the processor will know
`,
    }],
    probes: [NOT_FOR_THIS_ONE],
    expect: 'killed',
  },
  {
    id: 'U1176',
    title: 'Of the requests of one moment the next page leaves some out',
    property: 'Each payment of the account is in its list once',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: PAYMENTS_BEFORE,
      find: `(i.created_at, i.intent_id) < (p_at, p_id)`,
      replace: `i.created_at < p_at /* UNSAFE */`,
    }],
    probes: [REQUESTS_LISTED],
    expect: 'killed',
  },
  {
    id: 'U1177',
    title: 'A page of requests goes on after a request of another account',
    property: 'Each payment of the account is in its list once',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: PAYMENTS_ANSWER,
      find: `WHERE i.intent_id = p_after AND i.perimeter_id = b.perimeter_id)`,
      replace: `WHERE i.intent_id = p_after /* UNSAFE */)`,
    }],
    probes: [REQUESTS_LISTED],
    expect: 'killed',
  },
  {
    id: 'U1178',
    title: 'The list shows a request whose time is over as one that still waits',
    property: 'A list says of a request what its own answer says',
    foundation: EXPIRED_SCREEN,
    edits: [{
      kind: 'function', fn: PAYMENTS_BEFORE,
      find: `vr.intent_told(i, p_now)`,
      replace: `vr.intent_told(i, i.created_at) /* UNSAFE */`,
    }],
    probes: [REQUESTS_LISTED],
    expect: 'killed',
  },
  {
    id: 'U1179',
    title: 'A page of requests is found by reading every request of the account',
    property: 'What a command reads does not grow with what the merchant has done before',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.collection_intent_page' }],
    probes: [ONE_OF_MANY_PLAYERS],
    expect: 'killed',
  },
  {
    id: 'U1180',
    title: 'What came for a request is not found by the name that the processor has for it',
    property: 'Whoever has a name of a payment finds it, and everything else that has this name',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE i.found = 'EXECUTION'`,
      replace: `WHERE false /* UNSAFE */`,
    }],
    probes: [REQUEST_BY_NAME],
    expect: 'killed',
  },
  {
    id: 'U1181',
    title: 'What came for a request is said to have the merchant\'s reference as its name at the processor',
    property: 'What is found says by which of its names',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE i.found = 'EXECUTION'`,
      replace: `/* UNSAFE */`,
    }],
    probes: [REQUEST_BY_NAME],
    expect: 'killed',
  },
  {
    id: 'U1182',
    title: 'A request of any merchant is found by its name',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE x.tenant_id = p_tenant AND x.book_class = 'SERVICING'`,
      replace: `WHERE /* UNSAFE */ x.book_class = 'SERVICING'`,
    }, {
      kind: 'function', fn: FOUND_BY_NAME,
      find: `FROM vr.collection_intent x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name`,
      replace: `FROM vr.collection_intent x WHERE /* UNSAFE */ x.merchant_ref = p_name`,
    }, {
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE y.intent_id = f.intent_id AND y.tenant_id = p_tenant`,
      replace: `WHERE y.intent_id = f.intent_id /* UNSAFE */`,
    }],
    probes: [REQUEST_BY_NAME],
    expect: 'held',
    heldBy: 'row-level security on the requests and the books, forced on the kernel\'s owner, still shows a login only those of its own tenant',
  },
  {
    id: 'U1183',
    title: 'A request of any merchant is found by its name, and row-level security does not hide it',
    property: 'Nobody learns anything about another merchant',
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE x.tenant_id = p_tenant AND x.book_class = 'SERVICING'`,
      replace: `WHERE /* UNSAFE */ x.book_class = 'SERVICING'`,
    }, {
      kind: 'function', fn: FOUND_BY_NAME,
      find: `FROM vr.collection_intent x WHERE x.tenant_id = p_tenant AND x.merchant_ref = p_name`,
      replace: `FROM vr.collection_intent x WHERE /* UNSAFE */ x.merchant_ref = p_name`,
    }, {
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE y.intent_id = f.intent_id AND y.tenant_id = p_tenant`,
      replace: `WHERE y.intent_id = f.intent_id /* UNSAFE */`,
    }, { kind: 'policy', table: 'vr.collection_intent', policy: 'tenant_scope', using: 'true' }, { kind: 'policy', table: 'vr.book', policy: 'tenant_scope', using: 'true' }],
    probes: [REQUEST_BY_NAME],
    expect: 'killed',
  },
  {
    id: 'U1184',
    title: 'A request that the merchant took back and that was paid after all counts as both',
    property: 'Each request that was accepted is counted once, as what became of it',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'function', fn: COUNT_INTENT,
      find: `WHERE d.perimeter_id = NEW.perimeter_id AND d.day = v_day`,
      replace: `WHERE false /* UNSAFE */ AND d.perimeter_id = NEW.perimeter_id AND d.day = v_day`,
    }],
    probes: [EVERY_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U1185',
    title: 'A request that may have gone out is told as one that still waits',
    property: 'Whether a player may have been asked is told as it is',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'function', fn: COUNTS_INTENT_AS,
      find: `(x).state NOT IN ('ACCEPTED', 'CANCELLED', 'NOT_ASKED')`,
      replace: `(x).state NOT IN ('ACCEPTED', 'CANCELLED', 'NOT_ASKED', 'UNKNOWN') /* UNSAFE */`,
    }],
    probes: [EVERY_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U1186',
    title: 'The second payment for a request is added to the amount and not to the number',
    property: 'What came for the requests is told payment by payment',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'function', fn: COUNT_RECEIVED,
      find: `CASE WHEN v_before IS NULL THEN 1 ELSE 0 END`,
      replace: `0 /* UNSAFE */`,
    }],
    probes: [EVERY_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U1187',
    title: 'What came for a request counts on the day on which it came',
    property: 'A request belongs to the day on which it was accepted, with everything that came for it',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'function', fn: COUNT_RECEIVED,
      find: `SELECT vr.utc_day(x.created_at) INTO STRICT v_day FROM vr.collection_intent x WHERE x.intent_id = NEW.intent_id`,
      replace: `SELECT vr.utc_day(clock_timestamp()) /* UNSAFE */ INTO STRICT v_day FROM vr.collection_intent x WHERE x.intent_id = NEW.intent_id`,
    }],
    probes: [REQUEST_DAY],
    expect: 'killed',
  },
  {
    id: 'U1188',
    title: 'A payment whose amount two people corrected counts with both amounts',
    property: 'What came for the requests is told as last corrected',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'function', fn: COUNT_RECEIVED,
      find: ` - coalesce(v_before, 0)`,
      replace: ` /* UNSAFE */`,
    }],
    probes: [REQUEST_CORRECTED],
    expect: 'killed',
  },
  {
    id: 'U1189',
    title: 'Only the first payment for the requests of a day says how far the statements have to reach',
    property: 'A day is compared once the statements reach the last payment for its requests',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: COUNT_RECEIVED,
      find: `last_seq = greatest(d.last_seq, EXCLUDED.last_seq), heard_until = greatest(d.heard_until, EXCLUDED.heard_until)`,
      replace: `last_seq = d.last_seq, heard_until = d.heard_until /* UNSAFE */`,
    }],
    probes: [REQUESTS_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U1190',
    title: 'A request counts once for each of its payments that the statements contradict',
    property: 'Each paid request is confirmed, contradicted or not compared',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: CONTRADICTED_REQUESTS,
      find: `SELECT DISTINCT c.intent_id`,
      replace: `SELECT /* UNSAFE */ c.intent_id`,
    }],
    probes: [REQUESTS_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U1191',
    title: 'What a complete statement leaves out of the payments for a request is told as confirmed',
    property: 'A complete statement that leaves something out contradicts the books',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: CONTRADICTED_REQUESTS,
      find: `x.comparison_id = p_comparison AND x.kind = 'MISSING'`,
      replace: `x.comparison_id = p_comparison AND false /* UNSAFE */`,
    }],
    probes: [REQUESTS_SHOWN],
    expect: 'killed',
  },
  {
    id: 'U1192',
    title: 'A payment for a request that two people corrected is not asked about again',
    property: 'What two people changed is held against the statements as it stands now',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'function', fn: CONTRADICTED_REQUESTS,
      find: `WHERE k.book_id = (b).book_id)`,
      replace: `WHERE k.book_id = (b).book_id AND false /* UNSAFE */)`,
    }],
    probes: [REQUEST_CORRECTED],
    expect: 'killed',
  },
  {
    id: 'U1193',
    title: 'A day on which only players were asked is left out',
    property: 'Every day with a payment or a request is told',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'function', fn: FIGURES_OF_BOOK,
      find: `FULL JOIN (SELECT q.day`,
      replace: `LEFT JOIN /* UNSAFE */ (SELECT q.day`,
    }],
    probes: [REQUEST_DAY],
    expect: 'killed',
  },
  {
    id: 'U1194',
    title: 'The requests of every account of the merchant are told for each of them',
    property: 'Each account is told for itself',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'function', fn: FIGURES_OF_REQUESTS,
      find: `FROM vr.intent_day x WHERE x.perimeter_id = (b).perimeter_id`,
      replace: `FROM vr.intent_day x WHERE x.tenant_id = (b).tenant_id /* UNSAFE */`,
    }],
    probes: [REQUESTS_APART],
    expect: 'killed',
  },
  {
    id: 'U1195',
    title: 'The requests of before are not counted',
    property: 'Whoever asks about a day before the upgrade is told of all its requests',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'source', file: REQUESTS_MIGRATION,
      find: `FROM vr.collection_intent i, vr.intent_counts_as(i) x GROUP BY`,
      replace: `FROM vr.collection_intent i, vr.intent_counts_as(i) x WHERE i.state <> 'CANCELLED' /* UNSAFE */ GROUP BY`,
    }],
    probes: [UPGRADED_REQUESTS],
    expect: 'killed',
  },
  {
    id: 'U1196',
    title: 'What came for the requests of before does not say until when the statements have to reach',
    property: 'A day before the upgrade is compared as any other',
    foundation: ONE_GREEN,
    edits: [{
      kind: 'source', file: REQUESTS_MIGRATION,
      find: `'RECEIVED', count(*), sum(c.amount), max(m.db_seq), max(o.received_at)`,
      replace: `'RECEIVED', count(*), sum(c.amount), NULL::bigint, NULL::timestamptz /* UNSAFE */`,
    }],
    probes: [UPGRADED_REQUESTS],
    expect: 'killed',
  },
  {
    id: 'U1197',
    title: 'A request that nobody answers is in no queue',
    property: 'What nobody has answered in time waits for somebody',
    foundation: LATE_PAYMENT,
    edits: [{
      kind: 'function', fn: WORK_OF_BOOK,
      find: `    UNION ALL
    SELECT * FROM vr.waiting_requests(b, p_at, p_result, p_review)),`,
      replace: `    ), /* UNSAFE */`,
    }],
    probes: [WAITS_FOR_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U1198',
    title: 'That a request waits too long for an answer is told nobody',
    property: 'What waits too long is told, whatever it is',
    foundation: EVERY_ITEM,
    edits: [{
      kind: 'function', fn: LATE_ITEMS,
      find: `SELECT * FROM vr.waiting_requests(b, p_at, p_result, p_review) WHERE (b).book_id IS NOT NULL`,
      replace: `SELECT * FROM vr.waiting_requests(b, p_at, p_result, p_review) WHERE false /* UNSAFE */`,
    }],
    probes: [LATE_REQUESTS],
    expect: 'killed',
  },
  {
    id: 'U1199',
    title: 'A player who still has time is the work of operations',
    property: 'Within its time a request waits for the player and for nobody else',
    foundation: EVERY_ITEM,
    edits: [{
      kind: 'function', fn: WAITING_REQUESTS,
      find: `AND y.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') AND y.open_until <= p_at`,
      replace: `AND y.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN') /* UNSAFE */`,
    }],
    probes: [WAITS_FOR_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U1200',
    title: 'Nobody notices that a gateway ends no request',
    property: 'A request that nobody has sent in time waits until the gateway has ended it',
    foundation: EVERY_ITEM,
    edits: [{
      kind: 'function', fn: WAITING_REQUESTS,
      find: `AND y.state = 'ACCEPTED' AND y.open_until <= p_at`,
      replace: `AND y.state = 'ACCEPTED' AND false /* UNSAFE */`,
    }],
    probes: [WAITS_FOR_GATEWAY],
    expect: 'killed',
  },
  {
    id: 'U1201',
    title: 'That a gateway ends no request is noticed a day later',
    property: 'A gateway has as long as the caller gives a program, and not a person',
    foundation: EVERY_ITEM,
    edits: [{
      kind: 'function', fn: WAITING_REQUESTS,
      find: `'EXPIRE',       x.open_until + p_result)`,
      replace: `'EXPIRE',       x.open_until + p_review) /* UNSAFE */`,
    }],
    probes: [WAITS_FOR_GATEWAY],
    expect: 'killed',
  },
  {
    id: 'U1202',
    title: 'A gateway is to end what the lost database may have sent',
    property: 'After a restore time ends nothing that was made before',
    foundation: EXPIRED_SCREEN,
    edits: [{
      kind: 'function', fn: WAITING_REQUESTS,
      find: `(1, x.state = 'ACCEPTED' AND x.authorization_epoch = (SELECT e.current_epoch FROM vr.authority_epoch e),`,
      replace: `(1, x.state = 'ACCEPTED', /* UNSAFE */`,
    }],
    probes: [BEFORE_A_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1203',
    title: 'No person ever has to look at a request that nobody answers',
    property: 'After the time for a review a person has to look',
    foundation: LATE_PAYMENT,
    edits: [{
      kind: 'function', fn: WAITING_REQUESTS,
      find: `(2, x.open_until + p_review > p_at,`,
      replace: `(2, true, /* UNSAFE */`,
    }],
    probes: [WAITS_FOR_ANSWER],
    expect: 'killed',
  },
  {
    id: 'U1204',
    title: 'The requests of every account of the merchant wait in each of them',
    property: 'Each account shows what was asked for it',
    foundation: EVERY_ITEM,
    edits: [{
      kind: 'function', fn: WAITING_REQUESTS,
      find: `WHERE y.tenant_id = (b).tenant_id AND y.perimeter_id = (b).perimeter_id
`,
      replace: `WHERE y.tenant_id = (b).tenant_id /* UNSAFE */
`,
    }],
    probes: [EACH_ACCOUNT],
    expect: 'killed',
  },
  {
    id: 'U1205',
    title: 'A person closes a request that the player may still answer',
    property: 'Nobody ends the search for an answer before the time of the request is over',
    foundation: LATE_PAYMENT,
    edits: [{
      kind: 'function', fn: CLOSE_COLLECTION,
      find: `ELSIF clock_timestamp() < x.open_until THEN`,
      replace: `ELSIF false /* UNSAFE */ THEN`,
    }],
    probes: [NOT_CLOSED],
    expect: 'killed',
  },
  {
    id: 'U1206',
    title: 'A person closes a request that nobody has sent',
    property: 'What was never sent is ended by the gateway, and the merchant may ask again at once',
    foundation: LATE_PAYMENT,
    edits: [{
      kind: 'function', fn: CLOSE_COLLECTION,
      find: `ELSIF x.state = 'ACCEPTED' AND x.authorization_epoch = v_epoch THEN`,
      replace: `ELSIF false /* UNSAFE */ THEN`,
    }],
    probes: [WAITS_FOR_GATEWAY],
    expect: 'killed',
  },
  {
    id: 'U1207',
    title: 'A request is closed without a word why',
    property: 'Whoever ends the search for an answer says why',
    foundation: LATE_PAYMENT,
    edits: [{
      kind: 'function', fn: CLOSE_COLLECTION,
      find: `IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 3 AND 500 THEN`,
      replace: `IF p_reason IS NULL /* UNSAFE */ THEN`,
    }],
    probes: [NOT_CLOSED],
    expect: 'killed',
  },
  {
    id: 'U1208',
    title: 'Whoever closes a request after somebody else is told that it was their own closing',
    property: 'Who closed a request, and why, is one answer',
    foundation: LATE_PAYMENT,
    edits: [{
      kind: 'function', fn: CLOSE_COLLECTION,
      find: `IF x.closed_reason <> p_reason OR x.closed_by_login <> session_user THEN`,
      replace: `IF x.closed_reason <> p_reason /* UNSAFE */ THEN`,
    }],
    probes: [SEARCH_ENDED],
    expect: 'killed',
  },
  {
    id: 'U1209',
    title: 'The merchant is told why a request was closed',
    property: 'What operations write for themselves stays with them',
    foundation: LATE_PAYMENT,
    edits: [{
      kind: 'function', fn: CLOSE_COLLECTION,
      find: `jsonb_build_object('intent_id', x.intent_id, 'state', 'CLOSED'));`,
      replace: `jsonb_build_object('intent_id', x.intent_id, 'state', 'CLOSED', 'reason', p_reason)); /* UNSAFE */`,
    }],
    probes: [TOLD_NOT_WHY],
    expect: 'killed',
  },
  {
    id: 'U1210',
    title: 'A gateway that comes late with its notes about a closed request is refused',
    property: 'A late report about a request that has ended changes nothing, and the gateway is done',
    foundation: EXPIRED_SCREEN,
    edits: [{
      kind: 'function', fn: COLLECTION_OUTCOME,
      find: `IF x.state IN ('PAID', 'NOT_PAID', 'CLOSED') THEN`,
      replace: `IF x.state IN ('PAID', 'NOT_PAID') /* UNSAFE */ THEN`,
    }],
    probes: [CLOSED_TOO_EARLY],
    expect: 'killed',
  },
  {
    id: 'U1211',
    title: 'The merchant is told that nothing comes for a request that was closed',
    property: 'That people stop looking does not say that no money comes',
    foundation: EXPIRED_SCREEN,
    edits: [{
      kind: 'function', fn: INTENT_TOLD,
      find: `ELSE v_status IN ('ACCEPTED', 'ASKED', 'UNKNOWN', 'CLOSED') END;`,
      replace: `ELSE v_status IN ('ACCEPTED', 'ASKED', 'UNKNOWN') /* UNSAFE */ END;`,
    }],
    probes: [SEARCH_ENDED],
    expect: 'killed',
  },
  {
    id: 'U1212',
    title: 'The merchant is told that somebody still looks for an answer that nobody can find',
    property: 'When nobody can find out more, the merchant is told that it has to decide',
    foundation: LATE_PAYMENT,
    edits: [{
      kind: 'function', fn: INTENT_TOLD,
      find: `WHEN v_status IN ('CLOSED', 'NOT_PAID') THEN 'DECIDE'`,
      replace: `WHEN v_status = 'CLOSED' THEN 'DECIDE' /* UNSAFE */`,
    }],
    probes: [MAY_BE_TAKEN_BACK],
    expect: 'killed',
  },
  {
    id: 'U1213',
    title: 'What a gateway was permitted to send and did not send in time stays in its hands for ever',
    property: 'Of every request that was handed out somebody says what became of it, or that nobody knows',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'source', file: SENDER,
      find: `if (!way.timed || outcome.state !== 'DISPATCH_COMMITTED'`,
      replace: `if (/* UNSAFE */ true || outcome.state !== 'DISPATCH_COMMITTED'`,
    }],
    probes: [NOT_SENT_IN_TIME],
    expect: 'killed',
  },
  {
    id: 'U1214',
    title: 'A merchant login reads who closed its request to a player',
    property: 'The mapping of logins to persons stays private to staff',
    foundation: 'Corrections: "Person identity is distinct from login … Identity mapping is private"',
    edits: [{ kind: 'grant', table: 'vr.collection_intent', role: 'vr_rt_api' }],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U1218',
    title: 'One person matches a payment and a request alone',
    property: 'Nobody approves what they have proposed',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: APPROVE_MATCH,
      find: `IF c.person_id = p.maker_person_id THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [WAITS_FOR_TWO],
    expect: 'held',
    heldBy: TABLE_RULE_HOLDS,
  },
  {
    id: 'U1220',
    title: 'A payment that names no request waits for nobody',
    property: 'What a player paid after being asked for it is not left without an answer',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: RECOGNIZE_COLLECTION,
      find: `IF v_intent IS NULL AND EXISTS (`,
      replace: `IF false /* UNSAFE */ AND EXISTS (`,
    }],
    probes: [WAITS_FOR_TWO],
    expect: 'killed',
  },
  {
    id: 'U1221',
    title: 'Every payment without a request waits for finance',
    property: 'A payment of somebody who was asked for nothing is no work',
    foundation: EVERY_ITEM,
    edits: [{
      kind: 'function', fn: RECOGNIZE_COLLECTION,
      find: `IF v_intent IS NULL AND EXISTS (SELECT 1 FROM vr.may_be_answered(v_col, o.received_at, 1)) THEN`,
      replace: `IF v_intent IS NULL /* UNSAFE */ THEN`,
    }],
    probes: [OFFERED],
    expect: 'killed',
  },
  {
    id: 'U1222',
    title: 'What people see first is the newest request, whatever it was for',
    property: 'The requests that were for the same amount come first',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: MAY_BE_ANSWERED,
      find: `ORDER BY i.amount = (c).amount DESC, i.created_at DESC`,
      replace: `ORDER BY i.created_at DESC /* UNSAFE */`,
    }],
    probes: [OFFERED],
    expect: 'killed',
  },
  {
    id: 'U1223',
    title: 'A payment is said to be able to answer a request of long ago',
    property: 'What is shown is what the player was asked for lately',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: MAY_BE_ANSWERED,
      find: `AND y.created_at > p_heard - interval '8 days'`,
      replace: `/* UNSAFE */`,
    }, {
      kind: 'function', fn: MAY_BE_ANSWERED,
      find: `i.open_until > p_heard - interval '7 days' AND`,
      replace: `/* UNSAFE */`,
    }],
    probes: [OFFERED],
    expect: 'killed',
  },
  {
    id: 'U1224',
    title: 'That a proposal waits for the second person is not shown',
    property: 'The next step of an item is the one that somebody can take',
    foundation: EVERY_ITEM,
    edits: [{
      kind: 'function', fn: WAITING_REQUESTS,
      find: `p.action = 'COLLECTION_MATCH' AND p.collection_id = c.collection_id`,
      replace: `false /* UNSAFE */`,
    }],
    probes: [WAITS_FOR_TWO, LATE_MATCHES],
    expect: 'killed',
  },
  {
    id: 'U1225',
    title: 'A match does not say that another amount came, or from somebody else',
    property: 'The second person approves what differs, and not only that there is a match',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: PROPOSE_MATCH,
      find: `IF NOT (coalesce(p_differs, '{}') <@ p.match_differs AND p.match_differs <@ coalesce(p_differs, '{}')) THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [SAID_DIFFERS],
    expect: 'killed',
  },
  {
    id: 'U1226',
    title: 'A match says that something differs, and nothing does',
    property: 'What a proposal says of the payment is true',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: PROPOSE_MATCH,
      find: `IF NOT (coalesce(p_differs, '{}') <@ p.match_differs AND p.match_differs <@ coalesce(p_differs, '{}')) THEN`,
      replace: `IF NOT (p.match_differs <@ coalesce(p_differs, '{}')) /* UNSAFE */ THEN`,
    }],
    probes: [SAID_DIFFERS],
    expect: 'killed',
  },
  {
    id: 'U1227',
    title: 'Nobody has to say that somebody else has paid',
    property: 'A match names the account from which the money came if it is not the one that was asked',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: MATCH_DIFFERS,
      find: `CASE WHEN r.strangers OR c.payer_ref <> x.payer_ref THEN 'PAYER' END`,
      replace: `CASE WHEN r.strangers /* UNSAFE */ THEN 'PAYER' END`,
    }],
    probes: [SAID_DIFFERS],
    expect: 'killed',
  },
  {
    id: 'U1228',
    title: 'People say something else of a payment than the processor',
    property: 'What the processor has said of a payment people do not change',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: MATCH_DIFFERS,
      find: `IF EXISTS (SELECT 1 FROM vr.collection_intent i JOIN vr.observation o`,
      replace: `IF false /* UNSAFE */ AND EXISTS (SELECT 1 FROM vr.collection_intent i JOIN vr.observation o`,
    }],
    probes: [CANNOT_SAY],
    expect: 'killed',
  },
  {
    id: 'U1229',
    title: 'A payment is matched with a request that nobody has sent',
    property: 'Whoever was not asked has not answered',
    foundation: SAFE_ALLOCATION,
    edits: [{
      kind: 'function', fn: UNANSWERABLE,
      find: `WHEN x.state IN ('CANCELLED', 'NOT_ASKED') OR x.state = 'ACCEPTED' AND x.authorization_epoch = (SELECT e.current_epoch FROM vr.authority_epoch e)`,
      replace: `WHEN false /* UNSAFE */`,
    }],
    probes: [CANNOT_SAY],
    expect: 'killed',
  },
  {
    id: 'U1230',
    title: 'After a restore no payment answers a request that the lost database may have sent',
    property: 'What may have been sent may have been answered',
    foundation: EXPIRED_SCREEN,
    edits: [{
      kind: 'function', fn: UNANSWERABLE,
      find: `OR x.state = 'ACCEPTED' AND x.authorization_epoch = (SELECT e.current_epoch FROM vr.authority_epoch e)`,
      replace: `OR x.state = 'ACCEPTED' /* UNSAFE */`,
    }],
    probes: [UNSENT_IN_BOOKS],
    expect: 'killed',
  },
  {
    id: 'U1231',
    title: 'A payment answers a request that was made after it',
    property: 'A payment that came before the player was asked answers something else',
    foundation: SAFE_ALLOCATION,
    edits: [{
      kind: 'function', fn: UNANSWERABLE,
      find: `WHEN p_heard < coalesce((SELECT min(e.authorized_at) FROM vr.collection_send e WHERE e.intent_id = x.intent_id), x.created_at)`,
      replace: `WHEN false /* UNSAFE */`,
    }],
    probes: [CANNOT_SAY],
    expect: 'killed',
  },
  {
    id: 'U1232',
    title: 'A payment answers a request that the processor has refused for good',
    property: 'What the processor refuses for good it does not execute later',
    foundation: SAFE_ALLOCATION,
    edits: [{
      kind: 'function', fn: UNANSWERABLE,
      find: `WHEN x.state = 'NOT_PAID' AND vr.refusal_is_final(x)`,
      replace: `WHEN false /* UNSAFE */`,
    }],
    probes: [CANNOT_SAY],
    expect: 'killed',
  },
  {
    id: 'U1233',
    title: 'No payment answers a request that the processor may still execute',
    property: 'Only a final refusal keeps a payment away from its request',
    foundation: EXPIRED_SCREEN,
    edits: [{
      kind: 'function', fn: UNANSWERABLE,
      find: `WHEN x.state = 'NOT_PAID' AND vr.refusal_is_final(x)`,
      replace: `WHEN x.state = 'NOT_PAID' /* UNSAFE */`,
    }],
    probes: [ROOM_LEFT],
    expect: 'killed',
  },
  {
    id: 'U1234',
    title: 'A payment to one account answers a request for another',
    property: 'A payment and its request are in one account, and so in one currency',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: MATCH_DIFFERS,
      find: `ELSIF x.perimeter_id <> c.perimeter_id THEN`,
      replace: `ELSIF false /* UNSAFE */ THEN`,
    }],
    probes: [CANNOT_SAY],
    expect: 'killed',
  },
  {
    id: 'U1235',
    title: 'What is approved is not what differs by now',
    property: 'The second person approves what the payments of the request come to when they approve',
    foundation: RECHECKED,
    edits: [{
      kind: 'function', fn: APPROVE_MATCH,
      find: `IF vr.match_differs(v_col, p.intent_id) <> p.match_differs THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [BEGINS_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1236',
    title: 'A payment that was corrected or matched since is matched by an older proposal',
    property: 'Only the payment that was proposed is matched',
    foundation: RECHECKED,
    edits: [{
      kind: 'function', fn: APPROVE_MATCH,
      find: `IF v_col.intent_id IS DISTINCT FROM p.from_intent_id OR v_col.amount <> p.amount THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [BEGINS_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1237',
    title: 'The second person does not wait for the message that names the request',
    property: 'Whoever gives a payment its request holds the account',
    foundation: RECHECKED,
    edits: [{
      kind: 'function', fn: APPROVE_MATCH,
      find: `v_col := vr.lock_collection(c.tenant_id, p.collection_id);`,
      replace: `SELECT * INTO v_col FROM vr.collection x WHERE x.collection_id = p.collection_id; -- UNSAFE`,
    }],
    probes: [MESSAGE_AND_CHECKER],
    expect: 'killed',
  },
  {
    id: 'U1238',
    title: 'A request stays paid when its payment is taken away',
    property: 'A request is paid exactly if a payment answers it',
    foundation: SAFE_ALLOCATION,
    edits: [{
      kind: 'function', fn: NO_LONGER_PAID,
      find: `WHEN EXISTS (SELECT 1 FROM vr.collection y WHERE y.intent_id = x.intent_id) THEN 'PAID'`,
      replace: `WHEN true /* UNSAFE */ THEN 'PAID'`,
    }],
    probes: [TAKEN_AWAY],
    expect: 'killed',
  },
  {
    id: 'U1239',
    title: 'A request stays paid when its payment is taken away, and nothing at COMMIT notices',
    property: 'A request is paid exactly if a payment answers it',
    foundation: SAFE_ALLOCATION,
    edits: [{
      kind: 'function', fn: NO_LONGER_PAID,
      find: `WHEN EXISTS (SELECT 1 FROM vr.collection y WHERE y.intent_id = x.intent_id) THEN 'PAID'`,
      replace: `WHEN true /* UNSAFE */ THEN 'PAID'`,
    }, {
      kind: 'function', fn: ASSERT_PAID,
      find: `IF (v_state = 'PAID') <> EXISTS (`,
      replace: `IF false /* UNSAFE */ AND (v_state = 'PAID') <> EXISTS (`,
    }],
    probes: [TAKEN_AWAY],
    expect: 'killed',
  },
  {
    id: 'U1240',
    title: 'Without the payment nobody remembers that the processor had refused',
    property: 'A request without its payment is what is known of it',
    foundation: SAFE_ALLOCATION,
    edits: [{
      kind: 'function', fn: NO_LONGER_PAID,
      find: `AND o.assertion = 'NO_EXECUTION' AND n.state = 'DONE') THEN 'NOT_PAID'`,
      replace: `AND o.assertion = 'NO_EXECUTION' AND false /* UNSAFE */) THEN 'NOT_PAID'`,
    }],
    probes: [ROOM_LEFT],
    expect: 'killed',
  },
  {
    id: 'U1241',
    title: 'Without the payment nobody remembers that people had stopped looking',
    property: 'A request without its payment is what is known of it',
    foundation: LATE_PAYMENT,
    edits: [{
      kind: 'function', fn: NO_LONGER_PAID,
      find: `WHEN x.closed_at IS NOT NULL THEN 'CLOSED'`,
      replace: `WHEN false /* UNSAFE */ THEN 'CLOSED'`,
    }],
    probes: [TAKEN_AWAY],
    expect: 'killed',
  },
  {
    id: 'U1242',
    title: 'The merchant is not told that a request is no longer paid',
    property: 'What the merchant was told and is no longer true it is told again',
    foundation: SAFE_ALLOCATION,
    edits: [{
      kind: 'function', fn: NO_LONGER_PAID,
      find: `PERFORM vr.emit(x.tenant_id, 'collection_intent.payment_withdrawn', 'collection_intent', x.intent_id,
                  jsonb_build_object('intent_id', x.intent_id, 'state', v_state, 'collection_id', p_collection));`,
      replace: `-- UNSAFE: nobody is told`,
    }],
    probes: [TAKEN_AWAY],
    expect: 'killed',
  },
  {
    id: 'U1243',
    title: 'What people took away from the requests of a day still counts there',
    property: 'Every day counts what came for its requests, once',
    foundation: NOTHING_REMOVED,
    edits: [{
      kind: 'function', fn: COUNT_RECEIVED,
      find: `IF OLD.intent_id IS NOT NULL THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [MOVES],
    expect: 'killed',
  },
  {
    id: 'U1244',
    title: 'A message that names nothing is told that the payment answers nothing',
    property: 'Whoever asks about a payment is told what it answers by now',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: ANSWERS_INTENT,
      find: `  IF v_named IS NULL OR v_named = v_answers THEN
    RETURN v_answers;`,
      replace: `  IF v_named IS NULL OR v_named = v_answers THEN
    RETURN v_named; -- UNSAFE`,
    }],
    probes: [LATER_MESSAGE],
    expect: 'killed',
  },
  {
    id: 'U1245',
    title: 'Whoever writes the books takes a payment away from its request',
    property: 'A payment changes its request only as two people have matched it',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: ASSERT_MATCHED,
      find: `IF NOT FOUND OR v_answers IS DISTINCT FROM v_said THEN`,
      replace: `IF false /* UNSAFE */ THEN`,
    }],
    probes: [MATCHED_ONLY],
    expect: 'killed',
  },
  {
    id: 'U1246',
    title: 'Whoever writes the books calls a request paid that no payment answers',
    property: 'A request is paid exactly if a payment answers it',
    foundation: SAFE_ALLOCATION,
    edits: [{
      kind: 'function', fn: ASSERT_PAID,
      find: `IF (v_state = 'PAID') <> EXISTS (`,
      replace: `IF false /* UNSAFE */ AND (v_state = 'PAID') <> EXISTS (`,
    }],
    probes: [MATCHED_ONLY],
    expect: 'killed',
  },
  {
    id: 'U1247',
    title: 'The payments of before that may answer a request wait for nobody',
    property: 'What came before is matched as what comes now',
    foundation: SAFE_ALLOCATION,
    edits: [{
      kind: 'source', file: MATCHES_MIGRATION,
      find: `UPDATE vr.collection c SET may_answer = true
 WHERE c.intent_id IS NULL AND`,
      replace: `UPDATE vr.collection c SET may_answer = true
 WHERE false /* UNSAFE */ AND`,
    }],
    probes: [WAITS_SINCE_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1248',
    title: 'What waits for two people is looked for among all payments of the account',
    property: 'What a command reads does not grow with what its merchant has done before',
    edits: [{ kind: 'index', index: 'vr.collection_unmatched' }],
    probes: [LOOKED_UP_BY_PAYER],
    expect: 'killed',
  },
  {
    id: 'U1249',
    title: 'What a payer was asked for is looked for among all requests of the account',
    property: 'What a command reads does not grow with what its merchant has done before',
    edits: [{ kind: 'index', index: 'vr.collection_intent_payer' }],
    probes: [LOOKED_UP_BY_PAYER],
    expect: 'killed',
  },
  {
    id: 'U1250',
    title: 'Which of two matches of a payment is the last one, the clock decides',
    property: 'What two people have said last counts',
    foundation: MANUAL_MATCH,
    edits: [{ kind: 'function', fn: 'vr.assert_matched()', find: 'ORDER BY y.db_seq DESC', replace: 'ORDER BY y.matched_at DESC /* UNSAFE */' }],
    probes: [{ file: T.matched, test: 'a payment moves from one request to another' }],
    expect: 'killed',
  },
  // What a merchant asks for keeps its names through a restore (0076).
  {
    id: 'U1251',
    title: 'A request to a player gets other names after a restore',
    property: 'Nobody is asked twice for one payment, whatever a restore has lost',
    foundation: NO_NEW_IDENTITY,
    edits: [{
      kind: 'function', fn: ACCEPT_COLLECTION, find: NAMES_OF_REQUEST,
      replace: 'VALUES (gen_random_uuid(), gen_random_uuid(), /* UNSAFE: the names of 0071 */',
    }],
    probes: [ASKED_AGAIN_AFTER_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1252',
    title: 'After a restore the processor knows a request to a player under another name than these books',
    property: 'Nobody is asked twice for one payment, whatever a restore has lost',
    foundation: NO_NEW_IDENTITY,
    edits: [{
      kind: 'function', fn: ACCEPT_COLLECTION, find: NAMES_OF_REQUEST,
      replace: `VALUES (vr.lasting_name('request', c.tenant_id, p_merchant_ref), gen_random_uuid(), /* UNSAFE */`,
    }],
    probes: [ASKED_AGAIN_AFTER_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1253',
    title: 'The names of a request follow from the key of the call and not from the reference',
    property: 'Nobody is asked twice for one payment, whatever a restore has lost',
    foundation: NO_NEW_IDENTITY,
    edits: [{
      kind: 'function', fn: ACCEPT_COLLECTION, find: NAMES_OF_REQUEST,
      replace: `VALUES (vr.lasting_name('request', c.tenant_id, p_idem_key), /* UNSAFE */
            vr.lasting_name('request at the processor', c.tenant_id, p_idem_key),`,
    }],
    probes: [ASKED_AGAIN_AFTER_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1254',
    title: 'Two merchants with the same reference share the names of a request',
    property: 'What one merchant does says nothing of another one and stops nothing there',
    foundation: NO_NEW_IDENTITY,
    edits: [{
      kind: 'function', fn: 'vr.lasting_name(text,uuid,text)',
      find: 'vr.digest(jsonb_build_array(p_what, p_tenant, p_merchant_ref))', replace: 'vr.digest(jsonb_build_array(p_what, p_merchant_ref)) /* UNSAFE */',
    }],
    probes: [{ file: T.intents, test: 'the names of a request follow from the merchant and its reference' }],
    expect: 'killed',
  },
  {
    id: 'U1255',
    title: 'A player is asked for a payment that the books hold already',
    property: 'Nobody is asked twice for one payment, whatever a restore has lost',
    foundation: NO_NEW_IDENTITY,
    edits: [{
      kind: 'function', fn: ACCEPT_COLLECTION, find: `AND n.state = 'DONE' AND z.intent_id IS NULL`, replace: `AND n.state = 'DONE' AND false /* UNSAFE */`,
    }],
    probes: [PAID_BEFORE_ASKED_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1256',
    title: 'The merchant is told that a request waits to be sent, and it is paid',
    property: 'The merchant is told what the books know',
    foundation: EXPIRED_SCREEN,
    edits: [{ kind: 'function', fn: ACCEPT_COLLECTION, find: `x.state := 'PAID';`, replace: 'NULL; /* UNSAFE */' }],
    probes: [PAID_BEFORE_ASKED_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1257',
    title: 'A payment gets its request while two people give it to another one',
    property: 'What two people have said, no message changes unnoticed',
    foundation: SAFE_ALLOCATION,
    edits: [{
      kind: 'function', fn: ANSWERS_INTENT, find: 'v_answers := (vr.lock_collection(o.tenant_id, p_collection)).intent_id;', replace: 'NULL; /* UNSAFE */',
    }],
    probes: [GIVEN_AWAY_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U1258',
    title: 'The merchant cannot repeat a request while two people give its payment to another one',
    property: 'What two people decide about one request stops no other',
    foundation: SAFE_ALLOCATION,
    edits: [{ kind: 'function', fn: ACCEPT_COLLECTION, find: 'IF v_told THEN', replace: 'IF false /* UNSAFE */ THEN' }],
    probes: [GIVEN_AWAY_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U1259',
    title: 'A payout gets other names after a restore',
    property: 'Nobody is paid twice, whatever a restore has lost',
    foundation: NO_NEW_IDENTITY,
    edits: [{
      kind: 'function', fn: CREATE_ORDER,
      find: `vr.lasting_name('instruction', p_tenant, p_merchant_ref),
                              vr.lasting_name('payment at the processor', p_tenant, p_merchant_ref), p_direction,`,
      replace: 'gen_random_uuid(), gen_random_uuid(), p_direction, /* UNSAFE: the names of 0003 */',
    }],
    probes: [PAYOUT_ASKED_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1260',
    title: 'After a restore the processor knows a payout under another name than these books',
    property: 'Nobody is paid twice, whatever a restore has lost',
    foundation: NO_NEW_IDENTITY,
    edits: [{
      kind: 'function', fn: CREATE_ORDER, find: `vr.lasting_name('payment at the processor', p_tenant, p_merchant_ref)`,
      replace: 'gen_random_uuid() /* UNSAFE */',
    }],
    probes: [PAYOUT_ASKED_AGAIN],
    expect: 'killed',
  },
  {
    id: 'U1261',
    title: 'What the processor says against two people counts as known when it arrives',
    property: 'Whoever contradicts the books waits until somebody has looked into it, whatever a restore has lost',
    foundation: MANUAL_MATCH,
    edits: [{
      kind: 'function', fn: 'vr.books_say_so(vr.observation)', find: 'AND z.intent_id IS DISTINCT FROM i.intent_id',
      replace: 'AND false /* UNSAFE */',
    }],
    probes: [{ file: T.matched, test: 'two people give a payment to another request while the merchant repeats' }],
    expect: 'killed',
  },
  {
    id: 'U1262',
    title: 'After a restore the name of a debit does not find the payment that the merchant repeated',
    property: 'Whoever has a name of a payment finds it, whatever a restore has lost',
    foundation: PAGES,
    edits: [{
      kind: 'function', fn: FOUND_BY_NAME,
      find: `WHERE y.perimeter_id = m.perimeter_id AND y.provider_execution_id = m.payment OFFSET 0`,
      replace: `WHERE y.instruction_id = (SELECT e.instruction_id FROM vr.external_movement e /* UNSAFE */
                                         WHERE e.perimeter_id = m.perimeter_id AND e.movement_ref = p_name) OFFSET 0`,
    }],
    probes: [{ file: T.processor, test: 'the books heard of the debit before the merchant repeats the payout' }],
    expect: 'killed',
  },
  {
    id: 'U1263',
    title: 'The lines of a settlement get other names when it is committed once more after a restore',
    property: 'What leaves the account keeps its name, whatever a restore has lost',
    foundation: NO_NEW_IDENTITY,
    edits: [{
      kind: 'function', fn: COMMIT_SETTLEMENT, find: `vr.lasting_name('settlement line', c.tenant_id, b.batch_id || ':' || i)`,
      replace: 'gen_random_uuid() /* UNSAFE: the names of 0024 */',
    }],
    probes: [{ file: T.settlementReceipts, test: 'a settlement that operations commits once more, after a restore that nobody declared' }],
    expect: 'killed',
  },
  {
    id: 'U1264',
    title: 'After a restore the merchant is told of a payment of a player as of another one',
    property: 'What a merchant was told of has the same name after a restore',
    foundation: NO_NEW_IDENTITY,
    edits: [{
      kind: 'function', fn: RECOGNIZE_COLLECTION,
      find: `vr.lasting_name('payment of a player', o.tenant_id, o.perimeter_id || ':' || o.movement_ref)`,
      replace: 'gen_random_uuid() /* UNSAFE: the names of 0003 */',
    }],
    probes: [ASKED_AGAIN_AFTER_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1265',
    title: 'Nobody holds the notes against the books before a payment is asked for',
    property: 'Books that lack what has left permit nothing more',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'source', file: SENDER, find: 'const lost = await objection(k, store, account, undefined, attempts);',
      replace: 'const lost: string | null = null; /* UNSAFE */',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1266',
    title: 'A permission holds whatever books answer by now',
    property: 'What the books do not know as permitted does not leave',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'source', file: SENDER, find: 'const why = await objection(k, store, account, { kind: as.kind, id, epoch: as.epoch }, attempts);',
      replace: 'const why: string | null = null; /* UNSAFE */',
    }],
    probes: [{ file: T.restored, test: 'a standby takes over that does not know of the permission for a payment' }],
    expect: 'killed',
  },
  {
    id: 'U1267',
    title: 'The sender shows what has left, and not what is about to',
    property: 'What the books do not know as permitted does not leave',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'source', file: SENDER, find: 'const why = await objection(k, store, account, { kind: as.kind, id, epoch: as.epoch }, attempts);',
      replace: 'const why = await objection(k, store, account, undefined, attempts); /* UNSAFE */',
    }],
    probes: [{ file: T.restored, test: 'a standby takes over that does not know of the permission for a request to a player' }],
    expect: 'killed',
  },
  {
    id: 'U1268',
    title: 'A permission from before a recovery is still one',
    property: 'After the beginning of a recovery nothing leaves that was permitted before',
    foundation: STALE_PROCESS,
    edits: [{
      kind: 'source', file: SENDER,
      find: `else if (about && about.epoch !== books.authority_epoch) why = 'a recovery has begun since the kernel permitted this';`,
      replace: '// UNSAFE: whenever it was',
    }],
    probes: [{ file: T.restored, test: 'a recovery begins after the permission for a payment' }],
    expect: 'killed',
  },
  {
    id: 'U1269',
    title: 'The kernel does not take the report of a send, and the sender leaves it at that',
    property: 'A merchant whose books lack what has just left is stopped at once',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'source', file: SENDER, find: 'if (left && err instanceof KernelError) await objection(k, store, account, undefined, attempts);',
      replace: '// UNSAFE: the next send will show it',
    }],
    probes: [{ file: T.restored, test: 'it takes over while a payment is on its way' }],
    expect: 'killed',
  },
  {
    id: 'U1270',
    title: 'The sender shows only what was written down last',
    property: 'A loss is seen in whatever order the senders write',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'source', file: SENDER, find: 'export const LAST_SENDS = 100;', replace: 'export const LAST_SENDS = 1; // UNSAFE',
    }],
    probes: [{ file: T.restored, test: 'the one whose payment was committed last writes it down first' }],
    expect: 'killed',
  },
  {
    id: 'U1271',
    title: 'A payment that the books have not sent counts as sent',
    property: 'Books know what has left only if they have it as sent',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: 'vr.known_as_sent(uuid,text,uuid)', find: `AND i.state NOT IN ('PREPARED', 'CANCELLED_BEFORE_DISPATCH')`,
      replace: '/* UNSAFE: it is there */',
    }],
    probes: [NOT_SENT_BY_THESE],
    expect: 'killed',
  },
  {
    id: 'U1272',
    title: 'A request to a player that the books have not sent counts as sent',
    property: 'Books know what has left only if they have it as sent',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: 'vr.known_as_sent(uuid,text,uuid)', find: `AND i.state NOT IN ('ACCEPTED', 'CANCELLED', 'NOT_ASKED')`,
      replace: '/* UNSAFE: it is there */',
    }],
    probes: [NOT_SENT_BY_THESE],
    expect: 'killed',
  },
  {
    id: 'U1273',
    title: 'A payment of another account counts as one of this account',
    property: 'The notes of an account are held against the books of this account',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: 'vr.known_as_sent(uuid,text,uuid)', find: 'WHERE i.instruction_id = p_id AND i.perimeter_id = p_perimeter',
      replace: 'WHERE i.instruction_id = p_id /* UNSAFE: through whichever account */',
    }],
    probes: [{ file: T.restored, test: 'through another account of the merchant did not leave through this one' }],
    expect: 'killed',
  },
  {
    id: 'U1274',
    title: 'What a recovery has made up for is held against the books for ever',
    property: 'After a recovery a merchant goes on, whatever its old notes say',
    foundation: ONE_BY_ONE,
    edits: [{
      kind: 'function', fn: MADE_UP_FOR, find: 'SELECT CASE p_kind', replace: 'SELECT false AND CASE p_kind /* UNSAFE */',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1275',
    title: 'A recovery makes up for a payment whose receipt nobody has seen',
    property: 'An inventory without a payment that the gateway names is not complete',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: MADE_UP_FOR,
      find: `WHEN 'PAYMENT' THEN EXISTS (SELECT 1 FROM vr.recovery_receipt x WHERE x.instruction_id = p_id AND x.perimeter_id = p_perimeter)`,
      replace: `WHEN 'NOBODY ASKS' THEN false /* UNSAFE */`,
    }],
    probes: [{ file: T.restored, test: 'the receipts are listed without one that the gateway names' }],
    expect: 'killed',
  },
  {
    id: 'U1276',
    title: 'The gateway is told what the books lack, and nobody is stopped',
    property: 'A merchant whose books lack something accepts nothing more',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: CHECK_SENDS, find: 'IF v_changed OR v_new > 0 THEN', replace: 'IF false THEN -- UNSAFE',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1277',
    title: 'A merchant that is paused already keeps its control version when the loss is seen',
    property: 'Two people resume only what they have looked at',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: CHECK_SENDS, find: 'IF v_changed OR v_new > 0 THEN', replace: 'IF v_changed THEN -- UNSAFE',
    }],
    probes: [{ file: T.restored, test: 'a proposal to resume from before the loss was noticed is void' }],
    expect: 'killed',
  },
  {
    id: 'U1278',
    title: 'Two gateways that see the loss at the same time stop the merchant twice',
    property: 'What stops a merchant is written once',
    foundation: STALE_APPROVAL,
    edits: [{
      kind: 'function', fn: CHECK_SENDS, find: 'SELECT * INTO STRICT t FROM vr.tenant WHERE tenant_id = c.tenant_id FOR UPDATE;',
      replace: 'SELECT * INTO STRICT t FROM vr.tenant WHERE tenant_id = c.tenant_id; -- UNSAFE',
    }],
    probes: [{ file: T.restored, test: 'two senders notice it at the same moment' }],
    expect: 'killed',
  },
  {
    id: 'U1279',
    title: 'The sender is told the epoch that was read before the recovery began',
    property: 'After the beginning of a recovery nothing leaves that was permitted before',
    foundation: STALE_PROCESS,
    edits: [{
      kind: 'function', fn: CHECK_SENDS, find: 'v_epoch := vr.lock_epoch();', replace: 'PERFORM vr.lock_epoch(); -- UNSAFE: the epoch of before',
    }],
    probes: [{ file: T.restored, test: 'a request is shown while a recovery is being declared' }],
    expect: 'killed',
  },
  {
    id: 'U1280',
    title: 'Two people resume a merchant whose books lack something',
    property: 'Nothing leaves before what the books lack is known',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: 'vr_api.propose_resume(text,text,integer)', find: 'IF vr.recovery_due(c.tenant_id) THEN', replace: 'IF false THEN -- UNSAFE',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1281',
    title: 'Any later epoch counts as the recovery',
    property: 'Only a recovery makes up for what the books lack',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: MADE_UP_FOR, find: 'EXISTS (SELECT 1 FROM vr.recovery r WHERE r.recovery_epoch > p_epoch)',
      replace: '(SELECT e.current_epoch > p_epoch FROM vr.authority_epoch e) /* UNSAFE */',
    }],
    probes: [MAKES_UP],
    expect: 'killed',
  },
  {
    id: 'U1282',
    title: 'The merchant is told what became of its payments by books that lack something',
    property: 'Nobody tells a merchant what books say that are known to lack something',
    foundation: ONE_BY_ONE,
    edits: [{
      kind: 'function', fn: AWAITS_RESUME, find: 'OR vr.recovery_due(t.tenant_id)', replace: '/* UNSAFE */',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1283',
    title: 'Until the recovery begins, the money of what may have left can be released',
    property: 'What was not sent by restored books may have been',
    foundation: SENT_PERHAPS,
    edits: [{
      kind: 'function', fn: 'vr.restored_pending_inventory(bigint)', find: 'OR vr.recovery_due((SELECT vr.rls_tenant()))', replace: '/* UNSAFE */',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1284',
    title: 'Until the recovery begins, a debit of a payment that the books lack is one that nobody can explain',
    property: 'What the processor says of a payment waits for the receipt of this payment',
    foundation: MISSING_FACTS,
    edits: [{
      kind: 'function', fn: 'vr.await_reconstruction(vr.book,vr.observation)', find: 'AND NOT vr.recovery_due(p_book.tenant_id)', replace: '/* UNSAFE */',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1285',
    title: 'Until the recovery begins, the merchant withdraws a request that a player may have seen',
    property: 'A player who may have been asked can still pay',
    foundation: LATE_PAYMENT,
    edits: [{
      kind: 'function', fn: 'vr_api.cancel_collection(uuid)', find: 'OR vr.recovery_due(c.tenant_id) THEN', replace: 'THEN -- UNSAFE',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1286',
    title: 'A recovery gets the next epoch, although something has left under a later one',
    property: 'No two epochs of an account have the same number',
    foundation: STALE_PROCESS,
    edits: [{
      kind: 'function', fn: 'vr_api.prov_begin_recovery(text)', find: 'greatest(current_epoch, (SELECT max(l.sent_epoch) FROM vr.lost_send l)) + 1',
      replace: 'current_epoch + 1 /* UNSAFE */',
    }],
    probes: [MAKES_UP],
    expect: 'killed',
  },
  {
    id: 'U1287',
    title: 'The queue asks operations to resume a merchant whose books lack something',
    property: 'The queue names a step that somebody can take',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: WAITING_CASES, find: 'vr.recovery_due((t).tenant_id),', replace: 'false, /* UNSAFE */',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1288',
    title: 'Every merchant reads what the books of another one lack',
    property: 'Each tenant sees and touches only its own rows',
    edits: [{
      kind: 'policy', table: 'vr.lost_send', policy: 'tenant_scope', using: 'true',
    }],
    probes: [{ file: T.restored, test: 'only the gateway of the merchant shows its notes' }],
    expect: 'killed',
  },
  {
    id: 'U1289',
    title: 'The receipt of a payment through another account makes up for it',
    property: 'What an account lacks is found among its own receipts',
    foundation: EVERY_POSITION,
    edits: [{
      kind: 'function', fn: MADE_UP_FOR, find: 'WHERE x.instruction_id = p_id AND x.perimeter_id = p_perimeter)',
      replace: 'WHERE x.instruction_id = p_id) /* UNSAFE: through whichever account */',
    }],
    probes: [MAKES_UP],
    expect: 'killed',
  },
  {
    id: 'U1290',
    title: 'The queue asks for another recovery while one is open',
    property: 'The queue names a step that somebody can take',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: WAITING_CASES, find: '(1, EXISTS (SELECT 1 FROM vr.recovery r WHERE r.completed_at IS NULL),',
      replace: '(5 /* UNSAFE */, EXISTS (SELECT 1 FROM vr.recovery r WHERE r.completed_at IS NULL),',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1291',
    title: 'Nobody is told what is missing in the inventory before it is completed',
    property: 'Whoever completes an inventory knows what the gateway names and no receipt does',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: WAITING_CASES, find: '(SELECT count(*) FROM vr.sends_missing((t).tenant_id))', replace: '0 /* UNSAFE */',
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1292',
    title: 'What a merchant had lost once is looked at again for each of its payments',
    property: 'What a command reads does not grow with what is over',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: 'vr.recovery_due(uuid)', find: `WHEN 'PAUSED' THEN EXISTS (SELECT 1 FROM vr.sends_missing(p_tenant)) ELSE false END`,
      replace: `WHEN 'NEVER' THEN false ELSE EXISTS (SELECT 1 FROM vr.sends_missing(p_tenant)) END /* UNSAFE */`,
    }],
    probes: [MANY_RECEIPTS],
    expect: 'killed',
  },
  {
    id: 'U1293',
    title: 'The receipt of a payment is looked for among all receipts',
    property: 'What a command reads does not grow with what was lost beside it',
    foundation: NOT_IN_TIME,
    edits: [{ kind: 'index', index: 'vr.recovery_receipt_payment' }],
    probes: [MANY_RECEIPTS],
    expect: 'killed',
  },
  {
    id: 'U1294',
    title: 'Books that were told of a request afterwards count as whole',
    property: 'Only a recovery makes up for what the books lack',
    foundation: RESTORED_MONEY,
    edits: [{
      kind: 'function', fn: 'vr.sends_missing(uuid)', find: 'WHERE l.tenant_id = p_tenant AND NOT',
      replace: 'WHERE l.tenant_id = p_tenant AND NOT vr.known_as_sent(l.perimeter_id, l.kind, l.subject_id) /* UNSAFE */ AND NOT',
    }],
    probes: [{ file: T.restored, test: 'a proposal to resume from before the loss was noticed is void' }],
    expect: 'killed',
  },
  {
    id: 'U1295',
    title: 'The kernel does not ask for what left before the last hundred sends',
    property: 'After a recovery everything that was lost is held against the books, however much it was',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: CHECK_SENDS,
      find: `NOT EXISTS (SELECT 1 FROM vr.sends_lost(p_perimeter_id, p_sends)) THEN
    RETURN jsonb_build_object('known', true, 'show_earlier', v_earlier,`,
      replace: `NOT EXISTS (SELECT 1 FROM vr.sends_lost(p_perimeter_id, p_sends)) THEN
    RETURN jsonb_build_object('known', true, 'show_earlier', false, /* UNSAFE */`,
    }],
    probes: [FURTHER_BACK],
    expect: 'killed',
  },
  {
    id: 'U1296',
    title: 'The sender shows the last hundred sends and leaves it at that',
    property: 'After a recovery everything that was lost is held against the books, however much it was',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'source', file: SENDER, find: 'if (about || !books.show_earlier || left.length < LAST_SENDS) return why;', replace: 'return why; // UNSAFE',
    }],
    probes: [FURTHER_BACK],
    expect: 'killed',
  },
  {
    id: 'U1297',
    title: 'The sender stops at the first hundred of which something is missing',
    property: 'Whoever completes an inventory knows what the gateway names and no receipt does',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'source', file: SENDER, find: 'if (about || !books.show_earlier || left.length < LAST_SENDS) return why;',
      replace: 'if (about || !books.known /* UNSAFE */ || !books.show_earlier || left.length < LAST_SENDS) return why;',
    }],
    probes: [FURTHER_BACK],
    expect: 'killed',
  },
  {
    id: 'U1298',
    title: 'Books that a receipt has told of a payment count as those that have sent it',
    property: 'After a recovery everything that was lost is held against the books, however much it was',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: HANDED_OUT, find: `EXISTS (SELECT 1 FROM vr.send_authorization a JOIN vr.execution_instruction i USING (instruction_id)
                                 WHERE a.instruction_id = p_id AND i.perimeter_id = p_perimeter)`,
      replace: 'vr.known_as_sent(p_perimeter, p_kind, p_id) /* UNSAFE */',
    }],
    probes: [{ file: T.restored, test: 'the receipts are listed without one that the gateway names' }],
    expect: 'killed',
  },
  {
    id: 'U1299',
    title: 'Books that the gateway has told of a request afterwards count as those that have sent it',
    property: 'After a recovery everything that was lost is held against the books, however much it was',
    foundation: UNKNOWN_EXPOSURE,
    edits: [{
      kind: 'function', fn: HANDED_OUT, find: `EXISTS (SELECT 1 FROM vr.collection_send s JOIN vr.collection_intent i USING (intent_id)
                  WHERE s.intent_id = p_id AND i.perimeter_id = p_perimeter)`,
      replace: 'vr.known_as_sent(p_perimeter, p_kind, p_id) /* UNSAFE */',
    }],
    probes: [{ file: T.restored, test: 'a proposal to resume from before the loss was noticed is void' }],
    expect: 'killed',
  },
  {
    id: 'U1300',
    title: 'What was handed out through another account counts for this one',
    property: 'The notes of an account are held against the books of this account',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'function', fn: HANDED_OUT, find: 'WHERE a.instruction_id = p_id AND i.perimeter_id = p_perimeter)',
      replace: 'WHERE a.instruction_id = p_id) /* UNSAFE: through whichever account */',
    }],
    probes: [{ file: T.restored, test: 'through another account of the merchant did not leave through this one' }],
    expect: 'killed',
  },
  {
    id: 'U1301',
    title: 'The queue reads all that was lost again for each payment that waits',
    property: 'What a command reads does not grow with what was lost beside it',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: WAITING_PAYMENTS, find: `e.due OR ${OPEN_SINCE} AS inventory`,
      replace: 'vr.restored_pending_inventory(i.authorization_epoch) /* UNSAFE: as in 0060 */ AS inventory',
    }],
    probes: [MANY_RECEIPTS],
    expect: 'killed',
  },
  {
    id: 'U1302',
    title: 'Until the recovery begins, the queue leaves it to the gateway to send what may have left',
    property: 'The queue names a step that somebody can take',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: WAITING_PAYMENTS, find: `e.due OR ${OPEN_SINCE} AS inventory`, replace: `${OPEN_SINCE} /* UNSAFE */ AS inventory`,
    }],
    probes: [NOTHING_MORE_LEAVES],
    expect: 'killed',
  },
  {
    id: 'U1303',
    title: 'The notes of one gateway can lift the epoch of all merchants as far as they like',
    property: 'The gateway of one merchant stops nobody else',
    foundation: STALE_PROCESS,
    edits: [{
      kind: 'function', fn: CHECK_SENDS, find: 'IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_sends) AS x (epoch bigint) WHERE x.epoch > v_epoch + 1000000) THEN',
      replace: 'IF false THEN -- UNSAFE: whatever a gateway has noted',
    }],
    probes: [{ file: T.restored, test: 'only the gateway of the merchant shows its notes' }],
    expect: 'killed',
  },
  // A debit that was heard before its payment came back (0078).
  {
    id: 'U1304',
    title: 'A debit is taken back, and nobody asks about it again',
    property: 'Money that left is in the books, or its evidence is open',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: TAKE_BACK, find: "   WHERE x.state <> 'CLOSED' AND x.observation_id IN (SELECT vr.debits_evidence(r, v_taken));",
      replace: '   WHERE false; -- UNSAFE: its evidence stays done',
    }],
    probes: [BOOKED],
    expect: 'killed',
  },
  {
    id: 'U1305',
    title: 'Of a debit that is taken back only the first message is asked about again',
    property: 'Whichever message proves a debit is heard, also if another one came first',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: TAKE_BACK, find: 'x.observation_id IN (SELECT vr.debits_evidence(r, v_taken))',
      replace: 'x.observation_id IN (/* UNSAFE */ SELECT w.first_observation_id FROM vr.withdrawn_debit w WHERE w.proposal_id = p_proposal)',
    }],
    probes: [BOOKED, STATEMENT_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U1306',
    title: 'What says the same is opened before the debit is taken back, and what came meanwhile is not',
    property: 'Whichever message proves a debit is heard, also if it comes while the debit is taken back',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: TAKE_BACK, find: "v_taken text[] := '{}';\nBEGIN\n",
      replace: "v_taken text[] := '{}';\nBEGIN\n"
             + "  UPDATE vr.inbox x SET state = 'OPEN', attempts = 0, tried_at = NULL, code = NULL, message = NULL -- UNSAFE: too early\n"
             + "   WHERE x.state <> 'CLOSED' AND x.observation_id IN (\n"
             + '           SELECT vr.debits_evidence(r, ARRAY(SELECT u.movement_ref FROM vr.unexplained_debits(r) u)));\n',
    }, {
      kind: 'function', fn: TAKE_BACK, find: "   WHERE x.state <> 'CLOSED' AND x.observation_id IN (SELECT vr.debits_evidence(r, v_taken));",
      replace: '   WHERE false; -- UNSAFE: not once more at the end',
    }],
    probes: [STATEMENT_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U1307',
    title: 'A message counts as known although what it repeats is being taken back',
    property: 'Whichever message proves a debit is heard, also if it comes while the debit is taken back',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: 'vr.follow_observation()', find: '    v_known := FOUND;',
      replace: '    v_known := true; -- UNSAFE: the books said so a moment ago',
    }],
    probes: [STATEMENT_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U1308',
    title: 'Two people lift the stop before the books hold again what was taken back',
    property: 'Money that left and is not in the ledger keeps its perimeter frozen',
    foundation: FAIL_CLOSED,
    edits: [{
      kind: 'function', fn: TAKE_BACK, find: "    VALUES (m.tenant_id, j.book_id, 'RECOVERY_PENDING_DEBIT', m.first_observation_id, m.amount)",
      replace: "    SELECT m.tenant_id, j.book_id, 'RECOVERY_PENDING_DEBIT', m.first_observation_id, m.amount WHERE false -- UNSAFE: no incident",
    }],
    probes: [BOOKED, STATEMENT_MEANWHILE],
    expect: 'killed',
  },
  {
    id: 'U1309',
    title: 'What is disputed again has the key of the journal that was taken back',
    property: 'Money that left is counted once: a journal that was reversed does not count it',
    foundation: RECOGNIZE_ONCE,
    edits: [{
      kind: 'function', fn: DEBIT_EXCEPTION, find: "THEN ':' || p_observation ELSE '' END;", replace: "THEN /* UNSAFE */ '' ELSE '' END;",
    }],
    probes: [BOOKED],
    expect: 'killed',
  },
  {
    id: 'U1310',
    title: 'An order comes back beside a debit of it that two people have corrected',
    property: 'What two people have decided stays, and no debit is counted twice',
    foundation: LINKED_CORRECTION,
    edits: [{
      kind: 'function', fn: MISSING_ORDER,
      find: 'EXISTS (SELECT 1 FROM vr.debit_correction k WHERE k.perimeter_id = m.perimeter_id AND k.movement_ref = m.movement_ref)',
      replace: 'false /* UNSAFE: whatever was corrected */',
    }],
    probes: [DECIDED_SINCE],
    expect: 'killed',
  },
  {
    id: 'U1311',
    title: 'An order comes back beside a debit of it that came back itself',
    property: 'What two people have decided stays, and no debit is counted twice',
    foundation: LINKED_CORRECTION,
    edits: [{
      kind: 'function', fn: MISSING_ORDER,
      find: "EXISTS (SELECT 1 FROM vr.payment_reversal x WHERE x.debit_journal_id = m.journal_id AND x.state <> 'REJECTED_EVIDENCE')",
      replace: 'false /* UNSAFE: whatever came back */',
    }],
    probes: [DECIDED_SINCE],
    expect: 'killed',
  },
  {
    id: 'U1312',
    title: 'A report that finance has rejected keeps an order from coming back',
    property: 'An account does not stay stopped for a report that nobody could prove',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: MISSING_ORDER, find: "x.debit_journal_id = m.journal_id AND x.state <> 'REJECTED_EVIDENCE')",
      replace: 'x.debit_journal_id = m.journal_id /* UNSAFE: any report */)',
    }],
    probes: [DECIDED_SINCE],
    expect: 'killed',
  },
  {
    id: 'U1313',
    title: 'What is taken back is available again, and the deficit that it had left stays',
    property: 'What comes back covers the deficit first',
    foundation: LINKED_CORRECTION,
    edits: [{
      kind: 'function', fn: TAKE_BACK, find: "    v_covers := least(m.amount, coalesce(vr.balance_of(j.book_id, 'X901'), 0));",
      replace: '    v_covers := 0; -- UNSAFE: the deficit is not looked at',
    }],
    probes: [MONEY_BACK],
    expect: 'killed',
  },
  {
    id: 'U1314',
    title: 'Only the first of several debits is taken back',
    property: 'A debit is counted once: its order does not come back beside the exception that already holds it',
    foundation: 'RB05: "Reconcile every affected funding/obligation position"',
    edits: [{
      kind: 'function', fn: TAKE_BACK, find: '    v_taken := array_append(v_taken, m.movement_ref);\n',
      replace: '    v_taken := array_append(v_taken, m.movement_ref);\n    EXIT; -- UNSAFE: the others stay\n',
    }],
    probes: [BOOKED],
    expect: 'killed',
  },
  {
    id: 'U1315',
    title: 'Every unexplained debit of the account is taken back for one payment',
    property: 'Only what carries the name of the payment is taken back',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: UNEXPLAINED, find: ' AND o.provider_execution_id = r.provider_execution_id', replace: ' /* UNSAFE: whatever its name */',
    }],
    probes: [ONLY_ITS_NAME],
    expect: 'killed',
  },
  {
    id: 'U1316',
    title: 'A debit of the same name through another account is taken back',
    property: 'Only what left through the account of the payment is taken back',
    foundation: ORIGINAL_KEYS,
    edits: [{
      kind: 'function', fn: UNEXPLAINED, find: ' AND o.perimeter_id = r.perimeter_id', replace: ' /* UNSAFE: through whatever account */',
    }],
    probes: [ONLY_ITS_NAME],
    expect: 'killed',
  },
  {
    id: 'U1317',
    title: 'Whoever writes the tables can remove a debit',
    property: 'A movement never changes, and it goes only if it was taken back',
    foundation: LINKED_CORRECTION,
    edits: [{
      kind: 'function', fn: 'vr.guard_movement()', find: "  IF TG_OP = 'DELETE' AND EXISTS (", replace: "  IF TG_OP = 'DELETE' OR /* UNSAFE */ EXISTS (",
    }],
    probes: [ONLY_ITS_NAME],
    expect: 'killed',
  },
  {
    id: 'U1318',
    title: 'Whoever writes the tables can say that a debit was taken back',
    property: 'What was taken back is reversed, belongs to the payment that came back, and somebody asks about it again',
    foundation: LINKED_CORRECTION,
    edits: [{
      kind: 'function', fn: 'vr.assert_withdrawn_debit()', find: 'BEGIN\n', replace: 'BEGIN\n  RETURN NULL; -- UNSAFE: nobody looks at it\n',
    }],
    probes: [ONLY_ITS_NAME],
    expect: 'killed',
  },
  {
    id: 'U1319',
    title: 'What takes a debit back has the time of the approval',
    property: 'A linked reversal keeps the time of the event',
    foundation: LINKED_CORRECTION,
    edits: [{
      kind: 'function', fn: TAKE_BACK, find: ', p_occurred_at => j.occurred_at);', replace: '); -- UNSAFE: now',
    }],
    probes: [ONLY_ITS_NAME],
    expect: 'killed',
  },
  {
    id: 'U1320',
    title: 'A correction that names a journal that was taken back is approved for the one that holds the debit now',
    property: 'An approval changes only what its two people have seen',
    foundation: SHOWN,
    edits: [{
      kind: 'function', fn: APPROVE_DEBIT, find: '  IF b.corrected_journal_id <> p.target_journal_id THEN',
      replace: '  IF false THEN -- UNSAFE: whatever holds it now',
    }],
    probes: [{ file: T.orderReconstruction, test: 'a correction of it that was proposed before' }],
    expect: 'killed',
  },
  // The adapter is asked first whether something can leave at all.
  {
    id: 'U1321',
    title: 'What the adapter cannot say to the processor is asked for all the same',
    property: 'What cannot leave is never in flight, and never in doubt',
    foundation: SENT_IS_HELD,
    edits: [{
      kind: 'source', file: SENDER,
      find: '    const obstacle = await adapter.obstacle(await way.plan(k, id));\n',
      replace: '    const obstacle = null as string | null; // UNSAFE: the adapter will see\n',
    }],
    probes: [{ file: T.processor, test: 'a payment that the adapter cannot put into words is not asked for' }],
    expect: 'killed',
  },
  {
    id: 'U1322',
    title: 'What was handed out and cannot leave any more is not asked for again',
    property: 'A request whose time is over ends, also if nobody knows any more whom it was for',
    foundation: SENT_IS_HELD,
    edits: [{
      kind: 'source', file: SENDER,
      find: "    if (obstacle !== null && held.state !== 'DISPATCH_COMMITTED') return await cannot(obstacle);\n",
      replace: '    if (obstacle !== null) return await cannot(obstacle); // UNSAFE: whatever became of it\n',
    }],
    probes: [NOBODY_KNOWS_THE_PLAYER],
    expect: 'killed',
  },
  {
    id: 'U1323',
    title: 'What was handed out and cannot leave any more counts as sent',
    property: 'The notes say that something has left only if it may have',
    foundation: POTENTIALLY_SENT,
    edits: [{
      kind: 'source', file: SENDER,
      find: '    if (obstacle !== null) return await cannot(obstacle);\n    // Other books',
      replace: '    // UNSAFE: the adapter will see\n    // Other books',
    }],
    probes: [NOBODY_KNOWS_THE_PLAYER],
    expect: 'killed',
  },
  {
    id: 'U1324',
    title: 'A request is shown to the adapter with another amount than it leaves with',
    property: 'What is shown beforehand is what leaves',
    foundation: SENT_IS_HELD,
    edits: [{
      kind: 'source', file: SENDER, find: 'i.amount::text AS amount, b.asset_id, i.method,', replace: "'1' /* UNSAFE */ AS amount, b.asset_id, i.method,",
    }],
    probes: [{ file: T.players, test: 'nobody knows who the player is: nothing is handed out' }],
    expect: 'killed',
  },
  {
    id: 'U1325',
    title: 'A list of players that does not answer says that nobody knows the player',
    property: 'Only what is known to be impossible is said to be: whatever else goes wrong is no reason',
    foundation: SENT_IS_HELD,
    edits: [{
      kind: 'source', file: ADAPTER, find: '      if (err instanceof CannotLeave) return err.message;\n      throw err;\n',
      replace: '      return (err as Error).message; // UNSAFE: whatever went wrong\n',
    }],
    probes: [{ file: T.adapter, test: 'it says beforehand what cannot leave' }],
    expect: 'killed',
  },
  {
    id: 'U1326',
    title: 'A payment that may still go out again is closed',
    property: 'The money of a payment comes back only if nobody sends it any more',
    foundation: SEAL_OLD_AUTHORITY,
    edits: [{
      kind: 'function', fn: GOES_OUT_NO_MORE,
      find: 'coalesce(p_at >= p_first + make_interval(secs => v.resend_seconds), true)',
      replace: '/* UNSAFE */ true',
    }],
    probes: [CLOSES_ONLY],
    expect: 'killed',
  },
  {
    id: 'U1327',
    title: 'A payment that nobody has reported is closed while its sender may still have it in hand',
    property: 'The money of a payment comes back only if nobody sends it any more',
    foundation: SEAL_OLD_AUTHORITY,
    edits: [{
      kind: 'function', fn: GOES_OUT_NO_MORE,
      find: "ELSE i.state = 'UNKNOWN' AND (",
      replace: "ELSE i.state IN ('DISPATCH_COMMITTED', /* UNSAFE */ 'UNKNOWN') AND (",
    }],
    probes: [CLOSES_ONLY],
    expect: 'killed',
  },
  {
    id: 'U1328',
    title: 'What the gateway has closed is handed out again under another key',
    property: 'What is closed is never handed out again',
    foundation: SEAL_OLD_AUTHORITY,
    edits: [{
      kind: 'function', fn: AUTHORIZE_SEND,
      find: 'IF v_ins.sends_closed_at IS NOT NULL THEN',
      replace: 'IF false THEN -- UNSAFE',
    }],
    probes: [CLOSES_ONLY],
    expect: 'killed',
  },
  {
    id: 'U1329',
    title: 'A gateway is told to send again what it has closed',
    property: 'A gateway is told of each payment once, with the command that takes it',
    foundation: SEAL_OLD_AUTHORITY,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'i.state = v_doubt AND i.instruction_id <> ALL (p_leave)\n                  AND i.dispatch_committed_at IS NOT NULL AND i.terminal_at IS '
        + 'NULL AND i.sends_closed_at IS NULL',
      replace: 'i.state = v_doubt AND i.instruction_id <> ALL (p_leave) /* UNSAFE */',
    }],
    probes: [OTHER_THAN_IN_FORCE],
    expect: 'killed',
  },
  {
    id: 'U1330',
    title: 'A payment is named twice when nothing is known of its integration any more: to be reported, and to be closed',
    property: 'A gateway is told of each payment once, with the command that takes it',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'AND (i.integration IS NULL OR i.integration = v.integration)',
      replace: 'AND coalesce(i.integration = v.integration, /* UNSAFE */ true)',
    }],
    probes: [OTHER_THAN_IN_FORCE],
    expect: 'killed',
  },
  {
    id: 'U1331',
    title: 'A payment of before the restore is named twice: to be reported, and to be closed',
    property: 'A gateway is told of each payment once, with the command that takes it',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'AND i.authorization_epoch = v_epoch AND (i.integration IS NULL OR',
      replace: 'AND /* UNSAFE */ (i.integration IS NULL OR',
    }],
    probes: [SENT_BY_THE_LOST],
    expect: 'killed',
  },
  {
    id: 'U1332',
    title: 'Nobody closes what an older epoch had committed',
    property: 'A gateway is told of each payment once, with the command that takes it',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'AND i.authorization_epoch < v_epoch AND',
      replace: 'AND /* UNSAFE */ false AND',
    }],
    probes: [SENT_BY_THE_LOST],
    expect: 'killed',
  },
  {
    id: 'U1333',
    title: 'Nobody closes a payment whose time for the same request is over',
    property: 'A gateway is told of each payment once, with the command that takes it',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'greatest(v_over, v_replaced)',
      replace: 'v_replaced /* UNSAFE */',
    }],
    probes: [WHILE_IT_IS_TAKEN_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1334',
    title: 'Nobody closes what was committed at the moment when its integration was replaced',
    property: 'A gateway is told of each payment once, with the command that takes it',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: REPLACED_UNTIL,
      find: "min(x.recorded_at) + interval '1 hour'",
      replace: 'min(x.recorded_at) /* UNSAFE */',
    }],
    probes: [OTHER_THAN_IN_FORCE],
    expect: 'killed',
  },
  {
    id: 'U1335',
    title: 'Nobody closes a payment while no integration is in force',
    property: 'A gateway is told of each payment once, with the command that takes it',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: REPLACED_UNTIL,
      find: "THEN 'infinity'",
      replace: "THEN /* UNSAFE */ '-infinity'",
    }],
    probes: [OTHER_THAN_IN_FORCE],
    expect: 'killed',
  },
  {
    id: 'U1336',
    title: 'Whoever looks for what has to be closed looks at every payment in doubt',
    property: 'What a command reads does not grow with what waits',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'function', fn: GATEWAY_WORK,
      find: 'AND i.dispatch_committed_at <= s.own AND',
      replace: 'AND /* UNSAFE */',
    }],
    probes: [TOLD_OF_SIXTEEN],
    expect: 'killed',
  },
  {
    id: 'U1337',
    title: 'The index of what is not closed does not know of the epochs',
    property: 'What a command reads does not grow with what waits',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'index', index: 'vr.execution_instruction_unclosed',
      instead: 'CREATE INDEX execution_instruction_unclosed ON vr.execution_instruction (tenant_id, book_id, state, dispatch_committed_at, '
        + 'instruction_id) WHERE dispatch_committed_at IS NOT NULL AND terminal_at IS NULL AND sends_closed_at IS NULL',
    }],
    probes: [NOBODY_SENDS_THEM],
    expect: 'killed',
  },
  {
    id: 'U1338',
    title: 'Whoever looks for what has to be closed looks at everything that is closed already',
    property: 'What a command reads does not grow with what waits',
    foundation: NOT_IN_TIME,
    edits: [{
      kind: 'index', index: 'vr.execution_instruction_unclosed',
      instead: 'CREATE INDEX execution_instruction_unclosed ON vr.execution_instruction (tenant_id, book_id, state, authorization_epoch, '
        + 'dispatch_committed_at, instruction_id) WHERE dispatch_committed_at IS NOT NULL AND terminal_at IS NULL',
    }],
    probes: [NOBODY_SENDS_THEM],
    expect: 'killed',
  },
  {
    id: 'U1339',
    title: 'A payment is closed without waiting for whoever is at work with it',
    property: 'Whoever closes a payment sees everything that was handed out of it',
    foundation: LOCKED_FACTS,
    edits: [{
      kind: 'function', fn: CLOSE_SENDS,
      find: 'PERFORM vr.lock_payment(c.tenant_id, p_instruction_id);',
      replace: '-- UNSAFE: read without holding it',
    }],
    probes: [WAITS_FOR_THE_OTHER],
    expect: 'killed',
  },
  {
    id: 'U1340',
    title: 'A key that the gateway does not name counts as one under which nothing has left',
    property: 'What is not known to have stayed counts as having left',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'function', fn: CLOSE_SENDS,
      find: 'WHERE x.instruction_id = i.instruction_id AND NOT coalesce(x.send_key = ANY (p_closed_keys), false)',
      replace: 'WHERE /* UNSAFE */ false',
    }],
    probes: [KEYS_NOT_NAMED],
    expect: 'killed',
  },
  {
    id: 'U1341',
    title: 'A payment of which the notes say nothing counts as one that has not left',
    property: 'What is not known to have stayed counts as having left',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'function', fn: CLOSE_SENDS,
      find: 'p_may_arrive OR cardinality(p_closed_keys) = 0 OR',
      replace: 'p_may_arrive OR /* UNSAFE */',
    }],
    probes: [CLOSES_REPLACED],
    expect: 'killed',
  },
  {
    id: 'U1342',
    title: 'A send without a key counts as one that has not left',
    property: 'What is not known to have stayed counts as having left',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'function', fn: CLOSE_SENDS,
      find: 'NOT coalesce(x.send_key = ANY (p_closed_keys), false)',
      replace: 'NOT (x.send_key = ANY (p_closed_keys)) /* UNSAFE */',
    }],
    probes: [KEYS_NOT_NAMED],
    expect: 'killed',
  },
  {
    id: 'U1343',
    title: 'What the gateway says of a request that may still arrive is not taken',
    property: 'What is not known to have stayed counts as having left',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'function', fn: CLOSE_SENDS,
      find: 'v_may_arrive := p_may_arrive OR',
      replace: 'v_may_arrive := /* UNSAFE */',
    }],
    probes: [KEYS_NOT_NAMED],
    expect: 'killed',
  },
  {
    id: 'U1344',
    title: 'After a restore only what the books know was handed out',
    property: 'The lost books may have handed out a payment after the last send that the restored ones know',
    foundation: SENT_PERHAPS,
    edits: [{
      kind: 'function', fn: CLOSE_SENDS,
      find: 'greatest(e.changed_at, max(x.authorized_at))',
      replace: 'coalesce(max(x.authorized_at), e.changed_at) /* UNSAFE */',
    }],
    probes: [REVOKED_AFTER_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1345',
    title: 'Credentials that were revoked after the restore count only if the payment was closed before that',
    property: 'Nothing of an older epoch is handed out after it is over',
    foundation: REVOKE_CREDENTIALS,
    edits: [{
      kind: 'function', fn: CLOSE_SENDS,
      find: 'THEN v_at ELSE least(',
      replace: 'THEN v_at ELSE /* UNSAFE */ greatest(',
    }],
    probes: [REVOKED_AFTER_RESTORE],
    expect: 'killed',
  },
  {
    id: 'U1346',
    title: 'Credentials that were revoked before the payment was closed count for it',
    property: 'While a request may still arrive, the money stays held',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'function', fn: CLOSE_SENDS,
      find: 'CASE WHEN i.authorization_epoch = e.current_epoch THEN v_at',
      replace: 'CASE WHEN i.authorization_epoch = e.current_epoch THEN /* UNSAFE */ max(x.authorized_at)',
    }],
    probes: [REVOKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1347',
    title: 'Any revocation of the account counts, also one from before the payment was handed out',
    property: 'While a request may still arrive, the money stays held',
    foundation: REVOKE_CREDENTIALS,
    edits: [{
      kind: 'function', fn: NOTHING_ON_ITS_WAY,
      find: 'AND x.handed_out_before >= i.handed_out_until',
      replace: '/* UNSAFE */',
    }],
    probes: [REVOKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1348',
    title: 'The revoked credentials of another account count',
    property: 'While a request may still arrive, the money stays held',
    foundation: REVOKE_CREDENTIALS,
    edits: [{
      kind: 'function', fn: NOTHING_ON_ITS_WAY,
      find: 'x.perimeter_id = i.perimeter_id AND',
      replace: '/* UNSAFE */',
    }],
    probes: [REVOKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1349',
    title: 'Nothing is on its way from the close of the payment on, whenever the credentials were revoked',
    property: 'While a request may still arrive, the money stays held',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'function', fn: NOTHING_ON_ITS_WAY,
      find: 'greatest(i.sends_closed_at, x.recorded_at)',
      replace: 'i.sends_closed_at /* UNSAFE */',
    }],
    probes: [REVOKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1350',
    title: 'A revocation counts from the time that it names, and not from when it was put on record',
    property: 'While a request may still arrive, the money stays held',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'function', fn: NOTHING_ON_ITS_WAY,
      find: 'greatest(i.sends_closed_at, x.recorded_at)',
      replace: 'greatest(i.sends_closed_at, x.handed_out_before) /* UNSAFE */',
    }],
    probes: [REVOKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1351',
    title: 'A revocation is recorded for what will be handed out tomorrow',
    property: 'While a request may still arrive, the money stays held',
    foundation: REVOKE_CREDENTIALS,
    edits: [{
      kind: 'function', fn: RECORD_REVOCATION,
      find: 'IF p_handed_out_before > v_at THEN',
      replace: 'IF false THEN -- UNSAFE',
    }],
    probes: [REVOKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1352',
    title: 'No revoked credentials are needed for a request without an answer',
    property: 'While a request may still arrive, the money stays held',
    foundation: PRESERVE_THE_HOLD,
    edits: [{
      kind: 'function', fn: NOTHING_ON_ITS_WAY,
      find: 'CASE WHEN i.may_arrive THEN',
      replace: 'CASE WHEN /* UNSAFE */ false THEN',
    }],
    probes: [LATE_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U1353',
    title: 'What the processor was asked before the payment was closed counts as an answer',
    property: 'Only the word of the processor that it does not know the payment counts, from after nothing of it could arrive any more',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'function', fn: RECORD_NOT_FOUND,
      find: 'IF NOT coalesce(p_asked_after >= i.sends_closed_at, false) THEN',
      replace: 'IF i.sends_closed_at IS NULL THEN -- UNSAFE',
    }],
    probes: [ASKED_SINCE],
    expect: 'killed',
  },
  {
    id: 'U1354',
    title: 'That another integration does not find a payment counts',
    property: 'Only the word of the processor that it does not know the payment counts, from after nothing of it could arrive any more',
    foundation: ITS_TUPLE,
    edits: [{
      kind: 'function', fn: RECORD_NOT_FOUND,
      find: 'IF i.integration IS DISTINCT FROM p_integration THEN',
      replace: 'IF false THEN -- UNSAFE',
    }],
    probes: [ASKED_SINCE],
    expect: 'killed',
  },
  {
    id: 'U1355',
    title: 'An answer from while a request could still arrive counts as one from after that',
    property: 'Only the word of the processor that it does not know the payment counts, from after nothing of it could arrive any more',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'function', fn: RECORD_NOT_FOUND,
      find: 'v_may_arrive := NOT coalesce(p_asked_after >= vr.nothing_on_its_way(i), false);',
      replace: 'v_may_arrive := false; -- UNSAFE',
    }],
    probes: [WHICH_IS_MISSING],
    expect: 'killed',
  },
  {
    id: 'U1356',
    title: 'A payment ends with an answer that only said what was missing',
    property: 'Only the word of the processor that it does not know the payment counts, from after nothing of it could arrive any more',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED_LACKS,
      find: 'WHERE n.instruction_id = i.instruction_id AND NOT n.may_arrive',
      replace: 'WHERE n.instruction_id = i.instruction_id /* UNSAFE */',
    }],
    probes: [REVOKED_BEFORE],
    expect: 'killed',
  },
  {
    id: 'U1357',
    title: 'A payment ends although the lookup of the processor may miss some',
    property: 'Only the word of the processor that it does not know the payment counts, from after nothing of it could arrive any more',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED_LACKS,
      find: "IF NOT vr.guaranteed(i, 'LOOKUP_IS_CONSISTENT') THEN",
      replace: 'IF false THEN -- UNSAFE',
    }],
    probes: [WHICH_IS_MISSING],
    expect: 'killed',
  },
  {
    id: 'U1358',
    title: 'What is known of the integration in force counts for a payment that was written for another one',
    property: 'Only the word of the processor that it does not know the payment counts, from after nothing of it could arrive any more',
    foundation: ITS_TUPLE,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED_LACKS,
      find: "IF NOT vr.guaranteed(i, 'LOOKUP_IS_CONSISTENT') THEN",
      replace: "IF (vr.integration_in_force(i.perimeter_id)).guarantees->>'LOOKUP_IS_CONSISTENT' IS DISTINCT FROM 'YES' THEN -- UNSAFE",
    }],
    probes: [CLOSES_REPLACED],
    expect: 'killed',
  },
  {
    id: 'U1359',
    title: 'A payment ends before the statements cover it',
    property: 'The complete statements cover all of the time in which the payment could have been debited',
    foundation: FULL_WINDOW,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED_LACKS,
      find: 'IF NOT vr.statements_cover(i, v_after) THEN',
      replace: 'IF false THEN -- UNSAFE',
    }],
    probes: [WHICH_IS_MISSING],
    expect: 'killed',
  },
  {
    id: 'U1360',
    title: 'The statements end at the moment when nothing could arrive any more',
    property: 'The complete statements cover all of the time in which the payment could have been debited',
    foundation: FULL_WINDOW,
    edits: [{
      kind: 'function', fn: STATEMENTS_COVER,
      find: ">= p_after + interval '1 hour'",
      replace: '>= p_after /* UNSAFE */',
    }],
    probes: [WHOLE_WINDOW],
    expect: 'killed',
  },
  {
    id: 'U1361',
    title: 'The statements begin at the moment when the payment was made',
    property: 'The complete statements cover all of the time in which the payment could have been debited',
    foundation: FULL_WINDOW,
    edits: [{
      kind: 'function', fn: STATEMENTS_COVER,
      find: "ELSE i.created_at END - interval '1 hour', false)",
      replace: 'ELSE i.created_at END /* UNSAFE */, false)',
    }],
    probes: [WHOLE_WINDOW],
    expect: 'killed',
  },
  {
    id: 'U1362',
    title: 'The last statement counts, whatever is missing before it',
    property: 'The complete statements cover all of the time in which the payment could have been debited',
    foundation: MISSING_PAGES,
    edits: [{
      kind: 'function', fn: STATEMENTS_COVER,
      find: '(vr.statements_complete(i.perimeter_id)).until',
      replace: '(SELECT max(x.period_to) FROM vr.statement x WHERE x.perimeter_id = i.perimeter_id) /* UNSAFE */',
    }],
    probes: [WHOLE_WINDOW],
    expect: 'killed',
  },
  {
    id: 'U1363',
    title: 'A payment that the books had lost counts as made when they were rebuilt',
    property: 'The complete statements cover all of the time in which the payment could have been debited',
    foundation: SENT_PERHAPS,
    edits: [{
      kind: 'function', fn: STATEMENTS_COVER,
      find: "AND r.outcome = 'MISSING_IDENTITY')",
      replace: 'AND /* UNSAFE */ false)',
    }],
    probes: [REBUILT_PAYMENT],
    expect: 'killed',
  },
  {
    id: 'U1364',
    title: 'A payment ends that the processor had once taken',
    property: 'A payment of which anything was ever heard at the processor does not end because it never arrived',
    foundation: PRESERVE_THE_HOLD,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED_LACKS,
      find: "e.event_type = 'order.processing'",
      replace: '/* UNSAFE */ false',
    }],
    probes: [EVER_SAID],
    expect: 'killed',
  },
  {
    id: 'U1365',
    title: 'A payment ends although the processor has said that it failed, which may not be its last word',
    property: 'A payment of which anything was ever heard at the processor does not end because it never arrived',
    foundation: GENERIC_REJECTION,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED_LACKS,
      find: "AND o.authenticity = 'VERIFIED')",
      replace: 'AND /* UNSAFE */ false)',
    }],
    probes: [EVER_SAID],
    expect: 'killed',
  },
  {
    id: 'U1366',
    title: 'A payment ends although a statement or a report speaks of its money',
    property: 'A payment of which anything was ever heard at the processor does not end because it never arrived',
    foundation: PRESERVE_THE_HOLD,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED_LACKS,
      find: 'OR vr.payment_moved(i) THEN',
      replace: '/* UNSAFE */ THEN',
    }],
    probes: [EVER_SAID],
    expect: 'killed',
  },
  {
    id: 'U1367',
    title: 'A payment ends beside a debit of its amount that names nobody',
    property: 'A payment of which anything was ever heard at the processor does not end because it never arrived',
    foundation: PRESERVE_THE_HOLD,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED_LACKS,
      find: "'{}', true, (vr.statements_complete(i.perimeter_id)).last_from))",
      replace: "'{}', true, (vr.statements_complete(i.perimeter_id)).last_from) WHERE /* UNSAFE */ false)",
    }],
    probes: [NAMES_NOBODY],
    expect: 'killed',
  },
  {
    id: 'U1368',
    title: 'A payment ends that has arrived in the meantime',
    property: 'A payment of which anything was ever heard at the processor does not end because it never arrived',
    foundation: PRESERVE_THE_HOLD,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED,
      find: "IF i.state <> 'UNKNOWN' THEN",
      replace: "IF i.state NOT IN ('UNKNOWN', /* UNSAFE */ 'ACKNOWLEDGED') THEN",
    }],
    probes: [EVER_SAID],
    expect: 'killed',
  },
  {
    id: 'U1369',
    title: 'A payment ends without waiting for the evidence that comes at that moment',
    property: 'A payment of which anything was ever heard at the processor does not end because it never arrived',
    foundation: LOCKED_FACTS,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED,
      find: 'v_book := vr.lock_instruction_chain(c.tenant_id, p_instruction_id);',
      replace: 'SELECT b.* INTO STRICT v_book FROM vr.execution_instruction x JOIN vr.book b USING (book_id) WHERE x.instruction_id = '
        + 'p_instruction_id; -- UNSAFE',
    }],
    probes: [WAITS_FOR_THE_OTHER],
    expect: 'killed',
  },
  {
    id: 'U1370',
    title: 'A refund that never arrived still counts against its collection',
    property: 'The end gives back all that was held for the payment, once, and says what it rests on',
    foundation: REFUND_GIVEN_BACK,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED,
      find: "IF o.direction = 'REFUND' THEN",
      replace: 'IF false THEN -- UNSAFE',
    }],
    probes: [GIVES_BACK],
    expect: 'killed',
  },
  {
    id: 'U1371',
    title: 'What was held for the fee of a payment that never arrived is not given back',
    property: 'The end gives back all that was held for the payment, once, and says what it rests on',
    foundation: ONLY_A_PROOF,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED,
      find: 'IF r.fee_cap > 0 THEN',
      replace: 'IF false THEN -- UNSAFE',
    }],
    probes: [GIVES_BACK],
    expect: 'killed',
  },
  {
    id: 'U1372',
    title: 'The journal does not name the answer on which the end rests',
    property: 'The end gives back all that was held for the payment, once, and says what it rests on',
    foundation: SEAL_OLD_AUTHORITY,
    edits: [{
      kind: 'function', fn: NOT_RECEIVED,
      find: 'p_order => o.order_id, p_evidence_ref => v_answer);\n  IF',
      replace: 'p_order => o.order_id, p_evidence_ref => i.instruction_id::text); -- UNSAFE\n  IF',
    }],
    probes: [GIVES_BACK],
    expect: 'killed',
  },
  {
    id: 'U1373',
    title: 'Nobody asks the processor about a payment whose request may still arrive',
    property: 'Whoever can change something is told, and nobody else',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: NOT_FOUND_THROUGH,
      find: 'RETURN CASE WHEN NOT EXISTS (SELECT 1 FROM vr.not_found n WHERE n.instruction_id = i.instruction_id) THEN i.integration END;',
      replace: 'RETURN NULL; -- UNSAFE',
    }],
    probes: [WHICH_IS_MISSING],
    expect: 'killed',
  },
  {
    id: 'U1374',
    title: 'The answer that only the credentials are missing is asked for again and again',
    property: 'Whoever can change something is told, and nobody else',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: NOT_FOUND_THROUGH,
      find: 'RETURN CASE WHEN NOT EXISTS (SELECT 1 FROM vr.not_found n WHERE n.instruction_id = i.instruction_id) THEN i.integration END;',
      replace: 'RETURN i.integration; -- UNSAFE',
    }],
    probes: [WHICH_IS_MISSING],
    expect: 'killed',
  },
  {
    id: 'U1375',
    title: 'The worker is told that an answer counts before the statements cover the payment',
    property: 'Whoever can change something is told, and nobody else',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: NOT_FOUND_THROUGH,
      find: 'RETURN CASE WHEN vr.statements_cover(i, v_after) THEN i.integration END;',
      replace: 'RETURN i.integration; -- UNSAFE',
    }],
    probes: [WHICH_IS_MISSING],
    expect: 'killed',
  },
  {
    id: 'U1376',
    title: 'The worker is not told that the answer of the processor counts',
    property: 'Whoever can change something is told, and nobody else',
    foundation: NEXT_STEP,
    edits: [{
      kind: 'function', fn: QUESTIONS_OF_BOOK,
      find: 'vr.not_found_through(x) AS through',
      replace: 'NULL::text /* UNSAFE */ AS through',
    }],
    probes: [REFUSED_AT_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1377',
    title: 'Nobody is told to revoke the credentials',
    property: 'Whoever can change something is told, and nobody else',
    foundation: EVERY_ITEM,
    edits: [{
      kind: 'function', fn: WAITING_PAYMENTS,
      find: "'UNKNOWN_RESULT', w.revoke, ",
      replace: "'UNKNOWN_RESULT', /* UNSAFE */ false, ",
    }],
    probes: [REFUSED_AT_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1378',
    title: 'Somebody is told to revoke the credentials before the processor was asked',
    property: 'Whoever can change something is told, and nobody else',
    foundation: EVERY_ITEM,
    edits: [{
      kind: 'function', fn: AWAITS_REVOCATION,
      find: 'AND EXISTS (SELECT 1 FROM vr.not_found n WHERE n.instruction_id = i.instruction_id)',
      replace: '/* UNSAFE */',
    }],
    probes: [REFUSED_AT_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1379',
    title: 'A merchant login reads who put a revocation on record',
    property: 'The mapping of logins to persons stays private to staff',
    foundation: 'Corrections: "Person identity is distinct from login … Identity mapping is private"',
    edits: [{ kind: 'grant', table: 'vr.revocation', role: 'vr_rt_api' }],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U1380',
    title: 'A merchant login reads which login recorded the answer of the processor',
    property: 'The mapping of logins to persons stays private to staff',
    foundation: 'Corrections: "Person identity is distinct from login … Identity mapping is private"',
    edits: [{ kind: 'grant', table: 'vr.not_found', role: 'vr_rt_api' }],
    probes: [NO_IDENTITY_READ],
    expect: 'killed',
  },
  {
    id: 'U1381',
    title: 'Every merchant reads of the revoked credentials of another one',
    property: 'Each tenant sees and touches only its own rows',
    edits: [{ kind: 'policy', table: 'vr.revocation', policy: 'tenant_scope', using: 'true' }],
    probes: [ONE_LOGIN],
    expect: 'killed',
  },
  {
    id: 'U1382',
    title: 'Every merchant reads what the processor said of the payments of another one',
    property: 'Each tenant sees and touches only its own rows',
    edits: [{ kind: 'policy', table: 'vr.not_found', policy: 'tenant_scope', using: 'true' }],
    probes: [ONE_LOGIN],
    expect: 'killed',
  },
  {
    id: 'U1383',
    title: 'A key under which a request has left is said to have none',
    property: 'What is not known to have stayed counts as having left',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'source', file: SENDER,
      find: 'keys.filter((x) => !x.arrives).map((x) => x.key)',
      replace: 'keys.map((x) => x.key) /* UNSAFE */',
    }],
    probes: [SAYS_WHAT_IT_CLOSES],
    expect: 'killed',
  },
  {
    id: 'U1384',
    title: 'A payment without a key in the notes is said to have nothing on its way',
    property: 'What is not known to have stayed counts as having left',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'source', file: SENDER,
      find: 'keys.length === 0 || keys.some((x) => x.arrives)',
      replace: '/* UNSAFE */ keys.some((x) => x.arrives)',
    }],
    probes: [SAYS_WHAT_IT_CLOSES],
    expect: 'killed',
  },
  {
    id: 'U1385',
    title: 'A request without an answer counts as one that the processor did not take',
    property: 'What is not known to have stayed counts as having left',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'source', file: SENDER,
      find: "if (arrival === 'NOT_TAKEN') await store.notTaken(",
      replace: "if (/* UNSAFE */ arrival !== 'ACKNOWLEDGED') await store.notTaken(",
    }],
    probes: [LATE_REQUEST],
    expect: 'killed',
  },
  {
    id: 'U1386',
    title: 'That the processor did not take a request is not written down',
    property: 'The money of a payment that nobody took comes back without anybody',
    foundation: ONLY_A_PROOF,
    edits: [{
      kind: 'source', file: SENDER,
      find: "    if (arrival === 'NOT_TAKEN') await store.notTaken(id, last.key);\n",
      replace: '    // UNSAFE: not written down\n',
    }],
    probes: [REFUSED_AT_ONCE],
    expect: 'killed',
  },
  {
    id: 'U1387',
    title: 'A sender goes on with a payment that is closed in the notes',
    property: 'What is closed is never handed out again',
    foundation: SEAL_OLD_AUTHORITY,
    edits: [{
      kind: 'source', file: SENDER,
      find: '    if (last?.closed) return {',
      replace: '    if (/* UNSAFE */ false && last?.closed) return {',
    }],
    probes: [CLOSED_FOR_GOOD],
    expect: 'killed',
  },
  {
    id: 'U1388',
    title: 'A payment that was closed before the restore is not in doubt on the books of before',
    property: 'What the notes have closed can be closed in the books again',
    foundation: SENT_PERHAPS,
    edits: [{
      kind: 'source', file: SENDER,
      find: '(last?.left || last?.closed)',
      replace: '/* UNSAFE */ last?.left',
    }],
    probes: [CLOSED_FOR_GOOD],
    expect: 'killed',
  },
  {
    id: 'U1389',
    title: 'The worker says that it asked after it had the answer',
    property: 'Only the word of the processor that it does not know the payment counts, from after nothing of it could arrive any more',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'source', file: WORKER,
      find: 'adapter.integration, as_of, answer.raw_hash',
      replace: 'adapter.integration, /* UNSAFE */ new Date().toISOString(), answer.raw_hash',
    }],
    probes: [TELLS_THE_KERNEL],
    expect: 'killed',
  },
  {
    id: 'U1390',
    title: 'The worker tells the kernel what another adapter does not find',
    property: 'Only the word of the processor that it does not know the payment counts, from after nothing of it could arrive any more',
    foundation: ITS_TUPLE,
    edits: [{
      kind: 'source', file: WORKER,
      find: 'q.not_found_through !== null && q.not_found_through === adapter.integration',
      replace: 'q.not_found_through !== null /* UNSAFE */',
    }],
    probes: [TELLS_THE_KERNEL],
    expect: 'killed',
  },
  {
    id: 'U1391',
    title: 'Any answer 404 says that the processor does not know the payment',
    property: 'Only the word of the processor that it does not know the payment counts, from after nothing of it could arrive any more',
    foundation: HARD_DENIAL,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: "if (said?.[name] === id && status === 404 && said.status === 'NOT_FOUND')",
      replace: 'if (/* UNSAFE */ status === 404)',
    }],
    probes: [ONLY_ENDS],
    expect: 'killed',
  },
  {
    id: 'U1392',
    title: 'Any word of the processor but a yes says that it did not take the request',
    property: 'What is not known to have stayed counts as having left',
    foundation: NO_LATE_REQUEST,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: "return said.status === 'REJECTED' ? 'NOT_TAKEN' : 'UNKNOWN';",
      replace: "return /* UNSAFE */ 'NOT_TAKEN';",
    }],
    probes: [ACKNOWLEDGES],
    expect: 'killed',
  },
  {
    id: 'U1393',
    title: 'A refusal that comes with an error counts as the word of the processor',
    property: 'What is not known to have stayed counts as having left',
    foundation: GENERIC_REJECTION,
    edits: [{
      kind: 'source', file: ADAPTER,
      find: 'const said = a.status === 200 || a.status === 202 ? parse(a.body) : null;',
      replace: "const said = a.status === 200 || a.status === 202 || /* UNSAFE */ a.body.includes('REJECTED') ? parse(a.body) : null;",
    }],
    probes: [ACKNOWLEDGES],
    expect: 'killed',
  },
  {
    id: 'U1394',
    title: 'The lines of one second are read as the file lists them',
    property: 'What came back in the second in which it left is no gap, whatever the order of the two lines',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: 'const way = inOrder(moment, current, next[i]);',
      replace: 'const way = moment; // UNSAFE: the file has the order of the account',
    }],
    probes: [ANY_ORDER, SMALL_ACCOUNTS, SIX_HOURS],
    expect: 'killed',
  },
  {
    id: 'U1395',
    title: 'The way through a second ends where no line leads on',
    property: 'Among lines that go round, the one that is taken first decides nothing',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: '      const back = open.pop();\n      if (!back) return done.reverse();\n',
      replace: '      return open; // UNSAFE: the rest is not on the way\n      const back = open.pop()!;\n',
    }],
    probes: [SMALL_ACCOUNTS],
    expect: 'killed',
  },
  {
    id: 'U1396',
    title: 'A second that goes round begins with its first line',
    property: 'If nobody has read the balance before a second that goes round, the next one says where it began',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: 'all.filter(([at]) => next?.has(at)), all]',
      replace: '/* UNSAFE */ all]',
    }],
    probes: [ANY_ORDER, SMALL_ACCOUNTS],
    expect: 'killed',
  },
  {
    id: 'U1397',
    title: 'A second ends wherever its lines lead',
    property: 'If a line is missing, the second still ends where the next one begins, so there is one gap and not two',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: '  const end = ends.find((at) => next?.has(at)) ?? ends.at(-1)!;',
      replace: '  const end = ends[0]!; // UNSAFE: the first will do',
    }],
    probes: [SMALL_ACCOUNTS],
    expect: 'killed',
  },
  {
    id: 'U1398',
    title: 'What a second ends with is read before a gap in it',
    property: 'What goes round at the balance where the next second begins stands at the end, so there are not more gaps than missing lines',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: '[rounds(next ?? []), rounds(steps.map((s) => s.from))]',
      replace: '[rounds([]), rounds([...next ?? [], ...steps.map((s) => s.from)])] /* UNSAFE */',
    }],
    probes: [SMALL_ACCOUNTS],
    expect: 'killed',
  },
  {
    id: 'U1399',
    title: 'A line without a sign goes whichever way leads on',
    property: 'A line goes the way that its sign or its type says. One that is turned round to fit the balances hides a missing one of twice its amount',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: '        if (current !== undefined && from !== current) missing(from, line.line);\n',
      replace: '        // UNSAFE: the balances say which way it went\n        if (from !== current && current === line.balance! + BigInt(line.sign) * line.amount) { place({ ...line, sign: -line.sign as 1 | -1 }); continue; }\n        if (current !== undefined && from !== current) missing(from, line.line);\n',
    }],
    probes: [ITS_OWN_WAY, WHICHEVER_LINE],
    expect: 'killed',
  },
  {
    id: 'U1400',
    title: 'A line of which nothing says where it went has come into the account',
    property: 'If neither a sign nor the type says which way a line went, the file is refused',
    foundation: SUSPENSE,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: 'const sign = signed ? (amount < 0n ? -1 : 1) : way;',
      replace: 'const sign = signed ? (amount < 0n ? -1 : 1) : way || 1; // UNSAFE: what is not taken is given',
    }],
    probes: [REFUSED_FILES],
    expect: 'killed',
  },
  {
    id: 'U1401',
    title: 'A deposit that the provider takes back is read as one that it adds',
    property: 'Each type of the provider goes the way that its documentation says',
    foundation: WHOLE_STATEMENT,
    edits: [{
      kind: 'source', file: MONTH.files,
      find: "'Adjustment - Collections not credited': 'other_out'",
      replace: "'Adjustment - Collections not credited': 'other_in' /* UNSAFE: a collection comes in */",
    }],
    probes: [ITS_OWN_WAY, EVERY_DISAGREEMENT],
    expect: 'killed',
  },
  {
    id: 'U1402',
    title: 'A file speaks from its first line on',
    property: 'If nobody has read the first balance, a line may be missing unseen until the lines lead from one balance to another',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: "if (earliest < since) return 'early';",
      replace: "if (earliest < from) return 'early'; // UNSAFE: the first line says where the account began",
    }],
    probes: [KNOWN_FOR_SURE],
    expect: 'killed',
  },
  {
    id: 'U1403',
    title: 'A file speaks to its last line',
    property: 'If nobody has read the last balance, a line may be missing unseen after the lines last led from one balance to another',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: "hoursToShow * HOUR > until ? 'late' : undefined;",
      replace: "hoursToShow * HOUR > to ? 'late' : undefined; // UNSAFE: the last line says where the account ended",
    }],
    probes: [KNOWN_FOR_SURE],
    expect: 'killed',
  },
  {
    id: 'U1404',
    title: 'Behind the next line a gap is over',
    property: 'After a gap the balance is known again only where lines lead without a gap from one balance to another',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.statement,
      find: 'if (way[0]!.from === current || way.some(({ from }, k) => k > 0 && from !== way[k - 1]!.to)) continue;',
      replace: '// UNSAFE: every line has a balance',
    }],
    probes: [KNOWN_FOR_SURE],
    expect: 'killed',
  },
  {
    id: 'U1405',
    title: 'The page says for sure that lines are missing',
    property: 'Where a line without a sign could explain the gap by itself, the page says so',
    foundation: UNKNOWN_IS_NO_SUCCESS,
    edits: [{
      kind: 'source', file: MONTH.page,
      find: 'return l && gap.missing === -2n * BigInt(l.sign) * l.amount ?',
      replace: 'return false /* UNSAFE: the type is right */ && l && gap.missing === -2n * BigInt(l.sign) * l.amount ?',
    }],
    probes: [EITHER],
    expect: 'killed',
  },
];

const LISTED: UnsafeVariant[] = [...LISTED_TO_0070, ...LISTED_SINCE_0071];

// Since 0031 four more approvals are fenced by the authority epoch, as the one of a settlement batch is (U146 to U148).
// For each of them: the approval ignores the epoch, or reads it without holding it, or its digest leaves it out.
const FENCED: ReadonlyArray<readonly [first: number, what: string, approve: string, digest: string]> = [
  [149, 'a prefund correction', 'vr_api.approve_prefund_correction(uuid,text)', 'vr.correction_digest(vr.approval_proposal)'],
  [152, 'a settlement destination', APPROVE_DESTINATION, 'vr.destination_approval_digest(vr.approval_proposal)'],
  [155, 'a change of payout limits', APPROVE_LIMITS, 'vr.limits_approval_digest(vr.approval_proposal)'],
  [158, 'an invoice reversal', 'vr_api.approve_invoice_reversal(uuid,text)', 'vr.reversal_digest(vr.approval_proposal)'],
  // The credit note came with 0037.
  [263, 'a credit note', APPROVE_CREDIT_NOTE, 'vr.credit_note_digest(vr.approval_proposal)'],
  // The payment reversal came with 0038.
  [290, 'a payment reversal', APPROVE_REVERSAL, REVERSAL_DIGEST],
  // The correction of a collection came with 0040.
  [318, 'the correction of a collection', APPROVE_COLLECTION, COLLECTION_DIGEST],
  // The correction of a fee came with 0041.
  [344, 'the correction of a fee', APPROVE_FEE, FEE_DIGEST],
  // The correction of a debit came with 0042.
  [368, 'the correction of a debit', APPROVE_DEBIT, DEBIT_DIGEST],
  // The match of a payment and a request came with 0075.
  [1215, 'the match of a payment and a request', APPROVE_MATCH, 'vr.collection_match_digest(vr.approval_proposal)'],
];

function fenced(first: number, what: string, approve: string, digest: string): UnsafeVariant[] {
  return [
    {
      id: `U${first}`,
      title: `${what[0]!.toUpperCase()}${what.slice(1)} proposed under an older authority epoch is approved`,
      property: 'A proposal rejected or withdrawn on the lost primary is undecided again in the backup, and still no one '
              + 'approves it: it acts only under the epoch it was made under',
      foundation: RECHECKED,
      edits: [{
        kind: 'function', fn: approve,
        find: '  PERFORM vr.require_proposal_epoch(p, v_epoch);',
        replace: '  -- UNSAFE: a proposal of an older epoch is approved',
      }],
      // A raise of payout limits needs an open tenant, which a restored one is not, so a plain advance probes it.
      probes: [approve === APPROVE_LIMITS ? PROPOSAL_EPOCH : STOPS_LOST],
      expect: 'killed',
    },
    {
      id: `U${first + 1}`,
      title: `The approval of ${what} reads the authority epoch without holding it`,
      property: 'An approval and an advance of the epoch at the same time wait for each other: nothing is approved under '
              + 'an epoch that is over',
      foundation: RECHECKED,
      edits: [{
        kind: 'function', fn: approve,
        find: '  v_epoch := vr.lock_epoch();',
        replace: '  SELECT current_epoch INTO STRICT v_epoch FROM vr.authority_epoch; -- UNSAFE: the epoch is not held',
      }],
      probes: [PROPOSAL_EPOCH_RACE],
      expect: 'killed',
    },
    {
      id: `U${first + 2}`,
      title: `The digest of ${what} leaves out its epoch`,
      property: 'The checker approves a proposal with the epoch it was made under: an older one given the current epoch no '
              + 'longer digests',
      foundation: STALE_APPROVAL,
      edits: [{
        kind: 'function', fn: digest,
        find: "    'authorization_epoch', p.authorization_epoch::text,",
        replace: '    -- UNSAFE: the digest leaves out the epoch',
      }],
      probes: [PROPOSAL_EPOCH],
      expect: 'killed',
    },
  ];
}

// Since 0027 each variant above that lets a command record a decision by the proposal's maker is held by the table
// of decisions. The same variant with the table's rule gone as well must be killed: its probes do reach a decision
// by the maker, and notice when nothing refuses it.
const LAYERED: ReadonlyArray<readonly [id: string, of: string]> = [
  ['U121', 'U09'], ['U122', 'U22'], ['U123', 'U25'], ['U124', 'U31'], ['U125', 'U35'], ['U126', 'U105'],
  ['U127', 'U113'], ['U128', 'U116'], ['U212', 'U211'], ['U241', 'U240'],
  ['U267', 'U266'], ['U277', 'U276'], ['U302', 'U301'],
  ['U324', 'U323'], ['U348', 'U347'], ['U1219', 'U1218'],
];

function layered(id: string, of: string): UnsafeVariant {
  const v = LISTED.find((x) => x.id === of);
  if (!v || v.expect !== 'held' || v.heldBy !== TABLE_RULE_HOLDS) throw new Error(`${id}: ${of} is not held by the table`);
  return {
    id, title: `${v.title}, and the table records it`, property: v.property, foundation: v.foundation,
    edits: [...v.edits, TABLE_RULE], probes: v.probes, expect: 'killed',
  };
}

// In the order of their numbers: the layered and the fenced variants come between those listed.
const number = (v: UnsafeVariant) => Number(v.id.slice(1));
export const VARIANTS: UnsafeVariant[] = [
  ...LISTED, ...LAYERED.map(([id, of]) => layered(id, of)), ...FENCED.flatMap((v) => fenced(...v)),
].sort((a, b) => number(a) - number(b));
