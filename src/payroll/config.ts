import fs from 'node:fs/promises';
import path from 'node:path';
import { configDir } from '../config-paths.js';
import { PayrollInputError, PayrollUnsupportedError } from './errors.js';

/**
 * Local payroll configuration. Holds personal data (personnummer), so it lives
 * only on the operator's machine (default `~/.fortnox-mcp/payroll.json`) and
 * is never sent anywhere except into the generated AGI file.
 *
 * Nothing that changes per year or per company is hard-coded: the tax table
 * and column, the employer-contribution rate per year, the salary account and
 * the voucher series must all be stated here.
 */
export interface PayrollAccounts {
  /** Salary cost account (BAS 7210 or 7220 — the operator decides). */
  salary: number;
  /** Personnel withholding tax liability (BAS 2710). */
  personalTax: number;
  /** Employer contribution liability (BAS 2730). */
  employerContributionsLiability: number;
  /** Employer contribution cost (BAS 7510). */
  employerContributionsCost: number;
  /** Bank account the net salary and the tax-account deposit leave from (BAS 1930). */
  bank: number;
  /** Skattekonto (BAS 1630). The AGI is drawn from here, never from the bank. */
  taxAccount: number;
}

export interface PayrollAllowanceAccounts {
  /** Accounts that mean "skattefri bilersättning" was paid (BAS 7331). */
  mileage: number[];
  /** Accounts that mean "skattefritt traktamente inom Sverige" was paid (BAS 7321). */
  perDiemDomestic: number[];
  /** Accounts that mean "skattefritt traktamente utom Sverige" was paid (BAS 7322). */
  perDiemAbroad: number[];
}

export interface PayrollContact {
  name: string;
  phone: string;
  email: string;
}

export interface PayrollConfig {
  schemaVersion: 1;
  employer: {
    /** Organisationsnummer, 10 digits (a hyphen is accepted and removed). */
    orgNumber: string;
    /** Contact person written into the AGI file (Kontaktperson). */
    contact: PayrollContact;
  };
  employee: {
    /** Personnummer, 12 digits YYYYMMDDNNNN (a hyphen is accepted and removed). */
    personalIdentityNumber: string;
    /** Name shown on the payslip. */
    name: string;
    /** AGI specifikationsnummer for this employee (stable between months). */
    specificationNumber: number;
  };
  tax: {
    /** Skattetabell number (e.g. 32), as on the employee's skattebesked. */
    table: number;
    /** Column 1–6 in the tax table, as on the skattebesked. */
    column: number;
  };
  /** Full employer-contribution rate per year, e.g. { "2026": 0.3142 }. */
  employerContributionRates: Record<string, number>;
  /** Optional path per year to the Skatteverket monthly tax-table file. */
  taxTableFiles?: Record<string, string>;
  accounts: PayrollAccounts;
  allowanceAccounts: PayrollAllowanceAccounts;
  /** Voucher series for salary and AGI-payment vouchers (e.g. "L"). */
  voucherSeries: string;
  /** AGI schema version written into the file, e.g. "1.1". */
  agiSchemaVersion: string;
}

const DEFAULT_ACCOUNTS: Omit<PayrollAccounts, 'salary'> = {
  personalTax: 2710,
  employerContributionsLiability: 2730,
  employerContributionsCost: 7510,
  bank: 1930,
  taxAccount: 1630,
};

const DEFAULT_ALLOWANCE_ACCOUNTS: PayrollAllowanceAccounts = {
  mileage: [7331],
  perDiemDomestic: [7321],
  perDiemAbroad: [7322],
};

export const DEFAULT_AGI_SCHEMA_VERSION = '1.1';

export function payrollConfigFile(): string {
  return path.join(configDir(), 'payroll.json');
}

export function defaultTaxTableFile(year: number): string {
  return path.join(configDir(), 'payroll', `skattetabell-manad-${year}.txt`);
}

/** Luhn check on a digit string (used for both personnummer and orgnummer). */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function normalizePersonalIdentityNumber(value: string): string {
  const digits = value.replace(/[-+\s]/g, '');
  if (!/^\d{12}$/.test(digits)) {
    throw new PayrollInputError(
      'employee.personalIdentityNumber must be 12 digits (YYYYMMDDNNNN). A 10-digit number is ambiguous about the century.',
    );
  }
  const month = Number(digits.slice(4, 6));
  const day = Number(digits.slice(6, 8));
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    // Samordningsnummer (day + 60) is a separate case we do not support.
    if (day > 60) {
      throw new PayrollUnsupportedError('samordningsnummer instead of personnummer.');
    }
    throw new PayrollInputError('employee.personalIdentityNumber has an invalid date part.');
  }
  if (!luhnValid(digits.slice(2))) {
    throw new PayrollInputError('employee.personalIdentityNumber fails the check digit.');
  }
  return digits;
}

