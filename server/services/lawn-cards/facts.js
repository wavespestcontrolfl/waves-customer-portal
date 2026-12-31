'use strict';

/**
 * Lawn assessment cards, step 3: what we may promise on this lawn, decided in
 * code. The writer picks ids from these lists; it never writes a service.
 *
 * An action is offered only when it is an inspection, or a step the lawn
 * program really has this month and next month (a first visit can fall in
 * either), and no hold stops it: new sod (lawn-sod-holds.js), the county
 * fertilizer rule (fertilizer-jurisdiction.js), or a grass we do not know.
 * Anything unknown is held.
 */

const { lawnProtocols, lawnV13AnyGrassTrack, plannedLawnTrack } = require('../lawn-program');
const { sodHolds } = require('../lawn-sod-holds');
const { FIXES, fixIdsFor } = require('./fixes');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// The grasses we know: each runs the lawn program, weed work included.
const TRACKS = new Set(['st_augustine', 'bermuda', 'zoysia', 'bahia']);
const GRASS_NAMES = Object.freeze({ st_augustine: 'St. Augustine', bermuda: 'bermudagrass', zoysia: 'zoysia', bahia: 'bahiagrass', mixed: 'a mix of grasses' });

// What staff may say when they create an assessment. Fixed choices, so nothing typed can ride along.
const STAFF_CHOICES = Object.freeze({
  grass: Object.keys(GRASS_NAMES),
  sprinklers: ['working', 'problem', 'none'],
  mowing: ['good', 'too_short', 'dull_blade'],
});

/** The staff choices worth keeping from a request, each one ours or null. */
function readStaffFacts(raw) {
  const given = raw && typeof raw === 'object' ? raw : {};
  return Object.fromEntries(Object.entries(STAFF_CHOICES).map(([key, choices]) => [key, choices.includes(given[key]) ? given[key] : null]));
}

const STEP = Object.freeze({
  weeds: /weed spots/i,
  disease: /large patch|take-all|leaf spot|dollar spot|root rot|fairy ring|\brust\b/i,
  insects: /chinch bugs?|caterpillars|grubs|mole cricket/i,
  drySpots: /dry spots/i,
  feed: /micronutrient|\blb N\b/i,
  nitrogen: /\blb N\b/i,
});

function programMonths(grass, today) {
  // null while the v13 program is off: every treatment stays held.
  const anyGrass = lawnV13AnyGrassTrack();
  if (!anyGrass) return [];
  const track = lawnProtocols()?.[TRACKS.has(grass) ? plannedLawnTrack(grass) : anyGrass];
  const month = Number(today.slice(5, 7)) - 1;
  return [month, (month + 1) % 12].map((m) => (track?.visits || []).find((visit) => visit.month === MONTHS[m]));
}

// The step is in the program for both months.
const inProgram = (visits, step) => visits.length > 0 && visits.every((visit) => visit && step.test(`${visit.primary || ''}\n${visit.secondary || ''}`));

// "chinch" on a line written for another grass ("dollar spot on bermuda and zoysia") is not a step for this one.
function stepsFor(grass, visits) {
  const other = grass === 'bermuda' || grass === 'zoysia' ? null : /\bon (?:bermuda|zoysia)\b/i;
  const own = (visit) => visit && {
    ...visit,
    secondary: String(visit.secondary || '').split('\n').map((line) => line.split(';').filter((part) => !other?.test(part)).join(';')).join('\n'),
  };
  return visits.map(own);
}

// Every day the first visit can fall on, noon Eastern: today through the end of next month.
function visitDays(today) {
  const [year, month, day] = today.split('-').map(Number);
  const days = Math.round((Date.UTC(year, month + 1, 0) - Date.UTC(year, month - 1, day)) / 86_400_000) + 1;
  return Array.from({ length: days }, (_, i) => new Date(Date.UTC(year, month - 1, day + i, 17)));
}

const wholeWindow = (rule) => ['start_month', 'start_day', 'end_month', 'end_day'].every((part) => Number(rule[`restricted_${part}`]) > 0);

// Feeding needs a county rule we have on file, whole, and are outside of on every day the program could feed nitrogen.
function feedingAllowed(visits, ordinances, today) {
  if (!inProgram(visits, STEP.feed)) return false;
  const nitrogenMonths = new Set(visits.filter((visit) => STEP.nitrogen.test(visit.primary)).map((visit) => MONTHS.indexOf(visit.month)));
  if (!nitrogenMonths.size) return true;
  const { isDateInWindow } = require('../waveguard-plan-engine');
  const rules = ordinances.filter((rule) => rule.restricted_nitrogen);
  if (!rules.length || !rules.every(wholeWindow)) return false;
  return !visitDays(today).some((day) => nitrogenMonths.has(day.getUTCMonth()) && rules.some((rule) => isDateInWindow(day, rule)));
}

