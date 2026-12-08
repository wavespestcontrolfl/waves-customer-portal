/**
 * Lawn v13 whole-lawn bag that changes when a trouble area is mapped (GATE_LAWN_DEC_LARGE_PATCH_K, owner 2026-10-23: "do whatever is
 * going to make the grass look its best, based on the research we did").
 *
 * Research. UF/IFAS Large Patch (SS-PLP-5): reduce nitrogen in the disease window, November to May. Lawn Care Nut (Bradenton): keep
 * feeding healthy lawns while they are still mowed. So the change applies ONLY to a lawn with a mapped LARGE PATCH (not to any other
 * disease: gray leaf spot, Pythium, dollar spot, fairy ring and rust are all "fungus" areas too; lawn-trouble-areas
 * loadActiveLargePatch asks for the target Large patch on record and fails closed when the disease is not known).
 *
 * The December visit puts down LESCO 10-0-22 at 4.5 lb per 1,000 sq ft (0.45 lb N, 0.99 lb K2O). While a large patch is mapped as
 * active the bag is LESCO Black Out 0-0-24 AM Spar-TECH (SiteOne 511512, 50 lb; 0 N, 0 P, 24% K2O) at 4.125 lb per 1,000 sq ft: the same
 * 0.99 lb K2O (4.125 x 0.24 = 0.99; the plan derives 0.99 / 0.24 = 4.125 lb, so the recipe, the notes and the prefilled amount all state the figure the plan applies) and no nitrogen. Another lane's owner-approved alternative
 * is no December nitrogen on EVERY lawn; that is a change to this rule (drop the `evidence` and the area read, and the swap applies
 * to every v13 December visit).
 *
 * ONE SOURCE. The recipe file (lawn-protocol-v13.json, December visit, `swaps.largePatchPotassium`, all three tracks) states the
 * conditional product: the line, the bag it replaces, the nitrogen target, the trigger and the technician note. This module READS
 * that block, so the overlay the plan applies and the recipe staff read cannot drift apart; `swapRecipeProblems()` is the check the
 * tests run (the three tracks agree, the replaced bag is the visit's own line, the line's rate and nitrogen agree with the target).
 * lawn-program.js lawnProtocols() hands readers the block only while the swap gate is live (like the bermuda add-ons), so with the
 * gate off no reader sees it and every output is the old one.
 *
 * An entry applies to the visit whose month number is `month`, when the visit's whole-lawn line is `from`, and when the property has an
 * ACTIVE trouble area of type `troubleType` that carries the `evidence`. `gate` names the feature-gates reader. Kept in code, not in
 * a protocol row, so a gate that is off leaves every stored row, recipe line and plan as it was.
 */
const v13 = require('./lawn-protocol-v13.json');

const SWAP_KEY = 'largePatchPotassium';
const MONTH = 'Dec';
const MONTH_NUMBER = 12;
const DEC_FROM = 'LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega 2% Fe 2% Mg KMAG MOP SOP Turfgrass Granular Fertilizer';
const DEC_K_PRODUCT = 'LESCO Black Out 0-0-24 AM Spar-TECH';

// Owner 2026-12-07: December now runs zero-nitrogen micronutrients on every lawn (no 10-0-22 bag),
// so no active December nitrogen-to-potassium swap fires. Historical metadata stays below so
// swapOnlyRule keeps hiding unapplied historical Black Out 0-0-24 rows on past reports/briefs.
const HISTORICAL_SWAP = Object.freeze({
  key: 'decLargePatchK',
  month: MONTH_NUMBER,
  troubleType: 'fungus',
  evidence: 'large_patch',
  gate: 'lawnDecLargePatchKLive',
  from: DEC_FROM,
  to: DEC_K_PRODUCT,
  line: `${DEC_K_PRODUCT} \u2014 4.125 lb per 1,000 sq ft (0 lb N, 0.99 lb K2O), spreader, active patch mapped`,
  targetN: 0,
  note: 'Active large patch mapped: potassium-only bag, no nitrogen (4.125 lb per 1,000 sq ft = 0.99 lb K2O). Used in place of the LESCO 10-0-22.',
  trigger: 'active_large_patch_mapped',
});

const V13_TROUBLE_PRODUCT_SWAPS = Object.freeze([]);

// The key of the line note the swapped bag carries (plan gateNotes), so the Fast Complete sheet can pick that note out.
const PRODUCT_SWAP_NOTE_KEY = 'activeLargePatchPotassium';

// Is this staged protocol product only a swap rule's replacement bag (the non-default December 0-0-24 row)?
function swapOnlyRule(row, rules = V13_TROUBLE_PRODUCT_SWAPS) {
  if (!row || row.defaultInPlan === true) return null;
  const all = rules.length ? rules : [HISTORICAL_SWAP];
  const names = [row.productName, row.protocolProductName, row.product_name].map((name) => String(name || '').trim());
  return all.find((rule) => names.includes(rule.to) || (rule.trigger && row.gates?.trigger === rule.trigger)) || null;
}

// Verifies the December zero-nitrogen state across all tracks: no track carries LESCO 10-0-22 or
// an active largePatchPotassium swap block now that every December visit is 0 lb N.
function swapRecipeProblems(recipe = v13) {
  const problems = [];
  for (const [track, program] of Object.entries(recipe)) {
    const visit = program.visits.find((entry) => entry.month === MONTH);
    if (!visit) { problems.push(`${track}: missing December visit`); continue; }
    if (String(visit.primary || '').includes(DEC_FROM)) problems.push(`${track}: December primary still lists ${DEC_FROM}`);
    if (visit.swaps?.[SWAP_KEY]) problems.push(`${track}: December still carries superseded swaps.${SWAP_KEY}`);
  }
  return problems;
}

module.exports = { V13_TROUBLE_PRODUCT_SWAPS, HISTORICAL_SWAP, PRODUCT_SWAP_NOTE_KEY, DEC_FROM, DEC_K_PRODUCT, SWAP_KEY, swapRecipeProblems, swapOnlyRule };
