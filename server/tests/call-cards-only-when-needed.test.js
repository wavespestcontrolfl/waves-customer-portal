// Cards nobody needs (2026-10-05 call-agent audit) and spelled-email trust
// (owner ruling 2026-10-05). Pure helpers in call-triage-flags.js; the call
// processor trims only the Needs Review cards with them — the routing
// verdict keeps every flag.
const {
  dropUnneededCallCards,
  callMakesNoServiceAsk,
  callEndedWithNothingToDo,
  noActionCallCards,
  redundantNotConfirmedCards,
  spelledEmailSettled,
} = require('../services/call-triage-flags');

function ext({ status = 'none', intent = null, quoteRequested = false, quotePromised = false, relationship = 'owner', service = {} } = {}) {
  return {
    scheduling: { status },
    caller: { relationship_to_property: relationship },
    service_request: { service_intent: intent, quote_requested: quoteRequested, quote_promised: quotePromised, ...service },
  };
}

describe('dropUnneededCallCards', () => {
  test('a cancellation files one card, not three', () => {
    const r = dropUnneededCallCards(
      ['cancellation_request', 'reschedule_or_cancel', 'existing_appointment_coordination'],
      ext({ status: 'canceled', intent: 'cancellation_request' }),
    );
    expect(r.flags).toEqual(['cancellation_request']);
    expect(r.dropped.sort()).toEqual(['existing_appointment_coordination', 'reschedule_or_cancel']);
  });

  test('a reschedule keeps reschedule_or_cancel and drops the coordination duplicate', () => {
    const r = dropUnneededCallCards(['reschedule_or_cancel', 'existing_appointment_coordination'], ext({ status: 'reschedule_requested' }));
    expect(r.flags).toEqual(['reschedule_or_cancel']);
  });

  test('no address given: one address card, not missing_service_address plus address_unverifiable', () => {
    // A quote request with a street named elsewhere would keep both, but here
    // the call stated no address at all, so the model's flag repeats the
    // deterministic one.
    const r = dropUnneededCallCards(['address_unverifiable', 'missing_service_address', 'low_confidence_address'], ext({ status: 'requested', intent: 'new_service', quoteRequested: true }));
    expect(r.flags).toEqual(['missing_service_address', 'low_confidence_address']);
    expect(r.dropped).toEqual(['address_unverifiable']);
  });

  test('address_unverifiable alone (a street was named but could not be verified) keeps its card', () => {
    const r = dropUnneededCallCards(['address_unverifiable'], ext({ status: 'requested', intent: 'new_service' }));
    expect(r.flags).toEqual(['address_unverifiable']);
  });

  test('coordination with no change asked files no card', () => {
    const r = dropUnneededCallCards(['existing_appointment_coordination'], ext({ status: 'none', intent: 'follow_up_existing_service' }));
    expect(r.flags).toEqual([]);
  });

  test('coordination with a time still asked keeps its card', () => {
    const r = dropUnneededCallCards(['existing_appointment_coordination'], ext({ status: 'requested' }));
    expect(r.flags).toEqual(['existing_appointment_coordination']);
  });

  test('no-street address cards drop on a status call that asks for no visit or quote', () => {
    const r = dropUnneededCallCards(
      ['address_unverifiable', 'missing_service_address', 'address_unverified', 'low_confidence_address'],
      ext({ status: 'none', intent: 'follow_up_existing_service' }),
    );
    // address_unverified / low_confidence_address judge a STATED address the
    // record backfill could copy; they always keep their card.
    expect(r.flags).toEqual(['address_unverified', 'low_confidence_address']);
  });

  test('a V1-only street on the merged record keeps the address cards', () => {
    const flags = ['address_unverifiable', 'missing_service_address'];
    const e = ext({ status: 'none', intent: 'follow_up_existing_service' });
    expect(dropUnneededCallCards(flags, e, { canonicalStreet: '100 Sample Palm Dr' }).flags).toEqual(flags);
  });

  test('a stated street keeps every address card even on a status call', () => {
    const e = ext({ status: 'none', intent: 'follow_up_existing_service' });
    e.property = { service_address: { street_line_1: '100 Sample Palm Dr' } };
    const flags = ['address_unverifiable', 'missing_service_address'];
    expect(dropUnneededCallCards(flags, e).flags).toEqual(flags);
  });

  test('address cards stay on a new-service ask, a quote, or any time asked (one card when no street was stated)', () => {
    const flags = ['address_unverifiable', 'missing_service_address'];
    expect(dropUnneededCallCards(flags, ext({ status: 'none', intent: 'active_infestation_treatment' })).flags).toEqual(['missing_service_address']);
    expect(dropUnneededCallCards(flags, ext({ status: 'none', intent: 'follow_up_existing_service', quoteRequested: true })).flags).toEqual(['missing_service_address']);
    expect(dropUnneededCallCards(flags, ext({ status: 'none', intent: null, quotePromised: true })).flags).toEqual(['missing_service_address']);
    expect(dropUnneededCallCards(flags, ext({ status: 'requested', intent: 'follow_up_existing_service' })).flags).toEqual(['missing_service_address']);
    expect(dropUnneededCallCards(flags, ext({ status: 'offered', intent: null })).flags).toEqual(['missing_service_address']);
  });

  test('out_of_service_area is never dropped', () => {
    const r = dropUnneededCallCards(['out_of_service_area', 'missing_service_address'], ext({ status: 'none', intent: null }));
    expect(r.flags).toEqual(['out_of_service_area']);
  });

  test('family members and client employees need no authorization card when no time was asked', () => {
    expect(dropUnneededCallCards(['caller_not_authorized'], ext({ relationship: 'family_member', status: 'none' })).flags).toEqual([]);
    expect(dropUnneededCallCards(['caller_not_authorized'], ext({ relationship: 'employee', status: 'canceled' })).flags).toEqual([]);
  });

  test('an authorization card stays whenever a time was asked, offered or confirmed', () => {
    for (const status of ['requested', 'offered', 'confirmed', 'ambiguous']) {
      expect(dropUnneededCallCards(['caller_not_authorized'], ext({ relationship: 'family_member', status })).flags).toEqual(['caller_not_authorized']);
    }
  });

  test('a realtor arranging a WDO inspection with no time asked needs no card; a realtor asking for treatment keeps it', () => {
    const wdo = ext({ relationship: 'real_estate_agent', status: 'none', intent: 'inspection_only', service: { primary_service_category: 'wdo', specific_service_name: 'WDO Inspection' } });
    expect(dropUnneededCallCards(['caller_not_authorized'], wdo).flags).toEqual([]);
    const treat = ext({ relationship: 'real_estate_agent', status: 'none', service: { primary_service_category: 'pest_general', specific_service_name: 'General Pest Control' } });
    expect(dropUnneededCallCards(['caller_not_authorized'], treat).flags).toEqual(['caller_not_authorized']);
  });

  test('tenants and property managers keep the authorization card', () => {
    expect(dropUnneededCallCards(['caller_not_authorized'], ext({ relationship: 'tenant' })).flags).toEqual(['caller_not_authorized']);
    expect(dropUnneededCallCards(['caller_not_authorized'], ext({ relationship: 'property_manager' })).flags).toEqual(['caller_not_authorized']);
  });

  test('non-booking third-party calls drop caller_not_authorized only when another surviving staff-visible card remains (never tenants, never reschedules/cancels/confirmed)', () => {
    // Non-booking status='none' with another surviving card (e.g. quote_promised / secondary_contact_captured / do_not_contact_requested)
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], ext({ relationship: 'home_buyer', status: 'none' })).flags).toEqual(['quote_promised']);
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], ext({ relationship: 'other', status: 'none' })).flags).toEqual(['quote_promised']);
    expect(dropUnneededCallCards(['caller_not_authorized', 'do_not_contact_requested'], ext({ relationship: 'property_manager', status: 'none' })).flags).toEqual(['do_not_contact_requested']);
    // If the only sibling card was itself dropped (e.g. missing_last_name on file, noActionCallCards) or is SMS-only (e.g. no_sms_consent_captured), caller_not_authorized stays so the call is never silently lost
    expect(dropUnneededCallCards(['caller_not_authorized', 'missing_last_name'], ext({ relationship: 'property_manager', status: 'none' }), { lastNameOnFile: true }).flags).toEqual(['caller_not_authorized']);
    expect(dropUnneededCallCards(['caller_not_authorized', 'no_sms_consent_captured'], ext({ relationship: 'home_buyer', status: 'none' })).flags).toEqual(['caller_not_authorized', 'no_sms_consent_captured']);
    expect(dropUnneededCallCards(['caller_not_authorized', 'missing_service_address'], { ...ext({ relationship: 'home_buyer', status: 'none', intent: 'new_service' }), recommended_disposition: 'no_action_needed', meta: { is_voicemail: false } }).flags).toEqual(['caller_not_authorized', 'missing_service_address']);
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], ext({ relationship: 'home_buyer', status: 'none' }), { callbackSpam: true }).flags).toEqual(['caller_not_authorized', 'quote_promised']);
    // Schema's default 'unspecified' preferred_time_of_day still drops duplicate auth card
    const reqUnspecified = { ...ext({ relationship: 'home_buyer', status: 'requested' }), scheduling: { status: 'requested', preferred_time_of_day: 'unspecified' } };
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], reqUnspecified).flags).toEqual(['quote_promised']);
    // Quote-promised requested call WITH an explicit scheduling preference/date keeps caller_not_authorized
    const reqWithDate = { ...ext({ relationship: 'property_manager', status: 'requested' }), scheduling: { status: 'requested', requested_date_range_start: '2026-12-20' } };
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], reqWithDate).flags).toEqual(['caller_not_authorized', 'quote_promised']);
    // Quote-promised requested calls drop caller_not_authorized for non-tenants while keeping quote_promised; offered stays protected
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], ext({ relationship: 'family_member', status: 'offered' })).flags).toEqual(['caller_not_authorized', 'quote_promised']);
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], ext({ relationship: 'home_buyer', status: 'requested' })).flags).toEqual(['quote_promised']);
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], { ...ext({ relationship: 'home_buyer', status: 'requested' }), service_request: { estimate_response: 'accepted_with_condition' } }).flags).toEqual(['caller_not_authorized', 'quote_promised']);
    // Tenants ALWAYS keep caller_not_authorized even with quote_promised
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], ext({ relationship: 'tenant', status: 'none' })).flags).toEqual(['caller_not_authorized', 'quote_promised']);
    // Confirmed, reschedule_requested, ambiguous, and canceled keep caller_not_authorized for property_manager / home_buyer / other
    for (const status of ['confirmed', 'reschedule_requested', 'ambiguous', 'canceled']) {
      expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], ext({ relationship: 'property_manager', status })).flags).toEqual(['caller_not_authorized', 'quote_promised']);
    }
    // Agent-committed or caller-accepted slot keeps caller_not_authorized
    const committed = { ...ext({ relationship: 'family_member', status: 'offered' }), scheduling: { status: 'offered', agent_committed_booking: true } };
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], committed).flags).toEqual(['caller_not_authorized', 'quote_promised']);
  });

  test('missing_last_name is never dropped here (the resolver closes it on the resolved customer)', () => {
    expect(dropUnneededCallCards(['missing_last_name'], ext()).flags).toEqual(['missing_last_name']);
  });

  test('blocking flags it does not know about pass through', () => {
    const r = dropUnneededCallCards(['commercial_requires_quote', 'do_not_contact_requested', 'spam_or_wrong_number'], ext({ status: 'none' }));
    expect(r.flags).toEqual(['commercial_requires_quote', 'do_not_contact_requested', 'spam_or_wrong_number']);
  });

  test('tolerates a missing extraction', () => {
    expect(dropUnneededCallCards(['missing_service_address'], null).flags).toEqual([]);
    expect(dropUnneededCallCards(null, null)).toEqual({ flags: [], dropped: [] });
  });
});

