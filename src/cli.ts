#!/usr/bin/env node

import { Command, Option } from 'commander';
import { configureCliHelp } from './cli-help.js';
import { parsePositiveInteger, parseVoucherReference } from './cli-validators.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import {
  isJsonMode,
  outputList,
  outputDetail,
  outputConfirmation,
  formatTaxReport,
  formatFinancialReport,
  errorEnvelope,
} from './formatter.js';
import {
  readActivePointer,
  readActivePointerOutcome,
  writeActivePointer,
  deleteActivePointer,
  readProfileIndex,
  resolveProfile,
  type ResolvedProfile,
} from './profiles.js';
import { setResolvedProfile } from './auth.js';
import { applyPeriod } from './date-periods.js';
import { DEFAULT_PROFILE, InvalidProfileNameError } from './profile-name.js';
import { formatMissingProfileGuidance, shouldShowProfileBanner } from './profile-suggestions.js';
import { VERSION } from './version.js';
import { formatVoucherAttachmentOverview, formatVouchersWithRows } from './voucher-text.js';
import { defaultFortnoxOperations } from './operations/index.js';
import { prepareAccrualFields } from './operations/accruals.js';
import { normalizeContractPayload } from './operations/contracts.js';
import {
  invoiceListColumns,
  invoiceDetailColumns,
  invoiceConfirmColumns,
  noxFinansInvoiceColumns,
  invoiceAttachmentColumns,
  invoiceAttachmentListColumns,
  customerListColumns,
  customerDetailColumns,
  voucherListColumns,
  voucherDetailColumns,
  voucherRowColumns,
  accountListColumns,
  companyDetailColumns,
  articleListColumns,
  articleDetailColumns,
  bundlePriceColumns,
  bundlePriceLines,
  supplierListColumns,
  supplierDetailColumns,
  supplierInvoiceListColumns,
  supplierInvoiceDetailColumns,
  supplierInvoiceConfirmColumns,
  supplierInvoiceAttachmentColumns,
  supplierInvoiceCommentColumns,
  recurringLabelColumns,
  invoicePaymentListColumns,
  invoicePaymentDetailColumns,
  supplierInvoicePaymentListColumns,
  supplierInvoicePaymentDetailColumns,
  offerListColumns,
  offerDetailColumns,
  offerConfirmColumns,
  orderListColumns,
  orderDetailColumns,
  orderConfirmColumns,
  projectListColumns,
  projectDetailColumns,
  costCenterListColumns,
  costCenterDetailColumns,
  taxReductionListColumns,
  taxReductionDetailColumns,
  priceListListColumns,
  priceListDetailColumns,
  priceListColumns,
  priceDetailColumns,
  financialYearListColumns,
  financialYearDetailColumns,
  lockedPeriodDetailColumns,
  contractListColumns,
  contractDetailColumns,
  recurringListColumns,
  recurringDetailColumns,
  invoiceRequestListColumns,
  invoiceRequestDetailColumns,
  topCustomerColumns,
  monthlyRevenueColumns,
  voucherAttachmentColumns,
  employeeListColumns,
  employeeDetailColumns,
  salaryTransactionListColumns,
  salaryTransactionDetailColumns,
  attendanceTransactionListColumns,
  attendanceTransactionDetailColumns,
  absenceTransactionListColumns,
  absenceTransactionDetailColumns,
  scheduleTimeDetailColumns,
  referenceDataColumns,
  inboxColumns,
  generalLedgerColumns,
} from './views.js';

const program = new Command();

// A closed downstream pipe (`noxctl ... | head`, or a reader that exits early)
// makes stdout emit EPIPE. That is normal for a CLI, and without this listener
// Node reports it as an uncaught exception with a stack trace, bypassing the
// command's own error handling.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') {
    process.exit(0);
  }
  throw err;
});

program
  .name('noxctl')
  .description('Fortnox accounting from your terminal')
  .version(VERSION)
  .addOption(
    new Option('-o, --output <format>', 'Output format (default: table on TTY, json when piped)')
      .choices(['json', 'table'])
      .default(undefined),
  )
  .option(
    '--profile <name>',
    'Use this profile for one invocation only; does not change the saved default',
  )
  .option('--help-all', 'Show all commands grouped by function')
  .option(
    '--shadow-config <path>',
    'Opt in to local durable shadow capture using an owned configuration file',
  )
  .option(
    '--shadow-intent <id>',
    'Stable unique command identity for shadow capture; reuse only for the same command',
  );

function json(): boolean {
  return isJsonMode(program.opts());
}

// Suppress Commander's own plain-text usage errors (unknown command, missing
// required option, ...) when in JSON mode, so the top-level catch can emit a
// structured error envelope instead of leaving non-JSON on stderr. In table
// mode, keep Commander's friendly usage message.
//
// Both configureOutput and exitOverride must be set HERE, before the command
// tree is built: Commander only copies these settings into subcommands created
// *after* they're configured on the parent. Set at the bottom, a subcommand's
// parse error would call process.exit() directly and bypass the catch below
// (leaving JSON-mode failures with no envelope).
program.configureOutput({
  outputError: (str, write) => {
    if (!json()) write(str);
  },
});
program.exitOverride();

// Emit a fatal error honoring -o json mode (structured envelope to stderr) vs
// plain text, then exit. Validation failures inside command actions must go
// through this so they don't bypass the JSON error contract the way a bare
// console.error would. The top-level catch handles thrown errors the same way;
// this is for the cases where we want a specific non-1 exit code.
function fail(message: string, exitCode = 1): never {
  if (json()) {
    console.error(JSON.stringify(errorEnvelope(new Error(message)), null, 2));
  } else {
    console.error(message);
  }
  process.exit(exitCode);
}

function fromToParams(opts: { period?: string; from?: string; to?: string }): {
  fromDate?: string;
  toDate?: string;
} {
  const { from, to } = applyPeriod(opts);
  return { fromDate: from, toDate: to };
}

let resolvedProfileInfo: ResolvedProfile = { name: DEFAULT_PROFILE, source: 'default' };

export function getResolvedProfileInfo(): ResolvedProfile {
  return resolvedProfileInfo;
}

// Commands that don't need (and shouldn't require) a resolved profile.
let localShadowStatus: (() => import('./shadow/types.js').ShadowStatus) | undefined;

const PROFILE_RESOLUTION_SKIP = new Set(['help', 'completion']);

program.hook('preAction', async (thisCommand, actionCommand) => {
  if (actionCommand === program) return;
  if (program.opts().helpAll) fail('Use `noxctl --help-all` without a subcommand.', 2);
  const name = actionCommand.name();
  if (PROFILE_RESOLUTION_SKIP.has(name)) return;

  const flag = (program.opts().profile as string | undefined) ?? undefined;
  const env = process.env['NOXCTL_PROFILE'] ?? undefined;

  // Typed pointer resolution so we can distinguish "no pointer" (silent
  // default) from "pointer unreadable/corrupt" (must surface). 2s bound
  // catches wedged filesystems; the AbortSignal cancels the underlying read.
  const outcome = await readActivePointerOutcome({ timeoutMs: 2000 });
  let pointer: string | null = null;

  if (outcome.kind === 'valid') {
    pointer = outcome.name;
  } else if (outcome.kind !== 'missing') {
    const desc = describePointerFault(outcome);
    // Only fail closed when the pointer is the winning source (no flag/env)
    // AND we're about to start the MCP server. For any other command, warn
    // loudly but continue so `doctor` / `profile use` can repair the state.
    const wouldRelyOnPointer = !flag && !env;
    if (wouldRelyOnPointer && name === 'serve') {
      fail(
        `Active profile pointer ${desc}. Refusing to start MCP server with ambiguous profile. Run \`noxctl doctor\` or set NOXCTL_PROFILE explicitly.`,
        2,
      );
    }
    process.stderr.write(`[warning: active-profile pointer ${desc}; ignoring]\n`);
  }

  try {
    resolvedProfileInfo = resolveProfile({ flag, env, pointer });
  } catch (err) {
    if (err instanceof InvalidProfileNameError) {
      fail(err.message, 2);
    }
    throw err;
  }

  setResolvedProfile(resolvedProfileInfo.name, resolvedProfileInfo.source);
  const shadowConfig = program.opts().shadowConfig as string | undefined;
  if (program.opts().shadowIntent && !shadowConfig)
    throw new Error('--shadow-intent requires --shadow-config');
  if (shadowConfig) {
    if (name === 'serve')
      throw new Error(
        'Local stdio shadow activation is not supported; use a tenant-bound embedded host with stable per-request intent identities',
      );
    const { loadLocalShadowConfig, createLocalShadowObserver } = await import('./shadow/local.js');
    const { setDefaultOperationObserver } = await import('./operations/index.js');
    const config = loadLocalShadowConfig(shadowConfig, resolvedProfileInfo.name);
    const runtime = await createLocalShadowObserver(config, program.opts().shadowIntent, () =>
      defaultFortnoxOperations.getCompanyInfo(),
    );
    setDefaultOperationObserver(runtime.observer);
    localShadowStatus = () => runtime.observer.status();
    process.once('exit', () => runtime.queue.close());
  }

  // Banner ownership: MCP `serve` prints its own banner in bindStartupProfile
  // so host logs (Claude Desktop) always see it. Suppress here to avoid a
  // duplicate on TTY invocations like `noxctl --profile X serve`.
  if (
    shouldShowProfileBanner(
      resolvedProfileInfo.name,
      process.stderr.isTTY,
      name,
      actionCommand.parent?.name(),
    )
  ) {
    process.stderr.write(`[profile: ${resolvedProfileInfo.name}]\n`);
  }
});

function describePointerFault(
  outcome:
    | { kind: 'invalid-content'; raw: string }
    | { kind: 'read-error'; error: Error }
    | { kind: 'timeout' },
): string {
  switch (outcome.kind) {
    case 'invalid-content':
      return `contains an invalid profile name: "${outcome.raw}"`;
    case 'read-error':
      return `could not be read (${outcome.error.message})`;
    case 'timeout':
      return 'read timed out';
  }
}

program
  .command('shadow')
  .description('Inspect local shadow capture and lag')
  .command('status')
  .description('Show bound queue counts and unknown or blocked operations')
  .action(() => {
    console.log(
      JSON.stringify(localShadowStatus ? localShadowStatus() : { enabled: false }, null, 2),
    );
  });

program.hook('postAction', () => {
  if (!localShadowStatus) return;
  const status = localShadowStatus();
  process.stderr.write(
    `[shadow] ${JSON.stringify({ counts: status.counts, oldestUnappliedAgeMs: status.oldestUnappliedAgeMs })}\n`,
  );
});

async function fetchCompanyHint(): Promise<string | undefined> {
  try {
    const { loadCredentials } = await import('./auth.js');
    const creds = await loadCredentials();
    return creds?.company_name;
  } catch {
    return undefined;
  }
}

async function confirmMutation(
  action: string,
  opts: { yes?: boolean; dryRun?: boolean },
  payload?: unknown,
): Promise<boolean> {
  if (opts.dryRun) {
    console.log(`Dry run: ${action}. No request was sent to Fortnox.`);
    if (payload !== undefined) {
      console.log('\nRequest payload:');
      console.log(JSON.stringify(payload, null, 2));
    }
    return false;
  }

  if (opts.yes) return true;

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(`Confirmation required to ${action}. Re-run with --yes, or --dry-run first.`);
  }

  const company = await fetchCompanyHint();
  const suffix = company ? ` (${company})` : '';

  // Show what will actually be sent so the user can verify before confirming.
  if (payload !== undefined) {
    console.log('Request payload:');
    console.log(JSON.stringify(payload, null, 2));
    console.log();
  }

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const answer = await rl.question(`${action}. Continue?${suffix} [y/N] `);
    return ['y', 'yes'].includes(answer.trim().toLowerCase());
  } finally {
    rl.close();
  }
}

function requireDarwin(): void {
  if (process.platform !== 'darwin') {
    fail('The dedicated YubiKey-locked keychain is a macOS-only feature.', 2);
  }
}

// Confirmation for local, irreversible operations (not Fortnox mutations).
async function localConfirm(question: string, yes?: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Confirmation required. Re-run with --yes.');
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return ['y', 'yes'].includes(answer.trim().toLowerCase());
  } finally {
    rl.close();
  }
}

// --- init (interactive setup wizard) ---
program
  .command('init')
  .description('Interactive setup wizard — recommended onboarding path')
  .option(
    '--profile <name>',
    'Profile to create/re-auth (defaults to resolved profile or "default")',
  )
  .option(
    '--with-salary',
    'Also request the Lön (salary/payroll) scope — requires the Lön permission enabled on your Fortnox app',
  )
  .option(
    '--with-orders',
    'Also request the offer/order scopes — requires the Order licence on the Fortnox company',
  )
  .option(
    '--with-archive',
    'Also request the archive (Arkivplats) scope — lets noxctl read files from the Fortnox file archive, e.g. attachments made via the Fortnox web UI',
  )
  .option(
    '--with-noxfinans',
    'Also request the Fortnox Finans (noxfinansinvoice) scope — for `noxctl noxfinans`; requires Fortnox Finans activated and the "Faktura (Nox Finans)" permission (English portal: "Invoice Noxfinans") on your Fortnox app',
  )
  .action(
    async (initOpts: {
      profile?: string;
      withSalary?: boolean;
      withOrders?: boolean;
      withArchive?: boolean;
      withNoxfinans?: boolean;
    }) => {
      const {
        inspectCredentials,
        runOAuthSetup,
        SCOPES,
        SALARY_SCOPE,
        ORDER_SCOPES,
        ARCHIVE_SCOPE,
        NOXFINANS_SCOPE,
        effectiveScopes,
        grantedOptIns,
        initRerunCommand,
      } = await import('./auth.js');
      const { validateProfileName } = await import('./profile-name.js');

      // Opt-in scopes: flag for TTY, env var for non-interactive/CI runs. All are
      // licence-gated in Fortnox (Lön / Order / Arkivplats), and asking for a scope
      // the company is not licensed for fails the whole authorization — hence not
      // defaults.
      const withSalary = Boolean(initOpts.withSalary) || process.env.FORTNOX_WITH_SALARY === '1';
      const withOrders = Boolean(initOpts.withOrders) || process.env.FORTNOX_WITH_ORDERS === '1';
      const withArchive = Boolean(initOpts.withArchive) || process.env.FORTNOX_WITH_ARCHIVE === '1';
      const withNoxfinans =
        Boolean(initOpts.withNoxfinans) || process.env.FORTNOX_WITH_NOXFINANS === '1';
      const scopes = [
        SCOPES,
        withOrders ? ORDER_SCOPES : '',
        withSalary ? SALARY_SCOPE : '',
        withArchive ? ARCHIVE_SCOPE : '',
        withNoxfinans ? NOXFINANS_SCOPE : '',
      ]
        .filter(Boolean)
        .join(' ');

      let targetProfile: string;
      try {
        targetProfile = validateProfileName(initOpts.profile ?? resolvedProfileInfo.name);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(2);
      }

      // If `init --profile <name>` names a different profile than the preAction
      // hook resolved, rebind the in-process resolved profile so downstream work
      // (verification via getCompanyInfo, runOAuthSetup's internal saveCredentials
      // call chain) targets the profile being initialized — not a stale pointer.
      if (targetProfile.toLowerCase() !== resolvedProfileInfo.name.toLowerCase()) {
        setResolvedProfile(targetProfile, 'flag');
        resolvedProfileInfo = { name: targetProfile, source: 'flag' };
      }

      // Step 1: Check if already configured
      const inspection = await inspectCredentials(targetProfile);
      if (inspection.state === 'locked' || inspection.state === 'inaccessible') {
        fail(inspection.detail);
      }
      const existing = inspection.credentials;
      if (existing) {
        console.log('Existing credentials found.');
        {
          // `init` replaces the scope set with exactly what this run's flags
          // request, so show what the profile has and the line that keeps it
          // (plus anything newly requested) before asking to re-run (NOX-231).
          const current = effectiveScopes(existing);
          const granted = grantedOptIns(current);
          console.log(
            `Opt-in scopes on this profile: ${
              granted.length ? granted.map((g) => g.name).join(', ') : 'none'
            }`,
          );
          const keep = initRerunCommand(`${current} ${scopes}`, targetProfile);
          const dropped = granted.filter((g) => !grantedOptIns(scopes).includes(g));
          if (dropped.length) {
            console.log(
              `This run would drop: ${dropped.map((g) => g.flag).join(' ')}. To keep them, run: ${keep}`,
            );
          } else {
            console.log(`To keep your current opt-ins, re-run with: ${keep}`);
          }
        }

        if (process.stdin.isTTY && process.stdout.isTTY) {
          const rlExisting = createInterface({
            input: process.stdin,
            output: process.stdout,
          });
          try {
            const answer = (
              await rlExisting.question(
                'Re-run setup? This will replace your current credentials. [y/N] ',
              )
            )
              .trim()
              .toLowerCase();
            if (answer !== 'y' && answer !== 'yes') {
              console.log('Run `noxctl company info` to verify your current connection.');
              return;
            }
          } finally {
            rlExisting.close();
          }
        } else {
          console.log(
            'Run `noxctl company info` to verify, or re-run interactively to reconfigure.',
          );
          return;
        }
      }

      // Step 2: Welcome message
      console.log('Welcome to noxctl init!');
      console.log('');
      console.log("You'll need a Fortnox app from developer.fortnox.se with:");
      console.log('  - Redirect URI: http://localhost:9876/callback');
      // Printed from the SCOPES constant itself. A hand-maintained list drifted
      // from what noxctl actually requests, so following the docs produced an
      // under-scoped Fortnox app and a confusing rejection at authorize time (#95).
      console.log('  - Permissions (Behörigheter) for every one of these scopes:');
      console.log(`      ${scopes.split(' ').join(', ')}`);
      if (withOrders) {
        console.log('    (offer/order are included because you passed --with-orders)');
      }
      if (withSalary) {
        console.log('    (salary is included because you passed --with-salary)');
      }
      console.log('  - Service account enabled (recommended)');
      console.log('');
      console.log('See the README for detailed portal instructions.');
      console.log('');

      const isTTY = process.stdin.isTTY && process.stdout.isTTY;

      let clientId: string;
      let clientSecret: string;
      let serviceAccount: boolean;

      if (!isTTY) {
        // CI / non-interactive mode: fall back to env vars
        clientId = process.env.FORTNOX_CLIENT_ID ?? '';
        clientSecret = process.env.FORTNOX_CLIENT_SECRET ?? '';
        serviceAccount = process.env.FORTNOX_SERVICE_ACCOUNT === '1';

        if (!clientId || !clientSecret) {
          console.error(
            'Error: stdin is not a TTY. Set FORTNOX_CLIENT_ID and FORTNOX_CLIENT_SECRET env vars to run non-interactively.',
          );
          process.exit(1);
        }
      } else {
        let rl = createInterface({
          input: process.stdin,
          output: process.stdout,
        });

        try {
          // Step 3: Prompt for Client ID
          const envClientId = process.env.FORTNOX_CLIENT_ID;
          const clientIdPrompt = envClientId ? `Client ID [${envClientId}]: ` : 'Client ID: ';
          const clientIdAnswer = (await rl.question(clientIdPrompt)).trim();
          clientId = clientIdAnswer || envClientId || '';

          if (!clientId) {
            console.error('Error: Client ID is required.');
            process.exit(1);
          }

          // Step 4: Prompt for Client Secret (masked input)
          const envClientSecret = process.env.FORTNOX_CLIENT_SECRET;
          if (envClientSecret) {
            process.stdout.write('Client Secret [env var set — press Enter to use it]: ');
          } else {
            process.stdout.write('Client Secret: ');
          }
          // Temporarily close rl so we can use raw mode for masked input
          rl.close();
          const clientSecretAnswer = await new Promise<string>((resolve) => {
            let buf = '';
            const stdin = process.stdin;
            stdin.setRawMode(true);
            stdin.resume();
            stdin.setEncoding('utf-8');
            const onData = (chunk: string) => {
              for (const ch of chunk) {
                if (ch === '\r' || ch === '\n') {
                  stdin.setRawMode(false);
                  stdin.removeListener('data', onData);
                  process.stdout.write('\n');
                  resolve(buf.trim());
                  return;
                } else if (ch === '\u007f' || ch === '\b') {
                  if (buf.length > 0) {
                    buf = buf.slice(0, -1);
                    process.stdout.write('\b \b');
                  }
                } else if (ch === '\u0003') {
                  // Ctrl-C
                  process.exit(1);
                } else {
                  buf += ch;
                }
              }
            };
            stdin.on('data', onData);
          });
          // Re-create rl for subsequent questions
          rl = createInterface({
            input: process.stdin,
            output: process.stdout,
          });
          clientSecret = clientSecretAnswer || envClientSecret || '';

          if (!clientSecret) {
            console.error('Error: Client Secret is required.');
            process.exit(1);
          }

          // Step 5: Service account question — default yes
          console.log('');
          console.log('Service account mode lets noxctl refresh tokens automatically without');
          console.log('opening a browser each time. Enable it in the Fortnox developer portal');
          console.log(
            'under your app\'s OAuth settings ("Möjliggör auktorisering som servicekonto").',
          );
          console.log('');
          const saAnswer = (
            await rl.question('Is service account mode enabled for your app? [Y/n] ')
          )
            .trim()
            .toLowerCase();
          serviceAccount = saAnswer === '' || saAnswer === 'y' || saAnswer === 'yes';
        } finally {
          rl.close();
        }
      }

      // Step 6: Run OAuth flow
      await runOAuthSetup({ clientId, clientSecret, serviceAccount }, targetProfile, scopes);

      // Step 6b: Set the active pointer if this is the first profile or no pointer exists.
      try {
        const idx = await readProfileIndex();
        const existingPointer = await readActivePointer();
        const firstProfile = idx.profiles.length <= 1;
        if (firstProfile || !existingPointer) {
          await writeActivePointer(targetProfile);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`Warning: could not update active profile pointer: ${msg}`);
      }

      // Step 7: Verify by fetching company info
      try {
        const { getCompanyInfo } = defaultFortnoxOperations;
        const data = await getCompanyInfo();
        const company = data as Record<string, unknown>;
        console.log('');
        console.log('Connected successfully!');
        if (company['CompanyName']) {
          console.log(`  Company: ${company['CompanyName']}`);
        }
        if (company['OrganizationNumber']) {
          console.log(`  Org number: ${company['OrganizationNumber']}`);
        }
      } catch {
        console.log('');
        console.log(
          'OAuth completed. Could not verify company info — you can run `noxctl company info` manually.',
        );
      }

      // Step 8: Offer to register MCP server with Claude Code
      if (process.stdin.isTTY && process.stdout.isTTY) {
        const rl2 = createInterface({
          input: process.stdin,
          output: process.stdout,
        });

        try {
          // Detect whether we're running via npx or from a local build.
          const argv0 = process.argv[1] ?? '';
          const useNpx = argv0.includes('npx') || argv0.includes('.bin/noxctl');

          console.log('');
          const mcpAnswer = (await rl2.question('Register the MCP server with Claude Code? [Y/n] '))
            .trim()
            .toLowerCase();
          const doRegister = mcpAnswer === '' || mcpAnswer === 'y' || mcpAnswer === 'yes';

          if (doRegister) {
            const { execFile } = await import('node:child_process');
            // All arguments below are static constants — no user input is interpolated.
            const mcpArgs = useNpx
              ? ['mcp', 'add', 'fortnox', '--', 'npx', 'noxctl', 'serve']
              : ['mcp', 'add', 'fortnox', '--', 'node', argv0, 'serve'];

            await new Promise<void>((resolve) => {
              execFile('claude', mcpArgs, (err) => {
                if (err) {
                  const fallbackCmd = ['claude', ...mcpArgs].join(' ');
                  console.log('Could not register automatically. Run this manually:');
                  console.log(`  ${fallbackCmd}`);
                } else {
                  console.log('MCP server registered. Restart Claude Code to pick it up.');
                }
                resolve();
              });
            });
          }

          // Offer npm link for local clone users so `noxctl` is in PATH
          if (!useNpx) {
            console.log('');
            const linkAnswer = (
              await rl2.question('Add `noxctl` to your PATH via npm link? [Y/n] ')
            )
              .trim()
              .toLowerCase();
            const doLink = linkAnswer === '' || linkAnswer === 'y' || linkAnswer === 'yes';

            if (doLink) {
              const { execFile: execFileLink } = await import('node:child_process');
              await new Promise<void>((resolve) => {
                execFileLink('npm', ['link'], { cwd: process.cwd() }, (err) => {
                  if (err) {
                    console.log('Could not link automatically. Run this manually:');
                    console.log('  npm link');
                  } else {
                    console.log('Done! `noxctl` is now available globally.');
                  }
                  resolve();
                });
              });
            }
          }
        } finally {
          rl2.close();
        }
      }
    },
  );

// --- logout ---
program
  .command('logout')
  .description('Remove stored Fortnox credentials for the resolved profile')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--all', 'Remove credentials for every profile (and the legacy slot)')
  .action(async (opts: { yes?: boolean; all?: boolean; dryRun?: boolean }) => {
    const { deleteCredentialBlob } = await import('./credentials-store.js');
    const { removeProfile } = await import('./profiles.js');

    if (opts.all) {
      if (!(await confirmMutation('Remove stored Fortnox credentials for ALL profiles', opts))) {
        return;
      }

      const idx = await readProfileIndex();
      const names = new Set<string>(idx.profiles.map((p) => p.name));
      names.add(DEFAULT_PROFILE);

      let removedAny = false;
      for (const name of names) {
        const deleted = await deleteCredentialBlob(name);
        if (deleted) removedAny = true;
        try {
          await removeProfile(name);
        } catch {
          // best-effort — index cleanup must not abort logout
        }
      }
      try {
        await deleteActivePointer();
      } catch {
        // ignore
      }

      if (removedAny) {
        console.log('Removed credentials for all profiles.');
      } else {
        console.log('No credentials found to remove.');
      }
      return;
    }

    const target = resolvedProfileInfo.name;
    const { loadCredentials } = await import('./auth.js');

    const existing = await loadCredentials(target);
    if (!existing) {
      console.log(`No credentials found for profile "${target}". Nothing to remove.`);
      return;
    }

    if (!(await confirmMutation(`Remove stored credentials for profile "${target}"`, opts))) {
      return;
    }

    const deleted = await deleteCredentialBlob(target);

    try {
      await removeProfile(target);
    } catch {
      // best-effort
    }

    try {
      const pointer = await readActivePointer();
      if (pointer && pointer.toLowerCase() === target.toLowerCase()) {
        await deleteActivePointer();
      }
    } catch {
      // ignore
    }

    if (deleted) {
      console.log(`Credentials for profile "${target}" removed.`);
    } else {
      console.log('Could not remove credentials from the system keychain.');
      console.log('They may have already been removed, or you may need to remove them manually.');
    }
  });