export function normalizeOrgNumber(value: string): string {
  const digits = value.replace(/[-\s]/g, '');
  if (!/^\d{10}$/.test(digits)) {
    throw new PayrollInputError('employer.orgNumber must be 10 digits (NNNNNN-NNNN).');
  }
  if (Number(digits[2]) < 2) {
    // Third digit >= 2 marks a legal person. A sole trader reports under a
    // personnummer, which is a different AGI identity we do not support.
    throw new PayrollUnsupportedError('employer identified by personnummer (enskild firma).');
  }
  if (!luhnValid(digits)) {
    throw new PayrollInputError('employer.orgNumber fails the check digit.');
  }
  return digits;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new PayrollUnsupportedError(
        `unknown setting "${where}${key}". Payroll only supports the settings it documents; an unknown key may be a case (jämkning, SINK, förmåner ...) it would silently ignore.`,
      );
    }
  }
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PayrollInputError(`${name} is required (a non-empty string).`);
  }
  return value.trim();
}

function requireAccount(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1000 || value > 9999) {
    throw new PayrollInputError(`${name} must be a 4-digit account number.`);
  }
  return value;
}

function accountList(value: unknown, name: string): number[] {
  if (!Array.isArray(value)) throw new PayrollInputError(`${name} must be a list of accounts.`);
  return value.map((v, i) => requireAccount(v, `${name}[${i}]`));
}

