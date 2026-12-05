import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { setResolvedProfile } from './auth.js';
import { DEFAULT_PROFILE, InvalidProfileNameError } from './profile-name.js';
import { readActivePointerOutcome, resolveProfile, type ResolvedProfile } from './profiles.js';
import type { FortnoxTransport } from './fortnox-client.js';
import { VERSION } from './version.js';
import { createFortnoxOperations, defaultFortnoxOperations } from './operations/index.js';
import { registerCustomerTools } from './tools/customers.js';
import { localInvoiceSendDefaults, registerInvoiceTools } from './tools/invoices.js';
import { registerBookkeepingTools } from './tools/bookkeeping.js';
import { registerTaxTools } from './tools/tax.js';
import { registerCompanyTools } from './tools/company.js';
import { registerArticleTools } from './tools/articles.js';
import { registerSupplierTools } from './tools/suppliers.js';
import { registerSupplierInvoiceTools } from './tools/supplier-invoices.js';
import { registerNoxFinansInvoiceTools } from './tools/noxfinans-invoices.js';
import { registerFinancialReportTools } from './tools/financial-reports.js';
import { registerGeneralLedgerTools } from './tools/general-ledger.js';
import { registerStatusTools } from './tools/status.js';
import { registerInvoicePaymentTools } from './tools/invoice-payments.js';
import { registerSupplierInvoicePaymentTools } from './tools/supplier-invoice-payments.js';
import { registerOfferTools } from './tools/offers.js';
import { registerOrderTools } from './tools/orders.js';
import { registerProjectTools } from './tools/projects.js';
import { registerCostCenterTools } from './tools/costcenters.js';
import { registerTaxReductionTools } from './tools/taxreductions.js';
import { registerPriceListTools } from './tools/pricelists.js';
import { registerFinancialYearTools } from './tools/financial-years.js';
import { registerContractTools } from './tools/contracts.js';
import { registerRecurringTools } from './tools/recurrings.js';
import { registerAnalyticsTools } from './tools/analytics.js';
import { registerEmployeeTools } from './tools/employees.js';
import { registerSalaryTransactionTools } from './tools/salarytransactions.js';
import { registerPayrollTools } from './tools/payroll.js';
import { registerAttendanceTransactionTools } from './tools/attendancetransactions.js';
import { registerAbsenceTransactionTools } from './tools/absencetransactions.js';
import { registerScheduleTimeTools } from './tools/scheduletimes.js';
import { registerReferenceDataTools } from './tools/reference-data.js';
import { registerAccrualTools } from './tools/accruals.js';
import { registerFileTools } from './tools/files.js';
import { createStrictMcpServer } from './strict-mcp-server.js';
import { registerCapabilityResource } from './capability-resource.js';
import { InvalidReadOnlyEnvError, parseReadOnlyEnv, READ_ONLY_ENV } from './read-only-mode.js';
import type { OperationObserver } from './shadow/types.js';
import { registerShadowStatusTool } from './tools/shadow.js';

export { setDefaultOperationObserver } from './operations/index.js';
export type { OperationObserver } from './shadow/types.js';

export interface CreateServerOptions {
  /** Host-authorized transport for exactly one tenant context. */
  transport?: FortnoxTransport;
  /** Host-owned observer, allowed only with an explicit tenant transport. */
  observer?: OperationObserver;
  /** Register only tools that cannot change Fortnox data. */
  readOnly?: boolean;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  if (options.observer && !options.transport) {
    throw new Error('An operation observer requires an explicit tenant-bound transport.');
  }
  const readOnly = options.readOnly === true;
  const server = createStrictMcpServer(
    {
      name: 'fortnox-mcp',
      version: VERSION,
    },
    { readOnly },
  );
  const operations = options.transport
    ? createFortnoxOperations(options.transport, options.observer)
    : defaultFortnoxOperations;

  registerCustomerTools(server, operations);
  // Local per-profile send defaults are host state: only a local (not
  // tenant-bound) server may apply them.
  registerInvoiceTools(
    server,
    operations,
    options.transport ? {} : { sendDefaults: localInvoiceSendDefaults },
  );
  registerNoxFinansInvoiceTools(server, operations);
  registerBookkeepingTools(server, operations);
  registerTaxTools(server, operations);
  registerCompanyTools(server, operations);
  registerArticleTools(server, operations);
  registerSupplierTools(server, operations);
  registerSupplierInvoiceTools(server, operations);
  registerFinancialReportTools(server, operations);
  registerGeneralLedgerTools(server, operations);
  // The status tool inspects this process's local profile/keychain. It remains
  // useful for local stdio sessions but must not expose host state in an
  // embedded tenant-bound server.
  if (!options.transport) registerStatusTools(server);
  registerInvoicePaymentTools(server, operations);
  registerSupplierInvoicePaymentTools(server, operations);
  registerOfferTools(server, operations);
  registerOrderTools(server, operations);
  registerProjectTools(server, operations);
  registerCostCenterTools(server, operations);
  registerTaxReductionTools(server, operations);
  registerPriceListTools(server, operations);
  registerFinancialYearTools(server, operations);
  registerContractTools(server, operations);
  registerRecurringTools(server, operations);
  registerAnalyticsTools(server, operations);
  registerEmployeeTools(server, operations);
  registerSalaryTransactionTools(server, operations);
  // Payroll reads a local config (personnummer) and tax-table cache: host
  // state, so only a local (not tenant-bound) server registers it.
  if (!options.transport) registerPayrollTools(server, operations);
  registerAttendanceTransactionTools(server, operations);
  registerAbsenceTransactionTools(server, operations);
  registerScheduleTimeTools(server, operations);
  registerReferenceDataTools(server, operations);
  registerAccrualTools(server, operations);
  registerFileTools(server, operations);
  registerCapabilityResource(server, { readOnly });
  if (options.observer) registerShadowStatusTool(server, options.observer);

