// The warnings the visit's brief carries beyond the profile's own notes: what the hourly AI read found in the customer's words,
// the product label's lines for the animals and grass on file, and the lawn checks before spraying. One row each; red when it
// is a hazard.
const SAFE_LINES = (list) => (Array.isArray(list) ? list : []).filter((line) => typeof line === 'string' && line.trim());
const row = (label, text, warn) => ({ key: `${label}: ${text}`, label, text, warn });

// Marked wrong on an earlier read: never shown again. The words the customer used follow the warning, without quote marks.
function flagRows(flags) {
  return (Array.isArray(flags) ? flags : []).filter((flag) => flag?.title && flag.status !== 'wrong')
    .map((flag) => row('Careful', [flag.title, flag.quote].filter(Boolean).join('. '), flag.tone === 'amber'));
}

function labelRows(facts) {
  const animals = (Array.isArray(facts?.labelAnimalWarnings) ? facts.labelAnimalWarnings : [])
    .filter((w) => w?.label && SAFE_LINES(w.lines).length)
    .map((w) => row('Label', [`${w.label} on file`, ...SAFE_LINES(w.lines)].join('\n'), true));
  const grass = facts?.labelGrassWarnings;
  const grassLines = SAFE_LINES(grass?.lines);
  return grassLines.length ? [...animals, row('Label', [grass.heading, ...grassLines].filter(Boolean).join('\n'), true)] : animals;
}

function sprayRows(brief) {
  const summary = typeof brief?.summary === 'string' ? brief.summary.trim() : '';
  const alerts = (Array.isArray(brief?.alerts) ? brief.alerts : []).filter((a) => typeof a?.text === 'string' && a.text.trim());
  return [...alerts.map((a) => row('Spray', a.text, a.severity === 'warn')), ...(summary ? [row('Spray', summary, false)] : [])];
}

// Every service of the stop, the same words once, hazards first.
export function carefulRows(memberBits) {
  const rows = new Map();
  for (const { facts, accessFlags } of memberBits) {
    for (const found of [...flagRows(accessFlags), ...labelRows(facts), ...sprayRows(facts?.lawnPreSprayBrief)]) rows.set(found.key, found);
  }
  const all = [...rows.values()];
  return [...all.filter((r) => r.warn), ...all.filter((r) => !r.warn)];
}
