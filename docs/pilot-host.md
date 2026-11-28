# Pilot host (NOX-214)

An unpublished, operator-run host that connects the shadow queue and Accounted adapters to a
real Fortnox company and ONE Accounted pilot company. It lives in `src/pilot/`, is built to
`dist/pilot/`, is NOT exported from `noxctl/embedded`, is NOT a `bin`, and is excluded from the npm
tarball (`"!dist/pilot/"` in `package.json` `files`). Fortnox stays authoritative. Nothing is
automatic: every Accounted write is one explicit operator command.

## Configuration

A JSON file (owned regular file, not a symlink, at most 8 KB, not group/world writable) with
exactly these keys, plus the optional `stages` below; it holds identities and paths, never
credentials:

```json
{
  "version": 1,
  "profile": "noxctl-profile-name",
  "directory": "/absolute/private/pilot-dir",
  "sourceCompany": "Fortnox OrganizationNumber, compared exactly",
  "targetCompany": "lowercase Accounted company UUID",
  "accountedOrigin": "https://host[:port]",
  "keychainService": "...",
  "keychainAccount": "...",
  "revision": "64-hex SHA256 of the reviewed host artifact"
}
```

Optional `"stages": { "issue": true, "payments": true, "credits": true }` turns on the opt-in
mirror stages (NOX-211/NOX-212). It is the only switch: the CLI has no flag or environment
variable for it. Absent, `{}` or all `false` means invoices only. Each value must be exactly
`true` or `false`, no other key is accepted, and `payments` or `credits` require `issue` (both
need an issued invoice). Each enabled stage turns on its staged tools in the host and its request
shapes in the Accounted client allowlist. `status` prints the active stages (`stages: none` by
default).

The Fortnox transport is the existing profile auth (`profile` is bound with the same mechanism as
`noxctl --profile`). The Accounted API key is read per request from the macOS keychain with
`security find-generic-password -s <service> -a <account> -w` (no shell) and is never logged or
written to errors or receipts. For a POST the key is retrieved and validated once and the same value
is used for the company check and the POST, so both requests always carry the same identity.

## Commands

`node dist/pilot/cli.js --config <file> [--synthetic-source] <command>`

| Command                               | Effect                                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                              | Counts, oldest unapplied age, every non-applied record with state and reason, and source number to target id for applied records. Also acknowledges the queue state.                                                                                                                                       |
| `preview <id>`                        | Only for the OLDEST unresolved record. Runs the adapter `prepare` (no network), prints the exact request and `hash`, writes `previews/<id>.json` (0600).                                                                                                                                                   |
| `drain-one <id> <hash>`               | One `queue.drainExpected` (below), after the checks below. Prints the state, then backs up.                                                                                                                                                                                                                |
| `baseline-customer <CustomerNumber>`  | Reads the Fortnox customer and records a `baselineCustomer` intent (pending). No Accounted request.                                                                                                                                                                                                        |
| `link-article <ArticleNumber> <uuid>` | Reads the Fortnox article and records a `baselineArticle` intent (pending). No Accounted request.                                                                                                                                                                                                          |
| `reconcile <id>`                      | Only for a `target_unknown` record that kept its target identity and receipt. Reads the target with the adapter's verifier (GET only, never another mutation); on a match the record becomes `applied`, otherwise it stays unknown. Backs up afterwards.                                                   |
| `capture <id>`                        | For a payment record whose Fortnox receipt is booked, or a `creditInvoice` record: reads (GET only) the voucher or the credit note it refers to and pins it as evidence (see "Captured source evidence"). Not blocked by queue states; every other gate condition applies. Backs up. No Accounted request. |
| `refuse <id> <reason>`                | Closes the OLDEST unresolved record, state `pending`, with no target attempt or identity, when the adapter still refuses to map it (see "Preflight and refuse"). Marks it `blocked` (`OPERATOR_REFUSED: <reason> (mapping: <mapping reason>)`), journals it and backs up. No Fortnox or Accounted request. |
| `backup`                              | Manual backup.                                                                                                                                                                                                                                                                                             |

`hash = sha256(canonicalEncode({ id, operation, requestHash, request, binding, revision }))`.

