'use strict';
// What the plugging card and the soil test card are given, and which visits show them.
const protocols = require('../config/protocols.json');
const { matchServiceProtocol } = require('../services/protocol-matcher');
const { resolveServiceProtocol } = require('../services/protocol-service-library');
const { attachStepCards, withStepCard } = require('../services/step-cards');

const JOBS = [
  ['plugging', 'Lawn Plugging Service', 1, 'plugging', ['Bring', 'Check', 'Plant', 'Finish']],
  ['lawn_soil_test', 'Lawn Soil Test Service', 2, 'soilTest', ['Bring', 'Check', 'Sample', 'Finish']],
];
const NO_READ = () => { throw new Error('the card reads nothing'); };

test.each(JOBS)('%s: the stop has its card, with a picture of every tool', async (_key, _name, visitNumber, card, parts) => {
  const procedure = { programKey: 'lawn_jobs', visitNumber: String(visitNumber) };
  await attachStepCards([{ procedure }], { visitId: 'v1', conn: NO_READ }).catch(() => {});
  expect(procedure[card].parts).toEqual(parts);
  expect(Object.values(procedure[card].gear).filter(({ photo }) => !photo)).toEqual([]);
  expect(['plugging', 'soilTest'].filter((key) => procedure[key])).toEqual([card]);
});

test.each(JOBS)('%s: the SOP has its card and names no product', async (service_key, name, visitNumber, card) => {
  const service = resolveServiceProtocol({ id: 'x', service_key, name, category: 'lawn_care' }, protocols, {});
  expect(service).toMatchObject({ available: true, checklist: false, procedureOnly: true, programKey: 'lawn_jobs', visitNumber });
  expect((await withStepCard({ available: true, service }, null))[card].parts).toHaveLength(4);
});

test('a lawn care visit has neither card, and a name alone never makes lawn care one of these jobs', async () => {
  const sop = { available: true, service: { programKey: 'pest', visitNumber: 1 } };
  const other = await withStepCard({ ...sop, service: { programKey: 'field_nonchemical', visitNumber: 1 } }, null);
  expect([other.plugging, other.soilTest]).toEqual([undefined, undefined]);
  expect(matchServiceProtocol(protocols, 'Lawn Care', { serviceKey: 'lawn_care_monthly' }).programKey).toBe('lawn');
});
