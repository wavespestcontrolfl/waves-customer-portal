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

// How each tool is found in Equipment: its kit key, or its name. A name may be the maker's or the short one it was ordered by.
const NAMED = {
  backpack_sprayer: /typhoon|flowzone backpack/i, weed_backpack: /typhoon.*#1\b|flowzone #1\b/i, bg_sprayer: /b&g.*sprayer/i,
  push_spreader: /lesco (.*broadcast.*)?spreader/i, hand_spreader: /hand.*spreader/i, bulb_duster: /bulb.*dust/i, soil_injector: /soil.*injector/i, bucket: /bucket/i,
};
// Weed killer never leaves backpack #1 (owner 2026-12-03), so #1 is that one alone and no other backpack stands in for it.
const keysOf = ({ name, kit_key: kitKey }) => (NAMED.weed_backpack.test(name) ? ['weed_backpack'] : Object.keys(NAMED).filter((key) => key === kitKey || NAMED[key].test(name)));
const GONE = ['retired', 'sold', 'lost'];

// The keys that are in Equipment now. A failed read counts every tool as ours: nobody is told to order what is on the truck.
async function ownedKeys() {
  try {
    const rows = await db('equipment').whereNotIn('status', GONE).select('name', 'kit_key');
    return rows.flatMap(keysOf);
  } catch (err) {
    logger.warn(`[diagnose-gear] equipment not read: ${err.code || err.name}`);
    return Object.keys(NAMED);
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
  return new Map(shown.map(([slug, gear]) => [slug, withGearPhotos(gear.map((one) => ({ ...one, name: GEAR[one.key].name, asked: asked.get(GEAR[one.key].name) || null })))
    .map(({ steps, ...tool }) => tool)])); // Diagnose does not open how to run it
}

module.exports = { gearFor, GEAR_FOR };
