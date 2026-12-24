/** Where a staff quote's bait length comes from: the saved quote or the server's own cached lookup, never the browser. Made-up data. */
let mockRow = null;
const mockQueried = [];
jest.mock('../models/db', () => jest.fn(() => ({
  where: ({ id }) => { mockQueried.push(id); return { first: async () => mockRow }; },
})));
jest.mock('../routes/property-lookup-v2', () => ({ performPropertyLookup: jest.fn() }));
const { performPropertyLookup } = require('../routes/property-lookup-v2');
const { generateEstimate } = require('../services/pricing-engine');
const { vouchForBaitWalls } = require('../services/pricing-engine/termite-bait-length');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { setPreviewBaitLength, setSavedBaitLength } = require('../services/termite-bait-length-source');

const WALLS = { wallsFt: 250, aroundCageFt: 300, photoFt: 268, cageSeen: true, livingSqFt: 2000 };
const FORGED = { ...WALLS, wallsFt: 140, aroundCageFt: 150, photoFt: 162 };
const HOME = { homeSqFt: 2000, stories: 1, lotSqFt: 9000, propertyType: 'single_family' };
const ADDRESS = '1 Test St, Bradenton, FL 34205';
const OTHER = '9 Other Ave, Bradenton, FL 34205';
const ID = '11111111-2222-4333-8444-555555555555';
const quote = (termiteBaitWalls, services = { termite: { system: 'trelona' } }) => ({ ...HOME, services, termiteBaitWalls });
const saved = (walls, services) => generateEstimate(quote(vouchForBaitWalls(walls && { ...walls }), services));
const feetOf = (input) => generateEstimate(input).lineItems.find((line) => line.service === 'termite_bait').perimeter;
const FORMULA_FT = feetOf(quote());

const preview = async (posted, { role = 'admin', reviseEstimateId, intake, address = ADDRESS } = {}) => {
  const input = quote(posted);
  await setPreviewBaitLength(input, { techRole: role, _intakeEstimateId: intake, body: { options: { address, reviseEstimateId } } });
  return feetOf(input);
};
const save = async (posted, storedEstimateData = null, address = ADDRESS) => {
  const data = { engineRequest: { profile: { termiteBaitWalls: posted } }, engineInputs: quote(posted) };
  await setSavedBaitLength(data, { address, storedEstimateData, storedEstimateRow: storedEstimateData && { address: ADDRESS } });
  expect(data.engineRequest.profile.termiteBaitWalls).toEqual(data.engineInputs.termiteBaitWalls);
  return feetOf(data.engineInputs);
};

beforeEach(() => {
  mockRow = null;
  mockQueried.length = 0;
  performPropertyLookup.mockReset().mockResolvedValue({ enriched: { termiteBaitWalls: WALLS } });
});

test('the staff price calculators drop a posted length', async () => {
  const { resolvePricingQuoteInput } = require('../routes/admin-pricing-config');
  expect(feetOf(await resolvePricingQuoteInput(quote({ kept: { source: 'county_walls', feet: 90 } })))).toBe(FORMULA_FT);
});

describe('a new quote', () => {
  test('counts on the server measurement, whatever length the browser posts', async () => {
    for (const posted of [WALLS, FORGED, { kept: { source: 'county_walls', feet: 80 } }]) {
      expect([await preview(posted), await save(posted)]).toEqual([300, 300]);
    }
    expect(performPropertyLookup).toHaveBeenCalledWith(ADDRESS, expect.objectContaining({ cacheOnly: true, persist: false }));
  });

  test('the server re-prices the save on the length it set, not on one posted straight to it', async () => {
    const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
    const stations = async (data) => (await serverRecomputeFromEstimateData(data, {
      generateEstimate, needsSync: () => false, withTrustedCatalogPricing: async (input) => input, translateV2CallToV1Input: null, priorQualifyingServices: [],
    })).rawEngineResult.lineItems.find((line) => line.service === 'termite_bait').perimeter;
    const data = { engineInputs: quote(FORGED) };
    expect(await stations(data)).toBe(FORMULA_FT);
    await setSavedBaitLength(data, { address: ADDRESS, storedEstimateData: null, storedEstimateRow: null });
    expect(await stations(data)).toBe(300);
  });

  test('counts on the formula when the server has no measurement: gate off, a miss or a failed read', async () => {
    for (const answer of [{ enriched: {} }, null, new Error('down')]) {
      performPropertyLookup.mockImplementation(async () => { if (answer instanceof Error) throw answer; return answer; });
      expect([await preview(FORGED), await save(FORGED)]).toEqual([FORMULA_FT, FORMULA_FT]);
    }
  });

  test('asks nothing when the lookup carried no measurement', async () => {
    expect([await preview(undefined), await save(undefined)]).toEqual([FORMULA_FT, FORMULA_FT]);
    expect(performPropertyLookup).not.toHaveBeenCalled();
  });
});