// 2026-10-10 call audit: a caller who heard the fee and said no, and a caller
// outside the service area, each left blocking cards with nothing to do.
describe('noActionCallCards: a call that ended with nothing to do', () => {
  const done = (over = {}) => ({
    recommended_disposition: 'no_action_needed',
    meta: { is_voicemail: false },
    scheduling: { status: 'none' },
    service_request: { quote_requested: true, quote_promised: false },
    property: { service_address: { city: 'Sampleton' } },
    ...over,
  });

  test('no time agreed and no street stated: no booking-hold card and no address card', () => {
    expect(noActionCallCards(done()).sort()).toEqual([
      'address_unverifiable', 'address_unverified', 'ambiguous_scheduling', 'low_confidence_address', 'missing_service_address', 'not_confirmed',
    ]);
  });

  test('a caller who asked for a visit and then dropped it (declined the price, or no appointment needed) files no not_confirmed card', () => {
    const declined = { quote_promised: false, price: { amount_usd: 75, caller_response: 'declined', accepted: false } };
    expect(noActionCallCards(done({ scheduling: { status: 'requested' }, service_request: declined }))).toContain('not_confirmed');
    expect(noActionCallCards(done({ scheduling: { status: 'requested' }, service_request: { urgency: 'no_appointment_needed' } }))).toContain('not_confirmed');
  });

  // Codex r1: 'requested' says the caller wanted a visit, not that the caller dropped it.
  test('a requested visit with no evidence that it ended keeps every card', () => {
    const stillOpen = [
      {},
      { urgency: 'within_48_hours' },
      { price: { amount_usd: 75, caller_response: 'no_response' } },
      { price: { amount_usd: 75, caller_response: 'not_at_issue' } },
      { price: { amount_usd: 75, caller_response: 'accepted', accepted: true } },
      { price: { amount_usd: 250, caller_response: 'declined' }, prices: [{ amount_usd: 250, caller_response: 'declined' }, { amount_usd: 200, caller_response: 'accepted' }] },
    ];
    for (const sr of stillOpen) {
      expect(noActionCallCards(done({ scheduling: { status: 'requested' }, service_request: sr }))).toEqual([]);
    }
  });

  test('a stated street keeps every address card (from the extraction or the merged record)', () => {
    const heard = done({ property: { service_address: { street_line_1: '1234 Sample Palm Dr' } } });
    expect(noActionCallCards(heard)).toEqual(['not_confirmed', 'ambiguous_scheduling']);
    expect(noActionCallCards(done(), { canonicalStreet: '1234 Sample Palm Dr' })).toEqual(['not_confirmed', 'ambiguous_scheduling']);
  });

  test('any other verdict keeps every card', () => {
    for (const rec of ['callback_task_created', 'lead_response_flow_triggered', 'estimate_send', 'existing_customer_routed', 'booked', undefined, null]) {
      expect(noActionCallCards(done({ recommended_disposition: rec }))).toEqual([]);
    }
    expect(noActionCallCards(null)).toEqual([]);
  });

  test('an open thread keeps every card: a time confirmed, offered, accepted or still unclear, a promised callback, follow-up or quote, a voicemail', () => {
    const open = [
      { scheduling: { status: 'confirmed' } },
      { scheduling: { status: 'offered' } },
      { scheduling: { status: 'ambiguous' } },
      { scheduling: { status: 'reschedule_requested' } },
      { scheduling: { status: 'canceled' } },
      { scheduling: { status: 'none', confirmed_start_at: '2026-10-12T11:00:00-04:00' } },
      { scheduling: { status: 'requested', agent_committed_booking: true } },
      { scheduling: { status: 'requested', caller_accepted_slot: true } },
      { scheduling: { status: 'none', follow_up_mentioned: true } },
      { scheduling: { status: 'none', callback_window_start: '2026-10-09T15:23' } },
      { scheduling: { status: 'none', callback_window_end: '2026-10-09T16:23' } },
      { service_request: { quote_promised: true } },
      { meta: { is_voicemail: true } },
    ];
    for (const over of open) {
      expect(callEndedWithNothingToDo(done(over))).toBe(false);
      expect(noActionCallCards(done(over))).toEqual([]);
    }
  });

  test('a missing scheduling block reads as no time asked', () => {
    expect(callEndedWithNothingToDo({ recommended_disposition: 'no_action_needed' })).toBe(true);
  });
});

