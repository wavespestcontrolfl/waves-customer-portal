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

  test('flags Visit 2 timestamp not after primary visit', () => {
    const report = evaluateCallSanityCourt({
      extracted: {
        matched_service: 'Rodent Trapping',
        preferred_date_time: '2026-12-05T10:00',
        follow_up_visit_mentioned: true,
        follow_up_date_time: '2026-12-04T10:00',
      },
    });
    expect(report.findings.map((f) => f.code)).toContain('visit2_followup_mismatch');
  });
});

describe('PR B3: Weekly Self-Audit -> Anonymized Eval Fixture Exporter (strict allowlist, zero caller speech)', () => {
  test('exports ONLY confirmed_mistake findings with allowlisted boolean/enum values and zero transcript speech or raw IDs', async () => {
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
        transcript_excerpt: 'Hi my name is John Doe at 123 Palm Ave',
        detail: JSON.stringify({
          adjudication_verdict: 'confirmed_mistake',
          disposition: 'spam_discarded',
          auditor_provider: 'anthropic',
        }),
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
        detail: JSON.stringify({ adjudication_verdict: 'false_alarm', disposition: 'no_action_needed' }),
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
        detail: JSON.stringify({ adjudication_verdict: 'confirmed_mistake' }),
      },
    ];
    const chain = {
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue(rows),
    };
    const conn = jest.fn(() => chain);
    const fixtures = await exportAuditFindingsToFixtures(conn, { now: new Date('2026-11-28T12:00:00Z') });
    expect(fixtures).toHaveLength(1);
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
    const serialized = JSON.stringify(fixtures);
    expect(serialized).not.toContain('John Doe');
    expect(serialized).not.toContain('Palm Ave');
    expect(serialized).not.toContain('transcript_excerpt');
    expect(serialized).not.toContain('call-uuid-1234');
    expect(serialized).not.toContain('a@example.com');
    expect(buildEvalFixtureFromFinding(null)).toBeNull();
  });
});

describe('PR B3: V2-first V1 retirement (real flatView strips _v2, failed V2 reused once) & parallel post-commit execution', () => {
  test('skips paid V1 extraction on valid V2 using real flatView without persisting _v2, and reuses failed V2 once on V1 fallback', async () => {
    const v2Payload = {
      meta: { schema_version: '1.30.0', is_spam: false, is_voicemail: false, call_summary: 'Ant inquiry' },
      caller: { first_name: 'Alex', last_name: 'Rivera', email: 'alex@example.com' },
      property: { service_address: { street_line_1: '100 Sample Ln', city: 'Bradenton', state: 'FL', postal_code: '34211' } },
      service_request: { primary_service_category: 'pest_general', quote_promised: true },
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
      preferred_date_time: '2026-12-02T10:00',
      v2_primary_adopted: true,
      v1_retired: true,
      known_caller: { matched: false },
    });
    expect(resolved._v2).toBeUndefined();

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
