# Project Status

## Handoff — 2026-12-29

Work is being handed to another agent. Tickets are in Plane (`NOX`); each open ticket
below has a handoff comment from this date, except NOX-13 (unchanged) and the new ones.

- **Released:** `noxctl@0.16.0` (2026-11-28). `main` is at `e2ba856`, ahead of npm.
- **Merged but unreleased:** #267 (pilot payment identity, `stages` config), #270
  (`noxctl payroll`), #272 (50 more API operations, NOX-236; coverage 315 of 451, 136
  excluded, 0 missing), and dependency PRs #265, #268, #269. Release ticket: NOX-245.
- **CI:** `npm audit --omit=dev` failed on `hono` < 4.13.26. The PR that adds this section
  (#275) also raises the `hono` override to 4.13.26 (NOX-244).
- No open GitHub issues.

### In progress, waiting on the owner

- **NOX-234 (payroll):** code merged. Not done: the December dry-run comparison and
  noxctl's own AGI file in Skatteverket's test service. The owner must first decide
  whether `noxctl payroll` is still needed, since Accounted's own payroll passed that
  check on 2026-12-27.
- **NOX-211 / NOX-212 (pilot payments and credits):** code merged; the live pilot has
  only `stages.issue` on, and no payment or credit has gone through it. The owner must
  decide whether to run them or end shadow mirroring. Do not change `revision` in the
  pilot config: it ends the pilot.
- **NOX-245 (release):** timing is the owner's call, and only the owner can run
  `npm publish`.

### Ready to pick up

- **#274 and #273 (Dependabot):** rebase and rerun CI once #275 is merged, then merge with
  the owner's ok. Close NOX-244 after that.
- **NOX-242:** schema-audit drift on `customer-reference-update`. Likely cause: `c24cc4f`
  in #272 changed the schema without refreshing the baseline. Needs a fresh spec.
- **NOX-246:** an unpushed `noxctl general-ledger export` command is reported in a local
  worktree on the maintainer's Mac. Push it before any cleanup. Not verified here.
- **NOX-239:** field gap in the MCP write schemas (765 field issues on 2026-12-28). Not started.
- **NOX-247:** live checks that need more scopes or settings in Fortnox.

### Blocked or closed

- NOX-13 and NOX-175 wait on Fortnox.
- Cancelled by the owner on 2026-12-27: NOX-176, NOX-237 (URL connections stay excluded
  for security), NOX-238, NOX-240, NOX-241.

The sections below are earlier handoffs, kept for history.

## Status — 2026-12-11

- **Released:** `noxctl@0.16.0` (release PR #264, `80f21d0`, 2026-11-28). npm publish verified and GitHub release created.
- **Fixed in #263** (`da82ee8`): TermsOfPayment on invoice create/update (#253) and Fortnox Finans invoices reported as sent (#261). Both GitHub issues closed with a comment to the reporters; NOX-232 and NOX-233 closed.
- **Merged after 0.16.0 (unreleased):**
  - #267 (`f44dd44`, 2026-11-29, NOX-211/NOX-212): the pilot payment adapter now uses Accounted's real mark-paid response (payment identity = `journal_entry_id`, no `payment_id`); credits keyed by the credit note; an optional pilot config `stages` {issue, payments, credits} is the only switch (payments/credits need issue).
  - #270 (`1999de1`, 2026-12-11, NOX-234): `noxctl payroll` (run, agi, book-agi-payment, tax-table-import) plus 3 local-only MCP tools. Owner settings confirmed: tax table 34, salary account 7220, voucher series L (same as the previous payroll tool). Before the first real use: test the AGI file in Skatteverket's test service and run December in parallel with the previous tool.
  - Dependabot #265, #269 (dev dependencies, patch/minor); #268 (cross-spawn pin).
- **Pilot (NOX-211/NOX-212):** on 2026-12-11 the owner turned on `stages.issue` only in the live pilot config; payments and credits stay off. No preview or drain has run. The pilot's launcher needs a fresh permanent build from main, and the config `revision` still names the 2026-11-07 artifact.
- **Backlog (Plane NOX):** NOX-211 (high), NOX-212, NOX-234 (open until the December parallel run), NOX-175 and NOX-13 (waiting on Fortnox), NOX-176 (parked). No active Plane cycle.
- No open external GitHub issues.

The sections below are earlier handoffs, kept for history.

## Night sprint — 2026-11-13/14 (Plane cycle "Nattsprint 13–14 nov: MCP-ergonomi och API-drift")

Endpoint chosen by the owner: one branch and PR per ticket, independent cross-model
review and green CI, then a guarded squash-merge. No tag, npm publish or release was
done. Every PR was verified on its exact head before merge.

### Merged to main

| Ticket | PR | Main commit | What |
|---|---|---|---|
| NOX-223 | #230 | `5811b85` | `overrides` pin `hono` 4.13.16 and `@hono/node-server` 2.1.6; `npm audit` was failing and turned every PR red. Revert the squash commit to roll back. |
| NOX-199 (annotations, read-only) | #232 | `606d3da` | MCP annotations on every tool from one classification module; `noxctl serve --read-only` / `NOXCTL_READ_ONLY` (fail-closed). Embedded API unchanged on purpose. |
| NOX-203, NOX-204 | #233 | `e273b47` | Refreshed opaque drift baselines; supplier-invoice comment log (list/add/delete) and recurring labels list as ops, tools and CLI. NOX-204: only a read-only `CommentLog` array was added to the supplier-invoice schema, so the write tools are unchanged. |
| NOX-199 (bulk read, attachment view) | #234 | `0418a4e` | `fortnox_get_vouchers` / `vouchers get-many` (list of 1-50 or a period, cap 100/200) and `fortnox_get_voucher_attachment_overview` / `vouchers attachment-overview`. Both read-only. |
| NOX-205 | #229 | `6782501` | `noxctl init` explains `invalid_scope`: each requested permission with its Fortnox portal label, plus what to check (Client ID matches the edited integration, permissions enabled and saved, redirect URI). The earlier-session duplicate #228 was merged to main (`5783064`) while #229's CI ran; the owner then chose to replace it, so #229's `src/auth.ts` and `tests/auth-invalid-scope.test.ts` supersede it (byte-identical to the reviewed head). Real Fortnox `invalid_scope` redirect not exercised. |
| Release prep (NOX-199, 203, 204, 205, 223) | #236 | `4766ba9` | Release 0.14.0 prepared: changelog promoted, version synced in `package.json`, `package-lock.json`, `server.json`, `src/version.ts`; the shadow lane ships as experimental (owner decision 2026-11-14). Merged only; nothing tagged or published. Revert the squash commit to roll back. |

### Waiting on the owner

- **NOX-212** (credit invoices in shadow mirroring) was skipped by request: it waits on
  the owner's choice between a draft credit path in the accounted fork and a mapping to
  Accounted `/credit`.
- **Release.** Release PR #236 merged 2026-11-14 as `4766ba9` (guarded squash on head `28fd15a`, parent `6782501`); `main` now reads 0.14.0 and the shadow lane ships in it as experimental (`dist/shadow/**`; the pilot host stays excluded). Tag `v0.14.0` (annotated, object `cf7ebb4`, on `4766ba9`) was pushed on the owner's go-ahead; no workflow reacts to tags. **`noxctl@0.14.0` is published** on npm (2026-11-14 22:05:48Z, `latest` = 0.14.0, maintainer account `magnusgille`; not by this session's own `npm publish`, which failed with 404 at 21:59 while the npm login was missing and later with "cannot publish over" once the version existed). Verified: registry shasum `24c75a2a9830d81304f3a4e479df714fe590a857`, 485 files, byte-identical to a local `npm pack` of `4766ba9` (`diff -r` of both tarballs); a clean install in an isolated scratch directory runs (`noxctl --version` = 0.14.0, `noxctl/embedded` imports, `dist/shadow` 88 entries, no `dist/pilot`). **Not done and not authorized:** `gh release create v0.14.0` (needs the owner's go-ahead) and closing the stale #215. #215 (`release/0.13.1`) is stale and superseded; it was not touched and can be closed once the owner agrees.
- Follow-up tickets: NOX-219 (invoices-v2), NOX-220 (offers-v2), NOX-221 (orders-v2),
  NOX-222 (articles-v2). Their map entries stay `missing` tracked gaps.

### Review and delegation evidence

- Independent reviewer for every PR: Codex, requested `gpt-6.1-sol`, xhigh, read-only,
  ephemeral, frozen export. The tool does not report the runtime model, so it is
  recorded as unknown. Findings were treated as hypotheses; grounded ones were fixed with
  regression tests (NOX-205: weak test assertions; NOX-199 annotations: three rounds, local
  file writers, update/patch/replace/send_invoice and `overwrite` tools marked destructive;
  NOX-203: delete tests lacked an empty 204 body). NOX-223 and NOX-199b: no findings.
- Implementer leaves (requested model / result): haiku for NOX-199 annotations
  (partial: conductor corrected the classification), NOX-203/204 baselines (pass) and
  comment log + recurring labels (pass, after the conductor fixed a type and merge
  conflicts); sonnet for NOX-199 bulk read + attachment view (pass). Runtime model
  identity of the leaves was not observed.
- Not verified against live Fortnox (no credentials used): NOX-199b field names and the
  `Year` = financial-year-id assumption; NOX-203 response envelopes were checked against the
  local spec cache only.

---

## Backlog sprint — 2026-09-26 (hard stop 18:03 CEST)

Worktree: `/tmp/noxctl-sprint-20260926`; branch `feat/backlog-sprint-20260926`.
Base: `eadece5ae882d040daf6ea9694f49c9851d5e84d` (released 0.11.0).
The original checkout remains on `chore/appliance-handoff-20260905` and was not edited.

### Implemented

- Issue #175 partial: `invoices preflight <documentNumber>` and
  `fortnox_preflight_invoice` read only the invoice and its customer, report draft
  flags, nested EDI/GLN/reference fields, observed delivery defaults, and explicit
  unsupported/unknown recipient, Peppol, sender and effective-route checks.
  `ready` is always false; successful inspection is not permission to send.
  See `docs/einvoice-readiness.md`. #175 remains open pending supported upstream
  recipient/address/route interfaces and controlled acceptance evidence.
- Roadmap MCP capability resource: `noxctl://capabilities` advertises registered
  tools, version and mutation controls. Inventory reflects embedded vs local
  registration; reading the resource uses no credentials or network.
- Issue #176 partial: `docs/provider-evaluation-20260926.md` records official-source
  findings, provider brief/questions, product-value hypothesis and pilot checks.
  No provider account, contact, sandbox test or adapter was created. Both adapter
  decisions are deferred until terms/access and customer-demand gates pass.

### Verification and review

- Red/green: 9 preflight tests initially failed, then passed; a tenth test exposed
  the actual nested EDI mapping and passed after correction.
- 82 focused invoice/MCP/tenant tests passed. Capability-resource worker build and
  2 in-memory tests passed, including full inventory parity and zero auth/network.
- Exact lockfile dependencies installed with npm ci. Full preflight suite passed:
  1,226 tests in 102 files. Lint, formatting, build and offline API-coverage audit pass. Final resource/strict-input/preflight integration rerun: 10 tests passed. Production audit: zero vulnerabilities. Packed embedded runtime/type consumer passed.
- Independent native reviewer requested `gpt-6-sol`, high effort; runtime model
  and effort not exposed. Found one low-severity description error concerning
  local `fortnox_status`; wording corrected. No preflight/tenant defect found.
- Delegation: requested `gpt-5.6-luna`, high effort; runtime observations unknown.
  Capability leaf: pass (tests/build, inventory correction adopted). Provider
  brief: partial (L1 aligned local-CLI scope and product-demand test). Explorer:
  redo/no output due runtime failures. Failed retries are not useful adoption.
- Host intermittently rejected processes with EMFILE / Too many open files and
  model/approval requests with application network permission revoked. Owner
  explicitly requested retries and debugged in another session. App restart
  interrupted verification; results are reported only when observed complete.

### Resume

Finish remaining release/CI checks and review publication state below before merge.
No npm publish, deploy, Fortnox mutation or credential change was performed.
#13 remains parked upstream; dependency PRs #171/#179/#180 were not changed.
Worker worktrees `/tmp/noxctl-discovery-20260926` and
`/tmp/noxctl-provider-20260926` retain their source changes for traceability;
older missing/prunable registered worktrees were not removed.

---


## Issue #165 terminal backslash — 2026-09-06

- Branch `fix/165-sie-backslash`, based on main
  `82e1cde631f5bb9e40999155e5fd4c769f33be2d` (PR #166).
- The owner authorized synthetic test vouchers in the demo company only.
  A2 verifies terminal backslashes; A3 covers internal/terminal single/double
  backslashes, quotes, and a backslash immediately before a quote. Both have
  zero net effect on account 1930. No production accounting changes.
- Actual SIE exports confirm that Fortnox escapes backslashes as well as quotes.
  The parser now consumes either escape pair while retaining other literal
  backslashes. Synthetic-only exported voucher blocks are committed as fixtures.
- Three regression tests failed before the fix. `npm run verify` passes all
  1,176 tests in 96 files, build, lint, format, and version consistency.
  A fresh read of the demo export also passes with the corrected row text.
- M5 `qwen3-coder-next-80b` test-generation attempt timed out without output;
  no output adopted. `m5 --profile codex doctor` reports healthy endpoints but
  cannot inspect the host connector session. Tests were implemented locally.
- Independent reviewer Claude Opus 5 found the fix correct. Confirmed the only
  production caller is the Fortnox export path; documented the helper's scope.
  Added suggested closing-quote boundary tests and fixture encoding notes.

## Issue #165 — 2026-09-06

- Worktree `/private/tmp/noxctl-165`, branch `fix/165-general-ledger-followups`,
  based on merged PR #161 (`c1527727569aecf4306c7d2f71718942397c1500`).
- Implemented complete ledger debit/credit display, positive safe integer
  financial-year validation at CLI/MCP/operations boundaries (including lookup
  results), and SRU preservation when account records arrive out of order.
- Regression tests reproduced the defects before fixes. `npm run verify` passes:
  version consistency, lint, formatting, build, and 1,170 tests in 96 files.
  The built CLI also rejects `--year 4.5` locally with exit code 1.
- M5 `qwen3-coder-next-80b` provided a partially adopted SRU proposal; it reached
  its time cap before testing. The conductor reduced duplicate tests and
  verified the fix locally.
- Independent review: Claude Opus 5 found no correctness/regression defects.
  Accepted the fixed-width padding cost to keep the change local to the ledger;
  broader formatter changes and malformed-record behavior are out of scope.
  Zod 4 enforces safe integers, and built-CLI validation preserves JSON errors.
- Still open: confirm terminal-backslash encoding with a synthetic/non-sensitive
  **actual Fortnox export**. No such fixture was found in the repository; the
  owner has been asked for its path. Existing escaped-quote and literal-backslash
  regressions pass. Escape semantics remain unchanged. Do not close #165 yet.

## Earlier handoff (historical)

**Last session:** 2026-08-29
**Branch:** `fix/117-keychain-recovery`
**Published:** `v0.7.4` on GitHub and `noxctl@0.7.4` on npm (both verified 2026-08-28)

## Completed This Session

- Implemented #117's fail-closed credential recovery model. Auth, CLI doctor,
  `keychain status`, profile selection, init, and MCP status now share the
  explicit states `available`, `missing`, `locked`, and `inaccessible`.
- A registered profile whose credential lookup returns no item is treated as
  `inaccessible`, so sandbox/keychain ambiguity can no longer lead directly to
  OAuth replacement. Recovery output identifies the effective profile and
  source and explains that running MCP processes remain pinned to their startup
  profile.
- Hardened macOS dedicated-keychain inspection, Linux `secret-tool` exit-state
  handling, and Windows DPAPI file/access detection without falling back to a
  less protected credential store. Added the short sandbox/YubiKey recovery
  flow to README.
- Red/green coverage now exercises available, missing, locked, inaccessible,
  malformed, registered-but-unreadable, Linux, Windows, macOS dedicated-keychain,
  fail-closed init, doctor, keychain-status, and profile-source cases.
- PR #124 review found and fixed two recovery gaps before merge: a sandbox-hidden
  dedicated keychain could still fall back to the login keychain, and
  `keychain status` omitted the shared credential state on non-macOS platforms.
  The post-review gate passes with 867 tests across 76 files, zero production
  vulnerabilities, a passing packed embedded consumer, and a successful npm
  package dry run.

- Created hosted-product epic #118 and implementation tickets #119–#122 for the public reusable core; the private OAuth/session/token-vault/billing/operations host remains intentionally outside this repository.
- Added isolated per-tenant Fortnox clients, transport-bound operation factories across all resource families, tenant-bound MCP server construction, and the supported `noxctl/embedded` package entry point while preserving local CLI/stdio behavior.
- Added fail-closed embedded server construction, per-tenant rate-limit and diagnostic isolation tests, and non-retryable classification for invoice email/e-invoice delivery actions.
- Added a real packed-package consumer gate covering runtime imports, TypeScript declarations, forbidden embedded exports, missing-transport rejection, and the packaged CLI help path. `npm run check:release` passes with 847 tests across 76 files and zero production vulnerabilities.
- A fresh isolated Codex reviewer found the missing fail-closed embedded wrapper and invoice-delivery retry bug; both were fixed and regression-tested. Claude Code review was unavailable because its local CLI was not authenticated, so this review was independent-context but not cross-provider.
- Refreshed the README opening for first-time visitors: trust model, badges and a GitHub-native callout, accurate value summary, global-install and `npx` quick starts, and navigation into the long-form reference.
- Corrected stale pre-rename clone and private-security-advisory links, and added canonical repository/bugs/homepage plus discovery keywords to npm package metadata.
- Verified GitHub Markdown rendering, local links/anchors, package metadata and dry-run contents, lint, TypeScript formatting, build, and all 833 tests across 73 files.
- Published PR #112 and updated the GitHub About description, npm homepage, and ten discovery topics. The refreshed public Open Graph metadata now uses the broader CLI/MCP positioning.
- Codex review found and fixed two documentation issues before PR #112 merged as `6be163c60856da775b05470a0100b0af65adae8c`: an over-broad `npx` instruction and a brittle hard-coded test count.
- Prepared and reviewed release PR #114, then merged it as `db369322955cae863ac1a372fa8cba6cb67c3712`. The release gate passed with 833 tests across 73 files, zero production vulnerabilities, and a successful package dry run.
- Published `noxctl@0.7.4` to npm and created the matching GitHub release. npm `latest` resolves to `0.7.4`; the registry SHA-1 `6180f1632a31f5ee3e29e921e5b09bfd0b592e19` matches the reviewed tarball, and a clean install reports `0.7.4`.

## Previous Session (2026-08-27)

- **#108 — slow financial reports.** Voucher detail reads now use a five-worker pool while the shared Fortnox client remains responsible for the 25-request/5-second rate limit. Six-detail regression coverage proves requests overlap and never exceed five in flight.
- Financial reports now exclude voucher rows with `Removed: true`, matching the bookkeeping tool's existing contract that removed rows were replaced and must not be counted.
- Red/green verification captured both defects: concurrency was exactly one before the fix, and a removed row inflated the fixture total from 3,500 to 13,500. `npm run check:release` passes for `0.7.3` (73 files, 833 tests, zero production vulnerabilities, package dry-run successful).
- PR #109 passed Codex review plus Ubuntu Node 22/24 and Windows Node 22 CI, then merged. The exact merge commit was tagged `v0.7.3`; npm `latest` resolves to `0.7.3`, and its registry SHA-1 `695254e7825e4140b3b910b67829940340121c20` matches the verified release tarball.
- @MountRose76 is credited in the changelog, PR, GitHub release, and the release notification on issue #108.
- API-drift issue #107 was triaged and closed with no implementation required: its changes only affect the already-known company-formation / bank-onboarding and KYC APIs. Fingerprint commit `652ff18` already captured them; #13 remains open for a genuinely transactional bank API.

## Previous Session (2026-08-19)

Three externally reported issues fixed, plus both open Dependabot PRs, across six merged PRs.

- **#95 — Windows OAuth and scopes** (#97). `openBrowser()` ran `cmd /c start <url>`; cmd.exe splits on the unescaped `&` in the query string, so Fortnox received a truncated authorization URL and rejected it. Now launches via PowerShell `Start-Process`, URL printed unconditionally. DPAPI helpers now `Add-Type -AssemblyName System.Security`. `project`/`costcenter`/`price` added to the default `SCOPES`; `offer`/`order` gated behind the new `--with-orders` because Fortnox requires the **Order licence** for them. `init` now prints the `SCOPES` constant itself rather than a hand-maintained list.
- **#96 — MCP tool gaps** (#97). Supplier create/update schemas expanded from 10 to all 41 writable fields. Voided voucher rows (`Removed: true`) now render `[REMOVED]`.
- **#101 — voucher row fields** (#102). `VoucherRowSchema` declared 4 of 9 writable fields, so `TransactionInformation` was silently stripped by the MCP SDK and never reached Fortnox. Now declares the full payload set.
- **#89 → #98**, **#91 → #99**. MCP SDK 1.30.0 (which allowed dropping the `@hono/node-server` override) and the dev-tooling bumps. Both original PRs were superseded and closed.
- **#94** closed — drift already cleared by `8c89e98`; verified `npm run check:api` reports no changes and that the flagged recurring-billing changes still match `src/operations/recurrings.ts`.

Found and fixed without being reported:
- 403 hints named the wrong scope for offers, orders and both payment families; `financialyears` was missing from the map entirely.
- Windows `logout --all` reported removing credentials that never existed (`fs.rm` with `force: true` resolves for a missing file).
- Column formatters bypassed terminal control-character stripping.
- CLI subprocess tests used a 10s timeout that flaked on cold Windows CI runners; now 30s (Vitest per-test 45s).

**CI now runs on `windows-latest`.** Every #95 bug was Windows-only; Linux-only CI could not have caught them. The new leg found the `logout --all` bug on its first run.

## In Progress

Issue #117 is implemented and verified on `fix/117-keychain-recovery` in PR
#124. No release has been created.

## Blockers

No public-core code blocker is known. The private hosted product still depends on answers from Fortnox about partner/App Market, OAuth, commercial, and data-processing requirements.

## Next Steps

1. Decide when to release the merged #117 fix; no release is bundled with PR #124.
2. Start the private `noxctl-cloud` repository only after Fortnox has answered the partner/App Market, OAuth, commercial, and data-processing questions recorded in epic #118.
3. **Close the schema-drift bug class.** #96 and #101 were the same defect: a hand-maintained Zod schema drifting from the Fortnox spec, with the MCP SDK silently discarding undeclared arguments. A test diffing each write tool's declared schema against the cached OpenAPI payload schema would catch the next one across all 27 resource modules.
4. **Automate the version bump.** Five files carry the version (`package.json`, `package-lock.json`, `src/cli.ts`, `src/index.ts`, `server.json`); `server.json` had silently drifted three releases behind because nothing checks it.
5. Confirm against a live account whether Fortnox really overwrites voucher-row `Description` with the account's registered name. Adopted from @hedborg's report but **not independently verified** — verifying needs a real voucher mutation. The docs currently say "normally".
6. `#13` (bank transactions) remains blocked upstream. Revisit only if the drift workflow reports a genuinely transactional bank path.

## Notes

- Two rounds of Codex cross-model review (gpt-5.6-sol, high effort) ran on #97 and caught three real problems, including a terminal-escape regression introduced during the fix and a legacy-credential renewal bug that would have broken untouched installs on refresh. `LEGACY_SCOPES` exists because of that second finding — it is frozen history and must never be edited.
- Issue #108 received a fresh local `qwen3-coder-next-80b` review after deterministic checks. Its proposed JavaScript data races and removed-row test gap were validated and declined: no code can interleave inside the synchronous index claim, and the removed fixture demonstrably failed before the exclusion.
- Local `backup/pre-rewrite-*` branches must never be pushed publicly (pre-sanitization history).
- @hedborg has filed three high-quality reports with root-cause analysis and tested patches, and has offered PRs each time.
