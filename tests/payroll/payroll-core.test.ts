import { describe, it, expect } from 'vitest';
import {
  validatePayrollConfig,
  normalizePersonalIdentityNumber,
  normalizeOrgNumber,
} from '../../src/payroll/config.js';
import { parseTaxTable, lookupMonthlyTax } from '../../src/payroll/tax-table.js';
import { calculatePayroll, periodEnd } from '../../src/payroll/calculate.js';
import {
  buildSalaryVoucher,
  buildAgiPaymentVouchers,
  defaultAgiDrawDate,
  salaryMarker,
} from '../../src/payroll/vouchers.js';
import { buildAgiXml, detectAllowanceFlags } from '../../src/payroll/agi.js';
import { renderPayslip } from '../../src/payroll/payslip.js';
import { PayrollInputError, PayrollUnsupportedError } from '../../src/payroll/errors.js';
import { rawConfig, syntheticTaxTable, taxLine, PNR } from './fixture.js';

const config = validatePayrollConfig(rawConfig());
const table = parseTaxTable(syntheticTaxTable());
const december = { period: '2026-12', gross: 25000, paidOn: '2026-12-23' };

function sum(rows: { Debit: number; Credit: number }[], key: 'Debit' | 'Credit'): number {
  return rows.reduce((s, r) => s + r[key], 0);
}

describe('payroll config', () => {
  it('normalises ids and fills BAS defaults, but requires salary account and series', () => {
    expect(config.employee.personalIdentityNumber).toBe(PNR);
    expect(config.employer.orgNumber).toBe('5560000001');
    expect(config.accounts).toEqual({
      salary: 7210,
      personalTax: 2710,
      employerContributionsLiability: 2730,
      employerContributionsCost: 7510,
      bank: 1930,
      taxAccount: 1630,
    });
    expect(() => validatePayrollConfig(rawConfig({ accounts: {} }))).toThrow(/accounts.salary/);
    expect(() => validatePayrollConfig(rawConfig({ voucherSeries: undefined }))).toThrow(
      /voucherSeries/,
    );
  });

  it('refuses unknown keys instead of ignoring them (e.g. jämkning)', () => {
    expect(() =>
      validatePayrollConfig(rawConfig({ tax: { table: 32, column: 1, adjustment: 1000 } })),
    ).toThrow(PayrollUnsupportedError);
    expect(() => validatePayrollConfig(rawConfig({ sink: true }))).toThrow(PayrollUnsupportedError);
  });

  it('refuses more than one employee', () => {
    expect(() => validatePayrollConfig(rawConfig({ employees: [{}, {}] }))).toThrow(
      /more than one employee/,
    );
  });

  it('validates personnummer and orgnummer', () => {
    expect(() => normalizePersonalIdentityNumber('8001019994')).toThrow(/12 digits/);
    expect(() => normalizePersonalIdentityNumber('198001019995')).toThrow(/check digit/);
    expect(() => normalizePersonalIdentityNumber('198001619998')).toThrow(PayrollUnsupportedError);
    expect(() => normalizeOrgNumber('5560000002')).toThrow(/check digit/);
    expect(() => normalizeOrgNumber('8001019994')).toThrow(PayrollUnsupportedError);
  });
});

describe('tax table', () => {
  it('cuts lines by position, also when wide values touch', () => {
    // Verbatim layout from Skatteverket's 2026 monthly TXT file.
    const parsed = parseTaxTable(
      '30B29  36201  36400 6593 6445 3340 65931003610036\n30%29  80001  82200   30   30   26   27   35   35\n',
    );
    expect(parsed.rows[0]).toEqual({
      table: 29,
      kind: 'kronor',
      incomeFrom: 36201,
      incomeTo: 36400,
      columns: [6593, 6445, 3340, 6593, 10036, 10036],
    });
    expect(parsed.rows[1].kind).toBe('percent');
  });

  it("accepts the UTF-8 BOM that starts Skatteverket's file, decoded either way", () => {
    const line = taxLine('B', 32, 1, 100, [0, 0, 0, 0, 0, 0]);
    const latin1Bom = Buffer.from([0xef, 0xbb, 0xbf]).toString('latin1');
    expect(parseTaxTable(`\u{FEFF}${line}\n`).rows).toHaveLength(1);
    expect(parseTaxTable(`${latin1Bom}${line}\n`).rows).toHaveLength(1);
  });

  it('looks up 25 000 kr in table 32 column 1 as 4 484 kr (published 2026 value)', () => {
    expect(lookupMonthlyTax(table, 32, 1, 25000)).toBe(4484);
    expect(lookupMonthlyTax(table, 32, 1, 24801)).toBe(4484);
  });

  it('stops in the percentage part instead of guessing', () => {
    expect(() => lookupMonthlyTax(table, 32, 1, 90000)).toThrow(PayrollUnsupportedError);
  });

  it('refuses a table with a gap', () => {
    const broken = parseTaxTable(
      [
        taxLine('B', 32, 1, 100, [0, 0, 0, 0, 0, 0]),
        taxLine('B', 32, 201, 300, [1, 1, 1, 1, 1, 1]),
      ].join('\n'),
    );
    expect(() => lookupMonthlyTax(broken, 32, 1, 250)).toThrow(/gap or overlap/);
  });

  it('refuses a missing table and a non-monthly file', () => {
    expect(() => lookupMonthlyTax(table, 33, 1, 25000)).toThrow(/not in the tax table file/);
    expect(() => parseTaxTable('hello\n')).toThrow(/monthly code/);
  });
});