`drain-one` requires: the write gate ok (except this record's own pending state); a preview file
for this id whose hash equals the argument, younger than 15 minutes, made by the same OS user;
the recomputed hash still equal (no drift); the id still the oldest unresolved record; operation in
`createCustomer`, `baselineCustomer`, `baselineArticle`, `createInvoice`. For `createInvoice` the
Fortnox invoice is read first and compared with the stored source result (every populated key
except `@`-keys); a change, or Booked/Sent/Cancelled, refuses. After an applied invoice it is read
again and any change is reported (never undone). The preview file is consumed.

The dispatch itself is `queue.drainExpected(adapter, { id, expectedDigest, digestOf, beforeApply })`.
INSIDE the claim transaction it requires the oldest unresolved non-payment record to be exactly `id`
in `pending`/`retry_wait`, runs `adapter.prepare`, and requires `digestOf(record, request)` (the
preview hash, recomputed from the freshly prepared request) to equal the hash bound at preview;
otherwise nothing is claimed and a refusal reason is returned. A second drain validated against the
same preview therefore cannot dispatch the next record.

`node dist/pilot/server.js --config <file> [--synthetic-source]` runs the five staged MCP tools.
`--synthetic-source` swaps Fortnox for a deterministic in-memory transport (rehearsal).

## Safety rules

- Accounted requests are restricted by an allowlist to: `GET /api/v1/companies`, `GET` customer or
  invoice by UUID (optionally `?expand=items`), `GET` articles with `include_inactive=true`, and
  `POST` to the customers or invoices collection of the configured company. Anything else (DELETE,
  PATCH, PUT, mark-sent, mark-paid, send, book, other companies, other query strings) throws
  `PilotPolicyError` before any network I/O; the queue records `target_unknown` (a stop), never
  `applied`.
- Before EVERY POST the client lists companies and requires exactly one entry with the configured
  id and no further page; otherwise `PilotNotDispatchedError` (a `TargetNotDispatchedError`, so
  `retry_wait`) and no POST is sent. Key retrieval failure is handled the same way.
- Redirects are never followed (any 3xx is an error). TLS verification is the Node default.
  Timeout 30 s. Any error after `fetch()` was invoked for a POST (timeout, network, non-JSON) is an
  ordinary error, so the queue records `target_unknown`; it is never retried automatically.
- Write gate (`checkWriteGate`): refuses when any record is blocked, source_unknown,
  source_in_flight, target_unknown, target_in_flight, prepared, retry_wait or deferred, when a
  staged call is executing or unknown, when the oldest unapplied record is older than 24 h, or when
  storage/backup failed. `authorize` also reads Fortnox `companyinformation` and requires the exact
  configured organization number. `get`/`list`/`status` staged actions stay available.
- Backups: after every staged execute response and every drain, `VACUUM INTO` copies of
  `staged.sqlite` and `queue/shadow.sqlite` go to `backups/<ISO>/` (0700 dirs, 0600 files) with a
  `manifest.json` of sha256 values; integrity is checked. A `backup-pending` marker is written
  before each mutation and removed only by a successful backup; while it exists (also after a
  crash) the gate refuses.
- Restore: `ack.json` holds a fingerprint of the queue as last seen by the host. After restoring
  files from a backup (or any outside change) the gate refuses until the operator runs `status`.

## Pilot lock

`<directory>/pilot.lock` is created with exclusive-create (mode 0600) and holds
`{pid, command, startedAt}`. Every mutation (`baseline-customer`, `link-article`, `drain-one`,
`backup`, and the MCP server's `staged_prepare`/`staged_execute`) holds it for its whole duration,
including the backup, and removes it in `finally`. If it exists the operation is refused with a
clear message. It is never waited on and never deleted automatically: a stale lock (crash, kill -9)
is removed by the operator, by hand, only after confirming that no pilot CLI or server is running
and then running `status` and `backup`.

Storage health is the `backup-pending` marker, re-read from disk at every gate check (not cached
in a process), so a mutation begun by another process is seen immediately. A backup removes the
marker only while holding the lock, so it covers every completed mutation.

## Dispatch journal, restore and reconciliation

`<directory>/journal/dispatch.jsonl` (directory 0700, file 0600, fsync after every append) is
append-only and lives OUTSIDE the backed-up databases: backups never copy it and a restore never
touches it. Entries are written immediately before the external write:

- `{"kind":"target","intentId","requestHash","attempt","at"}` after the drain claim and before any
  Accounted request. If the append fails the request is not sent and the record goes to
  `retry_wait` (not dispatched).
- `{"kind":"source","stagedId","at"}` immediately before every Fortnox write run by the staged
  server. If the append fails the write is not made.
- `{"kind":"refused","intentId","at"}` after `refuse` has marked the record `blocked` in the queue
  (queue first, journal second: a crash in between leaves a blocked record without an entry, which
  keeps refusing the gate). No external write is involved.

### Genesis, hash chain and head record

- When a pilot directory is first initialized (no `pilot-id`, no journal, and both databases absent
  or empty) the host writes, in this order: the head record, the journal's first line
  `{"kind":"genesis","pilotId":<uuid>,"createdAt"}`, and `<directory>/pilot-id` (0600).
- Every later line carries `seq` (1, 2, 3, ...) and `prev`, the sha256 of the previous raw line.
- The independent head record `~/Library/Application Support/noxctl-pilot/<pilotId>.head.json`
  (directory 0700, file 0600) holds `{pilotId, seq, hash}` of the last journal line. It is
  rewritten (temp file, fsync, rename, fsync of the directory) after every append. It is not under
  the state directory, so restoring or deleting the state directory does not touch it. (The
  location is injectable in the host dependencies for tests.)
- A crash between the journal append and the head update leaves the journal one line ahead of the
  head; the gate refuses this like any mismatch (fail closed) and needs reconciliation.

The write gate fails closed (every mutation, CLI or MCP) when:

- `pilot-id` exists but the journal is missing, empty, lacks a valid genesis with that pilot id, has
  a broken seq/prev chain, or its last line differs from the head record (seq and hash);
- the head record is missing for an initialized pilot;
- the databases are not empty (or a journal exists) but `pilot-id` is missing;
- `pilot-id` exists but `staged.sqlite` or `queue/shadow.sqlite` was missing at startup (checked
  before the opener could create an empty one);
- a journaled target intent is absent from the queue, has a different request hash, is `pending`,
  or is `retry_wait` with fewer recorded attempts than the journaled attempt (a rollback; a
  `retry_wait` whose attempt was recorded as not dispatched is legitimate);
- a journaled operator refusal is absent from the queue, or its record is not `blocked` with an
  `OPERATOR_REFUSED:` reason and zero target attempts and no target identity (a restore that
  brought the record back to `pending`);
- a journaled staged call is absent from `staged.sqlite` or is not `executing`/`unknown`/`completed`;
- a journaled staged call is `completed` but its queue record `<stagedId>:0` is absent, has an
  operation other than the staged tool's (`fortnox_create_customer` -> `createCustomer`,
  `fortnox_create_invoice` -> `createInvoice`), or is still `prepared`/`source_in_flight`.

The message says that read-only reconciliation against Fortnox and Accounted is required.

- Registry: `~/Library/Application Support/noxctl-pilot/registry.json` (0600, atomic write with
  fsync of file and directory) maps the real path of each state directory AND its binding
  (`sourceCompany`, `targetCompany`) to its pilot id. It is written at initialization, before the
  journal. Initialization is refused (gate refuses, reconciliation required) when an entry already
  exists for this directory OR this binding, so losing or replacing the whole state directory does
  not start a new pilot beside the surviving head record. A fresh directory with a fresh binding
  initializes normally; a malformed registry also refuses.

What the operator must never delete or edit: `pilot-id`, `journal/`, the head record in
`~/Library/Application Support/noxctl-pilot/`, the queue and `staged.sqlite`. `registry.json` is on that list too. Deleting `pilot-id` and the journal (or the whole state
directory) is detected through the registry and refused. Starting a new pilot for the same
directory or binding is therefore an explicit operator action: abandon the old pilot (use a new
directory and binding), or remove its registry entry and head record by hand, which is equivalent
to abandoning it.

Restore procedure: stop the server; restore `staged.sqlite` and `queue/shadow.sqlite` from a backup
(remove stale `-wal`/`-shm` files); NEVER touch `journal/`, `pilot-id` or the head record; start the
host and run `status` (acknowledges the restore). If the gate then reports a journal refusal, the
restored databases are older than what was really dispatched. Reconcile by hand, read-only, against
Fortnox (was the journaled write made?) and Accounted (does the target object exist?). There is no
command or flag that overrides the refusal; the safe outcomes are to abandon the pilot company and
directory, or to start a fresh directory with a new binding.

## MCP requests: duplicate ids and lock ownership

Every incoming request with an id is registered as in flight (any method), and `tools/call` requests also get a server-generated random token; the pilot lock is owned and released
by that token, never by the client's JSON-RPC id. A request of ANY method whose JSON-RPC id equals
one still in flight on the same connection is answered with a JSON-RPC error (`-32600`) and never reaches a
handler, so it cannot share, take or release the first request's lock. A response removes only the entry of
its own request; the lock is released only when that entry is a staged tool call holding the token.

## Durable backups

A backup reports success only after, in this order: `VACUUM INTO` of both databases, integrity
check, `manifest.json` written, fsync of each copied file and of the manifest, fsync of the backup
directory and of `backups/`, removal of the `backup-pending` marker, fsync of the state directory.
The `backup-pending` marker itself is written, and the file and the state directory fsynced,
before any mutation starts; if that fails the mutation is refused (nothing dispatched) and the
marker stays, so the gate refuses until a backup succeeds. Any backup failure keeps (or re-creates)
the marker and removes the incomplete backup directory. The gate
also reads the newest backup on every check: if its manifest is missing, or its sha256/size values
do not match the files, storage is unhealthy and writes are refused until a new backup succeeds.

## Recovery

- Never delete the queue or `staged.sqlite`; they are the receipts.
- Never retry an unknown outcome. `target_unknown`, `source_unknown` and `source_in_flight` need
  read-only reconciliation against the real systems.
- Abandoning the pilot Accounted company and starting a fresh one (new binding, new directory) is
  preferred over repairing an unresolved pilot state.

### Registry lock

Initialization takes `<headDir>/registry.lock` (exclusive create, never waited on, never stolen) across the registry read, conflict check and update, so two concurrent initializations cannot lose a registration. If it exists and no pilot process is running, the operator removes it by hand after checking. Head-directory files are written through unique temporary names.

## Phase B findings (GRIM-240)

- The deployed Accounted stores 25 % VAT as `vat_treatment = 'standard_25'` and leaves `paid_amount` null on an unpaid draft; the draft readback now accepts exactly that.
- The Accounted company list does not expose a key's per-company access, so a read-only key cannot be detected before the first POST: the POST is refused with 403 and the record becomes `target_unknown` (fail closed). Give the pilot key write access in the pilot company.
- A Fortnox write whose arguments the mapping refuses (missing InvoiceDate/DueDate/Currency, unsupported customer input fields) used to sit unmappable at the head of the queue. NOX-215 added the preflight and the `refuse` command below.
- The synthetic source is shared on disk (`synthetic-fortnox.json`) so the CLI and MCP server see the same records.

## Preflight and refuse (NOX-215)

### Mapping preflight before every Fortnox write

The staged server calls the host's `preflight` hook on the planned arguments (the Fortnox payload
without `confirm`/`dryRun`/`includeRaw`, as the queue will store them) at `staged_prepare` (before the
call is saved) and again at `staged_execute` (before the call is claimed, so before any Fortnox
request). A refusal is logged on stderr (`pilot: write refused: preflight: ...`), returned in the
tool error (`Preflight refused: ...`), saves/claims nothing and makes no Fortnox write. The host
authorization and gate run first, so the Fortnox company-information read still happens.

