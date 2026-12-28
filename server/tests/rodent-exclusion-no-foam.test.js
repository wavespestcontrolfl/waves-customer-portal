// Pest block foam only ever goes behind mesh or flashing, never alone (owner 2026-12-28).
const { rodent } = require('../config/protocols.json');
const { PROJECT_TYPES } = require('../services/project-types');

test('no rodent close-out form offers foam', () => {
  const rodentTypes = Object.entries(PROJECT_TYPES).filter(([key]) => key.startsWith('rodent'));
  expect(rodentTypes.length).toBeGreaterThan(1);
  const options = rodentTypes.flatMap(([, type]) => (type.findingsFields || []).flatMap((field) => field.options || []));
  expect(options).toContain('Hardware cloth');
  expect(options.filter((option) => /foam/i.test(JSON.stringify(option)))).toEqual([]);
});

test('rodent protocol cards only allow foam behind mesh or flashing', () => {
  const lines = rodent.visits.flatMap((visit) => `${visit.primary}\n${visit.secondary || ''}`.split('\n')).filter((line) => /\bfoam\b/i.test(line));
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.filter((line) => !line.startsWith('Pest block foam only behind mesh or flashing, never alone.'))).toEqual([]);
});

test('both exclusion forms offer copper mesh and steel wool, each on its own (owner 2026-12-28)', () => {
  const materials = Object.values(PROJECT_TYPES).flatMap((type) => (type.findingsFields || []).filter((field) => field.key === 'exclusion_materials'));
  expect(materials).toHaveLength(2);
  for (const { options } of materials) expect(options).toEqual(expect.arrayContaining(['Copper mesh', 'Steel wool', 'Sealant']));
});

test('traps come out of a sealed home only after 7 clear days in a row (owner 2026-12-28)', () => {
  const removing = rodent.visits.filter(({ visit }) => [4, 7].includes(visit)).map(({ primary }) => primary.split('\n').find((line) => /remove every trap/.test(line)));
  expect(removing).toEqual([expect.stringContaining('7 days in a row'), expect.stringContaining('7 days in a row')]);
});
