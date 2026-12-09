'use strict';

const { recurringIntentEvidence } = require('../services/call-cadence-intent');
const { resolveCallAgreedPrice, resolveCommercialRangeHighPrice } = require('../utils/call-agreed-price');
const { commercialDictatedBookingGrounded } = require('../services/call-commercial-dictated-booking');
const { canAutoRoute } = require('../services/call-triage-flags');
const { resolveCallBookingPrice } = require('../services/call-booking-catalog');
const { callBookingPriceNote } = require('../services/wdo-booking-price');
const { _test: { commercialQuoteBookableFor } } = require('../services/call-recording-processor');

const CALL_STARTED_AT = '2026-12-08T16:30:00.000Z'; // Tue Dec 8, 2026 11:30 AM ET
const RANGE_QUOTE = 'I could give you a rough estimate. You are looking at like 180 to 240 for that treatment.';
const SLOT_COMMIT = "We'll punch you in for 4. You get an SMS confirmation, and we'll see you then.";
const SLOT_ACCEPT = "4 o'clock? Yeah, that's perfect. I'll be here all night, so anytime works.";

const BASE_TRANSCRIPT = [
  'Agent: Waves Pest Control, this is Jordan.',
  'Caller: Hi, my name is Morgan Taylor at Harbor Auto Detail at 4100 Bayview Blvd in Bradenton. We have fire ants in the back bay.',
  'Caller: We already have a plan in place to get that concrete crack repaired, so we just need a spot treatment first.',
  `Agent: ${RANGE_QUOTE}`,
  'Caller: Okay. When is the soonest someone can come out?',
  'Agent: We have a tech in Bradenton today, so we could get it done today if you want.',
  'Caller: Oh yeah, that would be perfect. Do you take card payments?',
  'Agent: We do.',
  'Agent: How does 4 o\'clock sound?',
  `Caller: ${SLOT_ACCEPT}`,
  `Agent: ${SLOT_COMMIT}`,
  'Caller: Perfect, thank you.',
].join('\n');

const FIRE_ANT_CATALOG = [
  { id: 'svc-fire-ant', name: 'Fire Ant Treatment Service', service_key: 'fire_ant', billing_type: 'one_time', pricing_type: 'variable', base_price: null, is_active: true },
  { id: 'svc-quarterly', name: 'Quarterly Pest Control Service', service_key: 'pest_general_quarterly', billing_type: 'recurring', pricing_type: 'variable', base_price: null, is_active: true },
  { id: 'svc-assess', name: 'Waves Assessment', service_key: 'lawn_inspection', billing_type: 'one_time', pricing_type: 'variable', base_price: null, is_active: true },
  { id: 'svc-reservice', name: 'Pest Control Re-Service', service_key: 'pest_re_service', billing_type: 'one_time', pricing_type: 'variable', base_price: null, is_active: true },
];

