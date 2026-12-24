/**
 * IB new_contract (owner ruling 2026-12-24): who may use it, what the card says, and a lost answer. The document itself is
 * made and sent in intelligence-bar-new-contract-postgres.test.js. Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const db = require('../models/db');
const templates = require('../routes/admin-document-templates');
const { executeNewContractTool } = require('../services/intelligence-bar/new-contract-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');
const { plainCard } = require('../services/intelligence-bar/plain-card');

const CUSTOMER = '00000000-0000-4000-8000-00000000c001';
const OFFICE = { isAdmin: true, fullAccess: false, technicianId: 'staff-1' };
const INPUT = { customer_id: CUSTOMER, document: 'service_agreement.test', channel: 'sms', blanks: [{ name: 'bond.price', value: '995' }] };
let tables;

function fakeDb(table) {
  const q = {};
  for (const m of ['where', 'whereNull', 'whereNotNull', 'whereIn', 'whereNot', 'whereNotIn', 'orderBy', 'limit', 'leftJoin', 'select']) q[m] = () => q;
  q.first = async () => (tables[table] || [])[0];
  q.then = (ok, no) => Promise.resolve(tables[table] || []).then(ok, no);
  return q;
}
const run = (input = INPUT, context = OFFICE) => executeNewContractTool('new_contract', input, context);
const confirm = (card, context = OFFICE) => run({ ...INPUT, confirmed: true, _verified_new_contract_version: card._version }, context);
const contract = (card) => buildContract({ toolName: 'new_contract', params: INPUT, preview: card });

beforeEach(() => {
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_NEW_CONTRACT = 'true';
  tables = {
    customers: [{ id: CUSTOMER, first_name: 'Pat', last_name: 'Tester', phone: '+19415550188', address_line1: '1 Test St', city: 'Venice', state: 'FL', zip: '34285' }],
    technicians: [{ id: 'staff-1', name: 'Robin Staff' }],
    customer_contracts: [{ id: 'old-1' }],
    document_templates: [{ template_key: 'service_agreement.test', name: 'Test Bond', category: 'service_agreement' }],
    'document_templates as dt': [{ id: 't1', template_key: 'service_agreement.test', name: 'Test Bond', status: 'active', category: 'service_agreement', active_version__id: 'v1', active_version__title: 'Test Bond', active_version__body: 'At {{customer.address}} for {{bond.price}}.\nSigned for Waves by {{issuer.name}}' }],
  };
  db.mockImplementation(fakeDb);
  db.transaction = async (work) => work({ raw: async () => ({ rows: [{ free: true }] }) });
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_NEW_CONTRACT; });

test('any office login, never a technician, only while its gate is on, never without a card', async () => {
  const create = jest.spyOn(templates, 'createDraftContractFromBar');
  const action = registry.actions.get('new_contract');
  expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: false })).toBe(true);
  expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('new_contract')).toBe(true);
  expect(OwnerDirect.OWNER_DIRECT_TOOL_NAMES?.has('new_contract') || false).toBe(false);
  expect(await run(INPUT, { ...OFFICE, isAdmin: false })).toMatchObject({ code: 'permission_denied' });
  const card = await run();
  expect(card.preview).toBe(true);
  expect(await confirm(card, { technicianId: 'staff-1' })).toMatchObject({ code: 'permission_denied' });
  expect(await run({ ...INPUT, confirmed: true })).toMatchObject({ code: 'approval_required' });
  delete process.env.GATE_IB_NEW_CONTRACT;
  expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: false })).toBe(false);
  expect(await run()).toMatchObject({ code: 'gate_off' });
  expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
  expect(create).not.toHaveBeenCalled();
});

test('the card shows every value, the whole document, where it goes, and an open one like it', async () => {
  const card = await run();
  const text = contract(card).effects.map((e) => e.label).join('\n');
  expect(text).toContain('Makes a new "Test Bond" for Pat Tester and sends it');
  expect(text).toContain('Filled in: Address: 1 Test St, Venice FL 34285');
  expect(text).toContain('Filled in: Bond price: $995');
  expect(text).toContain('Text to (941) 555-0188: Hi Pat,');
  expect(text).toContain('They are asked to sign it');
  expect(text).toContain('They already have one of these open. This makes another');
  expect(text).toContain('The whole document:\nAt 1 Test St, Venice FL 34285 for $995.\nSigned for Waves by Robin Staff');
  expect(contract(card)).toMatchObject({ notifies_customer: true, irreversible: true });
  const plain = plainCard({ toolName: 'new_contract', params: INPUT, preview: card, contract: contract(card) });
  expect(plain).toMatchObject({ title: 'Send Pat Tester a new document?', button: 'Make and send', quote: card.document_text });
  expect(plain.rows).toEqual(expect.arrayContaining([{ label: 'Bond price', value: '$995' }]));
  expect(plain.warnings.join('\n')).toMatch(/already have one of these open/);
});

test('a template that is switched off is not offered a card', async () => {
  tables['document_templates as dt'][0].status = 'paused';
  expect(await run()).toMatchObject({ code: 'not_found' });
});

test('a refusal made nothing; a lost answer is unknown', async () => {
  const create = jest.spyOn(templates, 'createDraftContractFromBar');
  const card = await run();
  create.mockResolvedValueOnce({ status: 409, json: { error: 'Document template is not active' } });
  expect(await confirm(card)).toMatchObject({ failed: true, code: 'not_made', error: 'Nothing was made or sent: Document template is not active' });
  create.mockRejectedValueOnce(new Error('connection lost'));
  const lost = await confirm(card);
  expect(lost).toMatchObject({ outcome_unknown: true });
  expect(lost.failed).toBeUndefined();
});
