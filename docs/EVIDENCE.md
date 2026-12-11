# Evidence report — P0 offline kernel

Date: 2026-12-11.

Thirty-one increments were verified, each on a fresh PostgreSQL 18.7 server:

1. **First run:** commit `e365ea4` plus the fixes and the native engine described below. These were committed afterwards as `766ad05`.
2. **Second increment:** `766ad05` plus migration 0008 (restore from a backup), the unsafe variants and the test-harness changes. These were committed as `3de9e85`.
3. **Third increment:** `3de9e85` plus redaction of logs and evidence, SCRAM verifiers for role passwords and the hardened server logging. These were committed as `d9acf4e`.
4. **Fourth increment (CI):** `d9acf4e` plus the GitHub Actions workflow, the image pinned by digest and the provenance in `summary.json`, committed as `111ff34`. It ran with both engines: local binaries on macOS, and Docker on Linux in CI.
5. **Fifth increment (registry):** `f8813f5` plus migration 0009 (the party/account registry of ADR11), its tests and unsafe variants U19–U21, committed as `2a62200`.
6. **Sixth increment (corrections):** `ad64ff3` plus migration 0010 (servicing corrections), its tests, the journal kind R01 and unsafe variants U22–U24, committed as `d0f15cc`.
7. **Seventh increment (settlement destinations):** `ef67898` plus migration 0011 (settlement destinations allowlisted by two people), its tests and unsafe variants U25–U28, committed as `4f6848b`.
8. **Eighth increment (staff identities):** `84441b7` plus migration 0012 (merchant-facing logins read no login and no person), its tests and unsafe variants U29–U30, committed as `2f85a18`.
9. **Ninth increment (resume and unfreeze):** `b8454c1` plus migration 0013 (a paused tenant resumes, and a frozen perimeter opens, only on two people's approval), its tests and unsafe variants U31–U41, committed as `0d902db`.
10. **Tenth increment (count cash once):** `ea2272d` plus migration 0014 (a funding perimeter says what its account reference identifies, and one external account is one perimeter), its tests, an abstract model of a shared funding pool and unsafe variants U42–U44, committed as `25ae170`.
11. **Eleventh increment (destination cooling):** `5d2a388` plus migration 0015 (a settlement destination that replaces another takes effect only after the book's cooling period), its tests and unsafe variants U45–U47, committed as `3e65458`.
12. **Twelfth increment (payout review):** `fa7a6d7` plus migration 0016 (a payout of a high value, or to a beneficiary no checker has approved, waits for a person other than its maker to approve its instruction digest), its tests and unsafe variants U48–U56, committed as `6b8569d`.
13. **Thirteenth increment (payout velocity caps):** `77f4d55` plus migration 0017 (payouts that need no checker go out only within the book's velocity caps, and past a cap a payout waits for a checker), its tests and unsafe variants U57–U61, committed as `e8219d0`.
14. **Fourteenth increment (payout limit changes):** `e608d46` plus migration 0018 (a book's payout limits rise only when an operations person proposes them and a different person in finance approves, and one operations person lowers them at once), its tests and unsafe variants U62–U68, committed as `57cd2b8`.
15. **Fifteenth increment (notification delivery):** `54554ef` plus migration 0019 (the outbox's events reach the channels subscribed to them, signed and at least once, from the reconciliation worker, and one operations person disables a channel at once), its tests, the signing module and unsafe variants U69–U80, committed as `5d904fc`.
16. **Sixteenth increment (service identities):** `112e983` plus migration 0020 (gateway, evidence and reconciliation logins read no login and no person either), its tests and unsafe variants U81–U83, committed as `45f3ba1`.
17. **Seventeenth increment (payout caps per beneficiary):** `ed15160` plus migration 0021 (payouts that need no checker send one beneficiary at most the book's caps per beneficiary within the window, and past either cap a payout to it waits for a checker), its tests and unsafe variants U84–U88, committed as `765f258`.
18. **Eighteenth increment (API key scopes):** `508955d` plus migration 0022 (an api login holds the read, collection and payout scopes provisioning named, and payout only if named; each merchant command needs its scope, a login without read reads none of its tenant's rows, and scopes are only narrowed), its tests and unsafe variants U89–U99, committed as `53da218`.
19. **Nineteenth increment (payout checker scope):** `61980af` plus migration 0023 (approving a payout under review needs a checker scope apart from the payout scope, and only a person's login holds it), its tests and unsafe variants U100–U102, committed as `4e68789`.
20. **Twentieth increment (settlement batches):** `fc96a5b` plus migration 0024 (a merchant settlement is a batch that a finance maker proposes, a different person approves by its digest and operations commits once, exactly as approved; the batch is received only when every line is), its tests and unsafe variants U103–U109, committed as `375cc8b`.
21. **Twenty-first increment (checker rejection):** `f414a32` plus migration 0025 (a checker rejects, with a reason, a payout under review, which is released at once and never dispatched, or a settlement batch proposal, which is consumed with no batch; each is decided once, by a person other than its maker, on its exact digest), its tests and unsafe variants U110–U115, committed as `c3d2714`.
22. **Twenty-second increment (proposal rejection):** `24a2bd7` plus migration 0026 (a finance checker rejects, with a reason, any other proposal of the approval envelope, which is consumed and never takes effect), its tests and unsafe variants U116–U119, committed as `2afaca3`.
23. **Twenty-third increment (two people in the table of decisions):** `a4cd426` plus migration 0027 (the table of decisions on proposals of the approval envelope refuses one by the proposal's maker, whichever command or writer records it), its test and unsafe variants U120–U128, with U09, U22, U25, U31, U35, U105, U113 and U116 now held, committed as `fd41343`.
24. **Twenty-fourth increment (a maker withdraws their own proposal):** `809bc7b` plus migration 0028 (the maker of a proposal of the approval envelope withdraws it, with a reason, while no one has decided it; a rejection takes the tenant before its proposal, so a rejection of a resume no longer deadlocks with its approval), its tests and unsafe variants U129–U135, committed as `d4b1365`.
25. **Twenty-fifth increment (cancelling an approved batch):** `7267f9d` plus migration 0029 (one person in finance cancels an approved settlement batch, with a reason, before operations commits it; the batch is cancelled for good, nothing moved and nothing commits from it), its tests and unsafe variants U136–U144, committed as `0639f85`.
26. **Twenty-sixth increment (the authority epoch of a settlement batch):** `faa74df` plus migration 0030 (a settlement batch is approved and committed only under the authority epoch it was proposed under, so a batch restored from a backup settles nothing after the recovery; this fixes D28), its tests and unsafe variants U145–U148, committed as `3500835`.
27. **Twenty-seventh increment (the authority epoch of every proposal):** `e195ffe` plus migration 0031 (a correction, an invoice reversal, a settlement destination or a change of payout limits is approved only under the authority epoch it was proposed under, so one that was rejected or withdrawn after a backup is not approved once that backup is restored; the exposure of a resume or an unfreeze also names the settlement destination, the payout limits and the approved batches), its tests and unsafe variants U149–U163, committed as `06ddd95`.
28. **Twenty-eighth increment (receipts of settlements):** `e2b19ac` plus migration 0032 (during a recovery the receipt of a settlement committed after the backup rebuilds it under its original obligations and recognition keys, or freezes its perimeter if the backup does not hold it or cannot pay for it yet; a restored batch is not cancelled while its receipt may still come), its tests and unsafe variants U164–U179, committed as `d6c926d`.
29. **Twenty-ninth increment (what a restore turns on again):** `b515a6f` plus migration 0033 (after a recovery a tenant's notifications wait until two people have resumed it, and the exposure they approve also names the party roles behind each book, the api logins with their scopes and the notification channels; this fixes D31), its tests and unsafe variants U180–U194, committed as `964d486`.
30. **Thirtieth increment (announced access changes):** `da1efd1` plus migration 0034 (every version of a party role, and the binding and each narrowing of an api login, is an event for the tenants it concerns, and the registry records which login changed a role), its tests and unsafe variants U195–U208, committed as `34eb562`.
31. **Thirty-first increment (reconstruction of a missing order):** `b7cf658` plus migration 0035 (two people in finance reconstruct a payment that the backup lacks from its dispatch receipt and the merchant's records, under its original ids and recognition keys, and until then a debit of it waits and its perimeter stays frozen), its tests and unsafe variants U209–U237, committed as `730bd2f`.

The first three trees were uncommitted at the time of their runs. The fourth to thirty-first were committed before they ran, and their local `summary.json` names `111ff34`, `2a62200`, `d0f15cc`, `4f6848b`, `2f85a18`, `0d902db`, `25ae170`, `3e65458`, `6b8569d`, `e8219d0`, `57cd2b8`, `5d904fc`, `45f3ba1`, `765f258`, `53da218`, `4e68789`, `375cc8b`, `c3d2714`, `2afaca3`, `fd41343`, `d4b1365`, `0639f85`, `3500835`, `06ddd95`, `d6c926d`, `964d486`, `34eb562` and `730bd2f`, each with a clean tree. Since 2026-12-05 the repository has a private GitHub remote.

## Verdict

**Executable evidence: PASSED.** The full verification of the thirty-first increment passed on a fresh PostgreSQL 18.7 server with local binaries on macOS arm64. It covered:

- typecheck;
- 20 unit tests;
- bootstrap and migrations 0001–0035;
- all 183 PostgreSQL acceptance tests;
- 237 deliberately unsafe kernel variants, each with its expected outcome: 204 killed, 33 held ([UNSAFE-VARIANTS.md](UNSAFE-VARIANTS.md));
- the leak scan of its redacted logs and evidence: 7 files, no finding, and the canary came out redacted in all four places it was planted.

The fourth to thirtieth increments (68, 75, 81, 87, 89, 94, 97, 100, 104, 109, 114, 122, 122, 127, 132, 134, 138, 141, 143, 144, 149, 153, 156, 161, 166, 170 and 174 tests) also passed with the Docker container in CI on Linux x64. CI runs the thirty-first increment on its pull request with the Docker engine; that run had not finished when this report was written.

In the first run, after the fixes, five consecutive full runs passed 63/63.

**P0 acceptance per the foundation: NOT PASSED.** Passing tests is one criterion of several. These are still open:

- independent review of the journal and ownership fixtures by a qualified reviewer;
- traceability to INV01–INV30 and the F-scenarios.

The retained failing unsafe-model counterexample, still open after the first run, is now in place for this kernel (see "Unsafe variants" below).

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
| Server | Listens on `127.0.0.1:55432` only. scram-sha-256 authentication with passwords generated per run; roles are created from SCRAM verifiers, so no password reaches the server. Logs errors and warnings in UTC, without statement parameters. Data on a 1 GiB RAM disk (HFS+). Server and RAM disk are removed at the end of the run. |
| `postgres` binary | SHA-256 `5789058c715792c239d2c6986dbba5ea204d2b71e7782f26707453242faff86f`, as recorded in `summary.json` |
| Docker | Not used locally: Docker Desktop asks for its license to be accepted, and that is the owner's decision. The Docker engine ran in CI instead; see "CI run" below. |

## Results

| Check | Command | Status | Detail |
|---|---|---|---|
| Typecheck | `npm run typecheck` | **PASS** | `tsc --noEmit` exit 0 |
| Unit tests | `npm run test:unit` | **PASS 20/20** | Money parsing and formatting; statement building refuses injected parameter names; redaction, including a scan of the repository; SCRAM verifiers against the RFC 7677 example; the signature of notifications; an abstract model of a funding pool shared by several merchants. Outside `verify` the canary test is skipped. |
| Bootstrap + migrations 0001–0035 | `npm run db:up` | **PASS** | Applied on a fresh server as `vr_migrator`. The catalog checks in 0007, 0012, 0020, 0022, 0023, 0024, 0025, 0026, 0027, 0028, 0029 and 0035 passed. |
| PostgreSQL acceptance tests | `npm run test:pg` | **PASS 183/183** | 36 files, about 112 s. Outside `verify` the canary test is skipped. |
| Unsafe variants | `npm run unsafe` | **PASS: 237/237 as expected** | 204 killed, 33 held, about 386 s. Each variant runs in its own disposable copy of the database. |
| Leak scan | part of `npm run verify` | **PASS: 0 findings** | 7 files: `summary.json`, `verify.log`, both JUnit reports, `postgres-server.log`, `unsafe-variants.json` and `docs/UNSAFE-VARIANTS.md`. The canary came out redacted in `verify.log`, both JUnit reports and `postgres-server.log`. |
| Full verification | `VR_PG_BIN=<bin> npm run verify` | **PASSED** | `.tmp/evidence/summary.json` generated 2026-12-11T19:39:13Z for commit `730bd2f`, clean tree: unit 20/0/0, postgres 183/0/0 (tests/failures/skipped), 237 unsafe variants as expected, redaction 0 findings. The database was removed afterwards. Earlier increments: 2026-12-05T07:47:37Z (unit 4/0/0, postgres 63/0/0), 2026-12-05T08:55:10Z (unit 4/0/0, postgres 65/0/0, 18 variants), 2026-12-05T09:46:38Z (unit 14/0/0, postgres 68/0/0, 18 variants, 0 findings), 2026-12-05T10:17:35Z (commit `111ff34`, clean tree: unit 14/0/0, postgres 68/0/0, 18 variants, 0 findings), 2026-12-05T10:57:47Z (commit `2a62200`, clean tree: unit 14/0/0, postgres 75/0/0, 21 variants, 0 findings), 2026-12-05T11:29:03Z (commit `d0f15cc`, clean tree: unit 14/0/0, postgres 81/0/0, 24 variants, 0 findings), 2026-12-05T12:35:39Z (commit `4f6848b`, clean tree: unit 14/0/0, postgres 87/0/0, 28 variants, 0 findings), 2026-12-05T21:18:55Z (commit `2f85a18`, clean tree: unit 14/0/0, postgres 89/0/0, 30 variants, 0 findings), 2026-12-05T22:29:26Z (commit `0d902db`, clean tree: unit 14/0/0, postgres 94/0/0, 41 variants, 0 findings), 2026-12-05T22:58:43Z (commit `25ae170`, clean tree: unit 16/0/0, postgres 97/0/0, 44 variants, 0 findings), 2026-12-05T23:28:58Z (commit `3e65458`, clean tree: unit 16/0/0, postgres 100/0/0, 47 variants, 0 findings), 2026-12-06T08:11:49Z (commit `6b8569d`, clean tree: unit 16/0/0, postgres 104/0/0, 56 variants, 0 findings), 2026-12-06T08:55:35Z (commit `e8219d0`, clean tree: unit 16/0/0, postgres 109/0/0, 61 variants, 0 findings), 2026-12-06T13:06:57Z (commit `57cd2b8`, clean tree: unit 16/0/0, postgres 114/0/0, 68 variants, 0 findings), 2026-12-06T14:12:47Z (commit `5d904fc`, clean tree: unit 20/0/0, postgres 122/0/0, 80 variants, 0 findings), 2026-12-06T15:28:43Z (commit `45f3ba1`, clean tree: unit 20/0/0, postgres 122/0/0, 83 variants, 0 findings), 2026-12-06T16:21:31Z (commit `765f258`, clean tree: unit 20/0/0, postgres 127/0/0, 88 variants, 0 findings), 2026-12-06T17:40:02Z (commit `53da218`, clean tree: unit 20/0/0, postgres 132/0/0, 99 variants, 0 findings), 2026-12-06T18:31:12Z (commit `4e68789`, clean tree: unit 20/0/0, postgres 134/0/0, 102 variants, 0 findings), 2026-12-06T19:36:07Z (commit `375cc8b`, clean tree: unit 20/0/0, postgres 138/0/0, 109 variants, 0 findings), 2026-12-06T20:15:50Z (commit `c3d2714`, clean tree: unit 20/0/0, postgres 141/0/0, 115 variants, 0 findings), 2026-12-09T01:42:08Z (commit `2afaca3`, clean tree: unit 20/0/0, postgres 143/0/0, 119 variants, 0 findings), 2026-12-09T02:20:30Z (commit `fd41343`, clean tree: unit 20/0/0, postgres 144/0/0, 128 variants, 0 findings), 2026-12-09T03:08:10Z (commit `d4b1365`, clean tree: unit 20/0/0, postgres 149/0/0, 135 variants, 0 findings), 2026-12-11T13:38:24Z (commit `0639f85`, clean tree: unit 20/0/0, postgres 153/0/0, 144 variants, 0 findings), 2026-12-11T14:03:37Z (commit `3500835`, clean tree: unit 20/0/0, postgres 156/0/0, 148 variants, 0 findings), 2026-12-11T14:43:08Z (commit `06ddd95`, clean tree: unit 20/0/0, postgres 161/0/0, 163 variants, 0 findings), 2026-12-11T15:57:43Z (commit `d6c926d`, clean tree: unit 20/0/0, postgres 166/0/0, 179 variants, 0 findings), 2026-12-11T16:54:34Z (commit `964d486`, clean tree: unit 20/0/0, postgres 170/0/0, 194 variants, 0 findings) and 2026-12-11T18:13:37Z (commit `34eb562`, clean tree: unit 20/0/0, postgres 174/0/0, 208 variants, 0 findings). |
| Full verification in CI | `npm run verify` in `.github/workflows/verify.yml` (Docker engine) | **PASSED** (fourth to thirtieth increments) | Thirtieth increment: GitHub Actions on Linux x64, finished 2026-12-11T18:26:07Z: unit 20/0/0, postgres 174/0/0, 208 unsafe variants as expected, redaction 0 findings. Twenty-ninth increment, finished 2026-12-11T17:07:10Z: unit 20/0/0, postgres 170/0/0, 194 unsafe variants as expected, redaction 0 findings. Twenty-eighth increment, finished 2026-12-11T16:07:16Z: unit 20/0/0, postgres 166/0/0, 179 unsafe variants as expected, redaction 0 findings. Twenty-seventh increment, finished 2026-12-11T14:52:03Z: unit 20/0/0, postgres 161/0/0, 163 unsafe variants as expected, redaction 0 findings. Twenty-sixth increment, finished 2026-12-11T14:12:58Z: unit 20/0/0, postgres 156/0/0, 148 unsafe variants as expected, redaction 0 findings. Twenty-fifth increment, finished 2026-12-11T13:47:02Z: unit 20/0/0, postgres 153/0/0, 144 unsafe variants as expected, redaction 0 findings. Twenty-fourth increment, finished 2026-12-09T03:16:57Z: unit 20/0/0, postgres 149/0/0, 135 unsafe variants as expected, redaction 0 findings. Twenty-third increment, finished 2026-12-09T02:26:22Z: unit 20/0/0, postgres 144/0/0, 128 unsafe variants as expected, redaction 0 findings. Twenty-second increment, finished 2026-12-09T01:50:05Z: unit 20/0/0, postgres 143/0/0, 119 unsafe variants as expected, redaction 0 findings. Twenty-first increment, finished 2026-12-06T20:22:42Z: unit 20/0/0, postgres 141/0/0, 115 unsafe variants as expected, redaction 0 findings. Twentieth increment, finished 2026-12-06T19:43:06Z: unit 20/0/0, postgres 138/0/0, 109 unsafe variants as expected, redaction 0 findings. Nineteenth increment, finished 2026-12-06T18:38:15Z: unit 20/0/0, postgres 134/0/0, 102 unsafe variants as expected, redaction 0 findings. Eighteenth increment, finished 2026-12-06T17:47:00Z: unit 20/0/0, postgres 132/0/0, 99 unsafe variants as expected, redaction 0 findings. Seventeenth increment, finished 2026-12-06T16:26:20Z: unit 20/0/0, postgres 127/0/0, 88 unsafe variants as expected, redaction 0 findings. Sixteenth increment, finished 2026-12-06T15:33:38Z: unit 20/0/0, postgres 122/0/0, 83 unsafe variants as expected, redaction 0 findings. Fifteenth increment, finished 2026-12-06T14:22:32Z: unit 20/0/0, postgres 122/0/0, 80 unsafe variants as expected, redaction 0 findings. Fourteenth increment, finished 2026-12-06T13:19:58Z: unit 16/0/0, postgres 114/0/0, 68 unsafe variants as expected, redaction 0 findings. Thirteenth increment, finished 2026-12-06T09:02:29Z: unit 16/0/0, postgres 109/0/0, 61 unsafe variants as expected, redaction 0 findings. Twelfth increment, finished 2026-12-06T08:17:44Z: unit 16/0/0, postgres 104/0/0, 56 unsafe variants as expected, redaction 0 findings. Eleventh increment, finished 2026-12-05T23:34:43Z: unit 16/0/0, postgres 100/0/0, 47 unsafe variants as expected, redaction 0 findings. Tenth increment, finished 2026-12-05T23:03:25Z: unit 16/0/0, postgres 97/0/0, 44 unsafe variants as expected, redaction 0 findings. Ninth increment, finished 2026-12-05T22:37:58Z: unit 14/0/0, postgres 94/0/0, 41 unsafe variants as expected, redaction 0 findings. Eighth increment, finished 2026-12-05T21:25:52Z: unit 14/0/0, postgres 89/0/0, 30 unsafe variants as expected, redaction 0 findings. Seventh increment: GitHub Actions on Linux x64, finished 2026-12-05T12:41:26Z: unit 14/0/0, postgres 87/0/0, 28 unsafe variants as expected, redaction 0 findings. Sixth increment, finished 2026-12-05T11:32:51Z: unit 14/0/0, postgres 81/0/0, 24 unsafe variants as expected, redaction 0 findings. Fifth increment, finished 2026-12-05T11:06:51Z: unit 14/0/0, postgres 75/0/0, 21 unsafe variants as expected, redaction 0 findings. Fourth increment, finished 2026-12-05T10:19:51Z: unit 14/0/0, postgres 68/0/0, 18 unsafe variants as expected, redaction 0 findings. The container was removed afterwards. The run on `main` after the merge, finished 2026-12-05T10:22:44Z, gave the same results, and so did the runs on `main` after the merges of the eighteenth to thirtieth increments. See "CI run" below. |

### Run history

| Run | Database | Result |
|---|---|---|
| First `db:up` | fresh | Migration 0001 failed to parse (defect D1). After the fix, 0002 failed the same way. |
| 1 | fresh | 46 pass, 17 fail (defects D2–D6) |
| 2 | fresh, after the fixes | 63/63 |
| 3, 4, 5 | the same database as run 2, with the data of the earlier runs | 63/63 each. Tests isolate by identity and never truncate, so they also pass on a used database. |
| `verify` | fresh | 63/63, plus typecheck and unit tests; server and RAM disk removed |
| Second increment: `test:pg` | the development server | 65/65 |
| Second increment: `npm run unsafe` | the development server | 18 variants as expected |
| Second increment: `verify --keep` | fresh | PASSED. The server was kept for inspection, then removed with `node scripts/db.ts down`. |
| Second increment: `verify` | fresh | PASSED: 65/65 and 18 variants as expected, plus typecheck and unit tests; server and RAM disk removed |
| Third increment: unit tests | none | 13 passed at their first run; the canary test was skipped, as it is outside `verify` |
| Third increment: `verify --keep` | fresh | PASSED, 0 findings. With the server kept, an independent search of every evidence file found neither of the run's two passwords, no home-directory or temp-directory path, no raw canary and no SCRAM verifier. It also showed server log times in the machine's time zone, so the server now logs in UTC. |
| Third increment: negative check | the development server (`verify --reuse`) | A secret assignment appended to `docs/UNSAFE-VARIANTS.md` made the run fail: `unredacted assigned-secret in docs/UNSAFE-VARIANTS.md:329`, `summary.json` result FAILED, exit 1. The file was then restored. |
| Third increment: `verify` | fresh | PASSED: 68/68, 14 unit tests, 18 variants as expected, 0 findings; server and RAM disk removed |
| Third increment: `verify` after the documentation | fresh | FAILED at the unit tests: the repository scan reported a home-directory path in the new text of this report, a bare `Users` directory prefix in backticks. The pattern now requires a user name after the prefix, and the sentence was reworded. |
| Third increment: `verify`, final | fresh | PASSED: 68/68, 14 unit tests, 18 variants as expected, 0 findings; server and RAM disk removed |
| Fourth increment: `verify` | fresh | PASSED on commit `111ff34` with a clean tree: 68/68, 14 unit tests, 18 variants as expected, 0 findings; server and RAM disk removed |
| Fourth increment: CI, Docker engine | fresh container | PASSED at its first attempt, the engine's first execution: 68/68, 14 unit tests, 18 variants as expected, 0 findings; container removed |
| Fourth increment: CI on `main` after the merge | fresh container | PASSED on merge commit `a58a3eb`, the same tree: 68/68, 14 unit tests, 18 variants as expected, 0 findings; container removed |
| Fifth increment: `test:pg` | the development server | 75 tests: 74 passed, and the canary test was skipped as it is outside `verify` |
| Fifth increment: `npm run unsafe -- --write-doc` | the development server, recreated after the role-change lock became FOR NO KEY UPDATE | 21 variants as expected |
| Fifth increment: `verify` | fresh | PASSED on the uncommitted tree: 75/75, 14 unit tests, 21 variants as expected, 0 findings; server and RAM disk removed |
| Fifth increment: `verify` | fresh | PASSED on commit `2a62200` with a clean tree: 75/75, 14 unit tests, 21 variants as expected, 0 findings; server and RAM disk removed |
| Fifth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | All as expected. The two documents are identical, and both differ from the committed one in U10's counterexample (D15). |
| Fifth increment: CI, Docker engine | fresh container | PASSED on the pull request: 75/75, 14 unit tests, 21 variants as expected, 0 findings; container removed |
| Sixth increment: `corrections` and `ledger` tests | the development server | 12/12 at their first run |
| Sixth increment: `test:pg` | the development server | 81 tests: 80 passed, and the canary test was skipped as it is outside `verify` |
| Sixth increment: `npm run unsafe` | the development server | 24 variants as expected at their first run; U22–U24 killed because the weakened command succeeded |
| Sixth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | All as expected; identical documents, committed with the code |
| Sixth increment: `verify` | fresh | PASSED on commit `d0f15cc` with a clean tree: 81/81, 14 unit tests, 24 variants as expected, 0 findings; server and RAM disk removed |
| Sixth increment: CI, Docker engine | fresh container | PASSED on the pull request: 81/81, 14 unit tests, 24 variants as expected, 0 findings; container removed |
| Seventh increment: the tests whose settlement calls changed, with `migrations`, `contracts`, `corrections` and `corporate` | the development server | 45/45 at their first run |
| Seventh increment: `destinations` tests | the development server | 6/6 at their first run |
| Seventh increment: `npm run unsafe` | the development server | 28 variants as expected at their first run; U25–U28 killed because the weakened command succeeded |
| Seventh increment: `test:unit` and `test:pg` | none (unit tests); the development server (PostgreSQL tests) | 14 unit tests: 13 passed; 87 tests: 86 passed. In each, the canary test was skipped, as it is outside `verify`. |
| Seventh increment: `npm run unsafe -- --write-doc` | fresh | All as expected. The document only gained U25–U28: every earlier counterexample, U10's included, came out unchanged. Committed with the code. |
| Seventh increment: `verify` | fresh | PASSED on commit `4f6848b` with a clean tree: 87/87, 14 unit tests, 28 variants as expected, 0 findings; server and RAM disk removed |
| Seventh increment: CI, Docker engine | fresh container | PASSED on the pull request: 87/87, 14 unit tests, 28 variants as expected, 0 findings; container removed |
| Eighth increment: `identities` tests | the development server | 2/2 at their first run |
| Eighth increment: the tests that read kernel tables as merchant logins (`roles`, `destinations`, `corrections`, `registry`), with `migrations` and `identities` | the development server | 33 tests: 32 passed. The new catalog invariant in `migrations` failed with 42P01 (D16); after the fix, `migrations` and `identities` passed 7/7. |
| Eighth increment: `npm run unsafe` | the development server | 30 variants as expected at their first run; U29 and U30 killed by the search of everything a merchant login reads |
| Eighth increment: `test:unit` and `test:pg` | none (unit tests); the development server (PostgreSQL tests) | 14 unit tests: 13 passed; 89 tests: 88 passed. In each, the canary test was skipped, as it is outside `verify`. |
| Eighth increment: `npm run unsafe -- --write-doc`, three times | fresh, each time | All as expected. The first document listed U29's and U30's leaks in the order the database returned them, which another run did not repeat (D17). After the fix the document only gained U29–U30 over the seventh increment's; it was committed with the code, and a run on another fresh server reproduced it exactly. |
| Eighth increment: `verify` | fresh | PASSED on commit `2f85a18` with a clean tree: 89/89, 14 unit tests, 30 variants as expected, 0 findings; server and RAM disk removed |
| Eighth increment: CI, Docker engine | fresh container | PASSED on the pull request: 89/89, 14 unit tests, 30 variants as expected, 0 findings; container removed |
| Ninth increment: `test:pg` | the development server | The first full run failed one `ledger` test: it expected the state guard to refuse a superuser moving a frozen book back to OPEN, and 0013 makes FROZEN → OPEN a transition. That test and `payout`'s expectations for a pause while paused changed with the design (see "Ninth increment" below). After that, 94 tests: 93 passed, and the canary test was skipped as it is outside `verify`. |
| Ninth increment: `npm run unsafe` | the development server | 41 variants as expected. U40 was written for the part of the race test where an approval must wait for a recovery being declared. Its probe fails earlier, in the part where a recovery is declared during a resume: without the lock, that recovery does not wait either (see "Resume and unfreeze"). |
| Ninth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | All as expected. In the first document U36 and U39 were killed at an earlier assertion than their guard's: an older approval was refused as stale (VR412), so the counterexample did not show the weakened command succeeding. The assertions about the deficit and the open recovery now come first. In the second document both counterexamples show the weakened command succeeding. Of the earlier counterexamples only two changed: U15 now edits `approve_resume`, whose result also names the recorded change, and U29 also finds the operations person and login that proposed a resume, as the identities test now resumes the tenant. Committed with the code. |
| Ninth increment: `verify` | fresh | PASSED on commit `0d902db` with a clean tree: 94/94, 14 unit tests, 41 variants as expected, 0 findings; server and RAM disk removed |
| Ninth increment: CI, Docker engine | fresh container | PASSED on the pull request: 94/94, 14 unit tests, 41 variants as expected, 0 findings; container removed |
| Tenth increment: pool model (unit) | none | The first run failed in the safe model (D18). After the fix, 200 seeded runs passed, then 3,000, and the unsafe model produced its counterexample in both. |
| Tenth increment: `backing` and `registry` tests | the development server | 10/10 at their first run |
| Tenth increment: `npm run unsafe` | the development server | 44 variants as expected at their first run. U42 and U44 were killed because the weakened command succeeded; U43 was held by the table constraint. |
| Tenth increment: `test:unit` and `test:pg` | none (unit tests); the development server (PostgreSQL tests) | 16 unit tests: 15 passed; 97 tests: 96 passed. In each, the canary test was skipped, as it is outside `verify`. |
| Tenth increment: `npm run unsafe -- --write-doc` | fresh | All as expected. The document only gained U42–U44; every earlier counterexample came out unchanged. Committed with the code. |
| Tenth increment: `verify` | fresh | PASSED on commit `25ae170` with a clean tree: 97/97, 16 unit tests, 44 variants as expected, 0 findings; server and RAM disk removed |
| Tenth increment: CI, Docker engine | fresh container | PASSED on the pull request: 97/97, 16 unit tests, 44 variants as expected, 0 findings; container removed |
| Eleventh increment: `cooling`, `destinations` and `identities` tests | the development server | 11/11 at their first run |
| Eleventh increment: `test:unit` and `test:pg` | none (unit tests); the development server (PostgreSQL tests) | 16 unit tests: 15 passed; 100 tests: 99 passed. In each, the canary test was skipped, as it is outside `verify`. |
| Eleventh increment: `npm run unsafe -- --write-doc` | fresh | 47 variants as expected at their first run. U45 and U47 were killed because the weakened settlement succeeded, U46 because the replacement waited 1 second instead of the book's 86,400. The document gained U45–U47. The counterexamples of U25, U26 and U28 now show the approval's two new fields, `cooling_seconds` and `usable_from`; every other counterexample came out unchanged. Committed with the code. |
| Eleventh increment: `verify` | fresh | PASSED on commit `3e65458` with a clean tree: 100/100, 16 unit tests, 47 variants as expected, 0 findings; server and RAM disk removed |
| Eleventh increment: CI, Docker engine | fresh container | PASSED on the pull request: 100/100, 16 unit tests, 47 variants as expected, 0 findings; container removed |
| Twelfth increment: `review` and `identities` tests | the development server | 6/6 at their first run |
| Twelfth increment: `approve_payout` | none | Before the variants ran, the command gained a handler that reports its table's two constraints as the refusals they back (VR428, VR401), so that a missing check in the command meets the same refusal (see "Twelfth increment" below). |
| Twelfth increment: `test:unit` and `test:pg` | none (unit tests); the development server (PostgreSQL tests) | With the handler: 16 unit tests: 15 passed; 104 tests: 103 passed. In each, the canary test was skipped, as it is outside `verify`. |
| Twelfth increment: `npm run unsafe -- --write-doc` | fresh | 56 variants as expected at their first run. U48 and U51–U53 were killed because the weakened command succeeded, U54–U56 because a payout came out without the review it needs. U49 and U50 were held by the table constraints. The document gained U48–U56. The counterexamples of U05 and U44 now show `accept_payout`'s new field, `"review":null`; every other counterexample came out unchanged. Committed with the code. |
| Twelfth increment: `verify` | fresh | PASSED on commit `6b8569d` with a clean tree: 104/104, 16 unit tests, 56 variants as expected, 0 findings; server and RAM disk removed |
| Twelfth increment: CI, Docker engine | fresh container | PASSED on the pull request: 104/104, 16 unit tests, 56 variants as expected, 0 findings; container removed |
| Thirteenth increment: `velocity`, `review` and `identities` tests | the development server | 11/11 at their first run |
| Thirteenth increment: `npm run unsafe` | the development server | 61 variants as expected at their first run. U57–U61 were each killed by their probe's check that a payout past a cap needs a checker: the review came back null instead of `over_velocity`. |
| Thirteenth increment: `test:pg` | the development server | 109 tests: 108 passed; the canary test was skipped, as it is outside `verify`. |
| Thirteenth increment: `npm run unsafe -- --write-doc`, then `test:unit` | fresh (variants); none (unit tests) | 61 variants as expected. The document gained U57–U61. The counterexamples of U54–U56 now show the review's new field, `over_velocity: false`; every other counterexample came out unchanged. Committed with the code. 16 unit tests: 15 passed, the canary skipped. |
| Thirteenth increment: `verify` | fresh | PASSED on commit `e8219d0` with a clean tree: 109/109, 16 unit tests, 61 variants as expected, 0 findings; server and RAM disk removed |
| Thirteenth increment: CI, Docker engine | fresh container | PASSED on the pull request: 109/109, 16 unit tests, 61 variants as expected, 0 findings; container removed |
| Fourteenth increment: `limits` tests | the development server | 5/5 at their first run |
| Fourteenth increment: `migrations`, `velocity`, `review`, `identities` and `cooling` tests | the development server | 15 of 19 passed at their first run against 0018. Three older assertions expected the book guard's refusal, "immutable columns", of a superuser's bare update of a limit, which now meets the recorded-change trigger instead (VR500); the identity test's list of narrowed tables lacked the new record of changes. Both were changed with the kernel (see "Fourteenth increment" below). |
| Fourteenth increment: `test:pg` | the development server | 114 tests: 113 passed; the canary test was skipped, as it is outside `verify`. |
| Fourteenth increment: `npm run unsafe` | the development server | 68 variants as expected at their first run. U64–U67 were killed because the weakened command or trigger let through a change their probe expects refused, U68 because a merchant login found the checker's login and person in the record of changes. U62 and U63 were held by the record's table constraints. |
| Fourteenth increment: `npm run unsafe -- --write-doc`, then `test:unit` | fresh (variants); none (unit tests) | 68 variants as expected. The document gained U62–U68; every other counterexample came out unchanged. U67's counterexample first showed the database driver's whole result object; its probe now returns the rows updated and the statement, and the document was generated again on a fresh server. Committed with the code. 16 unit tests: 15 passed, the canary skipped. |
| Fourteenth increment: `verify` | fresh | PASSED on commit `57cd2b8` with a clean tree: 114/114, 16 unit tests, 68 variants as expected, 0 findings; server and RAM disk removed |
| Fourteenth increment: CI, Docker engine | fresh container | PASSED on the pull request: 114/114, 16 unit tests, 68 variants as expected, 0 findings; container removed |
| Fifteenth increment: `notifications` tests | the development server | 7/7 at their first run, against migration 0019 at its first apply |
| Fifteenth increment: `contracts`, `identities` and `roles` tests | the development server | 15/15 at their first run against 0019 |
| Fifteenth increment: `test:unit` and `test:pg` | none (unit tests); the development server (PostgreSQL tests) | 20 unit tests: 19 passed, the canary skipped; the `signature` tests passed 4/4 at their first run. 122 tests: 120 passed; the canary test was skipped. One older assertion failed: `ledger › history is append-only …` expected the outbox's trigger to refuse a plain `TRUNCATE vr.outbox` (VR500), and PostgreSQL now refuses it first, because deliveries reference the outbox (0A000). The test was changed with the kernel (see "Fifteenth increment" below); the `ledger` tests then passed 6/6. |
| Fifteenth increment: `npm run unsafe -- --write-doc` | fresh | 80 variants as expected at their first run. U69–U78 were killed because a delivery was missing, sent to a disabled channel, claimed while held or before its backoff, rescheduled by a stale failure, left pending or sent again past its attempts, or because a private address or an internal name was accepted; U80 because a merchant login found the reconciliation worker's login in the attempts. U79 was held by row-level security. The document gained U69–U80; every other counterexample came out unchanged. Committed with the code. |
| Fifteenth increment: `test:unit` | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Fifteenth increment: `verify` | fresh | PASSED on commit `5d904fc` with a clean tree: 122/122, 20 unit tests, 80 variants as expected, 0 findings; server and RAM disk removed |
| Fifteenth increment: CI, Docker engine | fresh container | PASSED on the pull request: 122/122, 20 unit tests, 80 variants as expected, 0 findings; container removed |
| Sixteenth increment: `identities` and `migrations` tests | the development server | 7/7 at their first run, against migration 0020 at its first apply |
| Sixteenth increment: `test:unit` and `test:pg` | none (unit tests); the development server (PostgreSQL tests) | 20 unit tests: 19 passed; 122 tests: 121 passed. In each, the canary test was skipped, as it is outside `verify`. |
| Sixteenth increment: `npm run unsafe -- --write-doc` | fresh | 83 variants as expected at their first run. U81–U83 were killed because the search of everything a gateway, evidence or reconciliation login reads found the logins and persons that proposed an approval, checked a payout or disabled a channel. Besides U81–U83 and the identity probe's new name, the document differed from the committed one in the counterexamples of U72, U73, U76, U77 and U78, which held values of the run (D19). |
| Sixteenth increment: `notifications` and `identities` tests | the development server | 9/9 after the fix of D19 |
| Sixteenth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | All as expected; identical documents. Against the fifteenth increment's, the document gained U81–U83 and the identity probe's new name, and the counterexamples of U72, U73, U76, U77 and U78 now show channel names and attempts; every other counterexample came out unchanged. Committed with the code. |
| Sixteenth increment: `verify` | fresh | PASSED on commit `45f3ba1` with a clean tree: 122/122, 20 unit tests, 83 variants as expected, 0 findings; server and RAM disk removed |
| Sixteenth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Sixteenth increment: CI, Docker engine | fresh container | PASSED on the pull request: 122/122, 20 unit tests, 83 variants as expected, 0 findings; container removed |
| Seventeenth increment: `beneficiary-caps` tests | the development server | 5/5 at their first run, against migration 0021 at its first apply |
| Seventeenth increment: `test:pg` | the development server | 127 tests: 126 passed at their first run; the canary test was skipped, as it is outside `verify`. The changed `limits`, `velocity`, `review` and `identities` tests were among them. |
| Seventeenth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 88 variants as expected at their first run; identical documents. U84–U88 were killed as declared. Against the sixteenth increment's, the document gained U84–U88. The counterexamples of U54–U61 now also show `over_beneficiary_velocity: false` in the review their probes expected, and those of U64–U66 the seven limits; every other counterexample came out unchanged. Committed with the code. |
| Seventeenth increment: `verify` | fresh | PASSED on commit `765f258` with a clean tree: 127/127, 20 unit tests, 88 variants as expected, 0 findings; server and RAM disk removed |
| Seventeenth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Seventeenth increment: CI, Docker engine | fresh container | PASSED on the pull request: 127/127, 20 unit tests, 88 variants as expected, 0 findings; container removed |
| Eighteenth increment: `test:pg` | the development server | 127 tests: 126 passed at their first run against migration 0022 at its first apply, before the new tests; the canary test was skipped, as it is outside `verify`. The harness binds the api logins of those tests with every scope, as every api login had before 0022, and the `durability` test binds its own login so too. |
| Eighteenth increment: `scopes` and `migrations` tests | the development server | 10/10 at their first run. Typecheck then refused one possibly undefined row in the new file; fixed. The in-flight test then also counted the attempts, one under READ COMMITTED and two under REPEATABLE READ, and passed. |
| Eighteenth increment: `npm run unsafe -- --write-doc` | fresh, each time | Six runs. The first stopped at U95 with a syntax error after U89–U94 were killed as declared, and wrote no document (D20). The second reported U96 held where killed was declared: 97 of 98 as expected (D21). The third and fourth gave 99 as expected, 91 killed and 8 held, but their documents differed in one line (D22). The fifth and sixth gave 99 as expected and identical documents. Against `main`, the document gained U89–U99 and its new result line; no earlier counterexample changed. |
| Eighteenth increment: `verify` | fresh | PASSED on commit `53da218` with a clean tree: 132/132, 20 unit tests, 99 variants as expected, 0 findings; server and RAM disk removed |
| Eighteenth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Eighteenth increment: CI, Docker engine | fresh container | PASSED on the pull request: 132/132, 20 unit tests, 99 variants as expected, 0 findings; container removed |
| Nineteenth increment: `checker` and `scopes` tests | the development server | 7/7 at their first run against migration 0023 at its first apply. Before that run, the `scopes` tests expected the checker scope where a reading person approves, and bound their service logins with all but the checker scope. |
| Nineteenth increment: `test:pg` | the development server | 134 tests: 133 passed at their first run, the canary skipped as it is outside `verify`. Before that run, three tests that show a service login's approval refused expected the scope check's refusal (VR403, checker) in place of VR401, and the harness bound service logins with all but the checker scope. |
| Nineteenth increment: migration 0023 over earlier bindings | a server at 0022, by hand | Four api logins bound before 0023: a person's with collection, payout and read, a person's with read, and two service logins with payout. Applying 0023 gave the first the checker scope, recorded as `migrated`, and left the other three as they were; the binding's two scope triggers were enabled afterwards. No test repeats this. |
| Nineteenth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 102 variants as expected at their first run, 93 killed and 9 held; identical documents. U100 and U101 were killed and U102 held, as declared. Against `main`, the document gained U100–U102 and its new result line. U92's title, property, foundation and counterexample now name the checker scope, and U50's note the scope check that holds it; every other counterexample came out unchanged. Committed with the code. |
| Nineteenth increment: `verify` | fresh | PASSED on commit `4e68789` with a clean tree: 134/134, 20 unit tests, 102 variants as expected, 0 findings; server and RAM disk removed |
| Nineteenth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Nineteenth increment: CI, Docker engine | fresh container | PASSED on the pull request: 134/134, 20 unit tests, 102 variants as expected, 0 findings; container removed. The pull request was merged before this run finished; the run on `main` after the merge passed too. |
| Twentieth increment: `test:pg` | the development server | 138 tests at their first run: 130 passed, 7 failed, the canary skipped. The server had applied 0024 before the proposal's cooling check (D23) and a comment were added to the file. The migration tests and the restore exercise failed on that drift (3 tests), and the session-theft test got the superseded destination's refusal (VR412) in place of the cooling (VR423). Three new `batches` tests failed: one compared the error's whole message (D25), and two got P0002 from the batch check where the superuser edits a batch (D24). |
| Twentieth increment: `test:pg`, again | fresh | 136 passed, 1 failed, the canary skipped: the partial-receipt test expected VR500 where the state guard refuses RECEIVED → PARTIAL with VR412 (D26). After the fix `batches` passed 4/4 alone. |
| Twentieth increment: U27, U45 and U103–U109 alone | copies of the development server | The runner, called by a scratch script on these variants only: each as declared at its first run, eight killed and U107 held. |
| Twentieth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 109 variants as expected at their first run, 99 killed and 10 held; identical documents, about 146 s each. U103–U106, U108 and U109 were killed and U107 held, as declared. Against `main`, the document gained U103–U109 and its new result line. U27 and U45 name the batch commands, and U27 its new probe. The counterexamples of U27, U45 and U47 show a settlement as a batch, and U06's shows a query's command, row count and rows; every other counterexample came out unchanged. Committed with the code. |
| Twentieth increment: `verify` | fresh | PASSED on commit `375cc8b` with a clean tree: 138/138, 20 unit tests, 109 variants as expected, 0 findings; server and RAM disk removed |
| Twentieth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Twentieth increment: CI, Docker engine | fresh container | PASSED on the pull request: 138/138, 20 unit tests, 109 variants as expected, 0 findings; container removed. The run on `main` after the merge passed too. |
| Twenty-first increment: `test:pg` | the development server | The three new `rejection` tests passed at their first run against 0025. So did the changed `identities` tests with the suites they touch (`contracts`, `migrations`, `review`, `checker`, `batches`, `notifications`): 30/30. Then the full suite: 141 tests, 140 passed, the canary skipped. |
| Twenty-first increment: U110–U115 and their neighbours alone | copies of the development server | The runner, called by a scratch script on U110–U115 and on the variants that edit `approve_payout` and `approve_settlement_batch` (U49–U53, U92, U100, U105, U106): each as declared at its first run. U110, U111, U113 and U115 were killed, U112 and U114 held. U111's counterexample was the maker's key refused as the maker; the test then tried the reading key first. |
| Twenty-first increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 115 variants as expected at their first run, 103 killed and 12 held; identical documents, about 155 s each. U110, U111, U113 and U115 were killed and U112 and U114 held, as declared. Against `main`, the document gained U110–U115 and its new result line, and the counterexample of U30 one more login: the merchant's checker, which recorded the rejection's journal. Every other counterexample came out unchanged. Committed with the code. |
| Twenty-first increment: `verify` | fresh | PASSED on commit `c3d2714` with a clean tree: 141/141, 20 unit tests, 115 variants as expected, 0 findings; server and RAM disk removed |
| Twenty-first increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Twenty-first increment: CI, Docker engine | fresh container | PASSED on the pull request: 141/141, 20 unit tests, 115 variants as expected, 0 findings; container removed. The run on `main` after the merge passed too. |
| Twenty-second increment: `test:pg` | the development server | The two new `rejection` tests passed at their first run against 0026. So did the suites they touch (`migrations`, `contracts`, `identities`, `corrections`, `destinations`, `resume`, `limits`, `corporate`, `cooling`, `beneficiary-caps`, `batches`): 51/51. Then the full suite: 143 tests, 142 passed, the canary skipped. |
| Twenty-second increment: U116–U119 and their neighbours alone | copies of the development server | The runner, called by a scratch script on U116–U119 and on the variants that edit `reject_settlement_batch` (U113–U115): each as declared at its first run. U116 and U117 were killed, U118 and U119 held. |
| Twenty-second increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 119 variants as expected at their first run, 105 killed and 14 held; identical documents, about 165 s each. U116 and U117 were killed and U118 and U119 held, as declared. Against `main`, the document gained U116–U119, its new result line and the date of its generation; every other counterexample came out unchanged. Committed with the code. |
| Twenty-second increment: `verify` | fresh | PASSED on commit `2afaca3` with a clean tree: 143/143, 20 unit tests, 119 variants as expected, 0 findings; server and RAM disk removed |
| Twenty-second increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Twenty-second increment: CI, Docker engine | fresh container | PASSED on the pull request: 143/143, 20 unit tests, 119 variants as expected, 0 findings; container removed. The run on `main` after the merge passed too. |
| Twenty-third increment: `test:pg` | the development server | The new `rejection` test passed at its first run against 0027. Then the full suite: 144 tests, 143 passed, the canary skipped. |
| Twenty-third increment: the variants it changes, alone | copies of the development server | The runner, called by a scratch script on U09, U22, U25, U31, U35, U105, U113, U116, U63 and U120–U128: each as declared at its first run. The eight that let a command record a decision by the maker were held by the table, and U63 by the limit change's own constraint, as before. U120–U128 were killed. |
| Twenty-third increment: what a migration's data check reads | the development server, after the full suite | The superuser counted 48 decisions; `vr_migrator`, after `SET ROLE vr_owner` as migrations run, none. |
| Twenty-third increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 128 variants as expected at their first run, 106 killed and 22 held; identical documents, about 174 s each. Against `main`, U09, U22, U25, U31, U35, U105, U113 and U116 turned from killed to held, naming the table of decisions as the control that holds them, and the document gained U120–U128 and its new result line; every other counterexample came out unchanged. Committed with the code. |
| Twenty-third increment: `verify` | fresh | PASSED on commit `fd41343` with a clean tree: 144/144, 20 unit tests, 128 variants as expected, 0 findings; server and RAM disk removed |
| Twenty-third increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Twenty-third increment: CI, Docker engine | fresh container | PASSED on the pull request: 144/144, 20 unit tests, 128 variants as expected, 0 findings; container removed. The pull request was merged before the run finished; the run on `main` after the merge passed too. |
| Twenty-fourth increment: the deadlock, reproduced | the development server, on 0027 | A scratch test had a checker reject a resume proposal while a second person approved it. Through the kernel client the approval came back about a second late as the refusal of a consumed approval (VR409), and the server log showed `deadlock detected` before it: the client had retried the aborted approval. With the approver's retries off, three runs in three ended in `40P01 deadlock detected`, each after about 1 s. |
| Twenty-fourth increment: the new and changed suites | the development server, after 0028 | `withdrawal` and `rejection` together, at their first run: the five new tests passed, and one `rejection` test failed. It forged `WITHDRAWN` as an unknown decision, which 0028 makes known (see "Twenty-fourth increment" under "Defects found and fixed"). With `CANCELLED` forged instead, 11 of 11 passed. |
| Twenty-fourth increment: the variants it adds or changes, alone | copies of the development server | The runner, called by a scratch script on U113–U119, U127 and U128, which edit the re-created rejection commands, and on U129–U135: each as declared at its first run. U129, U131 and U132 were held, by the foreign key to the maker, the consumption's primary key and row-level security. U130 and U133–U135 were killed, U134 and U135 by `40P01 deadlock detected`. |
| Twenty-fourth increment: `test:pg` | fresh | 149 tests: 148 passed, the canary skipped, in about 80 s |
| Twenty-fourth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 135 variants as expected at their first run, 110 killed and 25 held; identical documents, 180 and 177 s. Against `main`, the document gained U129–U135 and its new result line; every other counterexample came out unchanged, including those of U113–U119, U127 and U128, which edit the re-created rejection commands. Committed with the code. |
| Twenty-fourth increment: `verify` | fresh | PASSED on commit `d4b1365` with a clean tree: 149/149, 20 unit tests, 135 variants as expected, 0 findings; server and RAM disk removed |
| Twenty-fourth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Twenty-fourth increment: CI, Docker engine | fresh container | PASSED on the pull request, before the merge, and on `main` after it: 149/149, 20 unit tests, 135 variants as expected, 0 findings; container removed. |
| Twenty-fifth increment: `db:up` | none | Failed at `initdb`: the operating system had cleaned part of the temporary directory that held the unpacked PostgreSQL binaries. They were unpacked again from the same npm package in the local cache; the SHA-256 of the tarball and of `postgres` are the ones recorded under "Environment". |
| Twenty-fifth increment: the new and changed suites | the development server, after 0029 | `cancellation`: 4 of 4 at its first run. `identities`, `contracts`, `migrations`, `withdrawal`, `limits`, `velocity`, `scopes` and `batches`: 37 of 37; the first has a cancelled batch in its busy tenant, and four now share one helper that waits for a lock. |
| Twenty-fifth increment: the variants it adds, alone, and U107 | copies of the development server | The runner, called by a scratch script on U136–U144 and on U107, which edits the re-created `commit_settlement`: each as declared at its first run. U136, U138, U139 and U141 were held, U137, U140 and U142–U144 killed. |
| Twenty-fifth increment: a batch in a restored backup | copies of the development server | A scratch test restored one backup twice, as the repository's exercise does. Batch A was approved before the backup and committed after it, B approved before it and cancelled after it, and C proposed before it and approved and committed after it. In the first copy A and B were APPROVED and C undecided. While the tenant was paused, a commit of A or B was refused (VR423). After two people had resumed it, over an exposure that names no batch, operations committed A and B, and C once a checker had approved it again: A and C a second time, B despite its cancellation (D28). In the second copy finance cancelled A and B and rejected C while the tenant was paused, and after the resume none of them could be committed. |
| Twenty-fifth increment: `test:pg` | fresh | 153 tests: 152 passed, the canary skipped, in about 85 s |
| Twenty-fifth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 144 variants as expected at their first run, 115 killed and 29 held; identical documents, 190 s each. Against `main`, the document gained U136–U144 and its new result line, and U98's counterexample now shows the message of the helper that four test files share; every other counterexample came out unchanged. Committed with the code. |
| Twenty-fifth increment: `verify` | fresh | PASSED on commit `0639f85` with a clean tree: 153/153, 20 unit tests, 144 variants as expected, 0 findings; server and RAM disk removed |
| Twenty-fifth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Twenty-fifth increment: CI, Docker engine | fresh container | PASSED on the pull request, before the merge, and on `main` after it: 153/153, 20 unit tests, 144 variants as expected, 0 findings; container removed. |
| Twenty-sixth increment: the new and changed suites | the development server, after 0030 | `recovery` and `batches`, with one new test each: 8 of 8 at their first run. Then `migrations`, with its new upgrade test, and `batches`: 11 of 11. With `NOT VALID` taken out of 0030 in a scratch edit, the upgrade test fails: the table constraint refuses the batches proposed before it. |
| Twenty-sixth increment: the variants it adds, alone, and those that edit the same commands | copies of the development server | The runner, called by a scratch script on U145–U148 and on U27, U45, U103–U107, U126, U136 and U137, which edit the re-created commands: each as declared at its first run. |
| Twenty-sixth increment: stops recorded after a backup | copies of the development server | A scratch test took a backup of a merchant with an approved settlement destination and three undecided proposals: a correction, a new settlement destination and a raise of the payout limits. On the primary, after the backup, a finance checker rejected the three, and operations revoked the destination. In the restored copy, after the recovery and a resume by two people, the three were undecided again and a second person could approve each, and a batch proposed, approved and committed anew settled to the revoked destination. This increment does not fix it; see "What it does not show" under "Restore exercise". |
| Twenty-sixth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 148 variants as expected at their first run, 119 killed and 29 held; identical documents, the second in 202 s. Against `main`, the document gained U145–U148 and its new result line; every other counterexample came out unchanged. Committed with the code. |
| Twenty-sixth increment: `test:pg` | fresh | 156 tests: 155 passed, the canary skipped, in about 86 s. After this run only the comment at the head of 0030 was reworded; `verify` ran on the committed file. |
| Twenty-sixth increment: `verify` | fresh | PASSED on commit `3500835` with a clean tree: 156/156, 20 unit tests, 148 variants as expected, 0 findings; server and RAM disk removed |
| Twenty-sixth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Twenty-sixth increment: CI, Docker engine | fresh container | PASSED on the pull request, before the merge, and on `main` after it: 156/156, 20 unit tests, 148 variants as expected, 0 findings; container removed. |
| Twenty-seventh increment: the tests of 0030, unchanged, against 0031 | the development server | 156 tests: 152 passed, the canary skipped and three failed, each on what 0031 changes: `batches`, which held that no other proposal names an epoch, and two tests of `resume`, which held the exposure to its earlier fields. The three were brought up to date. |
| Twenty-seventh increment: the new and changed suites | the development server, after 0031 | `epochs` 2, `resume` 6, `recovery` 4, `migrations` 7, `batches` 5, `rejection` 6 and `withdrawal` 5, all passed, the five new tests at their first run. With `NOT VALID` taken out of 0031 in a scratch edit, the upgrade test fails: the table constraint refuses the proposals made before it. With the times of the exposure written in the session's time zone, the new `resume` test fails: the checker's session computes another exposure than the maker's. |
| Twenty-seventh increment: the variants it adds, alone | copies of the development server | The runner, called by a scratch script on U149–U163: each killed at its first run. In the restore test U155 met another refusal: the restored tenant is paused, and a raise of limits needs an open one. Its probe became the `epochs` test, where the weakened command does approve the older raise; killed again. |
| Twenty-seventh increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 163 variants as expected in both runs, 134 killed and 29 held; identical documents, in 247 s and 251 s. Against `main`, the document gained U149–U163 and its new result line, and U37's counterexample, which shows an unfreeze proposal, now shows the new fields of its exposure; every other counterexample came out unchanged. Committed with the code. |
| Twenty-seventh increment: `test:pg` | fresh | 161 tests: 160 passed, the canary skipped, in about 92 s. |
| Twenty-seventh increment: `verify` | fresh | PASSED on commit `06ddd95` with a clean tree: 161/161, 20 unit tests, 163 variants as expected, 0 findings; server and RAM disk removed |
| Twenty-seventh increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Twenty-seventh increment: CI, Docker engine | fresh container | PASSED on the pull request, before the merge, and on `main` after it: 161/161, 20 unit tests, 163 variants as expected, 0 findings; container removed. |
| Twenty-eighth increment: the new suite | fresh | `settlement-receipts`: 4 of 4 at its first run, against the first text of 0032, and then the full suite. Re-reading that text found D29. The suite was then extended: two receipts that contradict each other, a second recovery, a batch edited while its receipt waits, an expired approval and a revoked destination. Two runs of the extended suite failed, each on a mistake in the test: it did not wait for the approval to expire, and its forged edit changed the total of a batch, which a table constraint refuses. Then 4 of 4. |
| Twenty-eighth increment: `npm run unsafe` | fresh | 179 variants as expected, 150 killed and 29 held, U164–U179 at their first run. |
| Twenty-eighth increment: `npm run unsafe -- --write-doc` | fresh, each time | Four runs in two pairs, 179 variants as expected in each, 150 killed and 29 held. The documents of the first pair differed in U174's counterexample (D30). After the fix those of the second pair are identical, in 267 s and 264 s. Against `main`, the document gained U164–U179 and its new result line; every other counterexample came out unchanged. Committed with the code. |
| Twenty-eighth increment: `test:pg` | fresh | 166 tests: 165 passed, the canary skipped, in about 95 s. Two earlier runs of the whole suite, before and after the fix of D29, gave the same result. |
| Twenty-eighth increment: `verify` | fresh | PASSED on commit `d6c926d` with a clean tree: 166/166, 20 unit tests, 179 variants as expected, 0 findings; server and RAM disk removed |
| Twenty-eighth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Twenty-eighth increment: CI, Docker engine | fresh container | PASSED on the pull request, before the merge, and on `main` after it: 166/166, 20 unit tests, 179 variants as expected, 0 findings; container removed. |
| Twenty-ninth increment: the changed test files | fresh | The first run against 0033 failed in five existing tests, as intended: four compare whole exposures or command results, which now say more, and one expected 0032 to be the last migration. They were brought up to date. Of the four new tests three passed at their first run. The one on the exposure failed on a mistake in the test: its merchant had no money, so the debit that was to freeze the perimeter became a deficit, which an unfreeze does not lift. With money in the book it passed, and `resume` and `recovery` then passed three times in a row. |
| Twenty-ninth increment: the new variants alone | fresh | U180–U194 killed at their first run, and ten older variants that edit the same functions as expected. In U190 the test stopped at a role that was not there instead of comparing it, so it now compares. |
| Twenty-ninth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 194 variants as expected in both runs, 165 killed and 29 held; identical documents, in 297 s and 307 s. Against `main`, the document gained U180–U194 and its new result line. The counterexamples of U37 and U175, which show an unfreeze proposal, now show the new fields of its exposure, and that of U97, which shows a narrowing, the ID of the login; every other counterexample came out unchanged. Committed with the code. |
| Twenty-ninth increment: `test:pg` | fresh | 170 tests: 169 passed, the canary skipped, in about 101 s. An earlier run of the whole suite, before the last change of a test, gave the same result. |
| Twenty-ninth increment: `verify` | fresh | PASSED on commit `964d486` with a clean tree: 170/170, 20 unit tests, 194 variants as expected, 0 findings; server and RAM disk removed |
| Twenty-ninth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Twenty-ninth increment: CI, Docker engine | fresh container | PASSED on the pull request, before the merge, and on `main` after it: 170/170, 20 unit tests, 194 variants as expected, 0 findings; container removed. |
| Thirtieth increment: the new and changed test files | the development server | The three tests of `access-events` passed at their first run, and so did `registry`, `contracts` and `scopes`: 21/21. `recovery` and `migrations`, run side by side, stopped because each copies the database, which needs it idle. One file at a time, the whole suite passed: 174 tests, 173 passed, the canary skipped, in about 104 s. |
| Thirtieth increment: the new variants alone | the development server, then fresh | The first run stopped at its control: a scratch test had filled the RAM disk. On a fresh server U195–U208 were killed at their first run, and six older variants on roles, creations and the exposure as before. The counterexamples of U207 and U208 said only that one command had not waited for the other, so the test now also compares who was told, and they show the tenant that is missed. U200 added the contract reference, which a revoked version does not have; it now adds the reason. |
| Thirtieth increment: `npm run unsafe -- --write-doc`, twice | fresh, each time | 208 variants as expected in both runs, 179 killed and 29 held; identical documents, about 6 to 7 minutes each. Against `main`, the document gained U195–U208 and its new result line. The counterexamples of U188–U190 show the third channel that the restored tenant now has; every other counterexample came out unchanged. An earlier run had been stopped to correct a citation of the foundation, in a comment of the migration and in U201. Committed with the code. |
| Thirtieth increment: `test:pg` | fresh | 174 tests: 173 passed, the canary skipped, in about 106 s. |
| Thirtieth increment: `verify` | fresh | PASSED on commit `34eb562` with a clean tree: 174/174, 20 unit tests, 208 variants as expected, 0 findings; server and RAM disk removed |
| Thirtieth increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |
| Thirtieth increment: CI, Docker engine | fresh container | PASSED on the pull request, before the merge, and on `main` after it: 174/174, 20 unit tests, 208 variants as expected, 0 findings; container removed. |
| Thirty-first increment: the new and changed test files | the development server | The first run of the whole suite on the branch failed twice, as 0035 meant it to: the upgrade test of 0034 expected 0034 to be the last migration, and the restore exercise expected order B to stay missing. Both now expect what 0035 does, and B is reconstructed. The new tests of `order-reconstruction` failed at first on mistakes in the tests themselves: a dispatch committed again answers as a replay, not with a refusal; the table checks the shape of a proposal before its facts; a pattern was anchored before the name of the command that the message starts with; and receipts are taken only while the recovery is open, and an advance of the epoch makes the next proposal stale, so the race test presents every receipt first and advances the epoch last. In the next whole run the test of the facts failed: it counted the proposals of the whole database, not of its own tenant. It and the test of a waiting debit now count their own. Extended before the first commit with a revoked role, lowered limits and a cancellation, the test of what an order rested on found D32. It had also taken the answer to a cancellation after the dispatch, which says that the order may still execute, for a refusal. |
| Thirty-first increment: the new variants alone | the development server | U209–U236, with U16, U18 and U37, whose probes changed, behaved as expected: 27 killed and 4 held. Their counterexamples showed the references of receipts, executions and fees as they were, which differ from run to run; the runner now replaces those too, and the references of refunds and records. U237, added with the fix of D32, was killed, and U19 as before. |
| Thirty-first increment: `npm run unsafe -- --write-doc`, three times | fresh, each time | 237 variants as expected in each of three runs, 204 killed and 33 held. During the first, the comment at the head of 0035 was reworded: the probes of `recovery` that ran after that migrate their copy, met the changed checksum (MigrationDriftError), and the counterexamples of U222, U227, U228 and U233 showed that error. The second and the third, each on a fresh server, gave identical documents, in about 6 minutes each. Against `main`, the document gained U209–U237 and its new result line; U16 now edits `vr.rebuild_dispatch` and has a second probe, and the probes of U37 changed. Committed with the code. |
| Thirty-first increment: `test:pg` | fresh | 183 tests: 182 passed, the canary skipped, in about 111 s. |
| Thirty-first increment: `verify` | fresh | PASSED on commit `730bd2f` with a clean tree: 183/183, 20 unit tests, 237 variants as expected, 0 findings; server and RAM disk removed |
| Thirty-first increment: `test:unit`, after this report | none | 20 unit tests: 19 passed, the canary skipped; the repository scan found nothing |

### CI run

The first execution of the Docker engine, in GitHub Actions.

| Item | Value |
|---|---|
| Run | [47508646153](https://github.com/Gatsby01k/volumerail-core/actions/runs/47508646153), attempt 1. Event `pull_request` (PR #1), 2026-12-05 10:18–10:20 UTC, about 2 minutes. |
| Tree | Merge commit `5ea6d3e`: `111ff34` merged into `d9acf4e`. The tree is the same as `111ff34`. |
| Runner | GitHub-hosted `ubuntu-24.04`, x64, runner image version 20261129.29.1 |
| Node | 24.21.0 through `actions/setup-node`. `npm ci --ignore-scripts` installed the 18 locked packages. |
| PostgreSQL | **18.7** from `postgres:18-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71`. Data in tmpfs. Published on the runner only at `127.0.0.1:55432`. Inside its container the server listens on the container's own interfaces, the image's default. |
| Results | typecheck; unit 14/0/0; postgres 68/0/0 in 37 s; 18 unsafe variants as expected (17 killed, 1 held) in 47 s; leak scan of 7 files, 0 findings, with the canary redacted in all four sinks; container removed |
| Evidence | Artifact `evidence`, 38,038 bytes, SHA-256 `94c33cd46c5d68ba283778db03beec356f865f98a6fbad6a48ba301e4164fcb4` as computed by `upload-artifact`. Kept for 30 days. |
| Fifth increment | [47512632781](https://github.com/Gatsby01k/volumerail-core/actions/runs/47512632781), attempt 1: event `pull_request` for the registry, 2026-12-05 11:05–11:07 UTC. Merge commit `6a3b671` (`57ef942` into `f8813f5`), the same tree as `57ef942`. Same runner image, Node and image digest: postgres 75/0/0 in 28 s, 21 variants as expected (20 killed, 1 held) in 38 s, 0 findings, container removed. Artifact `evidence`: 40,484 bytes, SHA-256 `ef0a99dc8263937dcffb904a7e62887d62d982038dff8abab065ed68255f35f4`. The run on `main` after its merge was not checked. |
| Sixth increment | [47514796912](https://github.com/Gatsby01k/volumerail-core/actions/runs/47514796912), attempt 1: event `pull_request` for the corrections, 2026-12-05 11:30–11:33 UTC. Merge commit `d0e6b9c` (`962bf1d` into `ad64ff3`), the same tree as `962bf1d`. Same runner image, Node and image digest: postgres 81/0/0 in 51 s, 24 variants as expected (23 killed, 1 held) in 63 s, 0 findings, container removed. Artifact `evidence`: 43,867 bytes, SHA-256 `321968c143f338c88eb391a5a91253ee4de62caaed07c78a34c436e65bddb897`. The run on `main` after its merge was not checked. |
| Seventh increment | [47520790851](https://github.com/Gatsby01k/volumerail-core/actions/runs/47520790851), attempt 1: event `pull_request` for the settlement destinations, 2026-12-05 12:39–12:41 UTC. Merge commit `aa4c048` (`ab44ca1` into `ef67898`), the same tree as `ab44ca1`. Same runner image and Node, and the same pinned image digest: postgres 87/0/0 in 48 s, 28 variants as expected (27 killed, 1 held) in 60 s, 0 findings, container removed. Artifact `evidence`: 47,962 bytes, SHA-256 `b211872cb07e13273630adf4bdd481858eaa0570681c32cd0cbd0f96bc1eae12`. The run on `main` after its merge was not checked. |
| Eighth increment | [47570936776](https://github.com/Gatsby01k/volumerail-core/actions/runs/47570936776), attempt 1: event `pull_request` for the staff identities, 2026-12-05 21:23–21:26 UTC. Merge commit `6556e6d` (`3214cfe` into `84441b7`), the same tree as `3214cfe`. Same runner image and Node, and the same pinned image digest: postgres 89/0/0 in 42 s, 30 variants as expected (29 killed, 1 held) in 54 s, 0 findings, container removed. Artifact `evidence`: 49,219 bytes, SHA-256 `46c3583a02508e71f796ac6c13c84fb39f67e162d7ac4e14843cf2b0bcc51354`. The run on `main` after its merge was not checked. |
| Ninth increment | [47577726248](https://github.com/Gatsby01k/volumerail-core/actions/runs/47577726248), attempt 1: event `pull_request` for resume and unfreeze, 2026-12-05 22:35–22:38 UTC. Merge commit `0d7170e` (`b3662d6` into `b8454c1`), the same tree as `b3662d6`. Same runner image and Node, and the same pinned image digest: postgres 94/0/0 in 52 s, 41 variants as expected (40 killed, 1 held) in 81 s, 0 findings, container removed. Artifact `evidence`: 56,189 bytes, SHA-256 `88ebc7906852ff0558b4190776947710404aa1ae43bc8521dea7ef5060c266e6`. The run on `main` after its merge was not checked. |
| Tenth increment | [47580095331](https://github.com/Gatsby01k/volumerail-core/actions/runs/47580095331), attempt 1: event `pull_request` for count cash once, 2026-12-05 23:01–23:03 UTC. Merge commit `77f277d` (`8f8206b` into `ea2272d`), the same tree as `8f8206b`. Same runner image and Node, and the same pinned image digest: postgres 97/0/0 in 41 s, 44 variants as expected (42 killed, 2 held) in 67 s, 0 findings, container removed. Artifact `evidence`: 60,533 bytes, SHA-256 `b83a69ac041b16dde757d9e676a0b6509c42ba708f4e1766e63630546f8633c9`. The run on `main` after its merge was not checked. |
| Eleventh increment | [47582882482](https://github.com/Gatsby01k/volumerail-core/actions/runs/47582882482), attempt 1: event `pull_request` for destination cooling, 2026-12-05 23:31–23:34 UTC. Merge commit `4aa61aa` (`b49fb5f` into `5d2a388`), the same tree as `b49fb5f`. Same runner image and Node, and the same pinned image digest: postgres 100/0/0 in 65 s, 47 variants as expected (45 killed, 2 held) in 99 s, 0 findings, container removed. Artifact `evidence`: 63,529 bytes, SHA-256 `8dfe7edf5ee2ed837afbd9e42b5a1c22340b9638f4a6fca001a7d8c29cf7fd6c`. The run on `main` after its merge was not checked. |
| Twelfth increment | [47626858874](https://github.com/Gatsby01k/volumerail-core/actions/runs/47626858874), attempt 1: event `pull_request` for the payout review, 2026-12-06 08:14–08:17 UTC. Merge commit `a55ccef` (`ff15e46` into `fa7a6d7`), the same tree as `ff15e46`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 104/0/0 in 55 s, 56 variants as expected (52 killed, 4 held) in 92 s, 0 findings, container removed. Artifact `evidence`: 67,940 bytes, SHA-256 `f7f61aec3a34430b97f1325196763dddef6c9aff531baece1733d9cf4e1d470c`. The run on `main` after its merge was not checked. |
| Thirteenth increment | [47630652976](https://github.com/Gatsby01k/volumerail-core/actions/runs/47630652976), attempt 1: event `pull_request` for the payout velocity caps, 2026-12-06 08:58–09:02 UTC. Merge commit `9adc112` (`4402b27` into `77f4d55`), the same tree as `4402b27`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 109/0/0 in 69 s, 61 variants as expected (57 killed, 4 held) in 116 s, 0 findings, container removed. Artifact `evidence`: 71,522 bytes, SHA-256 `f819ca04f2bafd8090783b66be571e6633cbda327a7da2fbbfab9ab7dbff17f2`. The run on `main` after its merge was not checked. |
| Fourteenth increment | [47653940654](https://github.com/Gatsby01k/volumerail-core/actions/runs/47653940654), attempt 1: event `pull_request` for the payout limit changes, 2026-12-06 13:15–13:20 UTC. Merge commit `0c67acc` (`97b3955` into `e608d46`), the same tree as `97b3955`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 114/0/0 in 79 s, 68 variants as expected (62 killed, 6 held) in 139 s, 0 findings, container removed. Artifact `evidence`: 80,108 bytes, SHA-256 `a52e95b69fc2ded654a356228f5779cba2de3cdaa3f401a354cf9b4ba385a964`. The run on `main` after its merge was not checked. |
| Fifteenth increment | [47659974397](https://github.com/Gatsby01k/volumerail-core/actions/runs/47659974397), attempt 1: event `pull_request` for the notification delivery, 2026-12-06 14:17–14:22 UTC. Merge commit `936182b` (`3274af1` into `54554ef`), the same tree as `3274af1`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 122/0/0 in 91 s, 80 variants as expected (73 killed, 7 held) in 169 s, 0 findings, container removed. Artifact `evidence`: 90,400 bytes, SHA-256 `a4af5976c1b211acd72c78a57fa426a7205e25b8771805cd8d30f823a1c64713`. The run on `main` after its merge was not checked. |
| Sixteenth increment | [47667222840](https://github.com/Gatsby01k/volumerail-core/actions/runs/47667222840), attempt 1: event `pull_request` for the service identities, 2026-12-06 15:29–15:33 UTC. Merge commit `6f331eb` (`4849e01` into `112e983`), the same tree as `4849e01`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 122/0/0 in 75 s, 83 variants as expected (76 killed, 7 held) in 142 s, 0 findings, container removed. Artifact `evidence`: 93,118 bytes, SHA-256 `c804652290621a3ae26ae87475aeb5a74d4be10ba05a2c220323e6f517141f03`. The run on `main` after its merge was not checked. |
| Seventeenth increment | [47672603544](https://github.com/Gatsby01k/volumerail-core/actions/runs/47672603544), attempt 1: event `pull_request` for the payout caps per beneficiary, 2026-12-06 16:22–16:26 UTC. Merge commit `82c34ba` (`fc9bbe3` into `ed15160`), the same tree as `fc9bbe3`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 127/0/0 in 77 s, 88 variants as expected (81 killed, 7 held) in 141 s, 0 findings, container removed. Artifact `evidence`: 95,714 bytes, SHA-256 `9aa1c24cd6e5aade39c8059089d78b9d6757ce989c86e36a58fef2e0b8f5cbb2`. The run on `main` after its merge was not checked. |
| Eighteenth increment | [47680572984](https://github.com/Gatsby01k/volumerail-core/actions/runs/47680572984), attempt 1: event `pull_request` for the API key scopes, 2026-12-06 17:40–17:47 UTC. Merge commit `e090d03` (`2122832` into `508955d`), the same tree as `2122832`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 132/0/0 in 116 s, 99 variants as expected (91 killed, 8 held) in 227 s, 0 findings, container removed. Artifact `evidence`: 102,846 bytes, SHA-256 `d048f55c9ca299b8d2cc334fd4c3b8da065d2e2c1e0935f2bb5ce0d4e339dd29`. The run on `main` after its merge, [47682437078](https://github.com/Gatsby01k/volumerail-core/actions/runs/47682437078), event `push` of `61980af`, 2026-12-06 17:59–18:04 UTC, passed: postgres 132/0/0 in 90 s, 99 variants as expected (91 killed, 8 held) in 169 s, 0 findings, container removed. Artifact `evidence`: 102,859 bytes, SHA-256 `b5fce35b699cf9f1c63000dbbdd86db9371527c45942c8021645fe2a75254dc5`. |
| Nineteenth increment | [47685833650](https://github.com/Gatsby01k/volumerail-core/actions/runs/47685833650), attempt 1: event `pull_request` for the checker scope, 2026-12-06 18:31–18:38 UTC. Merge commit `a4442c4` (`453d5d9` into `61980af`), the same tree as `453d5d9`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 134/0/0 in 121 s, 102 variants as expected (93 killed, 9 held) in 235 s, 0 findings, container removed. Artifact `evidence`: 105,236 bytes, SHA-256 `a3e55941d0f496b0b923a4a9c31fd1609bc21a2bc538e0abed6eb92e81d3b0f0`. The pull request was merged at 18:33:54 UTC, before this run finished. The run on `main` after the merge, [47686046927](https://github.com/Gatsby01k/volumerail-core/actions/runs/47686046927), event `push` of `fc96a5b`, 18:33–18:38 UTC, passed: postgres 134/0/0 in 82 s, 102 variants as expected (93 killed, 9 held) in 165 s, 0 findings, container removed. Artifact `evidence`: 104,392 bytes, SHA-256 `a6dab707deb2c56dec806cb745ff4d76f84fc303e618bc37fc489bf799a6198a`. |
| Twentieth increment | [47692524126](https://github.com/Gatsby01k/volumerail-core/actions/runs/47692524126), attempt 1: event `pull_request` for the settlement batches, 2026-12-06 19:36–19:43 UTC. Merge commit `004e095` (`7a37e09` into `fc96a5b`), the same tree as `7a37e09`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 138/0/0 in 113 s, 109 variants as expected (99 killed, 10 held) in 225 s, 0 findings, container removed. Artifact `evidence`: 113,341 bytes, SHA-256 `1e6607cee17ecdaddf7bddeb8771d3658b2d63021bc138161e5c48b4fa3cd196`. The pull request was merged at 19:44:10 UTC, after this run passed. The run on `main` after the merge, [47693257787](https://github.com/Gatsby01k/volumerail-core/actions/runs/47693257787), event `push` of `f414a32`, 19:44–19:49 UTC, passed: postgres 138/0/0 in 98 s, 109 variants as expected (99 killed, 10 held) in 194 s, 0 findings, container removed. Artifact `evidence`: 112,615 bytes, SHA-256 `25acf45541727d91caabf99834fecb23296898e1afaf901840333209e5d14cd2`. |
| Twenty-first increment | [47696593986](https://github.com/Gatsby01k/volumerail-core/actions/runs/47696593986), attempt 1: event `pull_request` for checker rejection, 2026-12-06 20:16–20:22 UTC. Merge commit `f867df9` (`8e75c39` into `f414a32`), the same tree as `8e75c39`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 141/0/0 in 114 s, 115 variants as expected (103 killed, 12 held) in 227 s, 0 findings, container removed. Artifact `evidence`: 119,674 bytes, SHA-256 `f3aff434cc8e1973236f036a9aa3c4e990c2b5b1e6276a1ff1ec41c712431650`. The pull request was merged at 20:28:12 UTC, after this run passed. The run on `main` after the merge, [47697825005](https://github.com/Gatsby01k/volumerail-core/actions/runs/47697825005), event `push` of `24a2bd7`, 20:28–20:35 UTC, passed: postgres 141/0/0 in 134 s, 115 variants as expected (103 killed, 12 held) in 273 s, 0 findings, container removed. Artifact `evidence`: 120,286 bytes, SHA-256 `e95023d5d38b5763d66301e5150d36871c7b1655d60365c2cd56f6c5283563b4`. |
| Twenty-second increment | [48207120813](https://github.com/Gatsby01k/volumerail-core/actions/runs/48207120813), attempt 1: event `pull_request` for proposal rejection, 2026-12-09 01:42–01:50 UTC. Merge commit `283bcc9` (`97dc46f` into `24a2bd7`), the same tree as `97dc46f`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 143/0/0 in 136 s, 119 variants as expected (105 killed, 14 held) in 281 s, 0 findings, container removed. Artifact `evidence`: 123,273 bytes, SHA-256 `29ff94f78dee4b330d78a127059cf7921ee18a73bd6d209d67c92d60b2cdcf73`. The pull request was merged at 01:53:55 UTC, after this run passed. The run on `main` after the merge, [48208654455](https://github.com/Gatsby01k/volumerail-core/actions/runs/48208654455), event `push` of `a4cd426`, 01:53–01:59 UTC, passed: postgres 143/0/0 in 105 s, 119 variants as expected (105 killed, 14 held) in 216 s, 0 findings, container removed. Artifact `evidence`: 122,769 bytes, SHA-256 `868e9c720abc60dcf7054e318c016e4bb006005c5b76ec8f6e2c643188a84403`. |
| Twenty-third increment | [48212332982](https://github.com/Gatsby01k/volumerail-core/actions/runs/48212332982), attempt 1: event `pull_request` for two people in the table of decisions, 2026-12-09 02:20–02:26 UTC. Merge commit `c184dc4` (`fc15b8e` into `a4cd426`), the same tree as `fc15b8e`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 144/0/0 in 93 s, 128 variants as expected (106 killed, 22 held) in 200 s, 0 findings, container removed. Artifact `evidence`: 127,546 bytes, SHA-256 `fc1c6565763df4e3f4078e24332f8c54d7b94d0baa6af5b2d0f4b63d1e497a38`. The pull request was merged at 02:22:46 UTC, before this run finished; the run passed afterwards. The run on `main` after the merge, [48212596714](https://github.com/Gatsby01k/volumerail-core/actions/runs/48212596714), event `push` of `809bc7b`, which has the same tree as `fc15b8e`, 02:22–02:28 UTC, passed: postgres 144/0/0 in 95 s, 128 variants as expected (106 killed, 22 held) in 207 s, 0 findings, container removed. Artifact `evidence`: 127,955 bytes, SHA-256 `617ac1a639fb1fc42d831b8b4ea609d272dc240225d6eb5773dc5d667da37510`. |
| Twenty-fourth increment | [48218620607](https://github.com/Gatsby01k/volumerail-core/actions/runs/48218620607), attempt 1: event `pull_request` for the withdrawal by the maker, 2026-12-09 03:08–03:16 UTC. Merge commit `6276509` (`110dfe6` into `809bc7b`), the same tree as `110dfe6`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 149/0/0 in 143 s, 135 variants as expected (110 killed, 25 held) in 311 s, 0 findings, container removed. Artifact `evidence`: 135,281 bytes, SHA-256 `60e8bcab59608e625081bdef9b837b1885e7eb2b31935f01e7d3bd344c5804f4`. The pull request was merged at 03:26:56 UTC, after this run passed. The run on `main` after the merge, [48220953043](https://github.com/Gatsby01k/volumerail-core/actions/runs/48220953043), event `push` of `7267f9d`, which has the same tree as `110dfe6`, 03:27–03:34 UTC, passed: postgres 149/0/0 in 139 s, 135 variants as expected (110 killed, 25 held) in 306 s, 0 findings, container removed. Artifact `evidence`: 135,376 bytes, SHA-256 `3f4079502548776d3e1fd13134abb73063d78b4fe88a2a930d13b92c90318e6e`. |
| Twenty-fifth increment | [48794149859](https://github.com/Gatsby01k/volumerail-core/actions/runs/48794149859), attempt 1: event `pull_request` for the cancellation of an approved batch, 2026-12-11 13:39–13:47 UTC. Merge commit `0bfeab5` (`c429ca1` into `7267f9d`), the same tree as `c429ca1`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 153/0/0 in 132 s, 144 variants as expected (115 killed, 29 held) in 300 s, 0 findings, container removed. Artifact `evidence`: 143,947 bytes, SHA-256 `ff4d53e81a93edf4165b125311e97a41419db3ddfc6d549ebc203b89ee4ed428`. The pull request was merged at 13:49:33 UTC, after this run passed. The run on `main` after the merge, [48795885742](https://github.com/Gatsby01k/volumerail-core/actions/runs/48795885742), event `push` of `faa74df`, which has the same tree as `c429ca1`, 13:49–13:56 UTC, passed: postgres 153/0/0 in 126 s, 144 variants as expected (115 killed, 29 held) in 281 s, 0 findings, container removed. Artifact `evidence`: 143,521 bytes, SHA-256 `074699462f069549a5a7da4a95535db4da29359d91bace08e82b57c64a36b93f`. |
| Twenty-sixth increment | [48798369642](https://github.com/Gatsby01k/volumerail-core/actions/runs/48798369642), attempt 1: event `pull_request` for the authority epoch of a settlement batch, 2026-12-11 14:04–14:12 UTC. Merge commit `d15950e` (`af950d4` into `faa74df`), the same tree as `af950d4`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 156/0/0 in 152 s, 148 variants as expected (119 killed, 29 held) in 352 s, 0 findings, container removed. Artifact `evidence`: 150,174 bytes, SHA-256 `ea2d8b0927eeb57aff8ee0f37388208ea17e42cdfe221cdb31b8c5eff44dd8fd`. The pull request was merged at 14:13:13 UTC, after this run passed. The run on `main` after the merge, [48800001724](https://github.com/Gatsby01k/volumerail-core/actions/runs/48800001724), event `push` of `e195ffe`, which has the same tree as `af950d4`, 14:13–14:22 UTC, passed: postgres 156/0/0 in 150 s, 148 variants as expected (119 killed, 29 held) in 351 s, 0 findings, container removed. Artifact `evidence`: 150,217 bytes, SHA-256 `cafd1712ea371fe1d48e43fc18f64d02b6769fb2c6d031ffde845870443b55ec`. |
| Twenty-seventh increment | [48805474457](https://github.com/Gatsby01k/volumerail-core/actions/runs/48805474457), attempt 1: event `pull_request` for the authority epoch of every proposal, 2026-12-11 14:43–14:52 UTC. Merge commit `d1e4f0a` (`322d475` into `e195ffe`), the same tree as `322d475`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 161/0/0 in 131 s, 163 variants as expected (134 killed, 29 held) in 332 s, 0 findings, container removed. Artifact `evidence`: 157,778 bytes, SHA-256 `4dd0f037a403ca42c55fbd27847a8994aea5adffbda3cc0d977ceaedb0751a4d`. The pull request was merged at 14:57:43 UTC, after this run passed. The run on `main` after the merge, [48808074290](https://github.com/Gatsby01k/volumerail-core/actions/runs/48808074290), event `push` of `e2b19ac`, which has the same tree as `322d475`, 14:57–15:06 UTC, passed: postgres 161/0/0 in 136 s, 163 variants as expected (134 killed, 29 held) in 340 s, 0 findings, container removed. Artifact `evidence`: 157,820 bytes, SHA-256 `8021bfc79667c91cb81fd072af4b31592386e5007a5f54cb4dde2f52018d8871`. |
| Twenty-eighth increment | [48819573799](https://github.com/Gatsby01k/volumerail-core/actions/runs/48819573799), attempt 1: event `pull_request` for the receipts of settlements, 2026-12-11 15:58–16:07 UTC. Merge commit `db408df` (`5b85944` into `e2b19ac`), the same tree as `5b85944`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 166/0/0 in 140 s, 179 variants as expected (150 killed, 29 held) in 369 s, 0 findings, container removed. Artifact `evidence`: 176,745 bytes, SHA-256 `1991283d0355f1740d887c2efafac17fe4e8acfb8bb343ddd37df6e5f0bc955b`. The pull request was merged at 16:08:03 UTC, after this run passed. The run on `main` after the merge, [48821470795](https://github.com/Gatsby01k/volumerail-core/actions/runs/48821470795), event `push` of `b515a6f`, which has the same tree as `5b85944`, 16:08–16:16 UTC, passed: postgres 166/0/0 in 115 s, 179 variants as expected (150 killed, 29 held) in 322 s, 0 findings, container removed. Artifact `evidence`: 176,162 bytes, SHA-256 `79324f14be63631cc11f2ab619facf1edec64d960d49b3ffbfab5550d9461275`. |
| Twenty-ninth increment | [48830357835](https://github.com/Gatsby01k/volumerail-core/actions/runs/48830357835), attempt 1: event `pull_request` for what a restore turns on again, 2026-12-11 16:55–17:07 UTC. Merge commit `2d776a7` (`6b5b932` into `b515a6f`), the same tree as `6b5b932`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 170/0/0 in 181 s, 194 variants as expected (165 killed, 29 held) in 515 s, 0 findings, container removed. Artifact `evidence`: 184,979 bytes, SHA-256 `b2fab8506ce1052bd045b1605dc7c8e964bc3883ec6ffcaa5f14689344845c07`. The pull request was merged at 17:25:15 UTC, after this run passed. The run on `main` after the merge, [48836049096](https://github.com/Gatsby01k/volumerail-core/actions/runs/48836049096), event `push` of `da1efd1`, which has the same tree as `6b5b932`, 17:25–17:36 UTC, passed: postgres 170/0/0 in 171 s, 194 variants as expected (165 killed, 29 held) in 480 s, 0 findings, container removed. Artifact `evidence`: 184,694 bytes, SHA-256 `a10bef1848f178ecbd4e589cc38d8d2950b3507fb556cc4631e24fc8f5e7e041`. |
| Thirtieth increment | [48845013831](https://github.com/Gatsby01k/volumerail-core/actions/runs/48845013831), attempt 1: event `pull_request` for the announced access changes, 2026-12-11 18:14–18:26 UTC. Merge commit `a7d64fe` (`fa6efe1` into `da1efd1`), the same tree as `fa6efe1`. Same runner image and Node, and the same image digest, pinned in `scripts/db.ts`: postgres 174/0/0 in 176 s, 208 variants as expected (179 killed, 29 held) in 518 s, 0 findings, container removed. Artifact `evidence`: 190,881 bytes, SHA-256 `290ccb566bb87e150d9cc6b6c861ee6adbf5cbb385f56fee302c7f3102e52cfe`. The pull request was merged at 18:27:37 UTC, after this run passed. The run on `main` after the merge, [48847500616](https://github.com/Gatsby01k/volumerail-core/actions/runs/48847500616), event `push` of `b7cf658`, which has the same tree as `fa6efe1`, 18:27–18:38 UTC, passed: postgres 174/0/0 in 152 s, 208 variants as expected (179 killed, 29 held) in 432 s, 0 findings, container removed. Artifact `evidence`: 190,012 bytes, SHA-256 `ded567ec805ab5e89d208472d4ec277d7fded9edf1651e83382b424eb0c8e45a`. |
| Run on `main` | [47508941147](https://github.com/Gatsby01k/volumerail-core/actions/runs/47508941147): event `push` of merge commit `a58a3eb`, which has the same tree, 2026-12-05 10:21–10:23 UTC. Same runner image, PostgreSQL 18.7 and results: postgres 68/0/0 in 22 s, 18 variants as expected in 32 s, 0 findings, container removed. Artifact `evidence`: 37,776 bytes, SHA-256 `2ad82138b5abd7bfc45577227cb7655757ebf765ed4c12e0ba3d9fc8db430564`. |

### PostgreSQL acceptance tests (all PASS)

| File | Tests | Covers |
|---|---:|---|
| `ledger.test.ts` | 6 | Each journal kind against its contract lines; the deficit example; append-only history and guarded lifecycles; unbalanced journals refused at COMMIT; posting policy, floors, recognition keys; amount format |
| `roles.test.ts` | 7 | Ordinary runtime logins; no direct DML; purpose-restricted commands; unbound logins; forced RLS; pooled-connection identity; checked login binding |
| `payout.test.ts` | 8 | Full lifecycle with exact balances; cancel before and after dispatch commitment; hold expiry; idempotency; unknown transport outcome; epoch fence; pause, a pause while paused, and a resume by two people |
| `concurrency.test.ts` | 7 | Concurrent reservations, same-key creation, dispatch commitment, dispatch racing cancellation, callback-vs-poller recognition, message redelivery, mixed load |
| `refunds.test.ts` | 4 | Released original and original payer only; concurrent refunds; budget returned once; contradiction blocks refunds |
| `settlement.test.ts` | 4 | Partial discharge keeps the residual; one receipt budget under concurrency; allocation replay; freeze while paused |
| `corporate.test.ts` | 4 | J17/J11/J12; maker/checker by person, digest, single use; expiry and changed invoices; finance logins limited to the corporate book |
| `exceptions.test.ts` | 6 | Amount mismatch, extra or unknown debits, fee above cap, contradiction, collection-fee deficit, unverified or wrong-asset evidence |
| `durability.test.ts` | 6 | COMMIT-loss proxy (lost before and after the server commits), outbox atomicity, serialization retry, terminated backend |
| `migrations.test.ts` | 11 | Checksums, concurrent re-runs, drift detection, migrator privileges, catalog security invariants. A database migrated only to 0029, with an approved settlement batch and a proposed one, takes 0030: neither names an epoch, so neither goes through, and finance cancels and rejects them. One migrated only to 0030, with a proposal of each other kind, takes 0031: none of them is approved, and each is proposed anew. One migrated only to 0031, with an open recovery and the receipt of a payment, takes 0032, and the recovery then counts the receipt of a settlement too. One migrated only to 0032, whose tenant has not resumed since a recovery, takes 0033: its notifications wait, and the resume proposed before is refused and proposed anew. One migrated only to 0033 takes 0034: a role version from before names nobody, and the next one names its login and is told to the tenant. One migrated only to 0034, whose primary sent two payouts after the backup and was lost, takes 0035 during the recovery that found both missing: two people reconstruct the first from its receipt, so the payload that 0034 sent is the one that 0035 builds from the same facts, and the second, whose debit was booked as an unexplained one under 0034, is refused. The 0007 catalog checks are repeated over the whole catalog after the last migration, with the checks of 0012 and 0020: no merchant-facing or service login reads a login or a person, while finance does. Each command is executable by exactly one purpose group, and the client's command list equals the database's. |
| `contracts.test.ts` | 6 | Chart, journals, state machines, event types and error codes equal `contracts/*.json`; illegal transitions refused |
| `model.test.ts` | 1 | 12 seeded sequences × 40 steps against an abstract model (base seed 20261203) |
| `recovery.test.ts` | 6 | Restore from a backup taken before later dispatches. Surviving orders are rebuilt from receipts under their original ids and keys. A missing order fails closed: its debit waits, and its perimeter is unfrozen only after two people have reconstructed it and its debit is in the ledger. Restored holds, sends and a resume approved by two people wait for the receipt inventory. Receipts are checked against the backup. A settlement batch proposed before the recovery, whether it was committed, cancelled or approved since the backup, settles nothing after it, and what is still owed commits through a batch proposed anew. A correction, a destination, a raise of payout limits and an invoice reversal that were rejected or withdrawn since the backup are not approved after the recovery. The resume shows the destination, the limits and the batch that came back, and is approved only as they stand once a person has stopped them again. So it does with a party role, an API login and a notification channel, and nothing goes out to a restored tenant's channels before its resume, also if it was paused before the backup. The events announced before the primary was lost say which of the three had been stopped. A claim of notifications or the creation of a tenant and a recovery declared at the same time wait for each other |
| `registry.test.ts` | 7 | Party roles as explicit, append-only versions that never take effect in the past, a later version overriding; provisioning needs roles in force; execution needs the merchant's and the fund holder's roles, while evidence and cancellation do not; a role runs out with its validity; a role change waits for the commands in flight; instructions record their role versions, and each version the login that recorded it; a merchant API login sees only its own accounts |
| `corrections.test.ts` | 6 | A prefund the statement contradicts is corrected by two people, as a corrected journal and a linked reversal at the original event time; the evidence must be a verified statement line about the same movement with another amount; expiry and a target corrected meanwhile refuse an approval; the floors judge the net effect and a refused approval stays open; corrections pass no execution gate; concurrent approvals correct once |
| `destinations.test.ts` | 6 | A new settlement destination is allowlisted by a finance maker and a different person, and settlement names it; an approval covers the exact destination, so a mutated proposal, an expired one and malformed input are refused; a change needs its own approval, and a stale approval or a superseded destination is refused; one operations person revokes at once, also while paused, and only two people restore settlement; destinations are tenant-scoped; a revocation waits for a settlement in flight, and concurrent approvals create each version once. The tests of a change wait for its cooling period (0015). |
| `identities.test.ts` | 2 | Merchant, gateway, evidence and reconciliation logins are each refused every identity column of the kernel, found from the catalog, and `SELECT *` on each table that records one; each reads every other column. For an approval proposal and a destination version, the values the merchant and gateway logins read equal the superuser's. Operations and finance logins read whole rows. After approvals, a correction, a payout that a merchant's checker approved, a settlement, a revocation, a resume, a raise of the book's payout limits by two people, the delivery of the tenant's events and the disabling of a channel, a search of everything a merchant, gateway, evidence or reconciliation login can read finds no login, person or person reference of the tenant, while the same search by a finance login finds every identity the rows record. |
| `resume.test.ts` | 7 | A paused tenant resumes, and a frozen perimeter opens, only when operations proposes and a different person in finance approves the exact proposal before expiry, once; the approval covers the control state and exposure as proposed, so a pause since, a new incident, a recovery or an edited proposal refuses it, and so does a destination revoked, limits lowered, an approved batch cancelled, a party role changed, an API login bound or narrowed or a notification channel disabled since; a deficit or a recovery gap keeps a perimeter frozen; nothing resumes or opens while a recovery is open; an approval and a recovery declared at the same time cannot miss each other |
| `backing.test.ts` | 3 | A perimeter says what its account reference identifies, with evidence, and only a direct enforceable claim is accepted, by the command and by the table; one external account is one perimeter however its reference is written, and a perimeter has one book; a reservation is limited by the accessible backing as well as the entitlement, and a disputed debit lowers the backing, not the claim |
| `cooling.test.ts` | 3 | Session theft and a changed destination: the change is announced with the time it takes effect, nothing settles while it cools, and a revocation within the window leaves the attacker's account without a settlement; the cooling counts from the approval, however long the proposal waited; the period is the book's, 24 hours by default, fixed when provisioning creates the book, and the table refuses an approved replacement without one |
| `review.test.ts` | 4 | Session theft and a new beneficiary: a payout from a stolen session to an account no checker has approved is announced and cannot be dispatched, and neither that session, another login of its person nor the service login can approve it; the checker approves the exact instruction digest while its hold runs and the tenant may act, once, and the dispatch consumes the approval; payouts below the new-beneficiary threshold, however many executed, and a review nobody approved do not make a beneficiary known, while one approval does, for this tenant and method only; the thresholds are the book's, every payout by default, set when provisioning creates the book and changed only as a recorded change (0018), and the table refuses a self-approval, one without a person and a change of an approval |
| `velocity.test.ts` | 5 | A stolen payout key pays only the headroom left within the book's caps: past them every payout waits for a checker, is announced and cannot be dispatched, the key cannot approve it, reach another tenant or raise its caps, and what went out is the cap exactly; what counts: executed and unexecuted payouts, not a cancelled or expired one, the payout itself, not a payout a checker approved; the window frees the caps and the count cap holds like the amount cap, and a replay keeps its review; a payout whose predecessor is still open waits for it and counts it, and of ten at once exactly those that fit need no checker; the caps are the book's, none by default, set when provisioning creates the book and changed only as a recorded change (0018), and the table refuses a review without a reason |
| `limits.test.ts` | 5 | A raise of a book's payout limits needs two people: operations proposes the exact limits, and neither the merchant's API login (a stolen key), operations, the proposer's own person through a finance login nor another tenant's finance can approve them; a different person in finance approves the exact digest once, and the record names the change, its proposal, maker and checker, which the merchant reads without the people; a higher threshold or cap or a shorter window raises, one person lowers at once, also while paused or frozen, a payout accepted before keeps its lack of a review and counts against the new caps, and a raise needs an active tenant when it is proposed and again when it is approved, and a frozen perimeter takes none; any change voids every proposal made before it, an approval is single-use and expires, and another action's proposal is refused; a bare update of the limits is refused even to the superuser, and the record refuses a raise without an approval, a change applied by its maker, a proposal without its maker, a change of nothing, and any rewrite or deletion; a payout that arrives while a lowering is open waits for it and reads the new caps |
| `notifications.test.ts` | 7 | An event reaches each active channel subscribed to its type, in the transaction of its fact, and a rolled-back or refused command leaves neither; the worker sends a signed envelope of the event as recorded, which the receiver's check accepts, and each attempt and the completion are recorded once; a failure waits a doubling backoff and the channel's last attempt ends the delivery; a worker that dies loses its lease, a late failure changes nothing and a late success still completes, and a last attempt whose lease runs out is given up; workers claiming at once never hold the same delivery; a stolen payout key can neither add, disable nor read who disabled a channel, nor claim or report a delivery, and one operations person disables a channel at once, after which it gets nothing; endpoints must be public https addresses, subscriptions known event types, and nothing but the commands changes a channel, a delivery or an attempt |
| `beneficiary-caps.test.ts` | 5 | A stolen payout key sends one known beneficiary at most the book's caps per beneficiary within the window: past either cap a payout to it waits for a checker, is announced and cannot be dispatched, and the key cannot approve it; other beneficiaries keep their caps, and the headroom shows each beneficiary's; what counts: the payouts to a method and destination under any version, executed ones, not a cancelled or expired one; the window is the book's; the caps are 0 until provisioning or a change names them, a raise needs two people, one person lowers them, nothing else changes them, and a proposal naming five limits is refused; payouts accepted at the same time cannot pass them together |
| `scopes.test.ts` | 5 | A login bound without naming scopes may only read: every write of a merchant is refused for want of its scope, before it writes anything; a stolen collection key refunds only to the original payers, cannot pay out, cancel a payout, reach another tenant or raise a limit, reads nothing, and is narrowed to none at once; a payout key without read pays out while it sees no row of any table with row-level security, and reference data stays readable; binding validates the scopes and returns an ID that stands for the login, a narrowing only removes scopes, the binding refuses any other change even by the superuser, and the record of scopes cannot change and is read by no runtime login; a narrowing and the login's commands wait for each other, under READ COMMITTED and REPEATABLE READ |
| `checker.test.ts` | 2 | Maker and checker are separate rights: a maker's key pays out and approves no payout, another's or its own; a checker's key approves, and neither registers a beneficiary, pays out nor cancels; a person holding both approves another maker's payout, never their own. Only a person's login holds the checker scope: binding refuses it to a service login, the table refuses it even to the superuser, a service login never approves, and a narrowing removes the right at once, on the record |
| `batches.test.ts` | 5 | A finance maker proposes a batch of lines and the kernel computes its total; a different person approves its exact digest once, neither the maker nor the maker's second login can, and the approval moves nothing; two operations people commit it at once and one is refused, the commit replays by its key, and each line posts J13 and opens an obligation. An altered batch after approval commits nothing: a forged digest or another batch's, the superuser's edit of the lines, total, due date, digest or destination, lines edited behind the triggers' back, a destination replaced after the approval, a proposal older than the change, a second commit and an expired approval. A partial receipt shows the remaining amount and the overdue remainder to the merchant's API login, and only every line received makes the batch received, once. A batch short of funds, or of a paused tenant, commits no line and stays approved. After an advance of the authority epoch an older batch is neither approved nor committed, not even when it was given the current epoch behind the triggers' back; a commit and an advance at the same time wait for each other in either order |
| `rejection.test.ts` | 6 | A checker rejects a payout under review with a reason and its exact instruction digest; neither the maker's own checker key, a payout key, a reading key, the service login nor another tenant's checker can. The hold returns at once in one journal (R05), and the payout is never approved or dispatched, by a replay or a new request under its reference; the merchant reads the rejection and its reason, not who made it, and the beneficiary stays new. A payout is decided once: an approved payout is not rejected, a rejected one is not approved, an approval and a rejection at the same time leave one decision, and the table refuses a review with both or with a decision without a person; a rejection releases after the hold ran out and while the tenant is paused. A finance checker rejects a settlement batch proposal with a reason and its exact digest; neither the maker nor the maker's second login, operations nor another tenant can, and a proposal of another kind is not a batch. The rejection consumes the proposal: no second decision, no approval and no commit follow, nothing moves, and an approved batch is not rejected afterwards; an expired proposal can still be rejected, and the table holds the decision and its reason. A finance checker rejects any other proposal of the envelope the same way: a correction, a destination, a raise of payout limits, an unfreeze, a resume and an invoice reversal, and none takes effect (no journal, no destination, no new limits; the book stays frozen and the tenant paused). Neither the maker in any login, the operations person who proposed in a finance login, operations, another tenant's finance nor a wrong digest can, and a batch proposal keeps its own command; an approved proposal is not rejected afterwards, and an expired one still is. An approval and a rejection of one correction or reversal at the same time leave one decision, and its journal or reversal exists only for an approval. The table of decisions itself refuses one by the proposal's maker: a superuser's insert of an approval or a rejection, of a finance or an operations proposal, by its maker's person, is refused (VR428); the proposal stays undecided, and another person decides it through the commands |
| `withdrawal.test.ts` | 5 | A maker withdraws their own correction, settlement destination, settlement batch and raise of payout limits with a reason and the exact digest, through any of their logins of the purpose that proposes it; a checker, another operations person, a login of the other purpose, a merchant login and the maker's own login in another tenant cannot. Nothing they proposed takes effect, and no approval, rejection or second withdrawal follows. An expired proposal, an unfreeze of a frozen book, a resume of a paused tenant and an invoice reversal are withdrawn and stay as they were; an approved or a rejected proposal is not withdrawn. The table refuses a superuser's withdrawal in another person's name, and a decision that names both a checker and a withdrawer, neither, a result or the wrong reason. A withdrawal at the same moment as an approval or a rejection leaves one decision, and a rejection or a withdrawal of a resume at the same moment as its approval waits for it, without a deadlock |
| `cancellation.test.ts` | 4 | One person in finance, the batch's checker, its maker or another, cancels an approved settlement batch with a reason and its exact digest; operations, a merchant login, a service login and the checker's own login in another tenant cannot. Nothing moves, nothing commits from the batch afterwards, its approval stays recorded and is not used again, and the same lines commit only through a new batch. The merchant reads the state, the time and the reason, not who. Past its expiry, without a destination in force, over a frozen book and in a paused tenant a batch is still cancelled; a committed, a partly received and a received one is not. A commit and a cancellation at the same moment wait for each other in either order and leave one outcome. The table refuses a superuser's cancellation that lacks its time, login, person or reason, one of a committed batch, a change of a recorded one and an obligation of a cancelled batch |
| `epochs.test.ts` | 2 | A prefund correction, a settlement destination, a raise of payout limits and an invoice reversal are approved only under the authority epoch they were proposed under, not even when they were given the current one behind the triggers' back. An older one is still rejected or withdrawn, and proposed anew it is approved. The table refuses one without an epoch, and a resume with one. An approval of each and an advance at the same time wait for each other in either order |
| `settlement-receipts.test.ts` | 4 | During a recovery the receipt of a settlement committed after the backup rebuilds it under its original obligations and recognition keys, and the bank evidence then discharges it as it had. A batch approved after the backup, and a receipt that contradicts the ledger or another receipt, freeze the perimeter. One the restored book cannot pay for is counted, and its perimeter stays frozen until the money is back and the receipt is presented again. The inventory counts the receipts of payments and settlements together. While it is open no restored batch is cancelled, and a cancellation and a recovery declared at the same time wait for each other in either order |
| `access-events.test.ts` | 3 | Every version of a party role is told once to each tenant it concerns, the merchant's own or those with money at the fund holder in that asset, and to no other, without its contract reference or reason; the binding of an API login and each narrowing is told to its tenant by the login's ID, and neither a repeat nor a staff or service login is; a tenant or a perimeter in creation and a role change at the same time wait for each other in either order, and none is missed |
| `order-reconstruction.test.ts` | 8 | During a recovery two people in finance reconstruct payouts and a refund that the backup lacks from their dispatch receipts and the merchant's records: they come back under their original ids, recognition keys and payload hashes, and their evidence gives the lost primary's ledger. Only facts that give the receipt's digest are taken, only by finance and only for the receipt of a payment that the ledger lacks, and the table keeps a reconstruction whole. One person proposes and another approves the exact digest, once, in time and under its epoch. A role revoked or limits lowered since do not stop it; a book short of what the order reserved, or a refund whose original payment is missing, not released or used up, does until the evidence is recognised. A debit of an order that may still come back waits, keeps the perimeter frozen and is counted once; the perimeter opens when the ledger holds exactly what each receipt names. A debit booked as an unexplained one before the recovery is not counted twice. Evidence, an approval, a payout in another book and an advance of the epoch at the same time wait for each other |
| `redaction.test.ts` | 3 | Logins are created from SCRAM verifiers, and the server stores exactly the verifier; the server logs no statement text or parameters, in UTC; the canary reaches the server log through an error message |

## Defects found and fixed

The first execution found six kernel defects and one test defect. Every defect found since is fixed too. The last one in committed kernel code was D31, fixed by the twenty-ninth increment.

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

### Second increment

Writing the unsafe variants and the restore exercise found one kernel gap and three test or tooling defects.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D8 | `tests/postgres/model.test.ts` (test defect) | On failure the test rewrote the error's message, but an `AssertionError` keeps its first message in the stack that reporters print | A failed model sequence was reported without its seed and steps, so it could not be replayed | The test throws a new error carrying the seed, the steps and the cause | The counterexamples of U04 and U11 |
| D9 | `tests/postgres/settlement.test.ts` (test defect) | An assertion over the allocation errors had no message | The report read only "expression evaluated to a falsy value" | The message lists the unexpected errors | The counterexample of U02 |
| D10 | `scripts/db.ts`, `db/migrate.ts` (tooling) | An import cycle with a top-level `await` | `npm run migrate` never finished ("Detected unsettled top-level await"). `verify` and `db:up` were unaffected. | The state-file reader moved to `scripts/state.ts` | Running `npm run migrate` |
| D11 | `0003` `vr.release_precommit` and `vr_api.recognize_execution` (kernel gap) | The kernel could not tell a hold restored from a backup from any other hold | After a restore, cancellation or expiry could release a hold whose order may have been dispatched after the snapshot, so principal that may have left would become available again. Execution evidence for that order was booked as an exception (`UNDISPATCHED_IDENTITY_DEBIT`), not as its execution. | Migration 0008 | The restore exercise. U13 and U14 reproduce the behaviour before 0008. |

### Third increment

Closing the P0 item "redacted logs/evidence" found three defects in the tooling. No secret was found in any earlier evidence; the leaks were of local detail, or were possible on an error path.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D12 | `scripts/verify.ts` (tooling, privacy) | Evidence kept local paths | The JUnit reports named the local user's home directory in every test's file path, and `summary.json` held the absolute path of the PostgreSQL binaries | Redaction turns local paths into `[repo]`, `[tmp]` and `~`. `summary.json` records the binary's SHA-256 instead of its path. | Inspection of `.tmp/evidence/`, before the redactor existed |
| D13 | `db/bootstrap.ts`, `tests/postgres/harness.ts` (tooling, security) | Role passwords went to the server in cleartext inside `CREATE ROLE` statements | A failing statement is logged with its text, so the password of `vr_migrator` or of a test login could have reached the server log | Roles are created from SCRAM verifiers (`db/scram.ts`) | Reading the bootstrap for the redaction work |
| D14 | `scripts/db.ts` (tooling, security; Docker path, not executed) | The Docker engine put the superuser password on the `docker run` command line, and a failing command's error repeated the whole command line | The password was visible in the process list and could be printed in an error | The password is passed through the environment. Errors carry only the command's name and output, redacted. | Reading the engine for the redaction work |

### Fifth increment

The registry's runs found no kernel defect. One tooling defect surfaced when the unsafe-variant document was regenerated to check that it is reproducible.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D15 | `docs/UNSAFE-VARIANTS.md` (tooling) | U10's counterexample lists every payment order the database holds, so the document depends on the data the server had before the run | Regenerating the document on another server changed it. The committed version had been generated on the development server. | The document is generated on a fresh server. Two runs, each on a fresh server, produced identical documents. | Regenerating the document after the clean run |

One design point changed in review after the first passing runs. A role change first locked its party FOR UPDATE, which also conflicts with the key-share locks that foreign-key checks take on the party, for example when a settlement inserts an obligation. It now takes FOR NO KEY UPDATE, which conflicts with the gate's FOR SHARE and with nothing a foreign-key check takes.

### Sixth increment

No defect was found. The corrections and ledger tests passed at their first run, then the full suite, and U22–U24 were killed as declared.

### Seventh increment

No defect was found. The destination tests and the changed settlement tests passed at their first run, then the full suite, and U25–U28 were killed as declared. One exposure that predated this increment was recorded: merchant API logins read the approval rows of their tenant, with staff login names and person ids. The eighth increment closes it.

### Eighth increment

Writing the staff-identity tests found two defects in the new tests, before the code was committed. No kernel defect was found.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D16 | `tests/postgres/migrations.test.ts` (test defect) | The new invariant cast each table name to `regclass` outside the subquery that keeps only kernel tables. PostgreSQL may evaluate that condition before the subquery's filter. | False failure at its first run: `relation "vr.pg_proc" does not exist` (42P01) | The query passes each table's oid and column number instead of names | The first run of `migrations.test.ts` |
| D17 | `tests/postgres/identities.test.ts` (test defect) | The search listed the identities it found in the order the database returned them | U29's and U30's counterexamples changed from run to run, so `docs/UNSAFE-VARIANTS.md` was not reproducible (compare D15) | The list is sorted. A run on another fresh server then reproduced the committed document exactly. | Comparing U30's counterexample across two runs |

### Ninth increment

No defect was found. Two existing tests changed because the kernel's behaviour changed on purpose:

- **`ledger.test.ts`** moved a frozen book back to OPEN as a superuser and expected the state guard to refuse it. FROZEN → OPEN is now a transition, which `approve_unfreeze` makes, so the guard allows it; the test now tries a state outside the machine (VR412). The guard checks transitions, not who makes them: a superuser who writes the book row directly can now unfreeze it without an approval, which the guard refused before 0013. A superuser can also bypass the guards altogether, as the destination tests do on purpose.
- **`payout.test.ts`** pauses a paused tenant. That pause now moves the control version and is recorded as an event, so the expected control version after the resume is 4 and the outbox has a second `tenant.paused`.

### Tenth increment

The new abstract pool model failed at its first run. No kernel defect was found: the `backing` and `registry` tests passed at their first run, then the full suite, and U42–U44 behaved as declared.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D18 | `tests/unit/pool-model.test.ts` (test defect) | When a hold was executed, the pool's cash fell, but the restricted amount stayed as it was | False failure of the safe model: "the restriction (272) is outside the pool" (seed 20261221, step 60) | After an execution, a restriction is capped at the cash left | The first run of the model |

### Eleventh increment

No defect was found: the new and changed tests passed at their first run, then the full suite, and U45–U47 behaved as declared. Three `destinations.test.ts` tests changed because the kernel's behaviour changed on purpose. They settle to a replacement destination, which now cools, so their books are created with a cooling period of 1 second and the tests wait for it. The test of a change also checks the refusal during the cooling.

### Twelfth increment

No defect was found: the new tests passed at their first run, then the full suite, and U48–U56 behaved as declared. One change came before the variants ran. If its own check were missing, `approve_payout` would have let a table constraint's raw error (23514) reach the caller. It now reports the two constraints as the refusals they back, maker and checker the same person (VR428) and a checker without a person (VR401), so U49 and U50 are declared held, as U43 is. Two tests changed: the identity test now pays out through a merchant's checker, so the search covers the new table, and the other tests' worlds name review thresholds above every amount they pay (10^37 minor units), so they test what they tested before. The kernel's default reviews every payout.

### Thirteenth increment

No defect was found: the new tests passed at their first run, then the full suite, and U57–U61 behaved as declared at their first run. The test harness's worlds name velocity caps no test reaches (10^37 minor units and 10^9 payouts) unless a test names its own, so the other tests test what they tested before; the kernel's default reviews every payout. Ten assertions in `review.test.ts` now include the review's new field, `over_velocity`, false in their worlds.

### Fourteenth increment

No defect was found in the kernel: the new tests passed at their first run, and U62–U68 behaved as declared at their first run. Four tests of earlier files failed at their first run against 0018, each because it expected what 0018 changes. Three asserted the book guard's refusal ("immutable columns") of a superuser's bare update of a threshold or a cap. The guard now lets the limits change, and the new trigger refuses the same update for want of a recorded change (VR500, "change only as its next recorded change"). The identity test's list of tables that the merchant-facing group reads column by column lacked the new record of changes. Before the variants ran, the identity test's busy tenant gained a raise of its payout limits by two people, so that the search of everything a merchant login reads covers the record; without a row there, the search would have had nothing to find.

### Fifteenth increment

No defect was found in the kernel: the new tests passed at their first run, and U69–U80 behaved as declared at their first run. One test of an earlier file failed at its first run against 0019, because it expected what 0019 changes. `ledger › history is append-only …` expected the outbox's own trigger to refuse a plain `TRUNCATE vr.outbox` (VR500). Deliveries now reference the outbox, and PostgreSQL refuses to truncate a table that another references before any trigger runs (0A000, "cannot truncate a table referenced in a foreign key constraint"). The test now expects 0A000 for the plain statement, and the trigger's VR500 for `TRUNCATE vr.outbox CASCADE`, which would also truncate the deliveries and their attempts. Two choices in 0019 follow from the security model and were made before the first run: `vr.emit` generates the event's ID before it inserts the event, because `INSERT … RETURNING` needs the new row to pass the outbox's SELECT policy, which a provisioning session does not, and the creation of a channel is an event that provisioning records; and disabling a channel locks it FOR NO KEY UPDATE, which does not conflict with the foreign-key checks of the deliveries being recorded for it at the same time.

### Sixteenth increment

No defect was found in the kernel: the changed `identities` and `migrations` tests passed at their first run against 0020, then the full suite, and U81–U83 were killed as declared at their first run. Regenerating the unsafe-variant document found one defect in the fifteenth increment's tests.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D19 | `tests/postgres/notifications.test.ts` (test defect) | Five probes printed values of the run when they failed. Two compared a claim's whole result, with its random endpoint host and signing time, with an empty list; one listed a claim's deliveries in the order the database returned them; two gave their channels random names. | The counterexamples of U72, U73, U76, U77 and U78 changed from run to run, so `docs/UNSAFE-VARIANTS.md` was not reproducible (compare D15 and D17). The fifteenth increment generated its document once and committed it with them. | The probes print a claim as its channels' names and attempts, sorted, and the endpoint test names its channels by their place in its list. Two runs, each on a fresh server, then produced identical documents. | Regenerating the document for the sixteenth increment |

### Seventeenth increment

No defect was found: the new and changed tests passed at their first run against 0021, then the full suite, and U84–U88 were killed as declared at their first run.

### Eighteenth increment

No defect was found in the kernel: the existing tests passed at their first run against 0022, and the new `scopes` tests too. The document runs of the unsafe variants found three defects in the tooling: two in the new variants, one in the normaliser of counterexamples.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D20 | `tests/unsafe/variants.ts` (tooling) | U95 and U97 replaced a condition with `AND false -- UNSAFE: …`. In both functions more text followed on the same line, a closing parenthesis and `THEN`, and the line comment swallowed it. | Applying U95 failed with a syntax error (42601), and the run stopped there, after U89–U94 were killed as declared; it wrote no document. U97 would have failed the same way. | Both write their note as a block comment, `/* UNSAFE: … */`, as U90–U92 and U94 do. | The first `--write-doc` run of the eighteenth increment |
| D21 | `tests/unsafe/variants.ts` (tooling) | U96 removed the read-scope policy from `vr.entry` and was declared killed. But the account visibility on `vr.entry` (0009) shows an api login a line only through its account, which the login reads as itself, and the read-scope policy on `vr.account` still hid every account from the key without read: the key saw no line. | The run reported U96 held, 97 of 98 as expected, and wrote a document that said "NOT as expected". | U96 is declared held and names that control. U99 removes the read-scope policy from `vr.account` alone and is killed. | The second `--write-doc` run of the eighteenth increment |
| D22 | `scripts/unsafe-variants.ts` (tooling) | The normaliser replaced a uuid cut short by an assertion message only when its first dash was kept. U90's counterexample, a payout's result cut at 400 characters, ends in the first eight hex digits of `provider_execution_id`, which differ from run to run. | The documents of the third and fourth runs differed in that line alone, so `docs/UNSAFE-VARIANTS.md` was not reproducible (compare D15, D17 and D19). | The normaliser also replaces a uuid cut before its first dash when it is the value that ends a line. No counterexample of an earlier increment changes. | Comparing the documents of the third and fourth `--write-doc` runs of the eighteenth increment |

### Nineteenth increment

No defect was found: the new `checker` tests and the changed `scopes` tests passed at their first run against 0023, then the full suite, and U100–U102 behaved as declared at their first run. Approving a payout now checks the checker scope before the person, so a service login's approval is refused with VR403 (checker) where before 0023 it was refused with VR401: three earlier tests and U50's note were changed to that before they ran.

### Twentieth increment

Two defects were found in the new migration before its first commit (D23, D24), and two in the new tests (D25, D26). The earlier tests were changed before they ran: a settlement is now a one-line batch that two people approve, and the tests that replayed a settlement or raced one against a revocation commit a batch.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D23 | `0024` `vr_api.propose_settlement_batch` | The proposal did not check whether the destination version in force had cooled. While a replacement cooled, a batch to the version it replaced was refused as superseded (VR412), and a batch to the cooling version could be proposed and approved. | Nothing settled before the cooling ended, as the commit checks it. But the maker was given the wrong refusal, and a batch to a destination not yet in force could be approved. | The proposal checks the cooling as the commit does, before the destination it names. | Review against `cooling › session theft + changed destination …` before the first run. That run, on the server that had applied the earlier text, showed it: VR412 in place of VR423. |
| D24 | `0024` `vr.check_settlement_batch` | The batch check was SECURITY DEFINER, which D4 fixed in 0001 and 0002. A definer reads under the owner's forced RLS, which shows only the session login's tenant, so for a superuser's edit of a batch the check found no batch. | A superuser's edit of a batch failed with P0002 ("query returned no rows") instead of the check's own refusal (VR500). The edit was refused either way, and commands were unaffected. | SECURITY INVOKER, as 0002's journal check: it reads as the writer. | `batches › altered batch after approval …` and `batches › a partial receipt shows the remaining amount …` at their first run |
| D25 | `tests/postgres/batches.test.ts` (test defect) | The test of two commits at once compared the refused commit's whole message with the database's. The client prefixes it with the command and the code (`commit_settlement: VR409 …`). | False failure at its first run | It compares the code and matches the message. | The first run of `batches` |
| D26 | `tests/postgres/batches.test.ts` (test defect) | The partial-receipt test expected VR500 when the superuser moves a received batch back to PARTIAL. The state guard refuses an illegal transition with VR412, as for every guarded state machine. | False failure at the second run | It expects VR412 and the transition in the message. | The second run of `test:pg` |

### Twenty-first increment

No defect was found: the three new `rejection` tests passed at their first run against 0025, then the changed `identities` tests, the suites they touch and the full suite, and U110–U115 behaved as declared at their first run. One probe was reordered before the document was written. U111's first counterexample was the maker's payout key, which also holds the read scope, refused as the maker (VR428). The test now tries a reading key first, and the retained counterexample shows that key rejecting the payout.

### Twenty-second increment

No defect was found: the two new `rejection` tests passed at their first run against 0026, then the suites they touch and the full suite, and U116–U119 behaved as declared at their first run.

### Twenty-third increment

No kernel defect was found: the new `rejection` test passed at its first run against 0027, then the full suite, and the variants the increment changes behaved as declared at their first run.

One observation about earlier evidence, not about the kernel's behaviour: the two data checks at the end of 0025 (no decision recorded before it other than APPROVED; no payout review holding two decisions) read as the migrator, under the owner's forced row security, which shows the migrator no tenant's rows. On the development server after the full suite, the superuser counted 48 decisions and the migrator, after `SET ROLE vr_owner` as migrations run, none. On a populated database those two checks would pass without reading a row. They could not fail there anyway: the columns they check were added by 0025 itself, with APPROVED and no rejection for every earlier row. The checksums of applied migrations are pinned, so 0025 stays as it is; 0027 checks the catalog only. The only migrations that write data outside the reference tables update `vr.login_binding` (0022, 0023), which has no row security, so those writes and 0023's checks of them see every row.

### Twenty-fourth increment

One kernel defect was found, in 0026, while the withdrawal's lock order was being written (D27). A scratch test reproduced it on 0027 before the fix. The new `withdrawal` tests passed at their first run against 0028, and the variants the increment adds or changes behaved as declared at their first run.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D27 | `0026` `vr_api.reject_proposal` | A rejection locked its proposal row FOR UPDATE and then, writing its event's outbox row, the tenant FOR KEY SHARE through the outbox's foreign key. An approval of a resume (0013) locks the tenant FOR UPDATE and then its proposal row. A rejection and an approval of one resume proposal at the same time could each hold the lock the other waited for. | After `deadlock_timeout` PostgreSQL aborted one of the two with 40P01, and the other's decision stood. The kernel client retries 40P01, so the aborted command came back about a second late as the refusal of a decided proposal (VR409); a client without retries saw the deadlock. The evidence for 0026 said that the two wait for each other at the proposal row. Its test raced corrections and invoice reversals, whose approvals do not lock the tenant FOR UPDATE. | 0028 re-creates `reject_proposal` to take the tenant FOR KEY SHARE before its proposal row, as the withdrawal does. | Reading the lock order while writing the withdrawal. A scratch test on 0027 then deadlocked three times in three runs, with the approver's retries off. Now `withdrawal › a rejection or a withdrawal of a resume and its approval at the same time …`, U134 and U135 |

One earlier test changed with the table. The rejection test of 0025 forged `WITHDRAWN` as a decision the table did not know. Since 0028 the table knows it, and it refused the forged row because the row names a checker and no withdrawer (`approval_consumption_decided_by`), before it checked the decision: the test failed at its first run against 0028. It now forges `CANCELLED`, which the table refuses for its decision (23514), as before. Four refusals of a decided proposal in that file now expect the new message, "this proposal was already approved, rejected or withdrawn".

### Twenty-fifth increment

No defect was found in the code this increment adds: the new `cancellation` tests and the changed `identities` test passed at their first run against 0029, and U136–U144 behaved as declared at their first run.

One defect was found in 0024 while this report was being written, by asking what a restore does to a cancellation. The twenty-sixth increment fixed it.

| # | Where | Defect | Effect | Fix | Found by |
|---|---|---|---|---|---|
| D28 | `0024` `vr_api.approve_settlement_batch` and `vr_api.commit_settlement` | Neither the proposal nor the approval of a settlement batch carries the authority epoch. A recovery advances it, and that fences a payment instruction restored from a backup (0008). Nothing fences a restored batch. | After a restore, a batch that was committed or cancelled since the backup is APPROVED again, and one that was approved since is undecided again. Once two people have resumed the tenant, operations can commit it until its approval expires. A batch whose instruction the processor already has would be settled twice. The exposure that the two people approve names no batch. | Not fixed in this increment, but by 0030 in the twenty-sixth: the proposal of a batch records the authority epoch, its digest covers it, and the approval and the commit refuse an older one (VR423). Until then the stop was a procedure: while the recovery keeps the tenant paused, finance cancels every approved batch (0029) and rejects every undecided one (0025), and proposes anew what the processor's statement shows was never settled. | A scratch test on 0029 that committed such batches a second time, and showed that the procedure stops them (see "Run history"). Since 0030: `recovery › a settlement batch proposed before the recovery settles nothing after it …`; U145 and U146 |

### Twenty-sixth increment

This increment fixes D28, which the twenty-fifth found in 0024. No defect was found in the code it adds: the new tests in `recovery`, `batches` and `migrations` passed at their first run against 0030, and U145–U148 behaved as declared at their first run.

### Twenty-seventh increment

No defect was found in the code this increment adds: its five new tests passed at their first run against 0031, and U149–U163 were killed at theirs.

It closes a gap that the twenty-sixth increment recorded and left open. After a restore a second person could approve a correction, a settlement destination or a raise of payout limits that had been rejected since the backup, and nothing that two people approved to resume the tenant showed a destination that had been revoked since (see "Restore exercise").

### Twenty-eighth increment

One defect was found in the new migration before its first commit (D29), and one in a new unsafe variant (D30). The four new tests had passed at their first run against the migration's first text, so they did not notice D29; they do now.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D29 | `0032` `vr_api.reconstruct_settlement` | A receipt was compared with the ledger, but not with other receipts. While a batch waited for its money (UNFUNDED), nothing in the ledger named its obligations, so a second receipt that gave the batch other ones was taken as unfunded too. And a contradiction that an unfunded receipt met when it was presented again was answered, but not recorded as an incident. | Once the money was there, whichever of the two was presented again first was rebuilt, and the other was answered as rebuilt as well. With the money in the book from the start, the second one was a CONFLICT. The perimeter was frozen either way. | A receipt that names the batch or an obligation of an unfunded one, and differs from it, is a CONFLICT. An unfunded receipt is compared with the ledger each time it is presented, and a contradiction found then is recorded like any other. | Re-reading the migration before its first commit. Now `settlement-receipts › a receipt is checked against the backup …` and U179 |
| D30 | `tests/unsafe/variants.ts` (tooling) | U174 let the posting itself refuse an unfunded receipt. A posting locks its balances in the order of their account ids, which are random, so the refusal named M200 in one run and P100 in another. | The documents of two runs differed in that line, so `docs/UNSAFE-VARIANTS.md` was not reproducible (compare D15, D17, D19 and D22). | U174 refuses the receipt with a message of its own. | Comparing the documents of the first two `--write-doc` runs |

The increment closes a gap that the last two increments recorded and left open: the restored ledger did not know a settlement committed after the backup, and its money was available again (see "Receipts of settlements").

### Twenty-ninth increment

This increment fixes a defect of 0019 (D31). No defect was found in the code it adds. Of its four new tests three passed at their first run; the fourth failed on a mistake in the test (see the run history).

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D31 | `0019` `vr_api.claim_notifications` | The claim of a tenant's notifications asked neither for a recovery nor for a pause. A worker on a restored database could claim every delivery that the backup held as pending, while the receipt inventory was still open and before two people had seen the tenant. | The events went out at once, also to a channel that one person had disabled on the lost primary since the backup, as the backup has it active. RB05 says "no live outbox replay". No money moved: an event instructs nothing. | After a recovery the claim is refused (VR423) until two people have resumed the tenant, and the exposure they approve names the active channels (0033). | Designing this increment from the list of stops that the resume did not show (see "Restore exercise" as it stood until then): a disabled channel was on it, and nothing made its deliveries wait for the resume. Now `recovery › a restored tenant sends no notification before it resumes …`, and U180–U182 |

The increment also closes a gap that the twenty-seventh and the twenty-eighth recorded and left open: the resume did not show a party role revoked, an api login narrowed or a notification channel disabled since the backup (see "What a restore turns on again").

### Thirtieth increment

No defect was found in the code this increment adds.

It closes a gap that the twenty-ninth recorded and left open: a revoked party role and a narrowed api login were recorded and announced to nobody, so after a restore people found these two stops only in their own records (see "Announced access changes").

### Thirty-first increment

One defect was found in the new migration before its first commit (D32). The new tests had passed against the migration's first text; the test that found it was extended afterwards.

| # | Where | Defect | Effect before the fix | Fix | Found by |
|---|---|---|---|---|---|
| D32 | `0035` (first text), with `0009` `vr.bind_instruction_roles` | Every instruction names the role versions it was accepted under, and the table refuses one without both roles in force (0009). A reconstruction recorded its instruction through the same table, so its approval was refused (VR423) once the fund holder's role had been revoked since the recovery, although the order had left before. | The perimeter stayed frozen, and the debit waited, until someone granted the role again: a grant that its contract no longer bore. No money moved. | A reconstructed instruction names no role versions: it was accepted on the lost primary, under versions that the restored registry may not hold. The table takes an instruction without them only as the one that a receipt showed missing, with the ids, the amount, the digest and the epoch that the receipt names. | Extending the new tests before the first commit: `order-reconstruction › what the order rested on …` now revokes the role and lowers the payout limits first. And U237 |

The increment closes a gap that every increment since the second recorded and left open: the receipt of a payment that the backup lacked froze its perimeter for good, and the payment's debit was booked as an unexplained one (see "Reconstruction of a missing order").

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
| 0008_recovery | `344e7e10e5493d5692387bcea4a6b94e7ae6330a6103b32f5814efd0257e6fc3` |
| 0009_registry | `14880c7c1184761a829a85f898cfd42f05d9b50be056d83a381808ba5aed6a47` |
| 0010_corrections | `544e399dc637bf4099ed586f46e975d575179ec62d1935498222f9d761cee6eb` |
| 0011_settlement_destinations | `466985e476162a54554f9015dd8578004cf7ff65fcc8b685c240c0f98eef4f80` |
| 0012_staff_identity_visibility | `22750f3df3113432a32dd2a3f0f4a085a276e91c5a4d306cfbf34c57db69c9d8` |
| 0013_two_person_resume | `3f464cdfbf445e8f08ef2b4665eb0e785a8fcb7740f31bb6da31eb25e2355475` |
| 0014_count_cash_once | `fa64a0a5ea468cd57e9a98f701940bc0a7af359b3952714175df3e1a46e1e3a4` |
| 0015_destination_cooling | `d8f76e3987c8d13aecf63e372309f5f5c5755578b03a655426733ba5c0fd01d5` |
| 0016_payout_review | `ea3a01f928113356359a704c40d664952e1b20a7ddbf6c20f637a23333048200` |
| 0017_payout_velocity | `3aff5c578d8dd778f96121ab4d89b0e574ca15cc8751f21b846b3b2a0cedd857` |
| 0018_payout_limit_changes | `87f3b05069f2ad3d3f74fa57e2d1e7c2cc757a80b5e611aec722fc61a31d0aaa` |
| 0019_notification_delivery | `df29a8bda7f03bf7737c90d906ac7be330b75151f67b3c626abf72272c777ddc` |
| 0020_service_identity_visibility | `43d4aa80beef63612dec488b8293e409151eca3c19dbdf74f6eabaab4802dbfa` |
| 0021_beneficiary_caps | `b79c35de7442776bae17fbcf2b824e4ead0d4714d589342c14cead0d435be38d` |
| 0022_api_key_scopes | `f2efa6a9c220e723a9e4456f9f91fd3e5b288821a8c48cdc30c444945ef60005` |
| 0023_payout_checker_scope | `43ebb5537a3dc953c44bf0e62c0f62970cfbc9e9991a0f0e7ec8aaed4dc2efdc` |
| 0024_settlement_batches | `d61fc62c852614309701275c752e58df73ceeb51608dab8d92b3e920f8631e36` |
| 0025_checker_rejection | `8f5b69f6b62583a7f55e5b0bea4833684536ccda3e8ca427f36d7da26c21092c` |
| 0026_proposal_rejection | `702eae5288f61caac1a1d921d823acd0db4df5f5ed9a146baa0d5dd0cd38942f` |
| 0027_decision_independence | `9fcbddbb66f7b31584d9aa898198a5871cee21d665bd599c6a224af63cd5ee36` |
| 0028_proposal_withdrawal | `ec24679c4fc9051071cabc5865028ae86dc9d9d607834214aa58089832bd9723` |
| 0029_batch_cancellation | `e9fb91e0b692da1bae4a798d3f9a994a08a7e70b3f71b3803d880e9a000fa1b1` |
| 0030_batch_epoch | `e300574cb04acd266325d3cd0ba55799f1d2fbcfca52d7427dfa0fb0a1dc06b1` |
| 0031_proposal_epoch | `df415834df9ea4911e456ebac7165e4cad5196648e7bc50a754126fcd4cbdf58` |
| 0032_settlement_receipts | `e1d3588440ea578b2f5423517da48f0560126b8737531e5b9ae929a29b7aaf7a` |
| 0033_resume_shows_access | `3d61e28eb5db2057ddfb2eeb2ed178c9c81d4f04536dd4d9cf983975de7a6d84` |
| 0034_access_events | `1c84e66dc92480686df3af0a6e365851e6973c2e6292fa708672589579e5b5c9` |
| 0035_order_reconstruction | `b3810e4975ca51506b2c848efba4729dc66df4b5f04c6b60d09b6c78731e2989` |

The second increment added 0008 and left 0001–0007 unchanged. The fifth added 0009 and left 0001–0008 unchanged. The sixth added 0010 and left 0001–0009 unchanged. The seventh added 0011 and left 0001–0010 unchanged. The eighth added 0012 and left 0001–0011 unchanged. The ninth added 0013 and left 0001–0012 unchanged. The tenth added 0014 and left 0001–0013 unchanged. The eleventh added 0015 and left 0001–0014 unchanged. The twelfth added 0016 and left 0001–0015 unchanged. The thirteenth added 0017 and left 0001–0016 unchanged. The fourteenth added 0018 and left 0001–0017 unchanged. The fifteenth added 0019 and left 0001–0018 unchanged. The sixteenth added 0020 and left 0001–0019 unchanged. The seventeenth added 0021 and left 0001–0020 unchanged. The eighteenth added 0022 and left 0001–0021 unchanged. The nineteenth added 0023 and left 0001–0022 unchanged. The twentieth added 0024 and left 0001–0023 unchanged. The twenty-first added 0025 and left 0001–0024 unchanged. The twenty-second added 0026 and left 0001–0025 unchanged. The twenty-third added 0027 and left 0001–0026 unchanged. The twenty-fourth added 0028 and left 0001–0027 unchanged. The twenty-fifth added 0029 and left 0001–0028 unchanged. The twenty-sixth added 0030 and left 0001–0029 unchanged. The twenty-seventh added 0031 and left 0001–0030 unchanged. The twenty-eighth added 0032 and left 0001–0031 unchanged. The twenty-ninth added 0033 and left 0001–0032 unchanged. The thirtieth added 0034 and left 0001–0033 unchanged. The thirty-first added 0035 and left 0001–0034 unchanged.

## Unsafe variants

`scripts/unsafe-variants.ts` gives the P0 criterion "retained failing unsafe-model counterexample" an executable form for this kernel. The variants are in `tests/unsafe/variants.ts`; the results, with every counterexample, are in [UNSAFE-VARIANTS.md](UNSAFE-VARIANTS.md).

- **How a variant runs:**
  - It gets a disposable copy of the migrated database under test (`CREATE DATABASE … TEMPLATE`).
  - Its edits replace text inside kernel functions in that copy only, for example a guard's condition becomes `false`. A grant edit gives a runtime group back SELECT on a whole table.
  - The named probe tests run against the copy, and the copy is dropped.
- **Control:** every probe must first pass against an unmodified copy, or the run stops. A failure is therefore caused by the edit alone.
- **Outcomes:**
  - KILLED: a probe failed, and its normalised failure is retained as the counterexample. Ids, hashes and times are replaced by placeholders. Two runs with `--write-doc`, each on a fresh server, produced identical documents (D15, D17, D19, D22, D30).
  - HELD: every probe passed, and the variant names the second control that kept the property.
  - The run fails if any variant's outcome differs from its declared expectation.
- **Result:** 204 killed and 33 held, each as expected. U12 removes the floor check in `vr.post_journal`. The balance-row trigger `vr.check_balance_row` still refuses a negative protected balance, so the variant is held. U11 removes both checks and is killed.
- **The registry (U19–U21).** U19 removes the fund holder's role check from the execution gate. Its probe tries `commit_dispatch` first, which only the gate protects; `accept_payout` would also meet the role binding of the new instruction. U20 removes the party lock that makes a role change wait for the commands in flight. U21 opens the merchant account visibility policy.
- **The corrections (U22–U24).** U23 lets unverified evidence correct a prefund, and U24 a statement line about another movement. Each is killed because the weakened command succeeds. U22 lets the maker approve their own correction; it was killed the same way until 0027, and the table of decisions now holds it (U120–U128 below).
- **The settlement destinations (U25–U28).** U26 applies a stale approval on top of a newer destination, as the next version. U27 settles to a superseded version; since 0024 it removes the commit's check, and a batch approved before the change commits to the version it replaced. U28 trusts the stored digest of a proposal edited behind the kernel's back (RT-D02). Each is killed because the weakened command succeeds. U25 lets the maker approve their own destination; it was killed the same way until 0027, and the table of decisions now holds it.
- **Staff identities (U29–U30).** U29 gives merchant logins whole approval rows again, and the search of everything they read finds the maker's and the checker's logins and persons. U30 gives them whole journal rows, and the search finds the logins of every purpose that recorded a journal.
- **Resume and unfreeze (U31–U41).** U32 makes a pause while paused change nothing, so an earlier resume proposal stays valid. U33 and U38 drop the check that the exposure is still the one proposed, and U34 trusts the stored digest of a proposal edited behind the kernel's back. U36 and U37 let two people unfreeze a perimeter with a deficit or with a gap that a recovery found; since 0035 the gap of U37 is a contradiction or a settlement that the backup lacks, as a missing payment is reconstructed. U39 unfreezes while the receipt inventory is open. U40 and U41 read the authority epoch instead of locking it. U15, which lets a tenant resume during a recovery, now edits `approve_resume`, as `prov_resume_tenant` is gone. U31 and U35 let the proposer approve their own resume or unfreeze; both were killed until 0027, and the table of decisions now holds them.
- **Count cash once (U42–U44).** U42 compares account references as written, so a respelled reference counts the same processor account again; it mirrors the foundation's copied-backing counterexample. U43 removes the command's refusal of a virtual allocation or cash; the table constraint `funding_perimeter_entry_profile` still refuses the row and the command reports the same refusal, so the variant is held. U44 gives the available processor claim (P100) of new books no floor, so a reservation checks the entitlement but not the accessible backing.
- **Destination cooling (U45–U47).** U45 puts a replacement destination in force at its approval, for the batch's proposal and its commit since 0024, and the session-theft test settles to the attacker's account during the cooling. U46 makes a replacement wait a token second instead of its book's period. U47 counts the cooling from the proposal, so a proposal that waited out the period is approved and settled at once. Each is killed. The table constraint that refuses an approved replacement without a cooling is tested directly, by a superuser insert (23514); the variant runner does not edit constraints.
- **Payout review (U48–U56).** U48 lets the gateway dispatch a payout nobody approved, and the session-theft test's first payout goes out. U51 records an approval of any digest, U52 one after the hold ran out, and U53 one while the tenant is paused. U54 lets a review that nobody approved make its beneficiary known, U55 exempts a payout of exactly the high-value threshold, and U56 pays new beneficiaries unchecked. Each is killed. U49 lets the maker approve their own payout: the table constraint `payout_review_independent` still refuses it, and the command reports it as the same refusal (VR428). U50 lets a service login approve: until 0023 the table constraint `payout_review_approval` refused it the same way (VR401); since 0023 a service login holds no checker scope, and the scope check refuses it first (VR403). Both are held. The constraints are also tested directly, by superuser updates (23514).
- **Payout velocity caps (U57–U61).** U57 ignores the amount cap and U58 counts a payout only once it is dispatched: in the key-theft test the payouts queued past the cap then need no checker. U59 ignores the count cap, and the window test's third payout needs none. U60 leaves the payout itself out of the cap, and 3,001 on 7,000 taken under a cap of 10,000 needs none. U61 lets the payouts of a book read the caps side by side: a payout accepted while another is still open reads nothing taken and needs no checker. Each is killed.
- **Payout limit changes (U62–U68).** U64 reverses the direction of the window, so one person shortens it as a lowering. U65 lets a proposal outlive a change of the limits it was made for, and a second raise applies on top of the first. U66 approves a raise while the tenant is paused. U67 lets the book take any limits without a recorded change, and a superuser's bare update succeeds. U68 gives merchant logins the whole record of changes, and the search of everything they read finds the checker's login and person. Each is killed. U62 lets the lowering command take raises and U63 lets the proposer's own person approve. The record's constraints `payout_limit_change_raise_approved` and `payout_limit_change_independent` still refuse those changes, and the commands report them as the same refusals (VR412, VR428), so both are held. The constraints are also tested directly, by superuser inserts (23514).
- **Notification delivery (U69–U80).** U69 records an event without its deliveries. U70 fans events out to a disabled channel, and U71 lets a worker claim a disabled channel's pending deliveries. U72 ignores a lease that another worker holds, and U73 ignores the backoff. U74 lets the late failure of an attempt that lost its lease reschedule a delivery that another attempt holds. U75 leaves a delivery pending after its last allowed attempt fails, and U76 lets a claim send a delivery again after its last attempt lost its lease. U77 accepts a private or loopback address as an endpoint, and U78 an internal host name such as `metadata.google.internal`. U80 gives merchant logins the attempts, and the search of everything they read finds the reconciliation worker's login. Each is killed. U79 removes the tenant filters of the claim and of the report. Row-level security, which is forced on the kernel's owner, still shows a worker only its own tenant's deliveries: another tenant's worker claims nothing and its report is refused as out of scope (VR403), so the variant is held.
- **Service identities (U81–U83).** U81 gives the gateway whole approval proposals again, and the search of everything it reads finds the logins and persons that proposed. U82 gives the evidence service whole payout reviews, and the search finds the merchant logins of a payout's maker and checker and the checker's person. U83 gives the notifications worker whole channel rows, and the search finds the operations login and person that disabled a channel. Each is killed.
- **Payout caps per beneficiary (U84–U88).** U84 ignores the amount cap per beneficiary, and U87 counts a payout only once it is dispatched: in the key-theft test the third payout to the player then needs no checker. U85 ignores the count cap, and U86 gives each version of a beneficiary caps of its own: in the test of what counts, the third payout then needs none. U88 reverses the direction of the amount cap per beneficiary, so one person raises it as a lowering. Each is killed.
- **API key scopes (U89–U99).** U89 gives a login bound without naming scopes every scope, and the default test's reading login pays out. U90, U91 and U94 let the read scope stand for payout or collection in `accept_payout`, `register_beneficiary` and `accept_refund`, and U92, since 0023, for the checker scope in `approve_payout`: the reading login pays out, registers, refunds and approves. U93 lets a collection key cancel payouts. U95 ignores the read scope in the policy's function, and U99 lets the accounts through their policy: the payout key without read sees rows. U97 lets a narrowing widen. U98 checks the scope without holding the binding, so a narrowing does not wait for a payout in flight. Each of these is killed. U96 lets the ledger's lines through their own policy and is held: their account visibility (0009) shows an api login a line only through its account, read as the login itself, and the accounts stay hidden.
- **The checker scope (U100–U102).** U100 lets the payout scope stand for the checker scope in `approve_payout`: a second maker approves the first maker's payout. U101 lets the checker scope stand for the payout scope in `accept_payout`: the checker's key pays out. Both are killed. U102 removes the binding's own check and is held: the table constraint `login_binding_checker_person` still refuses a service login the checker scope, and the command reports it as the same refusal (VR422).
- **Settlement batches (U103–U109).** U103 lets operations commit a batch under any digest, and the forged digest commits it. U104 trusts the stored digest, and the batch whose lines were edited behind the triggers' back commits as edited, 4,999 and 1. U106 approves a batch proposed before the destination changed. U108 marks a batch received, with its total, on its first receipt and stops recomputing what it received: the merchant reads it RECEIVED after 1,000 of 5,000. U109 stops the recomputation alone, and the superuser's forged receipt stands. Each is killed. U107 removes the commit's once-check and is held: the table constraint `obligation_batch_line` refuses a second obligation for a line, and the command reports it as the same refusal (VR409). U105 lets the maker approve their own batch; it was killed until 0027, and the table of decisions now holds it.
- **Checker rejection (U110–U115).** U110 records a payout's rejection and keeps its hold: the book still holds 830 where only the other payout's 100 should be held. U111 lets a reading key reject payouts, and it cancels the payout under review. U115 records a batch's rejection under any digest. Each is killed. U112 lets the maker of a payout reject it and is held: the table constraint `payout_review_independent` still refuses the rejection, and the command reports it as the same refusal (VR428). U114 removes the check that a batch proposal is still undecided and is held: the primary key of `approval_consumption` refuses a second decision, and the command reports it as the same refusal (VR409). U113 lets the finance maker reject their own batch; it was killed until 0027, and the table of decisions now holds it.
- **Rejecting any proposal (U116–U119).** U117 records a rejection under any digest and is killed. U116 lets a maker reject their own proposal: until 0027 the finance maker rejected the destination they proposed, and the table of decisions now holds it. U118 removes the check that a proposal is still undecided and is held: the primary key of `approval_consumption` refuses a second decision, and the command reports it as the same refusal (VR409). U119 drops the tenant from the command's lookup and is held: row-level security on `vr.approval_proposal`, forced on the kernel's owner, still hides another tenant's proposals, and the command answers VR403.
- **Two people in the table of decisions (U120–U128).** U120 removes the table's rule, and the superuser's insert of the maker's approval of their own correction is recorded. U121–U128 are U09, U22, U25, U31, U35, U105, U113 and U116 with that rule removed too: through the commands the maker approves their own reversal, correction, destination, resume, unfreeze and batch, and rejects their own batch and destination proposal. Each is killed. U09, U22, U25, U31, U35, U105, U113 and U116 alone are held: the table refuses the decision and reports it as the commands' own refusal (VR428).
- **Withdrawal by the maker (U129–U135).** U130 records a withdrawal under any digest, and U133 lets a maker withdraw through a login of the purpose that did not propose. U134 makes the withdrawal lock its proposal before the tenant, and U135 makes the rejection do so again, as before 0028; with an approval of a resume at the same time, each deadlocks. Each is killed. U129 lets a person other than the maker withdraw: the foreign key from the withdrawer to the proposal's maker holds it, and the command reports it as its own refusal (VR403). U131 withdraws a decided proposal, and the consumption's primary key holds it (VR409). U132 lets a maker withdraw through a login of another tenant, and row-level security holds it: the command finds no such proposal (VR403).
- **Cancellation of an approved batch (U136–U144).** U136 lets operations commit a cancelled batch, and U138 lets finance cancel a committed one: the batch's state machine holds both (VR412). U137 is U136 with the batch's row unguarded and its cancellation undone by the commit: the race test sees both commands succeed. U139 cancels without locking the book or the batch, and is held: its UPDATE waits for the row the commit wrote, and the state machine refuses the rest. U140 cancels under any digest. U141 looks for the batch in every tenant, and row-level security holds it (VR403). U142 cancels only in an open tenant and book, and a batch over a frozen book cannot be taken back. U143 does not recompute a cancelled batch, and an obligation is written into it. U144 gives merchant logins the whole batch back, and the search of everything they read finds who cancelled. U137, U140 and U142–U144 are killed.
- **Authority epoch of a settlement batch (U145–U148).** U145 commits, and U146 approves, a batch of an older epoch: the restore test sees a restored batch commit and a restored proposal approved. U147 reads the epoch at the commit without holding it: an advance no longer waits for the commit. U148 leaves the epoch out of the digest: an older batch that was given the current epoch still digests. All four are killed.
- **Authority epoch of every other proposal (U149–U160).** Three variants for each of a prefund correction (U149–U151), a settlement destination (U152–U154), a change of payout limits (U155–U157) and an invoice reversal (U158–U160). The first approves a proposal of an older epoch: the restore test sees a correction, a destination and a reversal that were stopped on the lost primary take effect, and the `epochs` test sees an older raise of the limits approved. The second reads the epoch at the approval without holding it: an advance no longer waits for the approval. The third leaves the epoch out of the digest: an older proposal that was given the current epoch still digests. All twelve are killed.
- **Exposure of a resume (U161–U163).** U161 leaves the settlement destination out of the exposure, U162 the payout limits and U163 the approved batches. Two people then resume a tenant whose destination was revoked, whose limits were lowered or whose batch was cancelled after the proposal. Each is killed.
- **Receipts of settlements (U164–U179).** U164 rebuilds a settlement under new obligations, and the bank evidence of the lost one finds nothing to discharge. U165–U168 each leave one comparison out: of the digest, the lines, the epoch, and the recorded obligations. With the digest or the epoch ignored, a receipt that contradicts the batch settles it; with the lines or the obligations ignored, the ledger's own checks refuse the posting, but the contradiction is neither recorded nor counted. U169 leaves the perimeter open over a settlement the backup lacks, and U178 freezes it without the incident that keeps it frozen. U170 counts only the receipts of payments. U171 cancels a restored batch while the inventory is open, U172 one whose receipt is unfunded, and U173 reads the recovery without holding the epoch. U174 refuses an unfunded receipt instead of counting it, and U175 lets two people unfreeze its perimeter. U176 takes a receipt of the epoch in force. U177 answers a known reference with other content as the first one. U179 does not compare a receipt with one that waits for its money. All sixteen are killed.
- **What a restore turns on again (U180–U194).** U180 lets a worker claim at once on a restored database: the four pending deliveries go out, two of them to the channel that was disabled since the backup. U181 ends the wait with the receipt inventory, and U182 leaves out a tenant that was already paused when the recovery was declared. U183 lets every pause hold the notifications back, U184 takes a tenant created after the recovery for a restored one, and U185 lets a pause after the resume start the wait anew: each refuses a claim that should go through. U186 claims, and U187 creates a tenant, without holding the epoch: a recovery no longer waits for them. U188–U191 each leave one thing out of the exposure: the api logins, the channels, the merchant's role, the fund holder's role. With one of the roles left out, two people resume a tenant although that role was revoked, or a version of it scheduled, after the proposal. U192 leaves out a version scheduled for later, and the resume is approved although one was scheduled since. U193 names the api logins, and the search of everything a merchant login reads finds the names. U194 shows the path of an endpoint with its token. All fifteen are killed.
- **Announced access changes (U195–U208).** U195 announces a role change to nobody, and U203 a narrowing: after a restore nothing says that the role, or the key, which the resume shows had been stopped. U196 leaves out the fund holder's role. U197 tells every tenant with money at the fund holder, whatever its asset, U198 every merchant, and U199 a tenant once for each of its perimeters. U200 puts the reason of a revocation into its event, and U206 the login's name into that of a binding, where the search of everything a merchant login reads finds it. U201 records the owner of the command's function as who changed a role. U202 binds a key without a word to its tenant. U204 announces a narrowing with the scopes as they were, and U205 one that changes nothing. U207 creates a perimeter, and U208 a tenant, without holding its party: a role change at the same time misses it. All fourteen are killed.
- **Reconstruction of a missing order (U209–U237).** U209 takes the facts of a reconstruction without checking them against the receipt, and a fee cap of 21 for one of 20 is proposed. U213 approves a proposal of an older epoch, U214 reads the epoch without holding it, and U215 leaves the epoch out of the digest. U216 approves an expired proposal, U217 one under any digest and U218 one edited in the store, and U219 leaves the merchant's reference out of the digest. U222 books a debit, and U223 a fee, of an execution the ledger does not know while its order may still come back: it is an unexplained one, and the order could no longer return without counting it twice. U224 lets a waiting debit leave the perimeter open, U225 lets a debit wait only while the inventory is open, and U226 lets one wait that no receipt explains. U227 and U228 let two people unfreeze a perimeter while an order is missing or a debit waits for it, and U229 answers a receipt with any order under its identities. U230 reconstructs an order over a debit already booked as an unexplained one, U231 a refund without using its original payment's remainder, U232 one over a payment that is not released, and U233 an order under a new id. U234 and U235 do not look for the instruction again under the book's lock, so the evidence that waited for an approval in flight misses its order. U236 lets the database's own error reach the checker when another order holds the id or the reference. U237 takes any instruction for a reconstruction, and it names no roles. These twenty-four are killed. U210 does not compare the rebuilt instruction with the receipt and is held: the proposal took only facts that give the receipt's digest, and its own digest covers them. U211 lets the maker approve their own reconstruction, and the table of decisions holds it (VR428); U212, with that rule removed too, is killed. U220 approves a decided proposal, and the primary key of `approval_consumption` holds it (VR409). U221 does not look for the order again at the approval, and the ledger's own keys hold it (VR409). U16 now edits `vr.rebuild_dispatch`, which records the dispatch of a surviving order and of a reconstructed one, and the tests of both kill it.
- **Relation to the foundation:** its TLA+/TLC unsafe models were not available. U03, U04 and U11 reproduce their unsafe release and overspend behaviour on the SQL kernel. The abstract model test is a probe for U04 and U11 and catches both.
- `verify` runs the variants after the PostgreSQL tests pass. `npm run unsafe -- --write-doc` regenerates the document.

## Restore exercise (bounded, after runbook RB05)

`tests/postgres/recovery.test.ts` and migration 0008 cover the foundation's open gap "missing-order recovery" within the bounded proof the foundation describes. Since 0032 the receipts of settlements are part of it, since 0033 what goes out to the tenants' notification channels, and since 0035 the reconstruction of a missing order: see "Receipts of settlements", "What a restore turns on again" and "Reconstruction of a missing order".

**The scenario:**

1. A primary database holds two merchants with prefunded orders.
2. A backup is taken (a copy of the primary).
3. On the primary, order A is dispatched and executed. Order B is accepted and dispatched with an unknown outcome.
4. The primary is lost, and the backup is restored.

**What the tests show:**

- **The restored database is consistent.** `migrate` finds nothing to apply, and book integrity holds.
- **Recovery starts under a new authority epoch.** `prov_begin_recovery` advances the epoch and pauses every active tenant.
- **Nothing restored is released or sent while the receipt inventory is open:**
  - restored holds cannot be cancelled or expire (VR423);
  - a restored settlement batch cannot be cancelled (VR423, since 0032);
  - restored instructions cannot be dispatched or sent;
  - no new order is accepted, and no tenant resumes, even on two people's approval;
  - execution evidence for a restored, undispatched instruction is deferred (VR412), and the observation stays recorded.
- **A surviving order is rebuilt from its dispatch receipt.** J06 is posted under the original recognition key. A's journals J05, J06 and J07 have the same keys and payload hashes as on the lost primary. The deferred evidence is then recognised as A's execution.
- **A missing order fails closed until two people reconstruct it (0035).** B's receipt names an order the backup does not have. The perimeter is frozen, and an incident records the amount. B's debit waits (`PENDING_RECONSTRUCTION`): it posts nothing, and no order is invented. After the inventory and the resume, two people cannot unfreeze the perimeter while B is missing (VR423). One person in finance proposes B from the merchant's records, and another approves it: B is back under its original ids, UNKNOWN, with J05 and J06 as the lost primary recorded them, and it cannot be sent again. The unfreeze is still refused while B's debit waits. Presented again, the debit is B's execution; then two people unfreeze the perimeter, and a payout goes out.
- **Receipts are checked against the backup.** A receipt that contradicts the backup is a CONFLICT and freezes the perimeter. A reused receipt reference with different content is refused. Receipts are taken only during an open recovery and only for an older authority epoch.
- **The inventory completes only when complete.** The number of receipts presented must equal the number the receipt store lists for the gap. After that:
  - expired holds are released;
  - instructions prepared under the old epoch cannot be sent and are cancelled instead;
  - new orders dispatch under the new epoch, once two people resume the tenant;
  - the frozen perimeter stays frozen, and two people cannot unfreeze it (VR423) while B is missing or its debit waits.
- **A restored settlement batch settles nothing (0030).**
  - The backup holds two approved batches and a proposal. After it, on the primary, the first batch is committed, finance cancels the second, and the proposal is approved and committed. The primary is lost before any instruction left for the processor, so the store lists no receipt.
  - The restored database shows the two batches APPROVED and the proposal undecided. While the recovery keeps the tenant paused nothing commits (VR423).
  - After two people resume the tenant, the commits of the two batches and the approval of the proposal are refused: they were made under the epoch before the recovery (VR423). No line is posted. Finance cancels the two and rejects the third.
  - The line that was never settled is proposed and approved anew while the tenant is still paused, and commits after the resume.
- **A settlement that did go out is rebuilt from its receipt (0032).** See "Receipts of settlements".
- **Nothing else proposed before the recovery is approved after it (0031).**
  - The backup holds four undecided proposals: a prefund correction, a settlement destination, a raise of payout limits and an invoice reversal. After it, on the primary, a checker rejects three and the maker withdraws the destination. The primary is lost.
  - The restored database shows the four undecided. Their approvals are refused, because they were made under the epoch before the recovery (VR423). The balances, the limits and the invoice are unchanged.
- **The resume shows what came back (0031).**
  - After the backup, on the primary, operations revokes the settlement destination in force and lowers the payout limits, and finance cancels an approved batch. The restored database has all three as they were before.
  - The proposal to resume the tenant names the destination in force, the higher limits, and the approved batch with its older epoch.
  - While the tenant is still paused the destination is revoked, the limits lowered and the batch cancelled again. The approval of that proposal is then refused, because the exposure changed (VR412).
  - A new proposal shows the destination revoked, the lower limits and no batch, and two people approve it. The tenant is open, and a batch to the revoked destination cannot even be proposed (VR423).
- **Nothing goes out before the resume, and the resume also shows the roles, the api logins and the channels (0033).** See "What a restore turns on again".
- Final balances are asserted exactly in the tests that pay out or settle after the restore. U13–U18, U145, U146, U149, U152, U155, U158, U161–U163, U180–U190, U222, U227 and U228 show that the tests notice the removal of each of these guards.

**What it does not show:**

- **That the receipt store is complete or authentic.** The receipts and the listed count are test inputs, not provider records.
- **An approved reconstruction of a settlement batch that the backup lacks, or of a contradiction.** P0 freezes and stops there. Since 0035 two people reconstruct a missing payment (see "Reconstruction of a missing order"). Two people can unfreeze a perimeter (0013), but not one with a gap that P0 cannot reconstruct.
- **Lost receipt history, key loss or missing configuration.**
- **What was in force on the lost primary.** The stops recorded after the backup are lost with everything else recorded since. No proposal from before the recovery takes effect any more: a payout, a settlement batch (0030) and every other proposal (0031) are fenced by the epoch, and a resume or an unfreeze names it in its exposure (0013). The exposure shows the destination, the limits, the batches and the restrictions as the backup has them, and since 0033 the party roles, the api logins and the notification channels, but the kernel cannot know what they were on the primary. People compare them with what was announced since the backup (0019 queues the events; P0 has no transport that sends them), since 0034 also for a role and an api login: see "Announced access changes". They repeat the stops before the tenants resume.
- **An infrastructure restore.** The exercise copies a database within one server. There is no physical backup, no point-in-time recovery and no `pg_dump`.

## Party/account registry (ADR11)

`tests/postgres/registry.test.ts` and migration 0009 cover the foundation's open gap "target party/account registry" for the roles this kernel uses.

**What the tests show:**

- **Roles are explicit versions.** A grant records contract, jurisdiction, asset and validity. Versions are append-only, even for a superuser. A version never takes effect in the past, and a later version overrides from its start, so a revocation also cancels a grant scheduled for later.
- **Roles follow the party's kind.** MERCHANT needs a MERCHANT party, and FUND_HOLDER a PROCESSOR, BANK or MNO party.
- **Provisioning needs roles in force.** A perimeter needs its fund holder's FUND_HOLDER role for the asset, and a servicing book its merchant's MERCHANT role.
- **Execution needs both roles in force:**
  - after the fund holder's role is revoked, payout acceptance, dispatch commitment, send authorization and settlement commitment are refused (VR423);
  - cancellation and execution evidence still work;
  - a new grant restores execution;
  - a MERCHANT role for another asset does not count, and a role runs out at the end of its validity.
- **A role change is fenced.** A revocation waits for a command in flight. That command's instruction is created before the revocation takes effect, and the next command sees the revocation.
- **Instructions record their roles.** Each instruction keeps the role versions it was accepted under, and they cannot be changed.
- **A version names who recorded it, and is announced.** Both since 0034: see "Announced access changes".
- **A merchant sees its own position.** After an execution above the instruction (an X01 exception), a merchant API login sees none of the book's platform-only accounts, only the balances of the accounts it sees, and only its own side of the exception journal. An account of the tenant attributed to another party is hidden from it and visible to operations.

U19–U21 show that the tests notice the removal of the fund holder's role check, of the party lock and of the visibility policy.

**What it does not show:**

- **Roles other than MERCHANT and FUND_HOLDER.** Creditor and debtor stay attributes of obligations, and the recording entity an attribute of the book.
- **Headquarters, operating entity and player-payment country as separate attributes.** A role records one jurisdiction.
- **Approval of role changes.** One provisioning login grants and revokes, without a second person. Since 0034 each change is on the record with that login and is told to the tenants it concerns.
- **Visibility for other logins.** Only merchant API logins are narrowed; the other purposes see their whole tenant. There is no merchant read API.
- **Shared pools or an entity-wide custody book (§2).** The visibility rule is tested on the servicing book of one merchant.

## Servicing corrections

`tests/postgres/corrections.test.ts` and migration 0010 add the first servicing correction type. The foundation names servicing cash adjustments as one of the correction types beyond its bounded proofs. Its rule: "Correction means a linked reversing journal and corrected journal; both retain original event time and actual recorded time."

**What the tests show:**

- **Evidence decides the amount.** A prefund recognised from a callback is contradicted by the processor's statement line for the same movement. Before a correction, the statement is refused (VR409). The correction takes the statement's amount. Evidence that is unverified, not a statement line, about another movement, or for the same amount is refused.
- **Two people, one exact action, once.** The maker cannot approve their own proposal, nor can a second login of the same person (VR428). A wrong digest is refused (VR409), an expired approval too (VR410), and a consumed one cannot be used again (VR409).
- **Nothing is edited.** The approval posts a corrected J01 and an R01 that reverses the original exactly and links to it. Both carry the original's event time and their own recording time, and the original journal and its entries stay as they were.
- **A target corrected meanwhile refuses the approval** (VR412). Of nine concurrent approvals across three proposals for one prefund, exactly one applies.
- **Floors hold.** A correction larger than the merchant's available entitlement is refused (VR402), posts nothing, and leaves the proposal open. Once a reservation is released, the same approval applies.
- **Replays follow the correction.** The statement then replays the corrected journal, and the superseded callback is refused. A corrected journal can be corrected again by a later statement line.
- **No execution gate.** A correction applies while the tenant is paused, and execution stays refused.
- **Scope.** The merchant sees its corrections, and another tenant sees none. Each approval command consumes only its own action.

U22–U24 show that the tests notice a self-approved correction, unverified evidence and evidence about another movement. Since 0027 U22 is held by the table of decisions, and U122, U22 with that rule removed too, is killed.

**What it does not show:**

- **Other correction types.** Paid-invoice credit notes, loss allocations, external payment reversals, and corrections of other servicing recognitions (collections, fees, executions) need reviewed command types of their own.
- **A correction larger than the available entitlement.** It is refused; representing the deficit needs loss allocation, which depends on DEP01's legal allocation.
- **Restricting the disputed amount while a correction is pending.** The tenant can be paused with the existing command.
- **Trustworthy human authentication.** Persons are bound to database logins as fixtures.

## Settlement destinations

`tests/postgres/destinations.test.ts` and migration 0011 implement the foundation's "Mandatory independent approval: … new settlement destination". Before 0011, `commit_settlement` accepted any well-formed digest from its caller.

**What the tests show:**

- **Nothing settles without an approved destination** (VR423). A proposal alone allowlists nothing.
- **Two people, one exact destination, once.** The maker cannot approve their own destination, nor can a second login of the same person (VR428). A wrong digest (VR409), an expired approval (VR410) and a consumed one (VR409) are refused. The approved version records the destination digest, the country, the merchant, the currency, the proposal and the checker.
- **RT-D02: an approval does not survive a change of its target.** A proposal cannot be edited (VR500). One edited behind the kernel's back, by a superuser bypassing the triggers, no longer matches its digest, and the checker's approval is refused. An approved version cannot be edited or deleted either.
- **A change needs its own approval.** Of two proposals made to replace the same version, the second approval is refused once the first has applied (VR412). A revocation since the proposal refuses it too.
- **Settlement names the version in force.** A superseded version is refused (VR412). The obligation records the version and its digest and keeps them, even against a superuser. The idempotency key binds the destination as well; since 0024 it binds the batch and its digest.
- **One person can stop settlement.** An operations login revokes the destination at once, also while the tenant is paused; revoking again changes nothing. Settlement then stops (VR423) until two people approve a new version.
- **Changes are fenced.** A revocation waits for a settlement in flight, and that settlement's obligation is recorded before the revocation takes effect. Concurrent approvals of one proposal consume it once; concurrent approvals of two proposals for one version create it once.
- **Scope.** Another tenant can neither see, propose, approve, revoke nor settle to a tenant's destinations. A merchant API login sees its own allowlist, and a corporate book has none.

U25–U28 show that the tests notice a self-approved destination, a stale approval, settlement to a superseded version and a mutated proposal. Since 0027 U25 is held by the table of decisions, and U123, U25 with that rule removed too, is killed.

**What it does not show:**

- **The merchant's own confirmation of a change, or delivered change alerts.** The outbox records `approval.proposed`, `settlement_destination.approved` and `settlement_destination.revoked`; 0019 queues them for the channels that subscribe, and P0 has no transport that sends them. A cooling period came with 0015 (see "Destination cooling").
- **Ownership verification.** The kernel records the ownership evidence reference the maker gives, and two people stand behind it. It does not check bank ownership itself. Raw destinations and the store that holds them encrypted are outside the kernel.
- **Settlement batches** with a batch digest and independently recomputed batch totals. Built in 0024: see "Settlement batches".
- **A checker for payout beneficiaries.** Payouts still bind the beneficiary version the merchant API registers. The foundation leaves a checker for high-value or new beneficiaries to policy.
- **Trustworthy human authentication.** Persons are bound to database logins as fixtures.

## Staff identities

`tests/postgres/identities.test.ts` and migration 0012 apply the foundation's "Person identity is distinct from login … Identity mapping is private" to merchant-facing logins. Before 0012, a merchant API login read whole rows of its tenant: who proposed and who approved each approval, as login and person; who recorded each settlement destination version; and the login that recorded each journal, observation, send authorization, recovery receipt and beneficiary version.

**What the tests show:**

- **No identity column is readable.** Every column of type `name` and every reference to `vr.person` is refused to a merchant login (42501), and so are `vr.person` and `vr.login_binding`. The test finds these columns in the catalog; it does not list them. `SELECT *` on a narrowed table is refused too.
- **Nothing else is lost.** Of each table a merchant login reads, it reads every other column. For an approval proposal and a destination version, the values it reads equal the superuser's.
- **Staff keep whole rows.** A checker and operations see who proposed, and operations see who approved a destination version. Gateway, evidence and reconciliation logins read the narrowed tables whole until 0020 (see "Service identities").
- **No identity leaks through what remains.** In one tenant, two people allowlist a destination and correct a prefund, a payout goes out through the gateway, and operations settles and then revokes the destination. The test then searches everything a merchant login can read in the kernel schema for the tenant's identities: every bound login, its person and the person's reference, and every identity recorded in the tenant's rows. It finds none. The same search by a finance login, which reads whole rows, finds every recorded identity, so the search itself works. Since 0033 the exposure of a resume, which a merchant login reads, lists the tenant's api logins by IDs of their own; with the names in their place (U193) the search finds them. Since 0034 the events of a binding and of a narrowing name a login by the same ID; with the name in one (U206) the search finds it.
- **The rule is a catalog invariant.** A check at the end of 0012, and `migrations.test.ts` after the last migration, fail if the merchant-facing group can read any identity column.

U29 and U30 show that the search notices whole approval rows or whole journal rows given back to merchant logins.

**What it does not show:**

- **Role names in PostgreSQL's own catalogs.** `pg_roles` and `pg_auth_members` are readable by every login, as in any PostgreSQL database. A merchant login can still list the logins and their purpose groups, but not which person holds a login or what any login recorded.
- **Free text.** A reason or evidence reference written by staff is shown as written, and it could name a person.
- **Service logins.** Until 0020, gateway, evidence and reconciliation logins still read the staff identities in approval rows, and whether they needed these columns had not been reviewed. 0020 reviewed it; see "Service identities".
- **Identities stored in another form.** The invariant knows a login by its type (`name`, the type of `session_user`) and a person by its foreign key. A login copied into a `text` column, or a person id without a foreign key, would escape it. The search would notice such a column only in the flows it runs.

## Resume and unfreeze

`tests/postgres/resume.test.ts` and migration 0013 put resuming a paused tenant and unfreezing a frozen funding perimeter under the approval envelope, whose rule is "Changing any sensitive target invalidates approval". Before 0013 a tenant resumed only through `prov_resume_tenant`, a provisioning test fixture, and nothing unfroze a perimeter.

**What the tests show:**

- **Two people, one exact decision, once.** Operations proposes; a finance login cannot (42501). A different person in finance approves; an operations login cannot, and neither can a finance login of the person who proposed (VR428). A wrong digest (VR409), an expired proposal (VR410), a consumed one (VR409), another tenant (VR403) and a proposal of another action (VR412) are refused. Each lift is recorded in `vr.control_change`, and the consumed approval points to it.
- **An approval covers what was proposed.** The proposal records the tenant's control version and an exposure: the authority epoch, the restriction and its reason, the incidents, the disputed debit (X900), the deficit (X901), committed but unresolved instructions, held principal and the perimeter's earlier unfreezes. Since 0031 the exposure also names the settlement destination, the payout limits and the approved batches of each book (see "The epoch of every proposal"), and since 0033 the party roles behind it and, for a resume, the tenant's api logins and notification channels (see "What a restore turns on again"). The approval is refused if any of it changed: after a pause since the proposal, a new incident, a recovery, or a destination revoked, limits lowered, a batch cancelled, a role changed, a login bound or narrowed or a channel disabled since (VR412). A proposal edited behind the kernel's back no longer matches its recomputed digest (VR409).
- **A pause while paused counts.** It changes no state, but it moves the control version and adds its reason, so a resume proposed before it no longer applies.
- **Two freezes stay.** A perimeter with a deficit, or with a gap that a recovery found and P0 cannot reconstruct, refuses the proposal and the approval (VR423) and stays frozen. Since 0032 a third waits: a perimeter whose settlement the restored book could not pay for opens only after the receipt has rebuilt the settlement (see "Receipts of settlements"). Since 0035 a fourth: a perimeter with a payment missing from the ledger opens only after two people have reconstructed it and every debit that waited for it is in the ledger (see "Reconstruction of a missing order").
- **Recovery comes first.** While a recovery's receipt inventory is open, no tenant resumes and no perimeter opens, also on a proposal made during the recovery (VR423). Afterwards a proposal made before the recovery no longer applies, and one made during it is approved.
- **No race with a recovery.** An approval takes the authority epoch FOR SHARE before the tenant or the book. A recovery declared while a resume is in flight waits for it, then pauses the tenant again. An approval that starts while a recovery is being declared waits, then is refused.
- **Merchant logins** read the record of each lift and the new proposal columns, but no person (0012's rule).

U31–U41 show that the tests notice each of these guards removed. Since 0027 U31 and U35 are held by the table of decisions, and U124 and U125, with that rule removed too, are killed. Without the epoch lock (U40, U41) a recovery declared during an approval does not wait for it, and its pause of active tenants skips the tenant whose committed state is still PAUSED. The recovery would then miss a resume that commits right after it.

**What it does not show:**

- **Lifting a deficit, or a recovery gap that P0 cannot reconstruct.** Loss allocation, and the approved reconstruction of a contradiction or of a settlement that the backup lacks, are not built, so in P0 such a perimeter stays frozen.
- **Resolving what froze the perimeter.** An unfreeze lifts the restriction only. The incidents stay open and the disputed debit stays in X900; the two people accept them as the exposure shows them.
- **A superuser writing rows.** The state guard allows FROZEN → OPEN, so a superuser who updates the book row directly unfreezes it without an approval (see "Ninth increment").
- **The provider's view.** The exposure is what the kernel records when the proposal is made. Nothing checks it against the provider's records.
- **Approval to pause or freeze.** One person still stops at once. There is no single decision that resumes every tenant after a recovery: each tenant resumes on its own approval.
- **Delivered alerts.** The outbox records `approval.proposed`, `tenant.paused`, `tenant.resumed` and `book.unfrozen`; 0019 queues them for the channels that subscribe, and P0 has no transport that sends them.
- **Trustworthy human authentication.** Persons are bound to database logins as fixtures.

## Count cash once

`tests/postgres/backing.test.ts`, `tests/unit/pool-model.test.ts` and migration 0014 apply the foundation's ADR §2, "Count cash once; limit entitlements and shared backing together", to the entry profile. Its rule: "A provider account reference must specify whether it identifies physical cash, a legally enforceable claim or a virtual allocation. A mirrored memorandum book does not create another external cash asset." Before 0014 a perimeter kept a free-text processor account reference, unique only as written, and nothing said what it identified.

**What the tests show:**

- **The reference says what it identifies.** A perimeter needs a backing kind and evidence for it, and only `ENFORCEABLE_CLAIM` is accepted. A `VIRTUAL_ALLOCATION` or `PHYSICAL_CASH` is refused by the command (VR422) and, written directly by a superuser, by the table constraint (23514). So are an unknown kind, missing evidence, and a reference that is not printable ASCII or has fewer than three letters or digits.
- **One external account, one perimeter.** Another merchant's perimeter for the same processor account is refused (VR409) under six spellings of its reference: as written, in upper case, with a space, with an underscore, with dots, and with a separator between every character. The same reference at another processor, or for another asset, is another account. A second book on a perimeter is refused (VR409).
- **The backing limits reservations as well as the claim.** After a debit of 50 that nobody can attribute, and two people's unfreeze, the merchant is owed 1,000 (M200), 950 is accessible (P100) and 50 is disputed (X900). A reservation of 951, or of 900 with a fee cap of 51, is refused (VR402 on P100). 950 is reserved, and then not even 1 more, while the claim of 50 remains.
- **The pooled rule, as a model.** An abstract model of one pool shared by three merchants runs 200 seeded sequences of 60 steps. Throughout, the claims equal the pool's cash, no merchant holds more than its claim, the holds never exceed the cash, and no new reservation brings the holds beyond the accessible cash. The foundation's example holds: with claims of 70 and 70 on a pool of 140, of which 40 is restricted, B can reserve 30 after A's 70, not 31, and is still owed 70. With per-merchant checks against a copied backing, the same model lets B reserve all 70: 140 held against 100 accessible.

U42 and U44 show that the tests notice references compared as written and an accessible backing without a floor. U43 removes the command's check and is held by the table constraint.

**What it does not show:**

- **Pools shared by several merchants, in SQL.** The foundation keeps them as a future profile: "Single-book proof serialization remains the selected entry subset; custody/shared-pool access requires its own accepted profile." P0 refuses them, and the pooled rule is only modelled. The model is not a ledger, and the foundation's lock order through funding pools is not exercised.
- **That the evidence is true.** The kernel requires a claim evidence reference of the right form, not its content. Whether a processor account is a direct enforceable claim is a contract question (RFI02).
- **Every way to name one account twice.** The key ignores case and separators. Two references that differ otherwise, such as an alias the processor gives the same account, would still be two perimeters.
- **Provider balance snapshots.** The backing changes only through recognised movements. P0 reads no balance snapshot, so the foundation's rule on observation watermarks has nothing to apply to yet.
- **A merchant view of the backing.** No read model shows the claim beside the accessible backing.

## Destination cooling

`tests/postgres/cooling.test.ts` and migration 0015 add a control from the threat model. Against "Merchant account takeover; stolen session changes payout recipient" it lists "allowlist/cooling policy and limits; change alerts", and it asks for a "session theft + changed destination test". Before 0015 a destination approved by two people was in force at once.

**What the tests show:**

- **Session theft and a changed destination.** A book with a cooling period of 2 seconds settles 1,000 to the merchant's first destination. Then two people's finance logins approve another account in its place, as someone holding stolen sessions could. The approval's outbox event names the new version, the version it replaces, the cooling period and when the new version would take effect. The merchant's API login reads the new version and its cooling period. While it cools, settlement is refused (VR423) to the new account and to the merchant's own. One operations person revokes it within the window. After the window the attacker's account still receives nothing (VR423). Two people approve the merchant's account again; that version cools too, and then 1,000 settles to it, while the attacker's version is refused as superseded (VR412). No obligation ever names the attacker's account.
- **The cooling counts from the approval.** A proposal that waited longer than the cooling period before its approval still waits the full period after it.
- **A book's first destination** waits no cooling and settles at once, as in 0011.
- **The period is the book's.** It is 24 hours unless provisioning names another when it creates the book, from 1 second to 30 days; outside that range, or without a value, the book is refused (VR422). On a default book a replacement waits 86,400 seconds and is refused at once. The book's guard refuses a change of the period, even by a superuser (VR500), and the table refuses an approved replacement without a cooling, also written by a superuser (23514).
- **0011's guarantees hold with the cooling.** The tests of a change now wait for its cooling: a stale approval and a superseded version are refused as before, and a revocation still waits for a settlement in flight.

U45–U47 show that the tests notice a replacement in force at its approval, a token cooling instead of the book's, and a cooling counted from the proposal.

**What it does not show:**

- **That the alert reaches anyone.** The outbox records the event; 0019 queues it for the channels that subscribe, and P0 has no transport that sends it. The control works only if someone sees the change within the cooling period.
- **The merchant's own confirmation or objection.** Only operations can revoke; the merchant has no command to object.
- **Limits.** The foundation names limits beside the cooling policy. P0 sets none, for example on the first settlements to a new destination.
- **The right period.** The kernel enforces the period a book was created with. Whether 24 hours is enough, and which period a production profile needs, is a policy decision. A period of 1 second is allowed so that the tests can let one pass.
- **The stolen sessions themselves.** Step-up, phishing-resistant authentication and revoking sessions belong to the identity provider, and persons are bound to database logins as fixtures. The test assumes two people's approvals were obtained.
- **Payout beneficiaries.** The threat model's payout recipient also covers the beneficiary of a payout. The cooling does not apply to payouts; 0016 makes a payout to a new beneficiary, or of a high value, wait for a checker instead (see "Payout review").

## Payout review

`tests/postgres/review.test.ts` and migration 0016 add the foundation's "high-value/new beneficiary per policy requires checker and challenge tied to digest" to the payout workflow, against the threat model's "Merchant account takeover; stolen session changes payout recipient" and "Payout API key compromise; attacker submits valid-looking withdrawals". Before 0016 a merchant API login paid any amount to a beneficiary it had just registered, and nobody else had to agree.

**What the tests show:**

- **Session theft and a new beneficiary.** A book reviews every payout of at least 1,000,000 and every payout to a new beneficiary. The merchant's supplier is paid 5,000 by the service login: the first payout waits for a checker (VR412 at dispatch), a person of the merchant approves it, and the second needs none. Then someone holding that person's session registers their own account and pays it 150,000. The payout is accepted under review and announced (`payout.review_required`, with the amount and the reason), and the gateway cannot dispatch it (VR412). The stolen session cannot approve it, nor can another login of the same person (VR428), nor the merchant's service login (VR403: it holds no checker scope, 0023). The merchant's other checker sees the exact destination digest, amount and instruction digest through their own login. After the merchant cancels, the payout can be neither approved nor dispatched, and nothing was committed to the attacker's account.
- **The exact digest, once.** A made-up digest and another payout's digest are refused (VR409). The exact digest is approved once; a repeat returns the same approval, and `payout.approved` is announced. The merchant's logins read the review without the people in it (42501 on the checker's person). The dispatch consumes the approval; a payout nobody approved is refused. A payout whose hold has run out cannot be approved (VR410), nor one while the tenant is paused (VR423).
- **No seeding.** With thresholds of 10,000 and 1,000, three payouts of 999 to a new account go out without a checker and execute. They do not make it known: a payout of 1,000 to it needs a checker, and a second one does while the first waits, unapproved. After one approval it is known to that tenant under any beneficiary version with the same digest: 9,999 goes out unchecked, and approving it is refused (VR412). 10,000 still needs a checker as a high value. The same digest by another method, and for another merchant, is new.
- **The policy is the book's.** Unless provisioning names thresholds every payout is reviewed, from an amount of 1. Thresholds must be canonical positive amounts, and the new-beneficiary threshold no higher than the other (VR422). The book refuses a bare change, even by a superuser (VR500): since 0018 the thresholds change only as a recorded change (see "Payout limit changes"). The table refuses a self-approval and an approval without a person, also written by a superuser (23514), and an approval once given never changes (VR500).

U48–U56 show that the tests notice a dispatch without approval, an approval of the wrong digest, of an expired payout or while paused, a pending review that makes a beneficiary known, an exempt threshold and unchecked new beneficiaries. U49 and U50 show maker and checker kept apart and the checker a person: by the table constraints, and since 0023 for a service login by the checker scope it cannot hold.

**What it does not show:**

- **The challenge.** The foundation ties a challenge to the digest. Showing the checker the amount and the beneficiary and asking for a step-up factor belongs to the identity provider in front of the kernel; the kernel binds the approval to the digest the checker names. Persons are bound to database logins as fixtures.
- **Velocity caps.** Here many payouts below the thresholds, to known beneficiaries or below the new-beneficiary threshold, go out without a checker. 0017 caps them (see "Payout velocity caps").
- **That the alert reaches anyone.** The outbox records `payout.review_required` and `payout.approved`; 0019 queues them for the channels that subscribe, and P0 has no transport that sends them.
- **The right thresholds.** The kernel enforces the thresholds a book has; choosing them for a production profile is a policy decision. The other tests' worlds use thresholds above every amount they pay.
- **Payouts from before 0016.** A payout accepted before the migration has no review and is dispatched as before. None exist outside tests.
- **Refunds.** They return only to the original payer and are not reviewed.

## Payout velocity caps

`tests/postgres/velocity.test.ts` and migration 0017 add the threat model's "velocity caps" against "Payout API key compromise; attacker submits valid-looking withdrawals", with its verification, "stolen narrow key cannot cross tenant or raise limit". The approval envelope lets "Ordinary small payouts" use the merchant API's authority "within caps after onboarding". Before 0017, where a book's thresholds let small payouts to new beneficiaries go out unchecked, nothing bounded how many went out on that authority alone.

**What the tests show:**

- **A stolen payout key.** A book reviews payouts from 1,000,000 and caps the payouts that need no checker at 10,000 and 10 payouts an hour. The merchant pays two players 3,000 each, and the payout operator sees the limit and the headroom: 4,000 and 8 payouts left. Someone holding the service key submits withdrawals to accounts of their own before dispatching any. 4,000 fits the headroom exactly and goes out. The five payouts of 2,500 after it each wait for a checker (`over_velocity`), are announced, and cannot be dispatched (VR412), and the key cannot approve them (VR403: it holds no checker scope, 0023). The key cannot reach another tenant's book, beneficiary, order or headroom (VR403), and reads none of its orders. It cannot raise its caps: it may not create a book or update one (42501), and the book refuses a bare update even by a superuser (VR500); the caps change only as a recorded change, which no merchant login can make (0018). Operations pauses the tenant, the key pays nothing more (VR423), and the queued payouts are cancelled. What went out is the merchant's two payouts and the one that fitted: 10,000, the cap exactly.
- **What counts.** An executed payout counts, and so does one the provider reports not executed. A payout cancelled before dispatch, or whose hold expired, gives its headroom back. The cap counts the payout itself: with 7,000 taken, 3,001 more needs a checker. Once a checker approves that payout and it goes out, it takes nothing from the caps. The review of a high-value payout also says whether it would pass the caps. Up to the cap exactly needs no checker; one minor unit more does.
- **The window and the count cap.** With a window of 2 seconds and a cap of 2 payouts, a third payout of 1 within the window needs a checker. Once the window has passed, the caps are free again. A replay of the third payout returns the review it had.
- **At the same time.** While one payout's transaction is still open, the next waits for the book lock, then counts it: 6,000 and 6,000 against 10,000, so the second needs a checker. Of ten payouts of 2,000 accepted at once against 10,000, exactly five need none.
- **The policy is the book's.** Unless provisioning names caps, both are 0 and the window is 24 hours: a payout of 1 needs a checker. The caps must be canonical amounts and numbers of payouts, 0 or more, and the window 1 second to 30 days (VR422); the widest caps are stored exactly. The book refuses a bare change of any of the three, even by a superuser (VR500). A review keeps its reasons (VR500), and the table refuses a review without one, also written by a superuser (23514).

U57–U61 show that the tests notice an ignored amount cap, a cap that counts only dispatched payouts, an ignored count cap, a cap that leaves out the payout itself, and payouts of one book that read the caps side by side.

**What it does not show:**

- **Finer caps and the other controls.** Caps per method or per merchant customer, "merchant customer validation", and key rotation or IP constraints are not built. A stolen payout key still pays the headroom left in the window to accounts of its choice; since 0021, at most the caps per beneficiary to each (see "Payout caps per beneficiary"). Since 0022, a stolen key without the payout scope pays nothing (see "API key scopes").
- **Raising a cap.** These tests change no cap; 0018 adds the change under an independent approval (see "Payout limit changes").
- **That the alert reaches anyone.** The outbox records `payout.review_required`; 0019 queues it for the channels that subscribe, and P0 has no transport that sends it.
- **The right caps.** The kernel enforces the caps a book has; choosing them for a production profile is a policy decision. The other tests' worlds use caps no test reaches.
- **Fees.** The caps count principal. A fee pays the provider, not the beneficiary.
- **Books from before 0017.** They get the kernel's caps, 0 and 0, and review every payout. None exist outside tests.

## Payout limit changes

`tests/postgres/limits.test.ts` and migration 0018 add the approval envelope's "Mandatory independent approval" for a "risk-limit increase" to a book's payout limits, the review thresholds of 0016 and the velocity caps of 0017 (and since 0021 the caps per beneficiary), with "Changing any sensitive target invalidates approval" and the threat model's "stolen narrow key cannot cross tenant or raise limit". Before 0018 the limits were fixed when the book was created.

**What the tests show:**

- **Two people for a raise.** A book reviews payouts from 1,000,000, and payouts to new beneficiaries from 500,000, and caps the payouts that need no checker at 10,000 and 10 payouts an hour. The merchant's API login, a stolen key among them, can neither propose new limits, lower them nor approve (42501); finance cannot propose and operations cannot approve. Operations proposes caps of 50,000 and 20 payouts: the proposal names the limits before and after and that it raises both caps. Until it is approved the book keeps its caps, and a payout past them waits for a checker. The proposer's own person, through a finance login, cannot approve (VR428), a made-up digest is refused (VR409), and another tenant's finance does not see the proposal (VR403). A different person in finance approves the exact digest: the caps rise, once (VR409 on a repeat), and the next payout needs no checker. The record names the change, its proposal, its maker and its checker, the consumed approval points to it, and the outbox announces it (`book.payout_limits_changed`, with the limits before and after). The merchant reads the change without the people in it (42501 on the checker's login).
- **What raises, and one person lowering.** A higher threshold, a higher cap (of the book or, since 0021, per beneficiary) and a shorter window each raise, and one operations person can make none of them (VR412, naming the limit); a proposal names the same limit. A change that raises one limit and lowers another raises. One person lowers all the limits at once, five until 0021 and seven since, a longer window included. A payout of 4,000 accepted before keeps its lack of a review and counts against the new caps of 6,000 and 3 payouts in two hours: 2,000 more needs no checker, and 1 more does. Malformed limits and a reason too short are refused (VR422), and a change to the limits the book has (VR412).
- **Restrictions at the proposal and at the approval.** A raise proposed while the tenant was active is refused at its approval once the tenant is paused, and no raise can be proposed while it is paused (VR423). One person still lowers the limits while paused. After a resume by two people the earlier proposal is refused, because the lowering moved the limits (VR412); a new one is approved. A perimeter frozen by a debit nobody can attribute takes no raise (VR423), and one person still lowers its limits.
- **A change voids the proposals before it.** Of two raises proposed against the same limits, the first is approved and the second refused (VR412). Two people may also agree on a lowering. A proposal approved after its lifetime is refused (VR410), and a settlement destination's proposal is not a change of limits (VR412).
- **Only a recorded change.** A bare update of any limit, of the version, or of both is refused, even to a superuser (VR500), also after a recorded change. The record refuses, also when a superuser writes it, a raise without a proposal, a change applied by its maker, a proposal without its maker and a change of nothing (23514), and a rewrite or a deletion (VR500). The book's limits are those of its latest recorded change.
- **At the same time.** A payout that arrives while a lowering of the count cap to 0 is still open waits for the book, then reads the new cap and needs a checker.

U64–U68 show that the tests notice a reversed window, a proposal that outlives a change, a raise approved while paused, a book that takes limits without a record, and a merchant login that reads who changed its limits. U62 and U63 show the record's constraints keeping a raise behind an approval and maker and checker apart.

**What it does not show:**

- **A risk officer.** The roles name one; P0 has no purpose for it. Operations proposes and finance approves, as for a resume.
- **The merchant's side and the checker's screen.** A merchant's request for a raise reaches operations outside the kernel. Showing the checker the limits before and after and asking for a step-up factor belongs to the identity provider in front of the kernel; the kernel binds the approval to the digest the checker names.
- **A raise that ends.** A raise stays until another change; nothing lowers it at a set time.
- **That the alerts reach anyone.** The outbox records `approval.proposed` and `book.payout_limits_changed`; 0019 queues them for the channels that subscribe, and P0 has no transport that sends them.
- **Other limits of a book.** The cooling period of a settlement destination change (0015) stays fixed when the book is created.

## Notification delivery

`tests/postgres/notifications.test.ts`, `tests/unit/signature.test.ts` and migration 0019 deliver the outbox's events after the foundation's event contracts (system architecture §9): "Event publication is in the same SQL transaction as its source fact. Consumer completion is uniquely recorded with its effects." and "Sign raw body with scoped HMAC key and key ID, include delivery timestamp, support rotation, reject stale/replayed signatures, and treat delivery as at least once." The worker is the foundation's "reconciliation/notifications worker". The threat model's "Webhook destination SSRF / report injection" is met where a channel is created, and its containment, "Disable destination, rotate impacted key", by one operations person. Before 0019 the outbox recorded every event and nothing delivered it. Since 0033 a claim after a recovery is refused until the tenant has resumed (see "What a restore turns on again").

**What the tests show:**

- **Fan-out in the transaction of the fact.** Of three channels (one of the tenant for `order.reserved`, one of the tenant for its pause and resume, and another tenant's for `order.reserved`), a payout reaches only the first. Inside the payout's transaction its event and its delivery exist; after a rollback neither does, and a payout refused for funds (VR402) records neither. A pause and a resume by two people reach the second channel, in that order. Another tenant's payout reaches only its own channel, and no delivery joins a channel to another tenant's event.
- **The signed envelope.** The worker claims two deliveries and sends each once to the channel's endpoint. The receiver's check, `verifySignature`, accepts each request. The body is the event as the outbox recorded it: its ID, type and schema version 1, the tenant, the resource, the outbox sequence, the recorded time in UTC to the microsecond, the payload and its hash. The headers name the event, the delivery and the attempt. A changed body, or another key under the same ID, does not verify. Nothing is left to claim, and each delivery records one attempt, delivered with status 200 by the worker's login. A repeated report answers as a replay; another outcome for the same attempt, and a lease token that no attempt holds, are refused (VR409). A channel whose key the worker does not hold gets no request: its only attempt fails as "no signing key of this channel is held", and the delivery is DEAD.
- **Backoff and giving up.** A channel waits 1 second before its first retry and allows 3 attempts. After a 503 the delivery is not claimed for 1 second, after the next 503 for 2, and an attempt with no response ends it as DEAD. The three attempts sent the same body about the same event, numbered 1 to 3, and the record keeps each outcome: 503, 503 and no response. A report that contradicts itself (a delivered attempt with a status outside 2xx or with an error, a failed one with a 2xx status or an error over 200 characters, or no outcome) is refused, and so are a claim of 0 deliveries and a lease of 0 seconds (VR422).
- **A worker that dies.** A worker claims with a lease of 1 second and does not report. A second worker finds nothing to claim until the lease runs out, then claims attempt 2, with the same body. The first worker's late failure is recorded on its own attempt and changes nothing else: the delivery keeps the second worker's lease. When that lease runs out too, a third attempt goes out; the second worker's late success completes the delivery, and the third attempt's success is still recorded. A channel that allows one attempt, whose worker dies holding it, is given up at the next claim: its delivery is DEAD after one attempt, while the other channel's delivery of the same event goes out again.
- **At the same time.** Six claims of up to 5, made at once by three workers of the tenant over 12 deliveries, take 12 different deliveries and record 12 attempts.
- **A stolen key, and containment.** The merchant's API login, a stolen key among them, can neither create nor disable a channel, claim or report a delivery, nor update the tables (42501). It reads its channels' names and states and its deliveries, but not who disabled a channel and no attempt (42501). The gateway, evidence and operations logins cannot claim (42501). Another tenant's worker claims nothing of this tenant and its report is refused (VR403), and so is its operations' disabling of this tenant's channel. With the tenant paused, one operations person disables the merchant's channel at once: a reason too short is refused (VR422), the result counts its one pending delivery, and a repeat changes nothing. The record names the reason, the login and its person. The staff channel received the creation of both channels, the pause and the disabling, and a creation names the endpoint's host, not its path. After a resume, a new payout no longer reaches the disabled channel, and the worker sends to the staff channel only: the disabled channel's pending delivery stays unclaimed, with no attempt.
- **What a channel is, and what changes it.** An endpoint must be https. `127.0.0.1`, `10.20.30.40`, `100.64.0.1`, `169.254.169.254`, `192.168.1.10`, `[::1]`, `[fd00::1]` and `[::ffff:127.0.0.1]` are refused as private, loopback, link-local or reserved; `0177.0.0.1`, `2130706433` and `[1.2.3.4]` as malformed; `localhost`, `metadata.google.internal`, `printer.local` and `intranet` as not public host names; and so are credentials, a fragment, port 0 and a space (VR422). A query string, `203.0.114.7:8443`, `[2a00:1450:4001::1]` and an upper-case name with a trailing dot are accepted. Unknown, missing and repeated event types, a malformed name, three keys, two equal keys, a short key ID, 0 attempts and a retry wait of 3,601 seconds are refused (VR422), and so are a second channel of the same name (VR409) and a channel of an unknown tenant (VR422). Even for the superuser, a channel's endpoint and subscriptions do not change and it is not deleted (VR500), and a disabled channel is not enabled again (VR412). A delivered delivery does not become pending again (VR412) or change its event (VR500), and an attempt's outcome is set once and the attempt is not deleted (VR500). The outbox refuses an event type outside the catalogue, and a known type about another type of resource (23503).
- **The signature (unit tests).** The header is `t=<seconds>,<key ID>=<hex HMAC-SHA256 of "<t>.<body>">`. A receiver that holds the key accepts the exact body and refuses a changed body, time or key (mismatch) and an unknown key ID. A time more than 300 seconds off is stale, also with a valid signature, and a receiver may set another tolerance. During a rotation two keys sign, and a receiver that knows either accepts. Malformed headers are refused, and nothing is signed without a key, a valid key ID and a time in whole seconds.

U69–U78 and U80 show that the tests notice an event without its deliveries, a disabled channel that still receives or is still claimed, a claim that ignores a lease or a backoff, a late failure that takes over a delivery, a last failure that leaves its delivery pending, a delivery sent past its attempts, a private address or an internal name accepted, and a merchant login that reads the attempts. U79 shows row-level security keeping a worker to its tenant when the commands' own tenant filters are gone.

**What it does not show:**

- **A transport.** Nothing is sent over a network: the tests send through a recording receiver. The kernel checks the endpoint as written, when the channel is created. Resolving the host at connect time and refusing private addresses there, following no redirect and using a separate egress (the threat model's "Private/link-local address rejection including redirects/DNS rebinding; separate egress") belong to a transport that P0 does not have.
- **The receiver beyond the signature.** A receiver drops an event ID it has already processed; the tests check only the signature and its time.
- **Keys.** The kernel stores key IDs, not keys, and the worker holds the keys. A rotation is a new channel with two key IDs; there is no rotation command and no key store.
- **The merchant's own channels.** Provisioning creates channels and operations disables them. The merchant's admin, with step-up and "URL changes checked against SSRF", is not built.
- **Resource versions and occurred times.** The foundation's webhooks carry a "resource version" and "occurred/recorded timestamps". The envelope carries the outbox sequence and the recorded time, and consumers order a resource's events by the sequence.
- **Older events and given-up deliveries.** A channel receives the events recorded after it was created; nothing replays older ones. A delivery that gives up is recorded as DEAD and raises no alert.
- **Throughput.** The concurrency test shows that claims exclude each other, not how fast deliveries go out.

## Service identities

`tests/postgres/identities.test.ts` and migration 0020 apply the rule of 0012 to the platform's service logins, after the foundation's "Service principals are distinct from human sessions." and its answer to privilege escalation: "Least privilege, scoped RBAC, grants review, separate migration role, external checker". Before 0020, gateway, evidence and reconciliation logins read whole rows of their tenant in twelve tables: who proposed and who approved an approval, a payout review and a payout limit change; who recorded a settlement destination version and who disabled a notification channel; the login that recorded a journal, an observation, a send authorization, a recovery receipt or a beneficiary version; and the worker of each delivery attempt. A compromised gateway or worker could list which logins and persons approve payouts, settlements, corrections and limit changes.

**The review.** No service process needs these columns. Every command a service group may execute runs as the kernel's owner, and none returns a login or a person (see "Holds by inspection, not by test"); no outbox payload holds one. The service code in `modules/` reads no table directly: it calls commands. 0020 therefore replaces each service group's table-wide SELECT on those tables by SELECT on the columns that name no one, as 0012 did for the merchant-facing group, and finds the tables from the catalog. Operations and finance, whose people propose and approve, keep whole rows.

**What the tests show:**

- **No identity column is readable by a service login.** A gateway, an evidence and a reconciliation login are each refused every identity column found in the catalog (42501), and `SELECT *` on each of the twelve tables, thirteen since 0029, whose settlement batches name who cancelled. Each reads every other column, and for an approval proposal and a destination version the values the gateway reads equal the superuser's.
- **Staff keep whole rows.** Operations and finance logins read the twelve tables whole.
- **No identity leaks through what remains.** In the busy tenant of the staff-identity test, the search of everything a gateway, an evidence or a reconciliation login can read finds no login, person or person reference of the tenant.
- **The rule is a catalog invariant.** A check at the end of 0020, and `migrations.test.ts` after the last migration, fail if a merchant-facing or service login can read any identity column. The catalog test also checks that finance still reads them, so the check has something to find.

U81–U83 show that the search notices a whole table given back to each service group.

**What it does not show:**

- **The commands' results.** The tests search what a login reads from tables, not what a command returns. That no command a service group executes returns a login or a person holds by inspection.
- **What a compromised service can still do.** Reading less does not limit what the gateway may execute. The foundation's "A sufficiently privileged compromised gateway can submit valid instructions unless provider-side controls stop it." still holds.
- **Role names, free text and identities stored in another form,** as for merchant logins (see "Staff identities").

## Payout caps per beneficiary

`tests/postgres/beneficiary-caps.test.ts` and migration 0021 bound what payouts that need no checker send to one beneficiary. They answer the threat model's "Payout API key compromise; attacker submits valid-looking withdrawals" and its "velocity caps", with its verification, "stolen narrow key cannot cross tenant or raise limit". The foundation names velocity caps but no cap per beneficiary: these caps are the kernel's choice. Before 0021 the book's caps (0017) bounded only what such payouts took from the whole book. Someone holding a stolen payout key who controls one known beneficiary, a player's account taken over or one in collusion, could send it the book's whole headroom, window after window.

**What the tests show:**

- **A stolen key and a known beneficiary.** A book reviews payouts from 1,000,000 and every payout to a new beneficiary. It caps the payouts that need no checker at 100,000 and 100 payouts an hour, and those to one beneficiary at 5,000 and 3 payouts. A checker approved the first payout to a player's account and the first to the merchant's supplier, so both are known.
  - Someone holding the service key sends the player's account 2,000 and 2,500. The third payout, 1,000, would take it past 5,000 and waits for a checker (`over_beneficiary_velocity`), though it passes only the amount cap.
  - 500 more reaches both caps exactly and needs no checker; 1 more needs one.
  - Both waiting payouts are announced, the merchant's login reads why they wait, the gateway cannot dispatch them (VR412) and the key cannot approve them (VR403: it holds no checker scope, 0023).
  - The supplier's caps are its own: 3,000 to it needs no checker.
  - The payout operator sees the caps per beneficiary and, for one beneficiary, what counts and what is left: for the player, 5,000 in 3 payouts and nothing left. The book's caps count all 8,000.
  - A payout that a checker approved takes nothing from the caps, and the review of a high-value payout also says whether it would pass them.
  - The key cannot read the headroom of another tenant's beneficiary (VR403).
- **What counts.** With caps of 1,000,000 and 2 payouts per beneficiary:
  - an executed payout counts;
  - the merchant registers the same account again, and the new version's payouts count with the first's: a third payout of 1 needs a checker under either version;
  - the same digest under another method is another beneficiary;
  - a payout cancelled before dispatch, or whose hold expired, gives its headroom back.
- **The window.** The caps per beneficiary use the book's window. With a window of 2 seconds and a cap of 1 payout, a second payout needs a checker; once the window has passed, the caps are free again.
- **The caps are the book's.**
  - Unless provisioning names them, both are 0, and a payout of 1 needs a checker.
  - Provisioning refuses caps that are not canonical amounts and numbers of payouts, 0 or more (VR422), and stores the widest exactly.
  - Naming them later raises the book's payout limits. One operations person cannot do it (VR412, naming both caps); a proposal that a different person in finance approves does, and then a payout needs no checker.
  - One person lowers them at once, and the next payout waits.
  - Neither the merchant's login (42501) nor a superuser's bare update (VR500) changes them, and a review keeps its reasons (VR500).
  - A copy of a proposal as one made before 0021 would be, naming five limits, is refused (VR412), and the proposal it copies still applies.
- **At the same time.** Of ten payouts of 2,000 to one beneficiary accepted at once against a cap of 10,000, exactly five need no checker.

The tests of payout limit changes (0018) also cover the two new limits. Raising either cap per beneficiary needs two people. Malformed caps are refused. One person lowers all seven limits at once. A bare update of either cap is refused.

U84–U88 show that the tests notice:

- an ignored amount cap or count cap per beneficiary;
- caps that each version of a beneficiary starts anew;
- caps that count only dispatched payouts;
- a higher amount cap per beneficiary that passes as a lowering.

**What it does not show:**

- **Payouts spread over many beneficiaries.** The caps bound what one beneficiary receives. A payout to a new beneficiary needs a checker from the book's new-beneficiary threshold (0016), and the book's caps bound all payouts together. Below that threshold, a stolen key can still spread the book's headroom over new accounts.
- **Other dimensions.** Caps per method or per merchant customer, "merchant customer validation", and a window of their own for the caps per beneficiary are not built.
- **The right caps.** The kernel enforces the caps a book has, and choosing them is a policy decision. The other tests' worlds use caps no test reaches.
- **That the alert reaches anyone.** As for 0017: the outbox records `payout.review_required`, 0019 queues it, and P0 has no transport.
- **Fees.** The caps count principal, as the book's caps do.
- **Books from before 0021.** They get caps of 0 and 0 and review every payout until a change names the caps. None exist outside tests.

## API key scopes

`tests/postgres/scopes.test.ts` and migration 0022 divide what a merchant API login may do into three scopes. They answer the threat model's "Payout API key compromise; attacker submits valid-looking withdrawals" with its prevention, "Separate read/collection/payout scopes", its containment, "Pause and revoke, reconcile", and its verification, "stolen narrow key cannot cross tenant or raise limit"; and, for API keys in the major workflows, "payout scope disabled by default". Before 0022 every api login could call all six merchant commands and read every row of its tenant, so a key that only had to read or refund paid out when it was stolen.

**What the tests show:**

- **Payout off by default.** A person's login bound without naming scopes holds read alone.
  - It reads its tenant's payout and the payout headroom.
  - Registering a beneficiary, a payout and cancelling it are refused (VR403, payout), and so are approving a payout under review (VR403, checker, since 0023) and a refund (VR403, collection), before they write anything: no beneficiary version, order, approval or refund allocation appears.
  - The record says it was bound to read, by the provisioning login.
- **A stolen narrow key.** A key with the collection scope alone:
  - refunds a collection to its original payer (the instruction's beneficiary is the payer's digest) and cancels its own refund;
  - cannot register a beneficiary, pay out, or cancel the merchant's queued payout, which stays reserved (VR403);
  - cannot refund another tenant's collection (VR403) or call a command that changes payout limits (42501);
  - reads none of its tenant's orders.
  - Provisioning narrows it to no scopes, and its next refund is refused.
- **Reading without read.** A key with the payout scope alone registers a beneficiary and pays out; the payout is dispatched and executes, and the book balances.
  - Of the 32 tables with row-level security that a merchant login may read, it sees no row.
  - The merchant's key with every scope reads the same tenant's accounts, balances, beneficiaries, book, ledger lines, instructions, events, orders, reservations and tenant.
  - The reference data stays readable; the payout headroom does not (VR403, read).
- **Binding and narrowing.**
  - Binding refuses an unknown scope, a NULL one and none at all (VR422), and scopes for a gateway login (VR422). Named scopes are kept sorted, once each.
  - Since 0033 both also return the ID that stands for the login in the exposure of a resume. Each login has its own.
  - A narrowing takes effect at once, and a repeat returns it. A widening and a swap are refused (VR412), and so are an unknown login and a gateway login (VR422) and a merchant login calling the command (42501).
  - Narrowed to none, the key reads no book and calls nothing.
  - The superuser cannot widen a binding's scopes or give scopes to a gateway login (VR412), and cannot change anything else in a binding or delete one (VR500).
  - The record holds the binding and each narrowing, by the provisioning login. It refuses any change (VR500), and no runtime login reads it or the bindings (42501). Since 0034 both are also events for the login's tenant: see "Announced access changes".
- **In flight.**
  - A payout of a key is still open when provisioning narrows the key: the narrowing waits for it, the payout commits, and the key's next payout is refused.
  - A narrowing is still open when a payout arrives: the payout waits, then is refused (VR403). Under REPEATABLE READ its first attempt fails with a serialization failure and the client's retry is refused: two attempts.

The catalog test also requires the read-scope policy on every table with row-level security, so a table added later without it fails.

U89–U99 show that the tests notice:

- a login bound without naming scopes that may pay out;
- payouts, beneficiaries, approvals and refunds that need only the read scope;
- a collection key that cancels payouts;
- reads without the read scope, through the policy's function or the accounts' policy;
- a narrowing that widens;
- a scope check that does not hold the binding, so that a narrowing does not wait for the commands in flight.

The ledger's lines are hidden twice. U96 removes their own read-scope policy and is held: a line shows an api login only through its account (0009), and the key cannot read the account either.

**What it does not show:**

- **Step-up and the key's lifecycle.** The foundation's "MFA step-up" when the payout scope is granted belongs to the identity provider. Key rotation, IP constraints and a key's last use are not built.
- **A checker right of its own.** Built in 0023: see "The checker scope".
- **Collections.** The collection scope covers refunds; the kernel has no merchant command that starts a collection.
- **Removing a login.** A login narrowed to no scopes can do nothing; dropping its role is outside the kernel. A login of another purpose has no scopes to narrow: its purpose is its one scope.
- **Reference data.** Assets, the chart, journal kinds and lines, event types and state transitions stay readable without read. They are the same for every tenant.
- **Logins bound before 0022.** They keep all three scopes, recorded as `migrated`. None exist outside tests.

## The checker scope

`tests/postgres/checker.test.ts` and migration 0023 separate the merchant's payout checker from its payout maker. The foundation's roles name a "merchant payout maker" and a "merchant payout checker", and "A principal can hold compatible roles, but cannot approve their own high-impact proposal". Before 0023 approving a payout needed the payout scope, so every person whose key made payouts could check another maker's.

**What the tests show:**

- **Separate rights.** Under a policy that reviews every payout:
  - a maker's key registers a beneficiary and pays out. Neither another maker's key nor the maker's own approves the payout (VR403, checker);
  - a checker's key cannot register a beneficiary, pay out or cancel the payout (VR403, payout). It approves the payout, which is dispatched;
  - a person holding both scopes approves another maker's payout and not their own (VR428). The book balances.
- **Only a person checks.**
  - Binding refuses the checker scope to a login without a person (VR422) and binds nothing.
  - The superuser cannot bind it directly (23514, `login_binding_checker_person`) or widen a service login to it (VR412).
  - The merchant's service login pays out and cannot approve (VR403, checker).
  - A person's checker key approves; narrowed to read, its next approval is refused at once, and the record holds the binding and the narrowing.
- **Logins bound before 0023.** On a server at 0022, a person's login with the payout scope gained the checker scope when 0023 was applied, recorded as `migrated`. A person's reading login and two service logins kept their scopes. This was a manual run; no test repeats it, as a fresh database has no binding before 0023.

U100 and U101 show that the tests notice a maker who approves and a checker who pays out. U102 removes the binding's own check and is held: the table constraint still refuses a service login the checker scope, reported as the same refusal.

**What it does not show:**

- **Step-up.** "Granting payout/checker/admin rights requires step-up and audit": the kernel records each binding and narrowing (0022); the step-up belongs to the identity provider.
- **Rejection.** A checker cannot reject a payout under review. A payout nobody approves is never dispatched, and once its hold runs out it can no longer be approved.
- **Staff.** The staff approvals (corrections, settlement destinations, resumes and unfreezes, payout limits) keep their own two-person rules; the staff purposes have no scopes.

## Settlement batches

`tests/postgres/batches.test.ts` and migration 0024 put two people and a batch digest between a merchant's money and its bank. The foundation's settlement rule says: "Merchant settlement requires allowlisted bank ownership, contract/version, collected eligible amount, reserves/holds, no double use of payout funding, distinct approval and immutable instruction hash. Batch totals are independently recomputed; one partial line cannot mark the whole batch complete." Its threat model lists "Settlement instruction tampering", with "Allowlisted verified bank; batch digest; distinct reviewer; no destination from untrusted callback" and the "altered batch after approval test". Before 0024 one operations login committed a settlement of any amount to the destination in force, alone.

**What the tests show:**

- **Two people, one digest.**
  - A finance maker proposes three lines, and the kernel computes the total, 5,000.
  - Malformed input is refused (VR422): no line, 101 lines, a line of zero or below, a total past 38 digits, no due date, no lifetime, or a short reason or evidence. So is a destination the book never approved (VR403).
  - Nothing commits before an approval (VR403).
  - The maker and the maker's second login cannot approve (VR428), nor can anyone with a wrong digest (VR409). A different person approves once; a second approval is refused (VR409). The approval moves nothing.
- **Once.**
  - Two operations people commit the batch at the same moment. One commits three lines and three obligations; the other is refused (VR409).
  - The winner's key replays the commit; the other key and any new one are refused.
  - The balances move by the total, the outbox holds each line's commit and the batch's, and the book balances.
- **Altered batch after approval.**
  - A forged digest, or another approved batch's digest, commits nothing (VR409).
  - The superuser cannot edit the approved lines, the total, the due date, the digest or the destination (VR500). Marking the batch committed without its lines fails at the end of the transaction (VR500).
  - Lines edited behind the triggers' back, the same total split another way, no longer digest, and the commit is refused (VR409).
  - When the destination is replaced after the approval, the batch does not commit while the new version cools (VR423), nor after, because it names a superseded version (VR412). A batch proposed before the change is not approved after it (VR412).
  - A new batch to the version in force commits once, and an approval that expired commits nothing (VR410). None of the refused batches posted a line.
- **Partial receipts.**
  - A batch of 3,000 and 2,000, due an hour earlier, is committed. After 1,000 of the first line, the merchant's API login reads it PARTIAL, with 4,000 remaining and overdue.
  - After the whole first line it is still PARTIAL, with 2,000 remaining, and no receipt event is recorded. Another tenant's login reads nothing of it.
  - The superuser cannot mark it received (23514, `settlement_batch_state`), nor give it its total (VR500).
  - Only the second line's receipt makes it RECEIVED, announced once, and it cannot go back (VR412).
- **Whole or nothing.**
  - A batch of 600, 300 and 200 against 1,000 of funds: the third line is refused (VR402), no line is posted, and the batch stays APPROVED.
  - While the tenant is paused the commit is refused (VR423). After a resume by two people, the batch commits whole.
- **Under one authority epoch (0030).**
  - A batch records the epoch in force when it was proposed, and its digest covers it. The table refuses a batch without an epoch, from the superuser too (23514, `approval_proposal_epoch`).
  - After an advance of the epoch, the approval of an older proposal and the commit of an older batch are refused (VR423). Given the current epoch behind the triggers' back, neither digests any more (VR409). Nothing is posted.
  - A commit held open before its COMMIT holds the epoch: an advance waits for it, the commit stands, and its replay under the new epoch returns the same result. The other way round, a commit waits for an advance that has not committed yet, and is then refused.
  - A database migrated only to 0029 that holds an approved batch and a proposal takes 0030. Neither names an epoch, so the commit of the one and the approval of the other are refused (VR423). Finance cancels and rejects them, and a batch proposed anew commits.

U103–U109 show that the tests notice six weakenings: a commit under any digest, a commit that trusts an edited batch, a maker approving their own batch, an approval after the destination changed, a batch received on its first receipt, and what a batch received not being recomputed. U107 removes the commit's once-check and is held: the table constraint `obligation_batch_line` refuses a second obligation for a line, and the command reports it as the same refusal (VR409). U27 and U45 now edit the batch commands. Since 0027 U105 is held by the table of decisions, and U126, U105 with that rule removed too, is killed. U145–U148 show that the tests notice a commit and an approval that ignore the authority epoch, a commit that reads it without holding it, and a digest that leaves it out.

**What it does not show:**

- **Bank ownership and the instruction.** The kernel holds a digest of the merchant's bank destination, allowlisted by two people (0011). Verifying its ownership, and sending the instruction to the processor, are outside P0. J13 records that the processor committed the settlement.
- **Contract and eligibility.** The commit needs the merchant's and the fund holder's roles in force (0009). It draws on the available entitlement, after holds and freezes, which payouts also draw on, so no amount funds both. Contract versions beyond the roles are not modelled.
- **Netting.** None. The foundation keeps it disabled until its conditions are approved.
- **Cancellation.** A checker rejects a proposal since 0025 (see "Checker rejection"), and its maker withdraws it since 0028. Until 0029 an approved batch could not be cancelled before its commit (see "Cancelling an approved batch"). A batch nobody commits expires.
- **A settlement the restored ledger does not know.** Until 0030 a batch restored from a backup could be committed again (D28). Now the recovery's epoch fences it, but a settlement committed after the backup is unknown to the restored ledger (see "Restore exercise").
- **Overdue alerts.** The merchant reads the due date and what remains, but no alert is sent when a batch is overdue.

## Checker rejection

`tests/postgres/rejection.test.ts` and migration 0025 let a checker refuse what it was shown, with a reason. The foundation's roles name a "merchant payout checker", and its merchant settlement workflow "merchant finance + checker". Its approval envelope asks that "Checkers see exact destination, amount, reason and exposure, not a vague 'approve action' screen", with a "single-use consume event". Its adjustment workflow says "Cannot self-check; failed execution retains proposal and no financial effect", and its common states distinguish "'request rejected internally' from 'external result unknown'". The foundation states no rejection rule of its own: the two commands are the kernel's reading of these. Before 0025 a checker could only approve, and a payout nobody approved stayed reserved until its hold ran out.

**What the tests show:**

- **A payout rejected.**
  - Under the book's default policy a maker's key accepts a payout of 700 with a fee cap of 30, and 730 is held.
  - A reason shorter than 3 characters is refused (VR422), and so are a made-up digest and another payout's (VR409). The maker's own checker key cannot reject it (VR428). A reading key, the maker's payout key, the service login and another tenant's checker cannot either (VR403).
  - The checker rejects it. A repeat returns the same rejection, whatever reason it names.
  - The 730 is available again at once, in one R05 journal: the order is CANCELLED, the instruction CANCELLED_BEFORE_DISPATCH and the principal RELEASED. The outbox holds the reservation, the review alert and `payout.rejected`, with the journal.
  - It is never approved (VR412) or dispatched (VR412). The hold's expiry replays the cancellation, a replay of the acceptance returns the same order, and a new request under its reference is refused (VR409). No instruction of the tenant was dispatched.
  - The merchant's reading key sees the rejection and its reason, not the checker; staff see who rejected it. The next payout to the same beneficiary still finds it new. The tenant's other payout under review is approved and goes out.
- **One decision per payout.**
  - An approved payout is not rejected, by its checker or another (VR409), and goes out.
  - Four times, an approval and a rejection by two checkers at the same moment: one stands, the other is refused (VR409 or VR412), and the payout follows the one that stood.
  - The superuser cannot add an approval to a rejected review (23514, `payout_review_one_decision`), undo a rejection (VR500), or record one without a person (23514, `payout_review_approval`).
  - A payout its maker withdrew, and one that needed no checker, cannot be rejected (VR412).
  - A rejection gives no authority. After its hold ran out a payout can no longer be approved (VR410) but is still rejected; while the tenant is paused one is not approved (VR423) but is rejected and released.
- **A settlement batch proposal rejected.**
  - A short reason is refused (VR422). The maker and the maker's second login cannot reject it (VR428), nor can a wrong digest (VR409), operations (42501, not its command) or another tenant's finance (VR403). A destination proposal is not a batch (VR412).
  - A different person rejects it. A second decision is refused (VR409), an approval is refused as consumed (VR409), and operations finds no batch to commit (VR403). No batch exists, and nothing moved.
  - The consumption records REJECTED, the reason and the checker, and no result. The merchant reads the decision and the reason, not the checker. The outbox holds `approval.rejected`.
  - The corrected batch is proposed, approved and committed, and an approved batch is not rejected afterwards (VR409). An expired proposal can no longer be approved (VR410) but can still be rejected.
  - Three times, an approval and a rejection by two checkers at the same moment: one decision stands, and a batch exists only for an approval.
  - A consumption never changes (VR500). The table refuses a rejection without a reason, a rejection with a result, an approval with a reason and an unknown decision (23514).

U110–U115 show that the tests notice four weakenings: a rejected payout that keeps its hold, a reading key that rejects payouts, a maker rejecting their own batch, and a batch rejected under any digest. U112 and U114 are held by the table constraints behind the commands' checks. Since 0027 U113 is held by the table of decisions, and U127, U113 with that rule removed too, is killed.

**What it does not show:**

- **The other proposals.** Since 0026 a finance checker rejects them too (see "Rejecting any proposal"), and since 0028 a maker withdraws their own (see "A maker withdraws their own proposal").
- **Withdrawing an approval.** A checker cannot take back an approval before dispatch; the merchant can still cancel the payout.
- **The challenge.** As for an approval, the step-up that shows the checker the amount and the beneficiary is the identity provider's.
- **Alerts.** `payout.rejected` and `approval.rejected` are queued for the channels that subscribe (0019); P0 has no transport.

## Rejecting any proposal

`tests/postgres/rejection.test.ts` and migration 0026 let a finance checker reject every other proposal of the approval envelope, as 0025 lets one reject a settlement batch proposal. The foundation's approval envelope asks that "Checkers see exact destination, amount, reason and exposure, not a vague 'approve action' screen", with a "single-use consume event". Its domain model records for an approval "Maker/checker identities, canonical action digest, expiry, references, reason and irreversible audit sequence", and its adjustment workflow asks for "two distinct actors; digest/expiry/single use". As for 0025, the foundation states no rejection rule of its own. Before 0026 a correction, a settlement destination, a resume, an unfreeze or a raise of payout limits could only be approved or left to lapse at its expiry, and until then another checker could still approve it.

**What the tests show:**

- **Every other proposal rejected.**
  - A finance maker proposes a prefund correction and a settlement destination, and the operations person a raise of payout limits.
  - A short reason is refused (VR422). The maker and the maker's second login cannot reject the destination (VR428), nor can the operations person, in a finance login of theirs, reject the raise. A made-up digest and another proposal's are refused (VR409). Operations has no such command (42501), and another tenant's finance does not find the proposal (VR403). A settlement batch proposal is refused (VR412): it has its own command.
  - The checker rejects all three. No correction journal exists, no destination version, and the book's limits and their version are unchanged; nothing moved.
  - Each is consumed: its approval is refused (VR409), and so is a second rejection. An approved destination is not rejected afterwards (VR409). An expired one can no longer be approved (VR410) but is still rejected.
  - Over a frozen book and a paused tenant, the unfreeze and the resume that the operations person proposed are rejected, not by that person in a finance login (VR428). The book stays frozen and the tenant paused, and neither proposal can be approved afterwards.
  - In the corporate book an invoice reversal is rejected, not by the maker's second login: the invoice stays issued, and no J16 exists.
  - Each consumption records REJECTED, the reason and the checker, and no result. The outbox holds `approval.proposed` and then `approval.rejected`, which names the proposal, its action and its book (none for a resume).
- **One decision under concurrency.** Three times each, a correction and an invoice reversal are approved and rejected by two checkers at the same moment. One decision stands, the other is refused (VR409), and the correction's journal or the reversal exists only for an approval.

U116–U119 show that the tests notice two weakenings: a maker rejecting their own proposal, and a rejection under any digest. U118 is held by the consumption's primary key, and U119 by row-level security. Since 0027 U116 is held by the table of decisions, and U128, U116 with that rule removed too, is killed.

**What it does not show:**

- **Withdrawal.** Until 0028 a maker could not withdraw their own proposal (see "A maker withdraws their own proposal").
- **A resume under concurrency.** The test raced approvals and rejections of corrections and invoice reversals, whose approvals do not lock the tenant FOR UPDATE. A rejection of a resume and its approval at the same time deadlocked until 0028, which fixed the lock order (D27).
- **A table rule for the two persons.** Until 0027 only the command compared the checker with the maker; since 0027 the table of decisions does too (see "Two people in the table of decisions").
- **A restored backup.** A rejection recorded after the last backup is lost with it, and the proposal is undecided again. Until 0031 a second person could then approve it. Now the recovery's authority epoch fences it (see "The epoch of every proposal").
- **Alerts.** `approval.rejected` is queued for the channels that subscribe (0019); P0 has no transport.

## Two people in the table of decisions

Migration 0027 puts the two-person rule of the approval envelope into the table where every decision on a proposal is recorded, `vr.approval_consumption`. The foundation's roles say that a checker "cannot approve their own high-impact proposal" and that "two logins belonging to the same person do not constitute independent approval". Its threat model meets self-approval with "role chaining and self-checker negative tests", and its P0 security criterion asks for "distinct maker/checker persons, not two logins of one person". Before 0027 nine commands recorded such a decision: the seven approvals, `reject_settlement_batch` and `reject_proposal`. Each compared the persons itself, but the table held no rule of its own, unlike a payout's review (0016) and a change of payout limits (0018). A command that lost its comparison, or a later command written without one, would have recorded a decision by the maker.

The rule is a constraint trigger, `approval_consumption_independent`, after each inserted row. It reads the proposal's maker and refuses a decision whose checker is that person, with the commands' own refusal (VR428). It reads as the role that writes, as the batch check of 0024 does: a command reads under its caller's tenant, and a superuser's insert is checked too.

**What the tests show:**

- **The table refuses the maker, whoever writes.** As the superuser, past every command and grant, an approval and a rejection are inserted for a correction, by its finance maker's person, and for a raise of payout limits, by the operations person who proposed it. All four are refused (VR428), and no decision is recorded. A different person then approves the correction and rejects the raise through the commands.
- **Each command's own path.** U09, U22, U25, U31, U35, U105, U113 and U116 each remove one command's comparison:
  - the maker approving their own reversal, correction, destination, resume, unfreeze or batch;
  - the maker rejecting their own batch, or any other proposal of theirs.
  Until 0027 each was killed. Now each is held: the command reaches its insert, the table refuses it, and the probe sees the refusal it expects. U63 stays held by the limit change's own constraint, which refuses before the decision is written.

U120–U128 show that the tests notice the rule gone. U120 removes it, and the superuser's insert by the maker is recorded. U121–U128 remove it together with one command's comparison each, and the maker's own decision goes through that command.

**What it does not show:**

- **The other conditions of a decision.** The exact digest, the expiry and the purpose stay with the commands. The table checks the persons only.
- **Who a login is.** The rule compares the persons that the kernel maps the logins to. Production still needs trustworthy human authentication.
- **Decisions recorded before 0027.** Their commands compared the persons, and the trigger checks each decision recorded from 0027 on. A data check in the migration could not show the earlier ones, since it reads none (see "Twenty-third increment" under "Defects found and fixed").

## A maker withdraws their own proposal

`tests/postgres/withdrawal.test.ts` and migration 0028 let the person who made a proposal of the approval envelope take it back, with a reason, while no one has decided it. The foundation's approval envelope asks for a "single-use consume event" and says "Changing any sensitive target invalidates approval". Its domain model records for an approval "Maker/checker identities, canonical action digest, expiry, references, reason and irreversible audit sequence", and its roles say "Person identity is distinct from login identity". The foundation states no withdrawal rule of its own. Before 0028 a maker who found their own proposal wrong could not take it back. Until a checker rejected it (0025, 0026) or it lapsed at its expiry, another checker could still approve it.

Each purpose that proposes has its own command, as every command belongs to one purpose. `withdraw_finance_proposal` withdraws invoice reversals, prefund corrections, settlement destinations and settlement batches, and `withdraw_operations_proposal` resumes, unfreezes and changes of payout limits. The withdrawal consumes the proposal under the consumption's primary key, as an approval or a rejection does. The consumption records `WITHDRAWN`, who withdrew it, through which login and why, and no checker and no result. The table of decisions takes a withdrawal only from the proposal's maker, whoever writes it: a foreign key leads from the withdrawer to the proposal's own maker (`approval_consumption_withdrawn_by_maker`). A check holds that a withdrawal names no checker, and an approval or a rejection no withdrawer (`approval_consumption_decided_by`).

**What the tests show:**

- **The maker withdraws, and nothing takes effect.**
  - A finance maker proposes a prefund correction, a settlement destination and a settlement batch, and the operations person a raise of payout limits.
  - A short reason is refused (VR422), and so are a made-up digest and another proposal's (VR409).
  - A finance checker cannot withdraw the destination, nor a second operations person the raise (VR403): only the maker withdraws.
  - The operations person's finance login cannot withdraw the raise, nor the operations login the destination; each refusal names the right command (VR412). Operations has no finance withdrawal, finance no operations withdrawal, and a merchant login neither (42501). The finance maker's login in another tenant does not find the destination (VR403).
  - The maker withdraws all four: the destination through their second login, the correction and the batch through the first, and the operations person the raise through a second operations login.
  - The balances, the destination versions and the payout limits are unchanged, and no correction journal or batch exists.
  - Each proposal is consumed: its approval is refused (VR409), and so are a rejection and a second withdrawal.
  - Each consumption records WITHDRAWN, the reason, the maker's person and the login they used, and no checker and no result. The outbox holds `approval.proposed` and then `approval.withdrawn`, which names the proposal, its action and its book.
- **No authority.**
  - An expired destination can no longer be approved (VR410), and its maker still withdraws it. An approved and a rejected destination are not withdrawn (VR409).
  - Over a frozen book and a paused tenant, operations withdraws the unfreeze and the resume it proposed. Neither can be approved afterwards; the book stays frozen and the tenant paused.
  - In the corporate book a checker cannot withdraw an invoice reversal (VR403), and the maker's second login withdraws it. The invoice stays issued, and no J16 exists.
- **The table takes a withdrawal only from the maker.** As the superuser, past every command and grant:
  - a withdrawal in the checker's name, or in the finance person's name for the operations raise, is refused by the foreign key (23503);
  - the maker's withdrawal that also names a checker, or one that names no withdrawer, is refused by `approval_consumption_decided_by`; one with a result, without a reason or with a rejection's reason by `approval_consumption_result`; and one with a two-character reason by its length check (23514);
  - an approval or a rejection that also names a withdrawer is refused by `approval_consumption_decided_by`, and a rejection with a withdrawal's reason by `approval_consumption_result` (23514).
  - Nothing is recorded. The operations maker's withdrawal, written the same way, is then recorded, and the finance maker withdraws the correction through the command.
- **One decision under concurrency.** Three times each, a correction and an invoice reversal are approved by a checker and withdrawn by the maker at the same moment, and a raise of payout limits is rejected and withdrawn. One decision stands and the other is refused (VR409). The correction's journal and the reversal exist only for an approval, and the limits never change.
- **No deadlock with a resume.** A rejection and a withdrawal of a resume each meet its approval. The superuser holds the deciding person's row, so the decision stops after it has taken its locks and before it writes its event, and the approval starts. The approval waits for the decision and then finds the proposal decided (VR409); the tenant stays paused. The approval is not retried, so a deadlock would reach the test.

U129–U135 show that the tests notice four weakenings: a withdrawal under any digest (U130), one through a login of the purpose that did not propose (U133), and a withdrawal or a rejection that locks its proposal before the tenant (U134, U135). With an approval of a resume at the same time, U134 and U135 deadlock and PostgreSQL aborts the approval. Three are held: U129, a withdrawal by someone other than the maker, by the foreign key to the maker; U131, a decided proposal withdrawn, by the consumption's primary key; and U132, a maker withdrawing through a login of another tenant, by row-level security.

**What it does not show:**

- **A withdrawal by anyone else.** Only the maker withdraws. A maker who has left cannot; a checker rejects instead, or the proposal lapses at its expiry.
- **Every race.** The tests race a withdrawal with the approvals of a correction, an invoice reversal and a resume, and with the rejection of a raise of payout limits, not with every approval.
- **Who a login is.** As for every decision, the rule compares the persons that the kernel maps the logins to. Production still needs trustworthy human authentication.
- **A restored backup.** A withdrawal recorded after the last backup is lost with it, as a rejection is, and the recovery's authority epoch fences the proposal (0030, 0031).
- **Alerts.** `approval.withdrawn` is queued for the channels that subscribe (0019); P0 has no transport.

## Cancelling an approved batch

`tests/postgres/cancellation.test.ts` and migration 0029 let one person in finance take back an approved settlement batch before operations commits it. The foundation's runbook for a pause says "Revoke undispatched authority"; a payment's execution attempt can go "PREPARED → CANCELLED_BEFORE_DISPATCH"; and for a payment that a merchant cancels after its commitment it says "Record cancellation request; await definitive external result". It names no cancellation of a settlement batch: its lifecycle of a settlement, "PROPOSED → APPROVED → COMMITTED → IN_TRANSIT → PARTIAL/RECEIVED/UNKNOWN/FAILED_PROVEN", lists none, and the machine-readable state machines it calls canonical were not available. The transition APPROVED → CANCELLED, and that one person in finance is enough for it, are the kernel's choice. Before 0029 an approved batch that turned out wrong stayed committable until its approval expired, up to seven days, and what did stop it, a revocation of the destination or a pause of the tenant, stopped every other settlement of the book too.

`cancel_settlement_batch` names the batch, its exact digest and a reason. It locks the tenant, the book and the batch row, and since 0032 the epoch before them, in the order of `commit_settlement`, and moves the batch from APPROVED to CANCELLED, which is final. The batch records when, through which login, by whom and why. Nothing is posted, because the approval posted nothing, and the approval stays in the table of decisions as it was. The batch now names a login and a person, so the merchant-facing and service logins read it column by column, without those two (0012, 0020).

**What the tests show:**

- **One person in finance cancels, and nothing settles.**
  - Three approved batches are cancelled: one by its checker, one by its maker through their second login and one by a third finance person.
  - A reason of two or of 501 characters, or none, is refused (VR422), and so are a made-up digest and another batch's (VR409). Operations, a merchant login and a service login may not call the command (42501). The checker's login in another tenant does not find the batch, and a proposal that no one approved is no batch yet (VR403).
  - The balances are unchanged, and no J13 and no obligation exists. Each batch records CANCELLED, the reason, the person and the login they used.
  - A commit of a cancelled batch is refused as cancelled, a second cancellation as already cancelled, and its approval as consumed (VR409). The table of decisions still holds the approval, its checker and the batch.
  - The outbox holds `settlement_batch.cancelled` after `settlement_batch.approved`, with the batch, its book and its total. The merchant's API login reads the state, the time and the reason, and is refused the login that cancelled (42501).
  - The same lines, proposed and approved anew, commit.
- **It only takes authority away.**
  - A batch whose approval has expired, one whose destination was revoked, one over a frozen book and one in a paused tenant can no longer be committed (VR410, VR423), and each is cancelled. The tenant stays paused and the book frozen.
  - A committed batch is not cancelled, nor is it once partly received or received in full (VR409). Its obligations and the balances stay as they were.
- **One outcome under concurrency.** A commit is held open before its COMMIT; a cancellation of the same batch waits for it and is refused, and the batch has its two obligations and no cancellation. Then the other way round: the commit waits and is refused, and the balances are unchanged. Neither command is retried, so a deadlock would reach the test.
- **The table keeps a cancellation whole and final.** As the superuser, past every command and grant:
  - a cancelled batch without its time, login, person or reason is refused, and so is an approved one with a reason (`settlement_batch_cancellation`) and a two-character reason (23514);
  - a committed batch is not cancelled, and a cancelled one is neither approved nor committed again (VR412); nothing of a recorded cancellation changes, and the row is not deleted (VR500);
  - an obligation written into a cancelled batch is refused at the end of the transaction (VR500).

U136–U144 show that the tests notice five weakenings: a cancelled batch that commits because nothing guards its row (U137), a cancellation under any digest (U140), one that waits for an open tenant and book (U142), an obligation of a cancelled batch that nothing recomputes (U143), and a merchant login that reads who cancelled (U144). Four are held. The batch's state machine refuses a commit of a cancelled batch (U136), a cancellation of a committed one (U138), and the same when the cancellation takes no lock of its own (U139). Row-level security hides a batch from a finance login of another tenant (U141).

**What it does not show:**

- **The foundation's rule.** It names none for a batch, as said above.
- **A committed batch.** Nothing here undoes a commit. Its obligations stay open until bank evidence discharges them.
- **A restored backup.** A cancellation recorded after the last backup is lost with it. The restored batch is APPROVED again. Until 0030 nothing but its expiry stopped its commit once the tenant resumed (D28). Now the recovery's authority epoch fences it, and finance cancels it again once the recovery's receipt inventory is complete (0032; see "Receipts of settlements").
- **Misuse of the stop.** One person in finance can cancel every approved batch. Each cancellation names them and settles nothing, and the kernel sets no limit.
- **Alerts.** `settlement_batch.cancelled` is queued for the channels that subscribe (0019); P0 has no transport.

## The epoch of every proposal

`tests/postgres/epochs.test.ts` and migration 0031 let every other proposal of the approval envelope act only under the authority epoch it was made under, as 0030 does for a settlement batch. They also make a resume and an unfreeze show what execution uses again. The foundation's failure table answers a recovery from a backup with "New epoch, disabled execution, external replay/reconciliation, account-by-account release", and its runbook of a restore (RB05) says "Obtain finance/security check and per-account resume". Its roles say "Authorization rechecks current restrictions at consumption, not only when a proposal was created", and its approval envelope "Checkers see exact destination, amount, reason and exposure, not a vague 'approve action' screen".

Before 0031 a correction, an invoice reversal, a settlement destination or a raise of payout limits that a person had rejected or withdrawn after a backup was undecided again once that backup was restored, and a second person could approve it. A destination revoked since the backup was in force again, limits lowered since were back at their old values, and nothing that two people approved to resume the tenant said so.

The proposal and the approval of these four take the epoch FOR SHARE before any other lock. The proposal records it and its digest covers it; the approval refuses any other epoch (VR423). A resume and an unfreeze name theirs in the exposure (0013). The exposure of each book also names the latest version of its settlement destination, its payout limits with their version, and its batches approved and not yet committed.

**What the tests show:**

- **After an advance nothing older is approved.**
  - A prefund correction, a settlement destination, a raise of payout limits and an invoice reversal are proposed, and the epoch advances, as at a release cut-over. The approval of each is refused and names both epochs (VR423).
  - Given the current epoch behind the triggers' back, none of the four digests any more (VR409). The balances, the destination versions, the limits and the invoice are unchanged.
  - Taking authority away needs no epoch: a checker rejects two of them under the new epoch, and their makers withdraw the other two.
  - Proposed anew, each of the four is approved.
  - The table refuses one of these four without an epoch, and a resume with one, from the superuser too (23514, `approval_proposal_epoch`).
- **At the same time.** For each of the four, an approval held open before its COMMIT holds the epoch: an advance waits for it, and the approval stands. The other way round, an approval waits for an advance that has not committed yet, and is then refused (VR423). The held approval is not retried, so a deadlock would reach the test.
- **A change of what the exposure names refuses the approval.** Two people resume a tenant over its destination, its limits and an approved batch. Paused again, the tenant changes three times, each time after a proposal to resume: its destination is revoked, its limits are lowered, its batch is cancelled. Each time the approval is refused (VR412). The last proposal names the revoked destination, the lower limits and no batch, and is approved. A change of the limits refuses an unfreeze the same way. The checker's session keeps another time zone than the maker's, and the exposure still compares equal.
- **After a restore.** See "Restore exercise".
- **Over proposals made before it.** A database migrated only to 0030 holds one proposal of each of the four kinds and one to resume its paused tenant, and takes 0031. The four name no epoch and are refused (VR423), and a checker rejects them. The resume shows less than the exposure does now and is refused (VR412). Proposed anew, the resume and the four are approved.

U149–U160 show that the tests notice, for each of the four kinds, an approval that ignores the epoch, one that reads it without holding it, and a digest that leaves it out. U161–U163 show that they notice an exposure that leaves out the destination, the limits or the batches.

**What it does not show:**

- **What was in force on the lost primary.** See "Restore exercise".
- **That the two people read the exposure.** The kernel puts it into what they approve, and refuses the approval if it changed. Showing it to them, and comparing it with the events since the backup, is outside the kernel.
- **A proposal racing an advance.** The proposal holds the epoch too, but no test holds one open. If it did not, the proposal would name the epoch that is over, and its approval would be refused.
- **A choice of proposals to keep.** An advance fences every older proposal, also at a release cut-over, where nothing was lost. Each has to be proposed and approved anew.

## Receipts of settlements

`tests/postgres/settlement-receipts.test.ts` and migration 0032 let a recovery rebuild a settlement that was committed after the backup from its receipt, as 0008 does for a payment. The foundation's runbook of a restore (RB05) says "Inventory dispatch receipts, provider transactions and statements covering the gap", "Reconstruct missing identities and journals with original recognition keys; no live outbox replay" and "Reconcile every affected funding/obligation position". Its recovery targets say "After restore, all post-backup receipts are treated as potentially sent".

Before 0032 the restored ledger held such a batch as approved and its money as available. The epoch kept the batch from a second commit (0030), but a payout or a batch proposed anew could spend the money again. While the receipt inventory was open, finance could also cancel a batch that the lost primary had committed.

`reconstruct_settlement` (reconciliation) names the receipt, the perimeter, the batch with its digest, its lines with their obligation ids, and the epoch. It holds the epoch, the open recovery, the tenant, the book and the batch while it compares them with the ledger. Receipts of payments and of settlements are rows of one table, `vr.recovery_receipt`, so one reference names one receipt and the inventory counts both kinds.

**What the tests show:**

- **A settlement is rebuilt as it was.**
  - On the primary, after the backup, a payout is dispatched, one merchant's approved batch of two lines is committed and its first line discharged from bank evidence, and another merchant's batch is approved and committed. The primary is lost.
  - In the restored copy the first batch is APPROVED and its 1,000 is available again. Its receipt posts one J13 per line and opens the two obligations with their original ids. The batch is COMMITTED, and the 1,000 is no longer available.
  - The bank's credit could not be allocated before that, because its obligation did not exist (VR403). Now the same allocation discharges the first line. The batch, its obligations, and the keys and payload hashes of its journals equal those of the lost primary.
  - Presented again, the receipt changes nothing. Its reference with other content, or as the receipt of a payment, is refused (VR409).
  - After the resume the batch is neither committed again nor cancelled (VR409), and a batch for one more than what is left is refused (VR402).
- **What the backup lacks fails closed.** The second merchant's batch was only proposed when the backup was taken. Its receipt is a MISSING_IDENTITY: nothing is posted, the perimeter freezes, an incident records the amount, and the perimeter cannot be unfrozen (VR423).
- **One inventory.** The store lists three receipts, one of a payment and two of settlements, and the inventory completes only when all three were presented.
- **A receipt the restored book cannot pay for yet is counted.**
  - A batch of 1,100 was paid from a hold released and a credit received after the backup. The restored book has 290 available. The receipt is UNFUNDED and names the missing 810: nothing is posted, and the perimeter freezes.
  - The inventory completes and the tenant resumes. No payout leaves the frozen perimeter, the batch is not cancelled, and the perimeter cannot be unfrozen (VR423), also not once the credit is recognised again and the hold released.
  - Presented again, the same receipt rebuilds the settlement, equal to the lost one, and two people unfreeze the perimeter. One receipt and one incident are on record.
- **Receipts are checked against the ledger, and against each other.**
  - Twelve contradictions are each a CONFLICT that moves nothing and freezes the perimeter: another digest, other amounts, another order of the lines, a line fewer, an older epoch, another perimeter of the merchant, an obligation of another batch, other obligations than the recorded ones, an unknown batch with a recorded obligation, a cancelled batch, one approved since the recovery began, and one whose stored proposal was edited behind the triggers' back.
  - So is a receipt that contradicts another one which still waits for its money, and one that waited while its stored proposal was edited.
  - A receipt of a settlement the backup holds is ALREADY_RECORDED. A conflict freezes the perimeter of the batch, also when the receipt names the merchant's other one, which stays open. A receipt of a batch nobody knows freezes the perimeter it names.
  - Malformed input and an epoch that is not older than the recovery's are refused (VR422), and so are a perimeter of another tenant (VR403), a first presentation without an open recovery (VR412) and a login of another purpose (42501). An obligation id that another merchant's obligation already has is refused without saying whose it is (VR409).
  - The genuine receipt is rebuilt all the same: in the frozen perimeter of the paused tenant, after its approval expired and its destination was revoked.
  - A second recovery that lists the receipts again compares them with the ledger as it is then, and counts its own.
- **A restored batch is not cancelled while its receipt may still come (VR423).** One without a receipt is cancelled after the inventory, and one approved since the recovery began also during it. A cancellation held open before its COMMIT holds the epoch, and a recovery declared meanwhile waits for it. The other way round, a cancellation waits for a recovery that has not committed yet, and is then refused. The held commands are not retried, so a deadlock would reach the test.
- **The table keeps each kind of receipt whole.** The superuser's copy of a receipt without its lines, with lines that do not add up to its amount, with fewer obligations than lines or with fields of the other kind is refused (23514, `recovery_receipt_shape`).
- **Over receipts presented before it.** A database migrated only to 0031, with an open recovery and the receipt of a payment, takes 0032. The same recovery then takes the receipt of a settlement and counts both.

U164–U179 show that the tests notice the removal of these guards.

**What it does not show:**

- **That a settlement has a receipt.** P0 sends no settlement to a processor, so nothing here writes the receipt before the instruction leaves. That a batch without a receipt was never sent rests on that order.
- **A rule of the foundation for two of the choices.** It does not say what happens to a receipt whose money is missing from the restored ledger, or to the cancellation of a batch during a recovery. Counting the receipt while freezing its perimeter, and fencing the cancellation like the release of a restored hold, are the kernel's choice.
- **Money that is never found.** Its perimeter stays frozen, as one with a CONFLICT or a settlement that the backup lacks does. The approved reconstruction of a settlement is not built; that of a payment is, since 0035.
- **A settlement that the processor refuses or reverses.** Its obligations stay open, as without a restore.
- **When the settlement was committed.** The rebuilt batch and its journals carry the time of the reconstruction; the receipt does not say when the primary committed them.
- **That the receipts are complete or authentic.** They and their number are test inputs (see "Restore exercise").

## What a restore turns on again

`tests/postgres/recovery.test.ts`, `tests/postgres/resume.test.ts` and migration 0033 make a restored tenant's notifications wait for its resume, and let the two people who resume it see three more stops that the backup may have undone. The foundation's failure table answers a recovery from a backup with "New epoch, disabled execution, external replay/reconciliation, account-by-account release". Its runbook of a restore (RB05) says "no live outbox replay" and "Obtain finance/security check and per-account resume", and its runbook of a compromise (RB06) "replace credentials and verify scope/limits and reconciliation before resuming". The approval envelope says "Changing any sensitive target invalidates approval".

Since 0031 the exposure of a resume shows the settlement destination, the payout limits and the approved batches as the backup has them. Until 0033 it did not show that a party role revoked since the backup was in force again, that an api login narrowed since then held its old scopes, or that a notification channel disabled since then was active. The channel did not even wait for the resume (D31).

Now the exposure of a book, for a resume and for an unfreeze, also names the two roles that its execution needs (0009). The exposure of a tenant also names its api logins that hold a scope and its active notification channels. After a recovery `claim_notifications` is refused (VR423) until the tenant has resumed. A tenant records the authority epoch it was created under, so that one created after a recovery is told apart from a restored one by epochs and not by clocks.

**What the tests show:**

- **Nothing goes out before the resume.**
  - The backup holds a tenant with three channels, a second API key and an accepted payout, and another tenant that was paused before. After it, on the primary, the key is narrowed to no scopes, the merchant's role is revoked and one of the channels is disabled. The primary is lost.
  - In the restored database the claims of both tenants are refused as soon as the recovery is declared, and still when the receipt inventory is complete (VR423). The recovery leaves the pause of the second tenant as it is, and its notifications wait all the same.
  - Once two people have resumed the first tenant, the event of its payout, that of the recovery's own pause and those of the three stops made again go out, to the two channels that are left. The second tenant still waits, until two people resume it too.
- **The resume shows what came back.**
  - The proposal names the merchant's role in force, the key with its two scopes, and all three channels. The three are stopped again, and the approval of that proposal is refused, because the exposure changed (VR412).
  - A new proposal names no role in force, no such key and two channels, and two people approve it. A payout is then refused: the merchant holds no role in force (VR423).
- **Only a recovery holds notifications back.** A pause after the resume does not, and neither does a pause of a tenant created after the recovery.
- **A claim, a new tenant and a recovery at the same time.**
  - A claim held open before its COMMIT holds the epoch, and a recovery declared meanwhile waits for it. The claim keeps the delivery it took and its outcome is still recorded; the next claim is refused.
  - The creation of a tenant is waited for in the same way, and the recovery finds the new tenant and pauses it.
  - The other way round, a claim and a creation wait for a recovery that has not committed yet. The claim is then refused; the tenant is created under the recovery's epoch and is active.
- **A change of any of these since the proposal refuses the approval (VR412).** Five changes follow one another, each after a proposal to resume: an API key is narrowed, another one is bound, the channel is disabled, a version of the fund holder's role is scheduled for an hour later, and the merchant's role is revoked. The last proposal shows all five and is approved. An unfreeze is refused the same way when the fund holder's role is revoked after its proposal, and one proposed anew is approved. The checker's sessions keep another time zone than the maker's, and the exposure still compares equal.
- **What the exposure says of each.**
  - A role: the version in force, if any, and the versions that count, the one in effect and those scheduled for later, each with its status, jurisdiction and validity. It leaves out the contract reference and the reason.
  - An api login: an ID, its scopes and when it was bound.
  - A channel: its name, the host and port of its endpoint, its signing key IDs and its event types. The path, which held a token in the test, is left out.
- **No login is named.** The merchant reads the exposure, so an api login appears in it by an ID of its own. Provisioning gets the ID when it binds the login and when it narrows it. It never changes, not even by the superuser (VR500). The search of everything a merchant or service login reads (see "Staff identities") covers the exposure of a resume and finds no name.
- **Over a recovery declared before it.** A database migrated only to 0032, whose recovery's inventory is complete and whose tenant has not resumed, takes 0033. The claim of the tenant's pending delivery is refused (VR423). The resume proposed before shows less than the exposure does now and is refused (VR412). The api login bound before has an ID too, which provisioning gets by naming the scopes the login holds. Proposed anew, the resume is approved, and the delivery is claimed.

U180–U194 show that the tests notice the removal of these guards.

**What it does not show:**

- **What was in force on the lost primary.** The exposure shows what the backup brought back, not what had been stopped since. That is in the events announced before the primary was lost, since 0034 also for a party role and an api login: see "Announced access changes".
- **A stolen key between the restore and its narrowing.** Until somebody narrows it again, an api login holds the scopes of the backup. While its tenant is paused it pays nothing out and refunds nothing, but it reads its tenant's rows, registers beneficiaries and cancels. This holds by inspection of the commands.
- **Deliveries that the lost primary already made.** After the resume they go out again with the same event ID. The foundation says "treat delivery as at least once", and dropping a known ID is the receiver's part. No test plays this through.
- **News of the recovery.** The event of the pause that a recovery records waits like every other. Until the resume the merchant hears of the recovery only outside the kernel.
- **Staff and service logins.** The exposure does not name them. The kernel has no command that stops one: whoever runs the server takes its role away.
- **When a login was last used, and whether a signing key was rotated.** The kernel does not know either.

## Announced access changes

`tests/postgres/access-events.test.ts`, `tests/postgres/recovery.test.ts` and migration 0034 make every version of a party role, and the binding and each narrowing of an api login, an event for the tenants it concerns. The foundation's event contract says "Event publication is in the same SQL transaction as its source fact". Its threat model names "change alerts" among what prevents an account takeover, and "grants review" among what prevents a privilege escalation. Its workflow for team/roles says "Granting payout/checker/admin rights requires step-up and audit".

Until 0034 both were recorded (0009, 0022) and announced to nobody. No event told a merchant that its processor's role had been revoked, although its payouts were refused from then on, or that a new key had been bound to its tenant. After a restore the two people who resume a tenant see what is in force again (0033), but for a role or a login no event said that it had been stopped.

Now a role is announced as `party_role.granted` or `party_role.revoked` to the merchant's own tenants, or to every tenant with a perimeter at the fund holder in that asset. A login is announced to its tenant as `api_login.bound` and `api_login.narrowed`. The registry also records which provisioning login changed a role, as the record of scopes has done for a login since 0022.

**What the tests show:**

- **Who is told of a role.**
  - One processor holds money of two merchants in one asset, for the second in two accounts, and later money of a third merchant in another asset. The revocation of its role for the first asset is told to the first two once each, and not to the third. A grant for the other asset is told to the third alone, and one made before anybody had money there in that asset to nobody.
  - The revocation of a merchant's own role is told to its two tenants, also to the one without a book, and to no other merchant.
  - Revoking a revoked role changes nothing and is not announced again. A refused grant is not announced.
- **What an event of a role says.** The party, the role, the asset, the version, its status, jurisdiction, start and end, under the names that the exposure of a resume uses. A grant for an hour later names that hour and its end. The receiver gets exactly these: neither the contract reference nor the reason of the revocation.
- **What an event of a login says.** Its ID and the scopes it holds, and for a narrowing the scopes it held before.
  - A key is bound with two scopes and narrowed to one and then to none: three events. Naming the scopes it already holds, and a widening that is refused, announce nothing.
  - A finance login and a gateway login bound to the same tenant are not announced.
  - The merchant's own login reads these events of its tenant and none of another. The search of everything a merchant or service login reads (see "Staff identities") covers them and finds no name.
- **A tenant or a perimeter in creation is not missed.**
  - A creation is held open before its COMMIT, and the party's role is revoked meanwhile. The revocation waits, and the new tenant, or the tenant of the new perimeter, is told too.
  - The other way round, the creation waits for the change. A tenant created then is not told of a grant from before it. A perimeter is refused, because its fund holder holds no role any more (VR422).
- **After a restore the announcements say what had been stopped.** After the backup a key is narrowed to nothing, the merchant's role is revoked and a channel is disabled. The worker claims these three events for a third channel, and then the primary is lost. The exposure of the first resume proposed contradicts all three: the role is in force, the key holds its scopes and the channel is active. Once they are stopped again, the exposure contradicts none.
- **The record.** Each version of a role names the provisioning login that recorded it. Over a database migrated only to 0033, the version from before names nobody, and the next change names its login and is told to the tenant.

U195–U208 show that the tests notice the removal of these guards.

**By inspection, not by test:** every other stop that the exposure of a resume shows was an event before: a pause, a frozen perimeter, a disputed debit, a revoked destination, lowered limits, a cancelled batch and a disabled channel.

**A check that is not retained:** a role change takes the key of each tenant it tells after its party, and a narrowing that of its tenant after its login's binding. A scratch test ran role changes, narrowings, pauses, resumes, payouts and creations at the same time for 15 seconds, and the server counted no deadlock.

**What it does not show:**

- **Delivery.** P0 has no transport. An event that the lost primary had not delivered is lost with it.
- **The comparison itself.** The test compares the exposure with the events; in P0 people do it, and the kernel does not refuse a resume that contradicts them.
- **What was in force before.** A tenant is not told of the roles that were in force when it was created, and a channel receives only what is recorded after its creation. A channel keeps its subscription, so one that should receive these events is created anew.
- **The end of a role.** A role that runs out, or takes effect later, is no second event: its version named both times.
- **Staff and service logins.** The kernel has no command that stops one, and their bindings are not announced.
- **A second person.** One provisioning login still grants or revokes a role, and binds or narrows a login, alone and without a step-up.

## Reconstruction of a missing order

`tests/postgres/order-reconstruction.test.ts`, `tests/postgres/recovery.test.ts` and migration 0035 let two people in finance reconstruct a payment that the backup lacks. The foundation's runbook of a restore (RB05) says "Reconstruct missing identities and journals with original recognition keys" and "Reconcile every affected funding/obligation position". Its recovery targets say "recovery may require reconstructing missing facts from provider statements, merchant records and immutable dispatch receipts", and what it has not established includes that "missing-order or missing-config recovery must fail closed pending approved reconstruction". Its adjustment workflow asks for "No freeform balance overwrite; two distinct actors; digest/expiry/single use", and its approval envelope says "Checkers see exact destination, amount, reason and exposure, not a vague 'approve action' screen".

Until 0035 the receipt of such a payment froze its perimeter for good (0008, 0013), and its debit was booked as an unexplained one (X01): the payment could not have come back afterwards without counting that debit twice.

Now `propose_order_reconstruction` (finance) takes the receipt and the facts it does not carry, from the merchant's records: the direction, the merchant's reference and the fee cap, and for a payout the method and the beneficiary's digest, for a refund its original payment. The kernel builds the instruction's payload from them as an acceptance does, and its digest must be the receipt's. `approve_order_reconstruction` (finance, another person) records the order, its reservation and instruction, and the journals of its acceptance (J05) and dispatch (J06). Until then a debit of the payment waits.

**What the tests show:**

- **The payments come back as the lost primary recorded them.** After the backup the primary accepts a payout to a new beneficiary, one to a known beneficiary and a refund of an earlier collection, dispatches the three with an unknown outcome, and is lost.
  - Each receipt shows its order missing and freezes the perimeter. One person proposes each order, which brings nothing back, and another approves it.
  - Each comes back under its original order, instruction and provider ids. Its order, reservation and instruction, and its journals with their recognition keys and payload hashes, equal the lost primary's, apart from the ids that name nothing outside, the hash of the merchant's request, the times and the role versions (see D32). Its only event is `order.unknown`, which names the receipt, the recovery and the proposal. The beneficiary that the backup lacks is recorded, and the known one is not recorded twice.
  - The evidence of the three gives the outcomes it gave on the primary, and the balances and the refunded amount then equal those at the loss. A dispatch committed again is answered as the recorded one, and none is sent again or expires.
  - The merchant that repeats a reconstructed payout under its reference is refused (VR409).
- **Only facts that give the receipt's digest are taken.**
  - Another fee cap, method, beneficiary, original payment or direction gives another digest (VR409). A refund's original payment must be in the ledger (VR412). Malformed facts, lifetimes, reasons and evidence references are refused (VR422), and a refusal records nothing.
  - Only finance proposes (42501 for every other purpose), only for its own tenant's receipt (VR403), and only for a dispatch receipt that showed its order missing: one that rebuilt an order, a repeat, a CONFLICT and the receipt of a settlement are refused (VR412).
  - Every purpose of the tenant reads the facts of the proposal, also the merchant's reference that the receipt's digest does not cover; another tenant reads none. Written by the superuser, a proposal with a fact missing or one too many, or with an order's facts under another action, breaks a table constraint (23514).
- **Two people, once, exactly what was proposed, in time and under its epoch.**
  - The maker, also through another login of the same person, cannot approve (VR428), nor can another tenant (VR403) or another purpose (42501). A wrong digest is refused (VR409), and neither command of the envelope approves the other's proposals (VR412).
  - A proposal edited in the store, in any of its facts, its reason, its evidence, its expiry or its maker, no longer digests (VR409). An expired one is refused (VR410), and so are a withdrawn and a rejected one (VR409) and one from before an advance of the epoch (VR423); written with the current epoch, that one does not digest either.
  - Two approvals of one proposal, and one of a second proposal of the same order, at the same time: the order comes back once, and a later proposal for its receipt is refused (VR412).
- **What it rested on must be in the ledger again.** The fund holder's role is revoked and the payout limits lowered first. Neither stops a reconstruction, and none is put under review.
  - A book with less available than the order reserved refuses the approval (VR402), and nothing changes. Once the credit is recognised, the same proposal is approved.
  - A refund of a payment that the ledger lacks is refused when it is proposed (VR412). Once the payment is recognised, its approval is refused until the payment is released (VR412). A refund that the primary accepted because an earlier one had failed exceeds the remainder (VR402) until that failure is recognised.
  - A cancellation after the reconstruction records only that the merchant asked: the order may still execute.
  - A merchant reference that another order of the book holds, and an order id of another tenant, refuse the approval (VR409) without saying whose.
- **A debit waits while its order may come back.**
  - While the inventory is open, a debit and a fee of the lost order, and a debit that names no known order at all, each answer `PENDING_RECONSTRUCTION`. They freeze the perimeter, open an incident each, are announced once each (`incident.recovery_debit`) and post nothing. Presented again, they answer the same.
  - After the inventory, the debit that no receipt names is booked as an unexplained one, and so is a new fee that none names. The two of the lost order still wait, because its receipt shows it missing.
  - Two people cannot unfreeze the perimeter while the order is missing, nor once it is back while either of its debits waits (VR423). Presented again, the debit is the order's execution and the fee its fee, each counted once. Then two people unfreeze the perimeter, and the incidents stay on record.
- **The perimeter opens only when the ledger holds exactly what each receipt names.** Three receipts show one order missing: two alike, and one with another amount. Once the order is back, none of them is proposed again (VR412). The second is answered with the order, and the third contradicts it: a conflict that keeps the perimeter frozen (VR423).
- **A debit booked as an unexplained one before the recovery is not counted twice.** The reconstruction of its order is refused (VR412), for a debit and for a fee, and the perimeter stays frozen (VR423).
- **No race.**
  - The evidence of an order comes while its approval is in flight: it waits for the approval and finds the order, an execution and a fee alike. The other way round, the approval waits for the evidence, which waits; presented again, it is the order's.
  - The merchant repeats an order in a second book, under the same reference, while its reconstruction is approved: the approval waits for the payout and is refused (VR409).
  - An advance of the epoch waits for an approval in flight, and an approval waits for an advance in flight and is then refused (VR423).
- **Over a database of 0034.** `migrations › 0035 applies over receipts presented before it …`: the payload that 0034 sent is the one that 0035 builds from the same facts.
- **The restore exercise.** Order B, which fails closed, is reconstructed (see "Restore exercise").

U209–U237 show that the tests notice the removal of these guards; U210, U211, U220 and U221 are held by a second control.

**By inspection, not by test:** an acceptance and a reconstruction build the payload with the same function, `vr.instruction_payload`, so the digest covers the same facts for both.

**What it does not show:**

- **That the merchant's records are right.** The kernel checks the facts against the receipt's digest. The merchant's reference is not in the payload: the checker compares it with the merchant's records, and the kernel refuses only one that another order holds.
- **The receipt store.** The receipts are test inputs, not provider records. A receipt that was itself lost, lost receipt history and key loss are not covered.
- **A debit booked as an unexplained one before the recovery was declared, or before 0035.** The reconstruction of its order is refused, and its perimeter stays frozen: nothing undoes an exception.
- **A settlement batch that the backup lacks, a contradiction, or missing configuration.** Each still keeps its perimeter frozen.
- **When the order was accepted, and under which roles.** The reconstructed order, its journals and a beneficiary recorded anew carry the time of the reconstruction, and the instruction names no role versions. The receipt says neither.
- **What the caps count.** Whether the velocity caps and the caps per beneficiary count a reconstructed payout, and whether it makes its beneficiary known to the review, is not tested.
- **Delivered alerts.** `incident.recovery_debit` is queued for the channels that subscribe (0019), and P0 has no transport.

## Redaction of logs and evidence

This closes the P0 security item "redacted logs/evidence". The foundation also asks for "no secret in support logs".

**What is redacted.** `modules/redaction/redact.ts` replaces each of these with a marker such as `[REDACTED:email]`:

- known secrets: this run's two passwords, and the canary;
- secret-shaped strings:
  - password literals in SQL;
  - SCRAM and MD5 password hashes;
  - credentials in URIs;
  - assigned secrets such as `password=…` or `"token": "…"`;
  - bearer tokens and JWTs;
  - common API key formats;
  - private keys;
- personal data:
  - e-mail addresses;
  - phone numbers in international format;
  - card numbers that pass the Luhn check;
  - IBANs that pass the mod-97 check;
- local paths: the repository, temp and home directories become `[repo]`, `[tmp]` and `~`. Other users' homes become `/Users/[user]`.

Redaction is idempotent, so a redacted file is a fixed point. The scan reports where redaction would still change a file, by kind and line, never the value.

**Where it applies.** `verify` redacts before anything is shown or kept:

- console output, its own and its child processes', line by line, kept as `verify.log`;
- the JUnit reports, rewritten as soon as their step ends;
- the server log, copied to `postgres-server.log` before the server is removed;
- `unsafe-variants.json`;
- `summary.json`.

Run on its own, `scripts/unsafe-variants.ts` redacts its console lines, its JSON and `docs/UNSAFE-VARIANTS.md`.

**How it is checked:**

- **The canary.** Each run makes a random canary and registers it as a secret. It is printed to the console, named in a unit test and a PostgreSQL test, and sent to the server inside a value the server rejects and logs. `verify.log`, both JUnit reports and `postgres-server.log` must each contain it redacted. A sink that skipped redaction, or never received the canary, fails the run.
- **The leak scan.** Every evidence file and `docs/UNSAFE-VARIANTS.md` must hold no known secret and nothing that redaction would still change. Otherwise the run fails, with `result: FAILED` in `summary.json`. The negative check in the run history shows this happening.
- **Unit tests** cover each pattern on samples, and ordinary evidence that must stay unchanged: ids, digests, amounts, times, codes. They also check idempotence and that findings carry no values.
- **The repository scan.** A unit test runs the strict patterns over every tracked and new file: no secret-shaped string and no home-directory path. Test samples are assembled at run time so that the scan stays meaningful.

**Fewer secrets to redact:**

- **Roles get SCRAM-SHA-256 verifiers.** The password itself never reaches the server. `db/scram.ts` is checked against the RFC 7677 example exchange. A PostgreSQL test shows the server stores exactly the verifier it was sent, and the login then authenticates.
- **The server logs only what is needed.** It logs errors and warnings, never statement parameters (`log_statement=none`, `log_parameter_max_length=0`, `log_parameter_max_length_on_error=0`). Times are in UTC.
- **The kernel stores digests, not raw values (0003).** Beneficiaries keep `destination_digest`. Observations keep `raw_hash`, `payload_hash` and `payer_ref`. The redactor is the second line, for logs.

**Limits:**

- **Recognition is by pattern.** It does not recognise names, postal addresses, or phone numbers written without the international prefix.
- **Free text is caller input.** A free-text reason or reference that holds personal data in another form passes through. The kernel limits such fields only by length.
- **Test reports are briefly unredacted.** Node writes the JUnit reports itself. Until their step ends they sit unredacted in `.tmp/evidence/` on the local disk.
- **No production log pipeline is built** (collection, retention, access control). Redaction covers the logs and evidence this repository produces.

## Holds by inspection, not by test

- **No live execution is possible.** `modules/`, `db/` and `scripts/` contain no network client (no `fetch`, `http`, `https` or similar). There is no provider adapter, no secret and no endpoint.
  - `authorize_send` returns the persisted payload; nothing transmits it.
  - The notifications worker (`modules/notifications/worker.ts`) sends through a `Transport` that a deployment provides. The repository provides none, and the tests use a receiver that records the requests.
  - The only socket code is the test-only COMMIT-loss proxy on `127.0.0.1`.
- **No command a service login executes returns a login or a person (0020).** For this increment the source of every function that the gateway, evidence or reconciliation group may execute was searched for result keys that name a login or a person (maker, checker, recorded or disabled by, and the like), and none was found. `reconstruct_settlement` (0032) returns none either, and the result of `claim_notifications` is the same since 0033 as before; the events of 0034 that it returns name an api login by its ID. Since 0035 `recognize_execution` and `recognize_fee` may answer that a debit waits, with its provider's id and nothing more. The identity tests search what a login reads from tables, not what a command returns.
- **No secret is committed.** Database passwords are generated per run into `.tmp/pg.json` (mode 600, git-ignored). The superuser password file used by `initdb` lives on the RAM disk and is deleted right after use. `.env*` files are ignored. The repository scan (a unit test) backs this with a check for secret-shaped strings.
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
   - runs every PostgreSQL test, then the unsafe variants;
   - writes into `.tmp/evidence/`, redacted:
     - `summary.json`;
     - `unit.junit.xml` and `postgres.junit.xml`;
     - `unsafe-variants.json`;
     - `verify.log`;
     - `postgres-server.log`;
   - scans that evidence for leaks;
   - removes the server and the RAM disk, also on failure.
4. Without `VR_PG_BIN`, the same command uses Docker (`postgres:18-alpine` pinned by digest, data in tmpfs). CI runs this path (`.github/workflows/verify.yml`); see "CI run".
5. A model failure prints its seed and steps; `VR_MODEL_SEED=<n>` replays it.
6. To iterate: `npm run db:up` keeps a server running. `npm run test:pg` runs the tests against it, one file at a time. `npm run unsafe` runs the variants, and `npm run unsafe -- --write-doc` also rewrites [UNSAFE-VARIANTS.md](UNSAFE-VARIANTS.md).

## Not established

- **Independent review.** A qualified reviewer must review the journal and ownership fixtures (`contracts/*.json`, the ledger tests). The foundation requires this for acceptance.
- **Independent test oracle.** The tests and the kernel were written by the same author. Passing tests show that the kernel does what the tests expect, not that the expectations match the foundation.
- **Other platforms.** The native engine ran on macOS arm64, and the Docker engine on Linux x64 in CI (the fourth to thirtieth increments; the thirty-first runs on its pull request). Docker on macOS and Linux arm64 were not run.
- **Invariant and failure traceability.** INV01–INV30 and the F-scenarios cannot be traced by number. Their texts (`data/registers.json`, `data/failure-matrix.json`) were not available. See [TRACEABILITY.md](TRACEABILITY.md).
- **Comparison with the foundation's reference artifacts.** These were not available:
  - reference SQL;
  - `contracts/evolution.schema.json`;
  - WASM/TLC results;
  - `reference/native_acceptance.py`.

  The contracts in `contracts/` were derived from the Markdown foundation only.
- **Coverage beyond the chosen unsafe variants.** The 237 variants were written by the kernel's author. A killed variant shows that the tests notice that particular weakening, not that they would notice every weakening. The foundation's own TLA+/TLC unsafe models were not run.
- **Model coverage.** The model covers prefunds, payouts, cancellation, fees, settlement, discharge and freezes. It does not cover collections, refunds, exceptions, recovery, party roles, corrections, changes of the settlement destination or settlement batches (its settlements are one-line batches, approved by two people, to one approved destination, and none is cancelled), payout review and the rejection of payouts and proposals, velocity caps, caps per beneficiary, changes of payout limits, API key scopes and the checker scope (its payouts need no checker, stay within caps no test reaches, its limits never change, and its key holds every scope), resume or unfreeze, or notification delivery (its tenants have no channel); dedicated tests cover those.
- **Performance.** The concurrency tests prove exactness under contention (up to 40 concurrent commands), not throughput or latency. No load test was run.
- **Scope limits of this kernel:**
  - more than one execution attempt per order (fixed to generation 1);
  - funding pools shared by several merchants and an entity-wide custody book: future profiles the foundation keeps disabled (0014 refuses them, and the pooled rule is only modelled);
  - unfreezing a perimeter with a deficit, or with a gap that a recovery found and P0 cannot reconstruct: a contradiction or a settlement that the backup lacks (loss allocation and their approved reconstruction are not built);
  - approval for pausing or freezing, and resuming every tenant after a recovery in one decision;
  - corrections other than reversal of an unpaid fee invoice and a prefund amount from the processor's statement: paid-invoice credit notes, loss allocations, external payment reversals, other servicing recognitions, and a correction larger than the available entitlement;
  - account visibility for logins other than merchant API logins, which still see their whole tenant;
  - for settlement destinations: the merchant's confirmation of, or objection to, a change; sending the change alerts (0019 queues them; P0 has no transport); and limits on the first settlements to a new destination;
  - for the approval envelope: a withdrawal by anyone but the maker (a checker rejects instead);
  - for settlement batches: netting, cancelling a committed batch or a part of one, the gateway that sends a settlement to the processor and stores its receipt first, a settlement that the processor proves failed, and an alert when a batch is overdue;
  - for payouts: the challenge tied to the digest (the identity provider's), caps per method or merchant customer, a window of their own for the caps per beneficiary, merchant customer validation, step-up when the payout or checker scope is granted, key rotation, IP constraints and a key's last use, a checker withdrawing an approval before dispatch, a risk officer's own purpose for changes of payout limits, a raise that ends by itself, and sending the review and limit-change alerts (0019 queues them; P0 has no transport);
  - for notifications: a transport with its own egress and connect-time address checks, the merchant's management of its channels, key storage and rotation commands, a version per resource, replay of older events, an alert when a delivery gives up, and the durable callback inbox and simulated merchant webhooks of P1;
  - party roles beyond MERCHANT and FUND_HOLDER, separate headquarters, operating-entity and player-payment-country attributes, and approval of role changes;
  - read models or an API view surfacing `has_financial_exception`;
  - approved reconstruction of a settlement batch missing from a backup, or of an order whose debit was booked as an unexplained one before the recovery was declared, and a settlement whose money is never found after a restore (P0 freezes the perimeter and stops; since 0035 two people reconstruct any other missing payment);
  - restore beyond the bounded exercise: physical backups, point-in-time recovery, lost receipt history, key loss, missing configuration, and a stop whose event the lost primary had not delivered (see "Announced access changes").
- **Role names.** Merchant, gateway, evidence and reconciliation logins read no login or person in kernel rows (0012, 0020). PostgreSQL's catalogs still list every role and its groups to every login. See "Staff identities" › What it does not show.
- **Redaction beyond its patterns.** See "Redaction of logs and evidence" › Limits.
- **Not built:**
  - a production log and evidence pipeline;
  - a transport for notifications: the worker sends through an interface, and the tests through a receiver that records the requests;
  - a fake provider (tests inject observations through `record_observation`);
  - trustworthy human authentication (persons are bound to database logins as fixtures).
