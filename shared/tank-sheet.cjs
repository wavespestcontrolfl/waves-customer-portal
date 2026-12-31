'use strict';
// The lawn mixing sheet's words, from the server's plan (/lawn-mix): one source for the screen (ProtocolTankSheet.jsx) and the PDF
// (services/pdf/rows-pdf.js), so a warning can never show on one and not the other. No dependency but the two below; nothing here reads the
// database, the clock or the browser.
const { tankCoverageLines } = require('./tank-options.cjs');
const { productLabelLink } = require('./product-label.cjs');

const TANK_MIX_CATEGORIES = new Set([
  "water_conditioner", "dry_wg_wdg_wp_df", "liquid_flowable_sc", "ec_ew",
  "solution_sl", "liquid_fertilizer", "adjuvant_last",
]);

const unitText = (unit) => String(unit || "").replaceAll("_", " ");
const num = (value) => Number(value).toLocaleString("en-US", { maximumFractionDigits: 3 });
// A per-gallon label band ("0.2-0.8 fl oz per gal") gives its 4 gal fill as a range.
const fillText = (fill) => `${num(fill.amount)}${fill.amountMax ? ` to ${num(fill.amountMax)}` : ""} ${unitText(fill.amountUnit)}${fill.metricAmount ? ` (${num(fill.metricAmount)} ${fill.metricUnit})` : ""}`;
// What a FlowZone fill is sized on: the label's per-gallon spot rate (owner 2026-11-27), or the sprayer whose number it uses (a
// test or an owner estimate: the sheet's sprayer line says which).
// A per-gallon label rate names its source and, when the label states one, the spray volume it is applied at.
const labelVolume = (fill) => (fill.carrierGalPer1000 ? `, sprayed at ${num(fill.carrierGalPer1000)} gal per 1,000 sq ft` : "");
const flowZoneBasis = (fill) => (fill.carrierSource === "label_per_gallon" ? ` · label spot rate per gallon${labelVolume(fill)}` : fill.sprayerName ? ` · ${fill.sprayerName}` : "");
const CARRIER_SOURCE = { row: "from the program row", line: "protocol line" };
const isSpreader = (item) => item.tankAmounts?.application === "spreader";
const nameKey = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
// How a product goes on, from the program's own mix marks: a spreader; added to another product's mix (the surfactant and
// Certainty in the Celsius weed mix); the base of a mix others are added to; the Bermuda removal step's one shared tank; applied
// alone. With no mark, neutral wording.
// The one test every mix instruction uses: a product is in today's mix only when it is selected for this sheet and not blocked
// (a Bermuda step the server marks unavailable, a field hold), at a limit, held, skipped, or a spreader product.
const BLOCKED_PLAN_STATES = new Set(["capped", "held", "unavailable"]);
const mixReady = (item) => Boolean(item.selected && !item.unavailable && !item.fieldHold && !item.tankAmounts?.skipped
  && !BLOCKED_PLAN_STATES.has(item.tankAmounts?.planState) && !isSpreader(item));
// By product id only: the server resolves the program's tankMixWith names with the plan's own line resolver (mixWithProductIds).
const mixesInto = (additive, base) => (additive.tankAmounts?.mixWithProductIds || []).includes(String(base.product.id));
// A tankMixWith name the resolver could not tie to a product on this sheet: "No rule on file", never a guess.
const unresolvedPartner = (item) => Boolean(item.tankAmounts?.mixWith) && !(item.tankAmounts?.mixWithProductIds || []).length;
const GRANULAR_METHOD = { hand_spreader: "Hand spreader", spreader: "Spreader" };

// The Bermuda removal step's shared tank, by product id from the server's step order (lawn-bermuda-removal.js mixOrderField:
// water, Recognition, Fusilade II, the surfactant last). The server sends no order for a blocked step, and the line shows only
// when every step product on the sheet is ready.
function sharedTank(item, products, order) {
  const steps = (order || []).filter((step) => step.productId);
  const ids = steps.map((step) => String(step.productId));
  const stepItems = products.filter((other) => other.bermudaStep);
  if (!ids.includes(String(item.product.id)) || !stepItems.every((other) => mixReady(other) && ids.includes(String(other.product.id)))) return null;
  return { text: `Same tank: ${steps.map((step) => step.productName).join(" + ")}`, tankIds: ids };
}

