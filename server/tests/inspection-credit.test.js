/**
 * Inspection credit — money invariants.
 *
 * The promise is recorded at closeout and mints ONLY at redemption, so the
 * tests that matter are the ones proving money never appears from nothing:
 * no offer without a billable amount, no mint without a won claim, no
 * second mint, no redemption after expiry, and nothing at all while dark.
 */
let mockGateOn = true;
jest.mock('../config/feature-gates', () => ({
  isEnabled: (g) => (g === 'inspectionCredit' ? mockGateOn : false),
  gates: {},
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const mockPostCreditMovement = jest.fn(async () => ({ balanceAfter: 75, entry: { id: 'ledger-1' } }));
jest.mock('../services/customer-credit', () => ({
  postCreditMovement: (...a) => mockPostCreditMovement(...a),
}));

const mockFence = jest.fn(async () => {});
jest.mock('../services/cancel-generation-fence', () => ({ assertCancelGeneration: (...a) => mockFence(...a) }));

const mockNotifyAdmin = jest.fn(async () => ({ id: 'notif-1' }));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: (...a) => mockNotifyAdmin(...a),
}));

let mockOffers = [];
let mockInsertResult = [{ id: 'offer-new', amount: '75.00', expires_at: new Date() }];
let mockClaimResult = 1;
let mockBookings = [];
let mockAlternates = [];
let mockInvoices = [];
let mockEvents = [];
const mockUpdates = [];
const mockChainCalls = [];
jest.mock('../models/db', () => {
  const makeChain = (table) => {
    const chain = {};
    let joined = false;
    // The scheduled_service_id this chain filtered on, when it did — lets
    // an events read distinguish "is THIS row proven" probes (the r23
    // rebound-child fix makes two of them with different ids in one pass).
    let whereScheduledId;
    for (const m of ['where', 'whereNot', 'whereIn', 'whereNotIn', 'whereExists', 'whereNotExists', 'orderBy', 'orderByRaw', 'limit', 'whereNotNull', 'join', 'leftJoin', 'whereNull', 'whereRaw', 'select', 'onConflict', 'ignore', 'returning', 'forUpdate']) {
      chain[m] = jest.fn((...args) => {
        mockChainCalls.push({ m, args });
        if (m === 'join' || m === 'leftJoin') joined = true;
        if (m === 'where' && args[0] && typeof args[0] === 'object' && 'scheduled_service_id' in args[0]) {
          whereScheduledId = args[0].scheduled_service_id;
        }
        return chain;
      });
    }
    // select()/the builder itself resolves to the open-offer list
    // Table-aware: a scheduled_services lookup is a BOOKING probe, not an
    // offer read — conflating them made the reversal path think another
    // live booking existed. An events read is TWO different probes: joined
    // = the evidence/redemption join (mockAlternates); plain = a direct
    // event lookup (mockEvents) — the fast path's booking-moment read and
    // the reversal path's anchor-proven check.
    const t = String(table || '');
    const isEventsTable = t.includes('inspection_credit_booking_events');
    const isBookings = t.includes('scheduled_services') && !isEventsTable;
    const isInvoices = t === 'invoices' || t.startsWith('invoices ');
    // A plain events read honors the id it filtered on: rows carrying a
    // scheduled_service_id only match their own probe; rows without one
    // match any probe (legacy fixtures).
    const eventRows = () => mockEvents.filter((e) => !('scheduled_service_id' in e)
      || whereScheduledId === undefined || e.scheduled_service_id === whereScheduledId);
    // No Triage card holds the booking (call-new-number-booking.db.test.js covers one that does).
    const pickRows = () => (t === 'triage_items' ? [] : isEventsTable ? (joined ? mockAlternates : eventRows())
      : (isBookings ? mockBookings : (isInvoices ? mockInvoices : mockOffers)));
    chain.then = (res, rej) => Promise.resolve(pickRows()).then(res, rej);
    chain.first = jest.fn(async () => pickRows()[0] || null);
    chain.insert = jest.fn(() => {
      const ins = {};
      ins.onConflict = jest.fn(() => ins);
      ins.ignore = jest.fn(() => ins);
      ins.returning = jest.fn(async () => mockInsertResult);
      return ins;
    });
    chain.update = jest.fn(async (patch) => { mockUpdates.push(patch); return mockClaimResult; });
    return chain;
  };
  const db = jest.fn((table) => makeChain(table));
  // Pass-through: select(db.raw(...)) must not throw — without this the
  // recovery query died at arg-evaluation time and the catch swallowed it,
  // so recovery paths were silently untested.
  db.raw = jest.fn((sql) => sql);
  db.ref = jest.fn((column) => column);
  db.fn = { now: () => 'NOW' };
  db.transaction = jest.fn(async (cb) => cb(db));
  // Savepoint support: a nested transaction on the same handle.
  db.transaction.bind = db.transaction.bind;
  return db;
});

const {
  recordInspectionCreditOffer,
  markBookingForInspectionCredit,
  reverseInspectionCreditForBooking,
  previewInspectionCreditReversalForBooking,
  sweepInspectionCreditRedemptions,
  redeemInspectionCreditForBooking,
  inspectionCreditReceiptMemo,
  inspectionCreditMemoForVisit,
  inspectionCreditReportNote,
  etEndOfDayAfterDays,
  creditWindowDaysForServiceKey,
  configuredCreditAmountForServiceKey,
  isCreditableInspectionProfile,
  DEFAULT_CREDIT_WINDOW_DAYS,
} = require('../services/inspection-credit');

beforeEach(() => {
  jest.clearAllMocks();
  mockGateOn = true;
  mockOffers = [];
  mockInsertResult = [{ id: 'offer-new', amount: '75.00', expires_at: new Date() }];
  mockClaimResult = 1;
  // Default: the booking being redeemed against exists and is live. The
  // service reads its authoritative created_at/status rather than
  // trusting the caller.
  mockBookings = [{ id: 'svc-2', created_at: new Date('2026-08-10'), status: 'confirmed' }];
  mockAlternates = [];
  mockInvoices = [];
  mockEvents = [];
  mockUpdates.length = 0;
  mockChainCalls.length = 0;
});

// A live offer's expiry must be in the FUTURE relative to the test clock —
// a hardcoded timestamp is a time bomb that starts failing (offer reads as
// lapsed) the moment the real date passes it (broke main CI on 2026-08-26).
const LIVE_OFFER_EXPIRES_AT = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
const LIVE_OFFER_DEADLINE_TEXT = new Date(new Date(LIVE_OFFER_EXPIRES_AT).getTime() - 1000)
  .toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });


// Offer-creation and sweep paths spawn a fire-and-forget receipt-resend
// chain (queueCreditReceiptResend's async IIFE). With the live-offer
// fixtures above (expiry now genuinely in the future) that chain can still
// be mid-flight when the last test ends — drain pending turns so it never
// imports after the Jest environment is torn down.
afterAll(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
});


