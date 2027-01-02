/**
 * One report email per stop (GATE_ONE_REPORT_EMAIL_PER_STOP), through the real delivery queue, sender and template
 * library against a migrated, private Postgres. Only the PDF render, the report body and the email provider are mocked.
 */
jest.mock('../models/marker-db', () => () => require('../models/db'));
jest.mock('../models/db', () => {
  const db = (table, ...args) => mockPg(table, ...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/sendgrid-mail', () => ({
  ...jest.requireActual('../services/sendgrid-mail'), isConfigured: jest.fn(() => true), serviceGroupId: jest.fn(() => 123), sendOne: jest.fn(),
}));
jest.mock('../services/service-report/pdf-queue', () => ({ enqueuePdfRenderRetry: jest.fn(async () => {}), getOrRenderServiceReportPdf: jest.fn() }));
jest.mock('../services/service-report/failure-alerts', () => ({ alertServiceReportDeliveryFailed: jest.fn(async () => {}) }));
jest.mock('../services/service-report/report-data', () => ({ ...jest.requireActual('../services/service-report/report-data'), buildReportV1Data: jest.fn() }));
jest.mock('../services/service-report/dynamic-context', () => ({
  ...jest.requireActual('../services/service-report/dynamic-context'), buildServiceReportDynamicContext: jest.fn(),
}));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { PDFDocument } = require('pdf-lib');
const { randomUUID } = require('crypto');
const { etDateString } = require('../utils/datetime-et');
const sendgrid = require('../services/sendgrid-mail');
const { getOrRenderServiceReportPdf } = require('../services/service-report/pdf-queue');
const { buildReportV1Data } = require('../services/service-report/report-data');
const { buildServiceReportDynamicContext } = require('../services/service-report/dynamic-context');
const { enqueueServiceReportV1EmailDelivery, processDueServiceReportDeliveries } = require('../services/service-report/delivery-queue');

// Verified private clone only. The literal `const SKIP = !process.env.DATABASE_URL` line is the marker the CI
// "DB-gated suites" step greps.
const SKIP = !process.env.DATABASE_URL;
const testUrl = process.env.DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  const localHost = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!localHost || !(url.pathname === '/waves_invoiced_fast_test' || (process.env.CI === 'true' && url.pathname === '/waves_test'))) {
    throw new Error('Stop-email Postgres tests require their own waves_invoiced_fast_test or CI\'s waves_test.');
  }
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(60000);

const GATE = 'GATE_ONE_REPORT_EMAIL_PER_STOP';
const today = etDateString(new Date());
const minutesAgo = (n) => new Date(Date.now() - n * 60000);
const KINDS = {
  pest: ['pest_general_quarterly', 'Quarterly Pest Control Service', 'pest', 'Inside is ready once dry.'],
  mosquito: ['mosquito_monthly', 'Monthly Mosquito Control Service', 'mosquito', 'Keep people and pets off the yard until it is dry.'],
  shrub: ['tree_shrub_quarterly', 'Quarterly Tree & Shrub Care Service', 'tree_shrub', 'Keep people and pets off the beds until they are dry.'],
  wdo: ['wdo_inspection', 'WDO Inspection Service', 'termite', 'No wait.'],
};
let kindOf;

