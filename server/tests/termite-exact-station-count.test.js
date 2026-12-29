/**
 * Exact termite station count (owner 2026-12-23): the bait quote counts on the
 * county's wall length, a typed length wins, and a quote already sent or saved
 * never re-prices. Every home here is made up.
 */
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { termiteKnobSignalForReplay } = require('../services/estimate-tree-shrub-knob-replay');
const { REASONS, vouchForBaitWalls } = require('../services/pricing-engine/termite-bait-length');

const WALLS = { wallsFt: 250, aroundCageFt: 300, photoFt: 268, cageSeen: true, livingSqFt: 2000 };
const HOME = { homeSqFt: 2000, stories: 1, lotSqFt: 9000, propertyType: 'single_family' };
const TRELONA = { termite: { system: 'trelona' } };
const priced = (extra = {}) => generateEstimate({ ...HOME, services: TRELONA, ...extra });
// Every length below is one the server measured itself, unless the test says otherwise.
const estimate = (extra = {}) => { vouchForBaitWalls(extra.termiteBaitWalls); return priced(extra); };
const bait = (extra) => estimate(extra).lineItems.find((line) => line.service === 'termite_bait');
const reasons = (walls) => bait({ termiteBaitWalls: { ...WALLS, ...walls } }).manualReviewReasons;

describe('where the bait length comes from', () => {
  test('the county wall length around the cage sets the count, and the line says so', () => {
    const line = bait({ termiteBaitWalls: WALLS });
    expect(line).toMatchObject({ perimeter: 300, perimeterSource: 'county_walls', stations: 16, manualReviewReasons: [], requiresManualReview: false });
    expect(line.pricingKnobs.baitLength).toEqual({ source: 'county_walls', feet: 300, reviewReasons: [] });
  });

  test('a home with no cage counts on its walls', () => {
    expect(bait({ termiteBaitWalls: { ...WALLS, aroundCageFt: null } })).toMatchObject({ perimeter: 250, stations: 14 });
  });

  test('a length no server code vouched for is ignored, a kept one included', () => {
    for (const posted of [{ ...WALLS }, { kept: { source: 'county_walls', feet: 90, reviewReasons: [] } }]) {
      const line = priced({ termiteBaitWalls: posted }).lineItems.find((l) => l.service === 'termite_bait');
      expect(line.perimeterSource).toBe('computed_from_footprint');
    }
  });

  test('a length typed by staff for the bait wins over the county', () => {
    const line = bait({ termiteBaitWalls: WALLS, services: { termite: { system: 'trelona', perimeterLF: 180 } } });
    expect(line).toMatchObject({ perimeter: 180, perimeterSource: 'manual_override', stations: 10 });
    expect(line.pricingKnobs.baitLength).toBeUndefined();
  });

  test('the prefilled trenching perimeter does not beat the county', () => {
    expect(bait({ perimeterLF: 212, termiteBaitWalls: WALLS }).perimeter).toBe(300);
  });

  test('no county length prices exactly as before', () => {
    expect(bait()).toMatchObject({ perimeterSource: 'computed_from_footprint' });
    expect(bait().pricingKnobs.baitLength).toBeUndefined();
  });

  test.each([
    ['the quoted home size is more than 10% off the county', { homeSqFt: 2300 }],
    ['the home is attached', { propertyType: 'townhome' }],
    ['the quote is for one unit', { unitScoped: true, perimeterLF: 200 }],
  ])('the formula stays when %s', (_name, change) => {
    expect(bait({ termiteBaitWalls: WALLS, ...change })?.perimeterSource).not.toBe('county_walls');
  });

  test('the smallest home still gets 8 stations', () => {
    expect(bait({ termiteBaitWalls: { ...WALLS, wallsFt: 90, aroundCageFt: null } }).stations).toBe(8);
  });

  test('trenching and rodent bait price the same with and without county walls', () => {
    const services = { trenching: { perimeterLF: 200 }, rodentBait: {} };
    const others = (extra) => estimate({ services, ...extra }).lineItems;
    expect(others({ termiteBaitWalls: WALLS })).toEqual(others());
  });
});

