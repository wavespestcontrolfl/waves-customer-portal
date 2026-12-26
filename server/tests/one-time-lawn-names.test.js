const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { normalizeOneTimeBreakdown, serviceCategoryForOneTimeItem } = require('../routes/estimate-public');
const { resolveEstimateSlotProfile } = require('../services/estimate-slot-availability');
const { bookedLawnName } = require('../services/scheduling/onetime-lawn-profile');
const { tableMinutes, newVisitMinutes } = require('../services/scheduling/planning-minutes');
const { mapServiceInterestToEstimateServices } = require('../services/lead-estimate-automation');
const { normalizeServiceType, detectServiceCategory } = require('../utils/service-normalizer');
const { standardLaborMinutesFor } = require('../services/job-costing');
const { classifyOutlineFamily } = require('../services/outline-reuse');
const tax = require('../services/tax-calculator');
const { ONE_TIME_LAWN_NAMES, UNPICKED_NAME } = require('../config/one-time-lawn-names');
const { NAMES: RENAMED } = require('../models/migrations/20261226120000_lawn_pest_control_rename');
const { currentServiceName } = require('../config/service-name-aliases');

const TREATMENTS = [
  ['weed', 'One-Time Lawn Weed Control Service'],
  ['fert', 'One-Time Lawn Fertilization Service'],
  ['pest', 'One-Time Lawn Pest Control Service'],
  ['fungicide', 'One-Time Lawn Fungus Control Service'],
];
const sold = (treatmentType) => {
  const engineResult = generateEstimate({ homeSqFt: 2000, stories: 1, lotSqFt: 9600, lawnSqFt: 4800, measuredTurfSf: 4800, services: { oneTimeLawn: { treatmentType } } });
  return { engineResult, result: mapV1ToLegacyShape(engineResult) };
};

beforeAll(() => { process.env.GATE_SCHEDULING_CAPACITY = 'plan'; });
afterAll(() => { delete process.env.GATE_SCHEDULING_CAPACITY; });

describe.each(TREATMENTS)('a one-time lawn sold for %s', (treatment, name) => {
  test('the estimate, the slot and the booked visit all say what it treats', () => {
    const data = sold(treatment);
    const [item] = normalizeOneTimeBreakdown(data).items;
    expect(item.label).toBe(name);
    const profile = resolveEstimateSlotProfile({ estimate_data: data }, { serviceMode: 'one_time' });
    expect(profile.services.map((service) => service.label)).toEqual([name]);
    expect(bookedLawnName(profile, UNPICKED_NAME)).toBe(name);
  });

  test('it stays lawn work, never the house pest visit and its guarantee', () => {
    expect(serviceCategoryForOneTimeItem(normalizeOneTimeBreakdown(sold(treatment)).items[0])).toBe('lawn_care');
    expect(detectServiceCategory(name)).toBe('lawn');
    expect(tax.isGroundsTreatment(name)).toBe(true);
  });

  test('texts keep the whole name', () => expect(normalizeServiceType(name)).toBe(name));

  test('the route plans it by lawn size, like any other lawn', () => {
    const at = (turfSqFt) => tableMinutes({ service_type: name, property_sizing: { turfSqFt } });
    expect([tableMinutes({ service_type: name }), at(4800), at(12000), at(30000)]).toEqual([25, 29, 49, 103]);
    expect(newVisitMinutes(name, 60, { turfSqFt: 4800 })).toBe(34);
    expect(standardLaborMinutesFor(name)).toBe(25);
  });
});

test('a name the office typed stays, and so does a visit that sells more than one service', () => {
  const typed = { result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'Chinch Bug Curative', price: 167, treatmentType: 'pest' }], total: 167 } } };
  expect(normalizeOneTimeBreakdown(typed).items[0].label).toBe('Chinch Bug Curative');
  const row = { engineKey: 'one_time_lawn', treatmentType: 'weed' };
  expect(bookedLawnName({ services: [row, { engineKey: 'one_time_pest' }] }, 'As booked')).toBe('As booked');
  expect(bookedLawnName({ services: [{ engineKey: 'one_time_lawn' }] }, UNPICKED_NAME)).toBe(UNPICKED_NAME);
});

test('a lead asking for one-time lawn pest control gets one lawn treatment, not a house visit too', () => {
  expect(mapServiceInterestToEstimateServices('One-Time Lawn Pest Control').services).toEqual({ lawnPestControl: {} });
  expect(Object.keys(mapServiceInterestToEstimateServices('One-time pest control and lawn pest control').services)).toEqual(['oneTimePest', 'lawnPestControl']);
});

test('a combined stop is never read as its lawn part alone, and text around the old name stays', () => {
  for (const name of [RENAMED[0].from, RENAMED[0].to]) {
    const both = { service_type: `${name} + Mosquito Control Service`, property_sizing: { turfSqFt: 4800 } };
    expect(tableMinutes(both)).toBeNull();
    expect(classifyOutlineFamily({ serviceType: `One-Time Pest Control Service + ${name}` })).toBe('pest');
    expect(classifyOutlineFamily({ serviceType: name })).toBe('lawn');
  }
  const typed = { result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'Lawn Pest Knockdown, back yard only', price: 167, treatmentType: 'pest' }], total: 167 } } };
  expect(normalizeOneTimeBreakdown(typed).items[0].label).toBe('Lawn Pest Knockdown, back yard only');
});

test('the old name leads to the new one, which is one of the four', () => {
  const { from, to } = RENAMED[0];
  expect(currentServiceName(from)).toBe(to);
  expect(ONE_TIME_LAWN_NAMES).toContain(to);
  expect(tableMinutes({ service_type: from, property_sizing: { turfSqFt: 4800 } })).toBe(29);
});
