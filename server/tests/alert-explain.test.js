/** "What is this alert?" (ask bar step 1, item 4): who it is about, whether it is still true, one next step, and never a guess. */
const ID = '0b1f6c1e-3c64-4f8e-9d7a-5a2f3e9b1c10';
let mockRow = null;
let mockRecord = null;
const mockWheres = [];
jest.mock('../models/db', () => jest.fn((table) => {
  const q = {
    where: () => q,
    whereRaw: (sql) => { mockWheres.push(sql); return q; },
    first: async () => (table === 'notifications' ? mockRow : mockRecord),
  };
  return q;
}));
jest.mock('../services/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../services/dashboard-alerts', () => ({ computeDashboardAlerts: jest.fn() }));
jest.mock('../services/needs-me', () => ({ ...jest.requireActual('../services/needs-me'), openAlertRows: jest.fn() }));
jest.mock('../services/admin-alert-relevance', () => ({
  ...jest.requireActual('../services/admin-alert-relevance'),
  classify: jest.fn(() => null), loadSubjects: jest.fn(async () => ({})), subjectFor: jest.fn(() => ({})), judge: jest.fn(() => ({ reason: null })),
}));
jest.mock('../services/admin-alert-customer', () => ({
  ...jest.requireActual('../services/admin-alert-customer'),
  customersForAlerts: jest.fn(async (_db, rows) => new Map(rows.filter((r) => r.who).map((r) => [String(r.id), { id: 'c1', name: r.who }]))),
}));
jest.mock('../services/customer-story', () => ({ loadCustomerStory: jest.fn(async (_db, id) => ({ homes: [], decisions: [{ words: 'hold these for now' }], for: id })) }));
jest.mock('../services/admin-alert-buttons', () => ({ withAlertButtons: jest.fn(async (rows) => rows.map((r) => ({ ...r, actions: [{ id: 'handled', label: 'Handled' }] }))) }));

const { computeDashboardAlerts } = require('../services/dashboard-alerts');
const { openAlertRows } = require('../services/needs-me');
const relevance = require('../services/admin-alert-relevance');
const { explainAlert } = require('../services/alert-explain');

const row = (over = {}) => ({ id: ID, category: 'system', title: 'Card declined', body: 'The card on file was declined.', detail: null, link: '/admin/invoices', metadata: {}, created_at: '2026-12-20T12:00:00Z', done_at: null, ...over });

beforeEach(() => {
  mockRow = row({ who: 'Sam Rivera' });
  mockRecord = null;
  mockWheres.length = 0;
  relevance.classify.mockReturnValue(null);
  relevance.judge.mockReturnValue({ reason: null });
  relevance.subjectFor.mockReturnValue({});
});

test('says what it is, who it is about and what can be tapped', async () => {
  expect(await explainAlert({ alertId: ID })).toMatchObject({
    alert: { headline: 'Card declined', says: 'The card on file was declined.', area: 'Billing' },
    about: { customer: { name: 'Sam Rivera' } },
    next_step: { open: '/admin/invoices', buttons: ['Handled'] },
  });
});

test('it carries where that customer stands now, owner decisions included; an alert about nobody does not', async () => {
  expect((await explainAlert({ alertId: ID })).customer_stands).toMatchObject({ for: 'c1', decisions: [{ words: 'hold these for now' }] });
  mockRow = row({ who: null });
  expect(await explainAlert({ alertId: ID })).not.toHaveProperty('customer_stands');
});

test('an alert nothing can check is cannot_tell, never yes', async () => {
  expect((await explainAlert({ alertId: ID })).still_true.verdict).toBe('cannot_tell');
});

test('the live rule decides: settled is no with its reason, not settled is never yes', async () => {
  relevance.classify.mockReturnValue({});
  expect((await explainAlert({ alertId: ID })).still_true.verdict).toBe('not_settled');
  relevance.judge.mockReturnValue({ reason: 'Visit was moved' });
  expect((await explainAlert({ alertId: ID })).still_true).toEqual({ verdict: 'no', because: 'Visit was moved' });
});

test('live records that could not be read are cannot_tell', async () => {
  relevance.classify.mockReturnValue({});
  relevance.subjectFor.mockReturnValue({ contactUnknown: true });
  expect((await explainAlert({ alertId: ID })).still_true.verdict).toBe('cannot_tell');
  relevance.loadSubjects.mockRejectedValueOnce(new Error('down'));
  expect((await explainAlert({ alertId: ID })).still_true.verdict).toBe('cannot_tell');
});

