'use strict';

// A new home tree & shrub quote saves both programs, 4 and 6 visits a year, and the
// customer picks one (owner 2026-12-28, 2026-12-29), the way a lawn quote saves 9 and 12.
// This module is the one home for what such a quote looks like and for what has to
// move when the customer picks the program staff did not.

const VISITS = Object.freeze({ four_x: 4, standard: 6 });

const cents = (value) => Math.round(Number(value) * 100) / 100;
const isPicked = (row) => row?.selected === true || row?.isSelected === true;

// One clean 4x row, one clean 6x row, one of them picked. Anything else is not a choice.
function isVisitChoice(rows) {
  if (!Array.isArray(rows) || rows.length !== 2) return false;
  const clean = rows.every((row) => VISITS[row?.tier] > 0
    && Number(row.v) === VISITS[row.tier]
    && (!row.key || row.key === row.tier));
  return clean && rows[0].tier !== rows[1].tier && rows.filter(isPicked).length === 1;
}

const pickedProgram = (rows) => rows.find(isPicked).tier;

// What staff authorized on a price (a discount below the lawn floor) covers their own pick only.
const isStaffPick = (rows, key) => !isVisitChoice(rows) || pickedProgram(rows) === key;

// The saved discount says whether it was capped on the program staff picked. Each combination
// works out its own cap, so that note must not follow the customer to the other program.
const withoutSavedCap = (discount, results) => (discount && isVisitChoice(results?.ts)
  ? { ...discount, capped: false, capReason: null } : discount);

// The program a booking request names on its own, in the shape a bundle names it.
const namedProgram = (estData, key) => (isVisitChoice(estData?.result?.results?.ts) && VISITS[key] ? { tree_shrub: key } : null);

// Both programs as bundle cards. One visit is the list visit less the bundle rate,
// rounded once: the figure the combination prices and the first bill use.
function bundleCards(cards, rows, bundleRate) {
  return cards.map((card) => {
    const row = rows.find((candidate) => candidate.tier === card.key);
    const perTreatment = cents(row.pa * (1 - bundleRate));
    const annual = cents(perTreatment * row.v);
    return {
      ...card,
      monthlyBase: row.mo,
      monthly: cents(annual / 12),
      annual,
      perTreatment,
      manualDiscount: null,
      perServiceTreatments: card.perServiceTreatments.map((line) => ({ ...line, perTreatment, displayPrice: perTreatment })),
    };
  });
}

const isShrubLine = (line) => line?.service === 'tree_shrub';
const linesOf = (holder, key) => (Array.isArray(holder?.[key]) ? holder[key] : []);

// The staff discount on the accepted combination, split across the services it covers the way the
// engine splits it: by price over everything but lawn, and only what is left over on lawn.
// Returns the year each covered service had, and its share of the discount.
function staffDiscountShares(combo, covered) {
  const credit = Number(combo.manualDiscount?.amount) || 0;
  const years = combo.perServiceTreatments
    .filter((line) => covered.has(line.service))
    .map((line) => [line.service, line.displayPrice * line.visitsPerYear]);
  const beforeLawn = years.reduce((sum, [service, year]) => sum + (service === 'lawn_care' ? 0 : year), 0);
  const offOthers = Math.min(credit, beforeLawn);
  return Object.fromEntries(years.map(([service, year]) => [service, {
    year, share: service === 'lawn_care' ? credit - offOthers : offOthers * (year / beforeLawn),
  }]));
}

// The saved engine line, re-pointed at the other program. Costs and margins were worked
// out for the program left behind, so they go rather than describe the wrong job.
function movedEngineLine(line, to) {
  const { costs: _costs, margin: _margin, finalMargin: _final, manualFinalMargin: _manual, ...kept } = line;
  const month = cents(to.annualAfterDiscount / 12);
  return {
    ...kept,
    tier: to.tier, selectedTier: to.tier, recommended: to.tier === line.recommendedTier,
    frequency: to.v, visitsPerYear: to.v,
    perApp: to.pa, internalPerVisitRevenue: to.pa,
    annual: to.ann, annualBeforeDiscount: to.ann, preDiscountAnnual: to.ann, monthly: to.mo,
    annualAfterDiscount: to.annualAfterDiscount, finalAnnual: to.annualAfterDiscount,
    monthlyAfterDiscount: month, finalMonthly: month,
  };
}

