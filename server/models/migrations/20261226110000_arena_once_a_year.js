/**
 * Arena 50 WDG goes down once a year at 6.2 g per 1,000 sq ft (owner 2026-12-26: "we actually start on 6.2 grams for Arena",
 * "you can only apply Arena once a year", "change the arena rate ... for everything"). It was 0.147 oz (4.2 g), twice, 8 weeks
 * apart. 6.2 g is 0.2203 oz per 1,000 sq ft, 9.6 oz an acre, the low chinch bug rate of the label (EPA 59639-152); a second
 * one in a year would pass the label's 12.8 oz an acre.
 *
 * The saved copies of the old dose, each moved only while it still holds the old value:
 *  1. lawn_protocol_products: every v13 Arena row (rate, and a yearly count of 2 in gates or annual_counter becomes 1) and the
 *     Lawn Insect Spot Treatment row (rate; its counter is 1 in 12 months, with no days apart).
 *  2. products_catalog: Arena's default rate (0.29 oz) and its chinch bug use. Its grub use stays.
 *  3. pricing_config.area_addon_pricing: the spot treatment's material, $1.09 -> $1.63 per 1,000 sq ft (0.2203 oz x $7.42).
 *     No customer price moves: $79/$89/$109 on its own visit, $49/$59/$79 on the same trip, $29/$39/$59 as a further add-on.
 *  4. services.internal_notes of the spot treatment.
 * The recipe files, the yearly cap and the price defaults change in the same PR. Recorded applications are not touched.
 *
 * down() is a documented no-op (a data correction's rollback is never destructive): the audit rows keep each old value.
 */
const { V13_VERSION } = require('./20261005120000_lawn_protocol_v13_staged');

const MIGRATION = '20261226110000_arena_once_a_year';
const ACTOR = 'migration 20261226110000';
const ACTION = 'arena_once_a_year';
const NAMES = ['Arena 50 WDG', 'Arena S.E. 50 WDG Insecticide 2.5 lb. (Florida Only)'];
const SERVICE_KEY = 'area_addon_lawn_insect_spot';
const OLD = { rate: 0.147, catalogRate: 0.29, material: 1.09, site: 'turf_chinch_2ee' };
const NEW = { rate: 0.2203, material: 1.63 };
const CHINCH_USE = {
  site: 'turf_chinch', siteLabel: 'Lawn chinch bugs (4 gal/1k)', serviceLines: ['lawn'], basis: 'per_1000',
  rateMin: 0.2203, rateMax: 0.2938, defaultRate: 0.2203, unit: 'oz', carrierGalPer1000: 4,
  note: '6.2 to 8.3 g per 1,000 sq ft in 4 gal, into the thatch. Once a year. Off blooming plants.',
};
const OLD_NOTE = 'Arena 50 WDG at the Florida 2(ee) rate (sheet on file in Staff documents; the applicator carries it).';
const NEW_NOTE = 'Arena 50 WDG at 6.2 g per 1,000 sq ft, once a year.';

const parsed = (value, empty) => {
  if (typeof value !== 'string') return value || empty;
  try { return JSON.parse(value) || empty; } catch { return empty; }
};
const same = (a, b) => a != null && a !== '' && Number(a) === b;

async function audit(knex, { protocolId = null, type, id, fields, before, after }) {
  await knex('lawn_protocol_audit_log').insert({
    lawn_protocol_id: protocolId, actor_name: ACTOR, entity_type: type, entity_id: id, action: ACTION,
    changed_fields: JSON.stringify(fields), before_snapshot: JSON.stringify(before), after_snapshot: JSON.stringify(after),
    metadata: JSON.stringify({ migration: MIGRATION }),
  });
}

function onceAYear(row) {
  const gates = parsed(row.gates, {});
  const counter = parsed(row.annual_counter, {});
  if (row.window_key === SERVICE_KEY) {
    const { minDaysApart: _apart, ...rest } = counter;
    return { gates, annual_counter: { ...rest, maxApplications: 1 } };
  }
  return {
    gates: same(gates.annualMaxApps, 2) ? { ...gates, annualMaxApps: 1 } : gates,
    annual_counter: same(counter.maxApplications, 2) ? { ...counter, maxApplications: 1 } : counter,
  };
}