// A base product and every ready product added to its mix: one shared tank.
const baseTank = (base, products) => [base, ...products.filter((other) => mixReady(other) && mixesInto(other, base))].map((tankItem) => String(tankItem.product.id));

const uniqueByText = (lines) => lines.filter((entry, index) => lines.findIndex((other) => other.text === entry.text) === index);
// One product line's warnings (its tank card, the detailed product view): its own mix line's tank only, so two rows of one
// product (the weed mix and the Bermuda backpack) each keep their own tank.
function itemMixWarnings(item, plan) {
  if (!item?.product) return [];
  const products = (plan.items || []).filter((other) => other.product);
  return tankMixWarnings(applicationMethod(item, products, plan.bermudaMixingOrder).tankIds, plan.mixCheck);
}
// The sheet's tanks, by product id: each base tank its cards name (a base and the products added to its mix), and the Bermuda
// backpack (the server's step order). The base mixing order lists products from several tanks; it is checked tank by tank.
function sheetTanks(plan) {
  const products = (plan.items || []).filter((item) => item.product);
  const base = products.filter((item) => !item.bermudaStep)
    .map((item) => applicationMethod(item, products, plan.bermudaMixingOrder).tankIds).filter((ids) => ids?.length > 1);
  return { base: base.filter((ids, index) => base.findIndex((other) => [...other].sort().join() === [...ids].sort().join()) === index), bermuda: mixOrderIds(plan.bermudaMixingOrder) };
}
// A mixing order's warnings: each tank checked on its own, among the products of the order.
function mixOrderWarnings(steps, tanks, mixCheck) {
  const ids = mixOrderIds(steps);
  return uniqueByText(tanks.flatMap((tank) => tankMixWarnings(tank.filter((id) => ids.includes(id)), mixCheck)));
}

// The one mix-line helper: the line's text, and the product ids it puts in the same tank (tankIds; null for no shared tank).
function applicationMethod(item, products, order) {
  const amounts = item.tankAmounts || {};
  const line = (text, tankIds = null) => ({ text, tankIds });
  if (isSpreader(item)) return line(GRANULAR_METHOD[amounts.applicator] || "Spreader");
  const neutral = line(amounts.applyAlone ? "Apply alone in its own tank" : "Mixing: follow this card and the label");
  if (!mixReady(item)) return neutral;
  // A Bermuda step line never takes the name marks below (they point at each other): the shared tank, or neutral wording.
  if (item.bermudaStep) return sharedTank(item, products, order) || neutral;
  const bases = products.filter((base) => mixReady(base) && mixesInto(item, base));
  if (bases.length) return line(`Add to the ${amounts.mixWith} mix`, [...new Set(bases.flatMap((base) => baseTank(base, products)))]);
  const partners = products.filter((other) => mixReady(other) && mixesInto(other, item));
  if (partners.length) return line(`Tank with: ${partners.map((other) => other.product.name).join(", ")}`, baseTank(item, products));
  return unresolvedPartner(item) ? { ...neutral, unresolved: true } : neutral;
}

// The mix safety table's answer (server: /lawn-mix mixCheck) for each pair in one shared tank: nothing for Yes, and
// "Jar test first" whenever the pair's rule asks for one. A Never pair replaces the mix line on every card of that tank
// ("Do not mix: <A> + <B>. <reason>. Ask the office before you mix this tank."): it names only the pair and never says how to
// resolve it. Every other answer shows under the line. Never in place of a product or an amount (owner 2026-11-26).
// A failed check: one "Mix check unavailable" line on the sheet. No check (fewer than two sprayed products): nothing.
const noEndDot = (text) => String(text || "").trim().replace(/[.\s]+$/, "");
const NEVER_TEXT = (pair) => [`Do not mix: ${pair.productAName} + ${pair.productBName}.`, noEndDot(pair.reason) && `${noEndDot(pair.reason)}.`,
  "Ask the office before you mix this tank."].filter(Boolean).join(" ");
