// The warnings the visit's brief carries beyond the profile's own notes: what the AI found in the customer's words and photos,
// the product label's lines for the animals and grass on file, and the lawn checks before spraying. One row each; red when it
// is a hazard.
import { mixingOnly } from "../../lib/quiet-notes";

const SAFE_LINES = (list) => (Array.isArray(list) ? list : []).filter((line) => typeof line === 'string' && line.trim());
const PRODUCT_ALERTS = ['group11_rotation', 'successive_fungicide_rotation', 'celsius_annual_cap', 'base_mix_hold']; // the rest is about the lawn or a missing record
const row = (label, text, warn) => ({ key: `${label}: ${text}`, label, text, warn });

// Marked wrong on an earlier read: never shown again. The words the customer used follow the warning, without quote marks.
function flagRows(flags) {
  return (Array.isArray(flags) ? flags : []).filter((flag) => flag?.title && flag.status !== 'wrong')
    .map((flag) => row('Careful', [flag.title, flag.quote].filter(Boolean).join('. '), flag.tone === 'amber'));
}

function labelRows(facts, productWarnings) {
  const animals = (Array.isArray(facts?.labelAnimalWarnings) ? facts.labelAnimalWarnings : [])
    .filter((w) => w?.label && SAFE_LINES(w.lines).length)
    .map((w) => row('Label', [`${w.label} on file`, ...SAFE_LINES(w.lines)].join('\n'), true));
  const grass = facts?.labelGrassWarnings;
  const lines = SAFE_LINES(grass?.lines);
  const grassLines = productWarnings ? lines : lines.map(mixingOnly).filter(Boolean);
  return grassLines.length || /not confirmed/i.test(grass?.heading || '') ? [...animals, row('Label', [grass.heading, ...grassLines].filter(Boolean).join('\n'), true)] : animals;
}

function sprayRows(brief, productWarnings) {
  const summary = typeof brief?.summary === 'string' ? brief.summary.trim() : '';
  const alerts = (Array.isArray(brief?.alerts) ? brief.alerts : []).filter((a) => typeof a?.text === 'string' && a.text.trim() && (productWarnings || !PRODUCT_ALERTS.includes(a.code)));
  return [...alerts.map((a) => row('Spray', a.text, a.severity === 'warn')), ...(summary ? [row('Spray', summary, false)] : [])];
}

// What the AI saw in the customer's photos, only when it can hurt someone. It is a guess, so "may".
const PHOTO_HAZARDS = { stinging: 'stinging', venomous: 'venomous' };
function photoRows(entries) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => entry?.read?.status === 'done').flatMap(({ read }) => {
    const pest = read.kind === 'combo' ? read.pest : read;
    const plant = read.kind === 'combo' ? read.plant : read;
    const hazards = Object.keys(PHOTO_HAZARDS).filter((kind) => pest?.hazards?.[kind]).map((kind) => PHOTO_HAZARDS[kind]);
    const name = pest?.commonName || pest?.groupLabel || 'something';
    return [...(hazards.length ? [row('Careful', `Photo may show ${name}: ${hazards.join(', ')}`, true)] : []),
      ...SAFE_LINES(plant?.safetyLines).map((line) => row('Careful', line, true))];
  });
}

// Every service of the stop, the same words once, hazards first. `productWarnings` false (ProductWarnings.jsx): no rotation, yearly
// limit or wrong-grass line, only what may be mixed and the heat.
export function carefulRows(memberBits, { productWarnings = true } = {}) {
  const rows = new Map();
  for (const { facts, accessFlags } of memberBits) {
    for (const found of [...flagRows(accessFlags), ...photoRows(facts?.customerFlagged), ...labelRows(facts, productWarnings), ...sprayRows(facts?.lawnPreSprayBrief, productWarnings)]) rows.set(found.key, found);
  }
  const all = [...rows.values()];
  return [...all.filter((r) => r.warn), ...all.filter((r) => !r.warn)];
}
