jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());

const { buildReportCopyContext } = require('../services/service-report/report-copy-context');
const { buildDeterministicReportCopy } = require('../routes/admin-schedule')._test;

// Permissive knex stub. lawn_assessments gets query-aware resolution: a
// where({ service_id }) chain resolves to the `linked` row (the visit-linked
// "today" lookup), a where('service_date', '<', …) chain resolves to the
// `prior` row — mirroring how the real queries differ.
function makeKnexStub({ customers = [], linked = null, prior = null, catalogProducts = [] } = {}) {
  const calls = [];
  const stub = (table) => {
    calls.push(table);
    const chain = { _byServiceId: false, _priorHistory: false, _whereIns: [] };
    for (const method of ['whereNull', 'whereNot', 'andWhere', 'orWhere', 'orWhereNot', 'orderBy', 'orderByRaw', 'limit', 'select', 'join', 'groupBy', 'count', 'whereRaw', 'whereBetween']) {
      chain[method] = () => chain;
    }
    chain.whereIn = (column, values) => { chain._whereIns.push([column, values]); return chain; };
    // The prior-history query is the one that joins scheduled_services (its
    // bound runs on the linked visit's scheduled_date).
    chain.leftJoin = (joined) => {
      if (String(joined).includes('scheduled_services')) chain._priorHistory = true;
      return chain;
    };
    chain.modify = (fn) => { if (typeof fn === 'function') fn(chain); return chain; };
    chain.where = (...args) => {
      if (typeof args[0] === 'function') {
        args[0].call(chain);
        return chain;
      }
      if (args[0] && typeof args[0] === 'object' && 'service_id' in args[0]) chain._byServiceId = true;
      if (args[0] && typeof args[0] === 'object' && 'id' in args[0]) chain._byId = true;
      // The supersession probe (loadLawnAssessments: "any NEWER row on the
      // same visit") filters on created_at. The stub models a visit with no
      // newer retake, so that probe must resolve EMPTY — without this flag it
      // returned the linked row itself, the code read it as an in-progress
      // retake, and every "today" test failed even though the real SQL
      // (strictly-newer created_at) behaves correctly.
      if (args[0] === 'created_at') chain._newerCheck = true;
      return chain;
    };
    const resolveRows = () => {
      if (table === 'customers') return customers;
      if (table === 'products_catalog') {
        return chain._whereIns.reduce((rows, [column, values]) => (
          rows.filter((row) => values.includes(row[column]))
        ), catalogProducts);
      }
      // The prior query aliases the table ('lawn_assessments as la').
      if (!String(table).startsWith('lawn_assessments')) return [];
      if (chain._newerCheck) return [];
      if (chain._byId) return linked ? [linked] : [];
      if (chain._byServiceId) return linked ? [linked] : [];
      if (chain._priorHistory) return prior ? [prior] : [];
      return [];
    };
    chain.first = async () => resolveRows()[0];
    chain.then = (resolve, reject) => Promise.resolve(resolveRows()).then(resolve, reject);
    chain.catch = () => chain;
    return chain;
  };
  stub.calls = calls;
  // knex.raw is used for the coalesced visit-date select; the stub resolves
  // rows by table/flags, so the expression itself is inert here.
  stub.raw = (expression) => expression;
  return stub;
}

const CUSTOMER = { id: 'c1', first_name: 'Pat', last_name: 'Lawn', city: 'Bradenton', state: 'FL', latitude: null, longitude: null, lawn_type: 'st_augustine', waveguard_tier: 'silver' };

const TODAY_ROW = {
  service_date: '2026-07-28', is_baseline: false,
  turf_density: 72, weed_suppression: 81, color_health: 64,
  stress_damage: 85, fungus_control: 90, thatch_level: 70,
};
const PRIOR_ROW = {
  service_date: '2026-06-20', is_baseline: false,
  turf_density: 64, weed_suppression: 81, color_health: 58,
  stress_damage: 80, fungus_control: 88, thatch_level: 70,
};

