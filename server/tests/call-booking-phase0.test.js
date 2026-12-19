'use strict';

jest.mock('../services/appointment-reminders', () => ({ handleReschedule: jest.fn().mockResolvedValue({}) }));
jest.mock('../services/dispatch-assignment', () => ({ emitDispatchJobUpdate: jest.fn().mockResolvedValue({}) }));

const prevTrustedLabelsGate = process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS;
process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS = 'true';
afterAll(() => {
  if (prevTrustedLabelsGate === undefined) delete process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS;
  else process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS = prevTrustedLabelsGate;
});

const { canAutoRoute, statesNewAddress } = require('../services/call-triage-flags');
const { resolveAddressViaCountyGis, _private: resolverPrivate } = require('../services/address-validation/shared-resolver');
const { recoverStreetAddress } = require('../services/address-validation/recovery');
const {
  trustValidatedNewLeadAddress,
  applyOnFileAddressVerdict,
  isOpenProspectForOnFileAddressTrust,
  buildFailOpenRoutingContext,
  knownCallerAuditFields,
} = require('../services/call-recording-processor')._test;
const { planRescheduleFromCall, applyCallReschedule } = require('../services/call-reschedule-apply');
const { classifyTriageItem, requestedAddressIsOnFile, bookingCoversRequest, computeContestedNotConfirmedIds } = require('../services/triage-auto-resolve');

const AV_MISSING = { status: 'missing_component', inServiceArea: true, county: 'Manatee County' };
const AV_CLEAN = { status: 'validated_accept', inServiceArea: true, county: 'Manatee County' };
const ANI = '+19415550199';

function makeConfirmedExtraction(overrides = {}) {
  return {
    meta: { is_voicemail: false },
    caller: { relationship_to_property: 'owner' },
    confidence: { overall: 0.92 },
    triage_flags: ['address_unverifiable'],
    scheduling: {
      status: 'confirmed',
      confirmed_start_at: '2026-12-20T17:00:00-05:00',
      agent_committed_booking: true,
      caller_accepted_slot: true,
    },
    property: {
      property_type: 'single_family',
      service_address: {
        street_line_1: null,
        street_line_2: null,
        city: 'Bradenton',
        state: 'FL',
        postal_code: '34210',
        raw_text: '34210, right next to like the sample golf course',
      },
    },
    consent: {},
    ...overrides,
  };
}

describe('Phase 0: single-property landmark locality restatement', () => {
  const prevResolver = process.env.GATE_SHARED_ADDRESS_RESOLVER;
  beforeEach(() => { process.env.GATE_SHARED_ADDRESS_RESOLVER = 'live'; });
  afterAll(() => {
    if (prevResolver === undefined) delete process.env.GATE_SHARED_ADDRESS_RESOLVER;
    else process.env.GATE_SHARED_ADDRESS_RESOLVER = prevResolver;
  });

  const savedSingleHome = {
    id: 'cust-1',
    hasAddress: true,
    addressTrusted: true,
    addressOnly: true,
    addressLine1: '100 Sample Oak Ave',
    addressLine2: null,
    addressCity: 'Bradenton',
    addressState: 'FL',
    addressZip: '34210',
    propertyCount: 1,
  };

  test('accepts agreeing ZIP + landmark commentary for a single-property known caller and allows booking', () => {
    const ex = makeConfirmedExtraction();
    expect(statesNewAddress(ex, savedSingleHome)).toBe(false);
    const r = canAutoRoute(ex, {
      failOpen: true,
      callerAni: ANI,
      knownCustomer: savedSingleHome,
      addressValidation: AV_MISSING,
    });
    expect(r.allowed).toBe(true);
    expect(r.usesOnFileAddress).toBe(true);
  });

  test('accepts agreeing SWFL alias city + "out in" phrase for a single-property known caller', () => {
    const lwrHome = { ...savedSingleHome, addressZip: '34211' };
    const ex = makeConfirmedExtraction({
      property: {
        property_type: 'single_family',
        service_address: {
          street_line_1: null,
          city: 'Lakewood Ranch',
          state: 'FL',
          postal_code: null,
          raw_text: "I'm out in Lakewood Ranch",
        },
      },
    });
    expect(statesNewAddress(ex, lwrHome)).toBe(false);
  });

  test.each([
    ['multi-property account', { ...savedSingleHome, propertyCount: 2 }, {}],
    ['realtor caller', savedSingleHome, { caller: { relationship_to_property: 'realtor' } }],
    ['property manager caller', savedSingleHome, { caller: { relationship_to_property: 'property_manager' } }],
    ['landlord caller', savedSingleHome, { caller: { relationship_to_property: 'landlord' } }],
    ['conflicting ZIP in raw_text', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34203, right next to the golf course' } },
    }],
    ['conflicting SWFL town in raw_text', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34210, right next to Sarasota airport' } },
    }],
    ['street name with suffix in raw_text', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34210, near Maple Oak Rd' } },
    }],
    ['house number in raw_text', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '4500 near the golf course 34210' } },
    }],
    ['unit cue in raw_text', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: 'Unit 4B near the golf course 34210' } },
    }],
    ['relocation / other-home cue', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: 'moving to a new house near the golf course 34210' } },
    }],
    ['other-property cue near landmark', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: 'my other property near the golf course 34210' } },
    }],
    ['conflicting local CDP (Cortez) in raw_text', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34210 near the park in Cortez' } },
    }],
    ['explicit address negation near landmark', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: 'not the address on file, near the park in Bradenton' } },
    }],
    ['out-of-list city after "in" near landmark (Fort Myers)', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: 'near the park in Fort Myers' } },
    }],
    ['contradictory city prefix before landmark (Fort Myers near ...)', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: 'Fort Myers near the golf course' } },
    }],
    ['contradictory street prefix before landmark (I live on Maple near ...)', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: 'I live on Maple near the golf course' } },
    }],
    ['trailing conflicting clause after landmark (34210 near ..., I live on Maple)', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34210 near the golf course, I live on Maple' } },
    }],
    ['trailing conflicting city after landmark (34210 by the park, Fort Myers)', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34210 by the park, Fort Myers' } },
    }],
    ['conflicting street after landmark (34210 near the golf course on Maple Path)', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34210 near the golf course on Maple Path' } },
    }],
    ['unexplained trailing street words after landmark (34210 near the golf course Maple Path)', savedSingleHome, {
      property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34210 near the golf course Maple Path' } },
    }],
    ['shared-phone ambiguous account', { ...savedSingleHome, sharedPhoneAmbiguous: true }, {}],
  ])('blocks on-file trust on %s', (_label, known, override) => {
    const ex = makeConfirmedExtraction(override);
    expect(statesNewAddress(ex, known)).toBe(true);
  });
});