describe('a revision', () => {
  const shapes = (walls, services) => {
    const engineResult = saved(walls, services);
    return [{ engineResult }, { result: mapV1ToLegacyShape(engineResult) }];
  };
  const NEWER = { ...WALLS, aroundCageFt: 450 };
  beforeEach(() => performPropertyLookup.mockResolvedValue({ enriched: { termiteBaitWalls: NEWER } }));

  test('keeps the length the quote was saved on, in the preview and in the save', async () => {
    for (const estimateData of shapes(WALLS)) {
      mockRow = { address: ADDRESS, estimate_data: JSON.stringify(estimateData) };
      expect([await preview(NEWER, { reviseEstimateId: ID }), await save(NEWER, estimateData)]).toEqual([300, 300]);
    }
  });

  test('a quote saved on the formula stays on it', async () => {
    for (const estimateData of shapes()) {
      mockRow = { address: ADDRESS, estimate_data: estimateData };
      expect([await preview(NEWER, { reviseEstimateId: ID }), await save(NEWER, estimateData)]).toEqual([FORMULA_FT, FORMULA_FT]);
    }
  });

  test('a walk-up revision previews on the saved length for a technician too', async () => {
    mockRow = { address: ADDRESS, estimate_data: shapes(WALLS)[0] };
    expect(await preview(NEWER, { role: 'technician', intake: ID })).toBe(300);
    expect(mockQueried).toEqual([ID]);
  });

  test('a technician cannot name another estimate', async () => {
    mockRow = { address: ADDRESS, estimate_data: shapes(WALLS)[0] };
    expect(await preview(NEWER, { role: 'technician', reviseEstimateId: ID })).toBe(450);
    expect(mockQueried).toEqual([]);
  });

  test('a new address, or a bait line the revision adds, is measured fresh', async () => {
    mockRow = { address: ADDRESS, estimate_data: shapes(WALLS)[0] };
    expect([await preview(WALLS, { reviseEstimateId: ID, address: OTHER }), await save(WALLS, shapes(WALLS)[0], OTHER)]).toEqual([450, 450]);
    expect(await save(WALLS, shapes(undefined, { pest: {} })[0])).toBe(450);
  });

  test('a unit of the building, or another unit, is another home', async () => {
    const [measured] = shapes(WALLS);
    const revise = async (from, to) => {
      const data = { engineInputs: quote(WALLS) };
      await setSavedBaitLength(data, { address: to, storedEstimateData: measured, storedEstimateRow: { address: from } });
      return feetOf(data.engineInputs);
    };
    const unit = (n) => `1 Test St Apt ${n}, Bradenton, FL 34205`;
    expect([await revise(ADDRESS, unit(4)), await revise(unit(4), unit(5)), await revise(unit(4), unit(4))]).toEqual([450, 450, 300]);
  });

  test('an address added or cleared is another home; one left out of the save is not', async () => {
    const [formula] = shapes();
    const revise = async (from, address) => {
      const data = { engineInputs: quote(WALLS) };
      await setSavedBaitLength(data, { address, storedEstimateData: formula, storedEstimateRow: { address: from } });
      return feetOf(data.engineInputs);
    };
    expect(await revise('', ADDRESS)).toBe(450);
    expect(await revise(ADDRESS, undefined)).toBe(FORMULA_FT);
    const cleared = { engineInputs: quote(WALLS) };
    const [measured] = shapes(WALLS);
    await setSavedBaitLength(cleared, { address: '', storedEstimateData: measured, storedEstimateRow: { address: ADDRESS } });
    // Only the added address was looked up: a cleared one has no home to measure.
    expect(performPropertyLookup).toHaveBeenCalledTimes(1);
    expect(cleared.engineInputs).not.toHaveProperty('termiteBaitWalls');
  });
});