// Puts the staff-discounted year back on one line. A shrub-only card already nets the discount. In a
// combination each covered line loses its share; a line whose year is not the combination's own (the
// customer also moved the pest or lawn program) is left for that service's restamp.
function staffDiscounted(line, to, card, shares) {
  if (line.manualFinalAnnual == null) return line;
  if (!shares) return isShrubLine(line) ? { ...line, manualFinalAnnual: card.annual } : line;
  const year = isShrubLine(line) ? to.annualAfterDiscount : Number(line.annualAfterDiscount);
  const split = shares[line.service];
  if (!split || Math.abs(split.year - year) > 1) return line;
  return { ...line, manualFinalAnnual: cents(year - split.share) };
}

// The saved request, asking for the accepted program: the staff tool's (`engineRequest`), or the
// engine's own (`engineInputs`) on a quote made anywhere else.
function movedRequest({ engineRequest, engineInputs }, tier) {
  const moved = {};
  if (engineRequest?.options) moved.engineRequest = { ...engineRequest, options: { ...engineRequest.options, treeShrubTier: tier } };
  const services = engineInputs?.services;
  if (services?.treeShrub) moved.engineInputs = { ...engineInputs, services: { ...services, treeShrub: { ...services.treeShrub, tier } } };
  return moved;
}

// The customer accepted the program staff did not pick. The caller restamps the plan row;
// this moves what that restamp leaves behind: the engine's price line (the booking code reads
// its dollars over the row's), the staff-discounted years and the saved request. A quote with
// one program, or an accept of the picked one, comes back untouched.
function movePick(estData, card = {}, combo = null) {
  const result = estData?.result && typeof estData.result === 'object' ? estData.result : null;
  const rows = result?.results?.ts;
  if (!isVisitChoice(rows) || !VISITS[card.key] || pickedProgram(rows) === card.key) return estData;
  const to = rows.find((row) => row.tier === card.key);
  const covered = new Set([...linesOf(result, 'lineItems'), ...linesOf(estData.engineResult, 'lineItems'), ...linesOf(result.recurring, 'services')]
    .filter((line) => line?.manualFinalAnnual != null).map((line) => line.service));
  const shares = combo && staffDiscountShares(combo, covered);
  const moveIn = (holder, key, restamp) => (Array.isArray(holder?.[key])
    ? { ...holder, [key]: holder[key].map((line) => staffDiscounted(isShrubLine(line) ? restamp(line) : line, to, card, shares)) }
    : holder);
  const engineLine = (line) => movedEngineLine(line, to);
  const moved = {
    ...estData,
    engineResult: moveIn(estData.engineResult, 'lineItems', engineLine),
    result: { ...moveIn(result, 'lineItems', engineLine), recurring: moveIn(result.recurring, 'services', (row) => row) },
  };
  return { ...moved, ...movedRequest(estData, card.key) };
}

// Each service's restamp writes its own price over the plan's totals. An accepted combination
// has its own: the plan's totals are those.
function withPlanTotals(estData, combo) {
  const picksWithoutPest = combo.selection && !combo.selection.pest_control;
  if (!picksWithoutPest && !isVisitChoice(estData?.result?.results?.ts)) return estData;
  const totals = {
    monthlyTotal: combo.monthly, grandTotal: combo.monthly, mo: combo.monthly,
    annualTotal: combo.annual, annualAfterDiscount: combo.annual, annual: combo.annual, ann: combo.annual,
  };
  return { ...estData, result: { ...estData.result, recurring: { ...estData.result.recurring, ...totals } } };
}

module.exports = {
  isVisitChoice, pickedProgram, isStaffPick, withoutSavedCap, namedProgram, bundleCards, movePick, withPlanTotals,
};
