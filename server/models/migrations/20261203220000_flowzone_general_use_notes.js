// Align FlowZone backpack equipment_systems notes with owner ruling (2026-12-03):
//   - FlowZone Typhoon 3.0 #1 (SPRAY-001): dedicated turf herbicide / weed spot backpack
//     (Celsius WG, Blindside, and Certainty EPA labels require multi-cycle ammonia/detergent tank cleanout).
//   - FlowZone Typhoon 3.0 #2 (SPRAY-002) & #3 (SPRAY-003): general-use non-herbicide 4-gal backpacks
//     (cleaned / triple-rinsed on site between jobs; no dedicated #2 vs #3 role split).
//
// Guards:
//   - Requires audit_log table before modifying equipment_systems.
//   - Locks active rows with forUpdate() and updates only rows still holding the exact 20261203210000 note.
//   - Clean audit-driven down() restores previous notes only while unchanged.

const crypto = require('crypto');

const MIGRATION = '20261203220000_fz_roles';
const ACTION_PREFIX = `migration:${MIGRATION}`;

const NOTE_UPDATES = [
  {
    name: 'FlowZone Typhoon 3.0 #1',
    oldNote: 'Dedicated herbicide / weed spot backpack (SPRAY-001). Keep separate from insect and ornamental backpack #2.',
    newNote: 'Dedicated turf herbicide / weed spot backpack (SPRAY-001). Keep Celsius, Blindside, and Certainty out of #2 and #3; label cleanout requires ammonia/detergent wash.',
  },
  {
    name: 'FlowZone Typhoon 3.0 #2',
    oldNote: 'Dedicated insecticide / fungicide / pest backpack (SPRAY-002). Keep separate from herbicide backpack #1.',
    newNote: 'General-use 4-gal non-herbicide backpack (SPRAY-002) for pest, ornamental, mosquito, or soil-injector kit work. Triple-rinse on site between products; keep turf herbicides in #1.',
  },
  {
    name: 'FlowZone Typhoon 3.0 #3',
    oldNote: 'Dedicated soil injection / backup backpack (SPRAY-003). Pairs with FlowZone Soil Injector Kit (INJ-002).',
    newNote: 'General-use 4-gal non-herbicide backpack (SPRAY-003) for pest, ornamental, mosquito, or soil-injector kit work. Triple-rinse on site between products; keep turf herbicides in #1.',
  },
];

async function logChange(knex, runId, step, resourceId, metadata) {
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action: `${ACTION_PREFIX}:${step}`,
    resource_type: 'equipment_systems',
    resource_id: String(resourceId),
    metadata: { migration: MIGRATION, run_id: runId, ...metadata },
    critical: true,
    trx: knex,
  });
}

async function lockRow(knex, where) {
  const q = knex('equipment_systems').where(where);
  if (typeof q.forUpdate === 'function') q.forUpdate();
  return q.first('id', 'notes');
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('equipment_systems'))) return;
  if (!(await knex.schema.hasTable('audit_log'))) {
    throw new Error(`[${MIGRATION}] audit_log table is required before updating equipment_systems notes`);
  }
  const runId = crypto.randomUUID();
  for (const item of NOTE_UPDATES) {
    const row = await lockRow(knex, { name: item.name, active: true });
    if (!row || row.notes !== item.oldNote) continue;
    const updated = await knex('equipment_systems')
      .where({ id: row.id, active: true, notes: item.oldNote })
      .update({ notes: item.newNote, updated_at: knex.fn.now() });
    if (updated) {
      await logChange(knex, runId, 'note', row.id, { name: item.name, old_notes: item.oldNote, new_notes: item.newNote });
    }
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('equipment_systems')) || !(await knex.schema.hasTable('audit_log'))) return;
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
    if (!meta.new_notes || !meta.old_notes) continue;
    const current = await lockRow(knex, { id: row.resource_id });
    if (!current || current.notes !== meta.new_notes) continue;
    await knex('equipment_systems')
      .where({ id: row.resource_id, notes: meta.new_notes })
      .update({ notes: meta.old_notes, updated_at: knex.fn.now() });
  }
  await logChange(knex, latestRunId, 'down', latestRunId || MIGRATION, { reverted_count: runLogs.length });
};

exports._CONSTANTS = {
  MIGRATION,
  ACTION_PREFIX,
  NOTE_UPDATES,
};
