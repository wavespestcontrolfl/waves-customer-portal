/**
 * Technicians see these products again (owner 2026-12-27: "no product should be hidden from techs").
 *
 * They were hidden only because nobody had approved them yet: seven from the Diagnose answers, and the two from his order screenshots
 * whose labels were not read. Everything else hidden stays as it is, because its label or Florida's list rules it out for our work
 * (Kontos, Talus, AzProp Select, Elector PSP, the unregistered vinegar and oils, Ferroxx, Mosquito Bits and
 * Avenue South). He is asked about those.
 *
 * Exact active names only. The old value is in audit_log. down() is a no-op: the office may have changed a row by then.
 */
const MIGRATION = '20261227234000_technicians_see_our_products';
const SHOWN = [
  'Kieserite', 'Extinguish Plus', 'PT Wasp-Freeze II', 'PT Alpine Fly Bait', 'CimeXa Insecticide Dust', 'Maxforce Complete Granular Insect Bait',
  'Xonerate 2SC Herbicide', '4X Surfactant + Spray Pattern Indicator', 'DYNOMYCO Mycorrhizae (granular)',
];
const OLD_NOTE = 'Label not read yet. Keep hidden from technicians until its rate is checked.';
const NEW_NOTE = 'Label not read yet: follow the rate on the container.';

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').whereIn('name', SHOWN).where({ active: true, tech_selectable: false }).forUpdate().select('id', 'name', 'label_source_note');
  for (const { id, name, label_source_note: note } of rows) {
    await knex('products_catalog').where({ id }).update({ tech_selectable: true, label_source_note: note === OLD_NOTE ? NEW_NOTE : note, updated_at: knex.fn.now() });
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}:shown`, resource_type: 'products_catalog', resource_id: String(id),
      metadata: { migration: MIGRATION, product: name, before: { tech_selectable: false }, after: { tech_selectable: true } }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};
