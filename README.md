# volumerail-core

The P0 offline financial kernel for VolumeRail. It follows *VolumeRail Master Foundation v1.2.0*, section "P0 — first engineering phase: offline kernel and authority proof".

It contains PostgreSQL 18 migrations, protected commands, a thin TypeScript client and native acceptance tests.

> **Status: executed.** On 2026-12-11 the full verification passed on PostgreSQL 18.7: typecheck, 20 unit tests, migrations 0001–0034, all 174 PostgreSQL acceptance tests and 208 deliberately unsafe kernel variants (179 killed by the tests, 29 held by a second control, each as expected). It ran with local binaries on macOS. The previous increment (0001–0033, 170 tests, 194 variants) also passed with the Docker container in CI on Linux, and CI runs every pull request. Its logs and evidence are redacted and scanned: no finding. The findings of every run are fixed, and the record is in [docs/EVIDENCE.md](docs/EVIDENCE.md).
>
> P0 acceptance per the foundation is still **not passed**: it also requires an independent review of the journal and ownership fixtures and traceability to INV01–INV30. The kernel cannot move real money: there is no provider adapter, no network client, no secret and no live endpoint.

## Layout

| Path | What |
|---|---|
| `db/migrations/0001_foundation.sql` | Schemas, reference data, identities (tenant / party / recording entity / fund holder / person), funding perimeters, books, UUID accounts and balance projections. Also the append-only and state-machine guard triggers. |
| `db/migrations/0002_ledger.sql` | Journals and entries, the single posting function, the transactional outbox and the external-debit exception path (X01). |
| `db/migrations/0003_payments.sql` | Beneficiaries, idempotency, the observation inbox, external movements, collections, orders, reservations, immutable instructions, send authorizations, and commands T1–T4. |
| `db/migrations/0004_settlement.sql` | Obligations, bank receipts as one allocation budget, discharges (J13/J14) and freezes (J15). |
| `db/migrations/0005_corporate.sql` | Corporate book (J11/J12/J16/J17) and maker/checker approval of an invoice reversal by two people. |
| `db/migrations/0006_controls.sql` | Tenant pause, authority epoch, checked login binding and provisioning. |
| `db/migrations/0007_security.sql` | Forced RLS and least-privilege grants. Catalog checks fail the migration if the security model is violated. |
| `db/migrations/0008_recovery.sql` | Restore from backup: recovery epoch, dispatch-receipt reconstruction under original identities, a fence on restored holds, and a counted receipt inventory before resume. |
| `db/migrations/0009_registry.sql` | Party/account registry (ADR11): MERCHANT and FUND_HOLDER roles per party and asset as append-only versions with contract, jurisdiction and validity. Execution needs both roles in force, instructions record the versions, and a merchant API login sees only its own accounts. |
| `db/migrations/0010_corrections.sql` | Servicing corrections: a prefund contradicted by the processor's statement is corrected by two people, as a linked reversal (R01) plus a corrected journal at the original event time. The approval envelope of 0005 is shared. |
| `db/migrations/0011_settlement_destinations.sql` | Settlement destinations: each servicing book's bank destinations as append-only versions, approved by two people under the shared approval envelope and revocable at once by one operations person. A settlement names the version in force and its obligation records it. |
| `db/migrations/0012_staff_identity_visibility.sql` | Staff identities stay private: merchant-facing logins read their tenant's rows without the logins and persons recorded in them (who proposed or approved, who recorded a destination version, a journal, an observation, a send authorization, a recovery receipt or a beneficiary version). Staff and service logins keep whole rows; 0020 narrows the service logins too. |
| `db/migrations/0013_two_person_resume.sql` | Two-person resume and unfreeze: an operations person proposes to resume a paused tenant or to unfreeze a frozen perimeter, and a different person in finance approves the exact proposal while its control version and exposure still hold and no recovery is open. A deficit, or a gap that a recovery found, keeps a perimeter frozen. Each lift is recorded, and the provisioning resume fixture is gone. |
| `db/migrations/0014_count_cash_once.sql` | Count cash once: a funding perimeter says what its processor account reference identifies, and only the merchant's direct enforceable claim at the processor is accepted; shared-pool and custody backing stay disabled. One external account is one perimeter per fund holder and asset, however its reference is written. |
| `db/migrations/0015_destination_cooling.sql` | Destination cooling: a settlement destination that replaces another takes effect only after the book's cooling period, counted from its approval, and nothing settles while it cools. The approval announces the change with the time it takes effect, and the merchant reads each version's cooling period. |
| `db/migrations/0016_payout_review.sql` | Payout review: a payout of a high value, or to a beneficiary no checker has approved, is dispatched only after a person of the merchant other than its maker approves its exact instruction digest. The book's thresholds are set when it is created (later changed only under 0018); unless provisioning names them, every payout is reviewed. |
| `db/migrations/0017_payout_velocity.sql` | Payout velocity caps: payouts that need no checker take at most the book's amount and number of payouts in any window of the book's length, and past a cap a payout waits for a checker. The caps are set when the book is created (later changed only under 0018); unless provisioning names them, every payout is reviewed. `payout_headroom` shows the limit and the headroom. |
| `db/migrations/0018_payout_limit_changes.sql` | Payout limit changes: a book's review thresholds and velocity caps rise only when an operations person proposes the exact new limits and a different person in finance approves them, while the book's limits are still the ones proposed against and the tenant and perimeter allow new work. One operations person lowers them at once. Every change is recorded, and the book refuses any change of its limits that is not its next recorded change. |
| `db/migrations/0019_notification_delivery.sql` | Notification delivery: a catalogue of the event types the kernel records, which the outbox enforces; a tenant's channels, each with a public https endpoint, one or two signing key IDs and the event types it subscribes to, created by provisioning and disabled at once by operations; one delivery per subscribed channel in the transaction of each event; and leased, signed, at-least-once delivery by the reconciliation worker, with a backoff and a recorded outcome for each attempt. |
| `db/migrations/0020_service_identity_visibility.sql` | Service identities stay private too: gateway, evidence and reconciliation logins read their tenant's rows without the logins and persons recorded in them, as merchant-facing logins have since 0012 (who proposed or approved, who recorded a row, who disabled a notification channel, which worker attempted a delivery). Only operations and finance, whose people propose and approve, read whole rows. |
| `db/migrations/0021_beneficiary_caps.sql` | Payout caps per beneficiary: payouts that need no checker send one beneficiary at most the book's amount and number of payouts per beneficiary within the window of the book's velocity caps, and past either cap a payout to it waits for a checker. A beneficiary is its method and destination digest, whichever version names them. The caps are payout limits (0018); unless provisioning or a change names them, every payout is reviewed. `payout_headroom` shows them and, for a beneficiary, its headroom. |
| `db/migrations/0022_api_key_scopes.sql` | API key scopes: a merchant API login holds the read, collection and payout scopes provisioning named when it bound the login, and payout only if named. Each merchant command needs its scope, a login without read reads none of its tenant's rows, and scopes are only narrowed, at once and on the record. |
| `db/migrations/0023_payout_checker_scope.sql` | The checker scope: approving a payout under review needs it in place of the payout scope, which keeps making payouts. Only a person's login holds it; a person may hold both and still never approves their own payout. |
| `db/migrations/0024_settlement_batches.sql` | Settlement batches: a finance maker proposes a batch of lines to the destination in force, a different person approves its digest, and operations commits exactly the approved batch, once. The batch is received only when every line is, and it is recomputed from its lines at the end of every transaction. |
| `db/migrations/0025_checker_rejection.sql` | Checker rejection: a checker who will not approve rejects with a reason. A rejected payout under review is released at once and never dispatched; a rejected settlement batch proposal is consumed, and no batch results. Each is decided once, by a person other than its maker, on its exact digest. |
| `db/migrations/0026_proposal_rejection.sql` | Rejecting any proposal: a finance checker rejects, with a reason, a correction, a settlement destination, a resume, an unfreeze or a raise of payout limits. The rejection consumes the proposal, and what it proposed never takes effect. |
| `db/migrations/0027_decision_independence.sql` | Two people in the table of decisions: `vr.approval_consumption` itself refuses an approval or a rejection whose checker is the proposal's maker, whichever command or writer records it. |
| `db/migrations/0028_proposal_withdrawal.sql` | A maker withdraws their own proposal, with a reason, while no one has decided it: the proposal is consumed as `WITHDRAWN` and what it proposed never takes effect. Only the maker withdraws, by a foreign key in the table of decisions. A rejection of a resume no longer deadlocks with its approval. |
| `db/migrations/0029_batch_cancellation.sql` | Cancelling an approved settlement batch before its commit: one person in finance takes it back, with a reason. The batch is `CANCELLED` for good, nothing moved and nothing commits from it. A committed batch is not cancelled. |
| `db/migrations/0030_batch_epoch.sql` | The authority epoch of a settlement batch: the proposal records the epoch in force, its digest covers it, and a batch of an older epoch is neither approved nor committed. So a batch restored from a backup settles nothing after the recovery, and what is still owed is proposed anew. |
| `db/migrations/0031_proposal_epoch.sql` | The authority epoch of every other proposal: a correction, an invoice reversal, a settlement destination or a change of payout limits is approved only under the epoch it was proposed under, so one rejected or withdrawn after a backup is not approved once that backup is restored. The exposure of a resume or an unfreeze also shows the settlement destination, the payout limits and the approved batches. |
| `db/migrations/0032_settlement_receipts.sql` | Receipts of settlements: during a recovery the receipt of a settlement committed after the backup rebuilds it under its original obligations and recognition keys. One that the restored book cannot pay for yet is counted and freezes the book until it is presented again. While the receipt inventory is open, no restored batch is cancelled. |
| `db/migrations/0033_resume_shows_access.sql` | What a restore turns on again: after a recovery a tenant's notifications wait until two people have resumed it, and the exposure they approve also shows the party roles behind each book, the API logins with their scopes and the notification channels. An API login appears by an ID, which only provisioning can match to its name. |
| `db/migrations/0034_access_events.sql` | Announced access changes: every version of a party role is an event for the tenants it concerns, the merchant's own or those with money at the fund holder in that asset, and the binding and each narrowing of an API login is one for its tenant. The registry also records which login changed a role. |
| `db/bootstrap.ts`, `db/migrate.ts` | Bootstrap creates the roles and database. The migrator is forward-only, takes an advisory lock and pins SHA-256 checksums. |
| `db/scram.ts` | SCRAM-SHA-256 verifiers: roles get their password as a verifier, so the cleartext never reaches the server. |
| `modules/finance/` | `Kernel` runs one command per transaction. It retries 40001/40P01 with the same identity and raises `OutcomeUnknownError` when a COMMIT is lost. `money.ts` holds strict minor-unit parsing. |
| `modules/notifications/` | The notifications worker: it claims due deliveries, signs each body with HMAC-SHA256 under the channel's key IDs, sends it through a transport the deployment provides, and reports each attempt. `verifySignature` is the receiver's check. |
| `modules/redaction/redact.ts` | Redaction of logs and evidence: known secrets, secret-shaped strings, personal data and local paths become markers. Also the repository scan. |
| `contracts/` | Chart of accounts, journal kinds J01–J17 (+R05, X01), state machines, error codes and event types, as reviewed JSON. |
| `tests/unit/` | Money parsing, statement building, redaction with a scan of the repository, SCRAM verifiers against RFC 7677, notification signatures, and an abstract model of a funding pool shared by several merchants (the SQL profile stays disabled). |
| `tests/postgres/` | Acceptance tests against a real PostgreSQL, plus a COMMIT-loss TCP proxy, a seeded model test, a restore-from-backup exercise on scratch database copies, and the database side of redaction. |
| `tests/unsafe/variants.ts` | Deliberately unsafe kernel variants and the tests that must notice them. |
| `scripts/db.ts`, `scripts/state.ts`, `scripts/verify.ts` | A disposable PostgreSQL 18 (a Docker container or local binaries on a RAM disk), its state file, and full verification with redacted, scanned evidence. |
| `scripts/unsafe-variants.ts` | Runs each unsafe variant in a disposable copy of the database and retains the counterexamples. |
| `docs/` | Evidence, traceability and the unsafe-variant counterexamples. |
| `.github/workflows/verify.yml` | CI: `npm run verify` with the Docker engine on every push to `main` and every pull request. |

