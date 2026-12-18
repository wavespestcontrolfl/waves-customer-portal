// Call booking-miss watchdog (2026-07-30). Born from a July 2026 outbound
// callback that confirmed "Saturday at noon": the V2 extraction captured the
// slot (scheduling.status=confirmed + confirmed_start_at), every auto-booking
// guard parked it into a 1,700-item open triage backlog, and nobody was
// scheduled. These tests pin the pure diff — confirmed-slot parsing (object
// AND string-era extractions), the v2IsoToEtWallClock wall-clock contract,
// call-linked clearing evidence, grace filter (shorter for a visit the call
// agent held, whose bell names why), unlinked-call handling — and the gate-off
// no-op. All fixture identities are synthetic.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));

const {
  computeBookingMisses,
  extractConfirmedSlot,
  confirmedWallClockET,
  rowClearsSlot,
  bookItAlert,
  dateCheckAlert,
  auditMissAlert,
  auditRowClearsCall,
  auditClearingRow,
  classifyOpenAuditBookingMiss,
  liveDecision,
  decisionHoldReason,
  GRACE_MINUTES,
  HELD_GRACE_MINUTES,
  HOLD_REASONS,
  HOLD_REASON_FALLBACK,
  HOLD_REASONS_BY_ROUTING,
} = require('../services/call-booking-miss-watchdog');
const { composeAdminAlert } = require('../services/admin-alert-compose');

const NOW = new Date('2026-07-30T16:00:00Z');
const OLD_ENOUGH = new Date(NOW.getTime() - (GRACE_MINUTES + 30) * 60 * 1000).toISOString();
const TOO_RECENT = new Date(NOW.getTime() - 10 * 60 * 1000).toISOString();

// Synthetic fixture: an outbound callback that confirmed Sat Aug 1 noon ET.
function extraction(over = {}) {
  return {
    caller: { name_full: 'Pat Sample', first_name: 'Pat' },
    service_request: { specific_service_name: 'Waves Assessment', primary_service_category: 'termite' },
    scheduling: { status: 'confirmed', confirmed_start_at: '2026-08-01T12:00:00-04:00' },
    ...over,
  };
}


function call(over = {}) {
  return {
    id: 'call-1', twilio_call_sid: 'CAsynthetic001', customer_id: 'cust-1',
    direction: 'outbound', created_at: OLD_ENOUGH,
    from_phone: '+19415550100', to_phone: '+19415550111',
    ai_extraction_enriched: extraction(),
    processing_status: 'processed',
    ...over,
  };
}

function bookedRow(over = {}) {
  return {
    customer_id: 'cust-1', sched_date: '2026-08-01', window_start: '12:00:00',
    created_at: new Date(NOW.getTime() - 60 * 60 * 1000).toISOString(),
    source_call_log_id: null, notes: null,
    ...over,
  };
}

describe('confirmedWallClockET — v2IsoToEtWallClock contract', () => {
  test('ET offset (correct season) keeps the wall clock verbatim', () => {
    expect(confirmedWallClockET('2026-08-01T12:00:00-04:00')).toEqual({ dateET: '2026-08-01', minutes: 720 });
  });

  test('the seasonally WRONG ET offset still keeps the agreed wall clock (no date shift)', () => {
    // As an instant, 23:30-05:00 in July is 00:30-04:00 the NEXT day; the
    // wall clock the caller agreed to is 23:30 on the stated date.
    expect(confirmedWallClockET('2026-07-31T23:30:00-05:00')).toEqual({ dateET: '2026-07-31', minutes: 23 * 60 + 30 });
  });

  test('a zone-less stamp is treated as ET wall clock verbatim', () => {
    expect(confirmedWallClockET('2026-08-01T09:00:00')).toEqual({ dateET: '2026-08-01', minutes: 540 });
  });

  test('a true foreign instant (Z) converts to its ET wall clock', () => {
    // 2026-08-02T02:00Z is 2026-08-01 22:00 ET.
    expect(confirmedWallClockET('2026-08-02T02:00:00Z')).toEqual({ dateET: '2026-08-01', minutes: 22 * 60 });
  });

  test('garbage returns null', () => {
    expect(confirmedWallClockET('saturday-ish')).toBeNull();
    expect(confirmedWallClockET(null)).toBeNull();
  });
});