/** Validate a parsed payroll.json. Unknown keys are refused, never ignored. */
export function validatePayrollConfig(raw: unknown): PayrollConfig {
  if (!isRecord(raw)) throw new PayrollInputError('the payroll config must be a JSON object.');
  rejectUnknownKeys(
    raw,
    [
      'schemaVersion',
      'employer',
      'employee',
      'employees',
      'tax',
      'employerContributionRates',
      'taxTableFiles',
      'accounts',
      'allowanceAccounts',
      'voucherSeries',
      'agiSchemaVersion',
    ],
    '',
  );
  if (raw.schemaVersion !== 1) throw new PayrollInputError('schemaVersion must be 1.');
  if (raw.employees !== undefined) {
    throw new PayrollUnsupportedError(
      'more than one employee. The config takes exactly one "employee" object.',
    );
  }

  if (!isRecord(raw.employer)) throw new PayrollInputError('employer is required.');
  rejectUnknownKeys(raw.employer, ['orgNumber', 'contact'], 'employer.');
  if (!isRecord(raw.employer.contact)) throw new PayrollInputError('employer.contact is required.');
  rejectUnknownKeys(raw.employer.contact, ['name', 'phone', 'email'], 'employer.contact.');

  if (!isRecord(raw.employee)) throw new PayrollInputError('employee is required.');
  rejectUnknownKeys(
    raw.employee,
    ['personalIdentityNumber', 'name', 'specificationNumber'],
    'employee.',
  );
  const specificationNumber = raw.employee.specificationNumber;
  if (
    typeof specificationNumber !== 'number' ||
    !Number.isInteger(specificationNumber) ||
    specificationNumber < 1 ||
    specificationNumber > 9_999_999_999
  ) {
    throw new PayrollInputError('employee.specificationNumber must be a positive integer.');
  }

  if (!isRecord(raw.tax)) throw new PayrollInputError('tax is required.');
  rejectUnknownKeys(raw.tax, ['table', 'column'], 'tax.');
  const { table, column } = raw.tax;
  if (typeof table !== 'number' || !Number.isInteger(table) || table < 1 || table > 99) {
    throw new PayrollInputError('tax.table must be the tax-table number from the skattebesked.');
  }
  if (typeof column !== 'number' || !Number.isInteger(column) || column < 1 || column > 6) {
    throw new PayrollInputError('tax.column must be 1–6.');
  }

  if (!isRecord(raw.employerContributionRates)) {
    throw new PayrollInputError('employerContributionRates is required, e.g. { "2026": 0.3142 }.');
  }
  const rates: Record<string, number> = {};
  for (const [year, rate] of Object.entries(raw.employerContributionRates)) {
    if (!/^\d{4}$/.test(year)) {
      throw new PayrollInputError(`employerContributionRates key "${year}" is not a year.`);
    }
    if (typeof rate !== 'number' || !(rate > 0 && rate < 1)) {
      throw new PayrollInputError(
        `employerContributionRates["${year}"] must be a fraction such as 0.3142.`,
      );
    }
    rates[year] = rate;
  }

  let taxTableFiles: Record<string, string> | undefined;
  if (raw.taxTableFiles !== undefined) {
    if (!isRecord(raw.taxTableFiles))
      throw new PayrollInputError('taxTableFiles must be an object.');
    taxTableFiles = {};
    for (const [year, file] of Object.entries(raw.taxTableFiles)) {
      taxTableFiles[year] = requireString(file, `taxTableFiles["${year}"]`);
    }
  }

  if (!isRecord(raw.accounts)) {
    throw new PayrollInputError('accounts is required (at least accounts.salary).');
  }
  rejectUnknownKeys(raw.accounts, ['salary', ...Object.keys(DEFAULT_ACCOUNTS)], 'accounts.');
  const accounts: PayrollAccounts = {
    salary: requireAccount(raw.accounts.salary, 'accounts.salary'),
    personalTax: DEFAULT_ACCOUNTS.personalTax,
    employerContributionsLiability: DEFAULT_ACCOUNTS.employerContributionsLiability,
    employerContributionsCost: DEFAULT_ACCOUNTS.employerContributionsCost,
    bank: DEFAULT_ACCOUNTS.bank,
    taxAccount: DEFAULT_ACCOUNTS.taxAccount,
  };
  for (const key of Object.keys(DEFAULT_ACCOUNTS) as (keyof typeof DEFAULT_ACCOUNTS)[]) {
    if (raw.accounts[key] !== undefined) {
      accounts[key] = requireAccount(raw.accounts[key], `accounts.${key}`);
    }
  }

  const allowanceAccounts: PayrollAllowanceAccounts = { ...DEFAULT_ALLOWANCE_ACCOUNTS };
  if (raw.allowanceAccounts !== undefined) {
    if (!isRecord(raw.allowanceAccounts)) {
      throw new PayrollInputError('allowanceAccounts must be an object.');
    }
    rejectUnknownKeys(
      raw.allowanceAccounts,
      ['mileage', 'perDiemDomestic', 'perDiemAbroad'],
      'allowanceAccounts.',
    );
    for (const key of ['mileage', 'perDiemDomestic', 'perDiemAbroad'] as const) {
      if (raw.allowanceAccounts[key] !== undefined) {
        allowanceAccounts[key] = accountList(
          raw.allowanceAccounts[key],
          `allowanceAccounts.${key}`,
        );
      }
    }
  }

  const voucherSeries = requireString(raw.voucherSeries, 'voucherSeries');
  if (!/^[A-Z0-9]{1,3}$/i.test(voucherSeries)) {
    throw new PayrollInputError('voucherSeries must be a Fortnox series code such as "L".');
  }

  let agiSchemaVersion = DEFAULT_AGI_SCHEMA_VERSION;
  if (raw.agiSchemaVersion !== undefined) {
    agiSchemaVersion = requireString(raw.agiSchemaVersion, 'agiSchemaVersion');
    if (!/^\d+\.\d+$/.test(agiSchemaVersion)) {
      throw new PayrollInputError('agiSchemaVersion must look like "1.1".');
    }
  }

  return {
    schemaVersion: 1,
    employer: {
      orgNumber: normalizeOrgNumber(requireString(raw.employer.orgNumber, 'employer.orgNumber')),
      contact: {
        name: requireString(raw.employer.contact.name, 'employer.contact.name'),
        phone: requireString(raw.employer.contact.phone, 'employer.contact.phone'),
        email: requireString(raw.employer.contact.email, 'employer.contact.email'),
      },
    },
    employee: {
      personalIdentityNumber: normalizePersonalIdentityNumber(
        requireString(raw.employee.personalIdentityNumber, 'employee.personalIdentityNumber'),
      ),
      name: requireString(raw.employee.name, 'employee.name'),
      specificationNumber,
    },
    tax: { table, column },
    employerContributionRates: rates,
    ...(taxTableFiles ? { taxTableFiles } : {}),
    accounts,
    allowanceAccounts,
    voucherSeries: voucherSeries.toUpperCase(),
    agiSchemaVersion,
  };
}

export async function loadPayrollConfig(
  file: string = payrollConfigFile(),
): Promise<PayrollConfig> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') {
      throw new PayrollInputError(
        `no payroll config at ${file}. Create it (see docs/payroll.md) or pass --config <file>.`,
      );
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new PayrollInputError(
      `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validatePayrollConfig(parsed);
}
