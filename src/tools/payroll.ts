import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { defaultFortnoxOperations, type FortnoxOperations } from '../operations/index.js';
import { loadPayrollConfig } from '../payroll/config.js';
import { parsePeriod } from '../payroll/calculate.js';
import {
  commitAgiPayment,
  commitPayrollRun,
  loadTaxTableFor,
  planAgi,
  planAgiPayment,
  planPayrollRun,
} from '../payroll/service.js';
import { textResponse } from '../tool-output.js';

const PeriodSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .describe('Löneperiod YYYY-MM (månaden lönen betalas ut, AGI-redovisningsperiod)');
const GrossSchema = z.number().int().positive().describe('Månadslön brutto i hela kronor');
const PaidOnSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .describe('Faktisk utbetalningsdag YYYY-MM-DD, inom perioden');

// Explicit refusals: the tool stops with an error when any of these is set,
// instead of computing a salary without them.
const UnsupportedInputs = {
  absence: z.number().optional().describe('Frånvaro denna period – stöds inte, ger hårt stopp'),
  sickPay: z.number().optional().describe('Sjuklön denna period – stöds inte, ger hårt stopp'),
  benefits: z.number().optional().describe('Förmåner denna period – stöds inte, ger hårt stopp'),
  oneTimeAmount: z
    .number()
    .optional()
    .describe('Engångsbelopp denna period – stöds inte, ger hårt stopp'),
};

const ConfigPathSchema = z
  .string()
  .optional()
  .describe('Sökväg till payroll.json (default ~/.fortnox-mcp/payroll.json)');

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/**
 * Payroll tools read a local config (personnummer) and a cached tax table, so
 * they are registered only on a local, not tenant-bound, server.
 */
export function registerPayrollTools(
  server: McpServer,
  operations: FortnoxOperations = defaultFortnoxOperations,
): void {
  server.tool(
    'fortnox_payroll_run',
    'Beräkna månadslön för den enda anställda (skattetabell, arbetsgivaravgift, netto) och bokför löneverifikatet i Fortnox. Förhandsgranskning som standard; bokföring kräver confirm: true. Samma period bokförs aldrig två gånger. Jämkning, SINK, frånvaro, sjuklön, förmåner och engångsbelopp stöds inte och ger hårt stopp.',
    {
      period: PeriodSchema,
      gross: GrossSchema,
      paidOn: PaidOnSchema,
      ...UnsupportedInputs,
      configPath: ConfigPathSchema,
      confirm: z.boolean().optional().describe('Bekräfta att löneverifikatet ska bokföras'),
      dryRun: z
        .boolean()
        .optional()
        .describe('Visa beräkning, verifikat och lönebesked utan att bokföra (standard)'),
    },
    async ({ confirm, dryRun, configPath, ...input }) => {
      const config = await loadPayrollConfig(configPath);
      const table = await loadTaxTableFor(config, parsePeriod(input.period).year);
      const plan = planPayrollRun(config, table, input);
      if (dryRun || !confirm) {
        return textResponse(
          `Förhandsgranskning – inget bokfört.\n\n${json({ calculation: plan.calculation, voucher: plan.voucher })}\n\n${plan.payslip}`,
        );
      }
      const created = await commitPayrollRun(operations, plan);
      return textResponse(
        `Löneverifikat bokfört: ${String(created.VoucherSeries ?? '')}${String(created.VoucherNumber ?? '')}\n\n${json({ calculation: plan.calculation, voucher: created })}\n\n${plan.payslip}`,
      );
    },
  );

  server.tool(
    'fortnox_payroll_agi',
    'Skapa XML för arbetsgivardeklaration på individnivå (AGI) för en period: huvuduppgift + individuppgift. Kryss för skattefri bilersättning och traktamente sätts med flaggor eller läses ur periodens verifikat (detectAllowances, endast läsning). Lämnas in manuellt via "Deklarera via fil" i Skatteverkets e-tjänst. Validera mot Skatteverkets testtjänst före första skarpa inlämning.',
    {
      period: PeriodSchema,
      gross: GrossSchema,
      paidOn: PaidOnSchema,
      ...UnsupportedInputs,
      mileageAllowance: z
        .boolean()
        .optional()
        .describe('Skattefri bilersättning har betalats ut under perioden (fältkod 050)'),
      perDiem: z
        .boolean()
        .optional()
        .describe('Skattefritt traktamente har betalats ut under perioden (fältkod 051)'),
      detectAllowances: z
        .boolean()
        .optional()
        .describe('Läs periodens verifikat och sätt kryssen utifrån konfigurerade konton'),
      configPath: ConfigPathSchema,
    },
    async ({ configPath, mileageAllowance, perDiem, detectAllowances, ...input }) => {
      const config = await loadPayrollConfig(configPath);
      const table = await loadTaxTableFor(config, parsePeriod(input.period).year);
      const plan = await planAgi(config, table, input, {
        flags: { mileageAllowance, perDiem },
        detect: detectAllowances,
        ops: operations,
      });
      const evidence = plan.evidence.length
        ? `\nUnderlag för kryss:\n- ${plan.evidence.join('\n- ')}\n`
        : '';
      return textResponse(
        `AGI ${input.period}: skatteavdrag ${plan.calculation.tax} kr, arbetsgivaravgift ${plan.calculation.employerContributions} kr.${evidence}\n\n${plan.xml}`,
      );
    },
  );

  server.tool(
    'fortnox_payroll_book_agi_payment',
    'Bokför betalningen av en periods AGI via skattekontot: inbetalning D1630/C1930 på betalningsdagen och dragning D2710+D2730/C1630 på förfallodagen (12:e, 17:e i januari och augusti, flyttad förbi helg; ange drawnOn vid helgdag). Förhandsgranskning som standard; bokföring kräver confirm: true. Bokförs aldrig två gånger för samma period.',
    {
      period: PeriodSchema,
      gross: GrossSchema.describe('Periodens bruttolön (för att räkna fram skatt och avgift)'),
      salaryPaidOn: PaidOnSchema.describe('Lönens utbetalningsdag YYYY-MM-DD'),
      paidOn: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Dag då pengarna sattes in på skattekontot från banken'),
      amount: z.number().int().positive().describe('Insatt belopp i hela kronor'),
      drawnOn: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Dag då AGI drogs från skattekontot (default förfallodagen)'),
      configPath: ConfigPathSchema,
      confirm: z.boolean().optional().describe('Bekräfta att verifikaten ska bokföras'),
      dryRun: z.boolean().optional().describe('Visa verifikaten utan att bokföra (standard)'),
    },
    async ({
      confirm,
      dryRun,
      configPath,
      period,
      gross,
      salaryPaidOn,
      paidOn,
      amount,
      drawnOn,
    }) => {
      const config = await loadPayrollConfig(configPath);
      const table = await loadTaxTableFor(config, parsePeriod(period).year);
      const plan = planAgiPayment(
        config,
        table,
        { period, gross, paidOn: salaryPaidOn },
        { paidOn, amount, drawnOn },
      );
      const note =
        plan.difference === 0
          ? ''
          : `\nOBS: insatt belopp skiljer sig från dragningen med ${plan.difference} kr; mellanskillnaden ligger kvar på ${config.accounts.taxAccount}.\n`;
      if (dryRun || !confirm) {
        return textResponse(
          `Förhandsgranskning – inget bokfört.${note}\n\n${json({ deposit: plan.deposit, draw: plan.draw })}`,
        );
      }
      const created = await commitAgiPayment(operations, plan);
      return textResponse(`AGI-betalning bokförd.${note}\n\n${json(created)}`);
    },
  );
}
