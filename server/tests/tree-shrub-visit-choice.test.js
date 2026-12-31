// A new quote with tree & shrub saves both programs, 4 and 6 visits, and the customer
// picks (owner 2026-12-28). Real accepts are in estimate-accept-multi-unit-per-unit-pricing.
// Here: each program costs what it costs alone, and nobody else gets the choice.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
const { acceptedEstimateDataForSelection, buildPricingBundle, buildPricingServices, retiredTreeShrubRequoteNeeded } = require('../routes/estimate-public');
const { movePick } = require('../services/tree-shrub-visit-choice');
const { withBothShrubPrograms, bothShrubProgramsSaved } = require('../services/pricing-engine/new-tree-shrub-offer');

const PROFILE = {
  address: 'TEST-VISIT-CHOICE', propertyType: 'single_family', category: 'residential', homeSqFt: 2000, lotSqFt: 9000,
  stories: 1, footprint: 2000, serviceZone: 'A', shrubDensity: 'MODERATE', treeDensity: 'MODERATE', landscapeComplexity: 'MODERATE',
  pool: 'NO', poolCage: 'NO', hasLargeDriveway: false, nearWater: 'NO', estimatedBedAreaSf: 1400, bedAreaSource: 'manual', treeCount: 3, estimatedTreeCount: 3,
};
const BOTH = { treeShrubOfferFourAndSix: true };
const quote = (services, options = {}, member = []) => {
  const engineResult = generateEstimate({
    ...translateV2CallToV1Input(PROFILE, services, { lawnFreq: 9, ...options }), priorQualifyingServices: member, recurringCustomer: member.length > 0,
  });
  return { engineRequest: { profile: PROFILE, selectedServices: services, options: { lawnFreq: 9, ...options } }, engineResult, result: mapV1ToLegacyShape(engineResult) };
};
const rowsOf = (saved) => saved.result.results.ts;
const shrubLine = (saved) => saved.engineResult.lineItems.find((line) => line.service === 'tree_shrub');
const price = ({ pa, v, ann, mo }) => ({ pa, v, ann, mo });
let quoteCount = 0;
const page = (saved) => {
  quoteCount += 1;
  return buildPricingBundle({
    id: `choice-${quoteCount}`, token: `choice-${quoteCount}`, status: 'draft', monthly_total: saved.result.recurring.grandTotal,
    annual_total: saved.result.recurring.annualAfterDiscount, onetime_total: 0, estimate_data: saved,
  });
};