describe('redundantNotConfirmedCards: zero silently lost calls (owner 2026-12-18)', () => {
  test('drops duplicate not_confirmed card only on estimate_send/complaint_escalated requested calls with matching sibling card and no separate scheduling window', () => {
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', preferred_time_of_day: 'unspecified' } }, ['quote_promised'])).toEqual(['not_confirmed']);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested' } }, ['quote_promised'])).toEqual(['not_confirmed']);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'complaint_escalated', scheduling: { status: 'requested' } }, ['prior_complaint_unresolved'])).toEqual(['not_confirmed']);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested' } }, [])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'lead_response_flow_triggered', scheduling: { status: 'requested' } }, ['quote_promised'])).toEqual([]);
  });

  test('keeps not_confirmed on offered, confirmed, ambiguous, reschedule, canceled, or when a separate date/callback window or slot commitment exists', () => {
    for (const status of ['offered', 'confirmed', 'ambiguous', 'reschedule_requested', 'canceled']) {
      expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status } }, ['quote_promised'])).toEqual([]);
    }
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', requested_date_range_start: '2026-12-20' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', preferred_time_of_day: 'morning' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', scheduling_notes_raw: 'first slot of the day' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', follow_up_start_at: '2026-12-20T14:00:00Z' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', confirmed_start_at: '2026-12-20T14:00:00Z' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', proposed_start_at: '2026-12-20T14:00:00Z' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', follow_up_mentioned: true } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested' }, service_request: { urgency: 'within_48_hours' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested' }, service_request: { urgency: 'scheduling_flexible' } }, ['quote_promised'])).toEqual(['not_confirmed']);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested' }, service_request: { price_accepted_by_caller: true } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested' }, service_request: { service_intent: 'active_infestation_treatment' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested' }, service_request: { service_intent: 'inspection_only' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested' }, service_request: { estimate_response: 'accepted_with_condition' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'complaint_escalated', scheduling: { status: 'requested' }, service_request: { service_intent: 'follow_up_existing_service' } }, ['prior_complaint_unresolved'])).toEqual([]);
    expect(dropUnneededCallCards(['caller_not_authorized', 'quote_promised'], { ...ext({ relationship: 'home_buyer', status: 'requested' }), service_request: { service_intent: 'active_infestation_treatment', price_accepted_by_caller: true } }).flags).toEqual(['caller_not_authorized', 'quote_promised']);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', blackout_dates: ['2026-12-21'] } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', callback_window_start: '2026-12-20T10:00' } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'estimate_send', scheduling: { status: 'requested', agent_committed_booking: true } }, ['quote_promised'])).toEqual([]);
    expect(redundantNotConfirmedCards({ recommended_disposition: 'complaint_escalated', scheduling: { status: 'requested', caller_accepted_slot: true } }, ['prior_complaint_unresolved'])).toEqual([]);
  });
});

