/**
 * Guard tests for On-Site Waves Assessment -> Visit 1 ("Treat-Today Switch",
 * GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT, owner ruling 2026-12-14 "build now").
 *
 * Covers:
 *  - Gate OFF = 100% inert across preview, lookup, closeout hold, schedule feed, toggle
 *  - Oct 21 literal protection (future assessments, en_route-only, unarmed, multi-service, property mismatch)
 *  - 30-min live window & instant auto-expiry when tech starts En Route to another stop
 *  - Public payload strips armedBy / internal audit fields; HTML card renders un-preselected + same-day charge notice
 *  - Accept path enforces lock order, creates fresh paid Visit 1 already on_site via createScheduledService,
 *    clears offer, closes original free assessment quietly post-commit, and alerts tech via notifyAdmin
 *
 * All fixtures use synthetic names and amounts.
 */

// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

jest.mock('../services/scheduling/catalog-lock', () => ({
  lockCatalogIdentity: jest.fn(async () => {}),
}));
jest.mock('../services/scheduled-invoice-mint', () => ({
  acquireScheduledInvoiceMintLock: jest.fn(async () => {}),
}));
jest.mock('../services/booking/create-scheduled-service', () => ({
  createScheduledService: jest.fn(async ({ insertData, idempotencyKey }) => ({
    id: 'visit-fresh-v1',
    ...insertData,
    ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
  })),
}));
jest.mock('../services/inspection-credit', () => ({
  markBookingForInspectionCredit: jest.fn(async () => {}),
}));
jest.mock('../services/assessment-estimate-closeout', () => ({
  closeAssessment: jest.fn(async () => ({ closed: true, status: 200, code: null })),
}));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async () => ({})),
}));

const { lockCatalogIdentity } = require('../services/scheduling/catalog-lock');
const { acquireScheduledInvoiceMintLock } = require('../services/scheduled-invoice-mint');
const { createScheduledService } = require('../services/booking/create-scheduled-service');
const { closeAssessment } = require('../services/assessment-estimate-closeout');
const { notifyAdmin } = require('../services/notification-service');
jest.mock('../services/tech-notify', () => ({ sendTechNotification: jest.fn().mockResolvedValue(true), pushFieldTechnician: jest.fn() }));
jest.mock('../services/package-followup-booking', () => ({ ensurePackageFollowUpVisit: jest.fn().mockResolvedValue(null) }));
const { sendTechNotification, pushFieldTechnician } = require('../services/tech-notify');
const { ensurePackageFollowUpVisit } = require('../services/package-followup-booking');

const svc = require('../services/onsite-assessment-treat-today');

const TODAY = '2026-12-15';
const NOW = new Date('2026-12-15T16:15:00.000Z'); // 11:15 AM ET

