/** The customer card shown while an ask bar answer is written: who it picks, what it shows, and to whom. */
const mockRows = {};
const mockCalls = [];
jest.mock('../models/db', () => {
  const db = (table) => {
    const name = String(table).split(' ')[0];
    const call = { table: name, filters: [] };
    mockCalls.push(call);
    const q = {};
    for (const method of ['join', 'where', 'whereNull', 'whereNotIn', 'whereIn', 'whereRaw', 'orderBy', 'limit']) q[method] = (...args) => { call.filters.push([method, ...args]); return q; };
    // The full-name lookup finds a row only when its name is one of the phrases asked for.
    const phrases = () => call.filters.find(([method, column]) => method === 'whereIn' && String(column).includes('concat_ws'))?.[2];
    const rows = () => Promise.resolve((mockRows[name] || []).filter(row => !phrases() || phrases().includes(`${row.first_name} ${row.last_name}`.toLowerCase())));
    q.distinct = rows; q.select = rows; q.first = () => rows().then(list => list[0]);
    return q;
  };
  db.raw = sql => sql;
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/payer-linkage', () => ({ loadLivePayerLinkage: jest.fn() }));
jest.mock('../services/visit-hold', () => ({ excludeHeld: jest.fn(q => q) }));
jest.mock('../services/technician-visit-scope', () => ({
  ...jest.requireActual('../services/technician-visit-scope'), technicianServicesCustomer: jest.fn(async () => true),
}));

const TaskContext = require('../services/intelligence-bar/task-context');
const { loadLivePayerLinkage } = require('../services/payer-linkage');
const { technicianServicesCustomer } = require('../services/technician-visit-scope');
const { customerCard } = require('../services/intelligence-bar/customer-card');
const { etDateString } = require('../utils/datetime-et');

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const jon = { id: A, first_name: 'Jon', last_name: 'Sampel', phone: '+19415550100', address_line1: '1 Test Way', city: 'Venice' };
const ann = { id: B, first_name: 'Ann', last_name: 'Tester', address_line1: '2 Test Way', city: 'Venice' };
const office = { techRole: 'admin', technicianId: 'owner' };
const tech = { techRole: 'technician', technicianId: 'tech-1' };
const named = (matches, extra) => jest.spyOn(TaskContext, 'namedCustomers').mockResolvedValue({ matches, complete: true, multiple: false, ...extra });
const billCalls = () => mockCalls.filter(call => call.table === 'invoices');

beforeEach(() => {
  mockCalls.length = 0;
  for (const key of Object.keys(mockRows)) delete mockRows[key];
  mockRows.customers = [jon];
  technicianServicesCustomer.mockReset().mockResolvedValue(true);
  loadLivePayerLinkage.mockReset().mockResolvedValue({ failed: false, payerInvoiceIds: new Set() });
  named([]);
});
afterEach(() => jest.restoreAllMocks());

test('a named customer: today, the last visit and the last bill', async () => {
  named([jon]);
  mockRows.scheduled_services = [{ id: 'v', service_type: 'Roach treatment', window_start: '14:00:00', status: 'on_site' }];
  mockRows.service_records = [{ service_type: 'Quarterly pest', service_date: '2026-07-09' }];
  mockRows.invoices = [{ id: 'i', status: 'paid', total: '180.00', credit_applied: 0, amount_paid: 0, paid_at: '2026-07-29T01:00:00Z', created_at: '2026-07-01T16:00:00Z', sent_at: '2026-07-12T16:00:00Z', sms_sent_at: '2026-07-09T16:00:00Z' }];
  expect(await customerCard({ req: office, prompt: 'What did we do at Jon Sampel?' })).toEqual({ card: {
    customer_id: A, name: 'Jon Sampel', phone: '+19415550100',
    today: [{ service: 'Roach treatment', time: '14:00', status: 'on_site' }],
    last_visit: { service: 'Quarterly pest', date: '2026-07-09' },
    // 1 AM UTC on the 29th is still the 28th here.
    last_bill: { status: 'paid', total: 180, paid_on: '2026-07-28', sent_on: '2026-07-09' },
  } });
  const last = mockCalls.find(call => call.table === 'service_records');
  expect(last.filters).toContainEqual(['where', 'service_date', '<', etDateString()]);
  expect(last.filters).toContainEqual(['whereRaw', "COALESCE(status, 'completed') = 'completed'"]);
});

test('an open bill makes no claim about what is owed', async () => {
  mockRows.invoices = [{ id: 'i', status: 'sent', total: 180, credit_applied: 20, amount_paid: 60, sent_at: '2026-07-09T16:00:00Z' }];
  const { card } = await customerCard({ req: office, prompt: 'Jon Sampel' });
  expect(card.last_bill).toEqual({ status: 'sent', total: 180, paid_on: null, sent_on: '2026-07-09' });
});

test('a dictated name spelled another way finds today\'s stop', async () => {
  mockRows.scheduled_services = [jon, ann];
  expect((await customerCard({ req: office, prompt: "What is John Sample's gate code?" })).card.name).toBe('Jon Sampel');
  expect((await customerCard({ req: office, prompt: 'text john' })).card.name).toBe('Jon Sampel');
});

test('two of today\'s stops that sound alike are offered, never guessed', async () => {
  mockRows.scheduled_services = [jon, { ...ann, first_name: 'John', last_name: 'Tester' }];
  const { card, choices } = await customerCard({ req: office, prompt: 'call john' });
  expect(card).toBeUndefined();
  expect(choices.map(person => person.name)).toEqual(['Jon Sampel', 'John Tester']);
});

test.each(["What did we do at Jon Sampel's last time?", 'when was jon sampel last sprayed', 'tell me about Jon Sampel'])('a full name anywhere in the question: %s', async (prompt) => {
  await customerCard({ req: office, prompt });
  const phrases = mockCalls.find(call => call.table === 'customers').filters.find(([method]) => method === 'whereIn')[2];
  expect(phrases).toContain('jon sampel');
});

test('two different people named in full: neither card', async () => {
  mockRows.customers = [jon, ann];
  expect(await customerCard({ req: office, prompt: 'Does Jon Sampel live near Ann Tester?' })).toEqual({});
});

test('a name inside a message to send is not who it is about', async () => {
  await customerCard({ req: office, prompt: 'text Ann Tester: Jon Sampel says hello' });
  const phrases = mockCalls.find(call => call.table === 'customers').filters.find(([method]) => method === 'whereIn')[2];
  expect(phrases).toContain('ann tester');
  expect(phrases).not.toContain('jon sampel');
});

test.each([
  ['Jon Sampel Jr called', false], ['What did we do for Mary Jon Sampel?', false], ['When is Jon Sampel Tester due?', false],
  ['text mary jon sampel', false], ['Mary Jon Sampel needs a call', false], ['reschedule jon sampel', true], ['Jon Sampel needs a call', true],
  ['Text Jon Sampel', true], ['Thanks. Text Mr. Jon Sampel today', true], ["What did we do at Jon Sampel's last time?", true], ['what about jon sampel last week', true],
])('a longer name is somebody else: %s', async (prompt, shown) => {
  expect(Boolean((await customerCard({ req: office, prompt })).card)).toBe(shown);
});

test('"about" names the person in a question, never in a message to somebody else', async () => {
  expect((await customerCard({ req: office, prompt: 'Tell me about Jon Sampel' })).card.customer_id).toBe(A);
  for (const prompt of ['Text Alex about Jon Sampel', 'Tell this customer about Jon Sampel']) expect(await customerCard({ req: office, prompt })).toEqual({});
});

test('nobody named, two people named, or too many matches: no card, and no guess', async () => {
  mockRows.scheduled_services = [jon];
  expect(await customerCard({ req: office, prompt: 'How many stops are left today?' })).toEqual({});
  mockRows.customers = [jon, ann];
  expect(await customerCard({ req: office, prompt: 'text Jon Sampel and Ann Tester' })).toEqual({});
  named([jon, ann], { multiple: true });
  expect(await customerCard({ req: office, prompt: 'text Jon and Ann' })).toEqual({});
  named([jon], { complete: false });
  expect(await customerCard({ req: office, prompt: 'text Jon' })).toEqual({});
});

test('the office question already asks which same-name customer; a technician is asked here, only about their own', async () => {
  mockRows.customers = [jon, { ...ann, first_name: 'Jon', last_name: 'Sampel' }];
  expect(await customerCard({ req: office, prompt: 'text Jon Sampel' })).toEqual({});
  expect((await customerCard({ req: tech, prompt: 'text Jon Sampel' })).choices).toHaveLength(2);
  expect((await customerCard({ req: tech, customerId: A })).card.customer_id).toBe(A);
  technicianServicesCustomer.mockImplementation(async (req, id) => id === A);
  expect((await customerCard({ req: tech, prompt: 'text Jon Sampel' })).card.customer_id).toBe(A);
});

test('a technician gets nothing for a customer who is not on their route, by name or by id', async () => {
  technicianServicesCustomer.mockResolvedValue(false);
  named([jon]);
  expect(await customerCard({ req: tech, prompt: 'Jon Sampel' })).toEqual({});
  expect(await customerCard({ req: tech, customerId: A })).toEqual({});
  expect(billCalls()).toHaveLength(0);
});

test('a technician never sees a bill somebody else pays, and no bill line when that is not known', async () => {
  named([jon]);
  loadLivePayerLinkage.mockResolvedValue({ failed: false, payerInvoiceIds: new Set(['payer-bill']) });
  mockRows.invoices = [{ id: 'payer-bill', status: 'sent', total: 900 }, { id: 'own-bill', status: 'sent', total: 180 }];
  expect((await customerCard({ req: tech, prompt: 'Jon Sampel' })).card.last_bill.total).toBe(180);
  mockRows.invoices = [{ id: 'payer-bill', status: 'sent', total: 900 }];
  expect((await customerCard({ req: tech, prompt: 'Jon Sampel' })).card.last_bill).toBeNull();
  loadLivePayerLinkage.mockResolvedValue({ failed: true, payerInvoiceIds: new Set() });
  mockRows.invoices = [{ id: 'payer-bill', status: 'sent', total: 180, created_at: '2026-07-09T16:00:00Z' }];
  expect((await customerCard({ req: tech, prompt: 'Jon Sampel' })).card).not.toHaveProperty('last_bill');
});

test('a technician sees only their own visits today; the office sees them all', async () => {
  named([jon]);
  const mine = ['where', 'scheduled_services.technician_id', 'tech-1'];
  const visits = () => mockCalls.filter(call => call.table === 'scheduled_services').at(-1).filters;
  expect((await customerCard({ req: tech, prompt: 'Jon Sampel' })).card).not.toHaveProperty('today');
  expect(visits()).toContainEqual(mine);
  expect((await customerCard({ req: office, prompt: 'Jon Sampel' })).card.today).toEqual([]);
  expect(visits()).not.toContainEqual(mine);
});

test('a name inside an email address names nobody', async () => {
  expect(await customerCard({ req: office, prompt: 'text jon.sampel@example.invalid that we are late' })).toEqual({});
});

test('a different surname is a different person, even when the first name sounds like one of today\'s stops', async () => {
  mockRows.scheduled_services = [jon];
  expect(await customerCard({ req: office, prompt: 'Text John Smith' })).toEqual({});
  for (const prompt of ['Text Mary John Sample', 'Text John Sample Jr']) expect(await customerCard({ req: office, prompt })).toEqual({});
  expect((await customerCard({ req: office, prompt: 'Text John Sample' })).card.customer_id).toBe(A);
  expect((await customerCard({ req: office, prompt: 'Text John' })).card.customer_id).toBe(A);
});

test('with the real name lookup, a name that goes on is not the person on file', async () => {
  TaskContext.namedCustomers.mockRestore();
  mockRows.customers = [jon];
  for (const prompt of ['text jon sampel tester', 'tell me about jon sampel tester']) expect(await customerCard({ req: office, prompt })).toEqual({});
  for (const prompt of ['text jon sampel', "what is Jon Sampel's phone number", 'when is jon sampel due next']) {
    expect((await customerCard({ req: office, prompt })).card.customer_id).toBe(A);
  }
});

test('with the real name lookup, one shared surname is not the person named', async () => {
  TaskContext.namedCustomers.mockRestore();
  mockRows.customers = [{ ...jon, first_name: 'Alice' }];
  for (const prompt of ["What is John Sampel's phone number?", "what is john sampel's phone number", 'text john sampel']) {
    expect(await customerCard({ req: office, prompt })).toEqual({});
  }
  expect((await customerCard({ req: office, prompt: "What is Alice's phone number?" })).card.customer_id).toBe(A);
});

test('drafts and voided bills are not the last bill', async () => {
  named([jon]);
  await customerCard({ req: office, prompt: 'Jon Sampel' });
  expect(billCalls()[0].filters).toContainEqual(['whereNotIn', 'status', expect.arrayContaining(['draft', 'void'])]);
});

test('a failed read shows nothing instead of an error', async () => {
  TaskContext.namedCustomers.mockRejectedValue(new Error('down'));
  expect(await customerCard({ req: office, prompt: 'text Jon' })).toEqual({});
  technicianServicesCustomer.mockRejectedValue(new Error('down'));
  expect(await customerCard({ req: tech, prompt: 'Jon Sampel' })).toEqual({});
});
