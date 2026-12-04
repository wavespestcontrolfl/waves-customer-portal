// Follow-up refinement to 20261203211000_catalog_ppe_and_fertilizer_docs (frozen on push):
//   - Distance IGR (59639-96): explicitly specify chem-res headgear for overhead exposure
//   - Taurus SC (53883-279) & Termidor SC (7969-210): specify N/R/P/HE particulate respirator filtration
//   - Sequestar 6% Fe EDDHA: include SDS Section 8 respiratory equipment when ventilation is insufficient
//
// Guards:
//   - Requires audit_log table before updating products_catalog.
//   - Active rows only; non-EPA registration filter on Sequestar.
//   - Updates only rows still holding the exact 20261203211000 value (preserves owner edits).
//   - All ppe_text values <= 118 chars (job-card.js truncates at 120).

const crypto = require('crypto');

const MIGRATION = '20261203212000_ppe_refine';
const ACTION_PREFIX = `migration:${MIGRATION}`;
const NON_EPA_REG_VALUES = ['', 'N/A', 'n/a', 'None', 'NONE', 'Exempt', 'EXEMPT', 'FIFRA 25(b)'];

const REFINEMENTS = [
  {
    where: { epa_reg_number: '59639-96' },
    nonEpaOnly: false,
    oldPpe: 'Long sleeves/pants; chem-resistant gloves/footwear+socks; chem-resistant apron (mix/load/clean) & overhead headgear.',
    newPpe: 'Long sleeves/pants; chem-res gloves/footwear+socks, chem-res apron (mix/load/clean), chem-res overhead headgear.',
  },
  {
    where: { epa_reg_number: '53883-279' },
    nonEpaOnly: false,
    oldPpe: 'Long sleeves/pants, shoes/socks, waterproof gloves; eyewear (rodding/sub-slab/unvented), NIOSH respirator (unvented).',
    newPpe: 'Long sleeves/pants, shoes/socks, waterproof gloves; eyewear (rodding/sub-slab/unvented), N/R/P/HE respirator unvented.',
  },
  {
    where: { epa_reg_number: '7969-210' },
    nonEpaOnly: false,
    oldPpe: 'Long sleeves/pants, shoes/socks, waterproof gloves; eyewear (rodding/sub-slab/unvented), NIOSH respirator (unvented).',
    newPpe: 'Long sleeves/pants, shoes/socks, waterproof gloves; eyewear (rodding/sub-slab/unvented), N/R/P/HE respirator unvented.',
  },
  {
    where: { name: 'Sequestar 6% Fe EDDHA Soluble Micronutrient' },
    nonEpaOnly: true,
    oldPpe: 'Protective eyewear with side shields (or goggles), chemical-resistant gloves, protective clothing (per SDS).',
    newPpe: 'Eyewear with side shields/goggles, chem-resistant gloves/clothing; respiratory gear if poorly ventilated (per SDS).',
  },
];

async function logChange(knex, runId, step, productId, metadata) {
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action: `${ACTION_PREFIX}:${step}`,
    resource_type: 'products_catalog',
    resource_id: String(productId),
    metadata: { migration: MIGRATION, run_id: runId, ...metadata },
    critical: true,
    trx: knex,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog'))) return;
  if (!(await knex.schema.hasTable('audit_log'))) {
    throw new Error(`[${MIGRATION}] audit_log table is required before refining products_catalog PPE`);
  }
  if (!(await knex.schema.hasColumn('products_catalog', 'ppe_text'))) return;
  const hasActive = await knex.schema.hasColumn('products_catalog', 'active');
  const hasEpa = await knex.schema.hasColumn('products_catalog', 'epa_reg_number');
  const runId = crypto.randomUUID();

  for (const item of REFINEMENTS) {
    const query = knex('products_catalog').where({ ...item.where, ppe_text: item.oldPpe });
    if (hasActive) query.where({ active: true });
    if (item.nonEpaOnly && hasEpa) {
      query.where(function nonEpaFilter() {
        this.whereNull('epa_reg_number').orWhereIn('epa_reg_number', NON_EPA_REG_VALUES);
      });
    }
    const rows = await query.update({ ppe_text: item.newPpe, updated_at: knex.fn.now() }).returning('id');
    for (const row of rows) {
      await logChange(knex, runId, 'ppe', row?.id ?? row, { old_ppe: item.oldPpe, new_ppe: item.newPpe });
    }
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  const allLogs = await knex('audit_log')
    .where('action', 'like', `${ACTION_PREFIX}:%`)
    .orderBy('created_at', 'desc');
  if (!allLogs.length) return;
  const parse = (m) => (typeof m === 'string' ? JSON.parse(m) : m) || {};
  const reverted = new Set(allLogs.filter((r) => r.action === `${ACTION_PREFIX}:down`).map((r) => parse(r.metadata).run_id));
  const activeLogs = allLogs.filter((r) => r.action !== `${ACTION_PREFIX}:down` && !reverted.has(parse(r.metadata).run_id));
  if (!activeLogs.length) return;
  const latestRunId = parse(activeLogs[0].metadata).run_id;
  const runLogs = activeLogs.filter((row) => parse(row.metadata).run_id === latestRunId);
  for (const row of runLogs) {
    const meta = parse(row.metadata);
    if (!meta.new_ppe || !meta.old_ppe) continue;
    await knex('products_catalog')
      .where({ id: row.resource_id, ppe_text: meta.new_ppe })
      .update({ ppe_text: meta.old_ppe, updated_at: knex.fn.now() });
  }
  await logChange(knex, latestRunId, 'down', latestRunId || MIGRATION, { reverted_count: runLogs.length });
};

exports._CONSTANTS = {
  MIGRATION,
  ACTION_PREFIX,
  REFINEMENTS,
};
