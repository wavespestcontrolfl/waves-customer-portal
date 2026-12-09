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

    // Spoken range with internal "and" in monetary context still connects cleanly
    const spokenRangeQuote = 'Rough estimate, you are looking at one hundred and eighty to two hundred and forty dollars for that treatment.';
    const spokenRangeTx = BASE_TRANSCRIPT.replace(`Agent: ${RANGE_QUOTE}`, `Agent: ${spokenRangeQuote}`);
    const spokenRangeV2 = makeRangeV2({ price: { evidence_quote: spokenRangeQuote } });
    expect(commercialDictatedBookingGrounded({ v2: spokenRangeV2, transcript: spokenRangeTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(true);

    // Ordinary closing logistics (invoice, callback timing, operating hours) never invalidate a grounded range
    for (const closingLine of [
      'Caller: Please email me the invoice.',
      'Agent: You can pay the invoice by card after the treatment.',
      'Caller: Please call thirty minutes before arrival.',
      'Agent: If you need to cancel, just call us back.',
      'Caller: We close at five.',
    ]) {
      expect(commercialDictatedBookingGrounded({ v2, transcript: `${BASE_TRANSCRIPT}\n${closingLine}`, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true }).ok).toBe(true);
    }
  });

  test('fails closed on ungrounded/hedged/negated/off-hour/relative-mismatch slot and V2-judged revisions (acceptedSlot contract)', () => {
    const v2 = makeRangeV2();
    const qb = quoteBookable(v2);

    // Off-hour confirmed_start_at rejected
    const offHourV2 = makeRangeV2({ scheduling: { confirmed_start_at: '2026-12-08T16:30:00-05:00' } });
    expect(commercialDictatedBookingGrounded({ v2: offHourV2, transcript: BASE_TRANSCRIPT, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'off_hour_slot' });

    // Missing definite_commitment or caller_accepted_slot (e.g. caller withdrew/changed slot in V2 judgement) rejected
    const withdrawnV2 = makeRangeV2({ scheduling: { caller_accepted_slot: false } });
    expect(commercialDictatedBookingGrounded({ v2: withdrawnV2, transcript: BASE_TRANSCRIPT, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'caller_did_not_accept' });
    const tentativeV2 = makeRangeV2({ scheduling: { definite_commitment: false } });
    expect(commercialDictatedBookingGrounded({ v2: tentativeV2, transcript: BASE_TRANSCRIPT, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'agent_commitment_not_definite' });

    // Negated or question agent commitment rejected by isPlain
    const negatedCommitTx = BASE_TRANSCRIPT.replace(SLOT_COMMIT, 'We cannot punch you in for 4 today.');
    const negatedCommitV2 = makeRangeV2({
      evidence: [
        { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: "How does 4 o'clock sound?" },
        { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: SLOT_ACCEPT },
        { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: 'We cannot punch you in for 4 today.' },
      ],
    });
    expect(commercialDictatedBookingGrounded({ v2: negatedCommitV2, transcript: negatedCommitTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'agent_commitment_ungrounded' });

    // Negated or hedged caller acceptance rejected by isPlain
    const hedgedAcceptTx = BASE_TRANSCRIPT.replace(SLOT_ACCEPT, 'Maybe 4 o\'clock, I have to check with my boss.');
    const hedgedAcceptV2 = makeRangeV2({
      evidence: [
        { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: "How does 4 o'clock sound?" },
        { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: 'Maybe 4 o\'clock, I have to check with my boss.' },
        { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: SLOT_COMMIT },
      ],
    });
    expect(commercialDictatedBookingGrounded({ v2: hedgedAcceptV2, transcript: hedgedAcceptTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'caller_acceptance_ungrounded' });

    // Swapped speaker on pinned acceptance rejected
    const swappedAcceptTx = BASE_TRANSCRIPT.replace(`Caller: ${SLOT_ACCEPT}`, `Agent: ${SLOT_ACCEPT}`);
    expect(commercialDictatedBookingGrounded({ v2, transcript: swappedAcceptTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'caller_acceptance_ungrounded' });

    // Relative-date booking still verifies resolved calendar day against pinned relative words
    const badRelTx = BASE_TRANSCRIPT.replace("How does 4 o'clock sound?", "How does two days from now at 4 o'clock sound?");
    const badRelV2 = makeRangeV2({
      scheduling: {
        confirmed_start_at: '2026-12-12T16:00:00-05:00', // wrong date (4 days out, not 2)
        relative_date_used: true,
        agreed_slot_words: { day: 'two days from now', hour: '4', period: null },
      },
      evidence: [
        { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: "How does two days from now at 4 o'clock sound?" },
        { field_path: '/scheduling/relative_date_used', speaker: 'agent', quote: "How does two days from now at 4 o'clock sound?" },
        { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: SLOT_ACCEPT },
        { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: SLOT_COMMIT },
      ],
    });
    expect(commercialDictatedBookingGrounded({ v2: badRelV2, transcript: badRelTx, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'agreed_slot_words_mismatch' });

    // Moves existing visit fails closed (reschedule, never commercial range new booking)
    const rescheduleV2 = makeRangeV2({ scheduling: { moved_appointment_date: '2026-12-09' } });
    expect(commercialDictatedBookingGrounded({ v2: rescheduleV2, transcript: BASE_TRANSCRIPT, callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'moves_existing_visit' });

    // Unlabeled transcript fails closed
    expect(commercialDictatedBookingGrounded({ v2, transcript: BASE_TRANSCRIPT.replace(/Agent:|Caller:/g, ''), callStartedAt: CALL_STARTED_AT, quoteBookable: qb, pricedPath: true })).toEqual({ ok: false, reason: 'unparseable_transcript' });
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
