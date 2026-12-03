'use strict';

const { generateEstimate } = require('../services/pricing-engine');
const { pricePlugging, priceAreaAddOn } = require('../services/pricing-engine/service-pricing');
const { mapV1ToLegacyShape, gatedAddOnStaffRefusal, gatedAddOnCustomerRefusal } = require('../services/pricing-engine/v1-legacy-mapper');
const { quoteAreaAddOnHistory, areaAddOnLimitRefusal, HISTORY_CODE } = require('../services/area-addon-limits');
const { normalizeOneTimeBreakdown } = require('../routes/estimate-public');
const { areaAddOnsAvailability } = require('../routes/admin-pricing-config');
const { buildEstimateServiceRevisionDraft } = require('../services/estimate-add-service-request');
const { computePublicPricingRanges } = require('../services/pricing-engine/public-ranges');
const { areaAddOnReplayOverrides } = require('../services/estimate-area-addon-knob-replay');
const { pluggingReplayOverrides, applyUnchangedRevisionPricingKnobs } = require('../services/estimate-tree-shrub-knob-replay');
const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { resolveOneTimeServiceCopy } = require('../services/estimate-one-time-copy');
const { menuItem, publicSelectableService } = require('../services/public-services-menu');
const { pricingText } = require('../services/voice-agent/relay-context');
const { activeTools } = require('../services/voice-agent/relay-tools');
const { turfPricingV2Live, lawnV2FeatureFlags } = require('../config/feature-gates');
const { askedServiceLines } = require('../services/call-estimate-service-match');
const { serviceKeysFromContext } = require('../services/estimate-ai-context');
const { classifyServiceIntent } = require('../services/sms-service-intent');

const MEASURED = {
  homeSqFt: 2000,
  stories: 1,
  lotSqFt: 10000,
  measuredTurfSf: 5000,
  propertyType: 'single_family',
  zone: 'A',
  features: { shrubs: 'moderate', trees: 'moderate', complexity: 'moderate' },
};