describe('recordInspectionCreditOffer — the promise, not the money', () => {
  it('is inert while the gate is dark', async () => {
    mockGateOn = false;
    const res = await recordInspectionCreditOffer({
      customerId: 'cust-1', scheduledServiceId: 'svc-1',
    });
    expect(res).toEqual({ recorded: false, reason: 'feature_disabled' });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  it('credits the FLAT configured amount, not what the inspection was billed (owner ruling 2026-08-03)', async () => {
    // A comped or discounted inspection still earns the full credit — the
    // promise is "the inspection is worth $75 toward service", not a refund
    // of what was paid. No amount is passed: config decides.
    const res = await recordInspectionCreditOffer({
      customerId: 'cust-1', scheduledServiceId: 'svc-1',
    });
    expect(res.recorded).toBe(true);
    expect(res.amount).toBe(75);
  });

  it('a rodent inspection credits its QUOTED fee, never the flat default (r23 P0, owner ruling 2026-08-04)', async () => {
    // The public estimator prints the live inspection fee as "creditable
    // for 14 days toward remediation work" on tokenized estimates — an
    // in-flight estimate is a keep-working surface, so a rodent offer must
    // freeze the fee the estimator quoted, not a divergent flat default.
    // The quoted fee is $75 since the 2026-08-26 owner directive (down
    // from $125) — the full fee still goes toward treatment on booking.
    const res = await recordInspectionCreditOffer({
      customerId: 'cust-1', scheduledServiceId: 'svc-1', serviceKey: 'rodent_inspection',
    });
    expect(res.recorded).toBe(true);
    expect(res.amount).toBe(75); // RODENT.inspection.fee — the estimator's number
    expect(res.windowDays).toBe(14); // and rodent's own window
    // The override path is rodent-specific: everything else uses the flat
    // default (coincidentally also $75 today — the sourcing differs).
    expect(configuredCreditAmountForServiceKey('rodent_inspection')).toBe(75);
    expect(configuredCreditAmountForServiceKey('wdo_inspection')).toBe(75);
    expect(configuredCreditAmountForServiceKey(null)).toBe(75);
  });

  it('honors terms frozen at closeout over the current configuration (r21 P2)', async () => {
    // Recovery passes the amount and window the CLOSEOUT froze with its
    // consent marker — a pricing-config change between the failed insert
    // and the recovery pass must not change the promise the customer got.
    const res = await recordInspectionCreditOffer({
      customerId: 'cust-1', scheduledServiceId: 'svc-1',
      amount: 60, windowDays: 21, now: new Date('2026-08-03T12:00:00Z'),
    });
    expect(res.recorded).toBe(true);
    expect(res.amount).toBe(60);
    expect(res.windowDays).toBe(21);
  });

  it('freezes the amount and expiry, and mints NOTHING at closeout', async () => {
    const now = new Date('2026-08-03T12:00:00Z');
    const res = await recordInspectionCreditOffer({
      customerId: 'cust-1', scheduledServiceId: 'svc-1', now,
    });
    expect(res.recorded).toBe(true);
    expect(res.amount).toBe(75);
    expect(res.windowDays).toBe(DEFAULT_CREDIT_WINDOW_DAYS);
    // The deadline is the END of the ET day 30 days out — the receipt
    // prints a calendar date, so that whole day must remain bookable.
    // Asserted on the ET DATE (en-CA is ISO and stable across ICU builds),
    // never on a formatted clock string: the bug this pins was masked
    // locally because en-US renders midnight as "00:00" here and "24:00"
    // on CI.
    const etDay = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    // The last bookable second is still the named day...
    expect(etDay(new Date(res.expiresAt.getTime() - 1000))).toBe('2026-09-02');
    // ...and the expiry instant itself has rolled over to the next.
    expect(etDay(res.expiresAt)).toBe('2026-09-03');
    // The whole point: no ledger movement happens at closeout.
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  it('a completion replay reports the EXISTING terms rather than re-promising', async () => {
    mockInsertResult = []; // unique conflict → ignored
    mockOffers = [{ id: 'offer-existing', amount: '75.00', expires_at: new Date('2026-09-01'), status: 'offered' }];
    const res = await recordInspectionCreditOffer({
      customerId: 'cust-1', scheduledServiceId: 'svc-1',
    });
    expect(res.recorded).toBe(false);
    expect(res.reason).toBe('already_offered');
    // The receipt must state what the customer was ACTUALLY promised.
    expect(res.amount).toBe(75);
  });

  it('never throws — a credit failure must not fail the completion', async () => {
    const db = require('../models/db');
    db.mockImplementationOnce(() => { throw new Error('db down'); });
    const res = await recordInspectionCreditOffer({
      customerId: 'cust-1', scheduledServiceId: 'svc-1',
    });
    expect(res.recorded).toBe(false);
    expect(res.reason).toBe('error');
  });
});

describe('redeemInspectionCreditForBooking — exactly-once minting', () => {
  it('while dark, redeems ONLY standing-promise offers — the estimator pledge does not wait for the flip (r34 P0)', async () => {
    // A rodent customer can complete the inspection and book remediation
    // before GATE_INSPECTION_CREDIT is ever enabled; the offer exists and
    // the receipt memo printed, so the booking must redeem it or the
    // invoice collects the full amount over a written promise. The open
    // query is RESTRICTED to standing-promise sources while dark — the
    // generic lane's kill switch keeps its meaning.
    mockGateOn = false;
    mockEvents = [{ created_at: new Date('2026-08-10') }];
    mockOffers = [{ id: 'offer-1', amount: '125.00', expires_at: new Date('2099-01-01') }];
    const res = await redeemInspectionCreditForBooking({ customerId: 'cust-1', scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ redeemed: 1, amount: 125 });
    expect(mockPostCreditMovement).toHaveBeenCalledTimes(1);
    // The dark-mode restriction was applied via the key FROZEN on the
    // offer (r35 P0) — never the source row's service_id FK, which
    // graduated holds and legacy free-text rows leave null.
    expect(mockChainCalls.some((c) => c.m === 'where'
      && c.args[0] && typeof c.args[0] === 'object'
      && c.args[0].source_service_key === 'rodent_inspection')).toBe(true);
  });

  it('does not redeem against a cancelled/no-show booking', async () => {
    // 'rescheduled' deliberately absent: the customer reschedule endpoint
    // stamps it while the visit simply MOVES — they are still booked.
    for (const status of ['cancelled', 'no_show', 'skipped']) {
      mockBookings = [{ id: 'svc-2', created_at: new Date('2026-08-10'), status }];
      const res = await redeemInspectionCreditForBooking({
        customerId: 'cust-1', scheduledServiceId: 'svc-2',
      });
      expect(res).toEqual({ redeemed: 0, reason: 'booking_not_live' });
    }
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  it('no open offer → nothing minted', async () => {
    mockOffers = [];
    mockEvents = [{ created_at: new Date('2026-08-10') }];
    const res = await redeemInspectionCreditForBooking({ customerId: 'cust-1', scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ redeemed: 0, reason: 'no_open_offer' });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  it('a FREE callback booking never mints — no purchase, no credit (r32 P2)', async () => {
    // createSelfBooking's internal re-service path stamps is_callback:
    // minting on it hands out fungible balance against a visit with no
    // collectible work. create_invoice_on_complete=false is deliberately
    // NOT the marker — member-covered children legitimately carry it.
    mockBookings = [{ id: 'svc-2', created_at: new Date('2026-08-10'), status: 'confirmed', is_callback: true }];
    mockEvents = [{ created_at: new Date('2026-08-10') }];
    mockOffers = [{ id: 'offer-1', amount: '75.00', expires_at: new Date('2099-01-01') }];
    const res = await redeemInspectionCreditForBooking({ customerId: 'cust-1', scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ redeemed: 0, amount: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    // And the evidence selector shares the exclusion.
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    expect(source).toContain("whereRaw('COALESCE(s.is_callback, false) = false')");
  });

  // Codex #4737 r2 P1: the consultation page books a Waves Assessment with
  // is_callback false — still free, still never a credit.
  it('a free Waves Assessment booking never mints either', async () => {
    mockBookings = [{ id: 'svc-2', created_at: new Date('2026-08-10'), status: 'confirmed', is_callback: false, service_type: 'Waves Assessment' }];
    mockEvents = [{ created_at: new Date('2026-08-10') }];
    mockOffers = [{ id: 'offer-1', amount: '75.00', expires_at: new Date('2099-01-01') }];
    const res = await redeemInspectionCreditForBooking({ customerId: 'cust-1', scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ redeemed: 0, amount: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  it('NO booking event → nothing minted, deferred to the sweep (r28 P2)', async () => {
    // A reused row (graduated hold, adopted appointment) carries a
    // reservation/placeholder created_at — falling back to it when the
    // savepoint evidence write missed let a hold reserved in-window but
    // accepted after expiry mint an unearned credit. Evidence-REQUIRED:
    // the sweep mints later from the recovered event's frozen stamp.
    mockEvents = [];
    mockOffers = [{ id: 'offer-1', amount: '75.00', expires_at: new Date('2099-01-01') }];
    const res = await redeemInspectionCreditForBooking({ customerId: 'cust-1', scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ redeemed: 0, reason: 'no_booking_evidence' });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  it('card-approved credit-free booking event is refused by the DIRECT redeemer too (GH r8 P1)', async () => {
    // The card promised no credit; the event source excludes this booking
    // from EVERY mint path — a recovered offer backdated before the event
    // must not mint here either. Estimate-accept restamps the source.
    mockOffers = [{ id: 'offer-1', amount: '75.00', expires_at: new Date('2099-01-01') }];
    mockEvents = [{ created_at: new Date('2026-08-10'), source: 'ib_card_credit_free' }];
    const res = await redeemInspectionCreditForBooking({ customerId: 'cust-1', scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ redeemed: 0, reason: 'card_credit_free_booking' });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  it('mints once, with the frozen amount and the inspection_credit source, and binds the ledger id', async () => {
    mockOffers = [{ id: 'offer-1', amount: '75.00', expires_at: new Date('2099-01-01') }];
    mockEvents = [{ created_at: new Date('2026-08-10') }];
    const res = await redeemInspectionCreditForBooking({ customerId: 'cust-1', scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ redeemed: 1, amount: 75 });
    expect(mockPostCreditMovement).toHaveBeenCalledTimes(1);
    const [args] = mockPostCreditMovement.mock.calls[0];
    expect(args).toMatchObject({ customerId: 'cust-1', delta: 75, source: 'inspection_credit' });
    // The claim moves the row terminal BEFORE money posts...
    expect(mockUpdates[0]).toMatchObject({ status: 'redeemed', redeemed_scheduled_service_id: 'svc-2' });
    // ...and the mint is bound back as the exactly-once proof.
    expect(mockUpdates[1]).toMatchObject({ credit_ledger_id: 'ledger-1' });
  });

  it('a lost claim race mints NOTHING (the other booking won)', async () => {
    mockOffers = [{ id: 'offer-1', amount: '75.00', expires_at: new Date('2099-01-01') }];
    mockEvents = [{ created_at: new Date('2026-08-10') }];
    mockClaimResult = 0; // status-guarded update matched no row
    const res = await redeemInspectionCreditForBooking({ customerId: 'cust-1', scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ redeemed: 0, amount: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  it('a failed mint leaves nothing double-counted and never throws', async () => {
    mockOffers = [{ id: 'offer-1', amount: '75.00', expires_at: new Date('2099-01-01') }];
    mockEvents = [{ created_at: new Date('2026-08-10') }];
    mockPostCreditMovement.mockRejectedValueOnce(new Error('ledger down'));
    const res = await redeemInspectionCreditForBooking({ customerId: 'cust-1', scheduledServiceId: 'svc-2' });
    // A genuine ledger FAILURE names itself (Codex #3492 r19) so money
    // callers defer-and-retry instead of reading it as "no offer" — while
    // conclusive skips (claim lost, non-live booking) stay reason-less.
    expect(res).toEqual({ redeemed: 0, amount: 0, reason: 'redemption_incomplete' });
  });

  it('a graduated hold redeems by its BOOKING moment, never the reservation instant', async () => {
    // Hold reserved 08-01 (BEFORE the promise existed); accept graduated it
    // 08-10. The row's created_at is the reservation — judging by it would
    // find no offer and the invoice would deliver unreduced. The booking
    // EVENT (written at graduation) carries the real moment.
    mockBookings = [{ id: 'svc-2', created_at: new Date('2026-08-01'), status: 'confirmed' }];
    mockEvents = [{ created_at: new Date('2026-08-10') }];
    mockOffers = [{ id: 'offer-1', amount: '75.00', expires_at: new Date('2099-01-01') }];
    const res = await redeemInspectionCreditForBooking({ customerId: 'cust-1', scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ redeemed: 1, amount: 75 });
    // The ordering guard compared against the EVENT time, not the row time.
    const orderingWheres = mockChainCalls.filter((c) => c.m === 'where'
      && c.args[0] === 'created_at' && c.args[1] === '<=');
    expect(orderingWheres.length).toBeGreaterThan(0);
    const eventMs = new Date('2026-08-10').getTime();
    const holdMs = new Date('2026-08-01').getTime();
    expect(orderingWheres.every((c) => new Date(c.args[2]).getTime() === eventMs)).toBe(true);
    expect(orderingWheres.some((c) => new Date(c.args[2]).getTime() === holdMs)).toBe(false);
  });
});

describe('sweepInspectionCreditRedemptions — the durable guarantee', () => {
  it('is inert while the gate is dark', async () => {
    mockGateOn = false;
    const res = await sweepInspectionCreditRedemptions();
    expect(res).toMatchObject({ redeemed: 0, reason: 'feature_disabled' });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  it('recovers a missing offer ONLY from the durable opt-in marker, never from "an inspection completed"', async () => {
    // Inferring consent from completion could not tell a transient write
    // failure from the tech clearing the box — and on first gate enablement
    // would have turned every historical inspection into real credit.
    mockOffers = [];
    await sweepInspectionCreditRedemptions();
    // The recovery query must filter on the persisted opt-in marker.
    const raw = mockChainCalls.filter((c) => c.m === 'whereRaw');
    expect(raw.length).toBeGreaterThan(0);
  });

  it('credits an open offer ONLY when a proven booking event exists in its window', async () => {
    // Deliberately NOT "any later scheduled_services row": seeders, bulk
    // rebooks and imports create rows nobody booked, and prod data shows
    // no provenance column separates them. The booking EVENT is the proof —
    // and the working set IS the evidence join (evidence-first, so unbooked
    // offers sitting out their window can't starve provable ones).
    mockOffers = [];
    mockAlternates = [{
      offer_id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      booking_id: 'svc-booked', booked_at: new Date('2026-08-05'),
    }];
    mockBookings = [{ id: 'svc-booked', created_at: new Date('2026-08-05'), status: 'confirmed' }];
    const res = await sweepInspectionCreditRedemptions();
    expect(res.redeemed).toBe(1);
    expect(mockPostCreditMovement).toHaveBeenCalledTimes(1);

    // With NO booking event the same offer earns nothing.
    jest.clearAllMocks();
    mockAlternates = [];
    const none = await sweepInspectionCreditRedemptions();
    expect(none.redeemed).toBe(0);
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  it('fresh cancellations get first claim on the reversal batch; alerted rows only fill the remainder (r23 P2)', async () => {
    // A durably-failed reversal (credit spent, invoice unresolved) stays
    // `redeemed` with reversal_alerted_at set until the office resolves it.
    // Enough of those in one unordered batch would monopolize every hourly
    // run and newer cancellations would never be reversed.
    await sweepInspectionCreditRedemptions();
    const nullAt = mockChainCalls.findIndex((c) => c.m === 'whereNull' && c.args[0] === 'o.reversal_alerted_at');
    const notNullAt = mockChainCalls.findIndex((c) => c.m === 'whereNotNull' && c.args[0] === 'o.reversal_alerted_at');
    expect(nullAt).toBeGreaterThan(-1);
    expect(notNullAt).toBeGreaterThan(nullAt); // never-alerted rows selected first
    // Retries are sampled randomly, so no fixed subset of permanent
    // failures can permanently shadow the rest of the alerted set.
    expect(mockChainCalls.some((c) => c.m === 'orderByRaw' && /random/.test(String(c.args[0])))).toBe(true);
  });

  it('the mint re-validates the booking UNDER LOCK — a cancel that wins the race stops the money', async () => {
    // Every caller's liveness read happens before the claim transaction
    // starts; a cancellation can commit in between and its reversal finds
    // no redeemed offer yet. The in-transaction re-read (FOR UPDATE) is
    // what stops $75 landing against a cancelled booking.
    mockOffers = [];
    mockAlternates = [{
      offer_id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      booking_id: 'svc-booked', booked_at: new Date('2026-08-05'),
    }];
    mockBookings = [{ id: 'svc-booked', created_at: new Date('2026-08-05'), status: 'cancelled' }];
    const res = await sweepInspectionCreditRedemptions();
    expect(res.redeemed).toBe(0);
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    // And the guard read really locked the row.
    expect(mockChainCalls.some((c) => c.m === 'forUpdate')).toBe(true);
  });

  it('rescues an offer the expiry race closed — expired is provisional, never money-terminal', async () => {
    // A booking's event can commit between the sweep's evidence check and
    // its expire UPDATE; the offer lands 'expired' holding a qualifying
    // booking. The rescue join finds it and the claim (which accepts
    // 'expired' precisely because of this race) re-validates the ordering.
    mockOffers = [];
    mockAlternates = [{
      offer_id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      booking_id: 'svc-9', booked_at: new Date('2026-08-10'),
    }];
    const res = await sweepInspectionCreditRedemptions();
    expect(res.redeemed).toBe(1);
    expect(mockPostCreditMovement).toHaveBeenCalledTimes(1);
    const [args] = mockPostCreditMovement.mock.calls[0];
    expect(args).toMatchObject({ customerId: 'cust-1', delta: 75, source: 'inspection_credit' });
  });
});

describe('reverseInspectionCreditForBooking — a cancelled booking gives it back', () => {
  it('still reverses while the gate is dark — minted money must come back', async () => {
    // Turning the gate off stops new promises; it must NOT strand credit
    // already in a customer's balance for a booking they cancelled.
    mockGateOn = false;
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ reversed: 1 });
    expect(mockPostCreditMovement).toHaveBeenCalledWith(
      expect.objectContaining({ delta: -75 }), expect.anything(),
    );
  });

  it('reverses the ledger movement and reopens the offer inside its window', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      expires_at: new Date('2099-01-01'), credit_ledger_id: 'ledger-1',
    }];
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ reversed: 1 });
    const [args] = mockPostCreditMovement.mock.calls[0];
    // NEGATIVE delta — the money goes back.
    expect(args).toMatchObject({ customerId: 'cust-1', delta: -75, source: 'inspection_credit' });
    // Reopened so a real booking can still earn it, the mint binding
    // cleared so it can mint again, and the alert marker cleared so the
    // reopened offer gets a fresh alert cycle (a stale marker from an
    // earlier failed attempt would suppress a future spent-credit alert).
    expect(mockUpdates[0]).toMatchObject({
      status: 'offered', credit_ledger_id: null, redeemed_at: null, reversal_alerted_at: null,
    });
  });

  it('rebinds instead of reversing when another live booking still stands in the window', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    // A PROVEN booking (another offer's marker points at a live visit),
    // not merely any live scheduled_services row.
    mockAlternates = [{ id: 'svc-other' }];
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ reversed: 0 });
    // Money stays with the customer — they still have a qualifying booking.
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    // A rebind starts a NEW booking lifecycle: the old booking's stale
    // alert marker must not suppress the new booking's one alert (r24 P2).
    expect(mockUpdates[0]).toMatchObject({ redeemed_scheduled_service_id: 'svc-other', reversal_alerted_at: null });
  });

  it('a card-confirmed cancel takes back credit only for the offers the card showed', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    const skipped = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: [] });
    expect(skipped).toEqual({ reversed: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    expect(mockUpdates).toEqual([]);

    const taken = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'] });
    expect(taken).toEqual({ reversed: 1 });
    expect(mockPostCreditMovement).toHaveBeenCalledWith(expect.objectContaining({ delta: -75 }), expect.anything());
  });

  // The cancel recovery sweep passes cancelFence (services/cancel-generation-fence.js): the credit goes back only while the
  // booking is still the cancelled one the card approved, proved inside the reversal's own transaction.
  it('a recovery reversal re-proves the cancellation inside its transaction before it moves any money', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    const fence = { visitId: 'svc-2', restorations: 0, hits: [] };
    mockFence.mockReset();
    const taken = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: fence });
    expect(taken).toEqual({ reversed: 1 });
    expect(mockFence).toHaveBeenCalledWith(expect.anything(), fence);
    // A visit restored meanwhile: the fence refuses, no claim, no ledger movement.
    mockPostCreditMovement.mockClear();
    mockUpdates.length = 0;
    mockFence.mockRejectedValueOnce(Object.assign(new Error('cancellation fence: visit_is_confirmed'), { code: 'CANCEL_FENCE' }));
    const refused = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: fence });
    expect(refused).toEqual({ reversed: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    expect(mockUpdates).toEqual([]);
    // No fence, no consultation (every other caller is unchanged).
    mockFence.mockClear();
    await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' });
    expect(mockFence).not.toHaveBeenCalled();
  });

  // A rebind moves the offer to ANOTHER booking: for the recovery sweep it is a write on the cancelled booking's behalf, so it
  // is fenced inside the rebind's own transaction, before its offer update, exactly like the reversal.
  it('a recovery rebind re-proves the cancellation inside its transaction before it moves the offer', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockAlternates = [{ id: 'svc-other' }];
    const fence = { visitId: 'svc-2', restorations: 0, hits: [] };
    const order = [];
    mockFence.mockReset();
    mockFence.mockImplementation(async () => { order.push(`fence@${mockUpdates.length}`); });
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: fence });
    expect(res).toEqual({ reversed: 0 });
    expect(mockUpdates[0]).toMatchObject({ redeemed_scheduled_service_id: 'svc-other' });
    // The rebind's own fence ran before its (first) offer update.
    expect(order).toContain('fence@0');
    expect(mockFence).toHaveBeenCalledWith(expect.anything(), fence);
  });

  it('a booking restored before the rebind: the offer is not moved, and nothing is reversed either', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockAlternates = [{ id: 'svc-other' }];
    const fence = { visitId: 'svc-2', restorations: 0, hits: [] };
    mockFence.mockReset();
    // The sweep's point-in-time check passes; the rebind's in-transaction proof is refused (a restore landed in between).
    mockFence.mockResolvedValueOnce(undefined).mockRejectedValue(Object.assign(new Error('cancellation fence: visit_is_confirmed'), { code: 'CANCEL_FENCE' }));
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: fence });
    expect(res).toEqual({ reversed: 0 });
    expect(mockUpdates.some((u) => 'redeemed_scheduled_service_id' in u)).toBe(false);
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });

  // The office alert stamps the offer's marker and tells staff the credit "could not be reversed" for a CANCELLED booking. For
  // the recovery sweep that statement must be proven inside the alert's own transaction, before the marker is stamped.
  it('a recovery alert re-proves the cancellation inside its transaction before it stamps the marker', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockInvoices = [{ id: 'inv-9', status: 'paid' }];
    const fence = { visitId: 'svc-2', restorations: 0, hits: [] };
    const order = [];
    mockFence.mockReset();
    mockFence.mockImplementation(async () => { order.push(`fence@${mockUpdates.filter((u) => u.reversal_alerted_at instanceof Date).length}`); });
    mockNotifyAdmin.mockClear();
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: fence });
    expect(res).toEqual({ reversed: 0 });
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    // The last fence call (the alert transaction's) ran with no marker stamped yet; the marker was stamped after it.
    expect(order[order.length - 1]).toBe('fence@0');
    expect(mockUpdates.some((u) => u.reversal_alerted_at instanceof Date)).toBe(true);
    expect(mockFence.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('a booking restored after the point-in-time check: no marker and no staff alert (unresolved invoice)', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockInvoices = [{ id: 'inv-9', status: 'paid' }];
    const fence = { visitId: 'svc-2', restorations: 0, hits: [] };
    mockFence.mockReset();
    mockFence.mockResolvedValueOnce(undefined).mockRejectedValue(Object.assign(new Error('cancellation fence: visit_restored_since'), { code: 'CANCEL_FENCE', fenceReason: 'visit_restored_since' }));
    mockNotifyAdmin.mockClear();
    mockUpdates.length = 0;
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: fence });
    expect(res).toEqual({ reversed: 0 });
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
    expect(mockUpdates.some((u) => u.reversal_alerted_at instanceof Date)).toBe(false);
  });

  it('a booking restored after the point-in-time check: no marker and no staff alert (credit already spent)', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      expires_at: new Date('2099-01-01'), credit_ledger_id: 'ledger-1',
    }];
    const spent = new Error('Insufficient account credit — balance is $0.00, cannot apply $75.00');
    spent.code = 'INSUFFICIENT_CREDIT';
    mockPostCreditMovement.mockRejectedValueOnce(spent);
    const fence = { visitId: 'svc-2', restorations: 0, hits: [] };
    mockFence.mockReset();
    // Point-in-time check and the reversal transaction's proof pass; the alert transaction's proof is refused.
    mockFence.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      .mockRejectedValue(Object.assign(new Error('cancellation fence: visit_restored_since'), { code: 'CANCEL_FENCE', fenceReason: 'visit_restored_since' }));
    mockNotifyAdmin.mockClear();
    mockUpdates.length = 0;
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: fence });
    expect(res).toEqual({ reversed: 0 });
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
    expect(mockUpdates.some((u) => u.reversal_alerted_at instanceof Date)).toBe(false);
  });

  // The rebind's own proof is refused (the visit is briefly locked) while the point-in-time check before it passed, and the
  // lock clears before the reversal's proof: the credit must stay where it is, never be taken back.
  it.each([
    ['alternate booking', { alternates: [{ id: 'svc-other' }] }],
  ])('a fence refusal inside the rebind (%s) stops this offer: no reversal even if the next proof would pass', async (_label, setup) => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockAlternates = setup.alternates;
    const fence = { visitId: 'svc-2', restorations: 0, hits: [] };
    mockFence.mockReset();
    // call 1: loop-top check passes; call 2: the rebind's proof is refused; any later call (the reversal's) would pass.
    mockFence.mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Object.assign(new Error('cancellation fence: visit_busy'), { code: 'CANCEL_FENCE', fenceReason: 'visit_busy' }))
      .mockResolvedValue(undefined);
    mockPostCreditMovement.mockClear();
    mockUpdates.length = 0;
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: fence });
    expect(res).toEqual({ reversed: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    expect(mockUpdates).toEqual([]);
    expect(mockFence).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a deadlock', Object.assign(new Error('deadlock detected'), { code: '40P01' })],
    ['a dropped connection', new Error('connection terminated unexpectedly')],
  ])('under a fence, %s inside the rebind stops the offer: a retryable hit, never the reversal', async (_label, boom) => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockAlternates = [{ id: 'svc-other' }];
    const fence = { visitId: 'svc-2', restorations: 0, hits: [] };
    mockFence.mockReset();
    const db = require('../models/db');
    db.transaction.mockImplementationOnce(async () => { throw boom; });
    mockPostCreditMovement.mockClear();
    mockUpdates.length = 0;
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: fence });
    expect(res).toEqual({ reversed: 0 });
    expect(fence.hits).toEqual(['credit_rebind_error']);
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    expect(mockUpdates).toEqual([]);
  });

  it('a rebind that fails for any other reason still falls through to the reversal (unchanged)', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockAlternates = [];
    mockPostCreditMovement.mockClear();
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'] });
    expect(res).toEqual({ reversed: 1 });
  });

  // A failure that is swallowed by the per-offer catch is not a finished step for the recovery sweep.
  it('a reversal that FAILS (not a spent credit) is a retryable hit under a fence; a spent credit is not', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      expires_at: new Date('2099-01-01'), credit_ledger_id: 'ledger-1',
    }];
    const fence = { visitId: 'svc-2', restorations: 0, hits: [] };
    mockFence.mockReset();
    mockPostCreditMovement.mockRejectedValueOnce(new Error('connection terminated'));
    await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: fence });
    expect(fence.hits).toEqual(['credit_reversal_error']);
    const spentFence = { visitId: 'svc-2', restorations: 0, hits: [] };
    mockPostCreditMovement.mockRejectedValueOnce(Object.assign(new Error('Insufficient account credit'), { code: 'INSUFFICIENT_CREDIT' }));
    await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2', pinnedReversalOfferIds: ['offer-1'], cancelFence: spentFence });
    expect(spentFence.hits).toEqual([]);
    // Unfenced callers: the failure is only logged, as before.
    mockPostCreditMovement.mockRejectedValueOnce(new Error('connection terminated'));
    await expect(reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' })).resolves.toEqual({ reversed: 0 });
  });

  it('a lapsed offer closes out instead of dangling reopened', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      expires_at: new Date('2020-01-01'), credit_ledger_id: 'ledger-1',
    }];
    await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' });
    expect(mockUpdates[0]).toMatchObject({ status: 'expired' });
  });

  it('cancelling only the ANCHOR of a live series rebinds to a child, never claws back', async () => {
    // Seeded children carry no events of their own — only the anchor was
    // booked. If the series continues, the customer still earned the credit.
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockAlternates = []; // no standalone proven alternate
    mockEvents = [{ id: 'evt-anchor' }]; // the cancelled anchor IS proven
    mockBookings = [{ id: 'svc-child', status: 'confirmed' }]; // live child
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-anchor' });
    expect(res).toEqual({ reversed: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    expect(mockUpdates[0]).toMatchObject({ redeemed_scheduled_service_id: 'svc-child' });
  });

  it('cancelling a REBOUND seeded child rebinds to a live sibling of the proven anchor (r23 P1)', async () => {
    // Lifecycle: proven anchor A cancels → offer rebinds to seeded child B.
    // B then cancels while sibling C stays live. B has no booking event of
    // its own — its PARENT does — so provenance must resolve through
    // recurring_parent_id before the money is clawed back from a series
    // that is still going.
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockAlternates = []; // no standalone proven alternate
    // Only the ANCHOR is proven — the cancelled child's own probe finds nothing.
    mockEvents = [{ id: 'evt-anchor', scheduled_service_id: 'svc-anchor' }];
    // Serves the parent lookup (recurring_parent_id), the sibling search,
    // and the rebind's liveness re-read.
    mockBookings = [{ id: 'svc-child-c', status: 'confirmed', recurring_parent_id: 'svc-anchor' }];
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-child-b' });
    expect(res).toEqual({ reversed: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    expect(mockUpdates[0]).toMatchObject({ redeemed_scheduled_service_id: 'svc-child-c' });
  });

  it('rebinds through ANOTHER proven series whose anchor cancelled but child lives (r27 P2)', async () => {
    // Offer bound to standalone booking B; proven anchor C in the window
    // was cancelled while its seeded child D continues. C is non-live (not
    // an alternate) and D carries no event (seeded), so both earlier probes
    // miss — the in-window proven-anchor sweep must find D before money
    // is clawed back from a customer whose booked series still stands.
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockAlternates = []; // C is non-live, so no standalone proven alternate
    mockEvents = [{ id: 'evt-c', scheduled_service_id: 'svc-anchor-c', customer_id: 'cust-1', created_at: new Date('2026-08-05') }];
    mockBookings = [{ id: 'svc-d', status: 'confirmed' }]; // C's live seeded child
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-b' });
    expect(res).toEqual({ reversed: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    expect(mockUpdates[0]).toMatchObject({ redeemed_scheduled_service_id: 'svc-d', reversal_alerted_at: null });
  });

  it('an UNPROVEN cancelled row never rebinds through its children', async () => {
    // Descendants qualify only under a PROVEN anchor — a seeder parent's
    // children must not hold a credit alive.
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockAlternates = [];
    mockEvents = []; // anchor has NO booking event
    mockBookings = [{ id: 'svc-child', status: 'confirmed' }];
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-seeded' });
    // Falls through to a full reversal — the money goes back.
    expect(res).toEqual({ reversed: 1 });
    expect(mockPostCreditMovement).toHaveBeenCalledWith(
      expect.objectContaining({ delta: -75 }), expect.anything(),
    );
  });

  it('an unresolved invoice blocks REBINDING too, not just reversal', async () => {
    // Rebinding while the cancelled booking's paid invoice still embeds the
    // credit would claim it belongs to another booking — office alert
    // instead; the sweep retries after the invoice resolves.
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockAlternates = [{ id: 'svc-other' }]; // a rebind target exists...
    mockInvoices = [{ id: 'inv-9', status: 'paid' }]; // ...but money is unresolved
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ reversed: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    // No rebind happened — the only update is the alert-marker claim.
    expect(mockUpdates.some((p) => 'redeemed_scheduled_service_id' in p && p.redeemed_scheduled_service_id === 'svc-other')).toBe(false);
  });

  it('never reverses blind while an invoice for the booking still holds money', async () => {
    // Paid/processing/unverifiable invoices may hold the credit EMBEDDED —
    // a negative movement would consume UNRELATED balance while the invoice
    // keeps the discount. Office alert instead; when the invoice resolves,
    // the hourly sweep retries the reversal and it proceeds.
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
      credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
    }];
    mockInvoices = [{ id: 'inv-9', status: 'paid' }];
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ reversed: 0 });
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    const [, , , opts] = mockNotifyAdmin.mock.calls[0];
    expect(opts.metadata).toMatchObject({ offerId: 'offer-1', reason: 'invoice_unresolved' });
  });

  it('spent credit raises the office alert atomically with the marker claim', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      expires_at: new Date('2099-01-01'), credit_ledger_id: 'ledger-1',
    }];
    // The credit was already spent: the ledger refuses to go negative.
    // Fixture mirrors the REAL postCreditMovement throw — it stamps the
    // typed INSUFFICIENT_CREDIT code (customer-credit.js), and the alert
    // now keys on that code, not on failure in general (r18 P2).
    const spent = new Error('Insufficient account credit — balance is $0.00, cannot apply $75.00');
    spent.code = 'INSUFFICIENT_CREDIT';
    mockPostCreditMovement.mockRejectedValueOnce(spent);
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ reversed: 0 });
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    const [category, , , opts] = mockNotifyAdmin.mock.calls[0];
    expect(category).toBe('billing');
    expect(opts.metadata).toMatchObject({ offerId: 'offer-1', reason: 'credit_already_spent' });
    // The insert rides the SAME transaction as the marker claim, so a
    // crash between the two can't split them.
    expect(opts.connection).toBeDefined();
    // The claim itself: marker stamped, guarded on being unset.
    expect(mockUpdates.some((p) => p.reversal_alerted_at instanceof Date)).toBe(true);
  });

  it('a swallowed notification failure releases the marker claim for the next sweep', async () => {
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      expires_at: new Date('2099-01-01'), credit_ledger_id: 'ledger-1',
    }];
    const spent = new Error('Insufficient account credit — balance is $0.00, cannot apply $75.00');
    spent.code = 'INSUFFICIENT_CREDIT';
    mockPostCreditMovement.mockRejectedValueOnce(spent);
    // notifyAdmin returns null instead of throwing when its insert fails.
    mockNotifyAdmin.mockResolvedValueOnce(null);
    const res = await reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' });
    expect(res).toEqual({ reversed: 0 });
    // The claim is thrown back (transaction rollback) and logged for retry
    // — never marked as alerted when nothing landed.
    const logger = require('../services/logger');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('will retry next sweep'));
  });

  describe('etEndOfDayAfterDays — ET calendar days, never 24h multiples (r18 pre-push P1)', () => {
    const { etEndOfDayAfterDays } = require('../services/inspection-credit');
    // hourCycle 'h23', NEVER hour12:false (Codex #3178 r24 P2): hour12:false
    // resolves to the h24 cycle on Node 20's ICU, which renders these
    // midnight boundaries as "24:00:00" ON THE PREVIOUS DATE — the assertions
    // below would fail on CI while the computed instant is correct.
    const etString = (d) => d.toLocaleString('en-US', { timeZone: 'America/New_York', hourCycle: 'h23' });

    it('a late-evening EST closeout crossing spring-forward keeps the calendar contract', () => {
      // Mar 7 2026 11:30pm EST + 30 ET days = Apr 6; exclusive end = Apr 7 00:00 ET.
      // The 24h-multiple version drifted to 12:30am Apr 7 and printed Apr 7.
      const end = etEndOfDayAfterDays(new Date('2026-03-08T04:30:00Z'), 30);
      expect(etString(end)).toBe('4/7/2026, 00:00:00');
    });

    it('a late-evening EDT closeout crossing fall-back keeps the calendar contract', () => {
      // Oct 31 2026 11:30pm EDT + 30 ET days = Nov 30; end = Dec 1 00:00 ET.
      const end = etEndOfDayAfterDays(new Date('2026-11-01T03:30:00Z'), 30);
      expect(etString(end)).toBe('12/1/2026, 00:00:00');
    });

    it('the plain mid-season case is unchanged', () => {
      // Aug 3 + 30 = Sep 2; end = Sep 3 00:00 ET.
      const end = etEndOfDayAfterDays(new Date('2026-08-03T16:00:00Z'), 30);
      expect(etString(end)).toBe('9/3/2026, 00:00:00');
    });
  });

  it('a transient reversal fault never raises the billing alert — the sweep retries it (r18 P2)', () => {
    // A deadlock or dropped connection is NOT "the money is gone": the
    // balance may fully cover the reversal, and telling the office to
    // collect $75 that was never missing is a false instruction a later
    // successful retry cannot retract. Only the typed insufficient-balance
    // refusal alerts.
    mockOffers = [{
      id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
      expires_at: new Date('2099-01-01'), credit_ledger_id: 'ledger-1',
    }];
    mockPostCreditMovement.mockRejectedValueOnce(new Error('deadlock detected'));
    return reverseInspectionCreditForBooking({ scheduledServiceId: 'svc-2' }).then((res) => {
      expect(res).toEqual({ reversed: 0 });
      expect(mockNotifyAdmin).not.toHaveBeenCalled();
      // No alert marker claimed either — the offer stays clean for retry.
      expect(mockUpdates.some((p) => p.reversal_alerted_at instanceof Date)).toBe(false);
    });
  });
});

