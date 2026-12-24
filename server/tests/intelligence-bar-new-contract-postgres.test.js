/**
 * IB new_contract through the real create handler and the real delivery, on the real templates, on a real Postgres (owner
 * ruling 2026-12-24). Self-skips without DATABASE_URL. Only the email and text providers are faked. Synthetic customer,
 * deleted afterwards with their documents.
 */
jest.mock('../models/db', () => {
  const db = (table, ...args) => mockPg(table, ...args);
  for (const name of ['raw', 'transaction']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockEmail = jest.fn();
jest.mock('../services/sendgrid-mail', () => ({ ...jest.requireActual('../services/sendgrid-mail'), isConfigured: () => true, serviceGroupId: () => 1, sendOne: (...a) => mockEmail(...a) }));

const knex = require('knex');
const { randomUUID } = require('crypto');

const postgres = process.env.DATABASE_URL ? describe : describe.skip;
let mockPg;
jest.setTimeout(60000);

const PEST = 'service_agreement.residential_pest';
const BOND = 'service_agreement.termite_bond_retreatment';
const PEST_BLANKS = [{ name: 'service.name', value: 'Quarterly Pest Control' }, { name: 'agreement.start_date', value: '2027-01-05' }];
const BOND_BLANKS = [
  { name: 'bond.term', value: '1 year' }, { name: 'bond.start_date', value: '2027-01-05' }, { name: 'treatment.type', value: 'Liquid perimeter' },
  { name: 'bond.price', value: '995' }, { name: 'bond.quarterly_price', value: '$95.50' }, { name: 'bond.renewal_price', value: '1295' },
];

postgres('new_contract on real Postgres', () => {
  const GATES = ['GATE_IB_PLATFORM', 'GATE_IB_NEW_CONTRACT'];
  const saved = {};
  const email = `pat.${randomUUID().slice(0, 8)}@example.test`;
  let customerId; let input;

  const run = (extra = {}) => require('../services/intelligence-bar/new-contract-tools').executeNewContractTool('new_contract', { ...input, ...extra }, { isAdmin: true, technicianId: null });
  const confirm = (card, extra = {}) => run({ ...extra, confirmed: true, _verified_new_contract_version: card._version });
  const docs = () => mockPg('customer_contracts').where({ customer_id: customerId }).orderBy('created_at');

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    for (const key of GATES) { saved[key] = process.env[key]; process.env[key] = 'true'; }
    mockPg = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 8 } });
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    mockEmail.mockResolvedValue({ messageId: 'sg-1' });
    [{ id: customerId }] = await mockPg('customers').insert({ first_name: 'Pat', last_name: 'Tester', email, phone: '+19415550188', address_line1: '1 Test St', city: 'Venice', state: 'FL', zip: '34285' }).returning('id');
    input = { customer_id: customerId, document: PEST, blanks: PEST_BLANKS };
  });
  afterEach(() => mockPg('customers').where({ id: customerId }).del());
  afterAll(async () => {
    for (const key of GATES) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    await mockPg?.destroy();
  });

  test('lists what it can make, without the documents made elsewhere', async () => {
    const { code, documents } = await run({ document: undefined });
    expect(code).toBe('choose_document');
    const keys = documents.map((row) => row.document);
    expect(keys).toEqual(expect.arrayContaining([PEST, BOND, 'prep.bed_bug', 'treatment_outline.termite_bait']));
    expect(keys.filter((key) => /^marketing\.|warranty|builder|program/.test(key))).toEqual([]);
    for (const document of ['service_agreement.termite_new_construction_warranty', 'service_agreement.termite_builder_lot_order', 'service_agreement.termite_bait_program_rental', 'marketing.pest_products_safety']) {
      expect(await run({ document, blanks: [] })).toMatchObject({ code: 'made_elsewhere' });
    }
    expect(await run({ document: 'nothing.here' })).toMatchObject({ code: 'not_found' });
    // A document for staff is neither listed nor made for a customer.
    const key = `staff.test_${randomUUID().slice(0, 8)}`;
    const [{ id }] = await mockPg('document_templates').insert({ template_key: key, name: 'Staff Test', audience: 'staff', staff_kind: 'form', staff_access: 'staff' }).returning('id');
    const [version] = await mockPg('document_template_versions').insert({ template_id: id, version_number: 1, title: 'Staff Test', body: 'For {{customer.name}}' }).returning('id');
    await mockPg('document_templates').where({ id }).update({ active_version_id: version.id });
    try {
      expect((await run({ document: undefined })).documents.map((row) => row.document)).not.toContain(key);
      expect(await run({ document: key, blanks: [] })).toMatchObject({ code: 'not_found' });
    } finally {
      await mockPg('document_templates').where({ id }).del();
    }
  });

  test('asks for every blank, takes none it was not given, and says when the document has no price', async () => {
    const none = await run({ blanks: undefined });
    expect(none).toMatchObject({ code: 'missing_details', missing: [{ name: 'service.name', kind: 'text' }, { name: 'agreement.start_date', kind: 'date' }] });
    const bond = await run({ document: BOND, blanks: [{ name: 'bond.price', value: '995' }] });
    expect(bond.missing.map((row) => row.name).sort()).toEqual(['bond.quarterly_price', 'bond.renewal_price', 'bond.start_date', 'bond.term', 'treatment.type']);
    expect(await run({ blanks: [...PEST_BLANKS, { name: 'agreement.price', value: '117' }] })).toMatchObject({ code: 'no_such_blank', error: expect.stringMatching(/no blank for Agreement price/) });
    // The customer, Waves and its payment terms are never the operator's to type.
    for (const name of ['customer.name', 'business.phone', 'issuer.name', 'agreement.payment_terms', 'estimate.id', '__proto__.x']) {
      expect(await run({ blanks: [...PEST_BLANKS, { name, value: 'x' }] })).toMatchObject({ code: 'no_such_blank' });
    }
    for (const [name, value] of [['bond.price', 'about 900'], ['bond.price', '0'], ['bond.price', '-5'], ['bond.start_date', '2027-02-30'], ['bond.start_date', 'January 5'], ['bond.term', '{{customer.phone}}'], ['bond.term', ' ']]) {
      const blanks = [...BOND_BLANKS.filter((row) => row.name !== name), { name, value }];
      expect(await run({ document: BOND, blanks })).toMatchObject({ code: 'missing_details', missing: [{ name, problem: 'not a valid value' }] });
    }
    expect(await docs()).toEqual([]);
  });

  test('the card shows the whole document and saves nothing; Confirm makes it once and emails it', async () => {
    const card = await run({ document: BOND, blanks: BOND_BLANKS });
    expect(card).toMatchObject({ preview: true, name: 'Pat Tester', channel: 'email', recipient: email, needs_signature: true, already_open: 0 });
    expect(card.filled_in).toEqual(expect.arrayContaining([
      { label: 'Address', value: '1 Test St, Venice FL 34285' }, { label: 'Bond price', value: '$995' }, { label: 'Bond quarterly price', value: '$95.50' },
      { label: 'Bond renewal price', value: '$1,295' }, { label: 'Bond start date', value: '2027-01-05' },
    ]));
    expect(card.document_text).toContain('Initial bond price: $995');
    expect(card.document_text).not.toContain('{{');
    expect(await docs()).toEqual([]);
    expect(mockEmail).not.toHaveBeenCalled();

    expect(await confirm(card, { document: BOND, blanks: BOND_BLANKS })).toMatchObject({ success: true });
    const [row, ...more] = await docs();
    expect(more).toEqual([]);
    expect(row).toMatchObject({ status: 'sent', document_template_key: BOND, title: card.title, contract_text_snapshot: card.document_text, recipient_email: email, recipient_type: 'customer' });
    expect(mockEmail).toHaveBeenCalledTimes(1);
    const sent = mockEmail.mock.calls[0][0];
    expect(sent.to).toBe(email);
    expect(sent.text.replace(/https?:\/\/\S+/, '[link]')).toBe(card.message);
  });

  test('the commercial agreement shows the payment terms Waves fills in', async () => {
    const card = await run({ document: 'service_agreement.commercial_pest' });
    expect(card.filled_in.find((row) => row.label === 'Payment terms (standard)').value).toMatch(/net 30/i);
  });

  test('two cards for the same document at the same moment make one; a later card says one is open', async () => {
    const [one, two] = [await run(), await run()];
    mockEmail.mockImplementation(() => new Promise((done) => { setTimeout(() => done({ messageId: 'sg-1' }), 150); }));
    const answers = await Promise.all([confirm(one), confirm(two)]);
    expect(answers.filter((a) => a.success)).toHaveLength(1);
    expect(answers.find((a) => !a.success)).toMatchObject({ code: 'preview_changed' });
    expect(await confirm(two)).toMatchObject({ code: 'preview_changed' });
    expect(await docs()).toHaveLength(1);
    expect(mockEmail).toHaveBeenCalledTimes(1);
    expect((await run()).already_open).toBe(1);
  });

  test('a changed customer, blank or address after the card makes nothing', async () => {
    const card = await run();
    expect(await confirm(card, { blanks: [PEST_BLANKS[0], { name: 'agreement.start_date', value: '2027-01-06' }] })).toMatchObject({ code: 'preview_changed' });
    await mockPg('customers').where({ id: customerId }).update({ address_line1: '2 Other St' });
    expect(await confirm(card)).toMatchObject({ code: 'preview_changed' });
    await mockPg('customers').where({ id: customerId }).update({ active: false });
    expect(await confirm(card)).toMatchObject({ code: 'customer_inactive', preview_changed: true });
    expect(await docs()).toEqual([]);
  });

  test('text that comes out different from the card is not sent', async () => {
    const card = await run();
    const templates = require('../routes/admin-document-templates');
    const real = templates.createDraftContractFromBar;
    const spy = jest.spyOn(templates, 'createDraftContractFromBar').mockImplementation(async (args) => {
      await mockPg('customers').where({ id: customerId }).update({ address_line1: '2 Other St' });
      return real(args);
    });
    expect(await confirm(card)).toMatchObject({ failed: true, code: 'text_changed', error: expect.stringMatching(/not sent.*unsent/) });
    spy.mockRestore();
    expect(await docs()).toEqual([expect.objectContaining({ status: 'draft' })]);
    expect(mockEmail).not.toHaveBeenCalled();
  });

  test('a failed send leaves the draft and says so', async () => {
    mockEmail.mockRejectedValue(Object.assign(new Error('down'), { status: 503 }));
    const answer = await confirm(await run());
    expect(answer).toMatchObject({ failed: true, code: 'not_sent', contract_id: expect.any(String), error: expect.stringMatching(/was not sent[\s\S]*open documents, unsent/) });
    expect(await docs()).toEqual([expect.objectContaining({ id: answer.contract_id, status: 'draft' })]);
  });

  test('opted out, no address, or no way to reach them: no card and nothing made', async () => {
    await mockPg('notification_prefs').insert({ customer_id: customerId, email_enabled: false }).onConflict('customer_id').merge();
    expect(await run()).toMatchObject({ code: 'email_opted_out' });
    await mockPg('notification_prefs').where({ customer_id: customerId }).update({ email_enabled: true });
    await mockPg('customers').where({ id: customerId }).update({ address_line1: '' });
    expect(await run()).toMatchObject({ code: 'no_address' });
    await mockPg('customers').where({ id: customerId }).update({ address_line1: '1 Test St', email: null });
    expect(await run({ channel: 'email' })).toMatchObject({ code: 'document_recipient_missing' });
    expect(await run()).toMatchObject({ preview: true, channel: 'sms', recipient: '+19415550188' });
    expect(await docs()).toEqual([]);
  });
});