const MIX_CHECK_TEXT = { caution: (pair) => `Caution: ${pair.reason}`, never: NEVER_TEXT, unknown: (pair) => pair.reason || "No rule on file" };
const MIX_CHECK_UNAVAILABLE = "Mix check unavailable. Check the labels.";
// The one verdict path: every place that tells staff to combine products (card mix lines, printed cards, the base and Bermuda
// mixing orders, their step text) takes its warnings from here.
function tankMixWarnings(tankIds, mixCheck) {
  if (!tankIds || tankIds.length < 2 || !Array.isArray(mixCheck?.pairs)) return [];
  const inTank = new Set(tankIds.map((id) => id.toLowerCase()));
  const lines = mixCheck.pairs
    .filter((pair) => inTank.has(String(pair.productAId).toLowerCase()) && inTank.has(String(pair.productBId).toLowerCase()))
    .flatMap((pair) => {
      // In a tank of three or more, each line names its pair.
      const names = inTank.size > 2 ? ` (${pair.productAName} + ${pair.productBName})` : "";
      return [
        MIX_CHECK_TEXT[pair.verdict] && {
          // A Never line names its pair already.
          verdict: pair.verdict, pair, text: `${MIX_CHECK_TEXT[pair.verdict](pair)}${pair.verdict === "never" ? "" : names}`,
          // A Never pair in the tank: the line takes the mix line's place on every card of the tank.
          replacesLine: pair.verdict === "never",
        },
        // A rule can ask for a jar test whatever its verdict, a Yes included.
        pair.jarTestRequired && { verdict: "caution", pair, text: `Jar test first${names}` },
      ].filter(Boolean);
    });
  return lines.filter((entry, index) => lines.findIndex((other) => other.text === entry.text) === index);
}

// The product ids of a mixing order (base or Bermuda): one tank.
const mixOrderIds = (order) => (order || []).filter((step) => step.productId).map((step) => String(step.productId));

// The warning lines that go directly under one direction (a mixing-order step, a card's directions, a protocol line): each
// pair with that direction's product, by product id from the server's resolved lines. Never by name text; the direction's text
// is never rewritten.
function directionLines(warnings, { productId, verdicts = ["never"] }) {
  if (productId == null) return [];
  const own = String(productId).toLowerCase();
  return warnings.filter((warning) => verdicts.includes(warning.verdict) && warning.pair
    && [warning.pair.productAId, warning.pair.productBId].some((id) => String(id).toLowerCase() === own))
    .map((warning) => warning.text);
}

// The Celsius label's heat rule (server: lawn-weed-mix.js), on the surfactant card and the Celsius card whenever the sheet tells
// them to mix.
function surfactantNote(item, products) {
  // The surfactant's own card always carries it, selected or not; the Celsius card when the sheet tells them to mix.
  const own = item.tankAmounts?.surfactantNote;
  if (own) return own;
  if (!mixReady(item)) return null;
  return products.find((other) => mixReady(other) && other.tankAmounts?.surfactantNote && mixesInto(other, item))?.tankAmounts.surfactantNote || null;
}

// A program volume the sprayer number does not put out (server: volumeChecks), named for the use it applies to. The fill is sized on
// the label volume; the line says how to put it on (owner 2026-11-27: no pass counts).
const sentenceCase = (text) => text.charAt(0).toUpperCase() + text.slice(1);
function volumeText({ use, labelGalPer1000: label, sprayerGalPer1000: sprayer }) {
  const volume = `Label volume ${num(label)} gal per 1,000 sq ft`;
  const advice = label > sprayer
    ? `${volume}: mix one 1,000 sq ft dose in ${num(label)} gal and spray all of it on 1,000 sq ft, in crossing passes until the tank is used.`
    : `${volume}: this sprayer puts down more. Mix one 1,000 sq ft dose in ${num(label)} gal and cover 1,000 sq ft.`;
  return use ? `${sentenceCase(use)}: ${advice}` : advice;
}
// The 100 gal and full-tank lines: one pair per big tank, each named, when no sprayer is picked and the tanks' numbers differ
// (server: tankOptions); else the selected tank's pair.
function bigTankRows(amounts) {
  const tanks = amounts.tankOptions || [{ sprayerName: null, per100Gal: amounts.per100Gal, fullTank: amounts.fullTank }];
  return tanks.flatMap(({ sprayerName, per100Gal, fullTank }) => {
    const named = sprayerName ? ` · ${sprayerName}` : "";
    return [
      per100Gal && [`100 gal tank${named}`, fillText(per100Gal)],
      fullTank && [`Full ${num(fullTank.gallons)} gal tank${named}`, fillText(fullTank)],
    ].filter(Boolean);
  });
}
// One line per distinct text, naming the sprayers it is for: a check comes only for a sprayer whose number differs from the label
// volume, so a line can apply to one sprayer on the sheet and not another.
function volumeLines(checks) {
  const groups = new Map();
  for (const check of checks) {
    const text = volumeText(check);
    groups.set(text, [...(groups.get(text) || []), check]);
  }
  return [...groups].map(([text, group]) => {
    const names = [...new Set(group.map((check) => check.sprayerName).filter(Boolean))];
    return names.length ? `${text} (${names.join(", ")})` : text;
  });
}
const PLAN_STATE_NOTES = {
  capped: "Limit reached: do not apply at this visit.",
  held: "City hold: do not apply at this visit.",
  unavailable: "No program rate: catalog rate shown.",
};

