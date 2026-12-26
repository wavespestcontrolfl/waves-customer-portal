import { describe, expect, it, vi } from 'vitest';
import {
  appointmentDiscountScopeLinesFor,
  APPOINTMENT_DISCOUNT_TYPES,
  appointmentGroupRequestBody,
  assertManualPrepayMintEligible,
  autoAssignWarning,
  bookableProperties,
  bookingPropertyTarget,
  canSubmitAppointments,
  classifyCallBookingConflict,
  classifyManualPrepayMintOutcome,
  classifySubmitGroupFailure,
  composeAppointmentSuccessToast,
  customerPropertyCountLabel,
  decideAnnualPrepayAttachment,
  defaultBookingPropertyId,
  ESTIMATE_SOURCE_LABEL,
  filterScheduleEstimatesForProperty,
  findScheduleEstimateById,
  lineIsRetiredSale,
  firstGroupSendFlags,
  isBookableProperty,
  lineDiscountFields,
  matchesPrepayTarget,
  formatScheduleEstimateAmount,
  mosquitoSubmitGate,
  MANUAL_SERVICE_ENTRY_LABEL,
  pickAutoScheduleEstimate,
  plannedRecurringCount,
  quickAddConfirmFlags,
  quickAddConflictFromError,
  recurringGroupRequestFields,
  shouldMintManualPrepay,
  submitFailureNotice,
  submitGroupLinesForService,
} from './CreateAppointmentModal.jsx';

describe('CreateAppointmentModal won estimate helpers', () => {
  it('uses clear copy for manual appointment entry', () => {
    expect(ESTIMATE_SOURCE_LABEL).toBe('Estimate source');
    expect(MANUAL_SERVICE_ENTRY_LABEL).toBe('No estimate - choose services manually');
  });

  it('finds numeric estimate ids from select string values', () => {
    const estimates = [{ id: 42 }, { id: 108 }];

    expect(findScheduleEstimateById(estimates, '108')).toEqual({ id: 108 });
  });

  it('keeps cents in won estimate amounts', () => {
    expect(formatScheduleEstimateAmount({ onetimeTotal: 94.08 })).toBe('$94.08 one-time');
    expect(formatScheduleEstimateAmount({ monthlyTotal: '94.08' })).toBe('$94.08/mo');
  });

  it('recurring quotes read per-application, never a normalized monthly (owner ruling 2026-08-02)', () => {
    // Real quote line → per-application framing, with the one-time setup split out.
    expect(formatScheduleEstimateAmount({
      monthlyTotal: 36.30,
      onetimeTotal: 99,
      lines: [{ cadence: 'quarterly', price: 121, perApplicationPrice: 121 }],
    })).toBe('$121.00/application + $99.00 one-time');
    // Multiple recurring lines join without summing across cadences.
    expect(formatScheduleEstimateAmount({
      monthlyTotal: 116.55,
      lines: [{ cadence: 'monthly', price: 114, perApplicationPrice: 114 }, { cadence: 'quarterly', price: 132, perApplicationPrice: 132 }],
    })).toBe('$114.00 + $132.00/application');
    // A line without explicit per-application provenance (synthesized
    // monthly fallback, genuinely monthly-billed plan, list-only data)
    // keeps the legacy /mo copy — the server only stamps
    // perApplicationPrice via the canonical discount-aware derivation.
    expect(formatScheduleEstimateAmount({
      monthlyTotal: 24,
      lines: [{ cadence: 'quarterly', price: 24, derived: 'estimate_totals_fallback' }],
    })).toBe('$24.00/mo');
    // A MIXED quote keeps EACH billing unit — collapsing to one aggregate
    // monthly is the exact flat-monthly copy this removes (Codex #3173 r2).
    expect(formatScheduleEstimateAmount({
      monthlyTotal: 64.33,
      lines: [
        { cadence: 'quarterly', price: 121, perApplicationPrice: 121 },
        { cadence: 'monthly', price: 24, monthlyPrice: 24, derived: 'estimate_totals_fallback' },
      ],
    })).toBe('$121.00/application + $24.00/mo');
    // A mixed quote whose monthly line has NO proven unit at all falls back
    // to the legacy aggregate — never a partial label.
    expect(formatScheduleEstimateAmount({
      monthlyTotal: 64.33,
      lines: [
        { cadence: 'quarterly', price: 121, perApplicationPrice: 121 },
        { cadence: 'monthly', price: 24 },
      ],
    })).toBe('$64.33/mo');
    // An ALL-monthly proven set (rodent-bait-only quote) still renders its
    // unit — and keeps the recurring charge next to one-time work.
    expect(formatScheduleEstimateAmount({
      monthlyTotal: 39,
      onetimeTotal: 250,
      lines: [{ cadence: 'quarterly', price: 117, monthlyPrice: 39 }],
    })).toBe('$39.00/mo + $250.00 one-time');
  });

  it('auto-selects exactly one unlinked accepted estimate for an empty schedule form', () => {
    expect(pickAutoScheduleEstimate({
      customerId: 7,
      estimates: [{ id: 108, status: 'accepted', linkedAppointment: false }],
    })).toEqual({
      estimate: { id: 108, status: 'accepted', linkedAppointment: false },
      key: '7:108',
    });
  });

  it('does not auto-select an open (sent/viewed) quote — it must be picked deliberately', () => {
    expect(pickAutoScheduleEstimate({
      customerId: 7,
      estimates: [{ id: 108, status: 'sent', linkedAppointment: false }],
    })).toBeNull();
  });

  it('does not auto-select when there are multiple unlinked accepted estimates', () => {
    expect(pickAutoScheduleEstimate({
      customerId: 7,
      estimates: [
        { id: 108, status: 'accepted', linkedAppointment: false },
        { id: 109, status: 'accepted', linkedAppointment: false },
      ],
    })).toBeNull();
  });

  it('does not auto-select the same accepted estimate twice', () => {
    expect(pickAutoScheduleEstimate({
      customerId: 7,
      estimates: [{ id: 108, status: 'accepted', linkedAppointment: false }],
      appliedKey: '7:108',
    })).toBeNull();
  });
});

describe('quick-add phone-match confirm helpers', () => {
  // The shape adminFetch throws: the server's JSON reply rides on err.body.
  const err = (status, code, match) => Object.assign(new Error('x'), { status, body: { error: 'x', code, ...(match ? { match } : {}) } });

  it('maps only the two 409 confirm codes to a conflict (other errors stay generic)', () => {
    expect(quickAddConflictFromError(null)).toBeNull();
    expect(quickAddConflictFromError(err(500, 'DUPLICATE_PROFILE'))).toBeNull();
    expect(quickAddConflictFromError(err(409, 'CUSTOMER_BUSY'))).toBeNull();
    const c = quickAddConflictFromError(err(409, 'PHONE_MATCH_CONFIRM', { accountId: 'acct-1', name: 'Existing Owner' }));
    expect(c).toMatchObject({ code: 'PHONE_MATCH_CONFIRM', match: { accountId: 'acct-1' } });
    // Missing match payload must not crash the confirm UI.
    expect(quickAddConflictFromError(err(409, 'DUPLICATE_PROFILE'))).toMatchObject({ code: 'DUPLICATE_PROFILE', match: null });
  });

  it('binds resubmit flags to the displayed account; separate-account uses the force lane', () => {
    expect(quickAddConfirmFlags({ code: 'PHONE_MATCH_CONFIRM', match: { accountId: 'acct-1' } }))
      .toEqual({ confirmAttach: true, confirmMatchedAccountId: 'acct-1' });
    expect(quickAddConfirmFlags({ code: 'DUPLICATE_PROFILE', match: { accountId: 'acct-1' } }))
      .toEqual({ confirmDuplicate: true, confirmMatchedAccountId: 'acct-1' });
    expect(quickAddConfirmFlags({ code: 'PHONE_MATCH_CONFIRM' }, { separateAccount: true }))
      .toEqual({ forceNewAccount: true, ignorePhoneMatch: true });
  });
});