async function seed(kinds) {
  const f = { customerId: randomUUID(), tech: randomUUID(), visits: {}, records: {}, email: `${randomUUID()}@example.invalid` };
  await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Stop', phone: testPhone(), email: f.email, property_type: 'residential' });
  await mockPg('technicians').insert({ id: f.tech, name: 'Fixture Technician', role: 'technician', active: true });
  const [home] = await mockPg('customer_properties').insert({ customer_id: f.customerId, address_line1: '100 Fixture Street', city: 'Fixture City', zip: '34201', is_primary: true }).returning('id');
  for (const [i, kind] of kinds.entries()) {
    const [key, name] = KINDS[kind];
    const service = await mockPg('services').where({ service_key: key }).first('id')
      || (await mockPg('services').insert({ id: randomUUID(), name, service_key: key, is_active: true }).returning('id'))[0];
    f.visits[kind] = randomUUID();
    await mockPg('scheduled_services').insert({ id: f.visits[kind], customer_id: f.customerId, property_id: home.id, technician_id: f.tech, service_id: service.id,
      service_type: name, scheduled_date: today, window_start: `${9 + i}:00`, window_end: `${10 + i}:00`, status: 'confirmed', estimated_duration_minutes: 30 });
  }
  return f;
}
/** The visit is finished and its report email queued `ago` minutes before now. */
async function finish(f, kind, ago = 0, over = {}) {
  await mockPg('scheduled_services').where({ id: f.visits[kind] }).update({ status: 'completed' });
  const id = randomUUID();
  await mockPg('service_records').insert({ id, customer_id: f.customerId, technician_id: f.tech, scheduled_service_id: f.visits[kind], service_date: today, status: 'completed',
    service_type: KINDS[kind][1], service_line: KINDS[kind][2], report_template_version: 'service_report_v1', report_view_token: randomUUID().replace(/-/g, ''),
    structured_notes: JSON.stringify({ visitOutcome: 'completed' }) });
  f.records[kind] = id;
  kindOf.set(id, kind);
  await enqueueServiceReportV1EmailDelivery({ serviceRecordId: id, customerId: f.customerId });
  await mockPg('service_report_deliveries').where({ service_record_id: id }).update({ created_at: minutesAgo(ago), next_attempt_at: minutesAgo(ago), ...over });
}
async function cleanup(f) {
  const mine = { customer_id: f.customerId };
  await mockPg('email_messages').where({ recipient_id: f.customerId }).del();
  await mockPg('service_report_deliveries').where(mine).del();
  for (const table of ['service_records', 'scheduled_services', 'customer_properties']) await mockPg(table).where(mine).del();
  await mockPg('technicians').where({ id: f.tech }).del();
  await mockPg('customers').where({ id: f.customerId }).del();
}
const run = (later = 0) => processDueServiceReportDeliveries({ now: new Date(Date.now() + 1000 + later * 60000) });
const sent = () => sendgrid.sendOne.mock.calls.map(([m]) => m);
const statuses = async (f) => Object.fromEntries(await Promise.all(Object.entries(f.records).map(async ([kind, id]) => [kind, (await mockPg('service_report_deliveries').where({ service_record_id: id }).first('status')).status])));
const label = (kind) => KINDS[kind][1];
/** Which services an email speaks for, by their own instructions. */
const kindsIn = (email) => Object.keys(KINDS).filter((kind) => email.text.includes(KINDS[kind][3]));