The preflight runs the real mapping on a provisional record:

- `createCustomer`: the real customer adapter `prepare`, with a synthetic source result made of the
  arguments plus the CustomerNumber (a placeholder when none is given). Refused: an unsupported or
  malformed input field (for example `Currency`, `VATType`, `TermsOfPayment`), a field that is
  not a string or fails the Accounted schema (for example `Email`), a `Type` other than `COMPANY`, a
  `CountryCode` other than `SE`, and a given CustomerNumber that already has a queue record. NOT
  decided: values the arguments do not name. An absent `Type` or `CountryCode` is assumed
  acceptable, because Fortnox fills it in; the `CUSTOMER_COUNTRY_UNVERIFIED` rule needs the response, so it is satisfied with placeholders (Currency `SEK`, VATType `SEVAT`) and every other input error is still reported.
- `createInvoice`: the input half of the draft validation (`preflightInvoiceDraft` in
  `src/shadow/invoice-draft-mapping.ts`): exactly the supported header and row fields, all of
  CustomerNumber, InvoiceDate, DueDate (real dates, not before the invoice date), Currency `SEK`,
  the optional texts `Remarks` (at most 1024 characters), `YourReference` and `OurReference` (at
  most 50 each; nonempty strings when given), rows (quantity, price, 25 % VAT, unit, account format, cent arithmetic, at least one product row),
  then customer identity ready with complete mirrored customer evidence and every referenced
  ArticleNumber ready, both resolved with `queue.resolveIdentity` exactly as drain does.

