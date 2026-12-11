import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validatePayrollConfig } from '../../src/payroll/config.js';
import { parseTaxTable } from '../../src/payroll/tax-table.js';
import {
  commitAgiPayment,
  commitPayrollRun,
  importTaxTable,
  planAgi,
  planAgiPayment,
  planPayrollRun,
  type PayrollFortnoxOperations,
} from '../../src/payroll/service.js';
import { rawConfig, syntheticTaxTable } from './fixture.js';

const config = validatePayrollConfig(rawConfig());
const table = parseTaxTable(syntheticTaxTable());
const december = { period: '2026-12', gross: 25000, paidOn: '2026-12-23' };

function fakeOps(
  existing: Record<string, unknown>[] = [],
  periodVouchers: Record<string, unknown>[] = [],
) {
  const ops = {
    listVouchers: vi.fn(async () => ({ Vouchers: existing })),
    getVouchers: vi.fn(async () => ({ vouchers: periodVouchers, errors: [] })),
    createVoucher: vi.fn(async (v: Record<string, unknown>) => ({ ...v, VoucherNumber: 1 })),
  };
  return ops satisfies PayrollFortnoxOperations;
}

describe('payroll service', () => {
  it('books the salary voucher after checking the series for the period', async () => {
    const ops = fakeOps([
      { Description: 'Enkel Lön december', VoucherSeries: 'L', VoucherNumber: 8 },
    ]);
    const plan = planPayrollRun(config, table, december);
    await commitPayrollRun(ops, plan);
    expect(ops.listVouchers).toHaveBeenCalledWith({
      series: 'L',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      all: true,
    });
    expect(ops.createVoucher).toHaveBeenCalledTimes(1);
    expect(ops.createVoucher.mock.calls[0][0]).toMatchObject({ TransactionDate: '2026-12-23' });
  });

  it('never books the same period twice', async () => {
    const ops = fakeOps([
      {
        Description: 'Lön 2026-12 (noxctl payroll 2026-12 lön)',
        VoucherSeries: 'L',
        VoucherNumber: 9,
      },
    ]);
    await expect(commitPayrollRun(ops, planPayrollRun(config, table, december))).rejects.toThrow(
      /already booked: L9/,
    );
    expect(ops.createVoucher).not.toHaveBeenCalled();
  });

  it('books deposit and draw once, and refuses a second time', async () => {
    const plan = planAgiPayment(config, table, december, { paidOn: '2027-01-10', amount: 12339 });
    const ops = fakeOps();
    await commitAgiPayment(ops, plan);
    expect(ops.listVouchers).toHaveBeenCalledWith(
      expect.objectContaining({ fromDate: '2026-12-01', toDate: '2027-01-18' }),
    );
    expect(ops.createVoucher).toHaveBeenCalledTimes(2);

    const again = fakeOps([
      { Description: plan.draw.Description, VoucherSeries: 'L', VoucherNumber: 3 },
    ]);
    await expect(commitAgiPayment(again, plan)).rejects.toThrow(/already booked/);
    expect(again.createVoucher).not.toHaveBeenCalled();
  });

  it('detects AGI boxes from the period (read-only) and keeps explicit flags', async () => {
    const ops = fakeOps(
      [],
      [{ VoucherSeries: 'A', VoucherNumber: 2, VoucherRows: [{ Account: 7321, Debit: 290 }] }],
    );
    const plan = await planAgi(config, table, december, {
      detect: true,
      ops,
      flags: { mileageAllowance: true },
    });
    expect(plan.flags).toEqual({ mileageAllowance: true, perDiem: true });
    expect(plan.evidence).toEqual(['A2: 7321 290 kr (traktamente)']);
    expect(ops.createVoucher).not.toHaveBeenCalled();
    expect(ops.getVouchers).toHaveBeenCalledWith({
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      limit: 200,
    });
  });

  it('refuses detection when the period could not be read completely', async () => {
    const ops = fakeOps();
    ops.getVouchers.mockResolvedValueOnce({ vouchers: [], errors: [], truncated: true } as never);
    await expect(planAgi(config, table, december, { detect: true, ops })).rejects.toThrow(
      /could not read every voucher/,
    );
  });

  it('imports a valid tax table file and refuses a broken one', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noxctl-payroll-'));
    try {
      const src = path.join(dir, 'in.txt');
      await fs.writeFile(src, syntheticTaxTable(), 'latin1');
      const result = await importTaxTable(src, 2026, path.join(dir, 'cache', 'table.txt'));
      expect(result.tables).toEqual([32]);
      expect(await fs.readFile(result.file, 'latin1')).toBe(syntheticTaxTable());

      const bad = path.join(dir, 'bad.txt');
      await fs.writeFile(
        bad,
        syntheticTaxTable()
          .split('\r\n')
          .filter((_, i) => i !== 5)
          .join('\r\n'),
      );
      await expect(importTaxTable(bad, 2026, path.join(dir, 'x.txt'))).rejects.toThrow(/gap/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
