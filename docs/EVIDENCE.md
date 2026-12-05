# Evidence report — P0 offline kernel

Date: 2026-12-05.
Verified tree: commit `e365ea4` plus the fixes and the native engine described below. These were uncommitted at the time of the run. There is no remote.

## Verdict

**Executable evidence: PASSED.** The full verification ran on a fresh PostgreSQL 18.7 server:

- typecheck;
- 4 unit tests;
- bootstrap and migrations 0001–0007;
- all 63 PostgreSQL acceptance tests.

After the fixes, five consecutive full runs passed 63/63.

**P0 acceptance per the foundation: NOT PASSED.** Passing tests is one criterion of several. These are still open:

- independent review of the journal and ownership fixtures by a qualified reviewer;
- traceability to INV01–INV30 and the F-scenarios;
- a retained failing unsafe-model counterexample.

Real-money production remains **NO-GO**. The kernel has no provider adapter, no network client and no secret.

## Environment

| Item | Value |
|---|---|
| OS | macOS 15.7.2, arm64 |
| Node | v24.21.0 (TypeScript by type stripping) |
| npm | 11.19.0 |
| TypeScript | 5.9.3 |
| Dependencies | `pg` 8.23.1. Dev: `@types/node` 24.19.4, `@types/pg` 8.23.1, `typescript` 5.9.3. All are locked in `package-lock.json`. |
| PostgreSQL | **18.7** (`postgres --version`: `postgres (PostgreSQL) 18.7`), started by the native engine of `scripts/db.ts` |
| PostgreSQL binaries | npm package `@embedded-postgres/darwin-arm64@18.7.0-beta.19`, MIT. This is a third-party packaging of PostgreSQL, not a PGDG build; `beta.19` versions the packaging. Unpacked outside the repository. Tarball SHA-256 `e8ac62b2cf2c5aeb3d4da81e77a12cd92683312987c535ccd367992bda3a806a`. Its sha512 equals the registry's `dist.integrity`: `sha512-cUehAUPzwxweDYLrzYDvAQSV7Ie9+19RbT7m+jhOCQoykjjWFInPu0FB+58k/nlyQ8xIkjEzFg/OTMQg4wgRdw==`. |
| Server | Listens on `127.0.0.1:55432` only. scram-sha-256 authentication with passwords generated per run. Data on a 1 GiB RAM disk (HFS+). Server and RAM disk are removed at the end of the run. |
| Docker | Not used. The daemon is still not running: Docker Desktop asks for its license to be accepted, and that is the owner's decision. The Docker engine (`postgres:18-alpine`) is therefore **not executed**. |

## Results

| Check | Command | Status | Detail |
|---|---|---|---|
| Typecheck | `npm run typecheck` | **PASS** | `tsc --noEmit` exit 0 |
| Unit tests | `npm run test:unit` | **PASS 4/4** | Money parsing and formatting; statement building refuses injected parameter names |
| Bootstrap + migrations 0001–0007 | `npm run db:up` | **PASS** | Applied on a fresh server as `vr_migrator`. The catalog checks in 0007 passed. |
| PostgreSQL acceptance tests | `npm run test:pg` | **PASS 63/63** | 12 files, about 11 s |
| Full verification | `VR_PG_BIN=<bin> npm run verify` | **PASSED** | `.tmp/evidence/summary.json` generated 2026-12-05T07:47:37Z: unit 4/0/0, postgres 63/0/0 (tests/failures/skipped). The database was removed afterwards. |

### Run history

| Run | Database | Result |
|---|---|---|
| First `db:up` | fresh | Migration 0001 failed to parse (defect D1). After the fix, 0002 failed the same way. |
| 1 | fresh | 46 pass, 17 fail (defects D2–D6) |
| 2 | fresh, after the fixes | 63/63 |
| 3, 4, 5 | the same database as run 2, with the data of the earlier runs | 63/63 each. Tests isolate by identity and never truncate, so they also pass on a used database. |
| `verify` | fresh | 63/63, plus typecheck and unit tests; server and RAM disk removed |

### PostgreSQL acceptance tests (all PASS)

