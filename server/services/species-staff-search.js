'use strict';

// Approved Pest ID entries for the staff search_knowledge_base tool. Local data,
// no database and no model call. The catalog wins a species disagreement (owner
// ruling 2026-09-28), so the tool lists these ahead of the knowledge base.

const catalog = require('./species-catalog');
const { isApproved } = require('./species-catalog-approval');
const { fieldChecksForSpecies } = require('./species-field-checks');
const { speciesTitle } = require('./knowledge-index/connectors');

const MAX_SPECIES = 2;

// The plant a question mentions ("chinch bugs in St. Augustine") comes after its problem.
const HOST_KINDS = new Set(['turfgrass', 'host_plant']);

// Lower case, letters and digits only, plurals folded: "Chinch bugs?" gives " chinch bug ".
// The outer spaces make includes() match whole words, and only as a phrase: "bugs in
// my flower bed" is not a bed bug.
function phrase(text) {
  const list = String(text || '').toLowerCase().replace(/[’']/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  return ` ${list.map((w) => (w.length > 3 ? w.replace(/ies$/, 'y').replace(/(ch|sh|x)es$/, '$1').replace(/([^s])s$/, '$1') : w)).join(' ')} `;
}

// "Whitefly" is a nickname of one species but the name of the whole group, so it
// picks no species. "Sod webworm" and "bud rot" name one thing and stay.
function namesGroup(nickname) {
  const found = catalog.resolveName(nickname);
  if (!found || found.node.level === 'entry') return false;
  const own = phrase(nickname);
  return [found.node.label, ...(found.node.aliases || [])].some((name) => phrase(name) === own);
}

// A name in parentheses is often only a host, "Magnesium Deficiency (palm)", so it
// never counts alone. One that is a real second name is also an alias.
function entryNames(entry) {
  const [shortName] = entry.common_name.split('(');
  const nicknames = [...(entry.aka || []), ...(entry.aliases || [])].filter((name) => !namesGroup(name));
  return [entry.common_name, shortName, entry.scientific_name, ...nicknames]
    .map(phrase)
    .filter((name) => name.trim());
}

// The catalog is fixed while the server runs, so the names are worked out once.
let named = null;
function namedEntries() {
  named ||= catalog.listEntries().map((entry) => ({
    entry, names: entryNames(entry), kind: phrase(entry.common_name.split('(')[1]), not: (entry.not_matches || []).map(phrase), host: HOST_KINDS.has(entry.kind),
  }));
  return named;
}

function speciesSnippet(entry) {
  const checks = fieldChecksForSpecies(entry.slug);
  return [
    entry.safety_line && `Safety: ${entry.safety_line}`,
    `What it means: ${entry.copy.what_it_means}`,
    `How to recognize: ${entry.traits.join('; ')}`,
    checks.length > 0 && `What to check in the field (staff only): ${checks.join(' ')}`,
    entry.tech_notes && `Field notes (staff only): ${entry.tech_notes}`,
  ].filter(Boolean).join('\n');
}

// Entries the question names, the longest name first. Drafts take part in the match
// and are dropped last: a question that names a draft gets no entry, never a
// different approved one with a shorter name.
function searchApprovedSpecies(query) {
  const asked = phrase(query);
  const hits = namedEntries().flatMap(({ entry, names, kind, not, host }) => {
    // "Plaster bagworm" is an indoor casebearer, not the outdoor bagworm.
    if (not.some((other) => asked.includes(other))) return [];
    const [matched] = names.filter((name) => asked.includes(name)).sort((a, b) => b.length - a.length);
    return matched ? [{ entry, matched, host, exact: Boolean(kind.trim()) && asked.includes(kind) }] : [];
  });
  return hits
    .filter(({ matched }) => !hits.some((other) => other.matched.length > matched.length && other.matched.includes(matched)))
    // Two entries can share a name, "Iron Deficiency (lawn)" and "(palm)". When the
    // question says which, only that one stays.
    .filter(({ matched, exact }) => exact || !hits.some((other) => other.exact && other.matched === matched))
    .filter(({ entry }) => isApproved(entry))
    .sort((a, b) => Number(a.host) - Number(b.host) || b.matched.length - a.matched.length)
    .slice(0, MAX_SPECIES)
    .map(({ entry }) => ({ title: speciesTitle(entry), category: 'pest_id', snippet: speciesSnippet(entry) }));
}

module.exports = { searchApprovedSpecies };