describe('calculation', () => {
  it('computes tax, net and employer contributions (7 855 kr on 25 000 kr at 31.42 %)', () => {
    const calc = calculatePayroll(config, table, december);
    expect(calc).toMatchObject({
      gross: 25000,
      tax: 4484,
      net: 20516,
      employerContributions: 7855,
    });
  });

  it('drops öre on employer contributions', () => {
    const calc = calculatePayroll(config, table, { ...december, gross: 25001 });
    expect(calc.employerContributions).toBe(7855); // 7 855.31
  });

  it('needs a contribution rate for the year', () => {
    expect(() =>
      calculatePayroll(config, table, { period: '2027-01', gross: 25000, paidOn: '2027-01-25' }),
    ).toThrow(/employerContributionRates\["2027"\]/);
  });

  it.each([
    ['absence', { absence: 2 }],
    ['sick pay', { sickPay: 1000 }],
    ['benefits', { benefits: 500 }],
    ['one-time amount', { oneTimeAmount: 10000 }],
    ['jämkning', { adjustment: true }],
    ['SINK', { sink: true }],
  ])('stops on %s', (_name, extra) => {
    expect(() => calculatePayroll(config, table, { ...december, ...extra })).toThrow(
      PayrollUnsupportedError,
    );
  });

  it('stops on reduced-rate ages and other columns', () => {
    const young = validatePayrollConfig(
      rawConfig({
        employee: { personalIdentityNumber: '200501019996', name: 'Y', specificationNumber: 1 },
      }),
    );
    expect(() => calculatePayroll(young, table, december)).toThrow(PayrollUnsupportedError);
    const col3 = validatePayrollConfig(rawConfig({ tax: { table: 32, column: 3 } }));
    expect(() => calculatePayroll(col3, table, december)).toThrow(PayrollUnsupportedError);
  });

  it('requires the payout date inside the period and whole kronor', () => {
    expect(() => calculatePayroll(config, table, { ...december, paidOn: '2027-01-02' })).toThrow(
      PayrollInputError,
    );
    expect(() => calculatePayroll(config, table, { ...december, gross: 25000.5 })).toThrow(
      /whole number/,
    );
    expect(periodEnd('2028-02')).toBe('2028-02-29');
  });
});

describe('vouchers', () => {
  const calc = calculatePayroll(config, table, december);

  it('books salary on the payout day, balanced, with net exactly on the bank', () => {
    const v = buildSalaryVoucher(config, calc);
    expect(v.TransactionDate).toBe('2026-12-23');
    expect(v.VoucherSeries).toBe('L');
    expect(v.Description).toContain(salaryMarker('2026-12'));
    expect(v.VoucherRows.map((r) => [r.Account, r.Debit, r.Credit])).toEqual([
      [7210, 25000, 0],
      [2710, 0, 4484],
      [1930, 0, 20516],
      [7510, 7855, 0],
      [2730, 0, 7855],
    ]);
    expect(sum(v.VoucherRows, 'Debit')).toBe(sum(v.VoucherRows, 'Credit'));
  });

  it('settles the AGI through the tax account, never 1930 on the draw', () => {
    const p = buildAgiPaymentVouchers(config, calc, { paidOn: '2027-01-10', amount: 12339 });
    expect(p.deposit.VoucherRows.map((r) => [r.Account, r.Debit, r.Credit])).toEqual([
      [1630, 12339, 0],
      [1930, 0, 12339],
    ]);
    expect(p.draw.TransactionDate).toBe('2027-01-18'); // 17 Jan 2027 is a Sunday
    expect(p.draw.VoucherRows.map((r) => [r.Account, r.Debit, r.Credit])).toEqual([
      [2710, 4484, 0],
      [2730, 7855, 0],
      [1630, 0, 12339],
    ]);
    expect(p.difference).toBe(0);
  });

  it('reports a deposit that differs from the drawn amount', () => {
    const p = buildAgiPaymentVouchers(config, calc, { paidOn: '2027-01-10', amount: 13000 });
    expect(p.difference).toBe(661);
  });

  it('defaults the draw date to the 12th, the 17th in January and August', () => {
    expect(defaultAgiDrawDate('2026-10')).toBe('2026-11-12');
    expect(defaultAgiDrawDate('2026-07')).toBe('2026-08-17');
    expect(defaultAgiDrawDate('2026-09')).toBe('2026-10-12');
    expect(defaultAgiDrawDate('2026-12')).toBe('2027-01-18');
  });

  it('refuses a draw date inside the period', () => {
    expect(() =>
      buildAgiPaymentVouchers(config, calc, {
        paidOn: '2026-12-23',
        amount: 1,
        drawnOn: '2026-12-30',
      }),
    ).toThrow(/after period/);
  });
});

