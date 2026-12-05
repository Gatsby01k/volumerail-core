# Traceability — P0 specification → implementation → tests

## Sources

This document traces two parts of *VolumeRail Master Foundation v1.2.0*:

- the "P0 — first engineering phase" table (lines 983–1004);
- "Durable financial contracts and controlled evolution" §1–§6 (ADR11–ADR16).

**Not traceable by number:**

- INV01–INV30: their texts (`data/registers.json`) were not available.
- F-scenarios: their texts (`data/failure-matrix.json`) were not available.

## Status legend

| Status | Meaning |
|---|---|
| **PASS** | Implemented, and the cited tests passed on 2026-12-05 (see [EVIDENCE.md](EVIDENCE.md)) |
| **IMPLEMENTED** | Implemented and exercised by the test fixtures, without a dedicated assertion |
| **PARTIAL** | Part of the requirement is implemented; the rest is named |
| **GAP** | Not done |
| **INSPECTION** | Holds by reading the code; there is no test |

Tests are cited as `file › test name`. All 63 PostgreSQL tests and the 4 unit tests passed on 2026-12-05 (PostgreSQL 18.7).

## P0 table

### Scope

| Requirement | Implementation | Tests | Status |
|---|---|---|---|
| Financial kernel; atomic reservation and recognition | `vr.post_journal` (0002). The `accept_*` commands write order, reservation, instruction and J05 in one transaction. The `recognize_*` commands are in 0003. | `ledger`, `payout`, `concurrency` | PASS |
| Immutable instruction and state contracts | `vr.execution_instruction` is guarded. Lifecycles follow `vr.state_transition`, with the same machines in `contracts/state-machines.json`. | `contracts › transitions outside the machines are refused on real rows` | PASS |
| Against real local PostgreSQL | `scripts/db.ts` and `scripts/verify.ts` start a disposable PostgreSQL 18 on 127.0.0.1 with data in memory: local binaries on a RAM disk, or a Docker container in tmpfs | all 63 PostgreSQL tests | **PASS** on 18.7 with local binaries; the Docker engine has not been run |
| Separate abstract model | TypeScript model in `tests/postgres/model.test.ts`, independent of the SQL | `model › … match the abstract model step by step` | PASS |

### Dependencies

| Requirement | Status |
|---|---|
| ADR02/03/06/07 coherent | Taken from the foundation as given and not re-reviewed. This repo implements ADR02's CORPORATE/SERVICING book classes and ADR06's PostgreSQL 18 + Node 24. |
| Qualified reviewer before acceptance | **GAP** |
| No bank or provider access assumed | INSPECTION: no adapter and no network client |

### Contracts

| Requirement | Implementation | Tests | Status |
|---|---|---|---|
| State JSON | `contracts/state-machines.json` (10 machines) | `contracts › state transitions equal contracts/state-machines.json` | PASS |
| Integration JSON | — (no provider adapter in P0) | — | GAP |
| Amount semantics | `numeric(38,0)` minor units, `vr.parse_amount`, `modules/finance/money.ts` | `money` ×3 (unit); `ledger › amounts are canonical strings of integer minor units` | PASS |
| Idempotency semantics | `vr.idempotency`. The same key with the same request replays; the same key with another request gives VR409. `merchant_ref` is unique per tenant. | `payout › idempotency: …`; `concurrency › 20 concurrent requests with one idempotency key create one order` | PASS |
| J01–J17 fixtures | `contracts/journals.json`; reference data in 0001 | `ledger › every journal kind J01-J17, R05 and X01 posts exactly its contract lines`; `contracts › journal kinds and their lines equal contracts/journals.json` | PASS |
| Error codes | `contracts/errors.json` | `contracts › every kernel error code is documented in contracts/errors.json` | PASS |
| INV01–INV30 | — | — | **GAP**: texts unavailable |

### Invariants

| Requirement | Status |
|---|---|
| INV01–INV13, INV16–INV23, INV25–INV27, INV30 | **GAP**: cannot be traced by number. The properties the kernel enforces are listed under Database, APIs and Tests. |
| Unsupported profiles disabled | IMPLEMENTED: `generation` is fixed by `CHECK (generation = 1)`. A book has one asset. There is no FX, no custody book class and no adapter. |

