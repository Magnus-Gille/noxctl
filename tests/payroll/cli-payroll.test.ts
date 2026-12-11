import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rawConfig, syntheticTaxTable } from './fixture.js';

const CLI_PATH = path.resolve('dist/cli.js');
let home: string;

function run(args: string[]) {
  return spawnSync('node', [CLI_PATH, ...args], {
    encoding: 'utf-8',
    timeout: 30_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, NOXCTL_PROFILE: '' },
  });
}

describe('noxctl payroll (no Fortnox calls)', () => {
  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'noxctl-payroll-cli-'));
    fs.mkdirSync(path.join(home, '.fortnox-mcp'), { recursive: true });
    fs.writeFileSync(path.join(home, '.fortnox-mcp', 'payroll.json'), JSON.stringify(rawConfig()));
    fs.writeFileSync(path.join(home, 'table.txt'), syntheticTaxTable(), 'latin1');
  });
  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

  it('imports the tax table, then dry-runs a month without booking', () => {
    const imported = run([
      'payroll',
      'tax-table-import',
      path.join(home, 'table.txt'),
      '--year',
      '2026',
    ]);
    expect(imported.status, imported.stderr).toBe(0);
    expect(JSON.parse(imported.stdout)).toMatchObject({ Tables: [32], Rows: 502 });

    const dry = run([
      'payroll',
      'run',
      '--period',
      '2026-12',
      '--gross',
      '25000',
      '--paid-on',
      '2026-12-23',
      '--output',
      'json',
    ]);
    expect(dry.status, dry.stderr).toBe(0);
    const out = JSON.parse(dry.stdout);
    expect(out.dryRun).toBe(true);
    expect(out.calculation).toMatchObject({ tax: 4484, net: 20516, employerContributions: 7855 });
    expect(out.voucher.VoucherSeries).toBe('L');
  });

  it('writes the AGI file', () => {
    const file = path.join(home, 'agi.xml');
    const res = run([
      'payroll',
      'agi',
      '--period',
      '2026-12',
      '--gross',
      '25000',
      '--paid-on',
      '2026-12-23',
      '--out',
      file,
      '--per-diem',
    ]);
    expect(res.status, res.stderr).toBe(0);
    const xml = fs.readFileSync(file, 'utf-8');
    expect(xml).toContain('<agd:SummaSkatteavdr faltkod="497">4484</agd:SummaSkatteavdr>');
    expect(xml).toContain('<agd:Traktamente faltkod="051">1</agd:Traktamente>');
  });

  it('dry-runs the AGI payment through the tax account', () => {
    const res = run([
      'payroll',
      'book-agi-payment',
      '--period',
      '2026-12',
      '--gross',
      '25000',
      '--salary-paid-on',
      '2026-12-23',
      '--paid-on',
      '2027-01-10',
      '--amount',
      '12339',
      '--output',
      'json',
    ]);
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.dryRun).toBe(true);
    expect(out.draw.TransactionDate).toBe('2027-01-18');
    expect(out.difference).toBe(0);
  });

  it('stops hard on an unsupported month', () => {
    const res = run([
      'payroll',
      'run',
      '--period',
      '2026-12',
      '--gross',
      '25000',
      '--paid-on',
      '2026-12-23',
      '--sick-pay',
      '1200',
    ]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('not supported');
    expect(res.stderr).toContain('sjuklön');
  });
});