describe('AGI XML', () => {
  const calc = calculatePayroll(config, table, december);

  it('writes HU and IU with field codes and the configured schema version', () => {
    const xml = buildAgiXml(config, calc, { createdAt: '2026-12-23T10:00:00.000Z' });
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="no"?>')).toBe(true);
    expect(xml).toContain(
      'xmlns="http://xmls.skatteverket.se/se/skatteverket/da/instans/schema/1.1"',
    );
    expect(xml).toContain('<agd:AgRegistreradId faltkod="201">165560000001</agd:AgRegistreradId>');
    expect(xml).toContain('<agd:RedovisningsPeriod faltkod="006">202612</agd:RedovisningsPeriod>');
    expect(xml).toContain('<agd:SummaArbAvgSlf faltkod="487">7855</agd:SummaArbAvgSlf>');
    expect(xml).toContain('<agd:SummaSkatteavdr faltkod="497">4484</agd:SummaSkatteavdr>');
    expect(xml).toContain(
      `<agd:BetalningsmottagarId faltkod="215">${PNR}</agd:BetalningsmottagarId>`,
    );
    expect(xml).toContain('<agd:Specifikationsnummer faltkod="570">1</agd:Specifikationsnummer>');
    expect(xml).toContain(
      '<agd:KontantErsattningUlagAG faltkod="011">25000</agd:KontantErsattningUlagAG>',
    );
    expect(xml).toContain('<agd:AvdrPrelSkatt faltkod="001">4484</agd:AvdrPrelSkatt>');
    expect(xml).toContain('<agd:Skapad>2026-12-23T10:00:00</agd:Skapad>');
    expect(xml).not.toContain('Bilersattning');
    expect(xml).not.toContain('Traktamente');
  });

  it('ticks bilersättning and traktamente when asked', () => {
    const xml = buildAgiXml(config, calc, { mileageAllowance: true, perDiem: true });
    expect(xml).toContain('<agd:Bilersattning faltkod="050">1</agd:Bilersattning>');
    expect(xml).toContain('<agd:Traktamente faltkod="051">1</agd:Traktamente>');
  });

  it('uses a configured schema version and escapes text', () => {
    const c = validatePayrollConfig(
      rawConfig({
        agiSchemaVersion: '1.2',
        employer: {
          orgNumber: '5560000001',
          contact: { name: 'A & B <x>', phone: '1', email: 'a@b.se' },
        },
      }),
    );
    const xml = buildAgiXml(c, calc);
    expect(xml).toContain('/instans/schema/1.2');
    expect(xml).toContain('A &amp; B &lt;x&gt;');
  });

  it('detects allowance boxes from debit rows on configured accounts', () => {
    const flags = detectAllowanceFlags(config, [
      {
        VoucherSeries: 'A',
        VoucherNumber: 5,
        VoucherRows: [{ Account: 7331, Debit: 250, Credit: 0 }],
      },
      {
        VoucherSeries: 'A',
        VoucherNumber: 6,
        VoucherRows: [{ Account: 7321, Debit: 0, Credit: 100 }],
      },
      {
        VoucherSeries: 'A',
        VoucherNumber: 7,
        VoucherRows: [{ Account: 7322, Debit: 300, Credit: 0, Removed: true }],
      },
    ]);
    expect(flags.mileageAllowance).toBe(true);
    expect(flags.perDiem).toBe(false);
    expect(flags.evidence).toEqual(['A5: 7331 250 kr (bilersättning)']);
  });
});

describe('payslip', () => {
  it('shows gross, tax, net and contributions', () => {
    const md = renderPayslip(config, calculatePayroll(config, table, december));
    expect(md).toContain('# Lönebesked 2026-12');
    expect(md).toContain('25 000 kr');
    expect(md).toContain('−4 484 kr');
    expect(md).toContain('**20 516 kr**');
    expect(md).toContain('31,42 %');
    expect(md).toContain('7 855 kr');
  });
});
