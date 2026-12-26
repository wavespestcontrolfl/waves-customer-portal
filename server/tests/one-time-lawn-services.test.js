// The four one-time lawn treatments each have their own services-list entry (owner 2026-12-26). The weed, fertilization and fungus
// entries must be handled exactly like the general one they came from, and the price must not move.
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { _private: customers } = require('../routes/admin-customers');
const { bookingServiceFor, recoveredCatalogKey } = require('../routes/estimate-public');
const { catalogLinkForProfile } = require('../services/slot-reservation');
const { isLawn24hService } = require('../services/scheduling/rain-fit');
const policy = require('../services/scheduling/service-booking-policy');
const { SERVICE_OPTION_SCHEMAS } = require('../services/estimator-engine/intent-schema');
const { VISIT_FACTS_CONTRACT } = require('../config/visit-facts-contract');
const { funnelKeyForCatalogKey } = require('../services/sms-book-funnel-map');
const { SERVICES } = require('../models/migrations/20261226130000_one_time_lawn_services');
const names = require('../config/one-time-lawn-names');

const TREATMENTS = [
  ['weed', 'lawn_weed_one_time', 139],
  ['fert', 'lawn_fertilization_one_time', 139],
  ['pest', 'lawn_pest_knockdown', 167],
  ['fungicide', 'lawn_fungus_one_time', 167],
];
const row = (service_key, name, more) => ({
  id: `id-${service_key}`, service_key, name, category: 'lawn_care', billing_type: 'one_time', frequency: 'one_time', visits_per_year: 1, default_duration_minutes: 60, is_active: true, ...more,
});
const ROWS = [
  row('lawn_care_one_time', names.UNPICKED_NAME),
  ...TREATMENTS.map(([treatment, key]) => row(key, names.lawnTreatmentName(treatment))),
  row('lawn_care_6week', 'Every 6 Weeks Lawn Care Service', { billing_type: 'recurring', frequency: 'every_6_weeks', visits_per_year: 9 }),
];
const index = (rows = ROWS) => customers.indexServicesForSchedule(rows);
const sold = (treatmentType) => {
  const engineResult = generateEstimate({ homeSqFt: 2000, stories: 1, lotSqFt: 9600, lawnSqFt: 4800, measuredTurfSf: 4800, services: { oneTimeLawn: { treatmentType } } });
  return { engineResult, result: mapV1ToLegacyShape(engineResult) };
};
// An estimate saved before the entries existed names the general one on its lines.
const savedBefore = (data) => JSON.parse(JSON.stringify(data).replace(/lawn_(?:weed|fertilization|fungus)_one_time/g, 'lawn_care_one_time'));
const officeLines = (estimate_data, rows) => customers.scheduleLinesFromEstimate({ id: 'e', estimate_data, onetime_total: 1 }, index(rows));
const catalog = () => {
  const query = (filters = {}) => ({
    where: (more) => query({ ...filters, ...more }), limit: () => query(filters),
    select: async () => ROWS.filter((one) => Object.entries(filters).every(([column, value]) => one[column] === value)),
  });
  return { transaction: async (run) => run(() => query()) };
};

describe.each(TREATMENTS)('a one-time lawn sold for %s', (treatment, key, price) => {
  const name = names.lawnTreatmentName(treatment);

  test('the office books its own service, at the estimate\'s price, from a new or an older estimate', () => {
    for (const data of [sold(treatment), savedBefore(sold(treatment))]) {
      expect(officeLines(data).map((line) => [line.serviceKey, line.name, line.price])).toEqual([[key, name, price]]);
    }
  });

  test('the customer\'s own booking is linked to it, and so is the booking link', async () => {
    const profile = { serviceMode: 'one_time', services: [{ engineKey: 'one_time_lawn', treatmentType: treatment, catalogServiceKey: 'lawn_care_one_time' }] };
    expect((await catalogLinkForProfile(catalog(), profile)).service_key).toBe(key);
    const data = savedBefore(sold(treatment));
    expect(bookingServiceFor('One-Time Lawn', recoveredCatalogKey(data, data.result.oneTime.items[0]))).toEqual({ id: key, label: name });
    expect(bookingServiceFor(name)).toEqual({ id: key, label: name });
  });

  test('online booking takes it, for the lawn crew and its rain window', () => {
    expect(policy.UNLOCKED_FUNNEL_LABELS[key]).toBe(name);
    expect(policy.UNLOCKED_FUNNEL_CATEGORIES[key]).toBe('lawn_care');
    expect(isLawn24hService({ serviceKey: key, name })).toBe(true);
    expect(VISIT_FACTS_CONTRACT.one_time_lawn_treatment.catalogKeys).toContain(key);
  });
});

test('a visit nobody picked a treatment for stays on the general entry', async () => {
  const data = { result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 139 }], total: 139 } } };
  expect(officeLines(data)[0].serviceKey).toBe('lawn_care_one_time');
  const profile = { serviceMode: 'one_time', services: [{ engineKey: 'one_time_lawn', catalogServiceKey: 'lawn_care_one_time' }] };
  expect((await catalogLinkForProfile(catalog(), profile)).service_key).toBe('lawn_care_one_time');
});

test('a service the office switched off is not booked: the general one is', () => {
  const rows = ROWS.filter((one) => one.service_key !== 'lawn_weed_one_time');
  expect(officeLines(sold('weed'), rows)[0].serviceKey).toBe('lawn_care_one_time');
});

test('the three new entries carry the names in use, and follow the general entry\'s rules', () => {
  expect(SERVICES.map((one) => [one.service_key, one.name])).toEqual(
    TREATMENTS.filter(([treatment]) => treatment !== 'pest').map(([treatment, key]) => [key, names.lawnTreatmentName(treatment)]),
  );
  expect(names.GENERAL_LAWN_KEYS).toEqual(['lawn_care_one_time', ...SERVICES.map((one) => one.service_key)]);
  // A texted booking offer books the treatment itself, never a plain Lawn Care visit.
  for (const { service_key: key } of SERVICES) expect(policy.UNLOCKED_FUNNEL_CATALOG_KEYS[funnelKeyForCatalogKey(key)]).toBe(key);
});

test('a phone call can be drafted for each treatment; insects keep their own line', () => {
  expect(SERVICE_OPTION_SCHEMAS.oneTimeLawn.properties.treatmentType.enum.map(names.lawnTreatmentKey))
    .toEqual(['lawn_fertilization_one_time', 'lawn_weed_one_time', 'lawn_fungus_one_time']);
  expect(SERVICE_OPTION_SCHEMAS.lawnPestControl).toBeTruthy();
});
