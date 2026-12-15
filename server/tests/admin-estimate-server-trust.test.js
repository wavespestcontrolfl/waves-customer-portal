/**
 * P1-2 — the SERVER-authoritative recompute must not trust browser-supplied
 * identity fields (priorQualifyingServices, recurring-customer flag) that
 * unlock existing-customer pricing. The audit forged a mosquito quote from
 * Bronze up to Platinum via a fake priorQualifyingServices, and stole the
 * 15% one-time perk via a fake recurringCustomer:true — both under a SERVER
 * provenance stamp. These pin that the forged blob values are overridden by
 * the server-derived deps, WITHOUT breaking the legit in-cart auto-derivation.
 */

jest.mock('../models/db', () => jest.fn());

const { serverRecomputeFromEstimateData, sanitizeClientIdentityFields } = require('../services/admin-estimate-persistence');

describe('sanitizeClientIdentityFields', () => {
  test('strips top-level identity and server-owned catalog pricing, leaving customer inputs', () => {
    const input = {
      homeSqFt: 2000,
      services: { mosquito: { tier: 'monthly12' }, germanRoachInitial: { isRecurringCustomer: true } },
      priorQualifyingServices: ['pest_control'],
      recurringCustomer: true,
      isRecurringCustomer: true,
      catalogPricing: { rodentAdditionalCheckPrice: 1 },
    };
    const out = sanitizeClientIdentityFields(input);
    expect(out.priorQualifyingServices).toBeUndefined();
    expect(out.recurringCustomer).toBeUndefined();
    expect(out.isRecurringCustomer).toBeUndefined();
    expect(out.catalogPricing).toBeUndefined();
    // Non-identity fields and nested objects are untouched — the nested
    // germanRoachInitial flag is neutralized in the engine (it now reads the
    // canonical derived recurring status), not by this top-level sanitizer.
    expect(out.homeSqFt).toBe(2000);
    expect(out.services.mosquito).toEqual({ tier: 'monthly12' });
    expect(out.services.germanRoachInitial.isRecurringCustomer).toBe(true);
  });

  test('is a safe no-op on null / non-objects / arrays', () => {
    expect(sanitizeClientIdentityFields(null)).toBeNull();
    expect(sanitizeClientIdentityFields(undefined)).toBeUndefined();
    const arr = [1, 2];
    expect(sanitizeClientIdentityFields(arr)).toBe(arr);
  });
});

describe('server-authoritative rodent catalog pricing', () => {
  const trappingInput = (catalogPricing) => ({
    homeSqFt: 2000,
    stories: 1,
    lotSqFt: 10000,
    propertyType: 'single_family',
    zone: 'A',
    features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
    services: { rodentTrapping: { plan: 'standard' } },
    catalogPricing,
  });

  test('a forged $1 engineInputs override is replaced before the save recompute', async () => {
    const readCatalog = jest.fn().mockResolvedValue(110.25);
    const result = await serverRecomputeFromEstimateData(
      { engineInputs: trappingInput({ rodentAdditionalCheckPrice: 1 }) },
      {
        priorQualifyingServices: [],
        recurringCustomer: false,
        readRodentAdditionalCheckPriceFromCatalog: readCatalog,
      },
    );

    expect(result.recomputed).toBe(true);
    const trapping = result.serverResult.oneTime.specItems.find((item) => item.service === 'rodent_trapping');
    expect(trapping.pricingBasis.additionalCheckPrice).toBe(110.25);
    expect(trapping.detail).toContain('$110.25');
    expect(readCatalog).toHaveBeenCalledTimes(1);
  });
});

const QUALIFIERS = ['pest_control', 'lawn_care', 'tree_shrub']; // + this estimate's mosquito = 4 → Platinum

const mosquitoInput = () => ({
  homeSqFt: 2500, stories: 1, lotSqFt: 50000,
  propertyType: 'single_family', zone: 'A',
  features: { shrubs: 'heavy', trees: 'heavy', complexity: 'complex' },
  services: { mosquito: { tier: 'monthly12' } },
  paymentMethod: 'card',
});