| File | Tests | Covers |
|---|---:|---|
| `ledger.test.ts` | 6 | Each journal kind against its contract lines; the deficit example; append-only history and guarded lifecycles; unbalanced journals refused at COMMIT; posting policy, floors, recognition keys; amount format |
| `roles.test.ts` | 7 | Ordinary runtime logins; no direct DML; purpose-restricted commands; unbound logins; forced RLS; pooled-connection identity; checked login binding |
| `payout.test.ts` | 8 | Full lifecycle with exact balances; cancel before and after dispatch commitment; hold expiry; idempotency; unknown transport outcome; epoch fence; pause |
| `concurrency.test.ts` | 7 | Concurrent reservations, same-key creation, dispatch commitment, dispatch racing cancellation, callback-vs-poller recognition, message redelivery, mixed load |
| `refunds.test.ts` | 4 | Released original and original payer only; concurrent refunds; budget returned once; contradiction blocks refunds |
| `settlement.test.ts` | 4 | Partial discharge keeps the residual; one receipt budget under concurrency; allocation replay; freeze while paused |
| `corporate.test.ts` | 4 | J17/J11/J12; maker/checker by person, digest, single use; expiry and changed invoices; finance logins limited to the corporate book |
| `exceptions.test.ts` | 6 | Amount mismatch, extra or unknown debits, fee above cap, contradiction, collection-fee deficit, unverified or wrong-asset evidence |
| `durability.test.ts` | 6 | COMMIT-loss proxy (lost before and after the server commits), outbox atomicity, serialization retry, terminated backend |
| `migrations.test.ts` | 5 | Checksums, concurrent re-runs, drift detection, migrator privileges, catalog security invariants |
| `contracts.test.ts` | 5 | Chart, journals, state machines and error codes equal `contracts/*.json`; illegal transitions refused |
| `model.test.ts` | 1 | 12 seeded sequences × 40 steps against an abstract model (base seed 20261203) |

## Defects found and fixed

The first execution found six kernel defects and one test defect.

- **No wrong posting was observed.** Every kernel defect made an operation fail and roll back.
- **Every test checks book integrity.** It recomputes the balances from the entries and checks floors and side totals.
- **The process-level failure in D5** concerned the client process, not the database.

| # | Where | Defect | Effect before the fix | Fix | Tests that caught it |
|---|---|---|---|---|---|
| D1 | `0001` `vr.check_balance_row`; `0002` `vr.post_journal` | A `CASE … THEN` inside an `IF` condition: PL/pgSQL ends the condition at the first `THEN` | The migrations did not parse; nothing could be installed | Parenthesised the `CASE` | `db:up` |
| D2 | `0002` `vr.external_debit_exception` | `text[] \|\| 'P100'`: the untyped literal was parsed as an array (22P02) | Every X01 path failed: amount mismatch, unknown or extra debit, fee above cap, collection-fee deficit, contradiction. The real debit was not recorded, nor was the perimeter frozen or an incident opened. | `array_append` | `exceptions` ×4, `ledger › deficit example`, `refunds › execution evidence after proven non-execution` |
| D3 | `0004` `vr.guard_monotonic` | One trigger function for two tables read `NEW.discharged_total` on `bank_receipt` rows. PL/pgSQL does not short-circuit `AND`. | Every receipt allocation failed (42703), so no J14 discharge was possible | Nested `IF` per table | `ledger › every journal kind …`, `model`, `settlement` ×3 |
| D4 | `0001` `vr.check_balance_row`, `0002` `vr.assert_journal_balanced` | SECURITY DEFINER trigger functions read under the owner's forced RLS, which shows only the *session login's* tenant. For a write outside a tenant session (a superuser), the account and entries were invisible. | Superuser writes failed with P0002 or a false "does not balance". Commands were unaffected. | Both are SECURITY INVOKER: they read as the writer. Inside a command that is still `vr_owner` scoped to the caller's tenant. PostgreSQL runs a deferred trigger as the role that queued it (checked on 18.7: session `postgres`, trigger ran as the definer's owner), so the deferred check also runs as `vr_owner`. | `ledger › history is append-only …`, `ledger › posting enforces kind policy …` |
| D5 | `modules/finance/kernel.ts` | A lost connection reaches a checked-out `pg` client twice: as the query's error and as an `error` event. Nobody listened to the event. | An uncaught exception crashed the Node process. The client's own mapping to `OutcomeUnknownError` / `KernelError` was correct. | A listener during checkout; the broken client is discarded | `durability` ×3 |
| D6 | `tests/postgres/migrations.test.ts` (test defect) | `node-pg` returns `name[]` unparsed, so the test measured string length | False failure. The grants were correct: a direct catalog query found no command shared by two groups. | Cast to `text[]`; the assertion now lists offending commands | `migrations › catalog security invariants hold` |
| D7 | `scripts/db.ts` (tooling) | Read the server version from the wrong column | Evidence showed `server_version: unknown` | `current_setting('server_version')` | — |

The first-run failing traces were retained during triage. The model test printed its seed and step sequence for D3, for example `seed 20261205, step 23 (accept > … > discharge)`.

### Migration checksums

The migrator pins these SHA-256 checksums in `vr_meta.schema_migrations` on first apply. The fixes changed 0001, 0002 and 0004 before any persistent database applied them.