// A volume stated for one use of the line (October Velista, large patch at 2 gal per 1,000 sq ft): that use's own fills.
const useRows = (useFills = []) => useFills.flatMap((use) => [["100 gal", use.per100Gal], ["FlowZone 4 gal", use.backpack4Gal]]
  .filter(([, fill]) => fill)
  .map(([label, fill]) => [`${label}, ${use.use}`, `${fillText(fill)} at ${num(use.carrierGalPer1000)} gal per 1,000 sq ft`]));

// One product's fill amounts (server: lawn-tank-reference.js) as [label, text] rows, and the one amount the heading shows.
const headingFill = (fill, backpack) => `${fillText(fill)} / ${num(fill.gallons)} gal${fill === backpack ? " FlowZone" : ""}`;

// The card heading: the full tank, else 100 gal, else FlowZone. A card with only per-use fills (October Velista with no FlowZone
// test) shows the first of them, never "No amount". With a line per big tank (tankOptions), each tank's full tank, named.
function amountHeading(amounts) {
  const tanks = (amounts.tankOptions || []).filter((tank) => tank.fullTank);
  if (tanks.length) return tanks.map((tank) => `${headingFill(tank.fullTank)} ${tank.sprayerName}`).join("; ");
  const main = amounts.fullTank || amounts.per100Gal || amounts.backpack4Gal;
  if (main) return headingFill(main, amounts.backpack4Gal);
  const use = (amounts.useFills || []).find((entry) => entry.per100Gal || entry.backpack4Gal);
  return use ? `${headingFill(use.per100Gal || use.backpack4Gal, use.backpack4Gal)}, ${use.use}` : "No amount";
}

function amountRows(amounts) {
  if (!amounts) return { rows: [], heading: "No amount" };
  if (amounts.skipped) return { rows: [], heading: "Skipped this round" };
  const rate = amounts.ratePer1000 ? `${num(amounts.ratePer1000)} ${unitText(amounts.rateUnit)} per 1,000 sq ft` : null;
  if (amounts.application === "spreader") {
    return { rows: [["Rate", rate || "Rate not on file. Use the label rate."]], heading: rate ? `${num(amounts.ratePer1000)} ${unitText(amounts.rateUnit)} / 1,000 sq ft` : "No amount" };
  }
  const rows = [["Rate", amounts.concentrationPercent ? `${num(amounts.concentrationPercent)}% of the spray volume` : rate || "Not on file. Use the label rate."]];
  rows.push(...bigTankRows(amounts));
  // A backpack amount names the FlowZone unit whose test it used.
  if (amounts.backpack4Gal) rows.push(["FlowZone 4 gal", `${fillText(amounts.backpack4Gal)}${flowZoneBasis(amounts.backpack4Gal)}`]);
  else if (amounts.labelRateHold) rows.push(["FlowZone 4 gal", `${amounts.labelRateHold}.`]);
  else if (amounts.backpackMissing) rows.push(["FlowZone 4 gal", "No FlowZone test on file. Test it to show this."]);
  if (amounts.fixedCarrierGalPer1000) rows.push(["Spray volume", `${num(amounts.fixedCarrierGalPer1000)} gal per 1,000 sq ft (${CARRIER_SOURCE[amounts.fixedCarrierSource]})`]);
  rows.push(...useRows(amounts.useFills));
  return { rows, heading: amountHeading(amounts) };
}

