import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../src/index.js';
import { createFortnoxClient } from '../../src/fortnox-client.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { rawConfig, syntheticTaxTable } from '../payroll/fixture.js';

vi.mock('../../src/auth.js', () => ({
  getValidToken: vi.fn().mockResolvedValue('mock-token'),
}));

let dir: string;
let configPath: string;

async function setup() {
  const server = createServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

function text(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0].text;
}

const base = { period: '2026-12', gross: 25000, paidOn: '2026-12-23' };

describe('payroll MCP tools', () => {
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noxctl-payroll-mcp-'));
    const table = path.join(dir, 'table.txt');
    fs.writeFileSync(table, syntheticTaxTable(), 'latin1');
    configPath = path.join(dir, 'payroll.json');
    fs.writeFileSync(configPath, JSON.stringify(rawConfig({ taxTableFiles: { '2026': table } })));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  afterEach(() => vi.restoreAllMocks());

  it('previews by default and calls Fortnox not at all', async () => {
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy;
    const client = await setup();
    const result = await client.callTool({
      name: 'fortnox_payroll_run',
      arguments: { ...base, configPath },
    });
    expect(text(result)).toContain('Förhandsgranskning');
    expect(text(result)).toContain('"tax": 4484');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('books with confirm after checking the period, and stops on sick pay', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    global.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ url: String(url), method, body: init?.body as string | undefined });
      const payload =
        method === 'POST'
          ? { Voucher: { VoucherSeries: 'L', VoucherNumber: 12 } }
          : {
              Vouchers: [],
              MetaInformation: { '@TotalResources': 0, '@TotalPages': 1, '@CurrentPage': 1 },
            };
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      } as Response;
    }) as typeof fetch;
    const client = await setup();
    const result = await client.callTool({
      name: 'fortnox_payroll_run',
      arguments: { ...base, configPath, confirm: true },
    });
    expect(text(result)).toContain('Löneverifikat bokfört: L12');
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toContain('vouchers/sublist/L');
    const post = calls.find((c) => c.method === 'POST');
    expect(JSON.parse(post!.body!).Voucher.TransactionDate).toBe('2026-12-23');

    const refused = await client.callTool({
      name: 'fortnox_payroll_run',
      arguments: { ...base, configPath, confirm: true, sickPay: 500 },
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('sjuklön');
  });

  it('returns the AGI XML', async () => {
    const client = await setup();
    const result = await client.callTool({
      name: 'fortnox_payroll_agi',
      arguments: { ...base, configPath, mileageAllowance: true },
    });
    expect(text(result)).toContain('<agd:Bilersattning faltkod="050">1</agd:Bilersattning>');
  });

  it('is registered locally but not on a tenant-bound server', async () => {
    const local = await (await setup()).listTools();
    expect(local.tools.map((t) => t.name)).toContain('fortnox_payroll_run');

    const transport = createFortnoxClient({
      getAccessToken: async () => 'tenant-token',
      fetch: vi.fn(),
      contextLabel: 'Tenant AB',
    });
    const server = createServer({ transport });
    const client = new Client({ name: 'tenant', version: '1.0.0' });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(s), client.connect(c)]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.filter((n) => n.startsWith('fortnox_payroll_'))).toEqual([]);
  });
});
