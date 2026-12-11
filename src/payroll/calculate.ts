import type { PayrollConfig } from './config.js';
import { PayrollInputError, PayrollUnsupportedError } from './errors.js';
import { lookupMonthlyTax, type TaxTable } from './tax-table.js';

/**
 * Inputs that payroll deliberately refuses. They exist as explicit options so
 * that a caller who has such a month gets a hard stop, not a silently wrong
 * calculation that leaves them out.
 */
export interface PayrollUnsupportedInputs {
  /** Frånvaro (days or amount) this period. */
  absence?: number;
  /** Sjuklön this period. */
  sickPay?: number;
  /** Förmåner (taxable benefits) this period. */
  benefits?: number;
  /** Engångsbelopp (bonus, retroactive pay ...) this period. */
  oneTimeAmount?: number;
  /** Jämkning on the skattebesked. */
  adjustment?: boolean;
  /** SINK (särskild inkomstskatt för utomlands bosatta). */
  sink?: boolean;
}

export interface PayrollRunInput extends PayrollUnsupportedInputs {
  /** YYYY-MM: the month the salary is paid (AGI redovisningsperiod). */
  period: string;
  /** Monthly gross salary in whole kronor. */
  gross: number;
  /** Actual payout date, YYYY-MM-DD, inside `period`. */
  paidOn: string;
}

export interface PayrollCalculation {
  period: string;
  year: number;
  paidOn: string;
  gross: number;
  /** Preliminary tax withheld (whole kronor, from the tax table). */
  tax: number;
  net: number;
  employerContributionRate: number;
  /** Employer contributions in whole kronor (öre dropped). */
  employerContributions: number;
  taxTable: number;
  taxColumn: number;
}

const PERIOD = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parsePeriod(period: string): { year: number; month: number } {
  const m = PERIOD.exec(period);
  if (!m) throw new PayrollInputError(`period must be YYYY-MM, got "${period}".`);
  return { year: Number(m[1]), month: Number(m[2]) };
}

export function assertIsoDate(value: string, name: string): string {
  const m = DATE.exec(value);
  if (!m) throw new PayrollInputError(`${name} must be YYYY-MM-DD, got "${value}".`);
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new PayrollInputError(`${name} "${value}" is not a real date.`);
  }
  return value;
}

/** Last day of a YYYY-MM period as YYYY-MM-DD. */
export function periodEnd(period: string): string {
  const { year, month } = parsePeriod(period);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${period}-${String(last).padStart(2, '0')}`;
}

export function periodStart(period: string): string {
  parsePeriod(period);
  return `${period}-01`;
}

function assertSupported(input: PayrollUnsupportedInputs): void {
  const refused: string[] = [];
  if (input.absence) refused.push('frånvaro');
  if (input.sickPay) refused.push('sjuklön');
  if (input.benefits) refused.push('förmåner');
  if (input.oneTimeAmount) refused.push('engångsbelopp');
  if (input.adjustment) refused.push('jämkning');
  if (input.sink) refused.push('SINK');
  if (refused.length > 0) {
    throw new PayrollUnsupportedError(
      `${refused.join(', ')}. Run this month in another payroll system or by hand.`,
    );
  }
}

/**
 * The standard employer-contribution rate only applies to employees who are
 * neither young (temporarily reduced rates) nor old (only ålderspensionsavgift,
 * or nothing). Tax-table column 1 likewise assumes under 66 at the start of
 * the year. We accept 24-64 at the start of the year and stop otherwise.
 */
function assertStandardAge(personalIdentityNumber: string, year: number): void {
  const birthYear = Number(personalIdentityNumber.slice(0, 4));
  const ageAtStartOfYear = year - birthYear - 1;
  if (ageAtStartOfYear < 24 || ageAtStartOfYear >= 65) {
    throw new PayrollUnsupportedError(
      `an employee aged about ${ageAtStartOfYear} at the start of ${year}: reduced employer-contribution rates and other tax columns are not handled.`,
    );
  }
}

export function calculatePayroll(
  config: PayrollConfig,
  taxTable: TaxTable,
  input: PayrollRunInput,
): PayrollCalculation {
  assertSupported(input);
  const { year } = parsePeriod(input.period);
  assertIsoDate(input.paidOn, 'paid-on');
  if (!input.paidOn.startsWith(`${input.period}-`)) {
    throw new PayrollInputError(
      `paid-on ${input.paidOn} is outside period ${input.period}. The AGI period is the month the salary is paid.`,
    );
  }
  if (!Number.isInteger(input.gross) || input.gross < 1) {
    throw new PayrollInputError('gross must be a whole number of kronor.');
  }
  if (config.tax.column !== 1) {
    throw new PayrollUnsupportedError(
      `tax column ${config.tax.column}. Only column 1 (salary, under 66) is supported.`,
    );
  }
  assertStandardAge(config.employee.personalIdentityNumber, year);

  const rate = config.employerContributionRates[String(year)];
  if (rate === undefined) {
    throw new PayrollInputError(
      `no employer-contribution rate for ${year} in the config (employerContributionRates["${year}"]). Check the rate for the year and add it.`,
    );
  }

  const tax = lookupMonthlyTax(taxTable, config.tax.table, config.tax.column, input.gross);
  // Integer arithmetic on the rate in millionths, so 25 000 × 0.3142 is exactly 7 855.
  const rateMillionths = Math.round(rate * 1_000_000);
  const employerContributions = Math.floor((input.gross * rateMillionths) / 1_000_000);

  return {
    period: input.period,
    year,
    paidOn: input.paidOn,
    gross: input.gross,
    tax,
    net: input.gross - tax,
    employerContributionRate: rate,
    employerContributions,
    taxTable: config.tax.table,
    taxColumn: config.tax.column,
  };
}
