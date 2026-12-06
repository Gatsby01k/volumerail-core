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

Tests are cited as `file › test name`. All 122 PostgreSQL tests and the 20 unit tests passed on 2026-12-06 (PostgreSQL 18.7), and all 83 unsafe variants behaved as expected ([UNSAFE-VARIANTS.md](UNSAFE-VARIANTS.md)).

## P0 table

### Scope

| Requirement | Implementation | Tests | Status |
|---|---|---|---|
| Financial kernel; atomic reservation and recognition | `vr.post_journal` (0002). The `accept_*` commands write order, reservation, instruction and J05 in one transaction. The `recognize_*` commands are in 0003. | `ledger`, `payout`, `concurrency` | PASS |
| Immutable instruction and state contracts | `vr.execution_instruction` is guarded. Lifecycles follow `vr.state_transition`, with the same machines in `contracts/state-machines.json`. | `contracts › transitions outside the machines are refused on real rows` | PASS |
| Against real local PostgreSQL | `scripts/db.ts` and `scripts/verify.ts` start a disposable PostgreSQL 18 on 127.0.0.1 with data in memory: local binaries on a RAM disk, or a Docker container in tmpfs | all 122 PostgreSQL tests | **PASS** on 18.7: all 122 with local binaries (macOS arm64). The Docker container in CI (Linux x64) passed the 122 of the previous increment. |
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
| State JSON | `contracts/state-machines.json` (12 machines) | `contracts › state transitions equal contracts/state-machines.json` | PASS |
| Integration JSON | — (no provider adapter in P0) | — | GAP |
| Amount semantics | `numeric(38,0)` minor units, `vr.parse_amount`, `modules/finance/money.ts` | `money` ×3 (unit); `ledger › amounts are canonical strings of integer minor units` | PASS |
| Idempotency semantics | `vr.idempotency`. The same key with the same request replays; the same key with another request gives VR409. `merchant_ref` is unique per tenant. | `payout › idempotency: …`; `concurrency › 20 concurrent requests with one idempotency key create one order` | PASS |
| J01–J17 fixtures | `contracts/journals.json`; reference data in 0001, and R01 in 0010 | `ledger › every journal kind J01-J17, R01, R05 and X01 posts exactly its contract lines`; `contracts › journal kinds and their lines equal contracts/journals.json` | PASS |
| Event types | `contracts/events.json`: the 38 event types, each with its resource type and schema version; `vr.event_type` (0019), which the outbox enforces | `contracts › event types equal contracts/events.json`; `notifications › a channel's endpoint is a public https address …` | PASS |
| Error codes | `contracts/errors.json` | `contracts › every kernel error code is documented in contracts/errors.json` | PASS |
| INV01–INV30 | — | — | **GAP**: texts unavailable |

### Invariants

| Requirement | Status |
|---|---|
| INV01–INV13, INV16–INV23, INV25–INV27, INV30 | **GAP**: cannot be traced by number. The properties the kernel enforces are listed under Database, APIs and Tests. |
| Unsupported profiles disabled | IMPLEMENTED: `generation` is fixed by `CHECK (generation = 1)`. A book has one asset. There is no FX, no custody book class and no adapter. PASS for funding perimeters: only a direct enforceable claim is one, and a virtual allocation of a pooled account or cash is refused by the command and by a table constraint (0014, `backing › a perimeter says what its account reference identifies …`, unsafe variant U43 held by the constraint). |

### Database

