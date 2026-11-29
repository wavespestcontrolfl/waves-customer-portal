/**
 * Termite bait excluded from WaveGuard % discounts on NEW quotes only
 * (owner ruling 2026-11-28).
 *
 * Policy contract:
 *  - termite_bait STAYS in WAVEGUARD.qualifyingServices (still unlocks
 *    Silver/Gold/Platinum for the customer's other qualifying recurring lines).
 *  - termite_bait joins WAVEGUARD.excludedFromPercentDiscount so new quotes
 *    apply 0% WaveGuard/bundle/manual % discount to termite_bait itself.
 *  - Saved estimates priced before the rule replay frozen with their original
 *    tier % via pricingMetadata.legacyTermiteBaitPercentDiscount (server-derived
 *    only; client spoofing stripped by CLIENT_IDENTITY_FIELDS).
 */
const fs = require('fs');
const path = require('path');

const { WAVEGUARD } = require('../services/pricing-engine/constants');
const {
  serviceCountsTowardWaveGuardTier,
  serviceExcludedFromPercentDiscount,
  getEffectiveDiscount,
} = require('../services/pricing-engine/discount-engine');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const replay = require('../services/estimate-floor-signal-replay');
const { CLIENT_IDENTITY_FIELDS, sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { compactLineItem } = require('../services/lead-estimate-automation');
const {
  recurringServiceReceivesTierDiscount,
  recurringServiceCountsTowardTier,
  invalidateSendSnapshotPricingBundle,
} = require('../routes/estimate-public');
const migration = require('../models/migrations/20261129050000_termite_bait_exclude_pct_discount_rule');

const HOME = {
  homeSqFt: 2000,
  stories: 1,
  lotSqFt: 8000,
  propertyType: 'single_family',
  measuredTurfSf: 3500,
};

const lineOf = (est, svc) => est.lineItems.find((l) => l.service === svc);

describe('termite_bait % discount exclusion policy (owner 2026-11-28)', () => {
  test('stays in qualifyingServices while registered in excludedFromPercentDiscount', () => {
    expect(WAVEGUARD.qualifyingServices).toContain('termite_bait');
    expect(serviceCountsTowardWaveGuardTier('termite_bait')).toBe(true);
    expect(WAVEGUARD.excludedFromPercentDiscount.termite_bait).toBe(true);
    expect(serviceExcludedFromPercentDiscount('termite_bait')).toBe(true);

    const silver = { tier: 'silver', discount: 0.10 };
    expect(getEffectiveDiscount('termite_bait', silver).effectiveDiscount).toBe(0);
    expect(getEffectiveDiscount('termite_bait', silver, { ignorePercentExclusion: true }).effectiveDiscount).toBe(0.10);
  });

  test('fresh Pest + Termite Bait quote unlocks Silver 10% on Pest while charging 0% discount on Termite Bait', () => {
    const est = generateEstimate({
      ...HOME,
      services: {
        pest: { frequency: 'quarterly' },
        termite: { system: 'trelona' },
      },
    });
    const pest = lineOf(est, 'pest_control');
    const tb = lineOf(est, 'termite_bait');

    expect(est.waveGuard.tier).toBe('silver');
    expect(est.waveGuard.qualifyingCount).toBe(2);
    expect(est.pricingMetadata.legacyTermiteBaitPercentDiscount).toBe(false);

    expect(pest.annualAfterDiscount).toBeCloseTo(pest.annual * 0.90, 2);
    expect(tb.annualAfterDiscount).toBe(tb.annual);
    expect(tb.discount.effectiveDiscount).toBe(0);
    expect(tb.discountable).toBe(false);
    expect(tb.excludeFromPctDiscount).toBe(true);
    expect(tb.countsTowardWaveGuardTier).toBe(true);
    expect(tb.legacyTermiteBaitPercentDiscount).toBe(false);

    // WaveGuard savings equals ONLY the 10% saved on Pest.
    expect(est.summary.waveGuardSavings).toBeCloseTo(pest.annual - pest.annualAfterDiscount, 2);

    // Mapped legacy envelope preserves both tier-counting and 0% discount flags.
    const mapped = mapV1ToLegacyShape(est);
    const tbRow = mapped.recurring.services.find((s) => s.service === 'termite_bait');
    expect(tbRow).toMatchObject({
      service: 'termite_bait',
      countsTowardWaveGuardTier: true,
      waveGuardTierEligible: true,
      discountable: false,
      waveGuardDiscountEligible: false,
      excludeFromPctDiscount: true,
      legacyTermiteBaitPercentDiscount: false,
    });
    expect(recurringServiceCountsTowardTier(tbRow)).toBe(true);
    expect(recurringServiceReceivesTierDiscount(tbRow)).toBe(false);
  });

  test('fresh 4-service Platinum bundle gives 20% on Pest/Lawn/T&S and 0% on Termite Bait', () => {
    const est = generateEstimate({
      ...HOME,
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', tier: 'enhanced' },
        treeShrub: { tier: 'standard' },
        termite: { system: 'trelona' },
      },
    });
    expect(est.waveGuard.tier).toBe('platinum');
    expect(est.waveGuard.qualifyingCount).toBe(4);

    const tb = lineOf(est, 'termite_bait');
    const pest = lineOf(est, 'pest_control');
    const ts = lineOf(est, 'tree_shrub');
    expect(tb.annualAfterDiscount).toBe(tb.annual);
    expect(pest.annualAfterDiscount).toBeCloseTo(pest.annual * 0.80, 2);
    expect(ts.annualAfterDiscount).toBeCloseTo(ts.annual * 0.80, 2);
  });

  test('saved legacy estimates replay frozen with their original WaveGuard tier % on termite_bait', () => {
    const fresh = generateEstimate({
      ...HOME,
      services: { pest: { frequency: 'quarterly' }, termite: { system: 'trelona' } },
    });
    const tbFresh = lineOf(fresh, 'termite_bait');

    // Legacy replay with explicit server-derived stamp preserves Silver 10%.
    const legacy = generateEstimate({
      ...HOME,
      legacyTermiteBaitPercentDiscount: true,
      services: { pest: { frequency: 'quarterly' }, termite: { system: 'trelona' } },
    });
    const tbLegacy = lineOf(legacy, 'termite_bait');
    expect(legacy.pricingMetadata.legacyTermiteBaitPercentDiscount).toBe(true);
    expect(tbLegacy.annualAfterDiscount).toBeCloseTo(tbFresh.annual * 0.90, 2);
    expect(tbLegacy.discountable).toBe(true);
    expect(tbLegacy.excludeFromPctDiscount).toBe(false);
    expect(tbLegacy.legacyTermiteBaitPercentDiscount).toBe(true);

    const legacyMapped = mapV1ToLegacyShape(legacy);
    const legacyRow = legacyMapped.recurring.services.find((s) => s.service === 'termite_bait');
    expect(recurringServiceReceivesTierDiscount(legacyRow)).toBe(true);

    // Unstamped saved estimate priced before today reads legacyTermiteBaitPercentDiscount = true.
    const unstamped = {
      engineResult: {
        lineItems: [{ service: 'termite_bait', annual: 288, monthly: 24 }],
        pricingMetadata: { legacyLawnOneLane: false },
      },
    };
    expect(replay.savedLegacyTermiteBaitPercentDiscountSignal(unstamped)).toEqual({ legacyTermiteBaitPercentDiscount: true });
    expect(replay.savedFloorReplaySignals(unstamped).legacyTermiteBaitPercentDiscount).toBe(true);

    // Fresh stamped estimate reads false.
    expect(replay.savedLegacyTermiteBaitPercentDiscountSignal({ engineResult: fresh }))
      .toEqual({ legacyTermiteBaitPercentDiscount: false });

    // Inputs-only draft asking for termite bait reads true (predates the rule).
    expect(replay.savedLegacyTermiteBaitPercentDiscountSignal({ inputs: { svcTermiteBait: true } }))
      .toEqual({ legacyTermiteBaitPercentDiscount: true });
    expect(replay.savedLegacyTermiteBaitPercentDiscountSignal({ engineRequest: { selectedServices: ['TERMITE_BAIT'] } }))
      .toEqual({ legacyTermiteBaitPercentDiscount: true });
    expect(replay.savedLegacyTermiteBaitPercentDiscountSignal({ engineInputs: { services: { termite: { system: 'trelona' } } } }))
      .toEqual({ legacyTermiteBaitPercentDiscount: true });

    // Empty estimate pins nothing (undefined overwrites any stale input flag).
    expect(replay.savedLegacyTermiteBaitPercentDiscountSignal({})).toEqual({ legacyTermiteBaitPercentDiscount: undefined });
    expect({ legacyTermiteBaitPercentDiscount: true, ...replay.savedFloorReplaySignals({}) }.legacyTermiteBaitPercentDiscount)
      .toBeUndefined();
  });

  test('send-snapshot invalidation freezes legacyTermiteBaitPercentDiscount before dropping pricingBundle', () => {
    const preChange = {
      engineInputs: { ...HOME, services: { pest: { frequency: 'quarterly' }, termite: { system: 'trelona' } } },
      sendSnapshot: { pricingBundle: { services: [{ key: 'termite_bait', annual: 259.2 }] } },
    };
    invalidateSendSnapshotPricingBundle(preChange);
    expect(preChange.sendSnapshot.legacyTermiteBaitPercentDiscount).toBe(true);
    expect(replay.savedLegacyTermiteBaitPercentDiscountSignal(preChange))
      .toEqual({ legacyTermiteBaitPercentDiscount: true });
  });

  test('client identity sanitizer strips spoofed legacyTermiteBaitPercentDiscount and all persistence paths propagate the stamp', () => {
    expect(CLIENT_IDENTITY_FIELDS).toContain('legacyTermiteBaitPercentDiscount');
    expect(sanitizeClientIdentityFields({ legacyTermiteBaitPercentDiscount: true })).toEqual({});

    const fresh = generateEstimate({
      ...HOME,
      services: { pest: { frequency: 'quarterly' }, termite: { system: 'trelona' } },
    });
    expect(compactLineItem(lineOf(fresh, 'termite_bait')).legacyTermiteBaitPercentDiscount).toBe(false);

    const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
    expect(read('../routes/admin-estimates.js')).toContain('savedLegacyTermiteBaitPercentDiscountSignal');
    expect(read('../routes/public-quote.js')).toContain('legacyTermiteBaitPercentDiscount');
    expect(read('../services/lead-estimate-automation.js')).toContain('legacyTermiteBaitPercentDiscount');
    expect(read('../services/estimate-add-service-request.js')).toContain("'legacyTermiteBaitPercentDiscount'");
    expect(read('../services/rate-review.js')).toContain("'legacyTermiteBaitPercentDiscount'");
  });
});

