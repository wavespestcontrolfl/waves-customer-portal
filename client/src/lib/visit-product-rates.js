import { taurusForSheet } from "./taurus-yearly-limit";
import { formatFlOzRange } from "./mix-amount";
import { SPRAYERS } from "./protocol-mix-amounts";
import { lawnDoseForAsk } from "./lawn-doses";
import { fillAmounts, pestTankPlan } from "./pest-tank-plan";
import { tankFills } from "./pest-tanks";
import { isUnread, unreadOnly, withoutYearly } from "./quiet-notes";

// What to put down for each product on a visit card, read from the visit's own published protocol rows
// (card.protocol, services/job-card.js): a rate per gallon times each tank the row allows, any other dose as written.

const TANK_GALLONS = { bg: 1, flowzone: 4, rig: 110, ...Object.fromEntries(SPRAYERS.map((s) => [s.key, s.gallons])) };

const rowsOf = (procedure) => procedure?.fieldGuide?.mixRates || procedure?.mixRates || [];

// A chemical area add-on's product reads its own service's rows. Any other card can carry the visit's product and an added
// service's at once (job-card.js mergeProductLines), so it reads both and names the added one.
function rowsForProduct(protocol, product) {
  const addons = (protocol?.addons || []).filter((addon) => (product.addOnKey ? !product.source || addon.name === product.source : !/^area_addon_/.test(addon.serviceKey || "")));
  return [...(product.addOnKey ? [] : [{ procedure: protocol?.procedure }]), ...addons]
    .flatMap(({ name, procedure }) => rowsOf(procedure).map((row) => ({ row, procedure, service: name })))
    .filter(({ row }) => row.productId != null && String(row.productId) === String(product.id));
}

// The guide's short form of a product's only dose, or the row's own dose when that has no number ("Dose by plant size").
export const shortRate = (summary, dose) => (/\d/.test(summary || "") ? summary : dose || summary || null);

function shortDose({ row, procedure }, only) {
  const guide = only && Object.values(procedure?.fieldGuide?.products || {}).find((item) => item.name === row.product);
  return shortRate(guide?.summary, row.dose);
}

const STEPS = ["Low", "Medium", "High"];
// A label's own named rates, where they are not a plain range: the slider starts on the middle one (owner 2026-12-26). Gentrol
// Complete EC3: maintenance, clean-out, severe.
const LABEL_GALLON_STEPS = { "89459-119": [1.3, 2.6, 5.2] };
// The label's rates in the picked tank as three amounts for the sheet's slider: its named ones, or a range with medium halfway.
function rateSteps({ epa, perGallon: { amount, amountMax, unit }, smallSprayer, tankSteps, startAt, highNote, kind }, gallons) {
  // The row's own amounts for this tank; a rate the owner did not give is left out.
  if (tankSteps?.[gallons]) return tankSteps[gallons].map((inTank, i) => inTank && { label: STEPS[i], house: STEPS[i] === startAt, note: i === 2 ? highNote : undefined, each: { label: STEPS[i], amount: inTank / gallons, unit, per: "gallon", tank: gallons }, text: `${inTank.toFixed(2).replace(/0$/, "").replace(/\.0$/, "")} ${unit}` }).filter(Boolean);
  // One fixed rate for this kind of pest is still a step, so it stands over the stronger one picked for another kind.
  const spread = (low, high) => (high > low ? [low, (low + high) / 2, high] : kind ? [low] : null);
  const each = LABEL_GALLON_STEPS[epa] || spread(amount, amountMax);
  // Teaspoons are only how it is measured out. The rate kept for the finish screen stays in the label's own unit, a weight for a dry product.
  const tsp = smallSprayer && gallons <= 4 ? spread(smallSprayer.tsp, smallSprayer.tspMax) : null;
  return each && each.map((perGal, i) => ({ label: STEPS[i], house: LABEL_GALLON_STEPS[epa] ? i === 1 : perGal === amount, each: { label: STEPS[i], amount: perGal, unit, per: "gallon", kind }, text: tsp ? `${tsp[i] * gallons} tsp` : formatFlOzRange(perGal * gallons, null, unit) }));
}

// `smallSprayer`: the label's own tsp per gallon. A single rate is not cut to a truck measure: that could mix it too weak.
// `tankSteps`: the row's own low to high for each tank, never its gallon rate times the gallons.
function tankAmount({ perGallon: { amount, amountMax, unit }, smallSprayer, tankSteps }, gallons) {
  if (tankSteps?.[gallons]) return `${tankSteps[gallons][0]} – ${tankSteps[gallons].at(-1)} ${unit}`;
  if (smallSprayer && gallons <= 4) return `${smallSprayer.tsp * gallons} – ${smallSprayer.tspMax * gallons} tsp`;
  return formatFlOzRange(amount * gallons, amountMax > amount ? amountMax * gallons : null, unit, { truckMeasures: amountMax > amount });
}

const joined = (parts) => parts.filter(Boolean).join(" · ") || null;
// `equipment`: of a row's warnings, the ones about the sprayer or a rate not on file, which are not product warnings.
function rowWarnings({ labelRateMissing, labelWarning, calibrationWarnings }) {
  const equipment = joined([labelRateMissing && "Label rate not on file", ...(calibrationWarnings || [])]);
  return { warning: joined([!labelRateMissing && labelWarning, equipment]), equipment };
}

// The tanks a row can be mixed in. None without an amount per gallon.
function tanksAllowed({ perGallon, sprayers }) {
  return perGallon?.amount > 0 && perGallon.unit ? (sprayers || []).map((key) => TANK_GALLONS[key]).filter(Boolean) : [];
}