| Requirement | Implementation | Tests | Status |
|---|---|---|---|
| Tenants, books, accounts | `vr.tenant`, `vr.book`, `vr.account` (0001). Accounts have a UUID and carry `chart_code`, `account_role`, `subject_party_id` and `visibility`. For merchant API logins, restrictive RLS enforces `visibility` and `subject_party_id` (0009). | `contracts › chart of accounts equals …`; `registry › a merchant API login sees only accounts …` | PASS |
| Funding perimeters | `vr.funding_perimeter` (0001): one processor account at a named fund holder, for one asset, with one servicing book. It records what the account reference identifies and the evidence for it; its account key is unique per fund holder and asset (0014). | `backing` ×3 | PASS |
| Party roles | `vr.party_role` (0009): append-only versions per party, role and asset, with contract reference, jurisdiction and validity; `vr.role_in_force`. Instructions record `merchant_role_id` and `fund_holder_role_id`. | `registry` ×7 | PASS |
| Journals, entries, balance projections | `vr.journal`, `vr.entry`, `vr.account_balance` (0002); a deferred balance check at COMMIT | `ledger › an unbalanced journal cannot commit`; integrity check after each test | PASS |
| Refund aggregate | `vr.collection.refund_allocated`, bounded by `CHECK (refund_allocated <= amount)`; `contradiction_flag` | `refunds` ×4 | PASS |
| Reservation generations | `reservation.generation` and `execution_instruction.generation` with `UNIQUE (order_id, generation)` | `concurrency › 10 concurrent dispatch commitments … post J06 once` | PARTIAL: one generation only |
| Immutable instructions | Guarded `vr.execution_instruction`; the payload digest is persisted. A payout under review is dispatched only with a checker's approval of that digest (0016). | `payout › reserve -> dispatch -> send …`; `review › the checker approves the exact instruction digest …` | PASS |
| Authority and epochs | `vr.authority_epoch` (0001). Commands take it FOR SHARE; `prov_advance_epoch` (0006) advances it. A restore allocates a recovery epoch (`vr.recovery`, `prov_begin_recovery`, 0008). A resume or unfreeze approval takes it FOR SHARE before the tenant or the book, so a recovery declared at the same time cannot miss it (0013). | `payout › the authority epoch fences instructions …`; `recovery › receipts rebuild surviving orders …`; `resume › a resume or an unfreeze and a recovery declared at the same time cannot miss each other`; unsafe variants U40 and U41 | PASS |
| Recognition, inbox, outbox | Recognition keys and `vr.outbox` (0002); `vr.observation` inbox and `vr.external_movement` (0003). Since 0019 the outbox takes only catalogued events, and each event creates, in its own transaction, a delivery for each active channel subscribed to it (`vr.notification_delivery`), with its attempts in `vr.notification_attempt`. | `concurrency › callback and status poller …`; `concurrency › a redelivered message id …`; `durability › outbox rows commit or roll back …`; `notifications › an event reaches each channel subscribed to its type …` | PASS |
| Approvals | `vr.approval_proposal`, `vr.approval_consumption` (0005), one envelope for invoice reversals, prefund corrections (0010), settlement destinations (0011), and resuming a tenant or unfreezing a perimeter (0013, recorded in `vr.control_change`) | `corporate` ×3; `corrections` ×6; `destinations` ×6; `resume` ×5 | PASS |
| Obligations and evidence ids | `vr.obligation` (creditor and debtor parties), `vr.bank_receipt`, discharges (0004). Each obligation records its approved settlement destination version and digest (0011). | `settlement` ×4; `destinations` ×6; `cooling` ×3 | PASS |
| Composite foreign keys | 31 `(tenant_id, …)` references in 0001–0005, 3 in 0008, 4 in 0010, 4 in 0011, 2 in 0013 and 3 in 0019 | `roles › forced row-level security …` | PASS |
| Protected functions | 58 `vr_api` commands, SECURITY DEFINER with `search_path = pg_catalog, pg_temp`. The 0007 catalog checks fail that migration otherwise, and the test repeats them over the whole catalog after the last migration, so the commands of 0008–0019 are covered too. Each command is executable by exactly one purpose group, and the client's command list equals the database's. | `migrations › catalog security invariants hold` | PASS |
| No direct runtime financial DML | Runtime groups get SELECT only; checked in 0007 | `roles › runtime logins cannot write any table directly` | PASS |

### APIs

