/**
 * Public slot router gates — status parity + privacy headers.
 *
 * The slot endpoints must apply the SAME exposure gate as GET /:token/data
 * (isEstimateCustomerViewable): archived, draft, scheduled, and send_failed
 * estimates must not expose availability or take reservation holds. They must
 * also stamp the same cache/privacy headers /data stamps (tokenized,
 * address-derived responses).
 *
 * No supertest in this repo — run the real router on an ephemeral port and
 * hit it with the built-in fetch (same pattern as public-ui-flags.test.js).
 */
jest.mock('../models/db', () => jest.fn());
// These cases exercise exposure gates and response privacy. Keep their
// request count independent of the production middleware's rate budget.
jest.mock('express-rate-limit', () => () => (_req, _res, next) => next());
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/estimate-slot-availability', () => ({
  getAvailableSlots: jest.fn(),
  findEstimateSlots: jest.fn(),
  MAX_SLOT_HORIZON_DAYS: 90,
}));
jest.mock('../services/slot-reservation', () => ({
  reserveSlot: jest.fn(),
  extendReservation: jest.fn(),
  releaseReservation: jest.fn(),
  heldFirstVisitServiceForRow: (row) => jest.requireActual('../services/slot-reservation').heldFirstVisitServiceForRow(row),
}));
// The office's stuck-booking alert: the routes hand it each answer (its own suite covers what it does with them).
jest.mock('../services/estimate-stuck-alert', () => ({
  noteSlotAnswer: jest.fn(),
  noteSlotListFailed: jest.fn(),
  noteHoldStarted: jest.fn(),
  noteHoldReleased: jest.fn(),
}));
jest.mock('../services/estimate-membership-context', () => ({
  buildEstimateMembershipContext: jest.fn(),
}));
jest.mock('../services/estimate-delivery-options', () => ({
  commercialLowConfidenceRange: jest.fn(() => ({ hasLowConfidence: false })),
}));
jest.mock('../services/estimate-deposits', () => ({
  createDepositIntentForEstimate: jest.fn(),
  resolveDepositPolicyForEstimate: jest.fn(),
}));
jest.mock('../services/estimate-card-holds', () => ({
  createCardHoldSetupIntentForEstimate: jest.fn(),
  resolveCardHoldPolicy: jest.fn(),
}));
jest.mock('../routes/estimate-public', () => ({
  // Faithful replica of estimate-public.js isEstimateCustomerViewable (the
  // real module is too heavy to require here) — the assertions below encode
  // the same state list, so drift in either place fails this suite.
  isEstimateCustomerViewable: (estimate = {}, now = new Date()) => {
    if (!estimate || estimate.archived_at) return false;
    if (['accepted', 'declined'].includes(estimate.status)) return true;
    if (['draft', 'scheduled'].includes(estimate.status)) return false;
    if (['expired', 'send_failed'].includes(estimate.status)) return false;
    if (estimate.expires_at && new Date(estimate.expires_at) < now) return false;
    return true;
  },
  isEstimateAcceptActive: jest.fn(() => true),
  // The /data pricing bundle (offerableEstimateSlots derives the page's default
  // selection from it); no priced frequencies unless a case sets one.
  buildPricingBundle: jest.fn(async () => ({})),
  estimateRendersMonthlyBilling: jest.fn(async () => false),
  reconcileFrozenMembershipSnapshot: jest.fn(async () => undefined),
  // The page's acceptance contract (/data): the slot picker renders only for
  // standard_slot_pick, so the texting AI offers times only then.
  resolveEstimateAcceptance: jest.fn(async () => ({ acceptance: { mode: 'standard_slot_pick' } })),
  findLinkedUpcomingAppointment: jest.fn(async () => null),
  adoptionServiceModesForContract: jest.fn(() => undefined),
  isStructuralOneTimeOnlyEstimate: jest.fn(() => false),
  isRodentGuaranteeOnlyEstimate: jest.fn(() => false),
  commercialAcceptDepositExempt: jest.fn(() => false),
  estimateTrenchingReviewRequired: jest.fn(() => false),
  resolveEstimateInvoiceMode: jest.fn(() => false),
  // B18 park (the real implementations are pinned in estimate-public-accept-phone-match / -atomicity).
  resolveEstimateQuoteRequirement: jest.fn(() => ({ quoteRequired: false })),
  estimatePublicBlockingState: jest.fn(async () => null),
  ACCEPT_OFFICE_REVIEW_MESSAGE: 'parked-message',
  retireOrDenyDroppedCapture: jest.fn(async () => undefined),
  refuseParkedWrite: jest.fn(async () => ({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW', reviewBeforeBooking: true, reason: 'contact_review', error: 'parked' })),
  acceptOfficeReviewBody: jest.fn(() => ({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW', reviewBeforeBooking: true, reason: 'contact_review', error: 'parked' })),
  verifyEstimateAskToken: jest.fn(() => true),
  handleEstimateAsk: jest.fn((req, res) => res.json({})),
}));

const express = require('express');
const db = require('../models/db');
const { getAvailableSlots, findEstimateSlots, MAX_SLOT_HORIZON_DAYS } = require('../services/estimate-slot-availability');
const slotReservation = require('../services/slot-reservation');
const { capacityError } = require('../services/scheduling/arrival-route');
// Real ET helpers (not mocked) — the route compares the explicit ?date against
// the horizon in ET, exactly like slot-reservation.js does at reserve time.
const { addETDays, etDateString } = require('../utils/datetime-et');

const TOKEN = 'test-token-abc123';

let server;
let base;
let currentEstimate;
let currentHoldRow = null;
// The service's own order: a hold that is not live on this quote is not found; the held visit is judged on the locked row.
const extendLockedHold = async ({ revalidateHold }, hold = currentHoldRow) => {
  if (!hold) throw Object.assign(new Error('reservation not found'), { code: 'RESERVATION_NOT_FOUND' });
  const response = revalidateHold(currentEstimate, hold);
  if (response) throw Object.assign(new Error('estimate cannot be self-booked'), { code: 'ESTIMATE_NO_BOOKING', response });
  return { scheduledServiceId: hold.id, expiresAt: null };
};
// customers row the texting AI's phone-fallback ownership reads (by id).
let customersById = {};
let lastFirstArgs;
let firstArgsHistory = [];

beforeAll((done) => {
  db.mockImplementation((table) => {
    if (table === 'customers') {
      let id;
      const q = {
        where: jest.fn((w) => { id = w?.id; return q; }),
        whereNull: jest.fn(() => q),
        first: jest.fn(async () => customersById[id]),
      };
      return q;
    }
    if (table !== 'estimates') throw new Error(`unexpected table ${table}`);
    return {
      where: jest.fn().mockReturnThis(),
      first: jest.fn((...cols) => {
        lastFirstArgs = cols;
        firstArgsHistory.push(cols);
        return Promise.resolve(currentEstimate);
      }),
    };
  });
  const app = express();
  app.use(express.json());
  app.use('/api/public/estimates', require('../routes/estimate-slots-public'));
  server = app.listen(0, () => {
    base = `http://127.0.0.1:${server.address().port}/api/public/estimates`;
    done();
  });
});

afterAll((done) => {
  server.close(done);
});

beforeEach(() => {
  getAvailableSlots.mockReset();
  require('../routes/estimate-public').buildPricingBundle.mockReset();
  require('../routes/estimate-public').buildPricingBundle.mockResolvedValue({});
  require('../routes/estimate-public').resolveEstimateAcceptance.mockReset();
  require('../routes/estimate-public').resolveEstimateAcceptance.mockResolvedValue({ acceptance: { mode: 'standard_slot_pick' } });
  findEstimateSlots.mockReset();
  slotReservation.reserveSlot.mockReset();
  lastFirstArgs = null;
  firstArgsHistory = [];
});

const NON_VIEWABLE = [
  ['draft', { id: 'est-1', status: 'draft', expires_at: null, archived_at: null }],
  ['scheduled', { id: 'est-1', status: 'scheduled', expires_at: null, archived_at: null }],
  ['send_failed', { id: 'est-1', status: 'send_failed', expires_at: null, archived_at: null }],
  ['archived', { id: 'est-1', status: 'sent', expires_at: null, archived_at: '2026-07-01T00:00:00Z' }],
  // Archived + TERMINAL: the viewability 404 must win over the terminal 409 —
  // a 409 here would make archived tokens distinguishable from missing ones.
  // One representative status; declined/void ride the same archived_at branch.
  ['archived accepted', { id: 'est-1', status: 'accepted', expires_at: null, archived_at: '2026-07-01T00:00:00Z' }],
  // expired is non-viewable on /data, so the slot endpoints 404 it too (it
  // used to leak a 409 through the terminal branch running first).
  ['expired', { id: 'est-1', status: 'expired', expires_at: null, archived_at: null }],
];

describe('slot endpoints status-gate parity with /:token/data', () => {
  test.each(NON_VIEWABLE)('available-slots 404s a %s estimate without exposing availability', async (_label, estimate) => {
    currentEstimate = estimate;
    const res = await fetch(`${base}/${TOKEN}/available-slots`);
    expect(res.status).toBe(404);
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });

  test.each(NON_VIEWABLE)('reserve 404s a %s estimate without creating a hold', async (_label, estimate) => {
    currentEstimate = estimate;
    const res = await fetch(`${base}/${TOKEN}/reserve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slotId: '2027-05-20_09-00_tech-1' }),
    });
    expect(res.status).toBe(404);
    expect(slotReservation.reserveSlot).not.toHaveBeenCalled();
  });

  test('find-slots 404s an archived accepted estimate too — the gate is shared across all three slot endpoints', async () => {
    currentEstimate = { id: 'est-1', status: 'accepted', expires_at: null, archived_at: '2026-07-01T00:00:00Z' };
    const res = await fetch(`${base}/${TOKEN}/find-slots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'next week mornings' }),
    });
    expect(res.status).toBe(404);
    expect(findEstimateSlots).not.toHaveBeenCalled();
  });

  test('VIEWABLE terminal states (accepted/declined/void, not archived) still 409 — viewability runs first, then the terminal gate', async () => {
    for (const status of ['accepted', 'declined', 'void']) {
      currentEstimate = { id: 'est-1', status, expires_at: null, archived_at: null };
      const res = await fetch(`${base}/${TOKEN}/available-slots`);
      expect(res.status).toBe(409);
    }
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });

  test('the estimate SELECT fetches archived_at so the gate can see it', async () => {
    currentEstimate = { id: 'est-1', status: 'sent', expires_at: null, archived_at: null };
    getAvailableSlots.mockResolvedValue({ primary: [], expander: [], metadata: {} });
    const res = await fetch(`${base}/${TOKEN}/available-slots`);
    expect(res.status).toBe(200);
    expect(lastFirstArgs).toContain('archived_at');
  });
});

describe('specific-date browse horizon (parity with reserveSlot)', () => {
  const VIEWABLE = { id: 'est-1', status: 'sent', expires_at: null, archived_at: null };

  test('an explicit date beyond MAX_SLOT_HORIZON_DAYS is rejected without a slots lookup', async () => {
    currentEstimate = VIEWABLE;
    const farFuture = etDateString(addETDays(new Date(), MAX_SLOT_HORIZON_DAYS + 1));
    const res = await fetch(`${base}/${TOKEN}/available-slots?date=${farFuture}`);
    expect(res.status).toBe(400);
    // The page words its "pick a date on or before ..." line from these two fields.
    expect(await res.json()).toEqual({
      error: 'date is beyond the booking horizon',
      lastBookableDate: etDateString(addETDays(new Date(), MAX_SLOT_HORIZON_DAYS)),
      horizonDays: MAX_SLOT_HORIZON_DAYS,
    });
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });

  test('an in-horizon explicit date still pins the lookup to that single day', async () => {
    currentEstimate = VIEWABLE;
    getAvailableSlots.mockResolvedValue({ primary: [], expander: [], metadata: {} });
    const inHorizon = etDateString(addETDays(new Date(), 7));
    const res = await fetch(`${base}/${TOKEN}/available-slots?date=${inHorizon}`);
    expect(res.status).toBe(200);
    expect(getAvailableSlots).toHaveBeenCalledWith('est-1', expect.objectContaining({
      dateFrom: inHorizon,
      dateTo: inHorizon,
    }));
  });

  test('the boundary day (exactly MAX_SLOT_HORIZON_DAYS out) is browsable — reserveSlot uses strict >', async () => {
    currentEstimate = VIEWABLE;
    getAvailableSlots.mockResolvedValue({ primary: [], expander: [], metadata: {} });
    const boundary = etDateString(addETDays(new Date(), MAX_SLOT_HORIZON_DAYS));
    const res = await fetch(`${base}/${TOKEN}/available-slots?date=${boundary}`);
    expect(res.status).toBe(200);
    expect(getAvailableSlots).toHaveBeenCalledWith('est-1', expect.objectContaining({
      dateFrom: boundary,
      dateTo: boundary,
    }));
  });
});

// The slot cache key carries opts.timeOfDay: a free-form value gave every new string its own
// cache entry (a fresh list build per request) and filtered like 'afternoon'.
describe('timeOfDay: only a known value reaches the slot lookup', () => {
  const VIEWABLE = { id: 'est-1', status: 'sent', expires_at: null, archived_at: null };

  test.each([
    ['morning', 'morning'],
    [' Afternoon ', 'afternoon'],
    ['EVENING', 'evening'],
  ])('%j is passed on as %j', async (raw, expected) => {
    currentEstimate = VIEWABLE;
    getAvailableSlots.mockResolvedValue({ primary: [], expander: [], metadata: {} });
    const res = await fetch(`${base}/${TOKEN}/available-slots?timeOfDay=${encodeURIComponent(raw)}`);
    expect(res.status).toBe(200);
    expect(getAvailableSlots).toHaveBeenCalledWith('est-1', expect.objectContaining({ timeOfDay: expected }));
  });

  test.each(['any', 'cache-buster-123', 'night', ''])('%j applies no filter and adds no cache variant', async (raw) => {
    currentEstimate = VIEWABLE;
    getAvailableSlots.mockResolvedValue({ primary: [], expander: [], metadata: {} });
    const res = await fetch(`${base}/${TOKEN}/available-slots?timeOfDay=${encodeURIComponent(raw)}`);
    expect(res.status).toBe(200);
    expect(getAvailableSlots).toHaveBeenCalled();
    for (const [, opts] of getAvailableSlots.mock.calls) expect(opts).not.toHaveProperty('timeOfDay');
  });
});

describe('slot endpoints privacy/cache headers (parity with /:token/data)', () => {
  test.each(['available-slots', 'find-slots'])('%s returns a safe recoverable conflict for catalog failures', async endpoint => {
    currentEstimate = { id: 'est-1', status: 'sent', expires_at: null, archived_at: null };
    const lookup = endpoint === 'available-slots' ? getAvailableSlots : findEstimateSlots;
    lookup.mockRejectedValueOnce(Object.assign(capacityError('catalog_unavailable'), {
      message: 'private catalog query failed', catalogId: 'private-catalog-id',
      provider: 'private-provider', cause: new Error('SELECT private_catalog_column'),
    }));
    const response = await fetch(`${base}/${TOKEN}/${endpoint}`, endpoint === 'find-slots' ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'next week mornings' }),
    } : undefined);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'This time is no longer available. Please choose another appointment.',
      code: 'SLOT_UNAVAILABLE', retry: true,
    });
    expect(response.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(slotReservation.reserveSlot).not.toHaveBeenCalled();
  });

  test('available-slots stamps no-store caching + no-referrer on success and 404 alike', async () => {
    currentEstimate = { id: 'est-1', status: 'sent', expires_at: null, archived_at: null };
    getAvailableSlots.mockResolvedValue({ primary: [], expander: [], metadata: {} });
    const ok = await fetch(`${base}/${TOKEN}/available-slots`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');
    expect(ok.headers.get('pragma')).toBe('no-cache');
    expect(ok.headers.get('referrer-policy')).toBe('no-referrer');

    currentEstimate = null; // unknown token path
    const missing = await fetch(`${base}/${TOKEN}/available-slots`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');
    expect(missing.headers.get('pragma')).toBe('no-cache');
    expect(missing.headers.get('referrer-policy')).toBe('no-referrer');
  });

  test('reserve responses carry the same headers and reservation succeeds for a viewable estimate', async () => {
    currentEstimate = { id: 'est-1', status: 'sent', expires_at: null, archived_at: null };
    slotReservation.reserveSlot.mockResolvedValue({
      scheduledServiceId: 'scheduled-1',
      expiresAt: '2027-05-20T13:15:00.000Z',
    });
    const res = await fetch(`${base}/${TOKEN}/reserve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slotId: '2027-05-20_09-00_tech-1' }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');
    expect(res.headers.get('pragma')).toBe('no-cache');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await res.json()).toEqual(expect.objectContaining({ scheduledServiceId: 'scheduled-1' }));
  });
});

// The money/slot mirror of the accept/send/manual-accept suppression gates
// (codex #3272 r5 P0): while GATE_BERMUDA_SUPPRESSION is off, a persisted
// suppression estimate exposes no availability, takes no reservation, and —
// critically — mints/finalizes no money.
describe('bermuda-suppression money/slot gate', () => {
  const SUPPRESSION_ESTIMATE = {
    id: 'est-supp',
    status: 'sent',
    expires_at: null,
    archived_at: null,
    estimate_data: JSON.stringify({ engineRequest: { options: { bermudaSuppression: true } } }),
  };
  const prevGate = process.env.GATE_BERMUDA_SUPPRESSION;
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_BERMUDA_SUPPRESSION;
    else process.env.GATE_BERMUDA_SUPPRESSION = prevGate;
  });

  test('gate off: slots AND deposit boundaries 409 before availability or money is touched', async () => {
    delete process.env.GATE_BERMUDA_SUPPRESSION;
    currentEstimate = SUPPRESSION_ESTIMATE;
    const slots = await fetch(`${base}/${TOKEN}/available-slots`);
    expect(slots.status).toBe(409);
    expect((await slots.json()).code).toBe('BERMUDA_SUPPRESSION_GATED');
    expect(getAvailableSlots).not.toHaveBeenCalled();

    // The retired deposit-intent VERDICT STUB answers before any estimate
    // load, so it is exempt from the suppression gate by construction —
    // the accept client must always get its 409-with-exemptReason
    // "nothing owed" verdict (a 404 or other shape would block accepts
    // that re-consult after a non-superseding card/hold 409).
    db.mockClear();
    for (const leg of ['deposit-intent', 'deposit-quote', 'deposit-finalize', 'deposit-reset']) {
      const retiredDeposit = await fetch(`${base}/${TOKEN}/${leg}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(retiredDeposit.status).toBe(409);
      expect(await retiredDeposit.json()).toEqual({
        error: 'No deposit is required for this estimate', exemptReason: 'deposits_retired',
      });
    }
    const malformedDeposit = await fetch(`${base}/invalid!token/deposit-intent`, { method: 'POST' });
    expect(malformedDeposit.status).toBe(404);
    expect(await malformedDeposit.json()).toEqual({ error: 'Not found' });
    expect(db).not.toHaveBeenCalled();

    // Money boundary: card-hold-intent (the other deposit routes were
    // REMOVED 2026-08-10 — card-hold is the live money/commitment boundary
    // here). recurring-card-intent carries the SAME guard inserted
    // immediately after the same estimate load (single replace-all site).
    const hold = await fetch(`${base}/${TOKEN}/card-hold-intent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(hold.status).toBe(409);
    expect((await hold.json()).code).toBe('BERMUDA_SUPPRESSION_GATED');
  });

  test('gate on: the suppression gate does not fire on the slot path', async () => {
    process.env.GATE_BERMUDA_SUPPRESSION = 'true';
    currentEstimate = SUPPRESSION_ESTIMATE;
    getAvailableSlots.mockResolvedValue([]);
    const slots = await fetch(`${base}/${TOKEN}/available-slots`);
    expect(slots.status).not.toBe(409);
  });
});

// Same boundaries for a persisted area add-on treatment (GATE_AREA_ADDONS): own code, same 409, nothing touched.
describe('area add-on money/slot gate (GATE_AREA_ADDONS)', () => {
  const ADDON_ESTIMATE = {
    id: 'est-addon',
    status: 'sent',
    expires_at: null,
    archived_at: null,
    estimate_data: JSON.stringify({
      result: { oneTime: { items: [{ service: 'area_addon', addOnKey: 'web_sweep', name: 'Pool Cage, Lanai & Eave Web Sweep', price: 59 }], specItems: [] } },
    }),
  };
  const prevGate = process.env.GATE_AREA_ADDONS;
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_AREA_ADDONS;
    else process.env.GATE_AREA_ADDONS = prevGate;
  });

  test('gate off: availability, card hold and recurring card intent 409 with AREA_ADDONS_GATED', async () => {
    delete process.env.GATE_AREA_ADDONS;
    currentEstimate = ADDON_ESTIMATE;
    const slots = await fetch(`${base}/${TOKEN}/available-slots`);
    expect(slots.status).toBe(409);
    expect((await slots.json()).code).toBe('AREA_ADDONS_GATED');
    expect(getAvailableSlots).not.toHaveBeenCalled();
    for (const leg of ['card-hold-intent', 'recurring-card-intent']) {
      const res = await fetch(`${base}/${TOKEN}/${leg}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('AREA_ADDONS_GATED');
    }
  });

  test('gate on: the add-on gate does not fire on the slot path', async () => {
    process.env.GATE_AREA_ADDONS = 'true';
    currentEstimate = ADDON_ESTIMATE;
    getAvailableSlots.mockResolvedValue([]);
    const slots = await fetch(`${base}/${TOKEN}/available-slots`);
    expect(slots.status).not.toBe(409);
  });
});

// Area add-ons are booked and billed by the one-time accept only: a recurring-mode reserve of an estimate that
// carries one is refused before any hold exists (the matching accept refusal is in the atomicity suite).
describe('area add-ons reserve only in one-time mode (GATE_AREA_ADDONS on)', () => {
  const ADDON_ROW = { service: 'area_addon', addOnKey: 'web_sweep', catalogServiceKey: 'area_addon_web_sweep', name: 'Web Sweep', price: 89 };
  const ONE_TIME_ONLY = {
    id: 'est-addon-ot', status: 'sent', expires_at: null, archived_at: null,
    estimate_data: JSON.stringify({ result: { oneTime: { items: [ADDON_ROW], specItems: [], total: 89 } } }),
  };
  const WITH_RECURRING = {
    id: 'est-addon-rec', status: 'sent', expires_at: null, archived_at: null, monthly_total: 88,
    estimate_data: JSON.stringify({ result: { recurring: { services: [{ name: 'Pest Control', mo: 88 }], monthlyTotal: 88 }, oneTime: { items: [ADDON_ROW], specItems: [], total: 89 } } }),
  };
  const prevGate = process.env.GATE_AREA_ADDONS;
  const reserve = (body) => fetch(`${base}/${TOKEN}/reserve`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slotId: '2030-01-01_09-00_unassigned', ...body }),
  });
  beforeEach(() => { process.env.GATE_AREA_ADDONS = 'true'; });
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_AREA_ADDONS;
    else process.env.GATE_AREA_ADDONS = prevGate;
  });

  test('a recurring-mode reserve of an estimate with an add-on is refused with the office hand-off and holds nothing', async () => {
    currentEstimate = WITH_RECURRING;
    const res = await reserve({ serviceMode: 'recurring' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'This estimate includes add-on treatments that our office schedules with you directly. Please contact our office to finish booking.',
      code: 'AREA_ADDONS_ONE_TIME_ACCEPT_ONLY',
    });
    expect(slotReservation.reserveSlot).not.toHaveBeenCalled();
  });

  test('a structurally one-time estimate (add-ons only) reserves in one-time mode, whatever mode the body asks for', async () => {
    currentEstimate = ONE_TIME_ONLY;
    // The real predicate (estimate-public.js isStructuralOneTimeOnlyEstimate, pinned with real add-on rows in
    // area-addon-flow.test.js) is mocked in this suite.
    require('../routes/estimate-public').isStructuralOneTimeOnlyEstimate.mockReturnValueOnce(true);
    slotReservation.reserveSlot.mockResolvedValue({ scheduledServiceId: 'ss-1', expiresAt: null });
    const res = await reserve({ serviceMode: 'recurring' });
    expect(res.status).toBe(201);
    expect(slotReservation.reserveSlot).toHaveBeenCalledWith(expect.objectContaining({ serviceMode: 'one_time' }));
  });

  test('a mixed estimate reserves when the customer asked for the one-time mode', async () => {
    currentEstimate = WITH_RECURRING;
    slotReservation.reserveSlot.mockResolvedValue({ scheduledServiceId: 'ss-2', expiresAt: null });
    const res = await reserve({ serviceMode: 'one_time' });
    expect(res.status).toBe(201);
    expect(slotReservation.reserveSlot).toHaveBeenCalledWith(expect.objectContaining({ serviceMode: 'one_time' }));
  });

  test('an estimate with no add-on is untouched by the rule', async () => {
    currentEstimate = { id: 'est-plain', status: 'sent', expires_at: null, archived_at: null, monthly_total: 88, estimate_data: JSON.stringify({ result: { recurring: { services: [{ name: 'Pest Control', mo: 88 }], monthlyTotal: 88 } } }) };
    slotReservation.reserveSlot.mockResolvedValue({ scheduledServiceId: 'ss-3', expiresAt: null });
    const res = await reserve({ serviceMode: 'recurring' });
    expect(res.status).toBe(201);
  });
});

