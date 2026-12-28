/**
 * Palm Injections & Trunk Treatments audit fixes (2026-12-02 owner "all rec"):
 *  - D1: Public quote route validates whole-integer palmCount (1..200) and parks
 *        services.palm as assessment-only (no silent 'nutrition' default).
 *  - D2: Property-level palmCount fallback flags requiresManualReview + migration
 *        cleanup (catalog/compliance/R10 RUP/dead config, zero tax edits).
 *  - D3: Gated GATE_PALM_PRICING_V2 rules (dark by default): retire trunk
 *        nutrition with legacy replay, $150 standalone / $95 stacked visit
 *        minimums, $0 Gold+ flat credit (+ email bullet suppression),
 *        assessment-only insecticide & treeAge, optional Lethal Bronzing UF lab
 *        test pass-through, and client-identity sanitization.
 */
jest.mock('../models/db', () => {
  const recorded = [];
  let seq = 0;
  const makeBuilder = (table) => {
    const state = { table };
    const builder = new Proxy(function builderTarget() {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve, reject) => Promise.resolve(state.result !== undefined ? state.result : []).then(resolve, reject);
        }
        if (prop === 'catch') return (reject) => Promise.resolve(state.result !== undefined ? state.result : []).catch(reject);
        if (prop === 'first') return async () => null;
        if (prop === 'insert') {
          return (data) => {
            const rows = Array.isArray(data) ? data : [data];
            rows.forEach((row) => recorded.push({ op: 'insert', table, row }));
            state.result = rows.map(() => ({ id: `id-${seq += 1}` }));
            return builder;
          };
        }
        if (prop === 'update') {
          return (data) => { recorded.push({ op: 'update', table, row: data }); state.result = 1; return builder; };
        }
        if (prop === 'del' || prop === 'delete') return async () => 0;
        if (prop === 'count') return () => { state.result = [{ count: '0' }]; return builder; };
        if (prop === 'returning') return () => builder;
        return () => builder;
      },
      apply() { return builder; },
    });
    return builder;
  };
  const db = jest.fn((table) => makeBuilder(table));
  db.raw = jest.fn((sql) => ({ toSQL: () => sql, sql }));
  db.fn = { now: () => new Date(), uuid: () => 'uuid' };
  db.transaction = jest.fn(async (cb) => cb(db));
  db.schema = { hasTable: async () => true, hasColumn: async () => true };
  db.__recorded = recorded;
  return db;
});
jest.mock('express-rate-limit', () => () => (req, res, next) => next());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn(async () => ({ sent: false })) }));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => false),
  sendOne: jest.fn(async () => ({})),
  newsletterGroupId: () => null,
  serviceGroupId: () => null,
}));
jest.mock('../services/newsletter-subscribers', () => ({ subscribeOrResubscribe: jest.fn(async () => ({ action: 'noop' })) }));
jest.mock('../services/automation-runner', () => ({ enrollCustomer: jest.fn(async () => ({ enrolled: false })) }));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (u) => u) }));
jest.mock('../routes/property-lookup-v2', () => ({
  ...jest.requireActual('../routes/property-lookup-v2'),
  performPropertyLookup: jest.fn(async () => null),
}));

const express = require('express');
const db = require('../models/db');
const { generateEstimate } = require('../services/pricing-engine');
const { resolvePalmCount, pricePalmInjection } = require('../services/pricing-engine/service-pricing');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { savedFloorReplaySignals, freezeSnapshotRuleStamps } = require('../services/estimate-floor-signal-replay');
const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { _private: membershipEmail } = require('../services/account-membership-email');
const { _internals: publicQuoteInternals } = require('../routes/public-quote');
const migration = require('../models/migrations/20261202210000_palm_injection_compliance_cleanup');

const PROPERTY = {
  homeSqFt: 2200,
  lotSqFt: 9500,
  stories: 1,
  zone: 'A',
  features: { shrubs: 'moderate', trees: 'moderate', complexity: 'moderate' },
};

const GOLD_PRIORS = ['pest_control', 'lawn_care', 'tree_shrub'];

function withGate(value, fn) {
  const prev = process.env.GATE_PALM_PRICING_V2;
  if (value === undefined) delete process.env.GATE_PALM_PRICING_V2;
  else process.env.GATE_PALM_PRICING_V2 = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.GATE_PALM_PRICING_V2;
    else process.env.GATE_PALM_PRICING_V2 = prev;
  }
}

