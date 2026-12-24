/** Staff-entered termite terms: free station setup, and a yearly price met down to a floor (owner 2026-12-24). */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn(() => ({
  columnInfo: async () => ({}), select: async () => [], whereNotIn: jest.fn().mockReturnThis(), whereIn: jest.fn().mockReturnThis(),
  where: jest.fn().mockReturnThis(), whereNull: jest.fn().mockReturnThis(), whereRaw: jest.fn().mockReturnThis(),
  first: jest.fn(async () => null),
})));
jest.mock('../services/pricing-engine/trusted-catalog-pricing', () => ({ withTrustedCatalogPricing: async (v1Input) => v1Input }));

const { TERMITE } = require('../services/pricing-engine/constants');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { NEW_TERMITE_BAIT_OFFER: OFFER } = require('../services/pricing-engine/new-termite-bait-offer');
const Terms = require('../services/pricing-engine/termite-operator-terms');
const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
const estimatePublic = require('../routes/estimate-public');

// The live yearly price: $249 at 8 stations and $10 for each one over 8; setup $30, then $27 past 8.
// The two lowest prices here are made up: the real ones are in Settings only.
const LIVE = { annualStep: 10, bracketFloor: 8, bracketStations: 1, setupPerStationAfter: 27, matchMinWithPest: 205, matchMinAlone: 235 };
const FLOORS = { withPest: 205, alone: 235 };
const originalPlan = { ...TERMITE.annualPlan };
beforeEach(() => { Object.assign(TERMITE.annualPlan, LIVE); });
afterEach(() => { Object.assign(TERMITE.annualPlan, originalPlan); });

const PEST = { pest: { frequency: 'quarterly', version: 'v2' } };
const free = (otherYearlyPrice = null) => ({ waiveSetup: true, otherYearlyPrice });
// 20 ft spacing plus a 20 ft allowance: 140 ft of wall is 8 stations, 380 ft is 20.
const WALL = { 8: 140, 20: 380 };
const inputs = (stations, { services = {}, ...rest } = {}) => ({
  homeSqFt: 2000, lotSqFt: 8000, stories: 1, propertyType: 'single_family', ...rest,
  services: { termite: { ...OFFER, measurements: { perimeterLF: WALL[stations] } }, ...services },
});
const bait = (estimate) => estimate.lineItems.find((l) => /termite_bait$/.test(l.service));
const price = (stations, operatorTermiteTerms, more) => generateEstimate({ ...inputs(stations, more), operatorTermiteTerms });
// Everything on the quote except the termite line, as the customer is charged for it.
const rest = (estimate) => ({
  tier: estimate.waveGuard?.tier,
  lines: estimate.lineItems.filter((l) => l.service !== 'termite_bait').map((l) => [l.service, l.annual, l.annualAfterDiscount, l.price]),
});

test('the fixtures are 8 and 20 stations at the regular price', () => {
  expect(bait(price(8))).toMatchObject({ stations: 8, annualFee: 249, setup: { price: 240 } });
  expect(bait(price(20))).toMatchObject({ stations: 20, annualFee: 369, setup: { price: 564 } });
});

