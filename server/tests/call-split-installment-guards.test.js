const { typedFollowupVerdict } = require('../services/typed-followup-obligation');
const { synthesizeExtractedFromV2 } = require('../services/call-v1-retirement');
const { flatView } = require('../utils/extraction-compat');
const { afterMidnightDayRule } = require('../services/prompts/appointment-confirmed-rules');
const { PROMPT_VERSION } = require('../services/prompts/call-extraction-v1');

describe('paid linked Visit 2 closeout stop, V2 lead service_interest, and after-midnight prompt rule', () => {
  const ROACH_PROFILE = {
    serviceKey: 'cockroach_control',
    findingsType: 'cockroach',
    followupPolicy: 'alert',
    defaultFollowupDays: 14,
  };

  test('paid linked Visit 2 (followup_included: false, followup_source_service_id set) does not owe a 3rd visit', () => {
    const visit1 = {
      id: 'visit-1-uuid',
      scheduled_date: '2026-12-04',
      followup_included: false,
      followup_source_service_id: null,
    };
    const v1Verdict = typedFollowupVerdict({
      scheduledService: visit1,
      profile: ROACH_PROFILE,
      findingsType: 'cockroach',
      values: { species: 'German' },
    });
    expect(v1Verdict.required).toBe(true);

    const splitVisit2 = {
      id: 'visit-2-uuid',
      scheduled_date: '2026-12-18',
      followup_included: false,
      followup_source_service_id: 'visit-1-uuid',
    };
    const v2Verdict = typedFollowupVerdict({
      scheduledService: splitVisit2,
      profile: ROACH_PROFILE,
      findingsType: 'cockroach',
      values: { species: 'German' },
    });
    expect(v2Verdict.required).toBe(false);
    expect(v2Verdict.reason).toBe('linked_package_followup_visit');
  });

  test('synthesizeExtractedFromV2 keeps concrete specific_service_name over coarse General Pest Control while preserving Waves Assessment safeguard', () => {
    const roachExtracted = synthesizeExtractedFromV2({
      meta: { schema_version: '1.32.0' },
      call_nature: 'new_lead',
      caller: {},
      property: { service_address: {} },
      scheduling: { status: 'ambiguous' },
      service_request: {
        primary_service_category: 'pest_general',
        specific_service_name: 'Cockroach Treatment Service',
      },
      sentiment_and_lead: { sentiment: 'urgent_distress', lead_quality: 'hot' },
    }, { flatView, normalizeCallExtraction: (x) => x });
    expect(roachExtracted.matched_service).toBe('Cockroach Treatment Service');
    expect(roachExtracted.requested_service).toBe('pest_general');

    const assessmentExtracted = synthesizeExtractedFromV2({
      meta: { schema_version: '1.32.0' },
      call_nature: 'new_lead',
      caller: {},
      property: { service_address: {} },
      scheduling: { status: 'ambiguous' },
      service_request: {
        primary_service_category: 'rodent',
        specific_service_name: 'Waves Assessment',
      },
      sentiment_and_lead: { sentiment: 'neutral', lead_quality: 'warm' },
    }, { flatView, normalizeCallExtraction: (x) => x });
    expect(assessmentExtracted.matched_service).toBe('Rodent Control');
  });

  test('afterMidnightDayRule (v37) handles now-anchor + morning slot while keeping bare tomorrow ambiguous', () => {
    expect(PROMPT_VERSION).toBe('v37');
    const rule = afterMidnightDayRule('2026-12-04');
    expect(rule).toContain('Right now, tonight?');
    expect(rule).toContain('morning time (before 12:00 PM');
    expect(rule).toContain('do not guess: the status is "ambiguous"');
  });
});
