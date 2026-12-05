import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { defaultTaxTableFile, type PayrollConfig } from './config.js';
import {
  calculatePayroll,
  periodEnd,
  periodStart,
  type PayrollCalculation,
  type PayrollRunInput,
} from './calculate.js';
import { PayrollInputError } from './errors.js';
import {
  assertTableContinuous,
  parseTaxTable,
  readTaxTableFile,
  type TaxTable,
} from './tax-table.js';
import {
  agiDepositMarker,
  agiDrawMarker,
  buildAgiPaymentVouchers,
  buildSalaryVoucher,
  salaryMarker,
  type AgiPaymentInput,
  type AgiPaymentVouchers,
  type PayrollVoucher,
} from './vouchers.js';
import { buildAgiXml, detectAllowanceFlags, type AgiFlags } from './agi.js';
import { renderPayslip } from './payslip.js';

/** The Fortnox operations payroll needs (a subset of FortnoxOperations). */
export interface PayrollFortnoxOperations {
  listVouchers(params: {
    series?: string;
    fromDate?: string;
    toDate?: string;
    all?: boolean;
  }): Promise<{ Vouchers: Record<string, unknown>[] }>;
  getVouchers(params: {
    fromDate?: string;
    toDate?: string;
    limit?: number;
  }): Promise<{ vouchers: Record<string, unknown>[]; errors: unknown[]; truncated?: boolean }>;
  createVoucher(params: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function taxTableFileFor(config: PayrollConfig, year: number): string {
  return config.taxTableFiles?.[String(year)] ?? defaultTaxTableFile(year);
}

export async function loadTaxTableFor(config: PayrollConfig, year: number): Promise<TaxTable> {
  return readTaxTableFile(taxTableFileFor(config, year));
}

/**
 * Validate a downloaded Skatteverket monthly TXT file and store it as the
 * cached table for `year`. Returns the stored path and the tables it holds.
 */
export async function importTaxTable(
  sourceFile: string,
  year: number,
  target: string = defaultTaxTableFile(year),
): Promise<{ file: string; tables: number[]; rows: number }> {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new PayrollInputError('year must be a four-digit year.');
  }
  const text = await fs.readFile(sourceFile, 'latin1');
  const table = parseTaxTable(text);
  const tables = [...new Set(table.rows.map((r) => r.table))].sort((a, b) => a - b);
  for (const t of tables) assertTableContinuous(table, t);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, text, { encoding: 'latin1', mode: 0o600 });
  await fs.rename(tmp, target);
  return { file: target, tables, rows: table.rows.length };
}

export interface PayrollRunPlan {
  calculation: PayrollCalculation;
  voucher: PayrollVoucher;
  payslip: string;
}

export function planPayrollRun(
  config: PayrollConfig,
  taxTable: TaxTable,
  input: PayrollRunInput,
): PayrollRunPlan {
  const calculation = calculatePayroll(config, taxTable, input);
  return {
    calculation,
    voucher: buildSalaryVoucher(config, calculation),
    payslip: renderPayslip(config, calculation),
  };
}

/**
 * Refuse to book when a voucher with the same payroll marker already exists in
 * the series anywhere between `fromDate` and `toDate`.
 */
export async function assertNotBooked(
  ops: PayrollFortnoxOperations,
  series: string,
  marker: string,
  fromDate: string,
  toDate: string,
): Promise<void> {
  const { Vouchers } = await ops.listVouchers({ series, fromDate, toDate, all: true });
  const hit = (Vouchers ?? []).find((v) => String(v.Description ?? '').includes(marker));
  if (hit) {
    throw new PayrollInputError(
      `already booked: ${String(hit.VoucherSeries ?? series)}${String(hit.VoucherNumber ?? '')} (${String(hit.TransactionDate ?? '')}) carries "${marker}". A period is never booked twice; reverse that voucher in Fortnox first if it is wrong.`,
    );
  }
}

/** Book the salary voucher once per period. */
export async function commitPayrollRun(
  ops: PayrollFortnoxOperations,
  plan: PayrollRunPlan,
): Promise<Record<string, unknown>> {
  const { period } = plan.calculation;
  await assertNotBooked(
    ops,
    plan.voucher.VoucherSeries,
    salaryMarker(period),
    periodStart(period),
    periodEnd(period),
  );
  return ops.createVoucher({ ...plan.voucher });
}

export interface AgiPlan {
  calculation: PayrollCalculation;
  flags: AgiFlags;
  evidence: string[];
  xml: string;
}

/**
 * Build the AGI XML. When `detect` is set, the period's vouchers are read
 * (read-only) to decide the bilersättning / traktamente boxes; explicit flags
 * can only add a box, never remove one the bookkeeping shows.
 */
export async function planAgi(
  config: PayrollConfig,
  taxTable: TaxTable,
  input: PayrollRunInput,
  options: {
    flags?: AgiFlags;
    detect?: boolean;
    ops?: PayrollFortnoxOperations;
    createdAt?: string;
  },
): Promise<AgiPlan> {
  const calculation = calculatePayroll(config, taxTable, input);
  let flags: AgiFlags = { ...options.flags };
  let evidence: string[] = [];
  if (options.detect) {
    if (!options.ops) throw new Error('detect needs Fortnox operations');
    const result = await options.ops.getVouchers({
      fromDate: periodStart(input.period),
      toDate: periodEnd(input.period),
      limit: 200,
    });
    if (result.truncated || (result.errors ?? []).length > 0) {
      throw new PayrollInputError(
        'could not read every voucher of the period to detect allowances. Set the flags explicitly instead.',
      );
    }
    const detected = detectAllowanceFlags(config, result.vouchers);
    evidence = detected.evidence;
    flags = {
      mileageAllowance: Boolean(flags.mileageAllowance || detected.mileageAllowance),
      perDiem: Boolean(flags.perDiem || detected.perDiem),
    };
  }
  return {
    calculation,
    flags,
    evidence,
    xml: buildAgiXml(config, calculation, { ...flags, createdAt: options.createdAt }),
  };
}

export interface AgiPaymentPlan extends AgiPaymentVouchers {
  calculation: PayrollCalculation;
}

export function planAgiPayment(
  config: PayrollConfig,
  taxTable: TaxTable,
  input: PayrollRunInput,
  payment: AgiPaymentInput,
): AgiPaymentPlan {
  const calculation = calculatePayroll(config, taxTable, input);
  return { calculation, ...buildAgiPaymentVouchers(config, calculation, payment) };
}

/** Book the tax-account deposit and the AGI draw, each once per period. */
export async function commitAgiPayment(
  ops: PayrollFortnoxOperations,
  plan: AgiPaymentPlan,
): Promise<{ deposit: Record<string, unknown>; draw: Record<string, unknown> }> {
  const { period } = plan.calculation;
  const series = plan.deposit.VoucherSeries;
  const dates = [
    periodStart(period),
    plan.deposit.TransactionDate,
    plan.draw.TransactionDate,
  ].sort();
  const from = dates[0];
  const to = dates[dates.length - 1];
  await assertNotBooked(ops, series, agiDepositMarker(period), from, to);
  await assertNotBooked(ops, series, agiDrawMarker(period), from, to);
  const deposit = await ops.createVoucher({ ...plan.deposit });
  const draw = await ops.createVoucher({ ...plan.draw });
  return { deposit, draw };
}