### Database

| Requirement | Implementation | Tests | Status |
|---|---|---|---|
| Tenants, books, accounts | `vr.tenant`, `vr.book`, `vr.account` (0001). Accounts have a UUID and carry `chart_code`, `account_role`, `subject_party_id` and `visibility`. | `contracts › chart of accounts equals …` | PASS |
| Journals, entries, balance projections | `vr.journal`, `vr.entry`, `vr.account_balance` (0002); a deferred balance check at COMMIT | `ledger › an unbalanced journal cannot commit`; integrity check after each test | PASS |
| Refund aggregate | `vr.collection.refund_allocated`, bounded by `CHECK (refund_allocated <= amount)`; `contradiction_flag` | `refunds` ×4 | PASS |
| Reservation generations | `reservation.generation` and `execution_instruction.generation` with `UNIQUE (order_id, generation)` | `concurrency › 10 concurrent dispatch commitments … post J06 once` | PARTIAL: one generation only |
| Immutable instructions | Guarded `vr.execution_instruction`; the payload digest is persisted | `payout › reserve -> dispatch -> send …` | PASS |
| Authority and epochs | `vr.authority_epoch` (0001). Commands take it FOR SHARE; `prov_advance_epoch` (0006) advances it. | `payout › the authority epoch fences instructions …` | PASS |
| Recognition, inbox, outbox | Recognition keys and `vr.outbox` (0002); `vr.observation` inbox and `vr.external_movement` (0003) | `concurrency › callback and status poller …`; `concurrency › a redelivered message id …`; `durability › outbox rows commit or roll back …` | PASS |
| Approvals | `vr.approval_proposal`, `vr.approval_consumption` (0005) | `corporate` ×3 | PASS |
| Obligations and evidence ids | `vr.obligation` (creditor and debtor parties), `vr.bank_receipt`, discharges (0004) | `settlement` ×4 | PASS |
| Composite foreign keys | 31 `(tenant_id, …)` references in 0001–0005 | `roles › forced row-level security …` | PASS |
| Protected functions | 36 `vr_api` commands, SECURITY DEFINER with `search_path = pg_catalog, pg_temp`. The 0007 catalog checks fail the migration otherwise. | `migrations › catalog security invariants hold` | PASS |
| No direct runtime financial DML | Runtime groups get SELECT only; checked in 0007 | `roles › runtime logins cannot write any table directly` | PASS |

### APIs

| Requirement | Implementation | Status |
|---|---|---|
| accept / reserve | `accept_payout`, `accept_refund` (J05) | PASS |
| commit-dispatch | `commit_dispatch` (J06), `authorize_send`, `record_dispatch_outcome` (no financial effect) | PASS |
| observe | `record_observation` | PASS |
| recognize | `recognize_prefund`, `recognize_collection`, `recognize_collection_fee`, `recognize_execution` (J07), `recognize_fee` (J08/J09) | PASS |
| release-after-proof | `recognize_no_execution` (J10) and `release_collection`. Before dispatch, `cancel_order` (R05) and `expire_hold` apply. | PASS |
| discharge | `register_bank_receipt`, `allocate_receipt` (J14). `commit_settlement` (J13) opens the obligation. | PASS |
| correct | `propose_invoice_reversal`, `approve_invoice_reversal` (J16), for unpaid fee invoices in the corporate book only | PARTIAL: no servicing corrections |
| Authenticated scope | `vr.require_caller` maps `session_user` → `vr.login_binding` (tenant, purpose, person). There is no GUC or header input. | PASS (`roles` ×7) |
| Immutable digest | The instruction payload digest is persisted and returned by `authorize_send`. The approval digest `vr.reversal_digest` is checked by the checker. | PASS |
| No generic balance setter | None exists. Runtime groups have no table DML. | INSPECTION + PASS (`migrations › catalog security invariants hold`) |

### Tests (as required by the table)