// --- profile ---
const profile = program.command('profile').description('Manage noxctl profiles');
profile.addHelpText(
  'after',
  `
Profile selection precedence:
  1. --profile <name> applies to this invocation only.
  2. NOXCTL_PROFILE applies when --profile is not set.
  3. The saved profile from noxctl profile use <name> applies when
     neither override is set.
  4. The built-in default profile is used when no saved profile exists.

Run noxctl profile current to see the effective profile and its source
(flag, env, pointer, or default).`,
);

profile
  .command('use <name>')
  .description('Save the default profile for future invocations')
  .action(async (name: string) => {
    const { validateProfileName } = await import('./profile-name.js');
    let validated: string;
    try {
      validated = validateProfileName(name);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }

    const { inspectCredentials } = await import('./auth.js');
    const inspection = await inspectCredentials(validated);
    if (inspection.state === 'locked' || inspection.state === 'inaccessible') {
      fail(inspection.detail);
    }
    if (inspection.state === 'missing') {
      const idx = await readProfileIndex();
      console.error(
        `No credentials found for profile "${validated}".\n${formatMissingProfileGuidance(
          validated,
          idx.profiles,
        )}`,
      );
      process.exit(1);
    }

    await writeActivePointer(validated);
    if (json()) {
      console.log(JSON.stringify({ name: validated, source: 'pointer' }));
    } else {
      console.log(`Saved default profile set to "${validated}".`);
    }
  });

profile
  .command('current')
  .description('Show the currently resolved profile and where it came from')
  .action(() => {
    if (json()) {
      console.log(JSON.stringify(resolvedProfileInfo));
    } else {
      console.log(`${resolvedProfileInfo.name} (source: ${resolvedProfileInfo.source})`);
    }
  });

profile
  .command('list')
  .description('List known profiles from the index')
  .action(async () => {
    const idx = await readProfileIndex();
    if (json()) {
      console.log(JSON.stringify(idx.profiles, null, 2));
      return;
    }
    if (idx.profiles.length === 0) {
      console.log('No profiles registered. Run `noxctl init` to create one.');
      return;
    }
    for (const p of idx.profiles) {
      const marker = p.name.toLowerCase() === resolvedProfileInfo.name.toLowerCase() ? '*' : ' ';
      const company = p.company_name ? ` — ${p.company_name}` : '';
      const tenant = p.tenant_id ? ` [tenant ${p.tenant_id}]` : '';
      console.log(`${marker} ${p.name}${company}${tenant}`);
    }
  });

profile
  .command('invoice-bcc [email]')
  .description(
    'Show, set or clear the default BCC for invoice emails sent via noxctl with this profile',
  )
  .option('--clear', 'Remove the default BCC for this profile')
  .addHelpText(
    'after',
    `
The default is stored locally per profile and only used for \`invoices send\`
with --method email when the invoice has no BCC of its own. Override it per
send with --bcc <email>, or skip it with --no-bcc.`,
  )
  .action(async (email: string | undefined, opts: { clear?: boolean }) => {
    const { readInvoiceSendDefaults, setInvoiceDefaultBcc, clearInvoiceDefaultBcc } =
      await import('./invoice-send-defaults.js');
    const name = resolvedProfileInfo.name;
    if (email && opts.clear) {
      fail('Give either an email address or --clear, not both.');
    }
    if (opts.clear) {
      await clearInvoiceDefaultBcc(name);
      if (json()) console.log(JSON.stringify({ profile: name, invoiceBcc: null }));
      else console.log(`Default invoice BCC cleared for profile "${name}".`);
      return;
    }
    if (email) {
      let bcc: string;
      try {
        bcc = await setInvoiceDefaultBcc(name, email);
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
      if (json()) console.log(JSON.stringify({ profile: name, invoiceBcc: bcc }));
      else console.log(`Default invoice BCC for profile "${name}" set to ${bcc}.`);
      return;
    }
    const current = await readInvoiceSendDefaults(name);
    if (json()) console.log(JSON.stringify({ profile: name, invoiceBcc: current.bcc ?? null }));
    else
      console.log(
        current.bcc
          ? `${current.bcc} (profile "${name}")`
          : `No default invoice BCC for profile "${name}".`,
      );
  });

// --- doctor ---
program
  .command('doctor')
  .description('Check setup: credentials, token, API connectivity, and scopes')
  .action(async () => {
    const { inspectCredentials } = await import('./auth.js');
    let ok = true;

    function pass(label: string, detail?: string) {
      console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
    }
    function fail(label: string, detail?: string) {
      ok = false;
      console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    }

    console.log('Checking noxctl configuration...\n');

    // 1. Node version
    const nodeVersion = process.versions.node;
    const major = parseInt(nodeVersion.split('.')[0]!, 10);
    if (major >= 20) {
      pass('Node.js', `v${nodeVersion}`);
    } else {
      fail('Node.js', `v${nodeVersion} (need 20+)`);
    }

    // 2. Credential store backend
    const storeBackend =
      process.platform === 'darwin'
        ? 'macOS Keychain'
        : process.platform === 'win32'
          ? 'Windows DPAPI'
          : 'Linux Secret Service';
    pass('Credential store', storeBackend);

    // 2a. Dedicated YubiKey-locked keychain (macOS only)
    if (process.platform === 'darwin') {
      const kt = await import('./keychain-target.js');
      const activePath = kt.activeKeychainPath();
      if (activePath) {
        const state = kt.keychainLockState(activePath);
        if (state === 'locked') {
          fail('Dedicated keychain', 'locked — run `noxctl keychain unlock` (tap your YubiKey)');
        } else if (state === 'missing') {
          fail(
            'Dedicated keychain',
            `configured but inaccessible at ${activePath} — inspect it from an unsandboxed terminal`,
          );
        } else {
          pass('Dedicated keychain', `active, ${state} (${activePath})`);
        }
        pass('ykman', kt.ykmanAvailable() ? 'installed' : 'not installed (brew install ykman)');
      } else {
        pass('Dedicated keychain', 'not enabled (using login keychain)');
      }
    }

    // 2b. Profile resolution
    pass('Profile', `${resolvedProfileInfo.name} (source: ${resolvedProfileInfo.source})`);

    // 2c. Active pointer health — surface a corrupt pointer file even though
    // readActivePointer() degrades silently.
    try {
      const { paths } = await import('./profiles.js');
      const fsp = await import('node:fs/promises');
      const raw = await fsp.readFile(paths.activePointerFile, 'utf-8').catch(() => null);
      if (raw !== null) {
        const trimmed = raw.trim();
        if (trimmed.length > 0) {
          const { validateProfileName } = await import('./profile-name.js');
          try {
            validateProfileName(trimmed);
            const idx = await readProfileIndex();
            const known = idx.profiles.some((p) => p.name.toLowerCase() === trimmed.toLowerCase());
            if (known) {
              pass('Active pointer', trimmed);
            } else {
              fail(
                'Active pointer',
                `points to unknown profile "${trimmed}" — run \`noxctl profile use <name>\` to fix`,
              );
            }
          } catch {
            fail('Active pointer', 'contains an invalid name — delete to reset');
          }
        }
      }
    } catch {
      // best-effort diagnostic — don't block doctor on filesystem issues
    }

    // 3. Credential state
    const inspection = await inspectCredentials();
    if (inspection.state === 'locked' || inspection.state === 'inaccessible') {
      fail('Credentials', `${inspection.state} — ${inspection.detail}`);
      console.log(`\n${ok ? 'All checks passed.' : 'Some checks failed.'}`);
      return;
    }
    if (inspection.state === 'missing') {
      fail(
        'Credentials',
        `missing — not found for profile "${resolvedProfileInfo.name}" — run \`noxctl init${
          resolvedProfileInfo.name === DEFAULT_PROFILE
            ? ''
            : ` --profile ${resolvedProfileInfo.name}`
        }\` to set up`,
      );
      console.log(`\n${ok ? 'All checks passed.' : 'Some checks failed.'}`);
      return;
    }
    const creds = inspection.credentials!;
    pass('Credentials', 'found');
    {
      const { effectiveScopes, optInSummary } = await import('./auth.js');
      pass('Opt-in scopes', optInSummary(effectiveScopes(creds), resolvedProfileInfo.name));
    }
    if (creds.company_name) {
      pass('Company (cached)', creds.company_name);
    }

    // 4. Client ID present
    if (creds.client_id) {
      pass('Client ID', `${creds.client_id.slice(0, 8)}...`);
    } else {
      fail('Client ID', 'missing');
    }

    // 5. Tenant ID (service account)
    if (creds.tenant_id) {
      pass('Service account', `tenant ${creds.tenant_id}`);
    } else {
      pass('Service account', 'not configured (using refresh token flow)');
    }

    // 6. Token expiry
    const now = Date.now();
    if (creds.expires_at > now) {
      const minutesLeft = Math.round((creds.expires_at - now) / 60000);
      pass('Access token', `valid for ~${minutesLeft} min`);
    } else {
      pass('Access token', 'expired (will auto-refresh on next request)');
    }

    // 7. API connectivity — try fetching company info
    try {
      const { getCompanyInfo } = defaultFortnoxOperations;
      const data = await getCompanyInfo();
      const company = data as Record<string, unknown>;
      const name = company['CompanyName'] || 'unknown';
      pass('API connection', `${name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      fail('API connection', msg);
      console.log(`\n${ok ? 'All checks passed.' : 'Some checks failed.'}`);
      return;
    }

    // 8. Scope validation — probe each scope with a lightweight GET
    const { effectiveScopes } = await import('./auth.js');
    const { fortnoxRequest, FortnoxApiError } = await import('./fortnox-client.js');

    const { scopeProbeEndpoints } = await import('./scope-probes.js');

    const required = effectiveScopes(creds).split(' ');
    const missing: string[] = [];
    const unchecked: string[] = [];

    for (const scope of required) {
      const endpoint = scopeProbeEndpoints[scope];
      // Report rather than skip: counting an unprobed scope as authorized is
      // how doctor used to claim a clean bill of health it had not verified.
      if (!endpoint) {
        unchecked.push(scope);
        continue;
      }
      try {
        await fortnoxRequest(endpoint);
      } catch (err) {
        // A missing scope shows up as a 403, OR (for some endpoints, e.g. the
        // archive/inbox family) a 400 whose message names the scope. Treat both
        // as "not authorized"; other errors (500, etc.) aren't scope problems.
        if (
          err instanceof FortnoxApiError &&
          (err.statusCode === 403 || /scope/i.test(err.fortnoxMessage ?? ''))
        ) {
          missing.push(scope);
        }
      }
    }

    if (missing.length === 0) {
      const checked = required.length - unchecked.length;
      pass(
        'Scopes',
        unchecked.length === 0
          ? `all ${checked} scopes authorized`
          : `${checked} scopes authorized; not checked: ${unchecked.join(', ')}`,
      );
    } else {
      fail(
        'Scopes',
        `missing: ${missing.join(', ')}. Enable them in your Fortnox app at developer.fortnox.se`,
      );
    }

    console.log(`\n${ok ? 'All checks passed.' : 'Some checks failed.'}`);
  });

// --- keychain (dedicated YubiKey-locked credential store, macOS only) ---
const keychain = program
  .command('keychain')
  .description('Manage the dedicated YubiKey-locked credential keychain (macOS)');

keychain
  .command('status')
  .description('Show dedicated-keychain mode, lock state, and YubiKey availability')
  .action(async () => {
    const kt = await import('./keychain-target.js');
    const onDarwin = process.platform === 'darwin';

    console.log('Keychain status\n');
    console.log(
      `  Platform          ${process.platform}${onDarwin ? '' : ' (dedicated keychain is macOS-only)'}`,
    );

    const { inspectCredentials } = await import('./auth.js');
    const inspection = await inspectCredentials();
    console.log(
      `  Credential state  ${inspection.state} — profile "${inspection.profile}" (source: ${inspection.source})`,
    );
    if (inspection.state === 'locked' || inspection.state === 'inaccessible') {
      console.log(`\n  ${inspection.detail}`);
    }

    if (!onDarwin) return;

    const activePath = kt.activeKeychainPath();
    const kcPath = activePath ?? kt.dedicatedKeychainPath();
    const lockState = kt.keychainLockState(kcPath);

    console.log(`  Dedicated mode    ${activePath ? 'active' : 'inactive (using login keychain)'}`);
    console.log(`  Keychain file     ${kcPath} (${lockState})`);
    console.log(
      `  Challenge file    ${kt.readChallenge() ? kt.challengeFilePath() : 'not present'}`,
    );
    console.log(`  ykman installed   ${kt.ykmanAvailable() ? 'yes' : 'no (brew install ykman)'}`);
    console.log(`  YubiKey present   ${kt.yubikeyPresent() ? 'yes' : 'no'}`);
    const enrolledSerial = kt.readEnrolledSerial();
    console.log(`  Enrolled serial   ${enrolledSerial ?? 'not recorded'}`);
    if (enrolledSerial) {
      const mismatch = kt.diagnoseSerialMismatch(enrolledSerial, kt.listYubikeySerials());
      if (mismatch) console.log(`\n  ${mismatch}`);
    }

    if (activePath && lockState === 'locked') {
      console.log('\n  Locked — run `noxctl keychain unlock` (tap your YubiKey).');
    }
  });

keychain
  .command('unlock')
  .description(
    'Unlock the dedicated keychain for this session (tap your YubiKey; this is not a per-profile lock)',
  )
  .action(async () => {
    requireDarwin();
    const kt = await import('./keychain-target.js');
    const activePath = kt.activeKeychainPath();
    const kcPath = activePath ?? kt.dedicatedKeychainPath();

    const state = kt.keychainLockState(kcPath);
    if (state === 'missing') {
      console.error(
        activePath
          ? `The configured keychain at ${kcPath} is inaccessible. Retry from an unsandboxed terminal; do not re-run noxctl keychain init.`
          : 'No dedicated keychain found. Run `noxctl keychain init` first.',
      );
      process.exit(1);
    }
    if (state === 'unlocked') {
      console.log('Keychain is already unlocked.');
      return;
    }
    const challenge = kt.readChallenge();
    if (!challenge) {
      console.error(
        'Challenge file missing — cannot derive the unlock password. Re-run `noxctl keychain init`.',
      );
      process.exit(1);
    }
    // Preflight: a wrong/absent key is diagnosable from serials alone, before
    // burning a tap on a challenge that can only fail.
    const mismatch = kt.diagnoseSerialMismatch(kt.readEnrolledSerial(), kt.listYubikeySerials());
    if (mismatch) {
      console.error(mismatch);
      process.exit(1);
    }
    console.log('Tap your YubiKey when it blinks...');
    let password: string;
    try {
      password = kt.computeChallengeResponse(challenge);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    try {
      kt.unlockDedicatedKeychain(kcPath, password);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    console.log('Keychain unlocked — open until your Mac sleeps.');
  });

keychain
  .command('lock')
  .description('Lock the dedicated keychain now')
  .action(async () => {
    requireDarwin();
    const kt = await import('./keychain-target.js');
    const activePath = kt.activeKeychainPath();
    const kcPath = activePath ?? kt.dedicatedKeychainPath();
    if (kt.keychainLockState(kcPath) === 'missing') {
      console.error(
        activePath
          ? `The configured keychain at ${kcPath} is inaccessible. Retry from an unsandboxed terminal.`
          : 'No dedicated keychain found.',
      );
      process.exit(1);
    }
    kt.lockKeychain(kcPath);
    console.log('Keychain locked.');
  });

keychain
  .command('init')
  .description('Create the YubiKey-locked keychain and copy in existing credentials')
  .action(async () => {
    requireDarwin();
    const kt = await import('./keychain-target.js');

    if (!kt.ykmanAvailable()) {
      console.error('ykman not found — install it with `brew install ykman`, then re-run.');
      process.exit(1);
    }
    if (!kt.yubikeyPresent()) {
      console.error('No YubiKey detected — insert it and re-run.');
      process.exit(1);
    }

    const kcPath = kt.dedicatedKeychainPath();
    if (kt.readChallenge()) {
      console.error(
        'Already initialized. Use `noxctl keychain unlock` or `noxctl keychain status`.',
      );
      process.exit(1);
    }
    if (kt.keychainLockState(kcPath) !== 'missing') {
      console.error(
        `A keychain already exists at ${kcPath} but no challenge file is present.\n` +
          `Remove the stale keychain (\`security delete-keychain "${kcPath}"\`) and re-run.`,
      );
      process.exit(1);
    }

    console.log('This creates a dedicated, lock-on-sleep keychain whose password is derived');
    console.log('from your YubiKey (OTP slot 2 challenge-response). You unlock it once per');
    console.log('session with a tap. Existing credentials are copied in; the login-keychain');
    console.log('originals are left in place (run `noxctl keychain seal` to remove them later).');
    console.log('');
    console.log('Slot 2 must already be programmed: `ykman otp chalresp --generate --touch 2`.');
    console.log('');

    // Collect existing credentials from the LOGIN keychain BEFORE activating
    // dedicated mode (challenge file absent -> activeKeychainPath() is null).
    const { readProfileIndex } = await import('./profiles.js');
    const { loadCredentialBlob, saveCredentialBlob } = await import('./credentials-store.js');

    const idx = await readProfileIndex();
    const names = new Set<string>([DEFAULT_PROFILE, ...idx.profiles.map((p) => p.name)]);
    const blobs: { profile: string; blob: string }[] = [];
    for (const name of names) {
      const { blob } = await loadCredentialBlob(name);
      if (blob) blobs.push({ profile: name, blob });
    }
    console.log(
      `Found ${blobs.length} credential set(s) to copy: ${
        blobs.map((b) => b.profile).join(', ') || '(none)'
      }`,
    );
    console.log('');

    // Derive the keychain password from the YubiKey (requires a tap). Done
    // before creating the keychain so a missed tap leaves nothing behind.
    const challenge = kt.generateChallenge();
    console.log('Tap your YubiKey when it blinks...');
    let password: string;
    try {
      password = kt.computeChallengeResponse(challenge);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    const created = kt.createDedicatedKeychain(kcPath, password);
    if (created === 'exists') {
      console.error(`Unexpected: keychain already exists at ${kcPath}. Aborting.`);
      process.exit(1);
    }
    kt.setLockOnSleep(kcPath);

    // Activate dedicated mode: now activeKeychainPath() resolves to kcPath and
    // saveCredentialBlob targets the new (still-unlocked) keychain.
    kt.writeChallenge(challenge);

    // Remember which physical key answered the enrollment challenge so unlock
    // can distinguish "wrong key inserted" from "missed tap" later.
    const serials = kt.listYubikeySerials();
    if (serials.length === 1) {
      kt.writeEnrolledSerial(serials[0]);
      console.log(`Enrolled against YubiKey serial ${serials[0]}.`);
    } else if (serials.length > 1) {
      console.log(
        `Multiple YubiKeys present (${serials.join(', ')}) — not recording an enrolled serial.`,
      );
    }

    let copied = 0;
    for (const { profile, blob } of blobs) {
      try {
        await saveCredentialBlob(blob, profile);
        copied++;
      } catch (err) {
        console.error(
          `  ! failed to copy "${profile}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    console.log('');
    console.log(`Done. Created ${kcPath}, copied ${copied}/${blobs.length} credential set(s).`);
    console.log('The keychain is unlocked now and will lock when your Mac sleeps.');
    console.log('Next session: `noxctl keychain unlock` (one tap).');
    console.log('When you trust it: `noxctl keychain seal` to delete the login-keychain copies.');
  });

keychain
  .command('seal')
  .description('Delete the login-keychain credential copies left by `init` (irreversible)')
  .option('--yes', 'Skip the confirmation prompt')
  .action(async (opts: { yes?: boolean }) => {
    requireDarwin();
    const kt = await import('./keychain-target.js');

    const activePath = kt.activeKeychainPath();
    if (!activePath) {
      console.error(
        'Dedicated keychain mode is not active — nothing to seal. Run `noxctl keychain init` first.',
      );
      process.exit(1);
    }
    if (kt.keychainLockState(activePath) === 'locked') {
      console.error(
        'Dedicated keychain is locked — run `noxctl keychain unlock` first so the copies can be verified before the originals are deleted.',
      );
      process.exit(1);
    }

    const { readProfileIndex } = await import('./profiles.js');
    const { LEGACY_KEYCHAIN_ACCOUNT, keychainAccount } = await import('./profile-name.js');
    const { loadCredentialBlob } = await import('./credentials-store.js');

    const idx = await readProfileIndex();
    const uniqueNames = [
      ...new Set([DEFAULT_PROFILE, ...idx.profiles.map((p) => p.name)].map((n) => n.toLowerCase())),
    ];

    // Verify the dedicated keychain actually holds each profile's creds before
    // deleting the login originals — never strand the user with no copy.
    const verified: string[] = [];
    for (const name of uniqueNames) {
      const { blob } = await loadCredentialBlob(name);
      if (blob) verified.push(name);
    }
    if (verified.length === 0) {
      console.error(
        'The dedicated keychain holds no credentials — refusing to delete the login copies.',
      );
      process.exit(1);
    }

    console.log(
      `Verified ${verified.length} credential set(s) in the dedicated keychain: ${verified.join(', ')}`,
    );
    const confirmed = await localConfirm(
      'Delete the login-keychain copies now? This cannot be undone.',
      opts.yes,
    );
    if (!confirmed) {
      console.log('Aborted. Login-keychain copies left in place.');
      return;
    }

    // Accounts init may have written to the login keychain: the legacy
    // "default" account plus profile:<name> for every known profile.
    const accounts = new Set<string>([LEGACY_KEYCHAIN_ACCOUNT]);
    for (const name of uniqueNames) accounts.add(keychainAccount(name));

    let deleted = 0;
    for (const account of accounts) {
      if (kt.deleteLoginSecret(account)) deleted++;
    }
    console.log(`Deleted ${deleted} login-keychain entr${deleted === 1 ? 'y' : 'ies'}.`);
    console.log('Credentials now live only in the YubiKey-locked keychain.');
  });

// --- serve ---
program
  .command('serve')
  .description('Start the MCP server (stdio transport)')
  .option(
    '--read-only',
    'Expose only tools that cannot change Fortnox data (also: NOXCTL_READ_ONLY=1)',
  )
  .addHelpText(
    'after',
    `
Read-only mode omits every tool that can create, update, send, book, or delete
Fortnox data, and every tool that saves a file to the local disk (including
fortnox_invoice_pdf and the file download tools). Set NOXCTL_READ_ONLY=1 to enable it
without the flag; 0 or false (or unset) leaves it off. Any other value makes
serve exit with an error instead of starting.`,
  )
  .action(async (opts: { readOnly?: boolean }) => {
    const { startMcpServer } = await import('./index.js');
    await startMcpServer({ profile: resolvedProfileInfo.name, readOnly: opts.readOnly === true });
  });

// --- invoices ---
/** `--terms-of-payment <code>` as an invoice field; an empty code is refused. */
function termsOfPaymentField(code: string | undefined): { TermsOfPayment?: string } {
  if (code === undefined) return {};
  const trimmed = code.trim();
  if (!trimmed) throw new Error('--terms-of-payment needs a code, e.g. 5 or 30.');
  return { TermsOfPayment: trimmed };
}

const invoices = program.command('invoices').description('Invoice operations');

invoices
  .command('list')
  .description('List invoice records, optionally filtered by status, customer, or date')
  .option('--filter <filter>', 'Filter: cancelled, fullypaid, unpaid, unpaidoverdue, unbooked')
  .option('--customer <number>', 'Filter by customer number')
  .option('--from <date>', 'From date (YYYY-MM-DD)')
  .option('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Natural period (calendar-year): Q1, 2025-Q3, march/mars, this-quarter, last-quarter, this-month, last-month, ytd, this-year, last-year, or a bare year. Mutually exclusive with --from/--to.',
  )
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .addHelpText(
    'after',
    `
Use this command when you need invoice rows. For totals only, see
\`noxctl analytics unpaid\` or \`noxctl analytics overdue\`; for the combined
overview, see \`noxctl dashboard\`.

Examples:
  noxctl invoices list --filter unpaid
  noxctl invoices list --filter unpaidoverdue --customer 25
  noxctl invoices list --period 2026-Q1`,
  )
  .action(async (opts) => {
    const { listInvoices } = defaultFortnoxOperations;
    const data = await listInvoices({
      filter: opts.filter,
      customerNumber: opts.customer,
      ...fromToParams(opts),
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      Invoices: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(envelope.Invoices ?? [], invoiceListColumns, json(), data, envelope.MetaInformation);
  });

invoices
  .command('get <documentNumber>')
  .description('Get a single invoice')
  .action(async (documentNumber: string) => {
    const { getInvoice } = defaultFortnoxOperations;
    const data = await getInvoice(documentNumber);
    outputDetail(data as Record<string, unknown>, invoiceDetailColumns, json(), 'Invoice');
  });

invoices
  .command('preflight <documentNumber>')
  .description('Read-only e-invoice draft checks; reports unknown/unsupported recipient readiness')
  .action(async (documentNumber: string) => {
    const { preflightInvoice } = defaultFortnoxOperations;
    const result = await preflightInvoice(documentNumber);
    outputDetail(
      result,
      [
        { key: 'documentNumber', header: 'Invoice', width: 20 },
        { key: 'status', header: 'Readiness', width: 20 },
        { key: 'ready', header: 'Ready to send', width: 20 },
        {
          key: 'issues',
          header: 'Checks',
          width: 100,
          format: (value) =>
            (value as typeof result.issues)
              .map((issue) => `${issue.code}: ${issue.message}`)
              .join('; '),
        },
      ],
      json(),
      'InvoicePreflight',
    );
  });

invoices
  .command('create')
  .description('Create an invoice')
  .requiredOption('--customer <number>', 'Customer number')
  .requiredOption('--input <file>', 'Invoice data as JSON file (or - for stdin)')
  .option(
    '--terms-of-payment <code>',
    'Terms of payment code (e.g. 5, 30; see `noxctl terms-of-payments list`); overrides TermsOfPayment in --input',
  )
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
If both TermsOfPayment and DueDate are given, both are sent and Fortnox
validates the combination.

Examples:
  echo '{"InvoiceRows":[{"ArticleNumber":"1","DeliveredQuantity":10,"Price":1500}]}' | noxctl invoices create --customer 25 --input - --dry-run
  echo '{"InvoiceRows":[{"ArticleNumber":"1","DeliveredQuantity":1,"Price":1500}],"DueDate":"2026-11-25"}' | noxctl invoices create --customer 25 --input - --terms-of-payment 5 --dry-run

  # Minimal JSON (Description instead of ArticleNumber):
  echo '{"InvoiceRows":[{"Description":"Consulting","DeliveredQuantity":8,"Price":1200,"AccountNumber":3001,"VAT":25}]}' | noxctl invoices create --customer 25 --input - --yes`,
  )
  .action(async (opts) => {
    const { createInvoice } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const input = JSON.parse(raw) as Record<string, unknown>;
    const params = {
      CustomerNumber: opts.customer,
      ...input,
      ...termsOfPaymentField(opts.termsOfPayment),
    };
    if (
      !(await confirmMutation(`Create invoice for customer ${opts.customer}`, opts, {
        Invoice: params,
      }))
    ) {
      return;
    }
    const data = await createInvoice(params);
    outputDetail(data as Record<string, unknown>, invoiceDetailColumns, json(), 'Invoice');
  });

invoices
  .command('update <documentNumber>')
  .description('Update an invoice (not yet bookkeept)')
  .option('--input <file>', 'Invoice data as JSON file (or - for stdin)')
  .option(
    '--terms-of-payment <code>',
    'Terms of payment code (e.g. 5, 30; see `noxctl terms-of-payments list`); overrides TermsOfPayment in --input',
  )
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Give --input, --terms-of-payment, or both. If both TermsOfPayment and DueDate
are given, both are sent and Fortnox validates the combination.

Examples:
  echo '{"DueDate":"2026-04-30","OurReference":"Casey Example"}' | noxctl invoices update 28 --input - --dry-run
  echo '{"InvoiceRows":[{"ArticleNumber":"1","DeliveredQuantity":5,"Price":2000}]}' | noxctl invoices update 28 --input - --yes
  noxctl invoices update 28 --terms-of-payment 5 --dry-run`,
  )
  .action(
    async (
      documentNumber: string,
      opts: { input?: string; termsOfPayment?: string; yes?: boolean; dryRun?: boolean },
    ) => {
      const { updateInvoice } = defaultFortnoxOperations;
      if (opts.input === undefined && opts.termsOfPayment === undefined) {
        throw new Error('Give --input <file> and/or --terms-of-payment <code>.');
      }
      let fields: Record<string, unknown> = {};
      if (opts.input !== undefined) {
        const raw =
          opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
        fields = JSON.parse(raw) as Record<string, unknown>;
      }
      fields = { ...fields, ...termsOfPaymentField(opts.termsOfPayment) };
      if (!(await confirmMutation(`Update invoice ${documentNumber}`, opts, { Invoice: fields }))) {
        return;
      }
      const data = await updateInvoice(documentNumber, fields);
      outputDetail(data as Record<string, unknown>, invoiceDetailColumns, json(), 'Invoice');
    },
  );

invoices
  .command('send <documentNumber>')
  .description(
    'Send an invoice (run with --dry-run first to preview recipients, BCC, subject and body)',
  )
  .addOption(
    new Option('--method <method>', 'Send method: email, print, einvoice')
      .choices(['email', 'print', 'einvoice'])
      .default('email'),
  )
  .option('--subject <subject>', 'Email subject for this invoice only (default: keeps existing)')
  .option('--body <body>', 'Email body text for this invoice only (default: keeps existing)')
  .option('--bcc <email>', 'BCC address; overrides the invoice and the profile default')
  .option('--no-bcc', 'Send without BCC: skip the profile default and clear any BCC on the invoice')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the send (read-only lookups) without sending it')
  .addHelpText(
    'after',
    `
BCC precedence for email sends:
  1. --bcc <email> (or --no-bcc to send without a copy)
  2. A BCC already on the invoice (never overwritten by the profile default)
  3. The profile default from \`noxctl profile invoice-bcc <email>\`

Subject and body only ever apply to the invoice being sent. This affects sends
made through noxctl only, not sends from the Fortnox web interface.`,
  )
  .action(
    async (
      documentNumber: string,
      opts: {
        method: string;
        subject?: string;
        body?: string;
        bcc?: string | boolean;
        yes?: boolean;
        dryRun?: boolean;
      },
    ) => {
      const { sendInvoice, previewInvoiceSend } = defaultFortnoxOperations;
      const { readInvoiceSendDefaults } = await import('./invoice-send-defaults.js');
      const { formatInvoiceSendPlan } = await import('./invoice-send-plan.js');
      const method = opts.method as 'email' | 'print' | 'einvoice';
      const profileName = resolvedProfileInfo.name;
      const defaults = await readInvoiceSendDefaults(profileName);
      const emailOptions = {
        subject: opts.subject,
        body: opts.body,
        bcc: typeof opts.bcc === 'string' ? opts.bcc : undefined,
        noBcc: opts.bcc === false,
        defaultBcc: defaults.bcc,
      };
      const action = `Send invoice ${documentNumber} via ${opts.method}`;

      const interactive = !opts.yes && process.stdin.isTTY && process.stdout.isTTY;
      if (opts.dryRun || interactive) {
        const plan = await previewInvoiceSend(documentNumber, method, emailOptions, profileName);
        if (opts.dryRun) {
          if (json()) {
            console.log(JSON.stringify({ dryRun: true, action, preview: plan }, null, 2));
          } else {
            console.log(
              `Dry run: ${action}. Nothing was changed or sent in Fortnox (read-only lookups only).\n`,
            );
            console.log(formatInvoiceSendPlan(plan));
          }
          return;
        }
        console.log(formatInvoiceSendPlan(plan));
        console.log();
      }

      if (!(await confirmMutation(action, opts))) {
        return;
      }
      const data = await sendInvoice(documentNumber, method, emailOptions);
      outputConfirmation(
        `Invoice ${documentNumber} sent via ${opts.method}.`,
        json(),
        data,
        invoiceConfirmColumns,
        'Invoice',
      );
    },
  );

for (const action of [
  { command: 'cancel', label: 'Cancel', exportName: 'cancelInvoice' },
  { command: 'eprint', label: 'Send via e-print', exportName: 'eprintInvoice' },
  {
    command: 'external-print',
    label: 'Mark as externally printed',
    exportName: 'externalPrintInvoice',
  },
] as const) {
  invoices
    .command(`${action.command} <documentNumber>`)
    .description(`${action.label} an invoice`)
    .option('-y, --yes', 'Skip confirmation prompt')
    .option('--dry-run', 'Preview the action without sending it')
    .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
      const operations = defaultFortnoxOperations;
      if (!(await confirmMutation(`${action.label} invoice ${documentNumber}`, opts))) return;
      const data = await operations[action.exportName](documentNumber);
      outputConfirmation(
        `Invoice ${documentNumber}: ${action.command} completed.`,
        json(),
        data,
        invoiceConfirmColumns,
        'Invoice',
      );
    });
}

invoices
  .command('reminder-pdf <documentNumber>')
  .description('Print an invoice reminder and save the returned PDF')
  .option('-f, --file <path>', 'Write the PDF here')
  .option('--overwrite', 'Allow replacing an existing regular file')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts) => {
    const { getInvoiceReminderPdf } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Print reminder for invoice ${documentNumber}`, opts))) return;
    const pdf = await getInvoiceReminderPdf(documentNumber);
    if (!pdf) {
      outputConfirmation(
        `Invoice reminder ${documentNumber} printed without a PDF response.`,
        json(),
        {},
      );
      return;
    }
    const { writeBinaryFile } = await import('./safe-file-output.js');
    const path = writeBinaryFile(
      opts.file ?? `invoice-reminder-${documentNumber}.pdf`,
      pdf,
      opts.overwrite,
    );
    outputConfirmation(`Invoice reminder saved to ${path}.`, json(), {
      Path: path,
      Bytes: pdf.length,
    });
  });

invoices
  .command('pdf <documentNumber>')
  .description('Download an invoice as a PDF')
  // Note: -o/--output is already taken globally for the output *format*
  // (json|table), so the destination path is --file.
  .option('-f, --file <path>', 'Write the PDF here (- for stdout)')
  .option('--mark-sent', 'Also flag the invoice as sent in Fortnox (uses /print)')
  .option('-y, --yes', 'Skip confirmation prompt (only needed with --mark-sent)')
  .option('--dry-run', 'Preview the action without sending it')
  .addHelpText(
    'after',
    `
The PDF always comes from Fortnox's /preview endpoint, which does not change the
invoice. --mark-sent additionally calls /print afterwards to set Sent=true — the
file is written first, so a failed write never leaves an invoice flagged as sent
with no PDF to show for it.

Without --file the PDF is written to invoice-<documentNumber>.pdf in the current
directory.

When writing to a file, --mark-sent replaces it with the document /print itself
returned, so the saved copy matches the version that was marked. Streaming to
stdout cannot do that — bytes already written cannot be recalled — so with
--file - the streamed document is the /preview render.

Examples:
  noxctl invoices pdf 28
  noxctl invoices pdf 28 --file ~/Desktop/faktura-28.pdf
  noxctl invoices pdf 28 --file - > faktura.pdf
  noxctl invoices pdf 28 --mark-sent --yes`,
  )
  .action(
    async (
      documentNumber: string,
      opts: { file?: string; markSent?: boolean; yes?: boolean; dryRun?: boolean },
    ) => {
      const { getInvoicePdf, markInvoicePrinted } = defaultFortnoxOperations;
      const toStdout = opts.file === '-';

      // Only an *explicit* --output json conflicts here. json() alone is not the
      // test: it defaults to true whenever stdout is piped, which is exactly how
      // `--file -` is meant to be used.
      if (toStdout && program.opts().output === 'json') {
        throw new Error(
          '--file - writes raw PDF bytes to stdout and cannot be combined with --output json.',
        );
      }

      // Only --mark-sent mutates the invoice; a plain download needs no confirmation.
      if (opts.markSent || opts.dryRun) {
        const action = opts.markSent
          ? `Download invoice ${documentNumber} as PDF and flag it as sent`
          : `Download invoice ${documentNumber} as PDF`;
        if (!(await confirmMutation(action, opts))) {
          return;
        }
      }

      const pdf = await getInvoicePdf(documentNumber);

      if (toStdout) {
        // Wait for the bytes to be flushed before mutating anything: a closed or
        // broken pipe must not leave the invoice marked as sent.
        await new Promise<void>((resolve, reject) => {
          process.stdout.write(pdf, (err) => (err ? reject(err) : resolve()));
        });
        if (opts.markSent) await markInvoicePrinted(documentNumber);
        return;
      }

      const path = opts.file ?? `invoice-${documentNumber}.pdf`;
      writeFileSync(path, pdf);

      // Only now that the PDF is safely on disk do we change Fortnox. If that
      // fails, the download still succeeded — say so, or the user is left
      // thinking the whole command achieved nothing.
      let printed;
      if (opts.markSent) {
        try {
          printed = await markInvoicePrinted(documentNumber);
        } catch (err) {
          throw new Error(
            `Invoice ${documentNumber} saved to ${path} (${pdf.length} bytes), but marking it as sent failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }

      // Prefer the document /print actually produced, so the saved copy matches
      // the version that was marked as sent. Best-effort: the /preview copy is
      // already written and the invoice is already flagged, so a failure here is
      // reported as a note rather than raised as a failed operation.
      let bytes = pdf.length;
      let note = '';
      if (printed?.pdf) {
        try {
          writeFileSync(path, printed.pdf);
          bytes = printed.pdf.length;
        } catch (err) {
          note += ` Saved file is the /preview copy; rewriting it with the printed version failed: ${
            err instanceof Error ? err.message : String(err)
          }`;
        }
      }

      // Only claim the invoice is sent if Fortnox actually said so.
      if (printed && !printed.confirmed) {
        note += ` ${String(printed.invoice.Note)}`;
      } else if (printed && printed.invoice.Sent === true) {
        note += ' Marked as sent.';
      } else if (printed) {
        note += ' Warning: Fortnox still reports this invoice as not sent.';
      }

      outputConfirmation(
        `Invoice ${documentNumber} saved to ${path} (${bytes} bytes).${note}`,
        json(),
        {
          DocumentNumber: documentNumber,
          Path: path,
          Bytes: bytes,
          // Report what Fortnox says the invoice's state is, not what we asked
          // for; undefined means "not checked" or "could not be confirmed".
          Sent: printed?.confirmed ? printed.invoice.Sent : undefined,
        },
      );
    },
  );

invoices
  .command('bookkeep <documentNumber>')
  .description('Bookkeep an invoice')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { bookkeepInvoice } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Bookkeep invoice ${documentNumber}`, opts))) {
      return;
    }
    const data = await bookkeepInvoice(documentNumber);
    outputConfirmation(
      `Invoice ${documentNumber} bookkeept.`,
      json(),
      data,
      invoiceConfirmColumns,
      'Invoice',
    );
  });

invoices
  .command('credit <documentNumber>')
  .description('Credit an invoice')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { creditInvoice } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Credit invoice ${documentNumber}`, opts))) {
      return;
    }
    const data = await creditInvoice(documentNumber);
    outputConfirmation(
      `Invoice ${documentNumber} credited.`,
      json(),
      data,
      invoiceConfirmColumns,
      'Invoice',
    );
  });