describe('both programs on one quote', () => {
  test.each([
    ['shrubs alone', ['TREE_SHRUB'], {}, []],
    ['a member adding shrubs', ['TREE_SHRUB'], {}, ['pest_control']],
    ['pest + lawn + shrubs', ['PEST', 'LAWN', 'TREE_SHRUB'], {}, []],
    ['with palms and hard access', ['LAWN', 'TREE_SHRUB'], { palmCount: 6, treeShrubAccess: 'difficult' }, []],
    ['with a staff discount', ['LAWN', 'TREE_SHRUB'], { manualDiscount: { type: 'FIXED', value: 50 } }, []],
  ])('%s: each costs what a quote for it alone costs, whichever staff picked', (_name, services, options, member) => {
    const alone = Object.fromEntries(['standard', 'four_x'].map((tier) => [tier, quote(services, { ...options, treeShrubTier: tier }, member)]));
    for (const pick of ['standard', 'four_x']) {
      const rows = rowsOf(quote(services, { ...options, ...BOTH, treeShrubTier: pick }, member));
      expect(rows.map((row) => [row.tier, row.selected])).toEqual([[pick, true], [pick === 'standard' ? 'four_x' : 'standard', false]]);
      for (const row of rows) {
        expect(price(row)).toEqual(price(rowsOf(alone[row.tier])[0]));
        expect(row.annualAfterDiscount).toBe(shrubLine(alone[row.tier]).annualAfterDiscount);
      }
    }
  });

  // Every visit count we sell shows, whatever else is on the quote (owner 2026-12-30).
  const SOLD = { pest_control: [4, 6, 12], lawn_care: [9, 12], tree_shrub: [4, 6], mosquito: [9, 12] };
  const SERVICES = ['PEST', 'LAWN', 'TREE_SHRUB', 'MOSQUITO', 'TERMITE_BAIT'];
  const MIXES = Array.from({ length: 2 ** SERVICES.length - 1 }, (_, i) => SERVICES.filter((_s, bit) => (i + 1) & (1 << bit)));
  test.each(MIXES.map((mix) => [mix.join(' + '), mix]))('%s: every sold visit count shows, and each combination adds up', async (_name, mix) => {
    const bundle = await page(quote(mix, BOTH));
    for (const { key, frequencies } of bundle.services.filter((section) => SOLD[section.key])) {
      expect([key, frequencies.map((entry) => entry.visitsPerYear).sort((a, b) => a - b)]).toEqual([key, SOLD[key]]);
    }
    for (const combo of bundle.serviceCadenceCombos || []) {
      const visits = Object.fromEntries(combo.perServiceTreatments.map((line) => [line.service, line.visitsPerYear]));
      const yearly = combo.perServiceTreatments.reduce((sum, line) => sum + line.displayPrice * line.visitsPerYear, 0);
      // Cent rounding only: half a cent a visit, and half a cent a month for each service.
      const rounding = combo.perServiceTreatments.reduce((sum, line) => sum + (line.visitsPerYear + 12) * 0.005, 0);
      expect(Math.abs(combo.annual - yearly)).toBeLessThanOrEqual(rounding);
      expect(Math.abs(combo.monthly * 12 - combo.annual)).toBeLessThanOrEqual(0.07);
      for (const [key, tier] of Object.entries(combo.selection)) {
        expect(visits[key]).toBe(bundle.services.find((section) => section.key === key).frequencies.find((entry) => entry.key === tier).visitsPerYear);
      }
    }
  });

  // The page also sends "quarterly", its plan word on a quote with no pest.
  test('without pest, the first-visit buttons name the service, not a plan the customer did not pick', () => {
    const { resolveEstimateSlotProfile } = require('../services/estimate-slot-availability');
    const { firstVisitChoices } = resolveEstimateSlotProfile({ id: 'q', estimate_data: quote(['LAWN', 'TREE_SHRUB'], BOTH) },
      { serviceMode: 'recurring', selectedFrequency: 'quarterly', serviceCadences: { lawn_care: 'premium', tree_shrub: 'four_x' } });
    expect(firstVisitChoices).toEqual([{ service: 'lawn_care', label: 'Lawn Care' }, { service: 'tree_shrub', label: 'Tree & Shrub' }]);
  });

  test('a page copy frozen when only the shrubs varied keeps the one lawn plan it can price', async () => {
    const saved = quote(['LAWN', 'TREE_SHRUB'], BOTH);
    const live = await page(saved);
    const shrubsOnly = live.serviceCadenceCombos.filter((combo) => combo.selection.lawn_care === 'enhanced')
      .map((combo) => ({ ...combo, selection: { tree_shrub: combo.selection.tree_shrub } }));
    const sections = buildPricingServices({ ...live, services: undefined, serviceCadenceCombos: shrubsOnly }, {}, saved);
    expect(sections.map((section) => [section.key, section.frequencies.length])).toEqual([['lawn_care', 1], ['tree_shrub', 2]]);
  });

  test('staff booking an open quote by hand get the program staff picked, at its page price', () => {
    const { indexServicesForSchedule, scheduleLinesFromEstimate } = require('../routes/admin-customers')._private;
    const index = indexServicesForSchedule([
      { id: 'svc-6', service_key: 'tree_shrub_program', name: 'Bi-Monthly Tree & Shrub Care Service', category: 'tree_shrub', frequency: 'bimonthly', visits_per_year: 6 },
      { id: 'svc-4', service_key: 'tree_shrub_quarterly', name: 'Quarterly Tree & Shrub Care Service', category: 'tree_shrub', frequency: 'quarterly', visits_per_year: 4 },
    ]);
    const lines = (options) => scheduleLinesFromEstimate({ id: 'est-1', status: 'sent', monthly_total: 80, onetime_total: 0, estimate_data: quote(['LAWN', 'TREE_SHRUB'], options) }, index);
    for (const treeShrubTier of ['standard', 'four_x']) expect(lines({ ...BOTH, treeShrubTier })).toEqual(lines({ treeShrubTier }));
  });

  test('a replay of the saved request keeps both programs, and an older request keeps its one', async () => {
    const replay = async (options) => (await serverRecomputeFromEstimateData({ engineRequest: quote(['TREE_SHRUB'], options).engineRequest }, { needsSync: () => false }))
      .serverResult.results.ts.map((row) => row.tier);
    expect(await replay(BOTH)).toEqual(['standard', 'four_x']);
    expect(await replay({})).toEqual(['standard']);
    expect(await replay({ treeShrubTier: 'four_x' })).toEqual(['four_x']);
  });
});