// A product the visit's plan has sized, or one with its own governed label rate, has its number already: no second one.
// `gallons`: only that tank's amount, where the row allows it.
export function visitProductRates(protocol, product, gallons = null) {
  if (product.planned?.amount != null || product.governed) return [];
  const found = rowsForProduct(protocol, product);
  // One product at two strengths (TriTek 1% and 1.5%): each line names its strength and when to use it.
  const mixed = new Set(found.map(({ row }) => `${row.product}|${row.condition}`)).size > 1;
  return found.map(({ row, procedure, service }) => {
    const allowed = tanksAllowed(row);
    const picked = allowed.includes(gallons) ? [gallons] : allowed;
    const tanks = picked.map((size) => `${tankAmount(row, size)} in ${size} gal`);
    const amounts = tanks.length ? tanks : [shortDose({ row, procedure }, found.length === 1)].filter(Boolean);
    const condition = (row.condition || "").replace(/^(Routine when due|If you find): /, "") || null;
    return {
      where: [service, ...(mixed ? [row.product, condition] : []), row.where].filter(Boolean).join(" · ") || null,
      condition,
      tank: tanks.length > 0,
      steps: picked.length === 1 ? rateSteps(row, picked[0]) : null,
      size: picked.length === 1 ? picked[0] : null,
      tanks: allowed,
      oneOf: row.oneOf,
      side: row.side,
      kind: row.kind,
      product: row.product,
      mixedWith: row.mixedWith,
      use: row.tankUse?.[gallons],
      volume: row.sprayVolume || null,
      rules: [row.note, row.limit].filter(Boolean),
      dose: row.dose || null,
      amounts,
      detail: [row.dose, row.sprayVolume, row.note, row.limit].filter((text) => text && !amounts.includes(text)).map((text) => (/[.!?]$/.test(text) ? text : `${text}.`)).join(" "),
      ...rowWarnings(row),
    };
  });
}

// The outside tanks, in order, as the pest Job tab shows them (`picked`: the feet around the home chosen there), or undefined on any other visit.
function outsideTanks(card, picked, productWarnings) {
  const plan = pestTankPlan(card, picked);
  if (!plan) return undefined;
  const steps = plan.tanks.map(({ name, gallons, products, rinseFirst, note }) => ({
    tank: name, sprayer: note, rinse_or_switch_tanks_first: rinseFirst, gallons, fills_gal: tankFills(gallons),
    mix: products.map((row) => ({ product: row.product, where: row.where, amount_each_fill: fillAmounts(row, gallons) })),
  }));
  return { sized_from: picked ? `${picked} ft around, picked by the technician` : plan.size, steps, skip_today: productWarnings ? plan.skip : plan.skip.map(({ name, reason }) => (isUnread(reason) ? { name, reason } : { name })) };
}

/** A stop's own list of products. The bait station card has the stations and cartridges on its Bring step, so they are not listed again. */
export function stopProducts(card) {
  const steps = [card.protocol?.procedure, ...(card.protocol?.addons || []).map(({ procedure }) => procedure)];
  const onCard = steps.flatMap((procedure) => (procedure?.baitStations ? [procedure.baitStations.station.name, procedure.baitStations.cartridge.name] : []));
  return (card.products || []).filter(({ name }) => !onCard.includes(name));
}

// Whether the Job tab already gives a protocol row's amount and warning, so the Protocol tab need not repeat them.
export const isOnJobTab = (card, row) => (card.products || []).some((product) => String(product.id) === String(row.productId) && visitProductRates(card.protocol, product).length > 0);

const NOT_TODAY = "Not in today's mix.";
const quietSkip = (why) => (!why || isUnread(why) ? why : NOT_TODAY);
// A product without its product warnings, as the screen shows it while they are off.
const quiet = ({ amountNote, yearUse, lawnDose, ...product }) => ({
  ...product,
  amountNote: unreadOnly(amountNote || ""),
  yearUse: yearUse && { ...yearUse, alert: yearUse.alert && unreadOnly(yearUse.alert) },
  lawnDose: lawnDose && { ...lawnDose, skip: quietSkip(lawnDose.skip) },
});

// The open visit's products and rates, sent with each question so Waves AI answers from the card on screen.
// `pending`: the card is being read again, so its amounts belong to the old selection and none is sent. `productWarnings` false: the
// answer says none, as the screen shows none (components/ProductWarnings.jsx).
export function visitProtocolForAsk(card, pending = false, pickedFeet = null, productWarnings = true) {
  if (pending || !card?.enabled) return null;
  const skipWords = (why) => (productWarnings ? why : quietSkip(why));
  const today = (product) => (product.addOnKey ? null : card.treeShrubPlan?.doses.find((dose) => dose.productId === String(product.id)));
  return {
    program: card.protocol?.procedure?.name || card.strip?.program || null,
    month: card.visit?.month || null,
    outside_tanks: outsideTanks(card, pickedFeet, productWarnings),
    products: (card.products || []).map((product) => (productWarnings ? product : quiet(product))).map((product) => ({
      product: product.name,
      if_needed: Boolean(product.conditional),
      planned_amount: product.planned ? formatFlOzRange(product.planned.amount, null, product.planned.unit) : undefined,
      put_down_lb: today(product)?.lb,
      skip_today: skipWords(today(product)?.skip || taurusForSheet(card, product).skip || undefined),
      rates: visitProductRates(card.protocol, product).map(({ equipment, ...rate }) => (productWarnings ? rate : { ...rate, warning: equipment, steps: rate.steps && rate.steps.map((step) => step && { ...step, note: step.note && withoutYearly(step.note) }) })),
      label_rate: product.governed?.rate,
      ...lawnDoseForAsk(product),
      warnings: [product.amountNote, product.verdict !== "ok" && product.verdictReason].filter(Boolean),
    })),
  };
}
