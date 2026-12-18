'use strict';

jest.mock('../models/db', () => {
  const fn = () => { throw new Error('global db must not be used — knex is passed explicitly'); };
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));

const {
  lawnPreSprayBriefForVisit,
  buildPreSprayPhotoBrief,
  consecutiveGroup11Dates,
  parseWateringDays,
  hasUnnegatedFungicideMention,
  formatBaseMixSummary,
} = require('../services/lawn-prespray-brief');
const { deterministicVisitFacts } = require('../services/previsit-brief');

function makeFakeKnex({
  fungicideRows = [],
  celsiusRows = [],
  propertyRow = null,
  customerProperties = [],
  overrideRow = null,
  recentVisits = [],
  recentProducts = [],
  prefsRow = null,
  assessmentRow = null,
  runRow = null,
  throws = {},
} = {}) {
  const knex = (table) => {
    const q = {
      _table: table,
      _joined: false,
    };
    const chain = () => q;
    for (const m of ['where', 'whereIn', 'whereNotIn', 'whereNull', 'orderBy', 'offset', 'limit', 'modify', 'leftJoin', 'join', 'forShare']) {
      q[m] = (...args) => {
        if (m === 'join') q._joined = true;
        if (m === 'modify' && typeof args[0] === 'function') args[0](q);
        return chain();
      };
    }
    q.whereRaw = chain;
    q.select = async () => {
      if (throws[table]) throw new Error(`${table} outage`);
      if (table === 'service_products as sp') {
        return q._joined ? fungicideRows : recentProducts;
      }
      if (table === 'property_application_history as pah') return celsiusRows;
      if (table === 'scheduled_services as ss') return recentVisits;
      if (table === 'customer_properties') return customerProperties;
      return [];
    };
    q.first = async () => {
      if (throws[table]) throw new Error(`${table} outage`);
      if (table === 'customer_properties') return propertyRow;
      if (table === 'property_preferences') return prefsRow;
      if (table === 'property_preference_overrides') return overrideRow;
      if (table === 'lawn_assessments') return assessmentRow;
      if (table === 'lawn_assessment_runs') return runRow;
      return undefined;
    };
    return q;
  };
  knex.raw = (sql) => sql;
  return knex;
}

const LAWN_SVC = {
  id: 'svc-lawn-1',
  customer_id: 'cust-1',
  property_id: 'prop-1',
  service_type: 'Lawn Care Treatment',
  scheduled_date: '2026-12-10',
};

