// "Book a free Waves Assessment first" from an estimate (routes/estimate-assessment-public.js). The
// inspection page's helpers, the estimate predicates and the booking engine are stubbed at their seams.
// Invariants: only an open estimate with a customer at the estimate's property is offered or booked; an
// open assessment answers already_booked; the commit books the assessment for the estimate's own customer
// with this page's source and alert, never linked to the estimate. Synthetic data.

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockInspection = {
  addressUnverifiedBody: jest.requireActual('../routes/inspection-public')._internals.addressUnverifiedBody,
  addressDisplay: jest.fn(({ line1, city }) => [line1, city].filter(Boolean).join(', ')),
  maskPhone: jest.fn(() => '•••-•••-0100'),
  bookingRange: jest.fn(() => ({ rangeFrom: '2026-10-27', rangeTo: '2026-11-09' })),
  searchParseOpts: jest.fn(() => ({})),
  loadAssessmentCatalog: jest.fn(),
  buildAvailabilityForLead: jest.fn(),
  assessmentServiceLines: jest.fn(),
  assessmentLineUnchanged: jest.fn(),
  shapeAvailability: jest.fn((built, range) => ({ ...built, rangeFrom: range.rangeFrom, rangeTo: range.rangeTo })),
  findSlotIn: jest.fn(),
  commitWindowFailure: jest.fn(() => null),
  parseCommitBody: jest.requireActual('../routes/inspection-public')._internals.parseCommitBody,
  customerAddressFields: jest.requireActual('../routes/inspection-public')._internals.customerAddressFields,
  zoneFunnelInputs: jest.requireActual('../routes/inspection-public')._internals.zoneFunnelInputs,
  findOpenVisit: jest.fn(),
  visitShape: jest.fn((row) => ({ date: row.scheduled_date, window: { start: '09:00', end: '11:00' }, serviceType: 'Waves Assessment' })),
  rescheduleUrlFor: jest.fn(async () => '/reschedule/resched-token'),
  bookAssessmentVisit: jest.fn(),
  serviceAreaFailure: jest.fn(),
  finishCommittedBooking: jest.fn(async ({ date, bookingSlot }) => ({ success: true, state: 'ok', visit: { date, window: { start: bookingSlot.start_time } } })),
};
jest.mock('../routes/inspection-public', () => ({ _internals: mockInspection }));
jest.mock('../routes/estimate-public', () => ({
  ESTIMATE_TOKEN_RE: /^[A-Za-z0-9_-]{15,64}$/,
  isEstimateCustomerViewable: (row) => !row.archived_at && !['draft', 'expired'].includes(row.status),
  isEstimateAcceptActive: (row) => ['sent', 'viewed'].includes(row.status),
  // The real one-time verdict (the page's and the accept's own), loaded only when a quote needs it.
  isStructuralOneTimeOnlyEstimate: (...args) => jest.requireActual('../routes/estimate-public').isStructuralOneTimeOnlyEstimate(...args),
}));
const mockCallSideBlock = jest.fn(async () => false);
const mockBlockedUnderLock = jest.fn(async () => false);
jest.mock('../utils/estimate-claim-sql', () => ({
  callSideBlockForEstimateData: (...args) => mockCallSideBlock(...args),
  callSideBlockedUnderLock: (...args) => mockBlockedUnderLock(...args),
}));
const mockBookingInternals = { loadBookingConfig: jest.fn(async () => ({})), customerBookingLocation: jest.fn(), readRainOutlook: jest.fn(async () => null) };
jest.mock('../routes/booking', () => ({ _internals: mockBookingInternals }));
jest.mock('../services/scheduling/parse-when', () => ({
  parseWhen: jest.fn(async () => ({ dateFrom: '2026-11-02', dateTo: '2026-11-04', timeOfDay: 'morning', understood: true })),
  summarizeWindow: jest.fn(() => 'Morning times, Nov 2 to 4'),
}));
// Every limiter is a pass-through.
jest.mock('express-rate-limit', () => () => (_req, _res, next) => next());

const express = require('express');
const db = require('../models/db');
const router = require('../routes/estimate-assessment-public');

const TOKEN = 'estimateassessmenttoken1';
const CUSTOMER = {
  id: 'cust-1', first_name: 'Pat', last_name: 'Sample', phone: '+19415550100',
  address_line1: '100 Sample Way', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34205',
};
let estimateRow;
let customerRow;
// scheduled_services rows the completed-assessment read can see: { status, when (completion instant) }.
let visitRows;
// A scheduled_services query stub that applies the query's own status filter and date floor (the whereRaw binding)
// to visitRows, so the test proves the rule the SQL states: completed only, on or after the floor.
function visitChain() {
  const f = { status: null, since: null };
  const chain = {};
  chain.leftJoin = jest.fn(() => chain);
  chain.where = jest.fn((col, val) => { if (col === 'scheduled_services.status') f.status = val; return chain; });
  chain.whereRaw = jest.fn((_sql, bindings) => { f.since = bindings[0]; return chain; });
  chain.first = jest.fn(async () => {
    if (visitRows instanceof Error) throw visitRows;
    return visitRows.find((r) => r.status === f.status && new Date(r.when) >= f.since);
  });
  return chain;
}
function tableChain(table) {
  if (table === 'scheduled_services') return visitChain();
  const chain = {};
  for (const m of ['where', 'whereNull']) chain[m] = jest.fn(() => chain);
  chain.first = jest.fn(async () => (table === 'estimates' ? estimateRow : table === 'customers' ? customerRow : undefined));
  return chain;
}
const DAY = 24 * 60 * 60 * 1000;
const CREATED = '2026-10-20T14:00:00Z';
const daysBeforeCreated = (n) => new Date(new Date(CREATED).getTime() - n * DAY).toISOString();
function estimate(overrides = {}) {
  return {
    id: 'est-1', token: TOKEN, estimate_slug: 'EST-2026-0042', status: 'sent', archived_at: null, created_at: CREATED,
    customer_id: 'cust-1', address: '100 Sample Way, Bradenton, FL 34205', estimate_group_id: null,
    estimate_data: {},
    ...overrides,
  };
}

