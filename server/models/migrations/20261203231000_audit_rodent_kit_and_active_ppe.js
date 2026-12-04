/**
 * Full service-lane audit PR 2 (owner 2026-12-03 `build both`):
 * 1. Seed a dedicated `rodent` equipment checklist row in `equipment_checklists`
 *    (trapping, exclusion/stations, and biohazard/safety gear).
 * 2. Apply 3 surgical equipment checklist updates on `pest`, `mosquito`, and `tree_shrub`
 *    (insect-only glue boards, Invatech 3.7 gal / 3-gal working batch + eye/hearing PPE
 *    with dedicated `mist_blower` kit_key + matching Invatech `equipment.kit_key`,
 *    and FlowZone #1 herbicide-dedicated vs #2/#3 general-use + soil injector).
 * 3. Backfill verbatim EPA label / `(per SDS)` PPE text (<= 118 chars) for all 11
 *    active EPA-registered products matching exact name, EPA reg number, and active flag.
 */
const { isDeepStrictEqual } = require('node:util');
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261203231000_audit_rodent_kit_and_active_ppe';
const AUDIT_ACTION = 'migration:20261203231000:audit_rodent_kit_ppe';
const BACKUP_KEY = 'migration.20261203231000.audit_rodent_kit_ppe_backup';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RODENT_SERVICE_TYPE = 'Rodent Trapping, Exclusion & Bait Stations';
const RODENT_NOTES = 'Attic work May–Oct finishes by 10 AM; count out every trap vs hatch tag on final check.';
const INVATECH_EQUIPMENT_NAME = 'Invatech Italia Mister Duster backpack mist sprayer (2-cycle)';

const RODENT_CHECKLIST_ITEMS = [
  {
    category: 'Trapping & Map',
    items: [
      { item: 'Victor M326 rat snap traps (up to 8, numbered 1–8)', required: true },
      { item: 'Zip ties / screws & cordless driver', required: true },
      { item: 'Marker & dated attic hatch count tag', required: true },
      { item: 'Provoke Pro rat attractant (nut-free) + dried fruit / PB', required: true },
    ],
  },
  {
    category: 'Exclusion & Stations',
    items: [
      { item: '1/4-in galvanized hardware cloth & tin snips', required: false, note: 'Exclusion visits' },
      { item: 'Copper mesh & exterior sealant', required: false, note: 'Exclusion visits' },
      { item: 'EVO bait station key, anchor stakes & Tomcat Bromethalin (homes)', required: false, note: 'Bait station visits' },
    ],
  },
  {
    category: 'Biohazard & Safety',
    items: [
      { item: 'Nitrile gloves & safety glasses', required: true },
      { item: '1:9 bleach spray bottle & contractor bags (double-bag)', required: true },
      { item: 'Headlamp / work light', required: true },
      { item: 'Fit-tested P100 half-mask respirator', required: false, note: 'Heavy sanitation only (Adam)' },
    ],
  },
];

const CHECKLIST_ITEM_PATCHES = Object.freeze({
  pest: {
    'Glue boards': { item: 'Insect monitoring glue boards (never for rodents)' },
    'FlowZone Typhoon backpack (exterior)': { item: 'FlowZone Typhoon backpack #2/#3 (non-herbicide exterior; keep turf herbicides in #1)' },
  },
  mosquito: {
    'Backpack mist blower or sprayer charged/primed': {
      item: 'Invatech Italia Mister Duster (3.7 gal / 3-gal batch + 50:1 TruFuel) + eye/hearing PPE',
      kit_key: 'mist_blower',
    },
  },
  tree_shrub: {
    'FlowZone backpack — charged': { item: 'FlowZone backpack — charged (#1 herbicide-dedicated; #2/#3 non-herbicide)' },
  },
});

const CHECKLIST_OPTIONAL_ADDITIONS = Object.freeze({
  tree_shrub: {
    category: 'Spray',
    entry: { item: 'FlowZone soil injector / root feeder (soil drench visits)', required: false },
  },
});