describe('the yearly price we meet', () => {
  // [their price, stations, on its own, with a pest plan]
  test.each([
    [205, 8, 235, 205], [220, 8, 235, 220], [245, 8, 245, 245], [350, 8, 249, 249],
    [205, 20, 235, 205], [220, 20, 235, 220], [260, 20, 260, 260], [350, 20, 350, 350],
    [150, 20, 235, 205], [400, 20, 369, 369], [259.5, 20, 259, 259], [null, 8, 249, 249], [null, 20, 369, 369],
  ])('theirs %p at %p stations is %p alone and %p with pest', (theirs, stations, alone, withPest) => {
    for (const [services, expected] of [[{}, alone], [PEST, withPest]]) {
      const estimate = price(stations, free(theirs), { services });
      const line = bait(estimate);
      expect(line).toMatchObject({
        annualFee: expected, annual: expected, perApp: expected, monitoring: { annual: expected },
        installation: { price: 0, margin: 0 }, setup: { price: 0, waived: true },
      });
      expect(line.installation.totalCost).toBeGreaterThan(0);
      const row = mapV1ToLegacyShape(estimate).recurring.services.find((s) => s.service === 'termite_bait');
      expect(row).toMatchObject({ annual: expected, perTreatment: expected, visitsPerYear: 1 });
    }
  });

  test('only quarterly pest takes the lower floor: monthly, every-other-month and one-time pest do not', () => {
    for (const [frequency, expected] of [['quarterly', 205], [undefined, 205], ['bimonthly', 235], ['bi_monthly', 235], ['monthly', 235]]) {
      expect(bait(price(20, free(205), { services: { pest: { ...PEST.pest, frequency } } })).annualFee).toBe(expected);
    }
    expect(bait(price(20, free(205), { services: { oneTimePest: {} } })).annualFee).toBe(235);
  });

  test('pest already active counts only when the server found it quarterly at this home', () => {
    expect(bait(price(20, { ...free(205), quarterlyPestAtHome: true })).annualFee).toBe(205);
    expect(bait(price(20, free(205), { priorQualifyingServices: ['pest_control'] })).annualFee).toBe(235);
  });

  test.each([[null], [undefined], [''], ['  '], ['$240'], ['abc'], [0], [-5], [NaN], [true], [[]], [{}], [99999]])(
    'a price of %p is no price: ours stands', (theirs) => {
      expect(bait(price(20, free(theirs))).annualFee).toBe(369);
    },
  );
});

describe('the two lowest prices come from Settings', () => {
  test('with none set, or one outside its band, no price is met and ours stands; the setup is still free', () => {
    for (const bad of [null, 0, 0.5, 5000, '205', true]) {
      Object.assign(TERMITE.annualPlan, { matchMinWithPest: bad, matchMinAlone: bad });
      for (const services of [{}, PEST]) {
        expect(bait(price(20, free(100), { services }))).toMatchObject({ annualFee: 369, setup: { price: 0 } });
      }
    }
  });

  test('a quote saved with none set keeps our price after they are set', async () => {
    Object.assign(TERMITE.annualPlan, { matchMinWithPest: null, matchMinAlone: null });
    const saved = savedQuote(20, free(205));
    Object.assign(TERMITE.annualPlan, LIVE);
    expect(bait(publicReplay(saved)).annualFee).toBe(369);
    expect((await recompute(saved)).results.tmBait.annualFee).toBe(369);
  });
});

describe('what it never touches', () => {
  test.each([8, 20])('pest, lawn and the bundle level at %p stations are the same with and without it', (stations) => {
    const services = { ...PEST, lawn: { track: 'st_augustine', tier: 'enhanced' } };
    expect(rest(price(stations, free(205), { services }))).toEqual(rest(price(stations, undefined, { services })));
  });

  test('quarterly, Advance and commercial quotes price the same with the terms posted at them', () => {
    const quarterly = { services: { termite: { system: 'trelona', plan: 'quarterly' } } };
    const advance = { services: { termite: { system: 'advance' } } };
    const commercial = { propertyType: 'commercial', isCommercial: true, commercialSubtype: 'office' };
    for (const more of [quarterly, advance, commercial]) {
      expect(bait(price(20, free(205), more))).toEqual(bait(price(20, undefined, more)));
    }
  });

  test('only waiveSetup: true is a choice; a posted copy inside the service or a price stamp does nothing', () => {
    for (const forged of [{}, { waiveSetup: 'true' }, { waiveSetup: false, otherYearlyPrice: 205 }, { otherYearlyPrice: 205 }]) {
      expect(bait(price(20, forged))).toMatchObject({ annualFee: 369, setup: { price: 564 } });
    }
    const inService = { ...OFFER, measurements: { perimeterLF: 380 }, operatorTerms: { ...free(205), yearlyFloor: 1 } };
    const inStamp = { ...bait(price(20)).pricingKnobs, waiveSetup: true, otherYearlyPrice: 205 };
    expect(bait(price(20, undefined, { services: { termite: inService } }))).toMatchObject({ annualFee: 369, setup: { price: 564 } });
    expect(bait(price(20, undefined, { termitePricingKnobs: inStamp }))).toMatchObject({ annualFee: 369, setup: { price: 564 } });
  });
});