describe('multi-property booking helpers', () => {
  const HOME = { id: 'p-home', is_primary: true, address_line1: '10 Palm Ave' };
  const RENTAL = { id: 'p-rental', is_primary: false, address_line1: '20 Oak St' };

  it('defaults the picker to the primary property, else the first, else nothing', () => {
    expect(defaultBookingPropertyId([RENTAL, HOME])).toBe('p-home');
    expect(defaultBookingPropertyId([RENTAL])).toBe('p-rental');
    expect(defaultBookingPropertyId([])).toBe('');
  });

  it('offers property-linked quotes only at their own property and unlinked quotes everywhere', () => {
    const forHome = { id: 1, propertyId: 'p-home' };
    const forRental = { id: 2, propertyId: 'p-rental' };
    const anywhere = { id: 3, propertyId: null };
    const all = [forHome, forRental, anywhere];
    expect(filterScheduleEstimatesForProperty(all, 'p-rental')).toEqual([forRental, anywhere]);
    expect(filterScheduleEstimatesForProperty(all, 'p-home')).toEqual([forHome, anywhere]);
    // No picker (single-property customer / lane dark) → nothing is hidden.
    expect(filterScheduleEstimatesForProperty(all, '')).toEqual(all);
  });
});

describe('service-address picker guards', () => {
  const COMPLETE = { id: 'p1', is_primary: true, address_line1: '10 Palm Ave', city: 'Naples', state: 'FL', zip: '34102', latitude: '27.4400000', longitude: '-82.5200000' };
  const STREET_ONLY = { id: 'p2', is_primary: false, address_line1: '20 Oak St', city: '', state: 'FL', zip: null };
  const RENTAL = { id: 'p3', is_primary: false, address_line1: '20 Oak St', city: 'Naples', state: 'FL', zip: '34103' };

  it('offers only properties with a complete street address (the server refuses the rest)', () => {
    expect(isBookableProperty(COMPLETE)).toBe(true);
    expect(isBookableProperty(STREET_ONLY)).toBe(false);
    expect(isBookableProperty(null)).toBe(false);
    expect(bookableProperties([COMPLETE, STREET_ONLY, RENTAL]).map((p) => p.id)).toEqual(['p1', 'p3']);
    // An incomplete PRIMARY never becomes the default either.
    expect(defaultBookingPropertyId(bookableProperties([{ ...COMPLETE, zip: '' }, RENTAL]))).toBe('p3');
  });

  it('routes slot searches to the chosen property: coords when present, else its address', () => {
    expect(bookingPropertyTarget(COMPLETE)).toEqual({ address: '10 Palm Ave, Naples, FL 34102', lat: 27.44, lng: -82.52 });
    expect(bookingPropertyTarget(RENTAL)).toEqual({ address: '20 Oak St, Naples, FL 34103', lat: undefined, lng: undefined });
    // Not-yet-geocoded rows carry NULL — never a 0,0 pair the server would trust.
    expect(bookingPropertyTarget({ ...RENTAL, latitude: null, longitude: null })).toMatchObject({ lat: undefined, lng: undefined });
    expect(bookingPropertyTarget({ ...RENTAL, latitude: '', longitude: '' })).toMatchObject({ lat: undefined, lng: undefined });
    // A half pair is no pair.
    expect(bookingPropertyTarget({ ...RENTAL, latitude: '26.1', longitude: null })).toMatchObject({ lat: undefined, lng: undefined });
    expect(bookingPropertyTarget(null)).toEqual({});
  });
});

