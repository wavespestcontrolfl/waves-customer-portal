/** get_customer_history: one customer's calls, texts, emails, visits and bills together, and contact details that disagree. */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/customer-history', () => ({ ...jest.requireActual('../services/customer-history'), listCustomerTimeline: jest.fn() }));
const mockStory = jest.fn(async () => ({ homes: [], gaps: [] }));
jest.mock('../services/customer-story', () => ({ loadCustomerStory: (...args) => mockStory(...args) }));
jest.mock('../services/intelligence-bar/comms-tools', () => ({ resolveCustomer: jest.fn() }));
const mockRows = {};
const mockUnlinked = jest.fn();
jest.mock('../services/call-crm-address-link', () => ({ phoneOwners: jest.fn(async () => []) }));
jest.mock('../models/db', () => {
  const db = jest.fn(table => {
    const chain = new Proxy({}, { get: (_, key) => (key === 'then'
      ? (resolve, reject) => Promise.resolve(mockRows[table] || []).then(resolve, reject)
      : (...args) => { if (key === 'orWhere') mockUnlinked(); if (typeof args[0] === 'function' && ['modify', 'where'].includes(key)) args[0](chain); return chain; }) });
    return chain;
  });
  db.raw = sql => sql;
  return db;
});

const { etDateString } = require('../utils/datetime-et');
const { listCustomerTimeline, HistoryValidationError } = require('../services/customer-history');
const { phoneOwners } = require('../services/call-crm-address-link');
const { resolveCustomer } = require('../services/intelligence-bar/comms-tools');
const { executeCustomerHistoryTool } = require('../services/intelligence-bar/customer-history-tools');

const A = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const customer = { id: A, first_name: 'Jon', last_name: 'Sampel', email: 'old@example.invalid', phone: '+19415550142' };
const read = input => executeCustomerHistoryTool('get_customer_history', { customer_id: A, ...input });
const call = (id, day, transcription, more = {}) => ({ id, created_at: `${day}T16:00:00Z`, transcription, ...more });

beforeEach(() => {
  for (const key of Object.keys(mockRows)) delete mockRows[key];
  resolveCustomer.mockResolvedValue(customer);
  listCustomerTimeline.mockReset().mockResolvedValue({ timeline: [], hasMore: false, nextCursor: null });
});

test('an earlier call gives one email and a later call another: both come back, with their calls, as a conflict', async () => {
  mockRows.call_log = [ // newest first, as the query returns them
    call('late', '2026-11-20', 'No, it is jon.sampel@example.invalid, not the other one.'),
    call('early', '2026-11-02', 'Send it to sampel@example.invalid please.'),
  ];
  const { contact_details: found } = await read({ contact_details: true });
  expect(found.emails.map(entry => [entry.value, entry.given[0].call_id, entry.given[0].date])).toEqual([
    ['sampel@example.invalid', 'early', '2026-11-02'], ['jon.sampel@example.invalid', 'late', '2026-11-20'],
  ]);
  expect(found.emails[1].given[0]).toMatchObject({ words: expect.stringContaining('not the other one'), link: '/admin/communications#tab=calls&call=late' });
  expect(found.emails_conflict).toBe(true);
  expect(found.email_on_file).toBe('old@example.invalid');
});

test('one address everywhere is no conflict; one that differs from the record is', async () => {
  mockRows.call_log = [call('one', '2026-11-02', 'It is OLD@example.invalid.')];
  expect((await read({ contact_details: true })).contact_details).toMatchObject({ emails_conflict: false, emails: [{ value: 'old@example.invalid', on_file: true }] });
  mockRows.call_log = [call('one', '2026-11-02', 'It is new@example.invalid.')];
  expect((await read({ contact_details: true })).contact_details.emails_conflict).toBe(true);
});

test('spoken addresses, the call notes and emails they wrote are read; our own addresses and numbers are not', async () => {
  mockRows.call_log = [
    call('spoken', '2026-11-05', 'It is jon dot sampel at example dot com. Write to contact@wavespestcontrol.com or call 941-555-0177.'),
    call('notes', '2026-11-04', null, { ai_extraction: JSON.stringify({ email: 'notes@example.invalid' }) }),
  ];
  mockRows.emails = [{ id: 'e1', from_address: 'Wrote@example.invalid', received_at: '2026-11-06T15:00:00Z', body: 'Hi' }];
  const { contact_details: found } = await read({ contact_details: true });
  expect(found.emails.map(entry => entry.value)).toEqual(['notes@example.invalid', 'jon.sampel@example.com', 'wrote@example.invalid']);
  expect(found.phones).toEqual([expect.objectContaining({ value: '9415550177', on_file: false, times_given: 1 })]);
  expect(found).toMatchObject({ phones_conflict: true, calls_read: 2, calls_without_transcript: 1, older_calls_not_read: false });
});

test('what an email asks us to use counts too, with its own link; a call never tied to them is marked', async () => {
  mockRows.call_log = [call('loose', '2026-11-05', 'Use loose@example.invalid.', { customer_id: null }), call('tied', '2026-11-04', 'Use tied@example.invalid.', { customer_id: A })];
  mockRows.emails = [{ id: 'e1', from_address: 'old@example.invalid', received_at: '2026-12-04T00:00:00Z', body: 'Please use new@example.invalid or 941-555-0188 from now on.' }];
  const { contact_details: found } = await read({ contact_details: true });
  const given = value => found.emails.find(entry => entry.value === value).given[0];
  expect(given('new@example.invalid')).toMatchObject({ source: 'email', date: '2026-12-03', link: '/admin/communications?id=e1#tab=email', words: expect.stringContaining('from now on') });
  expect(found.phones.map(entry => entry.value)).toEqual(['9415550188']);
  expect(found).toMatchObject({ emails_conflict: true, phones_conflict: true, older_emails_not_read: false });
  expect(given('loose@example.invalid').call_not_linked_to_them).toBe(true);
  expect(given('tied@example.invalid').call_not_linked_to_them).toBeUndefined();
});

