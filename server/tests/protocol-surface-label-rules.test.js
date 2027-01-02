// Owner 2026-12-27: what stains, and where each label keeps a spray off carpet, floors and pavement, belongs in the SOPs.
const protocols = require('../config/protocols.json');
const lawn = require('../config/lawn-protocol-v13.json');

const rules = (program) => program.safety_rules.join('\n');

test.each([...Object.entries(lawn), ['tree_shrub', protocols.tree_shrub]])('%s says iron stains hard surfaces and to rinse it before it dries', (_name, program) => {
  expect(rules(program)).toMatch(/Iron and manganese stain concrete.*before it dries/);
});

test('roach jobs limit Gentrol by its label and do not ban carpet for every product', () => {
  expect(rules(protocols.cockroach)).toMatch(/Gentrol: indoors, in cracks, crevices and spots.*Never on food/);
  expect(rules(protocols.cockroach)).toMatch(/Cover or remove food, dishes.*fish tanks/);
  expect(rules(protocols.cockroach)).not.toMatch(/No spray.*on carpet/);
});

test('spider, termite and bed bug jobs carry their own label limit', () => {
  const spiders = protocols.pest.visits.find((visit) => /spiders/.test(visit.visit_type));
  expect(spiders.safety.join('\n')).toMatch(/Cyzmic inside:.*carpet/);
  expect(spiders.safety.join('\n')).toMatch(/Cyzmic outside:.*1 inch.*2 ft.*2 sq ft/);
  expect(rules(protocols.pest)).toMatch(/driveways, sidewalks and patios, spot or crack-and-crevice/);
  expect(rules(protocols.termite)).toMatch(/Termidor SC.*garage door/);
  expect(rules(protocols.bed_bug)).toMatch(/Crossfire: test a hidden spot/);
});

// Owner 2026-12-28: one spray on bed bug jobs, dust never where people sleep or on a spot that was sprayed, and three clear checks.
test('bed bug cards mix Crossfire alone, always treat at day 14 and call a job clear after three checks', () => {
  expect(JSON.stringify(protocols.bed_bug)).not.toMatch(/Antapex/);
  expect(rules(protocols.bed_bug)).toMatch(/never on a mattress or where people sleep.*were not sprayed/);
  const followup = protocols.bed_bug.visits.find((visit) => visit.visit === 3);
  expect(followup.primary).toMatch(/Day 14 \(treatment 2\), always: Crossfire/);
  expect(followup.secondary).toMatch(/Clear: 3 checks in a row, 14 days apart/);
});

test('a flea job names the respirator the Onslaught FastCap label asks for inside', () => {
  expect(rules(protocols.flea)).toMatch(/Inside, the respirator too; the Onslaught FastCap label requires it/);
});