// Codex round 11 P1 on #6135: /recurring-card-intent checked the park and the quote gates but not the add-on rule, so an
// add-on estimate with a linked appointment (checkout bypasses /reserve) minted a SetupIntent and saved the customer's card,
// and only then did the accept refuse. The same refusal now comes first, before any Stripe work.
// A customer's own plan quote that staff changed (the one-time option or invoice billing on): its accept refuses it
// (estimate-public.js), so no route here holds a time or asks for a card. Each answers the accept's own 409, on the first
// read and on every locked or post-Stripe re-read, and the page shows its refused-quote banner (codex pre-push P1 x4).
describe('a plan quote that staff changed takes no time and no card (codex pre-push P1 x4)', () => {
  const { staffChangedQuoteRefusal } = require('../services/cancellation-resolution/restart');
  const planQuote = (overrides = {}) => ({
    id: 'est-plan-q', token: TOKEN, status: 'sent', expires_at: null, archived_at: null, monthly_total: 88, customer_id: 'cust-1',
    source: 'plan_start', show_one_time_option: false, bill_by_invoice: false,
    estimate_data: JSON.stringify({ result: { recurring: { services: [{ name: 'Pest Control', mo: 88 }], monthlyTotal: 88 } } }),
    ...overrides,
  });
  const post = (leg, body = {}) => fetch(`${base}/${TOKEN}/${leg}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const expected = (row) => {
    const refusal = staffChangedQuoteRefusal(row);
    return { error: refusal.message, code: refusal.code };
  };
  let spies = [];
  beforeEach(() => {
    const recurring = require('../services/recurring-card-on-file');
    spies = [
      jest.spyOn(recurring, 'createRecurringCardSetupIntentForEstimate').mockResolvedValue({ clientSecret: 'cs', setupIntentId: 'seti_new' }),
      jest.spyOn(recurring, 'replaceRecurringCardIntent').mockResolvedValue({ ok: true, intent: { clientSecret: 'cs', setupIntentId: 'seti_new' } }),
    ];
    require('../routes/estimate-public').retireOrDenyDroppedCapture.mockClear();
    require('../services/estimate-card-holds').createCardHoldSetupIntentForEstimate.mockClear();
  });
  afterEach(() => spies.forEach((spy) => spy.mockRestore()));
  const minted = () => [
    require('../services/recurring-card-on-file').createRecurringCardSetupIntentForEstimate,
    require('../services/recurring-card-on-file').replaceRecurringCardIntent,
    require('../services/estimate-card-holds').createCardHoldSetupIntentForEstimate,
  ];

  test.each([
    ['plan_start', 'bill_by_invoice'], ['plan_start', 'show_one_time_option'],
    ['plan_restart', 'bill_by_invoice'], ['plan_restart', 'show_one_time_option'],
  ])('a %s quote with %s on: both card steps answer the accept\'s 409 and mint nothing', async (source, column) => {
    currentEstimate = planQuote({ source, [column]: true });
    for (const [leg, body] of [['card-hold-intent', { serviceMode: 'one_time' }], ['recurring-card-intent', {}]]) {
      const res = await post(leg, body);
      expect([leg, res.status]).toEqual([leg, 409]);
      expect(await res.json()).toEqual(expected(currentEstimate));
    }
    for (const fn of minted()) expect(fn).not.toHaveBeenCalled();
    expect(require('../routes/estimate-public').retireOrDenyDroppedCapture).not.toHaveBeenCalled();
  });

  test('a replace request retires the capture it names first: the page drops it on this answer', async () => {
    currentEstimate = planQuote({ bill_by_invoice: true });
    const res = await post('recurring-card-intent', { replaceSetupIntentId: ' seti_old ' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expected(currentEstimate));
    expect(require('../routes/estimate-public').retireOrDenyDroppedCapture).toHaveBeenCalledWith(expect.objectContaining({ id: 'est-plan-q' }), 'seti_old');
    for (const fn of minted()) expect(fn).not.toHaveBeenCalled();
  });

  test('a plan quote with both options off, and a staff estimate with one on, are not refused by the rule', async () => {
    for (const row of [planQuote(), planQuote({ source: 'admin', bill_by_invoice: true })]) {
      currentEstimate = row;
      const res = await post('recurring-card-intent', {});
      const body = await res.json();
      expect(['PLAN_START_STATE_CHANGED', 'RESTART_STATE_CHANGED']).not.toContain(body.code);
    }
  });

  test('order: after the park decision, before every policy answer and any Stripe work (both routes)', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'estimate-slots-public.js'), 'utf8');
    const routes = [
      src.slice(src.indexOf("router.post('/:token/card-hold-intent'"), src.indexOf("router.post('/:token/recurring-card-intent'")),
      src.slice(src.indexOf("router.post('/:token/recurring-card-intent'"), src.indexOf("router.delete('/:token/reserve/:scheduledServiceId'")),
    ];
    for (const route of routes) {
      const at = route.indexOf('await refuseStaffChangedQuoteIntent(res, estimate');
      expect(at).toBeGreaterThan(route.indexOf('contactReviewState(estimate, { estData, quoteRequirement })'));
      expect(at).toBeLessThan(route.indexOf('sendRecheckedIntentResponse('));
    }
  });

  const HOLD = '11111111-1111-4111-8111-111111111111';
  const TRX = { isTransaction: true, raw: jest.fn(async () => ({})) }; // raw: the SAVEPOINT statements
  const { estimatePublicBlockingState } = require('../routes/estimate-public');
  const internals = () => require('../routes/estimate-slots-public')._internals;

  test.each(['bill_by_invoice', 'show_one_time_option'])('with %s on, every slot route refuses it on the first read: slot list, date search, reserve, extend', async (column) => {
    slotReservation.extendReservation.mockClear();
    currentEstimate = planQuote({ [column]: true });
    for (const [label, call] of [
      ['available-slots', () => fetch(`${base}/${TOKEN}/available-slots`)],
      ['find-slots', () => post('find-slots', { query: 'next week please' })],
      ['reserve', () => post('reserve', { slotId: '2030-01-01_09-00_unassigned' })],
      ['extend', () => fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' })],
    ]) {
      const res = await call();
      expect([label, res.status]).toEqual([label, 409]);
      expect([label, await res.json()]).toEqual([label, expected(currentEstimate)]);
    }
    expect(getAvailableSlots).not.toHaveBeenCalled();
    expect(findEstimateSlots).not.toHaveBeenCalled();
    expect(slotReservation.reserveSlot).not.toHaveBeenCalled();
    expect(slotReservation.extendReservation).not.toHaveBeenCalled();
    // The projected first read carries the fields the rule reads.
    for (const cols of firstArgsHistory) expect(cols).toEqual(expect.arrayContaining(['source', 'bill_by_invoice', 'show_one_time_option']));
    expect(firstArgsHistory.length).toBeGreaterThan(0);
  });

  test('the texting AI\'s slot gate offers no time for it; a clean plan quote passes the gate', async () => {
    const { slotBrowseRefusal, offerableEstimateSlots } = internals();
    const changed = planQuote({ bill_by_invoice: true });
    await expect(slotBrowseRefusal(changed)).resolves.toEqual({ status: 409, body: expected(changed) });
    await expect(slotBrowseRefusal(planQuote())).resolves.toBeNull();
    currentEstimate = changed;
    const acceptance = require('../routes/estimate-public').resolveEstimateAcceptance;
    acceptance.mockClear();
    await expect(offerableEstimateSlots('est-plan-q', 'cust-1')).resolves.toBeNull();
    expect(acceptance).not.toHaveBeenCalled();
  });

  test('the locked reserve and extend rows refuse it too, an extend\'s busy skip included', async () => {
    currentEstimate = planQuote();
    const changed = planQuote({ show_one_time_option: true });
    let reserveRefusal;
    slotReservation.reserveSlot.mockImplementationOnce(async (args) => {
      reserveRefusal = await args.revalidateEstimate(changed, TRX, { date: '2030-01-01' });
      const err = new Error('estimate cannot be self-booked'); err.code = 'ESTIMATE_NO_BOOKING'; err.response = reserveRefusal; throw err;
    });
    const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
    expect(reserved.status).toBe(409);
    expect(await reserved.json()).toEqual(expected(changed));
    expect(reserveRefusal).toEqual({ status: 409, body: expected(changed) });
    let extendPredicate;
    slotReservation.extendReservation.mockImplementationOnce(async (args) => { extendPredicate = args.revalidateEstimate; return { scheduledServiceId: HOLD, expiresAt: null }; });
    expect((await fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' })).status).toBe(200);
    await expect(extendPredicate(changed, TRX)).resolves.toEqual({ status: 409, body: expected(changed) });
    // A briefly held customer row skips only the park decision on an extend: the plan-quote rule reads the row alone.
    const busy = () => estimatePublicBlockingState.mockRejectedValueOnce(Object.assign(new Error('could not obtain lock'), { code: '55P03' }));
    busy();
    await expect(extendPredicate(changed, TRX)).resolves.toEqual({ status: 409, body: expected(changed) });
    busy();
    await expect(extendPredicate(planQuote(), TRX)).resolves.toBeNull();
    // A reserve keeps its retryable busy answer.
    busy();
    await expect(internals().lockedContactReviewRefusal(changed, TRX)).resolves.toMatchObject({ status: 409, body: { code: 'CUSTOMER_BUSY_RETRY' } });
  });

  test('a change that lands while Stripe mints: the post-Stripe re-read refuses it, so no client secret leaves the server', async () => {
    const holds = require('../services/estimate-card-holds');
    holds.resolveCardHoldPolicy.mockReturnValue({ required: true, enforced: true, noShowFeeAmount: 49, cancelWindowHours: 24 });
    try {
      currentEstimate = planQuote();
      holds.createCardHoldSetupIntentForEstimate.mockImplementationOnce(async () => {
        currentEstimate = planQuote({ bill_by_invoice: true }); // the staff write commits during the mint
        return { clientSecret: 'cs_SECRET', setupIntentId: 'seti_1', noShowFeeAmount: 49, cancelWindowHours: 24 };
      });
      const res = await post('card-hold-intent', {});
      const text = await res.text();
      expect(res.status).toBe(409);
      expect(text).not.toContain('cs_SECRET');
      expect(JSON.parse(text)).toEqual(expected(currentEstimate));
      expect(holds.createCardHoldSetupIntentForEstimate).toHaveBeenCalledTimes(1);
      // The recurring route's exit runs the same re-read, and retires its minted intent first (pinned above by source).
      await expect(internals().postMintRefusal({ id: 'est-plan-q' }, { requestedServiceMode: '' })).resolves.toEqual({ status: 409, body: expected(currentEstimate) });
      // Control: still clean at the re-read -> the secret is returned.
      currentEstimate = planQuote();
      holds.createCardHoldSetupIntentForEstimate.mockResolvedValueOnce({ clientSecret: 'cs_SECRET', setupIntentId: 'seti_2', noShowFeeAmount: 49, cancelWindowHours: 24 });
      const ok = await post('card-hold-intent', {});
      expect(ok.status).toBe(200);
      expect((await ok.json()).clientSecret).toBe('cs_SECRET');
    } finally {
      holds.resolveCardHoldPolicy.mockReset();
    }
  });

  test('a hold extension acts on no card: a body naming one makes no Stripe call, first read or locked row (codex pre-push P0)', async () => {
    // The extend answers before it validates the hold, so it must never write to Stripe (an unknown or foreign hold id
    // gets the same estimate-level answer). A refused plan quote's capture is retired by its setup_intent.succeeded
    // webhook instead (stripe-webhook.js).
    const { retireOrDenyDroppedCapture } = require('../routes/estimate-public');
    retireOrDenyDroppedCapture.mockClear();
    const extend = () => fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recurringCardSetupIntentId: 'seti_captured' }),
    });
    currentEstimate = planQuote({ bill_by_invoice: true });
    const pre = await extend();
    expect(pre.status).toBe(409);
    expect(await pre.json()).toEqual(expected(currentEstimate));
    currentEstimate = planQuote();
    slotReservation.extendReservation.mockImplementationOnce(async (args) => {
      const refusal = await args.revalidateEstimate(planQuote({ show_one_time_option: true }), TRX);
      const err = new Error('estimate cannot be self-booked'); err.code = 'ESTIMATE_NO_BOOKING'; err.response = refusal; throw err;
    });
    expect((await extend()).status).toBe(409);
    expect(retireOrDenyDroppedCapture).not.toHaveBeenCalled();
  });

  test('order: the blocking state answers first (as in the accept), then the plan-quote rule', async () => {
    const { slotBlockingRefusal } = internals();
    const changed = planQuote({ show_one_time_option: true });
    estimatePublicBlockingState.mockResolvedValueOnce({ state: 'quote_required' });
    await expect(slotBlockingRefusal(changed, {})).resolves.toEqual({ status: 409, body: { error: 'Estimate is no longer active' } });
    await expect(slotBlockingRefusal(changed, {})).resolves.toEqual({ status: 409, body: expected(changed) });
  });
});

describe('area add-ons: a recurring-mode card intent mints nothing (GATE_AREA_ADDONS on)', () => {
  const ADDON_ROW = { service: 'area_addon', addOnKey: 'web_sweep', catalogServiceKey: 'area_addon_web_sweep', name: 'Web Sweep', price: 89 };
  const WITH_RECURRING = {
    id: 'est-addon-rec', token: TOKEN, status: 'sent', expires_at: null, archived_at: null, monthly_total: 88, customer_id: 'cust-1',
    estimate_data: JSON.stringify({ result: { recurring: { services: [{ name: 'Pest Control', mo: 88 }], monthlyTotal: 88 }, oneTime: { items: [ADDON_ROW], specItems: [], total: 89 } } }),
  };
  const prevGate = process.env.GATE_AREA_ADDONS;
  const post = (leg, body = {}) => fetch(`${base}/${TOKEN}/${leg}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const REFUSAL = {
    error: 'This estimate includes add-on treatments that our office schedules with you directly. Please contact our office to finish booking.',
    code: 'AREA_ADDONS_ONE_TIME_ACCEPT_ONLY',
  };
  const stripeObjects = () => {
    const { createRecurringCardSetupIntentForEstimate, replaceRecurringCardIntent } = require('../services/recurring-card-on-file');
    return [createRecurringCardSetupIntentForEstimate, replaceRecurringCardIntent];
  };
  let spies = [];
  beforeEach(() => {
    process.env.GATE_AREA_ADDONS = 'true';
    const recurring = require('../services/recurring-card-on-file');
    spies = [
      jest.spyOn(recurring, 'createRecurringCardSetupIntentForEstimate').mockResolvedValue({ clientSecret: 'cs', setupIntentId: 'seti_new' }),
      jest.spyOn(recurring, 'replaceRecurringCardIntent').mockResolvedValue({ ok: true, intent: { clientSecret: 'cs', setupIntentId: 'seti_new' } }),
    ];
  });
  afterEach(() => {
    spies.forEach((spy) => spy.mockRestore());
    if (prevGate === undefined) delete process.env.GATE_AREA_ADDONS;
    else process.env.GATE_AREA_ADDONS = prevGate;
  });

  test('a recurring-mode request for an add-on estimate answers the one-time-only 409 and creates or replaces no intent', async () => {
    currentEstimate = WITH_RECURRING;
    for (const body of [{}, { serviceMode: 'recurring' }, { replaceSetupIntentId: 'seti_old' }]) {
      const res = await post('recurring-card-intent', body);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(REFUSAL);
    }
    for (const fn of stripeObjects()) expect(fn).not.toHaveBeenCalled();
  });

  // Codex round 22 (two P0): the estimate can gain an add-on, or the gate can turn off, after the route's first read.
  describe('the add-on rules are re-judged on the freshly read row (locked reserve row, post-mint reload)', () => {
    const { lockedAreaAddOnRuleRefusal } = require('../routes/estimate-slots-public')._internals;
    test('a recurring-mode request for a row that now carries an add-on is refused; one-time mode and a plain row are not', () => {
      expect(lockedAreaAddOnRuleRefusal(WITH_RECURRING, 'recurring')).toEqual({ status: 409, body: REFUSAL });
      expect(lockedAreaAddOnRuleRefusal(WITH_RECURRING, '')).toEqual({ status: 409, body: REFUSAL });
      expect(lockedAreaAddOnRuleRefusal(WITH_RECURRING, 'one_time')).toBeNull();
      expect(lockedAreaAddOnRuleRefusal({ ...WITH_RECURRING, estimate_data: JSON.stringify({ result: { recurring: { services: [{ name: 'Pest Control', mo: 88 }] } } }) }, 'recurring')).toBeNull();
      // the card-hold route passes no mode: only the gate is judged
      expect(lockedAreaAddOnRuleRefusal(WITH_RECURRING, undefined)).toBeNull();
    });
    test('the gate turned off: every mode is refused with the gated code', () => {
      process.env.GATE_AREA_ADDONS = 'false';
      for (const mode of ['one_time', 'recurring', undefined]) {
        expect(lockedAreaAddOnRuleRefusal(WITH_RECURRING, mode)).toMatchObject({ status: 409, body: { code: 'AREA_ADDONS_GATED' } });
      }
    });
    test('source: the reserve callback and the post-mint recheck both ask it; the recurring success exit passes the requested mode', () => {
      const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'estimate-slots-public.js'), 'utf8');
      const callback = src.slice(src.indexOf('revalidateEstimate: async (row, trx, { date } = {}) => {'));
      expect(callback.slice(0, 900)).toContain('|| lockedAreaAddOnRuleRefusal(row, requestedServiceMode)');
      const recheck = src.slice(src.indexOf('async function postMintRefusal('), src.indexOf('async function refuseParkedRecurringIntent('));
      expect(recheck).toContain('|| lockedAreaAddOnRuleRefusal(row, requestedServiceMode)');
      expect(src).toContain("{ retireSetupIntentId: intent.setupIntentId, requestedServiceMode: req.body?.serviceMode ?? '' }");
      // Codex round 35: every projected estimate read of this router carries pricing_authority (the gates read the authoritative result).
      expect(src).toMatch(/const SLOT_ESTIMATE_COLUMNS = \[[^\]]*'pricing_authority'/);
      // Codex round 34: the card-hold success exit passes the requested mode too (an estimate revised into a recurring plan
      // with an add-on while the intent was minted).
      const cardHold = src.slice(src.indexOf("router.post('/:token/card-hold-intent'"), src.indexOf("router.post('/:token/recurring-card-intent'"));
      expect(cardHold).toContain("}, { requestedServiceMode: req.body?.serviceMode ?? '' });");
    });
  });

  test('a stale intent the tab submits for replacement is retired, as every other exempt answer does', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'estimate-slots-public.js'), 'utf8');
    const route = src.slice(src.indexOf("router.post('/:token/recurring-card-intent'"), src.indexOf("router.delete('/:token/reserve/:scheduledServiceId'"));
    const refusal = route.indexOf('recurringAreaAddOnRefusalBody(estimate,');
    expect(refusal).toBeGreaterThan(route.indexOf('const serviceMode = resolveSlotServiceMode('));
    // Before the contact check, the policy, the replace and the mint: nothing reaches Stripe first.
    for (const later of ['resolveRecurringCardPolicyForEstimate', 'replaceRecurringCardIntent({', 'createRecurringCardSetupIntentForEstimate(estimate)']) {
      expect(route.indexOf(later)).toBeGreaterThan(refusal);
    }
    expect(route.slice(refusal, refusal + 500)).toContain('{ retireSetupIntentId: replaceSetupIntentId }');
  });

  test('a one-time-mode request is not refused by the rule, and an estimate with no add-on is untouched by it', async () => {
    currentEstimate = WITH_RECURRING;
    const oneTime = await post('recurring-card-intent', { serviceMode: 'one_time' });
    expect(await oneTime.json()).not.toEqual(REFUSAL);
    currentEstimate = { ...WITH_RECURRING, estimate_data: JSON.stringify({ result: { recurring: { services: [{ name: 'Pest Control', mo: 88 }], monthlyTotal: 88 } } }) };
    const plain = await post('recurring-card-intent', {});
    expect(await plain.json()).not.toEqual(REFUSAL);
  });

  test('card-hold-intent is unreachable for a recurring-mode add-on estimate: the policy owes no hold before any intent is created', async () => {
    const { createCardHoldSetupIntentForEstimate, resolveCardHoldPolicy } = require('../services/estimate-card-holds');
    resolveCardHoldPolicy.mockImplementation(({ treatAsOneTime }) => (treatAsOneTime ? { required: true } : { enforced: true, required: false, exemptReason: 'recurring' }));
    createCardHoldSetupIntentForEstimate.mockClear();
    currentEstimate = WITH_RECURRING;
    const res = await post('card-hold-intent', {});
    expect(res.status).toBe(409);
    expect((await res.json()).exemptReason).toBe('recurring');
    expect(createCardHoldSetupIntentForEstimate).not.toHaveBeenCalled();
    resolveCardHoldPolicy.mockReset();
    createCardHoldSetupIntentForEstimate.mockReset();
  });
});