async function annual(estimateData, deps) {
  const r = await serverRecomputeFromEstimateData(estimateData, deps);
  expect(r.recomputed).toBe(true);
  return r.serverTotals.annualTotal;
}

describe('P1-2 server-authoritative recompute ignores forged identity inputs', () => {
  test('forged priorQualifyingServices in the client blob does NOT lift the WaveGuard tier', async () => {
    // Server says: no priors (a lead / new customer).
    const deps = { priorQualifyingServices: [], recurringCustomer: false };

    const forged = await annual({ engineInputs: { ...mosquitoInput(), priorQualifyingServices: QUALIFIERS } }, deps);
    const clean = await annual({ engineInputs: mosquitoInput() }, deps);

    // The forged priors are overridden by the empty server list → same price
    // as no priors at all (Bronze), not a discounted Platinum.
    expect(forged).toBe(clean);
  });

  test('server-derived priorQualifyingServices DO lift the tier (mechanism still works when legit)', async () => {
    const baseline = await annual({ engineInputs: mosquitoInput() }, { priorQualifyingServices: [], recurringCustomer: false });
    const withPriors = await annual({ engineInputs: mosquitoInput() }, { priorQualifyingServices: QUALIFIERS, recurringCustomer: false });

    // 1 (mosquito) + 3 server priors = 4 qualifiers → Platinum discount → cheaper.
    expect(withPriors).toBeLessThan(baseline);
  });

  const ONE_TIME = () => ({
    homeSqFt: 2000, stories: 1, lotSqFt: 10000, propertyType: 'single_family', zone: 'A',
    features: {}, services: { oneTimePest: {} }, paymentMethod: 'card',
  });
  const oneTimePrice = (r) => Number(r.serverResult?.oneTime?.items?.[0]?.price);

  test('forged recurringCustomer:true does NOT steal the one-time perk when the server says non-member', async () => {
    const deps = { priorQualifyingServices: [], recurringCustomer: false };

    const forged = await serverRecomputeFromEstimateData({ engineInputs: { ...ONE_TIME(), recurringCustomer: true } }, deps);
    const clean = await serverRecomputeFromEstimateData({ engineInputs: ONE_TIME() }, deps);

    // The forged flag is stripped: the result is priced as a non-member
    // (isRecurringCustomer false, no one-time discount), identical to no flag.
    expect(forged.serverResult.isRecurringCustomer).toBe(false);
    expect(oneTimePrice(forged)).toBe(oneTimePrice(clean));
  });

  test('a server-verified member (deps.recurringCustomer:true) DOES get the one-time perk', async () => {
    const member = await serverRecomputeFromEstimateData({ engineInputs: ONE_TIME() }, { priorQualifyingServices: [], recurringCustomer: true });
    const nonMember = await serverRecomputeFromEstimateData({ engineInputs: ONE_TIME() }, { priorQualifyingServices: [], recurringCustomer: false });

    expect(member.serverResult.isRecurringCustomer).toBe(true);
    expect(nonMember.serverResult.isRecurringCustomer).toBe(false);
    // The 15% one-time perk applies for the verified member → cheaper one-time.
    expect(oneTimePrice(member)).toBeLessThan(oneTimePrice(nonMember));
  });

  const roachPriceOf = (r) => Number(r.serverResult?.oneTime?.specItems?.[0]?.price ?? r.serverResult?.oneTime?.items?.[0]?.price ?? r.serverTotals?.onetimeTotal);

  test('forged NESTED germanRoachInitial.isRecurringCustomer no longer grants the per-line perk (engine uses derived status)', async () => {
    const roach = (nested) => ({
      homeSqFt: 2000, stories: 1, lotSqFt: 10000, propertyType: 'single_family', zone: 'A',
      features: {},
      services: { germanRoachInitial: { urgency: 'NONE', afterHours: false, isRecurringCustomer: nested } },
      paymentMethod: 'card',
    });
    const deps = { priorQualifyingServices: [], recurringCustomer: false };

    // Non-member, one-time-only cart: a forged nested flag has no effect —
    // the engine prices the line from its own derived recurring status.
    const forged = await serverRecomputeFromEstimateData({ engineInputs: roach(true) }, deps);
    const clean = await serverRecomputeFromEstimateData({ engineInputs: roach(false) }, deps);
    expect(roachPriceOf(forged)).toBe(roachPriceOf(clean));

    // A server-verified member DOES get the line's recurring discount.
    const member = await serverRecomputeFromEstimateData({ engineInputs: roach(false) }, { priorQualifyingServices: [], recurringCustomer: true });
    expect(roachPriceOf(member)).toBeLessThan(roachPriceOf(clean));
  });

  test('non-member quoting recurring pest + germanRoachInitial does NOT silently get the recurring-customer perk on save', async () => {
    const roachOnly = {
      homeSqFt: 2000, stories: 1, lotSqFt: 10000, propertyType: 'single_family', zone: 'A',
      features: {}, services: { germanRoachInitial: { urgency: 'NONE', afterHours: false, isRecurringCustomer: false } }, paymentMethod: 'card',
    };
    const roachPlusPest = { ...roachOnly, services: { pest: { frequency: 'quarterly' }, germanRoachInitial: { urgency: 'NONE', afterHours: false, isRecurringCustomer: false } } };
    const deps = { priorQualifyingServices: [], recurringCustomer: false };

    const bundle = await serverRecomputeFromEstimateData({ engineInputs: roachPlusPest }, deps);
    const solo = await serverRecomputeFromEstimateData({ engineInputs: roachOnly }, deps);
    expect(bundle.serverResult.isRecurringCustomer).toBe(false);
    expect(roachPriceOf(bundle)).toBe(roachPriceOf(solo));

    // A verified member still earns the perk.
    const memberBundle = await serverRecomputeFromEstimateData({ engineInputs: roachPlusPest }, { priorQualifyingServices: [], recurringCustomer: true });
    expect(roachPriceOf(memberBundle)).toBeLessThan(roachPriceOf(solo));
  });

  test('non-member quoting PEST + OT_PEST matches preview (no silent recurring-customer perk on save)', async () => {
    // Reproduces EST-2026-1376: preview (translateV2CallToV1Input) emits
    // recurringCustomer:false so OT_PEST prices without the 15% perk, while
    // save previously stripped recurringCustomer to undefined and let the
    // engine auto-derive recurring from in-cart PEST, silently dropping the
    // saved one-time total by $20.
    const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
    const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
    const profile = {
      homeSqFt: 3057,
      footprint: 3057,
      stories: 1,
      lotSqFt: 7607,
      propertyType: 'Single Family',
      nearWater: 'YES',
    };
    const selectedServices = ['PEST', 'OT_PEST'];
    const options = { pestFreq: 4, recurringCustomer: false };

    const preview = generateEstimate(translateV2CallToV1Input(profile, selectedServices, options));
    const previewOneTime = preview.lineItems.find((l) => l.service === 'one_time_pest').price;

    const saved = await serverRecomputeFromEstimateData(
      { engineRequest: { profile, selectedServices, options } },
      { priorQualifyingServices: [], recurringCustomer: false },
    );
    expect(saved.recomputed).toBe(true);
    expect(saved.serverResult.isRecurringCustomer).toBe(false);
    expect(oneTimePrice(saved)).toBe(previewOneTime);

    // Verified existing members (or customers with prior qualifying plans) still get the perk.
    const memberSaved = await serverRecomputeFromEstimateData(
      { engineRequest: { profile, selectedServices, options } },
      { priorQualifyingServices: [], recurringCustomer: true },
    );
    expect(memberSaved.serverResult.isRecurringCustomer).toBe(true);
    expect(oneTimePrice(memberSaved)).toBeLessThan(previewOneTime);
  });

  test('replaySavedPricingKnobs preserves unstamped legacy quotes (including IB engineResult-only) while keeping stamped non-member quotes undiscounted', async () => {
    const bundle = {
      homeSqFt: 3057, stories: 1, lotSqFt: 7607, propertyType: 'single_family', zone: 'A',
      features: { nearWater: true }, services: { pest: { frequency: 'quarterly' }, oneTimePest: {} }, paymentMethod: 'card',
    };
    // Unstamped legacy quote with result.isRecurringCustomer: true
    const legacyReplay = await serverRecomputeFromEstimateData(
      { engineInputs: bundle, result: { isRecurringCustomer: true } },
      { priorQualifyingServices: [], recurringCustomer: false, replaySavedPricingKnobs: true },
    );
    expect(legacyReplay.recomputed).toBe(true);
    expect(legacyReplay.serverResult.isRecurringCustomer).toBe(true);

    // Unstamped IB quote storing raw engineResult without a mapped result
    const ibLegacyReplay = await serverRecomputeFromEstimateData(
      { engineInputs: bundle, engineResult: { lineItems: [] } },
      { priorQualifyingServices: [], recurringCustomer: false, replaySavedPricingKnobs: true },
    );
    expect(ibLegacyReplay.recomputed).toBe(true);
    expect(ibLegacyReplay.serverResult.isRecurringCustomer).toBe(true);
    expect(oneTimePrice(ibLegacyReplay)).toBe(oneTimePrice(legacyReplay));

    // Newly saved non-member quote stamped with noInCartRecurringPerk: true
    const newReplay = await serverRecomputeFromEstimateData(
      { engineInputs: bundle, noInCartRecurringPerk: true },
      { priorQualifyingServices: [], recurringCustomer: false, replaySavedPricingKnobs: true },
    );
    expect(newReplay.recomputed).toBe(true);
    expect(newReplay.serverResult.isRecurringCustomer).toBe(false);
    expect(oneTimePrice(newReplay)).toBeGreaterThan(oneTimePrice(legacyReplay));

    // Setup-waiver reconciliation omits recurringCustomer for lapsed members,
    // keeping a stamped quote undiscounted; when activeMember is still true,
    // passing recurringCustomer: true preserves the active member's perk.
    const reconcileReplay = await serverRecomputeFromEstimateData(
      { engineInputs: bundle, noInCartRecurringPerk: true },
      { replaySavedPricingKnobs: true },
    );
    expect(reconcileReplay.recomputed).toBe(true);
    expect(reconcileReplay.serverResult.isRecurringCustomer).toBe(false);
    expect(oneTimePrice(reconcileReplay)).toBe(oneTimePrice(newReplay));

    const activeMemberWaiverReconcile = await serverRecomputeFromEstimateData(
      { engineInputs: bundle, noInCartRecurringPerk: true },
      { replaySavedPricingKnobs: true, recurringCustomer: true },
    );
    expect(activeMemberWaiverReconcile.recomputed).toBe(true);
    expect(activeMemberWaiverReconcile.serverResult.isRecurringCustomer).toBe(true);
    expect(oneTimePrice(activeMemberWaiverReconcile)).toBeLessThan(oneTimePrice(newReplay));

    // Public-page extractEngineInputs preserves explicit non-member status on
    // newly saved stamped quotes while leaving unstamped legacy quotes and members untouched.
    const { extractEngineInputs } = require('../routes/estimate-public');
    expect(extractEngineInputs({ engineInputs: bundle, noInCartRecurringPerk: true }).recurringCustomer).toBe(false);
    expect(extractEngineInputs({ engineInputs: bundle, result: { isRecurringCustomer: true } }).recurringCustomer).toBeUndefined();
    expect(extractEngineInputs({ engineInputs: bundle, priorQualifyingServices: ['pest_control'], noInCartRecurringPerk: true }).recurringCustomer).toBeUndefined();

    // Staff add-service revision draft (buildEstimateServiceRevisionDraft) keeps
    // the retained one_time_pest line undiscounted when adding mosquito to a
    // stamped non-member quote.
    const { buildEstimateServiceRevisionDraft } = require('../services/estimate-add-service-request');
    const stampedDraft = await buildEstimateServiceRevisionDraft(
      { estimate_data: { engineInputs: bundle, noInCartRecurringPerk: true } },
      'Seasonal Mosquito',
    );
    const stampedOneTime = (stampedDraft.draftEstimateData?.result?.oneTime?.items || []).find((i) => i.service === 'one_time_pest');
    expect(stampedOneTime?.price).toBe(oneTimePrice(newReplay));

    // Client-posted noInCartRecurringPerk is stripped by sanitizeClientIdentityFields.
    expect(sanitizeClientIdentityFields({ homeSqFt: 2000, noInCartRecurringPerk: true })).toEqual({ homeSqFt: 2000 });

    // stampStoredRecurringCustomerPolicy stamps every new server-priced quote
    // (including members so a later lapse stays non-member), preserves the
    // stamp across CLIENT_FALLBACK revisions, and strips forged copies.
    const { stampStoredRecurringCustomerPolicy } = require('../services/estimate-client-identity-fields');
    const newMemberBlob = {};
    stampStoredRecurringCustomerPolicy(newMemberBlob, { repricedAtServer: true });
    expect(newMemberBlob.noInCartRecurringPerk).toBe(true);

    const fallbackPreserved = {};
    stampStoredRecurringCustomerPolicy(fallbackPreserved, { repricedAtServer: false, storedEstimateData: { noInCartRecurringPerk: true } });
    expect(fallbackPreserved.noInCartRecurringPerk).toBe(true);

    const forgedFallback = { noInCartRecurringPerk: true };
    stampStoredRecurringCustomerPolicy(forgedFallback, { repricedAtServer: false, storedEstimateData: {} });
    expect(forgedFallback.noInCartRecurringPerk).toBeUndefined();

    // Admin /estimate & /quick-quote calculator helper (resolvePricingQuoteInput)
    // sets explicit recurringCustomer: false for leads so preview matches save.
    const { resolvePricingQuoteInput } = require('../routes/admin-pricing-config');
    const calcInput = await resolvePricingQuoteInput(bundle);
    expect(calcInput.recurringCustomer).toBe(false);
  });
});

