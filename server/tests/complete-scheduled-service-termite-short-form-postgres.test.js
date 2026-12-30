/**
 * The termite, trapping and mosquito short forms' bodies through the real completeScheduledService transaction: a foam visit
 * with no termite type, no feet and no activity score completes, writes no activity point, and keeps its typed
 * findings; a trench visit still needs its feet and the posted notice; an inspection completes from its four taps. Runs against a migrated, private Postgres.
 *
 * Wiring copied from complete-scheduled-service-invoiced-visit-postgres.test.js.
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
jest.mock('../services/review-request', () => ({ firstAskLockVisit: jest.fn(async () => null), reportTextAnchorForRecord: jest.fn(async () => null), reportTextAnchorForVisit: jest.fn(async () => null), enrollPostService: jest.fn(async () => ({ started: true })), completionReviewDelay: jest.fn(() => undefined) }));


const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { randomUUID } = require('crypto');
const { etDateString } = require('../utils/datetime-et');

// Verified private clone only, never a shared or production URL. The literal
// `const SKIP = !process.env.DATABASE_URL` line is the marker the CI "DB-gated suites" step greps.
const SKIP = !process.env.DATABASE_URL;
const connection = process.env.DATABASE_URL;
if (connection) {
  const url = new URL(connection);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!(local && (url.pathname === '/waves_termite_short_test' || (process.env.CI === 'true' && url.pathname === '/waves_test')))) {
    throw new Error("Termite short form Postgres tests require their own waves_termite_short_test or CI's waves_test.");
  }
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(90000);

const FOAM = {
  products_used: 'Fixture foam', epa_registration: '499-563', gallons_or_amount: '20 fl oz Fixture foam',
  treatment_method: 'Foam / void injection', percent_solution: '0.005%', posted_notice: 'Not applicable',
};

async function seedVisit(serviceKey) {
  const f = { customerId: randomUUID(), techId: randomUUID(), serviceId: randomUUID() };
  const catalog = await mockPg('services').where({ service_key: serviceKey }).first('id', 'name');
  await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Termite', phone: testPhone(),
    email: `${f.customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false });
  const [property] = await mockPg('customer_properties').insert({ customer_id: f.customerId, address_line1: '100 Fixture Street', city: 'Fixture City', zip: '34201', is_primary: true }).returning('*');
  await mockPg('technicians').insert({ id: f.techId, name: 'Fixture Technician', role: 'technician', active: true });
  await mockPg('scheduled_services').insert({ id: f.serviceId, customer_id: f.customerId, property_id: property.id, technician_id: f.techId, service_id: catalog.id,
    service_type: catalog.name, scheduled_date: etDateString(new Date()), window_start: '09:00', window_end: '10:00', status: 'confirmed', estimated_duration_minutes: 60 });
  return f;
}

async function cleanup(f) {
  const records = await mockPg('service_records').where({ customer_id: f.customerId }).pluck('id');
  await mockPg('notifications').whereRaw("metadata->>'customerId' = ?", [f.customerId]).del().catch(() => {});
  await mockPg('service_products').whereIn('service_record_id', records).del().catch(() => {});
  await mockPg('service_activity_scores').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('service_completion_attempts').where('service_id', f.serviceId).del().catch(() => {});
  await mockPg('service_records').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('audit_log').where({ resource_type: 'scheduled_services', resource_id: f.serviceId }).del().catch(() => {});
  await mockPg('scheduled_services').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('customer_properties').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('technicians').where({ id: f.techId }).del().catch(() => {});
  await mockPg('customers').where({ id: f.customerId }).del().catch(() => {});
}

const complete = (f, values, products = [], type = 'termite_treatment', quoted = undefined, extra = {}) => require('../services/complete-scheduled-service').completeScheduledService({
  serviceId: f.serviceId, idempotencyKey: randomUUID(), actor: { techRole: 'admin', technicianId: f.techId, technician: null },
  body: {
    visitOutcome: 'completed', technicianNotes: 'Foamed the void.', products, completionPhotos: [], customerInteraction: 'not_home', techTips: [],
    structuredFindings: { type, values, quoted }, sendCompletionSms: false, requestReview: false, ...extra,
  },
});

postgres('the termite short forms, through the real completion', () => {
  beforeAll(() => {
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    mockPg = knex({ client: 'pg', connection, pool: { min: 0, max: 4 } });
  });
  afterAll(async () => { if (mockPg) await mockPg.destroy(); });

  test('a foam visit completes with no type, feet or activity score, and adds no activity point', async () => {
    const f = await seedVisit('foam_drill');
    try {
      const out = await complete(f, FOAM);
      expect(out.body).not.toHaveProperty('code');
      expect(out.status).toBe(200);
      expect((await mockPg('scheduled_services').where({ id: f.serviceId }).first('status')).status).toBe('completed');
      const record = await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first();
      expect(JSON.stringify(record)).toContain('Foam / void injection');
      expect(await mockPg('service_activity_scores').where({ customer_id: f.customerId })).toEqual([]);
    } finally { await cleanup(f); }
  });

  test('a trench visit is refused without its feet, and without the posted notice', async () => {
    const f = await seedVisit('termite_trenching');
    const trench = { ...FOAM, treatment_method: 'Trenching', foundation_type: 'Slab-on-grade', treatment_depth_ft: '1', posted_notice: 'Yes' };
    try {
      expect((await complete(f, trench)).status).toBe(422);
      expect((await complete(f, { ...trench, linear_feet_or_stations: '160 ft', posted_notice: 'No' })).status).toBe(400);
      expect((await complete(f, { ...trench, linear_feet_or_stations: '160 ft', treatment_depth_ft: '' })).status).toBe(422);
      expect(await mockPg('service_records').where({ scheduled_service_id: f.serviceId })).toEqual([]);
      const product = await mockPg('products_catalog').where({ name: 'Termidor SC' }).first('id');
      const row = { productId: product.id, applicationMethod: 'soil_drench', totalAmount: 51.2, amountUnit: 'fl_oz', rate: 0.8, rateUnit: 'fl_oz/gal', applicationArea: '', targets: [], areaValue: 160, areaUnit: 'linear_ft' };
      expect((await complete(f, { ...trench, linear_feet_or_stations: '160 ft' }, [row])).status).toBe(200);
      const record = await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first('id');
      const [stored] = await mockPg('service_products').where({ service_record_id: record.id });
      expect(stored).toMatchObject({ application_method: 'soil_drench', area_unit: 'linear_ft' });
      expect([Number(stored.total_amount), Number(stored.area_value ?? stored.linear_ft)]).toEqual([51.2, 160]);
    } finally { await cleanup(f); }
  });

  test('an inspection completes from its taps with an unknown type, and is refused without the posted notice', async () => {
    const f = await seedVisit('termite_inspection');
    const values = { areas_inspected: 'Garage, Attic', areas_not_inspected: 'None', termite_type: 'Unknown', activity_status: 'Active infestation', inspection_notice_affixed: 'Yes' };
    try {
      expect((await complete(f, { ...values, inspection_notice_affixed: 'No' }, [], 'termite_inspection')).status).toBe(400);
      expect(await mockPg('service_records').where({ scheduled_service_id: f.serviceId })).toEqual([]);
      // Text the app quoted from the note takes the full customer-copy screen.
      const unsafe = await complete(f, { ...values, treatment_recommendation: 'Recommend a non-toxic treatment.' }, [], 'termite_inspection', ['treatment_recommendation']);
      expect([unsafe.status, unsafe.body.code]).toEqual([422, 'typed_recommendations_banned_copy']);
      const out = await complete(f, { ...values, treatment_recommendation: 'Recommend a liquid treatment.' }, [], 'termite_inspection', ['treatment_recommendation']);
      expect(out.body).not.toHaveProperty('code');
      expect(out.status).toBe(200);
      const record = await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first();
      expect(JSON.stringify(record)).toContain('Garage, Attic');
      expect(await mockPg('service_products').where({ service_record_id: record.id })).toEqual([]);
    } finally { await cleanup(f); }
  });

  test('a trapping check keeps its counts, score and quoted lines; a refused recommendation stops it', async () => {
    const f = await seedVisit('rodent_trapping');
    const values = { species: 'Roof rat', trap_visit_type: 'Follow-up check', traps_checked: '8', captures: '2', trap_actions: 'Traps reset', trap_activity_locations: 'Two caught in the attic.' };
    const send = (recommendations) => complete(f, values, [], 'rodent_trapping', ['trap_activity_locations', 'recommendations'], { activityScore: 2, recommendations });
    try {
      const refused = await send(['Recommend sealing the gap to stop the infestation.']);
      expect([refused.status, refused.body.code]).toEqual([422, 'typed_recommendations_banned_copy']);
      expect(await mockPg('service_records').where({ scheduled_service_id: f.serviceId })).toEqual([]);
      const out = await send(['Recommend sealing the roof gap.']);
      expect(out.body).not.toHaveProperty('code');
      expect(out.status).toBe(200);
      const record = await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first();
      const notes = typeof record.structured_notes === 'string' ? JSON.parse(record.structured_notes) : record.structured_notes;
      expect(notes.formRecommendations).toEqual(['Recommend sealing the roof gap.']);
      expect(JSON.stringify(record)).toContain('Two caught in the attic.');
      expect((await mockPg('service_activity_scores').where({ customer_id: f.customerId })).map((row) => Number(row.score))).toEqual([2]);
    } finally { await cleanup(f); }
  });

  test('a trapping setup completes with no activity level: no activity point, and the report says what was set', async () => {
    const f = await seedVisit('rodent_trapping');
    const values = { species: 'Unknown', trap_visit_type: 'Initial setup', traps_checked: '8' };
    try {
      const out = await complete(f, values, [], 'rodent_trapping', [], { activityScore: undefined });
      expect([out.status, out.body.code]).toEqual([200, undefined]);
      expect(await mockPg('service_activity_scores').where({ customer_id: f.customerId })).toEqual([]);
      const { service_data: saved } = await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first();
      const { typedReportSnapshot: report } = typeof saved === 'string' ? JSON.parse(saved) : saved;
      expect(report).toMatchObject({ values, activity: null });
      expect(report.todaysResult.body).toBe('We set 8 traps today. We return to check them, record what they catch, and adjust placements from there.');
    } finally { await cleanup(f); }
  });

  test('a mosquito plan visit and a one-time spray complete with no mosquito level, and keep their amounts', async () => {
    const [plan, event] = [await seedVisit('mosquito_monthly'), await seedVisit('mosquito_one_time')];
    const poly = await mockPg('products_catalog').where({ name: 'Suspend Polyzone' }).first('id');
    const row = (applicationArea) => ({ productId: poly.id, applicationMethod: 'foliar_spray', totalAmount: 4.7, amountUnit: 'fl_oz', rate: 1.1, rateUnit: 'fl_oz/gal', applicationArea, targets: ['Mosquitoes'], areaValue: 6500, areaUnit: 'sqft' });
    const recommendations = ['Recommend cleaning the back gutters.'];
    try {
      const planned = await complete(plan, null, [row('Shrubs / landscape beds')], null, undefined, {
        structuredFindings: undefined, recommendations, structuredObservations: ['Breeding source could not be removed'],
        protocolActionsCompleted: ['Directed barrier treatment'], areasServiced: ['Shrubs / landscape beds'],
      });
      expect(planned.body).not.toHaveProperty('code');
      expect(planned.status).toBe(200);
      const sprayed = await complete(event, { treatment_completed: 'Barrier treatment' }, [row('Backyard')], 'mosquito_event', ['recommendations'], { recommendations });
      expect(sprayed.body).not.toHaveProperty('code');
      expect(sprayed.status).toBe(200);
      for (const f of [plan, event]) {
        const record = await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first();
        const notes = typeof record.structured_notes === 'string' ? JSON.parse(record.structured_notes) : record.structured_notes;
        expect(notes.formRecommendations).toEqual(recommendations);
        const [stored] = await mockPg('service_products').where({ service_record_id: record.id });
        expect([stored.application_method, Number(stored.total_amount), stored.amount_unit, Number(stored.area_value), stored.area_unit]).toEqual(['foliar_spray', 4.7, 'fl_oz', 6500, 'sqft']);
        if (f === plan) expect(notes.formObservations).toEqual(['Breeding source could not be removed']);
      }
    } finally { await cleanup(plan); await cleanup(event); }
  });

  test('the record keeps "until dry" outside when the label says so, and the report gives no time', async () => {
    const [byLabel, byHand] = [await seedVisit('mosquito_one_time'), await seedVisit('mosquito_one_time')];
    const talstar = await mockPg('products_catalog').where({ name: 'Talstar P' }).first('id');
    const row = { productId: talstar.id, applicationMethod: 'foliar_spray', totalAmount: 1, amountUnit: 'fl_oz', applicationArea: 'Backyard', targets: ['Mosquitoes'], areaValue: 6500, areaUnit: 'sqft' };
    const summaryOf = async (f, extra) => {
      const out = await complete(f, { treatment_completed: 'Barrier treatment' }, [row], 'mosquito_event', [], extra);
      expect([out.status, out.body.code]).toEqual([200, undefined]);
      const record = await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first();
      return (await require('../services/service-report/reentry').buildReentryContext({ record, knex: mockPg })).customerSummary;
    };
    try {
      expect(await summaryOf(byLabel, {})).toBe('Exterior ready once dry.');
      expect(await summaryOf(byHand, { reentryExteriorMinutes: 45 })).toMatch(/^Exterior ready at \d/);
    } finally { await cleanup(byLabel); await cleanup(byHand); }
  });

  test("a label's 4 hours hold inside as well as outside, on the screen and on the record, and a shorter time set by hand does not undercut them", async () => {
    const [byLabel, byHand] = [await seedVisit('pest_general_quarterly'), await seedVisit('pest_general_quarterly')];
    const talstar = await mockPg('products_catalog').where({ name: 'Talstar P' }).first('id', 'rei_hours');
    const row = { productId: talstar.id, applicationMethod: 'perimeter_spray', totalAmount: 1, amountUnit: 'fl_oz', applicationArea: 'Kitchen', targets: ['Ants'] };
    const savedMinutes = async (f, extra) => {
      const out = await complete(f, {}, [row], undefined, undefined, { structuredFindings: undefined, ...extra });
      expect([out.status, out.body.code]).toEqual([200, undefined]);
      const { advisory } = await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first('advisory');
      return [advisory.exterior_reentry_min, advisory.interior_reentry_min, advisory.reentry_until_dry];
    };
    const screenMinutes = async () => {
      const layer = require('../routes/admin-dispatch').stack.find((l) => l.route?.path === '/:serviceId/reentry-defaults');
      const res = { json: jest.fn() };
      await layer.route.stack.at(-1).handle({ params: { serviceId: byLabel.serviceId }, query: { products: `${talstar.id}:perimeter_spray` } }, res, (err) => { throw err; });
      return res.json.mock.calls[0][0];
    };
    try {
      await mockPg('products_catalog').where({ id: talstar.id }).update({ rei_hours: 4 });
      expect(await screenMinutes()).toEqual({ exteriorMinutes: 240, interiorMinutes: 240, labelTime: '4 hours' });
      expect(await savedMinutes(byLabel, {})).toEqual([240, 240, undefined]);
      expect(await savedMinutes(byHand, { reentryInteriorMinutes: 60 })).toEqual([240, 240, undefined]);
    } finally {
      await mockPg('products_catalog').where({ id: talstar.id }).update({ rei_hours: talstar.rei_hours });
      await cleanup(byLabel); await cleanup(byHand);
    }
  });
});
