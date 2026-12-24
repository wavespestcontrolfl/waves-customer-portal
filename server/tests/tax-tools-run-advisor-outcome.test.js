/** The bar's tax report button: a report with missing records or unsaved alerts is never reported as done. */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockReport = jest.fn();
jest.mock('../services/tax-advisor', () => ({ generateWeeklyReport: (...args) => mockReport(...args) }));

const { executeTaxTool } = require('../services/intelligence-bar/tax-tools');
const { executionOutcome } = require('../services/intelligence-bar/outcomes');

const run = async (over) => {
  mockReport.mockResolvedValueOnce({ status: 'ok', executive_summary: 'Fixture summary.', compliance_alerts: [], gaps: [], alerts_stored: true, ...over });
  const result = await executeTaxTool('run_tax_advisor', {});
  return { outcome: executionOutcome(result), warning: result.warning };
};

test('a whole report is done, and asks for no paid search', async () => {
  expect(await run({})).toEqual({ outcome: 'completed', warning: undefined });
  expect(mockReport).toHaveBeenCalledWith({ useAi: false });
});
test('a report with records it could not read is partly done and names them', async () => {
  const { outcome, warning } = await run({ status: 'partial', gaps: ['equipment', 'Stripe ledger coverage'] });
  expect(outcome).toBe('partially_completed');
  expect(warning).toMatch(/Not read or not final: equipment, Stripe ledger coverage\./);
  expect(warning).not.toMatch(/alerts were not saved/);
});
test('a report whose alerts did not save is partly done and says so', async () => {
  const { outcome, warning } = await run({ status: 'partial', alerts_stored: false });
  expect(outcome).toBe('partially_completed');
  expect(warning).toMatch(/filing alerts were not saved/);
});
test('a report that was not saved is a failure', async () => {
  expect((await run({ status: 'failed', alerts_stored: false })).outcome).toBe('failed');
});