describe('the report writer is given no lawn score (owner 2026-12-22)', () => {
  test.each([
    ['this visit and the last one were scored', { linked: TODAY_ROW, prior: PRIOR_ROW }],
    ['only an earlier visit was scored', { prior: PRIOR_ROW }],
  ])('%s: no score, change or saved observation is read or sent', async (_name, rows) => {
    const linked = rows.linked && { ...rows.linked, observations: 'Possible gray leaf spot near the mailbox.' };
    const knex = makeKnexStub({ customers: [CUSTOMER], ...rows, linked });
    const { contextText, signals } = await buildReportCopyContext({
      customerId: 'c1',
      serviceType: 'Monthly Lawn Care Service',
      serviceDate: '2026-07-28',
      knex,
    });
    expect(knex.calls).not.toContain('lawn_assessments');
    expect(contextText).toContain('SEASON (SW Florida, July)');
    expect(contextText).not.toMatch(/LAWN ASSESSMENT|\/100|0–100|photo-scored|gray leaf spot/);
    expect(signals).not.toHaveProperty('hasLawnAssessment');
    expect(signals).not.toHaveProperty('hasCurrentLawnAssessment');
  });
});

describe('buildReportCopyContext deterministic application evidence', () => {
  test.each([
    ['soil_amendment', 'biostimulant', 'soil-support application'],
    ['adjuvant', 'wetting_agent', 'moisture-support application'],
    ['IGR', null, 'insect-control application'],
    ['bait', null, 'bait application'],
  ])('approved %s applications use their supported category or product type', async (category, product_type, role) => {
    const result = await buildReportCopyContext({
      customerId: 'c1', serviceType: 'Lawn Care', serviceDate: '2026-07-28',
      products: [{ productId: 'support', applicationMethod: 'broadcast_spray', applicationArea: 'Front lawn' }],
      knex: makeKnexStub({ customers: [CUSTOMER], catalogProducts: [
        { id: 'support', name: 'Approved Support Product', category, product_type, approved_for_service_report: true },
      ] }),
    });
    expect(result.deterministicApplications).toEqual([
      { role, method: 'broadcast spray', area: 'Front lawn', areaValue: null, areaUnit: null },
    ]);
    expect(buildDeterministicReportCopy({ serviceType: 'Lawn Care', applicationRecords: result.deterministicApplications }))
      .toContain(role);
  });

  test('binds approved repeated applications to model grounding and the provider-failure fallback', async () => {
    const catalogProducts = [
      {
        id: 'approved', name: 'Approved Residual', category: 'Insecticide', product_type: 'pesticide',
        active_ingredient: 'Bifenthrin', epa_reg_number: '279-3206', approved_for_service_report: true,
        rei_hours: 0, rainfast_minutes: 90, reentry_summary: 'Keep people and pets away until dry.',
      },
      {
        id: 'unapproved', name: 'Unapproved Product', category: 'Insecticide', product_type: 'pesticide',
        epa_reg_number: '100-200', approved_for_service_report: false,
      },
      {
        id: 'noncanonical', name: 'Unsupported Category', category: 'Insecticide Plus', product_type: 'pesticide',
        epa_reg_number: '100-201', approved_for_service_report: true,
      },
    ];
    const result = await buildReportCopyContext({
      customerId: 'c1',
      serviceType: 'Quarterly Pest Control Service',
      serviceDate: '2026-07-28',
      products: [
        {
          productId: 'approved', applicationMethod: 'broadcast_spray',
          applicationArea: 'rear gate 2468', areaValue: '4200', areaUnit: 'sqft',
        },
        {
          productId: 'approved', applicationMethod: 'spot_treatment',
          applicationArea: 'Side lawn', areaValue: '-5', areaUnit: 'linear_ft',
        },
        // Square feet worked out from the gallons never reach the writer.
        { productId: 'approved', applicationMethod: 'broadcast_spray', applicationArea: 'Back lawn', areaValue: '1777', areaUnit: 'sqft', sprayEntry: { entered: 'gallons', typed: ['gallons'], estimatedSqft: 1777 } },
        {
          productId: 'unapproved', applicationMethod: 'garage PIN 9753',
          applicationArea: 'Bedding areas', areaValue: '600', areaUnit: 'sqft',
        },
        {
          productId: 'noncanonical', applicationMethod: 'foliar_spray',
          applicationArea: 'Palms', areaValue: '12', areaUnit: 'linear_ft',
        },
        { productId: 'approved', applicationMethod: 'constructor', applicationArea: 'Front lawn' },
      ],
      knex: makeKnexStub({ customers: [CUSTOMER], catalogProducts }),
    });

    expect(result.contextText).toContain('REI until dry');
    expect(result.contextText).toContain('rainfast 1.5 hr');
    const applicationsBlock = result.contextText.split('APPLICATION DETAILS')[1].split('\n\n')[0];
    expect(applicationsBlock).toContain('insect-control application; selected method: broadcast spray; selected area: rear gate [redacted]; treated area entered: 4200 sqft');
    expect(applicationsBlock).toContain('insect-control application; selected method: spot treatment; selected area: Side lawn');
    expect(applicationsBlock).not.toMatch(/2468|9753|1777|Unapproved Product|Unsupported Category|Bedding areas|Palms|-5|constructor/);
    expect(applicationsBlock).toContain('Do not infer additional scope, quantity, targets, or outcomes');
    expect(result.signals.productSafetyCount).toBe(2);
    expect(result.deterministicApplications).toEqual([
      {
        role: 'insect-control application', method: 'broadcast spray', area: 'rear gate [redacted]',
        areaValue: '4200', areaUnit: 'sqft',
      },
      {
        role: 'insect-control application', method: 'spot treatment', area: 'Side lawn',
        areaValue: null, areaUnit: null,
      },
      { role: 'insect-control application', method: 'broadcast spray', area: 'Back lawn', areaValue: null, areaUnit: null },
      {
        role: 'insect-control application', method: null, area: 'Front lawn',
        areaValue: null, areaUnit: null,
      },
    ]);

    const report = buildDeterministicReportCopy({
      serviceType: 'Quarterly Pest Control Service',
      applicationRecords: result.deterministicApplications,
    });
    expect(report).toContain('using broadcast spray in rear gate [redacted] with 4200 sq ft recorded');
    expect(report).toContain('using spot treatment in Side lawn');
    expect(report).not.toMatch(/2468|9753|1777|Unapproved Product|Unsupported Category|-5 linear ft/);
  });
});