| Requirement | Implementation | Status |
|---|---|---|
| accept / reserve | `accept_payout`, `accept_refund` (J05). `accept_payout` decides whether the payout needs a checker (0016), also past the book's velocity caps (0017). | PASS |
| commit-dispatch | `commit_dispatch` (J06), `authorize_send`, `record_dispatch_outcome` (no financial effect). A payout under review needs a checker's approval first (0016). | PASS |
| Payout review | `approve_payout` (api, a login bound to a person, not the maker) approves a payout's exact instruction digest (0016); `prov_create_servicing_book` sets the book's thresholds. | PASS (`review` ×4) |
| Payout limit and headroom | `payout_headroom` (api) returns the book's review thresholds and velocity caps, what counts within the window and what is left (0017); `prov_create_servicing_book` sets the caps. | PASS (`velocity` ×5) |
| Payout limit changes | `propose_payout_limits` (operations) and `approve_payout_limits` (finance, a different person) raise a book's review thresholds and velocity caps; `lower_payout_limits` (operations, one person) lowers them at once (0018). | PASS (`limits` ×5) |
| Notification channels and delivery | `prov_create_notification_channel` (provisioning) creates a tenant's channel; `disable_notification_channel` (operations, one person) disables it at once; `claim_notifications` and `report_notification` (reconciliation) lease, attempt and record each delivery (0019). `modules/notifications` signs each body and verifies a signature. | PASS (`notifications` ×7, `signature` ×4) |
| observe | `record_observation` | PASS |
| recognize | `recognize_prefund`, `recognize_collection`, `recognize_collection_fee`, `recognize_execution` (J07), `recognize_fee` (J08/J09) | PASS |
| release-after-proof | `recognize_no_execution` (J10) and `release_collection`. Before dispatch, `cancel_order` (R05) and `expire_hold` apply. | PASS |
| discharge | `register_bank_receipt`, `allocate_receipt` (J14). `commit_settlement` (J13) opens the obligation, to the approved settlement destination version in force (0011). | PASS |
| Settlement destinations | `propose_settlement_destination` and `approve_settlement_destination` (finance, two people), `revoke_settlement_destination` (operations, one person) (0011). A replacement takes effect after its book's cooling period (0015); `prov_create_servicing_book` sets the period. | PASS (`destinations` ×6, `cooling` ×3) |
| Pause, resume, freeze and unfreeze | `pause_tenant` (operations, one person; a pause while paused moves the control version). `propose_resume` and `propose_unfreeze` (operations), `approve_resume` and `approve_unfreeze` (finance, a different person), over the control version and exposure as proposed (0013). `prov_resume_tenant` is dropped. | PASS (`resume` ×5, `recovery`, `payout`) |
| correct | `propose_invoice_reversal`, `approve_invoice_reversal` (J16) for unpaid fee invoices in the corporate book; `propose_prefund_correction`, `approve_prefund_correction` (corrected J01 + R01) for a prefund the processor's statement contradicts (0010) | PARTIAL: two correction types; no paid-invoice credit notes, loss allocations or external payment reversals |
| Party roles | `prov_grant_party_role`, `prov_revoke_party_role` (provisioning only) | PASS (`registry` ×7) |
| Authenticated scope | `vr.require_caller` maps `session_user` → `vr.login_binding` (tenant, purpose, person). There is no GUC or header input. | PASS (`roles` ×7) |
| Immutable digest | The instruction payload digest is persisted and returned by `authorize_send`. The checker's approval recomputes the stored proposal's digest: `vr.reversal_digest`, `vr.correction_digest` (0010), `vr.destination_approval_digest` (0011) and `vr.control_approval_digest` (0013). A payout checker names the instruction's digest, which is recomputed (0016). | PASS |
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
| Outbox rollback | `durability › outbox rows commit or roll back together with the fact they report`; `notifications › an event reaches each channel subscribed to its type, in the transaction of its fact; a rolled-back or refused command leaves neither an event nor a delivery` |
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
| No provider secrets | None in the repo; `.env*` is ignored; database passwords are generated per run. A scan of every tracked and new file finds no secret-shaped string and no home-directory path. | `redact › the repository holds no secret-shaped string and no home-directory path` | PASS for the scan; no adapter by INSPECTION |
| A merchant sees its own position, not the whole book (ADR11) | Restrictive RLS `account_visibility` on `vr.account`, `vr.account_balance` and `vr.entry` for `api` logins: only TENANT-visible accounts attributed to the tenant's merchant (0009) | `registry › a merchant API login sees only accounts …`; unsafe variant U21 | PASS |
| Identity mapping is private; service principals are distinct from human sessions | Merchant-facing (`api`), gateway, evidence and reconciliation logins read no login and no person (0012, 0020). On each table they read that records one, they hold SELECT on every other column instead of the whole table: eleven tables, and for the service groups also the delivery attempts, which the merchant-facing group does not read at all (0019). An identity column is a column of type `name` or a reference to `vr.person`; checks in 0012 and 0020 and the catalog test keep every such column from these four groups. Operations and finance keep whole rows. | `identities › merchant and service logins read their rows without the logins and persons recorded in them …`; `identities › after approvals, a correction, a payout, a settlement, a resume and notifications, nothing a merchant or service login can read names a login or a person`; `migrations › catalog security invariants hold`; unsafe variants U29, U30, U68, U80 and U81–U83 | PASS for merchant and service logins. PostgreSQL's catalogs still list role names to every login (EVIDENCE.md › Staff identities, Service identities). |
| Distinct maker/checker persons, not two logins of one person | `approve_invoice_reversal`, `approve_prefund_correction`, `approve_settlement_destination`, `approve_resume`, `approve_unfreeze`, `approve_payout` and `approve_payout_limits` compare `person_id` (VR428); for payouts and changes of payout limits a table constraint backs it (0016, 0018) | `corporate › a reversal needs a second person, the exact digest, and consumes the approval once`; `corrections › a contradicted prefund is corrected by two people …`; `destinations › a new settlement destination is allowlisted by a finance maker and a different person …`; `resume › a paused tenant resumes only when operations proposes and a different person in finance approves …`; `resume › a frozen perimeter is unfrozen by two people …`; `review › session theft + new beneficiary …`; `limits › a raise needs two people …`; unsafe variants U09, U22, U25, U31, U35, U49 and U63 | PASS |
| Resume and unfreeze: an approval does not survive a change of its target (approval envelope: "Changing any sensitive target invalidates approval") | The proposal records the tenant's control version and the exposure that the lift lets execution meet again, including the authority epoch. The approval recomputes the digest and applies only while both are unchanged and no recovery is open. A deficit or a recovery gap cannot be lifted (VR423). (0013) | `resume › an approval covers the tenant as proposed …`; `resume › a frozen perimeter is unfrozen by two people over its exposure …`; `resume › while a recovery is open nothing resumes …`; unsafe variants U15, U32–U34 and U36–U39 | PASS. A superuser writing the book row can still unfreeze it (EVIDENCE.md › Resume and unfreeze). |
| New settlement destination: mandatory independent approval; an approval does not survive a change of its target (RT-D02) | Destination versions and proposals are append-only. The approval recomputes the stored proposal's digest and applies only while the version it replaces is still the latest (0011). | `destinations › an approval covers the exact destination …`; `destinations › a change of destination needs its own approval …`; unsafe variants U26 and U28 | PASS |
| Settlement only to the allowlisted destination in force (threat model: settlement instruction tampering) | `commit_settlement` names a destination version, which must be the book's latest and APPROVED, under the book lock that every allowlist change takes. A foreign key ties the obligation to an approved version of its book with the same digest (0011). | `destinations › a change of destination …`; `destinations › one operations person revokes …`; `destinations › a revocation waits for a settlement in flight …`; unsafe variant U27 | PASS. Bank ownership itself is not verified by the kernel. |
| A changed destination waits a cooling period and is announced (threat model: merchant account takeover, "allowlist/cooling policy and limits; change alerts"; "session theft + changed destination test") | A version that replaces another takes effect at its approval plus its book's cooling period, which provisioning fixes when it creates the book (24 hours by default) and the book's guard keeps immutable. `commit_settlement` refuses while the latest version cools (VR423). A NOT VALID table constraint refuses an approved replacement without a cooling. The approval's outbox event carries the replaced version, the period and when the version takes effect, and merchant logins read the period (0015). | `cooling › session theft + changed destination …`; `cooling › a replacement waits the book's cooling period from its approval …`; `cooling › the cooling period is the book's …`; unsafe variants U45–U47 | PASS for settlement destinations. The alert is queued for the channels that subscribe (0019), but P0 has no transport that sends it; the merchant cannot object, and no limits apply to the first settlements. Payout beneficiaries are covered by the payout review (0016). |
| A high-value payout, or one to a new beneficiary, needs a checker tied to its digest (payout workflow: "high-value/new beneficiary per policy requires checker and challenge tied to digest"; threat model: merchant account takeover, payout API key compromise; roles: "Service principals are distinct from human sessions") | The book sets two thresholds when it is created (every payout by default), changed only under 0018. `accept_payout` records a review when a payout reaches the high-value threshold, or the new-beneficiary threshold for a beneficiary no checker has approved; payouts that needed no checker never make a beneficiary known. `approve_payout` takes a person's login, never a service login, and a person other than the maker; it approves the exact instruction digest while the payout is prepared, its hold runs and the tenant may act. `commit_dispatch` refuses a payout under review without that approval (VR412). Table constraints back the person rules (0016). | `review › session theft + new beneficiary …`; `review › the checker approves the exact instruction digest …`; `review › a beneficiary stays new until a checker approves a payout to it …`; `review › the review policy is the book's …`; unsafe variants U48–U56 | PASS in the kernel. The challenge itself is the identity provider's, and the alerts are queued for subscribed channels (0019) but not sent: P0 has no transport. |
| A stolen payout key pays only within the book's velocity caps, and cannot cross tenant or raise a cap (threat model, payout API key compromise: "velocity caps and merchant customer validation"; "stolen narrow key cannot cross tenant or raise limit"; approval envelope: "Ordinary small payouts can use policy-approved merchant API authority within caps after onboarding"; capacity: "Reserve transaction locks account limits and funding rows") | The book sets an amount cap, a count cap and a window when it is created (0 and 0 by default: every payout reviewed). `accept_payout` reads under the book lock what payouts that needed no checker took within the window, cancelled and expired ones excepted, and a payout that would pass a cap needs a checker (`over_velocity`). The caps change only as a recorded change that no merchant login can make (0018); the api login reaches only its tenant's books, beneficiaries and orders. `payout_headroom` shows the limit and the headroom (0017). | `velocity › payout API key compromise …`; `velocity › what counts …`; `velocity › the window …`; `velocity › payouts accepted at the same time …`; `velocity › the caps are the book's …`; unsafe variants U57–U61 | PASS in the kernel. Caps per method, beneficiary or merchant customer, merchant customer validation and separate API key scopes are not built. |
| A risk-limit increase needs an independent approval, which does not survive a change of its target (approval envelope: "Mandatory independent approval" for a "risk-limit increase"; "Changing any sensitive target invalidates approval"; roles: "Authorization rechecks current restrictions at consumption, not only when a proposal was created"; threat model: "stolen narrow key cannot cross tenant or raise limit") | A change of a book's payout limits names all five; it raises a limit if it raises a threshold or a cap or shortens the window. Operations proposes the exact limits with the book's limits version; a different person in finance approves the exact digest before expiry, once, while the version is unchanged and, for a raise, the tenant is active and the perimeter open. One operations person lowers at once and cannot raise. The record of changes refuses a raise without a proposal and a change applied by its maker, and the book refuses any change of its limits that is not its next recorded change (0018). | `limits › a raise needs two people …`; `limits › what raises a limit …`; `limits › a change invalidates every proposal made before it …`; `limits › the book's limits change only as its next recorded change …`; `limits › a change and the payouts of the book wait for each other …`; unsafe variants U62–U68 | PASS in the kernel. P0 has no risk-officer purpose (operations proposes, finance approves), a raise does not end by itself, and the alerts are queued for subscribed channels (0019) but not sent: P0 has no transport. |
| Webhook destinations are public, and a compromised one is disabled at once (threat model: "Webhook destination SSRF / report injection": "Private/link-local address rejection including redirects/DNS rebinding; separate egress"; containment: "Disable destination, rotate impacted key"; merchant admin: "URL changes checked against SSRF") | A channel's endpoint is checked when provisioning creates it: https, no credentials or fragment, a port of 1–65535, and a public address or public host name; private, loopback, link-local, shared, documentation, benchmarking, multicast and reserved ranges, IPv6 forms that embed IPv4, non-decimal IPv4 spellings and internal names are refused, by the command and by a table constraint. Nothing changes a channel but its disabling, which one operations person does at once, also while the tenant is paused; a disabled channel gets no new delivery and no claim. The merchant's API login can neither create nor disable a channel. A rotation is a new channel; two key IDs may sign during it (0019). | `notifications › a channel's endpoint is a public https address …`; `notifications › a stolen payout key can neither add, disable …`; unsafe variants U70, U71, U77 and U78 | PASS for the endpoint as written. Connect-time resolution, redirects and a separate egress belong to the transport, which P0 does not have; there is no rotation command and no merchant admin. |
| Signed, at-least-once delivery, recorded once (event contracts: "Sign raw body with scoped HMAC key and key ID, include delivery timestamp, support rotation, reject stale/replayed signatures, and treat delivery as at least once."; "Event publication is in the same SQL transaction as its source fact. Consumer completion is uniquely recorded with its effects."; data model: "Use database time for lease/deadline checks.") | `vr.emit` records each event's deliveries in its transaction. The reconciliation worker claims due deliveries under a lease of database time, skipping held ones; each claim is an attempt with a fresh token and the exact body. The worker signs the delivery time and the body with HMAC-SHA256 under each key ID it holds. A success completes the delivery; only the lease holder's failure reschedules it, after a doubling backoff, and the channel's last attempt ends it; each attempt's outcome is set once (0019). | `notifications` ×7; `signature` ×4 (unit); unsafe variants U69 and U72–U76 | PASS in the kernel and the worker. The receiver's drop of a seen event ID, a resource version and an occurred time per event, and replay of older events are not built. |
| Redacted logs and evidence | `modules/redaction/redact.ts` turns known secrets, secret-shaped strings, personal data and local paths into markers. `verify` redacts the console log, both JUnit reports, the server log and `unsafe-variants.json` before showing or keeping them. A per-run canary planted in four of them must come out redacted, and the run fails if any evidence file holds anything redaction would still change. Roles get SCRAM verifiers, so passwords never reach the server; the server logs no statement parameters, in UTC. The kernel itself stores digests of destinations and payloads, not raw values (0003). | `redact` ×8 and `scram` ×2 (unit); `redaction` ×3; the leak scan of each `verify` run | **PASS** within the limits in EVIDENCE.md › Redaction |

