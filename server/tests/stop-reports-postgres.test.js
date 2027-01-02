/**
 * One finished-visit text per stop (GATE_ONE_TEXT_PER_STOP), through the real completeScheduledService and
 * buildReportV1Data's records against a migrated, private Postgres. The SMS send is mocked; nothing real is sent.
 *
 * Wiring copied from finished-together-postgres.test.js.
 */
jest.mock('../models/marker-db', () => () => require('../models/db'));
jest.mock('../models/db', () => {
  const db = (table, ...args) => mockPg(table, ...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/weather-forecast', () => ({
  ...jest.requireActual('../services/weather-forecast'), getDailyRainOutlookBounded: jest.fn(async () => null),
}));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../services/service-report/application-conditions', () => ({ fetchApplicationConditions: jest.fn(async () => null) }));
jest.mock('../services/recap-visit-context', () => ({ buildRecapVisitContext: jest.fn(async () => '') }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true, channel: 'sms', providerMessageId: 'SM-fixture', sid: 'SM-fixture' })),
}));
jest.mock('../services/stripe', () => ({ chargeInvoiceWithSavedCard: jest.fn(),
  savedCardChargeSuppressesAlternateCollection: jest.fn(() => false),
  assertNoInvoiceChargeReconciliationPending: jest.fn(async () => {}),
  retrievePaymentIntent: jest.fn(async () => null),
  cancelPaymentIntent: jest.fn(async () => null),
}));
jest.mock('../services/feature-flags', () => ({ isUserFeatureEnabled: jest.fn(async () => false) }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => ({ suppressed: true })) }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUsers: jest.fn(async () => ({ sent: 0 })) }));
jest.mock('../services/admin-unread', () => ({ getUnreadCountForAdmin: jest.fn(async () => ({ count: 0, at: Date.now() })) }));
jest.mock('../services/customer-card', () => ({ ensureCardForCompletion: jest.fn(async () => {}) }));
jest.mock('../services/tree-shrub-assessment', () => ({
  ...jest.requireActual('../services/tree-shrub-assessment'),
  scoreAndStoreTreeShrubAssessment: jest.fn(async () => null),
}));
jest.mock('../services/referral-engine', () => ({ creditReferralOnFirstService: jest.fn(async () => {}) }));
jest.mock('../services/new-recurring-welcome-sms', () => ({
  isNewRecurringSignupCandidate: jest.fn(async () => false), sendNewRecurringWelcome: jest.fn(async () => {}),
}));
jest.mock('../services/account-membership-email', () => ({ sendMembershipStarted: jest.fn(async () => {}), sendMembershipRenewalReminder: jest.fn(async () => {}) }));
jest.mock('../services/tech-visit-notifications', () => ({ notifyTechVisitChange: jest.fn(async () => {}) }));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(), loadTemplateByKey: jest.fn(async () => null), activeSuppressionFor: jest.fn(async () => null),
}));
jest.mock('../services/review-request', () => ({ firstAskLockVisit: jest.fn(async () => null), reportTextAnchorForRecord: jest.fn(async () => null), reportTextAnchorForVisit: jest.fn(async () => null),
  enrollPostService: jest.fn(async () => ({ started: true })), completionReviewDelay: jest.fn(() => undefined),
  createInline: jest.fn(async () => ({ url: 'https://example.test/review-link', requestId: 'rr-fixture' })), markInlineDelivered: jest.fn(async () => {}),
}));


const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { PDFDocument } = require('pdf-lib');
const { wholeStopPdf } = require('../services/service-report/stop-pdf');
const { etDateString } = require('../utils/datetime-et');
const { randomUUID } = require('crypto');

// Verified private clone only. The literal `const SKIP = !process.env.DATABASE_URL` line is the marker the CI
// "DB-gated suites" step greps.
const SKIP = !process.env.DATABASE_URL;
const testUrl = process.env.DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  const localHost = ['localhost', '127.0.0.1'].includes(url.hostname);
  const ownedQA = localHost && url.pathname === '/waves_invoiced_fast_test';
  const ci = localHost && process.env.CI === 'true' && url.pathname === '/waves_test';
  if (!ownedQA && !ci) {
    throw new Error('Stop-reports Postgres tests require their own waves_invoiced_fast_test or CI\'s waves_test.');
  }
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(90000);


const { sendCustomerMessage } = require('../services/messaging/send-customer-message');

const today = etDateString(new Date());

async function catalogId(key, name) {
  const row = await mockPg('services').where({ service_key: key }).first('id')
    || (await mockPg('services').insert({ id: randomUUID(), name, service_key: key, is_active: true }).returning('id'))[0];
  return row.id;
}