postgres('the report emails of one stop', () => {
  beforeAll(() => { mockPg = knex({ client: 'pg', connection: testUrl, pool: { min: 0, max: 6 } }); });
  beforeEach(() => {
    process.env[GATE] = 'true';
    kindOf = new Map();
    let n = 0;
    sendgrid.sendOne.mockReset().mockImplementation(async () => ({ messageId: `fixture-${n += 1}` }));
    getOrRenderServiceReportPdf.mockReset().mockImplementation(async (id) => ({ pdf: Buffer.from(`pdf ${kindOf.get(id)}`) }));
    buildReportV1Data.mockReset().mockImplementation(async (service) => ({ customerName: 'Fixture Stop', customerFirstName: 'Fixture', serviceDate: today, serviceType: service.service_type,
      serviceDisplayName: service.service_type, technicianName: 'Fixture Technician', cityState: 'Fixture City, FL', visitOutcome: 'completed', findings: [], applications: [{}, {}], advisory: {}, metrics: [] }));
    buildServiceReportDynamicContext.mockReset().mockImplementation(async ({ recordId }) => ({ reentry: { customerSummary: KINDS[kindOf.get(recordId)][3] } }));
  });
  afterEach(() => { delete process.env.GATE_ONE_REPORT_PER_STOP; });
  afterAll(async () => { delete process.env[GATE]; if (mockPg) await mockPg.destroy(); });

  const withStop = async (kinds, fn) => {
    const f = await seed(kinds);
    try { return await fn(f); } finally { await cleanup(f); }
  };

  test('waits while a service is open, then one email has every service\'s instructions, link and PDF', () => withStop(['pest', 'mosquito', 'shrub'], async (f) => {
    await finish(f, 'pest', 20);
    await finish(f, 'mosquito', 5);
    await run();
    expect(sent()).toHaveLength(0);
    expect(await statuses(f)).toEqual({ pest: 'queued', mosquito: 'queued' });
    await finish(f, 'shrub');
    await run();
    expect(sent()).toHaveLength(1);
    const [email] = sent();
    expect(email.to).toBe(f.email);
    expect(email.subject).toContain('3 service reports');
    for (const kind of ['pest', 'mosquito', 'shrub']) {
      const { report_view_token: token } = await mockPg('service_records').where({ id: f.records[kind] }).first();
      expect(email.text).toContain(KINDS[kind][3]);
      expect(email.text).toContain(`/report/${token}`);
    }
    expect(email.html).toContain('Tree &amp; Shrub');
    expect(email.attachments.map((file) => [Buffer.from(file.content, 'base64').toString(), file.filename])).toEqual([
      ['pdf pest', `waves-service-report-${today}-quarterly-pest-control-service.pdf`],
      ['pdf mosquito', `waves-service-report-${today}-monthly-mosquito-control-service.pdf`],
      ['pdf shrub', `waves-service-report-${today}-quarterly-tree-shrub-care-service.pdf`],
    ]);
    expect(await statuses(f)).toEqual({ pest: 'sent', mosquito: 'sent', shrub: 'sent' });
    await run(90);
    expect(sent()).toHaveLength(1);
  }));

  test('60 minutes after the first one the finished ones go, and the last one sends its own', () => withStop(['pest', 'mosquito', 'shrub'], async (f) => {
    await finish(f, 'pest', 61);
    await finish(f, 'mosquito', 5);
    await run();
    expect(sent().map(kindsIn)).toEqual([['pest', 'mosquito']]);
    await finish(f, 'shrub');
    await run();
    expect(sent().map(kindsIn)).toEqual([['pest', 'mosquito'], ['shrub']]);
    expect(sent()[1].subject).toContain(label('shrub'));
  }));

  test('a contact who gets reports gets the one email too', () => withStop(['pest', 'mosquito'], async (f) => {
    await mockPg('customers').where({ id: f.customerId }).update({ service_contact_name: 'Fixture Tenant', service_contact_email: `tenant-${f.email}`, service_contact_phone: '+13055550123' });
    await finish(f, 'pest', 2);
    await finish(f, 'mosquito', 1);
    await run();
    expect(sent().map((email) => [email.to, kindsIn(email)]).sort()).toEqual([[f.email, ['pest', 'mosquito']], [`tenant-${f.email}`, ['pest', 'mosquito']]].sort());
  }));

  test('a service finished after the email went out does not wait for the last one', () => withStop(['pest', 'mosquito', 'shrub'], async (f) => {
    await finish(f, 'pest', 61);
    await run();
    await finish(f, 'mosquito');
    await run();
    expect(sent().map(kindsIn)).toEqual([['pest'], ['mosquito']]);
  }));

  test('a stop past the run limit is claimed whole, and two runs at once never split it', () => withStop(['pest', 'mosquito', 'shrub'], async (f) => {
    for (const [i, kind] of ['pest', 'mosquito', 'shrub'].entries()) await finish(f, kind, 3 - i);
    const now = new Date(Date.now() + 1000);
    await Promise.all([processDueServiceReportDeliveries({ now, limit: 1 }), processDueServiceReportDeliveries({ now, limit: 1 })]);
    expect(sent().map(kindsIn)).toEqual([['pest', 'mosquito', 'shrub']]);
  }));

  test('waiting stops that fill the run neither go early nor hold up the next report', () => withStop(['pest', 'mosquito'], (first) => withStop(['pest', 'mosquito'], (second) => withStop(['shrub'], async (third) => {
    await finish(first, 'pest', 9);
    await finish(second, 'pest', 8);
    await finish(third, 'shrub', 7);
    await processDueServiceReportDeliveries({ now: new Date(Date.now() + 1000), limit: 1 });
    expect(sent().map(({ to }) => to)).toEqual([third.email]);
    expect([await statuses(first), await statuses(second)]).toEqual([{ pest: 'queued' }, { pest: 'queued' }]);
  }))));

  test('the stop cannot be read: each service sends its own', () => withStop(['pest', 'mosquito'], async (f) => {
    const spy = jest.spyOn(require('../models/db'), 'transaction').mockRejectedValueOnce(new Error('fixture'));
    await finish(f, 'pest', 2);
    await finish(f, 'mosquito', 1);
    await run();
    spy.mockRestore();
    expect(sent().map(kindsIn)).toEqual([['pest'], ['mosquito']]);
  }));

  test('a cancelled service is not waited for', () => withStop(['pest', 'mosquito'], async (f) => {
    await mockPg('scheduled_services').where({ id: f.visits.mosquito }).update({ status: 'cancelled' });
    await finish(f, 'pest');
    await run();
    expect(sent().map(kindsIn)).toEqual([['pest']]);
  }));

  test('a report held for its own reason is waited for', () => withStop(['pest', 'mosquito'], async (f) => {
    await finish(f, 'pest', 5);
    await finish(f, 'mosquito', 4, { next_attempt_at: new Date(Date.now() + 10 * 60000) });
    await run();
    expect(sent()).toHaveLength(0);
    await run(11);
    expect(sent().map(kindsIn)).toEqual([['pest', 'mosquito']]);
  }));

  test('gate off, and a service that never shares: each sends its own at once', () => withStop(['pest', 'mosquito', 'wdo'], async (f) => {
    await finish(f, 'wdo');
    await run();
    expect(sent().map(kindsIn)).toEqual([['wdo']]);
    delete process.env[GATE];
    await finish(f, 'pest');
    await run();
    await finish(f, 'mosquito');
    await run();
    expect(sent().map(kindsIn)).toEqual([['wdo'], ['pest'], ['mosquito']]);
  }));

  test('a report that cannot be built is left out and sends its own on its retry', () => withStop(['pest', 'mosquito', 'shrub'], async (f) => {
    const build = buildReportV1Data.getMockImplementation();
    buildReportV1Data.mockImplementation(async (service) => { if (service.id === f.records.mosquito) throw new Error('fixture'); return build(service); });
    for (const kind of ['pest', 'mosquito', 'shrub']) await finish(f, kind);
    await run();
    expect(sent().map(kindsIn)).toEqual([['pest', 'shrub']]);
    expect(await statuses(f)).toEqual({ pest: 'sent', mosquito: 'queued', shrub: 'sent' });
    buildReportV1Data.mockImplementation(build);
    await run(6);
    expect(sent().map(kindsIn)).toEqual([['pest', 'shrub'], ['mosquito']]);
  }));

  test('the provider refuses: nothing is marked sent, and the retry is one email again', () => withStop(['pest', 'mosquito'], async (f) => {
    sendgrid.sendOne.mockImplementationOnce(async () => { throw Object.assign(new Error('bad request'), { status: 400 }); });
    await finish(f, 'pest', 2);
    await finish(f, 'mosquito', 1);
    await run();
    expect(await statuses(f)).toEqual({ pest: 'queued', mosquito: 'queued' });
    await run(6);
    expect(sent().map(kindsIn)).toEqual([['pest', 'mosquito'], ['pest', 'mosquito']]);
    expect(await statuses(f)).toEqual({ pest: 'sent', mosquito: 'sent' });
  }));

  test.each([['the first report', 'pest', false], ['another report', 'mosquito', false], ['another report, gate off since,', 'mosquito', true]])('stopped between the send and its bookkeeping: %s is never emailed twice', (_, lost, off) => withStop(['pest', 'mosquito'], async (f) => {
    await finish(f, 'pest', 2);
    await finish(f, 'mosquito', 1);
    await run();
    await mockPg('service_report_deliveries').where({ service_record_id: f.records[lost] }).update({ status: 'queued', next_attempt_at: minutesAgo(1) });
    // Also once the gate is off again.
    if (off) delete process.env[GATE];
    await run();
    expect(sent()).toHaveLength(1);
    expect(await statuses(f)).toEqual({ pest: 'sent', mosquito: 'sent' });
  }));

  test.each([
    ['timed out after the provider had it', { status: 'failed', phase: 'started' }],
    ['is still being sent', { status: 'queued', phase: 'pending' }],
  ])('a shared email that %s holds every report it carried, also alone with the gate off', (_, { status, phase }) => withStop(['pest', 'mosquito', 'shrub'], async (f) => {
    await finish(f, 'pest', 62);
    await finish(f, 'mosquito', 1);
    await run();
    await mockPg('email_messages').where({ recipient_id: f.customerId }).update({ status, sent_at: null, updated_at: new Date(), provider_handoff_phase: phase, provider_handoff_attempt_token: mockPg.ref('send_attempt_token') });
    for (const kind of ['mosquito', 'pest']) {
      await mockPg('service_report_deliveries').where({ service_record_id: f.records[kind] }).update({ status: 'queued', next_attempt_at: minutesAgo(1) });
      if (kind === 'mosquito') delete process.env[GATE]; else process.env[GATE] = 'true';
      await run();
      expect(sent()).toHaveLength(1);
      expect((await statuses(f))[kind]).not.toBe('sent');
    }
    // One finished after it is not held with them.
    await finish(f, 'shrub', 1);
    await run();
    expect(sent().map(kindsIn)).toEqual([['pest', 'mosquito'], ['shrub']]);
  }));

  test('a report emailed on its own before is not swallowed or repeated by the shared one', () => withStop(['pest', 'mosquito', 'shrub'], async (f) => {
    delete process.env[GATE];
    await finish(f, 'pest', 3);
    await run();
    process.env[GATE] = 'true';
    await mockPg('service_report_deliveries').where({ service_record_id: f.records.pest }).update({ status: 'queued', next_attempt_at: minutesAgo(1) });
    await finish(f, 'mosquito', 2);
    await finish(f, 'shrub', 1);
    await run();
    expect(sent().map(kindsIn)).toEqual([['pest'], ['mosquito', 'shrub']]);
    expect(await statuses(f)).toEqual({ pest: 'sent', mosquito: 'sent', shrub: 'sent' });
  }));

  test('files too big for one email: each service sends its own', () => withStop(['pest', 'mosquito'], async (f) => {
    getOrRenderServiceReportPdf.mockImplementation(async () => ({ pdf: Buffer.alloc(9 * 1024 * 1024) }));
    await finish(f, 'pest', 2);
    await finish(f, 'mosquito', 1);
    await run();
    expect(sent().map(kindsIn).sort()).toEqual([['mosquito'], ['pest']]);
  }));

  test('one report per stop: one link and one PDF, and every service keeps its own instructions', () => withStop(['pest', 'mosquito'], async (f) => {
    process.env.GATE_ONE_REPORT_PER_STOP = 'true';
    const pages = { pest: 1, mosquito: 2 };
    getOrRenderServiceReportPdf.mockImplementation(async (id) => {
      const doc = await PDFDocument.create();
      for (let i = 0; i < pages[kindOf.get(id)]; i += 1) doc.addPage();
      return { pdf: Buffer.from(await doc.save()) };
    });
    await finish(f, 'pest', 2);
    await finish(f, 'mosquito', 1);
    await run();
    expect(sent()).toHaveLength(1);
    const [email] = sent();
    expect(kindsIn(email)).toEqual(['pest', 'mosquito']);
    const { report_view_token: token } = await mockPg('service_records').where({ id: f.records.pest }).first();
    expect(new Set(email.text.match(/\/report\/[0-9a-f]{32}/g))).toEqual(new Set([`/report/${token}`]));
    expect(email.subject).toBe('Your service report: what we did and what we found');
    expect(email.attachments.map(({ filename }) => filename)).toEqual([`waves-service-report-${today}.pdf`]);
    expect((await PDFDocument.load(Buffer.from(email.attachments[0].content, 'base64'))).getPageCount()).toBe(3);
  }));

  test('a missing PDF still sends the one email, and it says so', () => withStop(['pest', 'mosquito'], async (f) => {
    getOrRenderServiceReportPdf.mockImplementationOnce(async () => { throw new Error('fixture'); });
    await finish(f, 'pest', 2);
    await finish(f, 'mosquito', 1);
    await run();
    expect(sent()).toHaveLength(1);
    expect(sent()[0].attachments).toHaveLength(1);
    expect(sent()[0].text).toContain('Any PDF not attached');
  }));
});