describe('extractConfirmedSlot', () => {
  test('parses a confirmed slot from an object extraction', () => {
    const slot = extractConfirmedSlot(extraction());
    expect(slot.name).toBe('Pat Sample');
    expect(slot.service).toBe('Waves Assessment');
    expect(slot.dateET).toBe('2026-08-01');
    expect(slot.minutes).toBe(720);
  });

  test('parses a STRING-era extraction (column stored stringified JSON historically)', () => {
    const slot = extractConfirmedSlot(JSON.stringify(extraction()));
    expect(slot).not.toBeNull();
    expect(slot.dateET).toBe('2026-08-01');
  });

  test('non-confirmed, missing start, unparseable start, and garbage all return null', () => {
    expect(extractConfirmedSlot(extraction({ scheduling: { status: 'requested', confirmed_start_at: '2026-08-01T12:00:00-04:00' } }))).toBeNull();
    expect(extractConfirmedSlot(extraction({ scheduling: { status: 'confirmed', confirmed_start_at: null } }))).toBeNull();
    expect(extractConfirmedSlot(extraction({ scheduling: { status: 'confirmed', confirmed_start_at: 'saturday-ish' } }))).toBeNull();
    expect(extractConfirmedSlot('not json')).toBeNull();
    expect(extractConfirmedSlot(null)).toBeNull();
  });
});

describe('rowClearsSlot — call-linked booking evidence only', () => {
  const slot = { dateET: '2026-08-01', minutes: 720 };

  test('source_call_log_id match clears', () => {
    expect(rowClearsSlot(bookedRow({ source_call_log_id: 'call-1', created_at: null, window_start: null }), call(), slot)).toBe(true);
  });

  test('Call SID notes marker clears', () => {
    expect(rowClearsSlot(bookedRow({ notes: 'Booked by phone. Call SID: CAsynthetic001.', created_at: null, window_start: null }), call(), slot)).toBe(true);
  });

  test('window_start within 2h of the confirmed wall clock clears; beyond it does not', () => {
    expect(rowClearsSlot(bookedRow({ window_start: '13:00:00', created_at: null }), call(), slot)).toBe(true);
    expect(rowClearsSlot(bookedRow({ window_start: '08:00:00', created_at: null }), call(), slot)).toBe(false);
  });

  test('provenance clears DATE-AGNOSTICALLY (in-place reschedule moved the row) but window-proximity does not', () => {
    // SmartRebooker mutates the same row's scheduled_date, keeping
    // source_call_log_id — still booked, must not page.
    const rescheduled = bookedRow({ sched_date: '2026-08-05', source_call_log_id: 'call-1', window_start: null, created_at: null });
    expect(rowClearsSlot(rescheduled, call(), slot)).toBe(true);
    const markerMoved = bookedRow({ sched_date: '2026-08-05', notes: 'Call SID: CAsynthetic001.', window_start: null, created_at: null });
    expect(rowClearsSlot(markerMoved, call(), slot)).toBe(true);
    // A near-noon window on some OTHER date is not evidence for this slot.
    const wrongDateWindow = bookedRow({ sched_date: '2026-08-05', window_start: '12:00:00', created_at: null });
    expect(rowClearsSlot(wrongDateWindow, call(), slot)).toBe(false);
  });

  test('post-call timing alone is NOT evidence — an unrelated row created after the call does not clear', () => {
    const afterCall = bookedRow({ window_start: '08:00:00', created_at: new Date(new Date(OLD_ENOUGH).getTime() + 10 * 60 * 1000).toISOString() });
    const beforeCall = bookedRow({ window_start: '08:00:00', created_at: new Date(new Date(OLD_ENOUGH).getTime() - 10 * 60 * 1000).toISOString() });
    expect(rowClearsSlot(afterCall, call(), slot)).toBe(false);
    expect(rowClearsSlot(beforeCall, call(), slot)).toBe(false);
  });
});

describe('rowClearsSlot — cancelled/rescheduled rows clear only on call provenance', () => {
  const slot = { dateET: '2026-08-01', minutes: 720 };
  const afterCall = new Date(new Date(OLD_ENOUGH).getTime() + 10 * 60 * 1000).toISOString();

  test('a cancelled/rescheduled row carrying the call (source_call_log_id or the Call SID note) clears, on any date or time', () => {
    const cancelled = bookedRow({ status: 'cancelled', window_start: '08:00:00', created_at: afterCall });
    expect(rowClearsSlot({ ...cancelled, source_call_log_id: 'call-1' }, call(), slot)).toBe(true);
    expect(rowClearsSlot({ ...cancelled, status: 'rescheduled', source_call_log_id: 'call-1' }, call(), slot)).toBe(true);
    expect(rowClearsSlot({ ...cancelled, sched_date: '2026-08-05', notes: 'Call SID: CAsynthetic001.' }, call(), slot)).toBe(true);
  });

  test('a cancelled row WITHOUT provenance never clears: not near the slot, not at the slot time, not created after the call', () => {
    for (const window_start of ['08:00:00', '12:00:00', '13:00:00', null]) {
      for (const status of ['cancelled', 'rescheduled']) {
        expect(rowClearsSlot(bookedRow({ status, window_start, created_at: afterCall }), call(), slot)).toBe(false);
      }
    }
    // Another call's provenance is not this call's.
    expect(rowClearsSlot(bookedRow({ status: 'cancelled', source_call_log_id: 'call-other' }), call(), slot)).toBe(false);
  });

  test('an ACTIVE row keeps the window-proximity rule', () => {
    expect(rowClearsSlot(bookedRow({ status: 'confirmed', window_start: '13:00:00', created_at: afterCall }), call(), slot)).toBe(true);
    expect(rowClearsSlot(bookedRow({ status: 'scheduled', window_start: '08:00:00', created_at: afterCall }), call(), slot)).toBe(false);
  });

  test('computeBookingMisses: a provenance-linked cancelled visit is no miss; the same row without provenance is', () => {
    const cancelled = bookedRow({ status: 'cancelled', window_start: '12:00:00', created_at: afterCall, source_call_log_id: 'call-1' });
    expect(computeBookingMisses([call()], [cancelled], { now: NOW })).toEqual([]);
    expect(computeBookingMisses([call()], [{ ...cancelled, source_call_log_id: null }], { now: NOW })).toHaveLength(1);
  });
});

