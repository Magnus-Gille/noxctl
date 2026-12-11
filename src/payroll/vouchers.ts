import type { PayrollConfig } from './config.js';
import type { PayrollCalculation } from './calculate.js';
import { assertIsoDate, parsePeriod } from './calculate.js';
import { PayrollInputError } from './errors.js';

export interface PayrollVoucherRow {
  Account: number;
  Debit: number;
  Credit: number;
  TransactionInformation?: string;
}

export interface PayrollVoucher {
  Description: string;
  TransactionDate: string;
  VoucherSeries: string;
  VoucherRows: PayrollVoucherRow[];
}

/**
 * Every voucher payroll books carries a marker in its description. The marker
 * is what makes booking idempotent: before booking, the series is searched for
 * it, and a period that already has it is refused.
 */
export function salaryMarker(period: string): string {
  return `noxctl payroll ${period} lön`;
}

export function agiDepositMarker(period: string): string {
  return `noxctl payroll ${period} AGI-inbetalning`;
}

export function agiDrawMarker(period: string): string {
  return `noxctl payroll ${period} AGI-dragning`;
}

function row(account: number, debit: number, credit: number, info?: string): PayrollVoucherRow {
  return {
    Account: account,
    Debit: debit,
    Credit: credit,
    ...(info ? { TransactionInformation: info } : {}),
  };
}

export function assertBalanced(voucher: PayrollVoucher): void {
  const debit = voucher.VoucherRows.reduce((s, r) => s + r.Debit, 0);
  const credit = voucher.VoucherRows.reduce((s, r) => s + r.Credit, 0);
  if (debit !== credit) {
    throw new Error(
      `Internal error: voucher "${voucher.Description}" does not balance (${debit} ≠ ${credit}).`,
    );
  }
}

/**
 * The salary voucher, dated the actual payout day:
 *
 *   D salary cost   gross     C 2710  tax      C 1930  net
 *   D 7510          contrib.  C 2730  contrib.
 *
 * The AGI is not paid from the bank here; it is settled through the tax
 * account by {@link buildAgiPaymentVouchers}, so no correction is needed.
 */
export function buildSalaryVoucher(
  config: PayrollConfig,
  calc: PayrollCalculation,
): PayrollVoucher {
  const a = config.accounts;
  const voucher: PayrollVoucher = {
    Description: `Lön ${calc.period} (${salaryMarker(calc.period)})`,
    TransactionDate: calc.paidOn,
    VoucherSeries: config.voucherSeries,
    VoucherRows: [
      row(a.salary, calc.gross, 0, `Bruttolön ${calc.period}`),
      row(a.personalTax, 0, calc.tax, `Preliminärskatt ${calc.period}`),
      row(a.bank, 0, calc.net, `Nettolön ${calc.period}`),
      row(
        a.employerContributionsCost,
        calc.employerContributions,
        0,
        `Arbetsgivaravgift ${calc.period}`,
      ),
      row(
        a.employerContributionsLiability,
        0,
        calc.employerContributions,
        `Arbetsgivaravgift ${calc.period}`,
      ),
    ].filter((r) => r.Debit !== 0 || r.Credit !== 0),
  };
  assertBalanced(voucher);
  return voucher;
}

/**
 * Default date the AGI is drawn from the tax account: the 12th of the month
 * after the period, the 17th in January and August, moved past a weekend.
 * Public holidays are NOT considered; pass the real date when it differs.
 */
export function defaultAgiDrawDate(period: string): string {
  const { year, month } = parsePeriod(period);
  const due = new Date(Date.UTC(year, month, 1)); // first day of the following month
  const dueMonth = due.getUTCMonth() + 1;
  due.setUTCDate(dueMonth === 1 || dueMonth === 8 ? 17 : 12);
  while (due.getUTCDay() === 0 || due.getUTCDay() === 6) due.setUTCDate(due.getUTCDate() + 1);
  return due.toISOString().slice(0, 10);
}

export interface AgiPaymentInput {
  /** Date the money left the bank for the tax account. */
  paidOn: string;
  /** Amount deposited to the tax account (whole kronor). */
  amount: number;
  /** Date the AGI was drawn from the tax account (default {@link defaultAgiDrawDate}). */
  drawnOn?: string;
}

export interface AgiPaymentVouchers {
  deposit: PayrollVoucher;
  draw: PayrollVoucher;
  /** Tax + contributions the AGI draws for the period. */
  drawnAmount: number;
  /** Deposit minus drawn amount; non-zero stays on the tax account (1630). */
  difference: number;
}

/**
 * The two tax-account vouchers for one AGI period:
 *
 *   deposit (paid-on):  D 1630 / C 1930            the amount sent from the bank
 *   draw    (drawn-on): D 2710 + D 2730 / C 1630   exactly tax + contributions
 */
export function buildAgiPaymentVouchers(
  config: PayrollConfig,
  calc: PayrollCalculation,
  input: AgiPaymentInput,
): AgiPaymentVouchers {
  const a = config.accounts;
  assertIsoDate(input.paidOn, 'paid-on');
  if (!Number.isInteger(input.amount) || input.amount < 1) {
    throw new PayrollInputError('amount must be a whole number of kronor.');
  }
  const drawnOn = assertIsoDate(input.drawnOn ?? defaultAgiDrawDate(calc.period), 'drawn-on');
  if (drawnOn.slice(0, 7) <= calc.period) {
    throw new PayrollInputError(`drawn-on ${drawnOn} must be after period ${calc.period}.`);
  }
  const drawnAmount = calc.tax + calc.employerContributions;
  const deposit: PayrollVoucher = {
    Description: `Inbetalning skattekonto AGI ${calc.period} (${agiDepositMarker(calc.period)})`,
    TransactionDate: input.paidOn,
    VoucherSeries: config.voucherSeries,
    VoucherRows: [row(a.taxAccount, input.amount, 0), row(a.bank, 0, input.amount)],
  };
  const draw: PayrollVoucher = {
    Description: `Dragning skattekonto AGI ${calc.period} (${agiDrawMarker(calc.period)})`,
    TransactionDate: drawnOn,
    VoucherSeries: config.voucherSeries,
    VoucherRows: [
      row(a.personalTax, calc.tax, 0, `Preliminärskatt ${calc.period}`),
      row(
        a.employerContributionsLiability,
        calc.employerContributions,
        0,
        `Arbetsgivaravgift ${calc.period}`,
      ),
      row(a.taxAccount, 0, drawnAmount),
    ].filter((r) => r.Debit !== 0 || r.Credit !== 0),
  };
  assertBalanced(deposit);
  assertBalanced(draw);
  return { deposit, draw, drawnAmount, difference: input.amount - drawnAmount };
}