// Codex round 11 P1 on #6135: the reserve read a customer's add-on history without that customer's booking fence.
describe('the reserve fences the customer before it reads the add-on history', () => {
  const limits = require('../services/area-addon-limits');
  const { lockedAreaAddOnLimitRefusal } = require('../routes/estimate-slots-public')._internals;
  const ROW = { id: 'est-1', customer_id: 'cust-1', customer_phone: null };
  afterEach(() => jest.restoreAllMocks());

  test('the recheck is asked to fence the named customer and the found one, with the transaction\'s own non-blocking take', async () => {
    const refusal = jest.spyOn(limits, 'areaAddOnLimitRefusal').mockResolvedValue(null);
    const fence = jest.spyOn(limits, 'fenceCustomerBookings').mockResolvedValue(undefined);
    const trx = { isTransaction: true };
    expect(await lockedAreaAddOnLimitRefusal(ROW, trx, '2030-01-01')).toBeNull();
    const options = refusal.mock.calls[0][1];
    expect(refusal.mock.calls[0][0]).toBe(trx);
    expect(options).toMatchObject({ estimate: ROW, appliedOn: '2030-01-01', fenceNamed: true });
    await options.fenceCustomer('cust-1');
    expect(fence).toHaveBeenCalledWith(trx, 'cust-1');
  });

  test('a busy account is the existing retryable 409 with nothing reserved; a limit refusal passes through; any other failure is thrown', async () => {
    const busy = Object.assign(new Error('busy'), { status: 409, code: 'CUSTOMER_BUSY_RETRY' });
    jest.spyOn(limits, 'areaAddOnLimitRefusal').mockRejectedValueOnce(busy);
    expect(await lockedAreaAddOnLimitRefusal(ROW, {}, '2030-01-01')).toEqual({
      status: 409,
      body: { error: 'This account is being updated right now \u2014 please retry your acceptance in a moment.', code: 'CUSTOMER_BUSY_RETRY' },
    });
    const limitRefusal = { status: 409, body: { error: 'x', code: 'AREA_ADDON_YEARLY_LIMIT_REACHED' } };
    jest.spyOn(limits, 'areaAddOnLimitRefusal').mockResolvedValueOnce(limitRefusal);
    expect(await lockedAreaAddOnLimitRefusal(ROW, {}, '2030-01-01')).toBe(limitRefusal);
    jest.spyOn(limits, 'areaAddOnLimitRefusal').mockRejectedValueOnce(new Error('boom'));
    await expect(lockedAreaAddOnLimitRefusal(ROW, {}, '2030-01-01')).rejects.toThrow('boom');
  });
});