invoices
  .command('attach <documentNumber> <files...>')
  .description('Upload receipt/underlag files and attach them to a customer invoice')
  .option(
    '--no-include-on-send',
    'Do not bundle the file when the invoice is sent (default: bundled)',
  )
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without uploading')
  .addHelpText(
    'after',
    `
Requires the "archive" scope — run \`noxctl init --with-archive\` first if
\`noxctl doctor\` reports it missing.

Examples:
  noxctl invoices attach 91110646 underlag.pdf
  noxctl invoices attach 91110646 underlag.pdf --no-include-on-send`,
  )
  .action(
    async (
      documentNumber: string,
      files: string[],
      opts: { includeOnSend?: boolean; yes?: boolean; dryRun?: boolean },
    ) => {
      const { attachInvoiceFiles } = defaultFortnoxOperations;
      if (
        !(await confirmMutation(
          `Attach ${files.length} file(s) to invoice ${documentNumber}`,
          opts,
          {
            files,
            includeOnSend: opts.includeOnSend ?? true,
          },
        ))
      ) {
        return;
      }
      const results = await attachInvoiceFiles({
        documentNumber,
        filePaths: files,
        includeOnSend: opts.includeOnSend,
      });
      if (json()) {
        console.log(JSON.stringify({ Attachments: results }, null, 2));
      } else {
        outputList(
          results as unknown as Record<string, unknown>[],
          invoiceAttachmentColumns,
          false,
          results,
        );
      }
    },
  );

invoices
  .command('attachments <documentNumber>')
  .description('List files attached to a customer invoice (F)')
  .addHelpText(
    'after',
    `
This lists files already attached to a customer invoice. To upload local files
and attach them, use \`noxctl invoices attach\`. To link an existing archive
file by ID, use \`noxctl attachments attach F <documentNumber> <fileId>\`.

Example:
  noxctl invoices attachments 91110646`,
  )
  .action(async (documentNumber: string) => {
    const { listInvoiceAttachments } = defaultFortnoxOperations;
    const results = await listInvoiceAttachments(documentNumber);
    outputList(
      results as unknown as Record<string, unknown>[],
      invoiceAttachmentListColumns,
      json(),
      { Attachments: results },
    );
  });

// --- tax ---
const tax = program.command('tax').description('Informational tax and VAT reports');

tax
  .command('report')
  .description('Show the VAT account report for a period (informational)')
  .option('--from <date>', 'From date (YYYY-MM-DD)')
  .option('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Natural period (calendar-year): Q1, 2025-Q3, march/mars, this-quarter, last-quarter, this-month, last-month, ytd, this-year, last-year, or a bare year. Mutually exclusive with --from/--to.',
  )
  .option('--year <number>', 'Financial year', parseInt)
  .addHelpText(
    'after',
    `
Shows VAT-account activity and balances for the period. For the same report
with a convenient \`netVat\` total added, use \`noxctl analytics vat\`.

Examples:
  noxctl tax report --period 2026-Q1
  noxctl tax report --from 2026-01-01 --to 2026-03-31 --year 4`,
  )
  .action(async (opts) => {
    const { generateTaxReport } = defaultFortnoxOperations;
    const range = fromToParams(opts);
    if (!range.fromDate || !range.toDate) {
      fail('tax report requires a period: --from/--to or --period.', 2);
    }
    const data = await generateTaxReport({
      fromDate: range.fromDate,
      toDate: range.toDate,
      financialYear: opts.year,
    });
    if (json()) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(formatTaxReport(data as unknown as Record<string, unknown>));
    }
  });

// --- reports ---
const reports = program
  .command('reports')
  .description('Financial reports (resultat/balansräkning)');

reports
  .command('income')
  .alias('resultat')
  .description('Income statement (resultaträkning)')
  .option(
    '--year <number>',
    'Financial year: Fortnox financial-year id, or the calendar year it starts in (e.g. 2026)',
    parseInt,
  )
  .option('--from <date>', 'From date (YYYY-MM-DD)')
  .option('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Natural period (calendar-year): Q1, 2025-Q3, march/mars, this-quarter, last-quarter, this-month, last-month, ytd, this-year, last-year, or a bare year. Mutually exclusive with --from/--to.',
  )
  .action(async (opts) => {
    const { getIncomeStatement } = defaultFortnoxOperations;
    const data = await getIncomeStatement({
      financialYear: opts.year,
      ...fromToParams(opts),
    });
    if (json()) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(formatFinancialReport(data));
    }
  });

reports
  .command('balance')
  .alias('balans')
  .description('Balance sheet (balansräkning)')
  .option(
    '--year <number>',
    'Financial year: Fortnox financial-year id, or the calendar year it starts in (e.g. 2026)',
    parseInt,
  )
  .option('--to <date>', 'As-of date (YYYY-MM-DD)')
  .action(async (opts) => {
    const { getBalanceSheet } = defaultFortnoxOperations;
    const data = await getBalanceSheet({ financialYear: opts.year, toDate: opts.to });
    if (json()) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(formatFinancialReport(data));
    }
  });

// --- accounts ---
const accounts = program.command('accounts').description('Chart of accounts operations');

accounts
  .command('list')
  .description('List accounts')
  .option('--search <term>', 'Search by account name or number (searches all pages)')
  .option('--year <number>', 'Financial year', parseInt)
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listAccounts } = defaultFortnoxOperations;
    const data = await listAccounts({
      search: opts.search,
      financialYear: opts.year,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    outputList(data.Accounts ?? [], accountListColumns, json(), data, data.MetaInformation);
  });

accounts
  .command('get <number>')
  .description('Get one account')
  .action(async (number: string) => {
    const { getAccount } = defaultFortnoxOperations;
    const data = await getAccount(Number(number));
    outputDetail(data, accountListColumns, json(), 'Account');
  });

accounts
  .command('create')
  .description('Create an account')
  .requiredOption('--number <number>', 'Account number', parseInt)
  .requiredOption('--description <text>', 'Account description')
  .option('--input <file>', 'Additional account data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createAccount } = defaultFortnoxOperations;
    const extra = opts.input
      ? (JSON.parse(
          opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8'),
        ) as Record<string, unknown>)
      : {};
    const fields = { ...extra, Number: opts.number, Description: opts.description };
    if (!(await confirmMutation(`Create account ${opts.number}`, opts, { Account: fields })))
      return;
    const data = await createAccount(fields);
    outputDetail(data, accountListColumns, json(), 'Account');
  });

accounts
  .command('update <number>')
  .description('Update an account')
  .requiredOption('--input <file>', 'Account data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (number: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
    const { updateAccount } = defaultFortnoxOperations;
    const fields = JSON.parse(
      opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8'),
    ) as Record<string, unknown>;
    if (!(await confirmMutation(`Update account ${number}`, opts, { Account: fields }))) return;
    const data = await updateAccount(Number(number), fields);
    outputDetail(data, accountListColumns, json(), 'Account');
  });

accounts
  .command('delete <number>')
  .description('Delete an account')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (number: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteAccount } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete account ${number}`, opts))) return;
    await deleteAccount(Number(number));
    outputConfirmation(
      `Account ${number} deleted.`,
      json(),
      { Number: Number(number), deleted: true },
      undefined,
      'Account',
    );
  });

// --- customers ---
const customers = program.command('customers').description('Customer operations');

customers
  .command('list')
  .description('List/search customers')
  .option('--search <term>', 'Search by name')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listCustomers } = defaultFortnoxOperations;
    const data = await listCustomers({
      search: opts.search,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      Customers: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.Customers ?? [],
      customerListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

customers
  .command('get <customerNumber>')
  .description('Get a single customer')
  .action(async (customerNumber: string) => {
    const { getCustomer } = defaultFortnoxOperations;
    const data = await getCustomer(customerNumber);
    outputDetail(data as Record<string, unknown>, customerDetailColumns, json(), 'Customer');
  });

customers
  .command('create')
  .description('Create a customer')
  .requiredOption('--name <name>', 'Customer name')
  .option('--input <file>', 'Customer data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  noxctl customers create --name "Acme AB" --yes
  echo '{"OrganisationNumber":"556677-8899","Email":"info@acme.se","City":"Stockholm"}' | noxctl customers create --name "Acme AB" --input - --yes`,
  )
  .action(async (opts) => {
    const { createCustomer } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params = { ...input, Name: opts.name };
    if (!(await confirmMutation(`Create customer "${opts.name}"`, opts, { Customer: params }))) {
      return;
    }
    const data = await createCustomer(params);
    outputDetail(data as Record<string, unknown>, customerDetailColumns, json(), 'Customer');
  });

customers
  .command('update <customerNumber>')
  .description('Update a customer')
  .requiredOption('--input <file>', 'Customer data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  echo '{"Email":"new@acme.se","Phone1":"08-123456"}' | noxctl customers update 25 --input - --yes`,
  )
  .action(
    async (customerNumber: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
      const { updateCustomer } = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = JSON.parse(raw) as Record<string, unknown>;
      if (
        !(await confirmMutation(`Update customer ${customerNumber}`, opts, { Customer: fields }))
      ) {
        return;
      }
      const data = await updateCustomer(customerNumber, fields);
      outputDetail(data as Record<string, unknown>, customerDetailColumns, json(), 'Customer');
    },
  );

customers
  .command('delete <customerNumber>')
  .description('Delete a customer')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (customerNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteCustomer } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete customer ${customerNumber}`, opts))) return;
    await deleteCustomer(customerNumber);
    outputConfirmation(
      `Customer ${customerNumber} deleted.`,
      json(),
      { CustomerNumber: customerNumber, deleted: true },
      undefined,
      'Customer',
    );
  });

/** Accept bundle price rows as a bare array or wrapped in Rows / BundlePriceCalculation. */
function bundlePriceRowsFromInput(input: unknown): Record<string, unknown>[] {
  let candidate: unknown = input;
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const record = candidate as Record<string, unknown>;
    const wrapped = record.BundlePriceCalculation;
    candidate =
      wrapped && typeof wrapped === 'object'
        ? (wrapped as Record<string, unknown>).Rows
        : record.Rows;
  }
  if (
    !Array.isArray(candidate) ||
    candidate.some((row) => !row || typeof row !== 'object' || Array.isArray(row))
  ) {
    throw new Error(
      'Bundle price input must be an array of row objects, {"Rows": [...]} or {"BundlePriceCalculation": {"Rows": [...]}}.',
    );
  }
  return candidate as Record<string, unknown>[];
}

// --- articles ---
const articles = program.command('articles').description('Article operations');

articles
  .command('list')
  .description('List/search articles')
  .option('--search <term>', 'Search by description')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listArticles } = defaultFortnoxOperations;
    const data = await listArticles({
      search: opts.search,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      Articles: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(envelope.Articles ?? [], articleListColumns, json(), data, envelope.MetaInformation);
  });

articles
  .command('get <articleNumber>')
  .description('Get a single article')
  .action(async (articleNumber: string) => {
    const { getArticle } = defaultFortnoxOperations;
    const data = await getArticle(articleNumber);
    outputDetail(data as Record<string, unknown>, articleDetailColumns, json(), 'Article');
  });

articles
  .command('create')
  .description('Create an article')
  .requiredOption('--description <text>', 'Article description')
  .option('--article-number <number>', 'Article number (auto-generated if omitted)')
  .option('--input <file>', 'Article data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  noxctl articles create --description "Konsulttimme" --yes
  echo '{"SalesPrice":1500,"Unit":"tim","SalesAccount":3001,"VAT":25}' | noxctl articles create --description "Konsulttimme" --input - --yes`,
  )
  .action(async (opts) => {
    const { createArticle } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params: Record<string, unknown> = { ...input, Description: opts.description };
    if (opts.articleNumber) params.ArticleNumber = opts.articleNumber;
    if (
      !(await confirmMutation(`Create article "${opts.description}"`, opts, { Article: params }))
    ) {
      return;
    }
    const data = await createArticle(params);
    outputDetail(data as Record<string, unknown>, articleDetailColumns, json(), 'Article');
  });

articles
  .command('update <articleNumber>')
  .description('Update an article')
  .requiredOption('--input <file>', 'Article data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  echo '{"SalesPrice":1800}' | noxctl articles update 1 --input - --yes`,
  )
  .action(
    async (articleNumber: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
      const { updateArticle } = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = JSON.parse(raw) as Record<string, unknown>;
      if (!(await confirmMutation(`Update article ${articleNumber}`, opts, { Article: fields }))) {
        return;
      }
      const data = await updateArticle(articleNumber, fields);
      outputDetail(data as Record<string, unknown>, articleDetailColumns, json(), 'Article');
    },
  );

articles
  .command('bundle-prices')
  .description(
    'Calculate the prices of the articles in one or more bundles (pure calculation; Fortnox does not save anything)',
  )
  .requiredOption(
    '--input <file>',
    'Rows as JSON: an array, {"Rows": [...]} or {"BundlePriceCalculation": {"Rows": [...]}} (or - for stdin)',
  )
  .addHelpText(
    'after',
    `
Each row needs the bundle's Price and Bundle.SubRows, where every sub row has
BundleSubItem.AmountInBundle (amount per bundle) and BundleSubItem.SalesPriceInBundle
(the article's base price in the price list). Set UserPrice and Price on a sub row to
keep its price fixed. To also get the price adjustment row, add a sub row with
BundleSubItem.PriceAdjustment true and set Quantity on every row.

This calls Fortnox's articles-v2 calculation endpoint, which does not save anything,
so it needs no confirmation. It always uses v2, even with NOXCTL_FORTNOX_DOCUMENT_API=classic.

Examples:
  echo '[{"Price":1100,"Bundle":{"SubRows":[{"BundleSubItem":{"AmountInBundle":2,"SalesPriceInBundle":200}},{"BundleSubItem":{"AmountInBundle":3,"SalesPriceInBundle":300}}]}}]' | noxctl articles bundle-prices --input -`,
  )
  .action(async (opts: { input: string }) => {
    const { calculateBundlePrices } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const rows = bundlePriceRowsFromInput(JSON.parse(raw) as unknown);
    const data = await calculateBundlePrices(rows);
    outputList(bundlePriceLines(data), bundlePriceColumns, json(), data);
  });

