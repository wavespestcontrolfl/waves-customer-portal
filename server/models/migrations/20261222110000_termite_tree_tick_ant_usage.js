/**
 * Owner 2026-12-22: the Product usage page must match the current protocols (server/config/protocols.json). After 20261222060000:
 *   Termite Foam Drill and Termite Wood Treatment: removed, copies of Foam Drill Treatment and Bora-Care Treatment.
 *   Termite Bait: one Trelona station row; the older "Trelona ATBS" product row goes.
 *   Liquid Termite Perimeter: Termidor SC at 0.8 fl oz per gal, 4 gal per 10 linear ft, 1 ft deep. A 2,000 sq ft home is about
 *     200 ft around: 64 fl oz, 32 per 1,000 sq ft of home. The readers know the home's size, not its perimeter.
 *   Pre-Slab Termidor: 1 gal per 10 sq ft at 0.8 fl oz per gal: 80 fl oz per 1,000 sq ft of slab. The old row was under label rate.
 *   Tree & Shrub: what every plan gets, averaged over the 6-visit plan because the readers count a list on every visit: Snapshot
 *     3.45 lb per 1,000 sq ft of bed on 4 of 6 visits; the palm feedings (chart: 4.9 lb for 400 sq ft of canopy) 8-0-12 on 2 and
 *     0-0-16 on 1. Products used only on a finding (13-0-13, Mainspring, oils and the like) are left out.
 *   Tick Control (new): a 4-gal tank over 4,000 sq ft, Crosscheck and Tekko Pro at 1 fl oz per gal each.
 *   Ant Service (empty since 20261025031500): Antapex 10 g in 1 gal, and Advion ant gel, 10 spots of 0.5 g.
 *
 * Cost list only: no customer price reads this table. A type changes only while every row, its note included, is one a migration
 * wrote, so an office edit stays; a type that is kept is logged. A type whose product has no single active row is also kept.
 * down() is a documented no-op: the rows are office-editable. The audit_log events hold every row from before.
 */
const TAG = 'migration:20261222110000';
const LOG = '[20261222110000]';
const TERMIDOR = 'Termidor SC';
const STATION = 'Trelona ATBS Bait Station';
const STATION_NOTE = 'Loaded station (2 cartridges included) — 1 per 15 linear ft perimeter (Trelona label default; engine spacingFt). Replacement cartridges are costed per station by the pricing engine, not here.';

