# Evidence report — P0 offline kernel

Date: 2026-12-05.
Repository state: the initial commit on `main`. There is no remote.

## Verdict

**P0 acceptance: NOT PASSED.** The kernel has never run against PostgreSQL.

- **Executed:**
  - the TypeScript typecheck (pass);
  - the 4 unit tests (pass).
- **Not run:**
  - bootstrap and migrations 0001–0007 (2,997 lines of SQL);
  - all 63 PostgreSQL acceptance tests.
- **What the typecheck proves:** the TypeScript is internally consistent.
- **What it does not prove:** anything about the SQL. No line of it has been parsed by a PostgreSQL server yet. Expect defects on the first run: syntax, privileges, lock behaviour and test expectations.

## Environment

| Item | Value |
|---|---|
| Node | v24.21.0 (TypeScript by type stripping) |
| npm | 11.19.0 |
| TypeScript | 5.9.3 |
| OS | macOS 15.7.2, arm64 |
| Docker | Client 29.8.0. The daemon is not running: `~/.docker/run/docker.sock` is absent. On start, Docker Desktop asks for its license to be accepted and exits otherwise. Accepting it is the owner's decision. |
| PostgreSQL | None. The target image `postgres:18-alpine` (pinned by tag, not by digest) was never started. |
| Dependencies | `pg` 8.23.1. Dev: `@types/node` 24.19.4, `@types/pg` 8.23.1, `typescript` 5.9.3. All are locked in `package-lock.json`. |

## Results

| Check | Command | Status | Detail |
|---|---|---|---|
| Typecheck | `npm run typecheck` | **PASS** | `tsc --noEmit` exit 0 over `db/`, `modules/`, `scripts/`, `tests/` |
| Unit tests | `npm run test:unit` | **PASS 4/4** | Money parsing and formatting. Statement building refuses injected parameter names. |
| Bootstrap + migrations 0001–0007 | `npm run db:up` | **NOT_RUN** | No PostgreSQL server |
| PostgreSQL acceptance tests | `npm run test:pg` | **NOT_RUN** | 63 tests in 12 files, listed below |
| Full verification | `npm run verify` | **NOT_RUN** | Would write `.tmp/evidence/summary.json` and the JUnit files. None exist. |

### PostgreSQL acceptance tests (all NOT_RUN)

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

### Migration checksums

The migrations were written but never applied. The migrator pins these SHA-256 checksums in `vr_meta.schema_migrations` on first apply.

| Version | SHA-256 |
|---|---|
| 0001_foundation | `4bef86c60deac0523555508b619d47e4a49439d21c3881ab852ffb28cff3bbef` |
| 0002_ledger | `5726c324b1258023246898aadea314e559fc159fc657337ecb9daa3f2f7cdc3f` |
| 0003_payments | `8deb897e8168cc7322b52cef3ad6560c56e531f4108b4b7f4f087063e10f82d8` |
| 0004_settlement | `2f216bc2f1a8bc6c89f3b26d65ed26e15d78508933a116b78a1fcbf32775a245` |
| 0005_corporate | `9c548c240128617b5b269b44d508d00abc5183c84cd0616623ae63e1a7f40c94` |
| 0006_controls | `b6a6860e53588fb5bb7bcbaad3f4dfe359d2ac4fc2d7e49437fd406b669f8220` |
| 0007_security | `5e8b001a78d15e692c7cd2f4e54b956c5963469fca22e8fded63455bf48d08b5` |

If the first run forces SQL fixes, these checksums change. That is expected before any database has applied them.

## Holds by inspection, not by test

- **No live execution is possible.** `modules/`, `db/` and `scripts/` contain no network client (no `fetch`, `http`, `https` or similar). There is no provider adapter, no secret and no endpoint.
  - `authorize_send` returns the persisted payload; nothing transmits it.
  - The only socket code is the test-only COMMIT-loss proxy on `127.0.0.1`.
- **No secret is committed.** Database passwords are generated per run into `.tmp/pg.json` (mode 600, git-ignored). `.env*` files are ignored.

## How to produce real evidence

1. Start Docker Desktop and accept its license. This is the owner's step.
2. Run `npm ci && npm run verify`. It:
   - starts a fresh container on `127.0.0.1:55432` with data in tmpfs;
   - bootstraps and migrates;
   - runs every test;
   - writes `.tmp/evidence/summary.json`, `unit.junit.xml` and `postgres.junit.xml`;
   - removes the container, also on failure.
3. Fix defects and re-run until it passes. Keep failing traces: the model test prints its seed and step sequence, and `VR_MODEL_SEED=<n>` replays it.
4. Replace the NOT_RUN rows above with the summary: result, PostgreSQL server version, test counts and checksums.
5. Have a qualified reviewer independently review the journal and ownership fixtures (`contracts/*.json`, the ledger tests). The foundation requires this for acceptance.

## Not established

- Any runtime behaviour of the SQL:
  - constraints, triggers, deferred balance checks;
  - forced RLS, grants, SECURITY DEFINER behaviour;
  - lock order, retries;
  - the migrator.
- That the 63 tests themselves are correct (their expectations are unverified).
- Whether any critical kernel defect exists. This is unknown until the first run.
- **Invariant and failure traceability.** INV01–INV30 and the F-scenarios cannot be traced by number. Their texts (`data/registers.json`, `data/failure-matrix.json`) were not available. See [TRACEABILITY.md](TRACEABILITY.md).
- **Comparison with the foundation's reference artifacts.** These were not available:
  - reference SQL;
  - `contracts/evolution.schema.json`;
  - WASM/TLC results;
  - `reference/native_acceptance.py`.

  The contracts in `contracts/` were derived from the Markdown foundation only.
- **A retained failing unsafe-model counterexample.** None was produced. The model test checks the real kernel against a model; it does not run a deliberately unsafe variant.
- **Model coverage.** The model covers prefunds, payouts, cancellation, fees, settlement, discharge and freezes. It does not cover collections, refunds or exceptions; dedicated tests cover those.
- Independent review of anything in this repository.
- **Scope limits of this kernel:**
  - more than one execution attempt per order (fixed to generation 1);
  - shared funding pools across merchants (one perimeter and one servicing book per merchant tenant);
  - unfreezing a perimeter;
  - production resume (resume is a provisioning fixture);
  - servicing-book corrections (only reversal of an unpaid fee invoice exists);
  - per-account visibility filtering (the `visibility` column exists; RLS filters by tenant only);
  - read models or an API view surfacing `has_financial_exception`;
  - missing-order recovery;
  - backup and restore;
  - load testing.
- **Not built:**
  - log or evidence redaction tooling;
  - CI;
  - an outbox publisher;
  - a fake provider (tests inject observations through `record_observation`);
  - trustworthy human authentication (persons are bound to database logins as fixtures).