describe('customerPropertyCountLabel', () => {
  it('labels a customer with two or more active saved properties', () => {
    expect(customerPropertyCountLabel(2)).toBe('2 properties');
    expect(customerPropertyCountLabel('4')).toBe('4 properties');
  });

  it('stays silent for 0/1 properties and for a missing count', () => {
    expect(customerPropertyCountLabel(1)).toBeNull();
    expect(customerPropertyCountLabel(0)).toBeNull();
    expect(customerPropertyCountLabel(undefined)).toBeNull();
    expect(customerPropertyCountLabel(null)).toBeNull();
    expect(customerPropertyCountLabel('n/a')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// submitAppointments helpers (structural lint follow-up — see AGENTS.md
// ~L396-400). Each covers one payload section or one decision the giant
// function used to inline.
// ---------------------------------------------------------------------------

describe('canSubmitAppointments', () => {
  it('requires an explicit choice before submitting an unslotted booking', () => {
    const ready = { selectedCustomer: { id: 1 }, services: [{}], bookingPropertyState: 'ready' };
    expect(canSubmitAppointments({ ...ready, timeChosen: false })).toBe(false);
    expect(canSubmitAppointments({ ...ready, timeChosen: true })).toBe(true);
  });

  it('requires a customer, at least one service, and a ready property picker', () => {
    expect(canSubmitAppointments({ selectedCustomer: { id: 1 }, services: [{}], bookingPropertyState: 'ready', alreadySubmitting: false })).toBe(true);
    expect(canSubmitAppointments({ selectedCustomer: null, services: [{}], bookingPropertyState: 'ready', alreadySubmitting: false })).toBe(false);
    expect(canSubmitAppointments({ selectedCustomer: { id: 1 }, services: [], bookingPropertyState: 'ready', alreadySubmitting: false })).toBe(false);
    expect(canSubmitAppointments({ selectedCustomer: { id: 1 }, services: [{}], bookingPropertyState: 'loading', alreadySubmitting: false })).toBe(false);
  });

  it('waits for the selected customer address review lookup to settle', () => {
    expect(canSubmitAppointments({
      selectedCustomer: { id: 1 },
      services: [{}],
      bookingPropertyState: 'ready',
      alreadySubmitting: false,
      addressAskPending: true,
    })).toBe(false);
    expect(canSubmitAppointments({
      selectedCustomer: { id: 1 },
      services: [{}],
      bookingPropertyState: 'ready',
      alreadySubmitting: false,
      addressAskPending: false,
    })).toBe(true);
  });

  it('refuses a second concurrent submit regardless of the other conditions', () => {
    expect(canSubmitAppointments({ selectedCustomer: { id: 1 }, services: [{}], bookingPropertyState: 'ready', alreadySubmitting: true })).toBe(false);
  });
});

describe('mosquitoSubmitGate', () => {
  const base = { mosquitoQuote: { status: 'ready', price: 89 }, customerId: 'c-1' };
  it('holds a submit while the quote is still resolving, clearing only a failed quote', async () => {
    const fetchQuote = vi.fn();
    expect(await mosquitoSubmitGate({ ...base, quotePending: true, needsRevalidation: true, mosquitoQuote: { status: 'loading' }, fetchQuote }))
      .toMatchObject({ clearQuote: false, refresh: false, holdMs: 2800, message: /Fetching the lot-based mosquito price/ });
    expect(await mosquitoSubmitGate({ ...base, quotePending: true, needsRevalidation: true, mosquitoQuote: { status: 'error' }, fetchQuote }))
      .toMatchObject({ clearQuote: true, refresh: false, message: /quote failed/ });
    expect(fetchQuote).not.toHaveBeenCalled();
  });
  it('proceeds without a fetch when no auto-priced mosquito line is on the booking', async () => {
    const fetchQuote = vi.fn();
    expect(await mosquitoSubmitGate({ ...base, quotePending: false, needsRevalidation: false, fetchQuote })).toBeNull();
    expect(fetchQuote).not.toHaveBeenCalled();
  });
  it('proceeds when the re-verified price matches the cached quote', async () => {
    const fetchQuote = vi.fn(async () => ({ price: 89 }));
    expect(await mosquitoSubmitGate({ ...base, quotePending: false, needsRevalidation: true, fetchQuote })).toBeNull();
    expect(fetchQuote).toHaveBeenCalledWith('/admin/schedule/mosquito-onetime-quote?customerId=c-1');
  });
  it('holds with the refreshed price when the server now quotes differently, even a missing one', async () => {
    expect(await mosquitoSubmitGate({ ...base, quotePending: false, needsRevalidation: true, fetchQuote: async () => ({ price: '95' }) }))
      .toEqual({ message: expect.stringMatching(/price changed/), holdMs: 3200, clearQuote: false, refresh: true, price: 95 });
    expect(await mosquitoSubmitGate({ ...base, quotePending: false, needsRevalidation: true, fetchQuote: async () => ({}) }))
      .toMatchObject({ refresh: true, price: null });
  });
  it('treats a missing fresh price as null, never NaN or 0, so a missing price still reads as changed', async () => {
    // Both sides null-ish: freshPrice resolves to null, the cached side to
    // undefined (no quote object at all) — a strict !== still reads that as
    // changed, same as the pre-fold inline comparison.
    expect(await mosquitoSubmitGate({ quotePending: false, needsRevalidation: true, mosquitoQuote: null, customerId: 'c-1', fetchQuote: async () => ({}) }))
      .toMatchObject({ refresh: true, price: null });
  });
  it('clears the cached quote and holds when the re-verification fetch fails', async () => {
    expect(await mosquitoSubmitGate({ ...base, quotePending: false, needsRevalidation: true, fetchQuote: async () => { throw new Error('offline'); } }))
      .toMatchObject({ clearQuote: true, refresh: false, holdMs: 3200, message: /Could not re-verify/ });
  });
});

describe('classifySubmitGroupFailure', () => {
  const dupError = (existingSeries) => Object.assign(new Error('duplicate'), {
    body: { code: 'duplicate_recurring_series', existingSeries },
  });

  it('recovers silently when the conflict payload proves THIS group already exists', () => {
    const decision = classifySubmitGroupFailure(
      dupError([{ id: 's1', sourceEstimateId: 108 }]),
      { group: { seasonalIndex: 0 }, linkedEstimate: { id: 108 }, separateProgram: null, key: 'quarterly', groupLabelText: 'Quarterly' },
    );
    expect(decision).toEqual({ recoverable: true, duplicateConflict: null, callBookingConflict: null, firstError: null });
  });

  // GitHub review round 4 P1 (PR #4656, :3225): the SAME conflict payload
  // as the "recovers silently" case above proves only that a series
  // exists from this booking's linked estimate -- duplicateSeriesConflictBody
  // (server) does not report the existing row's discount identity or
  // amount, so it proves nothing about whether that row actually carries
  // the discount picked THIS session. A discount-bearing group must
  // surface instead of being auto-recovered, with a message that tells
  // the operator why.
  it('does not auto-recover a discount-bearing group even when the same conflict payload would otherwise prove it', () => {
    const decision = classifySubmitGroupFailure(
      dupError([{ id: 's1', sourceEstimateId: 108 }]),
      {
        group: { seasonalIndex: 0 }, linkedEstimate: { id: 108 }, separateProgram: null,
        key: 'quarterly', groupLabelText: 'Quarterly', carriesAppointmentDiscount: true,
      },
    );
    expect(decision.recoverable).toBe(false);
    expect(decision.duplicateConflict).toMatchObject({ key: 'quarterly' });
    expect(decision.firstError).toMatchObject({
      label: 'Quarterly', duplicate: true,
      message: expect.stringContaining("discount was selected for this group and the existing series' discount can't be confirmed"),
    });
  });

  it('does not recover a same-family second seasonal sibling short of its own series', () => {
    // Only one owned series exists, but THIS group is the second seasonal
    // sibling (seasonalIndex 1) — the guard must not treat the first
    // sibling's series as proof of the second's (codex r26 P1).
    const decision = classifySubmitGroupFailure(
      dupError([{ id: 's1', sourceEstimateId: 108 }]),
      { group: { seasonalIndex: 1 }, linkedEstimate: { id: 108 }, separateProgram: null, key: 'seasonal_feb_oct:2', groupLabelText: 'Seasonal' },
    );
    expect(decision.recoverable).toBe(false);
    expect(decision.duplicateConflict).toMatchObject({ key: 'seasonal_feb_oct:2' });
  });

  it('never auto-recovers when the operator is mid explicit separate-program retry for this key', () => {
    const decision = classifySubmitGroupFailure(
      dupError([{ id: 's1', sourceEstimateId: 108 }]),
      {
        group: { seasonalIndex: 0 },
        linkedEstimate: { id: 108 },
        separateProgram: { key: 'quarterly', existingSeries: [{ id: 's1' }] },
        key: 'quarterly',
        groupLabelText: 'Quarterly',
      },
    );
    expect(decision.recoverable).toBe(false);
    expect(decision.duplicateConflict).toMatchObject({ retryUncertain: true });
  });

  it('surfaces a genuinely pre-existing program as the duplicate-conflict error, not a silent skip', () => {
    const decision = classifySubmitGroupFailure(
      dupError([{ id: 'other-series', sourceEstimateId: null }]),
      { group: { seasonalIndex: 0 }, linkedEstimate: { id: 108 }, separateProgram: null, key: 'quarterly', groupLabelText: 'Quarterly' },
    );
    expect(decision).toEqual({
      recoverable: false,
      duplicateConflict: { code: 'duplicate_recurring_series', existingSeries: [{ id: 'other-series', sourceEstimateId: null }], key: 'quarterly', retryUncertain: false },
      callBookingConflict: null,
      firstError: { label: 'Quarterly', message: 'duplicate', duplicate: true },
    });
  });

  it('classifies a non-duplicate error as a plain, non-recoverable failure', () => {
    const decision = classifySubmitGroupFailure(new Error('network down'), {
      group: { seasonalIndex: 0 }, linkedEstimate: null, separateProgram: null, key: 'weekly', groupLabelText: 'Weekly',
    });
    expect(decision).toEqual({
      recoverable: false,
      duplicateConflict: null,
      callBookingConflict: null,
      firstError: { label: 'Weekly', message: 'network down', duplicate: false },
    });
  });
});

// Phone-agent double-booking guard (owner ruling 2026-09-28): the server's
// 409 duplicate_call_booking is classified by classifyCallBookingConflict,
// ahead of classifySubmitGroupFailure's own duplicate-series logic — see
// classifySubmitGroupFailure, the one call site submitAppointments actually
// uses, below.
describe('classifyCallBookingConflict', () => {
  const callBookingError = () => Object.assign(new Error('The phone agent already booked this visit for this customer.'), {
    body: {
      code: 'duplicate_call_booking',
      existingVisits: [{ id: 'visit-1', serviceType: 'General Pest Control', scheduledDate: '2026-09-14', windowStart: '09:00', status: 'confirmed' }],
    },
  });

  it('classifies a duplicate_call_booking 409 as a non-recoverable call-booking conflict, keyed to the group', () => {
    const decision = classifyCallBookingConflict(callBookingError(), { key: 'quarterly', groupLabelText: 'Quarterly' });
    expect(decision).toEqual({
      recoverable: false,
      duplicateConflict: null,
      callBookingConflict: {
        code: 'duplicate_call_booking',
        existingVisits: [{ id: 'visit-1', serviceType: 'General Pest Control', scheduledDate: '2026-09-14', windowStart: '09:00', status: 'confirmed' }],
        key: 'quarterly',
        separateProgram: null,
      },
      firstError: { label: 'Quarterly', message: 'The phone agent already booked this visit for this customer.', callBooking: true },
    });
  });

  it('returns null for any other error, leaving classification to classifySubmitGroupFailure', () => {
    expect(classifyCallBookingConflict(new Error('network down'), { key: 'weekly', groupLabelText: 'Weekly' })).toBeNull();
    const seriesError = Object.assign(new Error('duplicate'), { body: { code: 'duplicate_recurring_series', existingSeries: [] } });
    expect(classifyCallBookingConflict(seriesError, { key: 'weekly', groupLabelText: 'Weekly' })).toBeNull();
  });
});

describe('classifySubmitGroupFailure', () => {
  it('routes a phone-agent double-booking 409 to the call-booking conflict, never the duplicate-series one', () => {
    const e = Object.assign(new Error('The phone agent already booked this visit for this customer.'), {
      body: { code: 'duplicate_call_booking', existingVisits: [] },
    });
    const decision = classifySubmitGroupFailure(e, {
      group: { seasonalIndex: 0 }, linkedEstimate: null, separateProgram: null, key: 'quarterly', groupLabelText: 'Quarterly',
    });
    expect(decision.recoverable).toBe(false);
    expect(decision.duplicateConflict).toBeNull();
    expect(decision.callBookingConflict).toMatchObject({ code: 'duplicate_call_booking', key: 'quarterly' });
  });

  it('a group that hit BOTH guards keeps its separate-program approval on the phone-agent conflict, so "Book another anyway" re-sends it (pre-push audit P1)', () => {
    const e = Object.assign(new Error('The phone agent already booked this visit for this customer.'), {
      body: { code: 'duplicate_call_booking', existingVisits: [] },
    });
    const separateProgram = { key: 'quarterly', existingSeries: [{ id: 's1' }] };
    const decision = classifySubmitGroupFailure(e, {
      group: { seasonalIndex: 0 }, linkedEstimate: null, separateProgram, key: 'quarterly', groupLabelText: 'Quarterly',
    });
    expect(decision.callBookingConflict.separateProgram).toBe(separateProgram);
  });

  it('falls through to the duplicate-series classification for every other failure', () => {
    const decision = classifySubmitGroupFailure(new Error('network down'), {
      group: { seasonalIndex: 0 }, linkedEstimate: null, separateProgram: null, key: 'weekly', groupLabelText: 'Weekly',
    });
    expect(decision).toEqual({
      recoverable: false,
      duplicateConflict: null,
      callBookingConflict: null,
      firstError: { label: 'Weekly', message: 'network down', duplicate: false },
    });
  });
});

describe('lineDiscountFields', () => {
  it('shapes the 5-key discount block from a discount object', () => {
    expect(lineDiscountFields({ id: 'd1', name: '10% off', discount_type: 'percent', amount: 10 }, 4)).toEqual({
      discountId: 'd1', discountName: '10% off', discountType: 'percent', discountAmount: 10, discountDollars: 4,
    });
  });

  it('defaults every key to null with no discount attached, independent of the dollars argument', () => {
    expect(lineDiscountFields(null, 0)).toEqual({ discountId: null, discountName: null, discountType: null, discountAmount: null, discountDollars: null });
    expect(lineDiscountFields(undefined, 5)).toEqual({ discountId: null, discountName: null, discountType: null, discountAmount: null, discountDollars: 5 });
  });
});

describe('APPOINTMENT_DISCOUNT_TYPES', () => {
  it('offers every discount type the shared stack (discount-stack.js) accepts, not just percentage/fixed_amount', () => {
    // Codex r1 P2: the appointment-level picker excluded the custom and
    // free-service types even though pickAppointmentDiscount already
    // prompts for their amount and the server booking path accepts them.
    expect(APPOINTMENT_DISCOUNT_TYPES).toEqual(expect.arrayContaining([
      'percentage', 'fixed_amount', 'variable_percentage', 'variable_amount', 'free_service',
    ]));
    expect(APPOINTMENT_DISCOUNT_TYPES).toHaveLength(5);
  });
});

describe('submitGroupLinesForService (Codex r1 P2 — tier picker scoped to submit group)', () => {
  // A booking with services on different cadences fans out into separate
  // appointment POSTs (groupServicesForAppointmentSubmit) — one per cadence
  // group, each validated independently by the server.
  const quarterlyPest = { lineId: 'l1', name: 'Quarterly Pest', cadence: 'quarterly' };
  const quarterlyBonus = { lineId: 'l2', name: 'Quarterly Add-on', cadence: 'quarterly' };
  const monthlyLawn = { lineId: 'l3', name: 'Monthly Lawn', cadence: 'monthly' };
  const services = [quarterlyPest, quarterlyBonus, monthlyLawn];
  const groups = [
    { cadence: 'quarterly', lines: [quarterlyPest, quarterlyBonus] },
    { cadence: 'monthly', lines: [monthlyLawn] },
  ];

  it("returns only the requesting line's own submit group, not every service in the modal", () => {
    expect(submitGroupLinesForService(groups, quarterlyPest, services)).toEqual([quarterlyPest, quarterlyBonus]);
    expect(submitGroupLinesForService(groups, monthlyLawn, services)).toEqual([monthlyLawn]);
  });

  it('falls back to every service when the line is not found in any group', () => {
    const stray = { lineId: 'l4', name: 'Stray', cadence: 'weekly' };
    expect(submitGroupLinesForService(groups, stray, services)).toBe(services);
  });

  it('falls back to every service for a non-array groups argument', () => {
    expect(submitGroupLinesForService(null, quarterlyPest, services)).toBe(services);
    expect(submitGroupLinesForService(undefined, quarterlyPest, services)).toBe(services);
  });
});

// GitHub review round 2 P2 (PR #4656): the scopeKey parameter this helper
// used to carry (for an operator "Applies to" override no caller in this
// slice ever passed) was removed — add it back, with its own tests, only
// alongside the slice that actually ships that override UI.
describe('appointmentDiscountScopeLinesFor (Codex r1 P2 — appointment slot scoped to its own group)', () => {
  const quarterlyPest = { lineId: 'l1', name: 'Quarterly Pest', service_key: 'pest_general_quarterly' };
  const monthlyLawn = { lineId: 'l2', name: 'Monthly Lawn', service_key: 'lawn_monthly' };
  const services = [quarterlyPest, monthlyLawn];
  const groups = [
    { cadence: 'quarterly', lines: [quarterlyPest] },
    { cadence: 'monthly', lines: [monthlyLawn] },
  ];

  it('always returns the first submit group\'s lines', () => {
    expect(appointmentDiscountScopeLinesFor(groups, services)).toEqual([quarterlyPest]);
  });

  it('falls back to every service for a non-array groups argument', () => {
    expect(appointmentDiscountScopeLinesFor(null, services)).toBe(services);
  });
});

describe('appointmentGroupRequestBody', () => {
  const base = {
    separateProgram: null, key: 'quarterly', separateProgramReason: '',
    customerId: 'cust-1', scheduledDate: '2026-09-14',
    primaryId: 5, primaryName: 'Quarterly Pest',
    primaryIsBlankServerPriced: false, groupHasPrice: true, primaryBasePrice: 40,
    primaryDiscount: null, primaryDiscountDollars: 0,
    serviceAddons: [], windowStart: '09:00', windowEnd: '10:00',
    techMode: 'auto', techId: null,
    groupSubtotal: 40, groupDuration: 45, linkedEstimate: { id: 'est-1' },
    propertyPickerActive: true, selectedPropertyId: 'p-2',
    customerNotes: 'gate code 1234', internalNotes: 'watch the dog',
  };

  it('assembles the full non-recurring body: id/price/discount, technician, logistics, and the static flags', () => {
    expect(appointmentGroupRequestBody({
      ...base,
      primaryDiscount: { id: 'd1', name: '10% off', discount_type: 'percent', amount: 10 },
      primaryDiscountDollars: 4,
      serviceAddons: [{ serviceId: 's2', name: 'Rodent add-on' }],
      techMode: 'choose', techId: 'tech-9',
    })).toEqual({
      customerId: 'cust-1',
      scheduledDate: '2026-09-14',
      serviceType: 'Quarterly Pest',
      serviceId: 5,
      primaryLinePrice: 40,
      primaryLineDiscount: { discountId: 'd1', discountName: '10% off', discountType: 'percent', discountAmount: 10, discountDollars: 4 },
      serviceAddons: [{ serviceId: 's2', name: 'Rodent add-on' }],
      windowStart: '09:00',
      windowEnd: '10:00',
      assignmentMode: 'choose',
      technicianId: 'tech-9',
      estimatedPrice: 40,
      estimatedDuration: 45,
      sourceEstimateId: 'est-1',
      propertyId: 'p-2',
      notes: 'gate code 1234',
      internalNotes: 'watch the dog',
      urgency: 'routine',
      createInvoice: true,
    });
  });

  it('carries the appointment-level discount slot only when one is chosen', () => {
    expect(appointmentGroupRequestBody({
      ...base,
      appointmentDiscount: { id: 'mil', name: 'Military Discount', discount_type: 'percentage', amount: 5 },
    })).toMatchObject({
      discountId: 'mil',
      discountType: 'percentage',
      discountAmount: 5,
    });
    expect(appointmentGroupRequestBody(base).discountId).toBeUndefined();
  });

  it('omits the appointment discount for a group it does not ride', () => {
    // The submit loop passes the slot only for the group that carries it;
    // every other group's body must be free of discount fields.
    const body = appointmentGroupRequestBody({ ...base, appointmentDiscount: undefined });
    expect(body.discountId).toBeUndefined();
    expect(body.discountType).toBeUndefined();
    expect(body.discountAmount).toBeUndefined();
  });

  it('sends a blank-priced server-priced primary (auto mosquito, WDO table price) as null regardless of groupHasPrice, with no discount block', () => {
    expect(appointmentGroupRequestBody({ ...base, primaryIsBlankServerPriced: true })).toMatchObject({ serviceId: 5, primaryLinePrice: null });
    expect(appointmentGroupRequestBody(base).primaryLineDiscount).toBeUndefined();
  });

  it('sends null price when the group carries no price at all', () => {
    expect(appointmentGroupRequestBody({ ...base, groupHasPrice: false })).toMatchObject({ primaryLinePrice: null, estimatedPrice: null });
  });

  it('omits duration/estimate-link/property/notes when absent, and never sends propertyId with an inactive picker', () => {
    expect(appointmentGroupRequestBody({
      ...base, groupHasPrice: false, groupSubtotal: 0, groupDuration: 0, linkedEstimate: null,
      propertyPickerActive: false, selectedPropertyId: '', customerNotes: '', internalNotes: '',
    })).toMatchObject({
      estimatedDuration: undefined, sourceEstimateId: undefined,
      propertyId: undefined, notes: undefined, internalNotes: undefined,
    });
    expect(appointmentGroupRequestBody({ ...base, propertyPickerActive: false }).propertyId).toBeUndefined();
  });

  it('carries the manual "separate program" override only for the matching group key', () => {
    const separateProgram = { key: 'quarterly', existingSeries: [{ id: 's1' }, { id: 's2' }] };
    expect(appointmentGroupRequestBody({
      ...base, separateProgram, separateProgramReason: '  second program, different address  ',
    })).toMatchObject({
      allowDuplicateSeries: true,
      duplicateSeriesOverride: { reason: 'second program, different address', existingSeriesIds: ['s1', 's2'] },
    });
    expect(appointmentGroupRequestBody({ ...base, separateProgram, key: 'monthly' })).not.toHaveProperty('allowDuplicateSeries');
    expect(appointmentGroupRequestBody({ ...base, separateProgram: null })).not.toHaveProperty('allowDuplicateSeries');
  });

  // Phone-agent double-booking guard "Book another anyway" retry (owner
  // ruling 2026-09-28): the override is threaded as a plain boolean the
  // caller already resolved to "this is the ONE group the retry targets"
  // (callBookingDuplicateOverrideRef, consumed once per submit) — unlike
  // separateProgram, appointmentGroupRequestBody itself does no key
  // matching for it.
  it('carries the override with exactly the reviewed phone-agent visits, and nothing otherwise (codex #5183 r2 P2)', () => {
    expect(appointmentGroupRequestBody({ ...base, callBookingReviewedIds: ['v1', 'v2'] })).toMatchObject({
      allowCallBookingDuplicate: true,
      callBookingReviewedIds: ['v1', 'v2'],
    });
    for (const body of [appointmentGroupRequestBody({ ...base, callBookingReviewedIds: null }), appointmentGroupRequestBody(base)]) {
      expect(body).not.toHaveProperty('allowCallBookingDuplicate');
      expect(body).not.toHaveProperty('callBookingReviewedIds');
    }
  });
});

describe('firstGroupSendFlags', () => {
  it('sends the confirmation text and card link only for the first group of the booking', () => {
    expect(firstGroupSendFlags({ resultsCount: 0, saved: new Map(), last: true, sendSms: true, cardLinkAvailable: true, sendCardLink: true })).toEqual({
      sendConfirmationSms: true, sendConfirmation: true, sendCardOnFileLink: true,
    });
  });

  it('suppresses both for every later group in a split save', () => {
    expect(firstGroupSendFlags({ resultsCount: 1, saved: new Map(), last: true, sendSms: true, cardLinkAvailable: true, sendCardLink: true })).toEqual({
      sendConfirmationSms: false, sendConfirmation: false, sendCardOnFileLink: undefined,
    });
    // A group already recorded from a prior partial-failure retry also
    // disqualifies a "first" group on this attempt.
    expect(firstGroupSendFlags({ resultsCount: 0, saved: new Map([['a', null]]), last: true, sendSms: true, cardLinkAvailable: true, sendCardLink: true }).sendConfirmation).toBe(false);
  });

  it('omits the card link when it is unavailable or the operator did not opt in', () => {
    expect(firstGroupSendFlags({ resultsCount: 0, saved: new Map(), last: true, sendSms: true, cardLinkAvailable: false, sendCardLink: true }).sendCardOnFileLink).toBeUndefined();
    expect(firstGroupSendFlags({ resultsCount: 0, saved: new Map(), last: true, sendSms: true, cardLinkAvailable: true, sendCardLink: false }).sendCardOnFileLink).toBeUndefined();
  });

  it('several services: the text waits for the last save, which names the first visit', () => {
    const base = { resultsCount: 0, sendSms: true, cardLinkAvailable: false, sendCardLink: false };
    const saved = new Map([['a', { id: 'v1' }], ['b', { id: 'v2' }]]);
    expect(firstGroupSendFlags({ ...base, saved: new Map(), last: false })).toMatchObject({ sendConfirmationSms: true, moreServicesComing: true });
    expect(firstGroupSendFlags({ ...base, saved: new Map(), last: true })).not.toHaveProperty('moreServicesComing');
    expect(firstGroupSendFlags({ ...base, resultsCount: 1, saved, last: false })).not.toHaveProperty('confirmVisitId');
    expect(firstGroupSendFlags({ ...base, resultsCount: 2, saved, last: true })).toMatchObject({ sendConfirmationSms: false, confirmVisitId: 'v1' });
    expect(firstGroupSendFlags({ ...base, sendSms: false, resultsCount: 2, saved, last: true })).not.toHaveProperty('confirmVisitId');
  });
});

describe('plannedRecurringCount', () => {
  it('parses a finite integer >= 2', () => {
    expect(plannedRecurringCount('6')).toBe(6);
    expect(plannedRecurringCount(8)).toBe(8);
  });

  it('is null for anything under 2, blank, or unparsable', () => {
    expect(plannedRecurringCount('1')).toBeNull();
    expect(plannedRecurringCount('')).toBeNull();
    expect(plannedRecurringCount('abc')).toBeNull();
    expect(plannedRecurringCount(undefined)).toBeNull();
  });
});

describe('recurringGroupRequestFields', () => {
  const base = {
    isRecurring: true, group: { cadence: 'quarterly', lines: [{}] }, recurringCount: '',
    skipWeekends: false, weekendShift: 'forward',
    collectPrepay: false, groupSubtotal: 100, prepayMethod: 'cash', prepayNote: '',
  };

  it('sends only boosterMonths/prepaid, both undefined, for a one-time group', () => {
    expect(recurringGroupRequestFields({ ...base, isRecurring: false })).toEqual({ boosterMonths: undefined, prepaid: undefined });
  });

  it('assembles the full recurring body: a finite count, unioned boosters, and a collected prepay', () => {
    expect(recurringGroupRequestFields({
      ...base,
      group: { cadence: 'quarterly', lines: [{ boosterMonths: [6, 13] }, { boosterMonths: [3, 6, 0] }] },
      recurringCount: '6', skipWeekends: true, weekendShift: 'back',
      collectPrepay: true, prepayMethod: 'check', prepayNote: 'ck #204',
    })).toEqual({
      recurringPattern: 'quarterly',
      recurringCount: 6,
      recurringOngoing: false,
      recurringIntervalDays: undefined,
      recurringNth: undefined,
      recurringWeekday: undefined,
      skipWeekends: true,
      weekendShift: 'back',
      boosterMonths: [3, 6],
      prepaid: { totalAmount: 600, method: 'check', note: 'ck #204' },
    });
  });

  it('assembles a recurring-ongoing body with a custom interval, no boosters, weekendShift only when skipWeekends is on', () => {
    expect(recurringGroupRequestFields({ ...base, group: { cadence: 'custom', intervalDays: 42, lines: [{}] } })).toEqual({
      recurringPattern: 'custom',
      recurringCount: undefined,
      recurringOngoing: true,
      recurringIntervalDays: 42,
      recurringNth: undefined,
      recurringWeekday: undefined,
      skipWeekends: false,
      weekendShift: undefined,
      boosterMonths: undefined,
      prepaid: undefined,
    });
  });

  it('sends nth-weekday config only for that cadence, and falls back to the 4-visit prepay default when the typed count is unusable', () => {
    expect(recurringGroupRequestFields({
      ...base, group: { cadence: 'monthly_nth_weekday', nth: 3, weekday: 2, lines: [{}] },
      recurringCount: '1', collectPrepay: true,
    })).toMatchObject({
      recurringNth: 3, recurringWeekday: 2, recurringIntervalDays: undefined,
      recurringCount: undefined, recurringOngoing: true,
      prepaid: { totalAmount: 400, method: 'cash', note: undefined },
    });
  });

  it('is undefined (not an empty array) for boosterMonths when no line carries one', () => {
    expect(recurringGroupRequestFields({ ...base, group: { cadence: 'quarterly', lines: [{}, { boosterMonths: [] }] } }).boosterMonths).toBeUndefined();
  });
});

describe('decideAnnualPrepayAttachment', () => {
  const baseInput = {
    billAsAnnualPrepay: true,
    isRecurring: true,
    prepayAttachedThisSubmit: false,
    noExtras: true,
    groupHasBoosters: false,
    group: { cadence: 'quarterly', intervalDays: null },
    linkedEstimate: { status: 'sent', prepay: { eligible: true } },
  };

  it('attaches and stamps billingTerm when every condition holds', () => {
    expect(decideAnnualPrepayAttachment(baseInput)).toEqual({ attach: true, billingTerm: 'prepay_annual' });
  });

  it('never attaches twice in one submit', () => {
    expect(decideAnnualPrepayAttachment({ ...baseInput, prepayAttachedThisSubmit: true })).toEqual({ attach: false, billingTerm: undefined });
  });

  it('refuses a one-time group, an already-accepted estimate, or an ineligible prepay', () => {
    expect(decideAnnualPrepayAttachment({ ...baseInput, isRecurring: false }).attach).toBe(false);
    expect(decideAnnualPrepayAttachment({ ...baseInput, linkedEstimate: { status: 'accepted', prepay: { eligible: true } } }).attach).toBe(false);
    expect(decideAnnualPrepayAttachment({ ...baseInput, linkedEstimate: { status: 'sent', prepay: { eligible: false } } }).attach).toBe(false);
    expect(decideAnnualPrepayAttachment({ ...baseInput, linkedEstimate: null }).attach).toBe(false);
  });

  it('refuses a group carrying add-on lines or booster months (stale-toggle belt-and-suspenders)', () => {
    expect(decideAnnualPrepayAttachment({ ...baseInput, noExtras: false }).attach).toBe(false);
    expect(decideAnnualPrepayAttachment({ ...baseInput, groupHasBoosters: true }).attach).toBe(false);
  });

  it('refuses a cadence with no defined annual coverage (e.g. an nth-weekday series)', () => {
    expect(decideAnnualPrepayAttachment({ ...baseInput, group: { cadence: 'monthly_nth_weekday' } }).attach).toBe(false);
  });
});

describe('matchesPrepayTarget', () => {
  it('matches by group identity, not by "the first result"', () => {
    expect(matchesPrepayTarget({ targetKey: 'quarterly', key: 'quarterly', result: { id: 'sched-1' } })).toBe(true);
    expect(matchesPrepayTarget({ targetKey: 'quarterly', key: 'monthly', result: { id: 'sched-1' } })).toBe(false);
  });

  it('is false with no target, or a result missing an id', () => {
    expect(matchesPrepayTarget({ targetKey: null, key: 'quarterly', result: { id: 'sched-1' } })).toBe(false);
    expect(matchesPrepayTarget({ targetKey: 'quarterly', key: 'quarterly', result: null })).toBe(false);
    expect(matchesPrepayTarget({ targetKey: 'quarterly', key: 'quarterly', result: {} })).toBe(false);
  });
});

describe('submitFailureNotice', () => {
  it('a phone-agent conflict gets its own toast, never the recurring-program one (codex #5183 r1 P2)', () => {
    expect(submitFailureNotice({ firstError: { callBooking: true, label: 'Quarterly', message: 'x' }, created: 0, total: 1 }))
      .toEqual({ toastText: 'The phone agent already booked this visit — review it below.', alertText: null });
    expect(submitFailureNotice({ firstError: { callBooking: true, label: 'Quarterly', message: 'x' }, created: 1, total: 2 }).toastText)
      .toBe('1 of 2 appointment series saved. The phone agent already booked the rest — review it below.');
  });
  it('reads as a toast for a duplicate-program conflict, review-only wording with nothing yet created', () => {
    expect(submitFailureNotice({ firstError: { duplicate: true, label: 'Quarterly', message: 'x' }, created: 0, total: 2 }))
      .toEqual({ toastText: 'Review the existing recurring program below.', alertText: null });
  });

  it('reads as a toast naming what already saved for a duplicate conflict after a partial split', () => {
    expect(submitFailureNotice({ firstError: { duplicate: true, label: 'Quarterly', message: 'x' }, created: 1, total: 2 }))
      .toEqual({ toastText: '1 of 2 appointment series saved. Review the remaining program below.', alertText: null });
  });

  it('reads as a blocking alert for a genuine error, with a retry hint only once something landed', () => {
    expect(submitFailureNotice({ firstError: { duplicate: false, label: 'Quarterly', message: 'network down' }, created: 0, total: 1 }))
      .toEqual({ toastText: null, alertText: 'Failed: network down' });
    expect(submitFailureNotice({ firstError: { duplicate: false, label: 'Monthly', message: '500' }, created: 1, total: 2 }))
      .toEqual({ toastText: null, alertText: '1 of 2 appointment series created. Monthly failed: 500. Click Save to retry the rest.' });
  });
});

describe('shouldMintManualPrepay', () => {
  it('requires the toggle, an armed eligible preview, and a committed series id', () => {
    expect(shouldMintManualPrepay({ billAsManualPrepay: true, manualPrepayArmable: true, prepaySeriesId: 'sched-1' })).toBe(true);
    expect(shouldMintManualPrepay({ billAsManualPrepay: false, manualPrepayArmable: true, prepaySeriesId: 'sched-1' })).toBe(false);
    expect(shouldMintManualPrepay({ billAsManualPrepay: true, manualPrepayArmable: false, prepaySeriesId: 'sched-1' })).toBe(false);
    expect(shouldMintManualPrepay({ billAsManualPrepay: true, manualPrepayArmable: true, prepaySeriesId: null })).toBe(false);
  });
});

describe('assertManualPrepayMintEligible', () => {
  it('throws when the re-fetched preview is no longer eligible', () => {
    expect(() => assertManualPrepayMintEligible({ fresh: { eligible: false, blockReason: 'the series was edited' }, manualPrepay: { prepayTotal: 500 } }))
      .toThrow('annual prepay the series was edited');
  });

  it('throws with a generic reason when none is given', () => {
    expect(() => assertManualPrepayMintEligible({ fresh: { eligible: false }, manualPrepay: null }))
      .toThrow('annual prepay is no longer available for this booking');
  });

  it('throws when the re-priced total drifted from what the operator approved on screen', () => {
    expect(() => assertManualPrepayMintEligible({ fresh: { eligible: true, prepayTotal: 520 }, manualPrepay: { prepayTotal: 500 } }))
      .toThrow('the price changed while booking — you approved $500.00 but the committed visit prices at $520.00, so nothing was invoiced');
  });

  it('does not throw when eligible and the total is unchanged (cent-rounding tolerant)', () => {
    expect(() => assertManualPrepayMintEligible({ fresh: { eligible: true, prepayTotal: 500.001 }, manualPrepay: { prepayTotal: 500 } })).not.toThrow();
  });
});

describe('classifyManualPrepayMintOutcome', () => {
  it('reports account-credit settlement with no blocking alert', () => {
    const outcome = classifyManualPrepayMintOutcome({
      minted: { invoice: { invoice_number: 'INV-9' }, delivery: { covered_by_credit: true }, warnings: ['note'] },
      fresh: { prepayTotal: 500 },
    });
    expect(outcome).toEqual({
      notice: 'Annual prepay invoice INV-9 for $500.00 was settled by account credit — nothing was sent to the customer.',
      warnings: ['note'],
      blockingAlert: null,
    });
  });

  it('reports live send-time zero-due settlement (settled_zero_due) as settled, never as sent (Codex round-9 audit P1 #4131)', () => {
    // The route resolves { ok: true, settled_zero_due: true } from a live
    // send-time deposit/credit offset and folds it into its top-level
    // settledByDepositCredit flag — this must not fall through to the
    // "sent" copy at the bottom, which would tell the operator the
    // customer received an invoice neither channel ever delivered.
    const outcome = classifyManualPrepayMintOutcome({
      minted: {
        invoice: { invoice_number: 'INV-10' }, settledByDepositCredit: true,
        delivery: { ok: true, settled_zero_due: true }, warnings: [],
      },
      fresh: { prepayTotal: 300 },
    });
    expect(outcome).toEqual({
      notice: 'Annual prepay invoice INV-10 for $300.00 was settled — nothing is due, so nothing was sent to the customer.',
      warnings: [],
      blockingAlert: null,
    });
  });

  it('also reports the UPFRONT deposit-credit settlement (delivery never even runs) as settled, never as sent', () => {
    // appliedDepositCredit fully covering the total settles BEFORE
    // sendViaSMSAndEmail is ever called — delivery stays null entirely,
    // so only the top-level settledByDepositCredit flag is available here.
    const outcome = classifyManualPrepayMintOutcome({
      minted: { invoice: { invoice_number: 'INV-11' }, settledByDepositCredit: true, delivery: null },
      fresh: { prepayTotal: 300 },
    });
    expect(outcome.notice).toContain('was settled — nothing is due');
    expect(outcome.blockingAlert).toBeNull();
  });

  it('raises a blocking alert when the invoice was created but sending it failed', () => {
    const outcome = classifyManualPrepayMintOutcome({
      minted: { invoice: {}, delivery: { ok: false } },
      fresh: { prepayTotal: 500 },
    });
    expect(outcome.warnings).toEqual([]);
    expect(outcome.notice).toContain('sending it failed');
    expect(outcome.blockingAlert).toContain('SENDING IT FAILED');
  });

  it('reports a plain sent notice on the happy path', () => {
    expect(classifyManualPrepayMintOutcome({ minted: { invoice: { invoice_number: 'INV-1' }, delivery: { ok: true } }, fresh: { prepayTotal: 250 } }))
      .toEqual({ notice: 'Annual prepay invoice INV-1 sent for $250.00.', warnings: [], blockingAlert: null });
  });
});

describe('composeAppointmentSuccessToast', () => {
  it('names the estimate acceptance and a single appointment, invoice-with-report copy', () => {
    expect(composeAppointmentSuccessToast({ resultsCount: 1, createdCount: 0, estimateAccepted: true, prepayNotice: '' }))
      .toBe('Estimate marked accepted. Appointment created — invoice will send with service report');
  });

  it('pluralizes for a split save and falls back to createdCount when nothing posted this attempt', () => {
    expect(composeAppointmentSuccessToast({ resultsCount: 0, createdCount: 2, estimateAccepted: false, prepayNotice: '' }))
      .toBe('2 appointment series created — invoices will send with each service report');
  });

  it('drops the per-visit invoicing copy when a prepay notice is present', () => {
    expect(composeAppointmentSuccessToast({ resultsCount: 1, createdCount: 0, estimateAccepted: false, prepayNotice: 'Annual prepay invoice sent for $500.00.' }))
      .toBe('Appointment created Annual prepay invoice sent for $500.00.');
  });

  it('re-service fold: when every result moved a plan visit, nothing was created and the toast says so', () => {
    expect(composeAppointmentSuccessToast({ resultsCount: 1, createdCount: 0, estimateAccepted: false, prepayNotice: '', foldedCount: 1 }))
      .toBe('Plan visit moved up. No re-service booked.');
  });

  it('re-service fold: with some created and some folded, today\'s text counts only the created ones and the fold is added', () => {
    expect(composeAppointmentSuccessToast({ resultsCount: 2, createdCount: 0, estimateAccepted: false, prepayNotice: '', foldedCount: 1 }))
      .toBe('Appointment created — invoice will send with service report A plan visit moved up instead of a re-service.');
    expect(composeAppointmentSuccessToast({ resultsCount: 3, createdCount: 0, estimateAccepted: false, prepayNotice: '', foldedCount: 2 }))
      .toBe('Appointment created — invoice will send with service report 2 plan visits moved up instead of a re-service.');
    expect(composeAppointmentSuccessToast({ resultsCount: 3, createdCount: 0, estimateAccepted: false, prepayNotice: '', foldedCount: 1 }))
      .toBe('2 appointment series created — invoices will send with each service report A plan visit moved up instead of a re-service.');
  });
});

describe('lineIsRetiredSale (codex r35 on #4786)', () => {
  it('reads a quote-derived line with no search-result flag by key, name, or name plus cadence', () => {
    // An applied pre-retirement quote: no retiredForSale flag.
    expect(lineIsRetiredSale({ serviceKey: 'tree_shrub_quarterly', name: 'Tree & Shrub Care', cadence: 'quarterly' })).toBe(true);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Quarterly Tree & Shrub Care', cadence: 'quarterly' })).toBe(true);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: 'quarterly' })).toBe(true);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: 'custom', intervalDays: 90 })).toBe(true);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub (Light)', cadence: 'monthly' })).toBe(true);
    // A search-result line keeps its flag.
    expect(lineIsRetiredSale({ retiredForSale: true, name: 'Anything' })).toBe(true);
  });

  it('keeps the office 4x shrub line, which is sold today on the same quarterly row', () => {
    expect(lineIsRetiredSale({ officeFourVisit: true, serviceKey: 'tree_shrub_quarterly', name: 'Quarterly Tree & Shrub Care Service', cadence: 'quarterly' })).toBe(false);
  });

  it('refuses a new 9-visit shrub line, by key, label or a 6-week interval (owner 2026-12-24)', () => {
    expect(lineIsRetiredSale({ serviceKey: 'tree_shrub_6week', name: 'Tree & Shrub Care', cadence: 'custom', intervalDays: 42 })).toBe(true);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Every 6 Weeks Tree & Shrub Care', cadence: 'one_time' })).toBe(true);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: 'custom', intervalDays: 42 })).toBe(true);
    expect(lineIsRetiredSale({ serviceKey: 'lawn_care_6week', name: 'Lawn Care (9x)', cadence: 'custom', intervalDays: 42 })).toBe(false);
  });

  it('leaves current plans and other quarterly services alone', () => {
    expect(lineIsRetiredSale({ serviceKey: 'tree_shrub_program', name: 'Bi-Monthly Tree & Shrub Care', cadence: 'bimonthly' })).toBe(false);
    // A fixed cadence ignores an interval field (quarterly lines infer 30 here).
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: 'bimonthly', intervalDays: 90 })).toBe(false);
    expect(lineIsRetiredSale({ serviceKey: 'pest_quarterly', name: 'Quarterly Pest Control', cadence: 'quarterly' })).toBe(false);
    expect(lineIsRetiredSale(null)).toBe(false);
  });

  // Edge cases not authored by this session (live-verification pass):
  // ornamental aliasing, alternate day-gap cadence phrasing, a null/absent
  // cadence, and the snake_case vs camelCase service-key field the SQL side
  // of this same PR's other commit always returns as snake_case.
  it('reads the "ornamental" alias and the "T&S" abbreviation the same as literal tree/shrub text', () => {
    // TREE_SHRUB_LABEL_RE (retiredSaleLabels.js) matches \bornamentals?\b
    // and \bt\s*&\s*s\b in addition to "tree ... shrub" — unlike the
    // SEPARATE, narrower 'tree.*shrub' regex this PR's other commit adds to
    // server/services/intelligence-bar/tools.js's overdue-plan lookup (that
    // one has no ornamental/T&S alias; see the live-verification report).
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Ornamental Care', cadence: 'quarterly' })).toBe(true);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'T&S Plan', cadence: 'quarterly' })).toBe(true);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'T & S (Light)', cadence: 'monthly' })).toBe(true);
  });

  it('resolves a custom every-N-days cadence at the QUARTERLY_CADENCE_RE day-gap boundary (84-97 days)', () => {
    // Just below the day-gap window: not read as quarterly.
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: 'custom', intervalDays: 83 })).toBe(false);
    // Inside the window (inclusive at both ends).
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: 'custom', intervalDays: 84 })).toBe(true);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: 'custom', intervalDays: 97 })).toBe(true);
    // Just above it: not read as quarterly.
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: 'custom', intervalDays: 98 })).toBe(false);
  });

  it('treats a missing/null cadence as no cadence text, not a crash', () => {
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: null })).toBe(false);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care' })).toBe(false);
    // A "custom" cadence with no positive intervalDays falls back to the
    // bare cadence string, not "every NaN days" or a thrown error.
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: 'custom', intervalDays: null })).toBe(false);
    expect(lineIsRetiredSale({ serviceKey: null, name: 'Tree & Shrub Care', cadence: 'custom' })).toBe(false);
  });

  it('reads a snake_case service_key exactly like a camelCase serviceKey (the SQL side of this line always returns snake_case)', () => {
    expect(lineIsRetiredSale({ service_key: 'tree_shrub_quarterly', name: 'Anything', cadence: 'one_time' })).toBe(true);
    // camelCase still wins when both are present and only one names the retired key.
    expect(lineIsRetiredSale({ serviceKey: 'tree_shrub_quarterly', service_key: 'tree_shrub_program', name: 'Anything', cadence: 'one_time' })).toBe(true);
    expect(lineIsRetiredSale({ service_key: 'tree_shrub_program', name: 'Bi-Monthly Tree & Shrub Care', cadence: 'bimonthly' })).toBe(false);
  });

  it('respects Standard lawn reactivation while keeping 4x quarterly lawn retired', async () => {
    const { setLawnStandardRetired } = await import('../../constants/retiredSaleLabels');
    try {
      setLawnStandardRetired(true);
      expect(lineIsRetiredSale({ serviceKey: 'lawn_care_recurring', name: 'Bi-Monthly Lawn Care Service', cadence: 'bimonthly' })).toBe(true);
      expect(lineIsRetiredSale({ serviceKey: null, name: 'Bi-Monthly Lawn Care', cadence: 'bimonthly' })).toBe(true);
      setLawnStandardRetired(false);
      expect(lineIsRetiredSale({ serviceKey: 'lawn_care_recurring', name: 'Bi-Monthly Lawn Care Service', cadence: 'bimonthly' })).toBe(false);
      expect(lineIsRetiredSale({ serviceKey: null, name: 'Bi-Monthly Lawn Care', cadence: 'bimonthly' })).toBe(false);
      expect(lineIsRetiredSale({ serviceKey: 'lawn_care_quarterly', name: 'Quarterly Lawn Care Service', cadence: 'quarterly' })).toBe(true);
    } finally {
      setLawnStandardRetired(true);
    }
  });
});