articles
  .command('delete <articleNumber>')
  .description('Delete an article')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (articleNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteArticle } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete article ${articleNumber}`, opts))) return;
    await deleteArticle(articleNumber);
    outputConfirmation(
      `Article ${articleNumber} deleted.`,
      json(),
      { ArticleNumber: articleNumber, deleted: true },
      undefined,
      'Article',
    );
  });

// --- suppliers ---
const suppliers = program.command('suppliers').description('Supplier operations');

suppliers
  .command('list')
  .description('List/search suppliers')
  .option('--search <term>', 'Search by name')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listSuppliers } = defaultFortnoxOperations;
    const data = await listSuppliers({
      search: opts.search,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      Suppliers: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.Suppliers ?? [],
      supplierListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

suppliers
  .command('get <supplierNumber>')
  .description('Get a single supplier')
  .action(async (supplierNumber: string) => {
    const { getSupplier } = defaultFortnoxOperations;
    const data = await getSupplier(supplierNumber);
    outputDetail(data as Record<string, unknown>, supplierDetailColumns, json(), 'Supplier');
  });

suppliers
  .command('create')
  .description('Create a supplier')
  .requiredOption('--name <name>', 'Supplier name')
  .option('--input <file>', 'Supplier data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  noxctl suppliers create --name "Dustin AB" --yes
  echo '{"OrganisationNumber":"556123-4567","BG":"123-4567","Email":"faktura@dustin.se"}' | noxctl suppliers create --name "Dustin AB" --input - --yes`,
  )
  .action(async (opts) => {
    const { createSupplier } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params = { ...input, Name: opts.name };
    if (!(await confirmMutation(`Create supplier "${opts.name}"`, opts, { Supplier: params }))) {
      return;
    }
    const data = await createSupplier(params);
    outputDetail(data as Record<string, unknown>, supplierDetailColumns, json(), 'Supplier');
  });

suppliers
  .command('update <supplierNumber>')
  .description('Update a supplier')
  .requiredOption('--input <file>', 'Supplier data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  echo '{"Email":"new@dustin.se","BG":"765-4321"}' | noxctl suppliers update 1 --input - --yes`,
  )
  .action(
    async (supplierNumber: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
      const { updateSupplier } = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = JSON.parse(raw) as Record<string, unknown>;
      if (
        !(await confirmMutation(`Update supplier ${supplierNumber}`, opts, { Supplier: fields }))
      ) {
        return;
      }
      const data = await updateSupplier(supplierNumber, fields);
      outputDetail(data as Record<string, unknown>, supplierDetailColumns, json(), 'Supplier');
    },
  );

// --- noxfinans (Fortnox Finans / Fakturaservice) ---
const noxFinans = program
  .command('noxfinans')
  .alias('fakturaservice')
  .description('Fortnox Finans / Fakturaservice: send invoices and manage reminders');

noxFinans.addHelpText(
  'after',
  `
Hands existing customer invoices to Fortnox Finans (distribution, OCR/payment
matching, reminders) and manages them there. Needs Fortnox Finans activated on
the company and the "noxfinansinvoice" scope: run \`noxctl init --with-noxfinans\`.

WARNING: \`send\` is irreversible and charged by Fortnox. The invoice goes out to
the customer and the reminder process starts, even in a regular Fortnox test
company — only a dedicated Fortnox Finans sandbox is safe. Use --dry-run first.`,
);

noxFinans
  .command('get <invoiceNumber>')
  .description('Show the Fortnox Finans status of an invoice (read-only)')
  .addHelpText(
    'after',
    `
Example:
  noxctl noxfinans get 7201`,
  )
  .action(async (invoiceNumber: string) => {
    const { getNoxFinansInvoice } = defaultFortnoxOperations;
    const data = await getNoxFinansInvoice(invoiceNumber);
    outputDetail(data, noxFinansInvoiceColumns, json(), 'NoxFinansInvoice');
  });

noxFinans
  .command('send <invoiceNumber>')
  .description('Send an existing invoice with Fortnox Finans (irreversible, charged)')
  .addOption(
    new Option(
      '--service <service>',
      'LEDGERBASE (Service Full/Light, per company settings) or REMINDER (reminder service)',
    )
      .choices(['LEDGERBASE', 'REMINDER'])
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      '--send-method <method>',
      'How Fortnox Finans distributes it: EMAIL, LETTER, EINVOICE or NONE (not with REMINDER)',
    )
      .choices(['EMAIL', 'LETTER', 'EINVOICE', 'NONE'])
      .makeOptionMandatory(),
  )
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Preconditions (Fortnox): invoice exists, open balance > 0, currency SEK, invoice
date at most two years old, name/address/zip/city filled in, at least one row,
not an interest invoice. Status, OCR number and PDF link can take from a minute
to several hours to appear; follow up with \`noxctl noxfinans get\`.

Example:
  noxctl noxfinans send 7201 --service LEDGERBASE --send-method EMAIL --dry-run`,
  )
  .action(
    async (
      invoiceNumber: string,
      opts: {
        service: 'LEDGERBASE' | 'REMINDER';
        sendMethod: 'EMAIL' | 'LETTER' | 'EINVOICE' | 'NONE';
        yes?: boolean;
        dryRun?: boolean;
      },
    ) => {
      const { noxFinansSendPayload } = await import('./operations/noxfinans-invoices.js');
      const { sendNoxFinansInvoice } = defaultFortnoxOperations;
      const params = { service: opts.service, sendMethod: opts.sendMethod };
      const payload = noxFinansSendPayload(invoiceNumber, params);
      if (
        !(await confirmMutation(
          `Send invoice ${invoiceNumber} with Fortnox Finans (${opts.service}, ${opts.sendMethod}) — this distributes it to the customer and is charged`,
          opts,
          payload,
        ))
      ) {
        return;
      }
      const data = await sendNoxFinansInvoice(invoiceNumber, params);
      outputConfirmation(
        `Invoice ${invoiceNumber} sent to Fortnox Finans. Status, OCR and PDF can take a while; check with \`noxctl noxfinans get ${invoiceNumber}\`.`,
        json(),
        data,
        noxFinansInvoiceColumns,
        'NoxFinansInvoice',
      );
    },
  );

noxFinans
  .command('pause <invoiceNumber>')
  .description('Pause the Fortnox Finans reminder process until a date (max 60 days)')
  .requiredOption('--until <date>', 'Paused up to and including this date (YYYY-MM-DD)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Only invoices with status OPEN can be paused. The date must be in the future and,
if the invoice is already paused, later than the current pause date.

Example:
  noxctl noxfinans pause 7201 --until 2026-12-15 --dry-run`,
  )
  .action(
    async (invoiceNumber: string, opts: { until: string; yes?: boolean; dryRun?: boolean }) => {
      const { pauseNoxFinansInvoice } = defaultFortnoxOperations;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.until)) {
        fail(`Invalid --until: ${opts.until} (expected YYYY-MM-DD)`, 2);
      }
      const payload = { NoxFinansInvoice: { PausedUntilDate: opts.until } };
      if (
        !(await confirmMutation(
          `Pause Fortnox Finans invoice ${invoiceNumber} until ${opts.until}`,
          opts,
          payload,
        ))
      ) {
        return;
      }
      const data = await pauseNoxFinansInvoice(invoiceNumber, opts.until);
      outputConfirmation(
        `Invoice ${invoiceNumber} paused in Fortnox Finans until ${opts.until}.`,
        json(),
        data,
        noxFinansInvoiceColumns,
        'NoxFinansInvoice',
      );
    },
  );

for (const action of [
  {
    command: 'unpause',
    description: 'Lift a manual pause immediately (system pauses cannot be lifted)',
    label: 'Unpause',
    done: 'unpaused',
    exportName: 'unpauseNoxFinansInvoice',
  },
  {
    command: 'stop',
    description: 'Remove the invoice from the Fortnox Finans process (no more automatic reminders)',
    label: 'Stop the Fortnox Finans process for',
    done: 'removed from the Fortnox Finans process',
    exportName: 'stopNoxFinansInvoice',
  },
  {
    command: 'take-fees',
    description: 'Let the company pay the fees added to the invoice instead of the customer',
    label: 'Take the fees (the company pays) for',
    done: 'fees taken by the company',
    exportName: 'takeFeesNoxFinansInvoice',
  },
] as const) {
  noxFinans
    .command(`${action.command} <invoiceNumber>`)
    .description(action.description)
    .option('-y, --yes', 'Skip confirmation prompt')
    .option('--dry-run', 'Preview the action without sending it')
    .addHelpText(
      'after',
      `
Not available for invoices in the old Noxbox platform.

Example:
  noxctl noxfinans ${action.command} 7201 --dry-run`,
    )
    .action(async (invoiceNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
      const run = defaultFortnoxOperations[action.exportName];
      if (
        !(await confirmMutation(`${action.label} Fortnox Finans invoice ${invoiceNumber}`, opts))
      ) {
        return;
      }
      const data = await run(invoiceNumber);
      outputConfirmation(
        `Invoice ${invoiceNumber}: ${action.done}.`,
        json(),
        data,
        noxFinansInvoiceColumns,
        'NoxFinansInvoice',
      );
    });
}

noxFinans
  .command('report-payment <invoiceNumber>')
  .description('Report a payment the customer made directly to the company')
  .requiredOption('--amount <amount>', 'Paid amount (SEK)', parseFloat)
  .option('--method-code <code>', 'Payment method code, e.g. BG or PG (needed when bookkept)')
  .option('--account <account>', 'Account to bookkeep on, e.g. 1930 (needed when bookkept)', (v) =>
    parsePositiveInteger(v),
  )
  .option('--client-takes-fees', 'The company pays the customer fees', false)
  .option('--no-bookkeep', 'Do not bookkeep the payment in Fortnox')
  .option('--no-report-to-finance', 'Do not report the payment to Fortnox Finans')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
By default the payment is both bookkept in Fortnox and reported to Fortnox Finans
(Fortnox's usual case). Not available for invoices in the old Noxbox platform.

Example:
  noxctl noxfinans report-payment 7201 --amount 500 --method-code BG --account 1930 --dry-run`,
  )
  .action(
    async (
      invoiceNumber: string,
      opts: {
        amount: number;
        methodCode?: string;
        account?: number;
        clientTakesFees: boolean;
        bookkeep: boolean;
        reportToFinance: boolean;
        yes?: boolean;
        dryRun?: boolean;
      },
    ) => {
      const { noxFinansPaymentPayload } = await import('./operations/noxfinans-invoices.js');
      const { reportNoxFinansInvoicePayment } = defaultFortnoxOperations;
      const payment = {
        PaymentAmount: opts.amount,
        ...(opts.methodCode !== undefined ? { PaymentMethodCode: opts.methodCode } : {}),
        ...(opts.account !== undefined ? { PaymentMethodAccount: opts.account } : {}),
        ClientTakesFees: opts.clientTakesFees,
        BookkeepPaymentInFortnox: opts.bookkeep,
        ReportToFinance: opts.reportToFinance,
      };
      const payload = noxFinansPaymentPayload(payment);
      if (
        !(await confirmMutation(
          `Report a payment of ${opts.amount} on Fortnox Finans invoice ${invoiceNumber}`,
          opts,
          payload,
        ))
      ) {
        return;
      }
      const data = await reportNoxFinansInvoicePayment(invoiceNumber, payment);
      outputConfirmation(
        `Payment of ${opts.amount} reported for invoice ${invoiceNumber} in Fortnox Finans.`,
        json(),
        data,
        noxFinansInvoiceColumns,
        'NoxFinansInvoice',
      );
    },
  );

// --- supplier-invoices ---
const supplierInvoices = program
  .command('supplier-invoices')
  .alias('si')
  .description('Supplier invoice operations (leverantörsfakturor)');

supplierInvoices.addHelpText(
  'after',
  `
For files, \`attachments\` lists files already connected to a supplier invoice
and \`file\` downloads one by its file ID. To connect an existing inbox file,
use \`connect-file\`; to upload a file into the inbox first, use
\`noxctl inbox upload\`. Vouchers have their own \`vouchers attach\`,
\`vouchers attachments\`, and \`vouchers file\` commands.`,
);

supplierInvoices
  .command('list')
  .description('List/filter supplier invoices')
  .option(
    '--filter <filter>',
    'Filter: cancelled, fullypaid, unpaid, unpaidoverdue, unbooked, pendingpayment, authorizepending',
  )
  .option('--supplier <number>', 'Filter by supplier number')
  .option('--from <date>', 'From date (YYYY-MM-DD)')
  .option('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Natural period (calendar-year): Q1, 2025-Q3, march/mars, this-quarter, last-quarter, this-month, last-month, ytd, this-year, last-year, or a bare year. Mutually exclusive with --from/--to.',
  )
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listSupplierInvoices } = defaultFortnoxOperations;
    const data = await listSupplierInvoices({
      filter: opts.filter,
      supplierNumber: opts.supplier,
      ...fromToParams(opts),
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      SupplierInvoices: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.SupplierInvoices ?? [],
      supplierInvoiceListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

supplierInvoices
  .command('get <givenNumber>')
  .description('Get a single supplier invoice')
  .action(async (givenNumber: string) => {
    const { getSupplierInvoice } = defaultFortnoxOperations;
    const data = await getSupplierInvoice(givenNumber);
    outputDetail(
      data as Record<string, unknown>,
      supplierInvoiceDetailColumns,
      json(),
      'SupplierInvoice',
    );
  });

supplierInvoices
  .command('create')
  .description('Create a supplier invoice')
  .requiredOption('--supplier <number>', 'Supplier number')
  .requiredOption('--input <file>', 'Invoice data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  echo '{"InvoiceDate":"2026-03-01","DueDate":"2026-03-30","Total":1250,"OCR":"12345","SupplierInvoiceRows":[{"Account":6570,"Debit":1000,"Credit":0},{"Account":2641,"Debit":250,"Credit":0},{"Account":2440,"Debit":0,"Credit":1250}]}' | noxctl supplier-invoices create --supplier 1 --input - --dry-run`,
  )
  .action(async (opts) => {
    const { createSupplierInvoice } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const input = JSON.parse(raw) as Record<string, unknown>;
    const params = { SupplierNumber: opts.supplier, ...input };
    if (
      !(await confirmMutation(`Create supplier invoice for supplier ${opts.supplier}`, opts, {
        SupplierInvoice: params,
      }))
    ) {
      return;
    }
    const data = await createSupplierInvoice(params);
    outputDetail(
      data as Record<string, unknown>,
      supplierInvoiceDetailColumns,
      json(),
      'SupplierInvoice',
    );
  });

supplierInvoices
  .command('bookkeep <givenNumber>')
  .description('Bookkeep a supplier invoice')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (givenNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { bookkeepSupplierInvoice } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Bookkeep supplier invoice ${givenNumber}`, opts))) {
      return;
    }
    const data = await bookkeepSupplierInvoice(givenNumber);
    outputConfirmation(
      `Supplier invoice ${givenNumber} bookkeept.`,
      json(),
      data,
      supplierInvoiceConfirmColumns,
      'SupplierInvoice',
    );
  });

supplierInvoices
  .command('update <givenNumber>')
  .description('Update a supplier invoice')
  .requiredOption('--input <file>', 'Invoice data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (givenNumber: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
    const { updateSupplierInvoice } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = JSON.parse(raw) as Record<string, unknown>;
    if (
      !(await confirmMutation(`Update supplier invoice ${givenNumber}`, opts, {
        SupplierInvoice: fields,
      }))
    )
      return;
    const data = await updateSupplierInvoice(givenNumber, fields);
    outputDetail(data, supplierInvoiceDetailColumns, json(), 'SupplierInvoice');
  });

for (const action of [
  {
    command: 'approval-bookkeep',
    label: 'Approval-bookkeep',
    exportName: 'approvalBookkeepSupplierInvoice',
  },
  {
    command: 'approval-payment',
    label: 'Payment-approve',
    exportName: 'approvalPaymentSupplierInvoice',
  },
  { command: 'cancel', label: 'Cancel', exportName: 'cancelSupplierInvoice' },
  { command: 'credit', label: 'Credit', exportName: 'creditSupplierInvoice' },
] as const) {
  supplierInvoices
    .command(`${action.command} <givenNumber>`)
    .description(`${action.label} a supplier invoice`)
    .option('-y, --yes', 'Skip confirmation prompt')
    .option('--dry-run', 'Preview the action without sending it')
    .action(async (givenNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
      const operations = defaultFortnoxOperations;
      if (!(await confirmMutation(`${action.label} supplier invoice ${givenNumber}`, opts))) return;
      const data = await operations[action.exportName](givenNumber);
      outputConfirmation(
        `Supplier invoice ${givenNumber}: ${action.command} completed.`,
        json(),
        data,
        supplierInvoiceConfirmColumns,
        'SupplierInvoice',
      );
    });
}

supplierInvoices
  .command('attachments <givenNumber>')
  .description(
    'List files (e.g. the scanned/received invoice) attached to a supplier invoice — works for unbooked/authorizepending invoices too',
  )
  .addHelpText(
    'after',
    `
This lists file connections already on the supplier invoice; it does not
upload files. Use \`noxctl inbox upload <file>\` to store a file, then
\`noxctl supplier-invoices connect-file <givenNumber> <fileId>\` to connect it.

Example:
  noxctl supplier-invoices attachments 1`,
  )
  .action(async (givenNumber: string) => {
    const { listSupplierInvoiceAttachments } = defaultFortnoxOperations;
    const attachments = await listSupplierInvoiceAttachments(givenNumber);
    if (json()) {
      console.log(JSON.stringify({ Attachments: attachments }, null, 2));
    } else {
      outputList(
        attachments as unknown as Record<string, unknown>[],
        supplierInvoiceAttachmentColumns,
        false,
        attachments,
      );
    }
  });

supplierInvoices
  .command('file <fileId>')
  .description(
    'Download a file attached to a supplier invoice (get the fileId from "supplier-invoices attachments")',
  )
  .option(
    '-f, --file <path>',
    'Write the file here (- for stdout; default: supplier-invoice-file-<fileId><ext>)',
  )
  .option('--overwrite', 'Allow replacing an existing regular file')
  .addHelpText(
    'after',
    `
Examples:
  noxctl supplier-invoices attachments 1
  noxctl supplier-invoices file c7e578d8-59a7-4e00-b29b-b99e4d9ede63
  noxctl supplier-invoices file c7e578d8-59a7-4e00-b29b-b99e4d9ede63 --file invoice-scan.pdf`,
  )
  .action(async (fileId: string, opts: { file?: string; overwrite?: boolean }) => {
    const { getSupplierInvoiceFile } = defaultFortnoxOperations;
    const { extensionForMime } = defaultFortnoxOperations;
    const { safeLocalOutputPath, writeBinaryFile } = await import('./safe-file-output.js');
    const toStdout = opts.file === '-';

    if (toStdout && program.opts().output === 'json') {
      throw new Error(
        '--file - writes raw file bytes to stdout and cannot be combined with --output json.',
      );
    }

    const file = await getSupplierInvoiceFile(fileId);

    if (toStdout) {
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(file.buffer, (err) => (err ? reject(err) : resolve()));
      });
      return;
    }

    const path =
      opts.file ??
      safeLocalOutputPath('supplier-invoice-file-', fileId, extensionForMime(file.contentType));
    const savedPath = writeBinaryFile(path, file.buffer, opts.overwrite);
    outputConfirmation(
      `File saved to ${savedPath} (${file.contentType}, ${file.buffer.length} bytes).`,
      json(),
      {
        FileId: fileId,
        Path: savedPath,
        ContentType: file.contentType,
        Bytes: file.buffer.length,
      },
    );
  });

// --- company ---
const company = program.command('company').description('Company operations');

company
  .command('info')
  .description('Get company information')
  .action(async () => {
    const { getCompanyInfo } = defaultFortnoxOperations;
    const data = await getCompanyInfo();
    outputDetail(
      data as Record<string, unknown>,
      companyDetailColumns,
      json(),
      'CompanyInformation',
    );
  });

// --- vouchers ---
const vouchers = program.command('vouchers').description('Voucher operations');

vouchers
  .command('list')
  .description('List vouchers')
  .option('--series <series>', 'Voucher series (e.g. "A")')
  .option('--from <date>', 'From date (YYYY-MM-DD)')
  .option('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Natural period (calendar-year): Q1, 2025-Q3, march/mars, this-quarter, last-quarter, this-month, last-month, ytd, this-year, last-year, or a bare year. Mutually exclusive with --from/--to.',
  )
  .option('--year <number>', 'Financial year', parseInt)
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listVouchers } = defaultFortnoxOperations;
    const data = await listVouchers({
      series: opts.series,
      ...fromToParams(opts),
      financialYear: opts.year,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      Vouchers: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(envelope.Vouchers ?? [], voucherListColumns, json(), data, envelope.MetaInformation);
  });

vouchers
  .command('get <series> <voucherNumber>')
  .description('Get a single voucher with rows (account, debit, credit)')
  .option('--year <number>', 'Financial year', parseInt)
  .action(async (series: string, voucherNumber: string, opts: { year?: number }) => {
    const { getVoucher } = defaultFortnoxOperations;
    const data = await getVoucher(series, voucherNumber, opts.year);
    if (json()) {
      console.log(JSON.stringify({ Voucher: data }, null, 2));
    } else {
      outputDetail(data as Record<string, unknown>, voucherDetailColumns, false);
      const rows = (data as Record<string, unknown>).VoucherRows as Record<string, unknown>[];
      if (rows?.length) {
        console.log('\nRows:');
        outputList(rows, voucherRowColumns, false, rows);
      }
    }
  });

vouchers
  .command('get-many')
  .description('Get several vouchers with rows in one call (a ref list or a whole period)')
  .option(
    '--ref <series/number...>',
    'Voucher reference such as A/12; repeat the option or list several (1-50). Mutually exclusive with --from/--to/--period/--series/--limit.',
    (value: string, previous: { series: string; number: string }[] = []) => [
      ...previous,
      parseVoucherReference(value),
    ],
  )
  .option('--series <series>', 'Period mode: only this voucher series (e.g. "A")')
  .option('--from <date>', 'Period mode: from date (YYYY-MM-DD)')
  .option('--to <date>', 'Period mode: to date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Period mode, natural period (calendar-year): Q1, 2025-Q3, march/mars, this-quarter, last-quarter, this-month, last-month, ytd, this-year, last-year, or a bare year. Mutually exclusive with --from/--to.',
  )
  .option(
    '--year <number>',
    'Financial year (recommended for past years — voucher numbers reset between financial years)',
    parsePositiveInteger,
  )
  .option(
    '--limit <number>',
    'Period mode: max vouchers whose rows are fetched (default 100, max 200)',
    parsePositiveInteger,
  )
  .addHelpText(
    'after',
    `
Replaces one "vouchers get" per voucher. Rows are fetched one voucher at a time; a
voucher that fails is reported in the errors list and does not stop the others.
If the period holds more vouchers than --limit, the output says so (truncated).

Examples:
  noxctl vouchers get-many --ref A/12 --ref A/13 --year 4
  noxctl vouchers get-many --period last-month --series A
  noxctl vouchers get-many --from 2026-10-01 --to 2026-10-31 --limit 200 --output json`,
  )
  .action(
    async (opts: {
      ref?: { series: string; number: string }[];
      series?: string;
      from?: string;
      to?: string;
      period?: string;
      year?: number;
      limit?: number;
    }) => {
      const { getVouchers } = defaultFortnoxOperations;
      const range = fromToParams(opts);
      if (opts.ref) {
        if (range.fromDate || range.toDate || opts.series || opts.limit !== undefined) {
          fail(
            'vouchers get-many: --ref cannot be combined with --from/--to/--period/--series/--limit (explicit list and period are mutually exclusive).',
            2,
          );
        }
      } else if (!range.fromDate || !range.toDate) {
        fail(
          'vouchers get-many requires --ref <series/number...> or a complete period (--from and --to, or --period).',
          2,
        );
      }
      const result = await getVouchers({
        vouchers: opts.ref,
        series: opts.series,
        ...range,
        financialYear: opts.year,
        limit: opts.limit,
      });
      if (json()) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatVouchersWithRows(result));
      }
    },
  );

vouchers
  .command('create')
  .description('Create a voucher')
  .requiredOption('--input <file>', 'Voucher data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  echo '{"Description":"Bankkostnad","TransactionDate":"2026-03-01","VoucherRows":[{"Account":6570,"Debit":500},{"Account":1930,"Credit":500}]}' | noxctl vouchers create --input - --dry-run`,
  )
  .action(async (opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
    const { createVoucher } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const params = JSON.parse(raw) as Record<string, unknown>;
    if (
      !(await confirmMutation(`Create voucher "${String(params.Description || '')}"`, opts, {
        Voucher: params,
      }))
    ) {
      return;
    }
    const data = await createVoucher(params);
    outputDetail(data as Record<string, unknown>, voucherDetailColumns, json(), 'Voucher');
  });

vouchers
  .command('attach <series> <number> <files...>')
  .description('Upload receipt/underlag files and link them to a voucher')
  .option('--year <number>', 'Financial year (resolved from the voucher date if omitted)', parseInt)
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without uploading')
  .addHelpText(
    'after',
    `
Examples:
  noxctl vouchers attach A 60 receipt.pdf
  noxctl vouchers attach A 61 ica.pdf lunch.jpg --year 4`,
  )
  .action(
    async (
      series: string,
      voucherNumber: string,
      files: string[],
      opts: { year?: number; yes?: boolean; dryRun?: boolean },
    ) => {
      const { attachVoucherFiles } = defaultFortnoxOperations;
      if (
        !(await confirmMutation(
          `Attach ${files.length} file(s) to voucher ${series}/${voucherNumber}`,
          opts,
          { files, year: opts.year },
        ))
      ) {
        return;
      }
      const results = await attachVoucherFiles({
        series,
        voucherNumber,
        filePaths: files,
        financialYear: opts.year,
      });
      if (json()) {
        console.log(JSON.stringify({ Attachments: results }, null, 2));
      } else {
        outputList(
          results as unknown as Record<string, unknown>[],
          voucherAttachmentColumns,
          false,
          results,
        );
      }
    },
  );