// The checks that once withheld a product's amount, now short warnings beside it (owner 2026-11-26: warn, never hide).
function productCautions(item, exclusions, products) {
  const { product, tankAmounts: amounts = {} } = item;
  // The whole species only: a named cultivar exclusion (Floratam, an unknown cultivar) stays on the excluded-turf line.
  const excludesDefaultTurf = exclusions.some((species) => ["staugustine", "staugustinegrass"].includes(nameKey(species)));
  return [
    !product.labelVerifiedAt && "Label not verified in the app.",
    excludesDefaultTurf && "Not labeled for St. Augustine.",
    item.conditional && "Conditional: confirm the trigger first.",
    !item.selected && "Not selected: yearly and visit limits are not checked here.",
    amounts?.application === "spray" && !TANK_MIX_CATEGORIES.has(product.mixingOrderCategory) && "Tank mixing not set in the app. Check the label.",
    PLAN_STATE_NOTES[amounts?.planState],
    item.fieldHold && "On hold: see the warning above.",
    // The program's required notes for this product, selected or not (the sheet-wide warnings list only the selected ones).
    ...(item.gateNotes || []).filter((note) => note.severity === "required").map((note) => note.text),
    surfactantNote(item, products),
    ...volumeLines(amounts?.volumeChecks || []),
  ].filter(Boolean);
}

// Amounts come from the server calculation, from the selected rig's
// sprayer output. Every check is a warning beside the amount, never in place of
// it (owner 2026-11-26); only a missing sprayer figure leaves an amount out.
const SCOPE_LABELS = {
  BROADCAST_FULL: "Broadcast (full lawn)",
  BROADCAST_BED: "Broadcast (beds)",
  SPOT_WEED: "Spot treatment (weeds)",
  SPOT_INSECT: "Spot treatment (insects)",
  SPOT_DISEASE: "Spot treatment (disease)",
  SPOT_DRY: "Spot treatment (dry areas)",
};
function formatApplicationScope(scope) {
  if (!scope) return scope;
  if (SCOPE_LABELS[scope]) return SCOPE_LABELS[scope];
  if (/^[A-Z0-9_]+$/.test(scope)) return scope.toLowerCase().replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  return scope;
}

function mixingDirectionsText(item) {
  if (item.product?.mixingInstructions) return item.product.mixingInstructions;
  if (isSpreader(item)) return null;
  return "Mixing directions are not on file. Consult the product label.";
}

// Only rules whose own subject is a seasonal blackout or county/city ordinance sit under
// "Seasonal & county rules". Product limits and general safety rules (such as "Fertilizer safety: ...") do not, even if they mention a county.
const SEASONAL_COUNTY_RULE_RE = /^(?:(?:n(?:\s+and\s+p)?\s+)?blackout\b|(?:north port|sarasota|manatee|charlotte|pinellas|hillsborough)\b|[^:]*\b(?:seasonal|county|municipal)\s+(?:rule|restriction|blackout|ordinance|ban)\b)/i;

function splitSafetyRules(safetyRules = []) {
  const productRules = [];
  const seasonalCountyRules = [];
  for (const rule of safetyRules) {
    if (SEASONAL_COUNTY_RULE_RE.test(String(rule || ""))) seasonalCountyRules.push(rule);
    else productRules.push(rule);
  }
  return { productRules, seasonalCountyRules };
}

const alert = (text) => ({ text, tone: 'alert' });
const strongAlert = (text) => ({ text, tone: 'strong-alert' });

function carrierLine(equipment) {
  if (!(equipment?.carrierGalPer1000 > 0) || equipment.tankOptions) return null;
  return `Carrier: ${equipment.carrierGalPer1000} gal per 1,000 sq ft · Full-tank coverage: ${Number(equipment.tankCoverageSqft).toLocaleString("en-US")} sq ft`;
}

function safetySection(plan, safetyRules) {
  const { productRules, seasonalCountyRules } = splitSafetyRules(safetyRules);
  return { title: "Safety", blocks: [
    { text: "Reference sheet, not a pesticide container label or approval to combine every product. Follow each product label for mixing, PPE, application restrictions and re-entry." },
    { text: "Products are not approved to be combined in one tank unless their card says so." },
    { text: "Reference amounts. Yearly and visit limits are checked on the job card, not here.", tone: "strong" },
    plan.mixCheck?.status === "unavailable" && strongAlert(MIX_CHECK_UNAVAILABLE),
    ...[...(plan.warnings || []), ...(plan.blocks || [])].map((warning) => ({ text: warning.message, tone: warning.severity === "note" ? undefined : "alert" })),
    ...productRules.map(alert),
    seasonalCountyRules.length > 0 && { heading: "Seasonal & county rules", lines: seasonalCountyRules },
  ].filter(Boolean) };
}

function visitSection(plan) {
  return { title: "Visit", blocks: [plan.visit?.objective, ...tankCoverageLines(plan.equipment), carrierLine(plan.equipment)].filter(Boolean).map((text) => ({ text })) };
}