describe('B18 park: a parked estimate (its phone belongs to another customer) cannot browse, reserve, extend or capture a card', () => {
  const { estimatePublicBlockingState } = require('../routes/estimate-public');
  const { createCardHoldSetupIntentForEstimate, resolveCardHoldPolicy } = require('../services/estimate-card-holds');
  const PARKED_ESTIMATE = { id: 'est-parked', token: TOKEN, status: 'sent', expires_at: null, archived_at: null, customer_id: null, customer_phone: '(941) 555-0123', estimate_data: {} };
  const PARKED = { state: 'contact_review', rejectedCustomerId: 'cust-bob' };
  const post = (leg, body = {}) => fetch(`${base}/${TOKEN}/${leg}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  test.each(['card-hold-intent', 'recurring-card-intent'])('%s refuses with the coded park 409 before any intent or policy work', async (leg) => {
    currentEstimate = PARKED_ESTIMATE;
    estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
    const res = await post(leg);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW', reviewBeforeBooking: true, reason: 'contact_review' });
    expect(createCardHoldSetupIntentForEstimate).not.toHaveBeenCalled();
    expect(resolveCardHoldPolicy).not.toHaveBeenCalled();
    // The helper gets the estimate row (phone/email/address columns included) and the resolved estimate data.
    expect(estimatePublicBlockingState).toHaveBeenCalledWith(PARKED_ESTIMATE, expect.objectContaining({ estData: expect.anything() }));
  });

  test('reserve hands the service a locked-row predicate (trenching review, then contact_review) and maps its refusal to the SAME 409 the route check returns', async () => {
    currentEstimate = PARKED_ESTIMATE;
    // The route's own pre-transaction check passes (the estimate was not parked yet) ...
    estimatePublicBlockingState.mockResolvedValueOnce(null);
    // ... then the locked row inside the service says contact_review.
    slotReservation.reserveSlot.mockImplementationOnce(async (args) => {
      const refusal = await args.revalidateEstimate({ ...PARKED_ESTIMATE, estimate_data: {} });
      const err = new Error('estimate cannot be self-booked');
      err.code = 'ESTIMATE_NO_BOOKING';
      err.response = refusal;
      throw err;
    });
    estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
    const res = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW', reviewBeforeBooking: true, reason: 'contact_review' });
    expect(slotReservation.reserveSlot).toHaveBeenCalledWith(expect.objectContaining({ estimateId: 'est-parked', revalidateEstimate: expect.any(Function) }));
  });

  test('the reserve predicate carries the trenching refusal (from the one helper) and passes a clean row', async () => {
    currentEstimate = PARKED_ESTIMATE;
    let predicate;
    slotReservation.reserveSlot.mockImplementationOnce(async (args) => { predicate = args.revalidateEstimate; return { scheduledServiceId: 'ss-1', expiresAt: null }; });
    const ok = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
    expect(ok.status).toBe(201);
    estimatePublicBlockingState.mockResolvedValue(null);
    await expect(predicate({ ...PARKED_ESTIMATE, estimate_data: {} })).resolves.toBeNull();
    estimatePublicBlockingState.mockResolvedValueOnce({ state: 'termite_trenching_review' });
    await expect(predicate({ ...PARKED_ESTIMATE, estimate_data: {} })).resolves.toMatchObject({ status: 409, body: { reason: 'termite_trenching_review' } });
  });

  describe('trenching review is decided by the ONE blocking-state call on every slot route, byte-identical to main for a trenching-only estimate', () => {
    const TRENCH = { state: 'termite_trenching_review' };
    const TRENCH_BROWSE = {
      primary: [], expander: [], availableSlots: [], summary: null, reviewBeforeBooking: true,
      message: 'A Waves specialist will confirm your termite trenching treatment path and schedule your visit.',
    };
    const TRENCH_409 = {
      error: 'A Waves specialist will confirm your termite trenching treatment path and schedule your visit \u2014 this quote can\u2019t be booked online.',
      reviewBeforeBooking: true, reason: 'termite_trenching_review',
    };
    const HOLD = '11111111-1111-4111-8111-111111111111';
    afterEach(() => estimatePublicBlockingState.mockResolvedValue(null));

    test('trenching-only: available-slots / find-slots 200 shape, reserve / extend 409 body, locked predicates - exactly the bodies main answers', async () => {
      const { refuseParkedWrite } = require('../routes/estimate-public');
      refuseParkedWrite.mockClear();
      currentEstimate = PARKED_ESTIMATE;
      estimatePublicBlockingState.mockResolvedValue(TRENCH);
      process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test';
      const browse = await fetch(`${base}/${TOKEN}/available-slots`);
      expect(browse.status).toBe(200);
      expect(await browse.json()).toEqual(TRENCH_BROWSE);
      const found = await post('find-slots', { query: 'next week please' });
      if (found.status === 200) expect(await found.json()).toEqual(TRENCH_BROWSE);
      const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
      expect(reserved.status).toBe(409);
      expect(await reserved.json()).toEqual(TRENCH_409);
      const extended = await fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' });
      expect(extended.status).toBe(409);
      expect(await extended.json()).toEqual(TRENCH_409);
      expect(slotReservation.reserveSlot).not.toHaveBeenCalled();
      expect(refuseParkedWrite).not.toHaveBeenCalled(); // no park side effects for a non-contact state
      const { lockedContactReviewRefusal } = require('../routes/estimate-slots-public')._internals;
      await expect(lockedContactReviewRefusal({ ...PARKED_ESTIMATE, estimate_data: {} }, { isTransaction: true, raw: async () => ({}) })).resolves.toEqual({ status: 409, body: TRENCH_409 });
    });

    test('quote-required AND trenching: quote_required wins on every route (the inline trenching shortcut no longer runs ahead of it)', async () => {
      currentEstimate = PARKED_ESTIMATE;
      estimatePublicBlockingState.mockResolvedValue({ state: 'quote_required' });
      const INACTIVE = { error: 'Estimate is no longer active' };
      const browse = await fetch(`${base}/${TOKEN}/available-slots`);
      expect(browse.status).toBe(409);
      expect(await browse.json()).toEqual(INACTIVE);
      const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
      expect(reserved.status).toBe(409);
      expect(await reserved.json()).toEqual(INACTIVE);
      const extended = await fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' });
      expect(extended.status).toBe(409);
      expect(await extended.json()).toEqual(INACTIVE);
      const found = await post('find-slots', { query: 'next week please' });
      if (found.status === 409) expect(await found.json()).toEqual(INACTIVE);
      // Even with the (mocked) legacy predicate saying trenching: the route no longer consults it.
      require('../routes/estimate-public').estimateTrenchingReviewRequired.mockReturnValue(true);
      try {
        const again = await fetch(`${base}/${TOKEN}/available-slots`);
        expect(again.status).toBe(409);
        expect(await again.json()).toEqual(INACTIVE);
      } finally { require('../routes/estimate-public').estimateTrenchingReviewRequired.mockReturnValue(false); }
    });
  });

  describe('a replace-payment-method request on the park path retires the submitted intent first', () => {
    const { retireOrDenyDroppedCapture } = require('../routes/estimate-public');
    beforeEach(() => { retireOrDenyDroppedCapture.mockClear(); retireOrDenyDroppedCapture.mockResolvedValue(undefined); });

    test('retires replaceSetupIntentId (trimmed, for THIS estimate) BEFORE the 409', async () => {
      currentEstimate = PARKED_ESTIMATE;
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      const res = await post('recurring-card-intent', { replaceSetupIntentId: ' seti_old ' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW' });
      expect(retireOrDenyDroppedCapture).toHaveBeenCalledTimes(1);
      expect(retireOrDenyDroppedCapture).toHaveBeenCalledWith(PARKED_ESTIMATE, 'seti_old');
    });

    test('Stripe cannot confirm: the existing 503, never the 409 (the client keeps nothing it cannot retry)', async () => {
      currentEstimate = PARKED_ESTIMATE;
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      retireOrDenyDroppedCapture.mockRejectedValueOnce(Object.assign(new Error('We could not update your payment terms just now. Please try again in a moment.'), { code: 'RECURRING_CARD_RETIRE_FAILED' }));
      const res = await post('recurring-card-intent', { replaceSetupIntentId: 'seti_old' });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'RECURRING_CARD_RETIRE_FAILED' });
    });

    test('no replace intent = no Stripe call; /card-hold-intent has no equivalent field, so it never retires one', async () => {
      currentEstimate = PARKED_ESTIMATE;
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      expect((await post('recurring-card-intent', {})).status).toBe(409);
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      expect((await post('card-hold-intent', { replaceSetupIntentId: 'seti_old' })).status).toBe(409);
      expect(retireOrDenyDroppedCapture).not.toHaveBeenCalled();
    });
  });

  describe('the reserve / extend locked callback reads the phone candidate on the reservation transaction, FOR SHARE NOWAIT', () => {
    const TRX = { isTransaction: true, raw: jest.fn(async () => ({})) }; // raw: the SAVEPOINT statements
    const lockedRow = { ...PARKED_ESTIMATE, estimate_data: {} };
    const capture = async () => {
      let predicate;
      currentEstimate = PARKED_ESTIMATE;
      estimatePublicBlockingState.mockResolvedValueOnce(null);
      slotReservation.reserveSlot.mockImplementationOnce(async (args) => { predicate = args.revalidateEstimate; return { scheduledServiceId: 'ss-1', expiresAt: null }; });
      await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
      return predicate;
    };

    test('the helper gets the reservation transaction and the lock flag; a candidate edited to contradict refuses', async () => {
      const predicate = await capture();
      estimatePublicBlockingState.mockClear();
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      await expect(predicate(lockedRow, TRX)).resolves.toMatchObject({ status: 409, body: { code: 'ACCEPT_NEEDS_OFFICE_REVIEW' } });
      expect(estimatePublicBlockingState).toHaveBeenCalledWith(lockedRow, expect.objectContaining({ database: TRX, lock: true }));
      estimatePublicBlockingState.mockResolvedValueOnce(null);
      await expect(predicate(lockedRow, TRX)).resolves.toBeNull();
    });

    test('a customer row another writer holds right now (55P03) is the accept\'s existing retryable refusal, not a wait and not a pass', async () => {
      const predicate = await capture();
      TRX.raw.mockClear();
      estimatePublicBlockingState.mockRejectedValueOnce(Object.assign(new Error('could not obtain lock'), { code: '55P03' }));
      await expect(predicate(lockedRow, TRX)).resolves.toMatchObject({ status: 409, body: { code: 'CUSTOMER_BUSY_RETRY' } });
      // The locked read ran in a SAVEPOINT that was rolled back to (waves-db 5b), so the outer transaction survives.
      const statements = TRX.raw.mock.calls.map((c) => String(c[0]));
      expect(statements[0]).toMatch(/^SAVEPOINT scope_/);
      expect(statements.some((q) => /^ROLLBACK TO SAVEPOINT scope_/.test(q))).toBe(true);
      // Any other failure still propagates (the route's own 500).
      estimatePublicBlockingState.mockRejectedValueOnce(new Error('db down'));
      await expect(predicate(lockedRow, TRX)).rejects.toThrow('db down');
    });
  });

  describe('every public WRITE path refuses a parked estimate through the ONE function (office alert + hold release); reads do not', () => {
    const { refuseParkedWrite } = require('../routes/estimate-public');
    beforeEach(() => refuseParkedWrite.mockClear());

    test.each([
      ['card-hold-intent', 'card-hold-intent', {}],
      ['recurring-card-intent', 'recurring-card-intent', {}],
      ['reserve (pre-transaction check)', 'reserve', { slotId: '2030-01-01_09-00_unassigned' }],
    ])('%s', async (_label, leg, body) => {
      currentEstimate = PARKED_ESTIMATE;
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      const res = await post(leg, body);
      expect(res.status).toBe(409);
      expect(refuseParkedWrite).toHaveBeenCalledTimes(1);
      expect(refuseParkedWrite).toHaveBeenCalledWith(PARKED_ESTIMATE, 'cust-bob');
    });

    test('reserve (locked row inside the service) and extend (pre-transaction and locked) too - the side effects run after the transaction, in the route', async () => {
      currentEstimate = PARKED_ESTIMATE;
      estimatePublicBlockingState.mockResolvedValueOnce(null);
      slotReservation.reserveSlot.mockImplementationOnce(async (args) => {
        const refusal = await args.revalidateEstimate({ ...PARKED_ESTIMATE, estimate_data: {} }, { isTransaction: true, raw: async () => ({}) });
        const err = new Error('estimate cannot be self-booked'); err.code = 'ESTIMATE_NO_BOOKING'; err.response = refusal; throw err;
      });
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      expect((await post('reserve', { slotId: '2030-01-01_09-00_unassigned' })).status).toBe(409);
      expect(refuseParkedWrite).toHaveBeenCalledTimes(1);
      refuseParkedWrite.mockClear();
      // extend, pre-transaction read
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      const pre = await fetch(`${base}/${TOKEN}/reserve/11111111-1111-4111-8111-111111111111/extend`, { method: 'POST' });
      expect(pre.status).toBe(409);
      expect(refuseParkedWrite).toHaveBeenCalledTimes(1);
      refuseParkedWrite.mockClear();
      // extend, locked row
      estimatePublicBlockingState.mockResolvedValueOnce(null);
      slotReservation.extendReservation.mockImplementationOnce(async (args) => {
        const refusal = await args.revalidateEstimate({ ...PARKED_ESTIMATE, estimate_data: {} }, { isTransaction: true, raw: async () => ({}) });
        const err = new Error('estimate cannot be self-booked'); err.code = 'ESTIMATE_NO_BOOKING'; err.response = refusal; throw err;
      });
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      expect((await fetch(`${base}/${TOKEN}/reserve/11111111-1111-4111-8111-111111111111/extend`, { method: 'POST' })).status).toBe(409);
      expect(refuseParkedWrite).toHaveBeenCalledTimes(1);
    });

    test('the slot READS and the scheduler gate never run the side effects', async () => {
      currentEstimate = PARKED_ESTIMATE;
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      await fetch(`${base}/${TOKEN}/available-slots`);
      expect(refuseParkedWrite).not.toHaveBeenCalled();
    });
  });

  describe('EXTEND never discards a valid hold over a briefly held customer row; RESERVE keeps the retryable refusal', () => {
    const TRX = { isTransaction: true, raw: jest.fn(async () => ({})) }; // raw: the SAVEPOINT statements
    test('55P03 on the extend predicate extends (null), on the reserve predicate it is CUSTOMER_BUSY_RETRY', async () => {
      currentEstimate = PARKED_ESTIMATE;
      let extendPredicate;
      estimatePublicBlockingState.mockResolvedValueOnce(null);
      slotReservation.extendReservation.mockImplementationOnce(async (args) => { extendPredicate = args.revalidateEstimate; return { scheduledServiceId: 'ss-1', expiresAt: null }; });
      await fetch(`${base}/${TOKEN}/reserve/11111111-1111-4111-8111-111111111111/extend`, { method: 'POST' });
      estimatePublicBlockingState.mockRejectedValueOnce(Object.assign(new Error('could not obtain lock'), { code: '55P03' }));
      await expect(extendPredicate({ ...PARKED_ESTIMATE, estimate_data: {} }, TRX)).resolves.toBeNull();
      // A real park on the locked extend row still refuses.
      estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
      await expect(extendPredicate({ ...PARKED_ESTIMATE, estimate_data: {} }, TRX)).resolves.toMatchObject({ status: 409, park: { rejectedCustomerId: 'cust-bob' } });
    });
  });

  describe('no client secret leaves the server for an estimate parked while the intent was being minted', () => {
    const { refuseParkedWrite } = require('../routes/estimate-public');
    test('card-hold-intent re-runs the park AUTHORITATIVELY (fresh) after minting and withholds the secret', async () => {
      currentEstimate = PARKED_ESTIMATE;
      resolveCardHoldPolicy.mockReturnValue({ required: true, enforced: true, noShowFeeAmount: 49, cancelWindowHours: 24 });
      createCardHoldSetupIntentForEstimate.mockResolvedValue({ clientSecret: 'cs_SECRET', setupIntentId: 'seti_1', noShowFeeAmount: 49, cancelWindowHours: 24 });
      refuseParkedWrite.mockClear();
      estimatePublicBlockingState.mockClear();
      estimatePublicBlockingState.mockResolvedValueOnce(null).mockResolvedValueOnce(PARKED); // pre-check clean, post-mint parked
      const res = await post('card-hold-intent', {});
      const text = await res.text();
      expect(res.status).toBe(409);
      expect(text).not.toContain('cs_SECRET');
      expect(JSON.parse(text)).toMatchObject({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW' });
      expect(estimatePublicBlockingState).toHaveBeenCalledTimes(2);
      expect(estimatePublicBlockingState.mock.calls[0][1]).not.toHaveProperty('fresh');
      expect(estimatePublicBlockingState.mock.calls[1][1]).toEqual(expect.objectContaining({ fresh: true }));
      expect(refuseParkedWrite).toHaveBeenCalledTimes(1);
      // Control: still clean at the re-check -> the secret is returned as before.
      estimatePublicBlockingState.mockResolvedValue(null);
      const ok = await post('card-hold-intent', {});
      expect(ok.status).toBe(200);
      expect((await ok.json()).clientSecret).toBe('cs_SECRET');
    });

    test('recurring-card-intent: the success exit sits after minting and stamping, re-checks first and retires the minted intent (source order)', () => {
      const fs = require('fs');
      const path = require('path');
      const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'estimate-slots-public.js'), 'utf8');
      const route = src.slice(src.indexOf("router.post('/:token/recurring-card-intent'"), src.indexOf("router.delete('/:token/reserve/:scheduledServiceId'"));
      const mint = route.indexOf('createRecurringCardSetupIntentForEstimate(estimate)');
      const exit = route.indexOf('return await sendRecheckedIntentResponse(res, estimate, 200, {');
      expect(mint).toBeGreaterThan(0);
      expect(exit).toBeGreaterThan(mint);
      expect(route.slice(exit)).toContain('{ retireSetupIntentId: intent.setupIntentId, requestedServiceMode: req.body?.serviceMode ?? \'\' }');
      // The exit function re-checks (reloaded row) BEFORE it sends, retiring first when asked.
      const fn = src.slice(src.indexOf('async function sendRecheckedIntentResponse'), src.indexOf('// What a slot route answers') > 0 ? undefined : undefined);
      const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
      expect(body.indexOf('await postMintRefusal(estimate, { requestedServiceMode })')).toBeGreaterThan(0);
      expect(body.indexOf('await postMintRefusal(estimate, { requestedServiceMode })')).toBeLessThan(body.indexOf('res.status(status).json(body)'));
      expect(body.indexOf('retireOrDenyDroppedCapture')).toBeLessThan(body.indexOf('respondNoBookingRefusal'));
    });

    test('EVERY response of both card-intent routes that carries customer-derived content (success body, client secret, any exemptReason) leaves through the ONE re-checking exit - a new return added outside it fails here', () => {
      const fs = require('fs');
      const path = require('path');
      const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'estimate-slots-public.js'), 'utf8');
      const routes = {
        'card-hold-intent': src.slice(src.indexOf("router.post('/:token/card-hold-intent'"), src.indexOf("router.post('/:token/recurring-card-intent'")),
        'recurring-card-intent': src.slice(src.indexOf("router.post('/:token/recurring-card-intent'"), src.indexOf("router.delete('/:token/reserve/:scheduledServiceId'")),
      };
      for (const [name, routeWithComments] of Object.entries(routes)) {
        const route = routeWithComments.replace(/^\s*\/\/.*$/gm, ''); // statements only, not comments
        // No bare success-shaped send: a 200 is only ever sent by the exit.
        expect(route).not.toMatch(/res\.json\(/);
        expect(route).not.toMatch(/res\.status\(2\d\d\)/);
        // Every statement that mentions exemptReason / a client secret is a call of the exit.
        const statements = route.split(/;\s*\n/);
        for (const st of statements.filter((x) => /exemptReason|clientSecret/.test(x))) {
          expect(`${name}: ${st}`).toMatch(/sendRecheckedIntentResponse\(/);
        }
      }
      // The re-check helper appears twice: its definition and its one call, inside the exit.
      expect(src.split('postMintRefusal(estimate, {').length - 1).toBe(2);
      expect(src.split('sendRecheckedIntentResponse(res, estimate').length - 1).toBeGreaterThanOrEqual(6);
      // Every exit is AWAITED inside the route's try: a rejected final recheck must reach the catch (Express 4
      // does not handle a rejected handler promise, so an un-awaited return would hang the request).
      expect(src).not.toMatch(/return sendRecheckedIntentResponse\(/);
      expect(src.split('return await sendRecheckedIntentResponse(').length - 1).toBeGreaterThanOrEqual(6);
    });

    test('card-hold-intent: a candidate that turned contradictory AFTER the early check is parked even on the exemption path (no exemptReason leaks, alert + release)', async () => {
      const { refuseParkedWrite } = require('../routes/estimate-public');
      currentEstimate = PARKED_ESTIMATE;
      resolveCardHoldPolicy.mockReturnValue({ required: false, exemptReason: 'saved_method_like' });
      refuseParkedWrite.mockClear();
      estimatePublicBlockingState.mockClear();
      estimatePublicBlockingState.mockResolvedValueOnce(null).mockResolvedValueOnce(PARKED);
      const res = await post('card-hold-intent', {});
      const text = await res.text();
      expect(res.status).toBe(409);
      expect(text).not.toContain('exemptReason');
      expect(JSON.parse(text)).toMatchObject({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW' });
      expect(refuseParkedWrite).toHaveBeenCalledTimes(1);
      expect(estimatePublicBlockingState.mock.calls[1][1]).toEqual(expect.objectContaining({ fresh: true }));
      // Control: still clean at the exit -> the exemption answers exactly as before.
      estimatePublicBlockingState.mockResolvedValue(null);
      const ok = await post('card-hold-intent', {});
      expect(ok.status).toBe(409);
      expect(await ok.json()).toEqual({ error: 'No card hold is required for this estimate', exemptReason: 'saved_method_like' });
    });
  });

  describe('quote_required outranks a contradicted phone on every slot route (the wrapper never maps a reported state to "unblocked")', () => {
    const { refuseParkedWrite, isEstimateAcceptActive } = require('../routes/estimate-public');
    const QUOTE = { state: 'quote_required' };
    const INACTIVE = { error: 'Estimate is no longer active' };
    const HOLD = '11111111-1111-4111-8111-111111111111';
    beforeEach(() => { refuseParkedWrite.mockClear(); currentEstimate = PARKED_ESTIMATE; estimatePublicBlockingState.mockResolvedValue(QUOTE); });
    afterEach(() => estimatePublicBlockingState.mockResolvedValue(null));

    test('available-slots, find-slots and reserve (pre-transaction) answer the intent routes\' 409; no slots read, no hold, no office alert', async () => {
      process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test';
      const browse = await fetch(`${base}/${TOKEN}/available-slots`);
      expect(browse.status).toBe(409);
      expect(await browse.json()).toEqual(INACTIVE);
      const found = await post('find-slots', { query: 'next week please' });
      // (askToken gating may answer before the check in this harness: assert only that no search ran.)
      if (found.status === 409) expect(await found.json()).toEqual(INACTIVE);
      const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
      expect(reserved.status).toBe(409);
      expect(await reserved.json()).toEqual(INACTIVE);
      expect(getAvailableSlots).not.toHaveBeenCalled();
      expect(findEstimateSlots).not.toHaveBeenCalled();
      expect(slotReservation.reserveSlot).not.toHaveBeenCalled();
      expect(refuseParkedWrite).not.toHaveBeenCalled();
    });

    test('the LOCKED reserve and extend predicates refuse it too (no park payload, so no alert or hold release)', async () => {
      const TRX = { isTransaction: true, raw: async () => ({}) };
      let reserveRefusal; let extendRefusal;
      estimatePublicBlockingState.mockResolvedValueOnce(null);
      slotReservation.reserveSlot.mockImplementationOnce(async (args) => {
        reserveRefusal = await args.revalidateEstimate({ ...PARKED_ESTIMATE, estimate_data: {} }, TRX);
        const err = new Error('x'); err.code = 'ESTIMATE_NO_BOOKING'; err.response = reserveRefusal; throw err;
      });
      expect((await post('reserve', { slotId: '2030-01-01_09-00_unassigned' })).status).toBe(409);
      estimatePublicBlockingState.mockResolvedValueOnce(null);
      slotReservation.extendReservation.mockImplementationOnce(async (args) => {
        extendRefusal = await args.revalidateEstimate({ ...PARKED_ESTIMATE, estimate_data: {} }, TRX);
        const err = new Error('x'); err.code = 'ESTIMATE_NO_BOOKING'; err.response = extendRefusal; throw err;
      });
      expect((await fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' })).status).toBe(409);
      for (const refusal of [reserveRefusal, extendRefusal]) {
        expect(refusal).toEqual({ status: 409, body: INACTIVE });
      }
      expect(refuseParkedWrite).not.toHaveBeenCalled();
    });

    test('the texting AI\'s gate offers nothing for it; and a state-free (quote-required ALONE) estimate is not refused, exactly as on main', async () => {
      const { offerableEstimateSlots, slotBlockingRefusal } = require('../routes/estimate-slots-public')._internals;
      currentEstimate = { ...PARKED_ESTIMATE, customer_id: 'cust-1' };
      customersById = { 'cust-1': { phone: '(941) 555-0123' } };
      await expect(offerableEstimateSlots('est-parked', 'cust-1')).resolves.toBeNull();
      estimatePublicBlockingState.mockResolvedValue(null);
      await expect(slotBlockingRefusal(PARKED_ESTIMATE, {})).resolves.toBeNull();
      expect(isEstimateAcceptActive).toBeDefined();
    });
  });

  describe('the post-mint check re-reads the ESTIMATE row (staff edits during the Stripe mint)', () => {
    const { refuseParkedWrite, retireOrDenyDroppedCapture } = require('../routes/estimate-public');
    const { createCardHoldSetupIntentForEstimate, resolveCardHoldPolicy } = require('../services/estimate-card-holds');
    const EDITED = { ...PARKED_ESTIMATE, customer_phone: '(941) 555-0199', customer_email: 'edited@example.invalid' };
    beforeEach(() => {
      refuseParkedWrite.mockClear();
      retireOrDenyDroppedCapture.mockClear?.();
      currentEstimate = PARKED_ESTIMATE;
      resolveCardHoldPolicy.mockReturnValue({ required: true, enforced: true, noShowFeeAmount: 49, cancelWindowHours: 24 });
      estimatePublicBlockingState.mockClear();
    });
    afterEach(() => { estimatePublicBlockingState.mockResolvedValue(null); require('../routes/estimate-public').isEstimateAcceptActive.mockImplementation(() => true); });

    test('card-hold-intent: the second verdict is judged on the RELOADED row (edited identity), fresh, and withholds the secret on a park', async () => {
      createCardHoldSetupIntentForEstimate.mockImplementationOnce(async () => {
        currentEstimate = EDITED; // staff edit lands while Stripe mints
        return { clientSecret: 'cs_SECRET', setupIntentId: 'seti_1', noShowFeeAmount: 49, cancelWindowHours: 24 };
      });
      estimatePublicBlockingState.mockResolvedValueOnce(null).mockResolvedValueOnce(PARKED);
      const res = await post('card-hold-intent', {});
      const text = await res.text();
      expect(res.status).toBe(409);
      expect(text).not.toContain('cs_SECRET');
      expect(estimatePublicBlockingState.mock.calls[0][0].customer_phone).toBe('(941) 555-0123');
      expect(estimatePublicBlockingState.mock.calls[1][0].customer_phone).toBe('(941) 555-0199');
      expect(estimatePublicBlockingState.mock.calls[1][1]).toEqual(expect.objectContaining({ fresh: true }));
      expect(refuseParkedWrite).toHaveBeenCalledTimes(1);
    });

    test('an estimate that stopped being active during the mint is withheld too (no secret, no park alert)', async () => {
      const { isEstimateAcceptActive } = require('../routes/estimate-public');
      createCardHoldSetupIntentForEstimate.mockResolvedValue({ clientSecret: 'cs_SECRET', setupIntentId: 'seti_1', noShowFeeAmount: 49, cancelWindowHours: 24 });
      estimatePublicBlockingState.mockResolvedValue(null);
      isEstimateAcceptActive.mockImplementationOnce(() => true).mockImplementationOnce(() => false);
      const res = await post('card-hold-intent', {});
      const text = await res.text();
      expect(res.status).toBe(409);
      expect(text).not.toContain('cs_SECRET');
      expect(JSON.parse(text)).toEqual({ error: 'Estimate is no longer active' });
      expect(refuseParkedWrite).not.toHaveBeenCalled();
    });

    test('a quote-required estimate after the mint is withheld with that state\'s own 409 (not the office-review body)', async () => {
      createCardHoldSetupIntentForEstimate.mockResolvedValue({ clientSecret: 'cs_SECRET', setupIntentId: 'seti_1', noShowFeeAmount: 49, cancelWindowHours: 24 });
      estimatePublicBlockingState.mockResolvedValueOnce(null).mockResolvedValueOnce({ state: 'quote_required' });
      const res = await post('card-hold-intent', {});
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Estimate is no longer active' });
      expect(refuseParkedWrite).not.toHaveBeenCalled();
    });
  });

  test('every slot-route estimate read selects estimate_group_id (the park verdict exempts a grouped sibling the accept resolves through its accepted sibling)', async () => {
    currentEstimate = PARKED_ESTIMATE;
    estimatePublicBlockingState.mockResolvedValue(null);
    await fetch(`${base}/${TOKEN}/available-slots`);
    await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
    await fetch(`${base}/${TOKEN}/reserve/11111111-1111-4111-8111-111111111111/extend`, { method: 'POST' });
    const estimateReads = firstArgsHistory.filter((cols) => cols.includes('estimate_data'));
    expect(estimateReads.length).toBeGreaterThanOrEqual(3);
    for (const cols of estimateReads) expect(cols).toContain('estimate_group_id');
  });

  describe('the card-intent routes judge the park BEFORE the Bermuda gate, without pricing a suppression-shaped estimate (r9 follow-up)', () => {
    const { refuseParkedWrite, retireOrDenyDroppedCapture, buildPricingBundle } = require('../routes/estimate-public');
    const SUPPRESSED = { ...PARKED_ESTIMATE, estimate_data: JSON.stringify({ engineRequest: { options: { bermudaSuppression: true } } }) };
    const BERMUDA = { error: 'This estimate includes an option that is temporarily unavailable. Please contact our office and we will refresh your quote.', code: 'BERMUDA_SUPPRESSION_GATED' };
    const prevGate = process.env.GATE_BERMUDA_SUPPRESSION;
    beforeEach(() => {
      delete process.env.GATE_BERMUDA_SUPPRESSION;
      currentEstimate = SUPPRESSED;
      refuseParkedWrite.mockClear(); retireOrDenyDroppedCapture.mockClear(); buildPricingBundle.mockClear();
      estimatePublicBlockingState.mockClear();
      createCardHoldSetupIntentForEstimate.mockClear();
    });
    afterEach(() => {
      estimatePublicBlockingState.mockResolvedValue(null);
      if (prevGate === undefined) delete process.env.GATE_BERMUDA_SUPPRESSION; else process.env.GATE_BERMUDA_SUPPRESSION = prevGate;
    });

    test.each(['card-hold-intent', 'recurring-card-intent'])('%s: Bermuda-gated AND parked -> the park (coded 409, alert + release), and the estimate is never priced', async (leg) => {
      estimatePublicBlockingState.mockResolvedValue(PARKED);
      const res = await post(leg, leg === 'recurring-card-intent' ? { replaceSetupIntentId: ' seti_old ' } : {});
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW', reviewBeforeBooking: true, reason: 'contact_review' });
      expect(refuseParkedWrite).toHaveBeenCalledTimes(1);
      expect(estimatePublicBlockingState).toHaveBeenCalledWith(SUPPRESSED, expect.objectContaining({ suppressionGated: true }));
      expect(buildPricingBundle).not.toHaveBeenCalled();
      if (leg === 'recurring-card-intent') expect(retireOrDenyDroppedCapture).toHaveBeenCalledWith(SUPPRESSED, 'seti_old');
      expect(createCardHoldSetupIntentForEstimate).not.toHaveBeenCalled();
    });

    test.each(['card-hold-intent', 'recurring-card-intent'])('%s: Bermuda-gated, NOT parked -> main\'s gated 409 exactly (any other state the helper might report is ignored for it)', async (leg) => {
      for (const reported of [null, { state: 'quote_required' }, { state: 'termite_trenching_review' }]) {
        estimatePublicBlockingState.mockResolvedValue(reported);
        const res = await post(leg, {});
        expect([res.status, await res.json()]).toEqual([409, BERMUDA]);
      }
      expect(refuseParkedWrite).not.toHaveBeenCalled();
      expect(buildPricingBundle).not.toHaveBeenCalled();
    });

    test('the same holds on the slot routes: a gated parked estimate is never priced for the park, a gated trenching/quote one is main\'s gated 409', async () => {
      estimatePublicBlockingState.mockResolvedValue(PARKED);
      expect((await post('reserve', { slotId: '2030-01-01_09-00_unassigned' })).status).toBe(409);
      expect(estimatePublicBlockingState).toHaveBeenCalledWith(SUPPRESSED, expect.objectContaining({ suppressionGated: true }));
      expect(buildPricingBundle).not.toHaveBeenCalled();
      for (const reported of [{ state: 'quote_required' }, { state: 'termite_trenching_review' }]) {
        estimatePublicBlockingState.mockResolvedValue(reported);
        const res = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
        expect([res.status, await res.json()]).toEqual([409, BERMUDA]);
      }
    });

    test('source order: on both intent routes the blocking decision precedes the Bermuda gate and any pricing; the gate answers only from inside that block', () => {
      const fs = require('fs');
      const path = require('path');
      const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'estimate-slots-public.js'), 'utf8');
      const routes = {
        'card-hold-intent': src.slice(src.indexOf("router.post('/:token/card-hold-intent'"), src.indexOf("router.post('/:token/recurring-card-intent'")),
        'recurring-card-intent': src.slice(src.indexOf("router.post('/:token/recurring-card-intent'"), src.indexOf("router.delete('/:token/reserve/:scheduledServiceId'")),
      };
      for (const [name, route] of Object.entries(routes)) {
        const gatedBlock = route.indexOf('if (isSuppressionGatedEstimate(estimate)) {');
        expect([name, gatedBlock > 0]).toEqual([name, true]);
        expect(gatedBlock).toBeLessThan(route.indexOf('buildPricingBundle(estimate)'));
        expect(gatedBlock).toBeLessThan(route.indexOf('reconcileFrozenMembershipSnapshot(estimate)'));
        expect(route.indexOf('isEstimateAcceptActive(estimate)')).toBeLessThan(gatedBlock);
        expect(route.indexOf("contactReviewState(estimate, {})", gatedBlock)).toBeGreaterThan(gatedBlock);
        // The gate's answer is only reachable after the park decision inside that block, and nowhere else in the route.
        expect(route.split('rejectGatedSuppressionEstimate(res, estimate)').length - 1).toBe(1);
        expect(route.indexOf('rejectGatedSuppressionEstimate(res, estimate)')).toBeGreaterThan(route.indexOf("contactReviewState(estimate, {})"));
      }
    });
  });

  describe('the shared blocking-state check runs BEFORE every no-booking / alternative-payload shortcut on the four slot routes (r9: ordering class)', () => {
    const { refuseParkedWrite, isRodentGuaranteeOnlyEstimate } = require('../routes/estimate-public');
    const HOLD = '11111111-1111-4111-8111-111111111111';
    const COMMERCIAL = { ...PARKED_ESTIMATE, estimate_data: { commercialEstimatedPricing: true } };
    const SUPPRESSED = { ...PARKED_ESTIMATE, estimate_data: JSON.stringify({ engineRequest: { options: { bermudaSuppression: true } } }) };
    const prevGate = process.env.GATE_BERMUDA_SUPPRESSION;
    const SHORTCUTS = [
      ['commercial auto', () => { currentEstimate = COMMERCIAL; }],
      ['guarantee-only renewal', () => { currentEstimate = PARKED_ESTIMATE; isRodentGuaranteeOnlyEstimate.mockReturnValue(true); }],
      ['bermuda-suppressed (gate off)', () => { currentEstimate = SUPPRESSED; delete process.env.GATE_BERMUDA_SUPPRESSION; }],
    ];
    beforeEach(() => { refuseParkedWrite.mockClear(); process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test'; });
    afterEach(() => {
      isRodentGuaranteeOnlyEstimate.mockReturnValue(false);
      estimatePublicBlockingState.mockResolvedValue(null);
      if (prevGate === undefined) delete process.env.GATE_BERMUDA_SUPPRESSION; else process.env.GATE_BERMUDA_SUPPRESSION = prevGate;
    });

    test.each(SHORTCUTS)('%s AND parked: every route answers the park (browse shape / coded 409), with the park side effects on the writes', async (_label, arrange) => {
      arrange();
      estimatePublicBlockingState.mockResolvedValue(PARKED);
      const browse = await fetch(`${base}/${TOKEN}/available-slots`);
      expect(browse.status).toBe(200);
      expect(await browse.json()).toMatchObject({ reviewBeforeBooking: true, reason: 'contact_review' });
      const found = await post('find-slots', { query: 'next week please' });
      if (found.status === 200) expect(await found.json()).toMatchObject({ reviewBeforeBooking: true, reason: 'contact_review' });
      refuseParkedWrite.mockClear();
      const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
      expect(reserved.status).toBe(409);
      expect(await reserved.json()).toMatchObject({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW' });
      const extended = await fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' });
      expect(extended.status).toBe(409);
      expect(await extended.json()).toMatchObject({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW' });
      expect(refuseParkedWrite).toHaveBeenCalledTimes(2); // reserve + extend: alert + hold release
      expect(slotReservation.reserveSlot).not.toHaveBeenCalled();
      expect(getAvailableSlots).not.toHaveBeenCalled();
    });

    test('commercial auto, NOT parked: main\'s bodies exactly (browse / find-slots 200, reserve / extend 409)', async () => {
      currentEstimate = COMMERCIAL;
      const COMMERCIAL_BROWSE = { primary: [], expander: [], availableSlots: [], summary: null, commercialManualScheduling: true, message: 'A Waves team member will reach out to schedule your commercial service.' };
      const COMMERCIAL_409 = { error: 'Commercial service is scheduled by our team \u2014 no self-booking.', commercialManualScheduling: true };
      expect(await (await fetch(`${base}/${TOKEN}/available-slots`)).json()).toEqual(COMMERCIAL_BROWSE);
      const found = await post('find-slots', { query: 'next week please' });
      if (found.status === 200) expect(await found.json()).toEqual(COMMERCIAL_BROWSE);
      const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
      expect([reserved.status, await reserved.json()]).toEqual([409, COMMERCIAL_409]);
      const extended = await fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' });
      expect([extended.status, await extended.json()]).toEqual([409, COMMERCIAL_409]);
    });

    test('guarantee-only renewal, NOT parked: main\'s bodies exactly', async () => {
      currentEstimate = PARKED_ESTIMATE;
      isRodentGuaranteeOnlyEstimate.mockReturnValue(true);
      const BROWSE = { primary: [], expander: [], availableSlots: [], summary: null, invoiceOnlyAcceptance: true, message: 'No appointment is needed \u2014 this renewal is accepted with an invoice.' };
      const R409 = { error: 'No appointment is needed for this renewal \u2014 accept without booking.', invoiceOnlyAcceptance: true };
      expect(await (await fetch(`${base}/${TOKEN}/available-slots`)).json()).toEqual(BROWSE);
      const found = await post('find-slots', { query: 'next week please' });
      if (found.status === 200) expect(await found.json()).toEqual(BROWSE);
      const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
      expect([reserved.status, await reserved.json()]).toEqual([409, R409]);
      const extended = await fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' });
      expect([extended.status, await extended.json()]).toEqual([409, R409]);
    });

    test('bermuda-suppressed (gate off), NOT parked: main\'s 409 body on all four routes', async () => {
      currentEstimate = SUPPRESSED;
      delete process.env.GATE_BERMUDA_SUPPRESSION;
      const BERMUDA = { error: 'This estimate includes an option that is temporarily unavailable. Please contact our office and we will refresh your quote.', code: 'BERMUDA_SUPPRESSION_GATED' };
      for (const [status, body] of [
        await (async () => { const r = await fetch(`${base}/${TOKEN}/available-slots`); return [r.status, await r.json()]; })(),
        await (async () => { const r = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' }); return [r.status, await r.json()]; })(),
        await (async () => { const r = await fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' }); return [r.status, await r.json()]; })(),
      ]) expect([status, body]).toEqual([409, BERMUDA]);
    });

    test('true viewability refusals stay AHEAD of it: a non-viewable parked estimate gets the generic 404, never the park', async () => {
      currentEstimate = { ...PARKED_ESTIMATE, archived_at: '2026-07-01T00:00:00Z' };
      estimatePublicBlockingState.mockResolvedValue(PARKED);
      expect((await fetch(`${base}/${TOKEN}/available-slots`)).status).toBe(404);
      expect((await post('reserve', { slotId: '2030-01-01_09-00_unassigned' })).status).toBe(404);
      expect((await fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' })).status).toBe(404);
      currentEstimate = { ...PARKED_ESTIMATE, status: 'accepted' };
      expect((await post('reserve', { slotId: '2030-01-01_09-00_unassigned' })).status).toBe(409);
      expect(refuseParkedWrite).not.toHaveBeenCalled();
    });
  });

  test('available-slots answers the review shape (no times) and never reaches the slot service', async () => {
    currentEstimate = PARKED_ESTIMATE;
    estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
    const res = await fetch(`${base}/${TOKEN}/available-slots`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ primary: [], availableSlots: [], reviewBeforeBooking: true, reason: 'contact_review', message: 'parked-message' });
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });

  test('find-slots answers the review shape and reserve answers the coded 409; no slot is searched or held', async () => {
    currentEstimate = PARKED_ESTIMATE;
    process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test';
    estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
    const found = await post('find-slots', { query: 'next week please' });
    // (askToken gating may answer before the park check in this harness: assert only that no search ran.)
    expect(findEstimateSlots).not.toHaveBeenCalled();
    if (found.status === 200) expect(await found.json()).toMatchObject({ reviewBeforeBooking: true, reason: 'contact_review' });
    estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
    const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
    expect(reserved.status).toBe(409);
    expect(await reserved.json()).toMatchObject({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW' });
    expect(slotReservation.reserveSlot).not.toHaveBeenCalled();
  });

  test('extend refuses on the pre-transaction read AND hands the service the same predicate for the locked row', async () => {
    currentEstimate = PARKED_ESTIMATE;
    estimatePublicBlockingState.mockResolvedValue(PARKED);
    try {
      const res = await fetch(`${base}/${TOKEN}/reserve/11111111-1111-4111-8111-111111111111/extend`, { method: 'POST' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'ACCEPT_NEEDS_OFFICE_REVIEW' });
    } finally { estimatePublicBlockingState.mockResolvedValue(null); }
  });

  test('the texting AI\'s gate (slotBrowseRefusal) inherits it: no times offered for a parked estimate, and none when the verdict cannot be read', async () => {
    const { offerableEstimateSlots } = require('../routes/estimate-slots-public')._internals;
    currentEstimate = { ...PARKED_ESTIMATE, customer_id: 'cust-1' };
    customersById = { 'cust-1': { phone: '(941) 555-0123' } };
    estimatePublicBlockingState.mockResolvedValueOnce(PARKED);
    await expect(offerableEstimateSlots('est-parked', 'cust-1')).resolves.toBeNull();
    estimatePublicBlockingState.mockRejectedValueOnce(new Error('phone lookup down'));
    await expect(offerableEstimateSlots('est-parked', 'cust-1')).resolves.toBeNull();
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });
});

// The texting AI's OPEN TIMES for an estimate (GATE_SMS_OFFERS_SCHEDULER, sms-shadow-drafter):
// offered only when THIS page's GET would browse slots, and only for the
// context customer's own estimate.
describe('offerableEstimateSlots — the page picker, for the texting AI', () => {
  const { offerableEstimateSlots } = require('../routes/estimate-slots-public')._internals;
  const OWN = { id: 'est-1', customer_id: 'cust-1', status: 'sent', expires_at: null, archived_at: null };
  const SLOTS = { primary: [{ date: '2027-05-20', windowStart: '09:00' }], expander: [] };

  test('the customer\'s own viewable estimate: the same getAvailableSlots the page runs, default window + the page\'s service mode', async () => {
    currentEstimate = OWN;
    getAvailableSlots.mockResolvedValue(SLOTS);
    await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toBe(SLOTS);
    expect(getAvailableSlots).toHaveBeenCalledWith('est-1', expect.objectContaining({ serviceMode: expect.any(String) }));
    expect(getAvailableSlots.mock.calls[0][1]).not.toHaveProperty('windowDays');
    expect(firstArgsHistory[0]).toContain('customer_id');
  });

  test('the send-time recheck (fresh): the SAME picker read uncached and uncapped; the draft read passes none of that', async () => {
    currentEstimate = OWN;
    getAvailableSlots.mockResolvedValue(SLOTS);
    await offerableEstimateSlots('est-1', 'cust-1');
    expect(getAvailableSlots.mock.calls[0][1]).not.toHaveProperty('bypassCache');
    expect(getAvailableSlots.mock.calls[0][1]).not.toHaveProperty('maxResults');
    expect(getAvailableSlots.mock.calls[0][1]).not.toHaveProperty('expanderMaxResults');
    getAvailableSlots.mockClear();
    await expect(offerableEstimateSlots('est-1', 'cust-1', { fresh: true })).resolves.toBe(SLOTS);
    expect(getAvailableSlots).toHaveBeenCalledWith('est-1', expect.objectContaining({
      serviceMode: expect.any(String), bypassCache: true, maxResults: expect.any(Number), expanderMaxResults: 0,
    }));
    expect(getAvailableSlots.mock.calls[0][1].maxResults).toBeGreaterThanOrEqual(1000);
    expect(getAvailableSlots.mock.calls[0][1]).not.toHaveProperty('windowDays');
    // the page's gate still applies to a fresh read
    currentEstimate = { ...OWN, status: 'draft' };
    getAvailableSlots.mockClear();
    await expect(offerableEstimateSlots('est-1', 'cust-1', { fresh: true })).resolves.toBeNull();
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });

  test('another customer\'s estimate, or no customer, is never offered — the picker is not even asked', async () => {
    currentEstimate = OWN;
    await expect(offerableEstimateSlots('est-1', 'cust-2')).resolves.toBeNull();
    await expect(offerableEstimateSlots('est-1', null)).resolves.toBeNull();
    currentEstimate = null;
    await expect(offerableEstimateSlots('est-gone', 'cust-1')).resolves.toBeNull();
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });

  // The resolver's phone fallback (resolveEstimateContext): an open estimate
  // whose customer_phone is the customer's number anchors the conversation
  // even with no (or another) customer_id — a lead's estimate often has none.
  describe('phone-matched estimate (the resolver\'s fallback)', () => {
    afterEach(() => { customersById = {}; });

    test.each([
      ['no customer_id', null],
      ['another customer_id', 'cust-9'],
    ])('%s but the estimate phone is the customer\'s own number → offered', async (_label, estimateCustomer) => {
      currentEstimate = { ...OWN, customer_id: estimateCustomer, customer_phone: '(941) 555-0142' };
      customersById = { 'cust-1': { phone: '+19415550142' } };
      getAvailableSlots.mockResolvedValue(SLOTS);
      await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toEqual(SLOTS);
      expect(getAvailableSlots).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['a different number on file', { 'cust-1': { phone: '+19415550199' } }, '9415550142', 'cust-1'],
      ['no number on the estimate', { 'cust-1': { phone: '+19415550142' } }, null, 'cust-1'],
      ['the customer row gone / deleted', {}, '9415550142', 'cust-1'],
      ['no customer at all', { 'cust-1': { phone: '+19415550142' } }, '9415550142', null],
    ])('%s → nothing offered, the picker is not asked', async (_label, customers, estimatePhone, customerId) => {
      currentEstimate = { ...OWN, customer_id: null, customer_phone: estimatePhone };
      customersById = customers;
      await expect(offerableEstimateSlots('est-1', customerId)).resolves.toBeNull();
      expect(getAvailableSlots).not.toHaveBeenCalled();
    });
  });

  test.each([
    ['archived', { archived_at: '2026-07-01T00:00:00Z' }],
    ['draft', { status: 'draft' }],
    ['accepted (terminal)', { status: 'accepted' }],
    ['commercial auto-priced (team schedules it)', { estimate_data: JSON.stringify({ commercialEstimatedPricing: true }) }],
  ])('a %s estimate — a refusal the page answers instead of slots — offers nothing', async (_label, patch) => {
    currentEstimate = { ...OWN, ...patch };
    await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toBeNull();
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });

  test('the service says the estimate is expired / terminal → nothing; any other error propagates (caller fails closed)', async () => {
    currentEstimate = OWN;
    getAvailableSlots.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ESTIMATE_EXPIRED' }));
    await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toBeNull();
    getAvailableSlots.mockRejectedValueOnce(new Error('db down'));
    await expect(offerableEstimateSlots('est-1', 'cust-1')).rejects.toThrow('db down');
  });
});

// The picker must be asked with the SAME default selection the estimate page
// sends on its first fetch (SlotPicker.jsx: selectedFrequency + serviceCadences),
// or an SMS offer can be sized for a different duration / service mix.
describe('offerableEstimateSlots — the page\'s default selection axes', () => {
  const { offerableEstimateSlots } = require('../routes/estimate-slots-public')._internals;
  const { buildPricingBundle, isStructuralOneTimeOnlyEstimate } = require('../routes/estimate-public');
  const OWN = { id: 'est-1', customer_id: 'cust-1', status: 'sent', expires_at: null, archived_at: null };
  const SLOTS = { primary: [{ date: '2027-05-20', windowStart: '09:00' }], expander: [] };
  const freq = (key, extra = {}) => ({ key, ...extra });

  beforeEach(() => { currentEstimate = OWN; getAvailableSlots.mockResolvedValue(SLOTS); });

  test('recommended frequency is not frequencies[0] → the picker gets THAT frequency, on the draft AND the fresh recheck', async () => {
    buildPricingBundle.mockResolvedValue({
      frequencies: [freq('monthly'), freq('quarterly', { recommended: true }), freq('bi_monthly')],
      services: [{ key: 'pest_control', isRecurring: true, defaultFrequencyKey: 'quarterly', frequencies: [freq('monthly'), freq('quarterly'), freq('bi_monthly')] }],
    });
    await offerableEstimateSlots('est-1', 'cust-1');
    expect(getAvailableSlots.mock.calls[0][1]).toEqual({ serviceMode: 'recurring', selectedFrequency: 'quarterly' });
    getAvailableSlots.mockClear();
    await offerableEstimateSlots('est-1', 'cust-1', { fresh: true });
    expect(getAvailableSlots.mock.calls[0][1]).toEqual(expect.objectContaining({
      serviceMode: 'recurring', selectedFrequency: 'quarterly', bypassCache: true, expanderMaxResults: 0,
    }));
    expect(getAvailableSlots.mock.calls[0][1]).not.toHaveProperty('serviceCadences');
  });

  // The daily no-time-soon check reads the page through the same helper (estimate-no-time-soon-check.js judge).
  test('pageSlotPicker: the page picker\'s mode and default selection; null when the page shows no picker', async () => {
    const { pageSlotPicker } = require('../routes/estimate-slots-public')._internals;
    const { resolveEstimateAcceptance } = require('../routes/estimate-public');
    buildPricingBundle.mockResolvedValue({
      frequencies: [freq('monthly'), freq('quarterly', { recommended: true })],
      services: [{ key: 'pest_control', isRecurring: true, defaultFrequencyKey: 'quarterly', frequencies: [freq('monthly'), freq('quarterly')] }],
    });
    await expect(pageSlotPicker('est-1')).resolves.toEqual({ serviceMode: 'recurring', selection: { selectedFrequency: 'quarterly' } });
    resolveEstimateAcceptance.mockResolvedValueOnce({ acceptance: { mode: 'existing_appointment' } });
    await expect(pageSlotPicker('est-1')).resolves.toBeNull();
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });

  // The 07:05 fill list passes its own read of the estimate, so its checks judge one revision.
  test('pageSlotPicker with the caller\'s row: no estimate read, and the snapshot step rewrites a copy, never the row', async () => {
    const { pageSlotPicker } = require('../routes/estimate-slots-public')._internals;
    const { reconcileFrozenMembershipSnapshot } = require('../routes/estimate-public');
    const db = require('../models/db');
    buildPricingBundle.mockResolvedValue({
      frequencies: [freq('monthly'), freq('quarterly', { recommended: true })],
      services: [{ key: 'pest_control', isRecurring: true, defaultFrequencyKey: 'quarterly', frequencies: [freq('monthly'), freq('quarterly')] }],
    });
    reconcileFrozenMembershipSnapshot.mockImplementationOnce(async (full) => { full.estimate_data = { rewritten: true }; });
    db.mockClear();
    buildPricingBundle.mockClear();
    const row = { ...OWN, estimate_data: { kept: true } };
    await expect(pageSlotPicker('est-1', { row })).resolves.toEqual({ serviceMode: 'recurring', selection: { selectedFrequency: 'quarterly' } });
    expect(db).not.toHaveBeenCalledWith('estimates');
    expect(buildPricingBundle).toHaveBeenCalledWith(expect.objectContaining({ id: 'est-1', estimate_data: { rewritten: true } }), expect.anything());
    expect(row.estimate_data).toEqual({ kept: true });
  });

  test('a section default the combined list does not offer falls back to frequencies[0], exactly as the page does', async () => {
    buildPricingBundle.mockResolvedValue({
      frequencies: [freq('monthly'), freq('quarterly')],
      services: [{ key: 'pest_control', isRecurring: true, defaultFrequencyKey: 'bi_monthly', frequencies: [freq('bi_monthly')] }],
    });
    await offerableEstimateSlots('est-1', 'cust-1');
    expect(getAvailableSlots.mock.calls[0][1].selectedFrequency).toBe('monthly');
  });

  test('a bundle with per-service default cadences → selectedFrequency AND serviceCadences, on both calls', async () => {
    buildPricingBundle.mockResolvedValue({
      frequencies: [freq('quarterly')],
      services: [
        { key: 'pest_control', isRecurring: true, defaultFrequencyKey: 'quarterly', frequencies: [freq('quarterly')] },
        { key: 'lawn_care', isRecurring: true, defaultFrequencyKey: 'enhanced', frequencies: [freq('standard'), freq('enhanced')] },
        { key: 'mosquito', isRecurring: true, frequencies: [freq('seasonal9'), freq('monthly12')] },
      ],
      serviceCadenceCombos: [
        { selection: { pest_control: 'quarterly', lawn_care: 'standard', mosquito: 'seasonal9' } },
        { selection: { pest_control: 'quarterly', lawn_care: 'enhanced', mosquito: 'seasonal9' } },
      ],
    });
    // mosquito carries no defaultFrequencyKey → its first frequency, like the page
    await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toBe(SLOTS);
    const want = { serviceMode: 'recurring', selectedFrequency: 'quarterly', serviceCadences: { lawn_care: 'enhanced', mosquito: 'seasonal9' } };
    expect(getAvailableSlots.mock.calls[0][1]).toEqual(want);
    getAvailableSlots.mockClear();
    await offerableEstimateSlots('est-1', 'cust-1', { fresh: true });
    expect(getAvailableSlots.mock.calls[0][1]).toEqual(expect.objectContaining(want));
  });

  test.each([
    ['only some combo axes have a section on the page', {
      frequencies: [freq('quarterly')],
      services: [
        { key: 'pest_control', isRecurring: true, frequencies: [freq('quarterly')] },
        { key: 'lawn_care', isRecurring: true, frequencies: [freq('standard')] },
      ],
      serviceCadenceCombos: [{ selection: { pest_control: 'quarterly', lawn_care: 'standard', tree_shrub: 'standard' } }],
    }],
    ['no combo is priced for the default selection', {
      frequencies: [freq('quarterly')],
      services: [
        { key: 'pest_control', isRecurring: true, frequencies: [freq('quarterly')] },
        { key: 'lawn_care', isRecurring: true, defaultFrequencyKey: 'enhanced', frequencies: [freq('standard'), freq('enhanced')] },
      ],
      serviceCadenceCombos: [{ selection: { pest_control: 'quarterly', lawn_care: 'standard' } }],
    }],
    ['the bundle cannot be read (not an object)', null],
  ])('unreconstructable (%s) → estimate times withheld, the picker is never asked', async (_label, pricing) => {
    buildPricingBundle.mockResolvedValue(pricing);
    await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toBeNull();
    await expect(offerableEstimateSlots('est-1', 'cust-1', { fresh: true })).resolves.toBeNull();
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });

  test('no combo axis rendered (bundle fell back to one section) → no serviceCadences, exactly as the page sends none', async () => {
    buildPricingBundle.mockResolvedValue({
      frequencies: [freq('quarterly')],
      services: [{ key: 'bundle', isRecurring: true, frequencies: [freq('quarterly')] }],
      serviceCadenceCombos: [{ selection: { pest_control: 'quarterly', lawn_care: 'standard' } }],
    });
    await offerableEstimateSlots('est-1', 'cust-1');
    expect(getAvailableSlots.mock.calls[0][1]).toEqual({ serviceMode: 'recurring', selectedFrequency: 'quarterly' });
  });

  test('the pricing bundle throwing withholds too (never guesses, never blocks drafting)', async () => {
    buildPricingBundle.mockRejectedValue(new Error('pricing down'));
    await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toBeNull();
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });

  test('a saved customerSelection is left exactly as before: no derived axes', async () => {
    currentEstimate = { ...OWN, estimate_data: JSON.stringify({ customerSelection: { frequency: 'monthly' } }) };
    buildPricingBundle.mockResolvedValue({ frequencies: [freq('quarterly')] });
    await offerableEstimateSlots('est-1', 'cust-1');
    expect(getAvailableSlots.mock.calls[0][1]).toEqual({ serviceMode: 'recurring' });
  });

  test('a one-time-only estimate sends neither axis (the page sends none in one-time mode)', async () => {
    isStructuralOneTimeOnlyEstimate.mockReturnValueOnce(true);
    buildPricingBundle.mockResolvedValue({ frequencies: [freq('quarterly')] });
    await offerableEstimateSlots('est-1', 'cust-1');
    expect(getAvailableSlots.mock.calls[0][1]).toEqual({ serviceMode: 'one_time' });
  });
});

// The page renders the slot picker only for acceptance.mode standard_slot_pick
// (EstimateViewPage.jsx canShowSlotPicker); every other contract has no time
// the customer could pick, so the texting AI must offer none.
describe('offerableEstimateSlots — the page\'s acceptance contract', () => {
  const { offerableEstimateSlots } = require('../routes/estimate-slots-public')._internals;
  const { buildPricingBundle, resolveEstimateAcceptance, isStructuralOneTimeOnlyEstimate } = require('../routes/estimate-public');
  const OWN = { id: 'est-1', customer_id: 'cust-1', status: 'sent', expires_at: null, archived_at: null };

  beforeEach(() => {
    currentEstimate = OWN;
    getAvailableSlots.mockResolvedValue({ primary: [{ date: '2027-05-20', windowStart: '09:00' }], expander: [] });
  });

  test.each(['quote_required', 'existing_appointment', 'invoice_only', 'contact_office', 'commercial_site_confirmation', 'multi_hour_office_schedule'])(
    '%s → no picker on the page → no times, draft or fresh recheck',
    async (mode) => {
      resolveEstimateAcceptance.mockResolvedValue({ acceptance: { mode } });
      await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toBeNull();
      await expect(offerableEstimateSlots('est-1', 'cust-1', { fresh: true })).resolves.toBeNull();
      expect(getAvailableSlots).not.toHaveBeenCalled();
    },
  );

  test('a one-time estimate is held to the contract too', async () => {
    isStructuralOneTimeOnlyEstimate.mockReturnValue(true);
    resolveEstimateAcceptance.mockResolvedValue({ acceptance: { mode: 'existing_appointment' } });
    try {
      await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toBeNull();
      expect(getAvailableSlots).not.toHaveBeenCalled();
    } finally {
      isStructuralOneTimeOnlyEstimate.mockReturnValue(false);
    }
  });

  test('the contract is judged on the same pricing bundle /data builds (monthlyBilled resolved)', async () => {
    const pricing = { frequencies: [{ key: 'quarterly' }] };
    buildPricingBundle.mockResolvedValue(pricing);
    await offerableEstimateSlots('est-1', 'cust-1');
    expect(buildPricingBundle.mock.calls[0][1]).toEqual({ monthlyBilled: false });
    expect(resolveEstimateAcceptance.mock.calls[0][2]).toBe(pricing);
    expect(getAvailableSlots).toHaveBeenCalledTimes(1);
  });

  test('a stale membership snapshot is reconciled first, as /data does: pricing, contract and selection read the reconciled row', async () => {
    const { reconcileFrozenMembershipSnapshot } = require('../routes/estimate-public');
    currentEstimate = { ...OWN };
    const order = [];
    reconcileFrozenMembershipSnapshot.mockImplementationOnce(async (row) => {
      order.push('reconcile');
      Object.assign(row, { estimate_data: JSON.stringify({ membershipLapsedRequote: true }) });
    });
    buildPricingBundle.mockImplementationOnce(async (row) => {
      order.push('pricing');
      expect(JSON.parse(row.estimate_data)).toEqual({ membershipLapsedRequote: true });
      return {};
    });
    resolveEstimateAcceptance.mockImplementationOnce(async (row, estData) => {
      expect(estData).toEqual({ membershipLapsedRequote: true });
      return { acceptance: { mode: 'quote_required' } };
    });
    await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toBeNull();
    expect(order).toEqual(['reconcile', 'pricing']);
    expect(getAvailableSlots).not.toHaveBeenCalled();
    expect(OWN.estimate_data).toBeUndefined();
  });

  test('the contract failing to resolve withholds (never guesses)', async () => {
    resolveEstimateAcceptance.mockRejectedValue(new Error('appointments down'));
    await expect(offerableEstimateSlots('est-1', 'cust-1')).resolves.toBeNull();
    expect(getAvailableSlots).not.toHaveBeenCalled();
  });
});

describe('the office stuck-booking alert hears every slot answer (estimate page audit fix 3, owner 2026-11-05)', () => {
  const stuckAlert = require('../services/estimate-stuck-alert');
  const ROW = { id: 'est-1', token: TOKEN, status: 'sent', expires_at: null, archived_at: null, customer_id: 'cust-1', estimate_data: {} };
  const EMPTY = { primary: [], expander: [], metadata: {} };
  const HOLD = '11111111-1111-4111-8111-111111111111';
  const post = (leg, body = {}) => fetch(`${base}/${TOKEN}/${leg}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const asked = () => stuckAlert.noteSlotAnswer.mock.calls.map(([req, estimate, ask, result]) => [Boolean(req?.headers), estimate.id, ask, result]);

  beforeEach(() => {
    currentEstimate = ROW;
    Object.values(stuckAlert).forEach((fn) => fn.mockClear());
  });

  test('the 90-day look-ahead and a date browse hand over their window, day and answer, and the answer is unchanged', async () => {
    getAvailableSlots.mockResolvedValue(EMPTY);
    const ahead = await fetch(`${base}/${TOKEN}/available-slots?windowDays=90`);
    expect(await ahead.json()).toEqual(EMPTY);
    const day = etDateString(addETDays(new Date(), 7));
    await fetch(`${base}/${TOKEN}/available-slots?date=${day}`);
    expect(asked()).toEqual([
      [true, 'est-1', { windowDays: 90 }, EMPTY],
      [true, 'est-1', { date: day }, EMPTY],
    ]);
  });

  test('a Waves AI search hands over its answer as an AI search', async () => {
    const found = { primary: [], expander: [], availableSlots: [], summary: null };
    findEstimateSlots.mockResolvedValue(found);
    const res = await post('find-slots', { query: 'next week please' });
    expect(res.status).toBe(200);
    expect(asked()).toEqual([[true, 'est-1', { search: 'ai' }, found]]);
  });

  test('a time list that fails hands over the error; the customer still gets the retry answer', async () => {
    const boom = new Error('boom');
    getAvailableSlots.mockRejectedValueOnce(boom);
    const res = await fetch(`${base}/${TOKEN}/available-slots`);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'unable to load availability', retry: true });
    expect(stuckAlert.noteSlotListFailed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'est-1' }), boom);
    expect(stuckAlert.noteSlotAnswer).not.toHaveBeenCalled();
  });

  test('a hold taken and a hold let go hand over the hold', async () => {
    slotReservation.reserveSlot.mockResolvedValueOnce({ scheduledServiceId: 'ss-1', expiresAt: '2030-01-01T14:15:00.000Z' });
    const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned' });
    expect(reserved.status).toBe(201);
    expect(stuckAlert.noteHoldStarted).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'est-1' }), {
      scheduledServiceId: 'ss-1', expiresAt: '2030-01-01T14:15:00.000Z',
    });
    slotReservation.releaseReservation.mockResolvedValueOnce({ released: true });
    const released = await fetch(`${base}/${TOKEN}/reserve/${HOLD}`, { method: 'DELETE' });
    expect(await released.json()).toEqual({ ok: true, released: true });
    expect(stuckAlert.noteHoldReleased).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'est-1' }), {
      scheduledServiceId: HOLD, released: true,
    });
  });
});

