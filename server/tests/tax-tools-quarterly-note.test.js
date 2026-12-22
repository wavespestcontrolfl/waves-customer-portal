// get_quarterly_estimate (Intelligence Bar, tax): the note it hands the model reads like the Tax page note.
jest.mock('../models/db', () => { const db = jest.fn(); db.raw = jest.fn((sql) => sql); return db; });
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/pnl-report', () => ({ computeQuarterlyEstimate: jest.fn(async () => ({ quarterlyPayment: 0 })) }));

const { executeTaxTool } = require('../services/intelligence-bar/tax-tools');

test('the quarterly estimate note says what is left out and that the payment may be overstated, with no database table and no guarantee', async () => {
  const result = await executeTaxTool('get_quarterly_estimate', { quarter: 'Q1' });
  expect(result.note).toContain('Synced processing fees and equipment depreciation are NOT subtracted, so the figure may overstate the payment.');
  // Deductions also come from pay runs when GATE_PNL_PAY_RUN_WAGES is on, so the note must not say "only".
  expect(result.note).not.toMatch(/Deductions count|errs toward|not low|-table\b/);
});