describe('setupWaiverPriorQualifyingServices is a stripped client identity field (codex #3591 r15 P1)', () => {
  test('a browser-supplied waiver identity never survives the sanitizer', () => {
    const out = sanitizeClientIdentityFields({ homeSqFt: 2000, setupWaiverPriorQualifyingServices: ['pest_control'], priorQualifyingServices: ['lawn_care'] });
    expect(out).toEqual({ homeSqFt: 2000 });
  });
});

describe('setup-waiver evidence is server-derived per purpose (codex #3591 r34 P1)', () => {
  const rodentInput = () => ({
    homeSqFt: 2000, lotSqFt: 8000, propertyType: 'single_family',
    services: { rodentBait: { frequency: 'quarterly' } },
  });
  const setupRow = (r) => (r.serverResult?.specItems || []).find((it) => it.service === 'rodent_bait_setup');

  test('a client-claimed setupWaiverPriorQualifyingServices is stripped: a non-member still owes the setup', async () => {
    const r = await serverRecomputeFromEstimateData(
      { engineInputs: { ...rodentInput(), setupWaiverPriorQualifyingServices: ['pest_control'] } },
      { priorQualifyingServices: [], setupWaiverPriorQualifyingServices: [], recurringCustomer: false },
    );
    expect(r.recomputed).toBe(true);
    expect(setupRow(r)).toBeTruthy();
  });

  test('the ACCOUNT-wide server list waives the setup even when the property-scoped tier list is empty (grouped / secondary property)', async () => {
    const r = await serverRecomputeFromEstimateData(
      { engineInputs: rodentInput() },
      { priorQualifyingServices: [], setupWaiverPriorQualifyingServices: ['pest_control'], recurringCustomer: false },
    );
    expect(r.recomputed).toBe(true);
    expect(setupRow(r)).toBeUndefined();
    // …and the empty property-scoped tier list keeps the tier standalone.
    const tier = r.serverResult?.recurring?.tier || r.serverResult?.waveGuardTier;
    expect(tier).toBe('Bronze');
  });
});