  return server;
}

export interface StartMcpServerOptions {
  /**
   * When provided, binds the MCP session to this profile directly (skipping
   * env/pointer resolution). The CLI `serve` action passes the profile it
   * already resolved via its preAction hook so a `--profile` flag isn't lost.
   */
  profile?: string;
  /**
   * Expose only tools that cannot change Fortnox data. This flag can only turn
   * read-only mode on; NOXCTL_READ_ONLY is honored too, and an invalid value
   * fails startup.
   */
  readOnly?: boolean;
}

// Thrown by resolveStartupProfile when the profile cannot be resolved
// unambiguously (corrupt/unreadable pointer with no env override, or an
// invalid env var). startMcpServer translates this into a stderr-logged
// non-zero exit so tests can observe it without terminating the test runner.
export class StartupProfileError extends Error {
  constructor(
    public readonly code:
      'invalid-pointer-content' | 'pointer-read-error' | 'pointer-timeout' | 'invalid-env',
    message: string,
  ) {
    super(message);
    this.name = 'StartupProfileError';
  }
}

// Resolves the startup profile from env + active pointer. Mirrors the CLI
// preAction precedence minus the flag (no Commander context at direct-run
// entry). Pointer faults fail closed when no env override is present —
// silently binding to `default` could route requests to the wrong tenant.
async function resolveStartupProfileInfo(): Promise<ResolvedProfile> {
  const env = process.env['NOXCTL_PROFILE'] ?? undefined;
  const outcome = await readActivePointerOutcome({ timeoutMs: 2000 });

  if (outcome.kind !== 'valid' && outcome.kind !== 'missing') {
    const desc =
      outcome.kind === 'invalid-content'
        ? `contains an invalid profile name: "${outcome.raw}"`
        : outcome.kind === 'read-error'
          ? `could not be read (${outcome.error.message})`
          : 'read timed out';
    if (!env) {
      throw new StartupProfileError(
        outcome.kind === 'invalid-content'
          ? 'invalid-pointer-content'
          : outcome.kind === 'read-error'
            ? 'pointer-read-error'
            : 'pointer-timeout',
        `Active profile pointer ${desc}. Refusing to start MCP server with ambiguous profile. Run \`noxctl doctor\` or set NOXCTL_PROFILE explicitly.`,
      );
    }
    process.stderr.write(
      `[warning: active-profile pointer ${desc}; using NOXCTL_PROFILE instead]\n`,
    );
  }

  const pointer = outcome.kind === 'valid' ? outcome.name : null;
  try {
    return resolveProfile({ env, pointer });
  } catch (err) {
    if (err instanceof InvalidProfileNameError) {
      throw new StartupProfileError('invalid-env', err.message);
    }
    throw err;
  }
}

export async function resolveStartupProfile(): Promise<string> {
  return (await resolveStartupProfileInfo()).name;
}

// Extracted from startMcpServer so tests can exercise profile binding without
// spinning up the stdio transport (which blocks on stdin).
export async function bindStartupProfile(options: StartMcpServerOptions = {}): Promise<string> {
  const info = options.profile
    ? { name: options.profile, source: 'flag' as const }
    : await resolveStartupProfileInfo();
  const profile = info.name;
  setResolvedProfile(profile, info.source);
  if (profile.toLowerCase() !== DEFAULT_PROFILE) {
    process.stderr.write(`[profile: ${profile}]\n`);
  }
  return profile;
}

export async function startMcpServer(options: StartMcpServerOptions = {}): Promise<void> {
  let readOnly: boolean;
  try {
    // Parse the env var even when the flag is set, so a typo always fails closed.
    const envReadOnly = parseReadOnlyEnv(process.env[READ_ONLY_ENV]);
    readOnly = options.readOnly === true || envReadOnly;
    await bindStartupProfile(options);
  } catch (err) {
    if (err instanceof StartupProfileError || err instanceof InvalidReadOnlyEnvError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(2);
      return;
    }
    throw err;
  }
  if (readOnly) {
    process.stderr.write(
      '[read-only: tools that can change Fortnox data or write local files are not registered]\n',
    );
  }
  const server = createServer({ readOnly });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Auto-start when run directly (backward compat: `node dist/index.js`)
const isDirectRun =
  import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/index.js');

if (isDirectRun) {
  startMcpServer().catch((err) => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}