describe('which saved quotes stay open', () => {
  test('a clean choice does; one whose plan disagrees with its picked row, or with no single pick, needs a new quote', () => {
    for (const treeShrubTier of ['standard', 'four_x']) {
      const clean = () => quote(['LAWN', 'TREE_SHRUB'], { ...BOTH, treeShrubTier });
      expect(retiredTreeShrubRequoteNeeded(clean())).toBe(false);
      const swapped = clean();
      rowsOf(swapped).forEach((row) => { row.selected = !row.selected; row.isSelected = row.selected; });
      expect(retiredTreeShrubRequoteNeeded(swapped)).toBe(true);
      const bothPicked = clean();
      rowsOf(bothPicked).forEach((row) => { row.selected = true; });
      expect(retiredTreeShrubRequoteNeeded(bothPicked)).toBe(true);
      const wrongVisits = clean();
      rowsOf(wrongVisits)[0].v = 9;
      expect(retiredTreeShrubRequoteNeeded(wrongVisits)).toBe(true);
      const nineSold = clean();
      Object.assign(nineSold.result.recurring.services.find((row) => row.service === 'tree_shrub'), { tier: 'enhanced', visitsPerYear: 9 });
      expect(retiredTreeShrubRequoteNeeded(nineSold)).toBe(true);
    }
  });

  test('an accept of the program staff picked, or of a one-program quote, changes nothing here', () => {
    const both = quote(['TREE_SHRUB'], BOTH);
    expect(movePick(both, { key: 'standard' })).toBe(both);
    const single = quote(['TREE_SHRUB'], { treeShrubTier: 'four_x' });
    expect(movePick(single, { key: 'standard' })).toBe(single);
  });

  // The plan saved after the customer switches is the plan staff would have saved for that program alone.
  test.each([
    ['pest + lawn, 10% off', ['PEST', 'LAWN', 'TREE_SHRUB'], { type: 'PERCENT', value: 10 }],
    ['pest + lawn, $50 off', ['PEST', 'LAWN', 'TREE_SHRUB'], { type: 'FIXED', value: 50 }],
    ['lawn, $50 off', ['LAWN', 'TREE_SHRUB'], { type: 'FIXED', value: 50 }],
    ['lawn, no discount', ['LAWN', 'TREE_SHRUB'], undefined],
  ])('a switch saves the other program as if staff had quoted it: %s', async (_name, services, manualDiscount) => {
    const withPest = services.includes('PEST');
    for (const [from, to] of [['standard', 'four_x'], ['four_x', 'standard']]) {
      const saved = quote(services, { ...BOTH, manualDiscount, treeShrubTier: from });
      const alone = quote(services, { manualDiscount, treeShrubTier: to });
      const serviceCadences = { ...(withPest ? { lawn_care: 'enhanced' } : {}), tree_shrub: to };
      const wanted = { ...(withPest ? { pest_control: 'quarterly' } : {}), ...serviceCadences };
      const selectedCombo = (await page(saved)).serviceCadenceCombos.find((combo) => Object.entries(wanted).every(([key, tier]) => combo.selection[key] === tier));
      const { data } = acceptedEstimateDataForSelection(saved, { selectedCombo, serviceCadences, recurringSvcList: saved.result.recurring.services });

      for (const key of ['tier', 'frequency', 'visitsPerYear', 'perApp', 'annual', 'annualBeforeDiscount', 'annualAfterDiscount', 'monthly', 'monthlyAfterDiscount']) {
        expect([key, shrubLine(data)[key]]).toEqual([key, shrubLine(alone)[key]]);
      }
      // Every service's year after the staff discount, not only the shrubs'.
      const years = (plan) => plan.engineResult.lineItems.map((line) => [line.service, line.manualFinalAnnual ?? line.annualAfterDiscount]);
      years(data).forEach(([service, year], i) => {
        expect(service).toBe(years(alone)[i][0]);
        expect(Math.abs(year - years(alone)[i][1])).toBeLessThan(0.05);
      });
      // The plan's totals are the accepted combination's, not one service's.
      const { recurring } = data.result;
      expect([recurring.grandTotal, recurring.annualAfterDiscount]).toEqual([selectedCombo.monthly, selectedCombo.annual]);
      expect(Math.abs(recurring.annualAfterDiscount - alone.result.recurring.annualAfterDiscount)).toBeLessThan(0.2);
      expect(shrubLine(data)).not.toHaveProperty('costs');
      expect(shrubLine(saved).tier).toBe(from);
    }
  });

  const comboFor = async (saved, wanted) => (await page(saved)).serviceCadenceCombos
    .find((combo) => Object.entries(wanted).every(([key, tier]) => combo.selection[key] === tier));

  // Staff may knowingly discount below the lawn floor. That covers the program they priced, not the other one.
  test.each([
    ['lawn', ['LAWN', 'TREE_SHRUB'], {}],
    ['pest + lawn', ['PEST', 'LAWN', 'TREE_SHRUB'], { pest_control: 'quarterly', lawn_care: 'enhanced' }],
  ])('a discount below the lawn floor stays with the program staff picked: %s', async (_name, services, rest) => {
    for (const [pick, other] of [['standard', 'four_x'], ['four_x', 'standard']]) {
      const saved = quote(services, { ...BOTH, treeShrubTier: pick, manualDiscount: { type: 'PERCENT', value: 90, floorBreachAcknowledged: true } });
      const [mine, theirs] = [await comboFor(saved, { ...rest, tree_shrub: pick }), await comboFor(saved, { ...rest, tree_shrub: other })];
      const capped = await comboFor(quote(services, { ...BOTH, treeShrubTier: pick, manualDiscount: { type: 'PERCENT', value: 90 } }), { ...rest, tree_shrub: other });
      expect(Math.abs(mine.annual - saved.result.recurring.annualAfterDiscount)).toBeLessThan(0.1);
      expect(theirs.annual).toBe(capped.annual);
      expect(theirs.annual).toBeGreaterThan(mine.annual);
    }
  });

  // The first bill takes its share of a percentage only when the combination's credit is not marked capped.
  // The engine marks the saved one capped even when only its cents rounded down.
  test('a saved cap describes the program staff picked, so each combination works out its own', async () => {
    const saved = quote(['PEST', 'LAWN', 'TREE_SHRUB'], { ...BOTH, manualDiscount: { type: 'PERCENT', value: 10 } });
    Object.assign(saved.result.manualDiscount, { capped: true, capReason: 'discountable_base' });
    for (const tree_shrub of ['standard', 'four_x']) {
      const { manualDiscount } = await comboFor(saved, { pest_control: 'quarterly', lawn_care: 'enhanced', tree_shrub });
      expect(manualDiscount).toMatchObject({ capped: false, capReason: null });
    }
  });

  test('the time slots offered are for the program the customer picked, member or not', () => {
    const { resolveEstimateSlotProfile } = require('../services/estimate-slot-availability');
    for (const member of [[], ['pest_control']]) {
      for (const treeShrubTier of ['standard', 'four_x']) {
        const saved = quote(['TREE_SHRUB'], { ...BOTH, treeShrubTier }, member);
        const visits = (selectedFrequency) => resolveEstimateSlotProfile({
          id: 'est-1', monthly_total: saved.result.recurring.grandTotal, estimate_data: saved,
        }, { selectedFrequency }).services.map((line) => [line.service, line.visitsPerYear]);
        expect(visits('four_x')).toEqual([['tree_shrub', 4]]);
        expect(visits('standard')).toEqual([['tree_shrub', 6]]);
      }
    }
  });

  test('a shrub-only card shows its year split over its visits, which is how it bills', async () => {
    const saved = quote(['TREE_SHRUB'], { ...BOTH, manualDiscount: { type: 'PERCENT', value: 5.5 } }, ['pest_control']);
    for (const card of (await page(saved)).services[0].frequencies) {
      expect(card.perTreatment).toBe(Math.round((card.annual / card.visitsPerYear) * 100) / 100);
    }
  });
});

