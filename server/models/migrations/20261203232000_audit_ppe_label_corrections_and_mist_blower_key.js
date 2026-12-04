/**
 * Supersedes 20261203231000_audit_rodent_kit_and_active_ppe for 3 EPA label PPE
 * corrections + maintenance-status Invatech mist_blower kit_key classification:
 * - Atticus Talak 7.9 F (EPA 91234-145): add rodding/sub-slab eyewear + overhead/poorly ventilated unvented goggles & respirator.
 * - Cyper TC (EPA 53883-92): correct concentrate glove material to barrier laminate or Viton (not nitrile/neoprene).
 * - Bifen XTS (EPA 53883-189): add overhead interior + poorly ventilated unvented goggles & respirator triggers.
 * - Invatech Italia Mister Duster: reclassify `mist_blower` kit_key even while temporarily in `maintenance` (skip only retired/sold/lost).
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261203232000_audit_ppe_label_corrections_and_mist_blower_key';
const AUDIT_ACTION = 'migration:20261203232000:audit_ppe_label_fixes';
const BACKUP_KEY = 'migration.20261203232000.audit_ppe_label_fixes_backup';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INVATECH_EQUIPMENT_NAME = 'Invatech Italia Mister Duster backpack mist sprayer (2-cycle)';
const DEAD_STATUSES = new Set(['retired', 'sold', 'lost']);

const PPE_LABEL_CORRECTIONS = Object.freeze([
  {
    name: 'Atticus Talak 7.9 F',
    epa: '91234-145',
    priorSeeded: 'Long-sleeve shirt/pants, socks, shoes, chem gloves; eyewear for rodding/sub-slab; eyewear+respirator if unventilated',
    ppe: 'Long-sleeve shirt/pants, chem gloves; eyewear rodding/sub-slab; unvented goggles+respirator overhead/poorly ventilated',
  },
  {
    name: 'Cyper TC',
    epa: '53883-92',
    priorSeeded: 'Chemical-resistant apron or coveralls over short shirt/pants, socks, chem-resistant footwear, gloves (nitrile/neoprene)',
    ppe: 'Chem-resistant apron or coveralls over short shirt/pants, socks, chem footwear; barrier laminate or Viton gloves',
  },
  {
    name: 'Bifen XTS',
    epa: '53883-189',
    priorSeeded: 'Coveralls over short shirt/pants, chem-resistant footwear/gloves, eyewear; respirator with concentrate/enclosed spaces',
    ppe: 'Coveralls, chem footwear/gloves, eyewear; unvented goggles+respirator for concentrate, overhead, or poorly ventilated',
  },
]);

async function auditEvent(trx, resourceType, resourceId, key, before, after) {
  if (!(await trx.schema.hasTable('audit_log'))) return;
  const normalizedId = resourceId && UUID_RE.test(String(resourceId)) ? String(resourceId) : null;
  await recordAuditEvent({
    actor_type: 'system',
    action: AUDIT_ACTION,
    resource_type: resourceType,
    resource_id: normalizedId,
    metadata: { migration: MIGRATION, key, before, after },
    critical: true,
    trx,
  });
}

async function applyPpeCorrections(trx, backup) {
  if (!(await trx.schema.hasTable('products_catalog'))) return;
  const cols = await trx('products_catalog').columnInfo();
  if (!cols.ppe_text) return;

  for (const entry of PPE_LABEL_CORRECTIONS) {
    const where = { name: entry.name };
    if (cols.epa_reg_number) where.epa_reg_number = entry.epa;
    if (cols.active) where.active = true;
    const row = await trx('products_catalog')
      .where(where)
      .forUpdate()
      .first('id', 'name', 'epa_reg_number', 'ppe_text');
    if (!row) continue;
    const cur = String(row.ppe_text || '').trim();
    if (cur && cur !== entry.priorSeeded) continue;
    const beforePpe = row.ppe_text ?? null;
    await trx('products_catalog')
      .where({ id: row.id })
      .update({ ppe_text: entry.ppe, updated_at: trx.fn.now() });
    backup.ppeCorrections.push({ id: row.id, name: row.name, before: beforePpe, after: entry.ppe });
    await auditEvent(trx, 'products_catalog', row.id, row.name, { ppe_text: beforePpe }, { ppe_text: entry.ppe });
  }
}

async function applyMistBlowerMaintenanceKeys(trx, backup) {
  if (!(await trx.schema.hasTable('equipment'))) return;
  const cols = await trx('equipment').columnInfo();
  if (!cols.kit_key) return;
  const rows = await trx('equipment').where({ name: INVATECH_EQUIPMENT_NAME }).forUpdate();
  for (const row of rows) {
    if (row.kit_key && row.kit_key !== 'backpack_sprayer') continue;
    if (row.status && DEAD_STATUSES.has(String(row.status).toLowerCase())) continue;
    const beforeKey = row.kit_key ?? null;
    await trx('equipment')
      .where({ id: row.id })
      .update({ kit_key: 'mist_blower', updated_at: trx.fn.now() });
    backup.equipmentKeyPatches.push({ id: row.id, name: row.name, before: beforeKey, after: 'mist_blower' });
    await auditEvent(trx, 'equipment', row.id, row.name, { kit_key: beforeKey }, { kit_key: 'mist_blower' });
  }
}

exports.up = async function up(knex) {
  await knex.transaction(async (trx) => {
    const backup = { migration: MIGRATION, ppeCorrections: [], equipmentKeyPatches: [] };
    await applyPpeCorrections(trx, backup);
    await applyMistBlowerMaintenanceKeys(trx, backup);
    const hasChanges = Boolean(backup.ppeCorrections.length || backup.equipmentKeyPatches.length);
    if (hasChanges && (await trx.schema.hasTable('system_settings'))) {
      const existing = await trx('system_settings').where({ key: BACKUP_KEY }).first();
      if (!existing) {
        await trx('system_settings').insert({ key: BACKUP_KEY, value: JSON.stringify(backup), updated_at: trx.fn.now() });
      }
    }
  });
};

exports.down = async function down(knex) {
  await knex.transaction(async (trx) => {
    if (!(await trx.schema.hasTable('system_settings'))) return;
    const row = await trx('system_settings').where({ key: BACKUP_KEY }).first();
    if (!row?.value) return;
    let backup;
    try { backup = JSON.parse(row.value); } catch { return; }

    if (await trx.schema.hasTable('products_catalog')) {
      for (const patch of backup.ppeCorrections || []) {
        const cur = await trx('products_catalog').where({ id: patch.id }).forUpdate().first('id', 'ppe_text');
        if (cur && cur.ppe_text === patch.after) {
          await trx('products_catalog').where({ id: patch.id }).update({ ppe_text: patch.before, updated_at: trx.fn.now() });
        }
      }
    }
    if (await trx.schema.hasTable('equipment')) {
      for (const patch of backup.equipmentKeyPatches || []) {
        const cur = await trx('equipment').where({ id: patch.id }).forUpdate().first('id', 'kit_key');
        if (cur && cur.kit_key === patch.after) {
          await trx('equipment').where({ id: patch.id }).update({ kit_key: patch.before, updated_at: trx.fn.now() });
        }
      }
    }
    await trx('system_settings').where({ key: BACKUP_KEY }).del();
  });
};

exports._internals = {
  MIGRATION,
  AUDIT_ACTION,
  BACKUP_KEY,
  INVATECH_EQUIPMENT_NAME,
  PPE_LABEL_CORRECTIONS,
};