describe('D1: public-quote palm intake & assessmentOnly contract', () => {
  let server;
  let base;

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/api/public/quote', require('../routes/public-quote'));
    app.use((err, req, res, _next) => res.status(500).json({ error: err?.message || 'boom' }));
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}/api/public/quote`;
      done();
    });
  });

  afterAll((done) => {
    server.closeAllConnections();
    server.close(done);
  });

  const postCalc = async (palmPayload) => {
    db.__recorded.length = 0;
    const res = await fetch(`${base}/calculate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Jordan',
        lastName: 'Palm',
        email: 'jordan.palm@example.com',
        phone: '9415550199',
        address: '450 Palm Way, Sarasota, FL 34236',
        city: 'Sarasota',
        zip: '34236',
        homeSqFt: 2200,
        lotSqFt: 9500,
        stories: 1,
        services: { palm: palmPayload },
      }),
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  test('rejects invalid, missing, boolean, array, fractional, or >200 palmCount with 400', async () => {
    for (const bad of [{}, { palmCount: 0 }, { palmCount: -3 }, { palmCount: 2.5 }, { palmCount: 'abc' }, { palmCount: 201 }, { palmCount: true }, { palmCount: false }, { palmCount: [1] }]) {
      const { status, json } = await postCalc(bad);
      expect(status).toBe(400);
      expect(json.error).toMatch(/whole number of palms between 1 and 200/i);
    }
  }, 20000);

  test('valid whole-integer palmCount routes to assessment-only without defaulting to nutrition', async () => {
    const { status, json } = await postCalc({ palmCount: 4 });
    expect(status).toBeLessThan(300);
    expect(json.quote_required).toBe(true);
    expect(json.reason).toBe('palm_injection_assessment_required');
    expect(publicQuoteInternals.isPricedByTeamReason(json.reason)).toBe(true);

    const insertedEstimate = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert');
    const data = typeof insertedEstimate.row.estimate_data === 'string'
      ? JSON.parse(insertedEstimate.row.estimate_data)
      : insertedEstimate.row.estimate_data;
    expect(data.engineInput.services.palm).toEqual({ palmCount: 4, assessmentOnly: true });
    expect(data.engineInput.services.palm.treatmentType).toBeUndefined();
    expect(data.quoteRequiredReason).toBe('palm_injection_assessment_required');
  }, 20000);

  test('engine assessmentOnly line maps to quoteRequired with null prices and no $0 R.injection', () => {
    const estimate = generateEstimate({
      ...PROPERTY,
      services: { palm: { palmCount: 4, assessmentOnly: true } },
    });
    const line = estimate.lineItems.find((l) => l.service === 'palm_injection');
    expect(line).toMatchObject({
      service: 'palm_injection',
      palmCount: 4,
      annual: null,
      monthly: null,
      perVisit: null,
      price: null,
      quoteRequired: true,
      requiresManualReview: true,
      customQuoteReason: 'palm_injection_assessment_required',
    });
    const mapped = mapV1ToLegacyShape(estimate);
    expect(mapped.quoteRequired).toBe(true);
    expect(mapped.quoteRequiredReason).toBe('palm_injection_assessment_required');
    expect(mapped.results.injection).toBeUndefined();
    expect(mapped.recurring.palmInjectionMo).toBe(0);
    expect(mapped.recurring.palmInjectionAnn).toBe(0);
  });

  test('hidden palm_injection stays accepted as quote-on-request via FORMERLY_PUBLIC_KEYS after migration', async () => {
    const { publicSelectableService, FORMERLY_PUBLIC_KEYS } = require('../services/public-services-menu');
    expect(FORMERLY_PUBLIC_KEYS.has('palm_injection')).toBe(true);
    const mockConn = () => ({
      where: () => ({
        first: async () => ({
          id: 'svc-palm',
          service_key: 'palm_injection',
          name: 'Palm Injection',
          billing_type: 'one_time',
          visits_per_year: null,
          frequency: null,
          booking_enabled: false,
          public_quote_selectable: false,
        }),
      }),
    });
    mockConn.schema = { hasColumn: async () => true };
    const resolved = await publicSelectableService('palm_injection', mockConn);
    expect(resolved).toEqual({
      service_key: 'palm_injection',
      name: 'Palm Injection',
      instant: false,
      booking_enabled: false,
    });
  });
});