describe('Phase 0: open-prospect on-file address trust across both live and replay seams', () => {
  const prevResolver = process.env.GATE_SHARED_ADDRESS_RESOLVER;
  beforeEach(() => { process.env.GATE_SHARED_ADDRESS_RESOLVER = 'live'; });
  afterAll(() => {
    if (prevResolver === undefined) delete process.env.GATE_SHARED_ADDRESS_RESOLVER;
    else process.env.GATE_SHARED_ADDRESS_RESOLVER = prevResolver;
  });

  function makeProspect(overrides = {}) {
    return {
      id: 'cust-prospect',
      pipelineStage: 'estimate_sent',
      addressTrusted: false,
      addressOnly: false,
      hasAddress: true,
      addressLine1: '100 Sample Oak Ave',
      addressLine2: null,
      addressCity: 'Bradenton',
      addressState: 'FL',
      addressZip: '34210',
      propertyCount: 1,
      ...overrides,
    };
  }

  test('validates and trusts single-property open prospects beyond new_lead in BOTH live and replay', async () => {
    const ex = makeConfirmedExtraction();
    const prospect = makeProspect({ pipelineStage: 'estimate_sent' });
    expect(isOpenProspectForOnFileAddressTrust(prospect, ex)).toBe(true);
    const out = await trustValidatedNewLeadAddress(prospect, {
      extraction: ex,
      failOpen: true,
      validate: async () => ({ status: 'validated_accept', inServiceArea: true }),
    });
    expect(out.addressTrusted).toBe(true);
    expect(out.addressOnly).toBe(true);
    expect(out.onFileAddressVerdict?.status).toBe('validated_accept');

    // Replay path applies the persisted verdict identically
    const replayed = applyOnFileAddressVerdict(makeProspect({ pipelineStage: 'estimate_sent' }), out.onFileAddressVerdict, ex);
    expect(replayed.addressTrusted).toBe(true);
    expect(replayed.addressOnly).toBe(true);

    // Persisted schema enum `spouse_partner` is also eligible for single-property residential open prospects
    const spouseEx = makeConfirmedExtraction({ caller: { relationship_to_property: 'spouse_partner' } });
    expect(isOpenProspectForOnFileAddressTrust(makeProspect({ pipelineStage: 'estimate_sent' }), spouseEx)).toBe(true);

    // Fresh candidate extraction in buildFailOpenRoutingContext recomputes eligibility (never inherits stale stored extraction)
    const callWithOwnerStored = {
      direction: 'inbound',
      ai_extraction_enriched: ex,
      ai_validation: {
        known_caller_property_count: 1,
        known_caller_shared_phone: false,
        on_file_address_validation: out.onFileAddressVerdict,
      },
    };
    const customerRow = { id: 'cust-prospect', pipeline_stage: 'estimate_sent', address_line1: '100 Sample Oak Ave', city: 'Bradenton', state: 'FL', zip: '34210' };
    const staleCtx = buildFailOpenRoutingContext({ call: callWithOwnerStored, customer: customerRow, contactPhone: ANI, failOpenEnabled: true, extraction: ex });
    expect(staleCtx.knownCaller.addressTrusted).toBe(true);
    const lenderCandidate = makeConfirmedExtraction({ caller: { relationship_to_property: 'lender' } });
    const freshCtx = buildFailOpenRoutingContext({ call: callWithOwnerStored, customer: customerRow, contactPhone: ANI, failOpenEnabled: true, extraction: lenderCandidate });
    expect(freshCtx.knownCaller.addressTrusted).toBe(false);
  });

  test.each([
    ['multi-property open prospect', { pipelineStage: 'estimate_sent', propertyCount: 2 }, {}],
    ['unknown propertyCount open prospect', { pipelineStage: 'follow_up', propertyCount: null }, {}],
    ['lost terminal stage', { pipelineStage: 'lost', propertyCount: 1 }, {}],
    ['churned terminal stage', { pipelineStage: 'churned', propertyCount: 1 }, {}],
    ['realtor caller on open prospect', { pipelineStage: 'contacted', propertyCount: 1 }, { caller: { relationship_to_property: 'realtor' } }],
    ['lender caller on open prospect', { pipelineStage: 'estimate_sent', propertyCount: 1 }, { caller: { relationship_to_property: 'lender' } }],
    ['unknown property_type on open prospect', { pipelineStage: 'estimate_sent', propertyCount: 1 }, { property: { property_type: 'unknown', service_address: {} } }],
    ['commercial property on open prospect', { pipelineStage: 'contacted', propertyCount: 1 }, { property: { property_type: 'commercial', service_address: {} } }],
    ['hoa_common_area property on open prospect', { pipelineStage: 'contacted', propertyCount: 1 }, { property: { property_type: 'hoa_common_area', hoa_common_area_service: false, service_address: {} } }],
    ['shared-phone open prospect', { pipelineStage: 'contacted', propertyCount: 1, sharedPhoneAmbiguous: true }, {}],
    ['unconfirmed non-new_lead open prospect (no extra paid AV calls)', { pipelineStage: 'estimate_sent', propertyCount: 1 }, { scheduling: { status: 'requested', confirmed_start_at: null } }],
  ])('refuses open-prospect on-file trust for %s', async (_label, prospectOverride, exOverride) => {
    const prospect = makeProspect(prospectOverride);
    const ex = makeConfirmedExtraction(exOverride);
    expect(isOpenProspectForOnFileAddressTrust(prospect, ex)).toBe(false);
    const validate = jest.fn();
    const out = await trustValidatedNewLeadAddress(prospect, { extraction: ex, failOpen: true, validate });
    expect(out.addressTrusted).toBe(false);
    expect(validate).not.toHaveBeenCalled();
  });
});