const KINDS = {
  pest: ['pest_general_quarterly', 'Quarterly Pest Control Service'], lawn: ['lawn_care_quarterly', 'Quarterly Lawn Care Service'],
  shrub: ['tree_shrub_quarterly', 'Quarterly Tree & Shrub Care Service'], mosquito: ['mosquito_monthly', 'Monthly Mosquito Control Service'],
  rodent: ['rodent_bait_quarterly', 'Quarterly Rodent Bait Station Service'], wdo: ['wdo_inspection', 'WDO Inspection Service'],
};

async function seedStop(kinds, over = {}) {
  const f = { customerId: randomUUID(), techs: [randomUUID(), randomUUID()], ids: {} };
  await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Stop', phone: testPhone(),
    email: `${f.customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false });
  const homes = [];
  for (const line of ['100 Fixture Street', '200 Fixture Street']) {
    homes.push((await mockPg('customer_properties').insert({ customer_id: f.customerId, address_line1: line, city: 'Fixture City', zip: '34201', is_primary: line.startsWith('100') }).returning('id'))[0].id);
  }
  for (const id of f.techs) await mockPg('technicians').insert({ id, name: 'Fixture Technician', role: 'technician', active: true });
  for (const [i, kind] of kinds.entries()) {
    const { tech = 0, home = 0, price = 0, ...row } = over[kind] || {};
    f.ids[kind] = randomUUID();
    await mockPg('scheduled_services').insert({ id: f.ids[kind], customer_id: f.customerId, property_id: homes[home], technician_id: f.techs[tech],
      service_id: await catalogId(...KINDS[kind]), service_type: KINDS[kind][1], scheduled_date: today, window_start: `${String(9 + i).padStart(2, '0')}:00`, window_end: `${10 + i}:00`,
      status: 'confirmed', estimated_duration_minutes: 30, estimated_price: price, create_invoice_on_complete: price > 0, ...row });
  }
  return f;
}

async function cleanup(f) {
  const mine = { customer_id: f.customerId };
  const records = await mockPg('service_records').where(mine).pluck('id');
  const drop = (query) => query.del().catch(() => {});
  await drop(mockPg('service_report_deliveries').whereIn('service_record_id', records));
  await drop(mockPg('service_activity_scores').where(mine));
  await drop(mockPg('service_products').whereIn('service_record_id', records));
  await drop(mockPg('service_completion_attempts').whereIn('service_id', Object.values(f.ids)));
  for (const table of ['invoices', 'service_records', 'scheduled_services', 'customer_properties']) await drop(mockPg(table).where(mine));
  await drop(mockPg('technicians').whereIn('id', f.techs));
  await drop(mockPg('customers').where({ id: f.customerId }));
}

const complete = (serviceId, techId, body) => require('../services/complete-scheduled-service').completeScheduledService({
  serviceId, idempotencyKey: randomUUID(), actor: { techRole: 'admin', technicianId: techId, technician: null },
  body: { visitOutcome: 'completed', products: [], areasServiced: ['Outside'], sendCompletionSms: true, requestReview: false, ...body },
});
const recordOf = (visitId) => mockPg('service_records').where({ scheduled_service_id: visitId }).first();
const texts = () => sendCustomerMessage.mock.calls.filter(([m]) => m.purpose === 'service_completion').map(([m]) => m.appointmentId);

postgres('two or more services finished at one stop', () => {
  const { joinStop, otherServices, sameStopPayload } = require('../services/stop-reports');
  beforeAll(() => {
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    mockPg = knex({ client: 'pg', connection: testUrl, pool: { min: 0, max: 6 } });
  });
  beforeEach(() => { process.env.GATE_ONE_TEXT_PER_STOP = 'true'; sendCustomerMessage.mockClear(); });
  afterAll(async () => { delete process.env.GATE_ONE_TEXT_PER_STOP; if (mockPg) await mockPg.destroy(); });

  async function withStop(kinds, over, fn) {
    const f = await seedStop(kinds, over);
    try { return await fn(f); } finally { await cleanup(f); }
  }
  const finish = async (f, kind, body = {}) => {
    const out = await complete(f.ids[kind], f.techs[0], { technicianNotes: `Finished the ${kind} visit.`, ...(kind === 'mosquito' ? { areasServiced: [] } : {}), ...body });
    expect({ kind, status: out.status, error: out.status === 200 ? undefined : out.body }).toEqual({ kind, status: 200, error: undefined });
    return out;
  };
  const listed = async (f, kind) => (await otherServices(await recordOf(f.ids[kind]), mockPg)).map(({ name, reportPath }) => [name, reportPath]);
  const linkTo = async (f, kind) => [KINDS[kind][1], `/report/${(await recordOf(f.ids[kind])).report_view_token}`];

  test('three services: the first sends the one text, and every report lists the other two', () => withStop(['pest', 'lawn', 'mosquito'], {}, async (f) => {
    await finish(f, 'pest');
    expect(await listed(f, 'pest')).toEqual([[KINDS.lawn[1], null], [KINDS.mosquito[1], null]]);
    await finish(f, 'lawn');
    await finish(f, 'mosquito');
    expect(texts()).toEqual([f.ids.pest]);
    expect(await listed(f, 'pest')).toEqual([await linkTo(f, 'lawn'), await linkTo(f, 'mosquito')]);
    expect(await listed(f, 'mosquito')).toEqual([await linkTo(f, 'pest'), await linkTo(f, 'lawn')]);
    // The gate goes off: the reports nobody else was told about stay listed.
    delete process.env.GATE_ONE_TEXT_PER_STOP;
    expect(await listed(f, 'pest')).toEqual([await linkTo(f, 'lawn'), await linkTo(f, 'mosquito')]);
    expect(await listed(f, 'mosquito')).toEqual([await linkTo(f, 'pest'), await linkTo(f, 'lawn')]);
  }));

  test('the report payload carries the list only for the customer, and only when there is one', () => withStop(['pest', 'lawn'], {}, async (f) => {
    await finish(f, 'pest');
    const record = await recordOf(f.ids.pest);
    expect(await sameStopPayload(record, {}, mockPg)).toEqual({ sameStopServices: [{ name: KINDS.lawn[1], reportPath: null }] });
    expect(await sameStopPayload(record, { internalOnly: true }, mockPg)).toEqual({});
    await mockPg('scheduled_services').where({ id: f.ids.lawn }).update({ status: 'cancelled' });
    expect(await sameStopPayload(record, {}, mockPg)).toEqual({});
  }));

  describe('one report for the stop (GATE_ONE_REPORT_PER_STOP), through the real report route', () => {
    let server;
    beforeAll(() => {
      const app = require('express')();
      app.use(require('express').json());
      app.use('/api/reports', require('../routes/reports-public'));
      server = app.listen(0);
    });
    afterEach(() => { delete process.env.GATE_ONE_REPORT_PER_STOP; });
    afterAll(() => new Promise((resolve) => { server.close(resolve); }));
    const open = async (f, kind, mode = 'live') => {
      const { report_view_token: token } = await recordOf(f.ids[kind]);
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/reports/${token}/data?mode=${mode}`);
      expect(res.status).toBe(200);
      return res.json();
    };
    const note = (kind) => `WHAT WE DID\n\nWe finished the ${kind} work.\n\nWHAT WE FOUND\n\nThe ${kind} area looked good.`;
    const said = (kind) => `We finished the ${kind} work. The ${kind} area looked good.`;

    test('either link opens the whole stop, the open job stays listed, and both reports count as seen', () => withStop(['pest', 'lawn', 'mosquito'], {}, async (f) => {
      await finish(f, 'pest', { technicianNotes: note('pest') });
      await finish(f, 'lawn', { technicianNotes: note('lawn') });
      const before = await open(f, 'pest');
      expect(before.stopReport).toBeUndefined();
      await mockPg('service_records').where({ customer_id: f.customerId }).update({ report_viewed_at: null });
      process.env.GATE_ONE_REPORT_PER_STOP = 'true';
      const fromPest = await open(f, 'pest');
      expect(fromPest.stopReport.paragraph.map(({ text }) => text).join(' ')).toBe(`${said('pest')} ${said('lawn')}`);
      expect(fromPest.stopReport.parts.map(({ name, data }) => [name, data.serviceLine, data.stopPart])).toEqual([[KINDS.lawn[1], 'lawn', true]]);
      expect(fromPest.sameStopServices).toEqual([{ name: KINDS.mosquito[1], reportPath: null }]);
      // Nothing a part carries says its words a second time.
      expect(JSON.stringify(fromPest.stopReport.parts)).not.toContain('We finished the lawn work');
      expect((await open(f, 'lawn')).stopReport.parts.map(({ name }) => name)).toEqual([KINDS.pest[1]]);
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      expect(await mockPg('service_records').where({ customer_id: f.customerId }).whereNull('report_viewed_at')).toHaveLength(0);
      // The PDF keeps one file per service, each without titles; only the download is joined.
      const pdf = await open(f, 'pest', 'pdf');
      expect(pdf.stopReport).toBeUndefined();
      expect(pdf.writerRules).toMatch(/-plain$/);
      expect((pdf.reportSections || []).every(({ title }) => title === null)).toBe(true);
    }));

    test('the download has every finished service, and a held one is never in it', () => withStop(['pest', 'lawn', 'mosquito'], {}, async (f) => {
      for (const kind of ['pest', 'lawn', 'mosquito']) await finish(f, kind, { technicianNotes: note(kind) });
      const held = await recordOf(f.ids.mosquito);
      const pagesOf = async (count) => { const doc = await PDFDocument.create(); for (let i = 0; i < count; i += 1) doc.addPage(); return Buffer.from(await doc.save()); };
      const render = jest.fn(async () => ({ pdf: await pagesOf(2) }));
      const own = await pagesOf(1);
      const deps = { conn: mockPg, render, load: (where) => mockPg('service_records').where(where).first(), held: async ({ id }) => id === held.id };
      const record = await recordOf(f.ids.pest);
      expect(await wholeStopPdf(own, record, deps)).toBe(own);
      process.env.GATE_ONE_REPORT_PER_STOP = 'true';
      expect((await PDFDocument.load(await wholeStopPdf(own, record, deps))).getPageCount()).toBe(3);
      expect(render.mock.calls.map(([id]) => id)).toEqual([(await recordOf(f.ids.lawn)).id]);
      render.mockRejectedValue(new Error('fixture'));
      expect(await wholeStopPdf(own, record, deps)).toBe(own);
    }));

    test('Ask Waves answers re-entry for every service of the stop, and for one with the switch off', () => withStop(['pest', 'lawn'], {}, async (f) => {
      await finish(f, 'pest', { technicianNotes: note('pest') });
      await finish(f, 'lawn', { technicianNotes: note('lawn') });
      const { report_view_token: token } = await recordOf(f.ids.pest);
      const ask = async () => (await (await fetch(`http://127.0.0.1:${server.address().port}/api/reports/${token}/ask`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'What did you apply today?' }),
      })).json()).answer;
      const alone = await ask();
      expect(alone).not.toContain(KINDS.lawn[1]);
      process.env.GATE_ONE_REPORT_PER_STOP = 'true';
      const both = await ask();
      expect(both).toBe(alone); // No product was recorded, so both services say the same: it is said once.
    }));

    test('a report held from the customer never joins', () => withStop(['pest', 'lawn'], {}, async (f) => {
      await finish(f, 'pest', { technicianNotes: note('pest') });
      await finish(f, 'lawn', { technicianNotes: note('lawn') });
      await mockPg('service_records').where({ scheduled_service_id: f.ids.lawn })
        .update({ structured_notes: mockPg.raw("structured_notes::jsonb || '{\"typedReportDelivery\":\"internal_only\"}'::jsonb") });
      process.env.GATE_ONE_REPORT_PER_STOP = 'true';
      const page = await open(f, 'pest');
      expect(page.stopReport).toBeUndefined();
      expect(JSON.stringify(page)).not.toContain('lawn work');
    }));
  });

  test('any service can be the first', () => withStop(['pest', 'lawn'], {}, async (f) => {
    await finish(f, 'lawn');
    await finish(f, 'pest');
    expect(texts()).toEqual([f.ids.lawn]);
  }));

  test('gate off: every service sends its text and lists nothing', () => withStop(['pest', 'lawn'], {}, async (f) => {
    delete process.env.GATE_ONE_TEXT_PER_STOP;
    await finish(f, 'pest');
    await finish(f, 'lawn');
    expect(texts()).toEqual([f.ids.pest, f.ids.lawn]);
    expect(await listed(f, 'pest')).toEqual([]);
  }));

  test('a later bill that needs its pay link still sends its own text, and the report is still listed', () => withStop(['pest', 'lawn'], { lawn: { price: 89 } }, async (f) => {
    await finish(f, 'pest');
    await finish(f, 'lawn');
    expect(await mockPg('invoices').where({ customer_id: f.customerId })).toHaveLength(1);
    expect(texts()).toEqual([f.ids.pest, f.ids.lawn]);
    expect(await listed(f, 'pest')).toEqual([await linkTo(f, 'lawn')]);
  }));

  test('finished out of order with a pay link text in between: every report stays linked after the gate goes off', () => withStop(['lawn', 'pest', 'mosquito'], { lawn: { price: 89 } }, async (f) => {
    await finish(f, 'pest');
    await finish(f, 'lawn');
    await finish(f, 'mosquito');
    expect(texts()).toEqual([f.ids.pest, f.ids.lawn]);
    delete process.env.GATE_ONE_TEXT_PER_STOP;
    expect(await listed(f, 'pest')).toEqual([await linkTo(f, 'lawn'), await linkTo(f, 'mosquito')]);
    expect(await listed(f, 'lawn')).toEqual([await linkTo(f, 'pest'), await linkTo(f, 'mosquito')]);
    expect(await listed(f, 'mosquito')).toEqual([await linkTo(f, 'lawn'), await linkTo(f, 'pest')]);
  }));

  test('a later service with no report link is never quiet, so its missing link still stops the closeout for a retry', () => withStop(['pest', 'lawn'], {}, async (f) => {
    await finish(f, 'pest');
    delete process.env.GATE_ONE_TEXT_PER_STOP;
    await finish(f, 'lawn');
    process.env.GATE_ONE_TEXT_PER_STOP = 'true';
    const covered = async () => {
      const record = await recordOf(f.ids.lawn);
      return joinStop({ record, notes: record.structured_notes, payLinkOwed: false, alreadyTold: false }, mockPg);
    };
    const { report_view_token: token } = await recordOf(f.ids.lawn);
    await mockPg('service_records').where({ scheduled_service_id: f.ids.lawn }).update({ report_view_token: null });
    expect(await covered()).toBe(false);
    expect((await recordOf(f.ids.lawn)).structured_notes.stopTextOnServiceRecordId).toBeUndefined();
    await mockPg('service_records').where({ scheduled_service_id: f.ids.lawn }).update({ report_view_token: token });
    expect(await covered()).toBe(true);
  }));

  test('no text went out for the first service: the second still sends its own', () => withStop(['pest', 'lawn'], {}, async (f) => {
    await finish(f, 'pest', { sendCompletionSms: false });
    await finish(f, 'lawn');
    expect(texts()).toEqual([f.ids.lawn]);
  }));

  test.each([
    ['another technician', { lawn: { tech: 1 } }],
    ['another address', { lawn: { home: 1 } }],
    ['a free re-service', { lawn: { is_callback: true } }],
  ])('%s keeps its own text and is not listed', (_label, over) => withStop(['pest', 'lawn'], over, async (f) => {
    await finish(f, 'pest');
    expect(await listed(f, 'pest')).toEqual([]);
    await finish(f, 'lawn');
    expect(texts()).toEqual([f.ids.pest, f.ids.lawn]);
  }));

  test('a visit the customer declined sends its own text and is not listed', () => withStop(['pest', 'lawn'], {}, async (f) => {
    await finish(f, 'pest');
    await finish(f, 'lawn', { visitOutcome: 'customer_declined' });
    expect(texts()).toEqual([f.ids.pest, f.ids.lawn]);
    expect(await listed(f, 'pest')).toEqual([]);
  }));

  test('a cancelled visit, a WDO inspection and a report kept from the customer are never listed', () => withStop(['pest', 'lawn', 'shrub', 'wdo'], { shrub: { status: 'cancelled' } }, async (f) => {
    await finish(f, 'pest');
    expect(await listed(f, 'pest')).toEqual([[KINDS.lawn[1], null]]);
    await finish(f, 'lawn');
    await mockPg('service_records').where({ scheduled_service_id: f.ids.lawn })
      .update({ structured_notes: mockPg.raw("structured_notes::jsonb || '{\"typedReportDelivery\":\"internal_only\"}'::jsonb") });
    expect(await listed(f, 'pest')).toEqual([]);
  }));
});

describe('which services share a stop\'s text', () => {
  const { sharesText } = require('../services/stop-reports');
  test.each([
    ['pest_general_quarterly', true], ['pest_initial_cleanout', true], ['german_roach_initial', true], ['lawn_care_6week', true], ['plugging', true],
    ['tree_shrub_program', true], ['palm_injection', true], ['mosquito_misting_service', true], ['termite_active_bait_quarterly', true], ['termite_trenching', true],
    ['foam_recurring', true], ['bora_care', true], ['rodent_bait_quarterly', true], ['rodent_trapping_followup', true], ['rodent_exclusion_only', true], ['bed_bug_treatment', true],
    ['wdo_inspection', false], ['termite_pretreatment', false], ['termite_slab_pretreat', false], ['pest_re_service', false], ['lawn_re_service', false], ['lawn_inspection', false],
    ['pest_inspection', false], ['honey_bee_removal', false], ['wildlife_trapping', false], ['waveguard_membership', false], ['termite_bond_1yr', false],
    ['termite_installation_setup', false], ['rodent_bait_setup', false], ['rodent_guarantee', false], [null, false],
  ])('%s: %s', (service_key, shares) => { expect(sharesText({ service_key })).toBe(shares); });
});
