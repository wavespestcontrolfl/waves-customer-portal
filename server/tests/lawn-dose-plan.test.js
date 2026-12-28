const { lawnDoseForCard } = require('../services/lawn-dose-plan');
const { calculateProductAmount, v13GateNotes } = require('../services/waveguard-plan-engine');
const program = require('../config/lawn-protocol-v13.json').st_augustine;

const lineFor = (month, name) => {
  const visit = program.visits.find((v) => v.month === month);
  return `${visit.primary}\n${visit.secondary}`.split('\n').find((line) => line.startsWith(name));
};
const dose = (line, dry = false) => lawnDoseForCard({ isLawn: true }, { product: {}, ...line }, () => !dry).lawnDose;

describe('the lawn dose on a visit card', () => {
  test('carries the plan\'s own water and area for a sprayed product, and no water for a spread one', () => {
    const product = { name: 'Micros', default_rate_per_1000: 6, rate_unit: 'fl oz' };
    const planMix = calculateProductAmount({ product, lawnSqft: 8800, carrierGalPer1000: 2 });
    expect(planMix.amount).toBeCloseTo(52.8);
    expect(dose({ raw: 'Micros', planMix })).toMatchObject({ dry: false, sqft: 8800, waterGal: 17.6, rate: { ratePer1000: 6, unit: 'fl oz', galPer1000: 2 }, skip: null });
    expect(dose({ raw: 'Bag', planMix: { ...planMix, rateUnit: 'lb' } }, true)).toMatchObject({ dry: true, waterGal: null, rate: { galPer1000: null } });
  });

  test('Advion for mole crickets has its slider, starting on low', () => {
    const product = { name: 'Advion Insect Granule', default_rate_per_1000: '3', rate_unit: 'lb' };
    const { rate, rateSteps } = dose({ raw: lineFor('Jun', 'Advion'), product }, true);
    expect(rate.ratePer1000).toBe(1.15);
    expect(rateSteps.map((step) => step.ratePer1000)).toEqual([1.15, 2.3, 4.6]);
    expect(rateSteps[2].note).toMatch(/whole year/);
  });

  test('a granule with no rate in its line gets the catalog\'s pounds; a range, a held line or a spray gets none', () => {
    const product = { name: 'Dylox 6.2 G Granular Insecticide', default_rate_per_1000: '3.0000', rate_unit: 'lb' };
    const raw = lineFor('Oct', 'Dylox');
    expect(dose({ raw, product }, true).rate).toEqual({ ratePer1000: 3, unit: 'lb', galPer1000: null });
    expect(dose({ raw: 'Bait \u2014 2.5 lb per 1,000 sq ft', product }, true).rate.ratePer1000).toBe(2.5);
    expect(dose({ raw: 'Bait \u2014 1 to 2 lb per 1,000 sq ft', product }, true).rate).toBeNull();
    expect(dose({ raw, product, unavailable: { reason: 'Held' } }, true).rate).toBeNull();
    expect(dose({ raw, product }).rate).toBeNull();
  });

  test('a spot product gets its rate and what it is for, never a whole-lawn amount', () => {
    const planSpot = { ratePer1000: 0.147, rateUnit: 'oz', carrierGalPer1000: 4, reference: 'Label rate 0.147 oz per 1,000 sq ft' };
    const arena = dose({ raw: lineFor('Apr', 'Arena 50 WDG'), planMix: null, planSpot });
    expect(arena).toMatchObject({ reason: 'Chinch bugs found at the edge of a damaged patch (count first)', sqft: null, waterGal: null, rate: { ratePer1000: 0.147, galPer1000: 4, percent: null } });
    expect(dose({ raw: 'NIS', planSpot: { ratePer1000: null, reference: 'Label concentration 0.25% v/v' } }).rate.percent).toBe(0.25);
  });

  test('keeps what must be true first apart from the other notes, and drops the ones that repeat the rate', () => {
    const gateNotes = v13GateNotes({ minDistanceFromWaterFt: 25, applyAlone: true, rateRange: '0.3 to 0.5 oz' });
    expect(dose({ raw: 'Tetrino', gateNotes })).toMatchObject({ required: [expect.stringContaining('Keep 25 ft from ponds')], notes: ['Apply alone: no other product in the tank.'] });
  });

  test('keeps a condition written in the line itself, whole numbers included', () => {
    expect(dose({ raw: lineFor('Mar', 'Dismiss') })).toMatchObject({ reason: 'Green kyllinga and sedge spots', conditions: ['Under 85°F', 'No rain or irrigation for 24 hours', 'Not on coarse sand with under 1% organic matter'] });
    expect(dose({ raw: lineFor('Jun', 'Celsius WG') }).conditions).toEqual(['Alone: no Certainty and no surfactant (summer)', 'Mornings', 'Watered turf only']);
  });

  test('keeps watering in and waiting times, and takes out only what the row already says', () => {
    expect(dose({ raw: lineFor('Apr', 'Suprado') })).toMatchObject({
      reason: 'Resistant chinch bug nymphs hot-spot breaker',
      conditions: ['Backpack spot only', 'In 4 gal of water into the thatch', expect.stringMatching(/^Water in same day within 4 hours with 0\.25 to 0\.5 in of irrigation .*30-day minimum interval, max 6\.76 fl oz/)],
    });
    expect(dose({ raw: lineFor('Apr', 'LESCO 24-0-11') }).conditions).toEqual([]);
    // Every rule after the first semicolon of a spot line, in every grass program, reaches the row.
    const spare = /^(hose|spreader|in the (celsius )?weed mix|.*\bper 1,000 sq ft( \([^)]*\))?|.*\bN\)|.*% of the spray volume.*|.*\$.*)$/i;
    for (const grass of Object.values(require('../config/lawn-protocol-v13.json'))) {
      for (const raw of (grass?.visits || []).flatMap((visit) => `${visit.secondary || ''}`.split('\n')).filter((line) => line.includes(' \u2014 '))) {
        const { reason, conditions } = dose({ raw });
        const shown = [reason, ...conditions].join(' ').toLowerCase();
        const written = raw.split(' \u2014 ').slice(1).join(', ').split(';').slice(1).map((part) => part.trim()).filter((part) => !spare.test(part));
        expect(written.filter((part) => !shown.includes(part.toLowerCase()))).toEqual([]);
      }
    }
  });

  test('says why a held line is off, never carries a price, and leaves other services alone', () => {
    expect(dose({ raw: 'Stonewall', unavailable: { reason: 'An application limit is reached.' } }).skip).toBe('An application limit is reached.');
    expect(dose({ raw: 'Primo \u2014 growth regulator ($3.51)' }).reason).toBeNull();
    expect(lawnDoseForCard({ isLawn: false }, { raw: 'x' }, () => true)).toEqual({});
    expect(lawnDoseForCard({ isLawn: true }, { raw: 'x', source: 'Pest' }, () => true)).toEqual({});
  });
});