describe('the office checks first', () => {
  test('when the photo is more than one station away', () => {
    expect(reasons({ photoFt: 420 })).toEqual([REASONS.PHOTO]);
    expect(reasons({ photoFt: 200 })).toEqual([REASONS.PHOTO]);
  });
  test('when the photo lands between the two counts and near neither', () => {
    expect(reasons({ wallsFt: 210, aroundCageFt: 300, photoFt: 267 })).toEqual([REASONS.PHOTO]);
  });
  test('when there is no photo', () => expect(reasons({ photoFt: null })).toEqual([REASONS.NO_PHOTO]));
  test('when the photo did not confirm the cage', () => expect(reasons({ cageSeen: false })).toEqual([REASONS.CAGE]));
  test('when the photo shows a cage the county drawing does not have', () => {
    expect(reasons({ aroundCageFt: null, cageSeen: true })).toEqual([REASONS.CAGE]);
    expect(reasons({ aroundCageFt: null, cageSeen: false })).toEqual([]);
  });
  test('when the length is far from the formula', () => {
    expect(reasons({ wallsFt: 380, aroundCageFt: null, cageSeen: false, photoFt: 392 })).toEqual([REASONS.FORMULA]);
  });
  test('but not for a length the lookup settled itself (Sarasota)', () => {
    const settled = { wallsFt: 380, aroundCageFt: null, cageSeen: false, photoFt: 392, roofConfirmed: true };
    expect(bait({ termiteBaitWalls: { ...WALLS, ...settled } })).toMatchObject({ perimeter: 380, perimeterSource: 'county_walls', manualReviewReasons: [] });
  });
  test('and the website gives no instant price for it', () => {
    const { isManualQuoteLine } = require('../routes/public-quote')._internals;
    expect(isManualQuoteLine(bait({ termiteBaitWalls: { ...WALLS, photoFt: null } }))).toBe(true);
    expect(isManualQuoteLine(bait({ termiteBaitWalls: WALLS }))).toBe(false);
  });
});

describe('a sent or saved quote never re-prices', () => {
  // Both stored shapes: the raw engine result and the estimate tool's mapped one.
  const stored = (extra) => {
    const engineResult = estimate(extra);
    return [{ engineResult }, { result: mapV1ToLegacyShape(engineResult) }];
  };
  const replay = (estData, extra) => bait({ ...extra, termitePricingKnobs: termiteKnobSignalForReplay(estData) });

  test('a quote sent on the formula ignores county walls that arrive later', () => {
    const sent = bait();
    for (const estData of stored()) {
      expect(replay(estData, { termiteBaitWalls: WALLS })).toMatchObject({
        perimeter: sent.perimeter, stations: sent.stations, installation: { price: sent.installation.price }, annual: sent.annual,
      });
    }
  });

  test('a quote sent on county walls keeps its length when the county later answers differently or not at all', () => {
    const sent = bait({ termiteBaitWalls: WALLS });
    for (const estData of stored({ termiteBaitWalls: WALLS })) {
      for (const later of [undefined, { ...WALLS, wallsFt: 400, aroundCageFt: 450 }]) {
        expect(replay(estData, { termiteBaitWalls: later })).toMatchObject({
          perimeter: 300, perimeterSource: 'county_walls', stations: sent.stations, installation: { price: sent.installation.price },
        });
      }
    }
  });

  test('a replay keeps the reasons the office had to check', () => {
    const [estData] = stored({ termiteBaitWalls: { ...WALLS, photoFt: null } });
    expect(replay(estData).manualReviewReasons).toEqual([REASONS.NO_PHOTO]);
  });

  test('a saved whole-home length is not used once the quote becomes a unit, an attached home or a business', () => {
    const kept = { termiteBaitWalls: { kept: { source: 'county_walls', feet: 300, reviewReasons: [] } } };
    expect(bait(kept).perimeterSource).toBe('county_walls');
    for (const scope of [{ unitScoped: true }, { propertyType: 'townhome' }, { propertyType: 'condo_ground' }]) {
      expect(bait({ ...kept, ...scope }).perimeterSource).not.toBe('county_walls');
      expect(replay(stored({ termiteBaitWalls: WALLS })[0], scope).perimeterSource).not.toBe('county_walls');
    }
  });
});

describe('a call draft whose unit is only settled at the end', () => {
  const { buildEngineInput } = require('../services/estimator-engine/draft-builder');
  // The home was measured on the street address; `address` is the one the draft is written for.
  const draftFor = (address) => {
    const input = buildEngineInput({
      intent: { address, services: { termite: { system: 'trelona' } } },
      propertyFacts: { home: { value: 2000, source: 'county_assessed' }, lot: { value: 9000, source: 'county_assessed' }, propertyType: 'single_family' },
      context: {}, lookupEnriched: { termiteBaitWalls: { ...WALLS } },
    });
    return generateEstimate({ ...input, services: TRELONA }).lineItems.find((line) => line.service === 'termite_bait');
  };

  test('the whole home counts on the county walls; a unit, a leading one too, never does', () => {
    expect(draftFor('1 Test St, Bradenton, FL 34205')).toMatchObject({ perimeterSource: 'county_walls', perimeter: 300 });
    for (const address of ['1 Test St Apt 2, Bradenton, FL 34205', '1 Test St, Unit B, Bradenton, FL 34205', 'Apt 2, 1 Test St, Bradenton, FL 34205']) {
      expect(draftFor(address).perimeterSource).toBe('computed_from_footprint');
    }
  });
});