const ppeText = ({ ppeText: text, ppeRequired: required }) => text || (Array.isArray(required) ? required.join(", ").replaceAll("_", " ") : required);

function labelFacts(item, tankWarnings) {
  const { product } = item;
  return [
    ["Active ingredient", product.activeIngredient],
    ["Application instruction", item.raw, directionLines(tankWarnings, { productId: product.id, verdicts: ["never", "caution"] })],
    ["Application scope", formatApplicationScope(item.scope)],
    ["Signal word", product.signalWord],
    ["PPE", ppeText(product) || "Not on file — consult the product label"],
    ["Re-entry", product.reentryText || "Consult the product label"],
    ["Compatibility", product.compatibilityNotes],
    ["Irrigation", product.irrigationNotes],
    ["Do not tank mix with", (product.doNotTankMixWith || []).join("; ")],
    ["Rainfast timing", product.rainfastMinutes == null ? null : `${product.rainfastMinutes} minutes`],
    ["Pollinators", product.pollinatorPrecautions],
  ].filter(([, text]) => text).map(([fact, text, alerts = []]) => ({ fact, text: String(text), alerts }));
}

// The mix line and its warnings: a Never pair takes the mix line's place.
function mixBlocks(method, tankWarnings) {
  const never = tankWarnings.filter((warning) => warning.replacesLine);
  return [
    ...(never.length ? never.map((warning) => strongAlert(warning.text)) : [{ text: method.text, tone: "strong" }]),
    ...tankWarnings.filter((warning) => !warning.replacesLine).map((warning) => (warning.verdict === "unknown" ? { text: warning.text } : alert(warning.text))),
  ];
}

function productLinks(product) {
  const label = productLabelLink(product);
  return { links: [
    label ? { text: "Product label", href: label.href, type: label.source === "on_file" ? "label" : null } : { text: "Product label document not on file" },
    product.sdsUrl ? { text: "Safety data sheet", href: product.sdsUrl, type: "sds" } : { text: "SDS not on file" },
  ] };
}

function productSection(item, products, plan) {
  const { product } = item;
  const { rows, heading } = amountRows(item.tankAmounts);
  const exclusions = product.excludedTurfSpecies || [];
  const method = applicationMethod(item, products, plan.bermudaMixingOrder);
  const tankWarnings = [...tankMixWarnings(method.tankIds, plan.mixCheck),
    ...(method.unresolved ? [{ verdict: "unknown", text: MIX_CHECK_TEXT.unknown({}) }] : [])];
  const directions = mixingDirectionsText(item);
  return { title: product.name, productId: product.id, amount: heading, blocks: [
    ...mixBlocks(method, tankWarnings),
    { text: item.selected ? "Selected." : "Not selected." },
    // The LESCO spreader number for a spreader card (server: spreader-settings.js), or why it has none.
    item.spreader?.text && { text: item.spreader.text, tone: "strong" },
    ...productCautions(item, exclusions, products).map(alert),
    ...rows.map(([name, value]) => ({ name, value })),
    directions && { text: directions },
    ...(product.mixingInstructions ? directionLines(tankWarnings, { productId: product.id }).map(strongAlert) : []),
    exclusions.length > 0 && alert(`Excluded turf: ${exclusions.join(", ")}`),
    ...labelFacts(item, tankWarnings),
    productLinks(product),
  ].filter(Boolean) };
}

/** The whole sheet: sections of blocks. A block is a line ({ text, tone }), an amount ({ name, value }), a label fact
 *  ({ fact, text, alerts }), rules under their own heading ({ heading, lines }), or a product's documents ({ links }). */
function buildTankSheet(plan, safetyRules = []) {
  const products = (plan.items || []).filter((item) => item.product);
  const sections = [safetySection(plan, safetyRules), visitSection(plan), ...products.map((item) => productSection(item, products, plan))];
  if (!products.length) sections[1].blocks.push({ text: "No mapped products are available for this month." });
  return {
    title: "110-gallon tank mixing reference",
    subtitle: `${plan.track?.lawnGrass || "St. Augustine"} · ${plan.month} · ${plan.equipment?.systemName || "No sprayer selected"}`,
    sections: sections.filter((section) => section.blocks.length),
  };
}

module.exports = { buildTankSheet, directionLines, itemMixWarnings, mixOrderWarnings, sheetTanks };
