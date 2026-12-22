import { formatMeasuredRange } from "./mix-amount";
import { SPRAYERS } from "./protocol-mix-amounts";

// What to put down for each product on a visit card, read from the visit's own published protocol rows
// (card.protocol, services/job-card.js). A rate per gallon is multiplied for each tank the row allows; a granular,
// per-plant or per-area dose shows as written. Nothing here is estimated: no row, no rate.

const TANK_GALLONS = { bg: 1, flowzone: 4, rig: 110, ...Object.fromEntries(SPRAYERS.map((s) => [s.key, s.gallons])) };

const rowsOf = (procedure) => procedure?.fieldGuide?.mixRates || procedure?.mixRates || [];

// An add-on's product reads its own service's rows, never the main service's.
function rowsForProduct(protocol, product) {
  const procedures = product.addOnKey
    ? (protocol?.addons || []).filter((addon) => !product.source || addon.name === product.source).map((addon) => addon.procedure)
    : [protocol?.procedure];
  return procedures.flatMap((procedure) => rowsOf(procedure).map((row) => ({ row, procedure })))
    .filter(({ row }) => row.productId != null && String(row.productId) === String(product.id));
}

// The guide's short form of a product's only dose ("0.75 lb / 100 sq ft beds"); the full wording is in the details.
// A short form with no number in it ("Dose by plant size") is not a rate: the row's own dose shows instead.
export const shortRate = (summary, dose) => (/\d/.test(summary || "") ? summary : dose || summary || null);

function shortDose({ row, procedure }, only) {
  const guide = only && Object.values(procedure?.fieldGuide?.products || {}).find((item) => item.name === row.product);
  return shortRate(guide?.summary, row.dose);
}

// A product the visit's plan has sized, or one with its own governed label rate, has its number already: no second one.
export function visitProductRates(protocol, product) {
  if (product.planned?.amount != null || product.governed) return [];
  const found = rowsForProduct(protocol, product);
  return found.map((item) => {
    const { row } = item;
    const { amount, amountMax, unit } = row.perGallon || {};
    const tanks = amount > 0 && unit ? (row.sprayers || []).filter((key) => TANK_GALLONS[key]).map((key) => {
      const gallons = TANK_GALLONS[key];
      return `${formatMeasuredRange(amount * gallons, amountMax > amount ? amountMax * gallons : null, unit, { truckMeasures: true })} in ${gallons} gal`;
    }) : [];
    const amounts = tanks.length ? tanks : [shortDose(item, found.length === 1)].filter(Boolean);
    return {
      where: row.where || null,
      amounts,
      detail: [row.dose, row.sprayVolume, row.note, row.limit].filter((text) => text && !amounts.includes(text)).join(" "),
      warning: row.labelRateMissing ? "Label rate not on file" : row.labelWarning || null,
    };
  });
}

// The open visit's products and rates, sent with each question so Waves AI answers from the card on screen.
// `pending`: the card is being read again, so its amounts belong to the old selection and none is sent.
export function visitProtocolForAsk(card, pending = false) {
  if (pending || !card?.enabled) return null;
  return {
    program: card.protocol?.procedure?.name || card.strip?.program || null,
    month: card.visit?.month || null,
    products: (card.products || []).map((product) => ({
      product: product.name,
      if_needed: Boolean(product.conditional),
      planned_amount: product.planned ? formatMeasuredRange(product.planned.amount, null, product.planned.unit) : undefined,
      rates: visitProductRates(card.protocol, product),
      label_rate: product.governed?.rate,
      warnings: [product.amountNote, product.verdict !== "ok" && product.verdictReason].filter(Boolean),
    })),
  };
}