test('a closed alert says why it closed', async () => {
  mockRow = row({ done_at: '2026-12-21T12:00:00Z', resolution: 'Visit is closed' });
  expect((await explainAlert({ alertId: ID })).still_true).toMatchObject({ verdict: 'no', because: 'Visit is closed' });
});

test('an alert that left the list for its age is checked again, not called over', async () => {
  for (const done_by of ['retention', 'quiet-72h']) {
    mockRow = row({ done_at: '2026-12-21T12:00:00Z', done_by, resolution: 'No new activity for 3 days' });
    expect((await explainAlert({ alertId: ID })).still_true).toMatchObject({ verdict: 'cannot_tell', closed_for_age: expect.any(String) });
  }
  relevance.classify.mockReturnValue({});
  expect((await explainAlert({ alertId: ID })).still_true.verdict).toBe('not_settled');
});

test("a question about one customer reads only that customer's alerts", async () => {
  openAlertRows.mockResolvedValue([row({ who: 'Sam Rivera' }), row({ id: 'n1' })]);
  expect((await explainAlert({ customerId: 'c1', words: 'zebra' })).about.customer.name).toBe('Sam Rivera');
  expect(await explainAlert({ customerId: 'c2' })).toEqual({ error: 'No open alert is about this customer.' });
  expect(await explainAlert({ customerId: 'c2', alertId: ID })).toEqual({ error: 'That alert is not about this customer.' });
  expect(await explainAlert({ customerId: 'c1', alertId: 'live:overdue' })).toEqual({ error: 'That alert is not about this customer.' });
});

test('the record it names comes with its state now', async () => {
  mockRow = row({ metadata: { invoiceId: ID } });
  mockRecord = { status: 'paid', invoice_number: 'INV-1', due_date: new Date('2026-12-30T00:00:00Z'), paid_at: null };
  expect((await explainAlert({ alertId: ID })).about.record).toEqual({ type: 'invoice', now: { status: 'paid', invoice_number: 'INV-1', due_date: '2026-12-30' } });
});

test('a dashboard count is judged by the live count', async () => {
  computeDashboardAlerts.mockResolvedValue({ alerts: [{ id: 'overdue', label: '3 bills are late', count: 3, href: '/admin/invoices' }], failures: [{ id: 'broken' }] });
  expect(await explainAlert({ alertId: 'live:overdue' })).toMatchObject({ alert: { count: 3 }, still_true: { verdict: 'yes' } });
  expect((await explainAlert({ alertId: 'live:gone' })).still_true.verdict).toBe('no');
  expect((await explainAlert({ alertId: 'live:broken' })).still_true.verdict).toBe('cannot_tell');
});

test('a count kept from before a failed read is never called live', async () => {
  const kept = { id: 'closeout_gaps_today', label: '2 visits are not closed', count: 2, href: '/admin/schedule' };
  const verdict = async () => (await explainAlert({ alertId: 'live:closeout_gaps_today' })).still_true.verdict;
  computeDashboardAlerts.mockResolvedValue({ alerts: [{ ...kept, heldThroughOutage: true }], failures: [] });
  expect(await verdict()).toBe('cannot_tell');
  computeDashboardAlerts.mockResolvedValue({ alerts: [kept], failures: [{ id: 'closeouts', alertIds: ['closeout_gaps_today'] }] });
  expect(await verdict()).toBe('cannot_tell');
  computeDashboardAlerts.mockResolvedValue({ alerts: [kept], failures: [] });
  expect(await verdict()).toBe('yes');
});

test('words find the alert by its title or its customer, and no match says so', async () => {
  openAlertRows.mockResolvedValue([row({ id: 'n1', title: 'Truck kit is low' }), row({ who: 'Sam Rivera' })]);
  expect((await explainAlert({ words: 'the Rivera one' })).alert.headline).toBe('Card declined');
  expect((await explainAlert({ words: 'zebra' })).error).toMatch(/No open alert matches/);
});

test('an owner-only alert is read only for the owner', async () => {
  await explainAlert({ alertId: ID });
  expect(mockWheres.join()).toMatch(/ownerOnly/);
  mockWheres.length = 0;
  await explainAlert({ alertId: ID, fullAccess: true });
  expect(mockWheres).toEqual([]);
});
