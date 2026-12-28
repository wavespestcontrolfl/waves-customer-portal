'use strict';

/**
 * What past work said to buy and nobody bought (owner 2026-12-28: "see what we still need to buy", then item by item).
 *
 * - `yes`: the owner wants it. The rest starts under Deciding.
 * - Prices are what was quoted in November and December 2026, for one. Where a quote was a range, it is in the words and no price is written.
 * - The last five were low when past work counted them. Their stock was not read again, so they start under Deciding too.
 *
 * Each line has its own fixed client_id, so a second run adds nothing. A name already open on the list is logged and left alone.
 * Nothing is bought and nobody is told. down() is a no-op: a line can hold an answer or edits by then.
 */
const MIGRATION = '20261228100100_buy_list_from_past_work';

const EQUIPMENT = [
  { yes: true, name: 'Ford F-150 XL, 8 ft bed', price: 37290, reason: 'For Matt. Base price before delivery. Suggested: 5.0L V8, 2WD, tow package, door sticker of at least 2,050 lb.' },
  { yes: true, name: 'B&G N124-S sprayer, 1 gal, 9 in', price: 347.36, reason: 'For Matt. November price at Solutions, delivered, no returns.' },
  { yes: true, name: 'Spill kit', quantity: 2, reason: 'One for each truck was suggested. No model picked.' },
  { name: 'Gregson-Clark V-100 ST spray rig, 100 gal', price: 5682, reason: 'For Matt’s F-150. Shipping is extra.' },
  { name: 'LESCO 80 lb broadcast spreader', reason: 'For Matt. About $700 to $780.' },
  { name: 'Romotech water tank, 50 gal', price: 259.99, reason: 'Picked for the Maverick. Check it against the F-150 first.' },
  { name: 'Kuat Pivot V2 swing away, passenger side', price: 497.99, reason: 'Picked for the Maverick. Measure on the F-150 first.' },
  { name: 'Low-pressure tip for the LESCO MAG1 gun', reason: 'For termite pre-treats: under 25 PSI at about 4 gpm. Ask the sprayer dealer which one fits.' },
  { name: 'Locking, leakproof chemical box', reason: 'For Matt’s truck.' },
  { name: 'Fire extinguisher, 2.5 lb', reason: 'For Matt’s truck.' },
  { name: 'Eyewash', reason: 'For Matt’s truck.' },
  { name: 'Half-mask respirator with OV/P100 filters', reason: 'For Matt. Size it at the fit test.' },
  { name: 'Telescoping ladder, 12.5 ft', reason: 'For Matt.' },
  { name: 'First aid kit', reason: 'For Matt’s truck.' },
  { name: 'Rain jacket', reason: 'For Matt.' },
];
const PRODUCTS = [
  { yes: true, name: 'WDO inspection notice stickers, roll, 5.45 x 4 in', reason: 'Get the wording checked first. No printer or quantity picked.' },
  { yes: true, name: 'Red Kap PT2L pants, charcoal, 36x34 and 38x34', quantity: 2, price: 45.99, reason: 'Technician pants to try on. Keep one pair, return the rest.' },
  { yes: true, name: 'BRUNT Costello pants, charcoal, 36x34', price: 69.99, reason: 'Technician pants to try on. Keep one pair, return the rest.' },
  { yes: true, name: 'Van 1 yard signs with stakes, first 1,000', reason: 'Turf Signs $892 to $1,159, or Blackburn about $951. Current kits last until early February.' },
  { name: 'Barrier laminate gloves', reason: 'Some labels call for them, TriTek and Distance among them.' },
  { name: 'Nitrile gloves, 14 mil', reason: 'Some labels call for them, Bora-Care and TriStar among them.' },
  { name: 'Galvanized hardware cloth, 19 gauge, 1/4 in', reason: 'Rodent exclusion. Heavier than the roll we have.' },
  { name: 'Stainless screws for rodent exclusion', reason: 'Check the ones we have with a magnet first.' },
  { name: 'Stainless steel fill mesh', reason: 'Rodent exclusion. Plain steel wool rusts.' },
  { name: 'OSI Quad Max exterior sealant', reason: 'Rodent exclusion. It can be painted; the silicone we have cannot.' },
  { name: 'Business cards, 500', price: 44.06, reason: 'November price at GotPrint.' },
  { name: 'Door hangers, 500', price: 140.75, reason: 'November price at GotPrint. Pick a design first.' },
  { name: 'Technician badge', price: 22.39, reason: 'November price at IDCreator. Shipping is extra.' },
  { name: 'Termite notice stickers, 5.5 x 4 in', reason: 'Sticker Mule: 50 for about $85, 100 for about $117.' },
  { name: 'EVO Express bait stations', reason: 'Low when last counted: 1 left.' },
  { name: 'Trelona ATBS bait stations', reason: 'Low when last counted: 11 left.' },
  { name: 'Advance termite inspection cartridges', reason: 'Low when last counted: 1 left.' },
  { name: 'Advion ant gel', reason: 'Low when last counted: 1 tube left.' },
  { name: 'Swan 70% isopropyl alcohol', reason: 'Low when last counted: about 4 fl oz left.' },
];
const LINES = [...EQUIPMENT.map((line) => ({ kind: 'equipment', ...line })), ...PRODUCTS.map((line) => ({ kind: 'product', ...line }))];
const clientId = (index) => `20261228-1001-4000-8000-${String(index + 1).padStart(12, '0')}`;

exports.up = async function up(knex) {
  for (const table of ['item_asks', 'technicians', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const owner = await knex('technicians').where({ role: 'admin', active: true }).orderBy('created_at').first('id', 'name');
  if (!owner) {
    console.warn(`[${MIGRATION}] no active admin login, nothing loaded`);
    return;
  }
  const added = [];
  for (const [index, { kind, name, yes = false, quantity = 1, price, reason }] of LINES.entries()) {
    if (await knex('item_asks').where({ status: 'open' }).whereRaw('lower(name) = lower(?)', [name]).first('id')) {
      console.log(`[${MIGRATION}] ${name}: already on the list`);
      continue;
    }
    const [row] = await knex('item_asks').insert({
      technician_id: owner.id, technician_name: owner.name, client_id: clientId(index), kind, name, quantity, reason,
      price_cents: price === undefined ? null : Math.round(price * 100), deciding: !yes,
      created_at: knex.raw("now() - ? * interval '1 second'", [index]), // the list is newest first: this keeps the order above
    }).onConflict('client_id').ignore().returning('id');
    if (row) added.push(row.id);
  }
  if (!added.length) return;
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: 'item_asks', resource_id: null,
    metadata: { migration: MIGRATION, ids: added }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