describe('computeBookingMisses — confirmed-slot vs schedule diff', () => {
  test('a confirmed slot with no booking evidence is a miss', () => {
    const misses = computeBookingMisses([call()], [], { now: NOW });
    expect(misses).toHaveLength(1);
    expect(misses[0].serviceDateET).toBe('2026-08-01');
  });

  test('a call-linked booking on the confirmed ET date clears the miss', () => {
    expect(computeBookingMisses([call()], [bookedRow({ source_call_log_id: 'call-1' })], { now: NOW })).toHaveLength(0);
  });

  test('an UNRELATED pre-existing same-day appointment does NOT suppress the miss', () => {
    const unrelated = bookedRow({
      window_start: '08:00:00',
      created_at: new Date(new Date(OLD_ENOUGH).getTime() - 24 * 3600 * 1000).toISOString(),
    });
    expect(computeBookingMisses([call()], [unrelated], { now: NOW })).toHaveLength(1);
  });

  test('another customer\'s same-date booking at the same time never clears without the call on it', () => {
    expect(computeBookingMisses([call()], [bookedRow({ customer_id: 'cust-other' })], { now: NOW })).toHaveLength(1);
  });

  // Owner 2026-10-03: the office booked a spouse's call on the household's
  // account; the visit carried the call's id and the pager rang four more times.
  test('a visit that carries the call clears it under ANY customer: the call id or the Call SID note, linked call or not', () => {
    const household = [
      bookedRow({ customer_id: 'cust-other', source_call_log_id: 'call-1' }),
      bookedRow({ customer_id: 'cust-other', notes: 'Booked from call. Call SID: CAsynthetic001' }),
    ];
    for (const row of household) {
      expect(computeBookingMisses([call({ customer_id: null })], [row], { now: NOW })).toHaveLength(0);
      expect(computeBookingMisses([call()], [row], { now: NOW })).toHaveLength(0);
    }
  });

  test('an UNLINKED call (customer_id null) is a miss unless a visit carries the call: a same-slot row alone, or another call\'s visit, does not clear', () => {
    const unlinked = call({ customer_id: null });
    expect(computeBookingMisses([unlinked], [], { now: NOW })).toHaveLength(1);
    expect(computeBookingMisses([unlinked], [bookedRow({ customer_id: null })], { now: NOW })).toHaveLength(1);
    expect(computeBookingMisses([unlinked], [bookedRow({ customer_id: 'cust-other', source_call_log_id: 'call-2' })], { now: NOW })).toHaveLength(1);
  });

  test('in-grace calls and non-confirmed extractions are excluded', () => {
    const rows = [
      call({ id: 'fresh', created_at: TOO_RECENT }),
      call({ id: 'requested', ai_extraction_enriched: extraction({ scheduling: { status: 'requested', confirmed_start_at: null } }) }),
      call({ id: 'no-extraction', ai_extraction_enriched: null }),
    ];
    expect(computeBookingMisses(rows, [], { now: NOW })).toHaveLength(0);
  });
});