describe('previewInspectionCreditReversalForBooking — the read-only mirror the IB cancel card pins', () => {
  const InvoiceService = require('../services/invoice');
  const redeemed = () => [{
    id: 'offer-1', customer_id: 'cust-1', amount: '75.00',
    created_at: new Date('2026-08-01'), expires_at: new Date('2099-01-01'),
    credit_ledger_id: 'ledger-1', source_scheduled_service_id: 'svc-insp',
  }];
  let unresolvedSpy;
  beforeEach(() => {
    unresolvedSpy = jest.spyOn(InvoiceService, 'previewUnresolvedInvoiceAfterCancelVoid').mockResolvedValue(false);
  });
  afterEach(() => unresolvedSpy.mockRestore());

  it('nothing redeemed against the booking → null, and the invoice gate is never read', async () => {
    mockOffers = [];
    expect(await previewInspectionCreditReversalForBooking('svc-2')).toBeNull();
    expect(unresolvedSpy).not.toHaveBeenCalled();
  });

  it('would reverse when nothing still earns it — and writes nothing', async () => {
    mockOffers = redeemed();
    const res = await previewInspectionCreditReversalForBooking('svc-2');
    expect(res).toEqual([{ id: 'offer-1', amount: 75, would_reverse: true, deferred: false }]);
    expect(mockUpdates).toEqual([]);
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
  });

  it('a live alternate booking in the window reads as a rebind (not reversed, not deferred)', async () => {
    mockOffers = redeemed();
    mockAlternates = [{ id: 'svc-other' }];
    const res = await previewInspectionCreditReversalForBooking('svc-2');
    expect(res).toEqual([{ id: 'offer-1', amount: 75, would_reverse: false, deferred: false }]);
    expect(mockUpdates).toEqual([]);
  });

  it('judges the invoice gate AFTER the void: the ids the void would resolve are passed through', async () => {
    mockOffers = redeemed();
    await previewInspectionCreditReversalForBooking('svc-2', { voidedInvoiceIds: ['inv-1'] });
    expect(unresolvedSpy).toHaveBeenCalledWith('svc-2', { voidedInvoiceIds: ['inv-1'] });
  });

  it('a failed read throws instead of reading as "no credit"', async () => {
    unresolvedSpy.mockRejectedValue(new Error('invoice gate unavailable'));
    mockOffers = redeemed();
    await expect(previewInspectionCreditReversalForBooking('svc-2')).rejects.toThrow('invoice gate unavailable');
  });

  it('an invoice still holding money after the void defers the offer (the real reversal alerts the office instead)', async () => {
    mockOffers = redeemed();
    unresolvedSpy.mockResolvedValue(true);
    const res = await previewInspectionCreditReversalForBooking('svc-2', { voidedInvoiceIds: [] });
    expect(res).toEqual([{ id: 'offer-1', amount: 75, would_reverse: false, deferred: true }]);
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
  });
});