beforeEach(() => {
  estimateRow = estimate();
  customerRow = { ...CUSTOMER };
  visitRows = [];
  db.mockReset().mockImplementation(tableChain);
  for (const fn of Object.values(mockInspection)) if (jest.isMockFunction(fn)) fn.mockClear();
  mockInspection.loadAssessmentCatalog.mockResolvedValue({ serviceId: 'svc-assessment', serviceType: 'Waves Assessment', durationMinutes: 45 });
  mockInspection.buildAvailabilityForLead.mockResolvedValue({ days: [{ date: '2026-11-03', slots: [{ start_time: '09:00', end_time: '09:45' }] }], slots: [], nearby: false });
  mockInspection.assessmentServiceLines.mockResolvedValue({});
  mockInspection.assessmentLineUnchanged.mockResolvedValue(true);
  mockInspection.findSlotIn.mockImplementation((day, date, time) => day?.days?.find((d) => d.date === date)?.slots?.find((s) => s.start_time === time) || null);
  mockInspection.findOpenVisit.mockResolvedValue(null);
  mockInspection.serviceAreaFailure.mockReset().mockResolvedValue(null);
  mockInspection.bookAssessmentVisit.mockResolvedValue({ ok: true, body: { booking: { id: 'sba-1' } } });
  mockBookingInternals.customerBookingLocation.mockReset().mockResolvedValue({ lat: 27.45, lng: -82.55 });
  mockCallSideBlock.mockClear();
  mockBlockedUnderLock.mockReset().mockResolvedValue(false);
});

