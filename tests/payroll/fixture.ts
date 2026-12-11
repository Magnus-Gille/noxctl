import type { PayrollConfig } from '../../src/payroll/config.js';

/** One fixed-width line in Skatteverket's monthly TXT layout. */
export function taxLine(
  kind: 'B' | '%',
  table: number,
  from: number,
  to: number | undefined,
  cols: number[],
): string {
  return (
    `30${kind}${String(table).padStart(2, '0')}` +
    String(from).padStart(7) +
    (to === undefined ? ' '.repeat(7) : String(to).padStart(7)) +
    cols.map((c) => String(c).padStart(5)).join('')
  );
}

/**
 * A synthetic, continuous monthly table (kronor rows to 80 000, then percent
 * rows). The 24 801–25 000 row of table 32 carries the real 2026 values from
 * Skatteverket's published table 32 so a test can pin the lookup to them.
 */
export function syntheticTaxTable(table = 32): string {
  const lines: string[] = [];
  let from = 1;
  while (from <= 80000) {
    const width = from <= 20000 ? 100 : 200;
    const to = from === 1 ? width : from + width - 1;
    let cols: number[];
    if (table === 32 && from === 24801) cols = [4484, 4381, 2006, 4484, 7066, 7066];
    else {
      const base = Math.floor(from * 0.18);
      cols = [
        base,
        base,
        Math.floor(base / 2),
        base,
        Math.floor(base * 1.5),
        Math.floor(base * 1.5),
      ];
    }
    lines.push(taxLine('B', table, from, to, cols));
    from = to + 1;
  }
  lines.push(taxLine('%', table, 80001, 82200, [32, 32, 28, 29, 38, 38]));
  lines.push(taxLine('%', table, 82201, undefined, [51, 51, 51, 44, 51, 51]));
  return lines.join('\r\n') + '\r\n';
}

/** Valid synthetic personnummer / orgnummer (Luhn-correct, not real people). */
export const PNR = '198001019994';
export const ORG = '5560000001';

export function rawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    employer: {
      orgNumber: '556000-0001',
      contact: { name: 'Test Testsson', phone: '070-0000000', email: 'lon@example.com' },
    },
    employee: {
      personalIdentityNumber: '19800101-9994',
      name: 'Test Testsson',
      specificationNumber: 1,
    },
    tax: { table: 32, column: 1 },
    employerContributionRates: { '2026': 0.3142 },
    accounts: { salary: 7210 },
    voucherSeries: 'L',
    ...overrides,
  };
}

export type { PayrollConfig };
