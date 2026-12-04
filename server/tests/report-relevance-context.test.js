'use strict';

const createKnex = require('knex');
const { VISIT_MEMORY_VERSION } = require('../services/service-report/lawn-visit-memory');
const {
  REPORT_RELEVANCE_VERSION,
  buildSeasonalContext,
  buildVisitContinuity,
  loadPriorSamePropertyVisit,
  readFrozenReportRelevance,
  buildFreezeRelevanceUpdateQuery,
  freezeReportRelevanceForRecord,
} = require('../services/service-report/report-relevance-context');
const { customerCopyViolations, heldAccessCode } = require('../services/service-report/technician-report-copy');
const {
  checkWaterMowDeny,
  checkReentryPattern,
  checkSubDayDuration,
  checkBannedCopy,
  checkOverpromise,
  checkSafetyClaim,
} = require('../services/service-report/lawn-copy-guards');
const { stripLiveOnlyScheduleFields, buildReportWateringInstruction } = require('../services/service-report/report-data');

const BANNED_PALM_RE = /\b(?:ganoderma|conks?|lethal\s+bronzing|fusarium|crown|spear|newest\s+fronds?)\b/i;

describe('report-relevance-context — SWFL seasonal notes', () => {
  const lines = [
    { serviceLine: 'pest', hasLawnAssessment: false },
    { serviceLine: 'rodent', hasLawnAssessment: false },
    { serviceLine: 'termite', hasLawnAssessment: false },
    { serviceLine: 'tree_shrub', hasLawnAssessment: false },
    { serviceLine: 'lawn', hasLawnAssessment: false },
  ];

  test('every supported service line emits compliant seasonal copy across all 12 months', () => {
    for (let month = 1; month <= 12; month += 1) {
      const mm = String(month).padStart(2, '0');
      const serviceDate = `2026-${mm}-15`;
      for (const spec of lines) {
        const res = buildSeasonalContext({ ...spec, serviceDate });
        expect(res).not.toBeNull();
        expect(res.title).toBeTruthy();
        expect(res.monthLabel).toBeTruthy();
        expect(res.body.length).toBeGreaterThan(20);
        expect(customerCopyViolations(res.body)).toEqual([]);
        expect(heldAccessCode(res.body)).toBe(false);
        if (spec.serviceLine === 'tree_shrub') {
          expect(BANNED_PALM_RE.test(res.body)).toBe(false);
        }
        if (spec.serviceLine === 'lawn') {
          expect(checkWaterMowDeny(res.body)).toEqual([]);
          expect(checkReentryPattern(res.body)).toEqual([]);
          expect(checkSubDayDuration(res.body)).toEqual([]);
          expect(checkBannedCopy(res.body)).toEqual([]);
          expect(checkOverpromise(res.body)).toEqual([]);
          expect(checkSafetyClaim(res.body)).toEqual([]);
        }
      }
    }
  });

  test('omits excluded lines, mosquito, cockroach/specialty typed pest reports, and assessed lawn stops', () => {
    expect(buildSeasonalContext({ serviceLine: 'wdo_inspection', serviceDate: '2026-12-04' })).toBeNull();
    expect(buildSeasonalContext({ serviceLine: 'termite_slab_pretreat', serviceDate: '2026-12-04' })).toBeNull();
    expect(buildSeasonalContext({ serviceLine: 'termite', typedReportType: 'wdo_inspection', serviceDate: '2026-12-04' })).toBeNull();
    expect(buildSeasonalContext({ serviceLine: 'pest', typedReportType: 'cockroach_treatment', serviceDate: '2026-12-04' })).toBeNull();
    expect(buildSeasonalContext({ serviceLine: 'pest', typedReportType: 'german_cockroach', serviceDate: '2026-12-04' })).toBeNull();
    expect(buildSeasonalContext({ serviceLine: 'pest', typedReportType: 'bed_bug', serviceDate: '2026-12-04' })).toBeNull();
    expect(buildSeasonalContext({ serviceLine: 'mosquito', serviceDate: '2026-12-04' })).toBeNull();
    expect(buildSeasonalContext({ serviceLine: 'lawn', hasLawnAssessment: true, serviceDate: '2026-12-04' })).toBeNull();
  });
});

