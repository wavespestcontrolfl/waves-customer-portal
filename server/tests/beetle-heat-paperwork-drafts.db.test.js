// The powderpost beetle heat paperwork is seeded as drafts (20261228235700, 20261228235800): nothing about it reaches a
// customer until the owner approves the wording. Runs the real senders and routes against the migrated PostgreSQL database in a
// transaction that is rolled back (skips without DATABASE_URL; CI runs it).
const SKIP = !process.env.DATABASE_URL;

let mockTrx;
jest.mock('../models/db', () => Object.assign((...args) => mockTrx(...args), {
  raw: (...args) => mockTrx.raw(...args), transaction: (work) => mockTrx.transaction(work), fn: { now: () => mockTrx.fn.now() },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/sendgrid-mail', () => ({ ...jest.requireActual('../services/sendgrid-mail'), isConfigured: () => true, sendOne: jest.fn(async () => ({ messageId: 'sg-1' })) }));
jest.mock('../services/messaging/send-customer-message', () => ({ ...jest.requireActual('../services/messaging/send-customer-message'), sendCustomerMessage: jest.fn() }));

const knexLib = require('knex');
const { etDateString, addETDays } = require('../utils/datetime-et');
const sendgrid = require('../services/sendgrid-mail');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { sendTemplate, renderTemplate, loadTemplateByKey } = require('../services/email-template-library');
const { renderDocumentTemplate, lockActiveVersionForIssue } = require('../services/document-template-library');
const { sendBulkDocument } = require('../services/document-template-bulk-send');
const { maybeCreateTermiteProgramAgreement } = require('../services/termite-program-agreement');
const { sendPrepToCustomer, prepFamilyForServiceType, PREP_CONFIG } = require('../services/prep-guide-sender');
const { isPrepTemplateKey } = require('../services/project-email');
const appointmentTagger = require('../services/appointment-tagger');
const documentTemplates = require('../routes/admin-document-templates');
const prepPublic = require('../routes/prep-public');
const prepDraft = require('../models/migrations/20261228235700_prep_beetle_heat_draft');
const documentDrafts = require('../models/migrations/20261228235800_beetle_document_drafts');
const requiredTerms = require('../models/migrations/20261230230000_beetle_heat_agreement_required_terms');

const PREP_KEY = 'prep.powderpost_beetle_heat';
const AGREEMENT_KEY = 'service_agreement.powderpost_beetle_heat';
const BORA_KEYS = ['service_agreement.bora_care', 'treatment_outline.bora_care'];
const SERVICE_NAME = 'Powderpost Beetle Treatment Service';

function call(router, method, path, req) {
  const { route } = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]);
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200, set: () => res,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); return this; },
    };
    Promise.resolve(route.stack.at(-1).handle({ params: {}, body: {}, get: () => null, ...req }, res, reject)).catch(reject);
  });
}