// A saved quote the way the staff save stores it: terms on the row, mapped result, the engine's own inputs.
function savedQuote(stations, terms, services = PEST) {
  const engineInputs = inputs(stations, { services });
  const row = { engineInputs, operatorTermiteTerms: terms };
  Terms.sanitizeClientOperatorTermiteTerms(row, { allowed: true, liveConfigVerified: true });
  return { ...row, result: mapV1ToLegacyShape(generateEstimate({ ...engineInputs, ...row })) };
}
const recompute = async (estData, deps = {}) => (await serverRecomputeFromEstimateData(estData, {
  replaySavedPricingKnobs: true, needsSync: () => false, database: null, ...deps,
})).serverResult;
const publicReplay = (estData) => generateEstimate(estimatePublic.extractEngineInputs(estData));

describe('a saved quote', () => {
  test.each([8, 20])('replays its own price at %p stations after every setting moves, on both replay paths', async (stations) => {
    const saved = savedQuote(stations, free(240));
    Object.assign(TERMITE.annualPlan, {
      annualBase: 299, annualStep: 60, setupPerStation: 45, setupPerStationAfter: 40, matchMinWithPest: 248, matchMinAlone: 249,
    });
    expect(bait(publicReplay(saved))).toMatchObject({ annualFee: 240, setup: { price: 0 } });
    expect((await recompute(saved)).results.tmBait).toMatchObject({ annualFee: 240, setupFee: 0 });
  });

  test('the customer drops pest: the lower floor goes and the setup stays free', async () => {
    const saved = savedQuote(20, free(205));
    expect(saved.result.results.tmBait.annualFee).toBe(205);
    const { applyServiceOptOutToEstimateData } = require('../services/estimate-service-opt-out');
    const next = JSON.parse(JSON.stringify(saved));
    expect(applyServiceOptOutToEstimateData(next, { serviceKey: 'pest_control', included: false }).ok).toBe(true);
    expect((await recompute(next)).results.tmBait).toMatchObject({ annualFee: 235, setupFee: 0 });
    expect(bait(publicReplay(next))).toMatchObject({ annualFee: 235, setup: { price: 0 } });
  });

  test('the customer drops termite and asks for it again: a new regular quote, on the draft and when it is read back', async () => {
    const { engineInputs, ...saved } = savedQuote(20, free(205));
    const { termite: _dropped, ...services } = engineInputs.services;
    saved.inputs = { ...engineInputs, services };
    const { buildEstimateServiceRevisionDraft } = require('../services/estimate-add-service-request');
    const draft = await buildEstimateServiceRevisionDraft({ id: 'e1', estimate_data: saved }, 'termite_bait');
    const { annualFee, setupFee } = draft.draftEstimateData.result.results.tmBait;
    expect(setupFee).toBeGreaterThan(0);
    const stored = JSON.parse(JSON.stringify(draft.draftEstimateData));
    expect(bait(publicReplay({ ...stored, engineInputs: stored.inputs }))).toMatchObject({ annualFee, setup: { price: setupFee } });
  });

  test('no price typed replays ours, and a regular quote never becomes a free one', async () => {
    expect(bait(publicReplay(savedQuote(20, free(null))))).toMatchObject({ annualFee: 369, setup: { price: 0 } });
    const regular = savedQuote(20, undefined);
    regular.engineInputs.operatorTermiteTerms = free(205);
    expect(bait(publicReplay(regular))).toMatchObject({ annualFee: 369, setup: { price: 564 } });
    expect((await recompute(regular)).results.tmBait).toMatchObject({ annualFee: 369, setupFee: 564 });
  });
});