describe('buildReportCopyContext reviewed tree/shrub photo grounding', () => {
  test('labels signed signs as reviewed photo signals, in words, without promoting a diagnosis or completed work', async () => {
    const knex = makeKnexStub({ customers: [CUSTOMER] });
    const result = await buildReportCopyContext({
      customerId: 'c1',
      serviceType: 'Tree and Shrub Care',
      serviceDate: '2026-07-28',
      treeShrubReviewGrounding: {
        source: 'reviewed_photo_signals',
        photoCount: 3,
        signs: {
          foliageFullness: 'minor',
          leafColorVigor: 'minor',
          pestActivity: 'moderate',
          diseaseLeafSpot: 'none',
          waterHeatStress: 'minor',
        },
        observations: 'Visible foliage appears thin with some pale leaves.',
      },
      knex,
    });

    expect(result.contextText).toContain('TREE & SHRUB REVIEWED PHOTO SIGNALS');
    expect(result.contextText).toContain('source: reviewed_photo_signals');
    expect(result.contextText).toContain('pest-pressure appearance: moderate');
    expect(result.contextText).toContain('Never turn them into a score, grade or overall rating.');
    expect(result.contextText).not.toMatch(/\/100|0–100/);
    expect(result.contextText).toContain('Visible foliage appears thin with some pale leaves.');
    expect(result.contextText).toContain('never a confirmed pest, disease, deficiency, cause, or diagnosis');
    expect(result.contextText).toContain('never proof of completed work');
    expect(result.signals.hasTreeShrubReviewedPhotoSignals).toBe(true);
  });
});