describe('multi-hour (>2h) office-schedule hold on public slot and card-intent routes', () => {
  const { isStructuralOneTimeOnlyEstimate } = require('../routes/estimate-public');
  const HOLD = '22222222-2222-4222-8222-222222222222';
  const post = (leg, body = {}) => fetch(`${base}/${TOKEN}/${leg}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const BORA_ROW = {
    id: 'est-bora-hold',
    token: TOKEN,
    status: 'sent',
    expires_at: null,
    archived_at: null,
    customer_id: 'cust-1',
    onetime_total: 2450,
    monthly_total: 0,
    estimate_data: {
      engineResult: {
        lineItems: [{ service: 'bora_care', atticSqFt: 2400, laborHrs: 3.3, price: 2450 }],
      },
      oneTimeBreakdown: {
        items: [{ service: 'bora_care', name: 'Bora-Care Attic Treatment', price: 2450 }],
      },
    },
  };
  const ESTATE_LAWN_ROW = {
    id: 'est-estate-lawn',
    token: TOKEN,
    status: 'sent',
    expires_at: null,
    archived_at: null,
    customer_id: 'cust-1',
    monthly_total: 420,
    onetime_total: 0,
    estimate_data: {
      services: [{ service: 'lawn_care', name: 'Lawn Care', mo: 420, visitsPerYear: 9, estimatedOnSiteMinutes: 200 }],
      engineResult: {
        property: { turfSf: 130680 },
        lineItems: [{ service: 'lawn_care', lawnSqFt: 130680, estimatedOnSiteMinutes: 200 }],
      },
    },
  };

  beforeEach(() => {
    currentEstimate = BORA_ROW;
    isStructuralOneTimeOnlyEstimate.mockReturnValue(true);
    getAvailableSlots.mockClear();
    findEstimateSlots.mockClear();
    slotReservation.reserveSlot.mockClear();
    slotReservation.extendReservation.mockClear();
  });

  afterEach(() => {
    isStructuralOneTimeOnlyEstimate.mockReturnValue(false);
  });

  test('one-time >2h Bora-Care returns 200 empty manual-scheduling on browse/find and 409 on reserve/extend/card-hold', async () => {
    const browse = await fetch(`${base}/${TOKEN}/available-slots?serviceMode=one_time`);
    expect(browse.status).toBe(200);
    expect(await browse.json()).toMatchObject({
      primary: [],
      availableSlots: [],
      multiHourManualScheduling: true,
      estimatedMinutes: 180,
    });
    expect(getAvailableSlots).not.toHaveBeenCalled();

    const found = await post('find-slots', { query: 'next week', serviceMode: 'one_time' });
    expect(found.status).toBe(200);
    expect(await found.json()).toMatchObject({
      primary: [],
      multiHourManualScheduling: true,
      estimatedMinutes: 180,
    });
    expect(findEstimateSlots).not.toHaveBeenCalled();

    const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned', serviceMode: 'one_time' });
    expect(reserved.status).toBe(409);
    expect(await reserved.json()).toMatchObject({
      multiHourManualScheduling: true,
      estimatedMinutes: 180,
    });
    expect(slotReservation.reserveSlot).not.toHaveBeenCalled();

    slotReservation.extendReservation.mockImplementationOnce((args) => extendLockedHold(args, { id: HOLD, service_type: 'Bora-Care' }));
    const extended = await post(`reserve/${HOLD}/extend`, {});
    expect(extended.status).toBe(409);
    expect(await extended.json()).toMatchObject({
      multiHourManualScheduling: true,
      estimatedMinutes: 180,
    });

    const cardHold = await post('card-hold-intent', { serviceMode: 'one_time' });
    expect(cardHold.status).toBe(409);
    expect(await cardHold.json()).toMatchObject({ exemptReason: 'multi_hour_office_schedule' });
  });

  test('recurring >2h estate lawn exempts recurring-card-intent and refuses reserve with 409', async () => {
    currentEstimate = ESTATE_LAWN_ROW;
    isStructuralOneTimeOnlyEstimate.mockReturnValue(false);

    const reserved = await post('reserve', { slotId: '2030-01-01_09-00_unassigned', serviceMode: 'recurring' });
    expect(reserved.status).toBe(409);
    expect(await reserved.json()).toMatchObject({
      multiHourManualScheduling: true,
      estimatedMinutes: 180,
    });

    const recurringCard = await post('recurring-card-intent', { serviceMode: 'recurring' });
    expect(recurringCard.status).toBe(409);
    expect(await recurringCard.json()).toMatchObject({ exemptReason: 'multi_hour_office_schedule' });
  });

  test('locked reserve revalidateEstimate awaits add-on limit check and refuses an estimate revised above 2h', async () => {
    currentEstimate = {
      id: 'est-routine-then-big',
      token: TOKEN,
      status: 'sent',
      expires_at: null,
      archived_at: null,
      estimate_data: {
        oneTimeBreakdown: { items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 249 }] },
        engineResult: { lineItems: [{ service: 'one_time_pest', diagnosticEstimatedMinutes: 35, price: 249 }] },
      },
    };
    isStructuralOneTimeOnlyEstimate.mockReturnValue(true);
    const limits = require('../services/area-addon-limits');
    const limitSpy = jest.spyOn(limits, 'areaAddOnLimitRefusal').mockResolvedValueOnce(null);
    slotReservation.reserveSlot.mockImplementationOnce(async (args) => {
      const refusal = await args.revalidateEstimate(BORA_ROW, undefined, { date: '2030-01-01' });
      expect(refusal).toMatchObject({
        status: 409,
        body: { multiHourManualScheduling: true, estimatedMinutes: 180 },
      });
      const err = new Error('estimate cannot be self-booked');
      err.code = 'ESTIMATE_NO_BOOKING';
      err.response = refusal;
      throw err;
    });
    try {
      const res = await post('reserve', { slotId: '2030-01-01_09-00_unassigned', serviceMode: 'one_time' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        multiHourManualScheduling: true,
        estimatedMinutes: 180,
      });
    } finally {
      limitSpy.mockRestore();
    }
  });

  test('linked upcoming appointment preserves card capture on /card-hold-intent and /recurring-card-intent for >2h estimates', async () => {
    const { findLinkedUpcomingAppointment } = require('../routes/estimate-public');
    const { resolveCardHoldPolicy, createCardHoldSetupIntentForEstimate } = require('../services/estimate-card-holds');
    findLinkedUpcomingAppointment.mockClear();
    findLinkedUpcomingAppointment.mockResolvedValue({ id: 'ss-linked-1', scheduled_date: '2030-01-15' });
    resolveCardHoldPolicy.mockReturnValue({ enforced: true, required: true });
    createCardHoldSetupIntentForEstimate.mockResolvedValue({
      clientSecret: 'seti_hold_secret',
      setupIntentId: 'seti_hold_1',
      noShowFeeAmount: 50,
      cancelWindowHours: 24,
    });
    try {
      currentEstimate = BORA_ROW;
      isStructuralOneTimeOnlyEstimate.mockReturnValue(true);
      const holdRes = await post('card-hold-intent', { serviceMode: 'one_time' });
      expect(holdRes.status).toBe(200);
      expect(await holdRes.json()).toMatchObject({ success: true, setupIntentId: 'seti_hold_1' });

      currentEstimate = ESTATE_LAWN_ROW;
      isStructuralOneTimeOnlyEstimate.mockReturnValue(false);
      const recRes = await post('recurring-card-intent', { serviceMode: 'recurring' });
      const recBody = await recRes.json();
      expect(recBody.exemptReason).not.toBe('multi_hour_office_schedule');
      expect(findLinkedUpcomingAppointment).toHaveBeenCalledTimes(2);
    } finally {
      findLinkedUpcomingAppointment.mockReset();
      findLinkedUpcomingAppointment.mockResolvedValue(null);
      resolveCardHoldPolicy.mockReset();
      createCardHoldSetupIntentForEstimate.mockReset();
    }
  });

  test('extend revalidates using the held reservation service mode (one-time hold extends on a >2h combined recurring bundle)', async () => {
    const prevCombo = process.env.GATE_VISIT_COMBINED_CAPACITY;
    process.env.GATE_VISIT_COMBINED_CAPACITY = 'true';
    const mixedRow = {
      id: 'est-mixed-extend',
      token: TOKEN,
      status: 'sent',
      expires_at: null,
      archived_at: null,
      show_one_time_option: true,
      estimate_data: {
        engineResult: {
          property: { homeSqFt: 2500, turfSf: 75000 },
          lineItems: [
            { service: 'pest_control', monthly: 55, diagnosticEstimatedMinutes: 28 },
            { service: 'lawn_care', lawnSqFt: 75000, monthly: 249, estimatedOnSiteMinutes: 131 },
          ],
        },
      },
    };
    currentEstimate = mixedRow;
    isStructuralOneTimeOnlyEstimate.mockReturnValue(false);
    currentHoldRow = {
      id: HOLD,
      service_type: 'One-Time Pest Control',
      service_key_snapshot: 'one_time_pest',
      notes: 'Accepted service mix: One-Time Pest Control.',
      reservation_service_mix: null,
    };
    slotReservation.extendReservation.mockImplementation(extendLockedHold);
    try {
      const ok = await post(`reserve/${HOLD}/extend`, {});
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ scheduledServiceId: HOLD });

      // Conversely, a recurring combined hold on the same estimate IS refused with 409.
      currentHoldRow = {
        id: HOLD,
        service_type: 'Pest Control',
        service_key_snapshot: 'pest_quarterly',
        notes: 'Accepted service mix: Pest Control + Lawn Care.',
        reservation_service_mix: { version: 2, services: ['pest_control', 'lawn_care'], durations: [60, 105], durationMinutes: 165 },
      };
      const refused = await post(`reserve/${HOLD}/extend`, {});
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ multiHourManualScheduling: true });
    } finally {
      slotReservation.extendReservation.mockReset();
      currentHoldRow = null;
      if (prevCombo === undefined) delete process.env.GATE_VISIT_COMBINED_CAPACITY;
      else process.env.GATE_VISIT_COMBINED_CAPACITY = prevCombo;
    }
  });
});

describe('extending a held time in a bundle whose default first service needs the office', () => {
  const HOLD = '22222222-2222-4222-8222-222222222222';
  // The lawn is a half day (the office books it) and leads the plan; tree and shrub can be booked online.
  const BUNDLE = {
    id: 'est-bundle', status: 'sent', expires_at: null, archived_at: null,
    estimate_data: { engineResult: { lineItems: [
      { service: 'lawn_care', name: 'Lawn Care', annual: 2400, visitsPerYear: 9, lawnSqFt: 160000 },
      { service: 'tree_shrub', name: 'Tree & Shrub', annual: 600, visitsPerYear: 6 },
    ] } },
  };
  const TREE_HOLD = { id: HOLD, service_type: 'Tree & Shrub Care', service_key_snapshot: 'tree_shrub_6week', notes: null, reservation_service_mix: null };
  const LAWN_HOLD = { ...TREE_HOLD, service_type: 'Lawn Care', service_key_snapshot: 'lawn_care_enhanced' };
  const extend = () => fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST' });
  const prevCombined = process.env.GATE_VISIT_COMBINED_CAPACITY;
  beforeEach(() => {
    process.env.GATE_VISIT_COMBINED_CAPACITY = 'false';
    currentEstimate = BUNDLE;
    slotReservation.extendReservation.mockReset();
    slotReservation.extendReservation.mockImplementation(extendLockedHold);
  });
  afterEach(() => {
    currentHoldRow = null;
    if (prevCombined === undefined) delete process.env.GATE_VISIT_COMBINED_CAPACITY;
    else process.env.GATE_VISIT_COMBINED_CAPACITY = prevCombined;
  });

  test('a held tree and shrub visit extends', async () => {
    currentHoldRow = TREE_HOLD;
    expect((await extend()).status).toBe(200);
  });

  test('a hold saved without a catalog key is judged by its service name', async () => {
    currentHoldRow = { ...TREE_HOLD, service_key_snapshot: null };
    expect((await extend()).status).toBe(200);
    currentHoldRow = { ...LAWN_HOLD, service_key_snapshot: null };
    expect((await extend()).status).toBe(409);
  });

  test('a one-time hold on a quote that no longer offers one-time is judged on the plan, whatever the request says', async () => {
    currentHoldRow = { ...LAWN_HOLD, notes: 'one-time' };
    const res = await fetch(`${base}/${TOKEN}/reserve/${HOLD}/extend`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serviceMode: 'one_time' }) });
    expect(res.status).toBe(409);
  });

  test('a held lawn visit is still refused; a hold that is not on this quote gets the generic 404', async () => {
    currentHoldRow = LAWN_HOLD;
    const lawn = await extend();
    expect(lawn.status).toBe(409);
    expect((await lawn.json()).multiHourManualScheduling).toBe(true);
    currentHoldRow = null;
    expect((await extend()).status).toBe(404);
  });
});