vouchers
  .command('attachments <series> <voucherNumber>')
  .description('List files (receipts/underlag) attached to a voucher')
  .option(
    '--year <number>',
    'Financial year (recommended — voucher numbers reset between financial years)',
    parseInt,
  )
  .action(async (series: string, voucherNumber: string, opts: { year?: number }) => {
    const { listVoucherAttachments } = defaultFortnoxOperations;
    const attachments = await listVoucherAttachments(series, voucherNumber, opts.year);
    if (json()) {
      console.log(JSON.stringify({ Attachments: attachments }, null, 2));
    } else {
      outputList(
        attachments as unknown as Record<string, unknown>[],
        voucherAttachmentColumns,
        false,
        attachments,
      );
    }
  });

vouchers
  .command('attachment-overview')
  .description('Show which vouchers in a period have or lack attached files')
  .option('--series <series>', 'Only this voucher series (e.g. "A")')
  .option('--from <date>', 'From date (YYYY-MM-DD)')
  .option('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Natural period (calendar-year): Q1, 2025-Q3, march/mars, this-quarter, last-quarter, this-month, last-month, ytd, this-year, last-year, or a bare year. Mutually exclusive with --from/--to.',
  )
  .option(
    '--year <number>',
    'Financial year (recommended for past years — voucher numbers reset between financial years)',
    parsePositiveInteger,
  )
  .option(
    '--only-missing',
    'List only vouchers without attachments (counts cover the whole period)',
  )
  .addHelpText(
    'after',
    `
Two list calls and an in-memory join — not one request per voucher. At most 500
vouchers are listed; the counts always cover the whole period.
Needs the Fortnox "connectfile" scope (in the default set); file connections that point
into the file archive may also need "archive" (run \`noxctl init --with-archive\`).
A missing scope makes Fortnox answer with an authorization error (403).

Examples:
  noxctl vouchers attachment-overview --period last-month
  noxctl vouchers attachment-overview --from 2026-10-01 --to 2026-10-31 --series A --only-missing`,
  )
  .action(
    async (opts: {
      series?: string;
      from?: string;
      to?: string;
      period?: string;
      year?: number;
      onlyMissing?: boolean;
    }) => {
      const { getVoucherAttachmentOverview } = defaultFortnoxOperations;
      const range = fromToParams(opts);
      if (!range.fromDate || !range.toDate) {
        fail('vouchers attachment-overview requires a period: --from/--to or --period.', 2);
      }
      const overview = await getVoucherAttachmentOverview({
        fromDate: range.fromDate,
        toDate: range.toDate,
        series: opts.series,
        financialYear: opts.year,
        onlyMissing: opts.onlyMissing,
      });
      if (json()) {
        console.log(JSON.stringify(overview, null, 2));
      } else {
        console.log(formatVoucherAttachmentOverview(overview));
      }
    },
  );

vouchers
  .command('file <fileId>')
  .description('Download a file attached to a voucher (get the fileId from "vouchers attachments")')
  .option(
    '-f, --file <path>',
    'Write the file here (- for stdout; default: voucher-file-<fileId><ext>)',
  )
  .addHelpText(
    'after',
    `
Examples:
  noxctl vouchers attachments A 60 --year 4
  noxctl vouchers file c7e578d8-59a7-4e00-b29b-b99e4d9ede63
  noxctl vouchers file c7e578d8-59a7-4e00-b29b-b99e4d9ede63 --file receipt.pdf`,
  )
  .action(async (fileId: string, opts: { file?: string }) => {
    const { getVoucherFile, extensionForMime } = defaultFortnoxOperations;
    const toStdout = opts.file === '-';

    if (toStdout && program.opts().output === 'json') {
      throw new Error(
        '--file - writes raw file bytes to stdout and cannot be combined with --output json.',
      );
    }

    const file = await getVoucherFile(fileId);

    if (toStdout) {
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(file.buffer, (err) => (err ? reject(err) : resolve()));
      });
      return;
    }

    const path = opts.file ?? `voucher-file-${fileId}${extensionForMime(file.contentType)}`;
    writeFileSync(path, file.buffer);
    outputConfirmation(
      `File saved to ${path} (${file.contentType}, ${file.buffer.length} bytes).`,
      json(),
      {
        FileId: fileId,
        Path: path,
        ContentType: file.contentType,
        Bytes: file.buffer.length,
      },
    );
  });

vouchers
  .command('connection <fileId>')
  .description('Get voucher file-connection metadata')
  .action(async (fileId: string) => {
    const { getVoucherFileConnection } = defaultFortnoxOperations;
    const result = await getVoucherFileConnection(fileId);
    outputDetail(result, voucherAttachmentColumns, json(), 'VoucherFileConnection');
  });
vouchers
  .command('detach <fileId>')
  .description('Detach a file from its voucher')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without detaching')
  .action(async (fileId: string, opts) => {
    const { deleteVoucherFileConnection } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete voucher file connection ${fileId}`, opts))) return;
    await deleteVoucherFileConnection(fileId);
    outputConfirmation(`Voucher file connection ${fileId} deleted.`, json(), {
      FileId: fileId,
      detached: true,
    });
  });

supplierInvoices
  .command('connection <fileId>')
  .description('Get supplier-invoice file-connection metadata')
  .action(async (fileId: string) => {
    const { getSupplierInvoiceFileConnection } = defaultFortnoxOperations;
    const result = await getSupplierInvoiceFileConnection(fileId);
    outputDetail(result, supplierInvoiceAttachmentColumns, json(), 'SupplierInvoiceFileConnection');
  });
supplierInvoices
  .command('connect-file <givenNumber> <fileId>')
  .description('Connect an existing inbox file to a supplier invoice')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview exact payload')
  .action(async (givenNumber: string, fileId: string, opts) => {
    const payload = { SupplierInvoiceNumber: givenNumber, FileId: fileId };
    if (
      !(await confirmMutation(`Connect file ${fileId} to supplier invoice ${givenNumber}`, opts, {
        SupplierInvoiceFileConnection: payload,
      }))
    )
      return;
    const { createSupplierInvoiceFileConnection } = defaultFortnoxOperations;
    const result = await createSupplierInvoiceFileConnection(givenNumber, fileId);
    outputDetail(result, supplierInvoiceAttachmentColumns, json(), 'SupplierInvoiceFileConnection');
  });
supplierInvoices
  .command('detach-file <fileId>')
  .description('Detach a file from a supplier invoice')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without detaching')
  .action(async (fileId: string, opts) => {
    const { deleteSupplierInvoiceFileConnection } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete supplier invoice file connection ${fileId}`, opts))) return;
    await deleteSupplierInvoiceFileConnection(fileId);
    outputConfirmation(`Supplier invoice file connection ${fileId} deleted.`, json(), {
      FileId: fileId,
      detached: true,
    });
  });

supplierInvoices
  .command('comments <givenNumber>')
  .description('List the comment log of a supplier invoice')
  .addHelpText(
    'after',
    `
Example:
  noxctl supplier-invoices comments 1`,
  )
  .action(async (givenNumber: string) => {
    const { listSupplierInvoiceComments } = defaultFortnoxOperations;
    const comments = await listSupplierInvoiceComments(givenNumber);
    outputList(comments, supplierInvoiceCommentColumns, json(), comments);
  });
supplierInvoices
  .command('add-comment <givenNumber> <comment>')
  .description('Add a comment to a supplier invoice comment log')
  .addHelpText(
    'after',
    `
Example:
  noxctl supplier-invoices add-comment 1 "Kontrollerad" --dry-run`,
  )
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (givenNumber: string, comment: string, opts) => {
    const { createSupplierInvoiceComment } = defaultFortnoxOperations;
    const payload = { SupplierInvoiceCommentLog: { Comment: comment } };
    if (!(await confirmMutation(`Add comment to supplier invoice ${givenNumber}`, opts, payload)))
      return;
    const data = await createSupplierInvoiceComment(givenNumber, { Comment: comment });
    outputDetail(data, supplierInvoiceCommentColumns, json(), 'SupplierInvoiceCommentLog');
  });
supplierInvoices
  .command('delete-comment <givenNumber> <commentId>')
  .description('Delete a comment from a supplier invoice comment log')
  .addHelpText(
    'after',
    `
Example:
  noxctl supplier-invoices delete-comment 1 c-1 --dry-run`,
  )
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without deleting')
  .action(async (givenNumber: string, commentId: string, opts) => {
    const { deleteSupplierInvoiceComment } = defaultFortnoxOperations;
    if (
      !(await confirmMutation(
        `Delete comment ${commentId} from supplier invoice ${givenNumber}`,
        opts,
      ))
    )
      return;
    await deleteSupplierInvoiceComment(givenNumber, commentId);
    outputConfirmation(
      `Comment ${commentId} deleted from supplier invoice ${givenNumber}.`,
      json(),
      {
        Id: commentId,
        deleted: true,
      },
    );
  });

// --- general-ledger ---
const generalLedger = program
  .command('general-ledger')
  .alias('ledger')
  .description('Bookkeeping transactions with debit and credit amounts')
  .addHelpText(
    'after',
    '\nReads Fortnox’s SIE export to retrieve a full year without fetching each voucher.\nExample: noxctl general-ledger list --from 2026-01-01 --to 2026-12-31',
  );

generalLedger
  .command('list')
  .description('List bookkeeping transactions for a date range, one row per posting')
  .requiredOption('--from <date>', 'From date (YYYY-MM-DD)')
  .requiredOption('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--year <number>',
    'Financial year (optional; resolved automatically from --from otherwise)',
    parsePositiveInteger,
  )
  .option('--account <number>', 'Filter to one account number')
  .option('--series <code>', 'Filter to one voucher series (e.g. "A")')
  .action(
    async (opts: {
      from: string;
      to: string;
      year?: number;
      account?: string;
      series?: string;
    }) => {
      const { getGeneralLedger } = defaultFortnoxOperations;
      let rows = await getGeneralLedger({
        fromDate: opts.from,
        toDate: opts.to,
        financialYear: opts.year,
      });
      if (opts.account) rows = rows.filter((r) => r.account === opts.account);
      if (opts.series) rows = rows.filter((r) => r.series === opts.series);
      outputList(rows as unknown as Record<string, unknown>[], generalLedgerColumns, json(), rows);
    },
  );

// --- invoice-payments ---
const invoicePayments = program
  .command('invoice-payments')
  .alias('ip')
  .description('Invoice payment operations (inbetalningar)');

invoicePayments
  .command('list')
  .description('List invoice payments')
  .option('--invoice <number>', 'Filter by invoice number')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listInvoicePayments } = defaultFortnoxOperations;
    const data = await listInvoicePayments({
      invoiceNumber: opts.invoice,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      InvoicePayments: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.InvoicePayments ?? [],
      invoicePaymentListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

invoicePayments
  .command('get <paymentNumber>')
  .description('Get a single invoice payment')
  .action(async (paymentNumber: string) => {
    const { getInvoicePayment } = defaultFortnoxOperations;
    const data = await getInvoicePayment(paymentNumber);
    outputDetail(
      data as Record<string, unknown>,
      invoicePaymentDetailColumns,
      json(),
      'InvoicePayment',
    );
  });

invoicePayments
  .command('create')
  .description('Register a payment against an invoice')
  .requiredOption('--invoice <number>', 'Invoice number')
  .requiredOption('--amount <amount>', 'Payment amount', parseFloat)
  .requiredOption('--date <date>', 'Payment date (YYYY-MM-DD)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  noxctl invoice-payments create --invoice 1001 --amount 5000 --date 2026-03-20 --dry-run
  noxctl ip create --invoice 1001 --amount 5000 --date 2026-03-20 --yes`,
  )
  .action(async (opts) => {
    const { createInvoicePayment } = defaultFortnoxOperations;
    const params = {
      InvoiceNumber: parseInt(opts.invoice, 10),
      Amount: opts.amount,
      PaymentDate: opts.date,
    };
    if (
      !(await confirmMutation(
        `Register payment of ${opts.amount} for invoice ${opts.invoice}`,
        opts,
        {
          InvoicePayment: params,
        },
      ))
    ) {
      return;
    }
    const data = await createInvoicePayment(params);
    outputDetail(
      data as Record<string, unknown>,
      invoicePaymentDetailColumns,
      json(),
      'InvoicePayment',
    );
  });

invoicePayments
  .command('delete <paymentNumber>')
  .description('Delete an invoice payment')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (paymentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteInvoicePayment } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete invoice payment ${paymentNumber}`, opts))) {
      return;
    }
    await deleteInvoicePayment(paymentNumber);
    outputConfirmation(
      `Invoice payment ${paymentNumber} deleted.`,
      json(),
      { Number: paymentNumber, deleted: true },
      undefined,
      'InvoicePayment',
    );
  });

invoicePayments
  .command('bookkeep <paymentNumber>')
  .description('Bookkeep an invoice payment')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (paymentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { bookkeepInvoicePayment } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Bookkeep invoice payment ${paymentNumber}`, opts))) {
      return;
    }
    const result = await bookkeepInvoicePayment(paymentNumber);
    outputConfirmation(
      `Invoice payment ${paymentNumber} bookkeept.`,
      json(),
      result,
      undefined,
      'InvoicePayment',
    );
  });

invoicePayments
  .command('update <paymentNumber>')
  .description('Update an invoice payment')
  .requiredOption('--input <file>', 'Payment data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(
    async (paymentNumber: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
      const { updateInvoicePayment } = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = JSON.parse(raw) as Record<string, unknown>;
      if (
        !(await confirmMutation(`Update invoice payment ${paymentNumber}`, opts, {
          InvoicePayment: fields,
        }))
      )
        return;
      const data = await updateInvoicePayment(paymentNumber, fields);
      outputDetail(data, invoicePaymentDetailColumns, json(), 'InvoicePayment');
    },
  );

// --- supplier-invoice-payments ---
const supplierInvoicePayments = program
  .command('supplier-invoice-payments')
  .alias('sip')
  .description('Supplier invoice payment operations (utbetalningar)');

supplierInvoicePayments
  .command('list')
  .description('List supplier invoice payments')
  .option('--invoice <number>', 'Filter by invoice number')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listSupplierInvoicePayments } = defaultFortnoxOperations;
    const data = await listSupplierInvoicePayments({
      invoiceNumber: opts.invoice,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      SupplierInvoicePayments: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.SupplierInvoicePayments ?? [],
      supplierInvoicePaymentListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

supplierInvoicePayments
  .command('get <paymentNumber>')
  .description('Get a single supplier invoice payment')
  .action(async (paymentNumber: string) => {
    const { getSupplierInvoicePayment } = defaultFortnoxOperations;
    const data = await getSupplierInvoicePayment(paymentNumber);
    outputDetail(
      data as Record<string, unknown>,
      supplierInvoicePaymentDetailColumns,
      json(),
      'SupplierInvoicePayment',
    );
  });

supplierInvoicePayments
  .command('create')
  .description('Register a payment against a supplier invoice')
  .requiredOption('--invoice <number>', 'Supplier invoice number')
  .requiredOption('--amount <amount>', 'Payment amount', parseFloat)
  .requiredOption('--date <date>', 'Payment date (YYYY-MM-DD)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  noxctl supplier-invoice-payments create --invoice 501 --amount 3000 --date 2026-03-20 --dry-run
  noxctl sip create --invoice 501 --amount 3000 --date 2026-03-20 --yes`,
  )
  .action(async (opts) => {
    const { createSupplierInvoicePayment } = defaultFortnoxOperations;
    const params = {
      InvoiceNumber: opts.invoice,
      Amount: opts.amount,
      PaymentDate: opts.date,
    };
    if (
      !(await confirmMutation(
        `Register payment of ${opts.amount} for supplier invoice ${opts.invoice}`,
        opts,
        { SupplierInvoicePayment: params },
      ))
    ) {
      return;
    }
    const data = await createSupplierInvoicePayment(params);
    outputDetail(
      data as Record<string, unknown>,
      supplierInvoicePaymentDetailColumns,
      json(),
      'SupplierInvoicePayment',
    );
  });

supplierInvoicePayments
  .command('delete <paymentNumber>')
  .description('Delete a supplier invoice payment')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (paymentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteSupplierInvoicePayment } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete supplier invoice payment ${paymentNumber}`, opts))) {
      return;
    }
    await deleteSupplierInvoicePayment(paymentNumber);
    outputConfirmation(
      `Supplier invoice payment ${paymentNumber} deleted.`,
      json(),
      { Number: paymentNumber, deleted: true },
      undefined,
      'SupplierInvoicePayment',
    );
  });

supplierInvoicePayments
  .command('update <paymentNumber>')
  .description('Update a supplier invoice payment')
  .requiredOption('--input <file>', 'Payment data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(
    async (paymentNumber: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
      const { updateSupplierInvoicePayment } = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = JSON.parse(raw) as Record<string, unknown>;
      if (
        !(await confirmMutation(`Update supplier invoice payment ${paymentNumber}`, opts, {
          SupplierInvoicePayment: fields,
        }))
      )
        return;
      const data = await updateSupplierInvoicePayment(paymentNumber, fields);
      outputDetail(data, supplierInvoicePaymentDetailColumns, json(), 'SupplierInvoicePayment');
    },
  );

supplierInvoicePayments
  .command('bookkeep <paymentNumber>')
  .description('Bookkeep a supplier invoice payment')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (paymentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { bookkeepSupplierInvoicePayment } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Bookkeep supplier invoice payment ${paymentNumber}`, opts)))
      return;
    const data = await bookkeepSupplierInvoicePayment(paymentNumber);
    outputConfirmation(
      `Supplier invoice payment ${paymentNumber} bookkeept.`,
      json(),
      data,
      undefined,
      'SupplierInvoicePayment',
    );
  });

// --- offers ---
const offers = program.command('offers').description('Offer/quote operations (offerter)');

offers
  .command('list')
  .description('List/filter offers')
  .option('--filter <filter>', 'Filter: cancelled, expired, ordercreated, invoicecreated')
  .option('--customer <number>', 'Filter by customer number')
  .option('--from <date>', 'From date (YYYY-MM-DD)')
  .option('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Natural period (calendar-year): Q1, 2025-Q3, march/mars, this-quarter, last-quarter, this-month, last-month, ytd, this-year, last-year, or a bare year. Mutually exclusive with --from/--to.',
  )
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listOffers } = defaultFortnoxOperations;
    const data = await listOffers({
      filter: opts.filter,
      customerNumber: opts.customer,
      ...fromToParams(opts),
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      Offers: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(envelope.Offers ?? [], offerListColumns, json(), data, envelope.MetaInformation);
  });

offers
  .command('get <documentNumber>')
  .description('Get a single offer')
  .action(async (documentNumber: string) => {
    const { getOffer } = defaultFortnoxOperations;
    const data = await getOffer(documentNumber);
    outputDetail(data as Record<string, unknown>, offerDetailColumns, json(), 'Offer');
  });

offers
  .command('create')
  .description('Create an offer')
  .requiredOption('--customer <number>', 'Customer number')
  .requiredOption('--input <file>', 'Offer data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  echo '{"OfferRows":[{"Description":"Consulting","DeliveredQuantity":10,"Price":1200}]}' | noxctl offers create --customer 25 --input - --dry-run`,
  )
  .action(async (opts) => {
    const { createOffer } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const input = JSON.parse(raw) as Record<string, unknown>;
    const params = { CustomerNumber: opts.customer, ...input };
    if (
      !(await confirmMutation(`Create offer for customer ${opts.customer}`, opts, {
        Offer: params,
      }))
    ) {
      return;
    }
    const data = await createOffer(params);
    outputDetail(data as Record<string, unknown>, offerDetailColumns, json(), 'Offer');
  });

offers
  .command('update <documentNumber>')
  .description('Update an offer')
  .requiredOption('--input <file>', 'Offer data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(
    async (documentNumber: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
      const { updateOffer } = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = JSON.parse(raw) as Record<string, unknown>;
      if (!(await confirmMutation(`Update offer ${documentNumber}`, opts, { Offer: fields }))) {
        return;
      }
      const data = await updateOffer(documentNumber, fields);
      outputDetail(data as Record<string, unknown>, offerDetailColumns, json(), 'Offer');
    },
  );

offers
  .command('create-invoice <documentNumber>')
  .description('Create an invoice from an offer')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { createInvoiceFromOffer } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Create invoice from offer ${documentNumber}`, opts))) {
      return;
    }
    const data = await createInvoiceFromOffer(documentNumber);
    outputConfirmation(
      `Invoice created from offer ${documentNumber}.`,
      json(),
      data,
      invoiceConfirmColumns,
      'Invoice',
    );
  });

offers
  .command('create-order <documentNumber>')
  .description('Create an order from an offer')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { createOrderFromOffer } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Create order from offer ${documentNumber}`, opts))) {
      return;
    }
    const data = await createOrderFromOffer(documentNumber);
    outputConfirmation(
      `Order created from offer ${documentNumber}.`,
      json(),
      data,
      undefined,
      'Order',
    );
  });

for (const action of [
  { command: 'cancel', label: 'Cancel', exportName: 'cancelOffer' },
  { command: 'email', label: 'Email', exportName: 'emailOffer' },
  {
    command: 'external-print',
    label: 'Mark as externally printed',
    exportName: 'externalPrintOffer',
  },
] as const) {
  offers
    .command(`${action.command} <documentNumber>`)
    .description(`${action.label} an offer`)
    .option('-y, --yes', 'Skip confirmation prompt')
    .option('--dry-run', 'Preview the action without sending it')
    .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
      const operations = defaultFortnoxOperations;
      if (!(await confirmMutation(`${action.label} offer ${documentNumber}`, opts))) return;
      const data = await operations[action.exportName](documentNumber);
      outputConfirmation(
        `Offer ${documentNumber}: ${action.command} completed.`,
        json(),
        data,
        offerConfirmColumns,
        'Offer',
      );
    });
}

offers
  .command('pdf <documentNumber>')
  .description('Download or print an offer as PDF')
  .option('-f, --file <path>', 'Write the PDF here')
  .option('--print', 'Use the state-changing Fortnox print action')
  .option('--overwrite', 'Allow replacing an existing regular file')
  .option('-y, --yes', 'Skip confirmation prompt (required with --print)')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts) => {
    const mode = opts.print ? 'print' : 'preview';
    if (opts.print || opts.dryRun) {
      if (!(await confirmMutation(`${mode} offer ${documentNumber} as PDF`, opts))) return;
    }
    const { getOfferPdf } = defaultFortnoxOperations;
    const pdf = await getOfferPdf(documentNumber, mode);
    if (!pdf) {
      outputConfirmation(`Offer ${documentNumber} printed without a PDF response.`, json(), {});
      return;
    }
    const { writeBinaryFile } = await import('./safe-file-output.js');
    const path = writeBinaryFile(opts.file ?? `offer-${documentNumber}.pdf`, pdf, opts.overwrite);
    outputConfirmation(`Offer PDF saved to ${path}.`, json(), {
      Path: path,
      Bytes: pdf.length,
      Mode: mode,
    });
  });

// --- orders ---
const orders = program.command('orders').description('Order operations (ordrar)');

orders
  .command('list')
  .description('List/filter orders')
  .option('--filter <filter>', 'Filter: cancelled, invoicecreated, invoicenotcreated')
  .option('--customer <number>', 'Filter by customer number')
  .option('--from <date>', 'From date (YYYY-MM-DD)')
  .option('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Natural period (calendar-year): Q1, 2025-Q3, march/mars, this-quarter, last-quarter, this-month, last-month, ytd, this-year, last-year, or a bare year. Mutually exclusive with --from/--to.',
  )
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listOrders } = defaultFortnoxOperations;
    const data = await listOrders({
      filter: opts.filter,
      customerNumber: opts.customer,
      ...fromToParams(opts),
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      Orders: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(envelope.Orders ?? [], orderListColumns, json(), data, envelope.MetaInformation);
  });

orders
  .command('get <documentNumber>')
  .description('Get a single order')
  .action(async (documentNumber: string) => {
    const { getOrder } = defaultFortnoxOperations;
    const data = await getOrder(documentNumber);
    outputDetail(data as Record<string, unknown>, orderDetailColumns, json(), 'Order');
  });

orders
  .command('create')
  .description('Create an order')
  .requiredOption('--customer <number>', 'Customer number')
  .requiredOption('--input <file>', 'Order data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  echo '{"OrderRows":[{"Description":"Consulting","DeliveredQuantity":10,"Price":1200}]}' | noxctl orders create --customer 25 --input - --dry-run`,
  )
  .action(async (opts) => {
    const { createOrder } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const input = JSON.parse(raw) as Record<string, unknown>;
    const params = { CustomerNumber: opts.customer, ...input };
    if (
      !(await confirmMutation(`Create order for customer ${opts.customer}`, opts, {
        Order: params,
      }))
    ) {
      return;
    }
    const data = await createOrder(params);
    outputDetail(data as Record<string, unknown>, orderDetailColumns, json(), 'Order');
  });

orders
  .command('update <documentNumber>')
  .description('Update an order')
  .requiredOption('--input <file>', 'Order data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(
    async (documentNumber: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
      const { updateOrder } = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = JSON.parse(raw) as Record<string, unknown>;
      if (!(await confirmMutation(`Update order ${documentNumber}`, opts, { Order: fields }))) {
        return;
      }
      const data = await updateOrder(documentNumber, fields);
      outputDetail(data as Record<string, unknown>, orderDetailColumns, json(), 'Order');
    },
  );

