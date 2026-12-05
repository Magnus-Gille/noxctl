import type { PayrollConfig } from './config.js';
import type { PayrollCalculation } from './calculate.js';
import { PayrollInputError } from './errors.js';

/**
 * Arbetsgivardeklaration på individnivå (AGI) as an XML file for
 * "Deklarera via fil" in Skatteverket's e-service. One huvuduppgift (HU) and
 * one individuppgift (IU) for the single employee.
 *
 * Structure and field codes follow Skatteverket's "Teknisk beskrivning
 * 1.1.18.x" and its example files (schema 1.1). The schema version is the
 * config's `agiSchemaVersion`, so a new version only needs a config change as
 * long as the structure is unchanged. Always run the file through
 * Skatteverket's test service before the first real upload of a new version.
 */
export interface AgiFlags {
  /** Skattefri bilersättning paid this period (faltkod 050). */
  mileageAllowance?: boolean;
  /** Skattefritt traktamente paid this period (faltkod 051). */
  perDiem?: boolean;
}

export interface AgiOptions extends AgiFlags {
  /** Creation timestamp (ISO); defaults to now. Injected in tests. */
  createdAt?: string;
}

const NS_INSTANS = (v: string) =>
  `http://xmls.skatteverket.se/se/skatteverket/da/instans/schema/${v}`;
const NS_KOMPONENT = (v: string) =>
  `http://xmls.skatteverket.se/se/skatteverket/da/komponent/schema/${v}`;
const XSD = (v: string) =>
  `http://xmls.skatteverket.se/se/skatteverket/da/arbetsgivardeklaration/arbetsgivardeklaration_${v}.xsd`;

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** AgRegistreradId: the organisation number with the "16" prefix (12 digits). */
export function agRegistreradId(orgNumber: string): string {
  if (!/^\d{10}$/.test(orgNumber)) throw new PayrollInputError('orgNumber must be 10 digits.');
  return `16${orgNumber}`;
}

function el(name: string, value: string | number, faltkod?: string): string {
  const attr = faltkod ? ` faltkod="${faltkod}"` : '';
  return `<agd:${name}${attr}>${escapeXml(String(value))}</agd:${name}>`;
}

