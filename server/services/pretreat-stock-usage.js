/**
 * pretreat-stock-usage.js: the termiticide a slab pre-treat used comes off stock (owner 2026-12-29).
 *
 * The visit closes with its Certificate of Compliance (project-completion.js), which records the product, the strength and the
 * gallons of finished solution, never the concentrate. shared/termite-pretreat-rates.json has the concentrate in each gallon at
 * the label's strength, the same numbers the certificate form shows. Another strength is that amount in proportion.
 *
 * It goes through deductProductInventory, the one writer of a visit's stock. An application whose concentrate cannot be worked
 * out (Bora-Care, Trelona, Premise 2, no gallons, an unread strength) takes nothing and lands on Inventory's Missed list.
 */
const logger = require('./logger');
const { products: RATES } = require('../../shared/termite-pretreat-rates.json');

const PROJECT_TYPE = 'pre_treatment_termite_certificate';
const plain = (value) => String(value ?? '').trim().replace(/\s+/g, ' ');

// The one number in "180", "1,180.5 gallons" or "0.060%". Two numbers, or none, is null: "2 passes; 180 gallons" is not 2.
function oneNumber(value) {
  const numbers = plain(value).match(/(\d{1,3}(,\d{3})+|\d+)(\.\d+)?|\.\d+/g) || [];
  const number = numbers.length === 1 ? Number(numbers[0].replace(/,/g, '')) : 0;
  return number > 0 ? number : null;
}

function rateFor(name) {
  const key = plain(name).toLowerCase();
  return RATES[key] || RATES[Object.keys(RATES).find((known) => key.startsWith(`${known} `))] || null;
}

/** The concentrate in fluid ounces of one application of the certificate, or null when it cannot be worked out. */
function concentrateFlOz({ product_name: name, concentration_pct: strength, gallons_applied: applied }) {
  const rate = rateFor(name);
  const gallons = oneNumber(applied);
  if (!(rate?.concentrateOzPerGal > 0) || !gallons) return null;
  // A blank strength is not read as the label's: the certificate cannot be issued without one.
  const percent = oneNumber(strength);
  return percent ? Number((gallons * rate.concentrateOzPerGal * (percent / Number(rate.concentrationPct))).toFixed(4)) : null;
}

function applicationsOf(findings) {
  const extra = Array.isArray(findings.additional_applications) ? findings.additional_applications : [];
  return [findings, ...extra].filter((row) => plain(row?.product_name));
}

// The product by its Inventory name, else the one item whose name starts with it ("Termidor SC 20 oz").
async function stockedProduct(trx, name) {
  const key = plain(name).toLowerCase();
  const rows = await trx('products_catalog').where({ active: true })
    .where((q) => q.whereRaw('lower(trim(name)) = ?', [key]).orWhereRaw('starts_with(lower(name), ?)', [`${key} `])).select('*');
  return rows.find((row) => plain(row.name).toLowerCase() === key) || (rows.length === 1 ? rows[0] : null);
}

function parsed(value) {
  if (typeof value !== 'string') return value || {};
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

/** Takes the certificate's products off stock in the closing transaction, once, and saves what happened on the visit's record. */
async function movePretreatStock(trx, { project, serviceRecord, scheduledService }) {
  if (project.project_type !== PROJECT_TYPE) return [];
  const { deductProductInventory } = require('./complete-scheduled-service');
  // One line a product: the same one applied twice is one use, judged against the visit's ceiling together.
  const uses = new Map();
  for (const application of applicationsOf(parsed(project.findings))) {
    const product = await stockedProduct(trx, application.product_name);
    if (!product) { logger.warn(`[pretreat-stock] project ${project.id}: a product on the certificate is not in Inventory`); continue; }
    const ounces = concentrateFlOz(application);
    const use = uses.get(product.id) || { product, ounces: 0 };
    uses.set(product.id, { product, ounces: ounces === null || use.ounces === null ? null : use.ounces + ounces });
  }
  const moved = [];
  for (const { product, ounces } of uses.values()) {
    if (await trx('product_inventory_movements').where({ product_id: product.id, scheduled_service_id: scheduledService.id, movement_type: 'usage' }).first('id')) continue;
    moved.push(await deductProductInventory(trx, {
      product, productInput: { totalAmount: ounces, amountUnit: 'fl_oz' }, serviceProduct: { id: null }, serviceRecord, scheduledService,
    }));
  }
  if (moved.length) {
    await trx('service_records').where({ id: serviceRecord.id }).update({
      structured_notes: trx.raw("jsonb_set(COALESCE(structured_notes, '{}'::jsonb), '{inventoryDeductions}', COALESCE(structured_notes->'inventoryDeductions', '[]'::jsonb) || ?::jsonb)", [JSON.stringify(moved)]),
    });
  }
  return moved;
}

/** After the commit: the same office alerts as any visit, for stock below zero and for an amount too large to take. Never throws. */
async function alertOffice(conn, { project, scheduledService, serviceRecord }) {
  if (project.project_type !== PROJECT_TYPE) return;
  try {
    const record = await conn('service_records').where({ id: serviceRecord.id }).first();
    await require('./complete-scheduled-service').notifyOfficeOfStockShortfalls({ svc: scheduledService, record, database: conn });
  } catch (err) {
    logger.error(`[pretreat-stock] office alert failed for visit ${scheduledService.id}: ${err.message}`);
  }
}

module.exports = { movePretreatStock, alertOffice, concentrateFlOz };