describe('migration 20261129050000_termite_bait_exclude_pct_discount_rule', () => {
  function fakeKnex(initialState = {}) {
    const state = {
      service_discount_rules: initialState.service_discount_rules ? [...initialState.service_discount_rules.map((r) => ({ ...r }))] : [],
      pricing_config_audit: initialState.pricing_config_audit ? [...initialState.pricing_config_audit.map((r) => ({ ...r }))] : [],
    };
    let nextAuditId = state.pricing_config_audit.length + 1;

    const knex = (table) => {
      const filters = [];
      let inFilter = null;
      let orderDesc = false;
      const match = (row) => {
        for (const f of filters) {
          for (const [k, v] of Object.entries(f)) {
            if (row[k] !== v) return false;
          }
        }
        if (inFilter && !inFilter.vals.includes(row[inFilter.col])) return false;
        return true;
      };
      const q = {
        where(obj) { filters.push(obj); return q; },
        whereIn(col, vals) { inFilter = { col, vals }; return q; },
        forUpdate() { return q; },
        orderBy(_col, dir) { orderDesc = String(dir || '').toLowerCase() === 'desc'; return q; },
        async first() {
          const rows = state[table].filter(match);
          if (orderDesc) rows.sort((a, b) => (b.id || 0) - (a.id || 0));
          return rows[0] ? { ...rows[0] } : undefined;
        },
        async update(patch) {
          let count = 0;
          for (const row of state[table]) {
            if (match(row)) {
              Object.assign(row, patch);
              count += 1;
            }
          }
          return count;
        },
        async del() {
          const before = state[table].length;
          state[table] = state[table].filter((r) => !match(r));
          return before - state[table].length;
        },
        insert(row) {
          const run = async (ignoreConflict = false) => {
            if (table === 'service_discount_rules' && ignoreConflict
              && state[table].some((r) => r.service_key === row.service_key)) {
              return [];
            }
            const copy = { ...row };
            if (table === 'pricing_config_audit' && copy.id == null) copy.id = nextAuditId++;
            state[table].push(copy);
            return [copy];
          };
          const promise = run(false);
          promise.onConflict = () => ({
            ignore: () => {
              // Remove duplicate if already pushed synchronously — fakeKnex handles cleanly below.
              return promise;
            },
          });
          return promise;
        },
      };
      return q;
    };
    knex.fn = { now: () => '2026-11-29T00:00:00Z' };
    knex.schema = { hasTable: async (t) => Object.prototype.hasOwnProperty.call(state, t) };
    knex.state = state;
    return knex;
  }

  test('up updates existing termite_bait rule and down restores exact snapshot when unedited', async () => {
    const db = fakeKnex({
      service_discount_rules: [{
        service_key: 'termite_bait',
        tier_qualifier: true,
        exclude_from_pct_discount: false,
        notes: 'Full discount applies',
      }],
    });
    await migration.up(db);
    expect(db.state.service_discount_rules[0]).toMatchObject({
      service_key: 'termite_bait',
      tier_qualifier: true,
      exclude_from_pct_discount: true,
      notes: migration.UP_RULE_NOTES,
    });
    expect(db.state.pricing_config_audit).toHaveLength(1);

    await migration.down(db);
    expect(db.state.service_discount_rules[0]).toMatchObject({
      service_key: 'termite_bait',
      tier_qualifier: true,
      exclude_from_pct_discount: false,
      notes: 'Full discount applies',
    });
  });

  test('down preserves operator edits made after migration up', async () => {
    const db = fakeKnex({
      service_discount_rules: [{
        service_key: 'termite_bait',
        tier_qualifier: true,
        exclude_from_pct_discount: false,
        notes: 'Full discount applies',
      }],
    });
    await migration.up(db);
    // Simulate an operator editing discount_rules:termite_bait afterward
    db.state.pricing_config_audit.push({
      id: 99,
      config_key: 'discount_rules:termite_bait',
      changed_by: 'owner',
      reason: 'manual confirm',
    });
    await migration.down(db);
    expect(db.state.service_discount_rules[0].exclude_from_pct_discount).toBe(true);
  });

  test('up inserts rule when missing and down deletes only its unedited inserted row', async () => {
    const db = fakeKnex({ service_discount_rules: [] });
    await migration.up(db);
    expect(db.state.service_discount_rules).toHaveLength(1);
    expect(db.state.service_discount_rules[0]).toMatchObject({
      service_key: 'termite_bait',
      tier_qualifier: true,
      exclude_from_pct_discount: true,
    });
    await migration.down(db);
    expect(db.state.service_discount_rules).toHaveLength(0);
  });
});