describe('cancellation reversal hook — one shared seam, not N wired copies', () => {
  it('voidOpenInvoicesForCancelledService reverses even when there is nothing to void', async () => {
    // The reversal lives in the void helper's `finally` so EVERY cancel
    // path that voids gets it for free (status-cancel, bulk, no-show,
    // offboarding, cancellation processor) — and a cancel with no open
    // invoice must still give the credit back.
    const InspectionCredit = require('../services/inspection-credit');
    const spy = jest.spyOn(InspectionCredit, 'reverseInspectionCreditForBooking')
      .mockResolvedValue({ reversed: 0 });
    try {
      const InvoiceService = require('../services/invoice');
      mockOffers = []; // invoice candidate scan resolves empty → early return path
      await InvoiceService.voidOpenInvoicesForCancelledService('svc-cancelled');
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ scheduledServiceId: 'svc-cancelled' }));
    } finally {
      spy.mockRestore();
    }
  });
});

describe('booking + redemption wiring — source contracts (routes too large to exercise here)', () => {
  const fs = require('fs');
  const path = require('path');

  it('graduating a held slot writes the booking marker on the SAME client (pre-push P0)', () => {
    // Both estimate-accept branches (one-time and recurring) book by
    // graduating the hold in commitReservation; the one-time path never
    // reaches the converter's marker, so the marker must live here.
    const source = fs.readFileSync(path.join(__dirname, '../services/slot-reservation.js'), 'utf8');
    expect(source).toContain("await require('./inspection-credit').markBookingForInspectionCredit(client, {");
  });

  it('card-approved credit-free bookings stamp the dedicated event source and every adoption path excludes it (W0B #3648 r7 pre-push P0)', () => {
    const { CREDIT_FREE_CARD_EVENT_SOURCE } = require('../services/inspection-credit');
    expect(CREDIT_FREE_CARD_EVENT_SOURCE).toBe('ib_card_credit_free');
    // The IB executor stamps the dedicated source ONLY on the pinned
    // (card-approved credit-free) path — an unpinned direct call keeps the
    // plain adoptable source.
    const tools = fs.readFileSync(path.join(__dirname, '../services/intelligence-bar/tools.js'), 'utf8');
    expect(tools).toContain("source: input._inspection_credit_amount !== undefined");
    expect(tools).toContain(".CREDIT_FREE_CARD_EVENT_SOURCE");
    // All three adoption/mint paths carry the exclusion: the shared
    // evidence probe (provenBookingInWindow), the hourly sweep's provable
    // join, and the rebind-to-children anchor scan. A timestamp cannot
    // encode serialized order (recovery backdates created_at to the
    // promise moment), so the source predicate is the only thing standing
    // between a late offer and a booking whose card said no credit.
    const credit = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    const joined = credit.split("COALESCE(e.source, '') <> ?").length - 1;
    const plain = credit.split("COALESCE(source, '') <> ?").length - 1;
    expect(joined).toBe(2);
    expect(plain).toBe(1);
  });

  it('phone bookings earn evidence at the AI insert, in the booking transaction', () => {
    // The outbound office-review hold was removed (owner directive
    // 2026-08-11): every auto-booked phone sale writes durable evidence in
    // the same transaction as the insert. The confirm hook keeps its own
    // marker call for legacy pending rows created before the removal.
    const callProc = fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    expect(callProc).toContain("markBookingForInspectionCredit(trx, {");
    const confirmHook = fs.readFileSync(path.join(__dirname, '../services/outbound-review-confirm.js'), 'utf8');
    expect(confirmHook).toContain("markBookingForInspectionCredit(db, {");
  });

  it('redemption runs BEFORE the invoice mints/delivers on both conversion paths (pre-push P0)', () => {
    // The hourly sweep alone let the customer receive — or pay — the full
    // invoice before the promised $75 existed. Global-pool conversions
    // redeem before converter step 4; the public accept (converter rides
    // the accept trx, bookings invisible to the redeemer until commit)
    // redeems post-commit before delivery, where the send-time auto-apply
    // consumes the balance.
    const converter = fs.readFileSync(path.join(__dirname, '../services/estimate-converter.js'), 'utf8');
    expect(converter).toContain('if (firstScheduledServiceId && !usingCallerDatabase) {');
    const acceptRoute = fs.readFileSync(path.join(__dirname, '../routes/estimate-public.js'), 'utf8');
    const redeemAt = acceptRoute.indexOf("createdBy: 'system:inspection_credit_estimate_accept'");
    const deliveryAt = acceptRoute.indexOf('Post-commit invoice delivery for every accept-minted invoice');
    expect(redeemAt).toBeGreaterThan(-1);
    expect(deliveryAt).toBeGreaterThan(redeemAt);
  });
});