describe('D2: resolvePalmCount fallback review & compliance migration', () => {
  test('property_palm_count and property_palm_inventory fallbacks require manual review', () => {
    const direct = resolvePalmCount({ palmCount: 5 }, {});
    expect(direct.source).toBe('property_palm_count');
    expect(direct.wasDefaulted).toBe(true);
    expect(direct.requiresManualReview).toBe(true);
    expect(direct.warnings).toContain('palm_count_property_fallback');
    expect(direct.manualReviewReasons).toContain('palm_count_property_fallback');

    const inv = resolvePalmCount({ palmInventory: { palmCount: 3 } }, {});
    expect(inv.source).toBe('property_palm_inventory');
    expect(inv.wasDefaulted).toBe(true);
    expect(inv.requiresManualReview).toBe(true);
    expect(inv.warnings).toContain('palm_count_property_fallback');
    expect(inv.manualReviewReasons).toContain('palm_count_property_fallback');

    const explicit = resolvePalmCount({ palmCount: 5 }, { palmCount: 4 });
    expect(explicit.requiresManualReview).toBe(false);
    expect(explicit.warnings).not.toContain('palm_count_property_fallback');
  });

  test('migration up() updates all 5 targets safely with UUID/null audit rows and down() merges without clobbering post-deploy rates', async () => {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const SVC_PALM_UUID = '11111111-1111-4111-8111-111111111111';
    const SVC_SEMI_UUID = '22222222-2222-4222-8222-222222222222';
    const PROD_R10_UUID = '33333333-3333-4333-8333-333333333333';
    const tables = {
      services: [
        { id: SVC_PALM_UUID, service_key: 'palm_injection', public_quote_selectable: true },
        {
          id: SVC_SEMI_UUID,
          service_key: 'palm_injection_semiannual',
          requires_application_log: false,
          required_photo_count: 0,
          requires_customer_notice: false,
          description: 'Preventive palm combo blend every 6 months',
        },
      ],
      products_catalog: [
        { id: PROD_R10_UUID, name: 'ArborJet Tree-Age R10 Insecticide', epa_reg_number: '74578-12', restricted_use: false },
      ],
      pricing_config: [
        {
          id: 42,
          config_key: 'palm_pricing',
          name: 'Palm Pricing',
          category: 'palm',
          sort_order: 1,
          data: { nutrition: 35, combo_small: 65, combo_medium: 75, combo_large: 95, fungal: 40 },
        },
        {
          id: 43,
          config_key: 'palm_rules',
          name: 'Dead Palm Rules',
          category: 'palm',
          sort_order: 2,
          data: { legacy: true },
        },
      ],
      system_settings: [],
      audit_log: [],
    };
    const untouchedTables = [];

    const makeStatefulBuilder = (tableName) => {
      if (tableName === 'service_taxability') untouchedTables.push(tableName);
      let filters = [];
      let orFilters = [];
      let insertedRows = [];
      const applyFilters = (row) => {
        if (filters.length > 0 && !filters.every(([k, v]) => row[k] === v)) return false;
        if (orFilters.length > 0) return orFilters.some(([k, v]) => row[k] === v);
        return true;
      };
      const api = {
        where(arg, val) {
          if (typeof arg === 'object') Object.entries(arg).forEach(([k, v]) => filters.push([k, v]));
          else filters.push([arg, val]);
          return api;
        },
        orWhere(k, v) {
          orFilters.push([k, v]);
          return api;
        },
        select() { return api; },
        returning() { return Promise.resolve(insertedRows); },
        async first() { return (tables[tableName] || []).find(applyFilters) || null; },
        then(resolve, reject) {
          return Promise.resolve((tables[tableName] || []).filter(applyFilters)).then(resolve, reject);
        },
        insert(payload) {
          const rows = Array.isArray(payload) ? payload : [payload];
          for (const r of rows) {
            if (tableName === 'audit_log' && r.resource_id !== null && !UUID_RE.test(String(r.resource_id))) {
              throw new Error(`invalid input syntax for type uuid: "${r.resource_id}"`);
            }
            tables[tableName].push({ ...r });
          }
          insertedRows = rows;
          return api;
        },
        async update(patch) {
          const matching = (tables[tableName] || []).filter(applyFilters);
          matching.forEach((row) => Object.assign(row, patch));
          return matching.length;
        },
        async del() {
          const before = (tables[tableName] || []).length;
          tables[tableName] = (tables[tableName] || []).filter((row) => !applyFilters(row));
          return before - tables[tableName].length;
        },
      };
      return api;
    };

    const mockKnex = (tableName) => makeStatefulBuilder(tableName);
    mockKnex.fn = { now: () => '2026-12-02T00:00:00Z' };
    mockKnex.schema = {
      hasTable: async (name) => Object.prototype.hasOwnProperty.call(tables, name),
      hasColumn: async () => true,
    };

    await migration.up(mockKnex);
    expect(untouchedTables).toEqual([]);
    expect(tables.audit_log.length).toBe(5);
    expect(tables.audit_log.every((row) => row.action.length <= 96)).toBe(true);
    expect(tables.services[0].public_quote_selectable).toBe(false);
    expect(tables.services[1]).toMatchObject({
      requires_application_log: true,
      required_photo_count: 2,
      requires_customer_notice: true,
    });
    expect(tables.services[1].description).not.toMatch(/combo|blend/i);
    expect(tables.products_catalog[0].restricted_use).toBe(true);
    expect(JSON.parse(tables.pricing_config[0].data)).toEqual({
      nutrition: 35,
      fungal: 40,
      v2_min_per_visit_standalone: 150,
      v2_min_per_visit_stacked: 95,
      lab_test_pool_fee: 100,
      lab_test_per_palm_fee: 60,
    });
    expect(tables.pricing_config.find((r) => r.config_key === 'palm_rules')).toBeUndefined();
    expect(tables.system_settings.find((r) => r.key === migration.BACKUP_KEY)).toBeDefined();

    // Simulate post-deploy admin edits to fungal + standalone min and staff edit to description.
    const pricingRow = tables.pricing_config.find((r) => r.config_key === 'palm_pricing');
    pricingRow.data = JSON.stringify({ ...JSON.parse(pricingRow.data), fungal: 55, v2_min_per_visit_standalone: 175 });
    tables.services[1].description = 'Custom staff palm description post-deploy';

    await migration.down(mockKnex);
    expect(untouchedTables).toEqual([]);
    expect(tables.services[0].public_quote_selectable).toBe(true);
    expect(tables.services[1]).toMatchObject({
      requires_application_log: false,
      required_photo_count: 0,
      requires_customer_notice: false,
      description: 'Custom staff palm description post-deploy',
    });
    expect(tables.products_catalog[0].restricted_use).toBe(false);
    expect(JSON.parse(tables.pricing_config[0].data)).toEqual({
      nutrition: 35,
      combo_small: 65,
      combo_medium: 75,
      combo_large: 95,
      fungal: 55,
      v2_min_per_visit_standalone: 175,
    });
    expect(tables.pricing_config.find((r) => r.config_key === 'palm_rules')).toBeDefined();
    expect(tables.system_settings.find((r) => r.key === migration.BACKUP_KEY)).toBeUndefined();
  });
});