// Owner 2026-11-18 (option A of the call booking holds scope): a visit the call agent
// itself held waited 90 minutes for its first bell, and the bell never said why. It now
// rings after HELD_GRACE_MINUTES and names the reason.
describe('a visit the call agent held', () => {
  // The call agent's live decision on a call's last pass, as the scan reads it with the call
  // row (LIVE_DECISION_SELECT: the newest route_decisions row in enforce mode for its recording).
  const decision = (over = {}) => ({ final_action_taken: 'triage_review', blocked_reasons: ['address_unverified'], created_at: NOW.toISOString(), ...over });
  const minutesAgo = (n) => new Date(NOW.getTime() - n * 60 * 1000).toISOString();
  const missesOf = (calls, booked = []) => computeBookingMisses(calls, booked, { now: NOW });
  const heldMiss = (over = {}, held = decision()) => missesOf([call({ created_at: minutesAgo(HELD_GRACE_MINUTES + 1), live_decision: held, ...over })])[0];
  // A held bell's last step: it asks for no call or text, so it fits every hold reason.
  const HELD_STEP = 'Review the call before booking it.';

  test('rings after HELD_GRACE_MINUTES with its reason; an unheld call of the same age still waits GRACE_MINUTES', () => {
    const misses = missesOf([
      call({ id: 'held', created_at: minutesAgo(HELD_GRACE_MINUTES + 1), live_decision: decision() }),
      call({ id: 'booked-by-agent', created_at: minutesAgo(HELD_GRACE_MINUTES + 1), live_decision: decision({ final_action_taken: 'auto_route', blocked_reasons: [] }) }),
      call({ id: 'no-decision', created_at: minutesAgo(HELD_GRACE_MINUTES + 1) }),
      call({ id: 'held-too-recent', created_at: minutesAgo(HELD_GRACE_MINUTES - 1), live_decision: decision() }),
    ]);
    expect(misses.map((m) => [m.call.id, m.holdReason])).toEqual([['held', 'the address is not confirmed']]);
    // A booking still clears a held call.
    expect(missesOf([call({ created_at: minutesAgo(HELD_GRACE_MINUTES + 1), live_decision: decision() })], [bookedRow({ source_call_log_id: 'call-1' })])).toHaveLength(0);
  });

  // Pre-push P1s (2026-11-18): ai_validation is an audit rebuild that can differ from the live
  // decision (an address recovery routes on the recovered address, the rebuild on the original),
  // and a reprocess keeps the previous pass's decision until it writes its own.
  test('the live decision counts only when the call\'s last pass wrote it', () => {
    const claimed = call({ processing_started_at: minutesAgo(40) });
    const current = decision({ created_at: minutesAgo(20) });
    expect(liveDecision({ ...claimed, live_decision: current })).toEqual(current);
    // node-pg returns row_to_json as an object; JSON text reads the same.
    expect(liveDecision({ ...claimed, live_decision: JSON.stringify(current) })).toEqual(current);
    // A decision from before the last claim belongs to an earlier pass: a reprocess has not decided yet.
    expect(liveDecision({ ...claimed, processing_started_at: minutesAgo(15), live_decision: current })).toBeNull();
    expect(liveDecision({ ...claimed, live_decision: null })).toBeNull();
    expect(liveDecision({ ...claimed, live_decision: decision({ created_at: 'not a time' }) })).toBeNull();
  });

  test('a decision holds when routing blocked it or a later check skipped it; a booked one does not', () => {
    expect(decisionHoldReason(decision())).toBe('the address is not confirmed');
    expect(decisionHoldReason(decision({ final_action_taken: 'auto_route_skipped', blocked_reasons: [] }))).toBe(HOLD_REASON_FALLBACK);
    expect(decisionHoldReason(decision({ final_action_taken: 'auto_route', blocked_reasons: [] }))).toBeNull();
    expect(decisionHoldReason(null)).toBeNull();
    // blocked_reasons stored as JSON text reads the same; unreadable text still holds, with no named reason.
    expect(decisionHoldReason(decision({ blocked_reasons: JSON.stringify(['caller_not_authorized']) }))).toBe('the caller is not the account holder');
    expect(decisionHoldReason(decision({ blocked_reasons: '{not json' }))).toBe(HOLD_REASON_FALLBACK);
  });

  test('the reason is the routing reason first, then the first blocking flag in HOLD_REASONS order, else the fallback', () => {
    const reasonOf = (reasons) => decisionHoldReason(decision({ blocked_reasons: reasons }));
    expect(reasonOf(['address_unverified', 'commercial_requires_quote'])).toBe('a commercial job needs a quote first');
    expect(reasonOf(['address_unverifiable', 'address_unverified'])).toBe('the address is not confirmed');
    expect(reasonOf(['off_hour_start'])).toBe('the start time is not on the hour');
    expect(reasonOf(['address_not_validated'])).toBe('the address is not confirmed');
    expect(reasonOf(['low_confidence'])).toBe('the call details are unclear');
    expect(reasonOf(['v1_only_new_address', 'address_unverified'])).toBe('the address is not the one on file');
    expect(reasonOf(['a_flag_with_no_phrase'])).toBe(HOLD_REASON_FALLBACK);
    expect(reasonOf([])).toBe(HOLD_REASON_FALLBACK);
  });

  // Pre-push P1s (2026-11-18): the processor writes the live decision before its hard-veto exit
  // (spam, out of area, an opt-out), and a booking a later check held stores 'auto_route_skipped'.
  test('a hard-veto exit and a booking held after approval ring fast too', () => {
    expect(heldMiss({}, decision({ blocked_reasons: ['out_of_service_area'] })).holdReason).toBe('the address is outside our area');
    expect(heldMiss({}, decision({ blocked_reasons: ['do_not_contact_requested'] })).holdReason).toBe('the caller asked not to be contacted');
    expect(heldMiss({}, decision({ final_action_taken: 'auto_route_skipped', blocked_reasons: [] })).holdReason).toBe(HOLD_REASON_FALLBACK);
    // A 'spam' row keeps the plain wait.
    expect(missesOf([call({ created_at: minutesAgo(HELD_GRACE_MINUTES + 1), processing_status: 'spam', live_decision: decision({ blocked_reasons: ['spam_or_wrong_number'] }) })])).toHaveLength(0);
  });

  // Pre-push P1s (2026-11-18): an 'extraction_failed' pass can still be retried and book the visit.
  test('a hold needs a finished pass; a pass that can still be retried waits GRACE_MINUTES and names no reason', () => {
    for (const status of ['extraction_failed', 'voicemail']) {
      expect([status, missesOf([call({ created_at: minutesAgo(HELD_GRACE_MINUTES + 1), processing_status: status, live_decision: decision() })])]).toEqual([status, []]);
      expect([status, missesOf([call({ processing_status: status, live_decision: decision() })]).map((m) => m.holdReason)]).toEqual([status, [null]]);
    }
  });

  // Pre-push P1 (2026-11-18): the /voice webhook inserts the row when the call begins, so a
  // long call would ring while the office is still booking it right after hanging up.
  test('a held call waits from the end of the call, not from its start', () => {
    const ended = (n) => new Date(NOW.getTime() - n * 60 * 1000).toISOString();
    const calls = [
      // Inserted at pickup, 12 minutes long: ended 3 minutes ago, still waiting.
      call({ id: 'long-call', created_at: minutesAgo(15), duration_seconds: 12 * 60 }),
      // The same call 8 minutes later: ended 11 minutes ago.
      call({ id: 'long-call-done', created_at: minutesAgo(23), duration_seconds: 12 * 60 }),
      // A post-call row: created_at is already after the call.
      call({ id: 'post-call-row', created_at: minutesAgo(11), duration_seconds: 12 * 60, metadata: { source: 'status_callback' } }),
      // Twilio's end stamp wins over created_at + length: ended 5 minutes ago.
      call({ id: 'end-stamped', created_at: minutesAgo(30), duration_seconds: 60, metadata: { ended_at: ended(5) } }),
      // Pre-push P1 (2026-11-18): an outbound bridge's customer-leg receipt wins over the row's
      // length, which can count the staff leg's ringing: the customer hung up 5, then 11, minutes ago.
      call({ id: 'bridge-leg', created_at: minutesAgo(30), duration_seconds: 60, metadata: { customer_leg: { ended_at: ended(5) } } }),
      call({ id: 'bridge-leg-done', created_at: minutesAgo(30), duration_seconds: 60, metadata: { customer_leg: { ended_at: ended(11) } } }),
      // Pre-push P1 (2026-11-18): an admin bridge with no end receipt ends at bridged_at + length,
      // not created_at + length (created_at can precede the staff answer): 9, then 11, minutes ago.
      call({ id: 'bridged', created_at: minutesAgo(30), bridged_at: minutesAgo(14), duration_seconds: 5 * 60 }),
      call({ id: 'bridged-done', created_at: minutesAgo(30), bridged_at: minutesAgo(16), duration_seconds: 5 * 60 }),
      // Pre-push P1 (2026-11-18): a row recording recovery inserted 2 minutes ago, for a call
      // Twilio stamped as ended 30 minutes ago: the receipt wins over the late created_at.
      call({ id: 'recovered-row', created_at: minutesAgo(2), duration_seconds: 5 * 60, metadata: { source: 'twilio_recording_status_recovered', ended_at: ended(30) } }),
      // The same row with no receipt: its created_at is the only end it gives.
      call({ id: 'recovered-no-receipt', created_at: minutesAgo(2), duration_seconds: 5 * 60, metadata: { source: 'twilio_recording_status_recovered' } }),
    ];
    const misses = missesOf(calls.map((c) => ({ ...c, live_decision: decision() })));
    expect(misses.map((m) => m.call.id)).toEqual(['long-call-done', 'post-call-row', 'bridge-leg-done', 'bridged-done', 'recovered-row']);
    // An unheld call keeps its wait from created_at.
    expect(missesOf([call({ duration_seconds: 120 * 60 })])).toHaveLength(1);
  });

  // Pre-push P1s (2026-11-18): a held visit may not be one to book as agreed (a cancel request, a
  // visit already on file), so its bell says review and asks staff to review the call first. The
  // step names no Dispatch control (rounds 12 to 15: Done, the held row's Dismiss and the call's
  // cards each had a state where it was the wrong one).
  test('a held bell says review and why, and asks to check the call; an unheld miss keeps "book" and "nothing is on the calendar"', () => {
    const text = bookItAlert(heldMiss());
    expect(text.action).toBe("review Pat Sample's Waves Assessment");
    expect(text.why).toBe('Confirmed Sat Aug 1 at 12:00 PM on a call; held because the address is not confirmed.');
    expect(text.detail).toContain('The call agent held this visit and did not book it, because the address is not confirmed.');
    expect(text.detail.endsWith(HELD_STEP)).toBe(true);
    expect(text.detail).not.toContain('Book it in dispatch');
    const cancel = bookItAlert(heldMiss({}, decision({ blocked_reasons: ['cancellation_request'] })));
    expect(cancel.why).toBe('Confirmed Sat Aug 1 at 12:00 PM on a call; held because the caller asked to cancel.');
    expect(cancel.detail.endsWith(HELD_STEP)).toBe(true);
    const [plain] = missesOf([call()]);
    expect(bookItAlert(plain).action).toBe("book Pat Sample's Waves Assessment");
    expect(bookItAlert(plain).why).toBe('Confirmed Sat Aug 1 at 12:00 PM on a call; nothing is on the calendar.');
    expect(bookItAlert(plain).detail).toContain('Book it in dispatch or call back to reset expectations.');
  });

  // Pre-push P1s (2026-11-18): a bell that names an opt-out or a missing number must not ask
  // staff to call back.
  test('a hold that limits contact names it first, and the held step never asks for a call', () => {
    for (const [flag, reason] of [['do_not_contact_requested', 'the caller asked not to be contacted'], ['caller_phone_missing', 'the call has no callback number']]) {
      const text = bookItAlert(heldMiss({}, decision({ blocked_reasons: ['address_unverified', flag] })));
      expect(text.why).toBe(`Confirmed Sat Aug 1 at 12:00 PM on a call; held because ${reason}.`);
      expect(text.detail.endsWith(HELD_STEP)).toBe(true);
      expect(text.detail).not.toContain('call back');
    }
    // The routing-reason form of the opt-out reads the same as the flag.
    expect(decisionHoldReason(decision({ blocked_reasons: ['do_not_contact'] }))).toBe('the caller asked not to be contacted');
  });

  // Pre-push P1s (2026-11-18): a held call's visit on another day can be on a namesake's
  // account, or the caller can have opted out, so its date check asks staff to check the call
  // before they move the visit or contact anyone. An unheld date check keeps main's text.
  test('a held call\'s date check says why and asks to check the call first', () => {
    const slot = { dateET: '2026-08-01', minutes: 12 * 60 };
    const mismatch = { visit_id: 'visit-9', date: '2026-08-03', time: '09:00' };
    const check = (holdReason) => dateCheckAlert({ name: 'Pat Sample', slot, call: call(), mismatch, service: 'Waves Assessment', holdReason });
    const held = check('the caller asked not to be contacted');
    expect(held.why).toBe('Booked Mon Aug 3 at 9:00 AM; the call agreed Sat Aug 1 at 12:00 PM.');
    expect(held.detail).toMatch(/The visit on the calendar is Mon Aug 3 at 9:00 AM\. The call agent held this visit and did not book it, because the caller asked not to be contacted\. Review the call before you move the visit or contact the caller\.$/);
    expect(held.detail).not.toContain('confirm the new day with the customer');
    expect(check(null).detail).toMatch(/The visit on the calendar is Mon Aug 3 at 9:00 AM\. Move it to the agreed day, or confirm the new day with the customer, then tap Done\.$/);
  });

  test('every blocking triage flag has a phrase', () => {
    const { BLOCKING_TRIAGE_FLAGS } = require('../services/call-triage-flags');
    const phrased = new Set(HOLD_REASONS.map(([flag]) => flag));
    expect([...BLOCKING_TRIAGE_FLAGS].filter((flag) => !phrased.has(flag))).toEqual([]);
  });

  test('every reason fits the why rules behind the longest prefix and slot', () => {
    const slot = { dateET: '2026-09-30', minutes: 12 * 60, name: 'Pat Sample', service: 'Waves Assessment' };
    for (const holdReason of [...HOLD_REASONS.map(([, phrase]) => phrase), ...HOLD_REASONS_BY_ROUTING.values(), HOLD_REASON_FALLBACK]) {
      const text = bookItAlert({ call: call(), slot, holdReason });
      expect(() => composeAdminAlert({
        area: 'Schedule', action: text.action, why: text.why, severity: 'needs-you', link: text.link,
        subject: { type: 'call', id: 'call-1' }, doneWhen: 'visit_booked', who: 'person',
      })).not.toThrow();
    }
  });
});