### Acceptance

| Criterion | Status |
|---|---|
| All real DB, concurrency and role tests pass | **PASS**: 63/63 in five consecutive runs after the first fixes; 65/65 with the restore exercise; 68/68 with redaction; 75/75 with the registry; 81/81 with the corrections; 87/87 with the settlement destinations; 89/89 with the staff identities; 94/94 with resume and unfreeze; 97/97 with count cash once; 100/100 with destination cooling; 104/104 with payout review; 109/109 with payout velocity caps; 114/114 with payout limit changes; 122/122 with notification delivery and with the service identities |
| Journal and ownership fixtures independently reviewed | **GAP** |
| No unresolved critical kernel defect | None known. The first run found six kernel defects and one test defect. The second increment found a kernel gap with a safety consequence (restored holds could be released) and three test or tooling defects. All are fixed and covered by passing tests (EVIDENCE.md › Defects found and fixed). The registry, corrections, settlement-destination, staff-identity, resume, count-cash-once, destination-cooling, payout-review, payout-velocity, payout-limit, notification-delivery and service-identity increments found no kernel defect. The staff-identity increment found two defects in its own new tests (D16, D17), the count-cash-once increment one in its new pool model (D18), and the service-identity increment one in the notification tests (D19). Unknown defects may remain: the tests share the kernel's author, and nothing has been independently reviewed. |
| Retained failing unsafe-model counterexample | **PASS** for this kernel: [UNSAFE-VARIANTS.md](UNSAFE-VARIANTS.md). 83 deliberately unsafe variants run in disposable copies; 76 are killed with retained counterexamples, 7 are held by a named second control, each as expected. Every probe passed on an unmodified copy first. `verify` runs them. The foundation's own TLA+/TLC unsafe models were not available: U03, U04 and U11 reproduce their unsafe release and overspend behaviour on the SQL kernel, and the abstract model catches U04 and U11. |
| Negative permission tests deny correctly | **PASS** (`roles` ×7, `corporate`, `migrations`, `identities` ×2, `resume`, `notifications`) |