describe('D3: GATE_PALM_PRICING_V2 rules, replay freeze, email suppression & sanitization', () => {
  test('gate OFF leaves V1 pricing & Gold+ $10/palm credit + email bullet intact', () => {
    withGate(undefined, () => {
      const est = generateEstimate({
        ...PROPERTY,
        priorQualifyingServices: GOLD_PRIORS,
        services: { palm: { treatmentType: 'nutrition', palmCount: 3 } },
      });
      const palm = est.lineItems.find((l) => l.service === 'palm_injection');
      expect(palm.minPerVisit).toBe(75);
      expect(palm.annualBeforeCredits).toBe(105);
      expect(palm.flatCreditAnnual).toBe(30);
      expect(palm.annualAfterCredits).toBe(75);
      expect(est.pricingMetadata.palmPricingV2).toBe(false);
      expect(membershipEmail.tierBenefitFigures('gold').palmCredit).toBe('$10');
    });
  });

  test('gate ON retires fresh nutrition, enforces $150 standalone vs $95 stacked min, and zeros Gold/Platinum credit', () => {
    withGate('true', () => {
      expect(() => generateEstimate({
        ...PROPERTY,
        services: { palm: { treatmentType: 'nutrition', palmCount: 2 } },
      })).toThrow(/Palm Nutrition trunk injection is retired/i);

      const standalone = pricePalmInjection({}, {
        treatmentType: 'lethalBronzing',
        palmStatus: 'healthy_preventive',
        palmCount: 1,
        stackedWithScheduledVisit: false,
      });
      expect(standalone.minPerVisit).toBe(150);
      expect(standalone.perVisit).toBe(150);
      expect(standalone.flatCredit).toBe(0);
      expect(standalone.palmPricingV2).toBe(true);

      const stacked = pricePalmInjection({}, {
        treatmentType: 'lethalBronzing',
        palmStatus: 'healthy_preventive',
        palmCount: 1,
        stackedWithScheduledVisit: true,
      });
      expect(stacked.minPerVisit).toBe(95);
      expect(stacked.perVisit).toBe(125);

      const goldSeparateVisit = generateEstimate({
        ...PROPERTY,
        isRecurringCustomer: true,
        priorQualifyingServices: GOLD_PRIORS,
        services: {
          palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 1 },
        },
      });
      const separatePalm = goldSeparateVisit.lineItems.find((l) => l.service === 'palm_injection');
      expect(separatePalm.palmPricingV2).toBe(true);
      expect(separatePalm.stackedWithScheduledVisit).toBe(false);
      expect(separatePalm.minPerVisit).toBe(150);
      expect(separatePalm.perVisit).toBe(150);
      expect(separatePalm.flatCreditAnnual).toBe(0);
      expect(separatePalm.annualAfterCredits).toBe(600);
      expect(goldSeparateVisit.pricingMetadata.palmPricingV2).toBe(true);

      const pairedVisit = generateEstimate({
        ...PROPERTY,
        services: {
          pest: { frequency: 'quarterly' },
          palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 1 },
        },
      });
      const pairedPalm = pairedVisit.lineItems.find((l) => l.service === 'palm_injection');
      expect(pairedPalm.stackedWithScheduledVisit).toBe(true);
      expect(pairedPalm.minPerVisit).toBe(95);
      expect(pairedPalm.perVisit).toBe(125);

      expect(membershipEmail.tierBenefitFigures('gold').palmCredit).toBe('');
      expect(membershipEmail.tierBenefitFigures('platinum').palmCredit).toBe('');
    });
  });

  test('gate ON marks insecticide & treeAge unpriced quoteRequired and bills UF Lethal Bronzing lab fee into payable totals', () => {
    withGate('true', () => {
      const insectEst = generateEstimate({
        ...PROPERTY,
        services: { palm: { treatmentType: 'insecticide', palmCount: 2 } },
      });
      const insect = insectEst.lineItems.find((l) => l.service === 'palm_injection');
      expect(insect).toMatchObject({
        quoteBased: true,
        quoteRequired: true,
        requiresManualReview: true,
        requiresCustomQuote: true,
        customQuoteReason: 'palm_injection_assessment_required',
        annual: null,
        monthly: null,
        perVisit: null,
        price: null,
      });
      const mappedInsect = mapV1ToLegacyShape(insectEst);
      expect(mappedInsect.quoteRequired).toBe(true);
      expect(mappedInsect.results.injection).toBeUndefined();

      const treeAge = pricePalmInjection({}, { treatmentType: 'treeAge', palmCount: 1 });
      expect(treeAge).toMatchObject({
        quoteBased: true,
        quoteRequired: true,
        requiresManualReview: true,
        customQuoteReason: 'palm_injection_assessment_required',
        annual: null,
        monthly: null,
        perVisit: null,
      });

      const labEst = generateEstimate({
        ...PROPERTY,
        isRecurringCustomer: true,
        services: {
          palm: {
            treatmentType: 'lethalBronzing',
            palmStatus: 'healthy_preventive',
            palmCount: 3,
            labTestMode: 'individual',
          },
        },
      });
      const labLine = labEst.lineItems.find((l) => l.service === 'palm_lethal_bronzing_lab_test');
      expect(labLine).toMatchObject({ price: 180, labTestMode: 'individual', discountable: false });
      expect(labEst.summary.oneTimeTotal).toBe(180);
      expect(labEst.summary.year1Total).toBe(labEst.summary.recurringAnnualAfterDiscount + 180);

      const mappedLab = mapV1ToLegacyShape(labEst);
      expect(mappedLab.oneTime.total).toBe(180);
      expect(mappedLab.oneTime.items.find((i) => i.service === 'palm_lethal_bronzing_lab_test').price).toBe(180);
      expect(mappedLab.totals.year1).toBe(mappedLab.recurring.palmInjectionAnn + 180);

      const pool = pricePalmInjection({}, {
        treatmentType: 'lethalBronzing',
        palmStatus: 'healthy_preventive',
        palmCount: 3,
        labTestMode: 'pool',
      });
      expect(pool.labTestMode).toBe('pool');
      expect(pool.labTestFee).toBe(100);

      expect(() => pricePalmInjection({}, {
        treatmentType: 'lethalBronzing',
        palmStatus: 'healthy_preventive',
        palmCount: 2,
        labTestMode: 'bogus',
      })).toThrow(/labTestMode must be one of/i);
    });
  });

  test('pre-V2 saved nutrition quote replays unchanged after GATE_PALM_PRICING_V2 flips ON', () => {
    const preGateEst = withGate(undefined, () => generateEstimate({
      ...PROPERTY,
      priorQualifyingServices: GOLD_PRIORS,
      services: { palm: { treatmentType: 'nutrition', palmCount: 3 } },
    }));
    const saved = {
      engineResult: preGateEst,
      result: mapV1ToLegacyShape(preGateEst),
      inputs: { services: { palm: { treatmentType: 'nutrition', palmCount: 3 } } },
    };

    withGate('true', () => {
      const signals = savedFloorReplaySignals(saved);
      expect(signals.palmPricingV2Replay).toBe(false);
      expect(signals.palmLegacyNutritionReplay).toBe(true);

      const replayed = generateEstimate({
        ...PROPERTY,
        priorQualifyingServices: GOLD_PRIORS,
        services: { palm: { treatmentType: 'nutrition', palmCount: 3 } },
        ...signals,
      });
      const palm = replayed.lineItems.find((l) => l.service === 'palm_injection');
      expect(palm.minPerVisit).toBe(75);
      expect(palm.flatCreditAnnual).toBe(30);
      expect(palm.annualAfterCredits).toBe(75);

      const snapshotHolder = { ...saved, sendSnapshot: { pricingBundle: { services: [] } } };
      freezeSnapshotRuleStamps(snapshotHolder);
      expect(snapshotHolder.sendSnapshot.palmPricingV2).toBe(false);

      // Admin revision preview & save path (applyUnchangedRevisionPricingKnobs) preserves saved palm rules.
      const { applyUnchangedRevisionPricingKnobs } = require('../services/estimate-tree-shrub-knob-replay');
      const revInput = applyUnchangedRevisionPricingKnobs(
        {
          ...PROPERTY,
          priorQualifyingServices: GOLD_PRIORS,
          services: {
            pest: { frequency: 'quarterly' },
            palm: { treatmentType: 'nutrition', palmCount: 3 },
          },
        },
        saved,
        { status: 'draft', pricing_authority: 'SERVER' },
      );
      const revResult = generateEstimate(revInput);
      expect(revResult.lineItems.find((l) => l.service === 'palm_injection')).toMatchObject({
        treatmentType: 'nutrition',
        minPerVisit: 75,
        flatCreditAnnual: 30,
        annualAfterCredits: 75,
      });

      // Changing treatment on a saved 2x/yr nutrition quote to small-palm insecticide must NOT inherit appsPerYear=2 ($270 vs $135).
      const savedTwoX = withGate(undefined, () => {
        const est = generateEstimate({
          ...PROPERTY,
          services: { palm: { treatmentType: 'nutrition', appsPerYear: 2, palmCount: 3 } },
        });
        return { engineResult: est, result: mapV1ToLegacyShape(est), inputs: { services: { palm: { treatmentType: 'nutrition', appsPerYear: 2, palmCount: 3 } } } };
      });
      const switchedTreatmentInput = applyUnchangedRevisionPricingKnobs(
        {
          ...PROPERTY,
          services: {
            palm: { treatmentType: 'insecticide', palmSize: 'small', palmCount: 3 },
          },
        },
        savedTwoX,
        { status: 'draft', pricing_authority: 'SERVER' },
      );
      expect(switchedTreatmentInput.palmAppsPerYearReplay).toBeUndefined();
      expect(switchedTreatmentInput.palmLegacyNutritionReplay).toBeUndefined();
      const switchedResult = generateEstimate(switchedTreatmentInput);
      expect(switchedResult.lineItems.find((l) => l.service === 'palm_injection')).toMatchObject({
        treatmentType: 'insecticide',
        appsPerYear: 1,
        annualAfterCredits: 135,
      });

      // Adding nutrition to a non-palm estimate or revising an untrusted CLIENT_FALLBACK draft must still reject under V2.
      const addedPalmRev = applyUnchangedRevisionPricingKnobs(
        { ...PROPERTY, services: { palm: { treatmentType: 'nutrition', palmCount: 3 } } },
        { engineResult: { lineItems: [] }, result: { results: {} } },
        { status: 'draft', pricing_authority: 'SERVER' },
      );
      expect(() => generateEstimate(addedPalmRev)).toThrow(/Palm Nutrition trunk injection is retired/i);

      const untrustedDraftRev = applyUnchangedRevisionPricingKnobs(
        { ...PROPERTY, palmPricingV2Replay: false, palmLegacyNutritionReplay: true, services: { palm: { treatmentType: 'nutrition', palmCount: 3 } } },
        saved,
        { status: 'draft', pricing_authority: 'CLIENT_FALLBACK' },
      );
      expect(() => generateEstimate(untrustedDraftRev)).toThrow(/Palm Nutrition trunk injection is retired/i);
    });
  });

  test('savedFloorReplaySignals({}) stays empty and sanitizeClientIdentityFields strips spoofed V2/replay flags', () => {
    expect(savedFloorReplaySignals({})).toEqual({});
    const payload = {
      palmPricingV2Replay: false,
      palmLegacyNutritionReplay: true,
      palmLabTestFeeReplay: 1,
      palmLabTestModeReplay: 'individual',
      palmLabTestPalmCountReplay: 3,
      services: {
        palm: {
          palmCount: 2,
          treatmentType: 'insecticide',
          palmSize: 'small',
          palmPricingV2: false,
          legacyNutritionReplay: true,
          legacyPalmCreditReplay: true,
          assessmentOnly: false,
          stackedWithScheduledVisit: true,
          labTestFeeReplay: 1,
          labTestModeReplay: 'pool',
          labTestPalmCountReplay: 2,
        },
      },
    };
    sanitizeClientIdentityFields(payload);
    expect(payload.palmPricingV2Replay).toBeUndefined();
    expect(payload.palmLegacyNutritionReplay).toBeUndefined();
    expect(payload.palmLabTestFeeReplay).toBeUndefined();
    expect(payload.palmLabTestModeReplay).toBeUndefined();
    expect(payload.palmLabTestPalmCountReplay).toBeUndefined();
    expect(payload.services.palm).toEqual({ palmCount: 2, treatmentType: 'insecticide', palmSize: 'small' });
  });

  test('stacked visit detection recognizes termite, misting, and recurring foam aliases matching generateEstimate', () => {
    const prevMisting = process.env.GATE_MOSQUITO_MISTING;
    try {
      withGate('true', () => {
        for (const extraServices of [
          { termite: { selected: true } },
          { termite_bait: { selected: true } },
          { termiteBait: { selected: true } },
          { foam_recurring: { points: 2 } },
          { foamRecurring: { points: 2 } },
        ]) {
          const est = generateEstimate({
            ...PROPERTY,
            services: {
              ...extraServices,
              palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 1 },
            },
          });
          const palm = est.lineItems.find((l) => l.service === 'palm_injection');
          expect(palm.stackedWithScheduledVisit).toBe(true);
          expect(palm.minPerVisit).toBe(95);
          expect(palm.perVisit).toBe(125);
          expect(palm.annualAfterCredits).toBe(500);
        }

        // Caller-supplied stackedWithScheduledVisit: true on a palm-only estimate must NOT lower $600 -> $500.
        const spoofedStack = generateEstimate({
          ...PROPERTY,
          services: {
            palm: {
              treatmentType: 'lethalBronzing',
              palmStatus: 'healthy_preventive',
              palmCount: 1,
              stackedWithScheduledVisit: true,
            },
          },
        });
        expect(spoofedStack.lineItems.find((l) => l.service === 'palm_injection')).toMatchObject({
          stackedWithScheduledVisit: false,
          minPerVisit: 150,
          perVisit: 150,
          annualAfterCredits: 600,
        });

        // Mosquito misting counts as stacked only when GATE_MOSQUITO_MISTING is live (matching generateEstimate).
        delete process.env.GATE_MOSQUITO_MISTING;
        const mistingOff = generateEstimate({
          ...PROPERTY,
          services: {
            mosquito_misting: true,
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 1 },
          },
        });
        expect(mistingOff.lineItems.find((l) => l.service === 'palm_injection')).toMatchObject({
          stackedWithScheduledVisit: false,
          minPerVisit: 150,
          annualAfterCredits: 600,
        });

        process.env.GATE_MOSQUITO_MISTING = 'true';
        const mistingOn = generateEstimate({
          ...PROPERTY,
          services: {
            mosquito_misting: true,
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 1 },
          },
        });
        expect(mistingOn.lineItems.find((l) => l.service === 'palm_injection')).toMatchObject({
          stackedWithScheduledVisit: true,
          minPerVisit: 95,
          annualAfterCredits: 500,
        });
      });
    } finally {
      if (prevMisting === undefined) delete process.env.GATE_MOSQUITO_MISTING;
      else process.env.GATE_MOSQUITO_MISTING = prevMisting;
    }
  });

  test('saved Lethal Bronzing lab test fee replays unchanged after Settings rate changes, while new selections use live rates', () => {
    const { PALM } = require('../services/pricing-engine/constants');
    const priorPool = PALM.labTestPoolFee;
    const priorPerPalm = PALM.labTestPerPalmFee;
    try {
      withGate('true', () => {
        const indivQuote = generateEstimate({
          ...PROPERTY,
          services: {
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 3, labTestMode: 'individual' },
          },
        });
        const savedIndiv = { engineResult: indivQuote, result: mapV1ToLegacyShape(indivQuote) };
        const indivSignals = savedFloorReplaySignals(savedIndiv);
        expect(indivSignals).toMatchObject({
          palmLabTestFeeReplay: 180,
          palmLabTestModeReplay: 'individual',
          palmLabTestPalmCountReplay: 3,
        });

        const poolQuote = generateEstimate({
          ...PROPERTY,
          services: {
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 3, labTestMode: 'pool' },
          },
        });
        const savedPool = { engineResult: poolQuote, result: mapV1ToLegacyShape(poolQuote) };
        const poolSignals = savedFloorReplaySignals(savedPool);
        expect(poolSignals).toMatchObject({ palmLabTestFeeReplay: 100, palmLabTestModeReplay: 'pool' });

        // Admin Pricing Settings raises both lab fees after quotes were issued.
        PALM.labTestPerPalmFee = 75;
        PALM.labTestPoolFee = 125;

        // Unrelated revision on saved individual quote keeps $180 and $60/palm detail.
        const replayedIndiv = generateEstimate({
          ...PROPERTY,
          services: {
            pest: { frequency: 'quarterly' },
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 3, labTestMode: 'individual' },
          },
          ...indivSignals,
        });
        expect(replayedIndiv.lineItems.find((l) => l.service === 'palm_lethal_bronzing_lab_test')).toMatchObject({
          price: 180,
          detail: '3 × $60/palm UF IFAS sample',
        });

        // Saved pool quote keeps $100.
        const replayedPool = generateEstimate({
          ...PROPERTY,
          services: {
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 3, labTestMode: 'pool' },
          },
          ...poolSignals,
        });
        expect(replayedPool.lineItems.find((l) => l.service === 'palm_lethal_bronzing_lab_test').price).toBe(100);

        // Opt-out removal + restore preserves the quoted lab fee.
        const removed = {
          engineResult: { lineItems: [] },
          serviceOptOut: { events: [{ serviceKey: 'palm_injection', included: false, provenance: { floorSignals: indivSignals } }] },
        };
        expect(savedFloorReplaySignals(removed).palmLabTestFeeReplay).toBe(180);

        // Changing mode, palm count, or newly adding palm_injection uses live rates; mode 'none' drops the fee.
        const switchedToIndividual = generateEstimate({
          ...PROPERTY,
          services: {
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 3, labTestMode: 'individual' },
          },
          ...poolSignals,
        });
        expect(switchedToIndividual.lineItems.find((l) => l.service === 'palm_lethal_bronzing_lab_test').price).toBe(225);

        const changedCount = generateEstimate({
          ...PROPERTY,
          services: {
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 4, labTestMode: 'individual' },
          },
          ...indivSignals,
        });
        expect(changedCount.lineItems.find((l) => l.service === 'palm_lethal_bronzing_lab_test').price).toBe(300);

        const newlyAdded = generateEstimate({
          ...PROPERTY,
          addedServiceKeys: ['palm_injection'],
          services: {
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 3, labTestMode: 'individual' },
          },
          ...indivSignals,
        });
        expect(newlyAdded.lineItems.find((l) => l.service === 'palm_lethal_bronzing_lab_test').price).toBe(225);

        const clearedLab = generateEstimate({
          ...PROPERTY,
          services: {
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 3, labTestMode: 'none' },
          },
          ...indivSignals,
        });
        expect(clearedLab.lineItems.find((l) => l.service === 'palm_lethal_bronzing_lab_test')).toBeUndefined();

        // Explicit $0 pool fee quote stays $0 on replay even after Settings raises labTestPoolFee to $125.
        PALM.labTestPoolFee = 0;
        const zeroPoolQuote = generateEstimate({
          ...PROPERTY,
          services: {
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 2, labTestMode: 'pool' },
          },
        });
        const zeroMapped = mapV1ToLegacyShape(zeroPoolQuote);
        expect(zeroMapped.results.injection).toMatchObject({ labTestMode: 'pool', labTestFee: 0 });
        const zeroSignals = savedFloorReplaySignals({ result: zeroMapped });
        expect(zeroSignals).toMatchObject({ palmLabTestFeeReplay: 0, palmLabTestModeReplay: 'pool' });

        PALM.labTestPoolFee = 125;
        const replayedZeroPool = generateEstimate({
          ...PROPERTY,
          services: {
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 2, labTestMode: 'pool' },
          },
          ...zeroSignals,
        });
        expect(replayedZeroPool.lineItems.find((l) => l.service === 'palm_injection')).toMatchObject({
          labTestMode: 'pool',
          labTestFee: 0,
        });
        expect(replayedZeroPool.lineItems.find((l) => l.service === 'palm_lethal_bronzing_lab_test')).toBeUndefined();

        // /calculate-estimate translator forwards palmInjection.labTestMode to services.palm and keeps blank treatment count undefined.
        const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
        expect(typeof translateV2CallToV1Input).toBe('function');
        const translated = translateV2CallToV1Input(
          { homeSqFt: 2200, lotSqFt: 9500, stories: 1, palmCount: 3 },
          ['PALM_INJECTION'],
          { palmInjection: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', labTestMode: 'pool' } },
        );
        expect(translated.services.palm.labTestMode).toBe('pool');
        expect(translated.services.palm.palmCount).toBeUndefined();
        expect(translated.services.palm.measurements).toBeUndefined();
      });
    } finally {
      PALM.labTestPoolFee = priorPool;
      PALM.labTestPerPalmFee = priorPerPalm;
    }
  });

  test('lawnV2FeatureFlags exposes palmPricingV2 only when GATE_PALM_PRICING_V2 is exactly true', () => {
    const { lawnV2FeatureFlags } = require('../config/feature-gates');
    withGate(undefined, () => {
      expect(lawnV2FeatureFlags().palmPricingV2).toBeUndefined();
    });
    withGate('false', () => {
      expect(lawnV2FeatureFlags().palmPricingV2).toBeUndefined();
    });
    withGate('true', () => {
      expect(lawnV2FeatureFlags().palmPricingV2).toBe(true);
    });
  });

  test('computePublicPricingRanges sweeps cleanly under GATE_PALM_PRICING_V2 without 503 errors and invalidates cache on flip', () => {
    const { computePublicPricingRanges } = require('../services/pricing-engine/public-ranges');
    const v1 = withGate(undefined, () => computePublicPricingRanges());
    expect(v1.errors).toEqual([]);
    const v1Palm = v1.services.find((s) => s.key === 'palm_injection');
    expect(v1Palm.low).toBeLessThan(100);

    // Without refresh:true, flipping GATE_PALM_PRICING_V2 must invalidate the memoized cache via gateSignature.
    const v2 = withGate('true', () => computePublicPricingRanges());
    expect(v2.errors).toEqual([]);
    const v2Palm = v2.services.find((s) => s.key === 'palm_injection');
    expect(v2Palm).toMatchObject({ key: 'palm_injection', low: 125, high: 150 });
    expect(v2Palm.notes).not.toMatch(/per visit|\$\s*\d[\d,.]*\s*\/\s*visit/i);
  });

  test('frozenPrepayOneTimeLines and acceptance invoice helpers include the quoted palm lab test fee', () => {
    const converter = require('../services/estimate-converter');
    withGate('true', () => {
      const indivEst = generateEstimate({
        ...PROPERTY,
        services: {
          palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 3, labTestMode: 'individual' },
        },
      });
      const savedIndiv = { engineResult: indivEst, result: mapV1ToLegacyShape(indivEst) };
      const prepayLines = converter.frozenPrepayOneTimeLines(savedIndiv);
      expect(prepayLines).toMatchObject({ palmLabTest: 180, total: 180 });
      expect(prepayLines.palmLabTestDescription).toContain('UF Lethal Bronzing Lab Test');

      const invoiceLines = converter.palmLabTestInvoiceLines(converter.frozenPalmLabTestFee(savedIndiv));
      expect(invoiceLines).toEqual([
        expect.objectContaining({
          unit_price: 180,
          quantity: 1,
          kind: 'palm_lethal_bronzing_lab_test',
        }),
      ]);

      const poolEst = generateEstimate({
        ...PROPERTY,
        services: {
          palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 2, labTestMode: 'pool' },
        },
      });
      expect(converter.frozenPrepayOneTimeLines({ result: mapV1ToLegacyShape(poolEst) })).toMatchObject({
        palmLabTest: 100,
        total: 100,
      });

      const noLabEst = generateEstimate({
        ...PROPERTY,
        services: {
          palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 2, labTestMode: 'none' },
        },
      });
      const noLabLines = converter.frozenPrepayOneTimeLines({ result: mapV1ToLegacyShape(noLabEst) });
      expect(noLabLines.palmLabTest).toBeUndefined();
      expect(noLabLines.total).toBe(0);
      expect(converter.palmLabTestInvoiceLines(converter.frozenPalmLabTestFee({ result: mapV1ToLegacyShape(noLabEst) }))).toEqual([]);

      // Public acceptance invoice-mode builder & standard acceptance path carry frozenPalmLabTestFee.
      const estimatePublic = require('../routes/estimate-public');
      const buildDraft = estimatePublic._internals?.buildInvoiceModeEstimateDraft;
      if (typeof buildDraft === 'function') {
        const draft = buildDraft({
          estimate: { id: 'est-lb-1', monthly_total: 125 },
          estData: savedIndiv,
          treatAsOneTime: false,
          recurringSvcList: [{ name: 'Palm Injection', service: 'palm_injection' }],
          recurringFirstVisitAmount: 375,
          palmLabTest: converter.frozenPalmLabTestFee(savedIndiv),
        });
        expect(draft.amount).toBe(555);
        expect(draft.lineItems).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'palm_lethal_bronzing_lab_test', unit_price: 180 }),
        ]));
      }
      const pubSrc = require('fs').readFileSync(require('path').join(__dirname, '../routes/estimate-public.js'), 'utf8');
      expect(pubSrc).toContain('acceptedPalmLabTest = treatAsOneTime ? null : EstimateConverter.frozenPalmLabTestFee(conversionEstData)');
      expect(pubSrc).toContain('EstimateConverter.palmLabTestInvoiceLines(acceptedPalmLabTest)');
      expect(pubSrc).toContain('|| acceptedPalmLabTestAmount > 0');
      expect(pubSrc).toContain('frozenPalmLabTestFee(acceptedEstDataForPricing)');
      expect(pubSrc).toContain('palmLabTestFee:');
      expect(pubSrc).toContain('prepayGrossBase = Math.round((prepayGrossBaseWithoutLab + palmLabTestDueToday) * 100) / 100');

      const convSrc = require('fs').readFileSync(require('path').join(__dirname, '../services/estimate-converter.js'), 'utf8');
      expect(convSrc).toContain('- palmLabTestAmount(palmLabTest)');
      const renewalsSrc = require('fs').readFileSync(require('path').join(__dirname, '../services/annual-prepay-renewals.js'), 'utf8');
      expect(renewalsSrc).toContain('mistingInstallLinesTotal(lines) + palmLabTestLinesTotal(lines)');
      const viewSrc = require('fs').readFileSync(require('path').join(__dirname, '../../client/src/pages/EstimateViewPage.jsx'), 'utf8');
      expect(viewSrc).toContain("[pricing?.palmLabTestFee, 'UF Lethal Bronzing Lab Test'],");

      // Manual prepay acceptance exempts the invoiced UF lab test row instead of blocking it as uninvoiced.
      const manualAccept = require('../services/estimate-manual-acceptance');
      if (typeof manualAccept._internals?.manualPrepayBlockingOneTimeCharge === 'function') {
        expect(manualAccept._internals.manualPrepayBlockingOneTimeCharge({ estimate_data: savedIndiv })).toBe(false);
      }
    });
  });

  test('oneTimePest does not stack recurring palm min, mapped V2 assessment stays unpriced after gate rollback, and constructor labTestMode throws', async () => {
    const { PALM } = require('../services/pricing-engine/constants');
    const { syncConstantsFromDB } = require('../services/pricing-engine/db-bridge');

    withGate('true', () => {
      const withOneTime = generateEstimate({
        ...PROPERTY,
        services: {
          oneTimePest: { urgency: 'NONE' },
          palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 1 },
        },
      });
      const palm = withOneTime.lineItems.find((l) => l.service === 'palm_injection');
      expect(palm.stackedWithScheduledVisit).toBe(false);
      expect(palm.minPerVisit).toBe(150);
      expect(palm.annualAfterCredits).toBe(600);

      expect(() => pricePalmInjection({}, {
        treatmentType: 'lethalBronzing',
        palmStatus: 'healthy_preventive',
        palmCount: 2,
        labTestMode: 'constructor',
      })).toThrow(/labTestMode must be one of/i);
    });

    // Mapped-only V2 insecticide assessment (no engineResult, no results.injection) stays unpriced if gate rolls off.
    const v2InsectEst = withGate('true', () => generateEstimate({
      ...PROPERTY,
      services: { palm: { treatmentType: 'insecticide', palmCount: 2 } },
    }));
    const mappedOnly = { result: mapV1ToLegacyShape(v2InsectEst) };
    withGate(undefined, () => {
      const signals = savedFloorReplaySignals(mappedOnly);
      expect(signals.palmPricingV2Replay).toBe(true);
      const replayed = generateEstimate({
        ...PROPERTY,
        services: { palm: { treatmentType: 'insecticide', palmSize: 'small', palmCount: 2 } },
        ...signals,
      });
      const line = replayed.lineItems.find((l) => l.service === 'palm_injection');
      expect(line.quoteRequired).toBe(true);
      expect(line.annual).toBeNull();
    });

    // db-bridge config sync updates V2 minimums and lab fees, reflected in buildPalmLabTestLine.
    const savedPALM = {
      v2MinPerVisitStandalone: PALM.v2MinPerVisitStandalone,
      v2MinPerVisitStacked: PALM.v2MinPerVisitStacked,
      labTestPoolFee: PALM.labTestPoolFee,
      labTestPerPalmFee: PALM.labTestPerPalmFee,
    };
    const mockBridgeDb = (table) => {
      const rows = table === 'pricing_config'
        ? [{
          config_key: 'palm_pricing',
          data: {
            v2_min_per_visit_standalone: 165,
            v2_min_per_visit_stacked: 105,
            lab_test_pool_fee: 120,
            lab_test_per_palm_fee: 75,
          },
        }]
        : [];
      const query = { select: async () => rows, orderBy: () => query, then: (resolve) => resolve(rows) };
      return query;
    };
    mockBridgeDb.schema = { hasTable: async (name) => name === 'pricing_config' };
    try {
      await expect(syncConstantsFromDB(mockBridgeDb)).resolves.toBe(true);
      expect(PALM.v2MinPerVisitStandalone).toBe(165);
      expect(PALM.v2MinPerVisitStacked).toBe(105);
      expect(PALM.labTestPoolFee).toBe(120);
      expect(PALM.labTestPerPalmFee).toBe(75);
      withGate('true', () => {
        const est = generateEstimate({
          ...PROPERTY,
          services: {
            palm: { treatmentType: 'lethalBronzing', palmStatus: 'healthy_preventive', palmCount: 2, labTestMode: 'individual' },
          },
        });
        const labLine = est.lineItems.find((l) => l.service === 'palm_lethal_bronzing_lab_test');
        expect(labLine.price).toBe(150);
        expect(labLine.detail).toContain('$75/palm');
      });
    } finally {
      Object.assign(PALM, savedPALM);
    }
  });
});
