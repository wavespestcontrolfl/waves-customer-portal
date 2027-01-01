/**
 * The chinch bug check (owner 2026-12-31: one spot, look for the bugs, no count and no can; it replaces the count of 2026-10-22), in ONE
 * place. The v13 recipe note (lawn-protocol-v13.json, three tracks), the Fast Complete chinch card (lawn-treatment-guide.js) and the lawn
 * card's steps (lawn-card.js) all state it; a test holds the JSON note equal to chinchCheckNote().
 */
const WHERE = 'by the driveway, or the strip between the sidewalk and the road';
const WATER = 'plain water from the hose or the truck';
const MINUTES = 5;
const LOOKS = 'small black bugs with white wings, or orange-red young ones with a white stripe';
const BIG_EYED = 'wide head, bulging eyes';
const RECHECK = '5 and 12';

// The recheck of a treated area, as the recipe states a recheck for the caterpillar line ("recheck in 7 days"): a short clause.
const chinchRecheckClause = () => `recheck at ${RECHECK} days`;

// The v13 program note's check sentences (the part before "Where chinch bugs are found ...").
const chinchCheckNote = () => `Chinch bugs: always look before treating. One spot is enough: the sunny, dry edge ${WHERE}, where yellow grass meets green. Part the grass and look at the soil. None showing: flood the spot with ${WATER} and watch for ${MINUTES} minutes. Look for ${LOOKS}. Still none, but the damage looks like chinch bugs: check one more spot. Write found or not found in the visit notes. Big-eyed bugs (${BIG_EYED}) eat chinch bugs: leave them. Recheck a treated area at ${RECHECK} days.`;

// The Fast Complete chinch card's "check first" text.
const chinchCardCheck = () => `Check first: at one sunny spot where yellow grass meets green, part the grass and look at the soil. None showing: flood it with ${WATER} and watch for ${MINUTES} minutes. Look for ${LOOKS}, not big-eyed bugs (${BIG_EYED}). Write found or not found in the notes.`;

// The same check as the steps of the lawn card.
const CHINCH_STEPS = Object.freeze([
  `Start at a sunny, dry edge ${WHERE}`,
  'Find where yellow grass meets green',
  'Part the grass and look at the soil',
  `None? Flood it with ${WATER}`,
  `Watch for ${MINUTES} minutes`,
  'Still none, but it looks like chinch bugs? Check one more spot',
  'Note found or not found',
]);

module.exports = { CHINCH_STEPS, chinchCheckNote, chinchCardCheck, chinchRecheckClause };