describe('Phase 0: collapsed-whitespace County Parcel GIS match & recovery fallback', () => {
  beforeEach(() => {
    resolverPrivate.memo.clear();
    resolverPrivate.inFlight.clear();
  });

  test('resolves 1-space ASR street splits against a unique county parcel', async () => {
    const parcel = {
      parcelId: 'P-SPLIT-1',
      county: 'Manatee',
      situsAddress: '11743 SAMPLERINA CV',
      situsCity: 'BRADENTON',
      situsZip: '34211',
    };
    const out = await resolveAddressViaCountyGis({
      street: '11743 Sample Rina Cv',
      city: 'Lakewood Ranch',
      state: 'FL',
      zip: '34211',
      lookupParcels: async (_c, { streetWord }) => (streetWord === 'SAMPLR' || streetWord === 'SAMPLE' ? [parcel] : []),
    });
    expect(out.status).toBe('resolved');
    expect(out.matchType).toBe('exact_county_parcel');
    expect(out.resolved.street_line_1).toBe('11743 SAMPLERINA CV');
  });

  test('falls back to collapsed streetWord when first split token is short ("La Costa" -> "LACOSTA")', async () => {
    const parcel = {
      parcelId: 'P-SPLIT-2',
      county: 'Manatee',
      situsAddress: '500 LACOSTA DR',
      situsCity: 'BRADENTON',
      situsZip: '34211',
    };
    const seenWords = [];
    const out = await resolveAddressViaCountyGis({
      street: '500 La Costa Dr',
      city: 'Bradenton',
      state: 'FL',
      zip: '34211',
      lookupParcels: async (_c, { streetWord }) => {
        seenWords.push(streetWord);
        return streetWord === 'LACOST' ? [parcel] : [];
      },
    });
    expect(seenWords).toContain('LACOST');
    expect(out.status).toBe('resolved');
    expect(out.resolved.street_line_1).toBe('500 LACOSTA DR');
  });

  test('recoverStreetAddress falls back to County Parcel GIS when Places predictions fail AV (PREMISE_PROXIMITY)', async () => {
    const out = await recoverStreetAddress({
      extracted: { address_line1: '11743 Sample Rina Cv', city: 'Lakewood Ranch', state: 'FL', zip: '34211' },
      avStatus: 'missing_component',
      deps: {
        resolverMode: 'live',
        autocomplete: async () => ['11743 Samplerina Cove, Bradenton, FL 34211'],
        validate: async () => ({ status: 'missing_component', granularity: 'PREMISE_PROXIMITY', inServiceArea: true }),
        phonetic: async () => [],
        resolveCountyGis: async () => ({
          status: 'resolved',
          matchType: 'exact_county_parcel',
          resolved: { street_line_1: '11743 SAMPLERINA CV', city: 'BRADENTON', state: 'FL', postal_code: '34211', county: 'Manatee' },
        }),
      },
    });
    expect(out.method).toBe('county_parcel_gis');
    expect(out.recovered).toEqual({ address_line1: '11743 SAMPLERINA CV', city: 'BRADENTON', state: 'FL', zip: '34211' });
  });

  test.each([
    ['api_unavailable verdict', ['11743 Samplerina Cove, Bradenton, FL 34211'], { status: 'api_unavailable', inServiceArea: null }],
    ['out-of-service-area missing_component verdict', ['11743 Samplerina Cove, Miami, FL 33101'], { status: 'missing_component', inServiceArea: false }],
    ['missing subpremise verdict', ['11743 Samplerina Cove, Bradenton, FL 34211'], { status: 'missing_component', missingComponents: ['subpremise'], inServiceArea: true }],
    ['truncated prediction list (>3)', [
      '11743 Samplerina A, Bradenton, FL 34211',
      '11743 Samplerina B, Bradenton, FL 34211',
      '11743 Samplerina C, Bradenton, FL 34211',
      '11743 Samplerina D, Bradenton, FL 34211',
    ], { status: 'missing_component', granularity: 'PREMISE_PROXIMITY', inServiceArea: true }],
  ])('does NOT override %s via County GIS fallback', async (_label, predictions, avVerdict) => {
    const resolveCountyGis = jest.fn();
    const out = await recoverStreetAddress({
      extracted: { address_line1: '11743 Sample Rina Cv', city: 'Lakewood Ranch', state: 'FL', zip: '34211' },
      avStatus: 'missing_component',
      deps: {
        resolverMode: 'live',
        autocomplete: async () => predictions,
        validate: async () => avVerdict,
        phonetic: async () => [],
        resolveCountyGis,
      },
    });
    expect(out.recovered).toBeNull();
    expect(resolveCountyGis).not.toHaveBeenCalled();
  });
});

