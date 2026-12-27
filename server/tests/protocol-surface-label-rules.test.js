// Owner 2026-12-27: what stains, and where each label keeps a spray off carpet, floors and pavement, belongs in the SOPs.
const protocols = require('../config/protocols.json');
const lawn = require('../config/lawn-protocol-v13.json');

const rules = (program) => program.safety_rules.join('\n');

test.each([...Object.entries(lawn), ['tree_shrub', protocols.tree_shrub]])('%s says iron stains hard surfaces and to rinse it before it dries', (_name, program) => {
  expect(rules(program)).toMatch(/Iron and manganese stain concrete.*before it dries/);
});

test('roach jobs limit Gentrol by its label and do not ban carpet for every product', () => {
  expect(rules(protocols.cockroach)).toMatch(/Gentrol Complete: indoors only.*across carpet or open hard surfaces/);
  expect(rules(protocols.cockroach)).toMatch(/Cover or remove food, dishes.*fish tanks/);
  expect(rules(protocols.cockroach)).not.toMatch(/No spray.*on carpet/);
});

test('spider, termite and bed bug jobs carry their own label limit', () => {
  const spiders = protocols.pest.visits.find((visit) => /spiders/.test(visit.visit_type));
  expect(spiders.safety.join('\n')).toMatch(/Demand inside:.*carpet/);
  expect(rules(protocols.pest)).toMatch(/driveways, sidewalks and patios, spot or crack-and-crevice/);
  expect(rules(protocols.termite)).toMatch(/Termidor SC.*garage door/);
  expect(rules(protocols.bed_bug)).toMatch(/Crossfire: test a hidden spot/);
});