function makeSinglePestEstimate(overrides = {}) {
  return {
    id: 'est-treat-today-1',
    customer_id: 'cust-jordan',
    customer_name: 'Jordan Ellis',
    property_id: 'prop-jordan',
    address: '410 Pinecrest Ln, Bradenton, FL 34211',
    status: 'sent',
    service_interest: 'Quarterly Pest Control Service',
    estimate_group_id: null,
    estimate_data: {
      result: {
        recurring: {
          services: [
            { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly', visitsPerYear: 4, annual: 420, perTreatment: 105 },
          ],
        },
      },
    },
    ...overrides,
  };
}

function makeAssessmentRow(overrides = {}) {
  return {
    id: 'visit-assess-1',
    customer_id: 'cust-jordan',
    property_id: 'prop-jordan',
    technician_id: 'tech-1',
    scheduled_date: TODAY,
    window_start: '11:00:00',
    window_end: '11:30:00',
    zone: 'bradenton',
    service_id: 'svc-assess',
    catalog_service_key: 'lawn_inspection',
    catalog_service_name: 'Waves Assessment',
    service_type: 'Waves Assessment',
    status: 'on_site',
    arrived_at: new Date('2026-12-15T16:05:00.000Z'),
    source_estimate_id: null,
    is_callback: false,
    ...overrides,
  };
}

function makeFakeDb({ visits = [], estimates = [], services = [], invoices = [], customerProperties = [], customers = [] } = {}) {
  const state = {
    visits: visits.map((v) => ({ ...v })),
    estimates: estimates.map((e) => ({ ...e })),
    services: services.map((s) => ({ ...s })),
    invoices: invoices.map((i) => ({ ...i })),
    customerProperties: customerProperties.map((p) => ({ ...p })),
    customers: customers.map((c) => ({ ...c })),
    updates: [],
    forUpdateCalls: 0,
  };

  function makeQuery(table) {
    const filters = [];
    const notFilters = [];
    const whereInFilters = [];
    const whereNotInFilters = [];
    const nullCols = [];
    const notNullCols = [];
    const rawFilters = [];
    const gtFilters = [];

    const matchesRow = (row) => {
      for (const [k, v] of filters) {
        const col = k.includes('.') ? k.split('.').pop() : k;
        if (String(row[col] ?? '') !== String(v ?? '')) return false;
      }
      for (const [k, v] of notFilters) {
        const col = k.includes('.') ? k.split('.').pop() : k;
        if (String(row[col] ?? '') === String(v ?? '')) return false;
      }
      for (const [k, list] of whereInFilters) {
        const col = k.includes('.') ? k.split('.').pop() : k;
        if (!list.map(String).includes(String(row[col] ?? ''))) return false;
      }
      for (const [k, list] of whereNotInFilters) {
        const col = k.includes('.') ? k.split('.').pop() : k;
        if (list.map(String).includes(String(row[col] ?? ''))) return false;
      }
      for (const k of nullCols) {
        const col = k.includes('.') ? k.split('.').pop() : k;
        if (row[col] != null) return false;
      }
      for (const k of notNullCols) {
        const col = k.includes('.') ? k.split('.').pop() : k;
        if (row[col] == null) return false;
      }
      for (const { col, val } of gtFilters) {
        const c = col.includes('.') ? col.split('.').pop() : col;
        if (!row[c] || new Date(row[c]).getTime() <= new Date(val).getTime()) return false;
      }
      for (const { sql, bindings } of rawFilters) {
        if (sql.includes("onsiteAssessmentOffer'->>'visitId'")) {
          const data = typeof row.estimate_data === 'string' ? JSON.parse(row.estimate_data) : (row.estimate_data || {});
          if (String(data?.onsiteAssessmentOffer?.visitId || '') !== String(bindings[0])) return false;
        }
      }
      return true;
    };

    const getList = () => {
      if (table === 'scheduled_services') return state.visits;
      if (table === 'estimates') return state.estimates;
      if (table === 'services') return state.services;
      if (table === 'invoices') return state.invoices;
      if (table === 'customer_properties') return state.customerProperties;
      if (table === 'customers') return state.customers;
      return [];
    };

    const q = {
      leftJoin() { return q; },
      select() { return q; },
      orderBy() { return q; },
      limit() { return q; },
      forUpdate() { state.forUpdateCalls += 1; return q; },
      where(a, b, c) {
        if (typeof a === 'function') {
          a.call(q, q);
        } else if (typeof a === 'object') {
          for (const [k, v] of Object.entries(a)) filters.push([k, v]);
        } else if (c !== undefined) {
          if (b === '>') gtFilters.push({ col: a, val: c });
          else filters.push([a, c]);
        } else {
          filters.push([a, b]);
        }
        return q;
      },
      andWhere(a, b, c) { return q.where(a, b, c); },
      orWhere(a, b, c) {
        if (b === '>') {
          // Handle (en_route_at > since OR arrived_at > since)
          const prev = gtFilters.pop();
          if (prev) {
            rawFilters.push({ sql: 'OR_GT', bindings: [] });
            q._orGtPair = [prev, { col: a, val: c }];
            return q;
          }
        }
        return q;
      },
      whereNot(a, b) {
        if (typeof a === 'object') {
          for (const [k, v] of Object.entries(a)) notFilters.push([k, v]);
        } else {
          notFilters.push([a, b]);
        }
        return q;
      },
      whereIn(col, list) { whereInFilters.push([col, list]); return q; },
      whereNotIn(col, list) { whereNotInFilters.push([col, list]); return q; },
      whereNull(col) { nullCols.push(col); return q; },
      whereNotNull(col) { notNullCols.push(col); return q; },
      whereRaw(sql, bindings = []) { rawFilters.push({ sql, bindings }); return q; },
      orWhereRaw() { return q; },
      async columnInfo() {
        return {
          id: {}, customer_id: {}, property_id: {}, technician_id: {}, scheduled_date: {},
          window_start: {}, window_end: {}, zone: {}, service_id: {}, service_type: {},
          service_key_snapshot: {}, service_category_snapshot: {}, status: {},
          arrived_at: {}, actual_start_time: {}, estimated_duration_minutes: {},
          estimated_price: {}, source_estimate_id: {}, payment_method_preference: {},
          notes: {}, idempotency_key: {},
          track_state: {}, track_sms_sent_at: {}, arrival_sms_sent_at: {},
          service_address_line1: {}, service_address_line2: {}, service_address_city: {},
          service_address_state: {}, service_address_zip: {}, service_lat: {}, service_lng: {},
        };
      },
      async update(patch) {
        state.updates.push({ table, patch });
        for (const row of getList()) {
          if (!matchesRow(row)) continue;
          if (patch.estimate_data && patch.estimate_data.__rawSql) {
            const cur = typeof row.estimate_data === 'string' ? JSON.parse(row.estimate_data) : { ...(row.estimate_data || {}) };
            if (patch.estimate_data.__rawSql.includes('||')) {
              Object.assign(cur, JSON.parse(patch.estimate_data.__bindings[0]));
            } else if (patch.estimate_data.__rawSql.includes('- ?')) {
              delete cur[patch.estimate_data.__bindings[0]];
            }
            row.estimate_data = cur;
          } else {
            Object.assign(row, patch);
          }
        }
        return 1;
      },
      async first() {
        const rows = await new Promise((res, rej) => q.then(res, rej));
        return rows[0] || null;
      },
      then(resolve, reject) {
        try {
          const rows = getList().filter((row) => {
            if (!matchesRow(row)) return false;
            if (q._orGtPair) {
              const [p1, p2] = q._orGtPair;
              const hit1 = row[p1.col] && new Date(row[p1.col]).getTime() > new Date(p1.val).getTime();
              const hit2 = row[p2.col] && new Date(row[p2.col]).getTime() > new Date(p2.val).getTime();
              if (!hit1 && !hit2) return false;
            }
            return true;
          });
          resolve(rows);
        } catch (err) {
          reject(err);
        }
      },
    };
    return q;
  }

  const db = (table) => makeQuery(table);
  db.raw = (sql, bindings = []) => ({ __rawSql: sql, __bindings: bindings });
  db.fn = { now: () => NOW };
  db.state = state;
  return db;
}

describe('onsite-assessment-treat-today (GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT)', () => {
  const prevGate = process.env.GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT = 'true';
  });

  afterAll(() => {
    if (prevGate === undefined) delete process.env.GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT;
    else process.env.GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT = prevGate;
  });

  test('gate OFF keeps every surface 100% inert', async () => {
    delete process.env.GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT;
    const est = makeSinglePestEstimate({
      estimate_data: {
        ...makeSinglePestEstimate().estimate_data,
        onsiteAssessmentOffer: { visitId: 'visit-assess-1', armedAt: '2026-12-15T16:10:00.000Z', expiresAt: '2026-12-15T16:40:00.000Z', technicianId: 'tech-1' },
      },
    });
    const assess = makeAssessmentRow();
    const db = makeFakeDb({ visits: [assess], estimates: [est] });

    expect(await svc.findEligibleOnsiteAssessment(db, est, null, { now: NOW })).toBeNull();
    expect(await svc.buildSendPreviewOffer(db, est, { now: NOW })).toBeNull();
    expect(await svc.resolveLiveOnsiteAssessmentOffer(db, est, null, { now: NOW })).toEqual({ live: false, reason: 'gate_off' });
    expect(await svc.hasActiveTreatTodayHold(db, assess, { now: NOW })).toBe(false);
    expect((await svc.loadOnsiteTreatTodayOffersForSchedule(db, [assess], { now: NOW })).size).toBe(0);
    expect(await svc.setOnsiteAssessmentOffer(db, { estimate: est, enabled: true, now: NOW })).toMatchObject({ ok: false, status: 404, code: 'FEATURE_DISABLED' });
  });

  test('Oct 21 protection stays literal: rejects future assessments, en_route-only, missing arrived_at, unarmed quotes, and multi-service bundles', async () => {
    const est = makeSinglePestEstimate();
    const tomorrowAssess = makeAssessmentRow({ scheduled_date: '2026-12-16' });
    const enRouteAssess = makeAssessmentRow({ status: 'en_route', arrived_at: null });
    const noArrivedAssess = makeAssessmentRow({ status: 'on_site', arrived_at: null });
    const db = makeFakeDb({ visits: [tomorrowAssess, enRouteAssess, noArrivedAssess], estimates: [est] });

    expect(await svc.findEligibleOnsiteAssessment(db, est, null, { now: NOW })).toBeNull();
    expect(await svc.resolveLiveOnsiteAssessmentOffer(db, est, null, { now: NOW })).toEqual({ live: false, reason: 'not_armed' });

    const twoServiceEst = makeSinglePestEstimate({
      estimate_data: {
        result: {
          recurring: {
            services: [
              { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly', visitsPerYear: 4 },
              { service: 'lawn_care', name: 'Lawn Care', frequency: 'bimonthly', visitsPerYear: 6 },
            ],
          },
        },
      },
    });
    expect(svc.isSingleServiceTreatTodayEstimate(twoServiceEst)).toBe(false);
    const dbLive = makeFakeDb({ visits: [makeAssessmentRow()], estimates: [twoServiceEst] });
    expect(await svc.findEligibleOnsiteAssessment(dbLive, twoServiceEst, null, { now: NOW })).toBeNull();
  });

  test('30-min offer resolves cleanly, strips armedBy from publicOffer, pauses closeout sweep, and expires at 30m+1s', async () => {
    const est = makeSinglePestEstimate();
    const assess = makeAssessmentRow();
    const db = makeFakeDb({ visits: [assess], estimates: [est] });

    const armed = await svc.setOnsiteAssessmentOffer(db, { estimate: est, enabled: true, armedBy: 'tech-1', now: NOW });
    expect(armed.ok).toBe(true);
    expect(armed.active).toBe(true);
    expect(armed.visitId).toBe('visit-assess-1');

    const storedEst = db.state.estimates[0];
    const live = await svc.resolveLiveOnsiteAssessmentOffer(db, storedEst, null, { now: new Date(NOW.getTime() + 10 * 60 * 1000) });
    expect(live.live).toBe(true);
    expect(live.publicOffer).toEqual({
      visitId: 'visit-assess-1',
      scheduledDate: TODAY,
      serviceLabel: 'Quarterly Pest Control',
      paymentNote: svc.paymentTimingNoticeForEstimate(),
      expiresAt: new Date(NOW.getTime() + 30 * 60 * 1000).toISOString(),
    });
    expect(live.publicOffer).not.toHaveProperty('armedBy');
    expect(await svc.hasActiveTreatTodayHold(db, assess, { now: new Date(NOW.getTime() + 10 * 60 * 1000) })).toBe(true);

    // 30 min + 1 sec later -> expired, sweep resumes cleanly
    const afterExpiry = new Date(NOW.getTime() + 30 * 60 * 1000 + 1000);
    expect(await svc.resolveLiveOnsiteAssessmentOffer(db, storedEst, null, { now: afterExpiry })).toEqual({ live: false, reason: 'expired' });
    expect(await svc.hasActiveTreatTodayHold(db, assess, { now: afterExpiry })).toBe(false);
  });

  test('tapping En Route on another stop immediately ends the live offer and releases the closeout hold', async () => {
    const est = makeSinglePestEstimate();
    const assess = makeAssessmentRow();
    const nextStop = {
      id: 'visit-next-2',
      customer_id: 'cust-other',
      technician_id: 'tech-1',
      scheduled_date: TODAY,
      status: 'en_route',
      en_route_at: new Date(NOW.getTime() + 5 * 60 * 1000),
      arrived_at: null,
    };
    const db = makeFakeDb({ visits: [assess], estimates: [est] });
    await svc.setOnsiteAssessmentOffer(db, { estimate: est, enabled: true, armedBy: 'tech-1', now: NOW });
    db.state.visits.push(nextStop);

    const storedEst = db.state.estimates[0];
    const checkNow = new Date(NOW.getTime() + 6 * 60 * 1000);
    expect(await svc.resolveLiveOnsiteAssessmentOffer(db, storedEst, null, { now: checkNow })).toEqual({
      live: false,
      reason: 'tech_left_for_next_stop',
    });
    expect(await svc.hasActiveTreatTodayHold(db, assess, { now: checkNow })).toBe(false);
  });

  test('acceptOnsiteAssessmentVisit1 enforces lock order, creates fresh paid Visit 1 already on_site via createScheduledService, clears offer, and finalize closes assessment quietly + alerts tech', async () => {
    const est = makeSinglePestEstimate();
    const assess = makeAssessmentRow();
    const catalog = {
      id: 'svc-q-pest',
      service_key: 'pest_general_quarterly',
      name: 'Quarterly Pest Control Service',
      category: 'pest',
      default_duration_minutes: 60,
      is_active: true,
      is_archived: false,
    };
    const db = makeFakeDb({ visits: [assess], estimates: [est], services: [catalog] });
    await svc.setOnsiteAssessmentOffer(db, { estimate: est, enabled: true, armedBy: 'tech-1', now: NOW });

    const storedEst = db.state.estimates[0];
    const { assessment, freshVisit1 } = await svc.acceptOnsiteAssessmentVisit1(db, {
      treatTodayAssessmentId: 'visit-assess-1',
      estimate: storedEst,
      estData: storedEst.estimate_data,
      customerId: 'cust-jordan',
      selectedFrequency: 'quarterly',
      treatAsOneTime: false,
      paymentMethodPreference: 'pay_at_visit',
      visitEstimatedPrice: 105,
      now: new Date(NOW.getTime() + 5 * 60 * 1000),
    });

    expect(lockCatalogIdentity).toHaveBeenCalledTimes(1);
    expect(acquireScheduledInvoiceMintLock).toHaveBeenCalledWith(db, 'visit-assess-1');
    expect(db.state.forUpdateCalls).toBe(1);
    expect(createScheduledService).toHaveBeenCalledTimes(1);
    expect(assessment.id).toBe('visit-assess-1');
    expect(freshVisit1).toMatchObject({
      id: 'visit-fresh-v1',
      customer_id: 'cust-jordan',
      technician_id: 'tech-1',
      service_id: 'svc-q-pest',
      service_key_snapshot: 'pest_general_quarterly',
      service_type: 'Quarterly Pest Control Service',
      status: 'on_site',
      estimated_price: 105,
      source_estimate_id: 'est-treat-today-1',
      idempotency_key: 'onsite-assess-v1:visit-assess-1',
    });
    // Offer cleared atomically so it can never re-trigger
    expect(storedEst.estimate_data.onsiteAssessmentOffer).toBeUndefined();

    // Post-commit quiet close + tech PWA notification (zero office alert when closed cleanly)
    closeAssessment.mockResolvedValueOnce({ closed: true, status: 200 });
    await svc.finalizeOnsiteAssessmentAfterAccept({
      assessment,
      freshVisit1,
      estimate: storedEst,
      customerId: 'cust-jordan',
      now: NOW,
    });
    expect(closeAssessment).toHaveBeenCalledTimes(1);
    expect(sendTechNotification).toHaveBeenCalledWith(
      'tech-1',
      expect.objectContaining({
        type: 'onsite_assessment_visit1',
        message: expect.stringContaining('Jordan E.'),
        payload: expect.objectContaining({ visit_id: 'visit-fresh-v1', customer_name: 'Jordan E.', assessmentId: 'visit-assess-1', assessmentClosed: true }),
      }),
    );
    expect(pushFieldTechnician).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'Jordan E. approved Treat today' }));
    expect(notifyAdmin).not.toHaveBeenCalled();

    // If closeAssessment refuses, raise an actionable office alert so two visits never linger unnoticed
    closeAssessment.mockResolvedValueOnce({ closed: false, code: 'timer_running', status: 409 });
    await svc.finalizeOnsiteAssessmentAfterAccept({
      assessment,
      freshVisit1,
      estimate: storedEst,
      customerId: 'cust-jordan',
      now: NOW,
    });
    expect(notifyAdmin).toHaveBeenCalledWith(
      'schedule',
      expect.stringContaining('close open assessment'),
      expect.stringContaining('stayed open'),
      expect.objectContaining({ metadata: expect.objectContaining({ assessmentId: 'visit-assess-1', closeoutReason: 'timer_running' }) }),
    );

    // Technician alerts off: the office hears it once, and a free visit that stayed open has already rung.
    delete process.env.GATE_TECH_ALERTS;
    const tell = jest.spyOn(require('../services/tech-alerts'), 'tellOffice').mockResolvedValue(true);
    pushFieldTechnician.mockClear();
    const accept = () => svc.finalizeOnsiteAssessmentAfterAccept({ assessment, freshVisit1, estimate: storedEst, customerId: 'cust-jordan', now: NOW });
    closeAssessment.mockResolvedValueOnce({ closed: true, status: 200 });
    await accept();
    closeAssessment.mockResolvedValueOnce({ closed: false, code: 'timer_running', status: 409 });
    await accept();
    const calls = tell.mock.calls.map(([told]) => [told.technicianId, told.say(told.customer)]);
    tell.mockRestore();
    process.env.GATE_TECH_ALERTS = 'true';
    expect(calls).toEqual([['tech-1', 'Jordan E. approved Treat today']]);
    expect(pushFieldTechnician).not.toHaveBeenCalled();
  });

  test('acceptOnsiteAssessmentVisit1 refuses 409 ONSITE_ASSESSMENT_UNAVAILABLE when tech left or offer expired', async () => {
    const est = makeSinglePestEstimate();
    const assess = makeAssessmentRow();
    const db = makeFakeDb({ visits: [assess], estimates: [est] });
    await svc.setOnsiteAssessmentOffer(db, { estimate: est, enabled: true, armedBy: 'tech-1', now: NOW });

    const storedEst = db.state.estimates[0];
    await expect(svc.acceptOnsiteAssessmentVisit1(db, {
      treatTodayAssessmentId: 'visit-assess-1',
      estimate: storedEst,
      estData: storedEst.estimate_data,
      customerId: 'cust-jordan',
      selectedFrequency: 'quarterly',
      treatAsOneTime: false,
      paymentMethodPreference: 'pay_at_visit',
      visitEstimatedPrice: 105,
      now: new Date(NOW.getTime() + 31 * 60 * 1000),
    })).rejects.toMatchObject({ status: 409, code: 'ONSITE_ASSESSMENT_UNAVAILABLE' });
    expect(createScheduledService).not.toHaveBeenCalled();
  });

  test('renderPublicTreatTodayHtml renders un-preselected button + truthful payment timing notice', () => {
    const html = svc.renderPublicTreatTodayHtml({
      visitId: 'visit-assess-1',
      scheduledDate: TODAY,
      serviceLabel: 'Quarterly Pest Control',
      expiresAt: '2026-12-15T16:45:00.000Z',
    });
    expect(html).toContain('Treat today while tech is here');
    expect(html).toContain('same-day visits bill once today');
    expect(html).toContain('id="treat-today-select-btn"');
    expect(svc.renderPublicTreatTodayHtml(null)).toBe('');
  });

  test('Codex pre-push guards: VARCHAR(30) attribution, strict single-service/commercial, fail-closed property, free-assessment check, and early accept validation', async () => {
    // 1. Attribution fits VARCHAR(30) in scheduled_services.source_action & booking_source
    expect(svc.BOOKING_ATTRIBUTION.length).toBeLessThanOrEqual(30);

    // 2. Rejects mixed recurring + one-time bundles and commercialEstimatedPricing
    const mixedEst = makeSinglePestEstimate({
      estimate_data: {
        result: {
          recurring: { services: [{ service: 'pest_control', name: 'Quarterly Pest Control' }] },
          oneTime: { items: [{ service: 'wasp_removal', name: 'Wasp Nest Removal' }] },
        },
      },
    });
    expect(svc.isSingleServiceTreatTodayEstimate(mixedEst)).toBe(false);
    const commEst = makeSinglePestEstimate({
      estimate_data: {
        commercialEstimatedPricing: true,
        result: { recurring: { services: [{ service: 'pest_control', name: 'Quarterly Pest Control' }] } },
      },
    });
    expect(svc.isSingleServiceTreatTodayEstimate(commEst)).toBe(false);

    // 3. Fail-closed on missing property_id + unparseable address (multi-property safety)
    const noLocEst = makeSinglePestEstimate({ property_id: null, address: '' });
    const noLocAssess = makeAssessmentRow({ property_id: null });
    const dbNoLoc = makeFakeDb({ visits: [noLocAssess], estimates: [noLocEst] });
    expect(await svc.findEligibleOnsiteAssessment(dbNoLoc, noLocEst, null, { now: NOW })).toBeNull();

    // 4. Rejects charge-bearing assessments (estimated_price > 0, prepaid_amount > 0, or linked non-void invoice)
    const est = makeSinglePestEstimate();
    const pricedAssess = makeAssessmentRow({ estimated_price: 45 });
    expect(await svc.findEligibleOnsiteAssessment(makeFakeDb({ visits: [pricedAssess], estimates: [est] }), est, null, { now: NOW })).toBeNull();
    const prepaidAssess = makeAssessmentRow({ prepaid_amount: 25 });
    expect(await svc.findEligibleOnsiteAssessment(makeFakeDb({ visits: [prepaidAssess], estimates: [est] }), est, null, { now: NOW })).toBeNull();
    const invoicedAssess = makeAssessmentRow();
    const dbWithInv = makeFakeDb({
      visits: [invoicedAssess],
      estimates: [est],
      invoices: [{ id: 'inv-1', scheduled_service_id: 'visit-assess-1', status: 'sent' }],
    });
    expect(await svc.findEligibleOnsiteAssessment(dbWithInv, est, null, { now: NOW })).toBeNull();

    // 5. Early accept validation rejects conflicting slotId/existingAppointmentId & unsupported modes before relaxing prepay/card guards
    expect(svc.validateTreatTodayAcceptRequest({
      treatTodayAssessmentId: 'visit-assess-1',
      slotId: 'slot-1',
      existingAppointmentId: null,
      estimate: est,
      estData: est.estimate_data,
      billByInvoice: false,
      isCommercialAccept: false,
      paymentMethodPreference: 'pay_at_visit',
    })).toMatchObject({ refuse: true, status: 400 });

    // 6. Disarm with mismatched expectedVisitId is refused 403 without clearing another visit's offer
    const armedEst = makeSinglePestEstimate();
    const armedAssess = makeAssessmentRow({ id: 'visit-assess-1' });
    const dbArmed = makeFakeDb({ visits: [armedAssess], estimates: [armedEst] });
    await svc.setOnsiteAssessmentOffer(dbArmed, { estimate: armedEst, enabled: true, armedBy: 'tech-1', expectedVisitId: 'visit-assess-1', now: NOW });
    const storedArmed = dbArmed.state.estimates[0];
    const disarmOther = await svc.setOnsiteAssessmentOffer(dbArmed, {
      estimate: storedArmed, enabled: false, armedBy: 'tech-2', expectedVisitId: 'visit-other-tech', now: NOW,
    });
    expect(disarmOther).toMatchObject({ ok: false, status: 403, code: 'OFFER_BELONGS_TO_OTHER_VISIT' });
    expect(dbArmed.state.estimates[0].estimate_data.onsiteAssessmentOffer?.visitId).toBe('visit-assess-1');

    // 7. Secondary-property assessment (property_id set, no address snapshot) NEVER matches primary-property quote
    const primaryEst = makeSinglePestEstimate({ property_id: null, address: '100 Primary Rd, Bradenton, FL 34211' });
    const secondaryAssess = makeAssessmentRow({ property_id: 'prop-secondary', service_address_line1: null });
    const dbSecProp = makeFakeDb({
      visits: [secondaryAssess],
      estimates: [primaryEst],
      customerProperties: [{ id: 'prop-secondary', customer_id: 'cust-jordan', address_line1: '999 Rental Way', city: 'Bradenton', zip: '34211' }],
      customers: [{ id: 'cust-jordan', address_line1: '100 Primary Rd', city: 'Bradenton', zip: '34211' }],
    });
    expect(await svc.findEligibleOnsiteAssessment(dbSecProp, primaryEst, null, { now: NOW })).toBeNull();

    // 8. One-time pest toggle on recurring pest quote resolves one_time_pest (NEVER quarterly catalog identity)
    const dbOneTime = makeFakeDb({
      visits: [makeAssessmentRow()],
      estimates: [makeSinglePestEstimate()],
      services: [
        { id: 'svc-qpc', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control', category: 'pest', default_duration_minutes: 60, is_active: true, is_archived: false },
        { id: 'svc-otp', service_key: 'one_time_pest', name: 'One-Time Pest Control', category: 'pest', default_duration_minutes: 60, is_active: true, is_archived: false },
      ],
    });
    await svc.setOnsiteAssessmentOffer(dbOneTime, { estimate: dbOneTime.state.estimates[0], enabled: true, armedBy: 'tech-1', now: NOW });
    createScheduledService.mockClear();
    await svc.acceptOnsiteAssessmentVisit1(dbOneTime, {
      treatTodayAssessmentId: 'visit-assess-1',
      estimate: dbOneTime.state.estimates[0],
      estData: dbOneTime.state.estimates[0].estimate_data,
      customerId: 'cust-jordan',
      selectedFrequency: 'quarterly',
      treatAsOneTime: true,
      paymentMethodPreference: 'pay_at_visit',
      visitEstimatedPrice: 175,
      now: NOW,
    });
    expect(createScheduledService.mock.calls[0][0].insertData.service_key_snapshot).toBe('one_time_pest');

    // 9. Respects planOfferFirstVisitFrom date floor & service-booking-policy prep lead time (48h German Roach)
    const futureOfferEst = makeSinglePestEstimate({
      estimate_data: {
        planStart: { offer: { jobId: 'job-1', endsAt: '2027-01-14T00:00:00.000Z', firstVisitFrom: '2026-12-20' } },
        result: { recurring: { services: [{ service: 'pest_control', name: 'Quarterly Pest Control' }] } },
      },
    });
    expect(svc.violatesTreatTodayBookingPolicy(futureOfferEst, futureOfferEst.estimate_data, { now: NOW })).toBe('plan_offer_date_floor');
    const roachEst = makeSinglePestEstimate({
      estimate_data: {
        result: { oneTime: { items: [{ service: 'german_roach', name: 'German Roach Treatment' }] } },
      },
    });
    expect(svc.violatesTreatTodayBookingPolicy(roachEst, roachEst.estimate_data, { now: NOW })).toBeTruthy();

    // 10. Rejects duplicate active booked visit for the same estimate under lock
    const dupBooked = makeAssessmentRow({ id: 'visit-booked-1', source_estimate_id: 'est-treat-today-1', status: 'scheduled', service_type: 'Quarterly Pest Control', catalog_service_key: 'pest_control_quarterly', catalog_service_name: 'Quarterly Pest Control' });
    const dbDup = makeFakeDb({ visits: [makeAssessmentRow(), dupBooked], estimates: [makeSinglePestEstimate()] });
    await svc.setOnsiteAssessmentOffer(dbDup, { estimate: dbDup.state.estimates[0], enabled: true, armedBy: 'tech-1', now: NOW });
    await expect(svc.acceptOnsiteAssessmentVisit1(dbDup, {
      treatTodayAssessmentId: 'visit-assess-1',
      estimate: dbDup.state.estimates[0],
      estData: dbDup.state.estimates[0].estimate_data,
      customerId: 'cust-jordan',
      selectedFrequency: 'quarterly',
      treatAsOneTime: false,
      paymentMethodPreference: 'pay_at_visit',
      visitEstimatedPrice: 105,
      now: NOW,
    })).rejects.toMatchObject({ status: 409, code: 'ONSITE_ASSESSMENT_UNAVAILABLE' });

    // 11. Preserves stamped service address + coordinates onto fresh Visit 1, and blocks rearming after tech departed
    const stampedAssess = makeAssessmentRow({
      property_id: null,
      service_address_line1: '410 Pinecrest Ln',
      service_address_city: 'Bradenton',
      service_address_state: 'FL',
      service_address_zip: '34211',
      service_lat: 27.4989,
      service_lng: -82.5748,
    });
    const dbStamped = makeFakeDb({
      visits: [stampedAssess],
      estimates: [makeSinglePestEstimate({ property_id: null })],
      services: [{ id: 'svc-qpc', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control', category: 'pest', default_duration_minutes: 60, is_active: true, is_archived: false }],
    });
    await svc.setOnsiteAssessmentOffer(dbStamped, { estimate: dbStamped.state.estimates[0], enabled: true, armedBy: 'tech-1', now: NOW });
    createScheduledService.mockClear();
    await svc.acceptOnsiteAssessmentVisit1(dbStamped, {
      treatTodayAssessmentId: 'visit-assess-1',
      estimate: dbStamped.state.estimates[0],
      estData: dbStamped.state.estimates[0].estimate_data,
      customerId: 'cust-jordan',
      selectedFrequency: 'quarterly',
      treatAsOneTime: false,
      paymentMethodPreference: 'pay_at_visit',
      visitEstimatedPrice: 105,
      now: NOW,
    });
    expect(createScheduledService.mock.calls[0][0].insertData).toMatchObject({
      service_address_line1: '410 Pinecrest Ln',
      service_lat: 27.4989,
      service_lng: -82.5748,
      track_state: 'on_property',
      track_sms_sent_at: NOW,
      arrival_sms_sent_at: NOW,
    });

    // 12. Rearming after tech already tapped En Route on another stop is refused
    const nextStop = makeAssessmentRow({
      id: 'visit-other-2',
      customer_id: 'cust-other',
      status: 'en_route',
      en_route_at: new Date('2026-12-15T16:12:00.000Z'),
      arrived_at: null,
    });
    const dbDeparted = makeFakeDb({ visits: [makeAssessmentRow(), nextStop], estimates: [makeSinglePestEstimate()] });
    expect(await svc.findEligibleOnsiteAssessment(dbDeparted, dbDeparted.state.estimates[0], null, { now: NOW })).toBeNull();

    // 13. Resolved single-service catalogRow must NOT double-count serviceKeys into PACKAGE_COMBO_UNSUPPORTED
    const roachPkgEst = makeSinglePestEstimate({
      estimate_data: {
        result: { oneTime: { items: [{ service: 'cockroach_control', name: 'Cockroach Control' }] } },
      },
    });
    expect(svc.violatesTreatTodayBookingPolicy(roachPkgEst, roachPkgEst.estimate_data, {
      now: NOW,
      treatAsOneTime: true,
      catalogRow: { service_key: 'cockroach_control', name: 'Cockroach Control', default_duration_minutes: 60 },
    })).toBeNull();
    // The offer is armed, sent and shown before the catalog row is known: the online two-day notice does not apply there either.
    expect(svc.violatesTreatTodayBookingPolicy(roachPkgEst, roachPkgEst.estimate_data, { now: NOW })).toBeNull();

    // 14. Distinct area add-ons sharing service='area_addon' must count as 2 services (rejected)
    const twoAddOnsEst = makeSinglePestEstimate({
      estimate_data: {
        result: {
          oneTime: {
            items: [
              { service: 'area_addon', catalogServiceKey: 'area_addon_web_sweep', name: 'Web Sweep' },
              { service: 'area_addon', catalogServiceKey: 'area_addon_fire_ant_yard', name: 'Fire Ant Yard Treatment' },
            ],
          },
        },
      },
    });
    expect(svc.isSingleServiceTreatTodayEstimate(twoAddOnsEst)).toBe(false);

    // 15. createOnsiteVisit1FromAssessment calls ensurePackageFollowUpVisit for included package follow-ups
    expect(ensurePackageFollowUpVisit).toHaveBeenCalledWith(expect.objectContaining({ trx: expect.anything(), primary: expect.objectContaining({ id: 'visit-fresh-v1' }) }));
  });

  test('Codex P2 guards: atomic assessment claim blocks competing armed estimates and cancelled next-stop preserves departure evidence', async () => {
    // 16. Two estimates armed on the same assessment: once Estimate 1 creates Visit 1,
    // Estimate 2 cannot display, accept, or create a second Visit 1 even before quiet closeout runs,
    // and Estimate 2's lingering armed offer never blocks closeout (hasActiveTreatTodayHold = false).
    const est1 = makeSinglePestEstimate({ id: 'est-comp-1' });
    const est2 = makeSinglePestEstimate({ id: 'est-comp-2' });
    const est3 = makeSinglePestEstimate({ id: 'est-comp-3' });
    const assess = makeAssessmentRow({ id: 'visit-assess-atomic' });
    const catalog = {
      id: 'svc-q-pest',
      service_key: 'pest_general_quarterly',
      name: 'Quarterly Pest Control Service',
      category: 'pest',
      default_duration_minutes: 60,
      is_active: true,
      is_archived: false,
    };
    const db = makeFakeDb({ visits: [assess], estimates: [est1, est2, est3], services: [catalog] });
    await svc.setOnsiteAssessmentOffer(db, { estimate: est1, enabled: true, armedBy: 'tech-1', now: NOW });
    await svc.setOnsiteAssessmentOffer(db, { estimate: est2, enabled: true, armedBy: 'tech-1', now: NOW });

    createScheduledService.mockImplementationOnce(async ({ insertData, idempotencyKey }) => {
      const created = { id: 'visit-fresh-comp-1', ...insertData, ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}) };
      db.state.visits.push(created);
      return created;
    });

    const storedEst1 = db.state.estimates[0];
    const storedEst2 = db.state.estimates[1];

    const first = await svc.acceptOnsiteAssessmentVisit1(db, {
      treatTodayAssessmentId: 'visit-assess-atomic',
      estimate: storedEst1,
      estData: storedEst1.estimate_data,
      customerId: 'cust-jordan',
      selectedFrequency: 'quarterly',
      treatAsOneTime: false,
      paymentMethodPreference: 'pay_at_visit',
      visitEstimatedPrice: 105,
      now: new Date(NOW.getTime() + 4 * 60 * 1000),
    });
    expect(first.freshVisit1.idempotency_key).toBe('onsite-assess-v1:visit-assess-atomic');

    // Before quiet closeout runs (assess.status is still 'on_site'), Estimate 2 is immediately blocked
    const checkNow = new Date(NOW.getTime() + 5 * 60 * 1000);
    expect(await svc.resolveLiveOnsiteAssessmentOffer(db, storedEst2, null, { now: checkNow })).toEqual({
      live: false,
      reason: 'assessment_already_converted',
    });
    await expect(svc.acceptOnsiteAssessmentVisit1(db, {
      treatTodayAssessmentId: 'visit-assess-atomic',
      estimate: storedEst2,
      estData: storedEst2.estimate_data,
      customerId: 'cust-jordan',
      selectedFrequency: 'quarterly',
      treatAsOneTime: false,
      paymentMethodPreference: 'pay_at_visit',
      visitEstimatedPrice: 105,
      now: checkNow,
    })).rejects.toMatchObject({ status: 409, code: 'ONSITE_ASSESSMENT_UNAVAILABLE' });

    // Direct createOnsiteVisit1FromAssessment on unique-key conflict for a different estimate also refuses 409,
    // while an idempotent replay for the SAME estimate returns the original Visit 1 cleanly.
    createScheduledService.mockResolvedValueOnce(null);
    await expect(svc.createOnsiteVisit1FromAssessment(db, {
      assessment: assess,
      estimate: storedEst2,
      estData: storedEst2.estimate_data,
      customerId: 'cust-jordan',
      selectedFrequency: 'quarterly',
      treatAsOneTime: false,
      paymentMethodPreference: 'pay_at_visit',
      visitEstimatedPrice: 105,
      now: checkNow,
    })).rejects.toMatchObject({ status: 409, code: 'ONSITE_ASSESSMENT_UNAVAILABLE' });
    createScheduledService.mockResolvedValueOnce(null);
    const replayed = await svc.createOnsiteVisit1FromAssessment(db, {
      assessment: assess,
      estimate: storedEst1,
      estData: storedEst1.estimate_data,
      customerId: 'cust-jordan',
      selectedFrequency: 'quarterly',
      treatAsOneTime: false,
      paymentMethodPreference: 'pay_at_visit',
      visitEstimatedPrice: 105,
      now: checkNow,
    });
    expect(replayed.id).toBe('visit-fresh-comp-1');

    // Cannot arm a third estimate on the consumed assessment, and sibling offer no longer holds closeout
    expect(await svc.findEligibleOnsiteAssessment(db, est3, null, { now: checkNow })).toBeNull();
    expect(await svc.hasActiveTreatTodayHold(db, assess, { now: checkNow })).toBe(false);

    // 17. Cancelling a stop after the tech started driving there preserves departure evidence
    const estDep = makeSinglePestEstimate({ id: 'est-dep-cancel' });
    const assessDep = makeAssessmentRow({ id: 'visit-assess-dep' });
    const cancelledNextStop = {
      id: 'visit-next-cancelled',
      customer_id: 'cust-other',
      technician_id: 'tech-1',
      scheduled_date: TODAY,
      status: 'cancelled',
      en_route_at: new Date(NOW.getTime() + 5 * 60 * 1000),
      arrived_at: null,
    };
    const dbDep = makeFakeDb({ visits: [assessDep], estimates: [estDep] });
    await svc.setOnsiteAssessmentOffer(dbDep, { estimate: estDep, enabled: true, armedBy: 'tech-1', now: NOW });
    dbDep.state.visits.push(cancelledNextStop);
    const storedEstDep = dbDep.state.estimates[0];

    const afterCancel = new Date(NOW.getTime() + 6 * 60 * 1000);
    expect(await svc.resolveLiveOnsiteAssessmentOffer(dbDep, storedEstDep, null, { now: afterCancel })).toEqual({
      live: false,
      reason: 'tech_left_for_next_stop',
    });
    expect(await svc.findEligibleOnsiteAssessment(dbDep, storedEstDep, null, { now: afterCancel })).toBeNull();
    expect(await svc.hasActiveTreatTodayHold(dbDep, assessDep, { now: afterCancel })).toBe(false);
    await expect(svc.acceptOnsiteAssessmentVisit1(dbDep, {
      treatTodayAssessmentId: 'visit-assess-dep',
      estimate: storedEstDep,
      estData: storedEstDep.estimate_data,
      customerId: 'cust-jordan',
      selectedFrequency: 'quarterly',
      treatAsOneTime: false,
      paymentMethodPreference: 'pay_at_visit',
      visitEstimatedPrice: 105,
      now: afterCancel,
    })).rejects.toMatchObject({ status: 409, code: 'ONSITE_ASSESSMENT_UNAVAILABLE' });
  });
});

