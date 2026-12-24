// Owner 2026-12-24: every NEW Trelona quote counts stations at 20 ft, whatever its length came from. A saved quote never recounts.
const { priceTermiteBait } = require('../services/pricing-engine/service-pricing');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { termiteKnobSignalForReplay } = require('../services/estimate-tree-shrub-knob-replay');

const PLAN = { system: 'trelona', plan: 'annual_monitoring' };
const quote = (extra = {}) => generateEstimate({ homeSqFt: 2000, stories: 1, lotSqFt: 8000, services: { termite: { ...PLAN } }, ...extra });
const bait = (estimate) => estimate.lineItems.find((line) => line.service === 'termite_bait');

describe('a new quote', () => {
  test.each([
    ['the square-foot formula', () => bait(quote()), 224, 12],
    ['a length staff typed', () => priceTermiteBait({}, { ...PLAN, perimeterLF: 300 }), 300, 16],
    ['a small home', () => priceTermiteBait({}, { ...PLAN, perimeterLF: 120 }), 120, 8],
  ])('counts at 20 ft on %s', (_, price, feet, stations) => {
    const line = price();
    expect([line.perimeter, line.stations, line.installation.price]).toEqual([feet, stations, stations * 30]);
    expect(line.pricingKnobs).toMatchObject({ spacingFt: 20, lineAllowanceFt: 12 });
  });

  test('evenly spread, the quoted count never leaves a gap over 20 ft on the line the stations stand on', () => {
    for (let feet = 100; feet <= 600; feet += 1) {
      const { stations } = priceTermiteBait({}, { ...PLAN, perimeterLF: feet });
      expect((feet + 12) / stations).toBeLessThanOrEqual(20);
    }
  });
});

describe('a saved quote', () => {
  const replay = (stored) => bait(quote({ termitePricingKnobs: termiteKnobSignalForReplay(stored) }));

  test('sold at 15 ft keeps its count, setup and yearly price', () => {
    const line = JSON.parse(JSON.stringify(bait(quote())));
    delete line.pricingKnobs.spacingFt;
    delete line.pricingKnobs.lineAllowanceFt;
    const replayed = replay({ lineItems: [{ ...line, stations: 15 }] });
    expect([replayed.stations, replayed.installation.price, replayed.annual]).toEqual([15, 450, 299]);
    // Saved again, it carries the spacing it was sold on.
    expect(replay({ lineItems: [replayed] }).stations).toBe(15);
  });

  test('sold at 20 ft replays at 20 ft, from the raw line or the admin envelope', () => {
    const line = JSON.parse(JSON.stringify(bait(quote())));
    const { pricingKnobs, plan, system, stations } = line;
    for (const stored of [{ lineItems: [line] }, { results: { tmBait: { pricingKnobs, plan, selectedSystem: system, sta: stations, ti: 360 } } }]) {
      expect(termiteKnobSignalForReplay(stored)).toMatchObject({ spacingFt: 20, lineAllowanceFt: 12 });
      expect(replay(stored).stations).toBe(12);
    }
  });

  test('on Advance stays at 10 ft', () => {
    expect(priceTermiteBait({}, { system: 'advance', perimeterLF: 224 }).stations).toBe(23);
    expect(priceTermiteBait({}, { system: 'advance', perimeterLF: 224, knobs: { system: 'advance', stationCost: 13.16 } }).stations).toBe(23);
  });
});

test('the tech protocol says 20 ft, and to place more stations than quoted when a gap would pass it', () => {
  const text = JSON.stringify(require('../config/protocols.json').termite);
  expect(text).toContain('never leave a gap over 20 ft');
  expect(text).toContain('needs more stations than the quote says, place them');
  expect(text).not.toMatch(/15 ft apart/);
});