### Definition of Done

| Item | Status |
|---|---|
| Versioned contracts and migrations | PASS. `contracts/` is version `p0-2026-12-06.2`. Migrations 0001–0020 are forward-only with pinned checksums. |
| Reproducible test environment | PASS. `npm run verify` builds everything from scratch and removes it, with either engine. With local binaries, EVIDENCE.md records the npm package integrity, and `summary.json` records the SHA-256 of the `postgres` binary that ran. With Docker, the image is pinned by digest. CI (`.github/workflows/verify.yml`) runs Docker on every push to `main` and every pull request, and its first run passed. `summary.json` names the commit and platform of each run. |
| Evidence report | PASS: [EVIDENCE.md](EVIDENCE.md) records the run, the defects and the checksums. The JUnit files in `.tmp/evidence/` are not committed. |
| Closed implementation findings | PASS: all findings are closed (D1–D7 from the first run, D8–D11 from the second increment, D12–D14 from the third, D15 from the fifth, D16–D17 from the eighth, D18 from the tenth, D19 from the sixteenth, in EVIDENCE.md) |
| Traceability | PARTIAL: this document, without INV or F numbers |
| Runtime incapable of live execution | INSPECTION: no adapter, no network client, no secret |

### Recovery

| Item | Status |
|---|---|
| Rebuild disposable local DB | PASS: `verify.ts` creates and always removes the server. Observed with both engines: with local binaries the server stops and its RAM disk is detached, and in CI the container is removed. |
| Retain failing traces | PASS: `.tmp/evidence/` keeps the JUnit reports, the console log and the server log of each run, redacted. CI keeps the same evidence of every run, failed ones included, as the `evidence` artifact for 30 days. A model failure prints its seed and steps, also for an assertion failure; `VR_MODEL_SEED` replays it. The unsafe variants' counterexamples are committed in [UNSAFE-VARIANTS.md](UNSAFE-VARIANTS.md). |
| No production history-delete rollback | PASS: migrations are forward-only, and drift stops the run (`migrations › an edited or missing applied migration stops the run before any change`) |
| Restore from a backup (beyond the table; runbook RB05) | PASS, bounded: `recovery` ×2 restore a copy of a database that dispatched after the snapshot. Nothing restored is released or sent before the receipt inventory completes. See "Missing-order recovery" below for what is not covered. |

