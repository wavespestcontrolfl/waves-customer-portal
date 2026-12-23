// The bell list a technician reads (NotificationService.getAdminNotifications with a non-admin role): a row whose
// trigger names techOmit payload keys is the technician's copy (owner 2026-11-04, technician visibility D1 A: what a
// voicemail caller asked about is call content, never on a technician screen). An admin reads every row as stored.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

let mockRows = [];
jest.mock('../models/db', () => {
  const builder = () => {
    const b = {};
    ['where', 'whereNull', 'whereRaw', 'whereIn', 'select', 'orderByRaw', 'limit'].forEach((m) => { b[m] = () => b; });
    b.offset = async () => mockRows.map((r) => ({ ...r }));
    return b;
  };
  const fn = jest.fn(() => builder());
  fn.raw = jest.fn((sql) => sql);
  return fn;
});

const NotificationService = require('../services/notification-service');

const VOICEMAIL = {
  id: 'n-1', category: 'voicemail_callback', title: 'Voicemail — Test Caller',
  body: 'Test Caller - Asked about WDO Inspection - Callback: (941) 555-0100',
  metadata: JSON.stringify({ triggerKey: 'customer_voicemail_callback', payload: { name: 'Test Caller', service: 'WDO Inspection', phone: '+19415550100' } }),
};
const REPLY = { id: 'n-2', category: 'sms_reply', title: 'Text from Pat Example', body: 'Running late', metadata: { triggerKey: 'sms_reply', payload: {} } };

beforeEach(() => { mockRows = [VOICEMAIL, REPLY]; });

test('a technician reads the voicemail row without what the caller asked about; other rows as stored', async () => {
  const [voicemail, reply] = await NotificationService.getAdminNotifications(50, 0, { role: 'technician', technicianId: 'tech-1' });
  expect(voicemail.title).toBe('Voicemail — Test Caller');
  expect(voicemail.body).toBe('Test Caller - Callback: (941) 555-0100');
  expect(voicemail.metadata.payload).toEqual({ name: 'Test Caller', phone: '+19415550100' });
  expect(reply).toEqual(REPLY);
});

test('an admin, and a caller with no role, read every row as stored', async () => {
  for (const opts of [{ role: 'admin' }, {}]) {
    const rows = await NotificationService.getAdminNotifications(50, 0, opts);
    expect(rows[0].body).toBe(VOICEMAIL.body);
    expect(rows[0].metadata).toBe(VOICEMAIL.metadata);
  }
});

test('a technician reads that a text with card details came, not its words, wherever the row keeps them', async () => {
  const words = 'My card is 4242 4242 4242 4242';
  mockRows = [
    { ...REPLY, body: words, metadata: { triggerKey: 'sms_reply', payload: { message: words, threadId: 'c-1' } } },
    { ...REPLY, body: 'Hi there, a long text', detail: `Hi there, a long text\n${words}`, metadata: JSON.stringify({ triggerKey: 'sms_reply' }) },
    // The stored words were cleaned, so only the flag says what the text was.
    { ...REPLY, body: 'Please use ****1234 each month', metadata: { triggerKey: 'sms_reply', payload: { billing: true } } },
  ];
  const rows = await NotificationService.getAdminNotifications(50, 0, { role: 'technician', technicianId: 'tech-1' });
  expect(rows.map((r) => r.body)).toEqual(Array(3).fill('A message with card or account details. The office has it.'));
  expect(JSON.stringify(rows)).not.toMatch(/4242|1234/);
  const [asStored] = await NotificationService.getAdminNotifications(50, 0, { role: 'admin' });
  expect(asStored.body).toBe(words);
});

