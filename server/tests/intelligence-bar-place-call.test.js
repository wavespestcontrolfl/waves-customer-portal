/**
 * IB place_call (owner ruling 2026-12-24): the Call button behind a card, office logins, dark behind GATE_IB_PLACE_CALL.
 * The real call handler runs here; only the database and Twilio are faked. Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
const mockCreate = jest.fn();
jest.mock('twilio', () => Object.assign(jest.fn(() => ({ calls: { create: mockCreate } })), { validateRequest: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../config', () => ({ ...jest.requireActual('../config'), twilio: { accountSid: 'AC_test', authToken: 'auth_test' } }));
jest.mock('../services/twilio-failure-alerts', () => ({ alertTwilioFailure: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/conversations', () => ({ recordTouchpoint: jest.fn(() => Promise.resolve()) }));
const mockLive = jest.fn();
jest.mock('../services/call-bridge', () => ({ ...jest.requireActual('../services/call-bridge'), activeBridgeCall: (...a) => mockLive(...a) }));

const db = require('../models/db');
const featureGates = require('../config/feature-gates');
const { executePlaceCallTool } = require('../services/intelligence-bar/place-call-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');
const { plainCard } = require('../services/intelligence-bar/plain-card');

const CUSTOMER = '00000000-0000-4000-8000-00000000c001';
const LEAD = '00000000-0000-4000-8000-00000000d001';
const OFFICE = { isAdmin: true, fullAccess: false, technicianId: 'staff-1' };
const OFFICE_PHONE = process.env.ADAM_PHONE || '+19415993489';
let tables; let inserted; let off;

function fakeDb(table) {
  const q = {};
  for (const m of ['where', 'whereNull', 'whereRaw', 'whereIn', 'whereNot', 'orderBy', 'limit', 'modify', 'leftJoin']) q[m] = () => q;
  const rows = () => tables[table] || [];
  q.first = async () => (rows()[0] ? { ...rows()[0] } : undefined);
  q.select = () => q;
  q.insert = (row) => { inserted.push(row); return { returning: async () => [{ id: 'log-1' }] }; };
  q.update = async () => 1;
  q.then = (ok, no) => Promise.resolve(rows().map((row) => ({ ...row }))).then(ok, no);
  q.catch = (no) => q.then(undefined, no);
  return q;
}
const preview = (input = { customer_id: CUSTOMER }, context = OFFICE) => executePlaceCallTool('place_call', input, context);
const confirm = (card, input = { customer_id: CUSTOMER }, context = OFFICE) => executePlaceCallTool('place_call', { ...input, confirmed: true, _verified_place_call_version: card._version }, context);
const contract = (card) => buildContract({ toolName: 'place_call', params: { customer_id: CUSTOMER }, preview: card });
const cardText = (card) => contract(card).effects.map((e) => e.label).join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_PLACE_CALL = 'true';
  off = [];
  jest.spyOn(featureGates, 'isEnabled').mockImplementation((key) => !off.includes(key));
  mockLive.mockResolvedValue(null);
  mockCreate.mockResolvedValue({ sid: 'CA_test' });
  inserted = [];
  tables = {
    customers: [{ id: CUSTOMER, first_name: 'Pat', last_name: 'Tester', phone: '+19415550188', service_contact_name: 'Robin Tester', service_contact_phone: '(941) 555-0177' }],
    leads: [{ id: LEAD, first_name: 'Lee', last_name: 'Sample', phone: '9415550166', customer_id: null }],
    technicians: [{ id: 'staff-1', phone: '+19415550123' }],
  };
  db.mockImplementation(fakeDb);
});
afterAll(() => { jest.restoreAllMocks(); delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_PLACE_CALL; });

test('any office login, never a technician, only while its gate is on, never without a card', async () => {
  const action = registry.actions.get('place_call');
  expect(registry.allowed(action, { role: 'admin', context: 'schedule', fullAccess: false })).toBe(true);
  expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('place_call')).toBe(true);
  expect(OwnerDirect.OWNER_DIRECT_TOOL_NAMES?.has('place_call') || false).toBe(false);
  expect(await preview(undefined, { ...OFFICE, isAdmin: false })).toMatchObject({ code: 'permission_denied' });
  const card = await preview();
  expect(await confirm(card, undefined, { technicianId: 'staff-1' })).toMatchObject({ code: 'permission_denied' });
  expect(await executePlaceCallTool('place_call', { customer_id: CUSTOMER, confirmed: true }, OFFICE)).toMatchObject({ code: 'approval_required' });
  delete process.env.GATE_IB_PLACE_CALL;
  expect(registry.allowed(action, { role: 'admin', context: 'schedule', fullAccess: false })).toBe(false);
  expect(await preview()).toMatchObject({ code: 'gate_off' });
  expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
  expect(mockCreate).not.toHaveBeenCalled();
});

test('the card says who, the number and whose phone rings; asking rings nobody', async () => {
  const card = await preview();
  expect(cardText(card)).toContain('Calls Pat Tester at (941) 555-0188');
  expect(cardText(card)).toContain('Rings your phone ending 0123 first. They are dialed only after you press 1');
  expect(cardText(card)).toMatch(/voicemail answers, Waves may hang up and text them/);
  expect(contract(card).notifies_customer).toBe(true);
  const plain = plainCard({ toolName: 'place_call', params: {}, preview: card, contract: contract(card) });
  expect(plain).toMatchObject({ title: 'Call Pat Tester?', button: 'Call' });
  expect(plain.lines.join('\n')).toMatch(/\(941\) 555-0188[\s\S]*phone ending 0123/);
  expect(plain.warnings).toBeUndefined();
  expect(mockCreate).not.toHaveBeenCalled();
  expect(inserted).toEqual([]);
  off = ['outboundVoicemailSms'];
  expect(cardText(await preview())).not.toMatch(/voicemail/);
});

test('Confirm rings the staff phone once, with the customer linked, and dials nobody else', async () => {
  const card = await preview();
  expect(await confirm(card)).toMatchObject({ success: true, note: expect.stringMatching(/Ringing your phone now.*press 1 to reach Pat Tester/) });
  expect(mockCreate).toHaveBeenCalledTimes(1);
  expect(mockCreate.mock.calls[0][0]).toMatchObject({ to: '+19415550123' });
  expect(mockCreate.mock.calls[0][0].url).toContain(encodeURIComponent('+19415550188'));
  expect(inserted).toEqual([expect.objectContaining({ customer_id: CUSTOMER, to_phone: '+19415550188', source: 'admin-click' })]);
});

test('a login with no cell rings the office phone, and the card says so', async () => {
  tables.technicians = [{ id: 'staff-1', phone: null }];
  const card = await preview();
  expect(cardText(card)).toContain(`Your login has no cell number, so it rings the office phone ending ${OFFICE_PHONE.slice(-4)} first`);
  expect((await confirm(card)).note).toContain(`office phone ending ${OFFICE_PHONE.slice(-4)}`);
  expect(mockCreate.mock.calls[0][0]).toMatchObject({ to: OFFICE_PHONE });
});

test('another contact on the file by their saved number; a number that is not saved is refused with the saved ones', async () => {
  const input = { customer_id: CUSTOMER, phone: '941-555-0177' };
  const card = await preview(input);
  expect(cardText(card)).toContain('Calls Robin Tester, a contact for Pat Tester, at (941) 555-0177');
  expect(await confirm(card, input)).toMatchObject({ success: true });
  expect(inserted[0]).toMatchObject({ customer_id: CUSTOMER, to_phone: '+19415550177' });
  expect(await preview({ customer_id: CUSTOMER, phone: '9415550100' })).toMatchObject({ code: 'number_not_on_file', saved_numbers: [{ phone: '+19415550188' }, { contact: 'Robin Tester', phone: '+19415550177' }] });
  tables.customers[0].phone = null;
  expect(await preview()).toMatchObject({ code: 'no_number', saved_numbers: [{ contact: 'Robin Tester' }] });
});

test('a number two customers share stays linked to the one on the card', async () => {
  tables.customers.push({ ...tables.customers[0], id: '00000000-0000-4000-8000-00000000c002', first_name: 'Sam' });
  expect(await confirm(await preview())).toMatchObject({ success: true });
  expect(inserted[0]).toMatchObject({ customer_id: CUSTOMER });
});

test('a lead is called at the number on the lead', async () => {
  const input = { lead_id: LEAD };
  tables.customers = [];
  const card = await preview(input);
  expect(cardText(card)).toContain('Calls Lee Sample at (941) 555-0166');
  expect(await confirm(card, input)).toMatchObject({ success: true });
  expect(inserted[0]).toMatchObject({ customer_id: null, to_phone: '+19415550166' });
  expect(await preview({ lead_id: LEAD, phone: '9415550100' })).toMatchObject({ code: 'invalid_input' });
  tables.leads[0].phone = '555';
  expect(await preview(input)).toMatchObject({ code: 'no_number' });
  tables.leads = [];
  expect(await preview(input)).toMatchObject({ code: 'not_found' });
});

test('refused: both ids, neither, not found, calling off, and the phone that would ring first', async () => {
  expect(await preview({ customer_id: CUSTOMER, lead_id: LEAD })).toMatchObject({ code: 'invalid_input' });
  expect(await preview({ phone: '9415550188' })).toMatchObject({ code: 'invalid_input' });
  tables.technicians[0].phone = '+19415550188';
  expect(await preview()).toMatchObject({ code: 'own_phone' });
  off = ['twilioVoice'];
  expect(await preview()).toMatchObject({ code: 'calling_off' });
  off = [];
  tables.customers = [];
  expect(await preview()).toMatchObject({ code: 'not_found' });
});

test.each([
  ['the number', () => { tables.customers[0].phone = '+19415550199'; }],
  ['the name', () => { tables.customers[0].first_name = 'Chris'; }],
  ['the staff phone that rings', () => { tables.technicians[0].phone = '+19415550124'; }],
  ['a call that started since', () => { mockLive.mockResolvedValue({ id: 'live-1' }); }],
])('nobody is called when %s changed after the card', async (_name, change) => {
  const card = await preview();
  change();
  expect(await confirm(card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
  expect(mockCreate).not.toHaveBeenCalled();
});

test('the card warns about a call to them that may still be going, from either kind of button', async () => {
  mockLive.mockImplementation(async ({ source, toPhone, customerId }) => (source === 'admin-callback' && toPhone === '+19415550188' && customerId === CUSTOMER ? { id: 'live-1' } : null));
  const card = await preview();
  expect(cardText(card)).toMatch(/may still be ringing or connected/);
  expect(await confirm(card)).toMatchObject({ success: true });
});

test('a refused call says it did not start; a lost answer says it may have', async () => {
  const card = await preview();
  mockCreate.mockRejectedValueOnce(Object.assign(new Error('invalid number'), { status: 400, code: 21211 }));
  expect(await confirm(card)).toMatchObject({ failed: true, code: 'not_called' });
  mockCreate.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
  expect(await confirm(card)).toMatchObject({ outcome_unknown: true });
  tables.customers[0].phone = OFFICE_PHONE;
  const admin = await preview();
  expect(await confirm(admin)).toMatchObject({ failed: true, error: expect.stringContaining('admin bridge phone') });
  db.mockImplementation(() => { throw new Error('down'); });
  expect(await confirm(card)).toMatchObject({ failed: true, code: 'call_failed' });
});