describe('closeout route wiring — source contracts (the completion route is too large to exercise here)', () => {
  const fs = require('fs');
  const path = require('path');

  it('the promise moment is the COMMITTED closeout instant, never the retry clock (pre-push P0)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    // On a crash-resume, `record` is the previously committed service_records
    // row; stamping the retry time instead would fail the ordering guard for
    // any booking made between closeout and retry, permanently denying the
    // promised credit (the offer would exist, so recovery adoption never runs).
    expect(source).toContain("...(record?.created_at ? { now: new Date(record.created_at) } : {}),");
    // And the expiry window stays anchored to the inspection's service date.
    expect(source).toContain('...(inspectionMoment ? { windowAnchor: inspectionMoment } : {}),');
  });

  it('a completion resume re-promises the CLOSEOUT terms, never the live config (r23 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    // A crash-resume can run after a pricing-config change; the offer must
    // carry the amount and window frozen with the consent marker — the same
    // source the recovery sweep reads.
    expect(source).toContain("const frozenCreditTerms = parseJsonObject(record.service_data)?.inspectionCreditTerms || null;");
    expect(source).toContain('...(Number(frozenCreditTerms?.amount) > 0 ? { amount: Number(frozenCreditTerms.amount) } : {}),');
    expect(source).toContain('...(Number(frozenCreditTerms?.windowDays) > 0 ? { windowDays: Number(frozenCreditTerms.windowDays) } : {}),');
    // And the terms frozen at closeout are themselves service-aware —
    // rodent freezes the fee it SOLD for (the visit's invoice amount), so
    // an inspection accepted at $125 before the fee dropped to $75 still
    // freezes $125 (#3521 r1 P0); the live config only when nothing sold.
    expect(source).toContain('amount: InspectionCredit.closeoutCreditAmountForServiceKey(completionProfile?.serviceKey || null, null),');
    // The locked branch re-resolves the sold amount from the LOCKED row when
    // the pre-lock pass produced none (a repoint into an inspection that won
    // the race must still freeze the promised face, not the live fee).
    expect(source).toContain('await IC.soldInspectionAmountForVisit(trx, lockedSvcRow || svc),');
    expect(source).not.toContain('amount: InspectionCredit.configuredCreditAmountForServiceKey(');
    expect(source).not.toContain('amount: InspectionCredit.configuredCreditAmount(),');
  });

  it('the receipt resend keys on the OFFER, not on first creation (r23 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    // A crash between the offer insert and the resend queue leaves the
    // retry returning already_offered with the memo still unsent — and the
    // recovery sweep skips the visit because its offer exists. The resend
    // is idempotent per offer, so it queues whenever an offerId is known.
    expect(source).toContain('if (inspectionCreditOffer?.offerId) {');
    expect(source).not.toContain('inspectionCreditOffer?.recorded && inspectionCreditOffer.offerId');
  });

  it('both closeout gates use the shared inspection predicate, never the bare category (r24 P0)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    // rodent_inspection's typed profile is category 'rodent' — a bare
    // category === 'inspection' gate silently excludes it, so neither the
    // durable marker nor the offer ever fires for the one service whose
    // estimator promise the credit must honor.
    // The serviceData literal judges the pre-lock profile; the in-trx
    // adjustment and the offer leg judge the LOCKED effective profile
    // (r32 P2) — three predicate sites total, zero bare-category gates.
    const preLock = source.match(/isCreditableInspectionProfile\(completionProfile\)/g) || [];
    const locked = source.match(/isCreditableInspectionProfile\(effectiveCompletionProfile\)/g) || [];
    expect(preLock.length).toBe(1); // marker freeze in the literal
    expect(locked.length).toBe(2); // locked adjustment + offer creation
    // The sold amount is resolved ONLY from the locked row inside the
    // transaction, for every eligible inspection (#3521 uncapped P0) —
    // never from a pre-lock read.
    expect(source).not.toContain('soldInspectionAmountForVisit(db, svc)');
    expect(source).toContain('} else if (lockedEligible) {');
    expect(source).not.toMatch(/completionProfile\?\.category \|\| ''\) === 'inspection'/);
    // The client renders the opt-out for rodent inspections too.
    const client = fs.readFileSync(path.join(__dirname, '../../client/src/pages/admin/SchedulePage.jsx'), 'utf8');
    expect(client).toContain('service.completionProfile?.serviceKey === "rodent_inspection"');
  });

  it('every non-live transition runs the money seam in the ONE shared status writer (r25 P1)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/job-status.js'), 'utf8');
    // 'skipped' reached no route branch that ran the void/reversal seam,
    // leaving a skipped visit's redeemed credit spendable until the hourly
    // sweep. The seam lives in the shared writer's post-commit hook so no
    // transition surface can forget it.
    const guardAt = source.indexOf("['cancelled', 'skipped', 'no_show'].includes(String(toStatus || ''))");
    const seamAt = source.indexOf("require('./invoice').voidOpenInvoicesForCancelledService(jobId)");
    expect(guardAt).toBeGreaterThan(-1);
    expect(seamAt).toBeGreaterThan(guardAt); // seam sits inside the non-live branch
  });

  it('the already-no_show replay re-runs the money seam (r25 P1)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../routes/admin-dispatch.js'), 'utf8');
    // A crash between the no-show status commit and its post-success block
    // loses the seam; the idempotent same-status retry is the recovery
    // vehicle, so it must run the helper before returning success.
    const replayAt = source.indexOf('alreadyNoShow: true');
    const seamAt = source.indexOf("require('../services/invoice').voidOpenInvoicesForCancelledService(svc.id)");
    expect(replayAt).toBeGreaterThan(-1);
    expect(seamAt).toBeGreaterThan(-1);
    expect(seamAt).toBeLessThan(replayAt); // seam runs before the replay success returns
  });

  it('the existing-appointment accept writes booking evidence in the accept trx (r25 P1)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../routes/estimate-public.js'), 'utf8');
    // The direct-update adoption path commits a real booking; without an
    // event the ordering guard falls back to the placeholder row's
    // created_at and the promised credit silently never redeems.
    expect(source).toContain("markBookingForInspectionCredit(trx, {");
    expect(source).toContain("source: 'estimate_accept_existing_appointment'");
  });

  it('the receipt memo answers to the persisted offer, never the live gate (r25 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/invoice-email.js'), 'utf8');
    // A recovered dark-mode resend consumes its offer-scoped idempotency
    // key on THIS send — rendering it memo-less would permanently strand
    // the written deadline. Offers only exist for promises made while
    // live, so the offer row is the authority.
    const memoFnAt = source.indexOf('async function inspectionCreditMemoForInvoice');
    const memoFnEnd = source.indexOf('\n}', memoFnAt);
    const memoFn = source.slice(memoFnAt, memoFnEnd);
    expect(memoFnAt).toBeGreaterThan(-1);
    expect(memoFn).not.toContain("isEnabled('inspectionCredit')");
  });

  it('a deterministic resend miss raises the once-per-offer office alert (r25 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    // sendReceiptEmail reports no-recipient / suppressed / unavailable as
    // { ok:false } without throwing; this resend carries the only written
    // deadline, so a silent miss strands the promise. Deduped replays
    // return ok:true, so replays never false-alert.
    const sentCheckAt = source.indexOf('if (!sent?.ok) {');
    const alertAt = source.indexOf("alertOfficeOnce('receipt_resend_failed'");
    expect(sentCheckAt).toBeGreaterThan(-1);
    expect(alertAt).toBeGreaterThan(sentCheckAt);
  });

  it('the schedule route runs the no-show seam in its ONLY reachable no-show leg (r26 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../routes/admin-schedule.js'), 'utf8');
    // Fresh no_show targets are rejected (no_show_wrong_route), so a
    // post-rejection `toStatus === 'no_show'` seam block was dead code —
    // the idempotent already-no_show replay is the one leg that can run,
    // and it must carry the seam.
    const replayAt = source.indexOf('alreadyNoShow: true');
    const seamAt = source.indexOf('no-show replay money seam');
    expect(replayAt).toBeGreaterThan(-1);
    expect(seamAt).toBeGreaterThan(-1);
    expect(seamAt).toBeLessThan(replayAt); // seam precedes the replay success
    // The unreachable block stays deleted.
    expect(source).not.toContain('no-show invoice void sweep failed');
  });

  // Codex #4737 r5 P1: assessments are excluded where evidence is recorded
  // AND everywhere it is selected, not only at the final mint.
  it('free assessments are excluded from credit evidence at record time and in every selection query', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    const callbackFilters = (source.match(/COALESCE\((s\.)?is_callback, false\) = false/g) || []).length;
    const assessmentFilters = (source.match(/\.whereRaw\(notAssessmentSql\(/g) || []).length;
    expect(assessmentFilters).toBe(callbackFilters);
    const fnAt = source.indexOf('async function markBookingForInspectionCredit');
    const insertAt = source.indexOf("sp('inspection_credit_booking_events')", fnAt);
    const checkAt = source.indexOf('isAssessmentBooking(booked, sp)', fnAt);
    expect(checkAt).toBeGreaterThan(fnAt);
    expect(checkAt).toBeLessThan(insertAt);
  });

  it('booking evidence freezes its moment at call time, not at retry time (r26 P2, r16 carry-through)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    // The post-commit retry reuses eventRow; a DB-default created_at would
    // stamp the RETRY time and shift the ordering evidence past a deadline
    // the booking actually beat. PR #3361 r16 lets an explicit RETRY caller
    // pass the ORIGINAL instant (bookedAt) — same invariant, one level up:
    // the moment is frozen once and every write carries it.
    const fnAt = source.indexOf('async function markBookingForInspectionCredit');
    const rowAt = source.indexOf('const eventRow = {', fnAt);
    const frozenAt = source.indexOf('created_at: bookedAt ? new Date(bookedAt) : new Date(),', rowAt);
    const tryAt = source.indexOf('try {', fnAt);
    expect(frozenAt).toBeGreaterThan(rowAt);
    expect(frozenAt).toBeLessThan(tryAt); // frozen BEFORE the first insert attempt
  });

  it('the IB booking commits its evidence in the SAME transaction (r31 P2)', () => {
    const ib = fs.readFileSync(path.join(__dirname, '../services/intelligence-bar/tools.js'), 'utf8');
    // A crash between a bare insert and a follow-up event write left a
    // live booking the sweep refuses to infer from (bare rows can be
    // seeders), permanently stranding any open offer.
    // #3109 rung-6 / #3454 rung-1: the tool opens db.transaction, takes the
    // (gated) occupancy lock, then the comms fence (lockCustomerComms), then
    // the credit-advisory/liveness block (GH r10), then inserts — the marker
    // still rides that same trx as the insert. Located independently: the
    // fence and the insert are no longer adjacent literals.
    const trxAt = ib.indexOf('await lockCustomerComms(trx, customer_id);');
    const insertAt = ib.indexOf("const [created] = await trx('scheduled_services').insert({", trxAt);
    const markerAt = ib.indexOf('markBookingForInspectionCredit(trx, {', insertAt);
    const trxEndAt = ib.indexOf('\n  });', trxAt);
    expect(trxAt).toBeGreaterThan(-1);
    expect(insertAt).toBeGreaterThan(trxAt); // insert under the comms fence
    expect(markerAt).toBeGreaterThan(insertAt);
    expect(markerAt).toBeLessThan(trxEndAt); // marker rides the same trx
  });

  it('a failed evidence write leaves a DURABLE outbox the sweep replays (r31 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    // The in-memory retry dies with a restart, and redemption is
    // evidence-required — the outbox commits WITH the booking (same trx)
    // and the sweep re-inserts the event with the FROZEN booking moment.
    const catchAt = source.indexOf('const recoverEvidence = async (attempt)');
    const outboxAt = source.indexOf("reason: 'booking_evidence_outbox'");
    expect(outboxAt).toBeGreaterThan(-1);
    expect(outboxAt).toBeLessThan(catchAt); // outbox written before the volatile retry arms
    expect(source).toContain('connection: trx,'); // committed with the booking
    // The sweep replay filters to outbox rows still missing their event.
    expect(source).toContain("NOT EXISTS (SELECT 1 FROM inspection_credit_booking_events e WHERE e.scheduled_service_id = (notifications.metadata->>'scheduledServiceId')::uuid)");
  });

  it('the durable audit re-queues undelivered PAID resends without double-mailing normal receipts (r31/r34 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    // email_messages is the durable send record. "Delivered" = the
    // offer-scoped key OR any templated receipt for the visit's paid
    // invoice (trigger_event_id 'invoice_receipt:<id>') sent AFTER the
    // offer existed — the ordinary post-closeout receipt already carries
    // the memo, and keying on the offer key alone re-emailed every normal
    // customer a duplicate.
    expect(source).toContain("m.idempotency_key = 'inspection-credit-offer-' || o.id::text");
    expect(source).toContain("'invoice_receipt:' || invoices.id::text");
    // updated_at (row materialization), never the backdated promise
    // moment (r35 P2): a receipt sent before a recovery-created offer
    // existed could not carry the memo and must not read as delivered.
    expect(source).toContain('m.created_at >= o.updated_at');
    expect(source).not.toContain('m.created_at >= o.created_at');
  });

  it('while dark the sweep redeems standing-promise offers only; expiry stays paused (r34 P0, r35 P0)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    // Both dark restrictions classify by the FROZEN offer key — no
    // service_id FK joins (null on graduated holds / legacy rows).
    expect(source).toContain("openQ.where({ source_service_key: 'rodent_inspection' });");
    expect(source).toContain("provableQ.where('o.source_service_key', 'rodent_inspection');");
    expect(source).not.toContain("'sv.service_key', 'rodent_inspection'");
    // The insert freezes the closeout-resolved key onto the offer row.
    expect(source).toContain('source_service_key: serviceKey || null,');
    // And the dark return still precedes the expiry pass.
    const darkReturnAt = source.indexOf("reason: 'feature_disabled' };", source.indexOf('standing-promise redeemed'));
    const expiryAt = source.indexOf('Expiry pass, equally starvation-proof');
    expect(darkReturnAt).toBeGreaterThan(-1);
    expect(darkReturnAt).toBeLessThan(expiryAt);
  });

  it('quiet backfills record no promise and the replay path fast-redeems (r35 P2)', () => {
    const dispatch = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    // All three credit legs carry the backfill guard: the marker literal,
    // the locked adjustment, and the offer leg.
    const markerGuard = dispatch.indexOf('...(offerInspectionCredit\n              && !isBackfillCompletion');
    const lockedGuard = dispatch.indexOf('const lockedEligible = offerInspectionCredit\n              && !isBackfillCompletion');
    const offerGuard = dispatch.indexOf('if (inspectionCreditConsented\n      // Quiet backfills record no promise');
    expect(markerGuard).toBeGreaterThan(-1);
    expect(lockedGuard).toBeGreaterThan(-1);
    expect(offerGuard).toBeGreaterThan(-1);
    // The self-book double-submit replay redeems too — the retry IS the
    // recovery path for a response lost after commit.
    const booking = fs.readFileSync(path.join(__dirname, '../routes/booking.js'), 'utf8');
    expect(booking).toContain("createdBy: 'system:inspection_credit_self_book_replay'");
    // And the frozen terms carry the resolved key for FK-less recovery.
    expect(dispatch).toContain('serviceKey: completionProfile?.serviceKey || null,');
    // On a resume the FROZEN key outranks the live re-resolution (r36 P2)
    // — a repoint between closeout and retry must not re-key the offer
    // away from the standing-promise classification.
    expect(dispatch).toContain('serviceKey: frozenCreditTerms?.serviceKey || effectiveCompletionProfile?.serviceKey || null,');
    // Adopted existing appointments RESTAMP their booking moment to the
    // accept (r37 P2) — a pre-offer placeholder event would otherwise make
    // the ordering guard reject the promised credit; every other surface
    // keeps first-write-wins.
    const estimate = fs.readFileSync(path.join(__dirname, '../routes/estimate-public.js'), 'utf8');
    expect(estimate).toContain('restamp: true,');
    const service = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    expect(service).toContain('await insertQ.merge({ created_at: eventRow.created_at, source: eventRow.source });');
    // And the call-processor's idempotency replay fast-redeems like the
    // self-book replay (r37 P2).
    const callProc = fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    expect(callProc).toContain("createdBy: 'system:inspection_credit_call_booking_replay'");
    // The already-accepted estimate retry redeems too (r38 P2) — the
    // retry hands back the persisted pay link, so the credit must be in
    // the balance first.
    expect(estimate).toContain("createdBy: 'system:inspection_credit_estimate_accept_replay'");
  });

  it('outbox writes are savepoint-isolated; only provider-taken sends count as delivered (r38 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    // A failed outbox insert poisons the caller's Postgres trx unless
    // isolated — the savepoint keeps a notification hiccup from rolling
    // back the booking the ladder protects.
    const outboxAt = source.indexOf("reason: 'booking_evidence_outbox'");
    const spAt = source.lastIndexOf('await trx.transaction(async (sp) => {', outboxAt);
    expect(outboxAt).toBeGreaterThan(-1);
    expect(spAt).toBeGreaterThan(-1);
    expect(source.slice(spAt, outboxAt)).toContain('notifyAdmin'); // the outbox rides the savepoint
    // Blocked/failed/stale-queued message rows keep the audit re-queueing.
    expect(source).toContain(".whereIn('m.status', ['sent', 'delivered', 'opened', 'clicked'])");
  });

  it('both schedule serializers forward the lookup-failed marker (r34 P2)', () => {
    const schedule = fs.readFileSync(path.join(__dirname, '../routes/admin-schedule.js'), 'utf8');
    const matches = schedule.match(/completionProfileLookupFailed: projectCompletionContext\.completionProfileLookupFailed === true/g) || [];
    expect(matches.length).toBe(2); // day + week views
  });

  it('marker-only booking paths fast-redeem after their event writes (r26/r27 P2)', () => {
    // A Charge Now / pay link sent before the hourly sweep would collect
    // the full amount while the credit strands afterwards.
    const ib = fs.readFileSync(path.join(__dirname, '../services/intelligence-bar/tools.js'), 'utf8');
    expect(ib).toContain("createdBy: 'system:inspection_credit_ib_booking'");
    const confirm = fs.readFileSync(path.join(__dirname, '../services/outbound-review-confirm.js'), 'utf8');
    expect(confirm).toContain("createdBy: 'system:inspection_credit_outbound_confirm'");
    const callProc = fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    expect(callProc).toContain("createdBy: 'system:inspection_credit_call_booking'");
    const availability = fs.readFileSync(path.join(__dirname, '../services/availability.js'), 'utf8');
    expect(availability).toContain("createdBy: 'system:inspection_credit_availability_confirm'");
  });

  it('the outbound-confirm fast redeem requires the evidence write to land (r27 P2)', () => {
    const confirm = fs.readFileSync(path.join(__dirname, '../services/outbound-review-confirm.js'), 'utf8');
    // The outbound row was inserted when the AI opened the pending review;
    // without an event the redeemer falls back to that placeholder
    // created_at — a row opened in-window but confirmed after expiry would
    // mint a credit the booking did not earn. The sweep (event-only)
    // recovers once the post-commit retry lands the event. The gate accepts
    // an ALREADY-PRESENT event too (marked === 0 — e.g. the completion
    // transition committed it in-trx, PR #3361 r13): redeeming from an
    // existing event uses the true moment; only a THROWN write (no event)
    // defers to the retry + sweep.
    const markedAt = confirm.indexOf('const marked = await');
    const gateAt = confirm.indexOf('if (marked === 1 || marked === 0) {');
    const redeemAt = confirm.indexOf("createdBy: 'system:inspection_credit_outbound_confirm'");
    expect(markedAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(markedAt);
    expect(redeemAt).toBeGreaterThan(gateAt); // redeem sits inside the gate
  });

  it('the v1 cancel seam runs only when the cancel actually committed (r29 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../routes/admin-services.js'), 'utf8');
    // A cancel racing a completion reconciles to ok:true state:'complete' —
    // running the seam then voids the COMPLETED visit's open invoice.
    const gateAt = source.indexOf("if (result.state === 'cancelled') {");
    const seamAt = source.indexOf('voidOpenInvoicesForCancelledService(req.params.id)');
    expect(gateAt).toBeGreaterThan(-1);
    expect(seamAt).toBeGreaterThan(gateAt); // seam sits inside the gate
  });

  it('callbacks stay out of the sweep working set; reversal rides the shared seam (r33 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    // Both the evidence selector AND the redemption sweep exclude
    // callbacks — unmintable rows must not spend the hourly limit.
    const filters = source.match(/COALESCE\(s\.is_callback, false\) = false/g) || [];
    expect(filters.length).toBe(2); // provenBookingInWindow + the provable join
    // The rebind DESCENDANT probes and the rebind lock exclude callbacks
    // too (r36 P2) — a free re-service child must not keep a redeemed
    // offer alive when no collectible booking remains.
    const childFilters = source.match(/COALESCE\(is_callback, false\) = false/g) || [];
    expect(childFilters.length).toBe(2); // lineage probe + cross-anchor probe
    expect(source).toContain('|| booking.is_callback === true'); // rebind lock
    // The stale-reversal loop routes through the ONE shared seam, so a
    // crash-lost cancellation's open invoice is voided before reversal
    // instead of alert-deferring forever.
    expect(source).toContain("voidOpenInvoicesForCancelledService(row.booking_id)");
    const invoice = fs.readFileSync(path.join(__dirname, '../services/invoice.js'), 'utf8');
    expect(invoice).toContain('voided.inspectionCreditReversal = rev;');
  });

  it('outbound-review confirmation commits its evidence IN the transition trx (r33 P2)', () => {
    const jobStatus = fs.readFileSync(path.join(__dirname, '../services/job-status.js'), 'utf8');
    // The post-commit hook can be lost to a deploy; redemption is
    // evidence-required, so the event rides the confirmation commit.
    const confirmAt = jobStatus.indexOf("if (String(toStatus || '') === 'confirmed') {");
    const markerAt = jobStatus.indexOf('markBookingForInspectionCredit(t, {', confirmAt);
    expect(confirmAt).toBeGreaterThan(-1);
    expect(markerAt).toBeGreaterThan(confirmAt); // marker inside the confirm branch, on the trx
    // Scoped to the office-review pending set (outbound-review + voice-agent
    // bookings — call-booking-source-actions.OFFICE_REVIEW_PENDING_SOURCE_ACTIONS).
    expect(jobStatus).toContain('OFFICE_REVIEW_PENDING_SOURCE_ACTIONS'); // scoped to office-review rows
  });

  it('the dispatch feed serializes the lookup-failed marker beside credit availability (r33 P2)', () => {
    const dispatch = fs.readFileSync(path.join(__dirname, '../routes/admin-dispatch.js'), 'utf8');
    // DispatchPageV2 reuses CompletionPanel — without this marker a
    // resolver outage on THIS feed would fabricate a default opt-in.
    expect(dispatch).toContain('completionProfileLookupFailed: dispatchProfileLookupFailed === true');
  });

  it('a hidden credit control never fabricates an explicit opt-in (r32 P2)', () => {
    const client = fs.readFileSync(path.join(__dirname, '../../client/src/pages/admin/SchedulePage.jsx'), 'utf8');
    // A failed profile lookup hides the toggle; the payload omits the
    // field (undefined drops from JSON) so the server's default-on ruling
    // applies against its OWN resolution, not a fabricated choice.
    expect(client).toContain('offerInspectionCredit: service.completionProfileLookupFailed === true');
  });

  it('the tokenized receipt page carries the credit memo (r28 P2)', () => {
    // The SMS receipt leg only sends the page link — without the memo on
    // the page, an email-less customer never sees the written deadline and
    // the live-invoice alert suppression would be unearned.
    const route = fs.readFileSync(path.join(__dirname, '../routes/receipt-v2.js'), 'utf8');
    expect(route).toContain('inspectionCreditMemoForInvoice(data)');
    expect(route).toContain('creditMemo: creditMemo || null');
    const page = fs.readFileSync(path.join(__dirname, '../../client/src/pages/ReceiptPage.jsx'), 'utf8');
    expect(page).toContain('invoice.creditMemo && (');
  });

  it('the no-channel alert rechecks after the completion handler settles (r27 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    // setImmediate can outrun the handler's invoice mint — a first miss
    // defers and rechecks instead of paging billing for a normal visit
    // whose invoice lands moments later.
    const fnAt = source.indexOf('function queueCreditReceiptResend');
    const deferAt = source.indexOf('if (attempt < 1) {', fnAt);
    const alertAt = source.indexOf("alertOfficeOnce('no_receipt_channel'", fnAt);
    expect(deferAt).toBeGreaterThan(fnAt);
    expect(alertAt).toBeGreaterThan(deferAt); // defer decision precedes the alert
  });

  it('the no-receipt office alert waits out a LIVE unpaid invoice (r24 P2)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    // An ordinary pay-after-service inspection has no PAID invoice at
    // closeout, but its unpaid invoice delivers the memo on its own receipt
    // when it settles — alerting then would page billing on every normal
    // visit. Only a visit with no deliverable customer invoice at all
    // escalates to a human.
    const helperAt = source.indexOf('function queueCreditReceiptResend');
    // 'prepaid' excluded (r29 P2): a credit-covered completion invoice is
    // flipped to prepaid with NO receipt leg — it is not a channel.
    const guardAt = source.indexOf("whereNotIn('status', [...CANCELLED_SERVICE_RESOLVED_STATUSES, 'prepaid'])", helperAt);
    const alertAt = source.indexOf("alertOfficeOnce('no_receipt_channel'", helperAt);
    expect(helperAt).toBeGreaterThan(-1);
    expect(guardAt).toBeGreaterThan(helperAt);
    expect(alertAt).toBeGreaterThan(guardAt); // guard runs before the alert
  });
});