describe('finding quarterly pest at the quoted home', () => {
  const HOME = { address_line1: '12 Example Way', city: 'Bradenton', zip: '34211' };
  const ADDRESS = '12 Example Way, Bradenton, FL 34211';
  const visit = (more) => ({
    id: 'v1', service_type: 'Quarterly Pest Control', recurring_pattern: 'quarterly', scheduled_date: '2099-01-05', status: 'confirmed',
    service_address_line1: HOME.address_line1, service_address_city: HOME.city, service_address_zip: HOME.zip, ...more,
  });
  const database = (rows, { fail, propertyFail }) => (table) => {
    const q = {
      where: () => q, whereNotIn: () => q, whereIn: () => q, leftJoin: () => q,
      columnInfo: async () => ({ is_recurring: {}, recurring_pattern: {}, recurring_interval_days: {}, service_address_line1: {}, service_address_city: {}, service_address_zip: {}, property_id: {} }),
      first: async () => {
        if (propertyFail && table === 'customer_properties') throw new Error('property read failed');
        if (table === 'customer_properties') return rows.find((row) => row.property)?.property || null;
        return (table === 'customers' ? { id: 'c1', active: true, waveguard_tier: 'Bronze', ...HOME } : null);
      },
      select: async () => { if (fail) throw new Error('db down'); return table === 'scheduled_services' ? rows : []; },
    };
    return q;
  };
  const found = async (rows, { terms = free(205), address = ADDRESS, customerId = 'c1', ...failing } = {}) => {
    const carrier = { operatorTermiteTerms: terms };
    await Terms.stampQuarterlyPestAtHome(carrier, database(rows, failing), { customerId, address });
    return carrier.operatorTermiteTerms.quarterlyPestAtHome === true;
  };

  test('counts a quarterly pest visit at this street; not another street, another schedule or another service', async () => {
    expect(await found([visit()])).toBe(true);
    expect(await found([visit({ service_address_line1: '900 Other Ave' })])).toBe(false);
    for (const recurring_pattern of ['monthly', 'bimonthly', 'semiannual', null]) expect(await found([visit({ recurring_pattern })])).toBe(false);
    expect(await found([visit({ service_type: 'Lawn Care' })])).toBe(false);
    for (const [recurring_interval_days, counts] of [[90, true], [30, false], [null, false]]) {
      expect(await found([visit({ recurring_pattern: 'custom', recurring_interval_days })])).toBe(counts);
    }
  });

  test('pest linked to a second home that cannot be read stops the pricing; a home with no usable address is a no', async () => {
    const linked = visit({ service_address_line1: null, service_address_city: null, service_address_zip: null, property_id: 'p2' });
    await expect(found([linked], { propertyFail: true })).rejects.toThrow('property read failed');
    expect(await found([linked])).toBe(false);
    expect(await found([linked, visit()])).toBe(true);
    expect(await found([{ ...linked, property_id: null }])).toBe(false);
    const noCity = { ...linked, property: HOME };
    expect(await found([noCity])).toBe(true);
    expect(await found([{ ...noCity, service_address_line1: HOME.address_line1 }])).toBe(true);
    expect(await found([{ ...noCity, service_address_line1: '900 Other Ave' }])).toBe(false);
  });

  test('a past, cancelled-series, callback or one-time visit is not an active plan, with the tier rollout on or off', async () => {
    const gates = require('../config/feature-gates');
    for (const on of [true, false]) {
      const gate = jest.spyOn(gates, 'isEnabled').mockReturnValue(on);
      expect(await found([visit()])).toBe(true);
      for (const stale of [{ scheduled_date: '2026-01-05' }, { is_callback: true }, { source: 'estimate-accept' }]) expect(await found([visit(stale)])).toBe(false);
      gate.mockRestore();
    }
  });

  test('a sent quote that leaned on it asks for a new quote once the plan is gone or changed; an unreadable one is not marked, and cannot be accepted', async () => {
    const db = require('../models/db');
    const open = async (rows, { terms = { ...free(205), quarterlyPestAtHome: true, yearlyFloors: FLOORS }, services = {}, status = 'sent', ...failing } = {}) => {
      db.mockImplementation(database(rows, failing));
      const row = { engineInputs: inputs(20, { services }), operatorTermiteTerms: terms };
      const estimate = { id: 'e1', status, customer_id: 'c1', address: ADDRESS, estimate_data: { ...row, result: mapV1ToLegacyShape(generateEstimate({ ...row.engineInputs, ...row })) } };
      await estimatePublic.reconcileFrozenMembershipSnapshot(estimate);
      return estimate.estimate_data.membershipLapsedRequote === true;
    };
    expect(await open([visit()])).toBe(false);
    expect(await open([])).toBe(true);
    expect(await open([visit({ recurring_pattern: 'monthly' })])).toBe(true);
    expect(await open([visit()], { fail: true })).toBe(false);
    const row = { engineInputs: inputs(20, { services: {} }), operatorTermiteTerms: { ...free(205), quarterlyPestAtHome: true, yearlyFloors: FLOORS } };
    const data = { ...row, result: mapV1ToLegacyShape(generateEstimate({ ...row.engineInputs, ...row })) };
    await expect(Terms.assertQuarterlyPestAtHome(database([visit()], { fail: true }), { status: 'sent', customer_id: 'c1', address: ADDRESS }, data, 'x')).rejects.toThrow('db down');
    expect(await open([], { status: 'accepted' })).toBe(false);
    expect(await open([], { services: PEST })).toBe(false);
    expect(await open([], { terms: { ...free(260), quarterlyPestAtHome: true, yearlyFloors: FLOORS } })).toBe(false);
    expect(await open([], { terms: { ...free(205), yearlyFloors: FLOORS } })).toBe(false);
  });

  test('an unknown home, no customer or no price to meet never counts, and an old answer on the row is cleared', async () => {
    const old = { ...free(205), quarterlyPestAtHome: true };
    expect(await found([visit()], { address: '', terms: old })).toBe(false);
    expect(await found([visit()], { customerId: null, terms: old })).toBe(false);
    expect(await found([visit()], { terms: { ...old, otherYearlyPrice: null } })).toBe(false);
  });

  test('a failed read stops the pricing instead of guessing', async () => {
    await expect(found([visit()], { fail: true })).rejects.toThrow('db down');
  });
});