describe('GATE_TURF_PRICING_V2 — Fire Ant $129 min, Quoting Unblock, and Plugging 12"-only whole-tray', () => {
  const savedEnv = {};
  const ENV_KEYS = ['GATE_TURF_PRICING_V2', 'GATE_AREA_ADDONS', 'GATE_ESTIMATOR_NEW_SERVICES_V1', 'VOICE_RELAY_CONTEXT_ENABLED'];

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    delete process.env.GATE_TURF_PRICING_V2;
    delete process.env.GATE_AREA_ADDONS;
    delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  test('gate defaults dark (false) and leaves Fire Ant, Plugging, public ranges, and Marin byte-identical when off', async () => {
    expect(turfPricingV2Live()).toBe(false);
    expect(lawnV2FeatureFlags().turfPricingV2).toBeUndefined();

    process.env.GATE_AREA_ADDONS = 'true';
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const fa2500 = generateEstimate({ ...MEASURED, services: { fireAnt: { areaSqFt: 2500 } } });
    expect(fa2500.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard').price).toBe(99);

    const plug6 = pricePlugging(500, 6);
    expect(plug6.price).toBeGreaterThan(0);
    expect(plug6.pluggingV2).toBeUndefined();

    const ranges = computePublicPricingRanges({ refresh: true });
    const plugRange = ranges.services.find((s) => s.key === 'lawn_plugging');
    expect(plugRange.high).toBeGreaterThan(10);

    const faMenu = menuItem({ service_key: 'area_addon_fire_ant_yard', name: 'Fire Ant Yard Treatment', category: 'lawn_care', billing_type: 'one_time' });
    const wsMenu = menuItem({ service_key: 'area_addon_web_sweep', name: 'Web Sweep', category: 'pest_control', billing_type: 'one_time' });
    expect(faMenu.public_instant_quote).toBe(false);
    expect(wsMenu.public_instant_quote).toBe(false);

    const marinDenied = await pricingText({ service: 'web_sweep' });
    expect(marinDenied).toMatch(/I can price these recurring plans/);
  });

  test('Fire Ant V2 raises standalone min to $129 (up to 5,000 sq ft), keeps $99 same-visit lawn member, and replays saved quotes safely', () => {
    process.env.GATE_AREA_ADDONS = 'true';
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const preV2 = generateEstimate({ ...MEASURED, services: { fireAnt: { areaSqFt: 2500 } } });
    const preV2Saved = { result: mapV1ToLegacyShape(preV2), engineResult: preV2 };
    expect(preV2.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard').price).toBe(99);

    // Flip GATE_TURF_PRICING_V2 ON (even with legacy gates OFF, Fire Ant & Web Sweep work).
    delete process.env.GATE_AREA_ADDONS;
    delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
    process.env.GATE_TURF_PRICING_V2 = 'true';
    expect(turfPricingV2Live()).toBe(true);
    expect(lawnV2FeatureFlags().turfPricingV2).toBe(true);

    const freshStandalone = generateEstimate({ ...MEASURED, services: { fireAnt: { areaSqFt: 2500 } } });
    const faStandalone = freshStandalone.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard');
    expect(faStandalone.price).toBe(129);
    expect(faStandalone.tierSqFt).toBe(5000);
    expect(faStandalone.pricingKnobs.tiers).toEqual([5000, 8000, 12000, 16000, 20000]);

    // Default Fire Ant alongside lawn stays standalone ($129) unless sameTripAddOn is explicitly requested
    const defaultWithLawn = generateEstimate({
      ...MEASURED,
      services: { lawn: { track: 'st_augustine', tier: 'enhanced' }, fireAnt: { areaSqFt: 2500 } },
    });
    expect(defaultWithLawn.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard')).toMatchObject({
      price: 129,
      visitContext: 'standalone',
    });

    const freshSameVisit = generateEstimate({
      ...MEASURED,
      services: { lawn: { track: 'st_augustine', tier: 'enhanced' }, fireAnt: { areaSqFt: 2500, visitContext: 'sameTripAddOn' } },
    });
    const faSameVisit = freshSameVisit.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard');
    expect(faSameVisit.price).toBe(99);
    expect(faSameVisit.visitContext).toBe('sameTripAddOn');

    // Area add-on Fire Ant shares the exact same $129 standalone / $99 same-visit pricing.
    expect(priceAreaAddOn('fire_ant_yard', { areaSqFt: 2500, visitContext: 'standalone' }).price).toBe(129);
    expect(priceAreaAddOn('fire_ant_yard', { areaSqFt: 2500, visitContext: 'sameTripAddOn' }).price).toBe(99);
    expect(priceAreaAddOn('web_sweep', { visitContext: 'standalone' }).price).toBe(89);
    expect(priceAreaAddOn('web_sweep', { visitContext: 'sameTripAddOn' }).price).toBe(59);

    // Replay of pre-V2 $99 saved quote stays $99 even while GATE_TURF_PRICING_V2 is ON.
    const replayedPreV2 = generateEstimate({
      ...MEASURED,
      services: { fireAnt: { areaSqFt: 2500 } },
      savedEstimateReplay: true,
      ...areaAddOnReplayOverrides(preV2Saved),
    });
    expect(replayedPreV2.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard').price).toBe(99);

    // Standalone Fire Ant without a qualifying lawn host cannot claim sameTripAddOn ($99).
    const unbundledSameTripAttempt = generateEstimate({
      ...MEASURED,
      services: { fireAnt: { areaSqFt: 2500, visitContext: 'sameTripAddOn' } },
    });
    expect(unbundledSameTripAttempt.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard').price).toBe(129);

    // Replay of bundled Lawn + Fire Ant ($99 same-visit) preserves $99 even through savedEstimateReplay.
    const sameVisitSaved = { result: mapV1ToLegacyShape(freshSameVisit), engineResult: freshSameVisit };
    const replayedSameVisit = generateEstimate({
      ...MEASURED,
      services: { lawn: { track: 'st_augustine', tier: 'enhanced' }, fireAnt: { areaSqFt: 2500 } },
      savedEstimateReplay: true,
      ...areaAddOnReplayOverrides(sameVisitSaved),
    });
    expect(replayedSameVisit.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard').price).toBe(99);

    // Removing lawn care from that saved bundle drops the same-visit discount back to $129 standalone.
    const removedLawnReplay = generateEstimate({
      ...MEASURED,
      services: { fireAnt: { areaSqFt: 2500 } },
      savedEstimateReplay: true,
      ...areaAddOnReplayOverrides(sameVisitSaved),
    });
    expect(removedLawnReplay.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard').price).toBe(129);

    // Saved Web Sweep sold under GATE_TURF_PRICING_V2 remains replayable even after BOTH gates turn OFF.
    const wsEst = generateEstimate({
      ...MEASURED,
      services: { areaAddOns: [{ key: 'web_sweep' }], areaAddOnVisit: 'standalone' },
    });
    const wsSaved = { result: mapV1ToLegacyShape(wsEst), engineResult: wsEst };
    delete process.env.GATE_TURF_PRICING_V2;
    delete process.env.GATE_AREA_ADDONS;
    const replayedWsAfterOff = generateEstimate({
      ...MEASURED,
      services: { areaAddOns: [{ key: 'web_sweep' }], areaAddOnVisit: 'standalone' },
      savedEstimateReplay: true,
      ...areaAddOnReplayOverrides(wsSaved),
    });
    expect(replayedWsAfterOff.lineItems.find((l) => l.addOnKey === 'web_sweep').price).toBe(89);

    // Replay of V2 $129 saved quote stays $129 even if GATE_TURF_PRICING_V2 flips OFF.
    const v2Saved = { result: mapV1ToLegacyShape(freshStandalone), engineResult: freshStandalone };
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const replayedV2AfterOff = generateEstimate({
      ...MEASURED,
      services: { fireAnt: { areaSqFt: 2500 } },
      savedEstimateReplay: true,
      ...areaAddOnReplayOverrides(v2Saved),
    });
    expect(replayedV2AfterOff.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard').price).toBe(129);
  });

  test('Plugging V2 enforces 12"-only whole 64-plug trays <=4 trays, custom-quotes >4 trays, updates ranges/copy, and replays safely', () => {
    // Pre-V2 saved quote (9" spacing, 500 sq ft)
    const preV2 = generateEstimate({ ...MEASURED, services: { plugging: { area: 500, spacing: 9 } } });
    const preV2Line = preV2.lineItems.find((l) => l.service === 'plugging');
    expect(preV2Line.price).toBeGreaterThan(0);
    const preV2Saved = { result: mapV1ToLegacyShape(preV2), engineResult: preV2 };

    process.env.GATE_TURF_PRICING_V2 = 'true';

    // 6" and 9" spacing rejected on fresh V2 quotes
    expect(() => pricePlugging(64, 6)).toThrow(/pluggingSpacing/);
    expect(() => pricePlugging(64, 9)).toThrow(/pluggingSpacing/);

    // 1 tray (30 sq ft still pays for 1 whole 64-plug tray at $109.76 + drive/setup + 80 plugs/hr)
    const small1Tray = pricePlugging(30, 12);
    expect(small1Tray).toMatchObject({
      service: 'plugging',
      spacing: 12,
      trays: 1,
      totalPlugs: 30,
      materialCost: 109.76,
      pluggingV2: true,
      sodWarning: false,
    });
    expect(small1Tray.price).toBe(261);

    // 1 full tray (64 sf) = $288; 4 trays (256 sf) = $1,039
    expect(pricePlugging(64, 12).price).toBe(288);
    expect(pricePlugging(256, 12)).toMatchObject({ trays: 4, price: 1039, sodWarning: false });

    // Above 4 trays (257 sf = 5 trays) -> custom quote suggesting sod
    const over4 = generateEstimate({ ...MEASURED, services: { plugging: { area: 257, spacing: 12 } } });
    const over4Line = over4.lineItems.find((l) => l.service === 'plugging');
    expect(over4Line).toMatchObject({
      price: null,
      quoteRequired: true,
      requiresCustomQuote: true,
      customQuoteReason: 'plugging_over_4_trays_suggest_sod',
      trays: 5,
      sodWarning: true,
      pluggingV2: true,
    });
    expect(over4.summary.oneTimeTotal).toBe(0);

    // Copy includes whole-tray pickup/watering/no-die-off-guarantee terms
    const copy = resolveOneTimeServiceCopy(small1Tray);
    expect(copy.terms).toMatch(/whole 64-plug trays/i);
    expect(copy.terms).toMatch(/watering/i);
    expect(copy.terms).toMatch(/no die-off guarantee/i);

    // Public ranges drop 6"/9" ($6.31-$14.17/sf) and show 12"-only 1-4 tray range ($4.06-$4.50/sf)
    const ranges = computePublicPricingRanges({ refresh: true });
    const plugRange = ranges.services.find((s) => s.key === 'lawn_plugging');
    expect(plugRange.low).toBe(4.05);
    expect(plugRange.high).toBe(4.5);
    expect(plugRange.notes).toMatch(/12" plug spacing/i);
    expect(plugRange.notes).toMatch(/full-tray/i);
    expect(plugRange.notes).toMatch(/\$250 minimum/);
    expect(plugRange.notes).not.toMatch(/6"|9"/);

    // Revision of another service on a pre-V2 9" plugging estimate keeps the unchanged 9" line valid,
    // while EXPANDING the area of a legacy 12" quote above 256 sq ft enforces V2's 4-tray custom-quote cap.
    const revisionInput = {
      ...MEASURED,
      services: { plugging: { area: 500, spacing: 9 }, pest: { frequency: 'quarterly' } },
    };
    applyUnchangedRevisionPricingKnobs(revisionInput, preV2Saved, { pricing_authority: 'SERVER' });
    const revised = generateEstimate(revisionInput);
    expect(revised.lineItems.find((l) => l.service === 'plugging').price).toBe(preV2Line.price);

    const legacy12Saved = {
      result: mapV1ToLegacyShape(generateEstimate({ ...MEASURED, services: { plugging: { area: 256, spacing: 12 } }, pluggingV2Replay: false })),
    };
    const expandedInput = {
      ...MEASURED,
      services: { plugging: { area: 256.4, spacing: 12 } },
    };
    applyUnchangedRevisionPricingKnobs(expandedInput, legacy12Saved, { pricing_authority: 'SERVER' });
    const expanded = generateEstimate(expandedInput);
    expect(expanded.lineItems.find((l) => l.service === 'plugging')).toMatchObject({
      price: null,
      quoteRequired: true,
      customQuoteReason: 'plugging_over_4_trays_suggest_sod',
    });

    // Replay of pre-V2 9"/500sf quote stays on V1 price even with GATE_TURF_PRICING_V2 ON
    const replayedPreV2 = generateEstimate({
      ...MEASURED,
      services: { plugging: { area: 500, spacing: 9 } },
      ...pluggingReplayOverrides(preV2Saved),
    });
    expect(replayedPreV2.lineItems.find((l) => l.service === 'plugging').price).toBe(preV2Line.price);

    // Replay of V2 quote stays on V2 price even after GATE_TURF_PRICING_V2 flips OFF
    const v2Est = generateEstimate({ ...MEASURED, services: { plugging: { area: 64, spacing: 12 } } });
    const v2Saved = { result: mapV1ToLegacyShape(v2Est), engineResult: v2Est };
    delete process.env.GATE_TURF_PRICING_V2;
    const replayedV2 = generateEstimate({
      ...MEASURED,
      services: { plugging: { area: 64, spacing: 12 } },
      ...pluggingReplayOverrides(v2Saved),
    });
    expect(replayedV2.lineItems.find((l) => l.service === 'plugging').price).toBe(288);

    // Client cannot forge pluggingV2Replay / pluggingPricingKnobs
    const sanitized = sanitizeClientIdentityFields({
      pluggingV2Replay: true,
      pluggingPricingKnobs: { trayCost: 1 },
      services: { plugging: { area: 64, pluggingV2: true, pricingKnobs: { trayCost: 1 } } },
    });
    expect(sanitized.pluggingV2Replay).toBeUndefined();
    expect(sanitized.pluggingPricingKnobs).toBeUndefined();
    expect(sanitized.services.plugging).toEqual({ area: 64 });
  });

  test('unblocks website menu, Marin get_pricing, and lawn-lane Fire Ant routing under GATE_TURF_PRICING_V2', async () => {
    process.env.GATE_TURF_PRICING_V2 = 'true';
    process.env.VOICE_RELAY_CONTEXT_ENABLED = 'true';

    const faMenu = menuItem({ service_key: 'area_addon_fire_ant_yard', name: 'Fire Ant Yard Treatment', category: 'lawn_care', billing_type: 'one_time' });
    const wsMenu = menuItem({ service_key: 'area_addon_web_sweep', name: 'Web Sweep', category: 'pest_control', billing_type: 'one_time' });
    expect(faMenu.public_instant_quote).toBe(true);
    expect(wsMenu.public_instant_quote).toBe(true);

    // Seeded catalog rows with public_quote_selectable=false become selectable + instant when GATE_TURF_PRICING_V2 is ON.
    const fakeConn = Object.assign(
      () => ({
        where: () => ({
          first: async () => ({
            id: 'svc-fa', service_key: 'area_addon_fire_ant_yard', name: 'Fire Ant Yard Treatment',
            billing_type: 'one_time', visits_per_year: null, frequency: null, booking_enabled: true, public_quote_selectable: false,
          }),
        }),
      }),
      { schema: { hasColumn: async () => true } },
    );
    expect(await publicSelectableService('area_addon_fire_ant_yard', fakeConn)).toMatchObject({
      service_key: 'area_addon_fire_ant_yard',
      instant: true,
    });

    const tools = activeTools();
    const pricingTool = tools.find((t) => t.name === 'get_pricing');
    expect(pricingTool.input_schema.properties.service.enum).toEqual(
      expect.arrayContaining(['fire_ant_yard', 'web_sweep']),
    );

    const wsPrice = await pricingText({ service: 'web_sweep' });
    expect(wsPrice).toContain('$89');
    expect(wsPrice).toContain('$59');

    const wsOversized = await pricingText({ service: 'web_sweep', home_sqft: 25000 });
    expect(wsOversized).toMatch(/custom quote/i);

    const faNeedArea = await pricingText({ service: 'fire_ant_yard' });
    expect(faNeedArea).toMatch(/lawn_sqft/i);

    const faPrice = await pricingText({ service: 'fire_ant_yard', lawn_sqft: 4000 });
    expect(faPrice).toContain('$129');
    expect(faPrice).toContain('$99');

    const faOverMax = await pricingText({ service: 'fire_ant_yard', lawn_sqft: 25000 });
    expect(faOverMax).toMatch(/custom quote/i);

    // Fire Ant lawn-lane routing in call-estimate-service-match, estimate-ai-context, and sms-service-intent
    expect(askedServiceLines({ service_request: { primary_service_category: 'fire_ant' } })).toEqual(['lawn']);
    expect(serviceKeysFromContext({ services: [{ service: 'fire_ant' }] })).toEqual(['lawn_care']);
    expect(await classifyServiceIntent('I have fire ants all over my yard', { allowModel: async () => false })).toMatchObject({ interest: null });
  });

  test('honors GATE_TURF_PRICING_V2 at persisted boundaries, activates Fire Ant 1/yr limits, and preserves pluggingV2 in customer row normalization', async () => {
    process.env.GATE_TURF_PRICING_V2 = 'true';

    // 1. Persisted estimate boundaries allow Fire Ant and Web Sweep while keeping unrelated gated services blocked
    const faEst = generateEstimate({ ...MEASURED, services: { fireAnt: { areaSqFt: 5000 } } });
    const faSaved = { engineInputs: { ...MEASURED, services: { fireAnt: { areaSqFt: 5000 } } }, result: mapV1ToLegacyShape(faEst), engineResult: faEst };
    expect(gatedAddOnStaffRefusal(faSaved, 'sending')).toBeNull();
    expect(gatedAddOnCustomerRefusal(faSaved)).toBeNull();

    const wsEst = generateEstimate({ ...MEASURED, services: { areaAddOns: [{ key: 'web_sweep' }] } });
    const wsSaved = { engineInputs: { ...MEASURED, services: { areaAddOns: [{ key: 'web_sweep' }] } }, result: mapV1ToLegacyShape(wsEst), engineResult: wsEst };
    expect(gatedAddOnStaffRefusal(wsSaved, 'sending')).toBeNull();
    expect(gatedAddOnCustomerRefusal(wsSaved)).toBeNull();

    const tickSaved = { result: { oneTime: { items: [{ service: 'tick_control', name: 'Tick Control', price: 149 }] } } };
    expect(gatedAddOnStaffRefusal(tickSaved, 'sending')).toMatchObject({ code: 'ESTIMATOR_NEW_SERVICES_DISABLED' });
    expect(gatedAddOnCustomerRefusal(tickSaved)).toMatchObject({ code: 'ESTIMATOR_NEW_SERVICES_DISABLED' });

    const mixedAddOnSaved = {
      engineInputs: { ...MEASURED, services: { areaAddOns: [{ key: 'web_sweep' }, { key: 'chinch_bug', areaSqFt: 5000 }] } },
      result: { oneTime: { items: [{ service: 'area_addon', addOnKey: 'web_sweep', price: 89 }, { service: 'area_addon', addOnKey: 'chinch_bug', price: 150 }] } },
    };
    expect(gatedAddOnStaffRefusal(mixedAddOnSaved, 'sending')).toMatchObject({ code: 'AREA_ADDONS_GATED' });
    expect(gatedAddOnCustomerRefusal(mixedAddOnSaved)).toMatchObject({ code: 'AREA_ADDONS_GATED' });

    // 2. Fire Ant yearly application-limit checks activate under GATE_TURF_PRICING_V2 (unrelated limits stay off)
    const failingDb = () => { throw new Error('db unavailable'); };
    expect(await areaAddOnLimitRefusal(failingDb, {
      estimate: { id: 'est-fa', estimate_data: faSaved, address: '123 Main St, Sarasota, FL 34232' },
    })).toMatchObject({ status: 409, body: { code: HISTORY_CODE } });
    expect(await areaAddOnLimitRefusal(failingDb, {
      estimate: { id: 'est-bed', estimate_data: { result: { oneTime: { items: [{ service: 'area_addon', addOnKey: 'bed_pre_emergent', price: 120 }] } } }, address: '123 Main St, Sarasota, FL 34232' },
    })).toBeNull();
    const historyCheck = await quoteAreaAddOnHistory(null, {
      entries: [{ key: 'fire_ant_yard' }],
      customerId: '11111111-1111-4111-8111-111111111111',
      requesterRole: 'technician',
    });
    expect(historyCheck).toEqual({ available: false, reason: 'history_not_authorized' });

    // 3. V2 plugging preserves pluggingV2 through normalizeOneTimeBreakdown so customer copy picks plugging_v2
    const plugEst = generateEstimate({ ...MEASURED, services: { plugging: { area: 64, spacing: 12 } } });
    const plugSaved = { result: mapV1ToLegacyShape(plugEst), engineResult: plugEst };
    const normMapped = normalizeOneTimeBreakdown(plugSaved).items.find((r) => r.service === 'plugging');
    expect(normMapped.pluggingV2).toBe(true);
    expect(resolveOneTimeServiceCopy(normMapped).key).toBe('plugging_v2');

    const normEngineOnly = normalizeOneTimeBreakdown({ engineResult: plugEst }).items.find((r) => r.service === 'plugging');
    expect(normEngineOnly.pluggingV2).toBe(true);
    expect(resolveOneTimeServiceCopy(normEngineOnly).key).toBe('plugging_v2');

    // When GATE_TURF_PRICING_V2 turns OFF, boundaries refuse Fire Ant & Web Sweep and limit recheck turns off
    delete process.env.GATE_TURF_PRICING_V2;
    expect(gatedAddOnStaffRefusal(faSaved, 'sending')).toMatchObject({ code: 'ESTIMATOR_NEW_SERVICES_DISABLED' });
    expect(gatedAddOnStaffRefusal(wsSaved, 'sending')).toMatchObject({ code: 'AREA_ADDONS_GATED' });
    expect(await areaAddOnLimitRefusal(failingDb, {
      estimate: { id: 'est-fa', estimate_data: faSaved, address: '123 Main St, Sarasota, FL 34232' },
    })).toBeNull();
  });

  test('recognizes legacy browser plugging rows on replay and exposes narrowed area add-ons catalog under GATE_TURF_PRICING_V2', () => {
    // Gate OFF: areaAddOnsAvailability stays disabled
    expect(areaAddOnsAvailability().enabled).toBe(false);

    process.env.GATE_TURF_PRICING_V2 = 'true';

    // Narrowly enables Fire Ant + Web Sweep in staff estimator catalog without exposing other area add-ons
    const avail = areaAddOnsAvailability();
    expect(avail.enabled).toBe(true);
    expect(avail.items.map((item) => item.key).sort()).toEqual(['fire_ant_yard', 'web_sweep']);

    // Legacy browser-generated plugging row (name: 'Lawn Plugging Service', no service field) replays under V1 rules
    const browserSaved12 = {
      result: {
        oneTime: {
          items: [{ name: 'Lawn Plugging Service', price: 250, spacing: '12"', plugArea: 64, plugSpacing: 12 }],
        },
      },
    };
    const replayed12 = generateEstimate({
      ...MEASURED,
      services: { plugging: { area: 64, spacing: 12 } },
      ...pluggingReplayOverrides(browserSaved12),
    });
    expect(replayed12.lineItems.find((l) => l.service === 'plugging').price).toBe(250);

    // Legacy 9" browser row retains V1 pricing on revision replay without failing 12"-only V2 validation
    const browserSaved9 = {
      result: {
        oneTime: {
          items: [{ name: 'Lawn Plugging Service', price: 320, spacing: '9"', plugArea: 64, plugSpacing: 9 }],
        },
      },
    };
    const revInput = applyUnchangedRevisionPricingKnobs(
      { ...MEASURED, services: { plugging: { area: 64, spacing: 9 } } },
      browserSaved9,
      { pricing_authority: 'SERVER' },
    );
    expect(revInput.pluggingV2Replay).toBe(false);
    const replayed9 = generateEstimate(revInput);
    const replayed9Line = replayed9.lineItems.find((l) => l.service === 'plugging');
    expect(replayed9Line).toMatchObject({ service: 'plugging', spacing: 9 });
    expect(replayed9Line.price).toBeGreaterThan(0);
    expect(replayed9Line.quoteRequired).not.toBe(true);
  });

  test('buildEstimateServiceRevisionDraft preserves pre-gate plugging pricing when customer requests another service under GATE_TURF_PRICING_V2', async () => {
    const preV2Inputs9 = { ...MEASURED, services: { plugging: { area: 64, spacing: 9 } } };
    const preV2Est9 = generateEstimate(preV2Inputs9);
    const saved9 = { engineInputs: preV2Inputs9, result: mapV1ToLegacyShape(preV2Est9), engineResult: preV2Est9 };

    process.env.GATE_TURF_PRICING_V2 = 'true';
    const draft = await buildEstimateServiceRevisionDraft({ estimate_data: saved9 }, 'pest_control');
    expect(draft.status).toBe('priced');
    const plugLine = draft.draftEstimateData.engineResult.lineItems.find((l) => l.service === 'plugging');
    expect(plugLine).toMatchObject({ service: 'plugging', spacing: 9 });
    expect(plugLine.price).toBeGreaterThan(0);
  });
});