describe('kill-switch posture — what must keep working while dark', () => {
  it('records booking EVIDENCE while dark, so a later gate-on can honor it', async () => {
    mockGateOn = false;
    const db = require('../models/db');
    const n = await markBookingForInspectionCredit(db, {
      customerId: 'cust-1', scheduledServiceId: 'svc-2', source: 'self_book',
    });
    // The event is a fact, not money — skipping it while dark would make an
    // offer promised beforehand unprovable and silently expire it.
    expect(n).toBe(1);
  });

  it('sweeps REVERSALS while dark but credits nothing', async () => {
    mockGateOn = false;
    const res = await sweepInspectionCreditRedemptions();
    // Crediting is paused...
    expect(res.redeemed).toBe(0);
    expect(res.reason).toBe('feature_disabled');
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
    // ...but the reversal half still ran (a cancelled booking's credit must
    // not stay spendable through a kill-switch period).
    expect(res).toHaveProperty('reversed');
  });

  it('the sweep audits open offers for a receipt channel — durable, never just a timer (r30 P2)', async () => {
    // The closeout-time recheck is an in-memory timer; a restart during
    // its wait dropped the no-channel alert forever (marker recovery skips
    // visits whose offer exists). The hourly sweep re-runs the channel
    // decision for open offers, pre-filtered to visits with NO paid
    // invoice so the resend helper's PDF path never runs from the sweep.
    await sweepInspectionCreditRedemptions();
    expect(mockChainCalls.some((c) => c.m === 'whereNotExists')).toBe(true);
    // And the queued recheck skips the volatile defer (source contract).
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '../services/inspection-credit.js'), 'utf8');
    expect(source).toContain('queueCreditReceiptResend({ scheduledServiceId: row.visit_id, offerId: row.id, attempt: 1 })');
  });

  it('recovers a COMMITTED opt-in marker while dark — the kill switch stops new promises, not old ones (r24 P2)', async () => {
    // A closeout that committed its marker while the lane was LIVE, whose
    // offer insert then crashed, must not stay stranded because the gate
    // went dark before the hourly recovery ran. Redemption stays gated —
    // the offer row is the record of the promise, not money.
    mockGateOn = false;
    mockOffers = [{
      id: 'svc-9', customer_id: 'cust-1', service_id: 'svcdef-1',
      record_id: 'rec-1', service_date: '2026-08-01',
      closed_out_at: new Date('2026-08-01T20:00:00Z'),
      frozen_terms: { amount: 75, windowDays: 30 },
    }];
    const res = await sweepInspectionCreditRedemptions();
    expect(res.recovered).toBe(1);
    expect(res.reason).toBe('feature_disabled');
    // Still NO money while dark.
    expect(res.redeemed).toBe(0);
    expect(mockPostCreditMovement).not.toHaveBeenCalled();
  });
});