describe('a result the server does not re-price', () => {
  // The browser's own copy, in both stored shapes, with a length it made up.
  const posted = (baitLength) => {
    const engineResult = saved(WALLS);
    engineResult.lineItems.find((line) => line.service === 'termite_bait').pricingKnobs.baitLength = baitLength;
    return { engineResult, result: mapV1ToLegacyShape(engineResult), engineInputs: quote(WALLS) };
  };
  const stampsIn = (data) => [
    data.engineResult.lineItems.find((line) => line.service === 'termite_bait').pricingKnobs, data.result.results.tmBait.pricingKnobs,
  ].map((knobs) => knobs.baitLength?.feet ?? null);
  const kept = (feet) => ({ source: 'county_walls', feet, reviewReasons: [] });

  test('keeps a stamped length only when it is the server\'s own', async () => {
    for (const [feet, left] of [[300, 300], [90, null]]) {
      const data = posted(kept(feet));
      await setSavedBaitLength(data, { address: ADDRESS, storedEstimateData: null, storedEstimateRow: null });
      expect(stampsIn(data)).toEqual([left, left]);
    }
  });

  test('carries the server\'s own reasons for a check, not the browser\'s', async () => {
    performPropertyLookup.mockResolvedValue({ enriched: { termiteBaitWalls: { ...WALLS, photoFt: null } } });
    const data = posted(kept(300));
    await setSavedBaitLength(data, { address: ADDRESS, storedEstimateData: null, storedEstimateRow: null });
    expect(data.result.results.tmBait.pricingKnobs.baitLength.reviewReasons).toEqual(['termite_bait_photo_unavailable']);
  });

  test('a posted replay stamp cannot stand in for the server\'s length', async () => {
    performPropertyLookup.mockResolvedValue({ enriched: { termiteBaitWalls: { ...WALLS, photoFt: null } } });
    const data = posted(kept(90));
    data.engineInputs.termitePricingKnobs = { baitLength: kept(90) };
    await setSavedBaitLength(data, { address: ADDRESS, storedEstimateData: null, storedEstimateRow: null });
    expect(stampsIn(data)).toEqual([null, null]);
  });

  test('keeps none when the server has no measurement', async () => {
    performPropertyLookup.mockResolvedValue({ enriched: {} });
    const data = posted(kept(90));
    await setSavedBaitLength(data, { address: ADDRESS, storedEstimateData: null, storedEstimateRow: null });
    expect(stampsIn(data)).toEqual([null, null]);
  });
});