orders
  .command('create-invoice <documentNumber>')
  .description('Create an invoice from an order')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { createInvoiceFromOrder } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Create invoice from order ${documentNumber}`, opts))) {
      return;
    }
    const data = await createInvoiceFromOrder(documentNumber);
    outputConfirmation(
      `Invoice created from order ${documentNumber}.`,
      json(),
      data,
      invoiceConfirmColumns,
      'Invoice',
    );
  });

for (const action of [
  { command: 'cancel', label: 'Cancel', exportName: 'cancelOrder' },
  { command: 'email', label: 'Email', exportName: 'emailOrder' },
  {
    command: 'external-print',
    label: 'Mark as externally printed',
    exportName: 'externalPrintOrder',
  },
] as const) {
  orders
    .command(`${action.command} <documentNumber>`)
    .description(`${action.label} an order`)
    .option('-y, --yes', 'Skip confirmation prompt')
    .option('--dry-run', 'Preview the action without sending it')
    .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
      const operations = defaultFortnoxOperations;
      if (!(await confirmMutation(`${action.label} order ${documentNumber}`, opts))) return;
      const data = await operations[action.exportName](documentNumber);
      outputConfirmation(
        `Order ${documentNumber}: ${action.command} completed.`,
        json(),
        data,
        orderConfirmColumns,
        'Order',
      );
    });
}

orders
  .command('pdf <documentNumber>')
  .description('Download or print an order as PDF')
  .option('-f, --file <path>', 'Write the PDF here')
  .option('--print', 'Use the state-changing Fortnox print action')
  .option('--overwrite', 'Allow replacing an existing regular file')
  .option('-y, --yes', 'Skip confirmation prompt (required with --print)')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts) => {
    const mode = opts.print ? 'print' : 'preview';
    if (opts.print || opts.dryRun) {
      if (!(await confirmMutation(`${mode} order ${documentNumber} as PDF`, opts))) return;
    }
    const { getOrderPdf } = defaultFortnoxOperations;
    const pdf = await getOrderPdf(documentNumber, mode);
    if (!pdf) {
      outputConfirmation(`Order ${documentNumber} printed without a PDF response.`, json(), {});
      return;
    }
    const { writeBinaryFile } = await import('./safe-file-output.js');
    const path = writeBinaryFile(opts.file ?? `order-${documentNumber}.pdf`, pdf, opts.overwrite);
    outputConfirmation(`Order PDF saved to ${path}.`, json(), {
      Path: path,
      Bytes: pdf.length,
      Mode: mode,
    });
  });

// --- projects ---
const projects = program.command('projects').description('Project operations');

projects
  .command('list')
  .description('List projects')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listProjects } = defaultFortnoxOperations;
    const data = await listProjects({
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      Projects: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(envelope.Projects ?? [], projectListColumns, json(), data, envelope.MetaInformation);
  });

projects
  .command('get <projectNumber>')
  .description('Get a single project')
  .action(async (projectNumber: string) => {
    const { getProject } = defaultFortnoxOperations;
    const data = await getProject(projectNumber);
    outputDetail(data as Record<string, unknown>, projectDetailColumns, json(), 'Project');
  });

projects
  .command('create')
  .description('Create a project')
  .requiredOption('--description <text>', 'Project description')
  .option('--project-number <number>', 'Project number (auto-generated if omitted)')
  .option('--status <status>', 'Status (ONGOING or COMPLETED)')
  .option('--input <file>', 'Project data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createProject } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params: Record<string, unknown> = { ...input, Description: opts.description };
    if (opts.projectNumber) params.ProjectNumber = opts.projectNumber;
    if (opts.status) params.Status = opts.status;
    if (
      !(await confirmMutation(`Create project "${opts.description}"`, opts, { Project: params }))
    ) {
      return;
    }
    const data = await createProject(params);
    outputDetail(data as Record<string, unknown>, projectDetailColumns, json(), 'Project');
  });

projects
  .command('update <projectNumber>')
  .description('Update a project')
  .requiredOption('--input <file>', 'Project data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(
    async (projectNumber: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
      const { updateProject } = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = JSON.parse(raw) as Record<string, unknown>;
      if (!(await confirmMutation(`Update project ${projectNumber}`, opts, { Project: fields }))) {
        return;
      }
      const data = await updateProject(projectNumber, fields);
      outputDetail(data as Record<string, unknown>, projectDetailColumns, json(), 'Project');
    },
  );

projects
  .command('delete <projectNumber>')
  .description('Delete a project')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (projectNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteProject } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete project ${projectNumber}`, opts))) return;
    await deleteProject(projectNumber);
    outputConfirmation(`Project ${projectNumber} deleted.`, json(), {
      ProjectNumber: projectNumber,
      deleted: true,
    });
  });

// --- cost centers ---
const costcenters = program.command('costcenters').description('Cost center operations');

costcenters
  .command('list')
  .description('List cost centers')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listCostCenters } = defaultFortnoxOperations;
    const data = await listCostCenters({
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      CostCenters: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.CostCenters ?? [],
      costCenterListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

costcenters
  .command('get <code>')
  .description('Get a single cost center')
  .action(async (code: string) => {
    const { getCostCenter } = defaultFortnoxOperations;
    const data = await getCostCenter(code);
    outputDetail(data as Record<string, unknown>, costCenterDetailColumns, json(), 'CostCenter');
  });

costcenters
  .command('create')
  .description('Create a cost center')
  .requiredOption('--code <code>', 'Cost center code')
  .requiredOption('--description <text>', 'Description')
  .option('--input <file>', 'Cost center data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createCostCenter } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params: Record<string, unknown> = {
      ...input,
      Code: opts.code,
      Description: opts.description,
    };
    if (
      !(await confirmMutation(`Create cost center "${opts.code}"`, opts, { CostCenter: params }))
    ) {
      return;
    }
    const data = await createCostCenter(params);
    outputDetail(data as Record<string, unknown>, costCenterDetailColumns, json(), 'CostCenter');
  });

costcenters
  .command('update <code>')
  .description('Update a cost center')
  .requiredOption('--input <file>', 'Cost center data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (code: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
    const { updateCostCenter } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = JSON.parse(raw) as Record<string, unknown>;
    if (!(await confirmMutation(`Update cost center ${code}`, opts, { CostCenter: fields }))) {
      return;
    }
    const data = await updateCostCenter(code, fields);
    outputDetail(data as Record<string, unknown>, costCenterDetailColumns, json(), 'CostCenter');
  });

costcenters
  .command('delete <code>')
  .description('Delete a cost center')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (code: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteCostCenter } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete cost center ${code}`, opts))) {
      return;
    }
    await deleteCostCenter(code);
    outputConfirmation(
      `Cost center ${code} deleted.`,
      json(),
      { Code: code, deleted: true },
      undefined,
      'CostCenter',
    );
  });

// --- employees (payroll / Lön) ---
const employees = program
  .command('employees')
  .description('Employee operations (requires the Lön scope — see `noxctl init --with-salary`)');

employees
  .command('list')
  .description('List employees')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listEmployees } = defaultFortnoxOperations;
    const data = await listEmployees({
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      Employees: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.Employees ?? [],
      employeeListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

employees
  .command('get <employeeId>')
  .description('Get a single employee')
  .action(async (employeeId: string) => {
    const { getEmployee } = defaultFortnoxOperations;
    const data = await getEmployee(employeeId);
    outputDetail(data as Record<string, unknown>, employeeDetailColumns, json(), 'Employee');
  });

employees
  .command('create')
  .description(
    'Create an employee. Tip: set --employment-form, --personel-type and --salary-form, otherwise Fortnox cannot assign an employment agreement (företagsavtal).',
  )
  .requiredOption('--first-name <name>', 'First name')
  .requiredOption('--last-name <name>', 'Last name')
  .requiredOption('--email <email>', 'Email address')
  .option(
    '--employment-form <form>',
    'Employment form: TV, PRO, TID, SVT, VIK, PRJ, PRA, FER, SES, NEJ',
  )
  .option('--personel-type <type>', 'Personnel type: TJM (tjänsteman) or ARB (arbetare)')
  .option('--salary-form <form>', 'Salary form: MAN (monthly) or TIM (hourly)')
  .option('--employment-date <date>', 'Employment start date (YYYY-MM-DD)')
  .option('--monthly-salary <amount>', 'Monthly salary')
  .option('--hourly-pay <amount>', 'Hourly pay')
  .option('--input <file>', 'Additional employee data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createEmployee } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params: Record<string, unknown> = {
      ...input,
      FirstName: opts.firstName,
      LastName: opts.lastName,
      Email: opts.email,
    };
    if (opts.employmentForm !== undefined) params.EmploymentForm = opts.employmentForm;
    if (opts.personelType !== undefined) params.PersonelType = opts.personelType;
    if (opts.salaryForm !== undefined) params.SalaryForm = opts.salaryForm;
    if (opts.employmentDate !== undefined) params.EmploymentDate = opts.employmentDate;
    if (opts.monthlySalary !== undefined) params.MonthlySalary = opts.monthlySalary;
    if (opts.hourlyPay !== undefined) params.HourlyPay = opts.hourlyPay;
    if (
      !(await confirmMutation(`Create employee "${opts.firstName} ${opts.lastName}"`, opts, {
        Employee: params,
      }))
    ) {
      return;
    }
    const data = await createEmployee(params);
    outputDetail(data as Record<string, unknown>, employeeDetailColumns, json(), 'Employee');
  });

employees
  .command('update <employeeId>')
  .description('Update an employee')
  .requiredOption('--input <file>', 'Employee data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (employeeId: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
    const { updateEmployee } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = JSON.parse(raw) as Record<string, unknown>;
    if (!(await confirmMutation(`Update employee ${employeeId}`, opts, { Employee: fields }))) {
      return;
    }
    const data = await updateEmployee(employeeId, fields);
    outputDetail(data as Record<string, unknown>, employeeDetailColumns, json(), 'Employee');
  });

// --- payroll (own monthly payroll: tax table, vouchers, AGI file) ---
const payroll = program
  .command('payroll')
  .description(
    'Monthly payroll for one employee: tax-table calculation, salary voucher, AGI payment via the tax account, AGI XML file (see docs/payroll.md)',
  );

function parseWholeKronor(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`"${value}" is not a whole number of kronor.`);
  }
  return Number(value);
}

function addPayrollPeriodOptions(cmd: Command): Command {
  return cmd
    .requiredOption('--period <YYYY-MM>', 'Pay period: the month the salary is paid (AGI period)')
    .requiredOption('--gross <kronor>', 'Monthly gross salary, whole kronor', parseWholeKronor)
    .option('--config <file>', 'Payroll config (default ~/.fortnox-mcp/payroll.json)')
    .option('--absence <days>', 'Absence this period — not supported, stops', parseFloat)
    .option('--sick-pay <kronor>', 'Sick pay this period — not supported, stops', parseFloat)
    .option('--benefit <kronor>', 'Taxable benefits this period — not supported, stops', parseFloat)
    .option('--one-time <kronor>', 'One-off amount this period — not supported, stops', parseFloat);
}

interface PayrollPeriodOpts {
  period: string;
  gross: number;
  config?: string;
  absence?: number;
  sickPay?: number;
  benefit?: number;
  oneTime?: number;
}

async function payrollContext(opts: PayrollPeriodOpts) {
  const { loadPayrollConfig } = await import('./payroll/config.js');
  const { parsePeriod } = await import('./payroll/calculate.js');
  const { loadTaxTableFor } = await import('./payroll/service.js');
  const config = await loadPayrollConfig(opts.config);
  const table = await loadTaxTableFor(config, parsePeriod(opts.period).year);
  const unsupported = {
    absence: opts.absence,
    sickPay: opts.sickPay,
    benefits: opts.benefit,
    oneTimeAmount: opts.oneTime,
  };
  return { config, table, unsupported };
}

addPayrollPeriodOptions(
  payroll
    .command('run')
    .description('Calculate the salary and (with --commit) book the salary voucher')
    .requiredOption('--paid-on <date>', 'Actual payout date (YYYY-MM-DD), inside the period'),
)
  .option('--payslip <file>', 'Also write the payslip (Markdown) to this file')
  .option('--overwrite', 'Overwrite an existing payslip file')
  .option('--commit', 'Book the voucher in Fortnox (default is a dry run)')
  .option('--yes', 'Skip the confirmation prompt (with --commit)')
  .addHelpText(
    'after',
    `
A dry run is the default: it prints the calculation, the voucher and the
payslip and sends nothing. --commit books one voucher, dated the payout day:
  D salary account / C 2710 tax / C 1930 net, and D 7510 / C 2730 contributions.
A period that already has a payroll voucher in the series is refused.

Example:
  noxctl payroll run --period 2026-12 --gross 25000 --paid-on 2026-12-23
  noxctl payroll run --period 2026-12 --gross 25000 --paid-on 2026-12-23 --commit`,
  )
  .action(
    async (
      opts: PayrollPeriodOpts & {
        paidOn: string;
        payslip?: string;
        overwrite?: boolean;
        commit?: boolean;
        yes?: boolean;
      },
    ) => {
      const { planPayrollRun, commitPayrollRun } = await import('./payroll/service.js');
      const { config, table, unsupported } = await payrollContext(opts);
      const plan = planPayrollRun(config, table, {
        period: opts.period,
        gross: opts.gross,
        paidOn: opts.paidOn,
        ...unsupported,
      });
      if (opts.payslip) {
        const { writeBinaryFile } = await import('./safe-file-output.js');
        const written = writeBinaryFile(
          opts.payslip,
          Buffer.from(plan.payslip, 'utf-8'),
          opts.overwrite,
        );
        console.error(`Payslip written to ${written}.`);
      }
      if (!opts.commit) {
        if (json()) {
          console.log(JSON.stringify({ dryRun: true, ...plan }, null, 2));
        } else {
          console.log('Dry run — nothing was booked. Add --commit to book.\n');
          console.log(
            JSON.stringify({ calculation: plan.calculation, voucher: plan.voucher }, null, 2),
          );
          console.log(`\n${plan.payslip}`);
        }
        return;
      }
      if (
        !(await confirmMutation(
          `Book salary voucher for ${opts.period}`,
          { yes: opts.yes },
          plan.voucher,
        ))
      ) {
        console.log('Cancelled.');
        return;
      }
      const created = await commitPayrollRun(defaultFortnoxOperations, plan);
      if (json()) {
        console.log(JSON.stringify({ calculation: plan.calculation, voucher: created }, null, 2));
      } else {
        console.log(
          `Booked ${String(created.VoucherSeries ?? '')}${String(created.VoucherNumber ?? '')} for ${opts.period}: gross ${plan.calculation.gross}, tax ${plan.calculation.tax}, net ${plan.calculation.net}, contributions ${plan.calculation.employerContributions}.`,
        );
      }
    },
  );

addPayrollPeriodOptions(
  payroll
    .command('agi')
    .description('Write the AGI XML file (huvuduppgift + individuppgift) for a period')
    .requiredOption('--paid-on <date>', 'Salary payout date (YYYY-MM-DD), inside the period'),
)
  .requiredOption('--out <file>', 'Where to write the XML')
  .option('--overwrite', 'Overwrite an existing file')
  .option('--mileage-allowance', 'Tick "skattefri bilersättning" (field 050)')
  .option('--per-diem', 'Tick "traktamente" (field 051)')
  .option(
    '--detect-allowances',
    "Read the period's vouchers (read-only) and tick the boxes from the configured allowance accounts",
  )
  .addHelpText(
    'after',
    `
Upload the file yourself in Skatteverket's e-service "Lämna
arbetsgivardeklaration" → "Deklarera via fil" (BankID). Run a new schema
version through Skatteverket's test service first.

Example:
  noxctl payroll agi --period 2026-12 --gross 25000 --paid-on 2026-12-23 --out agi-2026-12.xml --detect-allowances`,
  )
  .action(
    async (
      opts: PayrollPeriodOpts & {
        paidOn: string;
        out: string;
        overwrite?: boolean;
        mileageAllowance?: boolean;
        perDiem?: boolean;
        detectAllowances?: boolean;
      },
    ) => {
      const { planAgi } = await import('./payroll/service.js');
      const { config, table, unsupported } = await payrollContext(opts);
      const plan = await planAgi(
        config,
        table,
        { period: opts.period, gross: opts.gross, paidOn: opts.paidOn, ...unsupported },
        {
          flags: { mileageAllowance: opts.mileageAllowance, perDiem: opts.perDiem },
          detect: opts.detectAllowances,
          ops: defaultFortnoxOperations,
        },
      );
      const { writeBinaryFile } = await import('./safe-file-output.js');
      const written = writeBinaryFile(opts.out, Buffer.from(plan.xml, 'utf-8'), opts.overwrite);
      const summary = {
        File: written,
        Period: opts.period,
        SummaSkatteavdr: plan.calculation.tax,
        SummaArbAvgSlf: plan.calculation.employerContributions,
        Bilersattning: Boolean(plan.flags.mileageAllowance),
        Traktamente: Boolean(plan.flags.perDiem),
        Evidence: plan.evidence,
      };
      if (json()) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(
          `AGI ${opts.period} written to ${written}: tax ${summary.SummaSkatteavdr}, contributions ${summary.SummaArbAvgSlf}, bilersättning ${summary.Bilersattning ? 'yes' : 'no'}, traktamente ${summary.Traktamente ? 'yes' : 'no'}.`,
        );
        for (const line of plan.evidence) console.log(`  ${line}`);
      }
    },
  );

addPayrollPeriodOptions(
  payroll
    .command('book-agi-payment')
    .description(
      "Book the period's AGI through the tax account: deposit D1630/C1930 and draw D2710+D2730/C1630",
    )
    .requiredOption('--salary-paid-on <date>', 'Salary payout date of the period (YYYY-MM-DD)')
    .requiredOption('--paid-on <date>', 'Date the money went from the bank to the tax account')
    .requiredOption('--amount <kronor>', 'Amount deposited to the tax account', parseWholeKronor),
)
  .option(
    '--drawn-on <date>',
    'Date the AGI was drawn from the tax account (default: the 12th, 17th in Jan/Aug, past weekends; holidays not handled)',
  )
  .option('--commit', 'Book the vouchers in Fortnox (default is a dry run)')
  .option('--yes', 'Skip the confirmation prompt (with --commit)')
  .action(
    async (
      opts: PayrollPeriodOpts & {
        salaryPaidOn: string;
        paidOn: string;
        amount: number;
        drawnOn?: string;
        commit?: boolean;
        yes?: boolean;
      },
    ) => {
      const { planAgiPayment, commitAgiPayment } = await import('./payroll/service.js');
      const { config, table, unsupported } = await payrollContext(opts);
      const plan = planAgiPayment(
        config,
        table,
        { period: opts.period, gross: opts.gross, paidOn: opts.salaryPaidOn, ...unsupported },
        { paidOn: opts.paidOn, amount: opts.amount, drawnOn: opts.drawnOn },
      );
      if (plan.difference !== 0) {
        console.error(
          `Note: the deposit differs from the drawn amount (${plan.drawnAmount}) by ${plan.difference} kr; the difference stays on ${config.accounts.taxAccount}.`,
        );
      }
      const payload = { deposit: plan.deposit, draw: plan.draw };
      if (!opts.commit) {
        if (!json()) console.log('Dry run — nothing was booked. Add --commit to book.\n');
        console.log(
          JSON.stringify({ dryRun: true, ...payload, difference: plan.difference }, null, 2),
        );
        return;
      }
      if (
        !(await confirmMutation(
          `Book AGI deposit and draw for ${opts.period}`,
          { yes: opts.yes },
          payload,
        ))
      ) {
        console.log('Cancelled.');
        return;
      }
      const created = await commitAgiPayment(defaultFortnoxOperations, plan);
      if (json()) {
        console.log(JSON.stringify(created, null, 2));
      } else {
        console.log(
          `Booked deposit ${String(created.deposit.VoucherSeries ?? '')}${String(created.deposit.VoucherNumber ?? '')} and draw ${String(created.draw.VoucherSeries ?? '')}${String(created.draw.VoucherNumber ?? '')} for ${opts.period}.`,
        );
      }
    },
  );

payroll
  .command('tax-table-import <file>')
  .description(
    "Validate Skatteverket's monthly tax-table TXT file and cache it for a year (~/.fortnox-mcp/payroll/)",
  )
  .requiredOption('--year <year>', 'Income year the table applies to', parsePositiveInteger)
  .addHelpText(
    'after',
    `
Download "Allmänna tabeller, månadslön (txt)" from skatteverket.se
(Skattetabeller → Specialversioner för programföretag) and import it once a year.

Example:
  noxctl payroll tax-table-import ~/Downloads/allmanna-tabeller-manad.txt --year 2027`,
  )
  .action(async (file: string, opts: { year: number }) => {
    const { importTaxTable } = await import('./payroll/service.js');
    const result = await importTaxTable(file, opts.year);
    outputConfirmation(
      `Tax table ${opts.year} cached at ${result.file} (${result.tables.length} tables, ${result.rows} rows).`,
      json(),
      { File: result.file, Tables: result.tables, Rows: result.rows },
    );
  });

// --- salary transactions (Lön) ---
const salarytransactions = program
  .command('salary-transactions')
  .description('Salary transaction operations (requires the Lön scope)');

salarytransactions
  .command('list')
  .description('List salary transactions')
  .option('--employee <id>', 'Filter by employee ID')
  .option('--date <date>', 'Filter by date (YYYY-MM-DD)')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listSalaryTransactions } = defaultFortnoxOperations;
    const data = await listSalaryTransactions({
      employeeId: opts.employee,
      date: opts.date,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      SalaryTransactions: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.SalaryTransactions ?? [],
      salaryTransactionListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

salarytransactions
  .command('get <salaryRow>')
  .description('Get a single salary transaction')
  .action(async (salaryRow: string) => {
    const { getSalaryTransaction } = defaultFortnoxOperations;
    const data = await getSalaryTransaction(salaryRow);
    outputDetail(
      data as Record<string, unknown>,
      salaryTransactionDetailColumns,
      json(),
      'SalaryTransaction',
    );
  });

salarytransactions
  .command('create')
  .description('Create a salary transaction')
  .requiredOption('--employee <id>', 'Employee ID')
  .requiredOption('--salary-code <code>', 'Salary code')
  .requiredOption('--date <date>', 'Date (YYYY-MM-DD)')
  .option('--amount <amount>', 'Amount')
  .option('--input <file>', 'Additional data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createSalaryTransaction } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params: Record<string, unknown> = {
      ...input,
      EmployeeId: opts.employee,
      SalaryCode: opts.salaryCode,
      Date: opts.date,
    };
    if (opts.amount !== undefined) params.Amount = opts.amount;
    if (
      !(await confirmMutation(`Create salary transaction for employee ${opts.employee}`, opts, {
        SalaryTransaction: params,
      }))
    ) {
      return;
    }
    const data = await createSalaryTransaction(params);
    outputDetail(
      data as Record<string, unknown>,
      salaryTransactionDetailColumns,
      json(),
      'SalaryTransaction',
    );
  });

salarytransactions
  .command('delete <salaryRow>')
  .description('Delete a salary transaction')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (salaryRow: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteSalaryTransaction } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete salary transaction ${salaryRow}`, opts))) {
      return;
    }
    await deleteSalaryTransaction(salaryRow);
    outputConfirmation(
      `Salary transaction ${salaryRow} deleted.`,
      json(),
      { SalaryRow: salaryRow, deleted: true },
      undefined,
      'SalaryTransaction',
    );
  });

salarytransactions
  .command('update <salaryRow>')
  .description('Update a salary transaction')
  .requiredOption('--input <file>', 'Transaction data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (salaryRow: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
    const { updateSalaryTransaction } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = JSON.parse(raw) as Record<string, unknown>;
    if (
      !(await confirmMutation(`Update salary transaction ${salaryRow}`, opts, {
        SalaryTransaction: fields,
      }))
    )
      return;
    const data = await updateSalaryTransaction(salaryRow, fields);
    outputDetail(data, salaryTransactionDetailColumns, json(), 'SalaryTransaction');
  });

// --- attendance transactions (närvaro / Lön) ---
const attendancetransactions = program
  .command('attendance-transactions')
  .description('Attendance transaction operations (requires the Lön scope)');

attendancetransactions
  .command('list')
  .description('List attendance transactions')
  .option('--employee <id>', 'Filter by employee ID')
  .option('--date <date>', 'Filter by date (YYYY-MM-DD)')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listAttendanceTransactions } = defaultFortnoxOperations;
    const data = await listAttendanceTransactions({
      employeeId: opts.employee,
      date: opts.date,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      AttendanceTransactions: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.AttendanceTransactions ?? [],
      attendanceTransactionListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

attendancetransactions
  .command('get <id>')
  .description('Get a single attendance transaction')
  .option('--date <date>', 'Date for the composite Fortnox key (YYYY-MM-DD)')
  .option('--code <code>', 'Cause code for the composite Fortnox key')
  .action(async (id: string, opts: { date?: string; code?: string }) => {
    const { getAttendanceTransaction, getAttendanceTransactionByDateCode } =
      defaultFortnoxOperations;
    if ((opts.date && !opts.code) || (opts.code && !opts.date))
      throw new Error('--date and --code must be supplied together');
    const data =
      opts.date && opts.code
        ? await getAttendanceTransactionByDateCode(id, opts.date, opts.code)
        : await getAttendanceTransaction(id);
    outputDetail(
      data as Record<string, unknown>,
      attendanceTransactionDetailColumns,
      json(),
      'AttendanceTransaction',
    );
  });

attendancetransactions
  .command('create')
  .description('Create an attendance transaction')
  .requiredOption('--employee <id>', 'Employee ID')
  .requiredOption('--cause-code <code>', 'Cause code (e.g. ARB, FLX, OT1)')
  .requiredOption('--date <date>', 'Date (YYYY-MM-DD)')
  .option('--hours <hours>', 'Hours')
  .option('--input <file>', 'Additional data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createAttendanceTransaction } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params: Record<string, unknown> = {
      ...input,
      EmployeeId: opts.employee,
      CauseCode: opts.causeCode,
      Date: opts.date,
    };
    if (opts.hours !== undefined) params.Hours = opts.hours;
    if (
      !(await confirmMutation(`Create attendance transaction for employee ${opts.employee}`, opts, {
        AttendanceTransaction: params,
      }))
    ) {
      return;
    }
    const data = await createAttendanceTransaction(params);
    outputDetail(
      data as Record<string, unknown>,
      attendanceTransactionDetailColumns,
      json(),
      'AttendanceTransaction',
    );
  });