describe('report-relevance-context — past-visit continuity', () => {
  test('Pest continuity uses only closed tokens, stays observation-truthful, and never leaks raw notes, access codes, or prices', () => {
    const res = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-09-18',
        structuredNotes: {
          foundPests: ['Ghost Ants', 'Gate code 4471 $150'],
          foundZones: ['Patio'],
        },
        provenFindings: [{ title: 'Ant trail along patio; gate code 4471 billed $150', detail: 'secret' }],
        products: [{ application_method: 'perimeter_spray', product_name: 'Taurus SC' }],
      },
      currentStructured: { activityFound: false },
      currentProvenFindings: [],
    });

    expect(res).not.toBeNull();
    expect(res.title).toBe('Since Your Last Visit (Sep 18)');
    expect(res.lines[0]).toBe('Last visit (Sep 18), ants activity was noted around the patio.');
    expect(res.lines[1]).toBe("Today's visit recorded no active pest activity.");
    expect(res.lines[0]).not.toMatch(/lanai/i);
    const joined = res.lines.join(' ');
    expect(joined).not.toMatch(/4471|150|gate|taurus|secret/i);

    // Empty current record never fabricates a follow-up sentence.
    const emptyCur = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-09-18',
        structuredNotes: { foundPests: ['Ants'] },
        provenFindings: [],
        products: [],
      },
      currentStructured: {},
      currentProvenFindings: [],
    });
    expect(emptyCur.lines).toEqual(['Last visit (Sep 18), ants activity was noted.']);

    // Negated finding ("no ants in the kitchen") must never become an ant observation.
    const negated = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-09-18',
        structuredNotes: { activityFound: false, foundPests: ['Ants'], foundZones: ['Kitchen'] },
        provenFindings: [{ title: 'No ants in the kitchen', detail: 'Kitchen inspected, zero activity' }],
        products: [],
      },
      currentStructured: { activityFound: false },
    });
    expect(negated).toBeNull();
  });

  test('Pest continuity flags ongoing watch when the same pest repeats today', () => {
    const res = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: { foundPests: ['Fire ants'], foundZones: ['Foundation'] },
        provenFindings: [],
        products: [],
      },
      currentStructured: { activityFound: true, foundPests: ['Fire ants'] },
    });

    expect(res.lines[1]).toBe('Today we noted fire ants activity again during your service.');
  });

  test('Rodent continuity compares production bait-station consumption and trapping capture snapshots accurately', () => {
    const stationRes = buildVisitContinuity({
      serviceLine: 'rodent',
      priorVisit: {
        serviceDate: '2026-11-20',
        typedSnapshot: { values: { stations_checked: 6, bait_consumption: 'Moderate' } },
      },
      currentTypedSnapshot: {
        type: 'rodent_bait_station',
        values: { stations_checked: 6, bait_consumption: 'None' },
      },
    });
    expect(stationRes.title).toBe('Visit-to-Visit Progress');
    expect(stationRes.lines).toEqual([
      'Last visit (Nov 20): 6 exterior stations checked, moderate exterior bait consumption.',
      'Today: 6 exterior stations checked, no exterior bait consumption.',
    ]);

    const trapRes = buildVisitContinuity({
      serviceLine: 'rodent',
      priorVisit: {
        serviceDate: '2026-11-20',
        typedSnapshot: { values: { trap_visit_type: 'Follow-up check', traps_checked: 6, captures: 1 } },
      },
      currentTypedSnapshot: {
        type: 'rodent_trapping',
        values: { trap_visit_type: 'Follow-up check', traps_checked: 6, captures: 0 },
      },
    });
    expect(trapRes.lines).toEqual([
      'Last visit (Nov 20): 6 traps checked, 1 capture.',
      'Today: 6 traps checked, 0 captures.',
    ]);

    // Initial setup stores traps set in traps_checked and must not report "checked, 0 captures".
    const fromSetup = buildVisitContinuity({
      serviceLine: 'rodent',
      priorVisit: {
        serviceDate: '2026-11-10',
        typedSnapshot: { values: { trap_visit_type: 'Initial setup', traps_checked: 6, captures: 0 } },
      },
      currentTypedSnapshot: {
        type: 'rodent_trapping',
        values: { trap_visit_type: 'Follow-up check', traps_checked: 6, captures: 2 },
      },
    });
    expect(fromSetup.lines).toEqual([
      'Last visit (Nov 10): 6 traps set (initial setup).',
      'Today: 6 traps checked, 2 captures.',
    ]);
  });

  test('Non-assessment Lawn continuity prints only prior treatment categories — never product names or old scores', () => {
    const res = buildVisitContinuity({
      serviceLine: 'lawn',
      hasLawnAssessment: false,
      priorVisit: {
        serviceDate: '2026-11-10',
        structuredNotes: {},
        products: [
          { product_name: 'LESCO 24-0-11 Fertilizer', product_category: 'fertilizer', active_ingredient: 'nitrogen' },
          { product_name: 'Pendulum AquaCap', product_category: 'herbicide', active_ingredient: 'pendimethalin' },
          { product_name: 'SpeedZone Southern', product_category: 'herbicide', active_ingredient: 'dicamba' },
          { product_name: 'Primo Maxx', product_category: 'pgr', active_ingredient: 'trinexapac-ethyl' },
        ],
      },
    });

    expect(res).not.toBeNull();
    expect(res.title).toBe('Prior Lawn Treatment');
    expect(res.lines).toEqual(['Last lawn visit (Nov 10): applied fertilizer, weed prevention, and weed control.']);
    expect(res.footnote).toContain('Turf scores appear only on visits with a scored assessment');
    expect(res.lines[0]).not.toMatch(/LESCO|Pendulum|SpeedZone|Primo|24-0-11|pendimethalin|dicamba|trinexapac/i);

    // Authoritative lawnAssessmentId memory entry wins; superseded assessment entries are ignored.
    const authRes = buildVisitContinuity({
      serviceLine: 'lawn',
      hasLawnAssessment: false,
      priorVisit: {
        serviceDate: '2026-11-10',
        structuredNotes: {
          lawnAssessmentId: 'la-active',
          lawnVisitMemory: {
            'la-superseded': { v: VISIT_MEMORY_VERSION, assessmentId: 'la-superseded', applied: [{ kind: 'fungicide' }] },
            'la-active': { v: VISIT_MEMORY_VERSION, assessmentId: 'la-active', applied: [{ kind: 'fertilizer' }] },
          },
        },
        products: [],
      },
    });
    expect(authRes.lines).toEqual(['Last lawn visit (Nov 10): applied fertilizer.']);
  });

  test('Assessed lawn visit does not emit duplicate non-assessment lawn continuity', () => {
    const res = buildVisitContinuity({
      serviceLine: 'lawn',
      hasLawnAssessment: true,
      priorVisit: {
        serviceDate: '2026-11-10',
        products: [{ product_name: 'Celsius WG', product_category: 'herbicide' }],
      },
    });
    expect(res).toBeNull();
  });
});