## ADR11–ADR16 ("Durable financial contracts and controlled evolution")

| Section | Implementation | Tests | Status |
|---|---|---|---|
| §1 Security tenant | `vr.tenant` (MERCHANT/PLATFORM), `vr.login_binding` | `roles` | PASS |
| §1 Merchant party | `vr.party` with kind MERCHANT; `tenant.merchant_party_id`; the MERCHANT role per asset in `vr.party_role` (0009), which the servicing book and execution need | `registry` ×7 | PASS |
| §1 Recording legal entity | `vr.legal_entity`; `book.recording_entity_id` | — | IMPLEMENTED |
| §1 Fund holder | `funding_perimeter.fund_holder_party_id`, which must be a PROCESSOR holding the FUND_HOLDER role for the asset (0009). Execution needs that role in force. | `registry` ×7 | PASS |
| §1 Creditor/debtor | `obligation.creditor_party_id`, `obligation.debtor_party_id` | `settlement` | PASS |
| §1 Funding pool / external perimeter | `vr.funding_perimeter`: one external account at a named processor, recorded as the merchant's direct enforceable claim with its evidence; one servicing book per perimeter and one perimeter per external account (0014) | `backing` ×3 | PASS for the entry profile. A pool shared by several merchants is a future profile the foundation keeps disabled. |
| §1 Target account identity | `account_id` UUID with separate `account_role`, `chart_code`, `subject_party_id` and `visibility`; recording entity and asset on the book | `contracts › chart of accounts …`; `registry › a merchant API login sees only accounts …` | PASS: recording entity and asset come from the book; `visibility` and `subject_party_id` are enforced for merchant API logins (0009) |
| §2 Count cash once; entitlement and shared backing checked together | A perimeter says what its account reference identifies, and one external account is one perimeter, however its reference is written; a perimeter has one book (0014). A reservation (J05) checks the merchant's entitlement (M200) and the accessible backing (P100) in one journal, and a disputed debit lowers the backing without erasing the claim. The pooled rule is an abstract model, `tests/unit/pool-model.test.ts`, with the foundation's example and a copied-backing counterexample. | `backing` ×3; `pool-model` ×2 (unit); unsafe variants U42–U44 | PASS for the entry profile. Shared-pool SQL stays disabled, as the foundation requires (system architecture §3); the pooled rule is only modelled. |
| §3 Order, attempt and movement identities | `payment_order` (`merchant_ref` unique per tenant); `execution_instruction` (generation 1, `provider_execution_id`, payload digest); `external_movement` recognised once | `payout › idempotency …`; `concurrency › callback and status poller …` | PARTIAL: one attempt per order |
| §4 Refund eligibility and budget | `accept_refund` requires a released original collection and derives the recipient from the payer evidence. The aggregate is bounded by a CHECK. A contradiction flags the original. | `refunds` ×4 | PASS |
| §4 One bank receipt, one total allocation budget | `vr.bank_receipt` with `CHECK (allocated_total <= amount)`; `allocate_receipt` | `settlement › one bank receipt …`; `settlement › allocations replay …` | PASS |
| §4 Privileged corrections | One approval envelope: a different person approves the exact digest before expiry, once. Invoice reversal (0005). Prefund correction (0010): a linked reversal plus a corrected journal at the original event time, its amount from the verified statement line. | `corporate` ×3; `corrections` ×6 | PARTIAL: unpaid fee invoices and prefund amounts only; no paid-invoice credit notes, loss allocations or external payment reversals |
| §4 Revocation and merchant-visible exceptions | `pause_tenant`. `accept_*`, `commit_dispatch` and `authorize_send` check execution state under the tenant lock; evidence is still recorded while paused. A revoked MERCHANT or FUND_HOLDER role (0009) stops the same commands and `commit_settlement`, after the commands in flight. A revoked settlement destination (0011) stops `commit_settlement` after the settlements in flight. Exceptions set `has_financial_exception`, post X01 and freeze. A paused tenant resumes, and a frozen perimeter opens, only on two people's approval over the exposure as proposed; a deficit or a recovery gap keeps a perimeter frozen (0013). | `payout › pause blocks …`; `registry › execution needs …`; `registry › a role change waits …`; `exceptions` ×6; `resume` ×5 | PARTIAL: no API view surfaces the exception |
| §5 Move to direct execution | — | — | Out of P0 scope |
| §6 Native acceptance, incl. COMMIT-loss injection | `tests/postgres/` with `CommitLossProxy` | `durability` ×6 and the rest | PASS |