function makeRangeV2(overrides = {}) {
  const base = {
    meta: { schema_version: '1.32.0', call_summary: 'Commercial fire ant spot treatment booked for today at 4 PM.' },
    call_nature: 'new_lead',
    caller: {
      first_name: 'Morgan',
      last_name: 'Taylor',
      organization_name: 'Harbor Auto Detail',
      on_site_authorization: true,
      relationship_to_property: 'employee',
    },
    property: {
      property_type: 'commercial',
      additional_properties: [],
      service_address: {
        street_line_1: '4100 Bayview Blvd',
        city: 'Bradenton',
        state: 'FL',
        postal_code: '34208',
      },
    },
    service_request: {
      primary_service_category: 'pest_general',
      specific_service_name: 'Fire Ant Treatment Service',
      service_intent: 'active_infestation_treatment',
      secondary_categories: [],
      quoted_price_usd: null,
      price_discussed: true,
      price_offered_by_staff: false,
      price_accepted_by_caller: false,
      price_is_final: false,
      quote_requested: true,
      quote_promised: false,
      billing_choice: null,
      waveguard_tier_mentioned: null,
      price: {
        unit: 'one_time',
        accepted: false,
        stated_by: 'agent',
        amount_usd: 180,
        amount_max_usd: 240,
        prepay_term: null,
        tier_mentioned: null,
        caller_response: 'no_response',
        evidence_quote: RANGE_QUOTE,
      },
      prices: [],
    },
    scheduling: {
      status: 'confirmed',
      confirmed_start_at: '2026-12-08T16:00:00-05:00',
      agent_committed_booking: true,
      caller_accepted_slot: true,
      definite_commitment: true,
      relative_date_used: false,
      agreed_slot_words: { day: null, hour: '4', period: null },
      moved_appointment_date: null,
      moved_appointment_words: null,
      moved_appointment_relative_date_used: null,
    },
    confidence: { overall: 0.96 },
    consent: { do_not_contact_request: false, sms_declined: false, sms_consent_given: false },
    triage_flags: ['commercial_requires_quote', 'no_sms_consent_captured'],
    evidence: [
      { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: "How does 4 o'clock sound?" },
      { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: SLOT_ACCEPT },
      { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: SLOT_COMMIT },
    ],
  };
  return {
    ...base,
    ...overrides,
    property: { ...base.property, ...(overrides.property || {}) },
    service_request: {
      ...base.service_request,
      ...(overrides.service_request || {}),
      price: overrides.service_request && 'price' in overrides.service_request
        ? overrides.service_request.price
        : { ...base.service_request.price, ...(overrides.price || {}) },
    },
    scheduling: { ...base.scheduling, ...(overrides.scheduling || {}) },
  };
}

describe('Layer 1: call-cadence-intent "plan in place" non-recurring guard', () => {
  test('does not classify a repair "plan in place" as recurring pest control intent', () => {
    expect(recurringIntentEvidence(BASE_TRANSCRIPT)).toBeNull();
  });

  test('still detects genuine recurring pest plan requests', () => {
    expect(recurringIntentEvidence('Caller: We want to sign up for a quarterly plan.\nAgent: Sure.')).not.toBeNull();
    expect(recurringIntentEvidence('Caller: Do you offer a maintenance plan for pests?\nAgent: Yes.')).not.toBeNull();
  });
});

describe('Layer 2: resolveCommercialRangeHighPrice (higher end of staff-stated one-time range)', () => {
  test('resolves a clean single agent-stated one-time range to the high end while keeping resolveCallAgreedPrice unchanged', () => {
    const v2 = makeRangeV2();
    expect(resolveCallAgreedPrice(v2)).toBeNull();
    expect(resolveCommercialRangeHighPrice(v2)).toMatchObject({
      low: 180,
      high: 240,
      unit: 'one_time',
      evidenceQuote: RANGE_QUOTE,
    });
  });

  test('fails closed on exact quote, declined, non-one-time unit, >2x ratio, multi-term, quote_promised, and caller-stated range', () => {
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ service_request: { quoted_price_usd: 200 } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ price: { caller_response: 'declined' } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ price: { caller_response: 'not_at_issue' } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ price: { stated_by: 'caller' } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ price: { unit: 'per_month' } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ price: { unit: 'unknown' } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ price: { unit: 'per_application' } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ price: { amount_usd: 100, amount_max_usd: 250 } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ price: { amount_usd: 240, amount_max_usd: 180 } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ service_request: { quote_promised: true } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ service_request: { secondary_categories: ['mosquito'] } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({ property: { additional_properties: [{ street_line_1: '2 Main St' }] } }))).toBeNull();
    expect(resolveCommercialRangeHighPrice(makeRangeV2({
      service_request: {
        prices: [
          { unit: 'one_time', accepted: false, stated_by: 'agent', amount_usd: 180, amount_max_usd: 240, caller_response: 'no_response', evidence_quote: RANGE_QUOTE },
          { unit: 'one_time', accepted: false, stated_by: 'agent', amount_usd: 45, amount_max_usd: null, caller_response: 'no_response', evidence_quote: 'Plus a 45 trip fee.' },
        ],
      },
    }))).toBeNull();
  });
});