describe('lawn-prespray-brief pure helpers', () => {
  test('consecutiveGroup11Dates catches 2 back-to-back Group 11 apps and resets on Group 7 rotation', () => {
    const twoInARow = [
      { service_record_id: 'r2', service_date: '2026-10-20', service_line: 'lawn', product_name: 'Headway', catalog_group: '3 + 11', treated_property_id: 'prop-1' },
      { service_record_id: 'r1', service_date: '2026-09-18', service_line: 'lawn', product_name: 'Artavia', catalog_group: '11', treated_property_id: 'prop-1' },
    ];
    expect(consecutiveGroup11Dates(twoInARow, { propertyId: 'prop-1', visitDay: '2026-11-20' })).toEqual(['2026-10-20', '2026-09-18']);

    const rotated = [
      { service_record_id: 'r3', service_date: '2026-11-05', service_line: 'lawn', product_name: 'Velista', catalog_group: '7', treated_property_id: 'prop-1' },
      ...twoInARow,
    ];
    expect(consecutiveGroup11Dates(rotated, { propertyId: 'prop-1', visitDay: '2026-12-05' })).toEqual([]);

    const treeShrubDoesNotBreak = [
      { service_record_id: 'r3', service_date: '2026-11-05', service_line: 'tree_shrub', product_name: 'Velista', catalog_group: '7', treated_property_id: 'prop-1' },
      ...twoInARow,
    ];
    expect(consecutiveGroup11Dates(treeShrubDoesNotBreak, { propertyId: 'prop-1', visitDay: '2026-12-05' })).toEqual(['2026-10-20', '2026-09-18']);
  });

  test('consecutiveGroup11Dates ignores apps older than 120 days', () => {
    const stale = [
      { service_record_id: 'r2', service_date: '2026-10-20', service_line: 'lawn', product_name: 'Artavia', catalog_group: '11', treated_property_id: 'prop-1' },
      { service_record_id: 'r1', service_date: '2026-05-01', service_line: 'lawn', product_name: 'Artavia', catalog_group: '11', treated_property_id: 'prop-1' },
    ];
    expect(consecutiveGroup11Dates(stale, { propertyId: 'prop-1', visitDay: '2026-11-20' })).toEqual(['2026-10-20']);
  });

  test('parseWateringDays handles JSON strings, arrays, comma strings, and deduplicates', () => {
    expect(parseWateringDays('["Mon","Wed","Fri","Mon"]')).toEqual(['Mon', 'Wed', 'Fri']);
    expect(parseWateringDays(['Tue', 'Thu', 'Sat'])).toEqual(['Tue', 'Thu', 'Sat']);
    expect(parseWateringDays('Mon/Wed/Fri/Sun')).toEqual(['Mon', 'Wed', 'Fri', 'Sun']);
    expect(parseWateringDays('')).toEqual([]);
  });

  test('hasUnnegatedFungicideMention catches affirmative mentions and ignores negations', () => {
    expect(hasUnnegatedFungicideMention('Sprayed Artavia fungicide on front patch.')).toBe(true);
    expect(hasUnnegatedFungicideMention('Customer applied Scotts Disease Ex last week')).toBe(true);
    expect(hasUnnegatedFungicideMention('No fungicide needed today.')).toBe(false);
    expect(hasUnnegatedFungicideMention('Did not spray Artavia because lawn looked clean.')).toBe(false);
    expect(hasUnnegatedFungicideMention('Fungicide not needed; mowed clean.')).toBe(false);
    expect(hasUnnegatedFungicideMention('Held Velista on this visit.')).toBe(false);
  });

  test('formatBaseMixSummary builds 1-line summary and surfaces held-product notice', () => {
    const out = formatBaseMixSummary({
      available: true,
      window: { title: 'December — Winter Stabilization' },
      products: [{ name: '0-0-7 Sulfate of Potash' }, { name: 'Humic DG' }],
      held_products: [{ name: '16-0-8', message: 'Nitrogen held for December Large Patch protection.' }],
    });
    expect(out.summary).toBe('Base mix (December — Winter Stabilization): 0-0-7 Sulfate of Potash, Humic DG · Held: 16-0-8');
    expect(out.holdAlerts).toEqual([{ code: 'base_mix_hold', severity: 'info', text: 'Nitrogen held for December Large Patch protection.' }]);
  });
});

