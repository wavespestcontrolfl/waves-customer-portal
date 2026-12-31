/**
 * Products tagged for the service they are used on (owner 2026-12-30: "only the products that would be attributed to the services
 * themselves. Like some of those are tree and shrub"). 20261006130000 tagged every insecticide without a tag "pest", so ornamental,
 * mosquito, termite and lawn products stood among the pest sheet's cards.
 *
 * - Conserve, Safari and Mainspring also carry "palm": each has one catalog rate per 1,000 sq ft with no reviewed use, and a single tag
 *   would make that the Tree & Shrub default (product-use-rates.js). With two tags the calculator says to check the label.
 * - Crossfire (bed bugs) has no service line of its own: it stays untagged, and a bed bug visit still opens with it from its protocol.
 * - The pest products that had no tag get "pest": the pest cards no longer take an untagged product (client/src/lib/pest-product-tabs.js).
 *
 * Each tag is written only over the exact value read from production on 2026-12-30; anything else is an office edit, left and logged. One
 * audit_log row per record written. No rate changes. Down is a documented no-op (waves-db): the audit rows keep every before value.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261231120000_product_service_tags';
const move = (before, after, names) => names.map((name) => ({ name, before, after }));
const CHANGES = [
  ...move(['pest'], ['tree_shrub', 'palm'], ['Conserve SC', 'Safari 20 SG', 'Mainspring GNL Insecticide']),
  ...move(['pest'], ['tree_shrub'], [
    'Kontos Insecticide/Miticide', 'Arborjet Ima-Jet 10', 'Arborjet Ima-Jet Systemic Insecticide',
    'Arborjet Tree-Age G-4 Injectable Insecticide', 'ArborJet Tree-Age R10 Insecticide', 'Avid Insecticide',
    'Azatin O Biological Insecticide', 'DiPel PRO DF Biological Insecticide', 'Distance IGR', 'Floramite Miticide 1 qt', 'Forbid 4F',
    'Hexygon IQ Miticide', 'M-Pede Insecticidal Soap', 'TriStar 8.5 SL Insecticide', 'TriTek Spray Oil Emulsion (OMRI)', 'Zylam Insecticide',
  ]),
  ...move(null, ['tree_shrub'], ['General Hydroponics AzaMax (azadirachtin 1.2%)']),
  ...move(['pest', 'lawn'], ['lawn'], ['ALOFT LC G INSECTICIDE']),
  ...move(['pest'], ['termite'], ['Tim-bor Professional Insecticide and Fungicide']),
  ...move(null, ['rodent'], ['Tomcat Bait Chunx with Bromethalin']),
  ...move(['pest'], ['mosquito'], ['Altosid 30 Day Briquets']),
  ...move(null, ['mosquito'], ['Summit Mosquito Bits']),
  ...move(null, ['pest'], [
    'Syngenta Archer Insect Growth Regulator', 'CimeXa Insecticide Dust', 'Extinguish Plus', 'Maxforce Complete Granular Insect Bait',
    'PT Alpine Fly Bait', 'PT Wasp-Freeze II',
  ]),
];

async function retag(knex, { name, before, after }) {
  const query = knex('products_catalog').where({ name });
  const rows = await (before ? query.whereRaw('service_lines = ?::jsonb', [JSON.stringify(before)]) : query.whereNull('service_lines'))
    .update({ service_lines: JSON.stringify(after), updated_at: knex.fn.now() }).returning('id');
  if (!rows.length) console.warn(`[${MIGRATION}] ${name}: service_lines is not the value read on 2026-12-30, left as it is`);
  for (const { id } of rows) {
    await recordAuditEvent({
      actor_type: 'system', // audit_log.actor_id is a uuid column: the migration names itself in action + metadata.
      action: `migration:${MIGRATION}`,
      resource_type: 'products_catalog',
      resource_id: String(id),
      metadata: { migration: MIGRATION, product: name, before: { service_lines: before }, after: { service_lines: after } },
      critical: true,
      trx: knex,
    });
  }
}

exports.CHANGES = CHANGES;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  if (!(await knex.schema.hasColumn('products_catalog', 'service_lines'))) return;
  for (const change of CHANGES) await retag(knex, change);
};

// Documented no-op: see the header.
exports.down = async function down() {};