attendancetransactions
  .command('delete <id>')
  .description('Delete an attendance transaction')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (id: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteAttendanceTransaction } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete attendance transaction ${id}`, opts))) {
      return;
    }
    await deleteAttendanceTransaction(id);
    outputConfirmation(
      `Attendance transaction ${id} deleted.`,
      json(),
      { id, deleted: true },
      undefined,
      'AttendanceTransaction',
    );
  });

attendancetransactions
  .command('update <id>')
  .description('Update an attendance transaction')
  .requiredOption('--input <file>', 'Transaction data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (id: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
    const { updateAttendanceTransaction } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = JSON.parse(raw) as Record<string, unknown>;
    if (
      !(await confirmMutation(`Update attendance transaction ${id}`, opts, {
        AttendanceTransaction: fields,
      }))
    )
      return;
    const data = await updateAttendanceTransaction(id, fields);
    outputDetail(data, attendanceTransactionDetailColumns, json(), 'AttendanceTransaction');
  });

// --- absence transactions (frånvaro / Lön) ---
const absencetransactions = program
  .command('absence-transactions')
  .description('Absence transaction operations (requires the Lön scope)');

absencetransactions
  .command('list')
  .description('List absence transactions')
  .option('--employee <id>', 'Filter by employee ID')
  .option('--date <date>', 'Filter by date (YYYY-MM-DD)')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listAbsenceTransactions } = defaultFortnoxOperations;
    const data = await listAbsenceTransactions({
      employeeId: opts.employee,
      date: opts.date,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      AbsenceTransactions: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.AbsenceTransactions ?? [],
      absenceTransactionListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

absencetransactions
  .command('get <id>')
  .description('Get a single absence transaction')
  .option('--date <date>', 'Date for the composite Fortnox key (YYYY-MM-DD)')
  .option('--code <code>', 'Cause code for the composite Fortnox key')
  .action(async (id: string, opts: { date?: string; code?: string }) => {
    const { getAbsenceTransaction, getAbsenceTransactionByDateCode } = defaultFortnoxOperations;
    if ((opts.date && !opts.code) || (opts.code && !opts.date))
      throw new Error('--date and --code must be supplied together');
    const data =
      opts.date && opts.code
        ? await getAbsenceTransactionByDateCode(id, opts.date, opts.code)
        : await getAbsenceTransaction(id);
    outputDetail(
      data as Record<string, unknown>,
      absenceTransactionDetailColumns,
      json(),
      'AbsenceTransaction',
    );
  });

absencetransactions
  .command('create')
  .description('Create an absence transaction')
  .requiredOption('--employee <id>', 'Employee ID')
  .requiredOption('--cause-code <code>', 'Cause code (e.g. SEM, SJK, VAB)')
  .requiredOption('--date <date>', 'Date (YYYY-MM-DD)')
  .option('--hours <hours>', 'Hours (number, e.g. 8)', parseFloat)
  .option('--extent <extent>', 'Extent / percentage absent (number, e.g. 50)', parseFloat)
  .option('--input <file>', 'Additional data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createAbsenceTransaction } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params: Record<string, unknown> = {
      ...input,
      EmployeeId: opts.employee,
      CauseCode: opts.causeCode,
      Date: opts.date,
    };
    if (opts.hours !== undefined) params.Hours = opts.hours;
    if (opts.extent !== undefined) params.Extent = opts.extent;
    if (
      !(await confirmMutation(`Create absence transaction for employee ${opts.employee}`, opts, {
        AbsenceTransaction: params,
      }))
    ) {
      return;
    }
    const data = await createAbsenceTransaction(params);
    outputDetail(
      data as Record<string, unknown>,
      absenceTransactionDetailColumns,
      json(),
      'AbsenceTransaction',
    );
  });

absencetransactions
  .command('delete <id>')
  .description('Delete an absence transaction')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (id: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteAbsenceTransaction } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete absence transaction ${id}`, opts))) {
      return;
    }
    await deleteAbsenceTransaction(id);
    outputConfirmation(
      `Absence transaction ${id} deleted.`,
      json(),
      { id, deleted: true },
      undefined,
      'AbsenceTransaction',
    );
  });

absencetransactions
  .command('update <id>')
  .description('Update an absence transaction')
  .requiredOption('--input <file>', 'Transaction data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (id: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
    const { updateAbsenceTransaction } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = JSON.parse(raw) as Record<string, unknown>;
    if (
      !(await confirmMutation(`Update absence transaction ${id}`, opts, {
        AbsenceTransaction: fields,
      }))
    )
      return;
    const data = await updateAbsenceTransaction(id, fields);
    outputDetail(data, absenceTransactionDetailColumns, json(), 'AbsenceTransaction');
  });

// --- schedule times (schematider / Lön) ---
const scheduletimes = program
  .command('schedule-times')
  .description('Schedule time operations (requires the Lön scope)');

scheduletimes
  .command('get <employeeId> <date>')
  .description('Get the schedule for an employee on a date (YYYY-MM-DD)')
  .action(async (employeeId: string, date: string) => {
    const { getScheduleTime } = defaultFortnoxOperations;
    const data = await getScheduleTime(employeeId, date);
    outputDetail(
      data as Record<string, unknown>,
      scheduleTimeDetailColumns,
      json(),
      'ScheduleTime',
    );
  });

scheduletimes
  .command('update <employeeId> <date>')
  .description('Update the schedule for an employee on a date')
  .requiredOption('--input <file>', 'Schedule data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(
    async (
      employeeId: string,
      date: string,
      opts: { input: string; yes?: boolean; dryRun?: boolean },
    ) => {
      const { updateScheduleTime } = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = JSON.parse(raw) as Record<string, unknown>;
      if (
        !(await confirmMutation(`Update schedule for ${employeeId} on ${date}`, opts, {
          ScheduleTime: fields,
        }))
      ) {
        return;
      }
      const data = await updateScheduleTime(employeeId, date, fields);
      outputDetail(
        data as Record<string, unknown>,
        scheduleTimeDetailColumns,
        json(),
        'ScheduleTime',
      );
    },
  );

scheduletimes
  .command('reset-day <employeeId> <date>')
  .description('Update the schedule and reset the day for an employee on a date')
  .requiredOption('--input <file>', 'Schedule data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(
    async (
      employeeId: string,
      date: string,
      opts: { input: string; yes?: boolean; dryRun?: boolean },
    ) => {
      const { resetScheduleTimeDay } = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = JSON.parse(raw) as Record<string, unknown>;
      if (
        !(await confirmMutation(`Reset schedule day for ${employeeId} on ${date}`, opts, {
          ScheduleTime: fields,
        }))
      ) {
        return;
      }
      const data = await resetScheduleTimeDay(employeeId, date, fields);
      outputDetail(
        data as Record<string, unknown>,
        scheduleTimeDetailColumns,
        json(),
        'ScheduleTime',
      );
    },
  );

// --- tax reductions (ROT/RUT) ---
const taxreductions = program
  .command('tax-reductions')
  .description('Tax reduction (ROT/RUT) operations');

taxreductions
  .command('list')
  .description('List tax reductions')
  .option('--filter <type>', 'Filter by document type (invoices, offers, orders)')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listTaxReductions } = defaultFortnoxOperations;
    const data = await listTaxReductions({
      filter: opts.filter,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      TaxReductions: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.TaxReductions ?? [],
      taxReductionListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

taxreductions
  .command('get <id>')
  .description('Get a single tax reduction')
  .action(async (id: string) => {
    const { getTaxReduction } = defaultFortnoxOperations;
    const data = await getTaxReduction(parseInt(id, 10));
    outputDetail(
      data as Record<string, unknown>,
      taxReductionDetailColumns,
      json(),
      'TaxReduction',
    );
  });

taxreductions
  .command('create')
  .description('Create a tax reduction (ROT/RUT)')
  .requiredOption('--reference <number>', 'Reference number (e.g. invoice number)')
  .requiredOption('--type <type>', 'Type of reduction (rot or rut)')
  .requiredOption('--document-type <type>', 'Document type (INVOICE, OFFER, ORDER)')
  .requiredOption('--customer-name <name>', 'Customer name')
  .requiredOption('--amount <amount>', 'Asked amount in öre', parseInt)
  .option('--property <designation>', 'Property designation (required for ROT)')
  .option('--input <file>', 'Tax reduction data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createTaxReduction } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params: Record<string, unknown> = {
      ...input,
      ReferenceNumber: opts.reference,
      ReferenceDocumentType: opts.documentType,
      TypeOfReduction: opts.type,
      CustomerName: opts.customerName,
      AskedAmount: opts.amount,
    };
    if (opts.property) params.PropertyDesignation = opts.property;
    if (
      !(await confirmMutation(
        `Create ${opts.type.toUpperCase()} tax reduction for ref ${opts.reference}`,
        opts,
        { TaxReduction: params },
      ))
    ) {
      return;
    }
    const data = await createTaxReduction(params);
    outputDetail(
      data as Record<string, unknown>,
      taxReductionDetailColumns,
      json(),
      'TaxReduction',
    );
  });

taxreductions
  .command('update <id>')
  .description('Update a tax reduction')
  .requiredOption('--input <file>', 'Tax reduction data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (id: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
    const { updateTaxReduction } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = JSON.parse(raw) as Record<string, unknown>;
    const numericId = parseInt(id, 10);
    if (!(await confirmMutation(`Update tax reduction ${id}`, opts, { TaxReduction: fields })))
      return;
    const data = await updateTaxReduction(numericId, fields);
    outputDetail(data, taxReductionDetailColumns, json(), 'TaxReduction');
  });

taxreductions
  .command('delete <id>')
  .description('Delete a tax reduction')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (id: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { deleteTaxReduction } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete tax reduction ${id}`, opts))) return;
    await deleteTaxReduction(parseInt(id, 10));
    outputConfirmation(`Tax reduction ${id} deleted.`, json(), { Id: Number(id), deleted: true });
  });

// --- price lists ---
const pricelists = program.command('pricelists').description('Price list operations');

pricelists
  .command('list')
  .description('List price lists')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listPriceLists } = defaultFortnoxOperations;
    const data = await listPriceLists({
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    const envelope = data as unknown as {
      PriceLists: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(
      envelope.PriceLists ?? [],
      priceListListColumns,
      json(),
      data,
      envelope.MetaInformation,
    );
  });

pricelists
  .command('get <code>')
  .description('Get a single price list')
  .action(async (code: string) => {
    const { getPriceList } = defaultFortnoxOperations;
    const data = await getPriceList(code);
    outputDetail(data as Record<string, unknown>, priceListDetailColumns, json(), 'PriceList');
  });

pricelists
  .command('create')
  .description('Create a price list')
  .requiredOption('--code <code>', 'Price list code')
  .requiredOption('--description <text>', 'Description')
  .option('--input <file>', 'Price list data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createPriceList } = defaultFortnoxOperations;
    let input: Record<string, unknown> = {};
    if (opts.input) {
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      input = JSON.parse(raw) as Record<string, unknown>;
    }
    const params: Record<string, unknown> = {
      ...input,
      Code: opts.code,
      Description: opts.description,
    };
    if (!(await confirmMutation(`Create price list "${opts.code}"`, opts, { PriceList: params }))) {
      return;
    }
    const data = await createPriceList(params);
    outputDetail(data as Record<string, unknown>, priceListDetailColumns, json(), 'PriceList');
  });

pricelists
  .command('update <code>')
  .description('Update a price list')
  .requiredOption('--input <file>', 'Price list data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (code: string, opts: { input: string; yes?: boolean; dryRun?: boolean }) => {
    const { updatePriceList } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = JSON.parse(raw) as Record<string, unknown>;
    if (!(await confirmMutation(`Update price list ${code}`, opts, { PriceList: fields }))) {
      return;
    }
    const data = await updatePriceList(code, fields);
    outputDetail(data as Record<string, unknown>, priceListDetailColumns, json(), 'PriceList');
  });

// --- prices ---
const prices = program.command('prices').description('Price operations within price lists');

prices
  .command('list')
  .description('List prices in a price list')
  .option('--pricelist <code>', 'Price list code (omit to list all prices)')
  .option('--article <number>', 'Filter by article number')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .action(async (opts) => {
    const { listPrices } = defaultFortnoxOperations;
    const data = await listPrices({
      priceListCode: opts.pricelist,
      articleNumber: opts.article,
      page: opts.page,
      limit: opts.limit,
    });
    const envelope = data as unknown as {
      Prices: Record<string, unknown>[];
      MetaInformation?: Record<string, unknown>;
    };
    outputList(envelope.Prices ?? [], priceListColumns, json(), data, envelope.MetaInformation);
  });

prices
  .command('get')
  .description('Get a specific price')
  .requiredOption('--pricelist <code>', 'Price list code')
  .requiredOption('--article <number>', 'Article number')
  .option('--from-quantity <number>', 'From quantity (default 0)', parseInt)
  .action(async (opts) => {
    const { getPrice } = defaultFortnoxOperations;
    const data = await getPrice(opts.pricelist, opts.article, opts.fromQuantity);
    outputDetail(data as Record<string, unknown>, priceDetailColumns, json(), 'Price');
  });

prices
  .command('create')
  .description('Create a price')
  .requiredOption('--pricelist <code>', 'Price list code')
  .requiredOption('--article <number>', 'Article number')
  .requiredOption('--input <file>', 'Price data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createPrice } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const input = JSON.parse(raw) as Record<string, unknown>;
    const fields = { ...input, PriceList: opts.pricelist, ArticleNumber: opts.article };
    if (
      !(await confirmMutation(`Create price ${opts.pricelist}/${opts.article}`, opts, {
        Price: fields,
      }))
    )
      return;
    const data = await createPrice(fields);
    outputDetail(data, priceDetailColumns, json(), 'Price');
  });

prices
  .command('update')
  .description('Update a price')
  .requiredOption('--pricelist <code>', 'Price list code')
  .requiredOption('--article <number>', 'Article number')
  .option('--from-quantity <number>', 'From quantity (default 0)', parseInt)
  .requiredOption('--input <file>', 'Price data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { updatePrice } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = JSON.parse(raw) as Record<string, unknown>;
    if (
      !(await confirmMutation(`Update price ${opts.pricelist}/${opts.article}`, opts, {
        Price: fields,
      }))
    ) {
      return;
    }
    const data = await updatePrice(opts.pricelist, opts.article, fields, opts.fromQuantity);
    outputDetail(data as Record<string, unknown>, priceDetailColumns, json(), 'Price');
  });

prices
  .command('delete')
  .description('Delete a quantity-aware price')
  .requiredOption('--pricelist <code>', 'Price list code')
  .requiredOption('--article <number>', 'Article number')
  .requiredOption('--from-quantity <number>', 'From quantity', parseInt)
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (opts) => {
    const { deletePrice } = defaultFortnoxOperations;
    const target = `${opts.pricelist}/${opts.article}/${opts.fromQuantity}`;
    if (!(await confirmMutation(`Delete price ${target}`, opts))) return;
    await deletePrice(opts.pricelist, opts.article, opts.fromQuantity);
    outputConfirmation(`Price ${target} deleted.`, json(), { deleted: true });
  });

// --- contracts ---
const contracts = program
  .command('contracts')
  .description('Legacy contract operations for scheduled invoicing');

contracts.addHelpText(
  'after',
  `
Use \`contracts\` for Fortnox's legacy contract-based recurring invoicing
operations. For the newer Recurring Billing API, use \`noxctl recurrings\`;
its updates require the ETag from \`recurrings get\`, and \`recurrings patch\`
accepts JSON Patch operations.

Examples:
  noxctl contracts list --filter active
  noxctl recurrings get <recurringId>
  noxctl recurrings patch <recurringId> --etag <etag> --input changes.json`,
);

contracts
  .command('list')
  .description('List/filter contracts')
  .option('--filter <filter>', 'Filter: active, inactive, finished')
  .option('--page <number>', 'Page number', parseInt)
  .option('--limit <number>', 'Results per page', parseInt)
  .option('-a, --all', 'Fetch all pages')
  .action(async (opts) => {
    const { listContracts } = defaultFortnoxOperations;
    const data = await listContracts({
      filter: opts.filter,
      page: opts.page,
      limit: opts.limit,
      all: opts.all,
    });
    outputList(data.Contracts ?? [], contractListColumns, json(), data, data.MetaInformation);
  });

contracts
  .command('get <documentNumber>')
  .description('Get a single contract')
  .action(async (documentNumber: string) => {
    const { getContract } = defaultFortnoxOperations;
    const data = await getContract(documentNumber);
    outputDetail(data, contractDetailColumns, json(), 'Contract');
  });

contracts
  .command('create')
  .description('Create a contract (recurring invoicing)')
  .requiredOption('--customer <number>', 'Customer number')
  .requiredOption('--input <file>', 'Contract data as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .addHelpText(
    'after',
    `
Examples:
  echo '{"InvoiceRows":[{"Description":"Hosting","DeliveredQuantity":1,"Price":500,"AccountNumber":3001,"VAT":25}],"PeriodStart":"2026-07-01","PeriodEnd":"2027-06-30","InvoiceInterval":3,"ContractLength":12,"ContractDate":"2026-06-15"}' | noxctl contracts create --customer 25 --input - --dry-run`,
  )
  .action(async (opts) => {
    const { createContract } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const input = JSON.parse(raw) as Record<string, unknown>;
    const params = normalizeContractPayload({ CustomerNumber: opts.customer, ...input });
    if (
      !(await confirmMutation(`Create contract for customer ${opts.customer}`, opts, {
        Contract: params,
      }))
    ) {
      return;
    }
    const data = await createContract(params);
    outputDetail(data, contractDetailColumns, json(), 'Contract');
  });

contracts
  .command('update <documentNumber>')
  .description('Update a contract')
  .requiredOption('--input <file>', 'Fields to update as JSON file (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (documentNumber: string, opts) => {
    const { updateContract } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = normalizeContractPayload(JSON.parse(raw) as Record<string, unknown>);
    if (!(await confirmMutation(`Update contract ${documentNumber}`, opts, { Contract: fields }))) {
      return;
    }
    const data = await updateContract(documentNumber, fields);
    outputDetail(data, contractDetailColumns, json(), 'Contract');
  });

contracts
  .command('finish <documentNumber>')
  .description('Finish a contract — no further invoices will be created')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { finishContract } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Finish contract ${documentNumber}`, opts))) {
      return;
    }
    const data = await finishContract(documentNumber);
    outputConfirmation(
      `Contract ${documentNumber} finished.`,
      json(),
      data,
      contractDetailColumns,
      'Contract',
    );
  });

contracts
  .command('create-invoice <documentNumber>')
  .description('Create the next invoice from a contract immediately')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { createInvoiceFromContract } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Create invoice from contract ${documentNumber}`, opts))) {
      return;
    }
    const data = await createInvoiceFromContract(documentNumber);
    outputConfirmation(
      `Invoice created from contract ${documentNumber}.`,
      json(),
      data,
      invoiceConfirmColumns,
      'Invoice',
    );
  });

contracts
  .command('increase-invoice-count <documentNumber>')
  .description('Extend a non-continuous contract by one invoice')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the action without sending it')
  .action(async (documentNumber: string, opts: { yes?: boolean; dryRun?: boolean }) => {
    const { increaseInvoiceCount } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Increase invoice count for contract ${documentNumber}`, opts))) {
      return;
    }
    const data = await increaseInvoiceCount(documentNumber);
    outputConfirmation(
      `Invoice count increased for contract ${documentNumber}.`,
      json(),
      data,
      contractDetailColumns,
      'Contract',
    );
  });

// --- recurrings (new Recurring Billing API) ---
const recurrings = program
  .command('recurrings')
  .description('Operations for the newer Recurring Billing API');

recurrings.addHelpText(
  'after',
  `
This is Fortnox's newer Recurring Billing API. Use \`contracts\` for legacy
contract-based scheduled invoicing. Updates are conditional: get the recurring
item first, then pass its ETag to \`replace\` or \`patch\`; \`patch\` takes a
JSON Patch array.

Examples:
  noxctl recurrings get <recurringId>
  noxctl recurrings patch <recurringId> --etag <etag> --input changes.json`,
);

const csvOption = (value: string): string[] =>
  value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
const recurringResult = (result: {
  recurring: Record<string, unknown>;
  etag?: string;
  lastModified?: string;
}) => ({
  ...result.recurring,
  ...(result.etag ? { etag: result.etag } : {}),
  ...(result.lastModified ? { last_modified: result.lastModified } : {}),
});

recurrings
  .command('list')
  .description('List recurring billing contracts')
  .option('--customer-numbers <numbers>', 'Comma-separated customer numbers', csvOption)
  .option('--statuses <statuses>', 'Comma-separated statuses', csvOption)
  .option('--invoice-handlings <handlings>', 'Comma-separated invoice handling types', csvOption)
  .option('--error-status <status>', 'Filter by error status')
  .option('--offset <number>', 'Number of results to skip', parseInt)
  .option('--limit <number>', 'Results per page (1–100)', parseInt)
  .option('--sort-by <field>', 'Field to sort by')
  .option('--order <direction>', 'Sort direction: ASC or DESC')
  .action(async (opts) => {
    const { listRecurrings } = defaultFortnoxOperations;
    const data = await listRecurrings({
      customerNumbers: opts.customerNumbers,
      statuses: opts.statuses,
      invoiceHandlings: opts.invoiceHandlings,
      errorStatus: opts.errorStatus,
      offset: opts.offset,
      limit: opts.limit,
      sortBy: opts.sortBy,
      order: opts.order,
    });
    outputList(data, recurringListColumns, json(), data);
  });

recurrings
  .command('get <recurringId>')
  .description('Get a recurring billing contract and its ETag')
  .action(async (recurringId: string) => {
    const { getRecurring } = defaultFortnoxOperations;
    const data = recurringResult(await getRecurring(recurringId));
    outputDetail(data, recurringDetailColumns, json(), 'Recurring');
  });

recurrings
  .command('create')
  .description('Create a recurring billing contract')
  .requiredOption('--input <file>', 'Recurring JSON data (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createRecurring } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const input = JSON.parse(raw) as Record<string, unknown>;
    if (!(await confirmMutation('Create recurring billing contract', opts, input))) return;
    const data = recurringResult(await createRecurring(input));
    outputDetail(data, recurringDetailColumns, json(), 'Recurring');
  });

recurrings
  .command('replace <recurringId>')
  .description('Replace all recurring fields using the ETag from get')
  .requiredOption('--etag <etag>', 'ETag returned by recurrings get')
  .requiredOption('--input <file>', 'Complete recurring JSON data (or - for stdin)')
  .option('--if-unmodified-since <value>', 'Optional Last-Modified value from recurrings get')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (recurringId: string, opts) => {
    const { replaceRecurring } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const input = JSON.parse(raw) as Record<string, unknown>;
    if (!(await confirmMutation(`Replace recurring ${recurringId}`, opts, input))) return;
    const data = recurringResult(
      await replaceRecurring(recurringId, opts.etag, input, opts.ifUnmodifiedSince),
    );
    outputDetail(data, recurringDetailColumns, json(), 'Recurring');
  });

recurrings
  .command('patch <recurringId>')
  .description('Update selected fields with a JSON Patch array and ETag')
  .requiredOption('--etag <etag>', 'ETag returned by recurrings get')
  .requiredOption('--input <file>', 'JSON Patch operations (or - for stdin)')
  .option('--if-unmodified-since <value>', 'Optional Last-Modified value from recurrings get')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (recurringId: string, opts) => {
    const { patchRecurring } = defaultFortnoxOperations;
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const operations = JSON.parse(raw) as Record<string, unknown>[];
    if (!Array.isArray(operations)) throw new Error('Recurring patch input must be a JSON array.');
    if (!(await confirmMutation(`Patch recurring ${recurringId}`, opts, operations))) return;
    const data = recurringResult(
      await patchRecurring(recurringId, opts.etag, operations, opts.ifUnmodifiedSince),
    );
    outputDetail(data, recurringDetailColumns, json(), 'Recurring');
  });

recurrings
  .command('list-deviations <recurringId>')
  .description('List deviations for a recurring billing contract')
  .action(async (recurringId: string) => {
    const { listRecurringDeviations } = defaultFortnoxOperations;
    const data = await listRecurringDeviations(recurringId);
    outputList(data, recurringListColumns, json(), data);
  });

recurrings
  .command('get-deviation <recurringId> <deviationId>')
  .description('Get one recurring billing deviation')
  .action(async (recurringId: string, deviationId: string) => {
    const { getRecurringDeviation } = defaultFortnoxOperations;
    const data = await getRecurringDeviation(recurringId, deviationId);
    outputDetail(data, recurringDetailColumns, json(), 'Recurring deviation');
  });

recurrings
  .command('list-labels <recurringId>')
  .description('List labels for a recurring billing contract')
  .addHelpText(
    'after',
    `
Example:
  noxctl recurrings list-labels 550e8400-e29b-41d4-a716-446655440000`,
  )
  .action(async (recurringId: string) => {
    const { listRecurringLabels } = defaultFortnoxOperations;
    const data = await listRecurringLabels(recurringId);
    outputList(data, recurringLabelColumns, json(), data);
  });

recurrings
  .command('list-invoice-requests')
  .description('List invoice-generation requests for recurring billing contracts')
  .requiredOption('--recurring-ids <ids>', 'Comma-separated recurring UUIDs', csvOption)
  .option('--statuses <statuses>', 'Comma-separated request statuses', csvOption)
  .action(async (opts) => {
    const { listInvoiceRequests } = defaultFortnoxOperations;
    const data = await listInvoiceRequests(opts.recurringIds, opts.statuses);
    outputList(data, invoiceRequestListColumns, json(), data);
  });

recurrings
  .command('get-invoice-request <invoiceRequestId>')
  .description('Get a recurring invoice-generation request')
  .action(async (invoiceRequestId: string) => {
    const { getInvoiceRequest } = defaultFortnoxOperations;
    const data = await getInvoiceRequest(invoiceRequestId);
    outputDetail(data, invoiceRequestDetailColumns, json(), 'Recurring invoice request');
  });

recurrings
  .command('create-invoice-request')
  .description('Create invoices for recurring billing contracts')
  .requiredOption('--recurring-ids <ids>', 'Comma-separated recurring UUIDs', csvOption)
  .option('--processing-mode <mode>', 'SYNC (default) or ASYNC', 'SYNC')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createInvoiceRequest } = defaultFortnoxOperations;
    const mode = String(opts.processingMode).toUpperCase();
    if (mode !== 'SYNC' && mode !== 'ASYNC')
      throw new Error('processing-mode must be SYNC or ASYNC.');
    const payload = { recurring_ids: opts.recurringIds, processing_mode: mode };
    if (!(await confirmMutation('Create recurring invoice request', opts, payload))) return;
    const data = await createInvoiceRequest(opts.recurringIds, mode);
    outputConfirmation(
      'Recurring invoice request created.',
      json(),
      data,
      invoiceRequestDetailColumns,
      'Recurring invoice request',
    );
  });

// --- financial years ---
const financialYears = program
  .command('financial-years')
  .description('Financial year and locked period operations');

financialYears
  .command('list')
  .description('List financial years (räkenskapsår)')
  .option('--date <date>', 'Find the financial year containing this date (YYYY-MM-DD)')
  .action(async (opts: { date?: string }) => {
    const { listFinancialYears } = defaultFortnoxOperations;
    const data = await listFinancialYears({ date: opts.date });
    outputList(
      data.FinancialYears ?? [],
      financialYearListColumns,
      json(),
      data,
      data.MetaInformation,
    );
  });

financialYears
  .command('get <id>')
  .description('Get a single financial year')
  .action(async (id: string) => {
    const { getFinancialYear } = defaultFortnoxOperations;
    const data = await getFinancialYear(parseInt(id, 10));
    outputDetail(data, financialYearDetailColumns, json(), 'FinancialYear');
  });

financialYears
  .command('create')
  .description('Create a financial year')
  .requiredOption('--from <date>', 'Start date (YYYY-MM-DD)')
  .requiredOption('--to <date>', 'End date (YYYY-MM-DD)')
  .option('--accounting-method <method>', 'Accounting method (ACCRUAL or CASH)')
  .option('--account-chart <type>', 'Account chart type')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview the request without sending it')
  .action(async (opts) => {
    const { createFinancialYear } = defaultFortnoxOperations;
    const fields: Record<string, unknown> = { FromDate: opts.from, ToDate: opts.to };
    if (opts.accountingMethod) fields.AccountingMethod = opts.accountingMethod;
    if (opts.accountChart) fields.AccountChartType = opts.accountChart;
    if (!(await confirmMutation('Create financial year', opts, { FinancialYear: fields }))) return;
    const data = await createFinancialYear(fields);
    outputDetail(data, financialYearDetailColumns, json(), 'FinancialYear');
  });