## Run

Requires Node ≥ 24 (TypeScript runs by type stripping) and one of two PostgreSQL 18 engines.

```bash
npm ci
npm run typecheck
npm run test:unit
```

`npm run verify` runs everything:

- the typecheck and unit tests;
- a fresh PostgreSQL 18 with bootstrap and migrations;
- every PostgreSQL test;
- every unsafe variant, after the tests have passed.

It removes the database at the end, also on failure. It keeps the evidence of the run in `.tmp/evidence/`:

- `summary.json`;
- the JUnit reports;
- `unsafe-variants.json`;
- the console log (`verify.log`) and the server's log (`postgres-server.log`).

Everything shown or kept is redacted first:

- this run's passwords;
- secret-shaped strings;
- personal data;
- local paths.

A random canary is planted in both logs and both reports. The run fails unless each of them shows the canary redacted and no evidence file holds anything redaction would still change.

Either engine:

- listens only on `127.0.0.1:55432`;
- keeps its data in memory;
- uses generated passwords stored in `.tmp/pg.json` (git-ignored, mode 600);
- never puts a password on a command line or in SQL. Roles get SCRAM verifiers.

**Local binaries (macOS), used for the recorded evidence.** Set `VR_PG_BIN` to a directory with PostgreSQL 18 `initdb`, `pg_ctl` and `postgres`.

```bash
VR_PG_BIN=/path/to/postgresql-18/bin npm run verify
```

- The data lives on a 1 GiB RAM disk that `db:down` and `verify` detach.
- The script formats or detaches only a blank 1 GiB virtual disk image or its own volume; any other disk is left alone.

The evidence run used the npm package `@embedded-postgres/darwin-arm64@18.7.0-beta.19`, unpacked outside the repository. Its checksums are in [docs/EVIDENCE.md](docs/EVIDENCE.md).

```bash
mkdir -p ~/pg18 && cd ~/pg18 && npm pack @embedded-postgres/darwin-arm64@18.7.0-beta.19 && tar -xzf embedded-postgres-darwin-arm64-18.7.0-beta.19.tgz
```

The binaries are then in `~/pg18/package/native/bin`.

**Docker.** Without `VR_PG_BIN`, the scripts start a `postgres:18-alpine` container, pinned by digest, with data in tmpfs. CI uses this engine, and it passed there on PostgreSQL 18.7. Locally, the recorded evidence used the native engine.

**For iteration:**

```bash
npm run db:up      # with VR_PG_BIN set for local binaries
npm run test:pg
npm run db:down
```

- `db:up` keeps a server running, and `test:pg` runs the tests against it. Run the test files one at a time, as `test:pg` does: the restore exercise copies the database under test, which needs it idle.
- `npm run migrate` applies pending migrations to the running server.
- `npm run unsafe` runs the unsafe variants against it; `npm run unsafe -- --write-doc` also rewrites [docs/UNSAFE-VARIANTS.md](docs/UNSAFE-VARIANTS.md).
- `db:down` removes the server. It reads the engine from `.tmp/pg.json`.
- `node scripts/verify.ts --reuse` runs the full check against the running server and leaves it in place.

**CI.** [.github/workflows/verify.yml](.github/workflows/verify.yml) runs `npm run verify` with the Docker engine on GitHub Actions (ubuntu-24.04), for every push to `main` and every pull request.

- Actions are pinned by commit, the image by digest, and Node to 24.21.0.
- The job can only read the repository. It holds no secret, keeps no token in the checkout (`persist-credentials: false`) and runs no install scripts (`npm ci --ignore-scripts`).
- Each run keeps its redacted evidence, also when it fails, as the `evidence` artifact for 30 days. `summary.json` names the commit, the platform and the run.

## Model in brief