describe('Phase 0: live human after_hours_emergency fail-open guard', () => {
  const COMMIT_QUOTE = 'We will see you Sunday, December 20 at 5 PM.';
  const ACCEPT_QUOTE = 'Yes, that works.';
  const COMMIT_TRANSCRIPT = `Caller: ${ACCEPT_QUOTE}\nAgent: ${COMMIT_QUOTE}\nCaller: Thank you.`;
  const CALL_AT = '2026-12-18T11:43:00Z';
  const groundedEvidence = [
    { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: COMMIT_QUOTE },
    { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: ACCEPT_QUOTE },
  ];
  const trustedOpts = {
    failOpen: true, agentCommitFailOpen: true, answeredByHuman: true, callerAni: ANI, addressValidation: AV_CLEAN,
    transcriptLabelsTrusted: true, transcript: COMMIT_TRANSCRIPT, callStartedAt: CALL_AT,
  };

  test('demotes after_hours_emergency on grounded confirmed on-the-hour live calls into failedOpenFlags and gateDemotedFlags', () => {
    const ex = makeConfirmedExtraction({
      triage_flags: ['after_hours_emergency'],
      scheduling: {
        status: 'confirmed', confirmed_start_at: '2026-12-20T17:00:00-05:00',
        agent_committed_booking: true, caller_accepted_slot: true,
        definite_commitment: true, relative_date_used: false,
      },
      evidence: groundedEvidence,
      property: { service_address: { street_line_1: '100 Sample Oak Ave', city: 'Bradenton', state: 'FL', postal_code: '34210' } },
    });
    const r = canAutoRoute(ex, trustedOpts);
    expect(r.allowed).toBe(true);
    expect(r.failedOpenFlags).toContain('after_hours_emergency');
    expect(r.gateDemotedFlags).toContain('after_hours_emergency');

    const auditCtx = buildFailOpenRoutingContext({
      call: { direction: 'inbound', answered_by: 'human', transcription: COMMIT_TRANSCRIPT, created_at: CALL_AT },
      customer: null,
      contactPhone: ANI,
      failOpenEnabled: true,
      gates: { isEnabled: (g) => g === 'callAgentCommitBooking' || g === 'callAgentCommitTrustedLabels' },
    });
    const auditDecision = canAutoRoute(ex, { ...auditCtx.options, addressValidation: AV_CLEAN });
    expect(auditDecision.allowed).toBe(true);
    expect(auditDecision.gateDemotedFlags).toContain('after_hours_emergency');

    // AI-agent answered calls must NEVER pass the live human after-hours waiver
    const aiAuditCtx = buildFailOpenRoutingContext({
      call: { direction: 'inbound', answered_by: 'ai_agent', transcription: COMMIT_TRANSCRIPT, created_at: CALL_AT },
      customer: null,
      contactPhone: ANI,
      failOpenEnabled: true,
      gates: { isEnabled: (g) => g === 'callAgentCommitBooking' || g === 'callAgentCommitTrustedLabels' },
    });
    expect(canAutoRoute(ex, { ...aiAuditCtx.options, addressValidation: AV_CLEAN }).allowed).toBe(false);

    // Independent gate evaluation: agentCommitFailOpen populates even when failOpenEnabled is false,
    // while after_hours_emergency still requires failOpenEnabled === true.
    const commitOnlyCtx = buildFailOpenRoutingContext({
      call: { direction: 'inbound', answered_by: 'human', transcription: COMMIT_TRANSCRIPT, created_at: CALL_AT },
      customer: null,
      contactPhone: ANI,
      failOpenEnabled: false,
      gates: { isEnabled: (g) => g === 'callAgentCommitBooking' || g === 'callAgentCommitTrustedLabels' },
    });
    expect(commitOnlyCtx.options.agentCommitFailOpen).toBe(true);
    expect(canAutoRoute(ex, { ...commitOnlyCtx.options, addressValidation: AV_CLEAN }).allowed).toBe(false);
  });

  test('still blocks after_hours_emergency on voicemails, off-hour starts, outbound/disabled commit gate, untrusted labels, ungrounded claims, or failOpen off', () => {
    const ex = makeConfirmedExtraction({
      triage_flags: ['after_hours_emergency'],
      evidence: groundedEvidence,
      property: { service_address: { street_line_1: '100 Sample Oak Ave', city: 'Bradenton', state: 'FL', postal_code: '34210' } },
    });
    expect(canAutoRoute({ ...ex, meta: { is_voicemail: true } }, trustedOpts).allowed).toBe(false);
    expect(canAutoRoute(ex, { ...trustedOpts, agentCommitFailOpen: false }).allowed).toBe(false);
    expect(canAutoRoute(ex, { ...trustedOpts, transcriptLabelsTrusted: false }).allowed).toBe(false);
    expect(canAutoRoute({ ...ex, evidence: [] }, trustedOpts).allowed).toBe(false);
    expect(canAutoRoute(ex, { ...trustedOpts, failOpen: false }).allowed).toBe(false);
    expect(canAutoRoute({ ...ex, scheduling: { ...ex.scheduling, confirmed_start_at: '2026-12-20T17:30:00-05:00' } }, trustedOpts).allowed).toBe(false);
    expect(canAutoRoute({ ...ex, scheduling: { ...ex.scheduling, agent_committed_booking: false, caller_accepted_slot: false } }, trustedOpts).allowed).toBe(false);
  });
});

