const { ratedProductIds } = require('../services/one-pest-products');
const { resolveCompletionDefaultProductNames } = require('../services/completion-product-defaults');
const { labelTreats } = require('../config/product-label-facts');
const protocols = require('../config/protocols.json');

const catalogRows = [
  ['antapex', '91234-401'], ['taurus', '53883-279'], ['cyper', '53883-92'], ['crossfire', '1021-2776'], ['waspfreeze', '499-550'],
  ['fireant', '100-1481'], ['antgel', '100-1498'], ['celsius', '101563-131'], ['uncoded', null],
].map(([id, epa_reg_number]) => ({ id, epa_reg_number }));
const offered = (programKey, reason, addons = []) => ratedProductIds({ card: { programKey, reason }, addons, catalogRows });

test.each([
  ['cockroach', 'german_roach_cleanout', ['antapex']],
  ['cockroach', 'cockroach_followup', ['antapex']],
  ['cockroach', 'american_roach_exterior', ['antapex', 'taurus', 'cyper']],
  ['cockroach', 'vehicle_roach', []],
  ['bed_bug', 'bed_bug_treatment', ['antapex', 'crossfire']],
  ['flea', 'flea_service', ['antapex', 'cyper']],
  ['bee_wasp', 'bee_wasp_removal', ['antapex', 'taurus', 'cyper', 'waspfreeze']],
  ['pest', 'fire_ant_service', ['antapex', 'cyper', 'fireant', 'antgel']],
  ['pest', 'reservice_spiders', ['antapex', 'taurus', 'cyper', 'waspfreeze']],
])('%s / %s offers only what is labeled for its pest', (programKey, reason, ids) => {
  expect(offered(programKey, reason)).toEqual(ids);
});

test('a general pest visit holds nothing back, nor does one whose add-ons are general pest or unread', () => {
  expect(offered('pest', 'general_pest')).toBeNull();
  expect(offered('flea', 'flea_service', [{ programKey: 'pest', reason: 'general_pest' }])).toBeNull();
  expect(offered('flea', 'flea_service', null)).toBeNull();
});

test('an add-on for another pest brings that pest’s products, and one that is no pest job changes nothing', () => {
  expect(offered('bed_bug', 'bed_bug_treatment', [{ programKey: 'bee_wasp', reason: 'bee_wasp_removal' }])).toEqual(['antapex', 'taurus', 'cyper', 'crossfire', 'waspfreeze']);
  expect(offered('bed_bug', 'bed_bug_treatment', [{ programKey: 'rodent', reason: 'rodent_trapping_baiting' }])).toEqual(['antapex', 'crossfire']);
});

test('a label that leaves fire ants out is not offered for them', () => {
  for (const epa of ['1021-2574', '89459-119', '53883-229', '64405-24']) expect(labelTreats(epa)).not.toContain('fire_ant');
});

test('the cards named here are the ones the matcher gives these visits', () => {
  const reason = (serviceKey) => resolveCompletionDefaultProductNames({ protocols, serviceType: '', serviceKey }).matchedVisit.reason;
  expect(['pest_initial_palmetto_knockdown', 'vehicle_german_roach', 'vehicle_roach_addon', 'fire_ant', 'pest_re_service_ants', 'pest_re_service_spiders'].map(reason))
    .toEqual(['american_roach_exterior', 'vehicle_roach', 'vehicle_roach_addon', 'fire_ant_service', 'reservice_ants', 'reservice_spiders']);
});
