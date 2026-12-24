/**
 * IB send_contract (owner ruling 2026-12-24): who may use it, what the card says, and how an answer is reported.
 * The delivery itself runs in intelligence-bar-send-contract-postgres.test.js. Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockPreview = jest.fn(); const mockDeliver = jest.fn();
jest.mock('../services/document-contract-delivery', () => ({
  ...jest.requireActual('../services/document-contract-delivery'),
  previewDocumentDelivery: (...a) => mockPreview(...a), deliverDocumentRequestChannels: (...a) => mockDeliver(...a),
}));

const db = require('../models/db');
const { executeSendContractTool } = require('../services/intelligence-bar/send-contract-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');
const { plainCard } = require('../services/intelligence-bar/plain-card');

const CUSTOMER = '00000000-0000-4000-8000-00000000c001';
const DOC = '00000000-0000-4000-8000-00000000d001';
const OFFICE = { isAdmin: true, fullAccess: false, technicianId: 'staff-1' };
const INPUT = { customer_id: CUSTOMER, contract_id: DOC, action: 'send' };
let tables; let row; let free;

function fakeDb(table) {
  const q = {};
  for (const m of ['where', 'whereNull', 'whereIn', 'whereNotIn', 'orderBy', 'limit']) q[m] = () => q;
  q.first = async () => (tables[table] || [])[0];
  q.select = async () => tables[table] || [];
  return q;
}
const run = (input = INPUT, context = OFFICE) => executeSendContractTool('send_contract', input, context);
const confirm = (card, input = INPUT, context = OFFICE) => run({ ...input, confirmed: true, _verified_contract_version: card._version }, context);
const contract = (card) => buildContract({ toolName: 'send_contract', params: INPUT, preview: card });
const cardText = (card) => contract(card).effects.map((e) => e.label).join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_SEND_CONTRACT = 'true';
  free = true;
  row = { id: DOC, customer_id: CUSTOMER, contract_type: 'document_template', recipient_type: 'customer', title: 'Termite Bond', status: 'viewed', updated_at: new Date('2026-12-20T16:00:00Z') };
  tables = {
    customers: [{ id: CUSTOMER, first_name: 'Pat', last_name: 'Tester', email: 'Pat@Example.test', phone: '+19415550188' }],
    customer_contracts: [row],
    customer_contract_events: [{ event_type: 'email_sent', created_at: new Date('2026-12-21T02:00:00Z') }],
  };
  db.mockImplementation(fakeDb);
  db.transaction = async (work) => work({ raw: async () => ({ rows: [{ free }] }) });
  mockPreview.mockImplementation(async (id, { channel }) => (channel === 'email'
    ? { contract: row, recipient: 'pat@example.test', subject: 'Termite Bond from Waves', text: 'Hi Pat,\n\nWaves has a document ready.\n\nReview and sign: [link]' }
    : { contract: row, recipient: '+19415550188', subject: null, text: 'Hi Pat, Waves has a document ready. [link]' }));
  mockDeliver.mockImplementation(async (id, req, { channels }) => ({ ok: true, deliveries: [{ channel: channels[0], ok: true, providerMessageId: 'x1' }] }));
});
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_SEND_CONTRACT; });

test('any office login, never a technician, only while its gate is on, never without a card', async () => {
  const action = registry.actions.get('send_contract');
  expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: false })).toBe(true);
  expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('send_contract')).toBe(true);
  expect(OwnerDirect.OWNER_DIRECT_TOOL_NAMES?.has('send_contract') || false).toBe(false);
  expect(await run(INPUT, { ...OFFICE, isAdmin: false })).toMatchObject({ code: 'permission_denied' });
  const card = await run();
  expect(await confirm(card, INPUT, { technicianId: 'staff-1' })).toMatchObject({ code: 'permission_denied' });
  expect(await run({ ...INPUT, confirmed: true })).toMatchObject({ code: 'approval_required' });
  delete process.env.GATE_IB_SEND_CONTRACT;
  expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: false })).toBe(false);
  expect(await run()).toMatchObject({ code: 'gate_off' });
  expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
  expect(mockDeliver).not.toHaveBeenCalled();
});

test('the card says which document, where it goes, the message, and what happens to the old link', async () => {
  const card = await run();
  const text = cardText(card);
  expect(text).toContain('Sends Pat Tester the document "Termite Bond"');
  expect(text).toContain('Email to pat@example.test, subject: Termite Bond from Waves');
  expect(text).toContain('Message: Hi Pat, Waves has a document ready. Review and sign: [link]');
  // 02:00 UTC on Dec 21 is still Dec 20 in Florida.
  expect(text).toContain('Last sent by email on Dec 20, 2026');
  expect(text).toContain('They have opened it and not finished it');
  expect(text).toContain('Any link they already have stops working');
  expect(contract(card)).toMatchObject({ notifies_customer: true, irreversible: true });
  const plain = plainCard({ toolName: 'send_contract', params: INPUT, preview: card, contract: contract(card) });
  expect(plain).toMatchObject({ title: 'Send Pat Tester this document?', button: 'Send', quote: card.message });
  expect(JSON.stringify(plain.rows)).toMatch(/Termite Bond.*pat@example\.test/);
  expect(plain.lines.join('\n')).toMatch(/stops working/);
  expect(mockDeliver).not.toHaveBeenCalled();
});

test('a reminder and a text read as what they are', async () => {
  const card = await run({ ...INPUT, action: 'remind', channel: 'sms' });
  expect(mockPreview).toHaveBeenCalledWith(DOC, { channel: 'sms', action: 'reminder' });
  expect(cardText(card)).toContain('Reminds Pat Tester about "Termite Bond"');
  expect(cardText(card)).toContain('Text to (941) 555-0188');
  expect(plainCard({ toolName: 'send_contract', params: INPUT, preview: card, contract: contract(card) })).toMatchObject({ title: 'Remind Pat Tester about this document?', button: 'Send reminder' });
});

test('Confirm delivers once, on the approved channel, only to the approved recipient', async () => {
  const { recipientKey } = require('../services/estimate-accept-effects');
  expect(await confirm(await run())).toMatchObject({ success: true });
  expect(mockDeliver.mock.calls).toEqual([[DOC, expect.objectContaining({ technicianId: 'staff-1' }), { channels: ['email'], action: 'send', expectedRecipientKeys: { email: recipientKey('pat@example.test') } }]]);
});

test('no email on file means a text; a bad request is refused', async () => {
  tables.customers[0].email = null;
  expect(await run()).toMatchObject({ channel: 'sms' });
  for (const bad of [{ customer_id: 'Pat' }, { contract_id: 'the bond' }, { action: 'cancel' }, { channel: 'fax' }]) {
    expect(await run({ ...INPUT, ...bad })).toMatchObject({ code: 'invalid_input' });
  }
});

test('another card already sending the same document stops this one', async () => {
  const card = await run();
  free = false;
  expect(await confirm(card)).toMatchObject({ preview_changed: true, error: expect.stringMatching(/another card/) });
  expect(mockDeliver).not.toHaveBeenCalled();
});

test('a refusal is a refusal, and a lost answer is unknown', async () => {
  const card = await run();
  mockDeliver.mockRejectedValueOnce(Object.assign(new Error('Cannot deliver a signed document request.'), { status: 409 }));
  expect(await confirm(card)).toMatchObject({ failed: true, error: expect.stringMatching(/^Nothing was sent: Cannot deliver a signed/) });
  mockDeliver.mockRejectedValueOnce(new Error('connection lost'));
  const lost = await confirm(card);
  expect(lost).toMatchObject({ outcome_unknown: true });
  expect(lost.failed).toBeUndefined();
  mockPreview.mockRejectedValueOnce(new Error('db down'));
  expect(await run()).toEqual({ error: 'Could not prepare this. Try again.' });
});