export function buildAgiXml(
  config: PayrollConfig,
  calc: PayrollCalculation,
  options: AgiOptions = {},
): string {
  const v = config.agiSchemaVersion;
  const agId = agRegistreradId(config.employer.orgNumber);
  const period = calc.period.replace('-', '');
  const contact = config.employer.contact;
  const createdAt = (options.createdAt ?? new Date().toISOString()).replace(/\.\d{3}Z$/, '');

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8" standalone="no"?>',
    `<Skatteverket xmlns="${NS_INSTANS(v)}" xmlns:agd="${NS_KOMPONENT(v)}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="${NS_INSTANS(v)} ${XSD(v)}" omrade="Arbetsgivardeklaration">`,
    '  <agd:Avsandare>',
    `    ${el('Programnamn', 'noxctl')}`,
    `    ${el('Organisationsnummer', agId)}`,
    '    <agd:TekniskKontaktperson>',
    `      ${el('Namn', contact.name)}`,
    `      ${el('Telefon', contact.phone)}`,
    `      ${el('Epostadress', contact.email)}`,
    '    </agd:TekniskKontaktperson>',
    `    ${el('Skapad', createdAt)}`,
    '  </agd:Avsandare>',
    '  <agd:Blankettgemensamt>',
    '    <agd:Arbetsgivare>',
    `      ${el('AgRegistreradId', agId)}`,
    '      <agd:Kontaktperson>',
    `        ${el('Namn', contact.name)}`,
    `        ${el('Telefon', contact.phone)}`,
    `        ${el('Epostadress', contact.email)}`,
    '      </agd:Kontaktperson>',
    '    </agd:Arbetsgivare>',
    '  </agd:Blankettgemensamt>',
    '  <!-- Huvuduppgift -->',
    '  <agd:Blankett>',
    '    <agd:Arendeinformation>',
    `      ${el('Arendeagare', agId)}`,
    `      ${el('Period', period)}`,
    '    </agd:Arendeinformation>',
    '    <agd:Blankettinnehall>',
    '      <agd:HU>',
    '        <agd:ArbetsgivareHUGROUP>',
    `          ${el('AgRegistreradId', agId, '201')}`,
    '        </agd:ArbetsgivareHUGROUP>',
    `        ${el('RedovisningsPeriod', period, '006')}`,
    `        ${el('SummaArbAvgSlf', calc.employerContributions, '487')}`,
    `        ${el('SummaSkatteavdr', calc.tax, '497')}`,
    '      </agd:HU>',
    '    </agd:Blankettinnehall>',
    '  </agd:Blankett>',
    '  <!-- Individuppgift -->',
    '  <agd:Blankett>',
    '    <agd:Arendeinformation>',
    `      ${el('Arendeagare', agId)}`,
    `      ${el('Period', period)}`,
    '    </agd:Arendeinformation>',
    '    <agd:Blankettinnehall>',
    '      <agd:IU>',
    '        <agd:ArbetsgivareIUGROUP>',
    `          ${el('AgRegistreradId', agId, '201')}`,
    '        </agd:ArbetsgivareIUGROUP>',
    '        <agd:BetalningsmottagareIUGROUP>',
    '          <agd:BetalningsmottagareIDChoice>',
    `            ${el('BetalningsmottagarId', config.employee.personalIdentityNumber, '215')}`,
    '          </agd:BetalningsmottagareIDChoice>',
    '        </agd:BetalningsmottagareIUGROUP>',
    `        ${el('RedovisningsPeriod', period, '006')}`,
    `        ${el('Specifikationsnummer', config.employee.specificationNumber, '570')}`,
    `        ${el('KontantErsattningUlagAG', calc.gross, '011')}`,
    `        ${el('AvdrPrelSkatt', calc.tax, '001')}`,
    ...(options.mileageAllowance ? [`        ${el('Bilersattning', 1, '050')}`] : []),
    ...(options.perDiem ? [`        ${el('Traktamente', 1, '051')}`] : []),
    '      </agd:IU>',
    '    </agd:Blankettinnehall>',
    '  </agd:Blankett>',
    '</Skatteverket>',
    '',
  ];
  return lines.join('\n');
}

/**
 * Decide the AGI checkboxes from the period's voucher rows: any debit on a
 * configured allowance account sets the matching box.
 */
export function detectAllowanceFlags(
  config: PayrollConfig,
  vouchers: Record<string, unknown>[],
): AgiFlags & { evidence: string[] } {
  const evidence: string[] = [];
  let mileageAllowance = false;
  let perDiem = false;
  const perDiemAccounts = [
    ...config.allowanceAccounts.perDiemDomestic,
    ...config.allowanceAccounts.perDiemAbroad,
  ];
  for (const voucher of vouchers) {
    const ref = `${String(voucher.VoucherSeries ?? '?')}${String(voucher.VoucherNumber ?? '?')}`;
    const rows = Array.isArray(voucher.VoucherRows)
      ? (voucher.VoucherRows as Record<string, unknown>[])
      : [];
    for (const row of rows) {
      if (row.Removed === true) continue;
      const account = Number(row.Account);
      const debit = Number(row.Debit ?? 0) - Number(row.Credit ?? 0);
      if (!(debit > 0)) continue;
      if (config.allowanceAccounts.mileage.includes(account)) {
        mileageAllowance = true;
        evidence.push(`${ref}: ${account} ${debit} kr (bilersättning)`);
      }
      if (perDiemAccounts.includes(account)) {
        perDiem = true;
        evidence.push(`${ref}: ${account} ${debit} kr (traktamente)`);
      }
    }
  }
  return { mileageAllowance, perDiem, evidence };
}