describe('Layer 3 & 4: commercial range booking grounding, V1-retired catalog check, and price hand-off', () => {
  const quoteBookable = (v2, extractedOverrides = {}, transcript = BASE_TRANSCRIPT) => commercialQuoteBookableFor({
    extracted: {
      is_lead: true,
      specific_service_name: 'Fire Ant Treatment Service',
      matched_service: 'Fire Ant Treatment Service',
      v1_retired: true,
      ...extractedOverrides,
    },
    preAdoptionExtracted: {
      is_lead: true,
      specific_service_name: 'Fire Ant Treatment Service',
      matched_service: 'Fire Ant Treatment Service',
      v1_retired: true,
      ...extractedOverrides,
    },
    transcription: transcript,
    services: FIRE_ANT_CATALOG,
  });

  test('clears commercial_requires_quote at the higher price, preserves advisory book-and-flag, and passes V1-retired catalog check', () => {
    const v2 = makeRangeV2();
    const qb = quoteBookable(v2);
    const grounded = commercialDictatedBookingGrounded({
      v2,
      transcript: BASE_TRANSCRIPT,
      callStartedAt: CALL_STARTED_AT,
      quoteBookable: qb,
      pricedPath: true,
    });
    expect(grounded).toEqual({
      ok: true,
      reason: 'dictated_range_booking_grounded',
      mode: 'accepted_slot',
      bookedPrice: 240,
      priceRange: { low: 180, high: 240, evidenceQuote: RANGE_QUOTE },
    });

    const routing = canAutoRoute(v2, {
      contactPhone: '+19415550199',
      addressValidation: { status: 'validated_accept', granularity: 'PREMISE', inServiceArea: true, hasUnconfirmed: false, missingComponents: [] },
      canonicalRecord: { matched_service: 'Fire Ant Treatment Service', specific_service_name: 'Fire Ant Treatment Service' },
      failOpen: true,
      callerAni: '+19415550199',
      agentCommitFailOpen: true,
      transcript: BASE_TRANSCRIPT,
      transcriptLabelsTrusted: true,
      commercialDictatedBooking: true,
      commercialQuoteBookable: qb,
      callStartedAt: CALL_STARTED_AT,
    });
    expect(routing.allowed).toBe(true);
    expect(routing.failedOpenFlags).toContain('commercial_requires_quote');
    expect(routing.gateDemotedFlags).toContain('commercial_requires_quote');
    expect(routing.commercialRangePrice).toEqual({
      low: 180,
      high: 240,
      amount: 240,
      evidenceQuote: RANGE_QUOTE,
    });

    const priceInfo = resolveCallBookingPrice({
      quotedPrice: null,
      catalogRow: FIRE_ANT_CATALOG[0],
      v2Extraction: v2,
      commercialRangePrice: routing.commercialRangePrice,
    });
    expect(priceInfo).toEqual({ price: 240, source: 'transcript', rangeLow: 180, rangeHigh: 240 });
    expect(callBookingPriceNote(priceInfo)).toBe('Price range quoted on call: $180.00–$240.00 (booked at $240.00).');
  });

  test('fails closed on hostile range price turns (third number, small spoken fee, post-commit price, caller speaker)', () => {
    const v2 = makeRangeV2();
    const qb = quoteBookable(v2);

    const thirdNumTx = BASE_TRANSCRIPT.replace(
      `Agent: ${RANGE_QUOTE}`,
      `Agent: ${RANGE_QUOTE} Plus a $45 trip fee.`,
    );
    expect(commercialDictatedBookingGrounded({ v2, transcript: thirdNumTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);

    const smallFeeTx = BASE_TRANSCRIPT.replace(
      `Agent: ${RANGE_QUOTE}`,
      `Agent: ${RANGE_QUOTE} Plus ten bucks for setup.`,
    );
    expect(commercialDictatedBookingGrounded({ v2, transcript: smallFeeTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);

    const afterCommitTx = [
      ...BASE_TRANSCRIPT.split('\n').filter((l) => !l.includes(RANGE_QUOTE)),
      `Agent: ${RANGE_QUOTE}`,
    ].join('\n');
    expect(commercialDictatedBookingGrounded({ v2, transcript: afterCommitTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);

    const callerSpeakerTx = BASE_TRANSCRIPT.replace(`Agent: ${RANGE_QUOTE}`, `Caller: ${RANGE_QUOTE}`);
    expect(commercialDictatedBookingGrounded({ v2, transcript: callerSpeakerTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);

    // Discount / separate-price phrasing ("Normally $240, but your treatment is $180") is NOT a range
    const discountQuote = 'Normally $240, but your treatment is $180.';
    const discountTx = BASE_TRANSCRIPT.replace(`Agent: ${RANGE_QUOTE}`, `Agent: ${discountQuote}`);
    const discountV2 = makeRangeV2({ price: { evidence_quote: discountQuote } });
    expect(commercialDictatedBookingGrounded({ v2: discountV2, transcript: discountTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);

    // Ambiguous spoken amount ("one fifty for setup" -> NaN from spokenFiguresIn, no disqualifier word) must fail closed
    const ambiguousSpokenTx = BASE_TRANSCRIPT.replace(
      `Agent: ${RANGE_QUOTE}`,
      `Agent: ${RANGE_QUOTE} And one fifty for setup.`,
    );
    expect(commercialDictatedBookingGrounded({ v2, transcript: ambiguousSpokenTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);

    // Separate charges ("The treatment costs 180. Travel to the property costs 240.") must NOT pass as a range
    const sepQuote = 'The treatment costs 180. Travel to the property costs 240.';
    const sepTx = BASE_TRANSCRIPT.replace(`Agent: ${RANGE_QUOTE}`, `Agent: ${sepQuote}`);
    const sepV2 = makeRangeV2({ price: { evidence_quote: sepQuote } });
    expect(commercialDictatedBookingGrounded({ v2: sepV2, transcript: sepTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);

    // Non-monetary, negated, waived, deposit/component, wrong-currency, and recurring-cadence ranges must NOT pass
    for (const badQuote of [
      'There are 180 to 240 square feet to treat.',
      'If you want an estimate, we treated 180 to 240 ants there.',
      'That costs 180 to 240 cents.',
      'We do not charge 180 to 240 dollars for that treatment.',
      'The deposit is 180 to 240 dollars for that treatment.',
      'Rough estimate is $180 to $240 per month.',
      'Rough estimate is $180 to $240 a month.',
      'Rough estimate is $180 to $240 every two months.',
      'You are looking at $180 to $240 monthly.',
    ]) {
      const badTx = BASE_TRANSCRIPT.replace(`Agent: ${RANGE_QUOTE}`, `Agent: ${badQuote}`);
      const badV2 = makeRangeV2({ price: { evidence_quote: badQuote } });
      expect(commercialDictatedBookingGrounded({ v2: badV2, transcript: badTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);
    }

    // Later staff price correction (with or without a new number) or caller counteroffer supersedes the range
    for (const laterLine of [
      'Agent: Actually the final total is 190 dollars.',
      "Agent: Let's make that 190.",
      'Agent: Actually we will charge the low end.',
      'Agent: Actually the treatment is free.',
      "Agent: Actually, we'll waive it and do it for free.",
      'Caller: Could we do it for 190?\nAgent: Sure.',
    ]) {
      const laterPriceTx = `${BASE_TRANSCRIPT}\n${laterLine}`;
      expect(commercialDictatedBookingGrounded({ v2, transcript: laterPriceTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'later_price_change' });
    }

    // Staff availability ("I am free at 4") and invoice/payment logistics are NOT price revisions
    for (const benignAfterPrice of [
      'Agent: I am free at 4, so I will see you then.',
      'Caller: Please email me the invoice.',
      'Agent: You can pay the invoice by card after the treatment.',
    ]) {
      expect(commercialDictatedBookingGrounded({ v2, transcript: `${BASE_TRANSCRIPT}\n${benignAfterPrice}`, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(true);
    }
    expect(commercialDictatedBookingGrounded({ v2, transcript: `${BASE_TRANSCRIPT}\nAgent: We will invoice you 190.`, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'later_price_change' });

    // Spoken range with internal "and" in monetary context still connects cleanly
    const spokenRangeQuote = 'Rough estimate, you are looking at one hundred and eighty to two hundred and forty dollars for that treatment.';
    const spokenRangeTx = BASE_TRANSCRIPT.replace(`Agent: ${RANGE_QUOTE}`, `Agent: ${spokenRangeQuote}`);
    const spokenRangeV2 = makeRangeV2({ price: { evidence_quote: spokenRangeQuote } });
    expect(commercialDictatedBookingGrounded({ v2: spokenRangeV2, transcript: spokenRangeTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(true);
  });

  test('fails closed on hostile slot grounding (ungrounded date, observation-only date, later conflicting date/hour, non-adjacent acceptance, negated day, wrong/off-hour/bound/conflicting-period hour)', () => {
    const v2 = makeRangeV2();
    const qb = quoteBookable(v2);

    // Ungrounded date: "today" removed
    const noDayTx = BASE_TRANSCRIPT.replace('We have a tech in Bradenton today, so we could get it done today if you want.', 'We have a tech in Bradenton, so we can handle it.');
    expect(commercialDictatedBookingGrounded({ v2, transcript: noDayTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'date_ungrounded' });

    // Observation-only date ("I saw the ants today") and unrelated date near acceptance ("We have a staff meeting today") must NOT ground the date
    const obsDayTx = BASE_TRANSCRIPT.replace(
      'Agent: We have a tech in Bradenton today, so we could get it done today if you want.',
      'Caller: I saw the ants today.',
    );
    expect(commercialDictatedBookingGrounded({ v2, transcript: obsDayTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'date_ungrounded' });

    const staffMeetingTx = BASE_TRANSCRIPT
      .replace('We have a tech in Bradenton today, so we could get it done today if you want.', 'We have a tech in Bradenton.')
      .replace("Agent: How does 4 o'clock sound?", "Agent: We have a staff meeting today. How does 4 o'clock sound?");
    expect(commercialDictatedBookingGrounded({ v2, transcript: staffMeetingTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'date_ungrounded' });

    for (const unrelatedDay of ['Our office is open today.', 'Our office closes today at 4 pm.', 'I booked another customer today.']) {
      const unrelatedDayTx = BASE_TRANSCRIPT.replace(
        'We have a tech in Bradenton today, so we could get it done today if you want.',
        unrelatedDay,
      );
      expect(commercialDictatedBookingGrounded({ v2, transcript: unrelatedDayTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'date_ungrounded' });
    }

    // Relative-date booking must STILL fail closed on a later day change
    const relTx = [
      'Agent: Waves Pest Control, this is Jordan.',
      `Agent: ${RANGE_QUOTE}`,
      "Agent: How does two days from now at 4 o'clock sound?",
      "Caller: 4 o'clock works great.",
      `Agent: ${SLOT_COMMIT}`,
      "Caller: Actually, let us move it to Friday at 4 o'clock.",
      'Agent: Sure.',
    ].join('\n');
    const relV2 = makeRangeV2({
      scheduling: {
        confirmed_start_at: '2026-12-10T16:00:00-05:00',
        relative_date_used: true,
        agreed_slot_words: { day: 'two days from now', hour: '4', period: null },
      },
      evidence: [
        { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: "How does two days from now at 4 o'clock sound?" },
        { field_path: '/scheduling/relative_date_used', speaker: 'agent', quote: "How does two days from now at 4 o'clock sound?" },
        { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: "4 o'clock works great." },
        { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: SLOT_COMMIT },
      ],
    });
    expect(commercialDictatedBookingGrounded({ v2: relV2, transcript: relTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'conflicting_later_date' });

    // Even when staff_stated matches an earlier commitment, a later agreed change ("tomorrow at 5") must fail closed
    const anchoredCommit = 'We will see you today at 4 pm.';
    const anchoredThenChangedTx = [
      'Agent: Waves Pest Control, this is Jordan.',
      `Agent: ${RANGE_QUOTE}`,
      `Agent: ${anchoredCommit}`,
      'Caller: Sure, that works.',
      'Caller: Actually, can we make it tomorrow at 5 pm?',
      'Agent: Sure.',
    ].join('\n');
    const anchoredThenChangedV2 = makeRangeV2({
      scheduling: { agreed_slot_words: { day: 'today', hour: '4', period: 'pm' } },
      evidence: [
        { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: anchoredCommit },
        { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: anchoredCommit },
        { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: 'Sure, that works.' },
      ],
    });
    expect(commercialDictatedBookingGrounded({ v2: anchoredThenChangedV2, transcript: anchoredThenChangedTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);

    // Conflicting later date (with or without explicit revision cues)
    for (const laterDayLine of [
      "Caller: Actually let's move it to Thursday.",
      'Caller: Tomorrow at 4 works.',
    ]) {
      expect(commercialDictatedBookingGrounded({ v2, transcript: `${BASE_TRANSCRIPT}\n${laterDayLine}`, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'conflicting_later_date' });
    }

    // Spoken counteroffer or different date in acceptance turn must NOT pass
    for (const counterAccept of ['Four is too early, five works.', 'Five works.', 'Four is too early.', 'Tomorrow at 4 works for us.', 'Thursday at 4 works for us.']) {
      const counterTx = BASE_TRANSCRIPT.replace(SLOT_ACCEPT, counterAccept);
      const counterV2 = makeRangeV2({
        evidence: [
          { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: "How does 4 o'clock sound?" },
          { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: counterAccept },
          { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: SLOT_COMMIT },
        ],
      });
      expect(commercialDictatedBookingGrounded({ v2: counterV2, transcript: counterTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);
    }

    // Ordinary closing remarks (business hours or unrelated personal events) must NOT falsely block a confirmed booking
    for (const benignClosing of [
      'Caller: We close at five.',
      'Caller: I have a meeting tomorrow, but see you at 4 today.',
    ]) {
      const benignTx = `${BASE_TRANSCRIPT}\n${benignClosing}`;
      expect(commercialDictatedBookingGrounded({ v2, transcript: benignTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(true);
    }

    // Business hours followed by a real scheduling change STILL fails closed
    const hoursPlusChangeTx = `${BASE_TRANSCRIPT}\nCaller: We close at 5, so can we make it 3 instead?\nAgent: Sure.`;
    expect(commercialDictatedBookingGrounded({ v2, transcript: hoursPlusChangeTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'conflicting_later_hour' });

    // Conflicting later hour corrections (digit, spoken bare hour, unpinned confirmation, half past / quarter after) and later withdrawal
    for (const laterHourLine of [
      'Caller: Actually can we make it 5 pm instead?\nAgent: Sure.',
      'Caller: Actually make it five instead.\nAgent: Sure.',
      'Caller: Five works.',
      'Caller: Actually, make it half past four.\nAgent: Sure.',
      'Caller: Actually, quarter after 4 works better.\nAgent: Sure.',
    ]) {
      const conflictHourTx = `${BASE_TRANSCRIPT}\n${laterHourLine}`;
      expect(commercialDictatedBookingGrounded({ v2, transcript: conflictHourTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'conflicting_later_hour' });
    }
    for (const withdrawLine of [
      'Caller: Please cancel the appointment.\nAgent: Sure.',
      'Caller: Sorry, I cannot do 4.\nAgent: Okay.',
    ]) {
      const withdrawTx = `${BASE_TRANSCRIPT}\n${withdrawLine}`;
      expect(commercialDictatedBookingGrounded({ v2, transcript: withdrawTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'booking_withdrawn' });
    }

    // Non-adjacent earlier acceptance ("Oh yeah, that would be perfect" pinned from card-payment turn)
    const earlyAcceptV2 = makeRangeV2({
      evidence: [
        { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: "How does 4 o'clock sound?" },
        { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: 'Oh yeah, that would be perfect.' },
        { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: SLOT_COMMIT },
      ],
    });
    expect(commercialDictatedBookingGrounded({ v2: earlyAcceptV2, transcript: BASE_TRANSCRIPT, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'caller_acceptance_not_of_the_slot' });

    // Negated day turn cannot bind date
    const negatedDayTx = BASE_TRANSCRIPT.replace(
      'Agent: We have a tech in Bradenton today, so we could get it done today if you want.',
      'Caller: Today is impossible for us.',
    );
    expect(commercialDictatedBookingGrounded({ v2, transcript: negatedDayTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(false);

    // Wrong hour in confirmed_start_at vs transcript
    const wrongHourV2 = makeRangeV2({ scheduling: { confirmed_start_at: '2026-12-08T10:00:00-05:00' } });
    expect(commercialDictatedBookingGrounded({ v2: wrongHourV2, transcript: BASE_TRANSCRIPT, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'hour_ungrounded' });

    // Off-hour minutes ("four thirty" and "four fifty")
    for (const offHourAccept of ['Yes, at four thirty works for us.', 'Yes, at four fifty works for us.']) {
      const offHourTx = BASE_TRANSCRIPT.replace(SLOT_ACCEPT, offHourAccept);
      const offHourV2 = makeRangeV2({
        evidence: [
          { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: "How does 4 o'clock sound?" },
          { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: offHourAccept },
          { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: SLOT_COMMIT },
        ],
      });
      expect(commercialDictatedBookingGrounded({ v2: offHourV2, transcript: offHourTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'hour_ungrounded' });
    }

    // Bound preposition ("by 4")
    const boundAccept = 'Yes, by 4 works for us.';
    const boundTx = BASE_TRANSCRIPT.replace(SLOT_ACCEPT, boundAccept);
    const boundV2 = makeRangeV2({
      evidence: [
        { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: "How does 4 o'clock sound?" },
        { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: boundAccept },
        { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: SLOT_COMMIT },
      ],
    });
    expect(commercialDictatedBookingGrounded({ v2: boundV2, transcript: boundTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'hour_ungrounded' });

    // Conflicting part of day ("4 in the morning" vs 4 PM)
    const amAccept = 'Yes, 4 in the morning works for us.';
    const amTx = BASE_TRANSCRIPT.replace(SLOT_ACCEPT, amAccept);
    const amV2 = makeRangeV2({
      evidence: [
        { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: "How does 4 o'clock sound?" },
        { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: amAccept },
        { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: SLOT_COMMIT },
      ],
    });
    expect(commercialDictatedBookingGrounded({ v2: amV2, transcript: amTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'hour_ungrounded' });
  });

  test('does not alter residential booking pricing and refuses non-one-time or invalid commercial ranges in resolveCallBookingPrice', () => {
    const v2 = makeRangeV2({ property: { property_type: 'single_family' }, triage_flags: [] });
    // Without explicit commercialRangePrice hand-off, range stays unpriced on variable one-time row
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: FIRE_ANT_CATALOG[0], v2Extraction: v2 })).toEqual({ price: null, source: null });
    // Recurring, assessment, and re-service catalog rows reject commercialRangePrice
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: FIRE_ANT_CATALOG[1], v2Extraction: v2, commercialRangePrice: { low: 180, high: 240 } })).toEqual({ price: null, source: null });
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: FIRE_ANT_CATALOG[2], v2Extraction: v2, commercialRangePrice: { low: 180, high: 240 } })).toEqual({ price: null, source: null });
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: FIRE_ANT_CATALOG[3], v2Extraction: v2, commercialRangePrice: { low: 180, high: 240 } })).toEqual({ price: null, source: null });
    // >2x ratio rejected in resolveCallBookingPrice too
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: FIRE_ANT_CATALOG[0], v2Extraction: v2, commercialRangePrice: { low: 100, high: 250 } })).toEqual({ price: null, source: null });
  });
});
