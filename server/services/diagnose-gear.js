'use strict';

// Which of our equipment puts down each Diagnose answer (owner 2026-12-28, checked against labels, universities and pro suppliers). Kept
// beside the answers and never in them: an approval holds an answer's words and amounts, and the tool changes neither.
const db = require('../models/db');
const logger = require('./logger');
const { GEAR, withGearPhotos } = require('./visit-gear');
const { openAskLabels } = require('./item-asks');

const only = (key, note) => [{ key, note }];
const FLOWZONE = only('backpack_sprayer');
const LAWN_SPOTS = [{ key: 'backpack_sprayer' }, { key: 'bg_sprayer' }]; // chinch bugs need 2 gal per 1,000 sq ft and the B&G holds 1
const HAND_SPREADER = only('hand_spreader');
const BAIT = only('hand_spreader', 'Smallest setting');
const ROOTS = [{ key: 'soil_injector' }, { key: 'bucket' }];
const BUCKET = only('bucket'); // iron stains, and root rot product is poured on top of the soil
const each = (gear, slugs) => Object.fromEntries(slugs.map((slug) => [slug, gear]));

// Slug -> its tools, the first one first. More than one: either does it. None for a gel or a can.
const GEAR_FOR = {
  ...each(FLOWZONE, ['tawny-crazy-ant', 'longhorn-crazy-ant', 'carpenter-ant', 'millipede', 'florida-blue-centipede', 'earwig']),
  ...each(FLOWZONE, ['palm-aphid', 'palm-leaf-skeletonizer', 'palm-leaf-spots', 'mealybug', 'aphid', 'chilli-thrips', 'spider-mites', 'broad-mite', 'anthracnose', 'leaf-spot-fungi', 'oleander-caterpillar', 'sri-lankan-weevil']),
  ...each([{ key: 'bg_sprayer' }, { key: 'backpack_sprayer' }], ['black-widow', 'brown-widow']),
  ...each(only('bg_sprayer'), ['cat-flea']),
  ...each(only('weed_backpack'), ['doveweed', 'purple-nutsedge', 'yellow-nutsedge', 'crabgrass']),
  ...each(LAWN_SPOTS, ['drought-irrigation-stress', 'chinch-bug', 'large-patch', 'take-all-root-rot', 'gray-leaf-spot', 'sod-webworm', 'fall-armyworm']),
  ...each(only('push_spreader'), ['white-grub']),
  ...each(BAIT, ['fire-ant', 'bigheaded-ant']),
  ...each(HAND_SPREADER, ['mole-cricket', 'american-cockroach', 'smokybrown-cockroach', 'asian-cockroach', 'potassium-deficiency-palm', 'magnesium-deficiency-palm', 'manganese-deficiency-palm']),
  ...each(only('bulb_duster'), ['silverfish']),
  ...each(only('bulb_duster', 'With the extension'), ['yellowjacket']),
  ...each(ROOTS, ['royal-palm-bug', 'spiraling-whitefly', 'ficus-whitefly', 'tea-scale', 'florida-wax-scale', 'cycad-aulacaspis-scale']),
  ...each(BUCKET, ['iron-deficiency-palm', 'micronutrient-chlorosis-shrubs', 'phytophthora-root-rot']),
  ...each([], ['ghost-ant', 'white-footed-ant', 'pharaoh-ant', 'german-cockroach', 'paper-wasp']),
};

// How each tool is found in Equipment: its kit key, or every one of these words in its name. The office may word a name its own way.
const WORDS = {
  backpack_sprayer: ['typhoon'], weed_backpack: ['typhoon'], bg_sprayer: ['b&g', 'sprayer'], push_spreader: ['lesco', 'broadcast', 'spreader'],
  hand_spreader: ['handheld', 'spreader'], bulb_duster: ['bulb', 'dust'], soil_injector: ['soil', 'injector'], bucket: ['bucket'],
};
const GONE = ['retired', 'sold', 'lost'];

// The keys that are in Equipment now. A failed read counts every tool as ours: nobody is told to order what is on the truck.
async function ownedKeys() {
  try {
    const rows = await db('equipment').whereNotIn('status', GONE).select('name', 'kit_key');
    const names = rows.map(({ name }) => String(name || '').toLowerCase());
    return Object.keys(WORDS).filter((key) => rows.some((row) => row.kit_key === key) || names.some((name) => WORDS[key].every((word) => name.includes(word))));
  } catch (err) {
    logger.warn(`[diagnose-gear] equipment not read: ${err.code || err.name}`);
    return Object.keys(WORDS);
  }
}

/** Slug -> the tools to show: the ones we have, else the first one to order, with `asked` once it is on the Order list. */
async function gearFor(slugs, viewer) {
  const owned = await ownedKeys();
  const shown = slugs.map((slug) => {
    const gear = GEAR_FOR[slug] || [];
    const ours = gear.filter(({ key }) => owned.includes(key));
    return [slug, ours.length ? ours : gear.slice(0, 1).map((one) => ({ ...one, missing: true }))];
  });
  const missing = [...new Set(shown.flatMap(([, gear]) => gear.filter((one) => one.missing).map(({ key }) => GEAR[key].name)))];
  const asked = await openAskLabels({ kind: 'equipment', names: missing, viewer });
  return new Map(shown.map(([slug, gear]) => [slug, withGearPhotos(gear.map((one) => ({ ...one, name: GEAR[one.key].name, asked: asked.get(GEAR[one.key].name) || null })))]));
}

module.exports = { gearFor, GEAR_FOR, WORDS };