async function moveProtocolRows(knex) {
  const rows = await knex('lawn_protocol_products as p')
    .join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id')
    .whereIn('p.product_name', NAMES)
    .where((q) => q.where('l.version', V13_VERSION).orWhere('w.window_key', SERVICE_KEY))
    .select('p.id', 'p.rate_per_1000', 'p.rate_unit', 'p.gates', 'p.annual_counter', 'w.window_key', 'l.id as protocol_id')
    .forUpdate('p');
  for (const row of rows.filter((r) => same(r.rate_per_1000, OLD.rate) && r.rate_unit === 'oz')) {
    const next = onceAYear(row);
    await knex('lawn_protocol_products').where({ id: row.id }).update({
      rate_per_1000: NEW.rate, gates: JSON.stringify(next.gates), annual_counter: JSON.stringify(next.annual_counter), updated_at: knex.fn.now(),
    });
    await audit(knex, {
      protocolId: row.protocol_id, type: 'product', id: row.id, fields: ['rate_per_1000', 'gates', 'annual_counter'],
      before: { rate_per_1000: OLD.rate, gates: parsed(row.gates, {}), annual_counter: parsed(row.annual_counter, {}) },
      after: { rate_per_1000: NEW.rate, ...next },
    });
  }
}

async function moveCatalog(knex) {
  const rows = await knex('products_catalog').where({ name: NAMES[0] }).forUpdate().select('id', 'default_rate_per_1000', 'use_site_rates');
  for (const row of rows) {
    const uses = parsed(row.use_site_rates, null);
    const patch = {};
    if (same(row.default_rate_per_1000, OLD.catalogRate)) patch.default_rate_per_1000 = NEW.rate;
    if (Array.isArray(uses) && uses.some((use) => use?.site === OLD.site && same(use.defaultRate, OLD.rate))) {
      patch.use_site_rates = JSON.stringify(uses.map((use) => (use?.site === OLD.site ? CHINCH_USE : use)));
    }
    if (!Object.keys(patch).length) continue;
    await knex('products_catalog').where({ id: row.id }).update({ ...patch, updated_at: knex.fn.now() });
    await audit(knex, {
      type: 'catalog', id: row.id, fields: Object.keys(patch),
      before: { default_rate_per_1000: row.default_rate_per_1000, use_site_rates: uses }, after: { ...patch, use_site_rates: parsed(patch.use_site_rates, uses) },
    });
  }
}

async function movePrice(knex) {
  const row = await knex('pricing_config').where({ config_key: 'area_addon_pricing' }).forUpdate().first();
  const data = parsed(row?.data, {});
  const item = data.items?.lawn_insect_spot;
  if (!same(item?.materialPer1000, OLD.material)) return;
  const next = { ...data, items: { ...data.items, lawn_insect_spot: { ...item, materialPer1000: NEW.material } } };
  await knex('pricing_config').where({ config_key: 'area_addon_pricing' }).update({ data: JSON.stringify(next), updated_at: knex.fn.now() });
  const reason = 'Arena 50 WDG at 6.2 g per 1,000 sq ft once a year (owner 2026-12-26): Lawn Insect Spot Treatment material $1.09 to $1.63 per 1,000 sq ft; no customer price moves.';
  await knex('pricing_config_audit').insert({
    config_key: 'area_addon_pricing', old_value: JSON.stringify(data), new_value: JSON.stringify(next), changed_by: 'migration:20261226110000', reason,
  });
  await knex('pricing_changelog').insert({
    version_from: 'v4.9', version_to: 'v4.9', changed_by: 'claude-2026-12-26', category: 'cost', summary: reason,
    affected_services: JSON.stringify(['area_addon']),
    before_value: JSON.stringify({ materialPer1000: OLD.material }), after_value: JSON.stringify({ materialPer1000: NEW.material }), rationale: reason,
  });
}

async function moveServiceNote(knex) {
  const row = await knex('services').where({ service_key: SERVICE_KEY }).first('id', 'internal_notes');
  if (!row?.internal_notes?.includes(OLD_NOTE)) return;
  await knex('services').where({ id: row.id }).update({ internal_notes: row.internal_notes.replace(OLD_NOTE, NEW_NOTE) });
}

exports.up = async function up(knex) {
  await moveProtocolRows(knex);
  await moveCatalog(knex);
  await movePrice(knex);
  await moveServiceNote(knex);
};

// Documented no-op: see the header.
exports.down = async function down() {};

Object.assign(exports, { MIGRATION, ACTION, SERVICE_KEY, OLD, NEW, CHINCH_USE });
