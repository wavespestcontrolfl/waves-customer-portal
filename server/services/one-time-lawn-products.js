/**
 * The products of a one-time lawn visit on the job card (owner 2026-12-26). The lawn plan lists everything the month's program
 * could use; this visit sold one treatment, so the card keeps that treatment's lines. What a product is for is read from the
 * staged program rows (their role), never from a name or a rate typed here. With no staged rows the plan's lines stay as they are.
 *
 *   weed        the month's weed mix (lawn-weed-mix.js) as the visit's own products: Celsius and the surfactant, with Certainty an add-on
 *               the technician may take (owner 2026-12-26); the other weed sprays as "if needed"
 *   fertilizer  the month's feeding, as the plan sized it
 *   pest        the month's insecticides, each "if needed": what is found on site picks one
 *   fungicide   the month's fungicides, the same way
 *
 * A visit nobody picked a treatment for lists no products and no steps: the plan's own feeding is not what was sold.
 */
const { weedMixGroup, SURFACTANT_CHECK_NOTE } = require('./lawn-weed-mix');

const ROLES = {
  weed: ['post_emergent_spot', 'adjuvant_spot'],
  fertilizer: ['nutrition', 'micronutrients', 'potassium', 'potassium_nutrition', 'fall_pre_emergent_nutrition'],
  pest: ['insecticide', 'insecticide_spot', 'insect_curative'],
  fungicide: ['fungicide_spot'],
};
const NO_TREATMENT_NOTE = 'No treatment picked';

const idOf = (value) => String(value).toLowerCase();
const programRows = (structured) => {
  const { LAWN_V13_VERSION } = require('./lawn-program');
  return structured?.version === LAWN_V13_VERSION ? (structured.products || []).filter((row) => row.productId && !row.gates?.bermudaRemoval) : [];
};

// The month's weed spray: the mix its rows tie together, or in the months nothing is mixed in, the one weed row that waits on nothing.
function weedSpray(rows) {
  const spot = rows.filter((row) => row.applicationMode === 'spot' && ROLES.weed.includes(row.role));
  const group = weedMixGroup(spot.map((row) => ({ product: { id: row.productId, name: row.productName }, gates: row.gates })));
  const extra = weedAddOns(rows);
  if (group) return [group.lead, ...group.members.filter((item) => !extra.has(idOf(item.product.id)))].map((item) => idOf(item.product.id));
  const alone = spot.filter((row) => !row.gates?.trigger);
  return alone.length === 1 ? [idOf(alone[0].productId)] : [];
}

// What the program mixes in with it that is not the surfactant: offered beside the mix, never part of it.
const weedAddOns = (rows) => new Set(rows.filter((row) => row.applicationMode === 'spot' && row.role === 'post_emergent_spot' && row.gates?.tankMixWith).map((row) => idOf(row.productId)));

const lineId = (line) => idOf(line.selectionId || line.product.id);

// A block about a product this visit no longer lists (the month's feeding is out of stock, or a city's feeding ban) is not this visit's;
// every other block stays.
const FEEDING_BANS = ['nitrogen_blackout', 'phosphorus_blackout'];
function ownBlocks(blocks, lines, treatment) {
  const listed = new Set(lines.map((line) => idOf(line.product.id)));
  return blocks.filter((block) => (block.productId ? listed.has(idOf(block.productId)) : treatment === 'fertilizer' || !FEEDING_BANS.includes(block.code)));
}

// The month's step as this visit's own: the plan's title, steps and notes are about its feeding and its spots, so only a feeding keeps the
// notes of the month (its nitrogen, its fertilizer safety). The lawn card is built from the visit's lines (lawn-card.js).
const ownProcedure = (procedure, treatment) => procedure && { ...procedure, notes: [], ...(treatment !== 'fertilizer' && { title: null, objective: null, visitNotes: [], steps: [], conditional: [] }) };

/** The visit's product lines for what it sold. `resolved` is resolveVisitProducts' answer; any other visit gets it back unchanged. */
function treatmentLines(oneTimeLawn, resolved) {
  if (!oneTimeLawn) return resolved;
  if (!oneTimeLawn.treatment) return { ...resolved, lines: [], procedure: null, blocks: ownBlocks(resolved.blocks, [], null), note: NO_TREATMENT_NOTE };
  const rows = programRows(resolved.structured);
  if (!rows.length) return resolved;
  const kept = new Set(rows.filter((row) => ROLES[oneTimeLawn.treatment].includes(row.role)).map((row) => idOf(row.productId)));
  const spray = new Set(oneTimeLawn.treatment === 'weed' ? weedSpray(rows) : []);
  const addOns = oneTimeLawn.treatment === 'weed' ? weedAddOns(rows) : new Set();
  // The plan holds herbicides until the turf is known: a held mix stays as the plan left it, never offered as the visit's work.
  const held = resolved.lines.some((line) => line.fieldHold && spray.has(lineId(line)));
  const lines = resolved.lines.filter((line) => !line.bermudaStep && kept.has(lineId(line)))
    // The weed mix is what this visit does, not an option to tick.
    .map((line) => (!held && spray.has(lineId(line)) ? { ...line, role: 'base', selected: true, planOption: false, visitMix: true } : line))
    .map((line) => (!held && !line.visitMix && addOns.has(lineId(line)) ? { ...line, visitAddOn: true } : line));
  return { ...resolved, lines, procedure: ownProcedure(resolved.procedure, oneTimeLawn.treatment), blocks: ownBlocks(resolved.blocks, lines, oneTimeLawn.treatment), bermudaMixingOrder: [], bermudaRequired: [], ...(lines.length ? {} : { note: 'No product for this treatment this month' }) };
}

/**
 * What the job card's mix sheet calls the visit's work: `{ title, note }`, or null on any other visit. Amounts, tank sizes and
 * yearly use are the sheet's own; the title is set only when the visit has a mix of its own.
 */
function treatmentSheet(oneTimeLawn, structured) {
  if (!oneTimeLawn?.treatment) return null;
  const rows = programRows(structured);
  const spray = oneTimeLawn.treatment === 'weed' ? weedSpray(rows) : [];
  const surfactant = rows.some((row) => row.role === 'adjuvant_spot' && spray.includes(idOf(row.productId)));
  return { title: spray.length ? 'Weed mix' : null, note: surfactant ? SURFACTANT_CHECK_NOTE : null };
}

module.exports = { ROLES, treatmentLines, treatmentSheet, NO_TREATMENT_NOTE };