**Identity.**
- A runtime login is an ordinary PostgreSQL role: not superuser, not BYPASSRLS, not the owner.
- It is a member of exactly one purpose group (`vr_rt_api`, `…_gateway`, `…_evidence`, `…_reconciliation`, `…_operations`, `…_finance`, `…_provisioning`).
- It is bound to one tenant through `vr.login_binding`, and commands resolve the caller from `session_user`. No GUC or header can change the tenant, so a pooled connection cannot carry another tenant's context.
- Finance and operations logins carry a person, so two logins of one person are one approver. The tables that record a decision refuse one by its maker's person themselves (0016, 0018, 0027), and take a withdrawal only from the maker's person (0028). A merchant API login may carry one too: a person of the merchant, who can check payouts (0016). An API login without a person is a service login.
- A merchant API login also holds scopes: read, collection, payout and checker, as provisioning named them when it bound the login (0022, 0023). Only a person's login holds checker.

**Privileges.**
- `vr_owner` (NOLOGIN) owns everything. `vr_migrator` can `SET ROLE vr_owner` but inherits nothing.
- Runtime groups have no INSERT/UPDATE/DELETE/TRUNCATE on any table. They `EXECUTE` only their own `vr_api` commands, all SECURITY DEFINER with `search_path = pg_catalog, pg_temp`.
- They `SELECT` under forced RLS, which applies even inside the definer functions.
- A merchant-facing login (`vr_rt_api`) reads no login and no person (0012), and since 0020 neither does a gateway, evidence or reconciliation login. On each table they read that records one, they hold SELECT on every other column instead of the whole table, so `SELECT *` there fails with 42501: twelve tables, the settlement batches among them since 0029, and for the service groups also the attempts of a notification delivery, which name the worker's login. The merchant-facing group reads no delivery attempt at all (0019). An identity column is a column of type `name` or a reference to `vr.person`. A check in 0012 and in 0020 and a catalog test keep every such column from these four groups. The exposure of a resume, which they read too, shows an API login by an ID and not by its name (0033). Only operations and finance read whole rows, so a checker sees who proposed.

**Ledger.**
- Amounts are `numeric(38,0)` minor units and cross every boundary as canonical strings.
- One posting function (`vr.post_journal`) checks the kind/side/chart policy, balance and recognition-key replay (same key + payload replays; a different payload is VR409). It locks balance rows in ascending account id and enforces non-negative floors (VR402).
- A deferred constraint trigger re-checks every journal at COMMIT.
- Journals, entries, outbox, observations, movements and the event catalogue are append-only, even for a superuser short of disabling triggers.
- Lifecycle rows may change only along `vr.state_transition`; every other column is immutable.

**Lock order.** Every command acquires locks in this order:

1. authority epoch FOR SHARE
2. tenant FOR SHARE (pause and resume take it FOR UPDATE; a rejection or a withdrawal of a proposal, 0028, and a cancellation of a batch, 0029, FOR KEY SHARE)
3. book FOR UPDATE
4. order
5. reservation
6. instruction
7. collection or obligation
8. party rows FOR SHARE in ascending id (the execution gate, 0009)
9. balance rows in ascending id

Commands run in READ COMMITTED with explicit locks. A role change takes its party FOR NO KEY UPDATE, then each tenant it tells FOR KEY SHARE; a narrowing of an API login takes its binding FOR UPDATE, then its tenant FOR KEY SHARE (0034). Only a pause and an approval of a resume hold a tenant against that, and neither waits for a party or a binding. The creation of a tenant or a perimeter holds its merchant or its fund holder FOR SHARE (0034). An approval takes its book before its proposal row. A change of a book's settlement destination takes the book FOR UPDATE, so it waits for the settlements in flight (0011). A settlement commit takes the book before its batch row, so two commits of one batch wait for each other and the second finds it committed (0024). A cancellation of a batch takes the tenant, the book and the batch row in the same order, so it and a commit wait for each other too, and the second finds the batch committed or cancelled (0029). The receipt of a settlement takes the epoch and the open recovery FOR SHARE, then the same three (0032). A proposal, an approval and a commit of a batch take the epoch FOR SHARE before any other lock (0030), and so do its cancellation (0032) and the proposal and the approval of a correction, an invoice reversal, a settlement destination and a change of payout limits (0031): a recovery or another advance of the epoch at the same time waits for them or is seen by them. The same holds for a claim of notifications and for the creation of a tenant (0033). A resume or unfreeze approval takes the epoch FOR SHARE first, then the tenant FOR UPDATE or the book, then its proposal row (0013). A payout approval takes the same locks as the dispatch, from the epoch to the instruction, then its review row (0016); a payout rejection takes the tenant and the instruction chain, as a cancellation does, then its review row (0025). A rejection of any other proposal, and a withdrawal, take the tenant FOR KEY SHARE and then their proposal row (0028). An approval takes its proposal row after its own locks: an approval of a resume after the tenant FOR UPDATE, which a rejection or a withdrawal waits for, and every other approval after locks that do not conflict with theirs. So a rejection or a withdrawal and an approval of one proposal wait for each other, and the second finds the proposal decided. Before 0028 a rejection took its proposal row first and then, for its event, the tenant: with an approval of a resume at the same time the two deadlocked, and PostgreSQL aborted one with 40P01. The payouts of one book wait for each other at the book lock, so each reads the velocity caps after the ones accepted before it have committed (0017). A proposal of new payout limits takes the epoch, the tenant FOR SHARE, then the book; its approval takes the same three, then its proposal row; a lowering takes the book only. A payout therefore sees a book's limits from before a change or from after it (0018). Disabling a notification channel takes it FOR NO KEY UPDATE, so it does not wait for the events being recorded for it; a claim takes due deliveries FOR UPDATE SKIP LOCKED, and a report takes its delivery FOR UPDATE (0019). The foundation puts funding pools between the tenant and the books; a P0 perimeter has one book, so the book lock serializes it.

**Payments (one attempt per order in P0).**
- `accept_payout` / `accept_refund` reserve principal plus fee cap (J05) and persist an immutable instruction with its provider execution id and payload digest.
- `commit_dispatch` (J06) is the point after which nothing can promise cancellation. A payout under review needs its checker's approval of the exact instruction digest first (VR412, 0016).
- `authorize_send` re-checks the pause state and epoch and returns the persisted payload.
- Transport outcomes have no financial effect.
- Only a pre-dispatch hold can expire; committed or unknown authority waits for evidence.
- Execution must match the instruction exactly (J07). Anything else is recorded as an X01 exception: the perimeter is frozen and an incident is opened.
- No-execution proof releases principal (J10). The fee cap waits for fee evidence (J08/J09).

