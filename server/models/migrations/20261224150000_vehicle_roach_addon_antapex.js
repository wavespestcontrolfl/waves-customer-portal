// The Vehicle Roach Add-On gets Atticus Antapex WSG in the service library, with its card (owner 2026-12-24; protocols.json, cockroach
// visit 5). Gel is optional there now, and the growth regulator left on its own kills no adult roaches.
//
// services.default_products moves only while it holds the list 20261126130000 wrote, checked in the UPDATE's own WHERE, so an admin
// edit wins and a second run changes nothing. The change gets one audit_log event with its before and after values.
//
// The technicians' field rules article told them to use no Antapex on this add-on, and that German roaches require gel and monitors, which
// are optional now (owner 2026-12-24). Each sentence is replaced only where it still stands word for word.
//
// down() is a documented no-op: the row is admin-editable, so the same list may be an admin's own choice by then.
const MIGRATION = '20261224150000_vehicle_roach_addon_antapex';
const SERVICE_KEY = 'vehicle_roach_addon';
const BEFORE = ['Advion Evolution Cockroach Gel Bait', 'Tekko Pro IGR'];
const ARTICLE = 'protocols/pest-cockroach-field-judgment-rules.md';
const SLUG = 'pest-cockroach-field-judgment-rules';
// Old wording -> new.
const RULES = [
  ['On a **Vehicle Roach Add-On** (rider on a home German roach job), use gel bait and Tekko Pro IGR only — NO non-repellent Antapex spray in the vehicle. Light Antapex WSG in cracks/seams is allowed only on a standalone vehicle roach treatment.',
    'A **Vehicle Roach Add-On** (rider on a home German roach job) and a standalone vehicle roach treatment get the same products: light Antapex WSG in cracks/seams and Tekko Pro IGR. Gel bait is optional. Never bait a sprayed surface.'],
  ['and require gel bait, Tekko Pro IGR, non-repellent crack-and-crevice treatment, monitors, and sanitation notes.',
    'and require Tekko Pro IGR, non-repellent crack-and-crevice treatment, and sanitation notes. Gel bait and glue boards are optional.'],
  ['judge Visit 2 by monitor counts and live sightings.', 'judge Visit 2 by live sightings, and by glue board counts where placed.'],
];
const AFTER = ['Atticus Antapex WSG', ...BEFORE];

async function fixArticle(knex) {
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  let changed = 0;
  for (const [before, after] of RULES) {
    changed += await knex('knowledge_base').where({ path: ARTICLE }).whereRaw('strpos(content, ?) > 0', [before])
      .update({ content: knex.raw('replace(content, ?, ?)', [before, after]), updated_at: knex.fn.now() });
  }
  // The search copy is built from the text again, as the seed does.
  if (changed && await knex.schema.hasTable('knowledge_embeddings')) await knex('knowledge_embeddings').where({ source: 'kb', source_id: SLUG }).del();
  console.log(`[${MIGRATION}] ${changed} article rule(s) changed`);
}

exports.up = async function up(knex) {
  await fixArticle(knex);
  for (const table of ['services', 'products_catalog', 'audit_log']) if (!(await knex.schema.hasTable(table))) return;
  const antapex = await knex('products_catalog').where({ name: AFTER[0], active: true }).select('id');
  if (antapex.length !== 1) {
    console.log(`[${MIGRATION}] ${antapex.length} active "${AFTER[0]}" rows, need one: nothing changed`);
    return;
  }
  const changed = await knex('services').where({ service_key: SERVICE_KEY }).whereRaw('default_products::jsonb = ?::jsonb', [JSON.stringify(BEFORE)])
    .update({ default_products: JSON.stringify(AFTER), updated_at: knex.fn.now() }).returning('id');
  const { recordAuditEvent } = require('../../services/audit-log');
  for (const { id } of changed) {
    await recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'services', resource_id: String(id),
      metadata: { migration: MIGRATION, service_key: SERVICE_KEY, before: BEFORE, after: AFTER }, critical: true, trx: knex,
    });
  }
  console.log(`[${MIGRATION}] ${changed.length} service list(s) changed`);
};

exports.down = async function down() {};

exports._test = { SERVICE_KEY, BEFORE, AFTER, ARTICLE, RULES };
