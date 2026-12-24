/**
 * IB send_contract through the real delivery on a real Postgres (owner ruling 2026-12-24). Self-skips without
 * DATABASE_URL. Only the email and text providers are faked. Synthetic customer and documents, deleted afterwards.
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
const mockText = jest.fn();
jest.mock('../services/messaging/send-customer-message', () => ({ ...jest.requireActual('../services/messaging/send-customer-message'), sendCustomerMessage: (...a) => mockText(...a) }));
const mockAlert = jest.fn();
jest.mock('../services/document-email-suppression', () => ({ ...jest.requireActual('../services/document-email-suppression'), alertBlockedDocumentEmail: (...a) => mockAlert(...a) }));

const knex = require('knex');
const { randomUUID } = require('crypto');

const postgres = process.env.DATABASE_URL ? describe : describe.skip;
let mockPg;
jest.setTimeout(60000);

postgres('send_contract on real Postgres', () => {
  const GATES = ['GATE_IB_PLATFORM', 'GATE_IB_SEND_CONTRACT'];
  const saved = {};
  const email = `pat.${randomUUID().slice(0, 8)}@example.test`;
  const TITLE = 'Residential Pest Service Agreement';
  let customerId; let docId; let input;

  const run = (extra = {}) => require('../services/intelligence-bar/send-contract-tools').executeSendContractTool('send_contract', { ...input, ...extra }, { isAdmin: true, technicianId: null });
  const confirm = (card, extra = {}) => run({ ...extra, confirmed: true, _verified_contract_version: card._version });
  const doc = () => mockPg('customer_contracts').where({ id: docId }).first();
  const events = async () => (await mockPg('customer_contract_events').where({ contract_id: docId }).orderBy('created_at')).map((e) => e.event_type);
  const wasSent = (type = 'email_sent') => mockPg('customer_contract_events').insert({ contract_id: docId, customer_id: customerId, event_type: type, actor_type: 'admin', created_at: new Date('2026-12-20T16:00:00Z') });
  const addDoc = async (extra = {}) => (await mockPg('customer_contracts').insert({
    customer_id: customerId, contract_type: 'document_template', title: TITLE, status: 'sent', recipient_name: 'Pat Tester', recipient_email: email,
    share_token_hash: randomUUID(), share_token_expires_at: new Date(Date.now() + 5 * 86400000), requires_signature_snapshot: true, ...extra,
  }).returning('id'))[0].id;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    for (const key of GATES) { saved[key] = process.env[key]; process.env[key] = 'true'; }
    mockPg = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 6 } });
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    mockEmail.mockResolvedValue({ messageId: 'sg-1' });
    mockText.mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM1' });
    [{ id: customerId }] = await mockPg('customers').insert({ first_name: 'Pat', last_name: 'Tester', email, phone: '+19415550188' }).returning('id');
    docId = await addDoc();
    input = { customer_id: customerId, contract_id: docId, action: 'send' };
  });
  afterEach(() => mockPg('customers').where({ id: customerId }).del());
  afterAll(async () => {
    for (const key of GATES) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    await mockPg?.destroy();
  });

  test('with no document named it lists the open ones and never picks', async () => {
    const other = await addDoc({ title: 'Bed Bug Preparation Form', status: 'draft', share_token_expires_at: null });
    await addDoc({ title: 'Signed already', status: 'signed' });
    await addDoc({ title: 'Card on file form', contract_type: 'autopay_authorization' });
    const answer = await run({ contract_id: undefined });
    expect(answer.code).toBe('choose_document');
    expect(answer.preview).toBeUndefined();
    expect(answer.open_documents).toHaveLength(2);
    expect(answer.open_documents).toEqual(expect.arrayContaining([
      { contract_id: docId, title: TITLE, status: 'sent' }, { contract_id: other, title: 'Bed Bug Preparation Form', status: 'draft' },
    ]));
    await mockPg('customer_contracts').where({ customer_id: customerId }).update({ status: 'signed' });
    expect(await run({ contract_id: undefined })).toMatchObject({ code: 'no_open_documents' });
  });

  test('the card changes nothing; Confirm emails the document once and replaces the link', async () => {
    const before = await doc();
    const card = await run();
    expect(card).toMatchObject({ preview: true, name: 'Pat Tester', title: TITLE, channel: 'email', recipient: email, subject: `${TITLE} from Waves`, last_sent: null });
    expect(await doc()).toEqual(before);
    expect(await events()).toEqual([]);
    expect(mockEmail).not.toHaveBeenCalled();

    expect(await confirm(card)).toMatchObject({ success: true, name: 'Pat Tester' });
    expect(mockEmail).toHaveBeenCalledTimes(1);
    const sent = mockEmail.mock.calls[0][0];
    expect(sent).toMatchObject({ to: email, subject: card.subject });
    // The email is the card's message, with the real link in place of [link].
    const link = sent.text.match(/https?:\/\/\S+/)[0];
    expect(sent.text.replace(link, '[link]')).toBe(card.message);
    expect((await doc()).share_token_hash).not.toBe(before.share_token_hash);
    expect(await events()).toEqual(['share_link_created', 'email_sent']);
    // The same card again sends nothing.
    expect(await confirm(card)).toMatchObject({ code: 'preview_changed' });
    expect(mockEmail).toHaveBeenCalledTimes(1);
  });

  test('a reminder goes by text, says it is one, and is only for a document already sent', async () => {
    const remind = { action: 'remind', channel: 'sms' };
    expect(await run(remind)).toMatchObject({ code: 'never_sent' });
    await wasSent();
    const card = await run(remind);
    expect(card).toMatchObject({ action: 'remind', recipient: '+19415550188', last_sent: { by: 'email', on: '2026-12-20T16:00:00.000Z' } });
    expect(card.message).toMatch(/reminder from Waves: Residential Pest Service Agreement is still ready for review and signature\. \[link\]/);
    expect(await confirm(card, remind)).toMatchObject({ success: true });
    expect(mockText).toHaveBeenCalledTimes(1);
    const text = mockText.mock.calls[0][0];
    expect(text).toMatchObject({ to: '+19415550188', customerId, purpose: 'document_request', operatorInitiated: true });
    expect(text.body.replace(/https?:\/\/\S+/, '[link]')).toBe(card.message);
    expect(await events()).toEqual(expect.arrayContaining(['sms_sent', 'reminder_sent']));
    expect(mockEmail).not.toHaveBeenCalled();
  });

  test('two cards for one document confirmed at the same moment send one link', async () => {
    const [one, two] = [await run(), await run()];
    mockEmail.mockImplementation(() => new Promise((done) => { setTimeout(() => done({ messageId: 'sg-1' }), 150); }));
    const answers = await Promise.all([confirm(one), confirm(two)]);
    expect(answers.filter((a) => a.success)).toHaveLength(1);
    expect(answers.find((a) => !a.success)).toMatchObject({ code: 'preview_changed' });
    expect(mockEmail).toHaveBeenCalledTimes(1);
  });

  test('opted out, suppressed, signed, another customer’s, a third party’s, or an old address: no card', async () => {
    const refused = async (code, extra) => expect(await run(extra)).toMatchObject({ code, error: expect.any(String) });
    await mockPg('notification_prefs').insert({ customer_id: customerId, email_enabled: false }).onConflict('customer_id').merge();
    await refused('email_opted_out');
    await mockPg('notification_prefs').where({ customer_id: customerId }).update({ email_enabled: true });

    await mockPg('email_suppressions').insert({ email, suppression_type: 'do_not_email', status: 'active' });
    await refused('email_suppressed');
    // Looking is not a blocked send: the office is not alerted.
    expect(mockAlert).not.toHaveBeenCalled();
    await mockPg('email_suppressions').where({ email }).del();

    await refused('not_found', { customer_id: (await mockPg('customers').insert({ first_name: 'Robin', last_name: 'Other', email: `x.${email}`, phone: '+19415550177' }).returning('id'))[0].id });
    await mockPg('customers').where({ email: `x.${email}` }).del();

    const as = (patch) => mockPg('customer_contracts').where({ id: docId }).update(patch);
    await as({ recipient_email: 'old@example.test' });
    await refused('recipient_not_on_file');
    for (const recipient_type of ['third_party', 'legacy_unverified']) {
      await as({ recipient_type, recipient_email: email });
      await refused('not_the_customer');
    }
    await as({ recipient_type: 'customer', status: 'signed' });
    await refused('document_request_terminal');
    expect(await events()).toEqual([]);
    expect(mockEmail).not.toHaveBeenCalled();
  });

  test('anything that changed after the card sends nothing', async () => {
    const card = await run();
    await mockPg('customers').where({ id: customerId }).update({ email: 'new@example.test' });
    expect(await confirm(card)).toMatchObject({ code: 'recipient_not_on_file', preview_changed: true });
    await mockPg('customers').where({ id: customerId }).update({ email });
    await mockPg('customer_contracts').where({ id: docId }).update({ status: 'viewed', updated_at: new Date(Date.now() + 1000) });
    expect(await confirm(card)).toMatchObject({ code: 'preview_changed' });
    expect(mockEmail).not.toHaveBeenCalled();
  });

  test('a failed send says so and keeps the earlier link working', async () => {
    const before = await doc();
    mockEmail.mockRejectedValue(Object.assign(new Error('down'), { status: 503 }));
    const answer = await confirm(await run());
    expect(answer).toMatchObject({ failed: true, code: 'not_sent', error: expect.stringMatching(/was not sent.*503/) });
    expect(answer.success).toBeUndefined();
    expect((await doc()).share_token_hash).toBe(before.share_token_hash);
  });

  test('a text with no receipt is unknown, never sent', async () => {
    mockText.mockResolvedValue({ sent: true, deliveryOutcome: 'not_sent', providerMessageId: null });
    const answer = await confirm(await run({ channel: 'sms' }), { channel: 'sms' });
    expect(answer).toMatchObject({ outcome_unknown: true, code: 'no_receipt' });
    expect(answer.success).toBeUndefined();
  });

  test('an expired document can be sent again, as the page allows, and gets a new link', async () => {
    await mockPg('customer_contracts').where({ id: docId }).update({ status: 'expired', share_token_expires_at: new Date('2026-11-01T00:00:00Z') });
    expect((await run({ contract_id: undefined })).open_documents).toEqual([{ contract_id: docId, title: TITLE, status: 'expired' }]);
    expect(await confirm(await run())).toMatchObject({ success: true });
    expect(new Date((await doc()).share_token_expires_at).getTime()).toBeGreaterThan(Date.now());
  });
});