test('the count of homes takes one home once, however its address was typed', () => {
  const homes = ['12 Example Way, Bradenton, FL 34211', '12 example way,  Bradenton, FL', '12 Example Way, Bradenton, FL 34211, USA', '12 Example Way, Venice, FL 34285', '', null];
  expect(Terms.distinctHomes(homes.map((address) => ({ address })))).toBe(4);
  const oneSided = ['12 Example Way, 34211', '12 Example Way, Bradenton, FL', '12 Example Way, Venice, FL'];
  const counts = [oneSided, [...oneSided].reverse(), [oneSided[1], oneSided[0], oneSided[2]]].map((order) => Terms.distinctHomes(order.map((address) => ({ address }))));
  expect(new Set(counts).size).toBe(1);
  const streetOnly = ['12 Example Way', '12 Example Way, Venice, FL 34285', '12 Example Way, Bradenton, FL 34211'];
  for (const order of [streetOnly, [...streetOnly].reverse()]) expect(Terms.distinctHomes(order.map((address) => ({ address })))).toBe(2);
});

describe('the pest schedule on the customer page', () => {
  const offered = async (frequency, terms) => {
    const saved = savedQuote(20, terms, { pest: { ...PEST.pest, frequency } });
    const { recurring } = saved.result;
    const bundle = await estimatePublic.buildPricingBundle({
      id: `schedule-${frequency}-${terms?.otherYearlyPrice}`, status: 'sent', address: '600 Sample Dr, Sarasota, FL 34299',
      annual_total: recurring.annualAfterDiscount, monthly_total: recurring.monthlyTotal, estimate_data: saved,
    });
    return bundle.frequencies.map((f) => [f.key, f.perServiceTreatments.find((row) => row.service === 'termite_bait').perTreatment]);
  };
  test('only the quoted schedule is offered when the met price depends on it', async () => {
    expect(await offered('quarterly', free(205))).toEqual([['quarterly', 205]]);
    expect(await offered('monthly', free(205))).toEqual([['monthly', 235]]);
    expect(await offered('bimonthly', free(205))).toEqual([['bi_monthly', 235]]);
  });
  test('every schedule stays when the termite price is the same on all of them', async () => {
    for (const [terms, fee] of [[undefined, 369], [free(null), 369], [free(260), 260]]) {
      expect(await offered('quarterly', terms)).toEqual([['quarterly', fee], ['bi_monthly', fee], ['monthly', fee]]);
    }
  });
});