describe('Phase 0: call-reschedule-apply sole-visit & per-visit newerMove fixes', () => {
  const NOW = new Date('2026-12-07T21:30:00Z');
  const baseVisit = (overrides = {}) => ({
    id: 'v-1',
    customer_id: 'c-1',
    service_id: 'svc-q',
    service_type: 'Quarterly Pest Control Service',
    catalog_service_name: 'Quarterly Pest Control Service',
    scheduled_date: '2026-12-10',
    window_start: '10:00:00',
    window_end: '11:00:00',
    status: 'confirmed',
    source_action: null,
    visit_id: null,
    is_recurring: true,
    ...overrides,
  });
  const baseCustomer = () => ({
    id: 'c-1',
    phone: '+19415550123',
    address_line1: '100 Sample Oak Ave',
    city: 'Bradenton',
    state: 'FL',
    zip: '34210',
  });
  const baseTranscript = [
    'Caller: Can we move Thursday to 8 a.m.?',
    'Agent: Yes, we will switch Thursday to 8 a.m.',
    'Caller: Perfect, thank you.',
  ].join('\n');
  const baseV2 = (overrides = {}) => ({
    meta: { is_spam: false, is_voicemail: false },
    confidence: { scheduling_window: 0.95 },
    scheduling: {
      status: 'reschedule_requested',
      agent_committed_booking: true,
      caller_accepted_slot: true,
      definite_commitment: true,
      confirmed_start_at: '2026-12-10T08:00:00-05:00',
      agreed_slot_words: { day: 'Thursday', hour: '8', period: 'a.m.' },
      relative_date_used: false,
      moved_appointment_date: '2026-12-10',
      moved_appointment_words: 'Thursday',
      moved_appointment_relative_date_used: false,
    },
    evidence: [
      { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: 'Yes, we will switch Thursday to 8 a.m.' },
      { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: 'Can we move Thursday to 8 a.m.?' },
      { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: 'Yes, we will switch Thursday to 8 a.m.' },
      { field_path: '/scheduling/moved_appointment_date', speaker: 'caller', quote: 'Can we move Thursday to 8 a.m.?' },
    ],
    service_request: { specific_service_name: null, service_intent: 'follow_up_existing_service', secondary_categories: [] },
    property: { service_address: { city: 'Bradenton', postal_code: '34210', raw_text: 'Bradenton' } },
    ...overrides,
  });

  test('matches sole unambiguous upcoming visit when specific_service_name is omitted, and fails closed when 2 visits exist', () => {
    const call = { id: 'call-1', customer_id: 'c-1', direction: 'inbound', from_phone: '+19415550123', created_at: new Date('2026-12-07T21:26:00Z'), transcription: baseTranscript };
    const single = planRescheduleFromCall({
      v2: baseV2(), call, customer: baseCustomer(), properties: [], candidates: [baseVisit()],
      appointmentCreated: false, now: NOW, transcriptLabelsTrusted: true, acceptedSlot: true,
    });
    expect(single.action).toBe('apply');
    expect(single.visitId).toBe('v-1');

    const two = planRescheduleFromCall({
      v2: baseV2(), call, customer: baseCustomer(), properties: [], candidates: [baseVisit({ id: 'v-1' }), baseVisit({ id: 'v-2' })],
      appointmentCreated: false, now: NOW, transcriptLabelsTrusted: true, acceptedSlot: true,
    });
    expect(two).toMatchObject({ action: 'skip', reason: 'ambiguous_visit' });

    const wrongLine = planRescheduleFromCall({
      v2: baseV2({ service_request: { specific_service_name: null, primary_service_category: 'lawn_care', secondary_categories: [] } }),
      call, customer: baseCustomer(), properties: [], candidates: [baseVisit()],
      appointmentCreated: false, now: NOW, transcriptLabelsTrusted: true, acceptedSlot: true,
    });
    expect(wrongLine).toMatchObject({ action: 'skip', reason: 'service_needs_review' });

    const twoDifferentServicesSameDay = planRescheduleFromCall({
      v2: baseV2({ service_request: { specific_service_name: null, primary_service_category: 'pest_general', secondary_categories: [] } }),
      call, customer: baseCustomer(), properties: [],
      candidates: [baseVisit({ id: 'v-pest' }), baseVisit({ id: 'v-lawn', service_id: 'svc-l', service_type: 'Lawn Care Service', catalog_service_name: 'Lawn Care Service' })],
      appointmentCreated: false, now: NOW, transcriptLabelsTrusted: true, acceptedSlot: true,
    });
    expect(twoDifferentServicesSameDay).toMatchObject({ action: 'skip', reason: 'ambiguous_visit' });

    const unclassifiableCat = planRescheduleFromCall({
      v2: baseV2({ service_request: { specific_service_name: null, primary_service_category: 'inspection_only', secondary_categories: [] } }),
      call, customer: baseCustomer(), properties: [], candidates: [baseVisit()],
      appointmentCreated: false, now: NOW, transcriptLabelsTrusted: true, acceptedSlot: true,
    });
    expect(unclassifiableCat).toMatchObject({ action: 'skip', reason: 'service_needs_review' });

    const specialtyCat = planRescheduleFromCall({
      v2: baseV2({ service_request: { specific_service_name: null, primary_service_category: 'bed_bug', secondary_categories: [] } }),
      call, customer: baseCustomer(), properties: [], candidates: [baseVisit()],
      appointmentCreated: false, now: NOW, transcriptLabelsTrusted: true, acceptedSlot: true,
    });
    expect(specialtyCat).toMatchObject({ action: 'skip', reason: 'service_needs_review' });

    const generalVsBedBug = planRescheduleFromCall({
      v2: baseV2({ service_request: { specific_service_name: null, primary_service_category: 'pest_general', secondary_categories: [] } }),
      call, customer: baseCustomer(), properties: [],
      candidates: [baseVisit({ service_id: 'svc-bb', service_type: 'Bed Bug Treatment Service', catalog_service_name: 'Bed Bug Treatment Service', is_recurring: false })],
      appointmentCreated: false, now: NOW, transcriptLabelsTrusted: true, acceptedSlot: true,
    });
    expect(generalVsBedBug).toMatchObject({ action: 'skip', reason: 'service_needs_review' });

    const contradictoryIntent = planRescheduleFromCall({
      v2: baseV2({ service_request: { specific_service_name: null, primary_service_category: 'other', service_intent: 'inspection_only', secondary_categories: [] } }),
      call, customer: baseCustomer(), properties: [], candidates: [baseVisit()],
      appointmentCreated: false, now: NOW, transcriptLabelsTrusted: true, acceptedSlot: true,
    });
    expect(contradictoryIntent).toMatchObject({ action: 'skip', reason: 'service_needs_review' });

    const sharedPhoneCall = { ...call, ai_validation: { known_caller_shared_phone: true } };
    const sharedBlocked = planRescheduleFromCall({
      v2: baseV2(), call: sharedPhoneCall, customer: baseCustomer(), properties: [], candidates: [baseVisit()],
      appointmentCreated: false, now: NOW, transcriptLabelsTrusted: true, acceptedSlot: true,
    });
    expect(sharedBlocked).toMatchObject({ action: 'skip', reason: 'property_needs_review' });
  });

  test('scopes newerMove strictly to target visitId (unrelated account visit move does not block)', async () => {
    const writes = { updates: [], inserts: [] };
    const seenReschedWhere = [];
    const callRow = {
      id: 'call-1',
      customer_id: 'c-1',
      direction: 'inbound',
      from_phone: '+19415550123',
      created_at: new Date('2026-12-07T21:26:00Z'),
      transcription: baseTranscript,
      processing_generation: 1,
      processing_token: null,
      v2_extraction_status: 'valid',
      ai_extraction_enriched: baseV2(),
    };
    const conn = (table) => {
      const state = { table, where: [] };
      const q = {
        where(...a) {
          state.where.push(a);
          if (table === 'reschedule_log') {
            if (typeof a[0] === 'function') a[0](q);
            else seenReschedWhere.push(a);
          }
          return q;
        },
        orWhere(...a) {
          if (table === 'reschedule_log') seenReschedWhere.push(a);
          return q;
        },
        whereIn() { return q; },
        whereNotIn() { return q; },
        whereNull() { state.nulled = true; return q; },
        leftJoin() { return q; },
        whereRaw() { return q; },
        orderBy() { return q; },
        count() { state.counted = true; return q; },
        forUpdate() { return q; },
        forShare() { return q; },
        modify(fn) { fn(q); return q; },
        select() { return q; },
        update(arg) { state.updateArg = arg; writes.updates.push({ table, arg }); return q; },
        returning() { return Promise.resolve([{ id: 'card-1' }]); },
        insert(row) { writes.inserts.push({ table, row }); return Promise.resolve([{ id: 'act-1' }]); },
        first() {
          if (table === 'call_log') return Promise.resolve(callRow);
          if (table === 'customers') return Promise.resolve(baseCustomer());
          if (table === 'triage_items') return Promise.resolve(state.counted ? { n: 0 } : undefined);
          if (table === 'reschedule_log') {
            const forOtherVisit = state.where.some((w) => w[0]?.scheduled_service_id === 'v-other');
            return Promise.resolve(forOtherVisit ? { id: 'rl-other' } : undefined);
          }
          return Promise.resolve(undefined);
        },
        then(res, rej) {
          if (table === 'scheduled_services' && state.updateArg == null) return Promise.resolve([baseVisit()]).then(res, rej);
          if (state.updateArg != null) return Promise.resolve(1).then(res, rej);
          return Promise.resolve([]).then(res, rej);
        },
      };
      return q;
    };
    conn.raw = (sql, bindings) => ({ sql, bindings });
    conn.transaction = async (fn) => fn(conn);
    const rebooker = {
      reschedule: jest.fn(async (_id, _date, _win, _reason, _by, opts) => {
        await opts.moveGuard({ trx: conn, service: baseVisit() });
        return { success: true };
      }),
    };
    const res = await applyCallReschedule({ conn, call: callRow, procGeneration: 1, now: NOW, rebooker });
    expect(res.outcome).toBe('applied');
    expect(seenReschedWhere.some((w) => w[0]?.scheduled_service_id === 'v-1')).toBe(true);

    // When another live customer shares the caller's phone (even with ai_validation absent),
    // applyCallReschedule must fail closed on locality-only reschedule.
    const sharedConn = (table) => {
      const q = conn(table);
      if (table !== 'customers') return q;
      const origFirst = q.first.bind(q);
      const seenWhere = [];
      const origWhere = q.where.bind(q);
      q.where = (...a) => { seenWhere.push(a); return origWhere(...a); };
      q.first = (...a) => {
        if (seenWhere.some((w) => w[0] === 'id' && w[1] === '!=')) return Promise.resolve({ id: 'c-other' });
        return origFirst(...a);
      };
      return q;
    };
    sharedConn.raw = conn.raw;
    sharedConn.transaction = async (fn) => fn(sharedConn);
    const blockedShared = await applyCallReschedule({ conn: sharedConn, call: { ...callRow, ai_validation: null }, procGeneration: 1, now: NOW, rebooker });
    expect(blockedShared).toMatchObject({ outcome: 'skipped', reason: 'property_needs_review' });
  });
});