**Restore from backup (bounded, after runbook RB05).** A restored database cannot tell whether an instruction it holds as PREPARED was dispatched after the backup. Its identity survives, because it was persisted at acceptance; its dispatch and result may not.
- `prov_begin_recovery` allocates a new authority epoch and pauses every tenant.
- Until the receipt inventory is complete, no restored hold is released, by expiry or by cancel. Execution evidence for a restored instruction waits for its receipt.
- `reconstruct_dispatch` takes one receipt from the independent receipt store. A receipt whose identity the backup holds rebuilds the dispatch (J06) under the original ids and recognition key, and the order becomes UNKNOWN until evidence. A receipt for an order the backup lacks, or one that contradicts it, freezes the perimeter and opens an incident: fail-closed pending an approved reconstruction, which P0 does not have.
- `reconstruct_settlement` takes the receipt of one settlement the same way (0032). The receipt names the batch, its digest, its lines with their obligation ids, the perimeter and the epoch. If the backup holds exactly that batch approved, each line's J13 and obligation are rebuilt under the original ids and recognition keys, and the batch is committed. So the money is not available a second time, and the bank evidence finds what it discharges. It happened, so a pause, a freeze, an expired approval or a revoked destination does not stop the rebuild. A batch the backup does not hold as approved, or a contradiction, also between two receipts, freezes the perimeter and opens an incident, as for a payment.
- The restored book may have less available than the settlement took, because the credit that paid for it, or the release of a hold, was lost too. Such a receipt is `UNFUNDED`: it is counted, nothing is posted, and the perimeter freezes. Once the credit is recognised again or the hold released, the same receipt is presented again, also after the inventory, and the settlement is rebuilt. Until then no approval unfreezes the perimeter (VR423). The other tenants do not wait for it.
- `prov_complete_recovery_inventory` needs the number of receipts the store listed, of payments and settlements together, and every one must have been presented. Afterwards holds without a receipt may be released, and tenants resume one by one, each on two people's approval (0013). Old instructions stay fenced by the epoch.
- Old settlement batches stay fenced by the epoch too, approved and undecided ones alike (VR423, 0030): the lost primary may have committed them, or finance may have cancelled them there. An approved one is not cancelled while the inventory is open either (VR423, 0032), as a restored hold is not released: its receipt may still come. Once the inventory is complete, a batch without a receipt was never sent. Finance cancels it (0029), rejects an undecided one (0025), and proposes anew what should still settle, also while the tenant is still paused.
- Every other old proposal stays fenced the same way (VR423, 0031). A stop recorded after the backup is lost with the primary, so a correction, an invoice reversal, a settlement destination or a change of payout limits that was rejected or withdrawn there is undecided again. Nobody approves it now: it is rejected or withdrawn once more, and what is still wanted is proposed anew.
- What was stopped after the backup is back: a revoked destination or party role is in force again, lowered limits are at their old values, a narrowed API login holds its old scopes, and a disabled notification channel is active. The exposure that two people approve to resume the tenant shows all of them, and the batches that came back approved (0031, 0033). Which of it had been stopped, people see in the events that were announced before the primary was lost: since 0034 every stop that the exposure shows is an event. One person repeats the stop first; a resume proposed before that is refused, because its exposure changed (VR412).
- Nothing goes out to a tenant's notification channels before the tenant has resumed (VR423, 0033). The deliveries stay pending until then, and the worker claims them afterwards. One that the lost primary made after the backup goes out again, with the same event ID.

**Party roles (0009, ADR11).** One party may fill several roles, and each is stored explicitly.
- `vr.party_role` holds versions per party, role and asset. A GRANTED version carries a contract reference, a jurisdiction and a validity window; a REVOKED version carries a reason. Versions are append-only.
- A version never takes effect in the past, and a later version overrides from its start, so a revocation also cancels a grant scheduled for later.
- MERCHANT needs a MERCHANT party; FUND_HOLDER needs a PROCESSOR, BANK or MNO party. A perimeter needs its fund holder's role in force, and a servicing book its merchant's.
- `accept_payout`, `accept_refund`, `commit_dispatch`, `authorize_send` and `commit_settlement` need both roles in force for the book's asset (VR423). Evidence, cancellation, expiry and releases do not, so orders already in flight can still be resolved.
- The execution gate locks both parties FOR SHARE and judges the roles at that moment. A role change locks its party FOR NO KEY UPDATE: it waits for the commands in flight and takes effect after them.
- Each instruction records the role versions it was accepted under.
- Every version names the login that recorded it and is announced to the tenants it concerns (0034).
- A merchant API login sees only its own merchant's TENANT-visible accounts, with their balances and entries (restrictive RLS). The other purposes still see their whole tenant.

**Refunds.**
- Only from a released original payment, only to its original payer.
- The parent collection is locked, and a CHECK bounds the aggregate.
- Cancelled or failed refunds return the budget once.
- A contradictory result flags the original and blocks further refunds.

**Settlement.**
- A settlement is a batch that two people approved (0024, below). Each line of a committed batch posts J13 and opens an obligation to the book's settlement destination in force (0011). Without an approved destination in force nothing settles (VR423), nor while the latest version cools (VR423, 0015), and a superseded version is refused (VR412). The obligation records the version and its digest, and a foreign key keeps them those of an approved version of the same book.
- A bank receipt is one allocation budget across obligations, enforced by a CHECK and the lock.
- J14 discharges only the evidenced amount; a partial discharge keeps the residual.

**Corrections (0010).** A recognised prefund that the processor's statement contradicts for the same movement is corrected under the approval envelope, never edited.
- A finance maker proposes it with a reason and a lifetime. The digest covers the target journal, both amounts, the evidence and the maker.
- A different person approves the exact digest before expiry, once (VR428, VR410, VR409). Two logins of one person are one approver.
- The amount comes from the verified statement line, not from either person.
- The approval re-checks the target, so a journal corrected meanwhile refuses it (VR412).
- It posts the corrected J01 and then R01, the exact reversal of the original, linked to it. Both carry the original's event time and their own recording time, and the original stays.
- The floors judge the net effect. A correction larger than the available entitlement is refused (VR402), and the proposal stays open.
- Afterwards the statement replays the corrected journal, and the superseded observation conflicts (VR409).
- Invoice reversals (0005) use the same envelope.

**Settlement destinations (0011).** The bank destination a merchant is settled to is allowlisted by two people.
- `vr.settlement_destination` holds each servicing book's allowlist as append-only versions. An APPROVED version holds the digest of the encrypted bank destination, its country and the ownership evidence; a REVOKED version holds a reason. The latest version is in force. Raw destinations never reach the kernel, and the book fixes the merchant and the currency.
- A finance maker proposes a destination as the book's next version. The digest covers the book, the currency, the destination digest, the country, the ownership evidence, the reason, the version it creates, the maker and the expiry.
- A different person approves the exact digest before expiry, once (VR428, VR410, VR409). The stored proposal is digested again, so a proposal edited behind the kernel's back is refused.
- An approval applies only while the version it replaces is still the latest. Another approval or a revocation since the proposal refuses it (VR412), and the destination must be proposed again.
- One operations person revokes the destination in force, also while the tenant is paused. Settlement stops until two people approve a new version.
- Every change of the allowlist takes the book lock: it waits for the settlements in flight and takes effect after them. Obligations already committed keep their destination.

**Destination cooling (0015).** A changed settlement destination is announced at once and takes effect only after a cooling period, so the merchant can object before any money follows it.
- Each book has a cooling period, fixed when provisioning creates it: 1 second to 30 days, 24 hours unless provisioning names another. The book's guard keeps it immutable.
- A version that replaces another waits that period from its approval; how long its proposal waited does not count. The book's first destination replaces nothing and takes effect at its approval. Every later version cools, including one approved after a revocation and one that names a destination the book used before.
- While the latest version cools nothing settles (VR423), neither to it nor to the version it replaced. Operations can revoke it within that window, and then settlement waits for two people and another cooling period.
- The approval's outbox event (`settlement_destination.approved`) carries the version it replaces, the cooling period and the time the new version takes effect. The merchant's API logins read each version's cooling period. Delivering the alert is outside P0.
- A table constraint refuses an approved replacement that waits no cooling. It checks every version approved from 0015 on; earlier versions keep the cooling they had (none).

**Settlement batches (0024).** A merchant settlement is a batch: a finance maker proposes it, a different person approves its exact digest, and operations commits exactly the approved batch. Before 0024 one operations login committed a settlement of any amount alone.
- A finance maker proposes 1–100 lines to a servicing book's destination version in force, once it has cooled, with a due date, a reason, an evidence reference and a lifetime (`propose_settlement_batch`). Each line is a positive amount. The kernel computes the total, and a table constraint keeps it the sum of the lines. The digest covers the book, the currency, the destination version, its digest and country, the lines in order, the total, the due date, the reason, the evidence, the maker and the expiry.
- A different person approves the exact digest before expiry, once (`approve_settlement_batch`; VR428, VR410, VR409). The stored proposal is digested again. The destination must still be the one in force: a change since the proposal refuses the approval (VR412), and the batch must be proposed again. The approval creates the batch, APPROVED, and moves nothing.
- Operations commits an approved batch by its digest (`commit_settlement`), once, before the approval expires. Another digest, or a stored batch that no longer digests, is refused (VR409). The commit rechecks what an approval cannot fix: the tenant active, the perimeter open and the roles in force (VR423), the destination still the version in force and cooled (VR412, VR423), and funds for every line (VR402). It posts one J13 and opens one obligation per line, which records its batch and line, or posts nothing. It replays by its idempotency key.
- A batch acts only under the authority epoch it was proposed under (0030). The proposal records the epoch and the digest covers it, so the checker approves it with the lines. After any advance of the epoch, by a recovery or by a release cut-over, an older batch is neither approved nor committed (VR423); one proposed before 0030 names no epoch and counts as older. It can still be cancelled, rejected or withdrawn, and what is still owed is proposed anew under the new epoch. A commit made before the advance still replays its result.
- The batch follows its lines. Every discharge of a line moves what the batch received: PARTIAL while any part of any line is unpaid, RECEIVED only when every line is discharged in full. A table constraint ties the state to the totals. A check at the end of every transaction recomputes the batch from its obligations: they are exactly the approved lines, in order, and what the batch received is what they received. Both apply to a superuser's edits too.
- The merchant's API login reads its batches: the total, what was received and the due date, so an overdue remainder shows. The outbox announces the approval, each line's commit (`settlement.committed`), the batch's commit and its full receipt (`settlement_batch.received`), never a partial one.