describe('who is not offered the choice', () => {
  const tiers = (options) => rowsOf(quote(['TREE_SHRUB'], { ...options })).map((row) => row.tier);

  test('a quote that did not ask for it, or asked with anything but true', () => {
    expect(tiers({})).toEqual(['standard']);
    expect(tiers({ treeShrubOfferFourAndSix: 'true' })).toEqual(['standard']);
  });

  test('a commercial property', () => {
    const engine = generateEstimate(translateV2CallToV1Input({ ...PROFILE, propertyType: 'commercial', category: 'commercial', isCommercial: true }, ['TREE_SHRUB'], BOTH));
    expect(engine.lineItems.map((line) => line.service)).toContain('commercial_tree_shrub');
    expect(engine.lineItems.some((line) => line.offerFourAndSix)).toBe(false);
  });

  // `result` is what lets the customer accept: a lawn sized by a guess stays with the office.
  test('a new quote whose lawn still needs the office keeps its hold', () => {
    const services = withBothShrubPrograms({ lawn: { track: 'st_augustine', tier: 'enhanced' }, treeShrub: { tier: 'standard' } });
    const home = { homeSqFt: 2137, lotSqFt: 9311, stories: 1, propertyType: 'single_family', features: {}, services };
    expect(bothShrubProgramsSaved(generateEstimate(home))).toEqual({});
    expect(bothShrubProgramsSaved(generateEstimate({ ...home, measuredTurfSf: 4711 })).result.results.ts.map((row) => row.tier)).toEqual(['standard', 'four_x']);
  });
});

