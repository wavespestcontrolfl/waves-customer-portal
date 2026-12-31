'use strict';

// One approved Pest ID entry as signed-in staff read it: the Pest ID list, and what a stop opens over its screen. Never a
// customer reader: it carries the field checks, the field notes and the staff pictures.
const catalog = require('./species-catalog');
const { isApproved } = require('./species-catalog-approval');
const { photosForSpecies } = require('./species-library-photos');
const { fieldChecksForSpecies } = require('./species-field-checks');
const { technicianText } = require('./knowledge/technician-categories');

const clean = (value) => String(value || '').trim();

/** `photos`: the pictures the owner approved (pest-id-photos.js), of any entry. */
function staffEntry(e, photos = []) {
  return {
    id: e.slug,
    title: e.scientific_name ? `${e.common_name} (${e.scientific_name})` : e.common_name,
    category: e.site_category || e.group || 'species',
    verdict: e.verdict || null,
    urgency: e.urgency || null,
    safetyLine: e.safety_line || null,
    whatItMeans: e.copy?.what_it_means || null,
    traits: Array.isArray(e.traits) ? e.traits : [],
    techNotes: e.tech_notes ? technicianText(e.tech_notes) : null,
    aliases: [...new Set([...(e.aliases || []), ...(e.aka || [])].map(clean).filter(Boolean))],
    photos: photos.filter((photo) => photo.subject === e.slug).map(({ id, caption, photoUrl }) => ({ id, caption, photoUrl })),
    fieldChecks: fieldChecksForSpecies(e.slug),
    libraryPhotos: photosForSpecies(e.slug),
  };
}

const approvedStaffEntry = (slug) => {
  const entry = catalog.getEntry(clean(slug));
  return entry && isApproved(entry) ? entry : null;
};

// What an entry is confused with. A draft entry is left out, as it is everywhere else.
const lookAlikesOf = (slug) => catalog.lookAlikes(slug)
  .filter((other) => other.node && (!other.node.review || isApproved(other.node)))
  .map((other) => ({ id: other.slug, name: other.node.common_name || other.node.label, difference: other.difference, photo: photosForSpecies(other.slug)[0] || null }));

// ── What to look for on a stop this month ──

// The owner's scouting list by service, in his order (2026-12-26). It lives outside the entries, so an approval hash still matches.
// No `months`: every month. With `months`: those, and the entry's own peak.
const LOOK_FOR = require('../data/stop-look-for.json');

const LINE_SECTIONS = { lawn: [{ key: 'lawn', section: null }], tree_shrub: [{ key: 'palms', section: 'Palms' }, { key: 'shrubs', section: 'Shrubs and hedges' }] };

// Problems only: the catalog also holds the grasses and plants themselves.
const PROBLEM_KINDS = new Set(['organism', 'disease', 'sign', 'weed']);
// By the visit's own program. A one-problem job (roach, flea, bed bug, palm injection ...) gets no list: it came for one thing.
const PROGRAM_LINES = new Set(['tree_shrub', 'pest', 'mosquito', 'rodent', 'termite']);
const URGENCY = ['high', 'moderate', 'low'];
const RANGE = ['common', 'occasional'];

const orderOf = (entry) => [
  fieldChecksForSpecies(entry.slug).length ? 0 : 1, // the owner's own list of what to check first
  RANGE.indexOf(entry.range),
  URGENCY.indexOf(entry.urgency),
  entry.peak_months.length, // then what is most particular to this time of year
];
function byOrder(a, b) {
  const [left, right] = [orderOf(a), orderOf(b)];
  const at = left.findIndex((value, i) => value !== right[i]);
  return at < 0 ? a.common_name.localeCompare(b.common_name) : left[at] - right[at];
}

// On the ant re-service, fire ants come first when the customer named them and last when they did not.
const FIRE_ANT = /fire[- ]?ant/i;
const fireAntPlace = (entry, group, words) => (group === 'ants' && FIRE_ANT.test(entry.slug) ? (FIRE_ANT.test(words) ? -1 : 1) : 0);

const peaksIn = (entry, month) => (entry.peak_months || []).includes(month);

// The owner's own list for this service and month. It names its problems, so a nutrient shortage or a referral-only disease shows too.
const listedFor = (line, month) => (LINE_SECTIONS[line] || []).flatMap(({ key, section }) => LOOK_FOR[key]
  .map(({ slug, months }) => ({ entry: approvedStaffEntry(slug), months, section }))
  .filter(({ entry, months }) => entry && (!months || months.includes(month) || peaksIn(entry, month))));

// The rest of the catalog that peaks this month. Every palm problem is on the owner's list, so what is left on a tree & shrub stop is a shrub's.
function othersFor(line, month, group, words) {
  const listed = new Set((LINE_SECTIONS[line] || []).flatMap(({ key }) => LOOK_FOR[key].map(({ slug }) => slug)));
  return catalog.listEntries()
    .filter((entry) => entry.service?.line === line && PROBLEM_KINDS.has(entry.kind) && RANGE.includes(entry.range)
      && (group ? entry.group === group : peaksIn(entry, month) && !listed.has(entry.slug)) && isApproved(entry))
    .sort((a, b) => fireAntPlace(a, group, words) - fireAntPlace(b, group, words) || byOrder(a, b))
    .map((entry) => ({ entry, section: LINE_SECTIONS[line]?.at(-1).section || null }));
}

/** The approved problems to look for on a stop in its month: the owner's list, then the others of its service that peak then. `section`: the heading it goes under, if its service has more than one. `group`: the pest the customer named, whose kinds are listed in any month instead; `words`: what they said. */
function problemsForStop({ serviceLine, programKey, scheduledDate, group = null, words = '' }) {
  const line = serviceLine === 'lawn' ? 'lawn' : PROGRAM_LINES.has(programKey) && programKey;
  const month = Number(String(scheduledDate || '').slice(5, 7));
  if (!line || !month) return [];
  return [...(group ? [] : listedFor(line, month)), ...othersFor(line, month, group, words)]
    .map(({ entry, section }) => ({ id: entry.slug, name: entry.common_name, sign: entry.traits?.[0] || null, photo: photosForSpecies(entry.slug)[0]?.id || null, section }));
}

module.exports = { approvedStaffEntry, lookAlikesOf, problemsForStop, staffEntry };