describe('autoAssignWarning (GATE_UNASSIGNED_VISIT_GUARD)', () => {
  it('says the visit was saved with no technician when the server could not place one', () => {
    expect(autoAssignWarning([{ id: 'v1', autoAssign: { result: 'unassigned', reason: 'several_assignable' } }]))
      .toBe("Saved with no technician: it is on no technician's route yet. More than one technician could take it. Assign one on the schedule board.");
  });

  it('says the service line\'s technicians are not free when the live line map finds nobody', () => {
    expect(autoAssignWarning([{ autoAssign: { result: 'unassigned', reason: 'line_none' } }]))
      .toBe("Saved with no technician: it is on no technician's route yet. The technicians for this service are not free that day. Assign one on the schedule board.");
  });

  it('still warns, without a reason line, for a reason it does not know', () => {
    expect(autoAssignWarning([{ autoAssign: { result: 'unassigned', reason: 'something_new' } }]))
      .toBe("Saved with no technician: it is on no technician's route yet. Assign one on the schedule board.");
  });

  it('is silent when Auto placed the visit, when the gate is off (no autoAssign) and for an empty result', () => {
    expect(autoAssignWarning([{ autoAssign: { result: 'assigned', reason: 'only_assignable', technicianId: 't1' } }])).toBeNull();
    expect(autoAssignWarning([{ id: 'v1', warnings: [] }])).toBeNull();
    expect(autoAssignWarning([])).toBeNull();
    expect(autoAssignWarning(undefined)).toBeNull();
  });

  it('warns once when any group of a multi-group booking was left unassigned', () => {
    expect(autoAssignWarning([
      { autoAssign: { result: 'assigned', reason: 'only_assignable', technicianId: 't1' } },
      { autoAssign: { result: 'unassigned', reason: 'none_assignable' } },
    ])).toContain('No technician is available that day.');
  });
});