// All 11 strings verified verbatim from official EPA label PDFs (or SDS Section 8
// marked `(per SDS)` where the EPA label carries no WPS PPE block) on 2026-12-03.
// Every string <= 118 chars so job-card.js clean(ppe_text, 120) never truncates.
const ACTIVE_USE_PPE_FILLS = Object.freeze([
  {
    name: 'Atticus Talak 7.9 F',
    epa: '91234-145',
    ppe: 'Long-sleeve shirt/pants, socks, shoes, chem gloves; eyewear for rodding/sub-slab; eyewear+respirator if unventilated',
  },
  {
    name: 'Gentrol Complete EC3',
    epa: '89459-119',
    ppe: 'Long-sleeve shirt/pants, shoes, socks, protective eyewear, chem-resistant gloves >=14 mil (nitrile/butyl/neoprene/PVC)',
  },
  {
    name: 'Delta Dust',
    epa: '101563-6',
    ppe: 'Chemical-resistant gloves, safety goggles, protective clothing; avoid breathing dust (per SDS)',
  },
  {
    name: 'Demand CS',
    epa: '100-1066',
    ppe: 'Protective gloves, impervious/work clothing as appropriate; avoid skin/eye contact and mist (per SDS)',
  },
  {
    name: 'LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer',
    epa: '10404-87',
    ppe: 'Protective eyewear (goggles, face shield, or safety glasses); avoid eye/clothing contact and breathing dust',
  },
  {
    name: 'Cyper TC',
    epa: '53883-92',
    ppe: 'Chemical-resistant apron or coveralls over short shirt/pants, socks, chem-resistant footwear, gloves (nitrile/neoprene)',
  },
  {
    name: 'Bifen XTS',
    epa: '53883-189',
    ppe: 'Coveralls over short shirt/pants, chem-resistant footwear/gloves, eyewear; respirator with concentrate/enclosed spaces',
  },
  {
    name: 'LESCO T-Storm Flowable Thiophanate-Methyl 46.2 Systemic Liquid Fungicide',
    epa: '228-626',
    ppe: 'Long-sleeved shirt, long pants, shoes plus socks, chemical-resistant waterproof gloves (PVC, nitrile, or butyl)',
  },
  {
    name: 'Heritage WDG',
    epa: '100-1093',
    ppe: 'Long-sleeved shirt, long pants, shoes plus socks, chemical-resistant gloves (PVC, nitrile, or butyl rubber)',
  },
  {
    name: 'Scion Insecticide',
    epa: '101563-363',
    ppe: 'Safety glasses or goggles, long-sleeve shirt, long pants, shoes and socks, chemical-resistant gloves',
  },
  {
    name: 'Termidor Foam',
    epa: '499-563',
    ppe: 'Chemical-resistant gloves, safety glasses/goggles, long-sleeved shirt and long pants (per SDS)',
  },
]);