(SKIP ? describe.skip : describe)('powderpost beetle heat paperwork stays a draft', () => {
  let knex; let trx; let customer; let visit;
  beforeAll(() => { knex = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(() => knex.destroy());
  beforeEach(async () => {
    jest.clearAllMocks();
    trx = await knex.transaction();
    mockTrx = trx;
    [customer] = await trx('customers').insert({
      first_name: 'Test', last_name: 'Beetle', email: 'beetle-draft-test@example.com', phone: '+19415550142', address_line1: '1 Test Way', city: 'Bradenton', state: 'FL', zip: '34211', active: true,
    }).returning('*');
    [visit] = await trx('scheduled_services').insert({
      customer_id: customer.id, scheduled_date: etDateString(addETDays(new Date(), 7)), service_type: SERVICE_NAME, status: 'confirmed',
    }).returning('*');
  });
  afterEach(() => trx.rollback());

  const emailTemplate = () => trx('email_templates').where({ template_key: PREP_KEY }).first();
  const document = (key) => trx('document_templates').where({ template_key: key }).first();
  const versionsOf = async (key) => trx('document_template_versions').where({ template_id: (await document(key)).id }).orderBy('version_number');
  const issue = (key, values) => call(documentTemplates, 'post', '/:key/contracts', { params: { key }, body: { customerId: customer.id, values } });
  const contracts = () => trx('customer_contracts').where({ customer_id: customer.id });
  const heatValues = { service: { date: '2027-01-10' }, treatment: { building: 'Main house', areas: 'Den floor, 180 sq ft', price: '$1,295' } };

  describe('prep guide', () => {
    test('the library refuses to email it to a customer', async () => {
      await expect(sendTemplate({ templateKey: PREP_KEY, to: customer.email, payload: { first_name: 'Test' }, recipientType: 'customer', recipientId: customer.id }))
        .rejects.toMatchObject({ code: 'EMAIL_TEMPLATE_DISABLED' });
      expect(sendgrid.sendOne).not.toHaveBeenCalled();
    });

    test('staff cannot pick it, and no sender or automation names it', async () => {
      await expect(sendPrepToCustomer({ customerId: customer.id, pestType: 'powderpost_beetle_heat', channel: 'both' }))
        .resolves.toMatchObject({ ok: false, reason: 'unsupported_pest_type' });
      expect(Object.values(PREP_CONFIG).map((config) => config.emailTemplateKey)).not.toContain(PREP_KEY);
      expect(isPrepTemplateKey(PREP_KEY)).toBe(false);
      expect(await trx('email_template_automations').where({ template_key: PREP_KEY })).toEqual([]);
    });

    test('booking a beetle visit sends nothing, and no other guide claims it', async () => {
      await appointmentTagger.onServiceScheduled(visit.id, { prepOnly: true });
      expect(sendgrid.sendOne).not.toHaveBeenCalled();
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(await trx('scheduled_services').where({ id: visit.id }).first('prep_template_key', 'prep_token', 'prep_sent_at'))
        .toEqual({ prep_template_key: null, prep_token: null, prep_sent_at: null });
      expect(prepFamilyForServiceType(SERVICE_NAME)).toBeNull();
    });

    test('a visit page that names it is a 404', async () => {
      const token = 'be'.repeat(16);
      await trx('scheduled_services').where({ id: visit.id }).update({ prep_template_key: PREP_KEY, prep_token: token });
      expect(await call(prepPublic, 'get', '/:token', { params: { token } })).toMatchObject({ status: 404 });
    });

    test('the words follow the prep copy rules and render with no gaps', async () => {
      const { template } = await loadTemplateByKey(PREP_KEY);
      const version = await trx('email_template_versions').where({ template_id: template.id }).first();
      const fixture = await trx('email_template_fixtures').where({ template_id: template.id }).first();
      const { text, subject } = renderTemplate({ template, version, payload: fixture.payload });
      const words = `${subject}\n${text}`;
      expect(words).not.toMatch(/\bsafe(ly)?\b|per visit|fumigat|tent(ing|ed)?\b|guarantee|warrant|\{\{/i);
      expect(words).not.toMatch(/(out of the (home|house|kitchen|room)|stay (out|away|off)|re-?enter|be out)[^.\n]{0,50}\d+\s*(–|-|to)?\s*\d*\s*(hour|hr|minute|min)/i);
      expect(words).toContain('Leave your smoke detectors alone. Your technician handles them.');
    });
  });

  describe('agreement', () => {
    test('staff, the bulk send and the assistant cannot issue it, and no contract row is made', async () => {
      expect(await issue(AGREEMENT_KEY, heatValues)).toEqual({ status: 409, body: { error: 'Document template is not active' } });
      await expect(sendBulkDocument(AGREEMENT_KEY, { audience: 'all', guideType: 'all', channel: 'sms', expectedSendable: 1 }))
        .rejects.toMatchObject({ status: 409, message: 'Document template is not active' });
      expect(await documentTemplates.renderContractForBar({ templateKey: AGREEMENT_KEY, customer, values: heatValues, req: {} })).toBeNull();
      const template = await document(AGREEMENT_KEY);
      await expect(lockActiveVersionForIssue(trx, { template, activeVersion: { id: template.active_version_id } })).rejects.toMatchObject({ status: 409 });
      expect(await contracts()).toEqual([]);
    });

    test('it needs a signature, fills every blank from the send form, and prints no rule number', async () => {
      const template = await document(AGREEMENT_KEY);
      const [version] = await versionsOf(AGREEMENT_KEY);
      expect(template).toMatchObject({ status: 'draft', requires_signature: true, active_version_id: version.id });
      expect(version.published_at).toBeNull();
      const context = { customer: { name: 'Test Beetle', address: '1 Test Way' }, ...heatValues, issuer: { name: 'Test Signer', date: '2027-01-05' } };
      const { body, unresolvedVariables, usedVariables } = renderDocumentTemplate({ template, version, context });
      expect(unresolvedVariables).toEqual([]);
      expect(usedVariables).toEqual([...template.variables].sort());
      expect(body).toContain('Den floor, 180 sq ft');
      expect(body).toContain('at least 133°F, held for one hour, at the coldest probe');
      expect(body).toContain('no guarantee, warranty, retreatment or service plan');
      expect(body).not.toMatch(/5E-14|statute|\bsafe\b/i);
    });

    test('it carries every term Florida requires, and prints them in bold on page one', async () => {
      const [{ body }] = await versionsOf(AGREEMENT_KEY);
      for (const term of [
        '13649 Luxe Ave #110, Bradenton, FL 34211', 'Building: {{treatment.building}}', 'to control beetles already in the wood',
        'starts on the day the customer signs it', 'ends when that treatment is finished', 'It does not renew',
        'the total maximum price', 'There is no renewal fee', 'No reinspections are included',
        'no responsibility for treating the listed area again', 'Signed electronically for Waves Pest Control, LLC by {{issuer.name}}, authorized representative, on {{issuer.date}}',
      ]) expect(body).toContain(term);
      const [, , boldStatements] = body.split('\n\n');
      expect(boldStatements.split('\n')).toEqual([
        '**NO WARRANTY OR GUARANTEE IS OFFERED.**', '**THERE ARE LIMITS, CONDITIONS AND EXCLUSIONS. READ EACH SECTION BELOW.**',
      ]);
    });

    test('once approved, the send form fills it and the sender signs for Waves', async () => {
      await trx('document_templates').where({ template_key: AGREEMENT_KEY }).update({ status: 'active' });
      const req = { params: { key: AGREEMENT_KEY }, body: { customerId: customer.id, values: heatValues }, technician: { name: 'Test Signer' } };
      expect(await call(documentTemplates, 'post', '/:key/contracts', req)).toMatchObject({ status: 201 });
      const [contract] = await contracts();
      expect(contract.contract_text_snapshot).toContain(`by Test Signer, authorized representative, on ${etDateString()}.`);
      expect(contract.contract_text_snapshot).not.toContain('{{');
    });

    test('accepting a beetle estimate starts no termite agreement', async () => {
      const estimate = {
        id: visit.id, customer_id: customer.id, customer_name: 'Test Beetle',
        estimate_data: { result: { oneTime: { items: [{ service: 'powderpost_beetle', name: SERVICE_NAME, price: 1295, catalogServiceKey: 'powderpost_beetle' }] } } },
      };
      await expect(maybeCreateTermiteProgramAgreement({ estimate, customerId: customer.id })).resolves.toEqual({ ok: true, skipped: 'no_termite_program' });
      expect(await contracts()).toEqual([]);
    });
  });

  describe('Bora-Care proposed wording', () => {
    test.each(BORA_KEYS)('%s: the proposed words wait as an unpublished version and the live words are unchanged', async (key) => {
      const versions = await versionsOf(key);
      const { active_version_id: liveId, status } = await document(key);
      const live = versions.find((version) => version.id === liveId);
      const draft = versions.at(-1);
      expect(status).toBe('active');
      expect(live.body).toContain('the attic remediation');
      expect(draft).toMatchObject({ published_at: null, created_by: null, title: live.title });
      expect(draft.body).toBe(documentDrafts.__private.proposedBody(live.body, documentDrafts.__private.BORA_CARE_SWAPS[key]));
      expect(draft.body).toContain('a bare wood floor or open wall framing');
      expect(draft.body).not.toMatch(/attic remediation|the attic and/);
    });

    test('an agreement issued today still carries the live words', async () => {
      const { status } = await issue('service_agreement.bora_care', { service: { date: '2027-01-10' } });
      expect(status).toBe(201);
      const [contract] = await contracts();
      expect(contract.contract_text_snapshot).toContain('the attic remediation described in');
      expect(contract.contract_text_snapshot).not.toContain('open wall framing');
    });

    test('the draft outline passes the outline copy check, so it can be published as written', async () => {
      const template = await document('treatment_outline.bora_care');
      const version = (await versionsOf('treatment_outline.bora_care')).at(-1);
      const context = { customer: { name: 'Test Beetle', address: '1 Test Way' }, service: { date: '2027-01-10' } };
      expect(renderDocumentTemplate({ template, version, context }).unresolvedVariables).toEqual([]);
    });
  });

  describe('migrations', () => {
    const counts = async () => ({
      email: Boolean(await emailTemplate()),
      agreement: Boolean(await document(AGREEMENT_KEY)),
      bora: await Promise.all(BORA_KEYS.map(async (key) => (await versionsOf(key)).length)),
    });
    const down = async () => { await requiredTerms.down(trx); await documentDrafts.down(trx); await prepDraft.down(trx); };
    const up = async () => { await prepDraft.up(trx); await documentDrafts.up(trx); await requiredTerms.up(trx); };

    test('a second run adds nothing; down removes the untouched drafts and up puts them back', async () => {
      const seeded = await counts();
      await up();
      expect(await counts()).toEqual(seeded);
      await down();
      expect(await counts()).toEqual({ email: false, agreement: false, bora: seeded.bora.map((n) => n - 1) });
      await up();
      expect(await counts()).toEqual(seeded);
    });

    test('down keeps every row a person has edited or published', async () => {
      const seeded = await counts();
      const [admin] = await trx('technicians').insert({ name: 'Test Admin', role: 'admin' }).returning('id');
      await trx('email_template_versions').where({ template_id: (await emailTemplate()).id })
        .update({ preview_text: 'Edited', updated_at: trx.raw("updated_at + interval '1 minute'") });
      await call(documentTemplates, 'put', '/:key', { params: { key: AGREEMENT_KEY }, body: { description: 'Edited' }, technicianId: admin.id });
      for (const key of BORA_KEYS) {
        const { status } = await call(documentTemplates, 'post', '/versions/:id/publish', { params: { id: (await versionsOf(key)).at(-1).id }, technicianId: admin.id });
        expect(status).toBe(200);
      }
      await down();
      expect(await counts()).toEqual(seeded);
    });

    test('a draft the office reworded keeps its words, up or down', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const [{ id }] = await versionsOf(AGREEMENT_KEY);
      await trx('document_template_versions').where({ id }).update({ body: 'Office wording' });
      await requiredTerms.up(trx);
      await requiredTerms.down(trx);
      expect((await versionsOf(AGREEMENT_KEY)).map((version) => version.body)).toEqual(['Office wording']);
      expect(warn).toHaveBeenCalledTimes(2);
      warn.mockRestore();
    });

    test('a Bora-Care document the office reworded gets no draft', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      await documentDrafts.down(trx);
      const { active_version_id: id } = await document(BORA_KEYS[0]);
      await trx('document_template_versions').where({ id }).update({ body: 'Office wording' });
      const before = (await versionsOf(BORA_KEYS[0])).length;
      await documentDrafts.up(trx);
      expect((await versionsOf(BORA_KEYS[0])).length).toBe(before);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });
  });
});
