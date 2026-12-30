'use strict';

const { evaluateCallSanityCourt, SANITY_COURT_VERSION } = require('../services/call-sanity-court');
const {
  FIXTURE_SCHEMA_VERSION,
  anonymizeFixtureId,
  buildEvalFixtureFromFinding,
  exportAuditFindingsToFixtures,
} = require('../services/call-eval-fixture-exporter');
const {
  synthesizeExtractedFromV2,
  maybePreRunV2ToRetireV1,
  resolveV1OrPreRun,
  preRunV2ElapsedMs,
  startGuardedParallelTask,
} = require('../services/call-v1-retirement');
const { flatView } = require('../utils/extraction-compat');
const { callRetireV1ExtractionLive } = require('../config/feature-gates');

describe('PR B3: GATE_CALL_RETIRE_V1_EXTRACTION dark by default & strict true', () => {
  const prev = process.env.GATE_CALL_RETIRE_V1_EXTRACTION;
  afterEach(() => {
    if (prev === undefined) delete process.env.GATE_CALL_RETIRE_V1_EXTRACTION;
    else process.env.GATE_CALL_RETIRE_V1_EXTRACTION = prev;
  });

  test('defaults to false and activates only on strict "true"', () => {
    delete process.env.GATE_CALL_RETIRE_V1_EXTRACTION;
    expect(callRetireV1ExtractionLive()).toBe(false);
    process.env.GATE_CALL_RETIRE_V1_EXTRACTION = '1';
    expect(callRetireV1ExtractionLive()).toBe(false);
    process.env.GATE_CALL_RETIRE_V1_EXTRACTION = 'true';
    expect(callRetireV1ExtractionLive()).toBe(true);
  });
});

describe('PR B3: Deterministic Pre-Commit Sanity Court', () => {
  test('passes clean consistent booking with zero findings and zero PII', () => {
    const report = evaluateCallSanityCourt({
      extracted: {
        first_name: 'Jane',
        last_name: 'Smith',
        appointment_confirmed: true,
        preferred_date_time: '2026-12-02T10:00',
        address_line1: '1234 Sample Palm Ave',
        matched_service: 'One-Time Pest Control Service',
        quoted_price: 225,
        is_spam: false,
        is_voicemail: false,
      },
      catalogService: { name: 'One-Time Pest Control Service', base_price: 195 },
      linkedCustomer: { last_name: 'Smith' },
      now: new Date('2026-11-28T12:00:00Z'),
    });
    expect(report).toEqual({
      version: SANITY_COURT_VERSION,
      verdict: 'pass',
      checked_at: '2026-11-28T12:00:00.000Z',
      findings: [],
    });
  });

  test('flags refusal contradiction, catalog 3x price anomaly, Visit 2 mismatch, surname conflict, and missing slot without leaking PII', () => {
    const report = evaluateCallSanityCourt({
      extracted: {
        first_name: 'Jane',
        last_name: 'DifferentSurname',
        phone: '+19415550199',
        email: 'jane@example.com',
        appointment_confirmed: true,
        preferred_date_time: null,
        address_line1: null,
        matched_service: 'Lawn Care',
        quoted_price: 900,
        follow_up_visit_mentioned: true,
        is_spam: false,
        do_not_contact_request: true,
      },
      catalogService: { name: 'Lawn Care', base_price: 100 },
      linkedCustomer: { last_name: 'StoredSurname' },
      now: new Date('2026-11-28T12:00:00Z'),
    });
    expect(report.verdict).toBe('advisory');
    const codes = report.findings.map((f) => f.code);
    expect(codes).toEqual(expect.arrayContaining([
      'service_refusal_contradiction',
      'price_catalog_anomaly',
      'visit2_followup_mismatch',
      'customer_identity_mismatch',
      'booking_slot_inconsistent',
    ]));
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('DifferentSurname');
    expect(serialized).not.toContain('StoredSurname');
    expect(serialized).not.toContain('jane@example.com');
    expect(serialized).not.toContain('5550199');
  });

  test('uses catalog follow-up rules (excludes rodent trapping, allows Cockroach Treatment, flags bad Visit 2 timestamp)', () => {
    const badOrder = evaluateCallSanityCourt({
      extracted: {
        matched_service: 'Cockroach Treatment',
        preferred_date_time: '2026-12-05T10:00',
        follow_up_visit_mentioned: true,
        follow_up_date_time: '2026-12-04T10:00',
      },
      catalogService: { name: 'Cockroach Treatment', service_key: 'cockroach_control', requires_follow_up: true, billing_type: 'one_time' },
    });
    expect(badOrder.findings.map((f) => f.code)).toContain('visit2_followup_mismatch');

    const cockroachOk = evaluateCallSanityCourt({
      extracted: {
        matched_service: 'Cockroach Treatment',
        preferred_date_time: '2026-12-05T10:00',
        follow_up_visit_mentioned: true,
        follow_up_date_time: '2026-12-19T10:00',
      },
      catalogService: { name: 'Cockroach Treatment', service_key: 'cockroach_control', requires_follow_up: true, billing_type: 'one_time' },
    });
    expect(cockroachOk.findings).toEqual([]);

    const rodentFlagged = evaluateCallSanityCourt({
      extracted: {
        matched_service: 'Rodent Trapping',
        preferred_date_time: '2026-12-05T10:00',
        follow_up_visit_mentioned: true,
        follow_up_date_time: '2026-12-12T10:00',
      },
      catalogService: { name: 'Rodent Trapping', service_key: 'rodent_trapping', requires_follow_up: false, billing_type: 'one_time' },
    });
    expect(rodentFlagged.findings.map((f) => f.code)).toContain('visit2_followup_mismatch');
  });
});

