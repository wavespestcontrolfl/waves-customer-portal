'use strict';

/**
 * The owner's visit times by property size (2026-12-25): every figure on his lawn, pest and rodent bait pages, and the rules that decide
 * which figure a visit takes. Planning, job costing and quote cost all read these.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { lawnVisitMinutes, lawnPlanVisitMinutes } = require('../../packages/lawn-cost-floor');
const { recurringPestMinutes, rodentBaitMinutes, sizedServiceMinutes } = require('../services/scheduling/service-time-standards');
const { plannedWorkMinutes } = require('../services/scheduling/planning-minutes');
const { lawnVisitMethod } = require('../services/scheduling/lawn-visit-method');
const { standardLaborMinutesFor } = require('../services/job-costing');
const { extractEstimateSizing, sizingFromPropertyRow } = require('../services/property-sizing-sync');
const { generateEstimate } = require('../services/pricing-engine');

const GATES = ['GATE_SCHEDULING_CAPACITY', 'GATE_LAWN_V13'];
const saved = GATES.map((name) => process.env[name]);
beforeEach(() => { GATES.forEach((name) => { process.env[name] = 'true'; }); });
afterAll(() => GATES.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; }));

describe('the owner\'s figures', () => {
  test.each([[2000, 17, 19], [3750, 22, 25], [5000, 25, 29], [8000, 32, 37], [11500, 42, 49]])(
    '%i sq ft of lawn: %i minutes with the spreader, %i with the sprayer', (turf, spreader, sprayer) => {
      expect([lawnVisitMinutes(turf, 'granular'), lawnVisitMinutes(turf, 'spray')]).toEqual([spreader, sprayer]);
    });

  test.each([[1200, 24, 22, 20], [2000, 28, 25, 23], [2500, 30, 27, 25], [4000, 35, 32, 29], [5500, 40, 35, 32]])(
    '%i sq ft of ground floor: %i quarterly, %i every two months, %i monthly', (groundSqFt, quarterly, twoMonths, monthly) => {
      expect(['quarterlyPest', 'biMonthlyPest', 'monthlyPest'].map((kind) => recurringPestMinutes(kind, { groundSqFt })))
        .toEqual([quarterly, twoMonths, monthly]);
    });

  test.each([[4, 26, 14, 10], [5, 30, 16, 12], [6, 34, 18, 14], [8, 42, 22, 18]])(
    '%i bait stations: %i to install, %i on its own stop, %i with a pest visit', (baitStations, install, alone, withPest) => {
      expect([
        rodentBaitMinutes({ baitStations }, { install: true }), rodentBaitMinutes({ baitStations }), rodentBaitMinutes({ baitStations, baitWithPest: true }),
      ]).toEqual([install, alone, withPest]);
    });
});

describe('which size a pest visit uses', () => {
  const pest = (property_sizing, extra = {}) => plannedWorkMinutes({
    service_type: 'Quarterly Pest Control Service', is_recurring: true, estimated_duration_minutes: 60, property_sizing, ...extra,
  });

  test('a two-story home is walked around its ground floor, not its living area', () => {
    const twoStory = extractEstimateSizing({ inputs: { homeSqFt: 4000, stories: 2 } });
    expect(twoStory.groundSqFt).toBe(2000);
    expect(pest(twoStory)).toBe(28);
  });

  test('a measured distance around the home beats the estimate from its ground floor', () => {
    expect(pest({ groundSqFt: 2000, perimeterFt: 240 })).toBe(pest({ groundSqFt: 2500 }));
    expect(pest({ groundSqFt: 2000, visitPerimeterFt: 240 })).toBe(pest({ groundSqFt: 2500 }));
  });

  test('no floor count and no ground size: the flat 30, not a guess from the living area', () => {
    const sizing = extractEstimateSizing({ inputs: { homeSqFt: 6000 } });
    expect(sizing.groundSqFt).toBeUndefined();
    expect(pest(sizing)).toBe(30);
  });

  test('the one floor the pricing engine assumes is not a floor count', () => {
    const ground = (data) => extractEstimateSizing(data)?.groundSqFt;
    const assumed = generateEstimate({ homeSqFt: 6000, lotSqFt: 9000, services: { pest: { frequency: 'quarterly' } } }).property;
    expect(ground({ inputs: { homeSqFt: 6000 }, result: { property: assumed } })).toBeUndefined();
    expect(ground({ inputs: { homeSqFt: 6000, stories: 1, storiesSource: 'default' }, result: { property: assumed } })).toBeUndefined();
    // The estimator form keeps the guess as a footprint too.
    expect(ground({ inputs: { homeSqFt: 6000, footprint: 6000, storiesSource: 'default' }, result: { property: assumed } })).toBeUndefined();
    expect(ground({ inputs: { homeSqFt: 6000, footprint: 3100 }, result: { property: assumed } })).toBe(3100);
    const labor = (extra) => generateEstimate({ homeSqFt: 6000, lotSqFt: 9000, ...extra, services: { pest: { frequency: 'quarterly' } } })
      .lineItems.find((line) => line.service === 'pest_control').costs.onSiteLaborCost;
    expect([labor({}), labor({ stories: 1, storiesSource: 'default' })]).toEqual([17.5, 17.5]); // the flat 30 minutes at $35/hr
    expect(labor({ stories: 1, storiesSource: 'verified' })).toBeGreaterThan(17.5);
    // The form saves the lookup's guess unmarked; a count someone typed over it stands.
    const guess = { engineRequest: { profile: { homeSqFt: 6000, stories: 1, storiesSource: 'default', footprint: 6000 } } };
    expect(ground({ inputs: { homeSqFt: '6000', stories: '1' }, ...guess })).toBeUndefined();
    expect(ground({ inputs: { homeSqFt: '6000', stories: '2' }, ...guess })).toBe(3000);
    // Edited to two floors after the lookup: the lookup's own footprint is stale.
    expect(ground({ inputs: { homeSqFt: 4000, stories: 2, footprint: 2000, footprintSqFt: 3100, storiesSource: 'manual' } })).toBe(2000);
    expect(ground({ inputs: { homeSqFt: 90000, stories: 1, footprintSqFt: 90000, footprintUnknown: true } })).toBeUndefined();
    const counted = generateEstimate({ homeSqFt: 5500, stories: 1, lotSqFt: 12000, services: { pest: { frequency: 'quarterly' } } });
    expect(ground({ result: counted })).toBe(5500);
    const stated = generateEstimate({ homeSqFt: 6000, stories: 2, lotSqFt: 9000, services: { pest: { frequency: 'quarterly' } } }).property;
    expect(ground({ inputs: { homeSqFt: 6000, stories: 2 }, result: { property: stated } })).toBe(3000);
  });

  test('a first visit is never shorter than the home\'s quarterly visit', () => {
    const wide = { homeSqFt: 2000, perimeterFt: 600 };
    expect(sizedServiceMinutes('quarterlyPest', wide, { newVisit: true })).toBe(recurringPestMinutes('quarterlyPest', wide));
    expect(sizedServiceMinutes('quarterlyPest', { homeSqFt: 2000, groundSqFt: 2000 }, { newVisit: true })).toBe(35);
    // With no living area on file the first visit's flat 40 is held to the same minimum.
    const first = (perimeterFt) => plannedWorkMinutes({ service_type: 'Quarterly Pest Control Service', is_new_visit: true, property_sizing: { perimeterFt } });
    expect([first(200), first(600)]).toEqual([40, 60]);
  });
});

describe('spreader or sprayer', () => {
  const lawn = (service_type, scheduled_date) => ({ service_type, scheduled_date, is_recurring: true, property_sizing: { turfSqFt: 5000 } });

  test('a monthly plan takes its calendar month', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].filter((month) => (
      lawnVisitMethod({ ...lawn('Monthly Lawn Care Service', `2027-${String(month).padStart(2, '0')}-10`), recurring_pattern: 'monthly' }) === 'granular'))).toEqual([2, 4, 5, 7, 10]);
  });

  test('only a stored nine-rounds pattern takes the step of its round; the name decides nothing', () => {
    const method = (service_type, recurring_pattern) => lawnVisitMethod({ service_type, recurring_pattern, scheduled_date: '2027-03-20' });
    expect(method('Lawn Care Service', 'lawn_rounds_9')).toBe('granular'); // round 3 takes February's step
    expect(method('Lawn Care Every 6 Weeks', 'custom')).toBe('spray'); // March
  });

  test('the stored pattern and date stand in for a row without them, and a visit tried on another day takes that day', () => {
    const { scheduled_date: _date, ...simulated } = lawn('Monthly Lawn Care Service', '2027-04-10');
    expect(plannedWorkMinutes(simulated)).toBe(29);
    expect(plannedWorkMinutes({ ...simulated, property_sizing: { turfSqFt: 5000, lawnDate: '2027-04-10' } })).toBe(25);
    const tried = (scheduled_date) => plannedWorkMinutes({ ...simulated, scheduled_date, property_sizing: { turfSqFt: 5000, lawnDate: '2027-04-10' } });
    expect([tried('2027-05-10'), tried('2027-06-10')]).toEqual([25, 29]);
    const round = plannedWorkMinutes({ ...simulated, scheduled_date: '2027-03-20', property_sizing: { turfSqFt: 5000, lawnPattern: 'lawn_rounds_9' } });
    expect(round).toBe(25);
  });

  test('a one-time lawn treatment takes the lawn\'s minutes in planning and job costing, whatever it treats', () => {
    for (const name of ['One-Time Lawn Pest Control Service', 'One-Time Lawn Weed Control Service', 'One-Time Lawn Fungus Control Service']) {
      const visit = { service_type: name, is_recurring: false, scheduled_date: '2027-07-10', property_sizing: { turfSqFt: 5000 } };
      expect([name, plannedWorkMinutes(visit), standardLaborMinutesFor(visit)]).toEqual([name, 29, 29]);
    }
  });

  test('planning and job costing give the same visit the same minutes', () => {
    for (const [date, minutes] of [['2027-04-10', 25], ['2027-06-10', 29], ['2027-07-10', 25]]) {
      const visit = { ...lawn('Monthly Lawn Care Service', date), recurring_pattern: 'monthly' };
      expect([plannedWorkMinutes(visit), standardLaborMinutesFor(visit)]).toEqual([minutes, minutes]);
    }
  });

  test('with no date, or the older lawn program on, it is the longer sprayer visit', () => {
    expect(lawnVisitMethod({ service_type: 'Monthly Lawn Care Service' })).toBe('spray');
    process.env.GATE_LAWN_V13 = 'false';
    expect(lawnVisitMethod(lawn('Monthly Lawn Care Service', '2027-04-10'))).toBe('spray');
  });

  test('a year is costed with 4 spreader visits on either plan', () => {
    const [spreader, sprayer] = [lawnVisitMinutes(5000, 'granular'), lawnVisitMinutes(5000, 'spray')];
    expect(Math.abs(lawnPlanVisitMinutes(5000, 9) * 9 - (4 * spreader + 5 * sprayer))).toBeLessThan(5);
    expect(Math.abs(lawnPlanVisitMinutes(5000, 12) * 12 - (4 * spreader + 8 * sprayer))).toBeLessThan(6);
  });
});

describe('rodent bait', () => {
  const bait = (service_type, extra = {}) => ({ service_type, is_recurring: true, estimated_duration_minutes: 60, ...extra });

  test('planning and job costing take the home\'s stations and the pest visit on the same stop', () => {
    const visit = bait('Quarterly Rodent Bait Station Service', { property_sizing: { baitStations: 8, baitWithPest: true } });
    expect([plannedWorkMinutes(visit), standardLaborMinutesFor(visit)]).toEqual([18, 18]);
    const first = { ...visit, is_new_visit: true };
    expect([plannedWorkMinutes(first), standardLaborMinutesFor(first)]).toEqual([42, 42]);
  });

  test('a quote\'s station count is read as the engine writes it and as the estimator saves it', () => {
    const engine = generateEstimate({ homeSqFt: 4200, stories: 1, lotSqFt: 12000, services: { rodentBait: true } });
    const { stations } = engine.lineItems.find((line) => line.service === 'rodent_bait');
    expect(stations).toBeGreaterThan(0);
    expect(extractEstimateSizing({ result: engine }).baitStations).toBe(stations);
    const mapped = require('../services/pricing-engine/v1-legacy-mapper').mapV1ToLegacyShape(engine);
    expect(mapped.lineItems).toBeUndefined();
    expect(extractEstimateSizing({ result: mapped }).baitStations).toBe(stations);
  });

  test('a bait check tried on another day loses the time it saved beside the pest visit', () => {
    const on = (scheduled_date) => plannedWorkMinutes({ service_type: 'Quarterly Rodent Bait Station Service', scheduled_date,
      property_sizing: { baitStations: 5, baitWithPest: true, baitDay: '2027-04-10' } });
    expect([on('2027-04-10'), on(undefined), on('2027-04-12')]).toEqual([12, 12, 16]);
  });

  test('a bait check tried with another technician takes the pest visit that technician has at the home', () => {
    const { _internals: { scoreOnSharedModel } } = require('../services/auto-dispatch/candidate-slots');
    const HOME = { lat: 27.5, lng: -82.45 };
    const place = { customer_id: 'c1', property_id: 'p1', service_address_line1: '100 Sample Pine Way', ...HOME };
    const visit = (baitWithPest) => ({ ...place, id: 'bait', service_type: 'Quarterly Rodent Bait Station Service', is_recurring: true, scheduled_date: '2027-04-10',
      window_start: '13:00', window_end: '15:00', property_sizing: { baitStations: 5, baitWithPest, baitDay: '2027-04-10' } });
    const cand = { date: '2027-04-10', technician_id: 't2', start_time: '13:00', end_time: '15:00' };
    const pest = { ...place, id: 'pest', technician_id: 't2', service_type: 'Quarterly Pest Control Service', geo: HOME, startMin: 540, window_start: '09:00', window_end: '11:00', estimated_duration_minutes: 30 };
    const minutes = (baitWithPest, stops) => scoreOnSharedModel(visit(baitWithPest), HOME, cand, stops, [], { targets: [] }).route_minutes;
    expect(minutes(true, [])).toBe(minutes(false, []));
    expect(minutes(false, [pest])).toBe(minutes(true, [pest]));
    // The pest visit there is what saves the four minutes; the same stop as another service saves nothing.
    expect(minutes(false, [{ ...pest, service_type: 'Quarterly Mosquito Service' }]) - minutes(false, [pest])).toBeCloseTo(4, 1);
  });

  test('a bait check moved to another day with its pest visit keeps the time it saves, and alone loses it', () => {
    const { _internals: { foldVisitUnit } } = require('../services/scheduling/arrival-route');
    const member = (id, service_type, extra = {}) => ({ id, service_type, technician_id: 't1', scheduled_date: '2027-04-10', window_start: '09:00', status: 'pending',
      lat: 27.5, lng: -82.45, is_recurring: true, ...extra });
    const bait = member('bait', 'Quarterly Rodent Bait Station Service', { property_sizing: { baitStations: 5, baitWithPest: true, baitDay: '2027-04-10' } });
    const minutes = (partner) => { const booked = member('partner', partner); return foldVisitUnit({ ...booked, scheduled_date: '2027-04-13' }, booked, [bait]).siblingWorkMinutes; };
    expect([minutes('Quarterly Pest Control Service'), minutes('Monthly Mosquito Service')]).toEqual([12, 16]);
  });

  test('a visit being placed with a long stored time still takes its size when that is longer', () => {
    const { placedVisitMinutes } = require('../services/scheduling/planning-minutes');
    const lawn = { service_type: 'Monthly Lawn Care Service', is_recurring: true, scheduled_date: '2027-06-10', property_sizing: { turfSqFt: 30000 } };
    const booked = plannedWorkMinutes({ ...lawn, estimated_duration_minutes: 90 });
    expect(booked).toBeGreaterThan(90);
    expect(placedVisitMinutes(lawn, 90, { preserveCapacity: true })).toBe(booked);
    expect(placedVisitMinutes({ ...lawn, property_sizing: { turfSqFt: 5000 } }, 90, { preserveCapacity: true })).toBeNull();
  });

  test('commercial bait and a termite check never read the rodent stations', () => {
    const sizing = { property_sizing: { baitStations: 8 } };
    expect(plannedWorkMinutes(bait('Commercial Rodent Bait Stations', sizing))).toBe(20);
    expect(standardLaborMinutesFor(bait('Commercial Rodent Bait Stations', sizing))).toBe(20);
    expect(plannedWorkMinutes(bait('Termite Bait Station Service', sizing))).toBe(60);
  });
});

describe('termite station checks (owner 2027-01-01)', () => {
  const check = (service_type, termiteStations, extra = {}) => ({ service_type, is_recurring: true, estimated_duration_minutes: 60,
    ...(termiteStations ? { property_sizing: { termiteStations } } : {}), ...extra });
  const NAMES = ['Termite Bait Station Service', 'Annual Termite Active Bait Station Service', 'Quarterly Termite Active Bait Station Service', 'Termite Monitoring Service'];

  test.each(NAMES)('%s is 5 minutes a station, and 1 hour with no count', (name) => {
    for (const minutes of [plannedWorkMinutes, standardLaborMinutesFor]) {
      expect([9, 11, 14, 16].map((stations) => minutes(check(name, stations)))).toEqual([45, 55, 70, 80]);
      expect(minutes(check(name))).toBe(60);
      expect(minutes(check(name, 1))).toBe(15);
    }
  });

  test('installs, first visits and a cartridge change keep the time they had', () => {
    expect(plannedWorkMinutes(check('Termite Installation Setup Service', 14, { estimated_duration_minutes: 90 }))).toBeNull();
    for (const minutes of [plannedWorkMinutes, standardLaborMinutesFor]) {
      expect(minutes(check('Termite Bait Station Service', 14, { is_new_visit: true }))).toBe(30);
    }
    expect(plannedWorkMinutes(check('Termite Bait Station Cartridge Replacement Service', 14))).toBe(30);
  });

  test('a longer time stored on the visit still stands', () => {
    expect(plannedWorkMinutes(check('Termite Bait Station Service', 9, { estimated_duration_minutes: 120 }))).toBe(120);
  });
});

test('a quote costs the measured distance around the home before its ground floor, and a condo neither', () => {
  const labor = (extra) => generateEstimate({ homeSqFt: 2000, stories: 1, lotSqFt: 9000, ...extra, services: { pest: { frequency: 'quarterly' } } })
    .lineItems.find((line) => line.service === 'pest_control').costs.onSiteLaborCost;
  expect(labor({ perimeterLF: 600 })).toBe(35); // 60 minutes at $35/hr
  expect(labor({})).toBeCloseTo(35 * 28 / 60, 2);
  expect(labor({ perimeterLF: 600, propertyType: 'condo_ground' })).toBe(17.5);
});

test('a visit booked from a quote keeps its measured distance, not one worked out from the footprint', () => {
  const feet = (estimate) => {
    const sizing = extractEstimateSizing(estimate);
    expect(sizing.perimeterFt).toBeUndefined(); // the closeout dosage hints would spray by it
    return sizing.visitPerimeterFt;
  };
  const quote = (extra) => ({ result: generateEstimate({ homeSqFt: 2000, stories: 1, lotSqFt: 9000, ...extra, services: { pest: { frequency: 'quarterly' } } }) });
  expect(feet(quote({ perimeterLF: 600 }))).toBe(600);
  expect(feet({ engineInputs: { homeSqFt: 2000, perimeterLF: 310 } })).toBe(310);
  expect(feet(quote({}))).toBeUndefined();
  expect(feet(quote({ perimeterLF: 600, propertyType: 'condo_ground' }))).toBeUndefined();
  expect(sizingFromPropertyRow({ address_line1: '100 Sample Pine Way', city: 'Bradenton', zip: '34205' })?.visitPerimeterFt).toBeUndefined();
});

test('a condo keeps the flat pest time: its living area is not a building the technician walks around', () => {
  const labor = (homeSqFt) => generateEstimate({ homeSqFt, stories: 1, lotSqFt: 0, propertyType: 'condo_ground', services: { pest: { frequency: 'quarterly' } } })
    .lineItems.find((line) => line.service === 'pest_control').costs.onSiteLaborCost;
  expect(labor(1200)).toBe(17.5); // 30 minutes at $35/hr
  expect(labor(2400)).toBe(17.5);
  expect(extractEstimateSizing({ inputs: { homeSqFt: 1200, stories: 1, propertyType: 'Condo Ground' } }).groundSqFt).toBeUndefined();
});

test('a tree and shrub visit takes the access its quote was priced with, and no price reads the visit minutes', () => {
  const { extractEstimateSizing: sizing } = require('../services/property-sizing-sync');
  const quote = (access) => ({ homeSqFt: 2000, lotSqFt: 8000, services: { treeShrub: { treeCount: 2, ...(access ? { access } : {}) } } });
  expect(sizing({ engineResult: generateEstimate(quote('difficult')) }).shrubAccessMinutes).toBe(15);
  expect(sizing({ engineInputs: quote('moderate') }).shrubAccessMinutes).toBe(8);
  expect(sizing({ inputs: { bedArea: 1500 }, engineRequest: { options: { treeShrubAccess: 'moderate' } } })).toMatchObject({ bedSqFt: 1500, shrubAccessMinutes: 8 });
  // Easy access is a real zero. A quote with no tree and shrub on it says nothing.
  expect(sizing({ engineResult: generateEstimate(quote()) }).shrubAccessMinutes).toBe(0);
  expect(sizing({ engineInputs: { homeSqFt: 2000, services: { pest: {} } } })).not.toHaveProperty('shrubAccessMinutes');
  // Palms given on the service itself reach the visit: 1,500 sq ft of beds and 10 palms.
  const palms = { homeSqFt: 2000, bedArea: 1500, services: { treeShrub: { palmCount: 10 } } };
  for (const estimate of [{ engineInputs: palms }, { engineInputs: { bedArea: 1500 }, engineResult: generateEstimate(palms) }]) {
    expect(sizedServiceMinutes('treeShrub', sizing(estimate))).toBe(43);
  }
  const line = generateEstimate(quote('moderate')).lineItems.find((row) => row.service === 'tree_shrub');
  expect(line.onSiteMin).toBeGreaterThanOrEqual(25); // the quote's own formula: one pass, no second application
});