describe('who can set it', () => {
  const save = (posted, { stored, allowed }) => {
    const data = { operatorTermiteTerms: posted };
    Terms.sanitizeClientOperatorTermiteTerms(data, { storedEstimateData: stored, allowed, liveConfigVerified: true });
    return data.operatorTermiteTerms;
  };
  test('an admin sets, changes and clears it; anyone else leaves the row as it was', () => {
    const stored = { operatorTermiteTerms: free(240) };
    expect(save({ waiveSetup: true, otherYearlyPrice: '205', extra: 1, yearlyFloors: { withPest: 1, alone: 1 }, quarterlyPestAtHome: true }, { allowed: true })).toEqual({ ...free(205), yearlyFloors: FLOORS });
    expect(save(undefined, { stored, allowed: true })).toBeUndefined();
    expect(save(free(100), { stored, allowed: false })).toEqual(free(240));
    expect(save(free(100), { stored: {}, allowed: false })).toBeUndefined();
  });

  // The whole staff save. `sync` stands in for reading Settings from the database.
  const staffSave = async (terms, sync, customer = {}) => {
    const pricingEngine = require('../services/pricing-engine');
    const spy = jest.spyOn(pricingEngine, 'syncConstantsFromDB').mockImplementation(sync);
    try {
      const { engineInputs, result } = savedQuote(20, terms, {});
      const payload = await require('../services/admin-estimate-persistence').resolveEstimateWritePayload({
        database: require('../models/db'), technician: { id: 't1', role: 'admin' }, technicianId: 't1',
        waiveSetupFeeAllowed: true, operatorAdjustmentsAllowed: true,
        body: { ...customer, monthlyTotal: 0, annualTotal: 0, onetimeTotal: 0, estimateData: { engineInputs, result, operatorTermiteTerms: terms } },
      });
      const data = payload.estimate_data;
      return typeof data === 'string' ? JSON.parse(data) : data;
    } finally { spy.mockRestore(); }
  };
  test('a save keeps the floors read from Settings at that moment, not the ones this server still held', async () => {
    Object.assign(TERMITE.annualPlan, { matchMinWithPest: 100, matchMinAlone: 100 });
    const saved = await staffSave(free(150), async () => { Object.assign(TERMITE.annualPlan, LIVE); return true; });
    expect(saved.operatorTermiteTerms.yearlyFloors).toEqual(FLOORS);
    expect(saved.result.results.tmBait.annualFee).toBe(235);
  });

  test('when Settings cannot be read, a save that meets a price is refused; free setup alone still saves', async () => {
    await expect(staffSave(free(150), async () => false)).rejects.toMatchObject({ statusCode: 503 });
    expect((await staffSave(free(null), async () => false)).operatorTermiteTerms.waiveSetup).toBe(true);
  });

  describe('an existing customer\'s quarterly pest', () => {
    const services = require('../services/waveguard-existing-services');
    const HOME = '12 Example Way, Bradenton, FL 34211';
    let lookup;
    beforeEach(() => {
      const chain = new Proxy({ columnInfo: async () => ({}), first: async () => null, then: (ok, no) => Promise.resolve([]).then(ok, no) },
        { get: (known, key) => known[key] || (() => chain) });
      require('../models/db').mockImplementation(() => chain);
      lookup = jest.spyOn(services, 'hasQuarterlyPestAtAddress').mockResolvedValue(true);
    });
    afterEach(() => lookup.mockRestore());

    test('the save reads it for the quoted street and keeps the answer; a failed read refuses the save', async () => {
      const live = async () => true;
      const saved = await staffSave(free(150), live, { customerId: 'c1', address: HOME });
      expect(saved.operatorTermiteTerms.quarterlyPestAtHome).toBe(true);
      expect(lookup).toHaveBeenCalledWith(expect.anything(), 'c1', HOME);
      lookup.mockRejectedValue(new Error('db down'));
      await expect(staffSave(free(150), live, { customerId: 'c1', address: HOME })).rejects.toMatchObject({ statusCode: 503 });
    });

    test('the preview of a quote that holds only a lead reads the lead\'s customer, as its save does', async () => {
      const lead = { id: 'lead', customer_id: 'c9', status: 'new', phone: '9415550100', email: null };
      const table = (name) => { const q = { where: () => q, whereNull: () => q, first: async () => ({ leads: lead, customers: { id: 'c9' } }[name] || null) }; return q; };
      const carrier = { operatorTermiteTerms: free(205) };
      await Terms.stampQuarterlyPestAtHome(carrier, table, { lead: { leadId: '11111111-1111-4111-8111-111111111111', customerPhone: '9415550100' }, address: HOME });
      expect(lookup).toHaveBeenCalledWith(table, 'c9', HOME);
      expect(carrier.operatorTermiteTerms.quarterlyPestAtHome).toBe(true);
    });

    test('the preview reads it the same way', async () => {
      expect((await preview(free(150), { existingCustomerId: 'c1', address: HOME })).status).toBe(200);
      expect(lookup).toHaveBeenCalledWith(expect.anything(), 'c1', HOME);
      lookup.mockRejectedValue(new Error('db down'));
      expect((await preview(free(150), { existingCustomerId: 'c1', address: HOME })).status).toBe(503);
    });
  });

  test('the estimate screen\'s preview uses the floors in Settings, never posted ones', async () => {
    const sent = await preview({ ...free(150), yearlyFloors: { withPest: 1, alone: 1 } });
    expect(sent.status).toBe(200);
    expect(JSON.stringify(sent.payload)).toMatch(/"annualFee":235\b/);
  });

  async function preview(operatorTermiteTerms, options = {}) {
    const pricingEngine = require('../services/pricing-engine');
    const spy = jest.spyOn(pricingEngine, 'needsSync').mockReturnValue(false);
    const route = require('../routes/property-lookup-v2').stack.find((l) => l.route?.path === '/calculate-estimate').route;
    const body = {
      profile: { homeSqFt: 2000, lotSqFt: 8000, stories: 1, propertyType: 'Single Family' }, selectedServices: ['TERMITE_BAIT'],
      options: { termiteBaitSystem: 'trelona', termitePlan: 'annual_monitoring', ...options }, operatorTermiteTerms,
    };
    const sent = await new Promise((resolve) => {
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(payload) { resolve({ status: this.statusCode, payload }); } };
      route.stack[route.stack.length - 1].handle({ body, techRole: 'admin' }, res);
    });
    spy.mockRestore();
    return sent;
  }

  test('a technician\'s pricing refuses it, and their pricer ignores it', () => {
    const { assertNoOperatorPriceAdjustments } = require('../services/pricing-engine/operator-price-adjustments');
    expect(() => assertNoOperatorPriceAdjustments({ operatorTermiteTerms: free() })).toThrow(/operatorTermiteTerms/);
    const techPriced = generateEstimate({ ...inputs(20), operatorTermiteTerms: free(205) }, { operatorAdjustmentsAllowed: false });
    expect(bait(techPriced)).toMatchObject({ annualFee: 369, setup: { price: 564 } });
  });
});