Not covered, so a post-write refusal is still possible: everything that needs the real Fortnox
response, namely the source totals and row amounts, `Booked`/`Sent`/`Cancelled`, accounting method,
country, rounding, tax reduction, cost center/project, source row fields, the account number the
source row got, the optional header texts (including whether Fortnox echoes a given `Remarks`, `YourReference` or
`OurReference` verbatim, which drain requires), and the customer rules that depend on response defaults.
Such a record is the unmappable head record that `refuse` exists for.

### `refuse <id> <reason>`

Allowed only for the oldest unresolved record, in state `pending`, with zero target attempts, no
target id or receipt, not a payment operation or payment-managed, and only if `adapter.prepare` still returns an explicit blocked result (a thrown error never closes a record)
(re-run inside the queue transaction, `queue.refuseUnmappable`). Under the pilot lock and the full
write gate (only this record's `pending` state is exempted) the host writes the backup marker, marks
the record `blocked` with reason `OPERATOR_REFUSED: <operator reason> (mapping: <mapping reason>)`,
appends the `refused` journal entry and backs up. The reason is 1-300 characters on one line.

Effect on the queue: a record that is `blocked`, whose reason starts with `OPERATOR_REFUSED:`, with
no target id and zero target attempts, is skipped as "oldest unresolved" by `drainOne`/`drainExpected`,
`preview`, `refuse` and the queue's oldest-age figures. It stays in the queue and `status` still
lists it. The pilot gate additionally requires the matching `refused` journal entry before it stops
refusing on it. Every other blocked, unknown or in-flight record still holds the queue and the gate.
The queue itself cannot see the journal, so only the pilot commands (which run the gate) are safe
against a forged `OPERATOR_REFUSED:` reason in the database; the payment-aware planner is unchanged.
A refused `createCustomer` that already exists in Fortnox keeps claiming its CustomerNumber, so a
later baseline of that customer is blocked as a competing identity source.

## Invoice payments (NOX-211, first slice)

Customer invoice payments are **not yet part of the pilot**. What exists:

- `preflightStagedCall(deps, 'createInvoicePayment', args)` is the input-only check that a
  staged `fortnox_create_invoice_payment` will run at prepare and again at execute. It refuses
  any key other than `InvoiceNumber`, `Amount`, `PaymentDate` and `Source`; a non-positive-integer
  invoice number; an amount that is not positive whole cents; a non-calendar date; an invoice
  without an applied `createInvoice` record that maps as a strict SEK invoice; an amount other than
  the mirrored invoice total (full payment only); any invoice that already has a payment-chain
  record, refused ones included; and any invoice named by a `creditInvoice` record
  (`PAYMENT_INVOICE_CREDITED`; a credit record with an unreadable invoice number blocks every payment). Every invoice number a payment record carries (receipt, create
  args, update fields) is compared independently, so contradictory evidence cannot hide a match, and
  a payment record that names no invoice (for example an unreceipted bookkeep), or one whose invoice
  numbers are malformed (not a canonical positive integer) or disagree, blocks every new payment
  until it is resolved. A host must pass `getRecord` and `records`, otherwise it refuses.
- `preflightStagedCall(deps, 'bookkeepInvoicePayment', { paymentNumber })` (step 2) allows
  booking only the one `pending` `createInvoicePayment` record whose receipt carries that payment
  number with `Booked: false`, once, and only while its invoice still passes the payment checks
  above (mirrored strict invoice, exact full amount, not credited, no other payment record). A
  payment-chain record with a malformed or missing payment number blocks every bookkeeping.
- `createPilotHost(config, { enableInvoicePayments: true })` stages both
  `fortnox_create_invoice_payment` and `fortnox_bookkeep_invoice_payment`, with the host
  preflight and `serializedExecution`, and the dispatch journal accepts completed staged writes
  of both tools. The operator CLI never sets it: payments stay disabled in the pilot.
- `createStagedServer({ enableInvoicePayments: true })` allows the tools. The default is off and
  `createPilotHost` does not set it, so `staged_prepare` answers "Tool outside staged contract".
  Reason: a payment record in the queue can currently be neither previewed, drained nor refused
  (`refuse` rejects payment operations by design), so staging one would leave the pilot gate
  refusing every later write. Do not enable it before the remaining work below.
  Enabling it also requires a `preflight` and `serializedExecution: true`, the host's assertion
  that every prepare/execute is serialized with all other pilot mutations (pilot.lock). Without
  both, `createStagedServer` refuses to start, so a duplicate-payment preflight cannot race.
- `measure:payments` reports a fixed message when the export cannot be opened, never the path.

Gate handling of `deferred` payment records (done): the write gate refuses on every `deferred`
record, naming payment records as "a deferred payment awaiting bookkeeping". No caller-supplied
exemption (`exceptId`/`exceptStates`) can let a `deferred` record through, and `operatorRefused`
never applies to it (it only covers `blocked` records). This is still a refusal, not a resolution:
nothing in the pilot can advance a deferred payment yet.

### Captured source evidence

A payment's Fortnox receipt names its voucher (`VoucherYear`, `VoucherSeries`, `VoucherNumber`)
but does not contain it, and a credit receipt names its credit note (`CreditInvoiceReference`). The
adapters need those objects, and they must not change between preview and drain, so they are read
once by `capture <id>` and stored in the `evidence` table of `queue/shadow.sqlite`:

- key `year:series:number` for `payment-voucher` (the voucher year is the financial year id that
  Fortnox puts in `VoucherYear`), the credit note number for `credit-note`;
- canonical JSON with its sha256 and capture time; at most 1 MiB; insert-only;
- the read must match the receipt (voucher year/series/number, `ReferenceType` `INVOICEPAYMENT`
  and the payment's invoice; credit note number, `Credit` `"true"` and `InvoiceReference` = the
  credited invoice), otherwise nothing is stored;
- a later capture that reads a different object is refused and the first copy is kept: it may
  already have been mirrored. Resolve by hand.

`evidenceVoucherLookup(queue)` and `evidenceCreditNoteLookup(queue)` in
`src/shadow/source-evidence.ts` are the adapters' `voucherLookup` and `creditNoteLookup`. A
restored backup without the evidence makes the adapters refuse ("not captured") until it is
captured again. Capture runs under the pilot lock and backs up like every other local change; it is
not blocked by `deferred` payment records, since the voucher is needed precisely while they wait.

### Preview and drain-one of a payment group (step 3)

When the oldest unresolved record is a payment-chain record, `preview <id>` and
`drain-one <id> <hash>` work on its whole group (create + bookkeep) instead of one record. `<id>`
may be any member.

- `queue.drainPaymentGroupExpected(adapter, expectation, 'preview' | 'drain')` runs ONE
  transaction: it defers the unbooked create, prepares the group and claims it only when `<id>`
  is a member and the digest equals the previewed hash. A preview, a refusal or a mismatch rolls
  everything back, so no `deferred` or `blocked` payment record is ever left behind. A payment
  that still awaits bookkeeping is refused ("awaits bookkeeping"): book it before staging
  anything else, since the pilot drains strictly in queue order.
- The hash (`paymentPreviewHash`) covers each member's id, operation and request hash, the
  prepared plan, both companies and the reviewed revision.
- `drain-one` re-reads the payment in Fortnox (GET only) and refuses if it is no longer booked or
  its number, invoice, amount, date or voucher changed. The gate exempts the group members.
- One `target` journal row per member is written after the claim and before any Accounted
  request; a journal failure is a safe not-dispatched retry (`retry_wait` for the whole group).
- The host's payment adapter is `AccountedInvoicePaymentAdapter` over the captured voucher, gated
  by `PAYMENT_INVOICE_NOT_ISSUED`: its `apply` needs the invoice issued in Accounted (an applied
  `markInvoicePrinted`), which the pilot cannot mirror yet, so the group is refused before the
  claim instead of ending as `target_unknown`. Until an issue stage exists, a payment cannot be
  drained in the pilot even with the flag on.

### Refuse and reconcile a payment group (step 4)

- `refuse <id> <reason>` on a payment record at the head of the queue closes its whole chain:
  the booked group when its mapping refuses it, a payment that still awaits bookkeeping, or a
  payment the plan blocks. Every member must be without target contact; a mappable group is not
  refused ("use preview and drain-one"). All members become `blocked` with `OPERATOR_REFUSED:`
  in one transaction, each gets its own `refused` journal entry, and a backup is taken. No
  Fortnox or Accounted request. The payment plan skips operator-refused records, so the queue
  moves on; the invoice cannot be paid through the pilot again (one payment record per invoice).
- `reconcile <id>` on a member of a `target_unknown` payment group with a durable receipt runs
  the payment adapter's read-only `verify` over the whole group (`reconcilePaymentGroup`); on a
  match every member becomes `applied`, otherwise all stay `target_unknown`. Backs up.

Remaining before payments can be enabled in the pilot: an invoice issue stage (see
`PAYMENT_INVOICE_NOT_ISSUED`), then Magnus's decision to enable the flag.

## Invoice credits (NOX-212)

Fortnox `creditInvoice` is mirrored onto Accounted `POST /invoices/:id/credit` by
`AccountedInvoiceCreditAdapter` (full credit of an issued original only). In the pilot:

- `createPilotHost(config, { enableInvoiceCredits: true })` stages `fortnox_credit_invoice`
  (default off; the operator CLI never sets it; it requires the host preflight and serialized
  execution, like payments).
- Preflight `creditInvoice` (`{ documentNumber }`): the original must be an applied strict
  invoice with an applied `markInvoicePrinted` (issue) record, no payment record
  (credits of paid invoices are settled manually) and no other credit record (`CREDIT_DUPLICATE`).
  Until the pilot can mirror invoice issuing, every credit is refused here with
  `CREDIT_ORIGINAL_NOT_ISSUED`, before Fortnox is contacted.
- A `creditInvoice` record is drained like any single record (`preview`, `drain-one`), after
  `capture <id>` has pinned the credit note (`CREDIT_NOTE_NOT_CAPTURED` otherwise). The adapter
  refuses it while the original is not issued, and `refuse` can close it.
- Synthetic Fortnox implements `PUT invoices/{n}/credit` with the real shape: it answers with the
  updated original (`CreditInvoiceReference` = the new credit note), and the credit note carries
  negated rows and totals, a text row, `Credit: "true"`, `CreditInvoiceReference: "0"` and
  `InvoiceReference` = the original.

## Invoice issue stage

Marking a Fortnox invoice as sent (`/print`) is mirrored onto Accounted
`POST /invoices/{id}/mark-sent` by `AccountedInvoiceIssueAdapter`. Payments and credits both
need it, because Accounted mark-paid and credit require an issued invoice.

- `createPilotHost(config, { enableInvoiceIssue: true })` stages `fortnox_invoice_pdf` with
  `markSent: true` (observed as `markInvoicePrinted`). The default is off; the operator
  bootstrap sets it only from `stages.issue` in the config file. Like the other opt-in stages, it requires the host preflight and serialized
  execution.
- Preflight `markInvoicePrinted` (`{ documentNumber, markSent: true }`): accepts only an applied
  strict invoice that has no issue record yet. `outputPath` and `overwrite` are refused; the
  `/preview` copy goes to a fresh private temporary directory on the host.
- The issue record drains like any single record (`preview`, `drain-one`). The adapter reads
  the draft back, posts mark-sent and reads the invoice back as `sent`.
- The Accounted client allows the extra request shapes only when the host passes `stages`
  (`issue`: mark-sent; `credits`: credit; `payments`: mark-paid, its dry run and the payment
  readbacks). The operator bootstrap passes exactly the stages the config file enables, so
  without `stages` the production client stays as narrow as before.
- Synthetic Fortnox serves `/preview` and `/print` (which sets `Sent: true`).

With the issue stage, a booked payment previews end to end with the real adapter, and a credit
passes its preflight (synthetic tests).

### Accounted route contract (checked 2026-11-28)

The adapters were compared, read-only, against Accounted's mark-sent, mark-paid and credit
routes and the invoice and journal-entry GETs on Accounted main. Issue and credit match. The
mark-paid response has no `payment_id` (an earlier candidate route had one): it returns the
invoice row and the payment voucher's `journal_entry_id`. `AccountedInvoicePaymentAdapter`
therefore uses that journal entry id as the payment's target identity, and the readback selects
the one payment row (`GET ?expand=payments`) that carries it; zero or two such rows never match.
Nothing has been sent to a real Accounted company: enabling `stages` is the operator's decision.
