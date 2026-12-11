/**
 * Thrown for every payroll case noxctl deliberately does not handle (jämkning,
 * SINK, absence, sick pay, benefits, one-off amounts, reduced contribution
 * rates, more than one employee ...). The policy is "rather stop than produce
 * a wrong number", so callers must never catch this to fall back to a guess.
 */
export class PayrollUnsupportedError extends Error {
  constructor(message: string) {
    super(`Payroll: not supported — ${message}`);
    this.name = 'PayrollUnsupportedError';
  }
}

/** Invalid input or configuration (a fixable mistake, not an unsupported case). */
export class PayrollInputError extends Error {
  constructor(message: string) {
    super(`Payroll: ${message}`);
    this.name = 'PayrollInputError';
  }
}