describe('PR B3: Weekly Self-Audit -> Anonymized Eval Fixture Exporter (strict allowlist, zero caller speech)', () => {
  test('joins ai_incidents for confirmed_mistake, maps appointment_agreed -> appointment_confirmed, and strips PII/speech', async () => {
    const rows = [
      {
        id: 'finding-1',
        call_log_id: 'call-uuid-1234',
        audit_source: 'self_audit',
        category: 'spam_false_positive',
        severity: 'customer_harm',
        field: 'is_spam',
        old_value: 'true',
        new_value: 'false',
        adjudication_verdict: 'confirmed_mistake',
        transcript_excerpt: 'Hi my name is John Doe at 123 Palm Ave',
        detail: JSON.stringify({
          disposition: 'spam_discarded',
          auditor_provider: 'anthropic',
        }),
      },
      {
        id: 'finding-appt',
        call_log_id: 'call-uuid-2222',
        audit_source: 'self_audit',
        category: 'field_drift',
        severity: 'customer_harm',
        field: 'appointment_agreed',
        old_value: 'false',
        new_value: 'true',
        adjudication_verdict: 'confirmed_mistake',
        detail: JSON.stringify({ disposition: 'appointment_booked', auditor_provider: 'openai' }),
      },
      {
        // Unconfirmed / rejected finding must NOT be exported as a golden expectation
        id: 'finding-2',
        call_log_id: 'call-uuid-5678',
        audit_source: 'self_audit',
        category: 'field_drift',
        severity: 'data_quality',
        field: 'is_lead',
        old_value: 'false',
        new_value: 'true',
        adjudication_verdict: 'lead',
        detail: JSON.stringify({ disposition: 'no_action_needed' }),
      },
      {
        // Non-allowlisted free-text field (e.g. email or caller_name) is ALWAYS dropped
        id: 'finding-3',
        call_log_id: 'call-uuid-9999',
        audit_source: 'self_audit',
        category: 'field_drift',
        severity: 'data_quality',
        field: 'email',
        old_value: 'a@example.com',
        new_value: 'b@example.com',
        adjudication_verdict: 'confirmed_mistake',
        detail: JSON.stringify({}),
      },
    ];
    const joinCalls = [];
    const whereCalls = [];
    const chain = {
      join: jest.fn((tbl, fn) => {
        joinCalls.push(tbl);
        const builder = { on: jest.fn().mockReturnThis(), andOnVal: jest.fn().mockReturnThis() };
        if (typeof fn === 'function') fn.call(builder);
        return chain;
      }),
      where: jest.fn((...args) => { whereCalls.push(args); return chain; }),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue(rows),
    };
    const conn = jest.fn(() => chain);
    conn.raw = jest.fn((sql) => sql);
    const fixtures = await exportAuditFindingsToFixtures(conn, { now: new Date('2026-11-28T12:00:00Z') });
    expect(joinCalls).toEqual([{ i: 'ai_incidents' }]);
    expect(whereCalls).toContainEqual(['i.disposition', 'confirmed_mistake']);
    expect(fixtures).toHaveLength(2);
    expect(fixtures[0]).toEqual({
      fixture_id: anonymizeFixtureId('call-uuid-1234', 'is_spam'),
      schema_version: FIXTURE_SCHEMA_VERSION,
      audit_source: 'self_audit',
      category: 'spam_false_positive',
      severity: 'customer_harm',
      field: 'is_spam',
      production_value: 'true',
      auditor_value: 'false',
      disposition: 'spam_discarded',
      auditor_provider: 'anthropic',
      exported_at: '2026-11-28T12:00:00.000Z',
    });
    expect(fixtures[1]).toMatchObject({
      fixture_id: anonymizeFixtureId('call-uuid-2222', 'appointment_confirmed'),
      field: 'appointment_confirmed',
      production_value: 'false',
      auditor_value: 'true',
      disposition: 'appointment_booked',
      auditor_provider: 'openai',
    });
    const serialized = JSON.stringify(fixtures);
    expect(serialized).not.toContain('John Doe');
    expect(serialized).not.toContain('Palm Ave');
    expect(serialized).not.toContain('transcript_excerpt');
    expect(serialized).not.toContain('call-uuid-1234');
    expect(serialized).not.toContain('a@example.com');
    expect(buildEvalFixtureFromFinding(null)).toBeNull();
  });
});