describe('audit-caught booking miss clearing and copy', () => {
  const unconfirmedCall = (over = {}) => call({
    id: 'call-audit-1',
    twilio_call_sid: 'CAsynthetic888',
    created_at: '2026-07-29T20:00:00Z',
    v2_extraction_status: 'valid',
    ai_extraction_enriched: {
      caller: { name_full: 'Alex Sample' },
      service_request: { specific_service_name: 'Waves Assessment', primary_service_category: 'termite' },
      scheduling: { status: 'offered', confirmed_start_at: null },
    },
    ...over,
  });

  test('direct call provenance clears under any customer, date, or status (including cancelled)', () => {
    const c = unconfirmedCall();
    expect(auditClearingRow(c, [bookedRow({ customer_id: 'cust-other', status: 'cancelled', sched_date: '2026-07-01', source_call_log_id: 'call-audit-1' })])).toBeDefined();
    expect(auditClearingRow(c, [bookedRow({ customer_id: 'cust-other', status: 'cancelled', notes: 'Call SID: CAsynthetic888' })])).toBeDefined();
    expect(auditClearingRow(c, [bookedRow({ customer_id: 'cust-other', status: 'confirmed', internal_notes: 'Call ID: call-audit-1' })])).toBeDefined();
  });

  test('missing specific_service_name matches every persisted V2 category without cross-service leaks and fails closed on other/missing', () => {
    const after = '2026-07-29T21:00:00Z';
    const byCat = (cat) => unconfirmedCall({
      ai_extraction_enriched: { caller: { name_full: 'Alex Sample' }, service_request: { specific_service_name: null, primary_service_category: cat }, scheduling: { status: 'offered' } },
    });
    const cases = [
      ['pest_general', 'Quarterly Pest Control Service', 'Rodent Pest Control'],
      ['termite', 'Termite Bait Station System', 'WDO Inspection'],
      ['rodent', 'Rodent Control', 'Termite Bait Station System'],
      ['mosquito', 'Mosquito Control', 'Quarterly Pest Control Service'],
      ['stinging_insect', 'Wasp Nest Removal', 'Quarterly Pest Control Service'],
      ['lawn_care', 'Every 6 Weeks Lawn Care Service', 'Termite Inspection'],
      ['palm_injection', 'Palm Injection', 'Every 6 Weeks Lawn Care Service'],
      ['bed_bug', 'Bed Bug Treatment', 'Quarterly Pest Control Service'],
      ['wdo', 'WDO Inspection', 'Termite Bait Station System'],
      ['exclusion', 'Rodent Exclusion', 'Termite Bait Station System'],
      ['inspection_only', 'Waves Assessment', 'Every 6 Weeks Lawn Care Service'],
      ['bundled_waveguard', 'WaveGuard Gold Plan', 'Every 6 Weeks Lawn Care Service'],
    ];
    for (const [cat, matchSvc, otherSvc] of cases) {
      expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: matchSvc, created_at: after, sched_date: '2026-08-02' }), byCat(cat))).toBe(true);
      expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: otherSvc, created_at: after, sched_date: '2026-08-02' }), byCat(cat))).toBe(false);
    }
    for (const c of [byCat('other'), byCat('constructor'), unconfirmedCall({ v2_extraction_status: 'schema_failed' }), unconfirmedCall({ ai_extraction_enriched: { caller: { name_full: 'Alex Sample' }, scheduling: { status: 'offered' } } })]) {
      expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Waves Assessment', created_at: after, sched_date: '2026-08-02' }), c)).toBe(false);
      expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Waves Assessment', created_at: after, sched_date: '2026-08-02', source_call_log_id: 'call-audit-1' }), c)).toBe(true);
    }
  });

  test('live post-call non-extension visit clears; other services, conflicting provenance, far-future rows, recurring siblings, cancelled without provenance, pre-call, and backdated rows do not', () => {
    const c = unconfirmedCall({
      ai_extraction_enriched: {
        caller: { name_full: 'Alex Sample' },
        service_request: { specific_service_name: 'Wasp Nest Removal' },
        scheduling: { status: 'offered', confirmed_start_at: null },
      },
    });
    const after = '2026-07-29T21:00:00Z';
    const before = '2026-07-29T19:00:00Z';
    expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Wasp Nest Removal', created_at: after, sched_date: '2026-08-02', recurring_parent_id: null }), c)).toBe(true);
    // Unrelated service, conflicting call provenance, or booking months later must not clear.
    expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Every 6 Weeks Lawn Care Service', created_at: after, sched_date: '2026-08-02' }), c)).toBe(false);
    expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Wasp Nest Removal', created_at: after, sched_date: '2026-08-02', source_call_log_id: 'call-other' }), c)).toBe(false);
    expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Wasp Nest Removal', created_at: after, sched_date: '2026-08-02', notes: 'Call SID: CAother999' }), c)).toBe(false);
    expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Wasp Nest Removal', created_at: after, sched_date: '2026-10-15' }), c)).toBe(false);
    // Routine auto-seeded recurring sibling must never suppress a missed new booking.
    expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Wasp Nest Removal', created_at: after, sched_date: '2026-08-02', recurring_parent_id: 'parent-visit-1' }), c)).toBe(false);
    // Cancelled / skipped without call provenance does not clear.
    for (const status of ['cancelled', 'rescheduled', 'skipped', 'no_show']) {
      expect(auditRowClearsCall(bookedRow({ status, service_type: 'Wasp Nest Removal', created_at: after, sched_date: '2026-08-02' }), c)).toBe(false);
    }
    // Created before call start or backdated before call ET date does not clear.
    expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Wasp Nest Removal', created_at: before, sched_date: '2026-08-02' }), c)).toBe(false);
    expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Wasp Nest Removal', created_at: after, sched_date: '2026-07-28' }), c)).toBe(false);
  });

  test('a visit booked during a post-call status_callback call clears via callStartedAt', () => {
    // Call ran 15:50-16:00 ET (20:00Z created_at with 600s duration); staff booked at 15:55 ET.
    const c = unconfirmedCall({ created_at: '2026-07-29T20:00:00Z', duration_seconds: 600, metadata: { source: 'status_callback' } });
    expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Waves Assessment', created_at: '2026-07-29T19:55:00Z', sched_date: '2026-08-02' }), c)).toBe(true);
    expect(auditRowClearsCall(bookedRow({ status: 'confirmed', service_type: 'Waves Assessment', created_at: '2026-07-29T19:45:00Z', sched_date: '2026-08-02' }), c)).toBe(false);
  });

  test('auditMissAlert passes composeAdminAlert for both named and unknown callers', () => {
    for (const c of [unconfirmedCall(), unconfirmedCall({ ai_extraction_enriched: { scheduling: { status: 'offered' } } })]) {
      const text = auditMissAlert({ call: c, finding: { id: 'f-1', transcript_excerpt: 'Agent: I will see you Sunday at 10. Caller: That works.' } });
      expect(() => composeAdminAlert({
        area: 'Schedule', action: text.action, why: text.why, severity: 'needs-you', link: text.link,
        subject: { type: 'call', id: c.id }, doneWhen: 'visit_booked', who: 'person',
      })).not.toThrow();
      expect(text.link).toBe(`/admin/communications#tab=calls&call=${c.id}`);
      expect(text.detail).toContain('Auditor noted: "Agent: I will see you Sunday at 10. Caller: That works."');
    }
  });

  test('classifyOpenAuditBookingMiss closes on booking, dismiss, office task, primary bell, or 14-day age', () => {
    const c = unconfirmedCall();
    const open = [{ id: 'a1', created_at: '2026-07-30T08:00:00Z' }];
    const baseOpts = { now: NOW, phoneMatched: new Map() };
    expect(classifyOpenAuditBookingMiss(c, [], open, baseOpts)).toMatchObject({ verdict: 'still_missed', keep: 'a1', closes: [] });
    expect(classifyOpenAuditBookingMiss(c, [bookedRow({ status: 'confirmed', service_type: 'Waves Assessment', created_at: '2026-07-29T21:00:00Z', sched_date: '2026-08-02' })], open, baseOpts))
      .toMatchObject({ verdict: 'booked', closes: [{ ids: ['a1'], resolution: 'Visit booked for Sun Aug 2 at 12:00 PM' }] });
    expect(classifyOpenAuditBookingMiss(unconfirmedCall({ held_visit_dismissed_at: '2026-07-30T10:00:00Z' }), [], open, baseOpts))
      .toMatchObject({ verdict: 'dismissed', closes: [{ ids: ['a1'], resolution: 'Dismissed on Dispatch: not booking' }] });
    expect(classifyOpenAuditBookingMiss(c, [], open, { ...baseOpts, officeTask: true }))
      .toMatchObject({ verdict: 'office_task', closes: [{ ids: ['a1'] }] });
    expect(classifyOpenAuditBookingMiss(c, [], open, { ...baseOpts, hasPrimaryBell: true }))
      .toMatchObject({ verdict: 'replaced', closes: [{ ids: ['a1'] }] });
    const later = new Date('2026-08-13T16:00:00Z');
    expect(classifyOpenAuditBookingMiss(c, [], open, { ...baseOpts, now: later }))
      .toMatchObject({ verdict: 'past', closes: [{ ids: ['a1'], resolution: 'Call aged out with no visit booked' }] });
  });
});