describe('lawnPreSprayBriefForVisit end-to-end checks', () => {
  test('returns null for non-lawn visits without querying the database', async () => {
    const throwingKnex = () => { throw new Error('should not query'); };
    const result = await lawnPreSprayBriefForVisit(
      { ...LAWN_SVC, service_type: 'Quarterly Pest Control' },
      { knex: throwingKnex, prefs: { watering_days: '["Mon","Tue","Wed","Thu"]' } },
    );
    expect(result).toBeNull();
  });

  test('high-pressure turf scenario fires base mix, Group 11 rotation, Celsius cap, overwatering, reclaimed water, and unlogged re-service + fungicide-note alerts', async () => {
    const knex = makeFakeKnex({
      fungicideRows: [
        { service_record_id: 'rec-2', service_date: '2026-10-26', service_line: 'lawn', product_name: 'Artavia 2 SC', catalog_group: '11', treated_property_id: 'prop-1' },
        { service_record_id: 'rec-1', service_date: '2026-09-20', service_line: 'lawn', product_name: 'Headway', catalog_group: '3 + 11', treated_property_id: 'prop-1' },
      ],
      celsiusRows: [
        { property_id: 'prop-1', visit_property_id: 'prop-1' },
        { property_id: 'prop-1', visit_property_id: 'prop-1' },
      ],
      propertyRow: { reclaimed_water: true, reclaimed_water_source: 'office', active: true, address_key: '123-palm', customer_id: 'cust-1' },
      recentVisits: [
        {
          visit_id: 'ss-reservice',
          service_type: 'Lawn Care Re-Service',
          scheduled_date: '2026-11-21',
          visit_notes: 'Re-treated front yellowing area',
          is_callback: true,
          service_record_id: null,
          technician_notes: null,
        },
        {
          visit_id: 'ss-note-only',
          service_type: 'Lawn Care Treatment',
          scheduled_date: '2026-11-10',
          visit_notes: null,
          is_callback: false,
          service_record_id: 'rec-note-only',
          technician_notes: 'Spot sprayed fungicide on back edge',
        },
      ],
      recentProducts: [
        { service_record_id: 'rec-note-only', product_name: 'Humic DG', product_category: 'fertilizer', catalog_category: 'fertilizer' },
      ],
    });

    const brief = await lawnPreSprayBriefForVisit(LAWN_SVC, {
      knex,
      prefs: { watering_days: ['Mon', 'Wed', 'Fri', 'Sun'], irrigation_system: true },
      loadWindowGuidance: async () => ({
        available: true,
        window: { title: 'December — Winter Stabilization' },
        products: [{ name: '0-0-7 Sulfate of Potash' }, { name: 'Humic DG' }],
        held_products: [],
      }),
    });

    expect(brief.heading).toBe('Pre-spray checks');
    expect(brief.summary).toBe('Base mix (December — Winter Stabilization): 0-0-7 Sulfate of Potash, Humic DG');
    const codes = brief.alerts.map((a) => a.code);
    expect(codes).toEqual([
      'group11_rotation',
      'celsius_annual_cap',
      'unlogged_recent_reservice',
      'unlogged_fungicide_note',
      'overwatering',
      'reclaimed_water',
    ]);
    expect(brief.alerts.find((a) => a.code === 'group11_rotation').text).toMatch(/Velista \(Group 7\)/);
    expect(brief.alerts.find((a) => a.code === 'celsius_annual_cap').text).toMatch(/2\/2.*Blindside/);
    expect(brief.alerts.find((a) => a.code === 'unlogged_recent_reservice').text).toMatch(/2026-11-21.*no logged products/);
    expect(brief.alerts.find((a) => a.code === 'unlogged_fungicide_note').text).toMatch(/2026-11-10.*mentions fungicide/);
    expect(brief.alerts.find((a) => a.code === 'overwatering').text).toMatch(/4 days\/wk \(Mon\/Wed\/Fri\/Sun\)/);
    expect(brief.alerts.find((a) => a.code === 'reclaimed_water').text).toMatch(/Reclaimed water.*cut in half/);
  });

  test('fires Velista successive rotation alert after 2 consecutive Group 7 applications', async () => {
    const knex = makeFakeKnex({
      fungicideRows: [
        { service_record_id: 'r2', service_date: '2026-11-15', service_line: 'lawn', product_name: 'Velista', recorded_epa: '100-1534', catalog_group: '7', treated_property_id: 'prop-1' },
        { service_record_id: 'r1', service_date: '2026-10-15', service_line: 'lawn', product_name: 'Velista', recorded_epa: '100-1534', catalog_group: '7', treated_property_id: 'prop-1' },
      ],
    });
    const brief = await lawnPreSprayBriefForVisit(LAWN_SVC, { knex });
    expect(brief.alerts.map((a) => a.code)).toEqual(['successive_fungicide_rotation']);
    expect(brief.alerts[0].text).toMatch(/Velista \(Group 7\).*2026-10-15, 2026-11-15/);
  });

  test('skips monthly base mix on a Lawn Care Re-Service while keeping safety alerts', async () => {
    const loadWindowGuidance = jest.fn(async () => ({
      available: true,
      window: { title: 'December' },
      products: [{ name: '0-0-7 Sulfate of Potash' }],
      held_products: [],
    }));
    const knex = makeFakeKnex();
    const brief = await lawnPreSprayBriefForVisit(
      { ...LAWN_SVC, service_type: 'Lawn Care Re-Service', is_callback: true },
      { knex, prefs: { watering_days: ['Mon', 'Wed', 'Fri'] }, loadWindowGuidance },
    );
    expect(loadWindowGuidance).not.toHaveBeenCalled();
    expect(brief.summary).toBeUndefined();
    expect(brief.alerts.map((a) => a.code)).toEqual(['overwatering']);
  });

  test('does not flag overwatering when irrigation_system is false or watering is <= 2 days/wk', async () => {
    const knex = makeFakeKnex();
    expect(await lawnPreSprayBriefForVisit(LAWN_SVC, { knex, prefs: { watering_days: ['Mon', 'Thu'] } })).toBeNull();
    expect(await lawnPreSprayBriefForVisit(LAWN_SVC, { knex, prefs: { irrigation_system: false, watering_days: ['Mon', 'Wed', 'Fri'] } })).toBeNull();
  });

  test('suppresses watering-reduction advice while new or partial sod is still establishing, and resumes once rooted', async () => {
    const knex = makeFakeKnex();
    const establishingWhole = {
      watering_days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
      irrigation_system: true,
      sod_laid_on: '2026-11-25',
      sod_covers: 'whole',
      sod_rooted_on: null,
    };
    expect(await lawnPreSprayBriefForVisit(LAWN_SVC, { knex, prefs: establishingWhole })).toBeNull();

    const establishingPartial = {
      ...establishingWhole,
      sod_laid_on: '2026-10-01',
      sod_covers: 'part',
      sod_area: 'Front right edge',
      sod_rooted_on: null,
    };
    expect(await lawnPreSprayBriefForVisit(LAWN_SVC, { knex, prefs: establishingPartial })).toBeNull();

    const rooted = {
      ...establishingWhole,
      sod_laid_on: '2026-10-01',
      sod_rooted_on: '2026-11-15',
    };
    const brief = await lawnPreSprayBriefForVisit(LAWN_SVC, { knex, prefs: rooted });
    expect(brief?.alerts.map((a) => a.code)).toEqual(['overwatering']);
  });

  test('does not recommend Blindside for Apr-Oct Celsius cap visits', async () => {
    const knex = makeFakeKnex({
      celsiusRows: [
        { property_id: 'prop-1', visit_property_id: 'prop-1' },
        { property_id: 'prop-1', visit_property_id: 'prop-1' },
      ],
    });
    const summer = await lawnPreSprayBriefForVisit(
      { ...LAWN_SVC, scheduled_date: '2026-07-15' },
      { knex },
    );
    expect(summer.alerts[0].code).toBe('celsius_annual_cap');
    expect(summer.alerts[0].text).toMatch(/Apr–Oct protocol holds weed spraying.*do not substitute Blindside/);
  });

  test('resolves secondary-home irrigation overrides via readEffectivePreferences', async () => {
    const primaryId = '11111111-1111-4111-8111-111111111111';
    const secondaryId = '22222222-2222-4222-8222-222222222222';
    const homes = [
      { id: primaryId, is_primary: true },
      { id: secondaryId, is_primary: false },
    ];
    const secondarySafeKnex = makeFakeKnex({
      customerProperties: homes,
      prefsRow: { customer_id: 'cust-1', watering_days: ['Mon', 'Wed', 'Fri', 'Sun'], irrigation_system: true },
      overrideRow: { overrides: { watering_days: ['Tue', 'Fri'] } },
    });
    expect(await lawnPreSprayBriefForVisit(
      { ...LAWN_SVC, property_id: secondaryId },
      { knex: secondarySafeKnex, prefs: { watering_days: ['Mon', 'Wed', 'Fri', 'Sun'], irrigation_system: true } },
    )).toBeNull();

    const secondaryOverwaterKnex = makeFakeKnex({
      customerProperties: homes,
      prefsRow: { customer_id: 'cust-1', watering_days: ['Mon', 'Thu'], irrigation_system: true },
      overrideRow: { overrides: { watering_days: ['Mon', 'Tue', 'Thu', 'Sat'] } },
    });
    const brief = await lawnPreSprayBriefForVisit(
      { ...LAWN_SVC, property_id: secondaryId },
      { knex: secondaryOverwaterKnex, prefs: { watering_days: ['Mon', 'Thu'], irrigation_system: true } },
    );
    expect(brief?.alerts.map((a) => a.code)).toEqual(['overwatering']);
    expect(brief.alerts[0].text).toMatch(/4 days\/wk \(Mon\/Tue\/Thu\/Sat\)/);
  });

  test('fail-soft on full database outage returns null without throwing', async () => {
    const knex = makeFakeKnex({
      throws: {
        'service_products as sp': true,
        'property_application_history as pah': true,
        customer_properties: true,
        'scheduled_services as ss': true,
      },
    });
    const brief = await lawnPreSprayBriefForVisit(LAWN_SVC, { knex });
    expect(brief).toBeNull();
  });

  test('wired into deterministicVisitFacts for lawn stops', async () => {
    const knex = makeFakeKnex({
      prefsRow: {
        customer_id: 'cust-1',
        watering_days: '["Mon","Wed","Fri"]',
        irrigation_system: true,
      },
    });
    const facts = await deterministicVisitFacts(LAWN_SVC, knex);
    expect(facts.lawnPreSprayBrief).toBeTruthy();
    expect(facts.lawnPreSprayBrief.alerts.map((a) => a.code)).toContain('overwatering');
  });

  test('buildPreSprayPhotoBrief summarizes completed AI runs, ignores tech_scored runs, and attaches to visit brief', async () => {
    expect(buildPreSprayPhotoBrief({ status: 'tech_scored' })).toBeNull();
    expect(buildPreSprayPhotoBrief({ status: 'unavailable', photo_quality: [{ photo: 1 }] })).toMatchObject({
      status: 'unavailable',
      photoCount: 1,
    });
    const run = {
      assessment_id: 'la-10',
      status: 'complete',
      requested_model: 'gemini-4-neon',
      fallback_used: false,
      photo_quality: [{ photo: 1, quality: 'adequate' }, { photo: 2, quality: 'limited' }],
      findings: [
        { name: 'Gray leaf spot', label: 'Gray leaf spot', confidence: 'moderate', severity: 'moderate', confirmation_step: 'Check oval lesions on new blades' },
        { name: 'Dull mower blades', label: 'Mower damage', confidence: 'moderate', severity: 'minor', confirmation_step: 'Check oval lesions on new blades' },
      ],
      severities: {
        fungal_activity: { level: 'moderate', evidence: 'Oval tan spots on close-up blades' },
        overwatering_signal: { level: 'yes', evidence: 'Purple reclaimed lid visible' },
        mechanical_damage: { level: 'minor', evidence: 'Frayed tips' },
      },
      observations: 'Close-up shows Gray Leaf Spot and reclaimed water box.',
      vision_context: JSON.stringify({ priorPhotoCount: 2, priorPhotoDate: '2026-11-12', priorPhotosLightMatched: true }),
    };
    const photoBrief = buildPreSprayPhotoBrief(run, { id: 'la-10' });
    expect(photoBrief).toMatchObject({
      assessmentId: 'la-10',
      status: 'complete',
      model: 'gemini-4-neon',
      fallbackUsed: false,
      photoCount: 2,
      needsCloseup: false,
      comparedToPriorDate: '2026-11-12',
      priorPhotosLightMatched: true,
      handChecks: ['Check oval lesions on new blades'],
    });
    expect(photoBrief.signals.map((s) => s.code)).toEqual(['fungal', 'overwatering', 'mechanical']);

    const knex = makeFakeKnex({
      assessmentRow: { id: 'la-10' },
      runRow: run,
    });
    const brief = await lawnPreSprayBriefForVisit(LAWN_SVC, { knex });
    expect(brief?.photoBrief).toMatchObject({ assessmentId: 'la-10', model: 'gemini-4-neon' });
  });
});