**Payout review (0016).** A payout of a high value, or to a beneficiary no checker has approved, waits for a person of the merchant other than its maker, so a stolen API key or session cannot pay the prefund out alone.
- Each servicing book has two thresholds, set when provisioning creates it: a payout of at least `payout_review_from` needs a checker, and one of at least `new_beneficiary_review_from` (at most the first) needs one if it pays a new beneficiary. Unless provisioning names them, both are 1: every payout is reviewed. They change only as a recorded change of the book's payout limits (0018).
- A beneficiary is new to a tenant until a checker has approved a payout of that tenant to it, under any beneficiary version with the same method and destination digest. Payouts that needed no checker never make it known, however many executed, and neither does a review that nobody approved or that a checker rejected (0025).
- `accept_payout` decides under the book lock whether the payout needs a checker, and why (`review`: high value, new beneficiary, over the velocity caps (0017), over the caps per beneficiary (0021), or several). It records that in `vr.payout_review` with the login and person that accepted it, and announces it (`payout.review_required`).
- `approve_payout`: a merchant login bound to a person, never a service login (VR401), approves the instruction digest it names. It must be the payout's own (VR409), the payout must still be prepared (VR412) with its hold running (VR410), and the tenant and perimeter must allow new work at the current epoch (VR423). The checker is a person other than the maker, whichever logins either uses (VR428). A repeat returns the same approval.
- `commit_dispatch` refuses a payout under review unless the approved digest is the instruction's (VR412). It rechecks the pause, the freeze, the epoch, the hold and the payload at that moment, and the approval is consumed with the instruction's one dispatch.
- The approval is written once into the review row. Table constraints refuse a self-approval or one without a person, whoever writes them, and the command reports them as the refusals they back. The merchant's logins read the review without the people in it.

**Payout velocity caps (0017).** Payouts that need no checker go out only within the book's caps, so a stolen API key pays at most the headroom left, and every payout past a cap waits for a checker.
- Each servicing book has two caps and a window, set when provisioning creates it: payouts that need no checker take at most `payout_velocity_amount` in principal and `payout_velocity_count` payouts within any `payout_velocity_seconds` (1 second to 30 days). Unless provisioning names them, both caps are 0 and the window is 24 hours: every payout is reviewed. They change only as a recorded change of the book's payout limits (0018).
- What counts: every payout of the book accepted within the window that needed no checker, whether it executed, is unknown or did not execute, until it is cancelled or its hold expires. A payout that waits for or had a checker does not count.
- `accept_payout` reads what counts under the book lock, before the order exists. A payout that would take the principal or the number of payouts past a cap needs a checker: `review.over_velocity`, also in the review row and the `payout.review_required` alert. The flag is set whenever the payout would pass a cap, also when it needs a checker for another reason.
- Payouts accepted at the same time wait for each other at the book lock, so they cannot pass a cap together.
- `payout_headroom` (api) returns the book's review thresholds and caps, what counts within the window now and what is left.
- The review table refuses a review without a reason (high value, new beneficiary or over the caps), whoever writes it. The merchant's logins read `over_velocity`.

**Payout caps per beneficiary (0021).** Payouts that need no checker send one beneficiary at most the book's caps per beneficiary, so a stolen API key cannot send one known beneficiary, an account taken over or in collusion, the book's whole headroom; past either cap a payout to that beneficiary waits for a checker. The foundation names velocity caps but no cap per beneficiary: these caps are the kernel's choice.
- Each servicing book has two caps per beneficiary: payouts that need no checker send one beneficiary at most `beneficiary_velocity_amount` in principal and `beneficiary_velocity_count` payouts within the window of the book's velocity caps. Unless provisioning names them, both are 0: every payout is reviewed. They are payout limits (0018): raising one takes two people, lowering them takes one.
- A beneficiary is its method and destination digest, whichever beneficiary version names them, as for a known beneficiary (0016): registering the destination again does not start new caps. The same digest under another method is another beneficiary.
- What counts is what counts against the book's caps, for that beneficiary: every payout to it accepted within the window that needed no checker, until it is cancelled or its hold expires.
- `accept_payout` reads it under the book lock, so payouts to one beneficiary accepted at the same time cannot pass its caps together. A payout that would take its beneficiary past a cap needs a checker: `review.over_beneficiary_velocity`, also in the review row and the `payout.review_required` alert. The flag is set whenever the payout would pass a cap per beneficiary, also when it needs a checker for another reason.
- `payout_headroom` (api) also returns the caps per beneficiary and, given a beneficiary version of the caller's tenant, what counts against them within the window now and what is left.
- A review has four possible reasons now, and the table still refuses one without a reason. A proposal of payout limits made before 0021 names five limits, not the book's seven: its approval is refused (VR412).

**API key scopes (0022).** A merchant API login holds the scopes provisioning named when it bound the login: read, collection and payout. The payout scope is on only when named, so a stolen key that only had to read or refund cannot pay out. This is the foundation's "Separate read/collection/payout scopes" and "payout scope disabled by default".
- `read`: the tenant's rows under row-level security, and `payout_headroom`. `collection`: `accept_refund`, and cancelling a refund; a refund goes back to the original payer only, and the kernel has no merchant command that starts a collection. `payout`: `register_beneficiary`, `accept_payout`, and cancelling a payout. `approve_payout` needs the checker scope since 0023, and `reject_payout` since 0025 (below).
- `prov_bind_login` takes the scopes, and an API login bound without naming any may only read. An unknown scope, none at all, or scopes for a login of another purpose are refused (VR422). The result names the ID that stands for the login in the exposure of a resume (0033).
- Each merchant command checks its scope first (VR403). A command reads what it needs as the owner, whatever the caller's scopes: a payout login without read still pays out. A restrictive policy on every table with row-level security hides every row from an API login without read when it reads directly. Reference data (assets, chart, journal kinds, event types, transitions) stays readable.
- Scopes are only narrowed. Provisioning removes them at once (`prov_narrow_login_scopes`), and a login narrowed to none can do nothing; a wider key is a new login. The binding refuses any other change, even by the superuser (VR412 for a widening, VR500 for anything but the scopes).
- A command holds its login's binding FOR SHARE until it ends. A narrowing waits for the login's commands in flight, and a command arriving during a narrowing waits for it, then reads the scopes it left; under REPEATABLE READ it fails with a serialization failure first, and the client's retry reads them.
- `vr.login_scope_change` records each binding of an API login and each narrowing, with who made it and when. No runtime login reads it or the bindings. Since 0034 both are also events for the login's tenant. API logins bound before 0022 keep all three scopes, recorded as `migrated`.