describe('what the customer gets', () => {
  const saved = savedQuote(20, free(231));
  const setupRow = () => saved.result.oneTime.items.find((i) => i.service === 'termite_bait_installation');

  test('the setup is a named row at no charge, with no price per station', () => {
    expect(setupRow()).toMatchObject({ name: 'Station Setup', price: 0, waived: true, kind: 'setup', detail: '20 stations · Waves-owned' });
    expect(saved.result.oneTime.total).toBe(savedQuote(20, undefined).result.oneTime.total - 564);
  });

  test('our price, their price and the regular setup are stripped at every depth', () => {
    const sent = JSON.stringify(estimatePublic.stripInternalMarginFieldsDeep({ data: saved, line: bait(publicReplay(saved)) }));
    expect(sent).not.toMatch(/termiteTermsApplied|operatorTermiteTerms|otherYearlyPrice|ourAnnualFee|regularSetupFee|yearlyFloor/);
    expect(JSON.stringify(saved)).toMatch(/termiteTermsApplied/);
  });

  test('the termite guide says there is no setup charge, and a regular quote still names the fee', async () => {
    const { buildServiceDetailsContent } = require('../services/estimate-service-details');
    const guide = async (estData) => JSON.stringify(await buildServiceDetailsContent('termite_bait', { token: 't', estimate_data: estData }));
    const freeGuide = await guide(saved);
    expect(freeGuide).toContain('There is no setup charge. You pay an annual protection fee');
    expect(freeGuide).not.toMatch(/one-time setup fee/);
    expect(await guide(savedQuote(20, undefined))).toContain('You pay a one-time setup fee and an annual protection fee');
  });
});
