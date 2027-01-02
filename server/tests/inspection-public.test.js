/**
 * Public lead consultation-booking link — /api/public/inspection/:token.
 * Gate off/expired/garbage token handling, GET state shapes, the idempotent
 * already_booked short-circuit, out-of-area refusal (no booking), slot_taken,
 * waitlist idempotency, and the createSelfBooking `callbackVisit` contract
 * (isCallback:false / dedupeLane:false, no lead_id, never converts).
 *
 * Codex pre-push audit 2026-09-24 (1 P0, 6 P1) added: the router-level
 * dark-gate middleware runs before every rate limiter; resolveServiceAddress
 * (stored address wins only when it actually resolves, supplied wins
 * otherwise, address_unresolved vs out_of_area is never conflated); the
 * find-slots address parameter; the address write-back onto an addressless/
 * unresolvable customer; and the two-phase per-lead advisory lock around
 * customer provisioning + booking (concurrent-commit dedupe, converted-lead
 * refusal under the lock).
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'inspection-test-secret';
process.env.GOOGLE_API_KEY = process.env.GOOGLE_API_KEY || 'test-google-key';

jest.mock('../services/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const gateState = { live: true, reviewLive: false };
jest.mock('../config/feature-gates', () => ({
  leadInspectionLinkLive: jest.fn(() => gateState.live),
  gateEnvValue: jest.fn(name => name === 'GATE_GEOCODE_REVIEW' && gateState.reviewLive),
}));

// customer-dedupe's shell test (loserAutoBlockers) counts rows in a dozen
// billing tables with grouped COUNT queries the chain mock below does not
// model, so the blocker list is controlled directly here.
const mockLoserBlockers = jest.fn(async () => []);
jest.mock('../services/customer-dedupe', () => ({
  loserAutoBlockers: (...args) => mockLoserBlockers(...args),
}));

const mockGeocode = jest.fn(async () => ({ location: { lat: 27.4, lng: -82.5 } }));
jest.mock('../services/geocoder', () => ({
  geocodeAddressWithStatus: (...args) => mockGeocode(...args),
}));

const mockCounty = jest.fn(async () => 'Manatee');
const mockLocality = jest.fn(async () => ({ city: 'Port Charlotte', zip: '33948' }));
jest.mock('../services/address-validation', () => ({
  reverseGeocodeCounty: (...args) => mockCounty(...args),
  reverseGeocodeLocality: (...args) => mockLocality(...args),
}));

const mockRescheduleLink = jest.fn(async () => ({ url: '/reschedule/abc123' }));
jest.mock('../services/reschedule-link', () => ({
  buildRescheduleLink: (...args) => mockRescheduleLink(...args),
}));

const mockParseWhen = jest.fn(async () => ({ dateFrom: '2027-01-01', dateTo: '2027-01-14', timeOfDay: 'any', understood: true }));
const mockSummarizeWindow = jest.fn(() => 'Here is what is open.');
jest.mock('../services/scheduling/parse-when', () => ({
  parseWhen: (...args) => mockParseWhen(...args),
  summarizeWindow: (...args) => mockSummarizeWindow(...args),
}));

// The commit's far-south truck re-check (owner rule B per truck): its own behavior is
// estimate-slots-zone-day-funnel.test.js's; here only what the commit hands it.
const mockTruckMayTakeDate = jest.fn(async () => true);
// The two far-south gates the commit's re-check reads (feature-gates is mocked down to two names here).
const mockFarSouthGates = { perTruck: false, funnel: false };
jest.mock('../services/scheduling/zone-day-funnel', () => ({
  ...jest.requireActual('../services/scheduling/zone-day-funnel'),
  truckMayTakeDate: (...args) => mockTruckMayTakeDate(...args),
  perTruckLive: () => mockFarSouthGates.perTruck,
  funnelOn: () => mockFarSouthGates.funnel,
  // The funnel's own zone check through the gate above: the default funneled zones (Venice, Port Charlotte).
  isFunnelZone: (zone) => mockFarSouthGates.funnel
    && ['venice', 'port charlotte'].includes(jest.requireActual('../services/slot-zone').zoneSlugOf(zone)),
}));

const mockBookingConfig = jest.fn(async () => ({}));
const mockBuildAvailability = jest.fn(async () => ({ slots: [], days: [] }));
const mockReadRainOutlook = jest.fn(async () => null);
const mockCreateSelfBooking = jest.fn(async () => ({ ok: true, body: { booking: { id: 'sb-1' } } }));
jest.mock('../routes/booking', () => ({
  _internals: {
    loadBookingConfig: (...args) => mockBookingConfig(...args),
    readRainOutlook: (...args) => mockReadRainOutlook(...args),
    buildBookingAvailability: (...args) => mockBuildAvailability(...args),
    createSelfBooking: (...args) => mockCreateSelfBooking(...args),
    // GATE_BOOK_CAPACITY_COMMIT + GATE_SCHEDULING_CAPACITY (owner 2026-09-28,
    // PR #5231 round 2): buildAvailabilityForLead reads this to decide
    // whether an offer may be inserted between existing stops. Off by
    // default here — this file is not about that gate, and false matches
    // this route's pre-existing (append-only) behavior for every test that
    // doesn't override it.
    bookInsertionOffersLive: jest.fn(() => false),
  },
}));

// ensureCustomerAccount is admin-customers.js's own phone/email matching —
// exercising the REAL implementation here would drag in that whole module
// (and its own SQL, tested by its own suite). Mocked at this seam so tests
// below control its return directly and exercise inspection-public's OWN
// logic (matchExistingAccountProfile / resolveOrLinkCustomerForLead, P1
// :585, 2026-09-24) instead. Default: no existing customer, matching the
// old unconditional-create behavior for every test that never overrides it.
const mockEnsureCustomerAccount = jest.fn(async () => ({ accountId: 'acct-default', existingCustomer: null, matchType: null }));
jest.mock('../routes/admin-customers', () => ({
  ensureCustomerAccount: (...args) => mockEnsureCustomerAccount(...args),
}));

// Universal query-chain mock: chain methods return the chain; `.first()`
// resolves firstResults[table]; the chain itself (list terminal, via `.then`)
// resolves listResults[table]; `.insert(...).returning('*')` resolves
// insertResults[table]; `.update()` records its payload in `updateCalls` and
// resolves 1; `db.transaction(fn)` runs `fn` against this SAME mock object
// (standing in for `trx` — the mock doesn't distinguish connections, so a
// re-read inside a "transaction" sees whatever `firstResults`/`listResults`
// hold at that moment, same as a plain `db` read would).
const firstResults = {};
const listResults = {};
const insertResults = {};
const updateCalls = [];
const insertCalls = [];
jest.mock('../models/db', () => {
  const mkChain = (table) => {
    const q = {};
    const passthrough = [
      'where', 'whereIn', 'whereNot', 'whereNotIn', 'whereNull', 'whereNotNull',
      'whereRaw', 'andWhere', 'orWhere', 'orderBy', 'orderByRaw', 'limit', 'offset',
      'select', 'join', 'leftJoin', 'groupBy', 'modify', 'onConflict', 'forUpdate', 'forNoKeyUpdate', 'noWait', 'distinct',
    ];
    for (const m of passthrough) q[m] = () => q;
    // Where-conditions are recorded so a fixture may answer by them (a
    // firstResults entry can be a function of the query).
    q.conds = {};
    q.where = (cond, val) => {
      if (cond && typeof cond === 'object') Object.assign(q.conds, cond);
      else if (typeof cond === 'string' && val !== undefined) q.conds[cond.split('.').pop()] = val;
      return q;
    };
    // A list result may be a function of the query's selected columns.
    q.select = (...cols) => { q.selectedColumns = cols; return q; };
    const listFor = () => (typeof listResults[table] === 'function' ? listResults[table](q) : listResults[table]) || [];
    // `first`'s own columns are recorded too (q.firstColumns), so a fixture may answer one read by them.
    q.first = async (...cols) => {
      q.firstColumns = cols;
      const v = firstResults[table];
      if (typeof v === 'function') return v(q);
      return v !== undefined ? v : null;
    };
    q.update = async (payload) => { updateCalls.push({ table, payload }); return 1; };
    q.del = async () => 1;
    q.ignore = async () => [];
    q.merge = async () => [];
    q.insert = (payload) => { insertCalls.push({ table, payload }); return q; };
    q.returning = async () => (insertResults[table] || [{ id: 'new-cust-1' }]);
    q.then = (onOk, onErr) => Promise.resolve(listFor()).then(onOk, onErr);
    q.catch = (fn) => Promise.resolve(listFor()).catch(fn);
    return q;
  };
  const dbFn = jest.fn((table) => mkChain(table));
  // pg_try_advisory_xact_lock answers "acquired" (the non-blocking
  // customer-comms fence); everything else echoes its SQL as before.
  dbFn.raw = jest.fn((sql) => (String(sql).includes('pg_try_advisory_xact_lock') ? Promise.resolve({ rows: [{ locked: true }] }) : sql));
  // Tracks whether a db.transaction() call is currently open (its callback
  // has started but not yet returned) — Codex pre-push P1, 2026-09-24:
  // proves createSelfBooking never runs while one of OUR transactions is
  // still open (it opens its own, on a separate pooled connection; holding
  // ours open across that call risks pool exhaustion under concurrency).
  dbFn._openTransactions = 0;
  dbFn.transaction = jest.fn(async (fn) => {
    dbFn._openTransactions += 1;
    try {
      return await fn(dbFn);
    } finally {
      dbFn._openTransactions -= 1;
    }
  });
  return dbFn;
});

const { mintLeadConsultationToken, mintWaitlistTicket } = require('../utils/lead-consultation-token');
const { ASSESSMENT_SERVICE_KEY, isAssessmentServiceType } = require('../services/assessment-booking');
const { etDateString, addETDays } = require('../utils/datetime-et');
const db = require('../models/db');
const inspectionPublicRouter = require('../routes/inspection-public');

const LEAD_ID = '5b8d1c9e-4a2f-4b6e-9c3d-8e7f6a5b4c3d';
// Inside the default booking window (config mock returns {} → advance_days
// 1..14) regardless of when this suite runs.
const FUTURE_DATE = etDateString(addETDays(new Date(), 3));

function findHandler(pathPattern, method = 'get') {
  const layer = inspectionPublicRouter.stack.find(
    (l) => l.route?.path === pathPattern && l.route.methods[method]
  );
  return layer.route.stack.at(-1).handle;
}

function mkRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((code) => { res.statusCode = code; return res; });
  res.json = jest.fn((payload) => { res.body = payload; return res; });
  return res;
}

async function callGet(token, query = {}) {
  const handler = findHandler('/:token', 'get');
  const res = mkRes();
  const next = jest.fn();
  await handler({ params: { token }, query }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res;
}

async function callPost(token, body = {}) {
  const handler = findHandler('/:token', 'post');
  const res = mkRes();
  const next = jest.fn();
  await handler({ params: { token }, body }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res;
}

async function callWaitlist(token, body = {}) {
  const handler = findHandler('/:token/waitlist', 'post');
  const res = mkRes();
  const next = jest.fn();
  await handler({ params: { token }, body }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res;
}

async function callAvailability(token, body = {}) {
  const handler = findHandler('/:token/availability', 'post');
  const res = mkRes();
  const next = jest.fn();
  await handler({ params: { token }, body }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res;
}

async function callFindSlots(token, body = {}) {
  const handler = findHandler('/:token/find-slots', 'post');
  const res = mkRes();
  const next = jest.fn();
  await handler({ params: { token }, body }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res;
}

beforeEach(() => {
  // An active, bookable assessment catalog row unless a test says otherwise.
  firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
  // The originating call for LINKED_LEAD (caller ID = LEAD_ROW.phone).
  firstResults.call_log = { from_phone: '+19415550101' };
});

afterEach(() => {
  for (const key of Object.keys(firstResults)) delete firstResults[key];
  for (const key of Object.keys(listResults)) delete listResults[key];
  for (const key of Object.keys(insertResults)) delete insertResults[key];
  updateCalls.length = 0;
  insertCalls.length = 0;
  gateState.live = true;
  gateState.reviewLive = false;
  mockFarSouthGates.perTruck = false;
  mockFarSouthGates.funnel = false;
  mockLoserBlockers.mockClear();
  mockLoserBlockers.mockImplementation(async () => []);
  mockGeocode.mockClear();
  mockGeocode.mockImplementation(async () => ({ location: { lat: 27.4, lng: -82.5 } }));
  mockCounty.mockClear();
  mockCounty.mockImplementation(async () => 'Manatee');
  mockLocality.mockClear();
  mockLocality.mockImplementation(async () => ({ city: 'Port Charlotte', zip: '33948' }));
  mockRescheduleLink.mockClear();
  mockBookingConfig.mockClear();
  mockBuildAvailability.mockClear();
  mockBuildAvailability.mockImplementation(async () => ({ slots: [], days: [] }));
  mockCreateSelfBooking.mockClear();
  mockCreateSelfBooking.mockImplementation(async () => ({ ok: true, body: { booking: { id: 'sb-1' } } }));
  mockEnsureCustomerAccount.mockClear();
  mockEnsureCustomerAccount.mockImplementation(async () => ({ accountId: 'acct-default', existingCustomer: null, matchType: null }));
  mockParseWhen.mockClear();
  mockSummarizeWindow.mockClear();
  db.transaction.mockClear();
  db.raw.mockClear();
  // A test that overrides db.raw's implementation (e.g. to simulate a busy
  // comms fence) must not leak that override into later tests — mockClear
  // alone does not reset it.
  db.raw.mockImplementation((sql) => (String(sql).includes('pg_try_advisory_xact_lock') ? Promise.resolve({ rows: [{ locked: true }] }) : sql));
});

const LEAD_ROW = {
  id: LEAD_ID, first_name: 'Pat', last_name: 'Lee', phone: '9415550101', email: null,
  address: null, city: null, zip: null, status: 'new', customer_id: null, converted_at: null,
};
// A lead whose customer link is PROVEN (Codex #4737 P0): an inbound-call
// lead whose phone still equals its originating call's caller ID (the
// default call_log fixture below) and matches the linked customer's phone.
// Seeds ONE full-identity phone household (Codex #4737 r13 pre-push P0:
// the page resolves the account from it, never ensureCustomerAccount's
// suffix lookup): listResults for phoneMatchedHouseholds, and a customers
// first() that answers the household's profile by account_id or id — plus
// any other rows the test names by id.
function seedPhoneHousehold(profile, others = []) {
  listResults.customers = [profile];
  const byId = Object.fromEntries([profile, ...others].map((r) => [r.id, r]));
  firstResults.customers = (q) => {
    if (q.conds.account_id) return profile;
    if (q.conds.id && byId[q.conds.id]) return byId[q.conds.id];
    return profile;
  };
}

const LINKED_LEAD = { ...LEAD_ROW, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };

// A lead row read as the database holds it: linked once phase 1 writes the link
// (the query mock's update does not change what later reads return).
const leadLinkedAfterWrite = (lead) => () => {
  const link = updateCalls.filter((c) => c.table === 'leads' && c.payload.customer_id).at(-1);
  return link ? { ...lead, customer_id: link.payload.customer_id } : lead;
};

describe('gate off', () => {
  test('every route 404s while GATE_LEAD_INSPECTION_LINK is off', async () => {
    gateState.live = false;
    const token = mintLeadConsultationToken(LEAD_ID);
    expect((await callGet(token)).statusCode).toBe(404);
    expect((await callPost(token, { date: '2027-01-01', time: '09:00' })).statusCode).toBe(404);
    expect((await callWaitlist(token, { email: 'a@b.com' })).statusCode).toBe(404);
  });

  // Codex pre-push P0, 2026-09-24: the gate check must be the router's FIRST
  // middleware — before noStore and every rate limiter — so a prober
  // hammering the route while dark always sees a uniform 404, never a 429
  // that would leak "this route exists and is rate-limited" (a dark route
  // must be unobservable). Verified two ways: (1) the gate layer really is
  // `router.stack[0]`, ahead of every other `router.use`; (2) calling it
  // directly 20 times in a row while dark always short-circuits with 404
  // and never calls `next()` — so the rate-limiter layers behind it are
  // categorically unreachable no matter how many requests arrive.
  test('the dark-gate check is the router\'s first middleware, ahead of every rate limiter', () => {
    const useLayers = inspectionPublicRouter.stack.filter((l) => !l.route);
    expect(useLayers.length).toBeGreaterThan(1);
    expect(useLayers[0]).toBe(inspectionPublicRouter.stack[0]);
  });

  test('20 rapid hits while dark all 404 — the limiter is never reached', () => {
    gateState.live = false;
    const gateLayer = inspectionPublicRouter.stack[0];
    for (let i = 0; i < 20; i += 1) {
      const res = mkRes();
      const next = jest.fn();
      gateLayer.handle({}, res, next);
      expect(res.statusCode).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
      expect(next).not.toHaveBeenCalled();
    }
  });
});

describe('token verification', () => {
  test('a garbage token 404s', async () => {
    const res = await callGet('not-a-real-token');
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
  });

  // Codex #4737 r1 P0: every POST checks the token BEFORE validating the
  // body — an invalid token with an empty body is the generic 404, never a
  // 400 that reveals the route's validation rules.
  test.each(['/:token/availability', '/:token/find-slots', '/:token', '/:token/waitlist'])(
    'POST %s with a garbage token and an empty body → 404, not 400',
    async (route) => {
      const handler = findHandler(route, 'post');
      const res = mkRes();
      await handler({ params: { token: 'not-a-real-token' }, body: {} }, res, jest.fn());
      expect(res.statusCode).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
    },
  );

  test('a well-formed but expired token answers 200 { state: "expired" }', async () => {
    // Minted with nowSec far in the past — the mint's own TTL math makes exp
    // long gone by the time the handler checks it.
    const longAgo = 1000;
    const token = mintLeadConsultationToken(LEAD_ID, longAgo);
    const res = await callGet(token);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ state: 'expired' });
  });
});

describe('GET /:token state shapes', () => {
  test('gone: lead missing/deleted', async () => {
    firstResults.leads = null;
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callGet(token);
    expect(res.body).toEqual({ state: 'gone' });
  });

  test('already_booked: an open non-terminal Waves Assessment visit exists', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [
      { id: 'svc-1', scheduled_date: '2027-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'tok' },
    ];
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callGet(token);
    expect(res.body.state).toBe('already_booked');
    expect(res.body.visit.date).toBe('2027-01-05');
    expect(res.body.rescheduleUrl).toBe('/reschedule/abc123');
    expect(mockRescheduleLink).toHaveBeenCalledWith('svc-1', expect.objectContaining({ reuseExisting: true }));
  });

  test('converted: the lead already converted (no customer visit needed)', async () => {
    firstResults.leads = { ...LEAD_ROW, converted_at: new Date() };
    firstResults.customers = null;
    listResults.scheduled_services = [];
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callGet(token);
    expect(res.body.state).toBe('converted');
    expect(res.body.visit).toBe(null);
  });

  test('converted: a future booked NON-assessment visit exists', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101' };
    listResults.scheduled_services = [
      { id: 'svc-2', scheduled_date: '2099-01-05', window_start: '10:00', window_end: '11:00', service_type: 'General Pest Control', reschedule_token: 'tok2' },
    ];
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callGet(token);
    expect(res.body.state).toBe('converted');
    expect(res.body.visit.serviceType).toBe('General Pest Control');
  });

  test('ok + needs_address: no customer, no address on file, no coords resolvable', async () => {
    firstResults.leads = LEAD_ROW; // no address, no customer_id
    listResults.scheduled_services = [];
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callGet(token);
    expect(res.body.state).toBe('ok');
    expect(res.body.needs_address).toBe(true);
    expect(res.body.availability).toBe(null);
    expect(res.body.lead.has_address).toBe(false);
    expect(mockGeocode).not.toHaveBeenCalled();
  });

  test('ok: coords resolve from the linked customer row — availability built, phone masked', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({ slots: [], days: [{ date: '2027-01-10', slots: [{ start_time: '09:00' }] }] });
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callGet(token);
    expect(res.body.state).toBe('ok');
    expect(res.body.needs_address).toBe(false);
    expect(res.body.availability.days[0].date).toBe('2027-01-10');
    expect(res.body.lead.phone_masked).toBe('***0101');
    expect(res.body.lead.has_address).toBe(true);
    // Stored coords short-circuit the geocode.
    expect(mockGeocode).not.toHaveBeenCalled();
  });

  test('out_of_area: a stored address resolves outside the service area (P1 :638)', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = {
      id: 'cust-1', phone: '9415550101', address_line1: '1 Somewhere Rd', city: 'Wauchula', state: 'FL', zip: '33873',
      latitude: 27.5, longitude: -81.8,
    };
    listResults.scheduled_services = [];
    mockCounty.mockResolvedValueOnce('Hardee');
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callGet(token);
    expect(res.body.state).toBe('out_of_area');
    expect(res.body.county).toBe('Hardee');
    expect(res.body.availability).toBeUndefined();
    expect(mockBuildAvailability).not.toHaveBeenCalled();
  });

  test('service_area_unavailable: county lookup fails on an otherwise-resolved stored address (P1 :638)', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = {
      id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209',
      latitude: 27.4, longitude: -82.5,
    };
    listResults.scheduled_services = [];
    mockCounty.mockResolvedValueOnce(null);
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callGet(token);
    expect(res.body.state).toBe('ok');
    expect(res.body.service_area_unavailable).toBe(true);
    expect(res.body.needs_address).toBe(false);
    expect(res.body.availability).toBe(null);
    expect(mockBuildAvailability).not.toHaveBeenCalled();
  });
});

// Codex #4737 P0: leads.customer_id can come from unverified submitted
// contact info (public-quote.js), so an unproven link must expose nothing of
// that customer and must never book onto them.
describe('Codex #4737 r5 P1: the booking is bound to the validated location', () => {
  test('createSelfBooking receives the location the slot was validated for (callbackVisit.expectedLocation)', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    const { callbackVisit } = mockCreateSelfBooking.mock.calls[0][0];
    expect(callbackVisit.expectedLocation).toEqual({ lat: 27.4, lng: -82.5 });
    // The lead link carries no estimate re-check (only the estimate-token page passes one).
    expect(callbackVisit).not.toHaveProperty('estimateGuard');
    // Its far-south truck re-check runs on the booking transaction for the zone createSelfBooking stamps, the date
    // and the technician it books.
    const trx = jest.fn();
    const zone = { id: 'zone-1', zone_name: 'Bradenton', cities: ['Bradenton'] };
    await callbackVisit.slotGuard(trx, { zone });
    expect(mockTruckMayTakeDate).toHaveBeenCalledWith(trx, { estimateZone: zone, date: FUTURE_DATE, technicianId: 'tech-1' });
    // The commit's rebuild reads the funnel zone from the address's own city (its text only without one), and the booking
    // resolves its zone from the same address the same way (callbackVisit.zoneAddress), so the two agree.
    expect(mockBuildAvailability).toHaveBeenCalledWith(expect.objectContaining({
      rangeFrom: FUTURE_DATE, rangeTo: FUTURE_DATE, zoneFunnelAddress: '123 Palm Ave, Bradenton, FL, 34209', zoneFunnelCity: 'Bradenton',
    }));
    // The booking uses the profile's own address, so createSelfBooking resolves it from its own customer row, which
    // its lock fences (pre-push P1 on 5fc5e4d648): the row it is given decides, never a copy read here.
    const row = { address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209' };
    expect(callbackVisit.zoneAddress(row)).toEqual({ address: '123 Palm Ave, Bradenton, FL, 34209', city: 'Bradenton' });
    expect(callbackVisit.zoneAddress({ ...row, city: 'Venice' })).toEqual({ address: '123 Palm Ave, Venice, FL, 34209', city: 'Venice' });
  });

  test('bookAssessmentVisit hands an estimate page\'s guard to the booking transaction unchanged', async () => {
    const { bookAssessmentVisit } = require('../routes/inspection-public')._internals;
    const createSelfBooking = jest.fn(async () => ({ ok: true }));
    const estimateGuard = { estimateId: 'est-1', revalidate: jest.fn() };
    await bookAssessmentVisit({
      booking: { _internals: { createSelfBooking } }, date: FUTURE_DATE,
      bookingSlot: { start_time: '09:00', end_time: '09:30', technician_id: 'tech-1' }, custRow: { id: 'cust-1' },
      catalog: { serviceId: 'svc-catalog-1', serviceType: 'Waves Assessment', durationMinutes: 30 },
      bookingLocation: { lat: 27.4, lng: -82.5 }, source: 'estimate_assessment_link', alertLabel: 'x', estimateGuard,
    });
    expect(createSelfBooking.mock.calls[0][0].callbackVisit.estimateGuard).toBe(estimateGuard);
    // The estimate page books its signed technician with no far-south re-check (offer-time funnel only), and its
    // visit's zone stays the customer's city.
    expect(createSelfBooking.mock.calls[0][0].callbackVisit).not.toHaveProperty('slotGuard');
    expect(createSelfBooking.mock.calls[0][0].callbackVisit).not.toHaveProperty('zoneAddress');
  });

  test('booking.js checks expectedLocation under the customer-comms fence, before any insert', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../routes/booking.js'), 'utf8');
    const fence = src.indexOf('for (const id of [...commsFenceIds].sort()) await lockCustomerComms(trx, id);');
    const check = src.indexOf('if (callbackVisit?.expectedLocation) {', fence);
    const insert = src.indexOf("await trx('self_booked_appointments').insert({", fence);
    expect(check).toBeGreaterThan(fence);
    expect(check).toBeLessThan(insert);
  });
});

// Codex #4737 r8 P2: createSelfBooking's expectedLocation fence throwing
// LOCATION_CHANGED_RETRY must answer through the booking result path, the
// same as a slot race — 409 SLOT_TAKEN-style, refreshed at the customer's
// CURRENT address, not the pre-race pin the caller offered the slot at.
describe('Codex #4737 r9: lead-scoped dedupe, trusted-customer change to null, catalog-linked assessments, shared attach', () => {
  const slotDay = () => ({
    days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
  });

  test('P1: the booking carries leadDedupe with every provenance profile of the lead', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    listResults.lead_activities = [
      { metadata: JSON.stringify({ customer_id: 'cust-other' }) },
      { metadata: { customer_id: 'cust-1' } },
    ];
    mockBuildAvailability.mockResolvedValueOnce(slotDay());
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(200);
    const { leadDedupe } = mockCreateSelfBooking.mock.calls[0][0].callbackVisit;
    expect(leadDedupe.leadId).toBe(LEAD_ID);
    // Resolved on whatever connection the booking transaction passes.
    expect((await leadDedupe.resolveCustomerIds(db)).sort()).toEqual(['cust-1', 'cust-other']);
  });

  // Pre-push P0: an existing account's property (requires_verification)
  // joins the set only under the verified-phone proof.
  // Codex #4737 r10 pre-push P0: the booking re-checks the token's
  // authority over the customer on its own transaction.
  test('P0/P1: leadDedupe.revalidate answers ok, ineligible after a conversion, customer_changed after a phone change', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce(slotDay());
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(200);
    const { leadDedupe } = mockCreateSelfBooking.mock.calls[0][0].callbackVisit;
    expect(await leadDedupe.revalidate(db)).toBe('ok');
    // The lead was converted after phase 1: no longer bookable (pre-push P1).
    firstResults.leads = { ...firstResults.leads, converted_at: new Date() };
    expect(await leadDedupe.revalidate(db)).toBe('ineligible');
    // Staff moves the customer to another phone: the token no longer trusts it.
    firstResults.leads = { ...firstResults.leads, converted_at: null };
    firstResults.customers = { ...firstResults.customers, phone: '9415559999' };
    expect(await leadDedupe.revalidate(db)).toBe('customer_changed');
  });

  test('P0: a requires_verification provenance profile is left out of the set for an unverified token', async () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: null };
    firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-prospect' }) };
    firstResults.customers = { id: 'cust-prospect', phone: '9415550101', address_line1: '123 Any St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    listResults.lead_activities = [
      { metadata: JSON.stringify({ customer_id: 'cust-prospect' }) },
      { metadata: JSON.stringify({ customer_id: 'cust-foreign', requires_verification: true }) },
    ];
    mockBuildAvailability.mockResolvedValueOnce(slotDay());
    firstResults.call_log = null; // no caller-ID proof: unverified
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(200);
    const { leadDedupe } = mockCreateSelfBooking.mock.calls[0][0].callbackVisit;
    expect(await leadDedupe.resolveCustomerIds(db)).toEqual(['cust-prospect']);
  });

  // Pre-push P0: an ALREADY_BOOKED that no trusted profile explains reveals
  // no visit and no reschedule link.
  test('P0: ALREADY_BOOKED with no trusted profile holding the visit answers already_booked with no details', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce(slotDay());
    mockCreateSelfBooking.mockResolvedValueOnce({ ok: false, status: 409, error: 'You already have a consultation on the books.', code: 'ALREADY_BOOKED' });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.body).toMatchObject({ state: 'already_booked', visit: null, rescheduleUrl: null });
  });

  // Codex round-12 P2: commitVerdict's 'ineligible' also fires when the
  // lead simply CONVERTED since phase 1 (resolveEligibility's 'converted'
  // state, not only an open assessment) — booking.js maps both outcomes to
  // the same ALREADY_BOOKED code. Resolving the response against the STALE
  // pre-conversion `lead` this route captured at the very top would
  // misreport a genuine conversion as already_booked; the fix reloads the
  // lead before re-deriving eligibility.
  test('P2: ALREADY_BOOKED from a lead that converted since phase 1 answers converted, not already_booked', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce(slotDay());
    // The lead converts DURING the booking attempt — after this route's own
    // initial loadLead already captured the pre-conversion snapshot.
    mockCreateSelfBooking.mockImplementationOnce(async () => {
      firstResults.leads = { ...firstResults.leads, converted_at: new Date('2026-09-24T12:00:00Z') };
      return { ok: false, status: 409, error: 'You already have a consultation on the books.', code: 'ALREADY_BOOKED' };
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.body).toMatchObject({ state: 'converted', visit: null, rescheduleUrl: null });
    expect(res.body.code).toBeUndefined();
  });

  test('P1: a trusted customer that changed to null under the lead lock is a retry — nothing linked, created or booked', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce(slotDay());
    // Staff unlinks the lead the moment phase 1 takes its lock.
    const original = db.transaction.getMockImplementation();
    db.transaction.mockImplementationOnce(async (fn) => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: null };
      return original(fn);
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(422);
    expect(res.body.error).toBe('address_unresolved');
    expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    expect(insertCalls.some((c) => c.table === 'customers')).toBe(false);
    expect(updateCalls.some((c) => c.table === 'leads')).toBe(false);
  });

  test('P2: an open visit linked to the assessment catalog row with a customized service_type is already_booked, not converted', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    firstResults.services = { id: 'svc-catalog-1', service_key: ASSESSMENT_SERVICE_KEY, name: 'Waves Assessment', default_duration_minutes: 30 };
    listResults.scheduled_services = [
      { id: 'ss-custom', scheduled_date: '2099-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Custom walkthrough', service_id: 'svc-catalog-1', reschedule_token: 'c-tok' },
    ];
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body.state).toBe('already_booked');
  });

  // Codex #4737 r11 pre-push P1: the in-booking check row-locks the lead.
  // Codex #4737 r12 pre-push P1: the open-assessment scans filter the
  // assessment identity in SQL and never LIMIT before it.
  test('findOpenVisit and the assessment lane scope in SQL with no LIMIT', () => {
    const fs = require('fs');
    const path = require('path');
    const page = fs.readFileSync(path.join(__dirname, '../routes/inspection-public.js'), 'utf8');
    const fov = page.slice(page.indexOf('async function findOpenVisit('), page.indexOf('\n}\n', page.indexOf('async function findOpenVisit(')));
    expect(fov).toContain('scopeToAssessmentBookings(qq)');
    expect(fov).not.toMatch(/\.limit\(/);
    const lane = fs.readFileSync(path.join(__dirname, '../services/reservice-scheduler.js'), 'utf8');
    const block = lane.slice(lane.indexOf("if (lane === 'assessment') {"), lane.indexOf('return false;\n  }', lane.indexOf("if (lane === 'assessment') {")));
    expect(block).toContain('scopeToAssessmentBookings(q)');
    expect(block).not.toMatch(/\.limit\(/);
  });

  test('commitVerdict reads the lead FOR UPDATE (held through the booking transaction)', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../routes/inspection-public.js'), 'utf8');
    const start = src.indexOf('async function commitVerdict(');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    expect(body).toContain('loadLead(conn, leadId, { forUpdate: true })');
  });

  test('P1: both account-attach paths call the one shared helper', () => {
    const fs = require('fs');
    const path = require('path');
    for (const [file, fn] of [['../routes/admin-customers.js', 'async function attachMatchedCustomerToAccount('], ['../routes/inspection-public.js', 'async function attachLinkedProfileToOwnAccount(']]) {
      const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
      const start = src.indexOf(fn);
      const body = src.slice(start, src.indexOf('\n}\n', start));
      expect(start).toBeGreaterThan(-1);
      expect(body).toContain("require('../services/customer-account-attach')");
      expect(body).not.toContain("'customer_accounts'");
    }
  });
});

describe('Codex #4737 r11 P2s: availability eligibility; race refresh never at a stale pin', () => {
  test('POST /availability for an already-booked lead returns the terminal shape before any geocode', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [
      { id: 'ss-a', scheduled_date: '2099-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'a-tok' },
    ];
    const res = await callAvailability(mintLeadConsultationToken(LEAD_ID), { address: '9 Other Rd, Bradenton, FL 34209' });
    expect(res.body.state).toBe('already_booked');
    expect(mockGeocode).not.toHaveBeenCalled();
    expect(mockBuildAvailability).not.toHaveBeenCalled();
  });

  test('a race whose edited address has no coordinates yet answers address_changed with NO availability (never the stale pin)', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    mockCreateSelfBooking.mockImplementationOnce(async () => {
      firstResults.customers = { ...firstResults.customers, address_line1: '8 Fresh Edit Ln', latitude: null, longitude: null };
      return { ok: false, status: 409, error: 'Your address just changed — please pick a time again.', code: 'LOCATION_CHANGED_RETRY' };
    });
    const builds = mockBuildAvailability.mock.calls.length;
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'SLOT_TAKEN', availability: null, address_changed: true });
    expect(res.body.lead.address_display).toMatch(/8 Fresh Edit Ln/);
    expect(mockBuildAvailability.mock.calls.length).toBe(builds + 1); // only the pre-lock validation, no stale refresh
  });
});

describe('main merge: ADDRESS_UNVERIFIED from the shared booking', () => {
  let record;
  beforeEach(() => { record = jest.spyOn(require('../services/owner-alerts'), 'recordOwnerAlert').mockResolvedValue({ ok: true }); });
  afterEach(() => record.mockRestore());
  test('answers 409 ADDRESS_UNVERIFIED with the office message — never a slot-taken refresh', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    mockCreateSelfBooking.mockResolvedValueOnce({ ok: false, status: 409, code: 'ADDRESS_UNVERIFIED', error: 'County records could not confirm this house number. Our office will verify the address with you before scheduling.' });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: expect.stringMatching(/verify the address.*Call or text us at \(\d{3}\)/), code: 'ADDRESS_UNVERIFIED' });
    expect(record).toHaveBeenCalledWith('booking-stuck', expect.objectContaining({ why: expect.stringContaining('book an assessment') }));
    expect(mockBuildAvailability).toHaveBeenCalledTimes(1);
  });
});

describe('Codex #4737 r22: the lead-wide profile universe (fences + detail-free checks), fallback hero', () => {
  test('P0: a merged-away prospect whose winner has a future paid visit → converted, with no details', async () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: null };
    firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-loser' }) };
    listResults.lead_activities = [{ metadata: JSON.stringify({ customer_id: 'cust-loser' }) }];
    firstResults.customer_merge_journal = (q) => (q.conds.loser_customer_id === 'cust-loser' ? { winner_customer_id: 'cust-winner' } : null);
    firstResults.customers = (q) => (q.conds.id === 'cust-winner' ? { id: 'cust-winner', phone: '9415559999', address_line1: '9 Winner Way' } : null);
    listResults.scheduled_services = (q) => (q.conds.customer_id === 'cust-winner'
      ? [{ id: 'ss-paid', scheduled_date: '2099-02-01', window_start: '09:00', window_end: '10:00', service_type: 'Quarterly Pest Control', reschedule_token: 'winner-tok' }]
      : []);
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body.state).toBe('converted');
    expect(res.body.visit ?? null).toBeNull();
    expect(JSON.stringify(res.body)).not.toMatch(/winner-tok|Winner Way/);
  });

  test('P0: the booking fences every profile of the lead (sorted) before its own; a profile added since the fences is a retry', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.lead_activities = [{ metadata: JSON.stringify({ customer_id: 'cust-z' }) }];
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(200);
    const { leadDedupe } = mockCreateSelfBooking.mock.calls[0][0].callbackVisit;
    const fenced = await leadDedupe.fenceIds(db);
    expect(fenced).toEqual([...fenced].sort());
    expect(fenced).toEqual(expect.arrayContaining(['cust-1', 'cust-z']));
    expect(await leadDedupe.revalidate(db)).toBe('ok');
    listResults.lead_activities = [
      { metadata: JSON.stringify({ customer_id: 'cust-z' }) },
      { metadata: JSON.stringify({ customer_id: 'cust-new-after-fence' }) },
    ];
    expect(await leadDedupe.revalidate(db)).toBe('customer_changed');
  });

  test('P2: when the stored address does not geocode and the lead\'s address wins, the hero shows the lead\'s address', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1', address: '77 Lead Rd', city: 'Bradenton', zip: '34209' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '1 Unmappable Way', city: 'Nowhere', state: 'FL', zip: '00000', latitude: null, longitude: null };
    listResults.scheduled_services = [];
    mockGeocode.mockImplementation(async (addr) => (String(addr).includes('Unmappable') ? { location: null } : { location: { lat: 27.5, lng: -82.6 } }));
    mockBuildAvailability.mockResolvedValueOnce({ slots: [], days: [{ date: FUTURE_DATE, slots: [] }] });
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body.lead.address_display).toMatch(/77 Lead Rd/);
  });
});

describe('Codex #4737 r23: bare gone responses; converted preserved on an ALREADY_BOOKED refusal', () => {
  test('P0: a lead deleted before the commit\'s lock answers { state: gone } with no stale identity', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const origTx = db.transaction.getMockImplementation();
    db.transaction.mockImplementationOnce(async (fn) => {
      firstResults.leads = null; // deleted before phase 1 re-reads it
      return origTx(fn);
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.body).toEqual({ state: 'gone' });
  });

  test('P0: ALREADY_BOOKED caused by a paid visit on an untrusted provenance profile answers converted, detail-free', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = (q) => (q.conds.id === 'cust-1' || !q.conds.id
      ? { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 }
      : null);
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    mockCreateSelfBooking.mockImplementationOnce(async () => {
      // A merge-tainted (requires_verification, unverifiable) provenance
      // profile got a paid visit after phase 1.
      listResults.lead_activities = [{ metadata: JSON.stringify({ customer_id: 'cust-tainted', requires_verification: true }) }];
      listResults.scheduled_services = (q) => (q.conds.customer_id === 'cust-tainted'
        ? [{ id: 'ss-paid', scheduled_date: '2099-02-01', window_start: '09:00', window_end: '10:00', service_type: 'Quarterly Pest Control', reschedule_token: 'tainted-tok' }]
        : []);
      return { ok: false, status: 409, code: 'ALREADY_BOOKED', error: 'You already have a consultation on the books.' };
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.body.state).toBe('converted');
    expect(JSON.stringify(res.body)).not.toContain('tainted-tok');
  });
});

describe('Codex #4737 r20 P2: an elapsed same-day visit is not a future visit', () => {
  // Noon Eastern: on the real clock, 23:59 has already ended in the last minute
  // of the day, and 00:01 has not ended in the first.
  beforeEach(() => jest.useFakeTimers({
    now: new Date('2026-12-15T17:00:00Z'),
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'],
  }));
  afterEach(() => jest.useRealTimers());

  const visitToday = (end) => [{ id: 'ss-today', scheduled_date: etDateString(), window_start: '00:00', window_end: end, service_type: 'Quarterly Pest Control', reschedule_token: 'today-tok' }];
  test('a visit from earlier today whose window ended does not make the lead converted', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = visitToday('00:01');
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body.state).not.toBe('converted');
  });
  test('a visit later today still counts as future (converted)', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = visitToday('23:59');
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body.state).toBe('converted');
  });
});

describe('Codex #4737 r17: south Hillsborough is out of area (owner 2026-12-17); the in-booking and waitlist checks are lead-wide', () => {
  test('P1: both Ruskin (south Hillsborough) and Tampa are out of area', async () => {
    firstResults.leads = LEAD_ROW;
    const ruskin = await callAvailability(mintLeadConsultationToken(LEAD_ID), { address: '100 Shell Point Rd, Ruskin, FL 33570' });
    expect(ruskin.statusCode).toBe(422);
    expect(ruskin.body.error).toBe('out_of_area');
    mockCounty.mockResolvedValueOnce('Hillsborough');
    const tampa = await callAvailability(mintLeadConsultationToken(LEAD_ID), { address: '1 Main St, Tampa, FL 33602' });
    expect(tampa.statusCode).toBe(422);
    expect(tampa.body.error).toBe('out_of_area');
  });

  const twoProfiles = () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: null };
    firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-new' }) };
    listResults.lead_activities = [
      { metadata: JSON.stringify({ customer_id: 'cust-old' }) },
      { metadata: JSON.stringify({ customer_id: 'cust-new' }) },
    ];
    const rows = {
      'cust-new': { id: 'cust-new', phone: '9415550101', address_line1: '2 New St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 },
      'cust-old': { id: 'cust-old', phone: '9415550101', address_line1: '1 Old St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.45, longitude: -82.55 },
    };
    firstResults.customers = (q) => rows[q.conds.id] || null;
  };

  test('P0: the waitlist refuses when another trusted profile now holds an assessment', async () => {
    twoProfiles();
    listResults.scheduled_services = (q) => (q.conds.customer_id === 'cust-old'
      ? [{ id: 'ss-old', scheduled_date: '2099-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'old-tok' }]
      : []);
    const res = await callWaitlist(mintLeadConsultationToken(LEAD_ID), { email: 'someone@example.com', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    expect(res.statusCode).toBe(404);
  });

  test('P0: the in-booking verdict is ineligible when another trusted profile got a future visit', async () => {
    twoProfiles();
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(200);
    const { leadDedupe } = mockCreateSelfBooking.mock.calls[0][0].callbackVisit;
    expect(await leadDedupe.revalidate(db)).toBe('ok');
    // A paid visit lands on the OTHER trusted profile after the read check.
    listResults.scheduled_services = (q) => (q.conds.customer_id === 'cust-old'
      ? [{ id: 'ss-paid', scheduled_date: '2099-02-01', window_start: '09:00', window_end: '10:00', service_type: 'Quarterly Pest Control', reschedule_token: 'paid-tok' }]
      : []);
    expect(await leadDedupe.revalidate(db)).toBe('ineligible');
  });
});

describe('Codex #4737 r16 P2: read-side eligibility spans every trusted profile', () => {
  test('an older trusted (flow-created) profile holding the open assessment → GET already_booked, no slots offered', async () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: null };
    // Newest provenance: the current prospect; an older outright prospect
    // (cust-old) holds the open assessment.
    firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-new' }) };
    listResults.lead_activities = [
      { metadata: JSON.stringify({ customer_id: 'cust-old' }) },
      { metadata: JSON.stringify({ customer_id: 'cust-new' }) },
    ];
    const rows = {
      'cust-new': { id: 'cust-new', phone: '9415550101', address_line1: '2 New St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 },
      'cust-old': { id: 'cust-old', phone: '9415550101', address_line1: '1 Old St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.45, longitude: -82.55 },
    };
    firstResults.customers = (q) => rows[q.conds.id] || null;
    listResults.scheduled_services = (q) => (q.conds.customer_id === 'cust-old'
      ? [{ id: 'ss-old', scheduled_date: '2099-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'old-tok' }]
      : []);
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body.state).toBe('already_booked');
    expect(mockBuildAvailability).not.toHaveBeenCalled();
  });
});

describe('Codex #4737 r12 pre-push: closed leads stop; untrusted sibling properties are never reused', () => {
  // Codex #4737 r13 P0: checked BEFORE any visit is read — a closed lead
  // whose customer has an open assessment reveals nothing.
  test('P0: a closed lead with a trusted customer holding an open assessment answers gone, with no visit or reschedule link', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1', status: 'lost' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [
      { id: 'ss-open', scheduled_date: '2099-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'open-tok' },
    ];
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body).toMatchObject({ state: 'gone' });
    expect(JSON.stringify(res.body)).not.toContain('open-tok');
    expect(res.body.visit ?? null).toBeNull();
  });

  // Codex #4737 r13 P1: coordinates without street text are not an address.
  test('P1: a trusted customer with coordinates but a blank street asks for an address', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '', city: null, state: 'FL', zip: null, latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body).toMatchObject({ state: 'ok', needs_address: true });
  });

  test('P1: a lead staff closed (no converted_at) answers gone and offers no booking', async () => {
    firstResults.leads = { ...LEAD_ROW, status: 'spam' };
    listResults.scheduled_services = [];
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body.state).toBe('gone');
    expect(mockBuildAvailability).not.toHaveBeenCalled();
  });

  // Codex #4737 r13 pre-push P0: a VERIFIED token may reuse the sibling,
  // but its provenance keeps the verification requirement.
  test('P0: a verified token reusing a staff-added sibling records it requires_verification, never outright', async () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: null };
    firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-prospect' }) };
    listResults.lead_activities = [{ metadata: JSON.stringify({ customer_id: 'cust-prospect' }) }];
    firstResults.customers = { id: 'cust-prospect', account_id: 'acct-p', phone: '9415550101', address_line1: '1 Typo St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = (q) => (q.selectedColumns?.length === 1 ? [{ id: 'ss-old' }] : []);
    const sibling = { id: 'cust-sibling', account_id: 'acct-p', phone: '9415550101', address_line1: '5 Sibling St', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.45, longitude: -82.55 };
    listResults.customers = [firstResults.customers, sibling];
    mockGeocode.mockResolvedValueOnce({ location: { lat: 27.45, lng: -82.55 } });
    mockBuildAvailability.mockResolvedValue({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const smsToken = mintLeadConsultationToken(LEAD_ID, undefined, require('../utils/lead-consultation-token').smsChannelFor(LEAD_ROW.phone));
    await callPost(smsToken, { date: FUTURE_DATE, time: '09:00', address: '5 Sibling St, Bradenton, FL 34209' });
    const provenance = insertCalls.filter((c) => c.table === 'lead_activities' && c.payload.activity_type === 'consultation_prospect')
      .map((c) => JSON.parse(c.payload.metadata))
      .find((m) => m.customer_id === 'cust-sibling');
    expect(provenance).toEqual({ customer_id: 'cust-sibling', requires_verification: true });
  });

  test('P0: an unverified token\'s own prospect cannot reuse a staff-added sibling property by typing its address', async () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: null };
    // The flow's own prospect (outright trust), in account acct-p, with visit history.
    firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-prospect' }) };
    listResults.lead_activities = [{ metadata: JSON.stringify({ customer_id: 'cust-prospect' }) }];
    firstResults.customers = { id: 'cust-prospect', account_id: 'acct-p', phone: '9415550101', address_line1: '1 Typo St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = (q) => (q.selectedColumns?.length === 1 ? [{ id: 'ss-old' }] : []);
    // A staff-added sibling at the typed address, on another phone.
    const sibling = { id: 'cust-sibling', account_id: 'acct-p', phone: '9415558888', address_line1: '5 Sibling St', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.45, longitude: -82.55 };
    listResults.customers = [firstResults.customers, sibling];
    mockGeocode.mockResolvedValueOnce({ location: { lat: 27.45, lng: -82.55 } });
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    firstResults.call_log = null;
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '5 Sibling St, Bradenton, FL 34209' });
    expect(res.statusCode).toBe(422);
    expect(res.body).toEqual({ error: 'address_unresolved' });
    expect(mockCreateSelfBooking).not.toHaveBeenCalled();
  });
});

// The website form saves the whole address on one line in leads.address with
// no ZIP. Copied unsplit, the prospect keyed as a different house than the
// form's own customer, and a later merge kept both copies (owner 2026-10-30).
describe("a form lead's one-line address", () => {
  const FORM_LEAD = { ...LEAD_ROW, customer_id: null, address: '12 Sample Ct East, Parrish, FL 34219', city: 'Parrish', zip: null };

  test('the prospect the link creates carries the address split into street, city, state and ZIP', async () => {
    firstResults.leads = FORM_LEAD;
    listResults.scheduled_services = [];
    mockEnsureCustomerAccount.mockResolvedValueOnce({ accountId: 'acct-new', existingCustomer: null, matchType: null });
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(200);
    const created = insertCalls.find((c) => c.table === 'customers');
    expect(created.payload).toMatchObject({ address_line1: '12 Sample Ct East', city: 'Parrish', state: 'FL', zip: '34219' });
  });

  test('the page shows the address once', async () => {
    firstResults.leads = FORM_LEAD;
    listResults.scheduled_services = [];
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body.lead.address_display).toBe('12 Sample Ct East, Parrish 34219');
  });
});

describe('Codex #4737 r12 pre-push P0: an ALREADY_BOOKED answer never reveals a customer the token lost', () => {
  test('ALREADY_BOOKED after a phone change → already_booked with no visit and no reschedule link', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    mockCreateSelfBooking.mockImplementationOnce(async () => {
      // Staff moves the customer to another phone; the customer now has an
      // open assessment the token must not see.
      firstResults.customers = { ...firstResults.customers, phone: '9415559999' };
      listResults.scheduled_services = [
        { id: 'ss-private', scheduled_date: '2099-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'private-tok' },
      ];
      return { ok: false, status: 409, error: 'You already have a consultation on the books.', code: 'ALREADY_BOOKED' };
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.body).toMatchObject({ state: 'already_booked', visit: null, rescheduleUrl: null });
    expect(JSON.stringify(res.body)).not.toContain('private-tok');
  });
});

describe('Codex #4737 r10 pre-push P0: a race that ends the token\'s authority returns no customer details', () => {
  test('CUSTOMER_CHANGED_RETRY after a phone change → 422 address_unresolved, no address, no availability', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    mockCreateSelfBooking.mockImplementationOnce(async () => {
      // Staff moved the customer to another phone (and address) mid-booking.
      firstResults.customers = { ...firstResults.customers, phone: '9415559999', address_line1: '77 Private Way', latitude: 27.9, longitude: -82.9 };
      return { ok: false, status: 409, error: 'Your account details just changed — please refresh and book again.', code: 'CUSTOMER_CHANGED_RETRY' };
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(422);
    expect(res.body).toEqual({ error: 'address_unresolved' });
    expect(JSON.stringify(res.body)).not.toContain('Private Way');
  });
});

describe('Codex #4737 r8 P2: LOCATION_CHANGED_RETRY answers like a slot race, at the CURRENT stored pin', () => {
  // Codex #4737 r9 P2: CUSTOMER_CHANGED_RETRY (an address TEXT edit caught
  // by the comms fingerprint) answers the same way.
  test.each(['LOCATION_CHANGED_RETRY', 'CUSTOMER_CHANGED_RETRY'])('%s: sendBookingFailure answers the address change with no stale availability (the page reloads)', async (raceCode) => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    // No stored coordinates yet — phase 1 geocodes the customer's own
    // stored address TEXT (the pre-race pin) and writes it back; bookingLocation
    // is that geocoded value, computed BEFORE the race below.
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: null, longitude: null };
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockGeocode.mockResolvedValueOnce({ location: { lat: 27.4, lng: -82.5 } }); // the pre-race pin
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    mockCreateSelfBooking.mockImplementationOnce(async () => {
      // The exact race LOCATION_CHANGED_RETRY signals: another commit moved
      // the customer's stored pin WHILE createSelfBooking held its own
      // commit-time fence — AFTER phase 1 (and bookingLocation) already ran
      // against the old one.
      firstResults.customers = { ...firstResults.customers, latitude: 27.9, longitude: -82.9 };
      return { ok: false, status: 409, error: 'Your address just changed — please pick a time again.', code: raceCode };
    });
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(409);
    // Same shape a slot race gets — never falls through to a generic 500 or
    // a bare passthrough of createSelfBooking's error.
    expect(res.body.code).toBe('SLOT_TAKEN');
    // Never a refresh at any pin (r11 P2): no availability, the address
    // change flagged, and the page reloads through GET. The only build was
    // the pre-lock validation — never one at the stale 27.4/-82.5 pin.
    expect(res.body).toMatchObject({ availability: null, address_changed: true });
    expect(mockBuildAvailability).toHaveBeenCalledTimes(1);
  });
});

// Round-10 P2 :1682 — the SLOT_TAKEN answer for a LOCATION_CHANGED_RETRY/
// CUSTOMER_CHANGED_RETRY race carries the customer's CURRENT address so the
// client can drop the stale supplied one instead of resubmitting it.
describe('round-10 P2 :1682: LOCATION_CHANGED_RETRY/CUSTOMER_CHANGED_RETRY carries the current address', () => {
  test.each(['LOCATION_CHANGED_RETRY', 'CUSTOMER_CHANGED_RETRY'])('%s: response carries address_changed + the address now on file, not the stale pre-race one', async (raceCode) => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: null, longitude: null };
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockGeocode.mockResolvedValueOnce({ location: { lat: 27.4, lng: -82.5 } }); // the pre-race pin
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    mockCreateSelfBooking.mockImplementationOnce(async () => {
      // The race moved the customer's stored address (text AND pin) between
      // phase 1 and createSelfBooking's own fence.
      firstResults.customers = {
        ...firstResults.customers,
        address_line1: '456 New Moved-To St', city: 'Sarasota', zip: '34231',
        latitude: 27.9, longitude: -82.9,
      };
      return { ok: false, status: 409, error: 'Your address just changed — please pick a time again.', code: raceCode };
    });
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('SLOT_TAKEN');
    expect(res.body.address_changed).toBe(true);
    // The CURRENT address (Sarasota), never the stale pre-race one (Bradenton).
    expect(res.body.lead.address_display).toContain('456 New Moved-To St');
    expect(res.body.lead.address_display).toContain('Sarasota');
    expect(res.body.lead.address_display).not.toContain('123 Palm Ave');
    expect(res.body.lead.has_address).toBe(true);
  });

  // With the funnel off (GATE_SOUTH_ZONE_DAY_FUNNEL) the 409 carries fresh times at the customer's own pin, as before
  // the far-south rule: the switch restores that answer (pre-push P1 on 7cdf34198a). With it on, the stored pin and
  // address read again are the ones this booking used, so the next commit books there too and the 409 carries fresh
  // times there: the page makes no new lookup (pre-push P1 on 419b536e4b: its reload's GET paid for a county lookup).
  test.each([
    ['the funnel off: fresh times at the customer\'s pin', false, [[27.4, -82.5], [27.4, -82.5]]],
    ['the funnel on: fresh times at the customer\'s unchanged pin', true, [[27.4, -82.5], [27.4, -82.5]]],
  ])('an ordinary slot-taken 409 (no address race) carries neither address_changed nor lead (%s)', async (_label, funnel, builtPins) => {
    mockFarSouthGates.funnel = funnel;
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    mockCreateSelfBooking.mockImplementationOnce(async () => ({
      ok: false, status: 409, error: 'That time is no longer open.', code: undefined,
    }));
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('SLOT_TAKEN');
    expect(res.body.address_changed).toBeUndefined();
    expect(res.body.lead).toBeUndefined();
    expect(mockBuildAvailability.mock.calls.map(([args]) => [args.lat, args.lng])).toEqual(builtPins);
    expect(res.body.availability).not.toBeNull();
  });
});

describe('Codex #4737 r5 P2: a retired assessment catalog row is not bookable', () => {
  test.each([{ is_active: false }, { is_archived: true }, { booking_enabled: false }])('%o → commit answers 503 temporarily unavailable', async (flags) => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30, ...flags };
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(res.statusCode).toBe(503);
    expect(mockCreateSelfBooking).not.toHaveBeenCalled();
  });
});

describe('Codex #4737 r7 P2: a retired assessment offers no times', () => {
  test('GET asks for the forecast before the address checks answer, so the visitor does not wait for one after the other', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockReadRainOutlook.mockClear();
    let askedFirst = null;
    mockCounty.mockImplementationOnce(async () => { askedFirst = mockReadRainOutlook.mock.calls.length > 0; return 'Manatee County'; });
    await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(askedFirst).toBe(true);
  });

  test('GET answers ok with no availability and booking_unavailable; availability/find-slots answer 503', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30, booking_enabled: false };
    const getRes = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(getRes.body).toMatchObject({ state: 'ok', availability: null, booking_unavailable: true });
    expect(mockBuildAvailability).not.toHaveBeenCalled();
    const availRes = await callAvailability(mintLeadConsultationToken(LEAD_ID), { address: '123 Palm Ave, Bradenton, FL 34209' });
    expect(availRes.statusCode).toBe(503);
    expect(availRes.body).toEqual({ error: 'booking_unavailable' });
  });
});

describe('Codex #4737 r5 P1: a verified phone shared by several accounts', () => {
  test('local audit P1: two LEGACY profiles (no account yet) sharing the phone count as two households — no unique match → a separate new account', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: null };
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    listResults.customers = [
      { id: 'legacy-1', phone: '9415550101', account_id: null, address_line1: '1 One St', zip: '34209' },
      { id: 'legacy-2', phone: '9415550101', account_id: null, address_line1: '2 Two St', zip: '34209' },
    ];
    listResults.scheduled_services = [];
    mockEnsureCustomerAccount.mockResolvedValueOnce({ accountId: 'acct-new', existingCustomer: null, matchType: null });
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '77 Elsewhere St, Bradenton, FL 34209' });
    expect(res.statusCode).toBe(200);
    expect(mockEnsureCustomerAccount).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ forceNewAccount: true }));
  });

  test('local audit P1: a legacy profile whose address uniquely matches is reused', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: null };
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    listResults.customers = [
      { id: 'legacy-1', phone: '9415550101', account_id: null, address_line1: '1 One St', zip: '34209', latitude: 27.4, longitude: -82.5 },
      { id: 'legacy-2', phone: '9415550101', account_id: null, address_line1: '2 Two St', zip: '34209' },
    ];
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '1 One St, Bradenton, FL 34209' });
    expect(res.statusCode).toBe(200);
    expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).toBe('legacy-1');
    // Resolved BEFORE any account is created (local audit P1): no orphan.
    expect(mockEnsureCustomerAccount).not.toHaveBeenCalled();
  });

  // Codex #4737 r13 pre-push P0: an international number sharing the
  // lead's last ten digits is a different phone — never a household.
  test('a profile on an international number with the same last ten digits is not a phone-matched household', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: null };
    listResults.customers = [
      { id: 'intl-1', phone: '+449415550101', account_id: null, address_line1: '1 One St', zip: '34209', latitude: 27.4, longitude: -82.5 },
    ];
    listResults.scheduled_services = [];
    mockEnsureCustomerAccount.mockResolvedValueOnce({ accountId: 'acct-new', existingCustomer: null, matchType: null });
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '1 One St, Bradenton, FL 34209' });
    expect(res.statusCode).toBe(200);
    expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).not.toBe('intl-1');
    // …and the shared suffix lookup is never consulted for an existing
    // account: only a NEW account is requested (r13 pre-push P0).
    expect(mockEnsureCustomerAccount).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ forceNewAccount: true, ignorePhoneMatch: true }));
  });

  test('no unique address match across the phone-matched accounts → a SEPARATE new account, never an additional property under one of them', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: null };
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    listResults.customers = [{ account_id: 'acct-a', phone: '9415550101' }, { account_id: 'acct-b', phone: '9415550101' }];
    listResults.scheduled_services = [];
    mockEnsureCustomerAccount.mockResolvedValueOnce({ accountId: 'acct-new', existingCustomer: null, matchType: null });
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '77 Elsewhere St, Bradenton, FL 34209' });
    expect(res.statusCode).toBe(200);
    expect(mockEnsureCustomerAccount).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ forceNewAccount: true }));
  });
});

describe('an UNPROVEN existing lead→customer link', () => {
  const VICTIM = {
    id: 'cust-victim', phone: '9415550101', first_name: 'Vic', last_name: 'Tim',
    address_line1: '9 Victim Way', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5,
  };

  test('GET: a web-form lead linked to a customer sees none of that customer\'s address, visit or reschedule link', async () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: 'cust-victim' }; // no call provenance, no SMS claim
    firstResults.customers = VICTIM;
    listResults.scheduled_services = [
      { id: 'ss-v', scheduled_date: '2099-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'victim-tok' },
    ];
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body.state).not.toBe('already_booked');
    expect(JSON.stringify(res.body)).not.toMatch(/Victim Way|victim-tok|reschedule/);
  });

  test('GET: the same link IS trusted once the lead is a verified call lead with the customer\'s phone', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-victim' };
    firstResults.customers = VICTIM;
    listResults.scheduled_services = [
      { id: 'ss-v', scheduled_date: '2099-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'victim-tok' },
    ];
    const res = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(res.body.state).toBe('already_booked');
  });

  // Local audit P1: the prospect this flow created is this lead's own —
  // found again on a retry (server-owned lead_activities provenance), so an
  // unverified lead can never mint a second prospect or double-book.
  test('retry by an UNVERIFIED lead: its own prospect (consultation_prospect activity) is reused — already_booked, no new prospect', async () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: null };
    firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-prospect' }) };
    firstResults.customers = { id: 'cust-prospect', phone: '9415550101', address_line1: '123 Any St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [
      { id: 'ss-p', scheduled_date: '2099-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'p-tok' },
    ];
    const getRes = await callGet(mintLeadConsultationToken(LEAD_ID));
    expect(getRes.body.state).toBe('already_booked');
    const postRes = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
    expect(postRes.body.state).toBe('already_booked');
    expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    expect(insertCalls.some((c) => c.table === 'customers')).toBe(false);
  });

  test('a first-time unverified booking records the consultation_prospect provenance for its new prospect', async () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: null };
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockEnsureCustomerAccount.mockResolvedValueOnce({ accountId: 'acct-new', existingCustomer: null, matchType: null });
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '123 Any St, Bradenton, FL 34209' });
    const provenance = insertCalls.find((c) => c.table === 'lead_activities' && c.payload.activity_type === 'consultation_prospect');
    expect(provenance).toBeTruthy();
    expect(JSON.parse(provenance.payload.metadata)).toEqual({ customer_id: 'new-cust-1' });
  });

  test('POST: an unproven link books onto a separate prospect and leaves the existing link untouched', async () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: 'cust-victim' };
    firstResults.customers = VICTIM;
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockEnsureCustomerAccount.mockResolvedValueOnce({ accountId: 'acct-new', existingCustomer: null, matchType: null });
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '123 Any St, Bradenton, FL 34209' });
    expect(res.statusCode).toBe(200);
    expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).not.toBe('cust-victim');
    expect(updateCalls.some((c) => c.table === 'leads' && 'customer_id' in c.payload)).toBe(false);
  });
});

describe('POST /:token/availability — address resolution (P1 :219)', () => {
  test('a geocode failure answers address_unresolved, never out_of_area', async () => {
    firstResults.leads = LEAD_ROW;
    mockGeocode.mockResolvedValueOnce({ location: null });
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callAvailability(token, { address: 'not a real place' });
    expect(res.statusCode).toBe(422);
    expect(res.body).toEqual({ error: 'address_unresolved' });
  });

  test('a resolved location outside the service area answers out_of_area', async () => {
    firstResults.leads = LEAD_ROW;
    mockCounty.mockResolvedValueOnce('Hardee');
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callAvailability(token, { address: '1 Somewhere Rd, Wauchula, FL 33873' });
    expect(res.statusCode).toBe(422);
    expect(res.body).toMatchObject({ error: 'out_of_area', county: 'Hardee' });
        expect(typeof res.body.waitlist_ticket).toBe('string');
  });

  // Codex #4737 r6 P2: outside the box (no county lookup) the supplied
  // city/ZIP still reaches the waitlist as the requested market.
  test('an out-of-box supplied address answers out_of_area with its city/ZIP as the region', async () => {
    firstResults.leads = LEAD_ROW;
    mockGeocode.mockResolvedValueOnce({ location: { lat: 32.7555, lng: -97.3308 } });
    const res = await callAvailability(mintLeadConsultationToken(LEAD_ID), { address: '1 Rooftop Rd, Fort Worth, TX 76102' });
    expect(res.statusCode).toBe(422);
    expect(res.body).toMatchObject({ error: 'out_of_area', county: 'Fort Worth 76102' });
        expect(typeof res.body.waitlist_ticket).toBe('string');
    expect(mockCounty).not.toHaveBeenCalled();
  });

  test('a resolved in-area location returns availability', async () => {
    firstResults.leads = LEAD_ROW;
    mockBuildAvailability.mockResolvedValueOnce({ slots: [], days: [{ date: '2027-01-10', slots: [] }] });
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callAvailability(token, { address: '123 Palm Ave, Bradenton, FL 34209' });
    expect(res.statusCode).toBe(200);
    expect(res.body.needs_address).toBe(false);
  });

  // Codex P0, PR #5064 round 3: "Enforce quarantine before resolving
  // supplied addresses". A linked customer blocked by a staff needs_pin/
  // needs_details/outside_area/verified review must not be geocoded and
  // offered selectable times just because the SAME quarantined address is
  // re-typed into the page's address form — the commit path already
  // refuses this exact case (provisionLinkedCustomer's
  // explicitDifferentAddress), so /availability offering times the commit
  // would then reject is its own bug.
  describe('a linked customer blocked by a geocode review', () => {
    beforeEach(() => {
      gateState.reviewLive = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = {
        id: 'cust-1', phone: '9415550101',
        address_line1: '123 Palm Ave', address_line2: null,
        city: 'Bradenton', state: 'FL', zip: '34209',
        latitude: null, longitude: null, // cleared by the quarantine
      };
      firstResults.customer_geocode_reviews = {
        customer_id: 'cust-1', status: 'needs_pin',
        address_snapshot: ['123 Palm Ave', null, 'Bradenton', 'FL', '34209'],
        latitude: null, longitude: null, updated_at: new Date(),
      };
    });

    test('re-typing the SAME (incomplete) quarantined address never geocodes or offers times', async () => {
      const token = mintLeadConsultationToken(LEAD_ID);
      // Same street, no ZIP — an incomplete copy, never proven to be a
      // different property (profileAffirmativelyDiffers).
      const res = await callAvailability(token, { address: '123 Palm Ave, Bradenton, FL' });
      expect(res.statusCode).toBe(422);
      expect(res.body).toEqual({ error: 'address_unresolved' });
      // Never even attempts the network geocode for the blocked address.
      expect(mockGeocode).not.toHaveBeenCalled();
      expect(mockBuildAvailability).not.toHaveBeenCalled();
    });

    test('a supplied address PROVEN to be a different property still resolves and offers times', async () => {
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.41, lng: -82.51 } });
      mockBuildAvailability.mockResolvedValueOnce({ slots: [], days: [{ date: '2027-01-10', slots: [] }] });
      const token = mintLeadConsultationToken(LEAD_ID);
      // A different ZIP is a decisive, affirmative difference.
      const res = await callAvailability(token, { address: '123 Palm Ave, Bradenton, FL 34205' });
      expect(res.statusCode).toBe(200);
      expect(res.body.needs_address).toBe(false);
      expect(mockGeocode).toHaveBeenCalledTimes(1);
    });

    // The quarantine guards the address on file. A blocked profile with none on file (a verified review whose address
    // the row no longer carries) still takes a typed address: quarantineRefusesSupplied, which a refused booking's
    // fresh times also read since 23dfae53de.
    test('a blocked profile with no address on file still resolves a typed address', async () => {
      firstResults.customers = { ...firstResults.customers, address_line1: null, city: null, state: null, zip: null };
      firstResults.customer_geocode_reviews = { ...firstResults.customer_geocode_reviews, status: 'verified' };
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.41, lng: -82.51 } });
      mockBuildAvailability.mockResolvedValueOnce({ slots: [], days: [{ date: '2027-01-10', slots: [] }] });
      const token = mintLeadConsultationToken(LEAD_ID);
      const res = await callAvailability(token, { address: '123 Palm Ave, Bradenton, FL' });
      expect(res.statusCode).toBe(200);
      expect(mockGeocode).toHaveBeenCalledTimes(1);
    });
  });
});

describe('POST /:token/find-slots (P1 :457)', () => {
  test('an addressless lead with no supplied address is asked for one', async () => {
    firstResults.leads = LEAD_ROW;
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callFindSlots(token, { query: 'this weekend' });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/address/i);
    expect(mockParseWhen).not.toHaveBeenCalled();
  });

  test('a supplied address resolves the search for an addressless lead', async () => {
    firstResults.leads = LEAD_ROW;
    mockBuildAvailability.mockResolvedValueOnce({ slots: [], days: [{ date: '2027-01-10', slots: [{ start_time: '09:00' }] }] });
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callFindSlots(token, { query: 'this weekend', address: '123 Palm Ave, Bradenton, FL 34209' });
    expect(res.statusCode).toBe(200);
    expect(mockGeocode).toHaveBeenCalledWith(expect.stringContaining('123 Palm Ave'), expect.any(Object));
    expect(res.body.availability.days[0].date).toBe('2027-01-10');
  });

  test('an unresolvable supplied address is reported distinctly', async () => {
    firstResults.leads = LEAD_ROW;
    mockGeocode.mockResolvedValueOnce({ location: null });
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callFindSlots(token, { query: 'this weekend', address: 'gibberish text' });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/couldn.t find that address/i);
  });

  // Round-10 P2 :1260 — find-slots never re-checked eligibility, so a
  // converted or already-booked lead could keep calling the paid parseWhen
  // LLM and the availability builder on every search.
  test('already_booked lead: find-slots answers the same terminal shape GET returns, and never reaches parseWhen or availability (round-10 P2 :1260)', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [
      { id: 'svc-1', scheduled_date: '2027-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'tok' },
    ];
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callFindSlots(token, { query: 'this weekend' });
    expect(res.statusCode).toBe(200);
    expect(res.body.state).toBe('already_booked');
    expect(res.body.code).toBe('ALREADY_BOOKED');
    expect(mockParseWhen).not.toHaveBeenCalled();
    expect(mockBuildAvailability).not.toHaveBeenCalled();
  });

  test('converted lead: find-slots answers converted and never reaches parseWhen (round-10 P2 :1260)', async () => {
    firstResults.leads = { ...LEAD_ROW, converted_at: new Date() };
    firstResults.customers = null;
    listResults.scheduled_services = [];
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callFindSlots(token, { query: 'this weekend', address: '123 Palm Ave, Bradenton, FL 34209' });
    expect(res.statusCode).toBe(200);
    expect(res.body.state).toBe('converted');
    expect(mockParseWhen).not.toHaveBeenCalled();
    expect(mockBuildAvailability).not.toHaveBeenCalled();
  });
});

describe('POST /:token commit', () => {
  const okBody = () => ({ date: FUTURE_DATE, time: '09:00' });

  test('idempotent: an already-open assessment short-circuits BEFORE geocoding or booking', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave' };
    listResults.scheduled_services = [
      { id: 'svc-1', scheduled_date: '2027-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'tok' },
    ];
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, okBody());
    expect(res.statusCode).toBe(200);
    expect(res.body.state).toBe('already_booked');
    expect(res.body.code).toBe('ALREADY_BOOKED');
    expect(mockGeocode).not.toHaveBeenCalled();
    expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  // P1 :544 — POST for a converted lead must answer the same shape GET
  // does and book nothing, not just an already-open-assessment lead.
  test('converted: a direct POST for a converted lead books nothing', async () => {
    firstResults.leads = { ...LEAD_ROW, converted_at: new Date() };
    firstResults.customers = null;
    listResults.scheduled_services = [];
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, okBody());
    expect(res.statusCode).toBe(200);
    expect(res.body.state).toBe('converted');
    expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    expect(mockGeocode).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('address_unresolved: nothing on file resolves and the supplied address fails too (P1 :219)', async () => {
    firstResults.leads = LEAD_ROW;
    listResults.scheduled_services = [];
    mockGeocode.mockResolvedValueOnce({ location: null });
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: 'gibberish' });
    expect(res.statusCode).toBe(422);
    expect(res.body).toEqual({ error: 'address_unresolved' });
    expect(mockCreateSelfBooking).not.toHaveBeenCalled();
  });

  test('out of area: 422, no booking', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Somewhere Rd', city: 'Wauchula', state: 'FL', zip: '33873' };
    listResults.scheduled_services = [];
    mockCounty.mockResolvedValueOnce('Hardee'); // not in SERVICE_AREA_COUNTIES
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, okBody());
    expect(res.statusCode).toBe(422);
    expect(res.body).toMatchObject({ error: 'out_of_area', county: 'Hardee' });
        expect(typeof res.body.waitlist_ticket).toBe('string');
    expect(mockCreateSelfBooking).not.toHaveBeenCalled();
  });

  // P1 :300 — the geocode call itself must not discard an out-of-box result
  // as if it were unresolvable; the area verdict belongs to checkServiceArea
  // alone. Pin the actual contract: inspection-public.js's tryGeocode calls
  // geocodeAddressWithStatus with requireInServiceArea:false (street-level
  // quality filtering stays on via serviceAddress:true).
  test('geocodes with requireInServiceArea:false — an out-of-box address reaches checkServiceArea, never silently "unresolved"', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '1 Rooftop Rd', city: 'Fort Worth', state: 'TX', zip: '76102' };
    listResults.scheduled_services = [];
    mockCounty.mockResolvedValueOnce('Tarrant'); // real county, not in SERVICE_AREA_COUNTIES
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, okBody());
    expect(res.statusCode).toBe(422);
    expect(res.body.error).toBe('out_of_area'); // never address_unresolved
    expect(mockGeocode).toHaveBeenCalledWith(
      expect.stringContaining('1 Rooftop Rd'),
      expect.objectContaining({ serviceAddress: true, requireInServiceArea: false }),
    );
  });

  test('a garbage/unparseable address still answers address_unresolved (unaffected by the requireInServiceArea change)', async () => {
    firstResults.leads = LEAD_ROW;
    listResults.scheduled_services = [];
    mockGeocode.mockResolvedValueOnce({ location: null });
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: 'asdkjhasdkjh' });
    expect(res.statusCode).toBe(422);
    expect(res.body).toEqual({ error: 'address_unresolved' });
    expect(mockCreateSelfBooking).not.toHaveBeenCalled();
  });

  test('address required when neither the lead nor its customer has one on file', async () => {
    firstResults.leads = LEAD_ROW;
    listResults.scheduled_services = [];
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, okBody());
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/address/i);
    expect(mockGeocode).not.toHaveBeenCalled();
  });

  test('slot_taken: the requested time is no longer in the fresh single-day rebuild', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209' };
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    // Day rebuild has no matching start_time.
    mockBuildAvailability.mockResolvedValueOnce({ days: [{ date: FUTURE_DATE, slots: [] }] });
    mockBuildAvailability.mockResolvedValueOnce({ slots: [], days: [] }); // the refresh call
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, okBody());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('SLOT_TAKEN');
    expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('happy path: books through createSelfBooking with the assessment callbackVisit contract — never converts, no lead_id', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    const custRow = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    firstResults.customers = custRow;
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    firstResults.scheduled_services = { id: 'ss-1', reschedule_token: 'new-reschedule-token' };

    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', notes: 'ants in the kitchen' });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.visit).toEqual({ date: FUTURE_DATE, window: { start: '09:00', end: '09:30' } });
    expect(res.body.rescheduleUrl).toBe('/reschedule/new-reschedule-token');

    expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
    const callArgs = mockCreateSelfBooking.mock.calls[0][0];
    expect(callArgs.source).toBe('inspection_link');
    expect(callArgs.authedCustomer).toEqual(custRow);
    expect(callArgs.customer_notes).toBe(null); // free text never rides the customer-visible `notes` column
    expect(callArgs.lead_id).toBeUndefined(); // never triggers booking.js's lead-conversion path
    expect(callArgs.callbackVisit).toEqual(expect.objectContaining({
      serviceKey: ASSESSMENT_SERVICE_KEY,
      serviceId: 'svc-catalog-1',
      serviceType: 'Waves Assessment',
      isCallback: false,
      alertLabel: expect.stringContaining('Free consultation self-booked'),
    }));
    // dedupeLane is left at its TRUE default (round 5, Codex pre-push P1,
    // 2026-09-24) — createSelfBooking's own atomic 'assessment' lane is
    // what closes the double-booking race now, not an outer lock of ours.
    expect(callArgs.callbackVisit.dedupeLane).not.toBe(false);
    expect(isAssessmentServiceType(callArgs.callbackVisit.serviceType)).toBe(true);

    // The customer's own address already resolved — no address write-back.
    expect(updateCalls.some((c) => c.table === 'customers')).toBe(false);
  });

  // P1 :532/:544 (round 4) / round 5 restructure — phase 1 takes a per-lead
  // advisory lock (customer provisioning + address-race fix), commits, and
  // releases it. The double-assessment dedupe that phase 1's lock does NOT
  // cover is now createSelfBooking's own atomic 'assessment' lane (see the
  // callbackVisit.dedupeLane test above and the round-5 tests below) — no
  // second lock of ours wraps the booking call.
  test('the commit takes ONE per-lead advisory lock, for provisioning only — the booking itself is NOT wrapped in a lock of ours', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    const custRow = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    firstResults.customers = custRow;
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    firstResults.scheduled_services = { id: 'ss-1', reschedule_token: 'tok-lock' };

    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, okBody());
    expect(res.statusCode).toBe(200);

    expect(db.transaction).toHaveBeenCalledTimes(1);
    const lockCalls = db.raw.mock.calls.filter(([sql]) => String(sql).includes('pg_advisory_xact_lock'));
    // The per-lead key first; then (Codex #4737 r5 P1) the shared
    // customer-comms fence for the already-linked customer, before its row
    // and the lead row are locked — admin-leads' lock order.
    expect(lockCalls).toHaveLength(2);
    expect(lockCalls[0][1]).toEqual([`inspection_commit:${LEAD_ID}`]);
    expect(lockCalls[1][1]).toEqual(['customer-comms:cust-1']);
  });

  // P1 :834 — phase 2 used to hold a lock-owning transaction (one pooled
  // connection) OPEN while createSelfBooking opened its OWN transaction on
  // a SECOND pooled connection — under concurrent commits every pool slot
  // could end up occupied by lock-waiters plus lock-holders waiting on a
  // second connection, risking pool exhaustion. createSelfBooking's own
  // payload has no `trx`/knex-handle param (confirmed against its
  // signature in booking.js), so it cannot join an existing transaction —
  // fixed by never holding one open while it runs: prove createSelfBooking
  // is invoked only once NO db.transaction() call is currently open.
  test('createSelfBooking runs only after every one of our transactions has committed — never nested inside one (P1 :834)', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    const custRow = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    firstResults.customers = custRow;
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    firstResults.scheduled_services = { id: 'ss-834', reschedule_token: 'tok-834' };

    let openTransactionsAtCreateSelfBooking = null;
    mockCreateSelfBooking.mockImplementationOnce(async () => {
      openTransactionsAtCreateSelfBooking = db._openTransactions;
      return { ok: true, body: { booking: { id: 'sb-834' } } };
    });

    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, okBody());
    expect(res.statusCode).toBe(200);
    expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
    expect(openTransactionsAtCreateSelfBooking).toBe(0);
  });

  // P1 :532 — createSelfBooking's own dedupe only catches an exact repeat
  // customer/date/time (skipped here via dedupeLane:false); the route's own
  // eligibility re-check under the lock is what stops a SECOND commit for
  // the same lead (any slot) once the first has actually booked.
  test('concurrent-commit dedupe: a second commit after the first booked short-circuits instead of double-booking', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    const custRow = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    firstResults.customers = custRow;
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockBuildAvailability.mockResolvedValue({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    // Same row id in both fixtures (as the real DB would be — the self_
    // booking_id lookup and findOpenVisit both read the ONE row the commit
    // creates).
    firstResults.scheduled_services = { id: 'ss-1', reschedule_token: 'tok-1' };

    // The first booking's side effect: the lead's customer now has an open
    // assessment, same as a real commit would leave behind.
    mockCreateSelfBooking.mockImplementationOnce(async () => {
      listResults.scheduled_services = [
        { id: 'ss-1', scheduled_date: FUTURE_DATE, window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'tok-1' },
      ];
      return { ok: true, body: { booking: { id: 'sb-1' } } };
    });

    const token = mintLeadConsultationToken(LEAD_ID);
    const first = await callPost(token, okBody());
    expect(first.statusCode).toBe(200);
    expect(first.body.success).toBe(true);
    expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);

    const second = await callPost(token, okBody());
    expect(second.statusCode).toBe(200);
    expect(second.body.state).toBe('already_booked');
    expect(second.body.code).toBe('ALREADY_BOOKED');
    // Still just the one booking — the second commit never reaches createSelfBooking.
    expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
  });

  // Round 5, Codex pre-push P1 :911, 2026-09-24 — the STRUCTURAL fix: two
  // truly overlapping commits at DIFFERENT slots, where NEITHER commit's
  // cheap pre-check sees the other (both read an empty listResults.
  // scheduled_services at pre-check time — genuine concurrency, unlike the
  // test above, which relies on the fast path). What actually stops the
  // second is createSelfBooking's own atomic 'assessment'-lane dedupe,
  // simulated here via the mock's own ALREADY_BOOKED failure shape (real
  // booking.js throws this from inside its insert transaction — see
  // reservice-scheduler.js's laneForCallbackRow/openCallbackExistsForLane).
  test('two overlapping commits at different slots: exactly one createSelfBooking insert succeeds, the other maps ALREADY_BOOKED to already_booked with the survivor', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    const custRow = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    firstResults.customers = custRow;
    listResults.scheduled_services = []; // BOTH commits' pre-checks see this — neither observes the other first
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    mockBuildAvailability.mockResolvedValue({
      days: [{ date: FUTURE_DATE, slots: [
        { start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' },
        { start_time: '10:00', end_time: '10:30', start_label: '10:00 AM', end_label: '10:30 AM', technician_id: 'tech-1' },
      ] }],
    });
    firstResults.scheduled_services = { id: 'ss-first', reschedule_token: 'tok-first' };

    // First commit (09:00): createSelfBooking's own insert succeeds.
    mockCreateSelfBooking.mockImplementationOnce(async () => (
      { ok: true, body: { booking: { id: 'sb-first' } } }
    ));
    // Second commit (10:00, a DIFFERENT slot): createSelfBooking's own
    // atomic lane dedupe — inside ITS insert transaction, under the
    // reservice-lane advisory lock keyed on this customer+ASSESSMENT_
    // SERVICE_KEY — finds the first's row and refuses BEFORE inserting a
    // second one. The survivor becomes visible to a subsequent read as a
    // side effect of that same atomic check having run.
    mockCreateSelfBooking.mockImplementationOnce(async () => {
      listResults.scheduled_services = [
        { id: 'ss-first', scheduled_date: FUTURE_DATE, window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'tok-first' },
      ];
      return { ok: false, status: 409, error: 'You already have a re-service visit on the books.', code: 'ALREADY_BOOKED' };
    });

    const token = mintLeadConsultationToken(LEAD_ID);
    const first = await callPost(token, { date: FUTURE_DATE, time: '09:00' });
    expect(first.statusCode).toBe(200);
    expect(first.body.success).toBe(true);

    const second = await callPost(token, { date: FUTURE_DATE, time: '10:00' });
    expect(second.statusCode).toBe(200);
    expect(second.body.state).toBe('already_booked');
    expect(second.body.visit.date).toBe(FUTURE_DATE);
    expect(second.body.visit.window.start).toBe('09:00'); // the SURVIVOR's slot, not the second commit's own 10:00

    // Exactly one insert attempt on each side — the second never wrote a
    // second row (it got the atomic refusal instead), and neither commit's
    // cheap pre-check is what caught this.
    expect(mockCreateSelfBooking).toHaveBeenCalledTimes(2);
  });

  // P1 :546/:597 — a stored address that fails to geocode must not block a
  // supplied one, and the address that DOES resolve gets written back onto
  // the customer row so the lead isn't asked for it again.
  test('a supplied address wins when the stored one fails to geocode, and gets persisted onto the customer', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    // cust-1 is this flow's own prospect (Codex round-12 P2: correction in
    // place is restricted to a profile PROVEN created by this flow — a
    // coordinate-less profile alone is no longer enough).
    firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-1' }) };
    const custRow = { id: 'cust-1', phone: '9415550101', address_line1: '1 Bad Rd', city: 'Nowhere', state: 'FL', zip: '00000', latitude: null, longitude: null };
    firstResults.customers = custRow;
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };

    mockGeocode.mockImplementation(async (addressStr) => (
      String(addressStr).startsWith('1 Bad Rd') ? { location: null } : { location: { lat: 27.5, lng: -82.6 } }
    ));
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    firstResults.scheduled_services = { id: 'ss-2', reschedule_token: 'tok-2' };

    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: '456 Good Ave, Bradenton, FL 34209' });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
    expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.address_line1).toMatch(/456 Good Ave/);

    const customerUpdate = updateCalls.find((c) => c.table === 'customers');
    expect(customerUpdate).toBeTruthy();
    expect(customerUpdate.payload.address_line1).toMatch(/456 Good Ave/);
    expect(customerUpdate.payload.latitude).toBe(27.5);
    expect(customerUpdate.payload.longitude).toBe(-82.6);
  });

  // Round 13 (Codex pre-push P1 :845, 2026-09-24) replaced the OLD
  // re-resolve-under-the-lock design these three tests pinned (P1 :800,
  // :872) — re-geocoding a fresh customer row while holding the per-lead
  // advisory lock + a pooled connection was exactly the network-I/O-
  // under-lock risk the rule now forbids. The new design never re-resolves
  // under the lock at all: it compares the fresh row's stored-address
  // fields against the PRE-LOCK snapshot the pre-lock resolution was
  // computed against, and fails closed (recoverable) on ANY difference —
  // simulated interleaving below is the SAME mockGeocode side-effect
  // trick, now proving the abort instead of a seamless address adoption.
  describe('a stored-address change detected under the lock (P1 :845, round 13)', () => {
    const LOC_A = { lat: 27.55, lng: -82.55 };
    const addresslessCustomer = () => ({
      id: 'cust-1', phone: '9415550101', address_line1: null, address_line2: null, city: null, state: 'FL', zip: null, latitude: null, longitude: null,
    });

    test('another commit\'s address landing on the row between the pre-lock read and the lock aborts recoverably — never adopts it, never overwrites it, never re-geocodes under the lock', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = addresslessCustomer();
      listResults.scheduled_services = [];
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      mockGeocode.mockImplementation(async (addressStr) => {
        if (String(addressStr).includes('222 B St')) {
          // The interleaving: while resolving B pre-lock, ANOTHER commit's
          // address lands on the row — by the time phase 1 re-reads it
          // under the lock, it no longer matches the addressless snapshot
          // the pre-lock resolution of B was computed against.
          firstResults.customers = {
            id: 'cust-1', phone: '9415550101', address_line1: '111 A St', address_line2: null,
            city: 'Bradenton', state: 'FL', zip: '34209', latitude: LOC_A.lat, longitude: LOC_A.lng,
          };
          return { location: { lat: 27.5, lng: -82.6 } };
        }
        return { location: null };
      });
      mockBuildAvailability.mockImplementation(async () => ({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      }));

      const token = mintLeadConsultationToken(LEAD_ID);
      const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: '222 B St, Bradenton, FL 34209' });

      expect(res.statusCode).toBe(422);
      expect(res.body).toEqual({ error: 'address_unresolved' });
      expect(mockCreateSelfBooking).not.toHaveBeenCalled();
      // Never overwrites the now-persisted A with the supplied B.
      expect(updateCalls.find((c) => c.table === 'customers')).toBeUndefined();
      // Exactly ONE geocode call, the pre-lock resolution of B — nothing
      // under the lock ever re-geocodes the fresh row.
      expect(mockGeocode).toHaveBeenCalledTimes(1);
    });

    // P1 :872's rule (the booking must use the REFRESHED slot's own
    // technician_id/end_time when the final location differs from the
    // pre-lock one, never the original pre-lock slot's) still applies —
    // just via the ONE remaining way `location` can differ post-phase-1
    // now: a verified unlinked lead reusing an existing property whose own
    // stored coordinates differ from the lead's pre-lock resolution (round
    // 11/13), re-validated AFTER the transaction commits.
    test('a verified lead reusing a matched profile at a different stored location books the REFRESHED slot\'s own technician and the profile\'s own address, never the pre-lock ones', async () => {
      firstResults.leads = { ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      const slotAtSupplied = { days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-pre' }] }] };
      const slotAtMatched = { days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:45', start_label: '9:00 AM', end_label: '9:45 AM', technician_id: 'tech-matched' }] }] };
      mockBuildAvailability
        .mockResolvedValueOnce(slotAtSupplied) // pre-lock anti-forgery check
        .mockResolvedValueOnce(slotAtMatched); // post-phase-1 re-validation at the matched row's own location
      const existingCustomer = {
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true,
        // The match is street + zip, so the profile's city on file can differ from the one the lead typed.
        address_line1: '123 Palm Ave', city: 'West Bradenton', state: 'FL', zip: '34209', phone: '9415550101',
        latitude: 27.1, longitude: -82.2, // in the service box but far from the default mockGeocode location — matched via zip, not coords
      };
      seedPhoneHousehold(existingCustomer);
      listResults.scheduled_services = [];
      firstResults.scheduled_services = { id: 'ss-refresh', reschedule_token: 'tok-refresh' };

      const token = mintLeadConsultationToken(LEAD_ID);
      const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Bradenton, FL 34209' });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
      const bookingArgs = mockCreateSelfBooking.mock.calls[0][0];
      expect(bookingArgs.technician_id).toBe('tech-matched');
      expect(bookingArgs.slot_end).toBe('09:45');
      expect(res.body.visit.window.end).toBe('09:45');
      expect(res.body.endLabel).toBe('9:45 AM');
      // Owner rule B per truck: the re-validation and the visit's zone read the address of the location they book (the
      // profile's own city on file), never the typed one, so the far-south check and the zone stamp agree with it.
      expect(mockBuildAvailability.mock.calls[1][0]).toMatchObject({
        zoneFunnelAddress: '123 Palm Ave, West Bradenton, FL, 34209', zoneFunnelCity: 'West Bradenton',
      });
      expect(bookingArgs.callbackVisit.zoneAddress(existingCustomer)).toEqual({ address: '123 Palm Ave, West Bradenton, FL, 34209', city: 'West Bradenton' });
      // The booking's own row decides, never phase one's copy of it (pre-push P1 on 5fc5e4d648).
      expect(bookingArgs.callbackVisit.zoneAddress({ ...existingCustomer, city: 'Venice' })).toEqual({ address: '123 Palm Ave, Venice, FL, 34209', city: 'Venice' });
    });

    // Owner rule B per truck (pre-push P1s on e81d7ed7c0, 3e6fd14320 and 3b494d3581): at the SAME pin, a matched
    // profile with another city on file books with the typed address, as the list read it. Its zone address, the
    // anti-forgery build and a 409's fresh times all read the typed city, so a refreshed time is one the next commit's
    // own check admits, and no second build runs. createSelfBooking takes its own customer row's city only when that
    // address resolves to no zone (booking-confirm-signed-offer.test.js).
    test('a matched profile at the same pin with another city on file: the booking and a 409\'s fresh times use the typed address', async () => {
      firstResults.leads = { ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      const existingCustomer = {
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true,
        address_line1: '123 Palm Ave', city: 'West Bradenton', state: 'FL', zip: '34209', phone: '9415550101',
        latitude: 27.4, longitude: -82.5, // the default mockGeocode pin: the location does not move
      };
      seedPhoneHousehold(existingCustomer);
      listResults.scheduled_services = [];
      mockBuildAvailability.mockResolvedValueOnce({ days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }] });
      mockCreateSelfBooking.mockImplementationOnce(async () => ({ ok: false, status: 409, error: 'That time is no longer open.' }));

      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Bradenton, FL 34209' });

      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe('SLOT_TAKEN');
      const typed = { zoneFunnelAddress: '123 Palm Ave, Bradenton, FL, 34209', zoneFunnelCity: 'Bradenton' };
      // The anti-forgery build, then the 409's fresh times: both at the typed address.
      expect(mockBuildAvailability.mock.calls.map(([args]) => args.zoneFunnelCity)).toEqual(['Bradenton', 'Bradenton']);
      expect(mockBuildAvailability.mock.calls[1][0]).toMatchObject(typed);
      expect(mockCreateSelfBooking.mock.calls[0][0].technician_id).toBe('tech-1');
      // A typed address: the booking's own row does not change it.
      expect(mockCreateSelfBooking.mock.calls[0][0].callbackVisit.zoneAddress({ city: 'West Bradenton' })).toEqual({ address: typed.zoneFunnelAddress, city: 'Bradenton' });
    });

    // Pre-push P1s on 23dfae53de and 172712852a: staff sent the profile's pin to a geocode review while this booking ran.
    // The next commit's resolver answers `address_unresolved` for the same typed address, so the refusal answers that,
    // not SLOT_TAKEN: the page shows its address message instead of the times it holds, and builds no fresh times.
    // Pre-push P1 on 756cfc2628: the same when staff also cleared the address on file under a verified review (the row no
    // longer carries its address): the list's own rule would let the typed address through, but the next commit's phase 1
    // refuses it (reviewRefusesBooking). Either way the retry gets that same refusal and books nothing: the list's rule
    // refuses the first case before any build, phase 1 refuses the second after the retry's first build.
    test.each([
      ['sent the address to review', 'needs_pin', {}, 1],
      ['cleared the address on file under a verified review', 'verified', {
        address_line1: null, address_line2: null, city: null, state: null, zip: null, latitude: null, longitude: null,
      }, 2],
    ])('a same-pin booking refused after staff %s: the answer is address_unresolved, and the retry\'s too', async (_label, status, cleared, builds) => {
      Object.assign(mockFarSouthGates, { funnel: true });
      gateState.reviewLive = true;
      let blocked = false;
      firstResults.customer_geocode_reviews = () => (blocked ? {
        customer_id: 'cust-9', status, address_snapshot: ['123 Palm Ave', null, 'Bradenton', 'FL', '34209'],
        latitude: null, longitude: null, updated_at: new Date(),
      } : null);
      firstResults.leads = leadLinkedAfterWrite({ ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' });
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      const profile = {
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, address_line1: '123 Palm Ave', address_line2: null,
        city: 'Bradenton', state: 'FL', zip: '34209', phone: '9415550101',
        latitude: 27.4, longitude: -82.5, // the default mockGeocode pin: the location does not move
      };
      seedPhoneHousehold(profile);
      listResults.scheduled_services = [];
      const open = { days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }] };
      mockBuildAvailability.mockResolvedValueOnce(open);
      mockCreateSelfBooking.mockImplementationOnce(async () => {
        blocked = true;
        Object.assign(profile, cleared);
        return { ok: false, status: 409, error: 'That time is no longer open.' };
      });
      const token = mintLeadConsultationToken(LEAD_ID);
      const typed = { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Bradenton, FL 34209' };

      const res = await callPost(token, typed);

      expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(422);
      expect(res.body).toEqual({ error: 'address_unresolved' });
      expect(mockBuildAvailability).toHaveBeenCalledTimes(1);

      if (builds > 1) mockBuildAvailability.mockResolvedValueOnce(open);
      const retry = await callPost(token, typed);

      expect(retry.statusCode).toBe(422);
      expect(retry.body).toEqual({ error: 'address_unresolved' });
      expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
      expect(mockBuildAvailability).toHaveBeenCalledTimes(builds);
    });

    // Owner rule B per truck (pre-push P1 on 46fd83d04f): the typed city is in no zone while the matched profile's city
    // on file is (slot-zone.js leadBookingZone). createSelfBooking checks and stamps the profile city's zone, so the
    // re-check (per truck only: a one-day build funnels to itself with one truck) and a 409's fresh times build from
    // the profile's own address: the re-check books the truck that zone allows, and a refreshed time is one the next
    // commit books. The booking's own zone address stays the typed one; it falls back itself, on its own customer row.
    // With the funnel off nothing is looked up and the fresh times keep the typed address with no fallback city, as
    // before (pre-push P1 on 979f0dbec9); a failed lookup keeps it too (logged), and the booking still runs (pre-push P1
    // on 84c9b2d840). A profile city whose zone the
    // funnel does not cover has no truck rule to apply, so there is no re-check either: it would only repeat the first
    // build and its travel lookups (pre-push P1 on 5fc5e4d648). Every build passes the typed address and the trusted
    // customer, and the builder applies the same fallback (pre-push P1 on 4eb9c11d2a): the lead is unlinked before
    // phase 1, so the first build has no customer city, and phase 1's profile brings one.
    const FIRST = ['Laurel', null];
    const LINKED = ['Laurel', 'Nokomis'];
    test.each([
      ['per truck', { perTruck: true, funnel: true }, 'read', [FIRST, LINKED, LINKED], 'tech-2'],
      ['per truck, a zone the funnel does not cover', { perTruck: true, funnel: true }, 'unfunneled', [FIRST, LINKED], 'tech-1'],
      ['one truck', { perTruck: false, funnel: true }, 'read', [FIRST, LINKED], 'tech-1'],
      ['the funnel off: no lookup', { perTruck: true, funnel: false }, 'none', [FIRST, FIRST], 'tech-1'],
      ['a failed lookup', { perTruck: true, funnel: true }, 'fails', [FIRST, LINKED], 'tech-1'],
    ])('the typed city in no zone, the profile\'s city in one (%s): the re-check and the fresh times', async (_label, gates, zoneLookup, builds, bookedTech) => {
      Object.assign(mockFarSouthGates, gates);
      const zoneReads = jest.fn(() => {
        if (zoneLookup === 'fails') throw new Error('zones unreadable');
        return [{ id: 'zone-v', zone_name: zoneLookup === 'unfunneled' ? 'Sarasota / Central' : 'Venice / North Port', cities: ['Nokomis'] }];
      });
      listResults.service_zones = zoneReads;
      // Unlinked until phase 1 links it: the 409's fresh times read the trusted customer again (nextCommitRefresh).
      firstResults.leads = leadLinkedAfterWrite({ ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' });
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      seedPhoneHousehold({
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true,
        address_line1: '123 Palm Ave', city: 'Nokomis', state: 'FL', zip: '34209', phone: '9415550101',
        latitude: 27.4, longitude: -82.5, // the default mockGeocode pin: the location does not move
      });
      listResults.scheduled_services = [];
      const nineAm = (tech) => ({ days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: tech }] }] });
      mockBuildAvailability
        .mockResolvedValueOnce(nineAm('tech-1')) // the anti-forgery build, at the typed address
        .mockResolvedValueOnce(nineAm('tech-2')); // the re-check (per truck), else the 409's fresh times
      mockCreateSelfBooking.mockImplementationOnce(async () => ({ ok: false, status: 409, error: 'That time is no longer open.' }));

      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Laurel, FL 34209' });

      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe('SLOT_TAKEN');
      expect(mockBuildAvailability.mock.calls.map(([args]) => [args.zoneFunnelCity, args.zoneFunnelCustomerCity ?? null])).toEqual(builds);
      expect(mockBuildAvailability.mock.calls.at(-1)[0]).toMatchObject({ zoneFunnelAddress: '123 Palm Ave, Laurel, FL, 34209' });
      expect(zoneReads.mock.calls.length > 0).toBe(zoneLookup !== 'none');
      expect(mockCreateSelfBooking.mock.calls[0][0].technician_id).toBe(bookedTech);
      expect(mockCreateSelfBooking.mock.calls[0][0].callbackVisit.zoneAddress({ city: 'Nokomis' })).toEqual({ address: '123 Palm Ave, Laurel, FL, 34209', city: 'Laurel' });
    });

    // Pre-push P1 on aa30bd86f1: the page's list for a typed address read its zone from that address alone, while
    // the booking falls back to the trusted customer's city on file when the address is in no zone (slot-zone.js
    // leadBookingZone). So the list could offer an hour only another truck had on the zone day, and the commit
    // refused it with nothing changed. The list passes that city now, so an hour it offers books.
    test('a typed address in no zone, the trusted profile\'s city in one: the list offers the zone truck\'s hour, and that hour books', async () => {
      Object.assign(mockFarSouthGates, { perTruck: true, funnel: true });
      listResults.service_zones = [{ id: 'zone-v', zone_name: 'Venice / North Port', cities: ['Nokomis'] }];
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      seedPhoneHousehold({
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true,
        address_line1: '123 Palm Ave', city: 'Nokomis', state: 'FL', zip: '34209', phone: '9415550101',
        latitude: 27.4, longitude: -82.5, // the default mockGeocode pin: the location does not move
      });
      listResults.scheduled_services = [];
      const open = (t, tech) => ({ start_time: t, end_time: `${t.slice(0, 2)}:30`, start_label: t, end_label: t, technician_id: tech });
      // The far-south funnel as the builder runs it per truck: in the Nokomis zone tech-2 drives south that day, so
      // tech-1's 09:00 goes; in no zone both hours stay.
      const southZone = (a) => a.zoneFunnelCity === 'Nokomis' || a.zoneFunnelCustomerCity === 'Nokomis';
      mockBuildAvailability.mockImplementation(async (a) => ({
        days: [{ date: FUTURE_DATE, slots: southZone(a) ? [open('10:00', 'tech-2')] : [open('09:00', 'tech-1'), open('10:00', 'tech-2')] }],
      }));
      const token = mintLeadConsultationToken(LEAD_ID);
      const typed = '123 Palm Ave, Laurel, FL 34209';

      const list = await callAvailability(token, { address: typed });

      expect(list.body.availability.days[0].slots.map((s) => s.start_time)).toEqual(['10:00']);
      expect(mockBuildAvailability.mock.calls[0][0]).toMatchObject({ zoneFunnelCity: 'Laurel', zoneFunnelCustomerCity: 'Nokomis' });

      // A time the list never offered: the refusal's own list passes the same city.
      mockBuildAvailability.mockClear();
      const refused = await callPost(token, { date: FUTURE_DATE, time: '11:00', address: typed });

      expect(refused.statusCode).toBe(409);
      expect(refused.body.availability.days[0].slots.map((s) => s.start_time)).toEqual(['10:00']);
      expect(mockCreateSelfBooking).not.toHaveBeenCalled();

      // The offered hour books, with the zone truck.
      const booked = await callPost(token, { date: FUTURE_DATE, time: '10:00', address: typed });

      expect(booked.statusCode).toBe(200);
      expect(mockCreateSelfBooking.mock.calls[0][0]).toMatchObject({ slot_start: '10:00', technician_id: 'tech-2' });
    });

    // Pre-push P1 on 4eb9c11d2a: the commit's first build read the typed address alone, while the list read the trusted
    // profile's city too. With both trucks open at the hour, that build could give it to the truck the list dropped.
    // Phase 1 then wrote the typed city onto the profile (same street and ZIP), so no later check read the city the list
    // read, and that truck booked. The first build reads the same customer as the list now. In the zone (Nokomis,
    // Venice) tech-2 drives south that day, so tech-1's 09:00 goes and the hour is tech-2's; in no zone the builder gives
    // it to tech-1. The one build read the zone the booking checks, so nothing is re-checked: a second build would only
    // repeat it and its travel lookups. Pre-push P1s on 850a6a79f0 and 7a682696f6: phase 1 wrote the typed city onto the
    // profile (Laurel, in no zone), so the booking, a refusal's fresh times and the retry lost the zone the list read.
    // The typed address matches the profile, so phase 1 writes it with the profile's city on file when that city decides
    // the zone (the typed city is in no zone); a typed city in the zone is written as typed (pre-push P1 on 63e29d5511),
    // and a staff-verified pin keeps the profile as it is. The booking falls back to its own row's city, the one its lock fences, and its
    // slot guard asks about the zone the list offered, for the truck that list gave the hour; createSelfBooking stamps
    // that zone (booking-confirm-signed-offer.test.js).
    // Pre-push P1 on c49372bb7d: with no ZIP typed, only a pin matches the profile, and the list reads the primary
    // property's pin (the trusted view) where the customers row has none. Phase 1 reads that same view, so it keeps the
    // city the list read.
    test.each([
      ['in no zone, phase 1 keeps the profile\'s city', 'Laurel', false, ['Nokomis'], false],
      ['in no zone, a staff-verified pin keeps the profile as it is', 'Laurel', true, [], false],
      ['in the zone, phase 1 writes the typed city', 'Venice', false, ['Venice'], false],
      ['in no zone with no ZIP, at the primary property\'s pin only, phase 1 keeps the profile\'s city', 'Laurel', false, ['Nokomis'], true],
    ])('a typed address %s: one build, and the hour books with the truck its list offered', async (_label, typedCity, reviewed, cityWrites, pinOnProperty) => {
      Object.assign(mockFarSouthGates, { perTruck: true, funnel: true });
      listResults.service_zones = [{ id: 'zone-v', zone_name: 'Venice / North Port', cities: ['Nokomis', 'Venice'] }];
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      const address = { address_line1: '123 Palm Ave', address_line2: null, city: 'Nokomis', state: 'FL', zip: '34209' };
      seedPhoneHousehold({
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, ...address, phone: '9415550101',
        // the default mockGeocode pin: the location does not move (on the primary property only, the row has none)
        latitude: pinOnProperty ? null : 27.4, longitude: pinOnProperty ? null : -82.5,
      });
      if (reviewed || pinOnProperty) {
        gateState.reviewLive = true;
        firstResults.customer_properties = { id: 'property-9', customer_id: 'cust-9', active: true, is_primary: true, ...address, latitude: 27.4, longitude: -82.5 };
      }
      if (reviewed) {
        firstResults.customer_geocode_reviews = {
          customer_id: 'cust-9', status: 'verified', reason: 'staff_verified',
          address_snapshot: ['123 Palm Ave', null, 'Nokomis', 'FL', '34209'], latitude: 27.4, longitude: -82.5,
        };
      }
      listResults.scheduled_services = [];
      const inZone = (city) => ['Nokomis', 'Venice'].includes(city);
      mockBuildAvailability.mockImplementation(async (a) => ({
        days: [{ date: FUTURE_DATE, slots: [{
          start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM',
          technician_id: inZone(a.zoneFunnelCity) || inZone(a.zoneFunnelCustomerCity) ? 'tech-2' : 'tech-1',
        }] }],
      }));

      const typedZip = pinOnProperty ? [] : ['34209'];
      const booked = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: [`123 Palm Ave, ${typedCity}, FL`, ...typedZip].join(' ') });

      expect(booked.statusCode).toBe(200);
      expect(updateCalls.filter((c) => c.table === 'customers' && 'city' in c.payload).map((c) => c.payload.city)).toEqual(cityWrites);
      expect(mockBuildAvailability.mock.calls.map(([a]) => [a.zoneFunnelCity, a.zoneFunnelCustomerCity])).toEqual([[typedCity, 'Nokomis']]);
      const booking = mockCreateSelfBooking.mock.calls[0][0];
      expect(booking).toMatchObject({ slot_start: '09:00', technician_id: 'tech-2', authedCustomer: { id: 'cust-9', city: cityWrites[0] || 'Nokomis' } });
      const zoneAddress = booking.callbackVisit.zoneAddress(booking.authedCustomer);
      expect(zoneAddress).toEqual({ address: ['123 Palm Ave', typedCity, 'FL', ...typedZip].join(', '), city: typedCity });
      const { zone } = await require('../services/slot-zone').leadBookingZone(db, zoneAddress, booking.authedCustomer.city);
      expect(zone).toMatchObject({ id: 'zone-v' });
      const trx = jest.fn();
      await booking.callbackVisit.slotGuard(trx, { zone });
      expect(mockTruckMayTakeDate).toHaveBeenCalledWith(trx, { estimateZone: zone, date: FUTURE_DATE, technicianId: 'tech-2' });
    });

    // A matching profile with no city on file has no name to keep: phase 1 writes the typed city, as main did.
    test('a typed address that matches a profile with no city on file: phase 1 writes the typed city', async () => {
      Object.assign(mockFarSouthGates, { perTruck: true, funnel: true });
      listResults.service_zones = [{ id: 'zone-v', zone_name: 'Venice / North Port', cities: ['Nokomis', 'Venice'] }];
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      seedPhoneHousehold({
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, phone: '9415550101',
        address_line1: '123 Palm Ave', address_line2: null, city: null, state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5,
      });
      listResults.scheduled_services = [];
      mockBuildAvailability.mockResolvedValue({ days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-2' }] }] });

      const booked = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Venice, FL 34209' });

      expect(booked.statusCode).toBe(200);
      expect(updateCalls.filter((c) => c.table === 'customers' && 'city' in c.payload).map((c) => c.payload.city)).toEqual(['Venice']);
      expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer).toMatchObject({ id: 'cust-9', city: 'Venice' });
    });

    // Pre-push P1s on c49372bb7d (its other half) and cebd106404: phase 1 reads the trusted view of the profile, as the
    // list does, but it keeps the whole profile only when the typed address matches the customers row by its own ZIP or
    // pin (retainReviewedLocation), and a list asks that row too (listFallbackCity). The review verified the primary
    // property's pin, and no ZIP is typed. With no pin on the customers row, phase 1 writes the typed address over the
    // profile and keeps no refused place (Punta Gorda), so the list reads no fallback and offers the only free truck,
    // tech-1, which books. With that pin on the row too, phase 1 keeps the whole profile, so the list reads Punta
    // Gorda's zone, where tech-1 is not the truck going south: no time, and the commit refuses the hour before phase 1.
    test.each([
      ['only on the primary property: phase 1 writes over the profile, so the list offers the free truck', null, null, ['09:00'], 200, ['Laurel'], [['tech-1', 'Laurel']]],
      ['on the customers row too: phase 1 keeps the whole profile, so the list reads its zone', 27.4, 'Punta Gorda', [], 409, [], []],
    ])('a staff-verified pin %s', async (_label, rowLat, listCity, slots, status, cityWrites, bookings) => {
      Object.assign(mockFarSouthGates, { perTruck: true, funnel: true });
      listResults.service_zones = [{ id: 'zone-v', zone_name: 'Venice / North Port', cities: ['Nokomis', 'Venice', 'Punta Gorda'] }];
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      const address = { address_line1: '123 Palm Ave', address_line2: null, city: 'Punta Gorda', state: 'FL', zip: '33950' };
      seedPhoneHousehold({
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, ...address, phone: '9415550101',
        latitude: rowLat, longitude: rowLat === null ? null : -82.5,
      });
      gateState.reviewLive = true;
      firstResults.customer_properties = { id: 'property-9', customer_id: 'cust-9', active: true, is_primary: true, ...address, latitude: 27.4, longitude: -82.5 };
      firstResults.customer_geocode_reviews = {
        customer_id: 'cust-9', status: 'verified', reason: 'staff_verified',
        address_snapshot: ['123 Palm Ave', null, 'Punta Gorda', 'FL', '33950'], latitude: 27.4, longitude: -82.5,
      };
      listResults.scheduled_services = [];
      // Only tech-1 is free at 09:00; in the Venice / North Port zone tech-2 drives south that day, so the funnel drops it.
      mockBuildAvailability.mockImplementation(async (a) => ({
        days: [{ date: FUTURE_DATE, slots: a.zoneFunnelCustomerCity === 'Punta Gorda' ? [] : [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      }));
      const token = mintLeadConsultationToken(LEAD_ID);
      const typed = '123 Palm Ave, Laurel, FL';

      const list = await callAvailability(token, { address: typed });
      const booked = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: typed });

      expect(mockBuildAvailability.mock.calls[0][0].zoneFunnelCustomerCity).toBe(listCity);
      expect(list.body.availability.days.flatMap((d) => d.slots).map((sl) => sl.start_time)).toEqual(slots);
      expect(booked.statusCode).toBe(status);
      expect(updateCalls.filter((c) => c.table === 'customers' && 'city' in c.payload).map((c) => c.payload.city)).toEqual(cityWrites);
      expect(mockCreateSelfBooking.mock.calls.map(([b]) => [b.technician_id, b.authedCustomer.city])).toEqual(bookings);
    });

    // Pre-push P1 on 979f0dbec9: a failed read of that customers row is no fallback city, so the list is still
    // offered, unfiltered as the funnel fails open: tech-1's hour. The commit's zone re-check reads the city phase 1
    // keeps, Punta Gorda, where tech-1 is not the truck going south, so the hour does not book.
    test('a failed read of the customers row: the list is still offered, and the commit\'s re-check still applies rule B', async () => {
      Object.assign(mockFarSouthGates, { perTruck: true, funnel: true });
      listResults.service_zones = [{ id: 'zone-v', zone_name: 'Venice / North Port', cities: ['Nokomis', 'Venice', 'Punta Gorda'] }];
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
      const address = { address_line1: '123 Palm Ave', address_line2: null, city: 'Punta Gorda', state: 'FL', zip: '33950' };
      seedPhoneHousehold({
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, ...address, phone: '9415550101', latitude: 27.4, longitude: -82.5,
      });
      const household = firstResults.customers;
      firstResults.customers = (q) => {
        if (q.firstColumns.includes('latitude') && !q.firstColumns.includes('city')) throw new Error('connection reset');
        return household(q);
      };
      gateState.reviewLive = true;
      firstResults.customer_properties = { id: 'property-9', customer_id: 'cust-9', active: true, is_primary: true, ...address, latitude: 27.4, longitude: -82.5 };
      firstResults.customer_geocode_reviews = {
        customer_id: 'cust-9', status: 'verified', reason: 'staff_verified',
        address_snapshot: ['123 Palm Ave', null, 'Punta Gorda', 'FL', '33950'], latitude: 27.4, longitude: -82.5,
      };
      listResults.scheduled_services = [];
      mockBuildAvailability.mockImplementation(async (a) => ({
        days: [{ date: FUTURE_DATE, slots: a.zoneFunnelCustomerCity === 'Punta Gorda' ? [] : [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      }));
      const token = mintLeadConsultationToken(LEAD_ID);
      const typed = '123 Palm Ave, Laurel, FL';

      const list = await callAvailability(token, { address: typed });
      const booked = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: typed });

      expect(list.statusCode).toBe(200);
      expect(mockBuildAvailability.mock.calls[0][0].zoneFunnelCustomerCity).toBeNull();
      expect(list.body.availability.days.flatMap((d) => d.slots).map((sl) => sl.start_time)).toEqual(['09:00']);
      expect(require('../services/logger').warn).toHaveBeenCalledWith(expect.stringContaining('fallback-city read failed for customer cust-9'));
      expect(booked.statusCode).toBe(409);
      expect(mockBuildAvailability.mock.calls.map(([a]) => a.zoneFunnelCustomerCity)).toContain('Punta Gorda');
      expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    });

    // Pre-push P1 on 63e29d5511: phase 1 kept the profile's city for any typed address that matched the profile, with
    // the funnel off too, so it could undo a validated correction. A profile that wrongly says Punta Gorda (a place the
    // area check refuses) kept that city after a served town typed in its shared ZIP passed the check, and the profile
    // failed the check on its next read. The city is kept only when the funnel's zone comes from it, never for a
    // refused place. Pre-push P1 on f344681474: a zone with no truck rule (Sarasota) does not keep it either. With the
    // funnel off, nothing reads a zone, phase 1 included. Pre-push P1 on f6c3fdc9e9: the list read the refused city's
    // zone all the same, and with only the other truck free it showed no time; it reads the city phase 1 may keep now
    // (zoneFallbackCity), so it offers tech-1's hour, and that hour books. Pre-push P1 on c49372bb7d: a typed Wimauma
    // (a South Hillsborough town) passes the Hillsborough area check by its name alone, here with a Venice ZIP; a
    // kept Venice would fail the next check at that pin, so phase 1 writes Wimauma and the list reads no fallback.
    test.each([
      ['with the funnel off', false, 'Nokomis', 'Laurel', '34209', 'Sarasota'],
      ['and a profile city the area check refuses', true, 'Punta Gorda', 'Charlotte Harbor', '33980', 'Charlotte'],
      ['and a profile city in a zone with no truck rule', true, 'Sarasota', 'Bee Ridge', '34233', 'Sarasota'],
    ])('a typed city in no zone at the profile\'s address, %s: phase 1 writes the typed city', async (_label, funnel, storedCity, typedCity, zip, county) => {
      Object.assign(mockFarSouthGates, { perTruck: true, funnel });
      const zoneReads = jest.fn(() => [
        { id: 'zone-v', zone_name: 'Venice / North Port', cities: ['Nokomis', 'Venice', 'Punta Gorda'] },
        { id: 'zone-s', zone_name: 'Sarasota / Lakewood Ranch', cities: ['Sarasota', 'Lakewood Ranch'] },
      ]);
      listResults.service_zones = zoneReads;
      mockCounty.mockImplementation(async () => county);
      mockLocality.mockImplementation(async () => ({ city: typedCity, zip }));
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      seedPhoneHousehold({
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, phone: '9415550101',
        address_line1: '123 Palm Ave', address_line2: null, city: storedCity, state: 'FL', zip, latitude: 27.4, longitude: -82.5,
      });
      listResults.scheduled_services = [];
      // Only tech-1 is free at 09:00. In the Venice / North Port zone tech-2 drives south that day, so the funnel drops
      // tech-1's opening and nothing is left; anywhere else, or with the funnel off, tech-1 keeps it.
      const funneled = (a) => mockFarSouthGates.funnel && ['Nokomis', 'Venice', 'Punta Gorda'].includes(a.zoneFunnelCustomerCity);
      mockBuildAvailability.mockImplementation(async (a) => ({
        days: [{ date: FUTURE_DATE, slots: funneled(a) ? [] : [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      }));
      const token = mintLeadConsultationToken(LEAD_ID);
      const typed = `123 Palm Ave, ${typedCity}, FL ${zip}`;

      const list = await callAvailability(token, { address: typed });
      const booked = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: typed });

      expect(list.body.availability.days[0].slots.map((s) => s.start_time)).toEqual(['09:00']);
      expect(booked.statusCode).toBe(200);
      expect(updateCalls.filter((c) => c.table === 'customers' && 'city' in c.payload).map((c) => c.payload.city)).toEqual([typedCity]);
      expect(mockCreateSelfBooking.mock.calls[0][0]).toMatchObject({ technician_id: 'tech-1', authedCustomer: { id: 'cust-9', city: typedCity } });
      expect(zoneReads.mock.calls.length > 0).toBe(funnel);
    });

    // Pre-push P1 on 7a682696f6: phase 1's write stays when the booking is then refused (owner ruling 2026-09-24), so a
    // typed city in no zone on the profile made the refusal's fresh times and the retry read no zone: they could offer,
    // and book, another truck's hour on the zone day. Phase 1 keeps the profile's city for an address that matches it,
    // so the first attempt's booking, the refusal and the retry read one zone, and the retry books the zone truck.
    test('a typed city in no zone, refused after phase 1, then the retry: both read the profile\'s zone city', async () => {
      Object.assign(mockFarSouthGates, { perTruck: true, funnel: true });
      listResults.service_zones = [{ id: 'zone-v', zone_name: 'Venice / North Port', cities: ['Nokomis', 'Venice'] }];
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      const profile = {
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, phone: '9415550101',
        address_line1: '123 Palm Ave', address_line2: null, city: 'Nokomis', state: 'FL', zip: '34209',
        latitude: 27.4, longitude: -82.5, // the default mockGeocode pin: the location does not move
      };
      seedPhoneHousehold(profile);
      // The profile as the database holds it after phase 1's write (the query mock's update does not change reads).
      const seeded = firstResults.customers;
      firstResults.customers = (q) => {
        const row = seeded(q);
        const written = updateCalls.filter((c) => c.table === 'customers').map((c) => c.payload);
        return row?.id === profile.id ? Object.assign({}, row, ...written) : row;
      };
      listResults.scheduled_services = [];
      const inZone = (a) => [a.zoneFunnelCity, a.zoneFunnelCustomerCity].some((c) => ['Nokomis', 'Venice'].includes(c));
      mockBuildAvailability.mockImplementation(async (a) => ({
        days: [{ date: FUTURE_DATE, slots: [{
          start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: inZone(a) ? 'tech-2' : 'tech-1',
        }] }],
      }));
      // The booking's own check under its date lock refuses the first attempt.
      mockCreateSelfBooking.mockImplementationOnce(async () => ({ ok: false, status: 409, error: 'That time is no longer open.' }));
      const token = mintLeadConsultationToken(LEAD_ID);
      const typed = { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Laurel, FL 34209' };
      const cities = () => mockBuildAvailability.mock.calls.map(([a]) => [a.zoneFunnelCity, a.zoneFunnelCustomerCity]);

      const first = await callPost(token, typed);

      expect(first.statusCode).toBe(409);
      expect(first.body.code).toBe('SLOT_TAKEN');
      expect(updateCalls.filter((c) => c.table === 'customers' && 'city' in c.payload).map((c) => c.payload.city)).toEqual(['Nokomis']);
      expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer).toMatchObject({ id: 'cust-9', city: 'Nokomis' });
      // The first build, then the refusal's fresh times: both read the profile's city.
      expect(cities()).toEqual([['Laurel', 'Nokomis'], ['Laurel', 'Nokomis']]);

      mockBuildAvailability.mockClear();
      const second = await callPost(token, typed);

      expect(second.statusCode).toBe(200);
      expect(cities()).toEqual([['Laurel', 'Nokomis']]);
      const retry = mockCreateSelfBooking.mock.calls[1][0];
      expect(retry).toMatchObject({ technician_id: 'tech-2', authedCustomer: { id: 'cust-9', city: 'Nokomis' } });
      const zoneAddress = retry.callbackVisit.zoneAddress(retry.authedCustomer);
      expect(zoneAddress).toEqual({ address: '123 Palm Ave, Laurel, FL, 34209', city: 'Laurel' });
      const { zone } = await require('../services/slot-zone').leadBookingZone(db, zoneAddress, retry.authedCustomer.city);
      expect(zone).toMatchObject({ id: 'zone-v' });
      const trx = jest.fn();
      await retry.callbackVisit.slotGuard(trx, { zone });
      expect(mockTruckMayTakeDate).toHaveBeenCalledWith(trx, { estimateZone: zone, date: FUTURE_DATE, technicianId: 'tech-2' });
    });

    // Phase 1 corrects the flow's own prospect (no visits yet) in place to a typed address on another street, so it
    // writes the typed city (Laurel, in no zone). The prospect's city on file (Nokomis) named the old street, so the
    // list and the commit's first build read no zone from it (pre-push P1 on 1ef6ba1b16: they read Nokomis, whose zone
    // dropped tech-1's opening, the only one free, though the booking reads no zone there). The booking reads its own
    // row's city, the one its lock fences (pre-push P1 on af15b468fd), as a refusal's fresh times and the retry do:
    // the new street is in no zone, so nothing is re-checked. A staff-verified pin for the old street is not kept: the
    // typed address is another street.
    test.each([
      ['', false],
      [', past a staff-verified pin for its old street', true],
    ])('phase 1 corrects its own prospect in place to a typed city in no zone%s: the booking reads the corrected city', async (_label, reviewed) => {
      Object.assign(mockFarSouthGates, { perTruck: true, funnel: true });
      listResults.service_zones = [{ id: 'zone-v', zone_name: 'Venice / North Port', cities: ['Nokomis', 'Venice'] }];
      firstResults.leads = { ...LEAD_ROW, customer_id: null };
      firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-prospect' }) };
      listResults.lead_activities = [{ metadata: JSON.stringify({ customer_id: 'cust-prospect' }) }];
      const old = { address_line1: '1 Typo St', address_line2: null, city: 'Nokomis', state: 'FL', zip: '34275', latitude: 27.4, longitude: -82.5 };
      firstResults.customers = { id: 'cust-prospect', account_id: 'acct-p', phone: '9415550101', ...old };
      listResults.customers = [firstResults.customers];
      if (reviewed) {
        gateState.reviewLive = true;
        firstResults.customer_properties = { id: 'property-p', customer_id: 'cust-prospect', active: true, is_primary: true, ...old };
        firstResults.customer_geocode_reviews = {
          customer_id: 'cust-prospect', status: 'verified', reason: 'staff_verified',
          address_snapshot: ['1 Typo St', null, 'Nokomis', 'FL', '34275'], latitude: 27.4, longitude: -82.5,
        };
      }
      firstResults.call_log = null;
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      listResults.scheduled_services = [];
      // Only tech-1 is free at 09:00. In the Nokomis zone tech-2 drives south that day, so the funnel drops tech-1's
      // opening and nothing is left; in no zone tech-1 keeps it.
      mockBuildAvailability.mockImplementation(async (a) => ({
        days: [{ date: FUTURE_DATE, slots: a.zoneFunnelCustomerCity === 'Nokomis' ? [] : [{
          start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1',
        }] }],
      }));
      const token = mintLeadConsultationToken(LEAD_ID);
      const typed = '45 Gulf Dr, Laurel, FL 34272';

      const list = await callAvailability(token, { address: typed });

      expect(list.body.availability.days[0].slots.map((s) => s.start_time)).toEqual(['09:00']);

      mockBuildAvailability.mockClear();
      const booked = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: typed });

      expect(booked.statusCode).toBe(200);
      expect(updateCalls.filter((c) => c.table === 'customers' && 'city' in c.payload).map((c) => c.payload))
        .toEqual([expect.objectContaining({ address_line1: '45 Gulf Dr', city: 'Laurel' })]);
      expect(mockBuildAvailability.mock.calls.map(([a]) => a.zoneFunnelCustomerCity)).toEqual([null]);
      const booking = mockCreateSelfBooking.mock.calls[0][0];
      expect(booking).toMatchObject({ technician_id: 'tech-1', authedCustomer: { id: 'cust-prospect', city: 'Laurel' } });
      const zoneAddress = booking.callbackVisit.zoneAddress(booking.authedCustomer);
      expect(zoneAddress).toEqual({ address: '45 Gulf Dr, Laurel, FL, 34272', city: 'Laurel' });
      expect((await require('../services/slot-zone').leadBookingZone(db, zoneAddress, booking.authedCustomer.city)).zone).toBeNull();
    });

    // Pre-push P1 on 1ef6ba1b16, its other half: the trusted prospect (with visits, so never corrected in place) is on
    // another street, so the list and the commit's first build read no city fallback, and the first build gives the hour
    // to tech-1. Phase 1 books the account's sibling at the typed street, at its own pin, whose city on file (Nokomis,
    // the prospect's too) decides the far-south zone. The commit compares that city with the one its first build read
    // (none), so it re-checks per truck and books the zone truck, tech-2. A sibling phase 1 reuses keeps its city on
    // file, even a place the area check refuses (Punta Gorda, no staff-verified pin): the booking falls back to it, so
    // the re-check reads it as phase 1 left it, not the city a list predicts phase 1 keeps.
    test.each([
      ['its city on file', 'Nokomis'],
      ['a refused place on file, as phase 1 left it', 'Punta Gorda'],
    ])('a typed address in no zone on a sibling\'s street, %s: the first build reads no city, the re-check books the zone truck', async (_label, siblingCity) => {
      Object.assign(mockFarSouthGates, { perTruck: true, funnel: true });
      listResults.service_zones = [{ id: 'zone-v', zone_name: 'Venice / North Port', cities: ['Nokomis', 'Venice', 'Punta Gorda'] }];
      firstResults.leads = { ...LEAD_ROW, customer_id: null };
      firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-prospect' }) };
      listResults.lead_activities = [{ metadata: JSON.stringify({ customer_id: 'cust-prospect' }) }];
      const prospect = { id: 'cust-prospect', account_id: 'acct-p', phone: '9415550101', address_line1: '1 Typo St', address_line2: null, city: 'Nokomis', state: 'FL', zip: '34275', latitude: 27.4, longitude: -82.5 };
      const sibling = { id: 'cust-sibling', account_id: 'acct-p', phone: '9415550101', address_line1: '5 Sibling St', address_line2: null, city: siblingCity, state: 'FL', zip: '34275', latitude: 27.45, longitude: -82.55 };
      firstResults.customers = (q) => (q.conds.id === 'cust-sibling' ? sibling : prospect);
      listResults.customers = [prospect, sibling];
      listResults.scheduled_services = (q) => (q.selectedColumns?.length === 1 ? [{ id: 'ss-old' }] : []);
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      mockGeocode.mockImplementation(async () => ({ location: { lat: 27.45, lng: -82.55 } })); // the sibling's own pin
      mockBuildAvailability.mockImplementation(async (a) => ({
        days: [{ date: FUTURE_DATE, slots: [{
          start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM',
          technician_id: a.zoneFunnelCustomerCity === siblingCity ? 'tech-2' : 'tech-1',
        }] }],
      }));
      const smsToken = mintLeadConsultationToken(LEAD_ID, undefined, require('../utils/lead-consultation-token').smsChannelFor(LEAD_ROW.phone));

      const booked = await callPost(smsToken, { date: FUTURE_DATE, time: '09:00', address: '5 Sibling St, Laurel, FL 34275' });

      expect(booked.statusCode).toBe(200);
      expect(mockBuildAvailability.mock.calls.map(([a]) => a.zoneFunnelCustomerCity)).toEqual([null, siblingCity]);
      expect(mockCreateSelfBooking.mock.calls[0][0]).toMatchObject({ technician_id: 'tech-2', authedCustomer: { id: 'cust-sibling' } });
    });

    // Pre-push P1 on e88162fc27: with no address typed, the page's retry sends none again, and the next commit's
    // resolver (resolveServiceAddress) reads the trusted profile phase 1 linked. The refusal builds no times of its
    // own: the page reloads its list (GET), which reads that profile and its address, so the times it offers are built
    // from the zone the retry's own build reads (nextCommitRefresh).
    test('no typed address: a 409 carries no times, and the page\'s reload builds from the linked profile\'s address, as the retry does', async () => {
      Object.assign(mockFarSouthGates, { perTruck: true, funnel: true });
      listResults.service_zones = [
        { id: 'zone-s', zone_name: 'Sarasota', cities: ['Sarasota'] },
        { id: 'zone-v', zone_name: 'Venice / North Port', cities: ['Nokomis'] },
      ];
      firstResults.leads = leadLinkedAfterWrite({
        ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test',
        address: '123 Palm Ave, Sarasota, FL 34209', city: 'Sarasota', zip: '34209',
      });
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      seedPhoneHousehold({
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true,
        address_line1: '123 Palm Ave', city: 'Nokomis', state: 'FL', zip: '34209', phone: '9415550101',
        latitude: 27.4, longitude: -82.5, // the default mockGeocode pin: the location does not move
      });
      listResults.scheduled_services = [];
      mockBuildAvailability.mockResolvedValue({ days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }] });
      mockCreateSelfBooking.mockImplementationOnce(async () => ({ ok: false, status: 409, error: 'That time is no longer open.' }));
      const token = mintLeadConsultationToken(LEAD_ID);
      const builds = () => mockBuildAvailability.mock.calls.map(([a]) => [a.lat, a.zoneFunnelCity]);

      const first = await callPost(token, { date: FUTURE_DATE, time: '09:00' });

      expect(first.statusCode).toBe(409);
      expect(first.body).toMatchObject({ code: 'SLOT_TAKEN', availability: null });
      expect(first.body).not.toHaveProperty('address_changed'); // the page holds no typed address to drop
      // The commit's own build reads the lead's address, as its list did; no fresh times are built.
      expect(builds()).toEqual([[27.4, 'Sarasota']]);
      expect(mockCreateSelfBooking.mock.calls[0][0].callbackVisit.zoneAddress({ city: 'Nokomis' })).toEqual({ address: '123 Palm Ave, Sarasota, FL, 34209', city: 'Sarasota' });

      // The page's reload: phase 1 linked the lead to that profile, whose city on file it passes too.
      mockBuildAvailability.mockClear();
      expect((await callGet(token)).statusCode).toBe(200);
      expect(builds()).toEqual([[27.4, 'Nokomis']]);
      expect(mockBuildAvailability.mock.calls[0][0].zoneFunnelCustomerCity).toBe('Nokomis');

      // The retry types nothing again, and its own build reads what the reload read.
      mockBuildAvailability.mockClear();
      const second = await callPost(token, { date: FUTURE_DATE, time: '09:00' });

      expect(second.statusCode).toBe(200);
      expect(builds()).toEqual([[27.4, 'Nokomis']]);
      const retry = mockCreateSelfBooking.mock.calls[1][0];
      expect(retry.callbackVisit.zoneAddress(retry.authedCustomer)).toEqual({ address: '123 Palm Ave, Nokomis, FL, 34209', city: 'Nokomis' });
    });

    // Pre-push P1s on 903ecc5ff0, 910b741125 and 0cdae8374e: with an address typed, a booking that moved to a matched
    // profile's other stored location goes there. That profile is the trusted customer the next commit loads, so with
    // the funnel on the refusal says the address changed and builds no times: the page drops the typed address and
    // reloads its list (GET) from that profile's stored location and address, where the retry's own checks run. A time
    // open there but not at the typed pin is offered and books (nextCommitRefresh). With the funnel off the refusal
    // answers fresh times at that location, as before (the coords-mismatch test below).
    test('a typed address and a profile at another stored location: the 409 drops the typed address, the reload offers the profile\'s times, and the retry books there', async () => {
      mockFarSouthGates.funnel = true;
      firstResults.leads = leadLinkedAfterWrite({ ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' });
      firstResults.call_log = { from_phone: '+19415550101' };
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      seedPhoneHousehold({
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true,
        address_line1: '123 Palm Ave', city: 'West Bradenton', state: 'FL', zip: '34209', phone: '9415550101',
        latitude: 27.1, longitude: -82.2, // another stored location: the booking moves there
      });
      listResults.scheduled_services = [];
      firstResults.scheduled_services = { id: 'ss-refresh', reschedule_token: 'tok-refresh' };
      const open = (t) => ({ start_time: t, end_time: `${t.slice(0, 2)}:30`, start_label: t, end_label: t, technician_id: 'tech-1' });
      // The typed location (the default mockGeocode pin) has 09:00 open; the profile's has 09:00 and 10:00.
      mockBuildAvailability.mockImplementation(async (args) => ({
        days: [{ date: FUTURE_DATE, slots: (args.lat === 27.1 ? ['09:00', '10:00'] : ['09:00']).map(open) }],
      }));
      mockCreateSelfBooking.mockImplementationOnce(async () => ({ ok: false, status: 409, error: 'That time is no longer open.' }));
      const token = mintLeadConsultationToken(LEAD_ID);
      const builds = () => mockBuildAvailability.mock.calls.map(([a]) => [a.lat, a.zoneFunnelCity]);

      const first = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Bradenton, FL 34209' });

      expect(first.statusCode).toBe(409);
      expect(first.body).toMatchObject({ code: 'SLOT_TAKEN', address_changed: true, availability: null });
      // The anti-forgery build at the typed pin and the re-check at the profile's; no fresh times are built.
      expect(builds()).toEqual([[27.4, 'Bradenton'], [27.1, 'West Bradenton']]);

      // The page's reload: no typed address now, so the profile phase 1 linked, at its stored location and address.
      mockBuildAvailability.mockClear();
      const reload = await callGet(token);

      expect(reload.body.availability.days[0].slots.map((s) => s.start_time)).toEqual(['09:00', '10:00']);
      expect(builds()).toEqual([[27.1, 'West Bradenton']]);

      // The retry books a time open there but not at the typed pin, with the same build the reload made.
      mockBuildAvailability.mockClear();
      const second = await callPost(token, { date: FUTURE_DATE, time: '10:00' });

      expect(second.statusCode).toBe(200);
      expect(builds()).toEqual([[27.1, 'West Bradenton']]);
      const retry = mockCreateSelfBooking.mock.calls[1][0];
      expect(retry.slot_start).toBe('10:00');
      expect(retry.callbackVisit.zoneAddress(retry.authedCustomer)).toEqual({ address: '123 Palm Ave, West Bradenton, FL, 34209', city: 'West Bradenton' });
    });

    // A moved booking keeps the typed address when the next commit's trusted customer is another profile: without
    // it, that commit would book that profile's own property. A failed read keeps it too (logged), and the refusal
    // still answers. Either way no times are built: the page reloads its list for the address it holds.
    test.each([
      ['another trusted profile', () => {
        firstResults.leads = { ...LEAD_ROW, customer_id: 'cust-0', first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
        seedPhoneHousehold({ id: 'cust-0', account_id: 'acct-9', is_primary_profile: true, address_line1: '9 Home St', city: 'Bradenton', state: 'FL', zip: '34209', phone: '9415550101' });
      }],
      ['a failed read', () => {
        firstResults.leads = () => { throw new Error('leads unreadable'); };
      }],
    ])('a typed address whose booking moved, with %s: the refusal keeps the typed address', async (_label, seed) => {
      mockFarSouthGates.funnel = true;
      seed();
      const { nextCommitRefresh } = inspectionPublicRouter._test;
      const verified = require('../utils/lead-consultation-token').verifyLeadConsultationToken(mintLeadConsultationToken(LEAD_ID));

      const refresh = await nextCommitRefresh({
        lead: { id: LEAD_ID }, verified, resolved: { source: 'supplied' }, custRow: { id: 'cust-9' },
        bookingAddress: { line1: '123 Palm Ave', city: 'Bradenton' }, bookingLocation: { lat: 27.1, lng: -82.2 }, locationMoved: true,
      });

      expect(refresh).toEqual({ location: null, addressChanged: false });
    });

    // Pre-push P1 on 756cfc2628: a moved booking drops the typed address only when the next commit, with none typed,
    // resolves to the property this booking moved to: the same profile, with the stored pin and address phase 1 adopted.
    // Staff may have moved that profile since; the next commit would then book the new property, so the typed address
    // stays. Pre-push P1 on 1ef6ba1b16: staff may also have sent that address to review since phase 1. The quarantined
    // row has no pin to compare, so the refusal answered no change, and the page kept the typed address, which its own
    // list then refused with a 422 it does not show. The refusal answers the next commit's address refusal there too.
    test.each([
      ['its stored pin and address unchanged', { addressChanged: true }, {}, null],
      ['a new pin since phase 1', { addressChanged: false }, { latitude: 27.5, longitude: -82.6 }, null],
      ['a new address since phase 1', { addressChanged: false }, { address_line1: '9 Home St' }, null],
      ['another profile at that pin and address', { addressChanged: false }, { id: 'cust-0', account_id: 'acct-0' }, null],
      ['that address sent to review since phase 1', { failure: 'address_unresolved' }, {}, 'needs_pin'],
    ])('a typed address whose booking moved to the trusted profile, %s: %j', async (_label, expected, edit, review) => {
      mockFarSouthGates.funnel = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: edit.id || 'cust-9' };
      firstResults.call_log = { from_phone: '+19415550101' };
      const adopted = {
        address_line1: '123 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.1, longitude: -82.2,
      };
      seedPhoneHousehold({ id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, phone: '9415550101', ...adopted, ...edit });
      if (review) {
        gateState.reviewLive = true;
        firstResults.customer_geocode_reviews = {
          customer_id: 'cust-9', status: review, address_snapshot: ['123 Palm Ave', null, 'Bradenton', 'FL', '34209'],
          latitude: null, longitude: null, updated_at: new Date(),
        };
      }
      const { nextCommitRefresh } = inspectionPublicRouter._test;
      const verified = require('../utils/lead-consultation-token').verifyLeadConsultationToken(mintLeadConsultationToken(LEAD_ID));
      const typed = { line1: '123 Palm Ave', line2: null, city: 'Bradenton', state: 'FL', zip: '34209' };

      const refresh = await nextCommitRefresh({
        lead: { id: LEAD_ID }, verified, resolved: { source: 'supplied', address: typed }, custRow: { id: 'cust-9', ...adopted },
        bookingAddress: typed, bookingLocation: { lat: 27.1, lng: -82.2 }, locationMoved: true,
      });

      expect(refresh).toEqual({ location: null, ...expected });
    });

    // Pre-push P1 on c08db66cc0: at the same pin, the fresh times are built with the trusted customer the next commit
    // loads, read again, not phase 1's copy: staff may have changed the profile's city since (Nokomis to Venice here),
    // and times built from the old city would offer an hour the next commit refuses. A failed read builds none: the page
    // reloads its list for the address it holds.
    test.each([
      ['builds with the trusted customer read again', () => {
        firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
        firstResults.call_log = { from_phone: '+19415550101' };
        seedPhoneHousehold({ id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, address_line1: '123 Palm Ave', city: 'Venice', state: 'FL', zip: '34209', phone: '9415550101' });
      }, { location: { lat: 27.4, lng: -82.5 }, customer: { id: 'cust-9', city: 'Venice' } }],
      ['carries no times when that read fails', () => {
        firstResults.leads = () => { throw new Error('leads unreadable'); };
      }, { location: null }],
      // Pre-push P1 on 419b536e4b: the next commit's phase 1 decides on the profile it loads. Times are built only on the
      // profile this booking used; another one carries none, and the page reloads its list.
      ['carries no times when the next commit loads another profile', () => {
        firstResults.leads = { ...LEAD_ROW, customer_id: 'cust-0', first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
        seedPhoneHousehold({ id: 'cust-0', account_id: 'acct-9', is_primary_profile: true, address_line1: '9 Home St', city: 'Bradenton', state: 'FL', zip: '34209', phone: '9415550101' });
      }, { location: null }],
      // Pre-push P1s on 23dfae53de and 172712852a: staff sent the profile's pin to review since phase one. The next
      // commit's resolver answers `address_unresolved` for a typed copy of that address, so the refusal answers that.
      ['answers the next commit\'s address refusal when a geocode review now quarantines that address', () => {
        gateState.reviewLive = true;
        firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
        firstResults.call_log = { from_phone: '+19415550101' };
        seedPhoneHousehold({
          id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, address_line1: '123 Palm Ave', address_line2: null,
          city: 'Venice', state: 'FL', zip: '34209', phone: '9415550101',
        });
        firstResults.customer_geocode_reviews = {
          customer_id: 'cust-9', status: 'needs_pin', address_snapshot: ['123 Palm Ave', null, 'Venice', 'FL', '34209'],
          latitude: null, longitude: null, updated_at: new Date(),
        };
      }, { location: null, failure: 'address_unresolved' }],
      // Pre-push P1 on 756cfc2628: the next commit's phase 1 refuses a typed address for a blocked profile with no
      // address on file (reviewRefusesBooking), though the list's own rule lets it through, so the refusal answers that.
      ['answers the next commit\'s phase 1 refusal for a blocked profile with no address on file', () => {
        gateState.reviewLive = true;
        firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
        firstResults.call_log = { from_phone: '+19415550101' };
        seedPhoneHousehold({
          id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, address_line1: null, address_line2: null,
          city: null, state: null, zip: null, phone: '9415550101',
        });
        firstResults.customer_geocode_reviews = {
          customer_id: 'cust-9', status: 'verified', address_snapshot: ['123 Palm Ave', null, 'Venice', 'FL', '34209'],
          latitude: 27.4, longitude: -82.5, updated_at: new Date(),
        };
      }, { location: null, failure: 'address_unresolved' }],
    ])('a typed address refused at the same pin %s', async (_label, seed, expected) => {
      mockFarSouthGates.funnel = true;
      seed();
      const { nextCommitRefresh } = inspectionPublicRouter._test;
      const verified = require('../utils/lead-consultation-token').verifyLeadConsultationToken(mintLeadConsultationToken(LEAD_ID));
      const typed = { line1: '123 Palm Ave', line2: null, city: 'Laurel', state: 'FL', zip: '34209' };

      const refresh = await nextCommitRefresh({
        lead: { id: LEAD_ID }, verified, resolved: { source: 'supplied', address: typed }, custRow: { id: 'cust-9', city: 'Nokomis' },
        bookingAddress: typed, bookingLocation: { lat: 27.4, lng: -82.5 }, locationMoved: false,
      });

      expect(refresh).toMatchObject(expected);
      if (!expected.customer) expect(refresh).toEqual(expected);
    });

    // Pre-push P1 on 419b536e4b: a booking from the stored address (none typed) reuses its validated pin when the
    // profile read again still has that stored pin and address, as the next commit, with none typed, resolves them.
    // The page then makes no new lookup (its reload's GET paid for a county lookup). A changed pin or address, or a
    // failed read, carries no times: the page reloads its list.
    test.each([
      ['its stored pin and address unchanged: fresh times there, with the profile read again', {}, null, true],
      ['a new pin since phase 1: no times', { latitude: 27.5, longitude: -82.6 }, null, false],
      ['a new address since phase 1: no times', { address_line1: '9 Home St' }, null, false],
      ['a failed read: no times', {}, () => { firstResults.leads = () => { throw new Error('leads unreadable'); }; }, false],
      // A blocked profile has no stored pin: the next commit answers the address form, which the page's reload shows.
      ['that address sent to review since phase 1: no times, no address refusal', {}, () => {
        gateState.reviewLive = true;
        firstResults.customer_geocode_reviews = {
          customer_id: 'cust-9', status: 'needs_pin', address_snapshot: ['123 Palm Ave', null, 'Bradenton', 'FL', '34209'],
          latitude: null, longitude: null, updated_at: new Date(),
        };
      }, false],
    ])('a stored-address booking refused after phase 1, %s', async (_label, edit, seedMore, reused) => {
      mockFarSouthGates.funnel = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
      firstResults.call_log = { from_phone: '+19415550101' };
      const stored = { address_line1: '123 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.1, longitude: -82.2 };
      seedPhoneHousehold({ id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, phone: '9415550101', ...stored, ...edit });
      if (seedMore) seedMore();
      const { nextCommitRefresh } = inspectionPublicRouter._test;
      const verified = require('../utils/lead-consultation-token').verifyLeadConsultationToken(mintLeadConsultationToken(LEAD_ID));
      const bookingAddress = { line1: '123 Palm Ave', line2: null, city: 'Bradenton', state: 'FL', zip: '34209' };

      const refresh = await nextCommitRefresh({
        lead: { id: LEAD_ID }, verified, resolved: { source: 'customer', address: bookingAddress }, custRow: { id: 'cust-9', ...stored },
        bookingAddress, bookingLocation: { lat: 27.1, lng: -82.2 }, locationMoved: false,
      });

      if (reused) {
        expect(refresh).toMatchObject({ location: { lat: 27.1, lng: -82.2 }, address: bookingAddress, customer: { id: 'cust-9' } });
      } else {
        expect(refresh).toEqual({ location: null });
      }
    });

    // Pre-push P1 on 8fa8005c52: with no address typed, the page shows the address it resolved (the profile's on file,
    // else the lead's). When phase 1 moves the booking to a matched profile's other stored location, times there would
    // sit under that old address, and a retry would book the profile's location under it. The refusal answers
    // `address_changed` with no times, so the page reloads the address and the times together.
    test('a stored-address booking that phase 1 moved to a matched profile answers address_changed with no times', async () => {
      mockFarSouthGates.funnel = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
      firstResults.call_log = { from_phone: '+19415550101' };
      const adopted = { address_line1: '9 Home St', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.3, longitude: -82.4 };
      seedPhoneHousehold({ id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, phone: '9415550101', ...adopted });
      const { nextCommitRefresh } = inspectionPublicRouter._test;
      const verified = require('../utils/lead-consultation-token').verifyLeadConsultationToken(mintLeadConsultationToken(LEAD_ID));
      const leadAddress = { line1: '123 Palm Ave', line2: null, city: 'Bradenton', state: 'FL', zip: '34209' };

      const refresh = await nextCommitRefresh({
        lead: { id: LEAD_ID }, verified, resolved: { source: 'lead', address: leadAddress, location: { lat: 27.1, lng: -82.2 } },
        custRow: { id: 'cust-9', ...adopted }, bookingAddress: { line1: '9 Home St', line2: null, city: 'Bradenton', state: 'FL', zip: '34209' },
        bookingLocation: { lat: 27.3, lng: -82.4 }, locationMoved: true,
      });

      expect(refresh).toEqual({ location: null, addressChanged: true });
    });

    // Pre-push P1 on 419b536e4b: at the same pin, the next commit's phase 1 keeps the profile's staff-verified pin for a
    // typed address the customers row matches (retainReviewedLocation). Staff may verify a pin for that address after
    // this commit: the next commit then books that pin, so the refusal answers as a moved booking does (the page drops
    // the typed address, and its reload and retry read that pin). The booking's own pin builds fresh times as before;
    // a failed read of the row carries none.
    test.each([
      ['another pin', { latitude: 27.5, longitude: -82.6 }, null, '34209', { location: null, addressChanged: true }],
      ['this booking\'s own pin', { latitude: 27.4, longitude: -82.5 }, null, '34209', 'fresh'],
      ['another pin, and the customers row read fails', { latitude: 27.5, longitude: -82.6 }, 'fails', '34209', { location: null }],
      // The trusted view can carry the primary property's pin. Phase 1 matches the customers row itself, which has no
      // pin here, so a typed address with no ZIP does not match it, and phase 1 writes over the profile at the typed pin.
      ['another pin on the primary property only, for a typed address with no ZIP', { latitude: 27.5, longitude: -82.6 },
        { latitude: null, longitude: null }, null, 'fresh'],
    ])('a typed address refused at the same pin, after staff verified %s for that address', async (_label, pin, rawRow, typedZip, expected) => {
      mockFarSouthGates.funnel = true;
      gateState.reviewLive = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-9' };
      firstResults.call_log = { from_phone: '+19415550101' };
      seedPhoneHousehold({
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true, address_line1: '123 Palm Ave', address_line2: null,
        city: 'Venice', state: 'FL', zip: '34209', phone: '9415550101', latitude: pin.latitude, longitude: pin.longitude,
      });
      firstResults.customer_geocode_reviews = {
        customer_id: 'cust-9', status: 'verified', address_snapshot: ['123 Palm Ave', null, 'Venice', 'FL', '34209'],
        latitude: pin.latitude, longitude: pin.longitude, updated_at: new Date(),
      };
      if (rawRow) {
        const trustedRead = firstResults.customers;
        firstResults.customers = (q) => {
          if (q.firstColumns[0] !== 'address_line1') return trustedRead(q);
          if (rawRow === 'fails') throw new Error('customers row unreadable');
          return { ...trustedRead(q), ...rawRow };
        };
      }
      const { nextCommitRefresh } = inspectionPublicRouter._test;
      const verified = require('../utils/lead-consultation-token').verifyLeadConsultationToken(mintLeadConsultationToken(LEAD_ID));
      const typed = { line1: '123 Palm Ave', line2: null, city: 'Venice', state: 'FL', zip: typedZip };

      const refresh = await nextCommitRefresh({
        lead: { id: LEAD_ID }, verified, resolved: { source: 'supplied', address: typed, location: { lat: 27.4, lng: -82.5 } },
        custRow: { id: 'cust-9' }, bookingAddress: typed, bookingLocation: { lat: 27.4, lng: -82.5 }, locationMoved: false,
      });

      if (expected === 'fresh') {
        expect(refresh).toMatchObject({ location: { lat: 27.4, lng: -82.5 }, address: typed, customer: { id: 'cust-9', verified_by_review: true } });
      } else {
        expect(refresh).toEqual(expected);
      }
    });

    // Codex #4737 r9 pre-push P1: the matched profile is re-read under its
    // comms fence; an address edited in between is a retry, never given the
    // old address's coordinates.
    test('a matched profile whose address changed before the fence is a retry — no coordinates written, nothing booked', async () => {
      firstResults.leads = { ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
      firstResults.call_log = { from_phone: '+19415550101' };
      const existingCustomer = {
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true,
        address_line1: '123 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209', phone: '9415550101',
        latitude: null, longitude: null,
      };
      seedPhoneHousehold(existingCustomer);
      listResults.customers = [existingCustomer];
      listResults.scheduled_services = [];
      // The fenced re-read sees the edit.
      firstResults.customers = { ...existingCustomer, address_line1: '9 Moved Rd' };
      mockBuildAvailability.mockResolvedValueOnce({ days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }] });
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Bradenton, FL 34209' });
      expect(res.statusCode).toBe(422);
      expect(res.body.error).toBe('address_unresolved');
      expect(updateCalls.some((c) => c.table === 'customers' && c.payload.latitude != null)).toBe(false);
      expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    });

    test('a matched profile deleted before the review fence is a retry, not a server error', async () => {
      gateState.reviewLive = true;
      firstResults.leads = { ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
      firstResults.call_log = { from_phone: '+19415550101' };
      const existingCustomer = {
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true,
        address_line1: '123 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209', phone: '9415550101',
        latitude: null, longitude: null,
      };
      seedPhoneHousehold(existingCustomer);
      listResults.customers = [existingCustomer];
      listResults.scheduled_services = [];
      firstResults.customers = query => (query.conds.account_id ? existingCustomer : null);
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });

      const res = await callPost(mintLeadConsultationToken(LEAD_ID), {
        date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Bradenton, FL 34209',
      });

      expect(res.statusCode).toBe(422);
      expect(res.body).toEqual({ error: 'address_unresolved' });
      expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    });

    // Codex #4737 r9 pre-push P1: a verified lead whose own customer_id is
    // UNTRUSTED reuses a matched profile — that profile is recorded as its
    // provenance (verification-required), so a reopened link finds it.
    test('an untrusted existing link + a reused matched profile records verification-required provenance, and reopening finds the booking', async () => {
      firstResults.leads = { ...LEAD_ROW, customer_id: 'cust-stranger', first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
      firstResults.call_log = { from_phone: '+19415550101' };
      // The linked customer is on another phone: not trusted.
      firstResults.customers = { id: 'cust-stranger', phone: '9415550199', address_line1: '1 Elsewhere', city: 'Sarasota', state: 'FL', zip: '34236', latitude: 27.3, longitude: -82.5 };
      const existingCustomer = {
        id: 'cust-9', account_id: 'acct-9', is_primary_profile: true,
        address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', phone: '9415550101',
        latitude: 27.52, longitude: -82.57,
      };
      seedPhoneHousehold(existingCustomer, [firstResults.customers]);
      listResults.scheduled_services = [];
      mockBuildAvailability.mockResolvedValue({ days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }] });

      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Bradenton, FL 34209' });
      expect(res.statusCode).toBe(200);
      expect(updateCalls.some((c) => c.table === 'leads' && c.payload.customer_id)).toBe(false); // the link is left alone
      const provenance = insertCalls.find((c) => c.table === 'lead_activities' && c.payload.activity_type === 'consultation_prospect');
      expect(JSON.parse(provenance.payload.metadata)).toEqual({ customer_id: 'cust-9', requires_verification: true });

      // Reopening: loadTrustedCustomer finds cust-9 through that provenance.
      const { loadTrustedCustomer } = inspectionPublicRouter._test;
      const rows = { 'cust-9': existingCustomer, 'cust-stranger': firstResults.customers };
      const conn = (table) => {
        let id = null;
        return {
          where(cond) { if (cond?.id) id = cond.id; return this; },
          whereNull() { return this; }, orderBy() { return this; },
          select: async () => [],
          first: async () => {
            if (table === 'lead_activities') return { metadata: provenance.payload.metadata };
            if (table === 'call_log') return { from_phone: '+19415550101' };
            return rows[id] || null;
          },
        };
      };
      const found = await loadTrustedCustomer(conn, firstResults.leads, null);
      expect(found.id).toBe('cust-9');
    });
  });

  // Round 13 (Codex pre-push P1 :845, 2026-09-24) — phase 1 no longer
  // re-resolves a customer's address under the lock at all (that would be
  // a geocode network call while the lock + a pooled connection are held).
  // When the fresh row's stored-address fields are UNCHANGED from the
  // pre-lock snapshot, the pre-lock resolution (`resolved` — already
  // geocoded + area-checked) is reused outright, regardless of whether it
  // came from an empty stored address or one that simply failed to
  // geocode: either way `resolved.source !== 'customer'` and the validated
  // resolution is written back, fixing up the missing/bad address so it
  // isn't asked for again (this file's own header contract).
  describe('address write-back when the stored row is unchanged under the lock (P1 :845, round 13)', () => {
    test('stored address absent: the pre-lock validated supplied address is persisted, booking proceeds at that location', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: null, address_line2: null, city: null, state: 'FL', zip: null, latitude: null, longitude: null };
      listResults.scheduled_services = [];
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      const LOC = { lat: 27.55, lng: -82.55 };
      mockGeocode.mockResolvedValueOnce({ location: LOC }); // pre-lock: supplied address resolves
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      firstResults.scheduled_services = { id: 'ss-858a', reschedule_token: 'tok-858a' };

      const token = mintLeadConsultationToken(LEAD_ID);
      const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: '123 Any St, Bradenton, FL 34209' });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
      // The customer row passed to createSelfBooking carries the SAME
      // location the slot was validated against.
      expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.latitude).toBe(LOC.lat);
      expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.longitude).toBe(LOC.lng);
      // Exactly ONE geocode call — nothing under the lock re-resolves.
      expect(mockGeocode).toHaveBeenCalledTimes(1);

      const customerUpdate = updateCalls.find((c) => c.table === 'customers');
      expect(customerUpdate).toBeTruthy();
      expect(customerUpdate.payload.latitude).toBe(LOC.lat);
      expect(customerUpdate.payload.longitude).toBe(LOC.lng);
    });

    test('a profile with coordinates but no street persists and books at the supplied address', async () => {
      gateState.reviewLive = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = {
        id: 'cust-1', phone: '9415550101', address_line1: null, address_line2: null,
        city: null, state: 'FL', zip: null, latitude: 27.1, longitude: -82.2,
      };
      listResults.scheduled_services = [];
      const suppliedLocation = { lat: 27.55, lng: -82.55 };
      mockGeocode.mockResolvedValueOnce({ location: suppliedLocation });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });

      const res = await callPost(mintLeadConsultationToken(LEAD_ID), {
        date: FUTURE_DATE, time: '09:00', address: '123 Any St, Bradenton, FL 34209',
      });

      expect(res.statusCode).toBe(200);
      expect(updateCalls).toContainEqual(expect.objectContaining({
        table: 'customers',
        payload: expect.objectContaining({
          address_line1: '123 Any St', latitude: suppliedLocation.lat, longitude: suppliedLocation.lng,
        }),
      }));
      expect(mockCreateSelfBooking.mock.calls[0][0]).toMatchObject({
        authedCustomer: { address_line1: '123 Any St', latitude: suppliedLocation.lat, longitude: suppliedLocation.lng },
        callbackVisit: { expectedLocation: suppliedLocation },
      });
    });

    // Owner ruling 2026-09-24: the validated, in-area address the lead
    // supplied is KEPT when the booking attempt fails — no undo (undoing it
    // raced concurrent bookings that had adopted it, Codex #4737 r3/r4).
    test('a booking that fails after the write-back keeps the validated address', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: null, address_line2: null, city: null, state: 'FL', zip: null, latitude: null, longitude: null };
      listResults.scheduled_services = [];
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      const LOC = { lat: 27.55, lng: -82.55 };
      mockGeocode.mockResolvedValueOnce({ location: LOC });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      mockCreateSelfBooking.mockImplementationOnce(async () => ({ ok: false, status: 409, error: 'That time was just taken' }));

      const token = mintLeadConsultationToken(LEAD_ID);
      const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: '123 Any St, Bradenton, FL 34209' });

      expect(res.statusCode).toBe(409);
      const customerUpdates = updateCalls.filter((c) => c.table === 'customers');
      expect(customerUpdates).toHaveLength(1);
      expect(customerUpdates[0].payload.latitude).toBe(LOC.lat);
    });

    test('a stored address that geocodes but had no coordinates gets them persisted before booking', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '5 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209', latitude: null, longitude: null };
      listResults.scheduled_services = [];
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.51, lng: -82.52 } });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
      expect(res.statusCode).toBe(200);
      const write = updateCalls.find((c) => c.table === 'customers');
      expect(write.payload).toMatchObject({ latitude: 27.51, longitude: -82.52 });
      expect(write.payload.address_line1).toBeUndefined();
      expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.latitude).toBe(27.51);
    });

    test.each([
      ['primary-only', null, null],
      ['divergent mirror', 27.1, -82.2],
    ])('a linked customer with a %s pin synchronizes its mirror before booking', async (_label, latitude, longitude) => {
      gateState.reviewLive = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = {
        id: 'cust-1', phone: '9415550101', address_line1: '5 Palm Ave', address_line2: '',
        city: 'Bradenton', state: 'FL', zip: '34209', latitude, longitude,
      };
      firstResults.customer_properties = {
        id: 'property-1', customer_id: 'cust-1', active: true, is_primary: true,
        address_line1: '5 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209',
        latitude: 27.51, longitude: -82.52,
      };
      listResults.scheduled_services = [];
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });

      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });

      expect(res.statusCode).toBe(200);
      expect(updateCalls).toContainEqual(expect.objectContaining({
        table: 'customers', payload: expect.objectContaining({ latitude: 27.51, longitude: -82.52 }),
      }));
      expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer).toMatchObject({
        id: 'cust-1', latitude: 27.51, longitude: -82.52,
      });
    });

    test('a linked saved-address geocode cannot restore a pin after an outside-area decision wins the customer lock', async () => {
      gateState.reviewLive = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = {
        id: 'cust-1', phone: '9415550101', address_line1: '5 Palm Ave', address_line2: '',
        city: 'Bradenton', state: 'FL', zip: '34209', latitude: null, longitude: null,
      };
      listResults.scheduled_services = [];
      mockGeocode.mockImplementationOnce(async () => {
        firstResults.customer_geocode_reviews = {
          customer_id: 'cust-1', status: 'outside_area', reason: 'staff_confirmed_outside_area',
          address_snapshot: ['5 Palm Ave', null, 'Bradenton', 'FL', '34209'],
          latitude: null, longitude: null,
        };
        return { location: { lat: 27.51, lng: -82.52 } };
      });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });

      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });

      expect(res.statusCode).toBe(422);
      expect(res.body).toEqual({ error: 'address_unresolved' });
      expect(updateCalls.some((call) => call.table === 'customers' && call.payload.latitude != null)).toBe(false);
      expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    });

    test.each([
      ['missing ZIP', '5 Palm Ave, Bradenton, FL'],
      ['postal-city alias with the same ZIP', '5 Palm Ave, Palma Sola, FL 34209'],
      ['postal-city alias and missing ZIP', '5 Palm Ave, Palma Sola, FL'],
    ])('a supplied copy with %s cannot bypass an outside-area review as a sibling property', async (_case, address) => {
      gateState.reviewLive = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = {
        id: 'cust-1', phone: '9415550101', account_id: 'acct-1',
        address_line1: '5 Palm Ave', address_line2: '', city: 'Bradenton', state: 'FL', zip: '34209',
        latitude: null, longitude: null,
      };
      firstResults.customer_geocode_reviews = {
        customer_id: 'cust-1', status: 'outside_area', reason: 'staff_confirmed_outside_area',
        address_snapshot: ['5 Palm Ave', null, 'Bradenton', 'FL', '34209'],
        latitude: null, longitude: null,
      };
      listResults.scheduled_services = [];

      const res = await callPost(mintLeadConsultationToken(LEAD_ID), {
        date: FUTURE_DATE, time: '09:00', address,
      });

      expect(res.statusCode).toBe(422);
      expect(res.body).toEqual({ error: 'address_unresolved' });
      expect(insertCalls.some(call => call.table === 'customers')).toBe(false);
      expect(updateCalls.some(call => call.table === 'customers' && call.payload.latitude != null)).toBe(false);
      expect(mockCreateSelfBooking).not.toHaveBeenCalled();
      // Codex P0, PR #5064 round 3 ("Enforce quarantine before resolving
      // supplied addresses"): the quarantine now rejects the address
      // BEFORE any geocode or availability-build attempt, not just before
      // the commit's own write — matches /availability and /find-slots,
      // which must refuse to offer times for this same address too.
      expect(mockGeocode).not.toHaveBeenCalled();
      expect(mockBuildAvailability).not.toHaveBeenCalled();
    });

    test('a supplied copy of the verified address retains its reviewed pin', async () => {
      gateState.reviewLive = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = {
        id: 'cust-1', phone: '9415550101', address_line1: '5 Palm Ave', address_line2: '',
        city: 'Bradenton', state: 'FL', zip: '34209', latitude: null, longitude: null,
      };
      firstResults.customer_properties = {
        id: 'property-1', customer_id: 'cust-1', active: true, is_primary: true,
        address_line1: '5 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209',
        latitude: 27.51, longitude: -82.52,
      };
      firstResults.customer_geocode_reviews = {
        customer_id: 'cust-1', status: 'verified', reason: 'staff_verified',
        address_snapshot: ['5 Palm Ave', null, 'Bradenton', 'FL', '34209'],
        latitude: 27.51, longitude: -82.52,
      };
      listResults.scheduled_services = [];
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.4, lng: -82.5 } });
      const slots = {
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      };
      mockBuildAvailability.mockResolvedValue(slots);

      const res = await callPost(mintLeadConsultationToken(LEAD_ID), {
        date: FUTURE_DATE, time: '09:00', address: '5 Palm Ave, Bradenton, FL 34209',
      });

      expect(res.statusCode).toBe(200);
      expect(updateCalls).toContainEqual(expect.objectContaining({
        table: 'customers', payload: expect.objectContaining({ latitude: 27.51, longitude: -82.52 }),
      }));
      expect(mockCreateSelfBooking.mock.calls[0][0]).toMatchObject({
        authedCustomer: { latitude: 27.51, longitude: -82.52 },
        callbackVisit: { expectedLocation: { lat: 27.51, lng: -82.52 } },
      });
    });

    // Codex P1 (PR #5064, :1773 "Retain coordinates only when backed by a
    // review"): reviewedCustomerLocation returns the primary property's
    // ORDINARY mirrored pin here too, with no customer_geocode_reviews row
    // at all — never staff-reviewed. Before the fix, retainReviewedLocation
    // did not distinguish that from a verified review and silently kept the
    // stale pin; a customer's explicit correction to the same street+ZIP
    // must instead win.
    test('a supplied copy of an address with NO review row does not retain a stale mirrored pin', async () => {
      gateState.reviewLive = true;
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = {
        id: 'cust-1', phone: '9415550101', address_line1: '5 Palm Ave', address_line2: '',
        city: 'Bradenton', state: 'FL', zip: '34209', latitude: null, longitude: null,
      };
      firstResults.customer_properties = {
        id: 'property-1', customer_id: 'cust-1', active: true, is_primary: true,
        address_line1: '5 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209',
        latitude: 27.51, longitude: -82.52,
      };
      // Deliberately no firstResults.customer_geocode_reviews — this pin was
      // never staff-verified, only mirrored from the primary property.
      listResults.scheduled_services = [];
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.6, lng: -82.6 } });
      mockBuildAvailability.mockResolvedValue({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });

      const res = await callPost(mintLeadConsultationToken(LEAD_ID), {
        date: FUTURE_DATE, time: '09:00', address: '5 Palm Ave, Bradenton, FL 34209',
      });

      expect(res.statusCode).toBe(200);
      expect(updateCalls).toContainEqual(expect.objectContaining({
        table: 'customers', payload: expect.objectContaining({ latitude: 27.6, longitude: -82.6 }),
      }));
      expect(mockCreateSelfBooking.mock.calls[0][0]).toMatchObject({
        authedCustomer: { latitude: 27.6, longitude: -82.6 },
        callbackVisit: { expectedLocation: { lat: 27.6, lng: -82.6 } },
      });
    });

    // Codex #4737 r5 P1: a retry with a CORRECTED address books there, even
    // though the failed first attempt already persisted its own address.
    test('an explicitly supplied address wins over stored coordinates (a corrected retry)', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      // cust-1 is this flow's own prospect (Codex #4737 r7 P2: only that, or
      // a never-geocoded address, is corrected in place).
      firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-1' }) };
      firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '1 First Try Rd', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
      listResults.scheduled_services = [];
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      const CORRECTED = { lat: 27.52, lng: -82.53 };
      mockGeocode.mockResolvedValueOnce({ location: CORRECTED });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '2 Corrected Ave, Bradenton, FL 34209' });
      expect(res.statusCode).toBe(200);
      expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.latitude).toBe(CORRECTED.lat);
      expect(updateCalls.find((c) => c.table === 'customers').payload.address_line1).toBe('2 Corrected Ave');
    });

    // Codex #4737 r11 pre-push P1: a LEAD-address fallback (the stored one
    // failed to geocode) never overwrites an established property either.
    test('a lead-address fallback on a linked profile with visits books another property, not an overwrite', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1', address: '9 Lead Rd', city: 'Bradenton', zip: '34209' };
      firstResults.customers = { id: 'cust-1', account_id: 'acct-1', phone: '9415550101', address_line1: '1 Unmappable Way', city: 'Nowhere', state: 'FL', zip: '00000', latitude: null, longitude: null };
      listResults.scheduled_services = (q) => (q.selectedColumns?.length === 1 ? [{ id: 'ss-old' }] : []);
      listResults.customers = [firstResults.customers];
      mockGeocode.mockImplementation(async (addr) => (String(addr).includes('Unmappable') ? { location: null } : { location: { lat: 27.5, lng: -82.6 } }));
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00' });
      expect(res.statusCode).toBe(200);
      expect(updateCalls.some((c) => c.table === 'customers' && c.payload.address_line1)).toBe(false);
      expect(insertCalls.find((c) => c.table === 'customers').payload).toMatchObject({ account_id: 'acct-1' });
    });

    // Codex #4737 r7 P2: a linked customer's validated property with no
    // visits yet (not this flow's prospect) is still preserved.
    test('a visitless linked property with validated coordinates is preserved — the new address is another profile', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = { id: 'cust-1', account_id: 'acct-1', phone: '9415550101', address_line1: '1 Home St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
      listResults.scheduled_services = [];
      listResults.customers = [firstResults.customers];
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.6, lng: -82.4 } });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '9 Rental Ln, Bradenton, FL 34209' });
      expect(res.statusCode).toBe(200);
      expect(updateCalls.some((c) => c.table === 'customers' && c.payload.address_line1)).toBe(false);
      expect(insertCalls.find((c) => c.table === 'customers').payload).toMatchObject({ account_id: 'acct-1', address_line1: '9 Rental Ln' });
    });

    // Codex round-12 P2: a coordinate-less profile is NOT, on its own,
    // grounds for in-place correction — only a profile THIS FLOW'S OWN
    // provenance names outright is. A legacy LINKED profile whose stored
    // address simply never geocoded (no lead_activities provenance at all
    // here) is another property already on file, and must be preserved
    // exactly like the validated-coordinates case above.
    test('a visitless LINKED profile with NO coordinates and no provenance is preserved — the new address is another profile, not an overwrite', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = { id: 'cust-1', account_id: 'acct-1', phone: '9415550101', address_line1: '1 Legacy Rd', city: 'Nowhere', state: 'FL', zip: '00000', latitude: null, longitude: null };
      listResults.scheduled_services = [];
      listResults.customers = [firstResults.customers];
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.6, lng: -82.4 } });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '9 Rental Ln, Bradenton, FL 34209' });
      expect(res.statusCode).toBe(200);
      // The linked profile (cust-1) is never overwritten...
      expect(updateCalls.some((c) => c.table === 'customers' && c.payload.address_line1)).toBe(false);
      // ...the new address lands on a NEW profile under the same account.
      expect(insertCalls.find((c) => c.table === 'customers').payload).toMatchObject({ account_id: 'acct-1', address_line1: '9 Rental Ln' });
    });

    // Codex #4737 r6 P1: an ESTABLISHED linked profile (it has visits) is
    // never overwritten by a different supplied address — that is another
    // property of the account, booked on its own profile.
    test('a different supplied address on an established profile books a new profile in the same account, leaving the linked one untouched', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = { id: 'cust-1', account_id: 'acct-1', phone: '9415550101', address_line1: '1 Home St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
      // Visit history exists (the id-only probe), but no open visit.
      listResults.scheduled_services = (q) => (q.selectedColumns?.length === 1 ? [{ id: 'ss-old' }] : []);
      listResults.customers = [firstResults.customers];
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.6, lng: -82.4 } });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '9 Rental Ln, Bradenton, FL 34209' });
      expect(res.statusCode).toBe(200);
      expect(updateCalls.some((c) => c.table === 'customers' && c.payload.address_line1)).toBe(false);
      const created = insertCalls.find((c) => c.table === 'customers');
      expect(created.payload).toMatchObject({ account_id: 'acct-1', address_line1: '9 Rental Ln', profile_label: 'Additional property' });
      // ...and it becomes the lead's provenance, so a reopened link finds it.
      const provenance = insertCalls.find((c) => c.table === 'lead_activities' && c.payload.activity_type === 'consultation_prospect');
      expect(JSON.parse(provenance.payload.metadata)).toEqual({ customer_id: 'new-cust-1', requires_verification: true });
    });

    // Codex #4737 r8 P1: a legacy linked profile with NO account_id yet
    // must be attached to its OWN new account explicitly, never through
    // ensureCustomerAccount's phone lookup — which, on a phone several live
    // accounts share, can resolve to a DIFFERENT household. The new
    // property must land under the linked profile's OWN account.
    test('a legacy linked profile (no account_id) whose phone is shared by another household books a new property under its OWN new account, never through the phone lookup', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      // cust-1 is a legacy profile — no account yet — whose phone is also
      // on file for a totally different household (acct-someone-else),
      // which ensureCustomerAccount's phone-first lookup would find first.
      firstResults.customers = { id: 'cust-1', account_id: null, phone: '9415550101', first_name: 'Pat', last_name: 'Lee', address_line1: '1 Home St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
      // Visit history exists → not correctable in place (same shape as the
      // r6 P1 test above) → forces the "another property" branch.
      listResults.scheduled_services = (q) => (q.selectedColumns?.length === 1 ? [{ id: 'ss-old' }] : []);
      listResults.customers = [firstResults.customers];
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.6, lng: -82.4 } });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '9 Rental Ln, Bradenton, FL 34209' });
      expect(res.statusCode).toBe(200);
      // ensureCustomerAccount's phone lookup is NEVER used for this
      // profile — it could pick another household sharing this phone.
      expect(mockEnsureCustomerAccount).not.toHaveBeenCalled();
      // A brand-new account keyed to the LINKED PROFILE'S OWN id (never a
      // phone-matched stranger's account).
      const accountInsert = insertCalls.find((c) => c.table === 'customer_accounts');
      expect(accountInsert).toBeTruthy();
      expect(accountInsert.payload.id).toBe('cust-1');
      // The linked profile itself is attached to that same new account.
      const linkedAttach = updateCalls.find((c) => c.table === 'customers' && c.payload.account_id === 'cust-1');
      expect(linkedAttach).toBeTruthy();
      // The new property lands under that account — not any other one.
      const created = insertCalls.find((c) => c.table === 'customers');
      expect(created.payload).toMatchObject({ account_id: 'cust-1', address_line1: '9 Rental Ln', profile_label: 'Additional property' });
      expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).toBe('new-cust-1');
    });

    // Codex #4737 r8 P1: the comms fence is busy (an undo in flight on this
    // exact profile) — fails closed and recoverable, never a blocking wait,
    // never a silent phone-lookup fallback.
    test('the comms fence busy on the attach fails closed and recoverable (address_unresolved), never falls back to a phone lookup', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = { id: 'cust-1', account_id: null, phone: '9415550101', first_name: 'Pat', last_name: 'Lee', address_line1: '1 Home St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
      listResults.scheduled_services = (q) => (q.selectedColumns?.length === 1 ? [{ id: 'ss-old' }] : []);
      listResults.customers = [firstResults.customers];
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.6, lng: -82.4 } });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      db.raw.mockImplementation((sql) => (String(sql).includes('pg_try_advisory_xact_lock') ? Promise.resolve({ rows: [{ locked: false }] }) : sql));
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '9 Rental Ln, Bradenton, FL 34209' });
      expect(res.statusCode).toBe(422);
      expect(res.body.error).toBe('address_unresolved');
      expect(mockCreateSelfBooking).not.toHaveBeenCalled();
      expect(insertCalls.some((c) => c.table === 'customer_accounts')).toBe(false);
      expect(mockEnsureCustomerAccount).not.toHaveBeenCalled();
    });

    // Codex #4737 r7 pre-push P0: that provenance is an existing account's
    // property — an unverified token never inherits it.
    // Codex #4737 r7 pre-push P1: an UNVERIFIED lead whose own prospect's
    // assessment was cancelled books a corrected address — the new profile
    // keeps the flow's outright trust, so a retry finds it (no second prospect).
    test('cancel → different-address booking → retry: the own prospect\'s new property stays trusted', async () => {
      firstResults.leads = { ...LEAD_ROW, customer_id: null };
      firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-prospect' }) };
      firstResults.customers = { id: 'cust-prospect', account_id: 'acct-p', phone: '9415550101', address_line1: '1 Typo St', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
      // History (the cancelled assessment) but no open visit.
      listResults.scheduled_services = (q) => (q.selectedColumns?.length === 1 ? [{ id: 'ss-cancelled' }] : []);
      listResults.customers = [firstResults.customers];
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      mockGeocode.mockResolvedValueOnce({ location: { lat: 27.45, lng: -82.55 } });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: '1 Right St, Bradenton, FL 34209' });
      expect(res.statusCode).toBe(200);
      const provenance = insertCalls.find((c) => c.table === 'lead_activities' && c.payload.activity_type === 'consultation_prospect');
      const meta = JSON.parse(provenance.payload.metadata);
      expect(meta).toEqual({ customer_id: 'new-cust-1' });

      // The retry: that provenance is trusted on the same unverified token.
      const { loadTrustedCustomer } = inspectionPublicRouter._test;
      const profile = { id: 'new-cust-1', phone: '9415550101' };
      const dbConn = (table) => ({
        where() { return this; }, whereNull() { return this; }, orderBy() { return this; },
        first: async () => (table === 'lead_activities' ? { metadata: JSON.stringify(meta) } : table === 'customer_merge_journal' ? null : profile),
      });
      expect(await loadTrustedCustomer(dbConn, { ...LEAD_ROW }, null)).toEqual(profile);
    });

    // Codex #4737 r7 pre-push P1: a reused secondary profile with its OWN
    // phone (selected through the account's phone match) is found again on
    // reload by a verified lead — and never by an unverified one.
    test('book-then-reload: a verified lead keeps a reused profile whose phone differs, via its account', async () => {
      const { loadTrustedCustomer } = inspectionPublicRouter._test;
      const lead = { id: LEAD_ID, phone: '9415550101', first_contact_channel: 'web', customer_id: 'cust-2' };
      const secondary = { id: 'cust-2', account_id: 'acct-9', phone: '9415559999' };
      const dbConn = (table) => ({
        where() { return this; }, whereNull() { return this; }, orderBy() { return this; },
        select: async () => (table === 'customers' ? [{ phone: '9415559999' }, { phone: '+1 (941) 555-0101' }] : []),
        first: async () => (table === 'lead_activities' ? null : secondary),
      });
      const smsToken = { channel: require('../utils/lead-consultation-token').smsChannelFor('9415550101') };
      expect(await loadTrustedCustomer(dbConn, lead, smsToken)).toEqual(secondary);
      expect(await loadTrustedCustomer(dbConn, lead, null)).toBeNull();
      const strangerAccount = (table) => ({
        ...dbConn(table),
        select: async () => [{ phone: '9415559999' }],
        where() { return this; }, whereNull() { return this; }, orderBy() { return this; },
        first: async () => (table === 'lead_activities' ? null : secondary),
      });
      expect(await loadTrustedCustomer(strangerAccount, lead, smsToken)).toBeNull();
    });

    // Codex #4737 r7 P2: staff relinking the lead to another account wins
    // over stale provenance; provenance inside the linked account still wins.
    test('a verified lead link beats provenance naming another account, not one in its own account', async () => {
      const { loadTrustedCustomer } = inspectionPublicRouter._test;
      const lead = { id: LEAD_ID, phone: '9415550101', first_contact_channel: 'web', customer_id: 'cust-new' };
      const rows = {
        'cust-old': { id: 'cust-old', account_id: 'acct-old', phone: '9415550101' },
        'cust-new': { id: 'cust-new', account_id: 'acct-new', phone: '9415550101' },
        'cust-extra': { id: 'cust-extra', account_id: 'acct-new', phone: '9415550101' },
      };
      const makeConn = (provenanceId) => (table) => {
        let id = null;
        return {
          where(cond) { if (cond?.id) id = cond.id; return this; },
          whereNull() { return this; }, orderBy() { return this; },
          select: async () => [],
          first: async () => (table === 'lead_activities'
            ? { metadata: JSON.stringify({ customer_id: provenanceId }) }
            : rows[id] || null),
        };
      };
      const smsToken = { channel: require('../utils/lead-consultation-token').smsChannelFor('9415550101') };
      expect((await loadTrustedCustomer(makeConn('cust-old'), lead, smsToken)).id).toBe('cust-new');
      expect((await loadTrustedCustomer(makeConn('cust-extra'), lead, smsToken)).id).toBe('cust-extra');
      // Unverified: the link is not trusted, the flow's own prospect is.
      expect((await loadTrustedCustomer(makeConn('cust-old'), lead, null)).id).toBe('cust-old');
    });

    test('provenance that requires verification is not trusted on an unverified token', async () => {
      const { loadTrustedCustomer } = inspectionPublicRouter._test;
      const lead = { id: LEAD_ID, phone: '9415550101', first_contact_channel: 'web', customer_id: null };
      const profile = { id: 'cust-2', phone: '9415550101' };
      const dbConn = (table) => ({
        where() { return this; }, whereNull() { return this; }, orderBy() { return this; },
        first: async () => (table === 'lead_activities'
          ? { metadata: JSON.stringify({ customer_id: 'cust-2', requires_verification: true }) }
          : profile),
      });
      expect(await loadTrustedCustomer(dbConn, lead, null)).toBeNull();
      const smsToken = { channel: require('../utils/lead-consultation-token').smsChannelFor('9415550101') };
      expect(await loadTrustedCustomer(dbConn, lead, smsToken)).toEqual(profile);
    });

    test('a supplied address that does not geocode is address_unresolved — never a silent fall-back to the stored one', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '1 First Try Rd', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
      listResults.scheduled_services = [];
      mockGeocode.mockResolvedValueOnce({ location: null });
      const res = await callPost(mintLeadConsultationToken(LEAD_ID), { date: FUTURE_DATE, time: '09:00', address: 'nowhere at all' });
      expect(res.statusCode).toBe(422);
      expect(res.body.error).toBe('address_unresolved');
      expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    });

    test('stored address present but unresolvable, unchanged under the lock: the validated supplied replacement wins and is written back, fixing up the bad stored address', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      // cust-1 is this flow's own prospect (Codex round-12 P2) — otherwise a
      // coordinate-less profile alone no longer earns in-place correction.
      firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-1' }) };
      firstResults.customers = {
        id: 'cust-1', phone: '9415550101', address_line1: '999 Existing Rd', address_line2: null,
        city: 'Bradenton', state: 'FL', zip: '34209', latitude: null, longitude: null,
      };
      listResults.scheduled_services = [];
      firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
      const LOC = { lat: 27.55, lng: -82.55 };
      // The supplied replacement is tried FIRST (Codex #4737 r5 P1) and resolves.
      mockGeocode.mockResolvedValueOnce({ location: LOC });
      mockBuildAvailability.mockResolvedValueOnce({
        days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
      });
      firstResults.scheduled_services = { id: 'ss-858b', reschedule_token: 'tok-858b' };

      const token = mintLeadConsultationToken(LEAD_ID);
      const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: '456 Replacement Ave, Bradenton, FL 34209' });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
      expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.latitude).toBe(LOC.lat);
      // Exactly ONE geocode call: the supplied replacement is tried first
      // and wins (Codex #4737 r5 P1) — nothing under the lock re-tries it.
      expect(mockGeocode).toHaveBeenCalledTimes(1);

      const customerUpdate = updateCalls.find((c) => c.table === 'customers');
      expect(customerUpdate).toBeTruthy();
      expect(customerUpdate.payload.address_line1).toBe('456 Replacement Ave');
      expect(customerUpdate.payload.latitude).toBe(LOC.lat);
    });
  });

  // Codex pre-push P1 :839, round 7, 2026-09-24 — checkServiceArea used to
  // run only ONCE, on the pre-lock location; under the OLD lock-protected
  // re-resolve, a fresh attempt could replace it with a NEW location that
  // was never checked against the service area at all. Round 13 (P1 :845)
  // closes this even more strongly than the round-7 fix did: phase 1 no
  // longer re-resolves ANY address under the lock, so the exact race this
  // test originally pinned — the customer's own stored address failing
  // pre-lock, then resolving to something out-of-area on a SECOND attempt
  // moments later, under the lock — can no longer happen at all. The
  // pre-lock resolution (already geocoded + area-checked before the lock
  // was ever taken) is what wins, unconditionally, once the fresh row is
  // confirmed unchanged.
  test('stored address unresolvable pre-lock, unchanged under the lock: the pre-lock in-area supplied resolution wins, books successfully (P1 :839, :845)', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    // cust-1 is this flow's own prospect (Codex round-12 P2) — otherwise a
    // coordinate-less profile alone no longer earns in-place correction.
    firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-1' }) };
    firstResults.customers = {
      id: 'cust-1', phone: '9415550101', address_line1: '1 Rooftop Rd', address_line2: null,
      city: 'Fort Worth', state: 'TX', zip: '76102', latitude: null, longitude: null,
    };
    listResults.scheduled_services = [];
    firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
    const IN_AREA = { lat: 27.4989, lng: -82.5748 }; // Bradenton
    // The supplied replacement is tried FIRST (Codex #4737 r5 P1) and resolves in area.
    mockGeocode.mockResolvedValueOnce({ location: IN_AREA });
    mockCounty.mockResolvedValueOnce('Manatee'); // checkServiceArea for the pre-lock (supplied) location — served
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    firstResults.scheduled_services = { id: 'ss-839', reschedule_token: 'tok-839' };

    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Bradenton, FL 34209' });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
    // Exactly ONE county lookup — nothing under the lock re-checks the
    // service area either.
    expect(mockCounty).toHaveBeenCalledTimes(1);
    const customerUpdate = updateCalls.find((c) => c.table === 'customers');
    expect(customerUpdate.payload.latitude).toBe(IN_AREA.lat);
  });

  // P1 :355 — a null county (provider timeout/outage) must never silently
  // pass a booking through, including for a customer's STORED coordinates
  // (which never touch the geocoder's own box test at all — checkServiceArea
  // is the only place they're ever checked against the service area).
  describe('service-area verification failures (P1 :355)', () => {
    test('a Google key configured + reverseGeocodeCounty returns null: recoverable 503, no booking', async () => {
      firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
      firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
      listResults.scheduled_services = [];
      mockCounty.mockResolvedValueOnce(null); // provider timeout/outage — not "fine"
      const token = mintLeadConsultationToken(LEAD_ID);
      const res = await callPost(token, okBody());
      expect(res.statusCode).toBe(503);
      expect(res.body).toEqual({ error: 'service_area_unavailable' });
      expect(mockCreateSelfBooking).not.toHaveBeenCalled();
    });

    test('no Google key configured + in-box STORED coordinates: books successfully', async () => {
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GOOGLE_MAPS_API_KEY;
      try {
        firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
        firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4989, longitude: -82.5748 };
        listResults.scheduled_services = [];
        firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
        mockBuildAvailability.mockResolvedValueOnce({
          days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
        });
        firstResults.scheduled_services = { id: 'ss-nokey', reschedule_token: 'tok-nokey' };
        const token = mintLeadConsultationToken(LEAD_ID);
        const res = await callPost(token, okBody());
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
        expect(mockCounty).not.toHaveBeenCalled(); // no key — box test only
      } finally {
        process.env.GOOGLE_API_KEY = 'test-google-key';
      }
    });

    test('no Google key configured + out-of-box STORED coordinates: out_of_area, no booking', async () => {
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GOOGLE_MAPS_API_KEY;
      try {
        firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
        // Fort Worth, TX — a real rooftop, just nowhere near SW Florida.
        firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '1 Rooftop Rd', city: 'Fort Worth', state: 'TX', zip: '76102', latitude: 32.7555, longitude: -97.3308 };
        listResults.scheduled_services = [];
        const token = mintLeadConsultationToken(LEAD_ID);
        const res = await callPost(token, okBody());
        expect(res.statusCode).toBe(422);
        // No county outside the box — the stored city/ZIP is the region signal.
        expect(res.body).toMatchObject({ error: 'out_of_area', county: 'Fort Worth 76102' });
        expect(typeof res.body.waitlist_ticket).toBe('string');
        expect(mockCreateSelfBooking).not.toHaveBeenCalled();
      } finally {
        process.env.GOOGLE_API_KEY = 'test-google-key';
      }
    });

    // DeSoto County (Arcadia) sits inside the coarse service-area box but is
    // not served (owner ruling 2026-09-30); with no key the box is the only
    // check, so it must carve DeSoto out.
    test('no Google key configured + Arcadia (DeSoto County) STORED coordinates: out_of_area, no booking', async () => {
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GOOGLE_MAPS_API_KEY;
      try {
        firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
        firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '1 Example Rd', city: 'Arcadia', state: 'FL', zip: '34266', latitude: 27.2159, longitude: -81.8584 };
        listResults.scheduled_services = [];
        const token = mintLeadConsultationToken(LEAD_ID);
        const res = await callPost(token, okBody());
        expect(res.statusCode).toBe(422);
        expect(res.body).toMatchObject({ error: 'out_of_area' });
        expect(mockCreateSelfBooking).not.toHaveBeenCalled();
      } finally {
        process.env.GOOGLE_API_KEY = 'test-google-key';
      }
    });
  });

  // Round 10, Codex pre-push P1, 2026-09-24 (inspection-public.js:585): an
  // unlinked lead whose phone matches an existing customer used to get a
  // WHOLE SECOND property profile unconditionally — eligibility and dedupe
  // never even looked at the matched customer's own visits. Round 11 (same
  // P1, next audit round) tightened this: round 10's reuse ran for ANY
  // unlinked lead, but an unlinked lead's phone/email come straight off a
  // public form and are unverified — reusing on a bare match let someone
  // submit a victim's phone, receive the link at their own contact info,
  // and read the victim's visit date / get a bearer reschedule URL / book
  // on the victim's account. Reuse now requires leadContactVerified: the
  // lead itself came from an inbound call (leads.first_contact_channel),
  // or the token's own `channel` claim says it was delivered by SMS.
  // ensureCustomerAccount itself is mocked (see the top of this file) so
  // each test controls the phone-match result directly.
  describe('unlinked lead, phone matches an existing customer (P1 :585)', () => {
    const MATCH_ADDRESS = '123 Palm Ave, Bradenton, FL 34209';
    const existingCustomerAt = (line1, extra = {}) => ({
      id: 'cust-9', account_id: 'acct-9', is_primary_profile: true,
      address_line1: line1, city: 'Bradenton', state: 'FL', zip: '34209', phone: '9415550101',
      ...extra,
    });
    const mockOneSlot = () => mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });

    describe('verified (inbound-call lead)', () => {
      // The originating call's caller ID still matches the lead's phone.
      beforeEach(() => { firstResults.call_log = { from_phone: '+19415550101' }; });

      test('an open assessment on the matched profile → already_booked, no new profile, nothing linked', async () => {
        firstResults.leads = { ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
        firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
        mockOneSlot();
        const existingCustomer = existingCustomerAt('123 Palm Ave');
        seedPhoneHousehold(existingCustomer);
        listResults.scheduled_services = [
          { id: 'ss-9', scheduled_date: FUTURE_DATE, window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'tok9' },
        ];

        const token = mintLeadConsultationToken(LEAD_ID);
        const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: MATCH_ADDRESS });

        expect(res.statusCode).toBe(200);
        expect(res.body.state).toBe('already_booked');
        expect(res.body.rescheduleUrl).toBe('/reschedule/abc123');
        expect(mockCreateSelfBooking).not.toHaveBeenCalled();
        expect(insertCalls.some((c) => c.table === 'customers')).toBe(false);
        expect(updateCalls.some((c) => c.table === 'leads')).toBe(false);
        // The full-identity household is used directly (Codex #4737 r13
        // pre-push P0) — ensureCustomerAccount's suffix lookup never runs.
        expect(mockEnsureCustomerAccount).not.toHaveBeenCalled();
      });

      test('same address (street + zip), no open visits → reuses the existing property profile, never a new one', async () => {
        firstResults.leads = { ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
        firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
        mockOneSlot();
        const existingCustomer = existingCustomerAt('123 Palm Ave');
        seedPhoneHousehold(existingCustomer);
        listResults.scheduled_services = [];
        firstResults.scheduled_services = { id: 'ss-reuse', reschedule_token: 'tok-reuse' };
        firstResults.customers = existingCustomer; // the fenced re-read sees it unchanged

        const token = mintLeadConsultationToken(LEAD_ID);
        const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: MATCH_ADDRESS });

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
        expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer).toMatchObject(existingCustomer);
        expect(insertCalls.some((c) => c.table === 'customers')).toBe(false);
        expect(updateCalls.some((c) => c.table === 'leads' && c.payload.customer_id === 'cust-9')).toBe(true);
      });

      test('a genuinely new address → a new profile under the SAME account, never a new customer_accounts row', async () => {
        firstResults.leads = { ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
        firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
        mockOneSlot();
        // The matched account's existing property is a DIFFERENT street —
        // MATCH_ADDRESS below matches none of it.
        const existingCustomer = existingCustomerAt('9 Other Rd');
        seedPhoneHousehold(existingCustomer);
        listResults.scheduled_services = [];
        listResults.customers = [existingCustomer];
        insertResults.customers = [{ id: 'new-cust-2', account_id: 'acct-9' }];
        firstResults.scheduled_services = { id: 'ss-new2', reschedule_token: 'tok-new2' };

        const token = mintLeadConsultationToken(LEAD_ID);
        const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: MATCH_ADDRESS });

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        const customerInsert = insertCalls.find((c) => c.table === 'customers');
        expect(customerInsert).toBeTruthy();
        expect(customerInsert.payload.account_id).toBe('acct-9'); // same account — never a new customer_accounts row
        expect(customerInsert.payload.profile_label).toBe('Additional property');
        // Codex #4737 r7 pre-push P0: an existing account's new property is
        // trusted later only under the verified-phone proof.
        const provenance = insertCalls.find((c) => c.table === 'lead_activities' && c.payload.activity_type === 'consultation_prospect');
        expect(JSON.parse(provenance.payload.metadata).requires_verification).toBe(true);
        expect(customerInsert.payload.address_line1).toBe('123 Palm Ave');
        expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).toBe('new-cust-2');
        expect(updateCalls.some((c) => c.table === 'leads' && c.payload.customer_id === 'new-cust-2')).toBe(true);
      });

      // Codex P0, PR #5064 round 3: "Apply the quarantine check when
      // linking an unlinked lead". The matched account's ONE property is
      // quarantined (a staff needs_pin review cleared its stored pin) and
      // the supplied copy of its own address is missing a ZIP —
      // profileMatchesAddress alone can no longer recognize it (no zip
      // agreement, no coordinates to compare), so without the fix this
      // fell through as "no match" and minted a fresh sibling profile at
      // brand-new, unreviewed coordinates — exactly the quarantine an
      // already-linked profile's commit-time check (provisionLinkedCustomer)
      // would refuse. Must fail closed instead, never create a sibling.
      test('the account\'s ONE property is quarantined and the supplied address is an incomplete copy of it → fails closed, no sibling minted', async () => {
        gateState.reviewLive = true;
        firstResults.leads = { ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
        firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
        mockOneSlot();
        // Staff cleared the stored pin (needs_pin) — the row's OWN address
        // is unchanged, but it now carries geocode_review_blocked whenever
        // it's read through reviewedCustomerLocation.
        const existingCustomer = existingCustomerAt('123 Palm Ave', { latitude: null, longitude: null });
        seedPhoneHousehold(existingCustomer);
        listResults.scheduled_services = [];
        listResults.customers = [existingCustomer];
        firstResults.customer_geocode_reviews = {
          customer_id: existingCustomer.id, status: 'needs_pin',
          address_snapshot: ['123 Palm Ave', null, 'Bradenton', 'FL', '34209'],
          latitude: null, longitude: null, updated_at: new Date(),
        };

        const token = mintLeadConsultationToken(LEAD_ID);
        // Same street as the quarantined profile, but NO zip — an
        // incomplete copy, never proven to be a different property
        // (profileAffirmativelyDiffers).
        const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: '123 Palm Ave, Bradenton, FL' });

        expect(res.statusCode).toBe(422);
        expect(res.body.error).toBe('address_unresolved');
        expect(mockCreateSelfBooking).not.toHaveBeenCalled();
        expect(insertCalls.some((c) => c.table === 'customers')).toBe(false);
        expect(updateCalls.some((c) => c.table === 'leads')).toBe(false);
      });

      // Codex #4737 r3 P1: a legacy matched profile with NO stored
      // coordinates gets the validated ones before createSelfBooking reloads
      // it for the commit-time travel check.
      test('a matched legacy profile without coordinates has the validated location persisted onto it', async () => {
        firstResults.leads = { ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
        firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
        mockOneSlot();
        const existingCustomer = existingCustomerAt('123 Palm Ave', { latitude: null, longitude: null });
        seedPhoneHousehold(existingCustomer);
        listResults.scheduled_services = [];
        firstResults.customers = existingCustomer; // the fenced re-read sees it unchanged

        const token = mintLeadConsultationToken(LEAD_ID);
        const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: MATCH_ADDRESS });

        expect(res.statusCode).toBe(200);
        const coordWrite = updateCalls.find((c) => c.table === 'customers' && c.payload.latitude != null);
        expect(coordWrite).toBeTruthy();
        expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.latitude).toBe(coordWrite.payload.latitude);
      });

      test.each([
        ['primary-only', null, null],
        ['divergent mirror', 27.1, -82.2],
      ])('a %s reviewed location synchronizes the customer mirror before booking', async (_label, latitude, longitude) => {
        gateState.reviewLive = true;
        firstResults.leads = { ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' };
        mockOneSlot();
        const existingCustomer = existingCustomerAt('123 Palm Ave', { latitude, longitude });
        seedPhoneHousehold(existingCustomer);
        listResults.scheduled_services = [];
        firstResults.customer_properties = {
          id: 'property-9', customer_id: existingCustomer.id, active: true, is_primary: true,
          address_line1: existingCustomer.address_line1, address_line2: null,
          city: existingCustomer.city, state: existingCustomer.state, zip: existingCustomer.zip,
          latitude: 27.4, longitude: -82.5,
        };

        const token = mintLeadConsultationToken(LEAD_ID);
        const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: MATCH_ADDRESS });

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(updateCalls).toContainEqual(expect.objectContaining({
          table: 'customers', payload: expect.objectContaining({ latitude: 27.4, longitude: -82.5 }),
        }));
        expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer).toMatchObject({
          id: existingCustomer.id, latitude: 27.4, longitude: -82.5,
        });
      });

      // The refusal: with the funnel off (GATE_SOUTH_ZONE_DAY_FUNNEL) fresh times at the matched row's own location,
      // as before the far-south rule (pre-push P1 on 7cdf34198a). With it on, no times: phase 1 linked the lead to the
      // matched row, so the page drops the typed address and reloads its own list there, where its next commit books
      // (nextCommitRefresh).
      test.each([
        ['the funnel off: fresh times at ITS location', false, [[27.4, -82.5], [27.1, -82.2], [27.1, -82.2]], undefined],
        ['the funnel on: no times, the typed address dropped', true, [[27.4, -82.5], [27.1, -82.2]], true],
      ])('coords mismatch on the matched row → re-validates the slot against ITS stored location and fails closed (SLOT_TAKEN), never books (%s)', async (_label, funnel, builtPins, addressChanged) => {
        mockFarSouthGates.funnel = funnel;
        firstResults.leads = leadLinkedAfterWrite({ ...LEAD_ROW, customer_id: null, first_contact_channel: 'call', twilio_call_sid: 'CA-test' });
        firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
        mockOneSlot(); // satisfies the pre-lock anti-forgery day check only
        // Matches by full address (street + zip) — the OR branch that never
        // required coordinate agreement — but its OWN stored coordinates
        // are nowhere near the freshly geocoded MATCH_ADDRESS location
        // (default mockGeocode: {lat:27.4, lng:-82.5}), so the matched
        // row's location must win and be re-validated, not the pre-lock one.
        const existingCustomer = existingCustomerAt('123 Palm Ave', { latitude: 27.1, longitude: -82.2 }); // in the box, far from MATCH_ADDRESS's geocode
        seedPhoneHousehold(existingCustomer);
        listResults.scheduled_services = [];
        // No second mockBuildAvailability value queued — the re-validation
        // call at the matched row's own (far-away) location falls back to
        // afterEach's default { slots: [], days: [] }, so no slot survives.

        const token = mintLeadConsultationToken(LEAD_ID);
        const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: MATCH_ADDRESS });

        expect(res.statusCode).toBe(409);
        expect(res.body.code).toBe('SLOT_TAKEN');
        expect(mockCreateSelfBooking).not.toHaveBeenCalled();
        expect(insertCalls.some((c) => c.table === 'customers')).toBe(false);
        // buildAvailabilityForLead: [0] the pre-lock day check at the lead's
        // OWN resolved location, [1] phase 1's re-validation at the MATCHED
        // row's own (far-away) location — not the pre-lock one — and, with
        // the funnel off, [2] the refusal's fresh times there.
        expect(mockBuildAvailability.mock.calls.map(([args]) => [args.lat, args.lng])).toEqual(builtPins);
        expect(res.body.address_changed).toBe(addressChanged);
        expect(res.body.availability === null).toBe(funnel);
      });
    });

    describe('unverified (public-form lead)', () => {
      test('victim phone matches an existing customer WITH an open assessment → a new prospect profile, no visit data, no reschedule URL, booking lands on the prospect', async () => {
        firstResults.leads = { ...LEAD_ROW, customer_id: null }; // no first_contact_channel — a plain web-form lead
        firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
        mockOneSlot();
        const victim = existingCustomerAt('123 Palm Ave');
        mockEnsureCustomerAccount.mockResolvedValueOnce({ accountId: 'acct-victim', existingCustomer: null, matchType: null });
        // The victim's own open assessment sits in the mock's shared table —
        // if resolveOrLinkCustomerForLead ever reused the victim, THIS is
        // what it would surface as already_booked.
        listResults.scheduled_services = [
          { id: 'ss-victim', scheduled_date: FUTURE_DATE, window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'tok-victim' },
        ];
        insertResults.customers = [{ id: 'prospect-1', account_id: 'acct-victim' }];
        firstResults.scheduled_services = { id: 'ss-prospect', reschedule_token: 'tok-prospect' };

        const token = mintLeadConsultationToken(LEAD_ID); // no channel — unverified delivery
        const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: MATCH_ADDRESS });

        // Never the victim's data: no already_booked short-circuit, no
        // victim visit/rescheduleUrl anywhere in the response.
        expect(res.statusCode).toBe(200);
        expect(res.body.state).not.toBe('already_booked');
        expect(JSON.stringify(res.body)).not.toContain('tok-victim');
        // ensureCustomerAccount was told to bypass phone matching entirely.
        expect(mockEnsureCustomerAccount).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ forceNewAccount: true, ignorePhoneMatch: true }),
        );
        // The booking lands on the freshly created PROSPECT, never the victim.
        expect(mockCreateSelfBooking).toHaveBeenCalledTimes(1);
        expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).toBe('prospect-1');
        expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).not.toBe(victim.id);
        const customerInsert = insertCalls.find((c) => c.table === 'customers');
        expect(customerInsert).toBeTruthy();
        expect(customerInsert.payload.profile_label).toBe('Primary'); // a genuinely separate account, not "Additional property"
        const ownProvenance = insertCalls.find((c) => c.table === 'lead_activities' && c.payload.activity_type === 'consultation_prospect');
        expect(JSON.parse(ownProvenance.payload.metadata).requires_verification).toBeUndefined();
        expect(updateCalls.some((c) => c.table === 'leads' && c.payload.customer_id === 'prospect-1')).toBe(true);
      });

      test('an SMS-channel token still counts as verified even though the lead itself is a form lead', async () => {
        firstResults.leads = { ...LEAD_ROW, customer_id: null }; // form lead
        firstResults.services = { id: 'svc-catalog-1', default_duration_minutes: 30 };
        mockOneSlot();
        const existingCustomer = existingCustomerAt('123 Palm Ave');
        seedPhoneHousehold(existingCustomer);
        listResults.scheduled_services = [];
        firstResults.scheduled_services = { id: 'ss-sms', reschedule_token: 'tok-sms' };
        firstResults.customers = existingCustomer; // the fenced re-read sees it unchanged

        const token = mintLeadConsultationToken(LEAD_ID, undefined, require('../utils/lead-consultation-token').smsChannelFor(LEAD_ROW.phone)); // this exact link was texted to the lead's current phone
        const res = await callPost(token, { date: FUTURE_DATE, time: '09:00', address: MATCH_ADDRESS });

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer).toMatchObject(existingCustomer);
        // The full-identity household is used directly (Codex #4737 r13
        // pre-push P0) — ensureCustomerAccount's suffix lookup never runs.
        expect(mockEnsureCustomerAccount).not.toHaveBeenCalled();
      });
    });
  });
});

describe('leadContactVerified unit coverage (P1 :585, round 11; phone-bound Codex #4737 r1 P1)', () => {
  const { leadContactVerified } = inspectionPublicRouter._test;
  const { smsChannelFor } = require('../utils/lead-consultation-token');
  const CALL_LEAD = { first_contact_channel: 'call', twilio_call_sid: 'CA-1', phone: '9415550101' };

  test('no lead → false', async () => {
    expect(await leadContactVerified(null, { channel: smsChannelFor('9415550101') }, db)).toBe(false);
  });

  test('an inbound-call lead whose phone still equals the call\'s caller ID → true', async () => {
    firstResults.call_log = { from_phone: '+19415550101' };
    expect(await leadContactVerified(CALL_LEAD, undefined, db)).toBe(true);
  });

  test('an inbound-call lead whose phone was corrected since the call → false', async () => {
    firstResults.call_log = { from_phone: '+19415550999' };
    expect(await leadContactVerified(CALL_LEAD, undefined, db)).toBe(false);
  });

  test('an inbound-call lead with no call record to corroborate → false', async () => {
    firstResults.call_log = null;
    expect(await leadContactVerified(CALL_LEAD, undefined, db)).toBe(false);
    expect(await leadContactVerified({ ...CALL_LEAD, twilio_call_sid: null }, undefined, db)).toBe(false);
  });

  test('an sms claim bound to the lead\'s CURRENT phone → true, even for a form lead', async () => {
    const lead = { first_contact_channel: 'form', phone: '9415550101' };
    expect(await leadContactVerified(lead, { leadId: 'x', channel: smsChannelFor('+1 (941) 555-0101') }, db)).toBe(true);
  });

  test('an sms claim for a DIFFERENT phone (lead phone corrected after the text), or a bare "sms" → false', async () => {
    const lead = { first_contact_channel: 'form', phone: '9415550101' };
    expect(await leadContactVerified(lead, { leadId: 'x', channel: smsChannelFor('9415550999') }, db)).toBe(false);
    expect(await leadContactVerified(lead, { leadId: 'x', channel: 'sms' }, db)).toBe(false);
  });

  test('a form lead with no channel claim, or an email claim → false', async () => {
    const lead = { first_contact_channel: 'form', phone: '9415550101' };
    expect(await leadContactVerified(lead, { leadId: 'x' }, db)).toBe(false);
    expect(await leadContactVerified(lead, { leadId: 'x', channel: 'email' }, db)).toBe(false);
  });
});

describe('profileAffirmativelyDiffers unit coverage (Codex P2, PR #5064, :1168 "Compare complete localities")', () => {
  const { profileAffirmativelyDiffers } = inspectionPublicRouter._test;
  const row = { address_line1: '5 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209' };

  test('same street, different complete localities (city+state), no ZIP on either side → affirmatively differs', () => {
    expect(profileAffirmativelyDiffers(row, { line1: '5 Palm Ave', city: 'Sarasota', state: 'FL', zip: null })).toBe(true);
  });

  test('same street, same complete locality, no ZIP → does NOT differ (same property)', () => {
    expect(profileAffirmativelyDiffers(row, { line1: '5 Palm Ave', city: 'Bradenton', state: 'FL', zip: null })).toBe(false);
  });

  test('missing locality on one side is never treated as a difference (an incomplete copy is not proof)', () => {
    expect(profileAffirmativelyDiffers(row, { line1: '5 Palm Ave', city: null, state: null, zip: null })).toBe(false);
    expect(profileAffirmativelyDiffers(row, { line1: '5 Palm Ave', city: 'Sarasota', state: null, zip: null })).toBe(false);
  });

  test('matching ZIPs still short-circuit to "not different" even with a different city (postal-city alias)', () => {
    expect(profileAffirmativelyDiffers(row, { line1: '5 Palm Ave', city: 'Palma Sola', state: 'FL', zip: '34209' })).toBe(false);
  });

  test('a genuinely different street still differs regardless of locality', () => {
    expect(profileAffirmativelyDiffers(row, { line1: '9 Rental Ln', city: 'Bradenton', state: 'FL', zip: null })).toBe(true);
  });

  test('a different state with the same city still differs', () => {
    expect(profileAffirmativelyDiffers(row, { line1: '5 Palm Ave', city: 'Bradenton', state: 'GA', zip: null })).toBe(true);
  });

  // Guards the OTHER direction of the same finding: an unrecognized local
  // community name (never a ZIP_TO_CITY primary city anywhere) must not be
  // mistaken for a genuinely different, distant city when no ZIP is
  // supplied — see the sibling full-route regression test below
  // ('a supplied copy with %s cannot bypass an outside-area review').
  test('an unrecognized community name, no ZIP → NOT proven different (unlike a known distinct city such as Sarasota)', () => {
    expect(profileAffirmativelyDiffers(row, { line1: '5 Palm Ave', city: 'Palma Sola', state: 'FL', zip: null })).toBe(false);
  });
});

// The city a list reads as the zone fallback, the one phase 1 may keep (pre-push P1s on 1ef6ba1b16, f6c3fdc9e9,
// c49372bb7d and cebd106404): the trusted profile's city only for its own property, never a place the area check
// refuses, and never over a typed South Hillsborough town (by city or ZIP), which the area check may admit by that
// name, unless phase 1 keeps the whole profile (`retained`; it then writes nothing). A staff-verified flag alone is
// not that: phase 1 also needs the typed address to match the customers row by its own ZIP or pin, and a list asks
// that row itself (listFallbackCity).
describe('zoneFallbackCity (the city a list reads, as phase 1 keeps it)', () => {
  const property = { address_line1: '123 Palm Ave', address_line2: null, state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
  const typed = { line1: '123 Palm Ave', line2: null, city: 'Charlotte Harbor', state: 'FL', zip: '34209' };
  const wimauma = { ...typed, city: 'Wimauma' };
  const southZip = { ...typed, city: 'Laurel', zip: '33598' };
  const verifiedVenice = { ...property, city: 'Venice', verified_by_review: true };
  test.each([
    ['the profile\'s own property', 'Nokomis', { ...property, city: 'Nokomis' }, typed, {}],
    ['another street', null, { ...property, address_line1: '9 Other St', city: 'Nokomis' }, typed, {}],
    ['no trusted customer', null, null, typed, {}],
    ['a place the area check refuses', null, { ...property, city: 'Punta Gorda' }, typed, {}],
    ['a place the area check refuses, on a profile phase 1 keeps whole', 'Punta Gorda', { ...property, city: 'Punta Gorda', verified_by_review: true }, typed, { retained: true }],
    ['a refused place under a staff-verified flag alone', null, { ...property, city: 'Punta Gorda', verified_by_review: true }, typed, {}],
    ['a typed South Hillsborough town', null, { ...property, city: 'Venice' }, wimauma, {}],
    ['a typed South Hillsborough ZIP', null, { ...property, city: 'Venice', zip: '33598' }, southZip, {}],
    ['a typed South Hillsborough town, on a profile phase 1 keeps whole', 'Venice', verifiedVenice, wimauma, { retained: true }],
    ['a typed South Hillsborough town under a staff-verified flag alone', null, verifiedVenice, wimauma, {}],
    ['a profile phase 1 keeps whole, on another street', null, { ...verifiedVenice, address_line1: '9 Other St' }, typed, { retained: true }],
  ])('%s: %s', (_label, expected, customer, address, opts) => {
    expect(inspectionPublicRouter._test.zoneFallbackCity(customer, address, { lat: 27.4, lng: -82.5 }, opts)).toBe(expected);
  });
});

// A list asks the customers row itself whether phase 1 keeps the whole profile (pre-push P1 on cebd106404): a
// staff-verified pin, and the typed address matches that row by its own ZIP or pin, as phase 1's
// retainReviewedLocation reads storedCustRow. The trusted view can carry the primary property's pin instead.
describe('listFallbackCity (a list\'s fallback city, with phase 1\'s own whole-profile check)', () => {
  const trusted = {
    id: 'cust-pg', address_line1: '123 Palm Ave', address_line2: null, city: 'Punta Gorda', state: 'FL', zip: '33950',
    latitude: 27.4, longitude: -82.5, verified_by_review: true,
  };
  const typedNoZip = { line1: '123 Palm Ave', line2: null, city: 'Laurel', state: 'FL', zip: null };
  const connFor = (row) => {
    const reads = [];
    const conn = (table) => ({ where: (w) => ({ first: async (...cols) => { reads.push([table, w, cols]); return row; } }) });
    return { conn, reads };
  };
  beforeEach(() => { mockFarSouthGates.funnel = true; });
  test.each([
    ['the customers row has the matching pin: phase 1 keeps the whole profile', 'Punta Gorda', { ...trusted }],
    ['only the primary property has the pin: phase 1 writes over the profile', null, { ...trusted, latitude: null, longitude: null }],
    ['the customers row is gone', null, null],
  ])('%s', async (_label, expected, row) => {
    const { conn, reads } = connFor(row);
    await expect(inspectionPublicRouter._test.listFallbackCity(conn, trusted, typedNoZip, { lat: 27.4, lng: -82.5 })).resolves.toBe(expected);
    expect(reads).toEqual([['customers', { id: 'cust-pg' }, ['address_line1', 'address_line2', 'zip', 'latitude', 'longitude']]]);
  });

  test('a profile with no staff-verified pin reads no row', async () => {
    const { conn, reads } = connFor({ ...trusted });
    await expect(inspectionPublicRouter._test.listFallbackCity(conn, { ...trusted, verified_by_review: undefined, city: 'Nokomis' }, typedNoZip, { lat: 27.4, lng: -82.5 })).resolves.toBe('Nokomis');
    expect(reads).toEqual([]);
  });

  // Pre-push P1 on 979f0dbec9: with the funnel off nothing reads the city, so a staff-verified profile reads no row
  // either; with it on, a failed read is no fallback city (logged), never an error into the list or the commit.
  test('with the funnel off, a staff-verified profile reads no row', async () => {
    mockFarSouthGates.funnel = false;
    const { conn, reads } = connFor({ ...trusted });
    await expect(inspectionPublicRouter._test.listFallbackCity(conn, trusted, typedNoZip, { lat: 27.4, lng: -82.5 })).resolves.toBeNull();
    expect(reads).toEqual([]);
  });

  test('a failed read of the customers row is no fallback city, logged', async () => {
    const logger = require('../services/logger');
    const conn = () => ({ where: () => ({ first: async () => { throw new Error('connection reset'); } }) });
    // Nokomis is a city phase 1 keeps with or without the whole profile, so only the failed read drops it.
    await expect(inspectionPublicRouter._test.listFallbackCity(conn, { ...trusted, city: 'Nokomis' }, typedNoZip, { lat: 27.4, lng: -82.5 })).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('fallback-city read failed for customer cust-pg (no fallback city): connection reset'));
  });
});

// Phase 1's review rule (provisionLinkedCustomer), shared since pre-push P1 on 756cfc2628 with a refused booking's
// refresh (nextCommitRefresh): a blocked profile books only a typed address that is affirmatively another property
// than the address on file. A profile with no street on file has nothing to differ from, whatever its ZIP; an address
// the page did not type (the profile's own, or the lead's form address) is never another property.
describe('reviewRefusesBooking (phase 1\'s review rule)', () => {
  const { reviewRefusesBooking } = inspectionPublicRouter._test;
  const onFile = { address_line1: '5 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209' };
  const other = { line1: '9 Home St', line2: null, city: 'Bradenton', state: 'FL', zip: '34209' };
  const same = { line1: '5 Palm Ave', line2: null, city: 'Bradenton', state: 'FL', zip: '34209' };
  test.each([
    ['a profile no review blocks', false, false, onFile, { source: 'supplied', address: same }],
    ['a typed address that is another property', false, true, onFile, { source: 'supplied', address: other }],
    ['a typed copy of the address on file', true, true, onFile, { source: 'supplied', address: same }],
    ['a typed address, a ZIP but no street on file', true, true, { address_line1: null, zip: '34205' }, { source: 'supplied', address: other }],
    ['the lead\'s form address, another property', true, true, onFile, { source: 'lead', address: other }],
    ['the profile\'s own address', true, true, onFile, { source: 'customer', address: same }],
  ])('%s: refused %s', (_label, expected, blocked, row, resolved) => {
    expect(reviewRefusesBooking({ ...row, geocode_review_blocked: blocked }, row, resolved)).toBe(expected);
  });
});

// Codex P1 (PR #5064, :1446 "Fail closed when the reviewed pin cannot be
// mirrored"): reuseMatchedProfile's comms-fence-busy fallback used to always
// return the raw matched profile + the provider-resolved location, even
// when reviewedCustomerLocation had already proven the raw pin was stale
// (an authoritative pin exists and differs). Direct unit coverage — the
// global mock `db` stands in for `trx` (same convention the file's other
// direct _test calls use), and reuseMatchedProfile's own reviewedCustomerLocation
// call runs against the REAL customer-geocode-review service (not mocked
// in this file), reading the same firstResults fixtures the full-route
// geocode-review tests above already rely on.
describe('reuseMatchedProfile — comms fence busy vs a reviewed pin (Codex P1, PR #5064)', () => {
  const { reuseMatchedProfile } = inspectionPublicRouter._test;
  const OPEN_LEAD = { id: LEAD_ID, status: 'new', converted_at: null };
  const MATCHED = {
    id: 'cust-1', account_id: 'acct-1',
    address_line1: '5 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209',
    latitude: 27.40, longitude: -82.40, // stale raw pin
  };
  const RESOLVED = {
    location: { lat: 27.40, lng: -82.40 }, // the provider AGREES with the stale raw pin
    address: { line1: '5 Palm Ave', line2: null, city: 'Bradenton', state: 'FL', zip: '34209' },
    source: 'supplied',
  };

  test('a mirrored primary pin differs from the raw stored pin, comms fence busy → fails closed, never falls back to the stale raw pin', async () => {
    gateState.reviewLive = true;
    firstResults.leads = OPEN_LEAD;
    firstResults.customer_geocode_reviews = null; // no review row — the mismatch comes from the primary mirror
    firstResults.customer_properties = {
      id: 'property-1', customer_id: 'cust-1', active: true, is_primary: true,
      address_line1: '5 Palm Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209',
      latitude: 27.51, longitude: -82.52, // the AUTHORITATIVE mirrored pin — different from MATCHED's raw pin
    };
    listResults.scheduled_services = [];
    db.raw.mockImplementation((sql) => (
      String(sql).includes('pg_try_advisory_xact_lock') ? Promise.resolve({ rows: [{ locked: false }] }) : sql
    ));

    const result = await reuseMatchedProfile(db, OPEN_LEAD, MATCHED, RESOLVED);

    expect(result).toEqual({ locationFailure: 'address_unresolved' });
  });

  test('no mirrored/reviewed pin at all, comms fence busy → the prior fall-back behavior is unchanged', async () => {
    gateState.reviewLive = true;
    firstResults.leads = OPEN_LEAD;
    firstResults.customer_geocode_reviews = null;
    firstResults.customer_properties = null; // nothing to mirror — reviewedCustomerLocation returns MATCHED's own coords
    listResults.scheduled_services = [];
    db.raw.mockImplementation((sql) => (
      String(sql).includes('pg_try_advisory_xact_lock') ? Promise.resolve({ rows: [{ locked: false }] }) : sql
    ));

    const result = await reuseMatchedProfile(db, OPEN_LEAD, MATCHED, RESOLVED);

    // reviewed.latitude/longitude here equal MATCHED's own (no primary to
    // mirror), which also equals RESOLVED.location, so this actually takes
    // the EARLIER same-pin short-circuit rather than ever reaching the
    // comms-fence branch — proving the fix's added check is reached ONLY
    // when there is a genuine mismatch to protect.
    expect(result).toEqual({ customer: expect.objectContaining({ latitude: 27.40, longitude: -82.40 }), location: { lat: 27.40, lng: -82.40 } });
  });
});

describe('matchExistingAccountProfile unit coverage (P1 :585, round 11 tightening)', () => {
  const { matchExistingAccountProfile } = inspectionPublicRouter._test;

  test('no existingCustomer on the account → null (ordinary new-account create applies)', async () => {
    expect(await matchExistingAccountProfile(db, { accountId: 'acct-1', existingCustomer: null }, { line1: '123 Palm Ave' }, null)).toBe(null);
  });

  test('no address to compare at all (address:null) → falls back to the primary/only live property', async () => {
    const primary = { id: 'cust-1', phone: '9415550101', is_primary_profile: true, address_line1: '1 Main St' };
    listResults.customers = [primary, { id: 'cust-2', is_primary_profile: false, address_line1: '2 Main St' }];
    const account = { accountId: 'acct-1', existingCustomer: primary };
    expect(await matchExistingAccountProfile(db, account, null, null)).toEqual(primary);
  });

  // Round 13, Codex pre-push P1, 2026-09-24 (:520): a SUPPLIED address that
  // simply doesn't normalize to a street key (unlike no address at ALL)
  // must never fall back to the primary profile — `address?.line1` is
  // always populated on this path (finalizeBookingLocation only ever
  // succeeds with a real line1), so the old `!key` check silently matched
  // the primary profile for an un-normalizable address and dispatched the
  // visit to the wrong property.
  test('an address WAS supplied but streetKey yields no key → null (a new profile), never the primary-fallback', async () => {
    const primary = { id: 'cust-1', phone: '9415550101', is_primary_profile: true, address_line1: '1 Main St' };
    listResults.customers = [primary];
    const account = { accountId: 'acct-1', existingCustomer: primary };
    // Punctuation-only line1 — streetKey strips every non-alphanumeric
    // character, leaving an empty key.
    expect(await matchExistingAccountProfile(db, account, { line1: '---', zip: '34209' }, null)).toBe(null);
  });

  test('an address with NO line1 but a truthy zip still falls back to the primary — only line1 gates the fallback', async () => {
    const primary = { id: 'cust-1', phone: '9415550101', is_primary_profile: true, address_line1: '1 Main St' };
    listResults.customers = [primary];
    const account = { accountId: 'acct-1', existingCustomer: primary };
    expect(await matchExistingAccountProfile(db, account, { line1: '', zip: '34209' }, null)).toEqual(primary);
  });

  test('street + zip both match (streetKey, suffix-normalized) → that profile, coordinates never checked', async () => {
    const match = { id: 'cust-2', is_primary_profile: false, address_line1: '2 Main Street', zip: '34209' };
    listResults.customers = [{ id: 'cust-1', phone: '9415550101', is_primary_profile: true, address_line1: '1 Elsewhere Rd', zip: '34209' }, match];
    const account = { accountId: 'acct-1', existingCustomer: { id: 'cust-1', phone: '9415550101' } };
    expect(await matchExistingAccountProfile(db, account, { line1: '2 Main St', zip: '34209' }, null)).toEqual(match);
  });

  // Round 11 (Codex pre-push P1, 2026-09-24): a bare street-name match used
  // to be enough — "123 Main St" in one zip is not the same property as
  // "123 Main St" in another.
  test('street matches but zip differs AND stored coordinates are far from the validated location → null, never reused', async () => {
    const wrongZip = { id: 'cust-2', is_primary_profile: false, address_line1: '2 Main Street', zip: '99999', latitude: 40.0, longitude: -100.0 };
    listResults.customers = [wrongZip];
    const account = { accountId: 'acct-1', existingCustomer: { id: 'cust-1', phone: '9415550101' } };
    const validated = { lat: 27.4, lng: -82.5 };
    expect(await matchExistingAccountProfile(db, account, { line1: '2 Main St', zip: '34209' }, validated)).toBe(null);
  });

  test('street matches, zip differs, but stored coordinates ARE within tolerance of the validated location → matches anyway (stale zip on file)', async () => {
    const staleZip = { id: 'cust-2', is_primary_profile: false, address_line1: '2 Main Street', zip: '99999', latitude: 27.401, longitude: -82.501 };
    listResults.customers = [staleZip];
    const account = { accountId: 'acct-1', existingCustomer: { id: 'cust-1', phone: '9415550101' } };
    const validated = { lat: 27.4, lng: -82.5 };
    expect(await matchExistingAccountProfile(db, account, { line1: '2 Main St', zip: '34209' }, validated)).toEqual(staleZip);
  });

  test('street matches, zip differs, stored coordinates JUST outside tolerance → null', async () => {
    const farRow = { id: 'cust-2', is_primary_profile: false, address_line1: '2 Main Street', zip: '99999', latitude: 27.41, longitude: -82.51 };
    listResults.customers = [farRow];
    const account = { accountId: 'acct-1', existingCustomer: { id: 'cust-1', phone: '9415550101' } };
    const validated = { lat: 27.4, lng: -82.5 };
    expect(await matchExistingAccountProfile(db, account, { line1: '2 Main St', zip: '34209' }, validated)).toBe(null);
  });

  test('address matches no live profile at all → null, a genuinely new property', async () => {
    listResults.customers = [{ id: 'cust-1', phone: '9415550101', is_primary_profile: true, address_line1: '1 Elsewhere Rd', zip: '34209' }];
    const account = { accountId: 'acct-1', existingCustomer: { id: 'cust-1', phone: '9415550101' } };
    expect(await matchExistingAccountProfile(db, account, { line1: '99 Nowhere Ave', zip: '34209' }, null)).toBe(null);
  });

  test('local audit P1: same street + zip but a DIFFERENT unit → not that profile', async () => {
    const unit4 = { id: 'cust-2', is_primary_profile: false, address_line1: '2 Main St', address_line2: 'Apt 4', zip: '34209' };
    listResults.customers = [unit4];
    const account = { accountId: 'acct-1', existingCustomer: { id: 'cust-1', phone: '9415550101' } };
    expect(await matchExistingAccountProfile(db, account, { line1: '2 Main St', line2: 'Apt 7', zip: '34209' }, null)).toBe(null);
    expect(await matchExistingAccountProfile(db, account, { line1: '2 Main St Apt 4', zip: '34209' }, null)).toEqual(unit4);
    expect(await matchExistingAccountProfile(db, account, { line1: '2 Main St', zip: '34209' }, null)).toBe(null);
  });

  test('no live profiles come back from the query → falls back to the existingCustomer row itself', async () => {
    const existingCustomer = { id: 'cust-1', phone: '9415550101', address_line1: '5 Palm Ave', zip: '34209' };
    listResults.customers = [];
    const account = { accountId: 'acct-1', existingCustomer };
    expect(await matchExistingAccountProfile(db, account, { line1: '5 Palm Ave', zip: '34209' }, null)).toEqual(existingCustomer);
  });
});

describe('checkServiceArea unit coverage (P1 :355)', () => {
  const { checkServiceArea } = inspectionPublicRouter._test;

  test('no location → not ok, no county', async () => {
    expect(await checkServiceArea(null)).toEqual({ ok: false, county: null });
  });

  test('key configured, county resolves and IS served → ok', async () => {
    mockCounty.mockResolvedValueOnce('Manatee');
    expect(await checkServiceArea({ lat: 27.4989, lng: -82.5748 })).toEqual({ ok: true, county: 'Manatee' });
  });

  // DeSoto rectangle clips a sliver of the served neighbours: the county name
  // wins over the rectangle wherever a county is known (Codex r2 P2).
  test('key configured: Sarasota county inside the DeSoto rectangle is in area; DeSoto county is not', async () => {
    mockCounty.mockResolvedValueOnce('Sarasota');
    expect(await checkServiceArea({ lat: 27.2159, lng: -81.8584 })).toEqual({ ok: true, county: 'Sarasota' });
    mockCounty.mockResolvedValueOnce('DeSoto');
    expect(await checkServiceArea({ lat: 27.2159, lng: -81.8584 })).toEqual({ ok: false, county: 'DeSoto' });
  });

  test('no key: inside the DeSoto rectangle only a served ZIP proves the area; otherwise fail closed', async () => {
    const savedA = process.env.GOOGLE_API_KEY;
    const savedB = process.env.GOOGLE_MAPS_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GOOGLE_MAPS_API_KEY;
    try {
      expect(await checkServiceArea({ lat: 27.2159, lng: -81.8584 }, { zip: '34240' })).toEqual({ ok: true, county: null });
      expect(await checkServiceArea({ lat: 27.2159, lng: -81.8584 }, { zip: '34266' })).toEqual({ ok: false, county: null });
      expect(await checkServiceArea({ lat: 27.2159, lng: -81.8584 })).toEqual({ ok: false, county: null });
      expect(await checkServiceArea({ lat: 27.4989, lng: -82.5748 })).toEqual({ ok: true, county: null });
      expect(mockCounty).not.toHaveBeenCalled();
    } finally {
      if (savedA !== undefined) process.env.GOOGLE_API_KEY = savedA;
      if (savedB !== undefined) process.env.GOOGLE_MAPS_API_KEY = savedB;
    }
  });

  // Owner ruling 2026-10-22: Punta Gorda is not served although Charlotte
  // County is, so the address's own city / ZIP refuses it, before any lookup.
  describe('Punta Gorda is out of area (city / ZIP evidence, county ignored)', () => {
    const PORT_CHARLOTTE_PIN = { lat: 26.9759, lng: -82.0909 };

    test('Punta Gorda + Charlotte county is refused', async () => {
      mockCounty.mockImplementation(async () => 'Charlotte');
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Punta Gorda', zip: '33950' })).toEqual({ ok: false, county: null });
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Punta Gorda Isles' })).toEqual({ ok: false, county: null });
    });

    test('33950 alone is refused', async () => {
      mockCounty.mockImplementation(async () => 'Charlotte');
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { zip: '33950' })).toEqual({ ok: false, county: null });
    });

    test('33983 + Punta Gorda is refused', async () => {
      mockCounty.mockImplementation(async () => 'Charlotte');
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Punta Gorda', zip: '33983' })).toEqual({ ok: false, county: null });
    });

    // The 2026-11-23 hold ended when the second technician was hired: Rotonda, Placida, Boca Grande, Babcock Ranch, Gulf
    // Cove, El Jobean, Charlotte Harbor and Deep Creek are served again, exactly as before the hold.
    test.each([
      [{ city: 'Port Charlotte', zip: '33980' }], [{ city: 'Port Charlotte', zip: '33981' }], [{ zip: '33983' }],
      [{ city: 'Charlotte Harbor' }], [{ city: 'Gulf Cove' }], [{ city: 'El Jobean' }], [{ city: 'Deep Creek' }],
      [{ city: 'Rotonda West' }], [{ zip: '33947' }], [{ zip: '33927' }],
      [{ city: 'Placida' }], [{ city: 'Boca Grande' }], [{ city: 'Babcock Ranch', zip: '33982' }],
      [{ city: 'Port Charlotte', zip: '33948' }], [{ city: 'Englewood', zip: '34223' }],
    ])('a place held on 2026-11-23 %j is served again', async (address) => {
      mockCounty.mockImplementation(async () => 'Charlotte');
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, address)).toEqual({ ok: true, county: 'Charlotte' });
    });

    test('Port Charlotte with no ZIP is served (no unverified hold), with and without a key', async () => {
      mockCounty.mockImplementation(async () => 'Charlotte');
      mockLocality.mockImplementation(async () => ({ city: 'Port Charlotte', zip: null }));
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St' })).toEqual({ ok: true, county: 'Charlotte' });
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St', city: 'Port Charlotte' })).toEqual({ ok: true, county: 'Charlotte' });
      mockLocality.mockImplementation(async () => ({ city: 'Port Charlotte', zip: '33948' }));
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St' })).toEqual({ ok: true, county: 'Charlotte' });
    });

    test('North Port (34286-34291) stays served', async () => {
      mockCounty.mockImplementation(async () => 'Sarasota');
      mockLocality.mockImplementation(async () => ({ city: 'North Port', zip: '34287' }));
      for (const zip of ['34286', '34287', '34288', '34289', '34291']) {
        expect(await checkServiceArea({ lat: 27.0443, lng: -82.2359 }, { city: 'North Port', zip })).toEqual({ ok: true, county: 'Sarasota' });
      }
    });

    test("Google's own locality refuses a Punta Gorda pin the submitted address does not name (Codex #6424 r1)", async () => {
      mockCounty.mockImplementation(async () => 'Charlotte');
      mockLocality.mockImplementation(async () => ({ city: 'Punta Gorda', zip: '33950' }));
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St' })).toEqual({ ok: false, county: null });
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St', city: 'Port Charlotte' })).toEqual({ ok: false, county: null });
      mockLocality.mockImplementation(async () => ({ city: null, zip: '33951' }));
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St' })).toEqual({ ok: false, county: null });
    });

    test('a failed locality lookup in Charlotte is unavailable, never served; so is no locality on a ZIP Punta Gorda shares', async () => {
      mockCounty.mockImplementation(async () => 'Charlotte');
      mockLocality.mockImplementation(async () => null);
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St' })).toEqual({ ok: false, county: null, unavailable: true });
      mockLocality.mockImplementation(async () => ({ city: null, zip: '33983' }));
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St' })).toEqual({ ok: false, county: null, unavailable: true });
      mockLocality.mockImplementation(async () => { throw new Error('boom'); });
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St' })).toEqual({ ok: false, county: null, unavailable: true });
    });

    test('Babcock Ranch (33982) and other served counties need no locality refusal', async () => {
      mockCounty.mockImplementation(async () => 'Charlotte');
      mockLocality.mockImplementation(async () => ({ city: 'Babcock Ranch', zip: '33982' }));
      expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St', zip: '33982' })).toEqual({ ok: true, county: 'Charlotte' });
      mockCounty.mockImplementation(async () => 'Manatee');
      mockLocality.mockClear();
      expect(await checkServiceArea({ lat: 27.4989, lng: -82.5748 }, { line1: '1 Main St' })).toEqual({ ok: true, county: 'Manatee' });
      expect(mockLocality).not.toHaveBeenCalled();
    });

    test('with no key the same refusal applies', async () => {
      const savedA = process.env.GOOGLE_API_KEY;
      const savedB = process.env.GOOGLE_MAPS_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GOOGLE_MAPS_API_KEY;
      try {
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Punta Gorda' })).toEqual({ ok: false, county: null });
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Charlotte Harbor', zip: '33980' })).toEqual({ ok: true, county: null });
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Port Charlotte' })).toEqual({ ok: true, county: null });
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { line1: '1 Main St' })).toEqual({ ok: true, county: null });
        // a ZIP Punta Gorda shares with a served town, with no submitted city: unknowable, recoverable (the keyed path answers the same)
        for (const zip of ['33980', '33982', '33983']) {
          expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { zip })).toEqual({ ok: false, county: null, unavailable: true });
          expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: '  ', zip })).toEqual({ ok: false, county: null, unavailable: true });
        }
        // a state / ZIP tail as the city, or only the city the ZIP maps to (the lead webhook fills it in for a cityless
        // submission), proves nothing: still unavailable
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'FL 33982', zip: '33982' })).toEqual({ ok: false, county: null, unavailable: true });
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'NE', zip: '33982' })).toEqual({ ok: false, county: null, unavailable: true });
        // a stored city with a state / ZIP tail still names Punta Gorda
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Punta Gorda FL 33982', zip: '33982' })).toEqual({ ok: false, county: null });
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Babcock Ranch', zip: '33982' })).toEqual({ ok: false, county: null, unavailable: true });
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Port Charlotte', zip: '33983' })).toEqual({ ok: false, county: null, unavailable: true });
        // a different served town named on the shared ZIP is served; Punta Gorda on it is still refused
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Deep Creek', zip: '33983' })).toEqual({ ok: true, county: null });
        expect(await checkServiceArea(PORT_CHARLOTTE_PIN, { city: 'Punta Gorda', zip: '33982' })).toEqual({ ok: false, county: null });
      } finally {
        if (savedA !== undefined) process.env.GOOGLE_API_KEY = savedA;
        if (savedB !== undefined) process.env.GOOGLE_MAPS_API_KEY = savedB;
      }
    });
  });

  test('key configured, county resolves and is NOT served → out_of_area shape', async () => {
    mockCounty.mockResolvedValueOnce('Hardee');
    expect(await checkServiceArea({ lat: 27.5, lng: -81.8 })).toEqual({ ok: false, county: 'Hardee' });
  });

  test('key configured, county lookup throws → treated the same as a null county (unavailable, not a silent pass)', async () => {
    mockCounty.mockRejectedValueOnce(new Error('timeout'));
    expect(await checkServiceArea({ lat: 27.4989, lng: -82.5748 })).toEqual({ ok: false, county: null, unavailable: true });
  });

  // Local audit P1: a same-named county in another state (Charlotte County,
  // VA) must never pass on the name alone — the box guards both modes.
  test('outside the service-area box → out of area even when the county NAME is a served one, no lookup', async () => {
    mockCounty.mockClear();
    mockCounty.mockResolvedValueOnce('Charlotte');
    expect(await checkServiceArea({ lat: 36.9, lng: -78.6 })).toEqual({ ok: false, county: null });
    expect(mockCounty).not.toHaveBeenCalled();
    mockCounty.mockReset();
  });
});

// Structural invariant (Codex pre-push P1, 2026-09-24, round 9): a "booking
// location" is only ever allowed to reach a caller after passing the area
// check. That's only guaranteed if EVERY caller resolves through
// finalizeBookingLocation — a raw resolveServiceAddress or checkServiceArea
// call anywhere else in this file is exactly the bug GET's :638 had (a
// stored address resolved but was never area-checked). Read the file's own
// source rather than re-deriving line numbers by hand, so this fails loudly
// the moment a new call site is added anywhere but inside
// finalizeBookingLocation's own body.
// Codex #4737 r2 P0: the dark 404 must come before the global /api limiter
// and the JSON parsers, or a dark route leaks 429/413/400.
describe('structural: the inspection dark guard precedes global /api middleware', () => {
  test('server/index.js mounts the leadInspectionLinkLive guard before the /api limiter and express.json', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
    const guard = src.indexOf("app.use('/api/public/inspection', (req, res, next) => {");
    expect(guard).toBeGreaterThan(-1);
    expect(src.slice(guard, guard + 200)).toContain('leadInspectionLinkLive()');
    expect(guard).toBeLessThan(src.indexOf("app.use('/api/', limiter);"));
    // Codex #4737 r4 P0: noStore is mounted at the prefix BEFORE the gate, so
    // the dark 404 (and any limiter 429) keeps the privacy headers.
    // Codex #4737 r5 P0: the same pre-parser guard refuses an unsigned
    // token (signature only — expiry passes through for GET's expired state).
    expect(src.slice(guard, guard + 1400)).toContain('verifyLeadConsultationToken(token, 0)');
    // Codex #4737 r6 P0: only GET tolerates an expired token; any other
    // method needs a live one before the body parsers run.
    expect(src.slice(guard, guard + 1400)).toContain("req.method === 'GET' ? verifyLeadConsultationToken(token, 0) : verifyLeadConsultationToken(token)");
    const noStoreMount = src.indexOf("app.use('/api/public/inspection', require('./middleware/no-store').noStore);");
    expect(noStoreMount).toBeGreaterThan(-1);
    expect(noStoreMount).toBeLessThan(guard);
    const firstJsonParser = src.search(/app\.use\([^)]*express\.json/);
    expect(firstJsonParser === -1 || guard < firstJsonParser).toBe(true);
  });
});

describe('structural: finalizeBookingLocation is the sole producer of a booking location', () => {
  const fs = require('fs');
  const path = require('path');
  const source = fs.readFileSync(path.join(__dirname, '../routes/inspection-public.js'), 'utf8');

  function bodyOf(fnName) {
    const start = source.indexOf(`async function ${fnName}(`);
    expect(start).toBeGreaterThan(-1);
    // Balance braces from the function's opening `{` to find its own close.
    const openBrace = source.indexOf('{', start);
    let depth = 0;
    for (let i = openBrace; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) return { start, end: i + 1 };
      }
    }
    throw new Error(`unbalanced braces reading ${fnName}`);
  }

  function callSitesOutside(fnPattern, ownerFn) {
    const owner = bodyOf(ownerFn);
    const re = new RegExp(fnPattern, 'g');
    const sites = [];
    let m;
    while ((m = re.exec(source))) {
      const isDefinition = source.slice(Math.max(0, m.index - 20), m.index).includes('function');
      if (isDefinition) continue; // skip the `async function x(` declaration itself
      if (m.index >= owner.start && m.index < owner.end) continue; // inside the owner's own body
      sites.push(m.index);
    }
    return sites;
  }

  test('resolveServiceAddress( is called only from finalizeBookingLocation', () => {
    expect(callSitesOutside('resolveServiceAddress\\(', 'finalizeBookingLocation')).toEqual([]);
  });

  test('checkServiceArea( is called only from serviceAreaFailure', () => {
    expect(callSitesOutside('checkServiceArea\\(', 'serviceAreaFailure')).toEqual([]);
  });

  // The only location not produced by finalizeBookingLocation is a verified
  // lead's adopted property (local audit P1); it is area-checked through the
  // same helper, never a bare checkServiceArea call.
  test('serviceAreaFailure( is called from finalizeBookingLocation and the commit route only', () => {
    const sites = callSitesOutside('serviceAreaFailure\\(', 'finalizeBookingLocation');
    expect(sites).toHaveLength(1);
  });
});

// Round 12, Codex pre-push P1, 2026-09-24: loadLead's own select list
// omitted `first_contact_channel`, silently making leadContactVerified's
// inbound-call branch dead in production — every test still passed because
// the mocked lead row was hand-built with the field already on it, never
// routed through the real loadLead select. Fixed by making loadLead's
// select BUILT FROM the exported LEAD_ROW_FIELDS constant (single source
// of truth) instead of a separately hand-written column list; these tests
// keep the constant itself honest by sweeping the three functions' own
// source for every `lead.<field>` / `freshLead.<field>` access.
describe('structural: loadLead selects every field these functions read off the lead row (P1 :585, round 12)', () => {
  const fs = require('fs');
  const path = require('path');
  const source = fs.readFileSync(path.join(__dirname, '../routes/inspection-public.js'), 'utf8');
  const { LEAD_ROW_FIELDS, loadLead } = inspectionPublicRouter._test;

  function bodyOf(fnName) {
    const start = source.indexOf(`function ${fnName}(`);
    expect(start).toBeGreaterThan(-1);
    const openBrace = source.indexOf('{', start);
    let depth = 0;
    for (let i = openBrace; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    throw new Error(`unbalanced braces reading ${fnName}`);
  }

  function leadFieldsReadIn(fnName) {
    const body = bodyOf(fnName);
    const fields = new Set();
    const re = /\b(?:lead|freshLead)\??\.([a-zA-Z_][a-zA-Z0-9_]*)/g;
    let m;
    while ((m = re.exec(body))) fields.add(m[1]);
    return fields;
  }

  test('LEAD_ROW_FIELDS is a superset of every lead.<field>/freshLead.<field> access in leadContactVerified, resolveOrLinkCustomerForLead, and matchExistingAccountProfile', () => {
    const swept = new Set([
      ...leadFieldsReadIn('leadContactVerified'),
      ...leadFieldsReadIn('resolveOrLinkCustomerForLead'),
      ...leadFieldsReadIn('matchExistingAccountProfile'),
    ]);
    // Sanity: the sweep must actually find fields, and specifically the
    // exact one this round's audit found missing — an empty/incomplete
    // sweep would make this test pass for the wrong reason.
    expect(swept.has('first_contact_channel')).toBe(true);
    expect(swept.has('first_name')).toBe(true);
    for (const field of swept) {
      expect(LEAD_ROW_FIELDS).toContain(field);
    }
  });

  test("loadLead's actual select call carries every LEAD_ROW_FIELDS column — not a separately hand-written list that could drift from it again", async () => {
    let capturedFields = null;
    const spyChain = {
      where: () => spyChain,
      whereNull: () => spyChain,
      first: async (...fields) => { capturedFields = fields; return null; },
    };
    await loadLead(() => spyChain, 'any-id');
    expect(capturedFields).toEqual(LEAD_ROW_FIELDS);
  });

  test('first_contact_channel is present in LEAD_ROW_FIELDS — the exact column this round\'s audit found missing from production', () => {
    expect(LEAD_ROW_FIELDS).toContain('first_contact_channel');
  });
});

// Round 13, Codex pre-push P1 :845, 2026-09-24: phase 1 holds the per-lead
// advisory lock AND a pooled connection for its whole duration — nothing in
// there may do network I/O (a Google geocode/county lookup,
// buildAvailabilityForLead's own DB+weather work) or open a SECOND
// connection (resolveEligibility's rescheduleUrlFor, hardwired to the
// global `db`), either of which stalling while the lock is held risks
// exhausting the connection pool against itself under load. This reads the
// route file's own source, brace-balances phase 1's `db.transaction(async
// (trx) => {...})` callback to isolate its exact body, and asserts none of
// the network/second-connection call sites appear inside it — fails loudly
// the moment a future edit reintroduces one.
describe('structural: phase 1 never does network I/O or opens a second connection while holding the lock (P1 :845, round 13)', () => {
  const fs = require('fs');
  const path = require('path');
  const source = fs.readFileSync(path.join(__dirname, '../routes/inspection-public.js'), 'utf8');

  function phase1TransactionBody() {
    const marker = 'db.transaction(async (trx) => {';
    const start = source.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const openBrace = start + marker.length - 1; // the callback's own '{'
    expect(source[openBrace]).toBe('{');
    let depth = 0;
    for (let i = openBrace; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(openBrace, i + 1);
      }
    }
    throw new Error('unbalanced braces reading phase 1\'s transaction callback');
  }

  const body = phase1TransactionBody();

  test('Codex #4737 r5 P1: phase 1 row-locks the lead (FOR UPDATE) before reading its customer link', () => {
    expect(body).toContain('loadLead(trx, lead.id, { forUpdate: true })');
  });

  test('sanity: the phase-1 body was actually captured, not an empty/truncated slice', () => {
    expect(body).toContain('pg_advisory_xact_lock');
    expect(body).toContain('resolveOrLinkCustomerForLead');
    expect(body.length).toBeGreaterThan(200);
  });

  test('never calls finalizeBookingLocation / resolveServiceAddress / geocodeAddressWithStatus (Google geocode)', () => {
    expect(body).not.toMatch(/\bfinalizeBookingLocation\(/);
    expect(body).not.toMatch(/\bresolveServiceAddress\(/);
    expect(body).not.toMatch(/\bgeocodeAddressWithStatus\(/);
  });

  test('never calls checkServiceArea / reverseGeocodeCounty (Google county lookup)', () => {
    expect(body).not.toMatch(/\bcheckServiceArea\(/);
    expect(body).not.toMatch(/\breverseGeocodeCounty\(/);
  });

  test('never calls buildAvailabilityForLead / buildBookingAvailability (global-db connection + a gated weather network call)', () => {
    expect(body).not.toMatch(/\bbuildAvailabilityForLead\(/);
    expect(body).not.toMatch(/\bbuildBookingAvailability\(/);
  });

  test('never references the global `db` connection — every read/write in here is trx-scoped', () => {
    // Bare `db(` or `db.`, never part of another identifier (dbConn,
    // freshCustRow, etc.) and never `trx(`/`trx.`.
    expect(body).not.toMatch(/(?<![A-Za-z0-9_.])db\s*[(.]/);
  });

  test('never calls rescheduleUrlFor / buildRescheduleLink directly — resolveEligibility is given includeRescheduleUrl:false instead', () => {
    expect(body).not.toMatch(/\brescheduleUrlFor\(/);
    expect(body).not.toMatch(/\bbuildRescheduleLink\(/);
  });
});

describe('POST /:token/waitlist', () => {
  test('idempotent insert on email — no error on a repeat submit', async () => {
    firstResults.leads = LEAD_ROW;
    const token = mintLeadConsultationToken(LEAD_ID);
    const res1 = await callWaitlist(token, { email: 'someone@example.com', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    expect(res1.statusCode).toBe(200);
    expect(res1.body).toEqual({ ok: true });
    const res2 = await callWaitlist(token, { email: 'someone@example.com', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    expect(res2.statusCode).toBe(200);
    expect(res2.body).toEqual({ ok: true });
  });

  test('rejects a missing/invalid email', async () => {
    firstResults.leads = LEAD_ROW;
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callWaitlist(token, { email: 'not-an-email', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    expect(res.statusCode).toBe(400);
  });

  // Codex pre-push P1, 2026-09-24: NOT 'active' (enrols in ordinary
  // newsletter sends — see newsletter.test.js's buildSubscriberQuery
  // exact-equality pin) and NOT 'pending' (that status has its own live
  // double-opt-in meaning — a future admin CSV import matching this email
  // would queue it a real confirmation email).
  test('inserts at status "waitlist", never "active" or "pending" — never enrols in the newsletter', async () => {
    firstResults.leads = LEAD_ROW;
    const token = mintLeadConsultationToken(LEAD_ID);
    const res = await callWaitlist(token, { email: 'someone@example.com', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    expect(res.statusCode).toBe(200);
    const insert = insertCalls.find((c) => c.table === 'newsletter_subscribers');
    expect(insert).toBeTruthy();
    expect(insert.payload.status).toBe('waitlist');
    expect(insert.payload.status).not.toBe('active');
    expect(insert.payload.status).not.toBe('pending');
    expect(insert.payload.source).toBe('expansion_waitlist:Hardee');
  });

  // Local audit P1: the subscriber insert is ignored for an email already on
  // file, so the interest itself is always recorded on the lead instead —
  // and never as an update to the existing subscriber row.
  test('every request writes an expansion_waitlist lead activity, even when the email is already a subscriber', async () => {
    firstResults.leads = LEAD_ROW;
    const token = mintLeadConsultationToken(LEAD_ID);
    await callWaitlist(token, { email: 'someone@example.com', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    await callWaitlist(token, { email: 'someone@example.com', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    const activities = insertCalls.filter((c) => c.table === 'lead_activities');
    expect(activities).toHaveLength(2);
    expect(activities[0].payload).toMatchObject({ lead_id: LEAD_ID, activity_type: 'expansion_waitlist' });
    expect(JSON.parse(activities[0].payload.metadata)).toEqual({ email: 'someone@example.com', county: 'Hardee' });
    expect(updateCalls.some((c) => c.table === 'newsletter_subscribers')).toBe(false);
  });

  // Codex #4737 r15 P0: only a server-verified out-of-area answer (its
  // signed ticket) opens the waitlist, and the region comes from the ticket.
  test('no ticket, a forged ticket, or another lead\'s ticket → generic 404, nothing written', async () => {
    firstResults.leads = LEAD_ROW;
    const token = mintLeadConsultationToken(LEAD_ID);
    for (const body of [
      { email: 'someone@example.com', county: 'Hardee' },
      { email: 'someone@example.com', waitlist_ticket: 'x.y.z' },
      { email: 'someone@example.com', waitlist_ticket: mintWaitlistTicket('another-lead', 'Hardee') },
    ]) {
      const res = await callWaitlist(token, body);
      expect(res.statusCode).toBe(404);
    }
    expect(insertCalls.some((c) => c.table === 'newsletter_subscribers' || c.table === 'lead_activities')).toBe(false);
  });

  test('a lead no longer eligible (already booked) cannot join even with a valid ticket', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: 'cust-1' };
    firstResults.customers = { id: 'cust-1', phone: '9415550101', address_line1: '123 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [
      { id: 'ss-a', scheduled_date: '2099-01-05', window_start: '09:00', window_end: '09:30', service_type: 'Waves Assessment', reschedule_token: 'a-tok' },
    ];
    const res = await callWaitlist(mintLeadConsultationToken(LEAD_ID), { email: 'someone@example.com', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    expect(res.statusCode).toBe(404);
  });

  // Codex #4737 r19 P0: eligibility and both writes run in ONE transaction
  // under the booking's inspection-lead lock.
  test('the waitlist takes the inspection-lead lock inside a transaction before writing', async () => {
    firstResults.leads = LEAD_ROW;
    const openAtInsert = [];
    const res = await (async () => {
      const origTx = db.transaction.getMockImplementation();
      db.transaction.mockImplementationOnce(async (fn) => origTx(async (trx) => {
        const wrapped = (table) => {
          if (table === 'newsletter_subscribers' || table === 'lead_activities') openAtInsert.push(db._openTransactions);
          return trx(table);
        };
        Object.assign(wrapped, trx);
        return fn(wrapped);
      }));
      return callWaitlist(mintLeadConsultationToken(LEAD_ID), { email: 'someone@example.com', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    })();
    expect(res.statusCode).toBe(200);
    expect(db.raw).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['inspection-lead', LEAD_ID]);
    expect(openAtInsert.length).toBeGreaterThanOrEqual(2);
    expect(openAtInsert.every((n) => n > 0)).toBe(true);
  });

  // Codex #4737 r20 P0 / P2: the waitlist row-locks the lead; the waitlist
  // promotion only moves a row that is still a waitlist row.
  test('the waitlist locks the lead row; the subscriber promotion is conditional on status waitlist', () => {
    const fs = require('fs');
    const path = require('path');
    const page = fs.readFileSync(path.join(__dirname, '../routes/inspection-public.js'), 'utf8');
    const wl = page.slice(page.indexOf("router.post('/:token/waitlist'"));
    expect(wl.slice(0, 3000)).toContain('loadLead(trx, lead.id, { forUpdate: true })');
    const ns = fs.readFileSync(path.join(__dirname, '../services/newsletter-subscribers.js'), 'utf8');
    expect(ns).toContain(".where({ id: existing.id, status: 'waitlist' }).update(updates)");
  });

  // Codex #4737 r21 P0s: an ineligible lead gets the generic 404 whatever
  // the body; every trusted profile's comms fence is held before the writes.
  test('an ineligible lead with a malformed email still gets the generic 404', async () => {
    firstResults.leads = { ...LEAD_ROW, status: 'spam' };
    const res = await callWaitlist(mintLeadConsultationToken(LEAD_ID), { email: 'not-an-email', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    expect(res.statusCode).toBe(404);
  });

  test('the waitlist holds every trusted profile\'s comms fence (sorted) before the lead lock', async () => {
    firstResults.leads = { ...LEAD_ROW, customer_id: null };
    firstResults.lead_activities = { metadata: JSON.stringify({ customer_id: 'cust-b' }) };
    listResults.lead_activities = [
      { metadata: JSON.stringify({ customer_id: 'cust-b' }) },
      { metadata: JSON.stringify({ customer_id: 'cust-a' }) },
    ];
    firstResults.customers = (q) => ({ id: q.conds.id, phone: '9415550101', address_line1: '1 X St' });
    listResults.scheduled_services = [];
    const rawCalls = [];
    const origRaw = db.raw.getMockImplementation();
    db.raw.mockImplementation((sql, b) => { rawCalls.push([String(sql), b]); return origRaw(sql, b); });
    const res = await callWaitlist(mintLeadConsultationToken(LEAD_ID), { email: 'someone@example.com', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    db.raw.mockImplementation(origRaw);
    expect(res.statusCode).toBe(200);
    const leadLock = rawCalls.findIndex(([, b]) => Array.isArray(b) && b[0] === 'inspection-lead');
    expect(leadLock).toBeGreaterThan(-1);
    const commsCalls = rawCalls.slice(0, leadLock).filter(([sql]) => /advisory/i.test(sql));
    expect(commsCalls.length).toBeGreaterThanOrEqual(2);
  });

  test('the region is the ticket\'s, never a caller-supplied county', async () => {
    firstResults.leads = LEAD_ROW;
    const res = await callWaitlist(mintLeadConsultationToken(LEAD_ID), { email: 'someone@example.com', county: 'Fake County', waitlist_ticket: mintWaitlistTicket(LEAD_ID, 'Hardee') });
    expect(res.statusCode).toBe(200);
    expect(insertCalls.find((c) => c.table === 'newsletter_subscribers').payload.source).toBe('expansion_waitlist:Hardee');
  });
});

describe('assessment-not-a-win invariant backstop', () => {
  test('promoteCustomerOnBooking short-circuits for a Waves Assessment (the shared guard this route relies on)', async () => {
    const { promoteCustomerOnBooking } = require('../services/customer-stages');
    const result = await promoteCustomerOnBooking(require('../models/db'), 'any-customer-id', { serviceType: 'Waves Assessment' });
    expect(result).toBe(false);
  });
});

// Codex round-10 P1 :347 — provenance across a customer merge. Exercised
// through router._test's direct helper exports with a small hand-built
// dbConn fake (table + where-column keyed), rather than the router-level
// mock above: that mock's firstResults[table] is a single global value per
// table for the whole test, which can't tell a soft-deleted LOSER id's
// lookup apart from the WINNER id's lookup the same helper makes a moment
// later inside one call.
describe('provenance across a customer merge (round-10 P1 :347)', () => {
  const { provenanceCustomer, trustedLeadProfileIds, mergedWinnerId } = inspectionPublicRouter._test;

  // customers: { [id]: row | null } (only consulted once a winner id is
  // resolved — mergedWinnerId itself never queries `customers`).
  // journal: { [loserId]: { winner_customer_id } }.
  // activityRows: consultation_prospect lead_activities rows (metadata JSON strings).
  function makeMergeFakeDb({ customers = {}, journal = {}, lead = null, activityRows = [], openVisitsByCustomer = {} } = {}) {
    return (table) => {
      const state = { where: {} };
      const chain = {
        where(cond, val) {
          if (cond && typeof cond === 'object') Object.assign(state.where, cond);
          else if (typeof cond === 'string') state.where[cond.split('.').pop()] = val;
          return chain;
        },
        leftJoin() { return chain; },
        modify() { return chain; },
        whereNull() { return chain; },
        whereNotNull() { return chain; },
        whereNot() { return chain; },
        orderBy() { return chain; },
        whereNotIn() { return chain; },
        limit: async () => (table === 'scheduled_services' ? (openVisitsByCustomer[state.where.customer_id] || []) : []),
        select(...cols) { state.select = cols; return chain; },
        first: async () => {
          if (table === 'customers') {
            const id = state.where.id;
            return Object.prototype.hasOwnProperty.call(customers, id) ? customers[id] : null;
          }
          if (table === 'customer_merge_journal') {
            return journal[state.where.loser_customer_id] || null;
          }
          if (table === 'lead_activities') return activityRows[0] || null;
          if (table === 'leads') return lead;
          return null;
        },
        then(resolve, reject) {
          // Only trustedLeadProfileIds awaits a table directly (after
          // .select(), no .first()) — the consultation_prospect list.
          const rows = table === 'lead_activities' ? activityRows
            : table === 'scheduled_services' ? (openVisitsByCustomer[state.where.customer_id] || [])
              : [];
          return Promise.resolve(rows).then(resolve, reject);
        },
        catch(fn) { return Promise.resolve([]).catch(fn); },
      };
      return chain;
    };
  }

  test('mergedWinnerId follows a merged loser to its live winner id', async () => {
    const fakeDb = makeMergeFakeDb({
      journal: { 'loser-1': { winner_customer_id: 'winner-1' } },
    });
    expect(await mergedWinnerId(fakeDb, 'loser-1')).toBe('winner-1');
  });

  test('mergedWinnerId returns null for an id with no merge record (never merged)', async () => {
    const fakeDb = makeMergeFakeDb({ journal: {} });
    expect(await mergedWinnerId(fakeDb, 'never-merged-1')).toBeNull();
  });

  test('mergedWinnerId follows a two-hop merge chain (the winner was itself later merged)', async () => {
    const fakeDb = makeMergeFakeDb({
      journal: {
        'loser-1': { winner_customer_id: 'mid-1' },
        'mid-1': { winner_customer_id: 'winner-2' },
      },
    });
    expect(await mergedWinnerId(fakeDb, 'loser-1')).toBe('winner-2');
  });

  // The actual regression: without the fix, provenanceCustomer's plain
  // loadCustomer(meta.customer_id) returns null for the soft-deleted loser
  // and loadTrustedCustomer treats the lead as having no prospect at all.
  // Codex #4737 r10 pre-push P0: a merge proves record identity, not the
  // token holder's — the winner needs the verified-phone proof.
  test('provenanceCustomer follows a merge to its winner ONLY under the verified-phone proof', async () => {
    const fakeDb = makeMergeFakeDb({
      customers: { 'winner-1': { id: 'winner-1', phone: '9415551234', account_id: null } },
      journal: { 'loser-1': { winner_customer_id: 'winner-1' } },
      activityRows: [{ metadata: JSON.stringify({ customer_id: 'loser-1' }) }],
    });
    const lead = { id: 'lead-1', phone: '9415551234', customer_id: null };
    // An unverified token (no SMS claim, not a call lead): not trusted.
    expect(await provenanceCustomer(fakeDb, lead, null)).toBeNull();
    // An SMS-delivered token to this phone: trusted.
    const smsToken = { channel: require('../utils/lead-consultation-token').smsChannelFor('9415551234') };
    expect(await provenanceCustomer(fakeDb, lead, smsToken)).toEqual(expect.objectContaining({ id: 'winner-1' }));
  });

  // Codex #4737 r11 pre-push P0: a prospect that ABSORBED another customer
  // (merge winner) loses outright trust too.
  test('a flow-created prospect that won a merge needs the verified-phone proof', async () => {
    const fakeDb = makeMergeFakeDb({
      customers: { 'prospect-1': { id: 'prospect-1', phone: '9415551234', account_id: null } },
      journal: {},
      activityRows: [{ metadata: JSON.stringify({ customer_id: 'prospect-1' }) }],
    });
    const base = fakeDb;
    const withWin = (table) => {
      const chain = base(table);
      if (table !== 'customer_merge_journal') return chain;
      const state = {};
      const wrapped = Object.create(chain);
      wrapped.where = (cond) => { Object.assign(state, cond); return wrapped; };
      wrapped.whereNull = () => wrapped;
      wrapped.orderBy = () => wrapped;
      wrapped.first = async () => (state.winner_customer_id === 'prospect-1' ? { winner_customer_id: 'prospect-1' } : null);
      return wrapped;
    };
    const lead = { id: 'lead-1', phone: '9415551234', customer_id: null };
    expect(await provenanceCustomer(withWin, lead, null)).toBeNull();
    const smsToken = { channel: require('../utils/lead-consultation-token').smsChannelFor('9415551234') };
    expect(await provenanceCustomer(withWin, lead, smsToken)).toEqual(expect.objectContaining({ id: 'prospect-1' }));
    // Never merged: outright trust as before.
    expect(await provenanceCustomer(base, lead, null)).toEqual(expect.objectContaining({ id: 'prospect-1' }));
  });

  // Codex #4737 r12 pre-push P0: the one outright-trust predicate — a
  // flow-created prospect that absorbed another customer is no longer
  // usable by an unverified token, anywhere (sibling reuse included).
  test('outrightProspect / tokenMayUseProfile: a merge-winner prospect needs the verified-phone proof', async () => {
    const { tokenMayUseProfile, outrightProspect } = inspectionPublicRouter._test;
    const meta = { customer_id: 'prospect-a' };
    const winDb = (table) => ({
      where() { return this; }, whereNull() { return this; }, orderBy() { return this; },
      select: async () => (table === 'lead_activities' ? [{ metadata: JSON.stringify(meta) }] : []),
      first: async () => (table === 'customer_merge_journal' ? { winner_customer_id: 'prospect-a' } : null),
    });
    const cleanDb = (table) => ({
      where() { return this; }, whereNull() { return this; }, orderBy() { return this; },
      select: async () => (table === 'lead_activities' ? [{ metadata: JSON.stringify(meta) }] : []),
      first: async () => null,
    });
    expect(await outrightProspect(cleanDb, meta, 'prospect-a')).toBe(true);
    expect(await outrightProspect(winDb, meta, 'prospect-a')).toBe(false);
    const lead = { id: 'lead-1', phone: '9415551234' };
    const profile = { id: 'prospect-a', phone: '9415559999' };
    expect(await tokenMayUseProfile(cleanDb, lead, profile, null)).toBe(true);
    expect(await tokenMayUseProfile(winDb, lead, profile, null)).toBe(false);
  });

  test('trustedLeadProfileIds: a merged prospect\'s winner joins the DEDUPE set; response sets stay strict', async () => {
    const fakeDb = makeMergeFakeDb({
      customers: { 'winner-1': { id: 'winner-1', phone: '9415551234', account_id: null } },
      journal: { 'loser-1': { winner_customer_id: 'winner-1' } },
      lead: { id: 'lead-1', phone: '9415551234', customer_id: null },
      activityRows: [{ metadata: JSON.stringify({ customer_id: 'loser-1' }) }],
    });
    // The dedupe (existence only) includes the winner…
    const dedupe = await trustedLeadProfileIds(fakeDb, 'lead-1', null, 'booked-cust-id', { includeMergedWinners: true });
    expect(dedupe).toEqual(expect.arrayContaining(['winner-1']));
    expect(dedupe).not.toEqual(expect.arrayContaining(['loser-1']));
    // …but a response set for an unverified token does not (pre-push P0).
    const strict = await trustedLeadProfileIds(fakeDb, 'lead-1', null, 'booked-cust-id');
    expect(strict).toEqual(['booked-cust-id']);
  });

  // The page's answer for an unverified lead whose merged prospect's winner
  // holds the assessment: already_booked, with no visit or reschedule link.
  test('resolveEligibility: a merged prospect holding an open assessment → already_booked with no details', async () => {
    const { resolveEligibility } = inspectionPublicRouter._test;
    const fakeDb = makeMergeFakeDb({
      journal: { 'loser-1': { winner_customer_id: 'winner-1' } },
      activityRows: [{ metadata: JSON.stringify({ customer_id: 'loser-1' }) }],
      openVisitsByCustomer: { 'winner-1': [{ id: 'ss-w', scheduled_date: '2099-01-05', window_start: '09:00', service_type: 'Waves Assessment', reschedule_token: 'w-tok' }] },
    });
    const eligibility = await resolveEligibility(fakeDb, { id: 'lead-1', phone: '9415551234', status: 'new', converted_at: null }, null);
    expect(eligibility).toEqual({ state: 'already_booked', visit: null, rescheduleUrl: null });
  });
});

// The consultation offer re-reads these after its slot probe (Codex #4918
// r17): any change to what the page's booking address resolves from must
// change the fingerprint, and nothing else may.
describe('bookingAddressInputs — what the booking address resolves from', () => {
  const { bookingAddressInputs } = inspectionPublicRouter._internals;
  const lead = { address: '123 Palm St', city: 'Bradenton', zip: '34205' };
  const cust = {
    id: 'cust-1', latitude: '27.4989', longitude: '-82.5748',
    address_line1: '123 Palm St', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34205',
  };

  test('identical inputs → the same fingerprint', () => {
    expect(bookingAddressInputs({ ...lead }, { ...cust })).toBe(bookingAddressInputs(lead, cust));
  });

  test.each([
    ['the lead\'s own address', { ...lead, address: '9 Other Rd' }, cust],
    ['the lead\'s zip', { ...lead, zip: '34203' }, cust],
    ['the customer\'s street', lead, { ...cust, address_line1: '9 Other Rd' }],
    ['the customer\'s unit', lead, { ...cust, address_line2: 'Unit 4' }],
    ['the customer\'s stored coordinates', lead, { ...cust, latitude: '27.6' }],
    ['a different trusted customer', lead, { ...cust, id: 'cust-2' }],
    ['no trusted customer any more', lead, null],
  ])('%s changing → a different fingerprint', (_label, nextLead, nextCust) => {
    expect(bookingAddressInputs(nextLead, nextCust)).not.toBe(bookingAddressInputs(lead, cust));
  });
});

// The web form mints a customer for a lead seconds before the lead row. An
// unverified lead's page books onto the lead's OWN untouched intake shell,
// and onto a new prospect in every other case.
describe('the lead\'s own intake profile (shell reuse)', () => {
  const SHELL_ID = 'cust-shell';
  const SHELL = {
    id: SHELL_ID, first_name: 'Pat', last_name: 'Lee', phone: '(941) 555-0101', email: null, account_id: 'acct-shell',
    is_primary_profile: true, active: true, pipeline_stage: 'new_lead', created_at: '2026-10-31T14:00:00Z',
    address_line1: '123 Any St', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34209', latitude: 27.4, longitude: -82.5,
  };
  const SHELL_LEAD = { ...LEAD_ROW, customer_id: SHELL_ID, created_at: '2026-10-31T14:00:30Z' };
  const BOOK_BODY = { date: FUTURE_DATE, time: '09:00', address: '123 Any St, Bradenton, FL 34209' };

  // Seeds the world and commits. `shell`, `lead`, `earlierLead`, `otherProvenance`
  // and `journal` vary one condition each; the rest is the clean case.
  async function commitWith({ shell = SHELL, lead = SHELL_LEAD, earlierLead = null, otherProvenance = null, journal = () => null, otherProfile = null, body = BOOK_BODY } = {}) {
    firstResults.leads = (q) => (q.conds.customer_id ? earlierLead : lead);
    // An account-scoped read is the "only live profile of its account" check.
    firstResults.customers = (q) => (q.conds.id === SHELL_ID ? shell : (q.conds.account_id ? otherProfile : null));
    firstResults.lead_activities = (q) => (q.conds.lead_id ? null : otherProvenance);
    firstResults.customer_merge_journal = journal;
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    const res = await callPost(mintLeadConsultationToken(LEAD_ID), body);
    expect(res.statusCode).toBe(200);
    return res;
  }

  const customerInserts = () => insertCalls.filter((c) => c.table === 'customers');
  const provenanceInsert = () => insertCalls.find((c) => c.table === 'lead_activities' && c.payload.activity_type === 'consultation_prospect');

  function expectNewProspect() {
    expect(customerInserts()).toHaveLength(1);
    expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).not.toBe(SHELL_ID);
    expect(JSON.parse(provenanceInsert().payload.metadata).customer_id).not.toBe(SHELL_ID);
  }

  test('own untouched shell: no customers insert, booking lands on the shell, outright provenance, a reload resolves it', async () => {
    await commitWith();
    expect(customerInserts()).toHaveLength(0);
    expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).toBe(SHELL_ID);
    const provenance = provenanceInsert();
    expect(provenance.payload.description).toBe("Consultation page reused the lead's own intake profile");
    const meta = JSON.parse(provenance.payload.metadata);
    expect(meta).toEqual({ customer_id: SHELL_ID }); // no requires_verification
    // The lead's own link already points at the shell and is left as it is.
    expect(updateCalls.some((c) => c.table === 'leads' && 'customer_id' in c.payload)).toBe(false);
    // loserAutoBlockers read a row carrying the columns it reads.
    expect(mockLoserBlockers.mock.calls[0][1]).toEqual(expect.objectContaining({ id: SHELL_ID, pipeline_stage: 'new_lead' }));

    // A reload (or retry) finds the shell through that provenance.
    firstResults.lead_activities = (q) => (q.conds.lead_id ? { metadata: provenance.payload.metadata } : null);
    const reloaded = await inspectionPublicRouter._test.loadTrustedCustomer(db, SHELL_LEAD, { leadId: LEAD_ID });
    expect(reloaded.id).toBe(SHELL_ID);
  });

  test('a reused shell keeps its stored address; nothing is written to the customers row', async () => {
    await commitWith();
    expect(updateCalls.some((c) => c.table === 'customers' && 'address_line1' in c.payload)).toBe(false);
  });

  test.each([
    ['the shell was created over 10 minutes before the lead', { shell: { ...SHELL, created_at: '2026-10-31T13:49:00Z' } }],
    ['the shell was created after the lead', { shell: { ...SHELL, created_at: '2026-10-31T14:01:00Z' } }],
    ['an earlier lead already sits on the shell', { earlierLead: { id: 'lead-earlier' } }],
    ['the shell has a billing/visit blocker (e.g. a scheduled visit or a portal login)', { blockers: ['scheduled_services', 'portal_login'] }],
    ['the shell won a merge', { journal: (q) => (q.conds.winner_customer_id ? { winner_customer_id: SHELL_ID } : null) }],
    ['the shell was merged away', { journal: (q) => (q.conds.loser_customer_id ? { winner_customer_id: 'cust-other' } : null) }],
    ['the phone differs', { shell: { ...SHELL, phone: '9415559999' } }],
    ['the email differs', { shell: { ...SHELL, email: 'other@example.com' } }],
    ['the shell is not a new_lead any more', { shell: { ...SHELL, pipeline_stage: 'active_customer' } }],
    ['the shell is inactive', { shell: { ...SHELL, active: false } }],
    ['another lead\'s consultation provenance names the shell', { otherProvenance: { lead_id: 'lead-other' } }],
    ['the shell\'s stored address clearly differs from the booking address', { shell: { ...SHELL, address_line1: '9 Other Rd', city: 'Sarasota', zip: '34242', latitude: 27.3, longitude: -82.5 } }],
    // Codex #7250 security P2: only the primary, only live profile of its own account.
    ['the shell is an additional property of an account (not primary)', { shell: { ...SHELL, is_primary_profile: false } }],
    ['another live profile shares the shell\'s account', { otherProfile: { id: 'cust-sibling' } }],
    ['the shell has no account', { shell: { ...SHELL, account_id: null } }],
    // Codex #7250 r1 P2: a partial stored address is never reused (no fill).
    ['the shell has no street', { shell: { ...SHELL, address_line1: '' } }],
    ['the shell has no city', { shell: { ...SHELL, city: '' } }],
    ['the shell has no ZIP', { shell: { ...SHELL, zip: null } }],
    // Codex #7250 r2 P2: the booked unit must equal the stored one exactly.
    ['the booking names an apartment the shell does not have', { body: { ...BOOK_BODY, address: '123 Any St Apt 4, Bradenton, FL 34209' } }],
    ['the shell stores a building unit and the booking names an apartment', { shell: { ...SHELL, address_line1: '123 Any St Bldg 4' }, body: { ...BOOK_BODY, address: '123 Any St Apt 4, Bradenton, FL 34209' } }],
  ])('%s: a new prospect is created', async (_label, { blockers, ...seed }) => {
    if (blockers) mockLoserBlockers.mockImplementation(async () => blockers);
    await commitWith(seed);
    expectNewProspect();
  });

  test('email matches ignoring case and spacing, and a stored address that matches is kept: still the shell', async () => {
    await commitWith({
      shell: { ...SHELL, email: ' Pat@Example.com ', address_line1: '123 Any St', city: 'Bradenton', zip: '34209', latitude: 27.4, longitude: -82.5 },
      lead: { ...SHELL_LEAD, email: 'pat@example.com' },
    });
    expect(customerInserts()).toHaveLength(0);
    expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).toBe(SHELL_ID);
    expect(updateCalls.some((c) => c.table === 'customers' && 'address_line1' in c.payload)).toBe(false);
  });

  test('the same unit in another notation is still the shell (Apt 4 stored, Unit 4 booked)', async () => {
    await commitWith({ shell: { ...SHELL, address_line2: 'Apt 4' }, body: { ...BOOK_BODY, address: '123 Any St Unit 4, Bradenton, FL 34209' } });
    expect(customerInserts()).toHaveLength(0);
    expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).toBe(SHELL_ID);
  });

  test('VERIFIED lead (call caller ID): the shell test is never consulted, the linked customer books as before', async () => {
    firstResults.leads = { ...LINKED_LEAD, customer_id: SHELL_ID, created_at: SHELL_LEAD.created_at };
    firstResults.customers = { ...SHELL, address_line1: '123 Any St', city: 'Bradenton', zip: '34209', latitude: 27.4, longitude: -82.5 };
    listResults.scheduled_services = [];
    mockBuildAvailability.mockResolvedValueOnce({
      days: [{ date: FUTURE_DATE, slots: [{ start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' }] }],
    });
    await callPost(mintLeadConsultationToken(LEAD_ID), BOOK_BODY);
    expect(mockLoserBlockers).not.toHaveBeenCalled();
    expect(customerInserts()).toHaveLength(0);
    expect(mockCreateSelfBooking.mock.calls[0][0].authedCustomer.id).toBe(SHELL_ID);
    expect(provenanceInsert()).toBeUndefined();
  });

  test('leadOwnIntakeShell: a lead with no created_at or no customer link has no shell', async () => {
    const { leadOwnIntakeShell } = inspectionPublicRouter._test;
    firstResults.customers = SHELL;
    expect(await leadOwnIntakeShell(db, { ...SHELL_LEAD, customer_id: null })).toBeNull();
    expect(await leadOwnIntakeShell(db, { ...SHELL_LEAD, created_at: null })).toBeNull();
  });

  test('structural: loadLead selects created_at, which leadOwnIntakeShell compares against the shell', () => {
    expect(inspectionPublicRouter._test.LEAD_ROW_FIELDS).toContain('created_at');
  });
});
