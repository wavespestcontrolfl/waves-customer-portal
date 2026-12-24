// The stop brief's context never shows words it could not screen, and one failed source does not hide the others.
jest.mock('../models/db', () => jest.fn(() => { throw new Error('global db must not be used'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockCodes = jest.fn();
jest.mock('../services/tech-visit-texts', () => ({ ...jest.requireActual('../services/tech-visit-texts'), readStoredCodes: (...a) => mockCodes(...a), lastServiceDay: async () => null }));
const mockOpen = jest.fn();
jest.mock('../services/visit-loops-facts', () => ({ ...jest.requireActual('../services/visit-loops-facts'), loadCommitments: (...a) => mockOpen(...a) }));
jest.mock('../services/reservice-property-scope', () => ({ accountProvesSinglePremises: async () => false }));

const { visitContextFacts } = require('../services/visit-context');
const logger = require('../services/logger');

const SVC = { id: 'v1', customer_id: 'c1' };
const down = () => { throw Object.assign(new Error('customer words'), { code: 'XX001' }); };

it('shows nothing when the stored codes cannot be read', async () => {
  mockCodes.mockResolvedValue(false);
  expect(await visitContextFacts(SVC, down)).toBeNull();
  expect(mockOpen).not.toHaveBeenCalled();
});

it('keeps what the customer waits for, and never lists our promises, when the calls and the lead cannot be read, says the home is unproven, and logs no words', async () => {
  mockCodes.mockResolvedValue(null);
  mockOpen.mockResolvedValue({ weOwe: [{ description: 'Check the lanai', since: '2026-12-20', source: 'call' }], customerWaiting: [{ description: 'Wants the lawn report', since: '2026-12-21', source: 'email' }] });
  expect(await visitContextFacts(SVC, down)).toEqual({
    why: null, waiting: [{ text: 'Wants the lawn report', since: '2026-12-21', source: 'email' }], emails: [], account_wide: true,
  });
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('customer words');
});
