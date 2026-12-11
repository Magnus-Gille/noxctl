# Payroll (`noxctl payroll`)

Own monthly payroll for a company with **one employee on a fixed monthly
salary**, meant to replace an external payroll tool for that case (NOX-234).
It calculates the preliminary tax from Skatteverket's tax table and the
employer contributions, books the salary voucher, books the AGI payment
through the tax account, and writes the AGI XML file for manual upload.

Everything it does not support stops with an error instead of producing a
number: jämkning, SINK, absence, sick pay, benefits, one-off amounts, more
than one employee, reduced contribution rates (young or older employees),
tax columns other than 1, samordningsnummer, salaries in the percentage part of
the tax table (over 80 000 kr/month in 2026), and unknown config keys.

AGI submission through Skatteverket's API is out of scope: upload the file in
the e-service "Lämna arbetsgivardeklaration" → "Deklarera via fil" with BankID.

## Setup

1. **Tax table, once a year.** Download "Allmänna tabeller, månadslön (txt)" from
   skatteverket.se (Skattetabeller → Specialversioner för programföretag) and
   import it. The file is validated (fixed-width layout, every table continuous)
   before it is cached under `~/.fortnox-mcp/payroll/`.

   ```bash
   noxctl payroll tax-table-import ~/Downloads/allmanna-tabeller-manad.txt --year 2027
   ```

2. **Config** in `~/.fortnox-mcp/payroll.json` (or `--config <file>`). It holds a
   personnummer, so it stays local. Nothing year- or company-specific is
   hard-coded; the salary account and the voucher series have no defaults.

   ```json
   {
     "schemaVersion": 1,
     "employer": {
       "orgNumber": "NNNNNN-NNNN",
       "contact": { "name": "…", "phone": "…", "email": "…" }
     },
     "employee": {
       "personalIdentityNumber": "YYYYMMDD-NNNN",
       "name": "…",
       "specificationNumber": 1
     },
     "tax": { "table": 32, "column": 1 },
     "employerContributionRates": { "2026": 0.3142 },
     "accounts": { "salary": 7210 },
     "voucherSeries": "L"
   }
   ```

   Optional: `accounts.personalTax` (2710), `employerContributionsLiability`
   (2730), `employerContributionsCost` (7510), `bank` (1930), `taxAccount` (1630);
   `allowanceAccounts` `{ mileage: [7331], perDiemDomestic: [7321], perDiemAbroad: [7322] }`;
   `taxTableFiles` `{ "2026": "/path/file.txt" }`; `agiSchemaVersion` (`"1.1"`).

## Monthly flow

```bash
# 1. Salary: dry run is the default; --commit books one voucher dated the payout day
noxctl payroll run --period 2026-12 --gross 25000 --paid-on 2026-12-23 --payslip lonebesked-2026-12.md
noxctl payroll run --period 2026-12 --gross 25000 --paid-on 2026-12-23 --commit

# 2. AGI file (boxes for skattefri bilersättning / traktamente from flags or the period's vouchers)
noxctl payroll agi --period 2026-12 --gross 25000 --paid-on 2026-12-23 --out agi-2026-12.xml --detect-allowances

# 3. AGI payment through the tax account
noxctl payroll book-agi-payment --period 2026-12 --gross 25000 --salary-paid-on 2026-12-23 \
  --paid-on 2027-01-10 --amount 12339 --commit
```

Vouchers:

| Voucher | Date | Rows |
|---|---|---|
| Salary | payout day | D salary account gross · C 2710 tax · C 1930 net · D 7510 / C 2730 contributions |
| Tax-account deposit | `--paid-on` | D 1630 / C 1930 amount |
| AGI draw | `--drawn-on` (default the 12th, the 17th in January and August, moved past weekends; public holidays are not handled) | D 2710 tax · D 2730 contributions / C 1630 |

Each voucher carries a marker such as `noxctl payroll 2026-12 lön` in its
description. Before booking, the configured series is searched for the marker,
and a period that already has it is refused, so a period is never booked twice.

Rounding: the tax is the whole-krona table value; employer contributions are
gross × rate with öre dropped.

## MCP

`fortnox_payroll_run`, `fortnox_payroll_agi` and `fortnox_payroll_book_agi_payment`
mirror the CLI (preview unless `confirm: true`). They read local host state, so
they are registered only on a local server, never on a tenant-bound embedded one.

## Before relying on it

- Validate the AGI file in Skatteverket's test service before the first real
  upload, and again after a schema change. The element order and the optional
  sender address fields have not yet been checked against the XSD.
- Run the first month in parallel with the previous payroll tool and compare
  the vouchers and the AGI file line by line.
- Every December: import next year's tax table, add next year's contribution
  rate, and check the AGI technical description for a new schema version.