financialYears
  .command('locked-period')
  .description('Show the locked period (bokföring låst t.o.m.)')
  .action(async () => {
    const { getLockedPeriod } = defaultFortnoxOperations;
    const data = await getLockedPeriod();
    if (json()) {
      console.log(JSON.stringify({ LockedPeriod: data }, null, 2));
      return;
    }
    if (!data.EndDate) {
      console.log('No period is locked.');
      return;
    }
    outputDetail(data, lockedPeriodDetailColumns, false);
  });

const archive = program
  .command('archive')
  .description('Manage files stored in the Fortnox archive');
archive.addHelpText(
  'after',
  `
Use \`archive upload\` to store a local file and \`archive list\` /
\`archive get\` to browse or download stored files. Uploading stores the file;
it does not attach it to a document. To link an existing archive file ID, use
\`noxctl attachments attach\`. For customer invoices,
\`noxctl invoices attach\` uploads and attaches local files in one command.

Examples:
  noxctl archive upload receipt.pdf
  noxctl archive list --path /
  noxctl attachments attach O <orderNumber> <fileId>`,
);
archive
  .command('list')
  .description('List archive folders and files')
  .option('--path <path>', 'Archive path')
  .option('--file-id <id>', 'File ID')
  .action(async (opts) => {
    const { listArchive } = defaultFortnoxOperations;
    const raw = await listArchive({ path: opts.path, fileId: opts.fileId });
    const folder = (raw.Folder ?? {}) as Record<string, unknown>;
    const items = [
      ...((folder.Folders ?? []) as Record<string, unknown>[]),
      ...((folder.Files ?? []) as Record<string, unknown>[]),
    ];
    outputList(items, referenceDataColumns, json(), raw);
  });
archive
  .command('get <id>')
  .description('Download an archive file to a local path')
  .option('--path <path>', 'Archive path')
  .option('--file-id <fileId>', 'File ID')
  .option('-o, --output <file>', 'Output file (default: private temporary directory)')
  .option('--overwrite', 'Overwrite an existing regular file')
  .action(async (id: string, opts) => {
    const { getArchiveEntry } = defaultFortnoxOperations;
    const { privateOutputPath, writeBinaryFile } = await import('./safe-file-output.js');
    const file = await getArchiveEntry(id, { path: opts.path, fileId: opts.fileId });
    const target = writeBinaryFile(
      opts.output ?? privateOutputPath('noxctl-', `archive-${id}`),
      file.buffer,
      opts.overwrite,
    );
    outputConfirmation(`Archive file ${id} saved to ${target}.`, json(), {
      Id: id,
      File: target,
      Bytes: file.buffer.length,
      ContentType: file.contentType,
    });
  });
archive
  .command('upload <file>')
  .description('Upload a local file into the Fortnox archive')
  .option('--folder-id <id>', 'Target folder ID')
  .option('--path <path>', 'Target archive path')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without reading or uploading the file')
  .action(async (file: string, opts) => {
    const { uploadArchiveFile } = defaultFortnoxOperations;
    if (
      !(await confirmMutation(`Upload ${file} to archive`, opts, {
        folderId: opts.folderId,
        path: opts.path,
      }))
    )
      return;
    const raw = await uploadArchiveFile(file, { folderId: opts.folderId, path: opts.path });
    outputDetail(
      (raw.File ?? raw) as Record<string, unknown>,
      referenceDataColumns,
      json(),
      'File',
    );
  });
archive
  .command('delete-path <path>')
  .description('Delete an archive path and its contents')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without deleting')
  .action(async (path: string, opts) => {
    const { deleteArchivePath } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete archive path ${JSON.stringify(path)}`, opts))) return;
    await deleteArchivePath(path);
    outputConfirmation(`Archive path ${JSON.stringify(path)} deleted.`, json(), {
      path,
      deleted: true,
    });
  });
archive
  .command('delete <id>')
  .description('Delete an archive file or entry')
  .option('--path <path>', 'Archive path')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without deleting')
  .action(async (id: string, opts) => {
    const { deleteArchiveEntry } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete archive entry ${id}`, opts, { path: opts.path }))) return;
    await deleteArchiveEntry(id, opts.path);
    outputConfirmation(`Archive entry ${id} deleted.`, json(), { Id: id, deleted: true });
  });

const inbox = program.command('inbox').description('Manage files in the Fortnox inbox');
inbox.addHelpText(
  'after',
  `
Use the inbox to store incoming files. Uploading a file here does not connect
it to a supplier invoice; use
\`noxctl supplier-invoices connect-file <givenNumber> <fileId>\` to link an
existing inbox file. For files already attached to an invoice, use
\`noxctl supplier-invoices attachments\`. Voucher file uploads and listing use
\`noxctl vouchers attach\` and \`noxctl vouchers attachments\`.

Examples:
  noxctl inbox upload supplier-invoice.pdf
  noxctl inbox list`,
);
const inboxList = inbox.command('list');
inboxList.description('List inbox folders, or the files in one folder with --folder-id');
inboxList.option(
  '--folder-id <id>',
  'List the contents of this folder (an Id from the root listing, e.g. inbox_v)',
);
inboxList.addHelpText(
  'after',
  `
Without --folder-id this lists the inbox root, which only contains folders.
Use a folder's Id to see the files inside it, for example to check that an
upload arrived or to spot duplicates before the next batch. Long names are cut
off in the table; use --output json for the full names.

Examples:
  noxctl inbox list
  noxctl inbox list --folder-id inbox_v`,
);
inboxList.action(async (opts) => {
  const { listInbox, inboxEntries } = await import('./operations/files.js');
  const raw = await listInbox({ folderId: opts.folderId });
  outputList(inboxEntries(raw), inboxColumns, json(), raw);
});
inbox
  .command('upload <file>')
  .description('Upload a local file into the Fortnox inbox')
  .option('--folder-id <id>', 'Target folder ID')
  .option('--path <path>', 'Target inbox path')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without reading or uploading the file')
  .action(async (file: string, opts) => {
    const { uploadInboxEntry } = defaultFortnoxOperations;
    if (
      !(await confirmMutation(`Upload ${file} to inbox`, opts, {
        folderId: opts.folderId,
        path: opts.path,
      }))
    )
      return;
    const raw = await uploadInboxEntry(file, { folderId: opts.folderId, path: opts.path });
    outputDetail((raw.File ?? raw) as Record<string, unknown>, inboxColumns, json(), 'File');
  });
inbox
  .command('file <id>')
  .description('Download an inbox file by its ID')
  .option('-f, --file <path>', 'Write the file here')
  .option('--overwrite', 'Allow replacing an existing regular file')
  .action(async (id: string, opts) => {
    const { getInboxFile } = defaultFortnoxOperations;
    const { privateOutputPath, writeBinaryFile } = await import('./safe-file-output.js');
    const file = await getInboxFile(id);
    const path = writeBinaryFile(
      opts.file ?? privateOutputPath('noxctl-', `inbox-${id}`),
      file.buffer,
      opts.overwrite,
    );
    outputConfirmation(`Inbox file ${id} saved to ${path}.`, json(), {
      Path: path,
      Bytes: file.buffer.length,
    });
  });
inbox
  .command('delete <id>')
  .description('Delete an inbox entry')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without deleting')
  .action(async (id: string, opts) => {
    const { deleteInboxEntry } = defaultFortnoxOperations;
    if (!(await confirmMutation(`Delete inbox entry ${id}`, opts))) return;
    await deleteInboxEntry(id);
    outputConfirmation(`Inbox entry ${id} deleted.`, json(), { Id: id, deleted: true });
  });

const attachments = program
  .command('attachments')
  .description('Link, list, and manage files attached to documents');
attachments.addHelpText(
  'after',
  `
\`attach\` links an existing archive file ID; it does not upload a local file.
Entity types are F (customer invoice), OF (offer), O (order), and C (contract).
\`list\` supports OF, O, and C; for customer invoices (F), use
\`noxctl invoices attachments <documentNumber>\`.

To store a new file, use \`noxctl archive upload\` or \`noxctl inbox upload\`.
Customer invoice files can also be uploaded and attached together with
\`noxctl invoices attach\`.

Examples:
  noxctl attachments attach F 91110646 <fileId>
  noxctl attachments list C 105
  noxctl invoices attachments 91110646`,
);
attachments
  .command('attach <entityType> <documentNumber> <fileId>')
  .description('Link an archive file ID to F (invoice), OF (offer), O (order), or C (contract)')
  .option('--exclude-on-send', 'Do not include the attachment when the document is sent')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without attaching')
  .action(async (entityType: string, documentNumber: string, fileId: string, opts) => {
    if (!['F', 'OF', 'O', 'C'].includes(entityType))
      throw new Error('entityType must be F, OF, O, or C');
    const body = {
      documentNumber,
      entityType,
      fileId,
      includeOnSend: !opts.excludeOnSend,
    };
    if (
      !(await confirmMutation(
        `Attach archive file ${fileId} to ${entityType} ${documentNumber}`,
        opts,
        body,
      ))
    )
      return;
    const { createDocumentAttachment } = defaultFortnoxOperations;
    const result = await createDocumentAttachment(
      documentNumber,
      entityType as 'F' | 'OF' | 'O' | 'C',
      fileId,
      !opts.excludeOnSend,
    );
    outputDetail(result, invoiceAttachmentListColumns, json(), 'Attachment');
  });
attachments
  .command('list <entityType> <documentNumber>')
  .description('List attachments for OF (offer), O (order), or C (contract)')
  .action(async (entityType: string, documentNumber: string) => {
    if (!['OF', 'O', 'C'].includes(entityType)) throw new Error('entityType must be OF, O, or C');
    const { listDocumentAttachments } = defaultFortnoxOperations;
    const rows = await listDocumentAttachments(documentNumber, entityType as 'OF' | 'O' | 'C');
    outputList(rows, invoiceAttachmentListColumns, json(), rows);
  });
attachments
  .command('counts <entityType> <entityIds...>')
  .description('Count attachments for invoice, offer, order, or contract IDs')
  .action(async (entityType: string, entityIds: string[]) => {
    if (!['F', 'OF', 'O', 'C'].includes(entityType))
      throw new Error('entityType must be F, OF, O, or C');
    const { getAttachmentCounts } = defaultFortnoxOperations;
    const result = await getAttachmentCounts(
      entityIds.map(Number),
      entityType as 'F' | 'OF' | 'O' | 'C',
    );
    outputDetail(result, invoiceAttachmentListColumns, json(), 'AttachmentCounts');
  });
attachments
  .command('validate')
  .description('Validate a JSON attachment list for inclusion when sending')
  .requiredOption('--input <file>', 'Attachment array as JSON (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview exact payload')
  .action(async (opts) => {
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const rows = JSON.parse(raw) as Record<string, unknown>[];
    if (!Array.isArray(rows)) throw new Error('Attachment input must be an array');
    if (!(await confirmMutation('Validate attachments included on send', opts, rows))) return;
    const { validateAttachmentsOnSend } = defaultFortnoxOperations;
    await validateAttachmentsOnSend(rows);
    outputConfirmation('Attachment validation accepted.', json(), {});
  });
attachments
  .command('update <attachmentId>')
  .description('Update fields on an existing document attachment')
  .requiredOption('--input <file>', 'Attachment fields as JSON (or - for stdin)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview exact payload')
  .action(async (attachmentId: string, opts) => {
    const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
    const fields = JSON.parse(raw) as Record<string, unknown>;
    if (!(await confirmMutation(`Update attachment ${attachmentId}`, opts, fields))) return;
    const { updateDocumentAttachment } = defaultFortnoxOperations;
    const result = await updateDocumentAttachment(attachmentId, fields);
    outputDetail(result, invoiceAttachmentListColumns, json(), 'Attachment');
  });
attachments
  .command('detach <attachmentId>')
  .description('Detach an existing file connection from its document')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry-run', 'Preview without detaching')
  .action(async (attachmentId: string, opts) => {
    if (!(await confirmMutation(`Detach attachment ${attachmentId}`, opts))) return;
    const { detachDocumentAttachment } = defaultFortnoxOperations;
    await detachDocumentAttachment(attachmentId);
    outputConfirmation(`Attachment ${attachmentId} detached.`, json(), {
      AttachmentId: attachmentId,
      detached: true,
    });
  });

const accrualResources = [
  {
    command: 'invoice-accruals',
    envelope: 'InvoiceAccrual',
    list: 'listInvoiceAccruals',
    get: 'getInvoiceAccrual',
    create: 'createInvoiceAccrual',
    update: 'updateInvoiceAccrual',
    delete: 'deleteInvoiceAccrual',
  },
  {
    command: 'supplier-invoice-accruals',
    envelope: 'SupplierInvoiceAccrual',
    list: 'listSupplierInvoiceAccruals',
    get: 'getSupplierInvoiceAccrual',
    create: 'createSupplierInvoiceAccrual',
    update: 'updateSupplierInvoiceAccrual',
    delete: 'deleteSupplierInvoiceAccrual',
  },
  {
    command: 'contract-accruals',
    envelope: 'ContractAccrual',
    list: 'listContractAccruals',
    get: 'getContractAccrual',
    create: 'createContractAccrual',
    update: 'updateContractAccrual',
    delete: 'deleteContractAccrual',
  },
] as const;

for (const definition of accrualResources) {
  const resource = program
    .command(definition.command)
    .description('Fortnox-native accrual operations');
  resource.command('list').action(async () => {
    const operations = defaultFortnoxOperations;
    const result = await operations[definition.list]();
    outputList(
      result.items,
      referenceDataColumns,
      json(),
      result.raw,
      result.raw.MetaInformation as Record<string, unknown> | undefined,
    );
  });
  resource.command('get <documentNumber>').action(async (documentNumber: string) => {
    const operations = defaultFortnoxOperations;
    const result = await operations[definition.get](documentNumber);
    outputDetail(result, referenceDataColumns, json(), definition.envelope);
  });
  resource
    .command('create')
    .requiredOption('--input <file>', 'Complete accrual JSON data (or - for stdin)')
    .option('-y, --yes', 'Skip confirmation prompt')
    .option('--dry-run', 'Preview the exact payload without sending it')
    .action(async (opts) => {
      const operations = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = prepareAccrualFields(
        definition.envelope,
        JSON.parse(raw) as Record<string, unknown>,
      );
      if (
        !(await confirmMutation(`Create ${definition.command}`, opts, {
          [definition.envelope]: fields,
        }))
      )
        return;
      const result = await operations[definition.create](fields);
      outputDetail(result, referenceDataColumns, json(), definition.envelope);
    });
  resource
    .command('update <documentNumber>')
    .requiredOption('--input <file>', 'Complete accrual JSON data (or - for stdin)')
    .option('-y, --yes', 'Skip confirmation prompt')
    .option('--dry-run', 'Preview the exact payload without sending it')
    .action(async (documentNumber: string, opts) => {
      const operations = defaultFortnoxOperations;
      const raw = opts.input === '-' ? readFileSync(0, 'utf-8') : readFileSync(opts.input, 'utf-8');
      const fields = prepareAccrualFields(
        definition.envelope,
        JSON.parse(raw) as Record<string, unknown>,
      );
      if (
        !(await confirmMutation(`Update ${definition.command} ${documentNumber}`, opts, {
          [definition.envelope]: fields,
        }))
      )
        return;
      const result = await operations[definition.update](documentNumber, fields);
      outputDetail(result, referenceDataColumns, json(), definition.envelope);
    });
  resource
    .command('delete <documentNumber>')
    .option('-y, --yes', 'Skip confirmation prompt')
    .option('--dry-run', 'Preview the action without sending it')
    .action(async (documentNumber: string, opts) => {
      const operations = defaultFortnoxOperations;
      if (!(await confirmMutation(`Delete ${definition.command} ${documentNumber}`, opts))) return;
      await operations[definition.delete](documentNumber);
      outputConfirmation(`${definition.envelope} ${documentNumber} deleted.`, json(), {
        DocumentNumber: documentNumber,
        deleted: true,
      });
    });
}

const referenceResources = [
  {
    command: 'currencies',
    description: 'Currency reference data',
    list: 'listCurrencies',
    get: 'getCurrency',
  },
  { command: 'units', description: 'Unit reference data', list: 'listUnits', get: 'getUnit' },
  {
    command: 'modes-of-payments',
    description: 'Payment mode reference data',
    list: 'listModesOfPayments',
    get: 'getModeOfPayment',
  },
  {
    command: 'terms-of-deliveries',
    description: 'Delivery term reference data',
    list: 'listTermsOfDeliveries',
    get: 'getTermOfDelivery',
  },
  {
    command: 'terms-of-payments',
    description: 'Payment term reference data',
    list: 'listTermsOfPayments',
    get: 'getTermOfPayment',
  },
  {
    command: 'ways-of-delivery',
    description: 'Delivery way reference data',
    list: 'listWaysOfDelivery',
    get: 'getWayOfDelivery',
  },
  {
    command: 'voucher-series',
    description: 'Voucher series setup data',
    list: 'listVoucherSeries',
    get: 'getVoucherSeries',
  },
  {
    command: 'predefined-voucher-series',
    description: 'Predefined voucher series',
    list: 'listPredefinedVoucherSeries',
    get: 'getPredefinedVoucherSeries',
  },
  {
    command: 'account-charts',
    description: 'Available account chart types',
    list: 'listAccountCharts',
  },
  {
    command: 'predefined-accounts',
    description: 'Predefined account setup',
    list: 'listPredefinedAccounts',
    get: 'getPredefinedAccount',
  },
  {
    command: 'customer-references',
    description: 'Customer reference data',
    list: 'listCustomerReferences',
    get: 'getCustomerReference',
  },
] as const;

for (const definition of referenceResources) {
  const resource = program.command(definition.command).description(definition.description);
  resource
    .command('list')
    .option('--page <number>', 'Page number', parseInt)
    .option('--limit <number>', 'Results per page', parseInt)
    .option('-a, --all', 'Fetch all pages')
    .action(async (opts) => {
      const operations = defaultFortnoxOperations;
      const list = operations[definition.list];
      const result = await list({ page: opts.page, limit: opts.limit, all: opts.all });
      outputList(
        result.items,
        referenceDataColumns,
        json(),
        result.raw,
        result.raw.MetaInformation as Record<string, unknown> | undefined,
      );
    });
  if ('get' in definition) {
    resource
      .command('get <identifier>')
      .description(`Get one ${definition.command} entry`)
      .action(async (identifier: string) => {
        const operations = defaultFortnoxOperations;
        const get = operations[definition.get];
        const result = await get(identifier);
        outputDetail(result.item, referenceDataColumns, json(), definition.command);
      });
  }
}

// --- analytics ---
const analytics = program
  .command('analytics')
  .description('Summaries of invoices and VAT for common business questions');

analytics.addHelpText(
  'after',
  `
Use \`overdue\` and \`unpaid\` for focused totals; use
\`noxctl invoices list --filter <status>\` when you need matching invoice
records. \`noxctl dashboard\` combines receivable totals with recent invoices
and monthly invoiced amounts. \`vat\` returns the tax report plus a
\`netVat\` total; \`noxctl tax report\` returns the report without that
extra field.

Examples:
  noxctl analytics overdue
  noxctl analytics unpaid
  noxctl analytics vat --period 2026-Q1
  noxctl invoices list --filter unpaidoverdue`,
);

analytics
  .command('overdue')
  .description('Summarize overdue counts and balances, with overdue invoice rows')
  .action(async () => {
    const { getOverdueSummary } = defaultFortnoxOperations;
    const summary = await getOverdueSummary();
    if (json()) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    if (summary.count === 0) {
      console.log('No overdue invoices.');
      return;
    }
    console.log(
      `Overdue: ${summary.count} invoice(s), ${summary.totalBalance.toFixed(2)} outstanding. Oldest due ${summary.oldestDueDate}.\n`,
    );
    outputList(summary.invoices, invoiceListColumns, false, summary.invoices);
  });

analytics
  .command('unpaid')
  .description('Summarize outstanding and overdue receivable totals')
  .action(async () => {
    const { getUnpaidTotals } = defaultFortnoxOperations;
    const s = await getUnpaidTotals();
    if (json()) {
      console.log(JSON.stringify(s, null, 2));
      return;
    }
    console.log(`Unpaid:  ${s.count} invoice(s), ${s.totalBalance.toFixed(2)} outstanding.`);
    console.log(`Overdue: ${s.overdueCount} invoice(s), ${s.overdueBalance.toFixed(2)}.`);
  });

analytics
  .command('top-customers')
  .description('Top customers by invoiced amount')
  .option('--from <date>', 'From date (YYYY-MM-DD)')
  .option('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Natural period (calendar-year): Q1, 2025-Q3, march/mars, last-quarter, ytd, ... Mutually exclusive with --from/--to.',
  )
  .option('--limit <number>', 'Number of customers (default 10)', parseInt)
  .action(async (opts) => {
    const { getTopCustomers } = defaultFortnoxOperations;
    const range = fromToParams(opts);
    const result = await getTopCustomers({
      fromDate: range.fromDate,
      toDate: range.toDate,
      limit: opts.limit,
    });
    if (json()) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    outputList(
      result.customers.map((c) => ({ ...c })),
      topCustomerColumns,
      false,
      result.customers,
    );
  });

analytics
  .command('vat')
  .description('VAT summary for a period (net VAT position)')
  .option('--from <date>', 'From date (YYYY-MM-DD)')
  .option('--to <date>', 'To date (YYYY-MM-DD)')
  .option(
    '--period <period>',
    'Natural period (calendar-year): Q1, 2025-Q3, march/mars, last-quarter, ytd, ... Mutually exclusive with --from/--to.',
  )
  .option('--year <number>', 'Financial year', parseInt)
  .addHelpText(
    'after',
    `
This wraps the same VAT account report as \`noxctl tax report\` and adds
\`netVat\`, the sum of VAT-account debits minus credits (negative means owed
to Skatteverket).

Example:
  noxctl analytics vat --period 2026-Q1`,
  )
  .action(async (opts) => {
    const { getVatSummary } = defaultFortnoxOperations;
    const range = fromToParams(opts);
    if (!range.fromDate || !range.toDate) {
      fail('analytics vat requires a period: --from/--to or --period.', 2);
    }
    const summary = await getVatSummary({
      fromDate: range.fromDate,
      toDate: range.toDate,
      financialYear: opts.year,
    });
    if (json()) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    console.log(formatTaxReport(summary));
    console.log(
      `\nNet VAT: ${(summary.netVat as number).toFixed(2)} (negative = owed to Skatteverket)`,
    );
  });

// --- dashboard ---
program
  .command('dashboard')
  .description(
    'Combined overview of receivables, overdue invoices, recent invoices, and monthly revenue',
  )
  .option('--months <number>', 'Months of revenue history (default 6)', parseInt)
  .addHelpText(
    'after',
    `
The dashboard combines unpaid and overdue totals, overdue invoice rows, recent
invoice rows, and monthly invoiced amounts. Use \`noxctl analytics unpaid\`
or \`noxctl analytics overdue\` for a focused summary, or
\`noxctl invoices list --filter unpaid\` /
\`--filter unpaidoverdue\` for filtered invoice records.

Examples:
  noxctl dashboard
  noxctl dashboard --months 12
  noxctl invoices list --filter unpaidoverdue`,
  )
  .action(async (opts: { months?: number }) => {
    const { getDashboard } = defaultFortnoxOperations;
    const dash = await getDashboard({ months: opts.months });
    if (json()) {
      console.log(JSON.stringify(dash, null, 2));
      return;
    }

    console.log('OUTSTANDING');
    console.log(
      `  Unpaid:  ${dash.unpaid.count} invoice(s), ${dash.unpaid.totalBalance.toFixed(2)}`,
    );
    console.log(
      `  Overdue: ${dash.overdue.count} invoice(s), ${dash.overdue.totalBalance.toFixed(2)}` +
        (dash.overdue.oldestDueDate ? ` (oldest due ${dash.overdue.oldestDueDate})` : ''),
    );

    if (dash.overdue.count > 0) {
      console.log('\nOVERDUE INVOICES');
      outputList(dash.overdue.invoices, invoiceListColumns, false, dash.overdue.invoices);
    }

    console.log('\nRECENT INVOICES');
    outputList(dash.recentInvoices, invoiceListColumns, false, dash.recentInvoices);

    console.log('\nMONTHLY INVOICED');
    outputList(
      dash.monthlyRevenue.map((m) => ({ ...m })),
      monthlyRevenueColumns,
      false,
      dash.monthlyRevenue,
    );
  });

// --- completion ---
program
  .command('completion <shell>')
  .description('Generate shell completion script (bash, zsh, fish)')
  .addHelpText(
    'after',
    `
Examples:
  noxctl completion bash > /usr/local/etc/bash_completion.d/noxctl
  noxctl completion zsh > "\${fpath[1]}/_noxctl"
  noxctl completion fish > ~/.config/fish/completions/noxctl.fish`,
  )
  .action(async (shell: string) => {
    const { extractCommandTree, renderCompletion } = await import('./completions.js');
    console.log(renderCompletion(shell, extractCommandTree(program)));
  });

// Error handling (configureOutput + exitOverride set above, before the command
// tree, so subcommands inherit them).
program.addHelpCommand();
configureCliHelp(program);
program.action(() => {
  program.outputHelp();
});
try {
  const args = process.argv.length === 2 ? [...process.argv, '--help'] : process.argv;
  await program.parseAsync(args);
} catch (err) {
  const code = err instanceof Error && 'code' in err ? (err as { code: string }).code : undefined;
  // Commander throws these for --help and --version after writing output; exit 0.
  if (code === 'commander.helpDisplayed' || code === 'commander.version') {
    process.exit(0);
  }
  // Commander parse errors (unknownCommand, missingMandatoryOptionValue,
  // excessArguments, ...) carry a `commander.*` code. configureOutput above
  // already wrote their plain-text usage message in table mode, so we must not
  // print it again here; in JSON mode that output was suppressed, so we emit
  // the structured envelope below instead.
  const isCommanderParseError = typeof code === 'string' && code.startsWith('commander.');
  if (json()) {
    // Structured mode fails structured: scripted callers branch on .error
    // instead of string-scraping stderr.
    console.error(JSON.stringify(errorEnvelope(err), null, 2));
  } else if (!isCommanderParseError) {
    console.error(err instanceof Error ? err.message : err);
  }
  process.exit(1);
}