/**
 * Every action and tip the program has, with its customer wording. `check` is a
 * part of "We check ...", `say` a sentence of its own. The page prints these
 * words by id, so a stored report never carries service wording a model wrote.
 */
const ACTIONS = Object.freeze({
  check_roots: { check: 'whether the sod has rooted' },
  check_root_health: { check: 'the roots for rot' },
  check_moisture: { check: 'how damp the soil is' },
  check_sprinklers: { check: 'whether the sprinklers reach those spots' },
  check_insects: { check: 'whether insects are feeding at the base of the grass' },
  check_blades: { check: 'the blades up close for disease and torn tips' },
  identify_weeds: { check: 'which weeds are there' },
  identify_grass: { say: 'We look at it up close to confirm what it is, and mark how far it has spread.' },
  treat_weeds: { say: 'We spot treat the weeds once we know what they are.' },
  treat_disease: { say: 'We treat for disease only if we find it.' },
  treat_insects: { say: 'We treat for insects only if we find them.' },
  treat_dry_spots: { say: 'We treat dry spots so water soaks in better.' },
  feed: { say: 'We feed the lawn if it needs it.' },
});

const TIPS = Object.freeze({
  sod_date: { sod: true },
  skip_weed_killer: { text: 'Skip store-bought weed killer and weed-and-feed for now.' },
  sharp_blade: { text: 'Ask whoever mows to keep the blade sharp.' },
  mow_high: { text: 'Keep the mower on its highest setting.' },
  watch_sprinklers: { text: 'The next time your sprinklers run, look for spots they miss.' },
  clear_leaves: { text: 'Clear fallen leaves off the grass.' },
});

function heldBySod(holds) {
  if (!holds) return [];
  return [
    holds.weedKiller.held && 'treat_weeds',
    (holds.tetrino.held || holds.dylox.held) && 'treat_insects',
    // Until a technician has seen it rooted, no visit line promises to feed new sod.
    (holds.weedKiller.held || holds.fertilizer.held || holds.fertilizerKeepOff.on) && 'feed',
    // The program has no rule for a soil wetting product on sod that is still rooting.
    holds.weedKiller.held && 'treat_dry_spots',
  ].filter(Boolean);
}

/** The holds of the sod fact an assessment stores (lawn-assessment-background.js sodFact), or null. */
function holdsFor(sod, today, grass) {
  if (!sod) return null;
  return sodHolds({ sodLaidOn: sod.laid_on, sodCovers: sod.covers, sodArea: sod.area, sodRootedOn: sod.rooted_on, visitDate: today, grass });
}

/**
 * { actionIds, fixIds, tipIds, requiredTipIds } this lawn may carry today (an ET
 * 'YYYY-MM-DD'). `ordinances` are the fertilizer rules on file for its address.
 */
function allowedFor({ grass, staff = {}, sod, ordinances = [], today }) {
  const holds = holdsFor(sod, today, grass);
  const visits = stepsFor(grass, programMonths(grass, today));
  const sprinklers = staff.sprinklers !== 'none';
  const offered = {
    check_roots: Boolean(holds),
    check_root_health: !holds,
    check_moisture: true,
    check_sprinklers: sprinklers,
    check_insects: true,
    check_blades: true,
    identify_weeds: true,
    identify_grass: true,
    treat_weeds: TRACKS.has(grass) && inProgram(visits, STEP.weeds),
    treat_disease: inProgram(visits, STEP.disease),
    treat_insects: inProgram(visits, STEP.insects),
    treat_dry_spots: inProgram(visits, STEP.drySpots),
    feed: feedingAllowed(visits, ordinances, today),
  };
  const held = new Set(heldBySod(holds));
  const tips = {
    sod_date: Boolean(holds?.active),
    skip_weed_killer: true,
    sharp_blade: true,
    mow_high: grass === 'st_augustine' && !holds?.active,
    watch_sprinklers: sprinklers,
    clear_leaves: true,
  };
  const treats = Object.keys(offered).filter((id) => offered[id] && /^treat_|^feed$/.test(id));
  return {
    actionIds: Object.keys(offered).filter((id) => offered[id] && !held.has(id)),
    fixIds: fixIdsFor({ grass, holds, has: (step) => inProgram(visits, step), treats, sprinklers, month: Number(today.slice(5, 7)) }).filter((id) => !held.has(FIXES[id].action)),
    tipIds: Object.keys(tips).filter((id) => tips[id]),
    requiredTipIds: holds?.active ? ['sod_date', ...(holds.weedKiller.held ? ['skip_weed_killer'] : [])] : [],
  };
}

module.exports = { ACTIONS, TIPS, GRASS_NAMES, STAFF_CHOICES, readStaffFacts, allowedFor, holdsFor, heldBySod, TRACKS };