test('a texting number the call notes took down from words counts, only from checked notes', async () => {
  const notes = status => ({ v2_extraction_status: status, ai_extraction_enriched: { caller: { phone_source: 'caller_id', phone_e164: '+19415550177', text_phone_e164: '+19415550199' } } });
  mockRows.call_log = [call('words', '2026-11-05', 'Text me at nine four one, five five five...', notes('valid'))];
  const { contact_details: found } = await read({ contact_details: true });
  expect(found.phones.map(entry => [entry.value, entry.on_file])).toEqual([['9415550199', false]]); // caller ID is not a number they gave
  expect(found.phones_conflict).toBe(true);
  mockRows.call_log = [call('words', '2026-11-05', 'Text me.', notes('invalid'))];
  expect((await read({ contact_details: true })).contact_details.phones).toEqual([]);
});

test('an unfinished visit is never called done, and a call without a summary shows no transcript', async () => {
  listCustomerTimeline.mockResolvedValue({ hasMore: false, nextCursor: null, timeline: [
    { type: 'service', title: 'Service: Pest', description: 'Performed by Sam', date: '2026-12-02', metadata: { serviceStatus: 'incomplete' } },
    { type: 'service', title: 'Service: Pest', description: 'Performed by Sam', date: '2026-11-02', metadata: { serviceStatus: null } },
    { type: 'call', title: 'Phone call', description: 'Hello, is this Waves?', date: new Date('2026-11-01T15:00:00Z'), metadata: { callId: 'c1', noSummary: true } },
  ] });
  expect((await read()).rows.map(row => row.detail)).toEqual(['Not a finished visit (incomplete)', 'Performed by Sam', undefined]);
});

test('a call that was never tied to anybody is read only when the number is theirs alone', async () => {
  phoneOwners.mockResolvedValueOnce([{ id: A }]);
  await read({ contact_details: true });
  expect(mockUnlinked).toHaveBeenCalledTimes(1);
  phoneOwners.mockResolvedValueOnce([{ id: A }, { id: 'somebody-else' }]);
  await read({ contact_details: true });
  expect(mockUnlinked).toHaveBeenCalledTimes(1);
});

test('rows are short, dated in Eastern time and open their own record; transcripts are never returned', async () => {
  listCustomerTimeline.mockResolvedValue({ hasMore: true, nextCursor: 'next', timeline: [
    { type: 'scheduled_service', title: 'Scheduled: Pest', description: 'Current status: confirmed', date: '2026-12-28', metadata: { scheduledServiceId: 'v1' } },
    { type: 'call', title: 'Phone call', description: 'x'.repeat(900), date: new Date('2026-12-04T02:00:00Z'), metadata: { callId: 'c1' } },
    { type: 'email', title: 'Email from jon@example.invalid: Gate', description: '', date: new Date('2026-12-01T15:00:00Z'), metadata: { emailId: 'e1' } },
    { type: 'invoice', title: 'Invoice 1 paid', description: '', date: new Date('2026-11-01T15:00:00Z'), metadata: { invoiceId: 'i1' } },
  ] });
  const result = await read({ limit: 4 });
  expect(result.rows.map(row => [row.date, row.link])).toEqual([
    ['2026-12-28', '/admin/dispatch?tab=schedule&date=2026-12-28&appointment=v1'],
    ['2026-12-03', '/admin/communications#tab=calls&call=c1'],
    ['2026-12-01', '/admin/communications?id=e1#tab=email'],
    ['2026-11-01', '/admin/invoices?invoice=i1'],
  ]);
  expect(result.rows[1].detail.length).toBeLessThanOrEqual(240);
  expect(result).toMatchObject({ has_more: true, next_cursor: 'next' });
  expect(result.contact_details).toBeUndefined();
});

test('include reads only those sources, never visits still to come; a bad cursor and a failed read say so', async () => {
  await read({ include: ['calls', 'bills'] });
  expect(listCustomerTimeline.mock.calls[0][3]).toEqual({ only: ['voice', 'legacy_call', 'invoice_sent', 'invoice_paid', 'payment'], visitsThrough: etDateString() });
  listCustomerTimeline.mockRejectedValueOnce(new HistoryValidationError('Invalid cursor'));
  expect(await read({ cursor: '*' })).toEqual({ error: 'Invalid cursor' });
  listCustomerTimeline.mockRejectedValueOnce(new Error('down'));
  expect(await read()).toEqual({ error: "Could not read this customer's history" });
});

test('two customers by that name, or none, is an answer of its own', async () => {
  resolveCustomer.mockResolvedValueOnce({ error: 'Two customers match', ambiguous: true });
  expect(await read()).toEqual({ error: 'Two customers match', ambiguous: true });
  resolveCustomer.mockResolvedValueOnce({ ...customer, deleted_at: '2026-01-01' });
  expect(await read()).toEqual({ error: 'Customer not found' });
});

test('the first page says where the customer is now; a later page does not say it again', async () => {
  mockStory.mockClear();
  expect((await read({})).standing).toEqual({ homes: [], gaps: [] });
  expect(await read({ cursor: 'next' })).not.toHaveProperty('standing');
  expect(mockStory).toHaveBeenCalledTimes(1);
  expect(mockStory.mock.calls[0][1]).toBe(A);
});