| Version | SHA-256 |
|---|---|
| 0001_foundation | `ba136b94cae87f95b583c1100b14282496c799e2927bb6d38b1b64ca9ca02def` |
| 0002_ledger | `e747a2954fcdf0be87e54dbe3c4e2ef1159ba7926a0d298e315a4d94eec31b01` |
| 0003_payments | `8deb897e8168cc7322b52cef3ad6560c56e531f4108b4b7f4f087063e10f82d8` |
| 0004_settlement | `207f77f9ad22aaa4aa2d45dfd6737f72f9898c9d9a8d0b45030fda3a21b40aa4` |
| 0005_corporate | `9c548c240128617b5b269b44d508d00abc5183c84cd0616623ae63e1a7f40c94` |
| 0006_controls | `b6a6860e53588fb5bb7bcbaad3f4dfe359d2ac4fc2d7e49437fd406b669f8220` |
| 0007_security | `5e8b001a78d15e692c7cd2f4e54b956c5963469fca22e8fded63455bf48d08b5` |

## Holds by inspection, not by test

- **No live execution is possible.** `modules/`, `db/` and `scripts/` contain no network client (no `fetch`, `http`, `https` or similar). There is no provider adapter, no secret and no endpoint.
  - `authorize_send` returns the persisted payload; nothing transmits it.
  - The only socket code is the test-only COMMIT-loss proxy on `127.0.0.1`.
- **No secret is committed.** Database passwords are generated per run into `.tmp/pg.json` (mode 600, git-ignored). The superuser password file used by `initdb` lives on the RAM disk and is deleted right after use. `.env*` files are ignored.
- **The native engine touches only its own RAM disk.** It formats or detaches a disk only if all of these hold:
  - it is a virtual disk image of exactly 1 GiB;
  - it is either blank or carries this run's volume name.

  The device is validated as `/dev/diskN` before any `diskutil` call.

## How to reproduce

1. `npm ci`.
2. Get PostgreSQL 18 binaries outside the repository: a directory with `initdb`, `pg_ctl` and `postgres`. The run above used the npm package named in the environment table (see README).
3. `VR_PG_BIN=<that directory> npm run verify`. It:
   - runs the typecheck and unit tests;
   - starts a fresh server on `127.0.0.1:55432` with data on a RAM disk;
   - bootstraps and migrates;
   - runs every PostgreSQL test;
   - writes `.tmp/evidence/summary.json`, `unit.junit.xml` and `postgres.junit.xml`;
   - removes the server and the RAM disk, also on failure.
4. Without `VR_PG_BIN`, the same command uses Docker (`postgres:18-alpine`, data in tmpfs). That path has not been executed yet.
5. A model failure prints its seed and steps; `VR_MODEL_SEED=<n>` replays it.

## Not established

- **Independent review.** A qualified reviewer must review the journal and ownership fixtures (`contracts/*.json`, the ledger tests). The foundation requires this for acceptance.
- **Independent test oracle.** The tests and the kernel were written by the same author. Passing tests show that the kernel does what the tests expect, not that the expectations match the foundation.
- **The Docker engine and other platforms.** Everything ran on macOS arm64 with the native engine. The `postgres:18-alpine` path, Linux and CI were not run.
- **Invariant and failure traceability.** INV01–INV30 and the F-scenarios cannot be traced by number. Their texts (`data/registers.json`, `data/failure-matrix.json`) were not available. See [TRACEABILITY.md](TRACEABILITY.md).
- **Comparison with the foundation's reference artifacts.** These were not available:
  - reference SQL;
  - `contracts/evolution.schema.json`;
  - WASM/TLC results;
  - `reference/native_acceptance.py`.

  The contracts in `contracts/` were derived from the Markdown foundation only.
- **A retained failing unsafe-model counterexample.** None was produced. The model test checks the real kernel against a model; it does not run a deliberately unsafe variant.
- **Model coverage.** The model covers prefunds, payouts, cancellation, fees, settlement, discharge and freezes. It does not cover collections, refunds or exceptions; dedicated tests cover those.
- **Performance.** The concurrency tests prove exactness under contention (up to 40 concurrent commands), not throughput or latency. No load test was run.
- **Scope limits of this kernel:**
  - more than one execution attempt per order (fixed to generation 1);
  - shared funding pools across merchants (one perimeter and one servicing book per merchant tenant);
  - unfreezing a perimeter;
  - production resume (resume is a provisioning fixture);
  - servicing-book corrections (only reversal of an unpaid fee invoice exists);
  - per-account visibility filtering (the `visibility` column exists; RLS filters by tenant only);
  - read models or an API view surfacing `has_financial_exception`;
  - missing-order recovery;
  - backup and restore.
- **Not built:**
  - log or evidence redaction tooling;
  - CI;
  - an outbox publisher;
  - a fake provider (tests inject observations through `record_observation`);
  - trustworthy human authentication (persons are bound to database logins as fixtures).