describe('every new quote made outside the staff tool asks for both', () => {
  const home = { homeSqFt: 2137, lotSqFt: 9311, stories: 1, propertyType: 'single_family' };

  test('a member adding shrubs keeps the 6-visit year the one-program quote showed', async () => {
    const priced = (treeShrub) => generateEstimate({ ...home, priorQualifyingServices: ['pest_control'], recurringCustomer: true, services: { treeShrub } });
    const shown = async (id, engineResult, saved) => {
      const { recurringMonthlyAfterDiscount: monthly_total, recurringAnnualAfterDiscount: annual_total } = engineResult.summary;
      const engineInputs = { ...home, services: { treeShrub: { tier: 'standard' } } };
      const { frequencies } = await buildPricingBundle({ id, token: id, status: 'draft', monthly_total, annual_total, onetime_total: 0, estimate_data: { engineInputs, engineResult, priorQualifyingServices: ['pest_control'], ...saved } });
      return frequencies.map((entry) => entry.annual);
    };
    const one = priced({ tier: 'standard' });
    const both = priced({ tier: 'standard', offerFourAndSix: true });
    const [year] = await shown('member-one', one, {});
    expect(year).toBe(one.lineItems[0].annualAfterDiscount);
    expect(year).toBeLessThan(one.lineItems[0].annual);
    expect((await shown('member-both', both, bothShrubProgramsSaved(both)))[1]).toBe(year);
  });

  test('Ask Waves takes the request it handed back, with the choice on it', () => {
    const { validateAgentEngineInput } = require('../services/intelligence-bar/estimate-tools')._private;
    expect(validateAgentEngineInput({ ...home, services: { treeShrub: { offerFourAndSix: true } } })).toBeNull();
  });

  test('a call or text draft, and never a commercial one', () => {
    const { buildEngineInput } = require('../services/estimator-engine/draft-builder');
    const build = (commercial) => buildEngineInput({ intent: { is_commercial: commercial, services: { treeShrub: { tier: 'standard' } } }, propertyFacts: home }).services.treeShrub.offerFourAndSix;
    expect([build(false), build(true)]).toEqual([true, undefined]);
  });

  // Its beds were never measured. The office finishes it in the estimate tool, which offers both.
  test('a lead that asked for shrub care waits for the office, so it saves no choice to accept', async () => {
    const { buildAutomatedLeadDraftEstimate, evaluateLeadEstimateAutomationReadiness } = require('../services/lead-estimate-automation');
    const intake = {
      email: 'lead@example.com', serviceInterest: 'Tree & Shrub Care', fullAddress: '123 Main St, Venice, FL 34285',
      normalizedAddress: { line1: '123 Main St', city: 'Venice', state: 'FL', zip: '34285' },
    };
    const readiness = evaluateLeadEstimateAutomationReadiness({ phone: '+19415550199', intake });
    const draft = await buildAutomatedLeadDraftEstimate({ readiness, intake, body: { homeSqFt: 2200, lotSqFt: 9000 }, measurements: null });
    expect([draft.quoteRequired, draft.monthly]).toEqual([true, 0]);
  });
});