function parseChecklistItems(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function patchChecklistGroups(groups, replacements, optionalAddition = null) {
  let changed = false;
  const next = groups.map((group) => {
    if (!group || typeof group !== 'object' || !Array.isArray(group.items)) return group;
    const nextItems = group.items.map((entry) => {
      if (!entry || typeof entry !== 'object' || !Object.prototype.hasOwnProperty.call(replacements, entry.item)) {
        return entry;
      }
      const spec = replacements[entry.item];
      const patch = typeof spec === 'string' ? { item: spec } : spec;
      changed = true;
      return { ...entry, ...patch };
    });
    if (optionalAddition && group.category === optionalAddition.category) {
      const exists = nextItems.some((e) => e && e.item === optionalAddition.entry.item);
      if (!exists) {
        changed = true;
        nextItems.push({ ...optionalAddition.entry });
      }
    }
    return { ...group, items: nextItems };
  });
  return { next, changed };
}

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

async function syncEquipmentChecklists(trx, backup) {
  if (!(await trx.schema.hasTable('equipment_checklists'))) return;

  const existingRodent = await trx('equipment_checklists').where({ service_line: 'rodent' }).first();
  if (!existingRodent) {
    const [inserted] = await trx('equipment_checklists')
      .insert({
        service_line: 'rodent',
        service_type: RODENT_SERVICE_TYPE,
        checklist_items: JSON.stringify(RODENT_CHECKLIST_ITEMS),
        notes: RODENT_NOTES,
        created_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      })
      .returning(['id']);
    backup.rodentChecklistId = inserted?.id || null;
    await auditEvent(trx, 'equipment_checklists', backup.rodentChecklistId, 'rodent', null, { inserted: true });
  }

  for (const [serviceLine, replacements] of Object.entries(CHECKLIST_ITEM_PATCHES)) {
    const rows = await trx('equipment_checklists').where({ service_line: serviceLine }).forUpdate();
    for (const row of rows) {
      const beforeGroups = parseChecklistItems(row.checklist_items);
      const { next, changed } = patchChecklistGroups(beforeGroups, replacements, CHECKLIST_OPTIONAL_ADDITIONS[serviceLine] || null);
      if (!changed) continue;
      await trx('equipment_checklists')
        .where({ id: row.id })
        .update({ checklist_items: JSON.stringify(next), updated_at: trx.fn.now() });
      backup.checklistPatches[row.id] = { id: row.id, service_line: serviceLine, before: beforeGroups, after: next };
      await auditEvent(trx, 'equipment_checklists', row.id, serviceLine, beforeGroups, next);
    }
  }
}

async function syncMistBlowerEquipmentKey(trx, backup) {
  if (!(await trx.schema.hasTable('equipment'))) return;
  const cols = await trx('equipment').columnInfo();
  if (!cols.kit_key) return;
  const rows = await trx('equipment').where({ name: INVATECH_EQUIPMENT_NAME }).forUpdate();
  for (const row of rows) {
    if (row.kit_key && row.kit_key !== 'backpack_sprayer') continue;
    if (row.status && !['active', 'in_service'].includes(String(row.status).toLowerCase())) continue;
    const beforeKey = row.kit_key ?? null;
    await trx('equipment')
      .where({ id: row.id })
      .update({ kit_key: 'mist_blower', updated_at: trx.fn.now() });
    backup.equipmentKeyPatches.push({ id: row.id, name: row.name, before: beforeKey, after: 'mist_blower' });
    await auditEvent(trx, 'equipment', row.id, row.name, { kit_key: beforeKey }, { kit_key: 'mist_blower' });
  }
}

async function backfillActivePpe(trx, backup) {
  if (!(await trx.schema.hasTable('products_catalog'))) return;
  const cols = await trx('products_catalog').columnInfo();
  if (!cols.ppe_text) return;

  for (const entry of ACTIVE_USE_PPE_FILLS) {
    const where = { name: entry.name };
    if (cols.epa_reg_number) where.epa_reg_number = entry.epa;
    if (cols.active) where.active = true;
    const row = await trx('products_catalog')
      .where(where)
      .forUpdate()
      .first('id', 'name', 'epa_reg_number', 'ppe_text');
    if (!row || (row.ppe_text && String(row.ppe_text).trim())) continue;
    const beforePpe = row.ppe_text ?? null;
    await trx('products_catalog')
      .where({ id: row.id })
      .update({ ppe_text: entry.ppe, updated_at: trx.fn.now() });
    backup.ppeFills.push({ id: row.id, name: row.name, before: beforePpe, after: entry.ppe });
    await auditEvent(trx, 'products_catalog', row.id, row.name, { ppe_text: beforePpe }, { ppe_text: entry.ppe });
  }
}

async function rollbackChecklists(trx, backup) {
  if (!(await trx.schema.hasTable('equipment_checklists'))) return;
  if (backup.rodentChecklistId) {
    const curRodent = await trx('equipment_checklists').where({ id: backup.rodentChecklistId }).forUpdate().first();
    const unmodifiedRodent = curRodent
      && curRodent.service_type === RODENT_SERVICE_TYPE
      && (curRodent.notes ?? null) === RODENT_NOTES
      && isDeepStrictEqual(parseChecklistItems(curRodent.checklist_items), RODENT_CHECKLIST_ITEMS);
    if (unmodifiedRodent) {
      await trx('equipment_checklists').where({ id: backup.rodentChecklistId }).del();
    }
  }
  for (const patch of Object.values(backup.checklistPatches || {})) {
    const cur = await trx('equipment_checklists').where({ id: patch.id }).forUpdate().first();
    if (cur && isDeepStrictEqual(parseChecklistItems(cur.checklist_items), patch.after)) {
      await trx('equipment_checklists')
        .where({ id: patch.id })
        .update({ checklist_items: JSON.stringify(patch.before), updated_at: trx.fn.now() });
    }
  }
}

async function rollbackEquipmentAndPpe(trx, backup) {
  if (await trx.schema.hasTable('equipment')) {
    for (const eqPatch of backup.equipmentKeyPatches || []) {
      const cur = await trx('equipment').where({ id: eqPatch.id }).forUpdate().first('id', 'kit_key');
      if (cur && cur.kit_key === eqPatch.after) {
        await trx('equipment').where({ id: eqPatch.id }).update({ kit_key: eqPatch.before, updated_at: trx.fn.now() });
      }
    }
  }
  if (await trx.schema.hasTable('products_catalog')) {
    for (const fill of backup.ppeFills || []) {
      const cur = await trx('products_catalog').where({ id: fill.id }).forUpdate().first('id', 'ppe_text');
      if (cur && cur.ppe_text === fill.after) {
        await trx('products_catalog').where({ id: fill.id }).update({ ppe_text: fill.before, updated_at: trx.fn.now() });
      }
    }
  }
}

exports.up = async function up(knex) {
  await knex.transaction(async (trx) => {
    const backup = {
      migration: MIGRATION,
      rodentChecklistId: null,
      checklistPatches: {},
      equipmentKeyPatches: [],
      ppeFills: [],
    };
    await syncEquipmentChecklists(trx, backup);
    await syncMistBlowerEquipmentKey(trx, backup);
    await backfillActivePpe(trx, backup);
    const hasChanges = Boolean(
      backup.rodentChecklistId
      || Object.keys(backup.checklistPatches).length
      || backup.equipmentKeyPatches.length
      || backup.ppeFills.length,
    );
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
    await rollbackChecklists(trx, backup);
    await rollbackEquipmentAndPpe(trx, backup);
    await trx('system_settings').where({ key: BACKUP_KEY }).del();
  });
};

exports._internals = {
  MIGRATION,
  AUDIT_ACTION,
  BACKUP_KEY,
  RODENT_SERVICE_TYPE,
  RODENT_NOTES,
  INVATECH_EQUIPMENT_NAME,
  RODENT_CHECKLIST_ITEMS,
  CHECKLIST_ITEM_PATCHES,
  ACTIVE_USE_PPE_FILLS,
  patchChecklistGroups,
};