describe('a referral is someone who sent the caller', () => {
  const referredBy = (referral_source) => synthesizeExtractedFromV2({ customer_history: { referral_source } }).referred_by ?? null;
  test.each(['neighbor', 'a neighbor', 'my next-door neighbour', 'Friend', 'family member', 'Google', '', null])('%s names no one who did', (said) => {
    expect(referredBy(said)).toBeNull();
  });
  test.each(['Neighbor Dave', 'referred by neighbor Dave', 'recommended by a friend', 'son is a customer', 'word of mouth'])('%s does', (said) => {
    expect(referredBy(said)).toBe(said);
  });
});

describe('PR B3: V2-first V1 retirement (real flatView strips _v2, failed V2 reused once) & parallel post-commit execution', () => {
  test('skips paid V1 extraction on valid V2 using real flatView without persisting _v2, and reuses failed V2 once on V1 fallback', async () => {
    const v2Payload = {
      meta: { schema_version: '1.30.0', is_spam: false, is_voicemail: false, call_summary: 'Ant inquiry' },
      caller: { first_name: 'Alex', last_name: 'Rivera', email: 'alex@example.com' },
      property: { service_address: { street_line_1: '100 Sample Ln', city: 'Bradenton', state: 'FL', postal_code: '34211' } },
      service_request: { primary_service_category: 'pest_general', quote_promised: true },
      customer_history: { status: 'new_prospect', prior_complaint_mentioned: false, referral_source: 'Neighbor Dave' },
      sentiment_and_lead: { sentiment: 'angry', lead_quality: 'hot', objections_raised: [] },
      scheduling: { status: 'confirmed', confirmed_start_at: '2026-12-02T10:00:00-05:00' },
      evidence: [{ field_path: '/caller/email', quote: 'verbatim quote', speaker: 'caller' }],
    };
    const etWallClock = (iso) => (iso ? iso.slice(0, 16) : null);

    // Gate OFF -> returns null and calls V1
    const runV2 = jest.fn();
    const runV1 = jest.fn().mockResolvedValue({ first_name: 'FromV1' });
    const preOff = await maybePreRunV2ToRetireV1({ enabled: false, runV2, isV2Extraction: () => true, synthesize: () => ({}) });
    expect(preOff).toBeNull();
    expect(runV2).not.toHaveBeenCalled();
    expect(await resolveV1OrPreRun(preOff, runV1)).toEqual({ first_name: 'FromV1' });
    expect(runV1).toHaveBeenCalledTimes(1);

    // Gate ON + V2 valid -> skips V1 completely, strips `_v2`, preserves V2 latency
    runV1.mockClear();
    const stageTimings = {};
    const preOn = await maybePreRunV2ToRetireV1({
      enabled: true,
      runV2: jest.fn().mockResolvedValue({ status: 'valid', extraction: v2Payload }),
      isV2Extraction: () => true,
      synthesize: (ext) => synthesizeExtractedFromV2(ext, {
        flatView,
        normalizeCallExtraction: (x) => x,
        etWallClock,
        knownCallerAudit: { matched: false },
      }),
      stageTimings,
    });
    expect(preOn).not.toBeNull();
    expect(stageTimings.extraction_v1_skipped).toBe(true);
    expect(typeof preRunV2ElapsedMs(preOn, 0)).toBe('number');
    const resolved = await resolveV1OrPreRun(preOn, runV1);
    expect(runV1).not.toHaveBeenCalled();
    expect(resolved).toMatchObject({
      first_name: 'Alex',
      referred_by: 'Neighbor Dave',
      sentiment: 'frustrated',
      preferred_date_time: '2026-12-02T10:00',
      v2_primary_adopted: true,
      v1_retired: true,
      known_caller: { matched: false },
    });
    expect(resolved._v2).toBeUndefined();

    // Discovery channels (Google, ChatGPT, Facebook) stay out of referred_by, and confused maps to neutral
    const googleV2 = synthesizeExtractedFromV2({
      ...v2Payload,
      customer_history: { status: 'new_prospect', prior_complaint_mentioned: false, referral_source: 'Google' },
      sentiment_and_lead: { sentiment: 'confused', lead_quality: 'warm', objections_raised: [] },
    }, { flatView, normalizeCallExtraction: (x) => x, etWallClock });
    expect(googleV2.referred_by).toBeUndefined();
    expect(googleV2.sentiment).toBe('neutral');

    // Non-service placeholder ("other") from V2 must NOT leak into requested_service as concrete service intent
    const otherCatV2 = synthesizeExtractedFromV2({
      ...v2Payload,
      call_nature: 'other',
      service_request: { primary_service_category: 'other', specific_service_name: null, quote_requested: false },
    }, { flatView, normalizeCallExtraction: (x) => x, etWallClock });
    expect(otherCatV2.requested_service).toBeNull();
    expect(otherCatV2.matched_service).toBeNull();

    // When specific_service_name is present alongside category "other", keep the concrete service label
    const specificOtherV2 = synthesizeExtractedFromV2({
      ...v2Payload,
      call_nature: 'new_lead',
      service_request: { primary_service_category: 'other', specific_service_name: 'Palm Injection' },
    }, { flatView, normalizeCallExtraction: (x) => x, etWallClock });
    expect(specificOtherV2.requested_service).toBe('Palm Injection');
    expect(specificOtherV2.matched_service).toBe('Palm Injection');

    // Specialty catalog pick under coarse pest_general (e.g. Cockroach Treatment Service)
    // outranks flatView's coarse "General Pest Control" bucket, while Waves Assessment keeps category label.
    const cockroachV2 = synthesizeExtractedFromV2({
      ...v2Payload,
      call_nature: 'new_lead',
      service_request: {
        primary_service_category: 'pest_general',
        specific_service_name: 'Cockroach Treatment Service',
      },
    }, { flatView, normalizeCallExtraction: (x) => x, etWallClock });
    expect(cockroachV2.matched_service).toBe('Cockroach Treatment Service');

    const assessmentV2 = synthesizeExtractedFromV2({
      ...v2Payload,
      call_nature: 'new_lead',
      service_request: { primary_service_category: 'rodent', specific_service_name: 'Waves Assessment' },
    }, { flatView, normalizeCallExtraction: (x) => x, etWallClock });
    expect(assessmentV2.matched_service).toBe('Rodent Control');

    // Per-family primary labels fill matched_service when specific_service_name is null,
    // matching adoptV2PrimaryFields, while plain pest_general keeps "General Pest Control".
    const stingingV2 = synthesizeExtractedFromV2({
      ...v2Payload,
      call_nature: 'new_lead',
      service_request: { primary_service_category: 'stinging_insect', specific_service_name: null },
    }, { flatView, normalizeCallExtraction: (x) => x, etWallClock });
    expect(stingingV2.matched_service).toBe('Bee / Wasp Nest Removal Service');

    const exclusionV2 = synthesizeExtractedFromV2({
      ...v2Payload,
      call_nature: 'new_lead',
      service_request: { primary_service_category: 'exclusion', specific_service_name: null },
    }, { flatView, normalizeCallExtraction: (x) => x, etWallClock });
    expect(exclusionV2.matched_service).toBe('Rodent Exclusion');

    const genericPestV2 = synthesizeExtractedFromV2({
      ...v2Payload,
      call_nature: 'new_lead',
      service_request: { primary_service_category: 'pest_general', specific_service_name: null },
    }, { flatView, normalizeCallExtraction: (x) => x, etWallClock });
    expect(genericPestV2.matched_service).toBe('General Pest Control');

    // notifyNewCallLead delivers the synthesized specific service and strips non-service placeholders
    const triggers = require('../services/notification-triggers');
    const triggerSpy = jest.spyOn(triggers, 'triggerNotification').mockResolvedValue({});
    try {
      const { _test: { notifyNewCallLead } } = require('../services/call-recording-processor');
      await notifyNewCallLead({
        leadId: 'lead-roach-1',
        phone: '+19415550199',
        extracted: cockroachV2,
        leadSourceId: 'ls-spoke',
        leadSourceRow: { name: 'Spoke Pest — bradentonflpestcontrol.com' },
        call: { twilio_call_sid: 'CA_TEST_ROACH' },
      });
      expect(triggerSpy).toHaveBeenCalledWith('new_lead', expect.objectContaining({
        title: 'New call lead',
        service: 'Cockroach Treatment Service',
      }));

      triggerSpy.mockClear();
      await notifyNewCallLead({
        leadId: 'lead-other-1',
        phone: '+19415550198',
        extracted: { ...cockroachV2, matched_service: 'other', requested_service: 'none' },
        leadSourceId: 'ls-spoke',
        leadSourceRow: { name: 'Spoke Pest — bradentonflpestcontrol.com' },
        call: { twilio_call_sid: 'CA_TEST_OTHER' },
      });
      expect(triggerSpy).toHaveBeenCalledWith('new_lead', expect.objectContaining({
        title: 'New call lead',
        service: null,
      }));

      // Dual-extractor path: adoptV2PrimaryFields upgrades V1 coarse "General Pest Control"
      // to V2's specific non-assessment catalog pick (e.g. Cockroach Treatment Service)
      // while leaving Waves Assessment alone.
      const { adoptV2PrimaryFields } = require('../utils/extraction-compat');
      const dualAdopted = adoptV2PrimaryFields(
        { matched_service: 'General Pest Control', requested_service: 'roaches in kitchen' },
        {
          ...v2Payload,
          service_request: {
            primary_service_category: 'pest_general',
            specific_service_name: 'Cockroach Treatment Service',
          },
        },
      );
      expect(dualAdopted.merged.matched_service).toBe('Cockroach Treatment Service');

      triggerSpy.mockClear();
      await notifyNewCallLead({
        leadId: 'lead-roach-dual',
        phone: '+19415550197',
        extracted: dualAdopted.merged,
        leadSourceId: 'ls-spoke',
        leadSourceRow: { name: 'Spoke Pest — bradentonflpestcontrol.com' },
        call: { twilio_call_sid: 'CA_TEST_ROACH_DUAL' },
      });
      expect(triggerSpy).toHaveBeenCalledWith('new_lead', expect.objectContaining({
        title: 'New call lead',
        service: 'Cockroach Treatment Service',
      }));

      // Same for rodent category (V1 coarse "Rodent Control" -> V2 "Rodent Trapping Service")
      // and placeholder specific_service_name ("unknown") must never erase a valid V1 label.
      const rodentDual = adoptV2PrimaryFields(
        { matched_service: 'Rodent Control', requested_service: 'rats in attic' },
        {
          ...v2Payload,
          service_request: {
            primary_service_category: 'rodent',
            specific_service_name: 'Rodent Trapping Service',
          },
        },
      );
      expect(rodentDual.merged.matched_service).toBe('Rodent Trapping Service');

      const placeholderDual = adoptV2PrimaryFields(
        { matched_service: 'General Pest Control', requested_service: 'bugs' },
        {
          ...v2Payload,
          service_request: {
            primary_service_category: 'pest_general',
            specific_service_name: 'unknown',
          },
        },
      );
      expect(placeholderDual.merged.matched_service).toBe('General Pest Control');

      // Conflicting specific picks: retained V1 specific_service_name is never overwritten by V2
      const conflictDual = adoptV2PrimaryFields(
        { matched_service: 'Rodent Control', specific_service_name: 'Rodent Exclusion', requested_service: 'rodent exclusion' },
        {
          ...v2Payload,
          service_request: {
            primary_service_category: 'rodent',
            specific_service_name: 'Rodent Trapping Service',
          },
        },
      );
      expect(conflictDual.merged.specific_service_name).toBe('Rodent Exclusion');
      expect(conflictDual.merged.matched_service).toBe('Rodent Control');

      // Matching specific picks: when V1 and V2 agree, promote the agreed specific service
      const agreeDual = adoptV2PrimaryFields(
        { matched_service: 'Rodent Control', specific_service_name: 'Rodent Exclusion', requested_service: 'rodent exclusion' },
        {
          ...v2Payload,
          service_request: { primary_service_category: 'rodent', specific_service_name: 'Rodent Exclusion' },
        },
      );
      expect(agreeDual.merged.matched_service).toBe('Rodent Exclusion');

      // Mosquito coarse alias upgrades to specific V2 pick
      const mosquitoDual = adoptV2PrimaryFields(
        { matched_service: 'Mosquito Control', requested_service: 'misting refill' },
        {
          ...v2Payload,
          service_request: { primary_service_category: 'mosquito', specific_service_name: 'Mosquito Misting System Refill' },
        },
      );
      expect(mosquitoDual.merged.matched_service).toBe('Mosquito Misting System Refill');

      // Inspection-only with Waves Assessment preserves Waves Assessment when no family label exists
      const inspectAssess = adoptV2PrimaryFields(
        { matched_service: null, requested_service: null },
        {
          ...v2Payload,
          service_request: { primary_service_category: 'inspection_only', specific_service_name: 'Waves Assessment' },
        },
      );
      expect(inspectAssess.merged.matched_service).toBe('Waves Assessment');

      // When V1 retained Waves Assessment, V2's concrete catalog pick beats the generic family label
      const assessV1Dual = adoptV2PrimaryFields(
        { matched_service: 'Rodent Control', specific_service_name: 'Waves Assessment', requested_service: 'wildlife exclusion' },
        {
          ...v2Payload,
          service_request: {
            primary_service_category: 'exclusion',
            specific_service_name: 'Wildlife Exclusion',
          },
        },
      );
      expect(assessV1Dual.merged.matched_service).toBe('Wildlife Exclusion');

      // Explicit V1 Termite Inspection is NOT a coarse alias — conflicting V2 termite treatment must not overwrite it
      const termiteInspectDual = adoptV2PrimaryFields(
        { matched_service: 'Termite Inspection', requested_service: 'termite inspection' },
        {
          ...v2Payload,
          service_request: { primary_service_category: 'termite', specific_service_name: 'Pre-Slab Termidor' },
        },
      );
      expect(termiteInspectDual.merged.matched_service).toBe('Termite Inspection');

      // Empty V1 fields: Waves Assessment and placeholder specific_service_name never overwrite family/category labels
      const emptyV1Assess = adoptV2PrimaryFields(
        { matched_service: null, requested_service: null },
        {
          ...v2Payload,
          service_request: { primary_service_category: 'exclusion', specific_service_name: 'Waves Assessment' },
        },
      );
      expect(emptyV1Assess.merged.matched_service).toBe('Rodent Exclusion');

      const emptyV1Unknown = adoptV2PrimaryFields(
        { matched_service: null, requested_service: null },
        {
          ...v2Payload,
          service_request: { primary_service_category: 'pest_general', specific_service_name: 'unknown' },
        },
      );
      expect(emptyV1Unknown.merged.matched_service).toBe('General Pest Control');
    } finally {
      triggerSpy.mockRestore();
    }

    // When V1 is retired (GATE_CALL_RETIRE_V1_EXTRACTION=true), commercialQuoteBookableFor,
    // commercialAssessmentBookableFor, and wholeStructureUnitWaiverForCall allow clean
    // concrete single-service V2 extractions (owner rulings 2026-12-08 & 2026-12-14)
    // while failing CLOSED on coarse/ambiguous/multi-service/multi-property V2 extractions.
    const { _test: { commercialQuoteBookableFor, commercialAssessmentBookableFor, wholeStructureUnitWaiverForCall } } = require('../services/call-recording-processor');
    const rodentCatalog = [
      { id: 's-rodent', name: 'Rodent Trapping', service_key: 'rodent_trapping', base_price: 250, billing_type: 'one_time' },
      { id: 's-assess', name: 'Waves Assessment', service_key: 'lawn_inspection', base_price: null, billing_type: 'one_time' },
      { id: 's-wdo', name: 'WDO Inspection (Termite Letter)', service_key: 'wdo_inspection', base_price: 150, billing_type: 'one_time' },
    ];
    const checkRetired = commercialQuoteBookableFor({
      extracted: { specific_service_name: 'Rodent Trapping', v1_retired: true },
      preAdoptionExtracted: { specific_service_name: 'Rodent Trapping', v1_retired: true },
      transcription: 'Caller: We need rodent trapping for rats in the warehouse. Agent: $250 one-time.',
      services: rodentCatalog,
    });
    expect(checkRetired(250, { meta: { schema_version: '1.30.0' }, service_request: { primary_service_category: 'rodent', specific_service_name: 'Rodent Trapping' } })).toBe(true);
    expect(checkRetired(250, { meta: { schema_version: '1.30.0' }, service_request: { primary_service_category: 'rodent', specific_service_name: null } })).toBe(false);
    expect(checkRetired(250, { meta: { schema_version: '1.30.0' }, triage_flags: ['ambiguous_pest_or_service'], service_request: { primary_service_category: 'rodent', specific_service_name: 'Rodent Trapping' } })).toBe(false);
    const checkAssessRetired = commercialAssessmentBookableFor({
      extracted: { matched_service: 'Rodent Control', specific_service_name: 'Waves Assessment', v1_retired: true },
      preAdoptionExtracted: { matched_service: 'Rodent Control', specific_service_name: 'Waves Assessment', v1_retired: true },
      transcription: 'Caller: Can you come assess our shop for rats? Agent: Yes, Thursday at noon.',
      services: rodentCatalog,
    });
    expect(checkAssessRetired({ meta: { schema_version: '1.30.0' }, service_request: { primary_service_category: 'inspection_only', specific_service_name: 'Waves Assessment' } })).toBe(true);
    expect(checkAssessRetired({ meta: { schema_version: '1.30.0' }, service_request: { primary_service_category: 'rodent', specific_service_name: 'Waves Assessment' } })).toBe(true);
    expect(checkAssessRetired({ meta: { schema_version: '1.30.0' }, service_request: { primary_service_category: 'inspection_only', specific_service_name: null } })).toBe(false);
    expect(checkAssessRetired({ meta: { schema_version: '1.30.0' }, service_request: { primary_service_category: 'rodent', specific_service_name: 'Waves Assessment', secondary_categories: ['termite'] } })).toBe(false);
    expect(checkAssessRetired({ meta: { schema_version: '1.30.0' }, triage_flags: ['ambiguous_pest_or_service'], service_request: { primary_service_category: 'inspection_only', specific_service_name: 'Waves Assessment' } })).toBe(false);
    expect(checkAssessRetired({ meta: { schema_version: '1.30.0' }, property: { additional_properties: [{ street_line_1: '200 Oak St' }] }, service_request: { primary_service_category: 'inspection_only', specific_service_name: 'Waves Assessment' } })).toBe(false);

    const avMissingUnit = { status: 'ambiguous', granularity: 'PREMISE', inServiceArea: true, missingComponents: ['subpremise'], hasUnconfirmed: false, hasReplaced: false };
    const wsRetired = wholeStructureUnitWaiverForCall({
      addressValidation: avMissingUnit,
      extracted: { matched_service: 'WDO Inspection (Termite Letter)', specific_service_name: 'WDO Inspection (Termite Letter)', v1_retired: true },
      preAdoptionExtracted: { matched_service: 'WDO Inspection (Termite Letter)', specific_service_name: 'WDO Inspection (Termite Letter)', v1_retired: true },
      services: rodentCatalog,
      v2Extraction: {
        meta: { schema_version: '1.30.0' },
        property: { property_type: 'multi_family', service_address: { raw_text: '100 Example Loop' } },
        service_request: { primary_service_category: 'wdo', specific_service_name: 'WDO Inspection (Termite Letter)' },
      },
    });
    expect(wsRetired.status).toBe('validated_accept');
    expect(wholeStructureUnitWaiverForCall({
      addressValidation: avMissingUnit,
      extracted: { specific_service_name: 'WDO Inspection (Termite Letter)', v1_retired: true },
      services: rodentCatalog,
      v2Extraction: {
        meta: { schema_version: '1.30.0' },
        property: { property_type: 'multi_family' },
        service_request: { primary_service_category: 'wdo', specific_service_name: null },
      },
    })).toBe(avMissingUnit);

    // Gate ON + V2 schema_failed -> falls back to V1 AND preserves failed v2Result so V2 is never called twice
    const failedV2 = { status: 'schema_failed', extraction: null, errors: [{ message: 'bad schema' }] };
    const preFail = await maybePreRunV2ToRetireV1({
      enabled: true,
      runV2: jest.fn().mockResolvedValue(failedV2),
      isV2Extraction: () => false,
      synthesize: () => null,
    });
    expect(preFail.extracted).toBeNull();
    expect(preFail.v2Result).toBe(failedV2);
    expect(await resolveV1OrPreRun(preFail, runV1)).toEqual({ first_name: 'FromV1' });
    expect(runV1).toHaveBeenCalledTimes(1);
  });

  test('startGuardedParallelTask runs concurrently and swallows rejected sibling errors safely', async () => {
    const events = [];
    const onError = jest.fn();
    const p1 = startGuardedParallelTask(async () => {
      events.push('csr-start');
      await new Promise((r) => setTimeout(r, 15));
      events.push('csr-end');
      return { applicable: true, abandon: false };
    }, onError);
    events.push('synopsis-start');
    const res = await p1;
    expect(events[0]).toBe('synopsis-start');
    expect(events).toContain('csr-start');
    expect(res).toEqual({ applicable: true, abandon: false });

    const failing = startGuardedParallelTask(async () => { throw new Error('provider down'); }, onError);
    await expect(failing).resolves.toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
