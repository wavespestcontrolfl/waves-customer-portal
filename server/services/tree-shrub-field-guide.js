const reference = require('../config/tree-shrub-field-guide.json');

// One reference for the admin month browser and the actual scheduled visit.
// The payload is descriptive; it does not authorize an application or write use.
function treeShrubFieldGuide(visit) {
  if (!visit?.fieldGuide) return null;
  const lines = [...visit.fieldGuide.routine.map(row => ({ ...row, section: 'routine' })), ...visit.fieldGuide.conditional.map(row => ({ ...row, section: 'conditional' }))];
  const keys = [...new Set(lines.map(row => row.key))];
  return {
    ...visit.fieldGuide,
    month: visit.month,
    products: Object.fromEntries(keys.map(key => [key, { ...reference.products[key] }])),
    // The month's Mix Amounts table (ProtocolMixTable): each visit line's product rows, routine first, each carrying that
    // line's own condition ("Routine when due: …" / "If you find: …", e.g. live finds only, before 9 AM). A per-gallon rate is
    // multiplied for each tank on screen; a granular or per-plant dose shows as written; no verified rate says so.
    mixRates: lines.flatMap(line => (reference.products[line.key]?.mixRates || []).map(row => ({
      ...row, condition: `${line.section === 'routine' ? 'Routine when due' : 'If you find'}: ${line.where}`,
    }))),
    equipment: reference.equipment,
    visitTools: reference.visitTools,
    palmChart: visit.fieldGuide.palm ? reference.palmChart : [],
    // Palm-type table rides with the palm chart: same visits, same purpose.
    palmTypes: visit.fieldGuide.palm ? reference.palmTypes : null,
  };
}

/** The palm table as a guide of its own, in the shape of the staff articles beside it: each palm with its facts under it. */
function palmTypesGuide() {
  const { title, intro, planNote, countNote, feedingNote, columns, rows, selfCleaningNote, otherHosts, sources } = reference.palmTypes;
  const list = (lines) => lines.map((line) => `- ${line}`);
  const facts = (row) => ['lethalBronzing', 'nutrients', 'selfCleaning'].map((key) => `  - ${columns[key]}: ${row[key]}`);
  const palms = rows.flatMap((row) => [`- **${row.name}**${row.scientific && ` (*${row.scientific}*)`}`, ...facts(row), `  - ${row.note}`]);
  return {
    id: 'palm-types', title, category: 'Tree & Shrub', summary: null, tags: ['tree_shrub'], updatedAt: null,
    content: [
      ...list([intro]), '', '## Palms', ...palms, '',
      '## Notes', ...list([otherHosts, selfCleaningNote, planNote, countNote, feedingNote, ...sources.map(({ label, url }) => `[${label}](${url})`)]),
    ].join('\n'),
  };
}

module.exports = { treeShrubFieldGuide, palmTypesGuide };