| Required test | Test(s) |
|---|---|
| PostgreSQL balance and immutability | `ledger › every journal kind …`; `ledger › history is append-only and lifecycle rows are guarded, even against a superuser`; `model` |
| COMMIT failures | `ledger › an unbalanced journal cannot commit`; `durability › COMMIT lost after the server committed …`; `durability › COMMIT lost before reaching the server …`; `durability › a backend terminated mid-command commits nothing …` |
| RLS and pool reuse | `roles › forced row-level security …`; `roles › pooled connections keep their login identity …` |
| Same-key conflict | `payout › idempotency: …`; `concurrency › a redelivered message id with different content is refused …`; `settlement › allocations replay by key and refuse altered facts …`; `ledger › posting enforces kind policy, book class, floors and recognition keys` |
| Concurrent reservations and dispatch | `concurrency › 40 concurrent reservations against one balance …`; `concurrency › 10 concurrent dispatch commitments …`; `concurrency › dispatch commitment racing cancellation …`; `concurrency › mixed concurrent load …` |
| Poller/callback races | `concurrency › callback and status poller reporting the same movement concurrently recognise it once` |
| Original-refund lock | `refunds › 12 concurrent refunds of one original never exceed it`; `refunds › a refund needs the original payment released …` |
| Partial settlement | `settlement › a committed settlement stays open until bank evidence; partial discharge keeps the residual`; `settlement › one bank receipt is one allocation budget across obligations, under concurrency` |
| Serialization retry | `durability › a serialization failure is retried with the same identity and applies once` |
| Outbox rollback | `durability › outbox rows commit or roll back together with the fact they report` |
| Migrations | `migrations` ×5 |
| Property-based sequences against an abstract model | `model › 12 seeded sequences of 40 commands …` |

All of these passed on 2026-12-05.

### Failures

| Requirement | Status |
|---|---|
| F001–F007, F010–F011, F019–F020, F023–F025, F032–F042, F047–F054, F058, F066–F070 | **GAP**: the failure matrix is not available, so no test is mapped to an F number. Failure behaviour is covered by the `exceptions`, `durability`, `concurrency` and `refunds` tests, but that coverage is not checked against the matrix. |

### Security

| Requirement | Implementation | Tests | Status |
|---|---|---|---|
| Non-owner, no-BYPASSRLS runtime | `vr.bind_login_checked` refuses privileged or multi-purpose logins and object owners. Checked in 0007. | `roles › runtime logins are ordinary …`; `roles › provisioning binds only ordinary logins with one purpose`; `migrations › the migrator cannot act as the owner …` | PASS |
| No provider secrets | None in the repo; `.env*` is ignored; database passwords are generated per run | — | INSPECTION |
| Distinct maker/checker persons, not two logins of one person | `approve_invoice_reversal` compares `person_id` (VR428) | `corporate › a reversal needs a second person, the exact digest, and consumes the approval once` | PASS |
| Redacted logs and evidence | — | — | **GAP** |

### Acceptance

| Criterion | Status |
|---|---|
| All real DB, concurrency and role tests pass | **PASS**: 63/63 in five consecutive runs after the fixes |
| Journal and ownership fixtures independently reviewed | **GAP** |
| No unresolved critical kernel defect | None known. The first run found six kernel defects and one test defect; all are fixed and covered by passing tests (EVIDENCE.md › Defects found and fixed). Unknown defects may remain: the tests share the kernel's author, and nothing has been independently reviewed. |
| Retained failing unsafe-model counterexample | **GAP** |
| Negative permission tests deny correctly | **PASS** (`roles` ×7, `corporate`, `migrations`) |

### Definition of Done

| Item | Status |
|---|---|
| Versioned contracts and migrations | PASS. `contracts/` is version `p0-2026-12-03`. Migrations 0001–0007 are forward-only with pinned checksums. |
| Reproducible test environment | PASS with local binaries: `VR_PG_BIN=… npm run verify` builds everything from scratch and removes it, and the npm package integrity is recorded in EVIDENCE.md. PARTIAL overall: the Docker image is pinned by tag, not digest, and has not been run. |
| Evidence report | PASS: [EVIDENCE.md](EVIDENCE.md) records the run, the defects and the checksums. The JUnit files in `.tmp/evidence/` are not committed. |
| Closed implementation findings | PASS: all seven findings of the first run are closed (D1–D7 in EVIDENCE.md) |
| Traceability | PARTIAL: this document, without INV or F numbers |
| Runtime incapable of live execution | INSPECTION: no adapter, no network client, no secret |

