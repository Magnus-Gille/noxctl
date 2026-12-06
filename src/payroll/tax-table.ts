import fs from 'node:fs/promises';
import { PayrollInputError, PayrollUnsupportedError } from './errors.js';

/**
 * Skatteverket's monthly tax tables ("Allmänna tabeller, månad", the TXT file
 * on skatteverket.se → Skattetabeller → Specialversioner för programföretag).
 *
 * Fixed-width lines, no header (layout observed in the 2026 file):
 *
 *   pos  1-5   code: "30B" + table number for kronor rows, "30%" + table for percent rows
 *   pos  6-12  income from (right-aligned)
 *   pos 13-19  income to   (right-aligned, blank on the open-ended last row)
 *   pos 20-49  columns 1-6, five characters each (right-aligned)
 *
 * Values that fill all five characters touch each other ("65931003610036"),
 * so the line must be cut by position, never split on whitespace.
 */
export interface TaxTableRow {
  table: number;
  /** "kronor" rows give the tax amount; "percent" rows give a percentage. */
  kind: 'kronor' | 'percent';
  incomeFrom: number;
  /** Undefined on the open-ended last percent row. */
  incomeTo?: number;
  /** Columns 1-6. */
  columns: [number, number, number, number, number, number];
}

export interface TaxTable {
  rows: TaxTableRow[];
}

function field(line: string, start: number, end: number): string {
  return line.slice(start - 1, end).trim();
}

function toInt(text: string, what: string, lineNo: number): number {
  if (!/^\d+$/.test(text)) {
    throw new PayrollInputError(`tax table line ${lineNo}: ${what} "${text}" is not a number.`);
  }
  return Number(text);
}

export function parseTaxTable(text: string): TaxTable {
  const rows: TaxTableRow[] = [];
  // Skatteverket's file starts with a UTF-8 BOM. Read as latin1 (the file is
  // otherwise ASCII) it arrives as the three characters U+00EF U+00BB U+00BF.
  const lines = text.replace(/^(\u{FEFF}|\u00EF\u00BB\u00BF)/u, '').split(/\r?\n/);
  lines.forEach((raw, index) => {
    const lineNo = index + 1;
    const line = raw.replace(/\s+$/, '');
    if (line === '') return;
    const match = /^30([B%])(\d{2})/.exec(line);
    if (!match) {
      throw new PayrollInputError(
        `tax table line ${lineNo} does not start with a monthly code (30B<nn> or 30%<nn>). Is this the monthly TXT file?`,
      );
    }
    if (line.length > 49) {
      throw new PayrollInputError(`tax table line ${lineNo} is longer than 49 characters.`);
    }
    const padded = line.padEnd(49, ' ');
    const toText = field(padded, 13, 19);
    const columns = [20, 25, 30, 35, 40, 45].map((start, i) =>
      toInt(field(padded, start, start + 4), `column ${i + 1}`, lineNo),
    ) as TaxTableRow['columns'];
    rows.push({
      table: Number(match[2]),
      kind: match[1] === 'B' ? 'kronor' : 'percent',
      incomeFrom: toInt(field(padded, 6, 12), 'income from', lineNo),
      ...(toText === '' ? {} : { incomeTo: toInt(toText, 'income to', lineNo) }),
      columns,
    });
  });
  if (rows.length === 0) throw new PayrollInputError('the tax table file is empty.');
  return { rows };
}

export async function readTaxTableFile(file: string): Promise<TaxTable> {
  let text: string;
  try {
    text = await fs.readFile(file, 'latin1');
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') {
      throw new PayrollInputError(
        `tax table file ${file} not found. Download "Allmänna tabeller, månadslön (txt)" from skatteverket.se and run "noxctl payroll tax-table import <file> --year <year>".`,
      );
    }
    throw err;
  }
  return parseTaxTable(text);
}

/**
 * Check that the rows for one table cover 1 kr upwards without gaps or
 * overlaps. A table that fails this is refused rather than half-used.
 */
export function assertTableContinuous(table: TaxTable, tableNumber: number): TaxTableRow[] {
  const rows = table.rows
    .filter((r) => r.table === tableNumber)
    .sort((a, b) => a.incomeFrom - b.incomeFrom);
  if (rows.length === 0) {
    throw new PayrollInputError(`tax table ${tableNumber} is not in the tax table file.`);
  }
  let expectedFrom = rows[0].incomeFrom;
  if (expectedFrom > 1) {
    throw new PayrollInputError(`tax table ${tableNumber} does not start at 1 kr.`);
  }
  for (const [i, row] of rows.entries()) {
    if (row.incomeFrom !== expectedFrom) {
      throw new PayrollInputError(
        `tax table ${tableNumber} has a gap or overlap at ${row.incomeFrom} kr (expected ${expectedFrom}).`,
      );
    }
    if (row.incomeTo === undefined) {
      if (i !== rows.length - 1) {
        throw new PayrollInputError(
          `tax table ${tableNumber} has an open-ended row before the end.`,
        );
      }
      break;
    }
    if (row.incomeTo < row.incomeFrom) {
      throw new PayrollInputError(`tax table ${tableNumber} has a row ending before it starts.`);
    }
    expectedFrom = row.incomeTo + 1;
  }
  return rows;
}

/**
 * Preliminary tax in whole kronor for a monthly cash salary.
 *
 * Only kronor rows are supported. Above them Skatteverket gives a percentage
 * instead (monthly salaries over 80 000 kr in 2026); that case is stopped, in
 * line with "rather stop than produce a wrong number".
 */
export function lookupMonthlyTax(
  table: TaxTable,
  tableNumber: number,
  column: number,
  grossSalary: number,
): number {
  if (!Number.isInteger(column) || column < 1 || column > 6) {
    throw new PayrollInputError('tax column must be 1–6.');
  }
  if (!Number.isInteger(grossSalary) || grossSalary < 1) {
    throw new PayrollInputError('gross salary must be a whole number of kronor, at least 1.');
  }
  const rows = assertTableContinuous(table, tableNumber);
  const row = rows.find(
    (r) => grossSalary >= r.incomeFrom && (r.incomeTo === undefined || grossSalary <= r.incomeTo),
  );
  if (!row) {
    throw new PayrollInputError(`no row in tax table ${tableNumber} covers ${grossSalary} kr.`);
  }
  if (row.kind !== 'kronor') {
    throw new PayrollUnsupportedError(
      `a monthly salary of ${grossSalary} kr falls in the percentage part of tax table ${tableNumber}.`,
    );
  }
  return row.columns[column - 1];
}