describe('report-relevance-context — property scoping, freeze & read-time defense', () => {
  function makeMockKnex({ candidates = [], findings = [], products = [], properties = {}, updateCount = 1 } = {}) {
    const updates = [];
    const knex = (table) => {
      const state = { table, where: {} };
      const chain = {
        leftJoin: () => chain,
        where: (a, b) => {
          if (typeof a === 'object') Object.assign(state.where, a);
          else state.where[a] = b;
          return chain;
        },
        whereRaw: () => chain,
        whereNot: () => chain,
        modify: (fn) => { fn(chain); return chain; },
        orderBy: () => chain,
        limit: () => chain,
        first: async () => {
          if (table === 'customer_properties') return properties[state.where.id] || null;
          return null;
        },
        select: async (...cols) => {
          if (table === 'service_records as sr') return candidates;
          if (table === 'service_findings') return findings;
          if (table === 'service_products') {
            expect(cols).toContain('product_category');
            expect(cols).not.toContain('category');
            return products;
          }
          return [];
        },
        update: async (payload) => {
          updates.push(payload);
          return updateCount;
        },
      };
      return chain;
    };
    knex.raw = (sql, bindings) => ({ sql, bindings });
    knex._updates = updates;
    return knex;
  }

  const SAMPLE_PROPERTIES = {
    'prop-A': { address_line1: '100 Main St', address_line2: null, city: 'Sarasota', zip: '34236' },
    'prop-B': { address_line1: '200 Oak Ave', address_line2: null, city: 'Bradenton', zip: '34205' },
  };

  test('loadPriorSamePropertyVisit skips other properties, callbacks, suppressed & non-performed rows', async () => {
    const knex = makeMockKnex({
      properties: SAMPLE_PROPERTIES,
      candidates: [
        // Wrong property on multi-property customer
        {
          id: 'rec-other-prop', customer_id: 'cust-1', service_date: '2026-11-28',
          service_line: 'pest', is_callback: false, status: 'completed',
          structured_notes: { visitOutcome: 'completed' }, property_id: 'prop-B',
        },
        // Callback — must be excluded
        {
          id: 'rec-callback', customer_id: 'cust-1', service_date: '2026-11-25',
          service_line: 'pest', is_callback: true, status: 'completed',
          structured_notes: { visitOutcome: 'completed' }, property_id: 'prop-A',
        },
        // Non-performed outcome — must be excluded
        {
          id: 'rec-declined', customer_id: 'cust-1', service_date: '2026-11-22',
          service_line: 'pest', is_callback: false, status: 'completed',
          structured_notes: { visitOutcome: 'customer_declined' }, property_id: 'prop-A',
        },
        // Suppressed typedReportDelivery — must be excluded
        {
          id: 'rec-suppressed-delivery', customer_id: 'cust-1', service_date: '2026-11-21',
          service_line: 'pest', is_callback: false, status: 'completed',
          structured_notes: { visitOutcome: 'completed', typedReportDelivery: 'internal_only' }, property_id: 'prop-A',
        },
        // Suppressed internalOnlyCompletion — must be excluded
        {
          id: 'rec-suppressed', customer_id: 'cust-1', service_date: '2026-11-20',
          service_line: 'pest', is_callback: false, status: 'completed',
          structured_notes: { visitOutcome: 'completed', internalOnlyCompletion: true }, property_id: 'prop-A',
        },
        // Valid matching same-property prior record
        {
          id: 'rec-good', customer_id: 'cust-1', service_date: '2026-11-01',
          service_line: 'pest', is_callback: false, status: 'completed',
          structured_notes: { visitOutcome: 'completed', foundPests: ['Ants'], foundZones: ['Kitchen'] },
          property_id: 'prop-A',
        },
      ],
      findings: [],
      products: [{ product_name: 'Antapex WSG', application_method: 'spot_treatment', product_category: 'insecticide' }],
    });

    const prior = await loadPriorSamePropertyVisit({
      knex,
      service: { id: 'rec-cur', customer_id: 'cust-1', service_date: '2026-12-04' },
      scheduledService: { property_id: 'prop-A' },
      serviceLine: 'pest',
    });

    expect(prior).not.toBeNull();
    expect(prior.id).toBe('rec-good');
  });

  test('loadPriorSamePropertyVisit fails closed when a newer same-line visit cannot be placed to a property', async () => {
    const knex = makeMockKnex({
      properties: SAMPLE_PROPERTIES,
      candidates: [
        {
          id: 'rec-unplaceable', customer_id: 'cust-1', service_date: '2026-11-25',
          service_line: 'pest', is_callback: false, status: 'completed',
          structured_notes: { visitOutcome: 'completed' }, property_id: 'prop-deleted',
        },
        {
          id: 'rec-older', customer_id: 'cust-1', service_date: '2026-11-01',
          service_line: 'pest', is_callback: false, status: 'completed',
          structured_notes: { visitOutcome: 'completed', foundPests: ['Ants'] },
          property_id: 'prop-A',
        },
      ],
    });

    const prior = await loadPriorSamePropertyVisit({
      knex,
      service: { id: 'rec-cur', customer_id: 'cust-1', service_date: '2026-12-04' },
      scheduledService: { property_id: 'prop-A' },
      serviceLine: 'pest',
    });
    expect(prior).toBeNull();
  });

  test('stripLiveOnlyScheduleFields removes lawnFallbackBanner so PDF/static cache stays untouched', () => {
    const payload = { serviceLine: 'lawn', lawnFallbackBanner: { state: 'hold', lines: ['Pause sprinklers.'] } };
    stripLiveOnlyScheduleFields(payload);
    expect(payload.lawnFallbackBanner).toBeUndefined();
  });

  test('buildReportWateringInstruction preserves post-move irrigation guard when lawnAssessment is null', async () => {
    const movedPrefs = {
      customer_id: 'cust-moved',
      irrigation_home_changed_at: '2026-11-20T00:00:00.000Z',
      irrigation_confirmed_fields: [],
      irrigation_run_minutes: 30,
      watering_days: ['Mon', 'Thu'],
      irrigation_system_type: ['rotor'],
    };
    const makePrefsKnex = (prefs) => (table) => ({
      where: () => ({ first: async () => (table === 'property_preferences' ? prefs : null) }),
      whereIn: () => ({ select: async () => [] }),
    });
    const waterInProducts = [{
      product_name: 'Granular Treatment',
      approved_report_product_facts: {
        wateringRule: { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, source: 'default' },
      },
    }];

    const unconfirmed = await buildReportWateringInstruction({
      products: waterInProducts,
      service: { customer_id: 'cust-moved' },
      completionTime: '2026-12-04T15:00:00.000Z',
      lawnAssessment: null,
      knex: makePrefsKnex(movedPrefs),
    });
    const confirmed = await buildReportWateringInstruction({
      products: waterInProducts,
      service: { customer_id: 'cust-moved' },
      completionTime: '2026-12-04T15:00:00.000Z',
      lawnAssessment: null,
      knex: makePrefsKnex({
        ...movedPrefs,
        irrigation_confirmed_fields: ['irrigation_run_minutes', 'watering_days', 'irrigation_system_type'],
      }),
    });
    expect(unconfirmed.lines.join(' ')).toMatch(/spray heads about 15 minutes.*rotors about 40 minutes/i);
    expect(confirmed.lines.join(' ')).toMatch(/Run each zone about 40 minutes/i);
    expect(confirmed.lines.join(' ')).not.toMatch(/spray heads/i);
  });

  test('readFrozenReportRelevance returns null on legacy records and rejects banned copy or access codes', () => {
    expect(readFrozenReportRelevance({})).toBeNull();
    expect(readFrozenReportRelevance(null)).toBeNull();

    const poisoned = {
      reportRelevance: {
        v: REPORT_RELEVANCE_VERSION,
        seasonal: { title: 'This Season', body: 'This treatment is pet-safe and guaranteed.' },
        continuity: { title: 'Since Last Visit', lines: ['Gate code 9912 worked at the door.'] },
      },
    };
    expect(readFrozenReportRelevance(poisoned)).toBeNull();

    // Malformed frozen monthLabel / priorDateLabel fail closed even if body is clean.
    expect(readFrozenReportRelevance({
      reportRelevance: {
        v: REPORT_RELEVANCE_VERSION,
        seasonal: { title: 'This Season', monthLabel: 'Gate code 4471', body: 'Cooler fronts push ants toward foundations.' },
        continuity: { title: 'Since Last Visit', priorDateLabel: 'Code 9912', lines: ['Last visit we checked the perimeter.'] },
      },
    })).toBeNull();

    const valid = {
      reportRelevance: {
        v: REPORT_RELEVANCE_VERSION,
        seasonal: { title: 'This Season in Southwest Florida', monthLabel: 'December', body: 'Cooler fronts push ants toward warm foundations.' },
      },
    };
    expect(readFrozenReportRelevance(valid)).toEqual(valid.reportRelevance);
  });

  test('buildFreezeRelevanceUpdateQuery compiles valid PostgreSQL SQL with no broken ?? jsonb placeholders', () => {
    const pgKnex = createKnex({ client: 'pg' });
    const compiled = buildFreezeRelevanceUpdateQuery(pgKnex, 'rec-sql-1', { v: 1 }).toSQL().toNative();
    expect(compiled.sql).toContain("(COALESCE(structured_notes::jsonb, '{}'::jsonb) -> 'reportRelevance') IS NULL");
    expect(compiled.sql).not.toContain('??');
    expect(compiled.bindings).toEqual([JSON.stringify({ reportRelevance: { v: 1 } }), 'rec-sql-1']);
  });

  test('freezeReportRelevanceForRecord is first-writer-wins and skips already-frozen rows', async () => {
    const knex = makeMockKnex({ candidates: [], findings: [], products: [], updateCount: 1 });

    const skipped = await freezeReportRelevanceForRecord({
      service: {
        id: 'rec-1', customer_id: 'cust-1', service_date: '2026-12-04', service_line: 'pest',
        structured_notes: { visitOutcome: 'completed', reportRelevance: { v: 1, seasonal: { title: 'X', body: 'Y' } } },
      },
      scheduledService: { property_id: 'prop-1' },
      knex,
    });
    expect(skipped).toBeNull();
    expect(knex._updates).toHaveLength(0);

    const written = await freezeReportRelevanceForRecord({
      service: {
        id: 'rec-2', customer_id: 'cust-1', service_date: '2026-12-04', service_line: 'pest',
        structured_notes: { visitOutcome: 'completed' },
      },
      scheduledService: { property_id: 'prop-1' },
      knex,
    });
    expect(written).not.toBeNull();
    expect(written.v).toBe(1);
    expect(written.seasonal.monthLabel).toBe('December');
    expect(knex._updates).toHaveLength(1);
  });
});