**The checker scope (0023).** Approving a payout under review needs a fourth scope, `checker`, in place of the payout scope. The foundation's roles name a "merchant payout maker" and a "merchant payout checker" apart; before 0023 every person whose key made payouts could check another maker's.
- A key with the payout scope alone makes payouts and approves none. A key with the checker scope alone approves, or rejects a payout under review (0025), and neither registers a beneficiary, makes nor cancels a payout.
- Only a person's login holds `checker`: binding refuses it to a login without a person (VR422), and the table constraint `login_binding_checker_person` refuses it whoever writes the binding. A service login's approval is refused by the scope check (VR403).
- A person may hold both scopes, as compatible roles, and still never approves their own payout (VR428, 0016).
- A person's API login that held the payout scope before 0023 keeps its approval as the checker scope, recorded as `migrated`. Narrowing removes `checker` at once, as any scope.

**Checker rejection (0025).** A checker who will not approve says so, with a reason. Before 0025 a checker could only approve: a payout nobody approved stayed reserved until its hold ran out, a batch proposal nobody approved until it expired, and nothing recorded that a checker had refused, or why.
- `reject_payout` (the checker scope): a person other than the maker (VR428) rejects a payout under review, naming its exact instruction digest (VR409) and a reason of 3–500 characters (VR422), while it is still prepared (VR412). The review records the checker, the time and the reason, once, and a repeat returns the same rejection.
- In the same transaction the hold is released as a cancellation releases it: principal and fee cap return to available in one journal (R05), the order is CANCELLED and the instruction CANCELLED_BEFORE_DISPATCH, which is never dispatched. The payout was rejected internally, not left unknown, and the outbox says so (`payout.rejected`). A replay of its acceptance returns the same order; a new request under its reference is refused (VR409).
- A rejection gives no authority, so it needs neither an open tenant, a running hold nor the current epoch: like a cancellation, it only releases. A rejected payout does not make its beneficiary known.
- A payout is decided once. Approving a rejected payout is refused (VR412: it is no longer prepared), and so is rejecting an approved one (VR409). The table constraint `payout_review_one_decision` refuses a review holding both decisions, and `payout_review_approval` a decision without a checker and a person, whoever writes them.
- `reject_settlement_batch` (finance): a person other than the maker rejects a settlement batch proposal, naming its exact digest and a reason. The rejection consumes the proposal: its consumption records the decision `REJECTED` with the reason and no result, so no batch exists, nothing moves, and an approval afterwards is refused as a consumed approval (VR409). A second decision is refused too, by the command and by the consumption's primary key (VR409). A rejection moves nothing, so an expired proposal can still be rejected. The outbox announces `approval.rejected`.
- Every approval consumption records its decision: `APPROVED` with exactly one result and no reason, as before 0025 (earlier approvals are `APPROVED`), or `REJECTED` with a reason and no result, or, since 0028, `WITHDRAWN` by the maker with a reason and no result; table constraints hold it. The merchant's logins read the decisions and the reasons, not who made them.

**Rejecting any proposal (0026).** Every other proposal of the approval envelope can be rejected too. Before 0026 a correction, a settlement destination, a resume, an unfreeze or a raise of payout limits could only be approved or left to lapse at its expiry, and until then another checker could still approve it.
- `reject_proposal` (finance, which approves every proposal of the envelope): a person other than the maker (VR428), in any of their logins and whichever purpose proposed, rejects a proposal of the caller's tenant (VR403), naming its exact digest (VR409) and a reason of 3–500 characters (VR422), while it is undecided (VR409).
- The rejection consumes the proposal as a batch rejection does (0025): its consumption records `REJECTED` with the reason and no result, and the outbox announces `approval.rejected`. What the proposal named never takes effect: no correction or reversal journal, no destination version, no new limits; a book stays frozen and a tenant paused. An approval afterwards is refused as consumed (VR409), and so is a second decision, by the command and by the consumption's primary key.
- A rejection moves nothing and gives no authority, so an expired proposal can still be rejected, and a rejection needs neither an open tenant, an open book nor the current epoch.
- A settlement batch proposal keeps its own command, `reject_settlement_batch`; `reject_proposal` refuses one (VR412), so each proposal has one way to be rejected.

**Two people in the table of decisions (0027).** Every decision on a proposal of the approval envelope is recorded in `vr.approval_consumption`, and since 0027 that table itself refuses one whose checker is the proposal's maker.
- Nine commands record such a decision: the seven approvals, `reject_settlement_batch` and `reject_proposal`. Each compares the persons and refuses VR428 as before. The table now does too, whichever command or writer inserts the row, so a command that lost its comparison, or a later one written without it, still cannot record a decision by the maker. Since 0028 two more commands record a decision, the maker's withdrawal, which names no checker (see below).
- The rule is a constraint trigger, `approval_consumption_independent`. It compares persons, so no login of the maker passes, and refuses with the commands' own VR428. It reads the proposal as the role that writes, as the batch check of 0024 does, so a superuser's insert is refused as well.
- A payout's review (0016) and a change of payout limits (0018) already hold the rule in their own tables.

**A maker withdraws their own proposal (0028).** The person who proposed can take a proposal back, with a reason, while no one has decided it. Before 0028 a maker who found their own proposal wrong could only wait for a checker to reject it or for it to lapse, and until then another checker could still approve it.
- `withdraw_finance_proposal` (finance) and `withdraw_operations_proposal` (operations): the maker of a proposal of the caller's tenant (VR403), in any of their logins of the purpose that proposes its action, withdraws it, naming its exact digest (VR409) and a reason of 3–500 characters (VR422), while it is undecided (VR409). Finance withdraws invoice reversals, prefund corrections, settlement destinations and settlement batches; operations withdraws resumes, unfreezes and changes of payout limits; the other purpose is refused with the right command's name (VR412). Anyone but the maker is refused (VR403): a checker rejects instead.
- The withdrawal consumes the proposal as an approval or a rejection does, under the consumption's primary key. Its consumption records `WITHDRAWN`, who withdrew it, through which login and why, and no checker and no result; the outbox announces `approval.withdrawn`. What the proposal named never takes effect, and an approval, a rejection or a second withdrawal afterwards is refused (VR409).
- The table of decisions says who decides, whoever writes the row: an approval or a rejection names a checker and no withdrawer, a withdrawal a withdrawer and no checker (`approval_consumption_decided_by`), and a foreign key from the withdrawer to the proposal's own maker (`approval_consumption_withdrawn_by_maker`) makes the withdrawer the maker.
- A withdrawal moves nothing and gives no authority, so an expired proposal can still be withdrawn, and a withdrawal needs neither an open tenant nor an open book.
- A rejection of a withdrawn proposal says so: `reject_proposal` and `reject_settlement_batch` refuse a decided proposal with "this proposal was already approved, rejected or withdrawn".

**Cancelling an approved batch (0029).** One person in finance takes an approved settlement batch back, with a reason, before operations commits it. Before 0029 an approved batch that turned out wrong stayed committable until its approval expired, up to seven days. Only a revocation of the destination or a pause of the tenant stopped it, and either stopped every other settlement too.
- `cancel_settlement_batch` (finance): any person in finance of the batch's tenant (VR403), its maker and checker included, cancels an approved batch, naming its exact digest (VR409) and a reason of 3–500 characters (VR422). One person is enough, because a cancellation only takes authority away, as a pause or a revocation of a destination does.
- `CANCELLED` is final: a commit of a cancelled batch and a second cancellation are refused (VR409). So is a cancellation of a batch that was committed, partly received or received: what operations committed stays owed until bank evidence discharges it.
- Nothing moves. An approval posts nothing, so there is nothing to undo, and the check at the end of every transaction refuses an obligation of a cancelled batch, whoever writes it. The approval stays recorded, with the batch as its result, and is not used again: lines that should still settle need a new batch.
- The batch records when it was cancelled, through which login, by whom and why: all four or none (`settlement_batch_cancellation`), and once. The merchant's and the service logins read the state, the time and the reason, not who. The outbox announces `settlement_batch.cancelled`.
- It needs neither an open tenant, an open book nor a destination in force, and a batch whose approval has expired can still be cancelled. A batch that a restore brought back waits for the recovery's receipt inventory, and one whose receipt is unfunded is rebuilt, not cancelled (VR423, 0032): the lost primary may have committed it. The cancellation holds the epoch until it ends, so a recovery declared at the same time waits for it or is seen by it.
- The foundation names no cancellation of a settlement batch. The transition, and that one person in finance is enough for it, are the kernel's choice, by analogy with a payment, which is cancelled only before its dispatch commitment.