describe('PR 1 pre-push Codex regression guards', () => {
  const {
    guardTermiteBaitPctExclusionOnClientFallbackSave,
  } = require('../services/admin-estimate-persistence');
  const {
    recurringServicesWithSupplements,
    resolveRecurringMonthlyParts,
  } = require('../routes/estimate-public');
  const {
    stampTermiteBaitPctExclusion,
    copyTermiteBaitPctExclusion,
    stampPricingRegimeMarker,
    stampFrozenCapsOnly,
    clearPricingRegimeMarker,
    hasPricingRegimeMarker,
    termiteBaitPctExcludedOnStoredRow,
  } = require('../services/booking/visit-financial-stamps');

  test('adding termite_bait to a legacy unstamped Pest-only estimate prices termite_bait at 0% and stamps false, while adding mosquito to a legacy Pest+Termite Bait estimate preserves termite_bait %', () => {
    const baseInput = {
      ...HOME,
      services: {
        pest: { frequency: 'quarterly' },
        termite: { system: 'trelona' },
      },
      legacyTermiteBaitPercentDiscount: true,
    };

    const addedBait = generateEstimate({ ...baseInput, addedServiceKeys: ['termite_bait'] });
    const addedBaitLine = addedBait.lineItems.find((li) => li.service === 'termite_bait');
    expect(addedBaitLine.discount.effectiveDiscount).toBe(0);
    expect(addedBaitLine.legacyTermiteBaitPercentDiscount).toBe(false);
    expect(addedBait.pricingMetadata.legacyTermiteBaitPercentDiscount).toBe(false);

    const addedMosquito = generateEstimate({
      ...baseInput,
      services: { ...baseInput.services, mosquito: { lotSqFt: 8000 } },
      addedServiceKeys: ['mosquito'],
    });
    const keptBaitLine = addedMosquito.lineItems.find((li) => li.service === 'termite_bait');
    expect(keptBaitLine.discount.effectiveDiscount).toBe(0.15); // Gold (3 qualifying services)
    expect(keptBaitLine.legacyTermiteBaitPercentDiscount).toBe(true);
    expect(addedMosquito.pricingMetadata.legacyTermiteBaitPercentDiscount).toBe(true);
  });

  test('CLIENT_FALLBACK guard rejects fresh payloads claiming retired termite_bait % discount and keeps legacy stamp server-derived', () => {
    // 1. Fresh payload with row flag claiming discountable: true -> 409
    expect(() => guardTermiteBaitPctExclusionOnClientFallbackSave({
      result: {
        recurring: {
          discount: 10,
          savings: 50,
          services: [
            { service: 'pest_control', annual: 500 },
            { service: 'termite_bait', annual: 420, discountable: true },
          ],
        },
      },
    })).toThrow(/retired percentage discount/i);

    // 2. Fresh payload without explicit row flags whose recurring.savings includes termite_bait 10% -> 409
    expect(() => guardTermiteBaitPctExclusionOnClientFallbackSave({
      result: {
        recurring: {
          discount: 10,
          savings: 92, // 10% of (500 + 420) instead of 10% of 500 (50)
          services: [
            { service: 'pest_control', annual: 500 },
            { service: 'termite_bait', annual: 420 },
          ],
        },
      },
    })).toThrow(/retired percentage discount/i);

    // 2b. Real mapped fresh Pest + Termite Bait quote uses fractional recurring.discount (0.10) and PASSES cleanly!
    const realFresh = generateEstimate({
      ...HOME,
      services: { pest: { frequency: 'quarterly' }, termite: { system: 'trelona' } },
    });
    const realMapped = mapV1ToLegacyShape(realFresh);
    expect(realMapped.recurring.discount).toBe(0.10);
    expect(() => guardTermiteBaitPctExclusionOnClientFallbackSave({ result: realMapped })).not.toThrow();

    // 2c. Fractional recurring.discount (0.10) with inflated savings including termite_bait -> 409!
    expect(() => guardTermiteBaitPctExclusionOnClientFallbackSave({
      result: {
        recurring: {
          discount: 0.10,
          savings: 92, // 0.10 * (500 + 420) instead of 0.10 * 500 = 50
          services: [
            { service: 'pest_control', annual: 500 },
            { service: 'termite_bait', annual: 420 },
          ],
        },
      },
    })).toThrow(/retired percentage discount/i);

    // 3. Fresh clean payload with forged pricingMetadata.legacyTermiteBaitPercentDiscount: true -> forced false
    const forgedClean = {
      result: {
        pricingMetadata: { legacyTermiteBaitPercentDiscount: true },
        recurring: {
          discount: 0.10,
          savings: 50,
          services: [
            { service: 'pest_control', annual: 500 },
            { service: 'termite_bait', annual: 420, discountable: false, excludeFromPctDiscount: true },
          ],
        },
      },
    };
    guardTermiteBaitPctExclusionOnClientFallbackSave(forgedClean);
    expect(forgedClean.result.pricingMetadata.legacyTermiteBaitPercentDiscount).toBe(false);
    expect(forgedClean.result.recurring.services[1].legacyTermiteBaitPercentDiscount).toBe(false);

    // 4. Legacy revision keeps true only when storedEstimateData is legacy
    const legacyRev = {
      result: {
        recurring: {
          discount: 10,
          savings: 92,
          services: [
            { service: 'pest_control', annual: 500 },
            { service: 'termite_bait', annual: 420, discountable: true },
          ],
        },
      },
    };
    const storedLegacy = {
      result: {
        recurring: {
          services: [{ service: 'pest_control', annual: 500 }, { service: 'termite_bait', annual: 420 }],
        },
      },
    };
    guardTermiteBaitPctExclusionOnClientFallbackSave(legacyRev, { storedEstimateData: storedLegacy });
    expect(legacyRev.result.pricingMetadata.legacyTermiteBaitPercentDiscount).toBe(true);
    expect(legacyRev.result.recurring.services[1].legacyTermiteBaitPercentDiscount).toBe(true);
  });

  test('raw saved unstamped engineResult.lineItems preserves legacy termite_bait discount eligibility through recurringServicesWithSupplements', () => {
    const rawSavedLegacy = {
      engineResult: {
        lineItems: [
          { service: 'pest_control', annual: 528, monthly: 44 },
          { service: 'termite_bait', annual: 420, monthly: 35 },
        ],
      },
    };
    const rows = recurringServicesWithSupplements(rawSavedLegacy.engineResult, rawSavedLegacy);
    const bait = rows.find((r) => r.service === 'termite_bait');
    expect(bait.waveGuardDiscountEligible).toBe(true);
    expect(bait.legacyTermiteBaitPercentDiscount).toBe(true);

    // Fresh stamped engineResult stays excluded
    const rawFresh = {
      engineResult: {
        pricingMetadata: { legacyTermiteBaitPercentDiscount: false },
        lineItems: [
          { service: 'pest_control', annual: 528, monthly: 44 },
          { service: 'termite_bait', annual: 420, monthly: 35, discountable: false, excludeFromPctDiscount: true, legacyTermiteBaitPercentDiscount: false },
        ],
      },
    };
    const freshRows = recurringServicesWithSupplements(rawFresh.engineResult, rawFresh);
    const freshBait = freshRows.find((r) => r.service === 'termite_bait');
    expect(freshBait.waveGuardDiscountEligible).toBe(false);
    expect(freshBait.legacyTermiteBaitPercentDiscount).toBe(false);
  });

  test('visit-financial-stamps preserves termite_bait_pct_excluded across regime stamp and anchored-split clear without forging pricing_regime', () => {
    const cols = { pricing_provenance: true };
    const row = {};
    stampTermiteBaitPctExclusion(row, cols, true);
    expect(termiteBaitPctExcludedOnStoredRow(row)).toBe(true);
    expect(hasPricingRegimeMarker(row)).toBe(false);

    stampPricingRegimeMarker(row, cols, { line: null, addons: {} });
    expect(termiteBaitPctExcludedOnStoredRow(row)).toBe(true);
    expect(hasPricingRegimeMarker(row)).toBe(true);

    clearPricingRegimeMarker(row);
    expect(termiteBaitPctExcludedOnStoredRow(row)).toBe(true);
    expect(hasPricingRegimeMarker(row)).toBe(false);

    // Unstamped row clears to exact null (unchanged)
    const unstamped = {};
    stampPricingRegimeMarker(unstamped, cols, { line: null, addons: {} });
    clearPricingRegimeMarker(unstamped);
    expect(unstamped.pricing_provenance).toBeNull();

    // Series-root cap freezing (stampFrozenCapsOnly + copyTermiteBaitPctExclusion) preserves source exclusion flag
    const newParent = { pricing_provenance: { termite_bait_pct_excluded: true } };
    const rootStamp = {};
    stampFrozenCapsOnly(rootStamp, cols, { line: { id: null, cap: null }, addons: {} });
    copyTermiteBaitPctExclusion(rootStamp, newParent, cols);
    expect(termiteBaitPctExcludedOnStoredRow(rootStamp)).toBe(true);
    expect(hasPricingRegimeMarker(rootStamp)).toBe(false);

    // Unchanged edit of legacy canonical row preserves unstamped posture (does not flip to excluded)
    const legacyCanonical = { pricing_provenance: { pricing_regime: 'discount_stack_v1', engine_version: 1, caps: { line: null, addons: {} } } };
    const editUpdates = {};
    stampPricingRegimeMarker(editUpdates, cols, { line: null, addons: {} });
    copyTermiteBaitPctExclusion(editUpdates, legacyCanonical, cols);
    expect(termiteBaitPctExcludedOnStoredRow(editUpdates)).toBe(false);
  });

  test('resolveRecurringMonthlyParts does not double-count solo fresh Termite Bait quotes while keeping legacy Termite Bait discountable', () => {
    const soloFresh = generateEstimate({
      ...HOME,
      services: { termite: { system: 'trelona' } },
    });
    const soloMapped = mapV1ToLegacyShape(soloFresh);
    const baitMo = soloMapped.recurring.services.find((s) => s.service === 'termite_bait').mo;
    const parts = resolveRecurringMonthlyParts({ monthly_total: baitMo }, { result: soloMapped });
    expect(parts.discountableBaseMonthly).toBe(0);
    expect(parts.nonDiscountableMonthly).toBe(baitMo);
    expect(parts.baseMonthly).toBe(baitMo);

    // Unstamped legacy solo termite_bait quote keeps its discountable base intact
    const legacySolo = {
      result: {
        recurring: {
          annualBeforeDiscount: baitMo * 12,
          services: [{ service: 'termite_bait', name: 'Termite Bait', mo: baitMo, annual: baitMo * 12 }],
        },
      },
    };
    const legacyParts = resolveRecurringMonthlyParts({ monthly_total: baitMo }, legacySolo);
    expect(legacyParts.discountableBaseMonthly).toBe(baitMo);
    expect(legacyParts.nonDiscountableMonthly).toBe(0);
    expect(legacyParts.baseMonthly).toBe(baitMo);
  });
});