describe('window + receipt copy', () => {
  it('rodent_inspection is a creditable inspection despite its family category (r24 P0)', () => {
    // The typed rodent-family cutover filed rodent_inspection's profile
    // under category 'rodent' — gating the credit on the category alone
    // silently excluded the one service whose estimator promise ($125
    // creditable) the credit must honor.
    expect(isCreditableInspectionProfile({ category: 'inspection', serviceKey: 'wdo_walkthrough' })).toBe(true);
    expect(isCreditableInspectionProfile({ category: 'rodent', serviceKey: 'rodent_inspection' })).toBe(true);
    // termite_inspection is category 'termite' since 20260713100000 (r30 P2)
    expect(isCreditableInspectionProfile({ category: 'termite', serviceKey: 'termite_inspection' })).toBe(true);
    expect(isCreditableInspectionProfile({ category: 'termite', serviceKey: 'termite_spot_treatment' })).toBe(false);
    expect(isCreditableInspectionProfile({ category: 'rodent', serviceKey: 'rodent_trapping_exclusion' })).toBe(false);
    expect(isCreditableInspectionProfile({ category: 'pest', serviceKey: 'pest_control' })).toBe(false);
    expect(isCreditableInspectionProfile(null)).toBe(false);
  });

  it('rodent carries a STANDING promise independent of the gate; termite does not (r31 P0)', () => {
    const { carriesStandingCreditPromise } = require('../services/inspection-credit');
    // The public estimator prints "$125 creditable for 14 days" on rodent
    // tokenized estimates — a keep-working surface that predates this
    // lane, so its marker/offer persist while the gate is dark. Termite
    // has no estimator-quoted creditable fee and stays fully gated.
    expect(carriesStandingCreditPromise('rodent_inspection')).toBe(true);
    expect(carriesStandingCreditPromise('termite_inspection')).toBe(false);
    expect(carriesStandingCreditPromise(null)).toBe(false);
    // And the closeout marker gate honors it (source contract).
    const fs = require('fs');
    const path = require('path');
    const dispatch = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    expect(dispatch).toContain("|| require('../services/inspection-credit').carriesStandingCreditPromise(completionProfile?.serviceKey))");
  });

  it('a pg DATE object anchors the window on its OWN ET day, never the previous (r30 P1)', () => {
    const { etDateOnlyToDate } = require('../services/inspection-credit');
    const etDay = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    // DATE columns parse to midnight-UTC Dates, which ET formatting rolls
    // back a day — passed through unchanged, an Aug 5 inspection's window
    // anchored on Aug 4 and expired the promise a day early.
    expect(etDay(etDateOnlyToDate(new Date('2026-08-05T00:00:00Z')))).toBe('2026-08-05');
    // And the derived expiry names the right last-bookable day.
    const expiry = etEndOfDayAfterDays(etDateOnlyToDate(new Date('2026-08-05T00:00:00Z')), 30);
    expect(etDay(new Date(expiry.getTime() - 1000))).toBe('2026-09-04');
    // String date-only values keep their existing noon-ET behavior.
    expect(etDay(etDateOnlyToDate('2026-08-05'))).toBe('2026-08-05');
  });

  it('honors the existing rodent precedent, defaults everything else', () => {
    // rodent_inspection carries creditable_within_days in pricing_config.
    expect(creditWindowDaysForServiceKey('rodent_inspection')).toBeGreaterThan(0);
    expect(creditWindowDaysForServiceKey('wdo_inspection')).toBe(DEFAULT_CREDIT_WINDOW_DAYS);
    expect(creditWindowDaysForServiceKey(null)).toBe(DEFAULT_CREDIT_WINDOW_DAYS);
  });

  it('validates the admin-editable credit like every other money config', () => {
    const { validatePricingConfigData } = require('../routes/admin-pricing-config');
    expect(validatePricingConfigData('inspection_credit', { amount: 75, creditableWithinDays: 30 }).ok).toBe(true);
    expect(validatePricingConfigData('inspection_credit', { amount: 750, creditableWithinDays: 30 }).ok).toBe(false);
    expect(validatePricingConfigData('inspection_credit', { amount: 0, creditableWithinDays: 30 }).ok).toBe(false);
    expect(validatePricingConfigData('inspection_credit', { amount: 75.001, creditableWithinDays: 30 }).ok).toBe(false);
    expect(validatePricingConfigData('inspection_credit', { amount: 75, creditableWithinDays: 0 }).ok).toBe(false);
    expect(validatePricingConfigData('inspection_credit', { amount: 75, creditableWithinDays: 400 }).ok).toBe(false);
    expect(validatePricingConfigData('inspection_credit', { amount: 75, creditableWithinDays: 1.5 }).ok).toBe(false);
  });

  it('names the LAST BOOKABLE day, not the exclusive expiry instant (r22 P1)', () => {
    // expires_at is ET midnight OPENING the day after the window, so
    // formatting it directly said "book by September 3" while a September 3
    // booking fails the redemption guard.
    const expiry = etEndOfDayAfterDays(new Date('2026-08-03T16:00:00Z'), 30);
    const memo = inspectionCreditReceiptMemo({ amount: 75, expiresAt: expiry });
    expect(memo).toContain('September 2, 2026');
    expect(memo).not.toContain('September 3');
  });

  it('states a flat SERVICE credit with the frozen deadline — never "your inspection fee"', () => {
    const memo = inspectionCreditReceiptMemo({ amount: 75, expiresAt: '2026-09-02T12:00:00Z' });
    expect(memo).toContain('$75.00 service credit');
    expect(memo).toContain('September 2, 2026');
    // The credit is FLAT, so calling it the fee paid would misstate a
    // comped or $125 inspection.
    expect(memo).not.toMatch(/your inspection fee/i);
    expect(inspectionCreditReceiptMemo({ amount: 0, expiresAt: '2026-09-02' })).toBeNull();
    expect(inspectionCreditReceiptMemo({ amount: 75 })).toBeNull();
    expect(inspectionCreditReceiptMemo({})).toBeNull();
  });
});

describe('inspectionCreditMemoForVisit — the report-email channel (owner ruling 2026-08-12)', () => {
  it('announces an open unexpired offer with the frozen terms', async () => {
    mockOffers = [{ amount: '125.00', expires_at: LIVE_OFFER_EXPIRES_AT }];
    const memo = await inspectionCreditMemoForVisit('svc-1');
    expect(memo).toContain('$125.00 service credit');
    expect(memo).toContain(LIVE_OFFER_DEADLINE_TEXT);
    // Scoped to THIS visit's offer, never "the customer's earliest".
    expect(mockChainCalls.some(({ m, args }) => m === 'where'
      && args[0] && typeof args[0] === 'object'
      && args[0].source_scheduled_service_id === 'svc-1'
      && args[0].status === 'offered')).toBe(true);
  });

  it('says nothing without an open offer, a visit id, or parseable terms', async () => {
    expect(await inspectionCreditMemoForVisit('svc-1')).toBe('');
    expect(await inspectionCreditMemoForVisit(null)).toBe('');
    mockOffers = [{ amount: '125.00', expires_at: 'not-a-date' }];
    expect(await inspectionCreditMemoForVisit('svc-1')).toBe('');
  });

  it('works while the gate is dark — the persisted offer row is the authority', async () => {
    mockGateOn = false;
    mockOffers = [{ amount: '75.00', expires_at: LIVE_OFFER_EXPIRES_AT }];
    expect(await inspectionCreditMemoForVisit('svc-1')).toContain('service credit');
  });

  it('source contract: receipt and report email share ONE copy, and the report defers on a retryable verdict', () => {
    const fs = require('fs');
    const path = require('path');
    // The receipt memo delegates — the two surfaces can never state
    // different terms for the same visit.
    const invoiceEmail = fs.readFileSync(path.join(__dirname, '../services/invoice-email.js'), 'utf8');
    expect(invoiceEmail).toContain('inspectionCreditMemoForVisit(visitId)');
    expect(invoiceEmail).not.toContain("db('inspection_credit_offers')");
    // The report email takes the VERDICT off the loaded service row,
    // defers retryably when a marked visit's offer cannot be read, and
    // feeds the note to BOTH the template payload and the legacy
    // fallback renderer.
    const emailDelivery = fs.readFileSync(path.join(__dirname, '../services/service-report/email-delivery.js'), 'utf8');
    expect(emailDelivery).toContain('inspectionCreditReportNote(service)');
    expect(emailDelivery).toContain('if (creditVerdict.retryable)');
    expect(emailDelivery).toContain('retryable: true');
    expect(emailDelivery).toContain("inspection_credit_note: inspectionCreditNote || ''");
    const legacyCallSite = emailDelivery.indexOf('buildServiceReportV1Email({');
    expect(emailDelivery.indexOf('inspectionCreditNote,', legacyCallSite)).toBeGreaterThan(-1);
  });

  it('report verdict: unmarked visits send clean with ZERO queries', async () => {
    const verdict = await inspectionCreditReportNote({ scheduled_service_id: 'svc-1', service_data: '{}' });
    expect(verdict).toEqual({ note: '' });
    expect(mockChainCalls.length).toBe(0);
  });

  it('report verdict: a marked visit with an open offer sends the frozen terms', async () => {
    mockOffers = [{ amount: '125.00', expires_at: LIVE_OFFER_EXPIRES_AT, status: 'offered' }];
    const verdict = await inspectionCreditReportNote({
      scheduled_service_id: 'svc-1',
      service_data: JSON.stringify({ inspectionCreditOptIn: true }),
    });
    expect(verdict.retryable).toBeUndefined();
    expect(verdict.note).toContain('$125.00 service credit');
    expect(verdict.note).toContain(LIVE_OFFER_DEADLINE_TEXT);
  });

  it('report verdict: marked but offer missing or unreadable DEFERS — the send is once-ever (pre-push P1)', async () => {
    // Closeout-crash window: marker committed, offer waits on the hourly
    // recovery sweep. Sending now would permanently strip the terms.
    const marked = { scheduled_service_id: 'svc-1', service_data: JSON.stringify({ inspectionCreditOptIn: true }) };
    const missing = await inspectionCreditReportNote(marked);
    expect(missing.retryable).toBe(true);
    expect(missing.note).toBe('');
    // Transient lookup fault — same verdict.
    mockOffers = null; // pickRows()[0] throws
    const faulted = await inspectionCreditReportNote(marked);
    expect(faulted.retryable).toBe(true);
    expect(faulted.reason).toContain('lookup failed');
  });

  it('report verdict: a settled or lapsed offer sends clean — announcing it would be false', async () => {
    const marked = { scheduled_service_id: 'svc-1', service_data: JSON.stringify({ inspectionCreditOptIn: true }) };
    mockOffers = [{ amount: '125.00', expires_at: LIVE_OFFER_EXPIRES_AT, status: 'redeemed' }];
    expect(await inspectionCreditReportNote(marked)).toEqual({ note: '' });
    mockOffers = [{ amount: '125.00', expires_at: '2020-01-01T05:00:00Z', status: 'offered' }];
    expect(await inspectionCreditReportNote(marked)).toEqual({ note: '' });
  });

  it('migration registers the optional template variable both-sided', () => {
    const fs = require('fs');
    const path = require('path');
    const migration = fs.readFileSync(path.join(__dirname, '../models/migrations/20260812000000_service_report_inspection_credit_note.js'), 'utf8');
    // Allowlist + body must move together — a referenced-but-not-allowed
    // variable fails the send at validation.
    expect(migration).toContain('allowed_variables');
    expect(migration).toContain('optional_variables');
    expect(migration).toContain("'service.report_ready'");
  });
});

