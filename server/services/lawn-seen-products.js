/**
 * What the lawn program uses for what a technician sees on a lawn, with no visit (Diagnose on SOPs, owner 2026-12-26: "it should show
 * exactly what the lawn needs based on our protocols"). It is this month's "only if you see it" lines of the program, each with its
 * staged rate, slider steps, notes and warnings, in the shape a visit's own card has them (lawn-dose-plan.js), so one mix sheet shows
 * both. Every rate is the program's: nothing here comes from a photo. Yearly limits need a property, so they stay on the visit.
 */
const db = require('../models/db');
const { etParts } = require('../utils/datetime-et');
const { withGrassNotes } = require('../config/grass-notes');
const { lawnProtocols } = require('./lawn-program');
const { lawnDoseForCard } = require('./lawn-dose-plan');
const { spreaderForLine } = require('./spreader-settings');
const { isTankMixable } = require('./job-card');
const { getProducts, parseProtocolLines, resolveProtocolItems, loadV13RowsForMonth, v13ItemFields } = require('./waveguard-plan-engine');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const GRASSES = ['st_augustine', 'bermuda', 'zoysia'];

function cardOf({ raw, product }, row, monthNumber) {
  // Read as a spot, whatever it is on a visit: with no lawn there is no whole-lawn amount, only the rate.
  const { spot: planSpot, gateNotes } = v13ItemFields({ row, state: 'spot' }, { monthNumber }, product);
  const line = { raw, product, planSpot, gateNotes };
  return {
    id: product.id,
    name: product.name,
    line: raw,
    conditional: true,
    ...lawnDoseForCard({ isLawn: true }, line, isTankMixable),
    spreader: isTankMixable(product) ? null : spreaderForLine({ productName: product.name, raw, rate: planSpot.ratePer1000, rateUnit: planSpot.rateUnit }),
    amountNote: product.label_verified_at ? null : 'Label rate not yet verified',
  };
}

/** { grass, month, products }; null for a grass the program does not have. */
async function lawnSeenProducts(grass = GRASSES[0], { conn = db, now = new Date() } = {}) {
  const program = GRASSES.includes(grass) ? lawnProtocols()[grass] : null;
  if (!program) return null;
  const monthNumber = etParts(now).month;
  const month = MONTHS[monthNumber - 1];
  const visit = program.visits.find((one) => one.month === month);
  const exactName = program.exact_catalog_names === true;
  const lines = [...parseProtocolLines(visit.primary, 'base', { exactName }), ...parseProtocolLines(visit.secondary, 'conditional', { exactName })];
  const [catalog, rows] = await Promise.all([
    getProducts(conn, { strict: true }),
    loadV13RowsForMonth(conn, grass, month),
  ]);
  const products = resolveProtocolItems(lines, catalog, {})
    .filter(({ product, selected }) => product && !selected && rows.get(String(product.id)))
    .map((item) => cardOf(item, rows.get(String(item.product.id)), monthNumber));
  // A product on two lines is one row at its first line's rate, as on the visit's card.
  const once = products.filter(({ id }, i) => products.findIndex((other) => other.id === id) === i);
  return { grass, month, products: withGrassNotes(once, { grassType: grass }) };
}

module.exports = { lawnSeenProducts };
