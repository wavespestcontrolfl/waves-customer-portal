// The daily credential-expiry alert counts Eastern calendar days, like the Credentials tab: instant math
// against a UTC-midnight date was a day short all day, and printed the date as "Fri Jan 15".
const mockState = { credentials: [], cutoff: null };
const mockTrigger = jest.fn(async () => ({}));
const mockNotifyAdmin = jest.fn(async () => ({}));

jest.mock('../models/db', () => jest.fn((table) => {
  const query = {
    where(column, op, value) { if (column === 'expiration_date') mockState.cutoff = value; return query; },
    whereNull: () => query,
    whereNotNull: () => query,
    whereRaw: () => query,
    orderBy: () => Promise.resolve(table === 'business_credentials' ? mockState.credentials : []),
    first: async () => undefined,
  };
  return query;
}));
jest.mock('../services/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: (...args) => mockTrigger(...args) }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: (...args) => mockNotifyAdmin(...args) }));

const { runCredentialExpiryCheck } = require('../services/credential-expiry-checker');

afterEach(() => { jest.useRealTimers(); mockTrigger.mockClear(); mockNotifyAdmin.mockClear(); });

test('the alert counts Eastern days to the expiry day and names the date, even after 8 PM Eastern', async () => {
  // 01:30 UTC on Dec 22 is 8:30 PM Eastern on Dec 21.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(new Date('2026-12-22T01:30:00Z'));
  mockState.credentials = [
    { id: 'january', display_name: 'Sample pest license', credential_number: 'TEST-100', issuing_authority: 'Example Department', expiration_date: new Date('2027-01-15T00:00:00Z') },
    { id: 'today', display_name: 'Sample insurance', credential_number: 'TEST-200', issuing_authority: 'Example Insurance Co', expiration_date: '2026-12-21' },
  ];
  const result = await runCredentialExpiryCheck();
  expect(result).toEqual({ scanned: 2, fired: 2 });
  // The 60-day window starts from the Eastern day (Dec 21), not the UTC one.
  expect(mockState.cutoff).toBe('2027-02-19');
  expect(mockTrigger).toHaveBeenCalledWith('credential_expiring_soon', expect.objectContaining({ credentialId: 'january', daysUntil: '25', expirationDate: '2027-01-15' }));
  // The last valid day is "0", as text, so the alert title does not fall back to "?".
  expect(mockTrigger).toHaveBeenCalledWith('credential_expiring_soon', expect.objectContaining({ credentialId: 'today', daysUntil: '0', expirationDate: '2026-12-21' }));
});