test('a row from before the billing mark hides a masked number; a marked row with a phone number keeps its words', async () => {
  const masked = 'Use ***9012 for it each month';
  mockRows = [
    { ...REPLY, body: masked, metadata: { triggerKey: 'sms_reply', payload: { message: masked } } },
    { ...REPLY, body: `“${masked}”`, metadata: { triggerKey: 'sms_operational_followup' } },
    { ...REPLY, body: 'Call my wife at ***0123', metadata: { triggerKey: 'sms_reply', payload: { message: 'Call my wife at ***0123', billing: false } } },
  ];
  const rows = await NotificationService.getAdminNotifications(50, 0, { role: 'technician', technicianId: 'tech-1' });
  expect(JSON.stringify(rows.slice(0, 2))).not.toContain('9012');
  expect(rows[2]).toEqual(mockRows[2]);
});

test('a rebuilt row does not keep the long text in its detail', async () => {
  const words = 'Move it, my card is 4242 4242 4242 4242';
  mockRows = [
    { ...VOICEMAIL, detail: 'Test Caller asked about a long story' },
    { ...VOICEMAIL, detail: 'Test Caller asked about a long story', metadata: { triggerKey: 'customer_voicemail_callback' } },
    { ...REPLY, body: 'short', detail: words, metadata: { triggerKey: 'appointment_reschedule_intent', payload: { customerId: 'c-1', name: 'Pat Example', message: words, billing: true } } },
  ];
  const rows = await NotificationService.getAdminNotifications(50, 0, { role: 'technician', technicianId: 'tech-1' });
  expect(rows.map((row) => row.detail)).toEqual([null, null, null]);
});

test('a reschedule request that also carries card details keeps the request and the visit, not the words', async () => {
  const ask = (message, extra = {}) => ({ id: message, category: 'schedule', title: 'Reschedule request: Pat Example', body: `${message} — Next visit: Jan 5`, link: '/admin/communications?thread=c-1',
    metadata: { triggerKey: 'appointment_reschedule_intent', payload: { customerId: 'c-1', name: 'Pat Example', visitDate: 'Jan 5', message, ...extra } } });
  mockRows = [ask('Move it, My card is 4242 4242 4242 4242'), ask('Can we do Friday instead')];
  const [money, plain] = await NotificationService.getAdminNotifications(50, 0, { role: 'technician', technicianId: 'tech-1' });
  expect(money).toMatchObject({ title: 'Reschedule request: Pat Example', link: '/admin/communications?thread=c-1' });
  expect(money.body).toMatch(/^A message with card or account details\. The office has it\. — Next visit: Jan 5/);
  expect(JSON.stringify([money.body, money.metadata])).not.toContain('4242');
  expect(plain).toEqual(mockRows[1]);
});

test('a follow-up reminder about a text with card details reaches a technician without its words, alone or grouped', async () => {
  const due = (over) => ({ id: 'f', category: 'alert', title: 'Follow up with Bill Example', link: '/admin/customers?customerId=c-1', metadata: { triggerKey: 'sms_operational_followup', billing: false }, ...over });
  mockRows = [
    due({ body: '“My card is 4242 4242 4242 4242” (Dec 20) — still open.', detail: 'Bill Example: asked by text.\n“My card is 4242 4242 4242 4242”' }),
    due({ body: '“Spray the garage” (Dec 20) and 1 more — still open.', detail: 'Bill Example: asked in 2 texts.\n• “Spray the garage”\n• “My card is 4242 4242 4242 4242”' }),
    due({ body: '“Use ****1234 each month” (Dec 20) — still open.', detail: null, metadata: { triggerKey: 'sms_operational_followup', billing: true } }),
    due({ body: '“Spray the garage” (Dec 20) — still open.', detail: 'Bill Example: asked by text.\n“Spray the garage”' }),
  ];
  const rows = await NotificationService.getAdminNotifications(50, 0, { role: 'technician', technicianId: 'tech-1' });
  expect(rows.slice(0, 3).map((r) => [r.title, r.body, r.detail])).toEqual(Array(3).fill(['Follow up with Bill Example', 'A message with card or account details. The office has it.', null]));
  expect(rows[3]).toEqual(mockRows[3]);
  expect((await NotificationService.getAdminNotifications(50, 0, { role: 'admin' }))).toEqual(mockRows);
});
