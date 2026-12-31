const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/twilio-numbers', () => ({ isInternalNumber: () => false, isOwnedNumber: () => false }));
const { _test: { findReusableCallLead, extractedNameMatchesCustomer, leadPrimaryService } } = require('../services/call-recording-processor');
const { repeatCallLeadId, repeatCallServices, fileSurnameCard, closeFormerLeadSurnameCard } = require('../services/repeat-call-lead');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('caller identity lookup on PostgreSQL', () => {
  let database; let trx;
  const phone = '+19415550101';
  beforeAll(() => { database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } }); });
  beforeEach(async () => {
    trx = await database.transaction();
    await trx.raw('CREATE TEMP TABLE leads ON COMMIT DROP AS SELECT * FROM public.leads WITH NO DATA');
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });
  const lead = (first_name, minutesAgo, extra = {}) => ({ id: randomUUID(), first_name, last_name: 'Example', phone,
    status: 'new', created_at: new Date(Date.now() - minutesAgo * 60000), ...extra });
  const lookup = (firstName, extra = {}) => findReusableCallLead(trx, { phone, firstName, lastName: 'Example', workableUnnamedLead: true, ...extra });

  test('a matching older spelling is eligible behind a conflicting newest lead', async () => {
    const older = lead('Jason', 10);
    await trx('leads').insert([older, lead('Aisha', 1)]);
    const result = await lookup('Jayson');
    expect(result.lead?.id).toBe(older.id);
    expect(extractedNameMatchesCustomer({ first_name: 'Jayson', last_name: 'Example' }, result.lead)).toBe(true);
  });
  test('an internal insertion leaves distinct shared-phone callers separate', async () => {
    const other = lead('Alisha', 1);
    await trx('leads').insert(other);
    expect(await lookup('Aisha')).toMatchObject({ lead: null, phoneNameConflictLeadId: other.id });
    expect(extractedNameMatchesCustomer({ first_name: 'Aisha', last_name: 'Example' }, other)).toBe(false);
  });
  test('a voicemail lead is reused when the callback transcript spells the first name with the other letter', async () => {
    const voicemail = lead('Erik', 10);
    await trx('leads').insert([voicemail, lead('Aisha', 1)]);
    const result = await lookup('Eric');
    expect(result).toMatchObject({ matchedVia: 'phone' });
    expect(result.lead?.id).toBe(voicemail.id);
    expect(extractedNameMatchesCustomer({ first_name: 'Eric', last_name: 'Example' }, result.lead)).toBe(true);
  });
  test('a listed pair leaves a different name on the same phone and surname separate', async () => {
    const other = lead('Erica', 1);
    await trx('leads').insert(other);
    expect(await lookup('Erik')).toMatchObject({ lead: null, phoneNameConflictLeadId: other.id });
  });
  describe('a repeat call heard with another surname (owner 2026-12-30)', () => {
    const roach = 'Cockroach Treatment Service';
    const open = (extra = {}) => lead('Nora', 6, { last_name: 'Dell', status: 'contacted', service_interest: roach, ...extra });
    const again = (extra = {}) => lookup('Nora', { lastName: 'Tell', services: [roach], ...extra });
    test.each([
      ['the same service', {}],
      ['the same first service with another added', { service_interest: `${roach} + Lawn Care Service` }],
    ])('joins the open lead for %s', async (_name, extra) => {
      const first = open(extra);
      await trx('leads').insert(first);
      expect(await again()).toMatchObject({ lead: { id: first.id, last_name: 'Dell' }, matchedVia: 'phone' });
    });
    test.each([
      ['another service', { service_interest: 'Lawn Care Service' }],
      ['no service on the lead', { service_interest: null }],
      ['another first name', { first_name: 'Marco' }],
      ['a won lead', { status: 'won', converted_at: new Date() }],
      ['a lost lead', { status: 'lost' }],
      ['another customer', { customer_id: randomUUID() }],
    ])('stays separate for %s', async (_name, extra) => {
      await trx('leads').insert(open(extra));
      expect((await again({ workableUnnamedLead: false, customerId: randomUUID() })).lead).toBeNull();
    });
    test('stays separate when the call names no service', async () => {
      await trx('leads').insert(open());
      expect((await again({ services: [] })).lead).toBeNull();
    });
    test.each(['other', 'Unknown', 'other + Lawn Care Service'])('stays separate when both name only a placeholder: %s', async (label) => {
      await trx('leads').insert(open({ service_interest: label }));
      expect((await again({ services: ['other', 'unknown'] })).lead).toBeNull();
    });
    test('stays separate when two open leads both fit', async () => {
      await trx('leads').insert([open(), open({ last_name: 'Cruz' })]);
      expect((await again()).lead).toBeNull();
    });
    test('an exact surname still wins over a newer respelled one', async () => {
      const exact = lead('Nora', 60, { last_name: 'Tell', service_interest: roach });
      await trx('leads').insert([exact, open()]);
      expect((await again()).lead?.id).toBe(exact.id);
    });
    test('an older exact match parked as unresponsive still wins over a newer respelled lead', async () => {
      const parked = lead('Nora', 60, { last_name: 'Tell', status: 'unresponsive', service_interest: roach });
      await trx('leads').insert([parked, open()]);
      expect((await again()).lead?.id).toBe(parked.id);
    });
    test('asked again before the write, a second open lead for that first name ends the match', async () => {
      const first = open();
      const ask = () => repeatCallLeadId(trx, { phone, firstName: 'Nora', lastName: 'Tell', services: [roach] });
      await trx('leads').insert(first);
      expect(await ask()).toBe(first.id);
      await trx('leads').insert(open({ last_name: 'Cruz' }));
      expect(await ask()).toBeNull();
    });
    test('a catalog name with a plus sign is one service, not its first word', async () => {
      const first = open({ service_interest: 'Lawn + Tree & Shrub' });
      await trx('leads').insert(first);
      expect((await again({ services: ['Lawn'] })).lead).toBeNull();
      expect((await again({ services: ['Lawn + Tree & Shrub'] })).lead?.id).toBe(first.id);
    });
    test('the service compared is the one the lead writer saves, not the coarse category', async () => {
      const service = leadPrimaryService({ matched_service: 'Rodent Control' }, { service_request: { primary_service_category: 'exclusion' } });
      expect(service).toBe('Rodent Exclusion');
      const first = open({ service_interest: service });
      await trx('leads').insert(first);
      expect((await again({ services: [service] })).lead?.id).toBe(first.id);
      expect((await again({ services: ['Rodent Control'] })).lead).toBeNull();
    });
  });
  test('a repeat call still joins after the recurring rule renamed the first call\u2019s service', async () => {
    const services = repeatCallServices({ matched_service: 'General Pest Control' }, 'General Pest Control',
      (view) => ({ ...view, matched_service: 'Quarterly Pest Control', specific_service_name: 'Quarterly Pest Control' }));
    expect(services).toEqual(['General Pest Control', 'Quarterly Pest Control']);
    expect(repeatCallServices({}, null, (view) => view)).toEqual([]);
    const first = lead('Nora', 6, { last_name: 'Dell', service_interest: 'Quarterly Pest Control' });
    await trx('leads').insert(first);
    expect((await lookup('Nora', { lastName: 'Tell', services })).lead?.id).toBe(first.id);
  });
  describe('the Needs Review card for a surname heard two ways', () => {
    const callId = randomUUID(); const procToken = randomUUID(); const savedLead = { id: randomUUID(), last_name: 'Dell' };
    const cards = () => trx('triage_items').where({ call_log_id: callId, reason_code: 'last_name_heard_differently' });
    const file = (extra = {}) => fileSurnameCard(trx, { reasons: ['last_name_heard_differently'], written: true, callLogId: callId, procToken,
      lead: savedLead, extracted: { first_name: 'Nora', last_name: 'tell' }, extraction: null, ...extra });
    beforeEach(async () => {
      await trx.raw('CREATE TEMP TABLE triage_items (LIKE public.triage_items INCLUDING ALL) ON COMMIT DROP');
      await trx.raw('CREATE TEMP TABLE call_log ON COMMIT DROP AS SELECT * FROM public.call_log WITH NO DATA');
      await trx('call_log').insert({ id: callId, processing_token: procToken });
    });
    test('one open advisory card, however often the call is processed', async () => {
      expect(await file()).toEqual(['last_name_heard_differently']);
      expect(await file()).toEqual(['last_name_heard_differently']);
      const [card, ...more] = await cards();
      expect(more).toEqual([]);
      expect(card).toMatchObject({ status: 'open', severity: 'advisory', category: 'name_review',
        payload: { heard_last_name: 'Tell', lead_last_name: 'Dell' } });
    });
    test('a surname a person settled is not asked again, another one is', async () => {
      await file();
      await cards().update({ status: 'resolved', resolution_source: 'human' });
      expect(await file()).toEqual([]);
      expect(await file({ extracted: { last_name: 'Bell' } })).toEqual(['last_name_heard_differently']);
      expect(await cards().where({ status: 'open' })).toHaveLength(1);
    });
    test.each([
      ['another lead', { id: randomUUID(), last_name: 'Dell' }],
      ['another surname saved on the lead', { ...savedLead, last_name: 'Cruz' }],
    ])('a settled answer does not cover %s', async (_name, other) => {
      await file();
      await cards().update({ status: 'resolved', resolution_source: 'human' });
      expect(await file({ lead: other })).toEqual(['last_name_heard_differently']);
      expect(await cards().where({ status: 'open' })).toHaveLength(1);
    });
    test('moving the call to another lead closes the former lead\u2019s card, and only that one', async () => {
      const moved = (extra) => closeFormerLeadSurnameCard(trx, { callLogId: callId, procToken, formerLeadId: savedLead.id, leadId: randomUUID(), ...extra });
      await file();
      await moved({ leadId: savedLead.id });
      await moved({ formerLeadId: null });
      await moved({ formerLeadId: randomUUID() });
      expect(await cards().where({ status: 'open' })).toHaveLength(1);
      await moved();
      expect(await cards()).toMatchObject([{ status: 'resolved', resolution_source: 'auto' }]);
    });
    test('a card that cannot be saved fails the pass for a retry, without the names in the error', async () => {
      await trx.raw("ALTER TABLE triage_items ADD CONSTRAINT refuse CHECK (reason_code <> 'last_name_heard_differently')");
      const failed = await file().catch((err) => err);
      expect(failed).toMatchObject({ abortProcessing: true, message: 'surname card not saved: 23514' });
    });
    test('a reprocess refreshes an open card, and leaves one being worked on alone', async () => {
      await file();
      await file({ extracted: { last_name: 'Bell' } });
      expect((await cards()).map((c) => c.payload.heard_last_name)).toEqual(['Bell']);
      await cards().update({ status: 'in_progress' });
      await file({ extracted: { last_name: 'Tell' } });
      expect((await cards()).map((c) => c.payload.heard_last_name)).toEqual(['Bell']);
    });
    test('hearing the lead\u2019s own surname closes an open card; hearing none leaves it', async () => {
      await file();
      expect(await file({ reasons: [], extracted: { last_name: '' } })).toEqual([]);
      expect(await cards().where({ status: 'open' })).toHaveLength(1);
      expect(await file({ reasons: [], extracted: { last_name: 'Dell' } })).toEqual([]);
      expect(await cards()).toMatchObject([{ status: 'resolved', resolution_source: 'auto' }]);
      expect(await trx('call_log').where({ id: callId }).first('review_status')).toEqual({ review_status: 'resolved' });
    });
    test.each([
      ['the lead write did not land', { written: false }],
      ['the surname agrees', { reasons: [], extracted: { last_name: 'Dell' } }],
      ['another pass took the call over', { procToken: randomUUID() }],
    ])('no card when %s', async (_name, extra) => {
      expect(await file(extra)).toEqual([]);
      expect(await cards()).toEqual([]);
    });
  });
  test('spelling support cannot override surname or ownership conflicts', async () => {
    await trx('leads').insert([lead('Jason', 1, { last_name: 'Different' }), lead('Jason', 5, { customer_id: randomUUID() })]);
    expect((await lookup('Jayson', { unclaimedOnly: true })).lead).toBeNull();
  });
});