**The epoch of every proposal (0031).** Whatever a proposal proposes, it acts only under the authority epoch it was made under. Before 0031 that held for a settlement batch (0030) and, through their exposure, for a resume and an unfreeze (0013). After a restore any other proposal that had been refused since the backup could still be approved.
- The proposal of a correction, an invoice reversal, a settlement destination or a change of payout limits records the epoch in force, and its digest covers it. After any advance of the epoch, by a recovery or by a release cut-over, its approval is refused (VR423), and what is still wanted is proposed anew. A raise of payout limits also waits for the tenant to resume.
- The proposal and the approval hold the epoch until they end: an advance at the same time waits for them or is seen by them.
- Taking authority away needs no epoch: an older proposal is still rejected (0026) or withdrawn (0028). One made before 0031 names no epoch and counts as older.

**What a restore turns on again (0033).** Three more stops are lost with the primary when they were recorded after the backup: a revoked party role is in force again, a narrowed API login holds its old scopes, and a disabled notification channel is active. Now the two people who resume the tenant see all three, and nothing goes out to its channels until they have.
- The exposure of a book, for a resume and for an unfreeze, also names the two roles that its execution needs (0009), the merchant's and the fund holder's: the version in force, if any, and those scheduled for later. It leaves out the contract reference and the reason.
- The exposure of a tenant also names its API logins that hold a scope, each with its scopes and the time it was bound, and its active notification channels, each with its name, the host of its endpoint, its signing key IDs and its event types. A change of any of them since the proposal refuses the approval (VR412).
- The merchant reads the exposure, so an API login appears in it by an ID. Provisioning gets the ID when it binds the login and when it narrows it. Naming the scopes a login already holds changes nothing and returns the ID, also for a login bound before 0033.
- After a recovery `claim_notifications` is refused (VR423) until the tenant has resumed, also for a tenant that was paused before the backup: the recovery leaves its pause as it is. Before 0033 the claim asked neither for a pause nor for a recovery, so a worker on the restored database could send the pending events at once, also to a channel disabled since the backup.
- An ordinary pause holds no notification back. A tenant records the authority epoch it was created under, so one created after a recovery is not taken for a restored one when somebody pauses it. A tenant from before 0033 counts as older than every recovery.

**Announced access changes (0034).** A change of a party role or of an API login is an event for the tenants it concerns. Before 0034 both were recorded and not announced. A merchant learned that its processor's role had been revoked when its next payout was refused, and after a restore people found a revoked role and a narrowed login only in their own records.
- `party_role.granted` and `party_role.revoked` announce a version of a role. A merchant's role concerns the merchant's own tenants, a fund holder's role every tenant with a perimeter there in that asset. Each hears of a change once, and no other tenant does.
- The event carries the party, the role, the asset, and what the exposure of a resume shows of a version: its number, status, jurisdiction, start and end. The contract reference and the reason stay out. Because the event names the start and the end, a role that takes effect later or runs out is no second event.
- `api_login.bound` and `api_login.narrowed` announce an API login to its tenant: its ID, the scopes it holds and, for a narrowing, the scopes it held before. Its name stays out, because the merchant reads the events (0012).
- A repeat that changes nothing is not announced. Neither is a staff or service login: it has no scopes, and nothing in the kernel narrows it. A channel keeps the subscription it was created with, so one that should receive these events is created anew.
- A tenant or a perimeter created at the same time as a role change is not missed. The creation holds its party FOR SHARE, as the execution gate does: either the change waits for it and tells the new tenant too, or the creation waits for the change and is judged by the role it leaves.
- After a restore people compare the exposure of the resume with the last events their receivers hold. A role announced as revoked and shown in force, a login announced with fewer scopes than it is shown with, and a channel announced as disabled and shown as active were stopped on the lost primary. They are stopped again before the resume.

**Payout limit changes (0018).** Raising a book's payout limits takes two people; lowering them takes one, at once. This is the foundation's mandatory independent approval for a "risk-limit increase".
- A book's payout limits are its two review thresholds (0016), its two velocity caps and their window (0017), and its two caps per beneficiary (0021). A change names all seven. It raises a limit if it raises a threshold or a cap or shortens the window; a change that raises none lowers the limits.
- An operations person proposes the exact new limits of a servicing book of the caller's tenant (`propose_payout_limits`), with a reason, an evidence reference and a lifetime. The proposal records the book's limits version and its limits before and after, and the result names the limits it raises.
- A different person, in finance, approves the exact digest before expiry, once (`approve_payout_limits`; VR428, VR410, VR409). The limits change only if the book is still at the proposal's limits version (VR412): any change since, a raise or a lowering, refuses it. A raise needs the tenant active and the perimeter open when it is proposed and again when it is approved (VR423).
- One operations person lowers the limits at once (`lower_payout_limits`), also while the tenant is paused or the perimeter frozen. It refuses a change that raises any limit (VR412).
- Every change is recorded in `vr.payout_limit_change`: the new limits version, the limits before and after, the limits it raised, the reason, who applied it and, for an approval, the proposal and its maker. The table refuses a raise without a proposal and a change applied by the person who proposed it, whoever writes it; the commands report those as VR412 and VR428. The merchant's logins read the changes without the people in them.
- The book's guard lets the limits and their version change, and a second trigger refuses any change of them that is not the book's next recorded change, even by the superuser. A change applies to the payouts accepted after it; a payout accepted before keeps its review or its lack of one.

**Resume and unfreeze (0013).** One operations person pauses a tenant at once; lifting a pause or a freeze takes two people.
- An operations person proposes to resume the caller's paused tenant (`propose_resume`) or to unfreeze one of its frozen servicing books (`propose_unfreeze`), with a reason, an evidence reference and a lifetime.
- The proposal records the exposure that the lift lets execution meet again: the authority epoch; for a resume the pause reason and control version; for each book its restriction, incidents, disputed debit (X900), deficit (X901), unresolved committed instructions, held principal and earlier unfreezes. Since 0031 the exposure also names what execution uses again: the latest version of the book's settlement destination (its digest, country, status and the time it takes effect), its payout limits with their version, and its batches approved and not yet committed, each with its total, its expiry and the epoch it was proposed under. Since 0033 it also names the party roles behind each book and, for a resume, the tenant's API logins and notification channels. The digest covers the proposal, the exposure and the maker.
- A different person, in finance, approves the exact digest before expiry, once (`approve_resume`, `approve_unfreeze`; VR428, VR410, VR409). The stored proposal is digested again.
- The approval applies only to what was proposed. A pause since the proposal (a pause while paused now moves the control version and adds its reason), a recovery or epoch advance since it, or any change of the exposure refuses it (VR412).
- Nothing resumes or unfreezes while a recovery's receipt inventory is open (VR423). The approval takes the epoch FOR SHARE first, so a recovery declared at the same time either waits for it and pauses the tenant again, or is seen by it.
- Two freezes are not lifted by an approval (VR423): a deficit, which needs a loss allocation, and a gap that a recovery found, which needs an approved reconstruction. P0 implements neither. A third waits: a perimeter whose settlement the restored book could not pay for is unfrozen only after its receipt has rebuilt the settlement (0032).
- Each lift is recorded in `vr.control_change` with the reason it lifted and the epoch, and the consumed approval points to it. The merchant sees the lift and its proposal, not who proposed or approved.

**Count cash once (0014).** One external account backs one book, and a reservation needs both the claim and the backing.
- A funding perimeter records what its processor account reference identifies (`backing_kind`: `ENFORCEABLE_CLAIM`, `VIRTUAL_ALLOCATION` or `PHYSICAL_CASH`) and the evidence for it. Only `ENFORCEABLE_CLAIM`, the merchant's direct claim at the processor, is accepted, by the command and by a table constraint. A virtual allocation of a pooled account and cash belong to the shared-pool and custody profiles, which stay disabled.
- The account key is the reference's letters and digits in upper case. It is unique per fund holder and asset across all tenants, so `wallet-7` and `WALLET 7` cannot be two perimeters. A perimeter has one servicing book.
- A reservation (J05) debits the merchant's available entitlement (M200) and credits the available processor claim (P100), both with a floor, so it is limited by the entitlement and by the accessible backing together. A debit nobody can attribute lowers P100 and leaves M200: the merchant is still owed that amount, but it cannot be reserved.
- `tests/unit/pool-model.test.ts` models a pool shared by several merchants, with the foundation's example of two claims of 70 on a pool of 140 with 40 restricted. Per-merchant checks against a copied backing break it.

