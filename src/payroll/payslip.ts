import type { PayrollConfig } from './config.js';
import type { PayrollCalculation } from './calculate.js';

function kr(amount: number): string {
  // Swedish grouping with a no-break space, e.g. "25 000 kr".
  return `${String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0')} kr`;
}

/** Markdown payslip (lönebesked) for one period. Holds personal data: keep it local. */
export function renderPayslip(config: PayrollConfig, calc: PayrollCalculation): string {
  const pnr = config.employee.personalIdentityNumber;
  const maskedPnr = `${pnr.slice(0, 8)}-${pnr.slice(8)}`;
  const org = config.employer.orgNumber;
  return [
    `# Lönebesked ${calc.period}`,
    '',
    `| | |`,
    `|---|---|`,
    `| Arbetsgivare (org.nr) | ${org.slice(0, 6)}-${org.slice(6)} |`,
    `| Anställd | ${config.employee.name} |`,
    `| Personnummer | ${maskedPnr} |`,
    `| Utbetalningsdag | ${calc.paidOn} |`,
    `| Skattetabell / kolumn | ${calc.taxTable} / ${calc.taxColumn} |`,
    '',
    '| Post | Belopp |',
    '|---|---:|',
    `| Månadslön (brutto) | ${kr(calc.gross)} |`,
    `| Preliminärskatt | −${kr(calc.tax)} |`,
    `| **Att utbetala (netto)** | **${kr(calc.net)}** |`,
    '',
    `Arbetsgivaravgift (betalas av arbetsgivaren, ${(calc.employerContributionRate * 100).toFixed(2).replace('.', ',')} %): ${kr(calc.employerContributions)}.`,
    '',
    '_Skapat med noxctl payroll._',
    '',
  ].join('\n');
}