The foundation lists gaps that remained open after its own reference increment (line 1002):

| Open gap | Status |
|---|---|
| Native multi-session locking, authentication and pool tests | PASS |
| Process and COMMIT-loss faults | PASS |
| Refund/approval/correction flows beyond the bounded proofs | PARTIAL: refunds (`refunds` ×4) and one approval envelope. Corrections cover unpaid fee invoices (0005) and prefund amounts the processor's statement contradicts (0010, `corrections` ×6, U22–U24). A new settlement destination needs two people, and settlement goes only to the version in force (0011, `destinations` ×6, U25–U28). Resuming a tenant and unfreezing a perimeter need two people over the exposure as proposed (0013, `resume` ×5, U31–U41). Not covered: paid-invoice credit notes, loss allocations, external payment reversals, corrections of other servicing recognitions, a correction larger than the available entitlement, for destinations the merchant's confirmation of a change, sent change alerts and limits on the first settlements (a replacement waits a cooling period since 0015, `cooling` ×3, U45–U47), and lifting a deficit or a recovery gap. A high-value payout, or one to a new beneficiary, needs a checker since 0016 (`review` ×4, U48–U56), and so does a payout past the book's velocity caps since 0017 (`velocity` ×5, U57–U61); raising a threshold or a cap (a "risk-limit increase") needs an independent approval since 0018 (`limits` ×5, U62–U68). |
| Target party/account registry | **PASS**, bounded: `registry` ×7, migration 0009, unsafe variants U19–U21. MERCHANT and FUND_HOLDER roles are explicit versions per party and asset with contract, jurisdiction and validity. Provisioning and execution need them in force, a role change is fenced against the commands in flight, and instructions record the role versions. Merchant API logins see only their own accounts. Not covered: other roles; headquarters, operating entity and player-payment country as separate attributes; approval of role changes; visibility for other logins; shared pools. |
| Missing-order recovery | **PASS**, bounded as the foundation scopes it: `recovery` ×2, migration 0008, unsafe variants U13–U18. An order that survives a snapshot is reconstructed from its dispatch receipt under its original ids and recognition keys. The paused recovery epoch blocks new sends. A missing order fails closed: frozen perimeter, incident, exception, and two people cannot unfreeze that perimeter (0013). No tenant resumes before the receipt inventory is complete, even on an approval. Not covered: approved reconstruction, lost receipt history, key loss, missing configuration, infrastructure restore. |
| Independent review | **GAP** |