**Notification delivery (0019).** The outbox is the record of what happened. A channel receives the events it subscribes to, signed, at least once.
- `vr.event_type` lists the 49 event types the kernel records, each with the type of resource it is about and schema version 1 (`contracts/events.json`). The outbox refuses any other type, and a known type about another type of resource.
- Provisioning creates a tenant's channel (`prov_create_notification_channel`): a name, an https endpoint, one or two signing key IDs (two during a rotation), the event types it subscribes to, its number of attempts and the wait before its first retry. The endpoint is checked then: no credentials, fragment, spaces, control characters or backslashes, a port of 1–65535, and a host that is a public address or a public host name. Private, loopback, link-local, shared, documentation, benchmarking, multicast and reserved ranges are refused, and so are IPv6 addresses that embed an IPv4 one (mapped, translated, 6to4), IPv4 addresses not written in dotted decimal, and names such as `localhost` or `*.internal`. A channel never changes except to be disabled, by a table guard even against the superuser; a new channel replaces one. Its creation is an event that names the endpoint's host and port, not its path.
- Recording an event creates one delivery for each active channel of the tenant that subscribes to its type, in the same transaction as the event and its fact. A rolled-back or refused command leaves neither.
- The notifications worker runs as the tenant's reconciliation login (`modules/notifications/worker.ts`). `claim_notifications` takes due deliveries in outbox order, skips those that other workers hold and leases each one until a time in database time. Each claim is a new attempt with the exact body: the event's ID, type and schema version, the tenant, the resource, the outbox sequence, the recorded time, the payload and its hash. The worker signs `<time>.<body>` with HMAC-SHA256 under each key of the channel that it holds, sends it and reports the outcome (`report_notification`): the status and a short error class, never a response body. A receiver verifies the signature, refuses a time outside its tolerance and drops an event ID it has already processed.
- A success completes the delivery, whichever attempt reports it. A failure from the attempt that holds the lease schedules the next one after the channel's retry wait, doubled with each attempt and at most a day; a failure from an attempt that lost its lease changes nothing. When the channel's last attempt fails, or its lease runs out without an outcome, the delivery is DEAD. Each attempt's outcome is recorded once (VR409 for another).
- After a recovery the claim is refused (VR423) until the tenant has resumed (0033); an ordinary pause holds nothing back. An attempt claimed before is still reported.
- One operations person disables a channel at once (`disable_notification_channel`), also while the tenant is paused. Its pending deliveries are no longer claimed and it gets no new ones. The disabling records the reason and who disabled it, and is itself an event.
- The merchant's API login reads its channels, without who disabled them, and its deliveries. It calls none of these commands and reads no attempt.

**Errors.** `VR401` binding/purpose, or a service login approving or rejecting a payout, `VR402` funds or budget, `VR403` scope (the caller's tenant, an API login's scopes, or a withdrawal by anyone but the maker), `VR409` conflict, `VR410` expired, `VR412` state, `VR422` input, `VR423` paused/frozen/stale epoch/role or settlement destination not in force (none approved, or the latest still cooling), a cancellation of a restored batch or a resume or unfreeze during a recovery, a claim of notifications before the tenant has resumed after one, a deficit or recovery gap, or a settlement still to be rebuilt, `VR428` same person, `VR500` invariant. The full list is in `contracts/errors.json`.

## Not in P0

- Provider adapters, network, secrets, public API and UI.
- Multi-attempt execution (generation is fixed at 1).
- Funding pools shared by several merchants and an entity-wide custody book. The foundation keeps both as future profiles that need their own acceptance. P0 refuses a virtual allocation or cash as a funding perimeter (0014), and the pooled rule exists only as an abstract model.
- FX, multi-asset books and partial collection release.
- Lifting a freeze over a deficit (needs a loss allocation) or over a gap that a recovery found (needs an approved reconstruction). Approval for pausing or freezing, resuming every tenant after a recovery in one decision, and sending the control alerts (0019 queues them for the channels that subscribe; P0 has no transport).
- Read models and a merchant read API. Visibility exists in the database: a merchant API login sees only its own accounts (0009) and no login or person recorded in its rows (0012).
- Correction types other than a prefund amount: paid-invoice credit notes, loss allocations, external payment reversals, and corrections of other servicing recognitions. A correction larger than the available entitlement needs loss allocation.
- For settlement destinations: the merchant's own confirmation of, or objection to, a change; sending the change alerts (0019 queues them for the channels that subscribe; P0 has no transport); and limits on the first settlements to a new destination. Choosing the production cooling period is a policy decision; the kernel enforces the period a book was created with.
- For the approval envelope: withdrawing a proposal for its maker by anyone else (a checker in finance rejects it instead).
- For settlement batches (0024): netting, which the foundation keeps disabled until its conditions are approved; cancelling a committed batch, or a part of a batch; the gateway that sends a settlement to the processor and stores its receipt first (in the restore tests that receipt is a test input, 0032); a settlement that the processor proves failed; an alert when a batch is overdue (the merchant reads the due date and what remains); and sending the batch events (0019 queues them for the channels that subscribe; P0 has no transport).
- For payouts: the step-up challenge that shows the checker the amount and the beneficiary, which belongs to the identity provider (the kernel binds the approval to the instruction digest); caps per method or per merchant customer, a window of their own for the caps per beneficiary, and merchant customer validation; for API keys, step-up when the payout or checker scope is granted, key rotation, IP constraints and the last use; a checker withdrawing an approval before dispatch (the merchant can still cancel the payout); the roles' risk officer as a purpose of its own (operations proposes a change of payout limits and finance approves it); a merchant's own request for a raise; a raise that ends by itself; changing a book's destination cooling period; and sending the alerts (0019 queues them for the channels that subscribe; P0 has no transport). Choosing production thresholds and caps is a policy decision; the kernel enforces the thresholds and caps a book has, as created or changed under 0018.
- For notifications (0019): the transport, with its own egress, which resolves the endpoint's host at connect time, refuses private and reserved addresses there and follows no redirect (the kernel checks the endpoint only as written, when the channel is created); the merchant's own management of its channels with step-up; changing a channel's endpoint, keys or subscriptions, and key storage and rotation commands (the worker holds the keys); a version per resource in each event; replaying events recorded before a channel existed; an alert when a delivery gives up; and the durable callback inbox and simulated merchant webhooks of P1.
- Party roles other than MERCHANT and FUND_HOLDER. Group headquarters, operating entity and player-payment country are not separate attributes; a role records one jurisdiction.
- Approved reconstruction of an order, a settlement batch or configuration missing from a backup; a settlement whose money is never found after a restore (its perimeter stays frozen); lost receipt history; key loss; infrastructure backup and restore. The stops recorded since the backup are missing too. The kernel refuses the older proposals (0030, 0031), and the resume's exposure shows the destination, the limits, the batches, the freezes, the party roles, the API logins and the notification channels as the backup has them (0031, 0033), but it cannot know what they were on the lost primary. People compare them with the events announced since the backup (0034), of which those that the lost primary had not delivered are lost with it, and repeat the stops before the tenants resume. Until an API login is narrowed again it holds the scopes of the backup: before the resume it pays nothing out, but it reads its tenant's rows, registers beneficiaries and cancels. The restore exercise copies a database inside one server, and its receipts are test inputs, not an independent store.
- Production key management.
- A production log and evidence pipeline (collection, retention, access control). Redaction covers the logs and evidence this repository produces.

The foundation's INV01–INV30 and F-scenario registers (`data/registers.json`) were not available, so traceability cites specification sections instead.