async function call(path, { method = 'GET', body } = {}) {
  const app = express();
  app.use(express.json());
  app.use('/api/public/estimate-assessment', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/public/estimate-assessment/${path}`, {
      method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  } finally {
    server.close();
  }
}

describe('GET /:token', () => {
  test('an open estimate: the page contract, the customer the estimate was sent to, the catalog duration, no-store', async () => {
    const res = await call(TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      state: 'ok', needs_address: false, selfServeNotice: true, durationMinutes: 45,
      lead: { first_name: 'Pat', phone_masked: '•••-•••-0100', has_address: true, address_display: '100 Sample Way, Bradenton' },
      availability: { days: [{ date: '2026-11-03' }], rangeFrom: '2026-10-27' },
    });
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    expect(mockInspection.buildAvailabilityForLead).toHaveBeenCalledWith({ lat: 27.45, lng: -82.55 }, expect.objectContaining({ duration: 45 }));
  });

  test('the forecast is asked for before the county check answers, so the visitor does not wait for one after the other', async () => {
    mockBookingInternals.readRainOutlook.mockClear();
    let askedFirst = null;
    mockInspection.serviceAreaFailure.mockImplementation(async () => {
      askedFirst = mockBookingInternals.readRainOutlook.mock.calls.length > 0;
      return null;
    });
    expect((await call(TOKEN)).body.state).toBe('ok');
    expect(askedFirst).toBe(true);
  });

  test.each([
    ['an unknown token', () => { estimateRow = undefined; }],
    ['a malformed token', null, 'bad!'],
    ['a draft', () => { estimateRow = estimate({ status: 'draft' }); }],
    ['an archived estimate', () => { estimateRow = estimate({ archived_at: '2026-10-01T00:00:00Z' }); }],
    ['a call-side block', () => { mockCallSideBlock.mockResolvedValueOnce(true); }],
  ])('%s: the generic 404', async (_label, arrange, token = TOKEN) => {
    if (arrange) arrange();
    expect(await call(token)).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(mockInspection.buildAvailabilityForLead).not.toHaveBeenCalled();
  });

  test.each([
    ['an accepted estimate', () => { estimateRow = estimate({ status: 'accepted' }); }],
    ['a property group', () => { estimateRow = estimate({ estimate_group_id: 'group-1' }); }],
    ['an estimate drafted from a visit', () => { estimateRow = estimate({ estimate_data: { scheduled_service_id: 'visit-9' } }); }],
    ['no customer account', () => { estimateRow = estimate({ customer_id: null }); }],
    ['a customer at another property', () => { customerRow = { ...CUSTOMER, address_line1: '9 Other Road' }; }],
  ])('%s: gone, with no times', async (_label, arrange) => {
    arrange();
    expect(await call(TOKEN)).toMatchObject({ status: 200, body: { state: 'gone' } });
    expect(mockInspection.buildAvailabilityForLead).not.toHaveBeenCalled();
  });

  // Any date, past-due included (pre-push audit P1): the commit's per-customer assessment lane dedupe counts those too.
  test('an open assessment, of any date: already_booked with the visit and its reschedule link', async () => {
    mockInspection.findOpenVisit.mockResolvedValue({ id: 'visit-1', scheduled_date: '2026-11-03' });
    const res = await call(TOKEN);
    expect(res.body).toMatchObject({
      state: 'already_booked', code: 'ALREADY_BOOKED', rescheduleUrl: '/reschedule/resched-token',
      visit: { date: '2026-11-03' }, lead: { first_name: 'Pat' },
    });
    expect(mockInspection.findOpenVisit).toHaveBeenCalledWith(db, 'cust-1', { assessmentOnly: true });
  });

  // Codex #6877 P2: the inspection page's own service-area check, at the pin and the stored address.
  test('out of the service area: gone, with no times built; the check ran at the pin and the stored address', async () => {
    mockInspection.serviceAreaFailure.mockResolvedValue({ failure: 'out_of_area', county: 'Lee' });
    expect(await call(TOKEN)).toMatchObject({ status: 200, body: { state: 'gone' } });
    expect(mockInspection.serviceAreaFailure).toHaveBeenCalledWith({ lat: 27.45, lng: -82.55 }, expect.objectContaining({ zip: '34205' }));
    expect(mockInspection.buildAvailabilityForLead).not.toHaveBeenCalled();
  });

  test('a service-area check that cannot answer: the service-area notice, no times', async () => {
    mockInspection.serviceAreaFailure.mockResolvedValue({ failure: 'service_area_unavailable' });
    expect((await call(TOKEN)).body).toMatchObject({ state: 'ok', availability: null, service_area_unavailable: true });
    expect(mockInspection.buildAvailabilityForLead).not.toHaveBeenCalled();
  });

  // The gap: a customer self-booked a free assessment, the tech completed it, staff sent the estimate afterwards.
  describe('a completed Waves Assessment that was the look for this estimate', () => {
    test.each([
      ['completed 3 days after the estimate was drafted', 'completed', new Date(new Date(CREATED).getTime() + 3 * DAY).toISOString()],
      ['completed 29 days before the estimate was created', 'completed', daysBeforeCreated(29)],
    ])('%s: gone, with no times', async (_label, status, when) => {
      visitRows = [{ status, when }];
      expect(await call(TOKEN)).toMatchObject({ status: 200, body: { state: 'gone' } });
      expect(mockInspection.buildAvailabilityForLead).not.toHaveBeenCalled();
    });

    test.each([
      ['completed 45 days before the estimate was created', 'completed', daysBeforeCreated(45)],
      ['cancelled', 'cancelled', daysBeforeCreated(0)],
      ['no_show', 'no_show', daysBeforeCreated(0)],
    ])('%s: still offered', async (_label, status, when) => {
      visitRows = [{ status, when }];
      expect(await call(TOKEN)).toMatchObject({ status: 200, body: { state: 'ok' } });
    });

    test('the read is the router\'s assessment identity on the estimate\'s customer, floored 30 days before creation', async () => {
      visitRows = [{ status: 'completed', when: daysBeforeCreated(1) }];
      await call(TOKEN);
      const chain = db.mock.results.find((r) => r.value.leftJoin).value;
      expect(chain.where).toHaveBeenCalledWith('scheduled_services.customer_id', 'cust-1');
      expect(chain.where).toHaveBeenCalledWith('scheduled_services.status', 'completed');
      expect(chain.whereRaw.mock.calls[0][1][0].toISOString()).toBe(daysBeforeCreated(30));
    });

    test('an open assessment still answers already_booked, ahead of the completed-look check', async () => {
      visitRows = [{ status: 'completed', when: daysBeforeCreated(1) }];
      mockInspection.findOpenVisit.mockResolvedValue({ id: 'visit-1', scheduled_date: '2026-11-03' });
      expect((await call(TOKEN)).body).toMatchObject({ state: 'already_booked' });
    });

    test('POST (book): gone, nothing booked', async () => {
      visitRows = [{ status: 'completed', when: daysBeforeCreated(-3) }];
      expect(await call(TOKEN, { method: 'POST', body: { date: '2026-11-03', time: '09:00' } })).toMatchObject({ status: 200, body: { state: 'gone' } });
      expect(mockInspection.bookAssessmentVisit).not.toHaveBeenCalled();
    });

    test('a failed read keeps today\'s answer (the offer stays), logs a warning, and does not 500', async () => {
      const logger = require('../services/logger');
      logger.warn.mockClear();
      visitRows = Object.assign(new Error('boom'), { code: 'XX000' });
      expect(await call(TOKEN)).toMatchObject({ status: 200, body: { state: 'ok' } });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('completed-assessment check skipped for estimate est-1'));
    });
  });

  test('an excluded locality (Punta Gorda) is gone before any location work, and /data never offers it', async () => {
    customerRow = { ...CUSTOMER, city: 'Punta Gorda' };
    expect((await call(TOKEN)).body).toEqual({ state: 'gone' });
    expect(mockBookingInternals.customerBookingLocation).not.toHaveBeenCalled();
    expect(await router._internals.assessmentFirstFor(estimate(), { open: true })).toBeNull();
  });

  // The 2026-11-23 hold (a second technician was hired, so it ended): every place on it is offered the assessment again.
  test.each([
    [{ city: 'Port Charlotte', zip: '33981' }], [{ city: 'Gulf Cove' }], [{ city: 'Deep Creek' }], [{ city: 'Charlotte Harbor' }],
    [{ city: 'Rotonda West' }], [{ city: 'Placida' }],
    [{ city: 'Boca Grande' }], [{ city: 'Babcock Ranch' }], [{ city: null, zip: '33947' }], [{ city: '', zip: '33983' }],
    [{ city: 'Port Charlotte', zip: '33948' }], [{ city: 'Englewood', zip: '34223' }], [{ city: null, zip: '33952' }], [{ city: '', zip: '34224' }],
  ])('a place held on 2026-11-23 %j is served again: offered the assessment', async (place) => {
    const zip = place.zip || '34205';
    customerRow = { ...CUSTOMER, zip, ...place };
    estimateRow = estimate({ address: `100 Sample Way, ${place.city || 'Somewhere'}, FL ${zip}` });
    expect((await call(TOKEN)).body).not.toEqual({ state: 'gone' });
    expect(mockBookingInternals.customerBookingLocation).toHaveBeenCalled();
  });

  test('North Port is still offered the assessment', async () => {
    customerRow = { ...CUSTOMER, city: 'North Port', zip: '34287' };
    estimateRow = estimate({ address: '100 Sample Way, North Port, FL 34287' });
    expect((await call(TOKEN)).body).not.toEqual({ state: 'gone' });
    expect(mockBookingInternals.customerBookingLocation).toHaveBeenCalled();
  });

  test('a customer\'s own plan quote that staff changed: gone before any location work, and /data never offers it (codex pre-push P1)', async () => {
    estimateRow = estimate({ source: 'plan_start', bill_by_invoice: true });
    expect((await call(TOKEN)).body).toEqual({ state: 'gone' });
    expect(mockBookingInternals.customerBookingLocation).not.toHaveBeenCalled();
    expect(await router._internals.assessmentFirstFor(estimateRow, { open: true })).toBeNull();
    // The same quote with neither option on is offered as before.
    estimateRow = estimate({ source: 'plan_start' });
    expect(await router._internals.assessmentFirstFor(estimateRow, { open: true })).toEqual({ url: `/estimate/${TOKEN}/assessment` });
  });

  test('no booking location (a pin under review): the service-area notice, no times', async () => {
    mockBookingInternals.customerBookingLocation.mockResolvedValue(null);
    expect((await call(TOKEN)).body).toMatchObject({ state: 'ok', availability: null, service_area_unavailable: true });
  });
});

describe('POST /:token/find-slots', () => {
  test('searches at the customer pin with the catalog duration', async () => {
    const res = await call(`${TOKEN}/find-slots`, { method: 'POST', body: { query: 'next tuesday morning' } });
    expect(res).toMatchObject({ status: 200, body: { summary: 'Morning times, Nov 2 to 4', time_of_day: 'morning', availability: { days: [{ date: '2026-11-03' }] } } });
    expect(mockInspection.buildAvailabilityForLead).toHaveBeenCalledWith({ lat: 27.45, lng: -82.55 }, expect.objectContaining({ rangeFrom: '2026-11-02', duration: 45, timeOfDay: 'morning' }));
  });

  test('an empty query is a 400, an already-booked customer the page state', async () => {
    expect((await call(`${TOKEN}/find-slots`, { method: 'POST', body: { query: ' ' } })).status).toBe(400);
    mockInspection.findOpenVisit.mockResolvedValue({ id: 'visit-1', scheduled_date: '2026-11-03' });
    expect((await call(`${TOKEN}/find-slots`, { method: 'POST', body: { query: 'tuesday' } })).body).toMatchObject({ state: 'already_booked' });
  });
});

describe('POST /:token (book)', () => {
  const book = (body = { date: '2026-11-03', time: '09:00', notes: 'Gate code is with the office' }) => call(TOKEN, { method: 'POST', body });

  test('books the assessment for the estimate\'s customer at its pin, with this page\'s source and alert, never linked to the estimate', async () => {
    const res = await book();
    expect(res).toMatchObject({ status: 200, body: { success: true, state: 'ok', visit: { date: '2026-11-03' } } });
    const args = mockInspection.bookAssessmentVisit.mock.calls[0][0];
    expect(args).toMatchObject({
      date: '2026-11-03', custRow: expect.objectContaining({ id: 'cust-1' }), bookingLocation: { lat: 27.45, lng: -82.55 },
      bookingSlot: { start_time: '09:00', end_time: '09:45' },
      source: 'estimate_assessment_link', alertLabel: '🔁 Free Waves Assessment booked from an estimate:',
    });
    expect(args).not.toHaveProperty('leadDedupe');
    expect(JSON.stringify(args)).not.toContain('source_estimate_id');
    // The booking transaction re-checks this estimate (estimateGuard, below).
    expect(args.estimateGuard).toMatchObject({ estimateId: 'est-1', revalidate: expect.any(Function) });
    expect(mockInspection.finishCommittedBooking.mock.calls[0][0].notes)
      .toBe('Booked from estimate EST-2026-0042. Customer note: Gate code is with the office');
  });

  test('a time that is not in a fresh build: 409 SLOT_TAKEN with fresh times, nothing booked', async () => {
    const res = await book({ date: '2026-11-03', time: '13:00' });
    expect(res).toMatchObject({ status: 409, body: { code: 'SLOT_TAKEN', availability: { days: [{ date: '2026-11-03' }] } } });
    expect(mockInspection.bookAssessmentVisit).not.toHaveBeenCalled();
  });

  test('a customer\'s own plan quote that staff changed: gone, and nothing booked (codex pre-push P1)', async () => {
    estimateRow = estimate({ source: 'plan_restart', show_one_time_option: true });
    expect(await book()).toMatchObject({ status: 200, body: { state: 'gone' } });
    expect(mockInspection.bookAssessmentVisit).not.toHaveBeenCalled();
  });

  test('out of the service area at commit: gone, and nothing booked', async () => {
    mockInspection.serviceAreaFailure.mockResolvedValue({ failure: 'out_of_area' });
    expect(await book()).toMatchObject({ status: 200, body: { state: 'gone' } });
    expect(mockInspection.bookAssessmentVisit).not.toHaveBeenCalled();
  });

  test('a malformed body is a 400 before any read', async () => {
    expect((await book({ date: 'tomorrow', time: '9am' })).status).toBe(400);
    expect(db).not.toHaveBeenCalled();
  });

  test('the per-customer assessment lane caught a duplicate: the already_booked state', async () => {
    mockInspection.bookAssessmentVisit.mockResolvedValue({ ok: false, status: 409, code: 'ALREADY_BOOKED', error: 'x' });
    mockInspection.findOpenVisit.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'visit-2', scheduled_date: '2026-11-03' });
    expect((await book()).body).toMatchObject({ state: 'already_booked', visit: { date: '2026-11-03' } });
  });

  test('the estimate stopped qualifying inside the booking transaction: the page state for it now', async () => {
    mockInspection.bookAssessmentVisit.mockImplementation(async () => {
      estimateRow = estimate({ status: 'accepted' });
      return { ok: false, status: 409, code: 'ESTIMATE_CHANGED', error: 'This estimate just changed — please refresh the page.' };
    });
    expect(await book()).toMatchObject({ status: 200, body: { state: 'gone' } });
  });

  test('a 409 at commit after which the property reads out of the area: gone, not a retry loop', async () => {
    mockInspection.bookAssessmentVisit.mockImplementation(async () => {
      mockInspection.serviceAreaFailure.mockResolvedValue({ failure: 'out_of_area' });
      return { ok: false, status: 409, code: 'LOCATION_CHANGED_RETRY', error: 'Your address just changed — please pick a time again.' };
    });
    expect(await book()).toMatchObject({ status: 200, body: { state: 'gone' } });
  });

  test('a slot race at commit: 409 SLOT_TAKEN with fresh times', async () => {
    mockInspection.bookAssessmentVisit.mockResolvedValue({ ok: false, status: 409, code: 'SLOT_TAKEN', error: 'That time was just taken.' });
    expect(await book()).toMatchObject({ status: 409, body: { code: 'SLOT_TAKEN', error: 'That time was just taken.' } });
  });
});

// Pre-push audit rule (AGENTS.md): the commit re-checks the preflight read on the locked row, inside the booking
// transaction createSelfBooking runs the guard in.
// Owner 2026-11-21 (assessments go by the lead's service interest): the estimate's OWN lead decides the line, so a
// customer's newer inquiry for another service does not move this estimate's assessment to another technician.
describe('the assessment line reads the estimate\'s own lead', () => {
  const offer = require('../services/estimate-consultation-offer');
  let linked;
  beforeEach(() => { linked = jest.spyOn(offer, 'linkedLeadIdFor').mockResolvedValue('lead-9'); });
  afterEach(() => { linked.mockRestore(); delete process.env.GATE_SERVICE_LINE_MAP; });

  test('map off: the lead is not read and no lead id is passed', async () => {
    await call(TOKEN);
    expect(linked).not.toHaveBeenCalled();
    expect(mockInspection.buildAvailabilityForLead.mock.calls[0][1]).toMatchObject({ customer: expect.objectContaining({ id: 'cust-1' }), leadId: null });
  });

  test('map in shadow: no request reads the lead; the booking hands the shadow recorder a read to run after it', async () => {
    process.env.GATE_SERVICE_LINE_MAP = 'shadow';
    // A lead lookup that fails must not fail a public request in shadow: nothing routes by it yet.
    linked.mockRejectedValue(new Error('lead read failed'));
    expect((await call(TOKEN)).status).toBe(200);
    const res = await call(TOKEN, { method: 'POST', body: { date: '2026-11-03', time: '09:00' } });
    expect(res.status).toBe(200);
    expect(linked).not.toHaveBeenCalled();
    expect(mockInspection.buildAvailabilityForLead.mock.calls[0][1]).toMatchObject({ leadId: null });
    // The recorder runs this after the booking, best-effort (line-technician shadowLeadId).
    const { lineLeadId } = mockInspection.bookAssessmentVisit.mock.calls[0][0];
    expect(lineLeadId).toEqual(expect.any(Function));
    linked.mockResolvedValue('lead-9');
    await expect(lineLeadId()).resolves.toBe('lead-9');
    expect(linked).toHaveBeenCalledWith('est-1', expect.anything());
  });

  test('the commit reads its line once and re-checks it on the booking transaction', async () => {
    process.env.GATE_SERVICE_LINE_MAP = 'live';
    const scope = { serviceLines: ['general'] };
    mockInspection.assessmentServiceLines.mockResolvedValue(scope);
    const res = await call(TOKEN, { method: 'POST', body: { date: '2026-11-03', time: '09:00' } });
    expect(res.status).toBe(200);
    expect(mockInspection.assessmentServiceLines).toHaveBeenCalledWith(expect.objectContaining({ id: 'cust-1' }), 'lead-9');
    // The slot is found in a build for that scope.
    expect(mockInspection.buildAvailabilityForLead.mock.calls[0][1]).toMatchObject({ lineScope: scope, leadId: 'lead-9' });
    // The booking gets a slot guard for that scope. On ITS transaction the guard reads the estimate's link again
    // (the pointing leads held) and checks the line of the lead linked THEN.
    const args = mockInspection.bookAssessmentVisit.mock.calls[0][0];
    expect(args).toMatchObject({ lineLeadId: 'lead-9', slotGuard: expect.any(Function) });
    const stamped = { lead_id: 'lead-stamp', lead_linkage: 'strong' };
    const first = jest.fn(async () => ({ estimate_data: stamped }));
    const trx = jest.fn(() => ({ where: jest.fn(() => ({ first })) }));
    linked.mockClear();
    await expect(args.slotGuard(trx)).resolves.toBe(true);
    expect(trx).toHaveBeenCalledWith('estimates');
    expect(linked).toHaveBeenCalledWith('est-1', stamped, trx, { lock: true });
    expect(mockInspection.assessmentLineUnchanged).toHaveBeenCalledWith(trx, { lineScope: scope, customer: expect.objectContaining({ id: 'cust-1' }), leadId: 'lead-9' });
    // Staff linked the estimate to another lead since the request started: the guard checks THAT lead.
    linked.mockResolvedValue('lead-relinked');
    mockInspection.assessmentLineUnchanged.mockResolvedValue(false);
    await expect(args.slotGuard(trx)).resolves.toBe(false);
    expect(mockInspection.assessmentLineUnchanged).toHaveBeenLastCalledWith(trx, expect.objectContaining({ leadId: 'lead-relinked' }));
    // The map went off live in between: no line was read for a build then, and the guard reads nothing.
    process.env.GATE_SERVICE_LINE_MAP = 'shadow';
    trx.mockClear();
    await expect(args.slotGuard(trx)).resolves.toBe(true);
    expect(trx).not.toHaveBeenCalled();
  });

  test('map live: the offer, the search, the commit check and the 409 refresh all pass the linked lead', async () => {
    process.env.GATE_SERVICE_LINE_MAP = 'live';
    estimateRow = estimate({ estimate_data: { lead_id: 'lead-9', lead_linkage: 'created' } });
    await call(TOKEN);
    await call(`${TOKEN}/find-slots`, { method: 'POST', body: { query: 'next tuesday morning' } });
    // A time that is not in the build: the commit check, then the refresh.
    const res = await call(TOKEN, { method: 'POST', body: { date: '2026-11-03', time: '13:00' } });
    expect(res.status).toBe(409);
    expect(linked).toHaveBeenCalledWith('est-1', expect.objectContaining({ lead_id: 'lead-9' }));
    const calls = mockInspection.buildAvailabilityForLead.mock.calls;
    expect(calls).toHaveLength(4);
    for (const [, opts] of calls) expect(opts).toMatchObject({ customer: expect.objectContaining({ id: 'cust-1' }), leadId: 'lead-9' });
  });

  test('map live, the booking refuses the slot after a relink: the fresh times are for the lead linked now', async () => {
    process.env.GATE_SERVICE_LINE_MAP = 'live';
    mockInspection.bookAssessmentVisit.mockImplementation(async () => {
      linked.mockResolvedValue('lead-new'); // staff linked the estimate to another lead while the booking ran
      return { ok: false, status: 409, code: 'SLOT_TAKEN', error: 'That time was just taken.' };
    });
    const res = await call(TOKEN, { method: 'POST', body: { date: '2026-11-03', time: '09:00' } });
    expect(res).toMatchObject({ status: 409, body: { code: 'SLOT_TAKEN' } });
    const calls = mockInspection.buildAvailabilityForLead.mock.calls;
    expect(calls[0][1]).toMatchObject({ leadId: 'lead-9' });
    expect(calls[calls.length - 1][1]).toMatchObject({ leadId: 'lead-new' });
  });

  test('map live, the time is not in the fresh build after a relink: the 409 times are for the lead linked now', async () => {
    process.env.GATE_SERVICE_LINE_MAP = 'live';
    const build = mockInspection.buildAvailabilityForLead.getMockImplementation();
    mockInspection.buildAvailabilityForLead.mockImplementationOnce(async (...args) => {
      linked.mockResolvedValue('lead-new'); // staff linked the estimate to another lead while the single-day build ran
      return build ? build(...args) : undefined;
    });
    const res = await call(TOKEN, { method: 'POST', body: { date: '2026-11-03', time: '13:00' } });
    expect(res).toMatchObject({ status: 409, body: { code: 'SLOT_TAKEN' } });
    expect(mockInspection.bookAssessmentVisit).not.toHaveBeenCalled();
    const calls = mockInspection.buildAvailabilityForLead.mock.calls;
    expect(calls[0][1]).toMatchObject({ leadId: 'lead-9' });
    expect(calls[calls.length - 1][1]).toMatchObject({ leadId: 'lead-new' });
  });

  test('map live, no unambiguous lead for the estimate: no lead id, so the customer is read', async () => {
    process.env.GATE_SERVICE_LINE_MAP = 'live';
    linked.mockResolvedValue(null);
    await call(TOKEN);
    expect(mockInspection.buildAvailabilityForLead.mock.calls[0][1]).toMatchObject({ customer: expect.objectContaining({ id: 'cust-1' }), leadId: null });
  });
});

describe('the in-transaction estimate guard', () => {
  const { estimateGuardFor } = router._internals;
  // A booking transaction stub: answers like db, and records which tables it read and whether the estimate was locked.
  function fakeTrx() {
    const reads = [];
    const trx = jest.fn((table) => {
      const q = { table, shared: false };
      reads.push(q);
      const chain = tableChain(table);
      chain.forShare = jest.fn(() => { q.shared = true; return chain; });
      return chain;
    });
    return { trx, reads };
  }
  const revalidate = (trx) => estimateGuardFor(estimate(), 'cust-1').revalidate(trx);

  test('ok: still open for the same customer, clear on the call side, at the property, no open assessment', async () => {
    const { trx, reads } = fakeTrx();
    expect(await revalidate(trx)).toBe('ok');
    expect(reads.find((q) => q.table === 'estimates').shared).toBe(true);
    expect(mockBlockedUnderLock).toHaveBeenCalledWith(trx, expect.objectContaining({ id: 'est-1' }));
    expect(mockInspection.findOpenVisit).toHaveBeenCalledWith(trx, 'cust-1', { assessmentOnly: true });
    expect(db).not.toHaveBeenCalled();
  });

  test.each([
    ['accepted meanwhile', () => { estimateRow = estimate({ status: 'accepted' }); }],
    ['moved to another customer', () => { estimateRow = estimate({ customer_id: 'cust-2' }); }],
    ['blocked on the call side', () => { mockBlockedUnderLock.mockResolvedValueOnce(true); }],
    ['the customer moved off the estimate\'s property', () => { customerRow = { ...CUSTOMER, zip: '34236' }; }],
    ['staff changed a customer\'s own plan quote meanwhile (codex pre-push P1)', () => { estimateRow = estimate({ source: 'plan_start', bill_by_invoice: true }); }],
  ])('%s: ineligible', async (_label, arrange) => {
    arrange();
    expect(await revalidate(fakeTrx().trx)).toBe('ineligible');
  });

  test('a completed assessment that was the look for the estimate: ineligible (the commit refuses it too)', async () => {
    visitRows = [{ status: 'completed', when: daysBeforeCreated(-3) }];
    expect(await revalidate(fakeTrx().trx)).toBe('ineligible');
  });

  test('an assessment booked since the page read: booked (createSelfBooking answers ALREADY_BOOKED)', async () => {
    mockInspection.findOpenVisit.mockResolvedValueOnce({ id: 'visit-9', scheduled_date: '2026-11-04' });
    expect(await revalidate(fakeTrx().trx)).toBe('booked');
  });
});

describe('assessmentFirstFor (/data)', () => {
  const { assessmentFirstFor } = router._internals;

  test('an eligible open estimate gets the booking page URL', async () => {
    expect(await assessmentFirstFor(estimate(), { open: true })).toEqual({ url: `/estimate/${TOKEN}/assessment` });
  });

  // Local audit P1: the offer matches the booking page's location verdict where it can without a network call.
  test('a stored pin outside the service area: nothing; inside it or with no saved pin: the offer', async () => {
    customerRow = { ...CUSTOMER, latitude: 25.7617, longitude: -80.1918 };
    expect(await assessmentFirstFor(estimate(), { open: true })).toBeNull();
    customerRow = { ...CUSTOMER, latitude: 27.4989, longitude: -82.5748 };
    expect(await assessmentFirstFor(estimate(), { open: true })).toEqual({ url: `/estimate/${TOKEN}/assessment` });
    customerRow = { ...CUSTOMER, latitude: null, longitude: null };
    expect(await assessmentFirstFor(estimate(), { open: true })).toEqual({ url: `/estimate/${TOKEN}/assessment` });
  });

  test('a completed assessment that was the look: no offer (/data); 45 days before creation or cancelled: the offer', async () => {
    visitRows = [{ status: 'completed', when: daysBeforeCreated(-3) }];
    expect(await assessmentFirstFor(estimate(), { open: true })).toBeNull();
    visitRows = [{ status: 'completed', when: daysBeforeCreated(45) }, { status: 'cancelled', when: daysBeforeCreated(0) }];
    expect(await assessmentFirstFor(estimate(), { open: true })).toEqual({ url: `/estimate/${TOKEN}/assessment` });
  });

  test('a failed completed-assessment read: the offer is unchanged and a warning is logged', async () => {
    const logger = require('../services/logger');
    logger.warn.mockClear();
    visitRows = new Error('boom');
    expect(await assessmentFirstFor(estimate(), { open: true })).toEqual({ url: `/estimate/${TOKEN}/assessment` });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('completed-assessment check skipped'));
  });

  test('a staff or document view, an open assessment, another property: nothing', async () => {
    expect(await assessmentFirstFor(estimate(), { open: false })).toBeNull();
    mockInspection.findOpenVisit.mockResolvedValueOnce({ id: 'visit-1', scheduled_date: '2026-11-03' });
    expect(await assessmentFirstFor(estimate(), { open: true })).toBeNull();
    customerRow = { ...CUSTOMER, zip: '34236' };
    expect(await assessmentFirstFor(estimate(), { open: true })).toBeNull();
  });
});

// Owner 2026-12-24: "this should only be for recurring".
describe('only a quote with a recurring plan offers the free visit', () => {
  const { assessmentFirstFor, estimateGuardFor } = router._internals;
  const ONE_TIME = { service: 'one_time_pest', name: 'One-Time Pest Treatment', price: 245 };
  const PLAN = { name: 'Pest Control', service: 'pest_control', mo: 45 };
  const quote = ({ plan = [], items = [], ...row }) => estimate({
    service_interest: 'Pest Control', monthly_total: 0, annual_total: 0,
    onetime_total: items.reduce((sum, item) => sum + item.price, 0),
    estimate_data: { result: { recurring: { services: plan }, oneTime: { items } } },
    ...row,
  });
  const oneTime = () => quote({ items: [ONE_TIME] });
  const OFFER = { url: `/estimate/${TOKEN}/assessment` };
  const book = () => call(TOKEN, { method: 'POST', body: { date: '2026-11-03', time: '09:00' } });

  test.each([
    ['recurring house pest', () => quote({ plan: [PLAN], monthly_total: 45, annual_total: 540 })],
    ['recurring plus one-time work', () => quote({ plan: [PLAN], items: [ONE_TIME], monthly_total: 45, annual_total: 540 })],
    ['a one-time or recurring choice', () => quote({ plan: [PLAN], items: [ONE_TIME], monthly_total: 45, show_one_time_option: true })],
    ['a plan priced only in the raw engine lines', () => quote({
      onetime_total: 245, estimate_data: { engineResult: { lineItems: [{ service: 'pest_control', monthly: 45 }], oneTime: { items: [ONE_TIME] } } },
    })],
  ])('%s: offered and booked', async (_label, build) => {
    estimateRow = build();
    expect(await assessmentFirstFor(estimateRow, { open: true })).toEqual(OFFER);
    expect((await book()).status).toBe(200);
    expect(mockInspection.bookAssessmentVisit).toHaveBeenCalledTimes(1);
  });

  test('one-time only: not on /data, and the page, the search, the booking and its re-check all refuse', async () => {
    estimateRow = oneTime();
    expect(await assessmentFirstFor(estimateRow, { open: true })).toBeNull();
    expect((await call(TOKEN)).body).toEqual({ state: 'gone' });
    expect((await call(`${TOKEN}/find-slots`, { method: 'POST', body: { query: 'next tuesday' } })).body).toEqual({ state: 'gone' });
    expect((await book()).body).toEqual({ state: 'gone' });
    expect(mockInspection.bookAssessmentVisit).not.toHaveBeenCalled();
    const trx = jest.fn((table) => Object.assign(tableChain(table), { forShare() { return this; } }));
    expect(await estimateGuardFor(estimateRow, 'cust-1').revalidate(trx)).toBe('ineligible');
  });

  test('one-time only with a visit already booked: still the booked state and its reschedule link', async () => {
    estimateRow = oneTime();
    mockInspection.findOpenVisit.mockResolvedValue({ id: 'visit-1', scheduled_date: '2026-11-03' });
    expect((await call(TOKEN)).body).toMatchObject({ state: 'already_booked', rescheduleUrl: '/reschedule/resched-token' });
  });

  test('a quote that shows neither: offered, and logged', async () => {
    const logger = require('../services/logger');
    logger.info.mockClear();
    expect(await assessmentFirstFor(quote({}), { open: true })).toEqual(OFFER);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('no recurring plan or one-time price found'));
  });
});

describe('Phase 2B-2b south-zone funnel and per-truck rule B parity', () => {
  test('GET, find-slots, commit rebuild, and 409 refresh pass customer address to buildAvailabilityForLead', async () => {
    await call(TOKEN);
    await call(`${TOKEN}/find-slots`, { method: 'POST', body: { query: 'next tuesday morning' } });
    await call(TOKEN, { method: 'POST', body: { date: '2026-11-03', time: '13:00' } });

    const expectedAddr = { line1: '100 Sample Way', line2: null, city: 'Bradenton', state: 'FL', zip: '34205' };
    expect(mockInspection.buildAvailabilityForLead).toHaveBeenCalledTimes(4);
    for (const [, opts] of mockInspection.buildAvailabilityForLead.mock.calls) {
      expect(opts.address).toEqual(expectedAddr);
    }
  });

  test('commit passes zoneAddress and slotGuard that enforces truckMayTakeDate before accepting', async () => {
    const zdf = require('../services/scheduling/zone-day-funnel');
    const truckSpy = jest.spyOn(zdf, 'truckMayTakeDate').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    try {
      const res = await call(TOKEN, { method: 'POST', body: { date: '2026-11-03', time: '09:00' } });
      expect(res.status).toBe(200);
      const args = mockInspection.bookAssessmentVisit.mock.calls[0][0];
      expect(args.zoneAddress(CUSTOMER)).toEqual({ address: '100 Sample Way, Bradenton, FL, 34205', city: 'Bradenton' });
      const trx = jest.fn();
      await expect(args.slotGuard(trx, { zone: { slug: 'south' } })).resolves.toBe(false);
      await expect(args.slotGuard(trx, { zone: { slug: 'south' } })).resolves.toBe(true);
      expect(truckSpy).toHaveBeenCalledWith(trx, { estimateZone: { slug: 'south' }, date: '2026-11-03', technicianId: null });
    } finally {
      truckSpy.mockRestore();
    }
  });
});

describe('a booking that cannot be saved (owner 2026-12-21)', () => {
  const alerts = require('../services/owner-alerts');
  let record;
  beforeEach(() => { record = jest.spyOn(alerts, 'recordOwnerAlert').mockResolvedValue({ ok: true }); });
  afterEach(() => record.mockRestore());
  const book = () => call(TOKEN, { method: 'POST', body: { date: '2026-11-03', time: '09:00' } });

  test('an unverified address keeps its reason and our phone, never "taken", and tells the office', async () => {
    mockInspection.bookAssessmentVisit.mockResolvedValue({ ok: false, status: 409, code: 'ADDRESS_UNVERIFIED', error: 'County records could not confirm this house number.' });
    const { status, body } = await book();
    expect(status).toBe(409);
    expect(body.code).toBe('ADDRESS_UNVERIFIED');
    expect(body.error).toMatch(/County records.*Call or text us at \(\d{3}\)/);
    expect(record).toHaveBeenCalledWith('booking-stuck', expect.objectContaining({ subject: { type: 'estimate', id: 'est-1' } }));
  });

  test('a thrown booking answers 500 and tells the office; a taken slot tells nobody', async () => {
    mockInspection.bookAssessmentVisit.mockRejectedValueOnce(new Error('boom'));
    expect((await book()).status).toBe(500);
    expect(record).toHaveBeenCalledTimes(1);
    mockInspection.bookAssessmentVisit.mockResolvedValue({ ok: false, status: 409, code: 'SLOT_TAKEN', error: 'taken' });
    expect((await book()).body.code).toBe('SLOT_TAKEN');
    expect(record).toHaveBeenCalledTimes(1);
  });
});