describe('callMakesNoServiceAsk', () => {
  test('canceled and none with an existing-service intent make no ask', () => {
    expect(callMakesNoServiceAsk(ext({ status: 'canceled', intent: 'cancellation_request' }))).toBe(true);
    expect(callMakesNoServiceAsk(ext({ status: 'none', intent: 'complaint_or_callback' }))).toBe(true);
  });
  test('ambiguous scheduling is an ask', () => {
    expect(callMakesNoServiceAsk(ext({ status: 'ambiguous', intent: null }))).toBe(false);
  });
});

describe('spelledEmailSettled', () => {
  const one = (value, extra = {}) => ({ email_candidates: [{ value, confidence: 0.8 }], ...extra });

  test('one spelling heard that matches the saved email settles it', () => {
    expect(spelledEmailSettled(one('quentrell.w@example.com'), 'Quentrell.W@example.com')).toBe(true);
  });

  test('a decisive adopt with one spelling settles it; adopt_with_confirmation keeps the card', () => {
    expect(spelledEmailSettled(one('q@example.com', { arbiter: { verdict: 'adopt' } }), 'q@example.com')).toBe(true);
    expect(spelledEmailSettled(one('q@example.com', { arbiter: { verdict: 'adopt_with_confirmation' } }), 'q@example.com')).toBe(false);
  });

  test('two spellings, a disagreement, or a review/reject verdict keep the card', () => {
    expect(spelledEmailSettled({ email_candidates: [{ value: 'a@example.com' }, { value: 'aa@example.com' }] }, 'a@example.com')).toBe(false);
    expect(spelledEmailSettled(one('a@example.com', { email_disagreement: true }), 'a@example.com')).toBe(false);
    expect(spelledEmailSettled(one('a@example.com', { arbiter: { verdict: 'review' } }), 'a@example.com')).toBe(false);
    expect(spelledEmailSettled(one('a@example.com', { arbiter: { verdict: 'reject' } }), 'a@example.com')).toBe(false);
  });

  test('a spelling that differs from the saved email keeps the card', () => {
    expect(spelledEmailSettled(one('a@example.com'), 'b@example.com')).toBe(false);
  });

  test('a domain correction that changes the value keeps the card', () => {
    expect(spelledEmailSettled(one('a@example.com'), 'a@example.com', 'a@example.org')).toBe(false);
    expect(spelledEmailSettled(one('a@example.com'), 'a@example.com', 'a@example.com')).toBe(true);
  });

  test('no decoder payload, no saved email, or a malformed value keeps the card', () => {
    expect(spelledEmailSettled(null, 'a@example.com')).toBe(false);
    expect(spelledEmailSettled(one('a@example.com'), '')).toBe(false);
    expect(spelledEmailSettled(one('not-an-email'), 'not-an-email')).toBe(false);
  });
});