describe('a count the county and the photo do not settle', () => {
  const UNSETTLED = { ...WALLS, photoFt: 500 };
  const row = (walls, extra = {}) => ({
    status: 'draft', token: 't', monthly_total: 30, sent_at: null, pricing_authority: 'SERVER', estimate_data: { result: mapV1ToLegacyShape(saved(walls)) }, ...extra,
  });

  test('waits for staff to confirm before a first send', () => {
    const { assertEstimateSendable } = require('../routes/admin-estimates')._internals;
    expect(() => assertEstimateSendable(row(UNSETTLED))).toThrow(expect.objectContaining({ statusCode: 409, code: 'ENGINE_REVIEW_REQUIRED' }));
    expect(() => assertEstimateSendable(row(UNSETTLED))).toThrow(/station count/);
    expect(() => assertEstimateSendable(row(UNSETTLED), { engineReviewAcknowledged: true })).not.toThrow();
    expect(() => assertEstimateSendable(row(UNSETTLED, { status: 'sent', sent_at: '2026-12-01T12:00:00Z' }))).not.toThrow();
    expect(() => assertEstimateSendable(row(WALLS))).not.toThrow();
    expect(() => assertEstimateSendable(row(undefined))).not.toThrow();
  });

  test('blocks scheduling when the row changed under the lock to a count nobody checked', () => {
    const { assertBaitReviewUnchanged: assertUnchanged } = require('../services/termite-bait-length-source');
    expect(() => assertUnchanged(row(WALLS), row(UNSETTLED))).toThrow(expect.objectContaining({ statusCode: 409 }));
    expect(() => assertUnchanged(row(UNSETTLED), row({ ...UNSETTLED, aroundCageFt: 330 }))).toThrow(expect.objectContaining({ statusCode: 409 }));
    expect(() => assertUnchanged(row(UNSETTLED), row(UNSETTLED))).not.toThrow();
    expect(() => assertUnchanged(row(UNSETTLED), row(WALLS))).not.toThrow();
    // The schedule route asks this of the row it locked.
    const route = require('fs').readFileSync(require.resolve('../routes/admin-estimates'), 'utf8');
    expect(route).toContain('assertBaitReviewUnchanged(estimate, lockedRow)');
  });

  test('cannot be saved onto an estimate the customer can already open, unless it was there before', () => {
    const { assertNoFallbackRevisionOfLiveLink: assertRevision } = require('../services/admin-estimate-persistence');
    const write = (walls) => ({ pricing_authority: 'SERVER', estimate_data: JSON.stringify(row(walls).estimate_data) });
    for (const live of [{ sent_at: '2026-12-01T12:00:00Z' }, { viewed_at: '2026-12-01T12:00:00Z' }, { status: 'scheduled' }]) {
      expect(() => assertRevision(row(undefined, live), write(UNSETTLED))).toThrow(expect.objectContaining({ statusCode: 409 }));
      expect(() => assertRevision(row(UNSETTLED, live), write(UNSETTLED))).not.toThrow();
      expect(() => assertRevision(row(undefined, live), write(WALLS))).not.toThrow();
    }
    expect(() => assertRevision(row(undefined), write(UNSETTLED))).not.toThrow();
    // A check of one home, or for one reason, does not cover another.
    const live = row(UNSETTLED, { sent_at: '2026-12-01T12:00:00Z', address: ADDRESS });
    expect(() => assertRevision(live, { ...write(UNSETTLED), address: ADDRESS })).not.toThrow();
    expect(() => assertRevision(live, { ...write(UNSETTLED), address: OTHER })).toThrow(expect.objectContaining({ statusCode: 409 }));
    expect(() => assertRevision(live, { ...write({ ...WALLS, photoFt: null }), address: ADDRESS })).toThrow(expect.objectContaining({ statusCode: 409 }));
  });
});

describe('a saved quote re-priced for another reason keeps its station count', () => {
  const stored = () => JSON.parse(JSON.stringify({ engineInputs: { ...quote(WALLS) }, result: mapV1ToLegacyShape(saved(WALLS)) }));

  test('when the customer asks to add a service', async () => {
    const { buildEstimateServiceRevisionDraft } = require('../services/estimate-add-service-request');
    const { draftEstimateData } = await buildEstimateServiceRevisionDraft({ estimate_data: stored() }, 'pest_control');
    expect(draftEstimateData.result.results.tmBait).toMatchObject({ sta: 16, measurements: { perimeterLF: { value: 300 } } });
  });

  test('when the yearly rate review prices it at today\'s list', async () => {
    const { replayEstimate } = require('../services/rate-review')._private;
    const { result } = await replayEstimate({ id: 'e1', estimate_data: stored() }, { familyKey: null, cadence: null, activeFamilies: null }, { engineSynced: true, translateV2CallToV1Input: null });
    expect(result.lineItems.find((line) => line.service === 'termite_bait')).toMatchObject({ perimeter: 300, stations: 16 });
  });
});
