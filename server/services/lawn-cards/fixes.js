'use strict';

/**
 * "What we would do": one line for each cause a card names (owner 2026-12-26
 * "build it"). Code reads the causes out of "It could be ...", and prints the
 * treatment our program has for each, in these words. A model never writes one,
 * and staff who change the causes change the lines with them.
 *
 * A line is offered only when the program has the step this month and next (a
 * first visit can fall in either) and nothing holds it. Chinch bugs are the
 * exception: the owner has them treated in any month, once they are counted.
 */

// `match` reads one cause. `treats`: it is work we do, not only a check. `action`: the facts.js action a hold stops it with.
const DRY = /\bdry (?:soil|spots?|spells?|areas?)\b|\bdrying out\b|\bdrought\b|\btoo little water\b|\buneven watering\b|\bsprinklers?\b/i;
// Not a grassy weed or crabgrass: the program has little for one already growing in a lawn.
const WEEDS = /(?<!\bgrassy )(?:\b|\B(?=weed))weeds?\b|\bsedges?\b|\bclover\b|\bspurge\b/i;
const BERMUDA_TERMS = 'It turns color in one to two weeks. This holds it back; it does not remove every root. It costs extra and suits only some kinds of St. Augustine, so we confirm yours and give you a price first.';
const FIXES = Object.freeze({
  take_all: {
    match: /\btake-?all\b/i, cause: 'a root disease called take-all', treats: true, spreads: true, action: 'treat_disease',
    text: 'We treat the affected areas twice, about 30 days apart. Roots that have already rotted do not come back, so those spots may need new sod, which we do not install.',
  },
  take_all_wait: {
    match: /\btake-?all\b/i, cause: 'a root disease called take-all', treats: true, spreads: true,
    text: 'We confirm it in the roots first. It is treated in spring and fall, twice, about 30 days apart. Roots that have already rotted do not come back, so those spots may need new sod, which we do not install.',
  },
  large_patch: {
    match: /\b(?:large|brown) patch\b/i, cause: 'a fungus called large patch', treats: true, spreads: true, action: 'treat_disease',
    text: 'We treat the affected areas, then follow with a different treatment on the next application. This is to stop it spreading. Dead blades stay tan, and new grass can fill in as the weather warms.',
  },
  gray_leaf_spot: {
    match: /\bgr[ae]y leaf spot\b/i, cause: 'a fungus called gray leaf spot', treats: true, spreads: true, action: 'treat_disease',
    text: 'We treat the affected areas. If it needs a second application, we use a different treatment.',
  },
  chinch_bugs: {
    match: /\bchinch\b/i, cause: 'chinch bugs', treats: true, spreads: true, action: 'treat_insects',
    text: 'We treat the spots where we count them, then come back 5 and 12 days later to check those spots, at no extra charge. Grass that is already dead may need new sod, which we do not install.',
  },
  caterpillars: {
    match: /\b(?:caterpillars?|armyworms?|webworms?)\b/i, cause: 'caterpillars', treats: true, spreads: true, action: 'treat_insects',
    text: 'We treat the spots where we find them feeding.',
  },
  not_rooted: {
    match: /\bnot (?:yet )?(?:fully )?(?:root|taken root)|n['’]t (?:yet )?(?:fully )?(?:root|taken root)|\bbefore\b[^,]*\broot|\bstill rooting\b/i, says: 'If the sod has not rooted',
    text: 'Treating it would not help. We tell you what is holding the roots back, and check them again on the next visit.',
  },
  bermuda: {
    match: /\bbermuda(?:grass)?\b/i, cause: 'bermudagrass', treats: true,
    text: `We spot treat it in April, and again in June if it grows back. ${BERMUDA_TERMS}`,
  },
  // April to June: the season is now.
  bermuda_now: {
    match: /\bbermuda(?:grass)?\b/i, cause: 'bermudagrass', treats: true,
    text: `We spot treat it this spring, and once more at least six weeks later if it grows back. ${BERMUDA_TERMS}`,
  },
  weeds: {
    match: WEEDS, says: 'For the weeds', treats: true, action: 'treat_weeds',
    text: 'We spot treat them once we know which ones they are. Some need more than one visit.',
  },
  weeds_after_rooting: {
    match: WEEDS, says: 'For the weeds', treats: true,
    text: 'We can start spot treating them once we confirm your new sod has rooted.',
  },
  weeds_after_grass: {
    match: WEEDS, says: 'For the weeds', treats: true,
    text: 'We confirm what kind of grass you have first, because that decides what can be used. Then we spot treat them.',
  },
  hungry: {
    match: /\b(?:nutrients?|nitrogen|iron|hungry)\b/i, says: 'If the lawn is low on nutrients', treats: true, action: 'feed',
    text: 'We feed it, timed to the season and your county’s rules.',
  },
  dry_spots: {
    match: DRY, says: 'If those spots are staying dry', treats: true, action: 'treat_dry_spots',
    text: 'We treat them so water soaks in better, and tell you which spots the sprinklers miss.',
  },
  dry_check: {
    match: DRY, says: 'If those spots are staying dry',
    text: 'We show you which spots the sprinklers miss and what needs adjusting.',
  },
  mowing: {
    match: /\bmow(?:ing|er|ed|s)?\b|\bdull blade\b|\btrimm(?:er|ing)\b|\bedging\b/i, says: 'If it is the mowing',
    text: 'We tell you, or whoever mows, what to change: a sharp blade, and the right height for your grass.',
  },
  shade: {
    match: /\bshad(?:e|y|ing)\b/i, says: 'If it is shade',
    text: 'No treatment makes up for too little sun. We tell you if trimming branches could help, or if that spot would do better as a bed.',
  },
});

const PROGRAM = { take_all: /take-all/i, large_patch: /large patch/i, gray_leaf_spot: /gray leaf spot/i, caterpillars: /caterpillars/i };

/** The fix ids this lawn may carry. `has(step)`: the program has the step for both months a first visit can fall in. */
function fixIdsFor({ grass, holds, has, treats, sprinklers, month }) {
  const onProgram = treats.length > 0;
  const rooting = Boolean(holds?.weedKiller.held);
  const inSeason = month >= 4 && month <= 6;
  // The add-on is sold for St. Augustine only, and only while pricing offers it.
  const { gateEnvValue } = require('../../config/feature-gates');
  const bermuda = onProgram && (grass === 'st_augustine' || !grass) && Boolean(gateEnvValue('GATE_BERMUDA_SUPPRESSION'));
  const offered = {
    ...Object.fromEntries(Object.entries(PROGRAM).map(([id, step]) => [id, has(step)])),
    take_all_wait: onProgram && !has(PROGRAM.take_all),
    chinch_bugs: onProgram,
    not_rooted: rooting,
    bermuda: bermuda && !inSeason,
    bermuda_now: bermuda && inSeason && !rooting,
    weeds: treats.includes('treat_weeds'),
    weeds_after_rooting: treats.includes('treat_weeds') && rooting,
    weeds_after_grass: onProgram && !rooting && (!grass || grass === 'mixed'),
    hungry: treats.includes('feed'),
    dry_spots: treats.includes('treat_dry_spots'),
    dry_check: sprinklers,
    mowing: true,
    shade: true,
  };
  return Object.keys(FIXES).filter((id) => offered[id]);
}

// "It could be dry soil, not chinch bugs": a sentence that rules something out brings no fix at all, since which of its
// causes it rules out is not ours to guess. Sod that has "not rooted" is a cause, not one ruled out.
const RULES_OUT = /\b(?:not|no|nor|never|neither|without|unlikely|rather than|instead of|ruled? out)\b|n['’]t\b/i;
const causesIn = (line) => String(line).replace(/\bSt\.(?=\s)/g, 'St').split(/[.!?;]\s/)
  .filter((sentence) => !RULES_OUT.test(sentence.replace(FIXES.not_rooted.match, '')))
  .flatMap((sentence) => sentence.split(/,|\bor\b/i));

/** The fixes for the causes a line names, in its order, once each: [{ id, when, text, treats, spreads, action }]. */
function fixesFor(line, ids, held = []) {
  const usable = Object.keys(FIXES).filter((id) => ids.includes(id) && !held.includes(FIXES[id].action));
  const found = causesIn(line).map((cause) => usable.find((id) => FIXES[id].match.test(cause))).filter(Boolean);
  return [...new Set(found)].map((id) => {
    const { cause, says, text, treats = false, spreads = false, action } = FIXES[id];
    return { id, when: says || `If it is ${cause}`, text, treats, spreads, action };
  });
}

module.exports = { FIXES, fixIdsFor, fixesFor };
