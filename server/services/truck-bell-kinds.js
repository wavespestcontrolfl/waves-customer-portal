'use strict';

/**
 * The two self-clearing bells about stock on trucks (owner 2026-12-30), in the format of attention-bell-kinds.js: stock that
 * came in with no truck named, and trucks that do not add up to the company total (truck-split.js). None with one truck.
 */

const db = require('../models/db');
const { fitAction } = require('./admin-alert-names');
// Loaded when the bells run: payments load this file for their own bells and must not load the truck screens with it.
const truckSplit = () => require('./truck-split');
const truckLimits = () => require('./truck-limits');

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const amount = (n, unit) => `${Number(Number(n).toFixed(2))} ${String(unit || '').replace(/_/g, ' ')}`.trim();
const linkOf = (productId, name) => `/admin/inventory?tab=products&search=${encodeURIComponent(name)}&productId=${productId}`;

function item({ id, productId, name, templates, why, doneWhen }) {
  const area = 'Inventory';
  return {
    id: String(id), metadata: { productId },
    spec: { area, severity: 'needs-you', who: 'person', action: fitAction(area, name, templates), why, link: linkOf(productId, name), subject: { type: 'check', id: String(id) }, doneWhen },
  };
}

async function loadUnnamed() {
  const split = await truckSplit().splitTrucks(db);
  const rows = split ? await truckSplit().unnamedRestocks(db, split) : [];
  return rows.map((row) => item({
    id: row.id, productId: row.product_id, name: row.name, templates: [(name) => `which truck got ${name}?`],
    why: `${amount(row.quantity, row.unit)} came in with no truck named.`, doneWhen: 'truck_named',
  }));
}

// Why a product needs a truck counted, or null. A company total below zero has its own alert.
function whyCount(product, split) {
  if (!split) return null;
  const { difference, trucks } = split;
  if (difference) return `The trucks add up to ${amount(Math.abs(difference), product.inventory_unit)} ${difference > 0 ? 'less' : 'more'} than the total.`;
  const wrong = Number(product.inventory_on_hand) >= 0 && trucks.find((truck) => truck.countIt);
  if (!wrong) return null;
  return wrong.raw == null ? `${wrong.name}'s truck was counted in another unit.` : `${wrong.name} used more than that truck held.`;
}

/** For the stock-low: kind (attention-bell-kinds.js): each truck that is low, unless the product is low for the company already. */
async function loadLowTrucks(alreadyLow) {
  if (!await truckSplit().splitTrucks(db)) return [];
  await require('./procurement/stock-outlook').stockOutlookOnceRead(); // a bell must not close because the visits were not read yet
  return (await truckLimits().lowTrucks()).filter(({ product }) => !alreadyLow.has(product.id)).map(({ product, truck }) => item({
    id: `${product.id}:${truck.technicianId}`, productId: product.id, name: product.name, templates: [(name) => `${truck.name}'s truck is low on ${name}`],
    why: `${amount(truck.amount, product.inventory_unit)} left, low at ${amount(truck.lowAt, product.inventory_unit)}.`, doneWhen: 'restocked',
  }));
}

async function loadDifferences() {
  const products = await db('products_catalog').where('active', true).select('id', 'name', 'inventory_unit', 'inventory_on_hand');
  const splits = await truckSplit().splitOf(products);
  return products.map((product) => ({ product, why: whyCount(product, splits.get(product.id)) })).filter(({ why }) => why)
    .map(({ product, why }) => item({
      id: product.id, productId: product.id, name: product.name, templates: [(name) => `count ${name} on a truck`],
      why, doneWhen: 'trucks_add_up',
    }));
}

const TRUCK_KINDS = [
  { prefix: 'truck-restock:', category: 'inventory', load: loadUnnamed, backlog: true, done: 'A truck was picked',
    group: { area: 'Inventory', action: (n) => `pick a truck for ${plural(n, 'more restock', 'more restocks')}`, link: '/admin/inventory?tab=products' } },
  { prefix: 'truck-count:', category: 'inventory', load: loadDifferences, backlog: true, done: 'The trucks add up again',
    group: { area: 'Inventory', action: (n) => `count ${plural(n, 'more product', 'more products')} on the trucks`, link: '/admin/inventory?tab=products' } },
];

module.exports = { TRUCK_KINDS, loadLowTrucks };