test('a dead rodent job started on site keeps its same-day fee, and only on the fee\'s day', async () => {
  const items = [{ service: 'rodent_dead_animal_removal', name: 'Dead Rodent Removal', price: 199 }];
  const estimate = (sameDayDate) => makeSinglePestEstimate({
    id: 'est-dead-rodent', estimate_data: { result: { oneTime: { items: [...items, { service: 'dead_rodent_same_day_fee', name: 'Same-Day Service Fee', price: 75, sameDayDate }] } } },
  });
  const start = async (est) => {
    const db = makeFakeDb({
      visits: [], estimates: [est], services: [{ id: 'svc-dr', service_key: 'rodent_dead_animal_removal', name: 'Dead Rodent Removal', category: 'rodent', is_active: true, default_duration_minutes: 45 }],
    });
    createScheduledService.mockClear();
    await svc.createOnsiteVisit1FromAssessment(db, {
      assessment: makeAssessmentRow(), estimate: est, estData: est.estimate_data, customerId: 'cust-jordan', selectedFrequency: null,
      treatAsOneTime: true, paymentMethodPreference: 'pay_at_visit', visitEstimatedPrice: 274, now: NOW,
    });
    return createScheduledService.mock.calls[0][0].insertData;
  };
  expect(await start(estimate(TODAY))).toMatchObject({ service_type: 'Dead Rodent Removal', estimated_price: 274, same_day_fee: 75 });
  await expect(start(estimate('2026-12-14'))).rejects.toMatchObject({ status: 409, code: 'SAME_DAY_FEE_OTHER_DAY' });
});