describe('closeoutCreditAmountForServiceKey (codex #3521 r1 P0)', () => {
  const IC = require('../services/inspection-credit');

  test('rodent freezes the SOLD fee when the visit billed one', () => {
    expect(IC.closeoutCreditAmountForServiceKey('rodent_inspection', 125)).toBe(125);
    expect(IC.closeoutCreditAmountForServiceKey('rodent_inspection', '75.00')).toBe(75);
  });

  test('rodent falls back to the configured fee when nothing was sold', () => {
    const configured = IC.configuredCreditAmountForServiceKey('rodent_inspection');
    expect(IC.closeoutCreditAmountForServiceKey('rodent_inspection', 0)).toBe(configured);
    expect(IC.closeoutCreditAmountForServiceKey('rodent_inspection', null)).toBe(configured);
    expect(IC.closeoutCreditAmountForServiceKey('rodent_inspection', 'n/a')).toBe(configured);
  });

  test('non-rodent inspections keep the flat configured credit regardless of the sold amount', () => {
    expect(IC.closeoutCreditAmountForServiceKey('termite_inspection', 999))
      .toBe(IC.configuredCreditAmountForServiceKey('termite_inspection'));
  });
});

describe('soldInspectionAmountForVisit (codex #3521 r3 P1 — inspection LINE, never the visit aggregate)', () => {
  const IC = require('../services/inspection-credit');
  const fakeDb = ({ estimate = null, addons = [], audit = [] } = {}) => {
    const db = (table) => ({
      where: (cond) => ({
        first: async () => (table === 'estimates' ? estimate : null),
        select: async () => {
          if (table === 'scheduled_service_addons') return addons;
          if (table === 'pricing_config_audit') return audit.filter((a) => !cond?.config_key || a.config_key === cond.config_key);
          return [];
        },
      }),
    });
    return db;
  };

  test('a grouped booking credits the primary line FACE value — never the group total, never net of a line discount', async () => {
    const svc = { id: 'v1', estimated_price: 275, primary_line_price: 75, line_discount_dollars: 0 };
    expect(await IC.soldInspectionAmountForVisit(fakeDb(), svc)).toBe(75);
    // Owner ruling 2026-08-03: a discounted inspection still earns the full credit.
    expect(await IC.soldInspectionAmountForVisit(fakeDb(), { ...svc, line_discount_dollars: 10 })).toBe(75);
  });

  test('an estimate-accepted visit credits the estimate\'s inspection row', async () => {
    const estimate = { id: 'est-1', estimate_data: { result: { oneTime: { total: 425, items: [
      { service: 'rodent_inspection', name: 'Rodent Inspection', price: 125 },
      { service: 'rodent_trapping', name: 'Rodent Trapping', price: 300 },
    ] } } } };
    const svc = { id: 'v2', estimated_price: 425, source_estimate_id: 'est-1' };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate }), svc)).toBe(125);
    // A service-specific credit that comped the inspection leaves its FACE value intact.
    const comped = { id: 'est-2', estimate_data: JSON.stringify({ engineResult: { oneTime: { total: 300, specItems: [
      { service: 'rodent_inspection', name: 'Rodent Inspection', price: 125, priceAfterDiscount: 0, serviceSpecificDiscountApplied: true },
    ] } } }) };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: comped }), { ...svc, source_estimate_id: 'est-2' })).toBe(125);
    // Agent/IB estimates persist the RAW engine lineItems under engineResult
    // (no oneTime.items at all) — the in-flight $125 must be found there.
    const agent = { id: 'est-3', estimate_data: { engineResult: { lineItems: [
      { service: 'rodent_inspection', name: 'Rodent Inspection', price: 125 },
      { service: 'rodent_exclusion', name: 'Rodent Exclusion', price: 300 },
    ], oneTime: { total: 425 } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: agent }), { ...svc, source_estimate_id: 'est-3' })).toBe(125);
    // A WaveGuard member's stored price is the discounted $106.25; the face
    // the mapper persists as priceBeforeDiscount is the $125 promise.
    const member = { id: 'est-4', estimate_data: { result: { oneTime: { total: 106.25, specItems: [
      { service: 'rodent_inspection', name: 'Rodent Inspection', price: 106.25, priceBeforeDiscount: 125 },
    ] } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: member }), { ...svc, source_estimate_id: 'est-4' })).toBe(125);
    // ALREADY-SENT member row: only the net was stored (pre-change mapper).
    // The estimate's recurring-customer input + the configured perk rate
    // recover the face: 106.25 / (1 − 0.15) = 125 (codex #3521 r8 P0).
    const legacyMember = { id: 'est-5', estimate_data: {
      inputs: { recurringCustomer: true },
      result: { oneTime: { total: 106.25, specItems: [{ service: 'rodent_inspection', name: 'Rodent Inspection', price: 106.25 }] } },
    } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: legacyMember }), { ...svc, source_estimate_id: 'est-5' })).toBe(125);
    // A row that carries its own perk rate is self-describing.
    const rated = { id: 'est-6', estimate_data: { result: { oneTime: { total: 106.25, specItems: [
      { service: 'rodent_inspection', name: 'Rodent Inspection', price: 106.25, recurringCustomerDiscountRate: 0.15 },
    ] } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: rated }), { ...svc, source_estimate_id: 'est-6' })).toBe(125);
    // The V2 estimator persists the flag as "YES"/"NO" strings — "NO" must
    // never read as recurring (codex #3521 r9 P1), "YES" must.
    const v2No = { id: 'est-8', estimate_data: { inputs: { isRecurringCustomer: 'NO' },
      result: { oneTime: { total: 125, specItems: [{ service: 'rodent_inspection', name: 'Rodent Inspection', price: 125 }] } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: v2No }), { ...svc, source_estimate_id: 'est-8' })).toBe(125);
    const v2Yes = { id: 'est-9', estimate_data: { inputs: { isRecurringCustomer: 'YES' },
      result: { oneTime: { total: 106.25, specItems: [{ service: 'rodent_inspection', name: 'Rodent Inspection', price: 106.25 }] } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: v2Yes }), { ...svc, source_estimate_id: 'est-9' })).toBe(125);
    // PROVABLE inference only: an admin-edited $110 fee in the audit trail
    // must not claim the $125 promise — $125 × (1 − 0.15) reproduces
    // $106.25 to the cent, $110 at no known rate does.
    const trail = [
      { config_key: 'rodent_inspection', old_value: JSON.stringify({ fee: 125 }), new_value: JSON.stringify({ fee: 110 }) },
      { config_key: 'rodent_inspection', old_value: JSON.stringify({ fee: 110 }), new_value: JSON.stringify({ fee: 75 }) },
    ];
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: legacyMember, audit: trail }), { ...svc, source_estimate_id: 'est-5' })).toBe(125);
    // A $110 face sold at a 10% perk (rate recorded in the trail) proves out to $110.
    const trailWithRate = [...trail, { config_key: 'onetime_recurring_discount', old_value: JSON.stringify({ discount: 0.15 }), new_value: JSON.stringify({ discount: 0.10 }) }];
    const tenOff = { id: 'est-10', estimate_data: { inputs: { recurringCustomer: true }, result: { oneTime: { total: 99, specItems: [{ service: 'rodent_inspection', name: 'Rodent Inspection', price: 99 }] } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: tenOff, audit: trailWithRate }), { ...svc, source_estimate_id: 'est-10' })).toBe(110);
    // Exact-face collision (codex #3521 r15 P1): a $75 net with a 40% perk in
    // the trail could be a 40%-off $125 — the largest supported face wins,
    // but ONLY when the estimate establishes the customer was recurring
    // (uncapped P0): explicit "NO" or no evidence at all keeps $75 as $75.
    const fortyOff = [...trail, { config_key: 'onetime_recurring_discount', old_value: JSON.stringify({ discount: 0.15 }), new_value: JSON.stringify({ discount: 0.40 }) }];
    const collideYes = { id: 'est-12', estimate_data: { inputs: { isRecurringCustomer: 'YES' }, result: { oneTime: { total: 75, specItems: [{ service: 'rodent_inspection', name: 'Rodent Inspection', price: 75 }] } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: collideYes, audit: fortyOff }), { ...svc, source_estimate_id: 'est-12' })).toBe(125);
    const collideNo = { id: 'est-13', estimate_data: { inputs: { isRecurringCustomer: 'NO' }, result: { oneTime: { total: 75, specItems: [{ service: 'rodent_inspection', name: 'Rodent Inspection', price: 75 }] } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: collideNo, audit: fortyOff }), { ...svc, source_estimate_id: 'est-13' })).toBe(75);
    const collideUnknown = { id: 'est-14', estimate_data: { result: { oneTime: { total: 75, specItems: [{ service: 'rodent_inspection', name: 'Rodent Inspection', price: 75 }] } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: collideUnknown, audit: fortyOff }), { ...svc, source_estimate_id: 'est-14' })).toBe(75);
    // Without such a rate in history, $75 is simply the $75 face.
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: collideYes, audit: trail }), { ...svc, source_estimate_id: 'est-12' })).toBe(75);
    // An unprovable net stands as the face (never inflated by guesswork).
    const odd = { id: 'est-11', estimate_data: { inputs: { recurringCustomer: true }, result: { oneTime: { total: 101, specItems: [{ service: 'rodent_inspection', name: 'Rodent Inspection', price: 101 }] } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: odd, audit: trail }), { ...svc, source_estimate_id: 'est-11' })).toBe(101);
    // A non-member's net IS the face.
    const nonMember = { id: 'est-7', estimate_data: { inputs: { recurringCustomer: false },
      result: { oneTime: { total: 75, specItems: [{ service: 'rodent_inspection', name: 'Rodent Inspection', price: 75 }] } } } };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ estimate: nonMember }), { ...svc, source_estimate_id: 'est-7' })).toBe(75);
  });

  test('a legacy grouped row with no primary line credits the parent price minus its add-ons — unless the group was discounted', async () => {
    const svc = { id: 'v3', estimated_price: 275 };
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ addons: [{ estimated_price: 200 }] }), svc)).toBe(75);
    // A discounted group would yield a NET figure — decline, so the closeout uses the configured face.
    expect(await IC.soldInspectionAmountForVisit(fakeDb({ addons: [{ estimated_price: 200 }] }), { ...svc, discount_dollars: 20 })).toBeNull();
  });

  test('the configured fee is the floor of the closeout credit; a higher quoted face is honored in full', () => {
    const configured = IC.configuredCreditAmountForServiceKey('rodent_inspection');
    expect(IC.closeoutCreditAmountForServiceKey('rodent_inspection', 125)).toBe(125);
    expect(IC.closeoutCreditAmountForServiceKey('rodent_inspection', configured - 15)).toBe(configured);
  });

  test('nothing sold → null (caller falls back to the configured fee); lookup errors are soft', async () => {
    expect(await IC.soldInspectionAmountForVisit(fakeDb(), { id: 'v4' })).toBeNull();
    const throwingDb = () => { throw new Error('db down'); };
    expect(await IC.soldInspectionAmountForVisit(throwingDb, { id: 'v5', estimated_price: 75 })).toBeNull();
    expect(IC.closeoutCreditAmountForServiceKey('rodent_inspection', null))
      .toBe(IC.configuredCreditAmountForServiceKey('rodent_inspection'));
  });
});