// 2026-10-19 call audit: address_unverified filed beside the other address cards.
describe('dropUnneededCallCards: one address card per call', () => {
  const stated = ext({ status: 'requested', intent: 'new_service' });
  stated.property = { service_address: { street_line_1: '1234 Sample Palm Dr' } };

  test('address_unverified is the survivor: its peers drop (it alone carries the recovery candidates, Codex #6347 r1)', () => {
    let r = dropUnneededCallCards(['address_unverified', 'address_unverifiable'], stated);
    expect(r.flags).toEqual(['address_unverified']);
    expect(r.dropped).toEqual(['address_unverifiable']);
    r = dropUnneededCallCards(['address_unverified', 'missing_service_address'], ext({ status: 'requested', intent: 'new_service' }));
    expect(r.flags).toEqual(['address_unverified']);
    r = dropUnneededCallCards(['address_unverified', 'address_unverifiable', 'missing_service_address'], stated);
    expect(r.flags).toEqual(['address_unverified']);
  });

  test('without address_unverified the peers keep their cards', () => {
    expect(dropUnneededCallCards(['address_unverifiable'], stated).flags).toEqual(['address_unverifiable']);
  });

  test('address_unverified stays when it is the only address card', () => {
    expect(dropUnneededCallCards(['address_unverified'], stated).flags).toEqual(['address_unverified']);
    expect(dropUnneededCallCards(['address_unverified', 'out_of_service_area', 'low_confidence_address'], stated).flags)
      .toEqual(['address_unverified', 'out_of_service_area', 'low_confidence_address']);
  });

  test('with no ask and no street, the no-ask rule still leaves address_unverified as the one card', () => {
    // No ask and no street: both peers drop under the no-ask rule; address_unverified is then the call's one card.
    const noAsk = ext({ status: 'none', intent: null });
    const r = dropUnneededCallCards(['address_unverified', 'address_unverifiable', 'missing_service_address'], noAsk);
    expect(r.flags).toEqual(['address_unverified']);
    expect(r.dropped.sort()).toEqual(['address_unverifiable', 'missing_service_address']);
  });

  test('only the card goes: the routing flags the caller passed in are not mutated', () => {
    const flags = ['address_unverified', 'address_unverifiable'];
    dropUnneededCallCards(flags, stated);
    expect(flags).toEqual(['address_unverified', 'address_unverifiable']);
  });
});
