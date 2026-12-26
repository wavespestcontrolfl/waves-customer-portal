'use strict';

const createKnex = require('knex');
const { VISIT_MEMORY_VERSION } = require('../services/service-report/lawn-visit-memory');
const {
  REPORT_RELEVANCE_VERSION,
  HISTORY_PAGE_SIZE,
  MAX_HISTORY_PAGES,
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
const { stripLiveOnlyScheduleFields, buildReportWateringInstruction, readFrozenWateringInstruction, resolveLawnFallbackBanner } = require('../services/service-report/report-data');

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
        if (spec.serviceLine === 'termite') {
          expect(res.body).not.toMatch(/continuous\s+station\s+monitoring|ongoing\s+monitoring|keeps\s+protection\s+active/i);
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
  test('Pest continuity reads real Fast Complete observation rows, pairs each pest with its own zone, and never leaks free text', () => {
    // Proven finding with poisoned detail still yields only closed tokens.
    const res = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-09-18',
        structuredNotes: {},
        rawFindings: [{ category: 'observation', title: 'Activity noted: Ants at lanai. Gate code 4471.', detail: null }],
        provenFindings: [{ title: 'Ant trail along patio; gate code 4471 billed $150', detail: 'secret' }],
        products: [{ application_method: 'perimeter_spray', product_name: 'Taurus SC' }],
      },
      currentStructured: {},
      currentRawFindings: [{ category: 'no_activity', title: 'No activity observed this visit', detail: 'All inspected zones were clear.' }],
      currentProvenFindings: [{ category: 'no_activity', title: 'No activity observed this visit', detail: 'All inspected zones were clear.' }],
    });

    expect(res).not.toBeNull();
    expect(res.title).toBe('Since Your Last Visit (Sep 18)');
    expect(res.lines[0]).toBe('Last visit (Sep 18), ants activity was noted around the patio.');
    expect(res.lines[1]).toBe("Today's visit recorded no active pest activity.");
    expect(res.lines[0]).not.toMatch(/lanai/i);
    expect(res.lines.join(' ')).not.toMatch(/4471|150|gate|taurus|secret/i);

    // Real Fast Complete payload: bare observation row from activityCompletionFields() on BOTH visits.
    const fastRepeated = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [{ category: 'observation', title: 'Activity noted: Fire ants at lanai / patio.', detail: null }],
        provenFindings: [],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [{ category: 'observation', title: 'Activity noted: Fire ants at foundation.', detail: null }],
      currentProvenFindings: [],
    });
    expect(fastRepeated.lines).toEqual([
      'Last visit (Oct 10), fire ants activity was noted around the lanai and patio.',
      'Today we noted fire ants activity again during your service.',
    ]);

    // Poisoned bare observation with extra text fails closed (never leaks raw note text).
    const poisonedBare = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [{ category: 'observation', title: 'Activity noted: Ants at lanai. Gate code 9912.', detail: null }],
        provenFindings: [],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [],
      currentProvenFindings: [],
    });
    expect(poisonedBare).toBeNull();

    // Empty current record never fabricates a follow-up sentence.
    const emptyCur = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-09-18',
        structuredNotes: {},
        rawFindings: [{ category: 'observation', title: 'Activity noted: Ants.', detail: null }],
        provenFindings: [],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [],
      currentProvenFindings: [],
    });
    expect(emptyCur.lines).toEqual(['Last visit (Sep 18), ants activity was noted.']);

    // Negated finding ("no ants in the kitchen") must never become an ant observation.
    const negated = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-09-18',
        structuredNotes: { pestActivityRating: 0 },
        rawFindings: [],
        provenFindings: [{ title: 'No ants in the kitchen', detail: 'Kitchen inspected, zero activity' }],
        products: [],
      },
      currentStructured: { pestActivityRating: 0 },
    });
    expect(negated).toBeNull();
  });

  test('Pest continuity keeps each pest bound to its own finding location and never leaks a 3rd finding zone', () => {
    const thirdZone = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [],
        provenFindings: [
          { title: 'Ant activity observed', detail: 'Treated' },
          { title: 'Spider webbing observed', detail: 'Swept' },
          { title: 'Wasp nest in garage', detail: 'Removed' },
        ],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [],
      currentProvenFindings: [],
    });
    expect(thirdZone.lines).toEqual(['Last visit (Oct 10), ants and spiders activity was noted.']);
    expect(thirdZone.lines[0]).not.toMatch(/garage/i);

    const distinctZones = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [],
        provenFindings: [
          { title: 'Ant trail on lanai', detail: 'Treated' },
          { title: 'Wasp nest under eaves', detail: 'Removed' },
        ],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [],
      currentProvenFindings: [],
    });
    expect(distinctZones.lines).toEqual(['Last visit (Oct 10), ants around the lanai and wasps around the eaves were noted.']);

    // Advisory-only finding ("Monitor the garage for ants") must NOT become a confirmed pest sighting.
    const advisoryOnly = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [],
        provenFindings: [{ category: 'observation', title: 'Monitor the garage for ants', detail: 'Keep door sweeps sealed' }],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [],
      currentProvenFindings: [],
    });
    expect(advisoryOnly).toBeNull();

    // Ambiguous multi-pest free-text finding ("Ant trail in kitchen, wasp nest in garage") is omitted rather than misassigned.
    const multiZone = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [],
        provenFindings: [{ category: 'observation', title: 'Ant trail in kitchen, wasp nest in garage', detail: 'Treated both' }],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [],
      currentProvenFindings: [],
    });
    expect(multiZone).toBeNull();

    // Partial no_activity row alongside an unrecognized pest finding (fleas) never claims whole-visit all-clear.
    const partialClear = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [{ category: 'observation', title: 'Activity noted: Ants.', detail: null }],
        provenFindings: [],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [
        { category: 'no_activity', title: 'Garage clear' },
        { category: 'observation', title: 'Flea activity observed in living room', detail: 'Treated' },
      ],
      currentProvenFindings: [],
    });
    expect(partialClear.lines).toEqual(['Last visit (Oct 10), ants activity was noted.']);

    // Fire ants in a proven finding match only "fire ants" (not also generic "ants"), leaving slot 2 for wasps.
    const fireAntsPlusWasp = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [],
        provenFindings: [
          { category: 'observation', title: 'Fire ants activity observed', detail: 'Treated mounds' },
          { category: 'observation', title: 'Wasp nest observed', detail: 'Removed' },
        ],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [{ category: 'observation', title: 'Activity noted: Ants.', detail: null }],
      currentProvenFindings: [],
    });
    expect(fireAntsPlusWasp.lines).toEqual(['Last visit (Oct 10), fire ants and wasps activity was noted.']);

    // Raw no_activity dropped by provenFindingRows (e.g., on a tech-authored reportNote) does not print an all-clear.
    const suppressedClear = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [{ category: 'observation', title: 'Activity noted: Ants.', detail: null }],
        provenFindings: [],
        products: [],
      },
      currentStructured: { reportNote: { text: 'Checked everything.' } },
      currentRawFindings: [{ category: 'no_activity', title: 'No activity observed this visit' }],
      currentProvenFindings: [],
    });
    expect(suppressedClear.lines).toEqual(['Last visit (Oct 10), ants activity was noted.']);

    // Failed current-findings read withholds the all-clear sentence even when pestActivityRating is 0.
    const unreadableCur = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [{ category: 'observation', title: 'Activity noted: Ants.', detail: null }],
        provenFindings: [],
        products: [],
      },
      currentStructured: { pestActivityRating: 0 },
      currentFindingsUnavailable: true,
    });
    expect(unreadableCur.lines).toEqual(['Last visit (Oct 10), ants activity was noted.']);
    // Area-specific no_activity ("Garage clear") never becomes a whole-visit all-clear.
    const garageClear = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [{ category: 'observation', title: 'Activity noted: Ants.', detail: null }],
        provenFindings: [],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [{ category: 'no_activity', title: 'Garage clear', detail: 'Garage inspected.' }],
      currentProvenFindings: [{ category: 'no_activity', title: 'Garage clear', detail: 'Garage inspected.' }],
    });
    expect(garageClear.lines).toEqual(['Last visit (Oct 10), ants activity was noted.']);

    // Detail advisory ("Monitor the garage for spiders") never leaks onto a title-only ant finding.
    const titleOnly = buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [],
        provenFindings: [{ category: 'observation', title: 'Ant trail observed', detail: 'Monitor the garage for spiders' }],
        products: [],
      },
      currentStructured: {},
      currentRawFindings: [],
      currentProvenFindings: [],
    });
    expect(titleOnly.lines).toEqual(['Last visit (Oct 10), ants activity was noted.']);

    // Qualified/uncertain or historical titles never become confirmed observations.
    expect(buildVisitContinuity({
      serviceLine: 'pest',
      priorVisit: {
        serviceDate: '2026-10-10',
        structuredNotes: {},
        rawFindings: [],
        provenFindings: [{ category: 'observation', title: 'Possible ant activity in garage', detail: 'Needs check' }],
        products: [],
      },
      currentStructured: {},
    })).toBeNull();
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

    // The visit before put the stations in: it checked none.
    expect(buildVisitContinuity({
      serviceLine: 'rodent',
      priorVisit: { serviceDate: '2026-11-20', typedSnapshot: { installed: true, values: { stations_checked: 6, bait_consumption: 'None' } } },
      currentTypedSnapshot: { type: 'rodent_bait_station', values: { stations_checked: 6, bait_consumption: 'Light' } },
    }).lines).toEqual(['Last visit (Nov 20): 6 exterior stations installed.', 'Today: 6 exterior stations checked, light exterior bait consumption.']);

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
    expect(res.footnote).toBe('Shown from your prior visit record.');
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
  function makeMockKnex({ candidates = [], findings = [], products = [], properties = {}, serviceDataById = {}, updateCount = 1 } = {}) {
    const updates = [];
    const queries = [];
    const knex = (table) => {
      const state = { table, where: {}, limit: null, offset: 0 };
      queries.push(table);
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
        limit: (n) => { state.limit = n; return chain; },
        offset: (n) => { state.offset = n; return chain; },
        first: async () => {
          if (table === 'customer_properties') return properties[state.where.id] || null;
          if (table === 'service_records') return serviceDataById[state.where.id] || null;
          return null;
        },
        select: async (...cols) => {
          if (table === 'service_records as sr') {
            expect(cols).not.toContain('sr.service_data');
            const start = state.offset || 0;
            return state.limit != null ? candidates.slice(start, start + state.limit) : candidates;
          }
          if (table === 'service_findings') {
            expect(cols).toContain('recommendation');
            return findings;
          }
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
    knex._queries = queries;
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

    // Even on the SAME calendar day, a newer unresolved visit fails closed before an older match.
    const sameDayKnex = makeMockKnex({
      properties: SAMPLE_PROPERTIES,
      candidates: [
        {
          id: 'rec-same-day-unresolved', customer_id: 'cust-1', service_date: '2026-11-25',
          service_line: 'pest', is_callback: false, status: 'completed',
          structured_notes: { visitOutcome: 'completed' }, property_id: 'prop-deleted',
        },
        {
          id: 'rec-same-day-older-match', customer_id: 'cust-1', service_date: '2026-11-25',
          service_line: 'pest', is_callback: false, status: 'completed',
          structured_notes: { visitOutcome: 'completed' }, property_id: 'prop-A',
        },
      ],
    });
    expect(await loadPriorSamePropertyVisit({
      knex: sameDayKnex,
      service: { id: 'rec-cur', customer_id: 'cust-1', service_date: '2026-12-04' },
      scheduledService: { property_id: 'prop-A' },
      serviceLine: 'pest',
    })).toBeNull();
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

  test('resolveLawnFallbackBanner uses generic watering guidance for a secondary home and confirmed runtimes only on the primary home', async () => {
    const prevGate = process.env.GATE_LAWN_WATERING_RULE;
    process.env.GATE_LAWN_WATERING_RULE = 'true';
    try {
      const makeMultiHomeKnex = (scheduledRow) => (table) => ({
        where: (w) => ({
          first: async () => {
            if (table === 'customers') {
              return { address_line1: '100 Main St', address_line2: null, city: 'Sarasota', zip: '34236', has_multi_home: true };
            }
            if (table === 'scheduled_services') return scheduledRow;
            if (table === 'customer_properties') return SAMPLE_PROPERTIES[w.id] || null;
            if (table === 'property_preferences') {
              return { customer_id: 'cust-1', irrigation_run_minutes: 30, watering_days: ['Mon', 'Thu'], irrigation_system_type: ['rotor'] };
            }
            return null;
          },
        }),
        whereIn: () => ({ select: async () => [] }),
      });
      const waterInProducts = [{
        product_name: 'Granular Treatment',
        approved_report_product_facts: {
          wateringRule: { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, source: 'default' },
        },
      }];

      const secondaryOut = {};
      await resolveLawnFallbackBanner({
        serviceLine: 'lawn', lawnAssessment: null, reportV2: null,
        products: waterInProducts, productsLoadFailed: false, structured: {},
        service: { customer_id: 'cust-1', scheduled_service_id: 'ss-secondary' },
        completionTime: '2026-12-04T15:00:00.000Z', lawnClosedLate: false,
        opts: { wateringInstructionOut: secondaryOut },
        knex: makeMultiHomeKnex({ property_id: 'prop-B' }),
      });
      expect(secondaryOut.fallbackInstruction.lines.join(' ')).toMatch(/about ¼ inch/i);
      expect(secondaryOut.fallbackInstruction.lines.join(' ')).not.toMatch(/40 minutes|Run each zone/i);

      const primaryOut = {};
      await resolveLawnFallbackBanner({
        serviceLine: 'lawn', lawnAssessment: null, reportV2: null,
        products: waterInProducts, productsLoadFailed: false, structured: {},
        service: { customer_id: 'cust-1', scheduled_service_id: 'ss-primary' },
        completionTime: '2026-12-04T15:00:00.000Z', lawnClosedLate: false,
        opts: { wateringInstructionOut: primaryOut },
        knex: makeMultiHomeKnex({ property_id: 'prop-A' }),
      });
      expect(primaryOut.fallbackInstruction.lines.join(' ')).toMatch(/Run each zone about 40 minutes/i);
      expect(primaryOut.fallbackInstruction.lines.join(' ')).not.toMatch(/spray heads/i);
      // Secondary home whose reportIdentitySnapshot carries the customer's primary address STILL resolves scheduled_services first and stays generic.
      const conflictingOut = {};
      await resolveLawnFallbackBanner({
        serviceLine: 'lawn', lawnAssessment: null, reportV2: null,
        products: waterInProducts, productsLoadFailed: false, structured: {},
        service: {
          customer_id: 'cust-1', scheduled_service_id: 'ss-secondary',
          service_data: { reportIdentitySnapshot: { address: { line1: '100 Main St', city: 'Sarasota', zip: '34236' } } },
        },
        completionTime: '2026-12-04T15:00:00.000Z', lawnClosedLate: false,
        opts: { wateringInstructionOut: conflictingOut },
        knex: makeMultiHomeKnex({ property_id: 'prop-B' }),
      });
      expect(conflictingOut.fallbackInstruction.lines.join(' ')).toMatch(/about ¼ inch/i);
      expect(conflictingOut.fallbackInstruction.lines.join(' ')).not.toMatch(/40 minutes|Run each zone/i);

      // Unfrozen live fallback stays amount-only (no generic spray-head/rotor minutes).
      const liveUnfrozen = await resolveLawnFallbackBanner({
        serviceLine: 'lawn', lawnAssessment: null, reportV2: null,
        products: waterInProducts, productsLoadFailed: false, structured: {},
        service: { customer_id: 'cust-1' },
        completionTime: '2026-12-04T15:00:00.000Z', lawnClosedLate: false,
        opts: { mode: 'live' },
        knex: makeMultiHomeKnex(null),
      });
      expect(liveUnfrozen.lawnFallbackBanner.lines.join(' ')).toMatch(/about ¼ inch/i);
      expect(liveUnfrozen.lawnFallbackBanner.lines.join(' ')).not.toMatch(/spray heads|rotors about/i);

      // Default readFrozenWateringInstruction (used by PDF cache key helpers) ignores reportRelevance.wateringInstruction; live fallback replays it.
      const fallbackOnly = { reportRelevance: { v: 1, wateringInstruction: primaryOut.fallbackInstruction } };
      expect(readFrozenWateringInstruction(fallbackOnly)).toBeNull();
      const liveReplayed = await resolveLawnFallbackBanner({
        serviceLine: 'lawn', lawnAssessment: null, reportV2: null,
        products: [], productsLoadFailed: false, structured: fallbackOnly,
        service: { customer_id: 'cust-1' },
        completionTime: '2026-12-04T15:00:00.000Z', lawnClosedLate: false,
        opts: { mode: 'live' }, knex: makeMultiHomeKnex(null),
      });
      expect(liveReplayed.lawnFallbackBanner.lines.join(' ')).toMatch(/Run each zone about 40 minutes/i);
      // Poisoned frozen fallback watering copy (including forecast.line) fails the customer-copy screen and falls back safely.
      const poisonedFallback = {
        reportRelevance: {
          v: 1,
          wateringInstruction: { ...primaryOut.fallbackInstruction, forecast: { line: 'Gate code 9912 forecast clear.' } },
        },
      };
      const livePoisoned = await resolveLawnFallbackBanner({
        serviceLine: 'lawn', lawnAssessment: null, reportV2: null,
        products: waterInProducts, productsLoadFailed: false, structured: poisonedFallback,
        service: { customer_id: 'cust-1' },
        completionTime: '2026-12-04T15:00:00.000Z', lawnClosedLate: false,
        opts: { mode: 'live' }, knex: makeMultiHomeKnex(null),
      });
      expect(livePoisoned.lawnFallbackBanner.lines.join(' ')).not.toMatch(/9912|40 minutes/i);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_LAWN_WATERING_RULE;
      else process.env.GATE_LAWN_WATERING_RULE = prevGate;
    }
  });

  test('freezeReportRelevanceForRecord skips history/findings lookups for assessed lawn and mosquito, and paginates bounded history', async () => {
    const assessedKnex = makeMockKnex({ properties: SAMPLE_PROPERTIES });
    const assessedRes = await freezeReportRelevanceForRecord({
      service: {
        id: 'rec-lawn-assessed', customer_id: 'cust-1', service_date: '2026-12-04', service_line: 'lawn',
        structured_notes: { visitOutcome: 'completed', lawnAssessmentId: 'la-1' },
      },
      scheduledService: { property_id: 'prop-A' },
      knex: assessedKnex,
    });
    expect(assessedRes).toBeNull();
    expect(assessedKnex._queries).toEqual([]);

    const mosquitoKnex = makeMockKnex({ properties: SAMPLE_PROPERTIES });
    const mosquitoRes = await freezeReportRelevanceForRecord({
      service: {
        id: 'rec-mosq', customer_id: 'cust-1', service_date: '2026-12-04', service_line: 'mosquito',
        structured_notes: { visitOutcome: 'completed' },
      },
      scheduledService: { property_id: 'prop-A' },
      knex: mosquitoKnex,
    });
    expect(mosquitoRes).toBeNull();
    expect(mosquitoKnex._queries).toEqual([]);

    // Bounded pagination finds a same-property match past page 0 without loading sr.service_data on scanned pages.
    const filler = Array.from({ length: HISTORY_PAGE_SIZE + 5 }, (_, i) => ({
      id: `rec-other-${i}`, customer_id: 'cust-1', service_date: `2026-10-${String(30 - (i % 28)).padStart(2, '0')}`,
      service_line: 'pest', is_callback: false, status: 'completed',
      structured_notes: { visitOutcome: 'completed' }, property_id: 'prop-B',
    }));
    filler.push({
      id: 'rec-page2-match', customer_id: 'cust-1', service_date: '2026-09-01',
      service_line: 'pest', is_callback: false, status: 'completed',
      structured_notes: { visitOutcome: 'completed' }, property_id: 'prop-A',
    });
    const pagedKnex = makeMockKnex({ properties: SAMPLE_PROPERTIES, candidates: filler, findings: [{ category: 'observation', title: 'Activity noted: Ants.', detail: null }] });
    const found = await loadPriorSamePropertyVisit({
      knex: pagedKnex,
      service: { id: 'rec-cur', customer_id: 'cust-1', service_date: '2026-12-04' },
      scheduledService: { property_id: 'prop-A' },
      serviceLine: 'pest',
    });
    expect(found?.id).toBe('rec-page2-match');
    expect(pagedKnex._queries.filter((t) => t === 'service_records as sr')).toHaveLength(2);

    // Exceeding MAX_HISTORY_PAGES stops bounded scanning and fails closed.
    const overflow = Array.from({ length: (HISTORY_PAGE_SIZE * MAX_HISTORY_PAGES) + 5 }, (_, i) => ({
      id: `rec-ovf-${i}`, customer_id: 'cust-1', service_date: '2026-09-01',
      service_line: 'pest', is_callback: false, status: 'completed',
      structured_notes: { visitOutcome: 'completed' }, property_id: 'prop-B',
    }));
    const overflowKnex = makeMockKnex({ properties: SAMPLE_PROPERTIES, candidates: overflow });
    const capped = await loadPriorSamePropertyVisit({
      knex: overflowKnex,
      service: { id: 'rec-cur', customer_id: 'cust-1', service_date: '2026-12-04' },
      scheduledService: { property_id: 'prop-A' },
      serviceLine: 'pest',
    });
    expect(capped).toBeNull();
    expect(overflowKnex._queries.filter((t) => t === 'service_records as sr')).toHaveLength(MAX_HISTORY_PAGES);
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
