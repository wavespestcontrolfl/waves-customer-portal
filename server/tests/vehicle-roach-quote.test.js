'use strict';

// Owner 2026-12-28: a vehicle is a choice inside Cockroach Treatment, $199 for two visits.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));

const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { cockroachSoldTerms } = require('../services/estimate-german-roach-replay');
const { bookingServiceFor } = require('../routes/estimate-public');
const { tableMinutes } = require('../services/scheduling/planning-minutes');

const NAME = 'Cockroach Treatment Service (Vehicle)';
const quote = (services, extra = {}) => generateEstimate({ homeSqFt: 2000, stories: 1, lotSqFt: 9000, propertyType: 'single_family', services, ...extra });
const rows = (services, extra) => mapV1ToLegacyShape(quote(services, extra)).oneTime.specItems;

test.each([['a new customer', {}], ['a member', { recurringCustomer: true, isRecurringCustomer: true }]])('is $199 for two visits, for %s', (_who, extra) => {
  expect(rows({ vehicleRoach: {} }, extra)).toEqual([expect.objectContaining({
    service: 'vehicle_german_roach', name: NAME, price: 199, total: 199, visits: 2, catalogServiceKey: 'vehicle_german_roach', quoteRequired: false,
  })]);
});

test('a home price and a vehicle price stay apart on one quote', () => {
  const result = quote({ vehicleRoach: {}, pestInitialRoach: { roachType: 'regular' } });
  expect(result.lineItems.map(({ service, price }) => [service, price])).toEqual([['vehicle_german_roach', 199], ['pest_initial_roach', 350]]);
  expect(cockroachSoldTerms({ engineInputs: { services: { vehicleRoach: {} } }, result: { oneTime: { specItems: rows({ vehicleRoach: {} }) } } })).toBeFalsy();
});

test('the accepted line books the vehicle visit, under either name', () => {
  expect(bookingServiceFor(NAME, rows({ vehicleRoach: {} }))).toEqual({ id: 'vehicle_german_roach', label: NAME });
  for (const name of [NAME, 'Vehicle German Roach Treatment (2 Visits)']) expect(tableMinutes({ service_type: name })).toBe(30);
});

test('a reopened draft keeps the vehicle, from the request or the priced line', () => {
  const { draftRequestedServicesFromEstimate } = require('../services/estimate-draft-requested-services');
  for (const data of [{ engineInputs: { services: { vehicleRoach: {} } } }, { engineResult: { lineItems: quote({ vehicleRoach: {} }).lineItems } }]) {
    expect(draftRequestedServicesFromEstimate({}, data)).toEqual({ svcRoach: true, roachPlace: 'VEHICLE' });
  }
});

test('the customer reads two visits to the vehicle, with no guarantee nobody has set', () => {
  const { oneTimeOnlyIntelligenceCopy, resolveOneTimeServiceCopy } = require('../services/estimate-one-time-copy');
  const [row] = rows({ vehicleRoach: {} });
  const page = oneTimeOnlyIntelligenceCopy([row]);
  const copy = resolveOneTimeServiceCopy(row);
  expect(page.hero.sub).toMatch(/^Two visits at one price/);
  expect(copy.outcome).toMatch(/^Two visits that treat the inside of your car/);
  const { estimateIsMultiVisitOneTime } = require('../services/estimate-followup-copy')._private;
  expect(estimateIsMultiVisitOneTime({ estimate_data: { result: { oneTime: { specItems: [row] } } } })).toBe(true);
  expect(JSON.stringify([page, copy])).not.toMatch(/guarantee|one visit|your home/i);
});

test('the assistant puts a home and a vehicle on separate quotes, because the form holds one place', () => {
  const { validateAgentEngineInput } = require('../services/intelligence-bar/estimate-tools')._private;
  expect(validateAgentEngineInput({ homeSqFt: 2000, services: { vehicleRoach: {} } })).toBeNull();
  expect(validateAgentEngineInput({ services: { vehicleRoach: {} } })).toBeNull();
  expect(validateAgentEngineInput({ services: { vehicleRoach: {}, pest: {} } })).toMatch(/homeSqFt or buildingSqFt/);
  expect(validateAgentEngineInput({ homeSqFt: 2000, services: { vehicleRoach: {}, pestInitialRoach: {} } })).toMatch(/separate quotes/);
});