// `from` rows are [amount, unit, amount per 1,000 sq ft, main product, note], whatever the product: the catalog renamed some.
// `to` rows put the product first. `copyOf` is the list that must still exist before its copy goes.
const CHANGES = [
  {
    serviceType: 'Termite Foam Drill', copyOf: 'Foam Drill Treatment', to: [],
    from: [[1, 'can', null, true, 'Localized foam drill or void treatment; not a whole-structure protection proxy.']],
  },
  {
    serviceType: 'Termite Wood Treatment', copyOf: 'Bora-Care Treatment', to: [],
    from: [[1, 'gal', 3.64, true, 'Bora-Care accessible wood treatment; cost scales by treatable sqft.']],
  },
  {
    serviceType: 'Termite Bait', from: [[1, 'station', null, true, STATION_NOTE]],
    to: [[STATION, 1, 'station', null, true, STATION_NOTE]],
  },
  {
    serviceType: 'Liquid Termite Perimeter',
    from: [[1, 'bottle', 0.8, true, 'Liquid perimeter/trench-and-rod COGS proxy; final volume must follow label and diagram.']],
    to: [[TERMIDOR, 64, 'fl_oz', 32, true, '2,000 sq ft home, about 200 ft around: 4 gal per 10 ft, 1 ft deep, 0.8 fl oz per gallon']],
  },
  {
    serviceType: 'Pre-Slab Termidor',
    from: [[1, 'bottle', 0.8, true, 'Pre-construction soil treatment — $152.10/78oz bottle, 1250 sqft coverage']],
    to: [[TERMIDOR, 80, 'fl_oz', 80, true, 'Per 1,000 sq ft of slab: 1 gal per 10 sq ft, 0.8 fl oz per gallon. Footers are extra']],
  },
  {
    serviceType: 'Tree & Shrub',
    from: [
      [1, 'oz', null, true, 'Systemic insecticide — root drench for scale/whitefly'],
      [3, 'lb', 3, false, 'Granular fungicide for ornamental beds'],
      [2, 'oz', null, false, 'Systemic drench — palms and ornamentals'],
      [1, 'oz', null, false, 'Contact insecticide — mites, caterpillars'],
    ],
    to: [
      ['Snapshot 2.5TG', 4.6, 'lb', 2.3, true, 'Average per visit, 2,000 sq ft of beds: 3.45 lb per 1,000 sq ft on 4 of 6 visits'],
      ['LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', 1.6, 'lb', null, false, 'Average per visit, 400 sq ft of palm canopy: 4.9 lb on 2 of 6 visits'],
      ['LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer (#510513)', 0.8, 'lb', null, false, 'Average per visit, 400 sq ft of palm canopy: 4.9 lb on 1 of 6 visits (summer)'],
    ],
  },
  {
    serviceType: 'Tick Control', from: [],
    to: [
      ['LESCO Crosscheck Plus', 4, 'fl_oz', null, true, '4-gal tank over 4,000 sq ft: 1 fl oz per gallon'],
      ['Tekko Pro IGR', 4, 'fl_oz', null, false, 'Same tank as the Crosscheck: 1 fl oz per gallon'],
    ],
  },
  {
    serviceType: 'Ant Service',
    from: [[0.5, 'oz', null, true, 'Trail-focused bait/non-repellent protocol; avoid repellent spray on active trails.']],
    to: [
      ['Atticus Antapex WSG', 10, 'g', null, true, 'Trails and entry points: 1 gal, 10 g per gallon'],
      ['Advion Ant Bait Gel', 5, 'g', null, false, 'About 10 spots of 0.5 g along active trails'],
    ],
  },
];

const num = (value) => (value == null ? null : Number(value));
const shape = (r) => JSON.stringify([num(r.usage_amount), r.usage_unit, num(r.usage_per_1000sf), r.is_primary === true, r.notes]);

const read = (knex, serviceType) => knex('service_product_usage as spu')
  .join('products_catalog as pc', 'pc.id', 'spu.product_id')
  .where('spu.service_type', serviceType)
  .select('spu.*', 'pc.name');

// name -> id of each product's one active row, or null when a name has none or several.
async function activeProducts(knex, names) {
  const rows = await knex('products_catalog').whereIn('name', names).where({ active: true }).select('id', 'name');
  const ids = new Map(rows.map((r) => [r.name, r.id]));
  return rows.length === names.length && ids.size === names.length ? ids : null;
}

// Why the list must stay as it is, or null when it may change.
async function reasonToKeep(knex, { from, to, copyOf }, before, products) {
  const written = new Set(from.map((row) => JSON.stringify(row)));
  if (!before.every((row) => written.has(shape(row)))) return 'not the list a migration wrote';
  if (!products) return 'not exactly one active row for each product';
  if (!to.length && !before.length) return 'already gone';
  if (copyOf && !(await read(knex, copyOf)).length) return `${copyOf} has no list`;
  return null;
}

async function change(knex, item) {
  const { serviceType, to } = item;
  const before = await read(knex, serviceType);
  const products = await activeProducts(knex, to.map(([name]) => name));
  const reason = await reasonToKeep(knex, item, before, products);
  if (reason) {
    console.log(`${LOG} ${serviceType}: ${reason}, kept`);
    return;
  }
  if (before.length) await knex('service_product_usage').whereIn('id', before.map((r) => r.id)).del();
  if (to.length) {
    await knex('service_product_usage').insert(to.map(([name, amount, unit, per1000, primary, notes]) => ({
      service_type: serviceType, product_id: products.get(name), usage_amount: amount, usage_unit: unit,
      usage_per_1000sf: per1000, is_primary: primary, notes,
    })));
  }
  const after = await read(knex, serviceType);
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:usage`, resource_type: 'service_product_usage', resource_id: String((after[0] || before[0]).id),
    metadata: { service_type: serviceType, before, after }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  for (const item of CHANGES) await change(knex, item);
};

// Documented no-op: see the header.
exports.down = async function down() {};