describe('Phase 0: triage-auto-resolve closes stale landmark address_unverified card after matching booking', () => {
  const prevResolver = process.env.GATE_SHARED_ADDRESS_RESOLVER;
  beforeEach(() => { process.env.GATE_SHARED_ADDRESS_RESOLVER = 'live'; });
  afterAll(() => {
    if (prevResolver === undefined) delete process.env.GATE_SHARED_ADDRESS_RESOLVER;
    else process.env.GATE_SHARED_ADDRESS_RESOLVER = prevResolver;
  });

  test('resolves confirmed address_unverified card once staff booked matching visit at sole account address, and blocks property-manager/missing-extraction cards', () => {
    const baseItem = {
      id: 'card-1',
      reason_code: 'address_unverified',
      category: 'address_review',
      status: 'open',
      customer_deleted_at: null,
      call_ai_validation: knownCallerAuditFields({ propertyCount: 1, sharedPhoneAmbiguous: false }),
      call_extraction: {
        caller: { relationship_to_property: 'owner' },
        triage_flags: ['address_unverified'],
        property: { additional_properties: [], service_address: {} },
      },
      payload: {
        scheduling_status: 'confirmed',
        heard_address: {
          city: 'Bradenton',
          postal_code: '34210',
          raw_text: '34210, right next to like the sample golf course',
          street_line_1: null,
          street_line_2: null,
        },
        on_file_address: {
          address_line1: '100 Sample Oak Ave',
          address_line2: null,
          city: 'Bradenton',
          zip: '34210',
        },
      },
    };
    const ev = {
      evidence: new Map([['card-1', {
        staff_booked_at_account_address: true,
        booking_after_card: true,
      }]]),
    };
    expect(classifyTriageItem(baseItem, ev)).toMatchObject({ action: 'resolve', rule: 'staff_booked_at_account_address' });

    const pmItem = {
      ...baseItem,
      call_extraction: { ...baseItem.call_extraction, caller: { relationship_to_property: 'property_manager' } },
    };
    expect(classifyTriageItem(pmItem, ev)).toBeNull();

    const noExtractionItem = { ...baseItem, call_extraction: null };
    expect(classifyTriageItem(noExtractionItem, ev)).toBeNull();

    const sharedPhoneItem = { ...baseItem, call_ai_validation: { known_caller_shared_phone: true } };
    expect(classifyTriageItem(sharedPhoneItem, ev)).toBeNull();

    const missingValidationItem = { ...baseItem, call_ai_validation: null };
    expect(classifyTriageItem(missingValidationItem, ev)).toBeNull();

    expect(typeof require('../utils/known-caller-phone').knownCallerCustomers).toBe('function');
  });

  test('bookingCoversRequest recognizes landmark-only requested_address as on-file for sole-property booking evidence', () => {
    const item = {
      id: 'card-2',
      call_log_id: 'call-2',
      call_customer_id: 'cust-1',
      reason_code: 'address_unverified',
      category: 'address_review',
      status: 'open',
      created_at: '2026-12-18T15:00:00Z',
      customer_deleted_at: null,
      call_ai_validation: knownCallerAuditFields({ propertyCount: 1, sharedPhoneAmbiguous: false }),
      call_extraction: {
        caller: { relationship_to_property: 'owner' },
        triage_flags: ['address_unverified'],
        property: { additional_properties: [], service_address: {} },
      },
      payload: {
        scheduling_window: {
          status: 'confirmed',
          confirmed_start_at: '2026-12-20T17:00:00-05:00',
          requested_service_intent: 'inspection_only',
          requested_service_categories: ['inspection_only'],
          requested_specific_service: 'Waves Assessment',
          requested_address: {
            city: 'Bradenton',
            postal_code: '34210',
            raw_text: '34210, right next to like the sample golf course',
            street_line_1: null,
            street_line_2: null,
            additional_properties: 0,
          },
        },
        on_file_address: {
          address_line1: '100 Sample Oak Ave',
          address_line2: null,
          city: 'Bradenton',
          zip: '34210',
        },
      },
    };
    expect(requestedAddressIsOnFile(item, { singleProperty: true })).toBe(true);
    expect(requestedAddressIsOnFile(item, { singleProperty: false })).toBe(false);
    const bookedVisit = {
      id: 'v-99',
      customer_id: 'cust-1',
      source_call_log_id: null,
      created_at: '2026-12-18T18:30:00Z',
      scheduled_date: '2026-12-20',
      window_start: '17:00:00',
      status: 'confirmed',
      service_type: 'Waves Assessment',
      service_category_snapshot: 'inspection',
      service_address_line1: '100 Sample Oak Ave',
      service_address_city: 'Bradenton',
      service_address_zip: '34210',
    };
    expect(bookingCoversRequest(item, [bookedVisit], { singleProperty: true, places: new Map(), handMade: true })).toBe(true);
    expect(bookingCoversRequest(item, [bookedVisit], { singleProperty: false, places: new Map(), handMade: true })).toBe(false);

    // Two competing landmark-only not_confirmed cards for the same single-property customer must contest the shared booking
    const nc1 = { ...item, id: 'nc-1', call_log_id: 'call-nc-1', reason_code: 'not_confirmed' };
    const nc2 = { ...item, id: 'nc-2', call_log_id: 'call-nc-2', reason_code: 'not_confirmed' };
    const solePropMap = new Map([['cust-1', { id: 'prop-1', address_line1: '100 Sample Oak Ave', city: 'Bradenton', zip: '34210' }]]);
    const contested = computeContestedNotConfirmedIds([nc1, nc2], new Map([['cust-1', [bookedVisit]]]), new Map(), solePropMap);
    expect(contested.has('nc-1')).toBe(true);
    expect(contested.has('nc-2')).toBe(true);

    // Bare not_confirmed card with landmark-only requested_address uses the same singleProperty option in bookingCoversRequest
    const bareItem = {
      ...item,
      id: 'nc-bare',
      reason_code: 'not_confirmed',
      payload: {
        ...item.payload,
        scheduling_window: {
          status: 'requested',
          confirmed_start_at: null,
          requested_address: item.payload.scheduling_window.requested_address,
        },
      },
    };
    expect(bookingCoversRequest(bareItem, [bookedVisit], { singleProperty: true, places: new Map(), handMade: true })).toBe(true);
    expect(bookingCoversRequest(bareItem, [bookedVisit], { singleProperty: false, places: new Map(), handMade: true })).toBe(false);

    // Reprocessed call with no filing-time locality_context must fail closed (cannot erase filing-time PM role/subdivision)
    const reprocessedItem = {
      ...item,
      call_ai_validation: { ...item.call_ai_validation, generated_at: '2026-12-18T17:00:00Z' },
    };
    expect(requestedAddressIsOnFile(reprocessedItem, { singleProperty: true })).toBe(false);

    // Filing-time locality_context snapshot preserves immutability even if call_extraction is later reprocessed
    const { buildTriageItem } = require('../services/call-routing-gates');
    const sharedFiled = buildTriageItem({
      callLogId: 'call-shared-snap',
      flag: 'address_unverified',
      extraction: {
        caller: { relationship_to_property: 'owner' },
        triage_flags: ['address_unverified'],
        scheduling: { status: 'confirmed', confirmed_start_at: '2026-12-20T17:00:00-05:00' },
        property: {
          additional_properties: [],
          service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34210, right next to like the sample golf course' },
        },
      },
      onFileAddress: { address_line1: '100 Sample Oak Ave', city: 'Bradenton', zip: '34210', shared_phone_ambiguous: true },
    });
    const sharedPayload = JSON.parse(sharedFiled.payload);
    expect(sharedPayload.locality_context.shared_phone_ambiguous).toBe(true);
    expect(requestedAddressIsOnFile({ ...item, payload: sharedPayload }, { singleProperty: true })).toBe(false);

    const unsharedFiled = buildTriageItem({
      callLogId: 'call-unshared-snap',
      flag: 'address_unverified',
      extraction: {
        caller: { relationship_to_property: 'owner' },
        triage_flags: ['address_unverified'],
        scheduling: { status: 'confirmed', confirmed_start_at: '2026-12-20T17:00:00-05:00' },
        property: {
          additional_properties: [],
          service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34210, right next to like the sample golf course' },
        },
      },
      onFileAddress: { address_line1: '100 Sample Oak Ave', city: 'Bradenton', zip: '34210', shared_phone_ambiguous: false },
    });
    const unsharedPayload = JSON.parse(unsharedFiled.payload);
    expect(unsharedPayload.locality_context.shared_phone_ambiguous).toBe(false);
    expect(requestedAddressIsOnFile({ ...item, payload: unsharedPayload }, { singleProperty: true })).toBe(true);

    // Conflicting filing-time state (Venice, CA vs Venice, FL on-file) must NEVER resolve as on-file
    const wrongStateFiled = buildTriageItem({
      callLogId: 'call-wrong-state',
      flag: 'address_unverified',
      extraction: {
        caller: { relationship_to_property: 'owner' },
        triage_flags: ['address_unverified'],
        scheduling: { status: 'confirmed', confirmed_start_at: '2026-12-20T17:00:00-05:00' },
        property: {
          additional_properties: [],
          service_address: { city: 'Venice', state: 'CA', raw_text: 'Venice' },
        },
      },
      onFileAddress: { address_line1: '100 Sample Oak Ave', city: 'Venice', zip: '34285', shared_phone_ambiguous: false },
    });
    const wrongStatePayload = JSON.parse(wrongStateFiled.payload);
    expect(wrongStatePayload.locality_context.state).toBe('CA');
    expect(requestedAddressIsOnFile({ ...item, payload: wrongStatePayload }, { singleProperty: true })).toBe(false);

    const snapshottedPmItem = {
      ...item,
      payload: {
        ...item.payload,
        locality_context: { caller_role: 'property_manager', subdivision_or_community: null, additional_properties_count: 0, triage_flags: [], shared_phone_ambiguous: false },
      },
    };
    expect(requestedAddressIsOnFile(snapshottedPmItem, { singleProperty: true })).toBe(false);
  });

  test('blocks rental/secondary occupancy, explicit multi_property_call flag, and arbitrary city words before landmark nouns ("near Miami Beach")', () => {
    // 1. Open-prospect trust rejects rental_investment and service_address_is_primary_residence=false
    const prospect = {
      pipelineStage: 'contacted',
      propertyCount: 1,
      addressTrusted: false,
      sharedPhoneAmbiguous: false,
    };
    const rentalEx = makeConfirmedExtraction({
      caller: { relationship_to_property: 'owner' },
      property: { property_type: 'single_family', service_address_occupancy: 'rental_investment' },
    });
    const nonPrimaryEx = makeConfirmedExtraction({
      caller: { relationship_to_property: 'owner' },
      property: { property_type: 'single_family', service_address_is_primary_residence: false },
    });
    const seasonalEx = makeConfirmedExtraction({
      caller: { relationship_to_property: 'owner' },
      property: { property_type: 'single_family', service_address_occupancy: 'seasonal' },
    });
    const vacantEx = makeConfirmedExtraction({
      caller: { relationship_to_property: 'owner' },
      property: { property_type: 'single_family', service_address_occupancy: 'vacant' },
    });
    const disclaimedEx = makeConfirmedExtraction({
      caller: { relationship_to_property: 'owner', caller_id_disclaimed: true },
      property: { property_type: 'single_family', service_address: { city: 'Bradenton', postal_code: '34210', raw_text: 'in Bradenton' } },
    });
    expect(isOpenProspectForOnFileAddressTrust(prospect, rentalEx)).toBe(false);
    expect(isOpenProspectForOnFileAddressTrust(prospect, nonPrimaryEx)).toBe(false);
    expect(isOpenProspectForOnFileAddressTrust(prospect, seasonalEx)).toBe(false);
    expect(isOpenProspectForOnFileAddressTrust(prospect, vacantEx)).toBe(false);
    expect(isOpenProspectForOnFileAddressTrust(prospect, disclaimedEx)).toBe(false);

    // 2. Explicit multi_property_call flag or disclaimed caller ID blocks on-file trust
    const multiFlagEx = makeConfirmedExtraction({
      triage_flags: ['multi_property_call'],
      property: {
        additional_properties: [],
        service_address: { city: 'Bradenton', postal_code: '34210', raw_text: 'in Bradenton' },
      },
    });
    const singleSaved = {
      hasAddress: true, addressLine1: '100 Sample Oak Ave', addressCity: 'Bradenton', addressZip: '34210', propertyCount: 1,
    };
    expect(statesNewAddress(multiFlagEx, singleSaved)).toBe(true);
    expect(statesNewAddress(disclaimedEx, singleSaved)).toBe(true);

    // 3. Unnamed reschedule on a specialty recurring program (Palm Injection) is refused
    const { unnamedCategoryAllowsVisit } = require('../services/call-reschedule-guards');
    expect(unnamedCategoryAllowsVisit(
      { is_recurring: true, service_type: 'Palm Injection' },
      { primary_service_category: 'other', service_intent: 'follow_up_existing_service' },
      (r) => r.service_type,
    )).toBe(false);
    expect(unnamedCategoryAllowsVisit(
      { is_recurring: true, service_type: 'Quarterly Pest Control Service' },
      { primary_service_category: 'other', service_intent: 'follow_up_existing_service' },
      (r) => r.service_type,
    )).toBe(true);

    // 4. Uncorroborated city word before landmark noun ("34210 near Miami Beach") is rejected
    const miamiEx = makeConfirmedExtraction({
      property: {
        service_address: { city: 'Bradenton', postal_code: '34210', raw_text: '34210 near Miami Beach' },
      },
    });
    expect(statesNewAddress(miamiEx, singleSaved)).toBe(true);
  });
});
