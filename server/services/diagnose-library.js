'use strict';

// The approved Pest ID problems as Diagnose reads them: the one list a photo may be named from, what each is mistaken for read both
// ways, and which can open by itself (owner 2026-12-27). A look-alike link is often written on one side only.
const catalog = require('./species-catalog');
const { isApproved } = require('./species-catalog-approval');
const ANSWERS = require('../data/diagnose-answers.json');

const NOT_PROBLEMS = new Set(['host_plant', 'turfgrass']);
const all = catalog.listEntries();
const PROBLEMS = new Map(all.filter((entry) => isApproved(entry) && !NOT_PROBLEMS.has(entry.kind)).map((entry) => [entry.slug, entry]));

// slug -> Map(look-alike slug -> can a photo tell them apart). One side saying no is a no.
const LOOK_ALIKES = new Map();
function link(from, to, photo) {
  const had = LOOK_ALIKES.get(from) || new Map();
  had.set(to, photo && had.get(to) !== false);
  LOOK_ALIKES.set(from, had);
}
for (const entry of all) {
  const pairs = [
    ...(entry.look_alikes || []).map(({ slug, photo_can_confirm: photo }) => [slug, photo !== false]),
    ...(entry.condition?.differentials || []).map(({ slug }) => [slug, true]),
  ];
  for (const [slug, photo] of pairs) { link(entry.slug, slug, photo); link(slug, entry.slug, photo); }
}
const lookAlikesOf = (slug) => [...(LOOK_ALIKES.get(slug) || new Map())];

// What a technician would do about it: a problem with no answer is Ask Adam.
const ACTS = new Map(ANSWERS.map((row) => [row.slug, [row.answer, ...(row.use?.products || []), row.use?.amount].filter(Boolean).join('|')]));
const actOf = (slug) => ACTS.get(slug) || 'adam';

/** May this problem's answer open by itself? Only when a photo can settle it against every look-alike and none of them changes what to do. */
function opensAlone(slug) {
  const settledBy = PROBLEMS.get(slug)?.condition?.required_signature?.confirmable_by;
  if (settledBy && settledBy !== 'photo') return false;
  return lookAlikesOf(slug).every(([other, photo]) => photo && actOf(other) === actOf(slug));
}

/** The whole list for the first look: "slug | name | scientific name | main sign". */
const listText = () => [...PROBLEMS.values()].map((e) => `${e.slug} | ${e.common_name} | ${e.scientific_name || ''} | ${e.traits[0] || ''}`).join('\n');

/** The picks and what each is mistaken for, up to `max` problems, picks first. */
function withLookAlikes(slugs, max) {
  const others = slugs.flatMap((slug) => lookAlikesOf(slug).map(([other]) => other)).filter((slug) => PROBLEMS.has(slug));
  return [...new Set([...slugs, ...others])].slice(0, max);
}

function detailText(slug) {
  const entry = PROBLEMS.get(slug);
  const against = [...(entry.look_alikes || []), ...(entry.condition?.differentials || [])].filter(({ slug: other }) => PROBLEMS.has(other));
  return [
    `## ${slug} (${entry.common_name})`,
    'What to look for:', ...entry.traits.map((trait) => `- ${trait}`),
    ...(against.length ? ['Easily confused with:', ...against.map((one) => `- vs ${one.slug}: ${one.difference}`)] : []),
  ].join('\n');
}

module.exports = { PROBLEMS, detailText, listText, opensAlone, withLookAlikes };