### Recovery

| Item | Status |
|---|---|
| Rebuild disposable local DB | PASS: `verify.ts` creates and always removes the server. Observed with local binaries: the server stops and its RAM disk is detached. The Docker path removes the container. |
| Retain failing traces | PASS (observed in the first run): JUnit output goes to `.tmp/evidence/`. A model failure prints its seed and steps; `VR_MODEL_SEED` replays it. |
| No production history-delete rollback | PASS: migrations are forward-only, and drift stops the run (`migrations › an edited or missing applied migration stops the run before any change`) |

## ADR11–ADR16 ("Durable financial contracts and controlled evolution")

| Section | Implementation | Tests | Status |
|---|---|---|---|
| §1 Security tenant | `vr.tenant` (MERCHANT/PLATFORM), `vr.login_binding` | `roles` | PASS |
| §1 Merchant party | `vr.party` with kind MERCHANT; `tenant.merchant_party_id` | — | IMPLEMENTED |
| §1 Recording legal entity | `vr.legal_entity`; `book.recording_entity_id` | — | IMPLEMENTED |
| §1 Fund holder | `funding_perimeter.fund_holder_party_id`, which must be a PROCESSOR | — | IMPLEMENTED |
| §1 Creditor/debtor | `obligation.creditor_party_id`, `obligation.debtor_party_id` | `settlement` | PASS |
| §1 Funding pool / external perimeter | `vr.funding_perimeter`: one per merchant tenant, one servicing book per perimeter | — | PARTIAL: no shared pool |
| §1 Target account identity | `account_id` UUID with separate `account_role`, `chart_code`, `subject_party_id` and `visibility`; recording entity and asset on the book | `contracts › chart of accounts …` | PARTIAL: `visibility` is not enforced per account |
| §2 Count cash once; entitlement and shared backing checked together | Single-book floors only | — | **GAP**: no multi-merchant pooled budget |
| §3 Order, attempt and movement identities | `payment_order` (`merchant_ref` unique per tenant); `execution_instruction` (generation 1, `provider_execution_id`, payload digest); `external_movement` recognised once | `payout › idempotency …`; `concurrency › callback and status poller …` | PARTIAL: one attempt per order |
| §4 Refund eligibility and budget | `accept_refund` requires a released original collection and derives the recipient from the payer evidence. The aggregate is bounded by a CHECK. A contradiction flags the original. | `refunds` ×4 | PASS |
| §4 One bank receipt, one total allocation budget | `vr.bank_receipt` with `CHECK (allocated_total <= amount)`; `allocate_receipt` | `settlement › one bank receipt …`; `settlement › allocations replay …` | PASS |
| §4 Privileged corrections | Invoice-reversal proposal and approval by a different person, with expiry and single use | `corporate` ×3 | PARTIAL: unpaid fee invoices only |
| §4 Revocation and merchant-visible exceptions | `pause_tenant`. `accept_*`, `commit_dispatch` and `authorize_send` check execution state under the tenant lock; evidence is still recorded while paused. Exceptions set `has_financial_exception`, post X01 and freeze. | `payout › pause blocks …`; `exceptions` ×6 | PARTIAL: no API view surfaces the exception |
| §5 Move to direct execution | — | — | Out of P0 scope |
| §6 Native acceptance, incl. COMMIT-loss injection | `tests/postgres/` with `CommitLossProxy` | `durability` ×6 and the rest | PASS |

The foundation lists gaps that remained open after its own reference increment (line 1002):

| Open gap | Status |
|---|---|
| Native multi-session locking, authentication and pool tests | PASS |
| Process and COMMIT-loss faults | PASS |
| Target party/account registry | PARTIAL |
| Missing-order recovery | **GAP** |
| Independent review | **GAP** |
