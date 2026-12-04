// Register all active Waves spray equipment systems & standing FlowZone owner estimates:
//   - FlowZone Typhoon 3.0 #1 (SPRAY-001): clarify dedicated herbicide / weed spot role note
//   - FlowZone Typhoon 3.0 #2 (SPRAY-002): reactivate existing row + seed shared 2.0 gal/1k owner_estimate (no expiry)
//   - FlowZone Typhoon 3.0 #3 (SPRAY-003): create system + seed shared 2.0 gal/1k owner_estimate (no expiry)
//   - Invatech Italia Mister Duster: create mist_blower system (3.70 gal tank; NO fake calibration row — per-gallon barrier dilution only)
//
// Standing owner rulings:
//   - sprayer-output-best-guess-ruling (2026-11-27): FlowZone backpacks carry standing 2.0 gal/1,000 sq ft owner_estimate with no expiry.
//   - Never clobber an owner-entered active calibration or customized system note.
//   - Every change writes a critical audit_log event (action <= 96 chars) so down() can cleanly undo only what up() created/changed.

const crypto = require('crypto');

const MIGRATION = '20261203210000_equip_sys';
const ACTION_PREFIX = `migration:${MIGRATION}`;

const FZ1_NAME = 'FlowZone Typhoon 3.0 #1';
const FZ1_OLD_NOTE = 'Spot work backpack. Dedicate tank/labeling by use before herbicide vs non-herbicide work.';
const FZ1_NEW_NOTE = 'Dedicated herbicide / weed spot backpack (SPRAY-001). Keep separate from insect and ornamental backpack #2.';

const FZ2_NAME = 'FlowZone Typhoon 3.0 #2';
const FZ2_OLD_NOTE = 'Insect / fungicide / specialty foliar spot work. Retired by WaveGuard equipment backfill: Waves currently has one FlowZone Typhoon backpack.';
const FZ2_NEW_NOTE = 'Dedicated insecticide / fungicide / pest backpack (SPRAY-002). Keep separate from herbicide backpack #1.';

const FZ3_NAME = 'FlowZone Typhoon 3.0 #3';
const FZ3_NEW_NOTE = 'Dedicated soil injection / backup backpack (SPRAY-003). Pairs with FlowZone Soil Injector Kit (INJ-002).';

const INVATECH_NAME = 'Invatech Italia Mister Duster';
const INVATECH_NEW_NOTE = '2-cycle backpack mist blower (3.7-gal tank; 3-gal working batch fill). Mix standard per-gallon label dilution only; wind <=10 mph; cap output at 1 gal/1,000 sq ft.';

const FLOWZONE_OWNER_ESTIMATE = Object.freeze({
  technician_id: null,
  carrier_gal_per_1000: 2.0,
  calibration_status: 'owner_estimate',
  expires_at: null,
  tank_size_gallons: 4.0,
  estimated_sq_ft_per_4gal_tank: 2000,
  estimated_sq_ft_per_full_tank: 2000,
  active: true,
  verification_notes: 'Owner estimate 2026-11-27: 2.0 gal per 1,000 sq ft, for area-rated products and area estimates. Spot products mix per gallon from the label. Not a sprayer test.',
});

const REQUIRED_TABLES = ['equipment_systems', 'equipment_calibrations', 'audit_log'];

async function hasTables(knex) {
  for (const table of REQUIRED_TABLES) {
    if (!(await knex.schema.hasTable(table))) return false;
  }
  return true;
}

async function recordAudit(knex, runId, step, resourceType, resourceId, metadata) {
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action: `${ACTION_PREFIX}:${step}`,
    resource_type: resourceType,
    resource_id: String(resourceId),
    metadata: { migration: MIGRATION, run_id: runId, ...metadata },
    critical: true,
    trx: knex,
  });
}

async function findAssetId(knex, { assetTag, namePattern }) {
  if (!(await knex.schema.hasTable('equipment'))) return null;
  if (assetTag) {
    const byTag = await knex('equipment').where({ asset_tag: assetTag }).first('id');
    if (byTag?.id) return byTag.id;
  }
  if (namePattern) {
    const byName = await knex('equipment').whereILike('name', namePattern).first('id');
    if (byName?.id) return byName.id;
  }
  return null;
}

async function ensureOwnerEstimateCalibration(knex, runId, systemId, systemName) {
  const existing = await knex('equipment_calibrations')
    .where({ equipment_system_id: systemId, active: true })
    .first('id');
  if (existing) return null;
  const [inserted] = await knex('equipment_calibrations')
    .insert({
      equipment_system_id: systemId,
      ...FLOWZONE_OWNER_ESTIMATE,
      calibrated_at: knex.fn.now(),
      updated_at: knex.fn.now(),
    })
    .returning('*');
  const calId = inserted?.id ?? inserted;
  await recordAudit(knex, runId, 'seed_cal', 'equipment_calibrations', calId, {
    system_id: systemId,
    system_name: systemName,
    snapshot: inserted,
  });
  return calId;
}

async function updateFlowZone1Note(knex, runId) {
  const row = await knex('equipment_systems')
    .where({ name: FZ1_NAME, active: true })
    .first('id', 'notes');
  if (!row || row.notes !== FZ1_OLD_NOTE) return;
  await knex('equipment_systems')
    .where({ id: row.id, notes: FZ1_OLD_NOTE })
    .update({ notes: FZ1_NEW_NOTE, updated_at: knex.fn.now() });
  await recordAudit(knex, runId, 'fz1_note', 'equipment_systems', row.id, {
    old_notes: FZ1_OLD_NOTE,
    new_notes: FZ1_NEW_NOTE,
  });
}

async function ensureFlowZone2(knex, runId) {
  const hasPrimaryCol = await knex.schema.hasColumn('equipment_systems', 'primary_equipment_id');
  const assetId = await findAssetId(knex, { assetTag: 'SPRAY-002', namePattern: 'FlowZone Typhoon 3.0%#2%' });
  let active = await knex('equipment_systems').where({ name: FZ2_NAME, active: true }).first('id');
  if (!active) {
    const inactiveCols = hasPrimaryCol ? ['id', 'notes', 'primary_equipment_id'] : ['id', 'notes'];
    const inactive = await knex('equipment_systems').where({ name: FZ2_NAME, active: false }).first(inactiveCols);
    if (inactive) {
      const shouldReplaceNote = !inactive.notes || inactive.notes === FZ2_OLD_NOTE;
      const shouldLinkPrimary = hasPrimaryCol && !inactive.primary_equipment_id && Boolean(assetId);
      const patch = { active: true, updated_at: knex.fn.now() };
      if (shouldReplaceNote) patch.notes = FZ2_NEW_NOTE;
      if (shouldLinkPrimary) patch.primary_equipment_id = assetId;
      await knex('equipment_systems').where({ id: inactive.id, active: false }).update(patch);
      await recordAudit(knex, runId, 'reactivate_fz2', 'equipment_systems', inactive.id, {
        updated_notes: shouldReplaceNote,
        old_notes: inactive.notes ?? null,
        new_notes: shouldReplaceNote ? FZ2_NEW_NOTE : null,
        linked_primary_equipment_id: shouldLinkPrimary ? assetId : null,
      });
      active = { id: inactive.id };
    } else {
      const payload = {
        name: FZ2_NAME,
        system_type: 'backpack',
        default_application_type: 'spot',
        tank_capacity_gal: 4.0,
        notes: FZ2_NEW_NOTE,
        active: true,
        ...(hasPrimaryCol && assetId ? { primary_equipment_id: assetId } : {}),
      };
      const [created] = await knex('equipment_systems').insert(payload).returning('*');
      const createdId = created?.id ?? created;
      await recordAudit(knex, runId, 'create_fz2', 'equipment_systems', createdId, { name: FZ2_NAME, snapshot: created });
      active = { id: createdId };
    }
  }
  await ensureOwnerEstimateCalibration(knex, runId, active.id, FZ2_NAME);
}

async function ensureFlowZone3(knex, runId) {
  const hasPrimaryCol = await knex.schema.hasColumn('equipment_systems', 'primary_equipment_id');
  const assetId = await findAssetId(knex, { assetTag: 'SPRAY-003', namePattern: 'FlowZone Typhoon 3.0%#3%' });
  let active = await knex('equipment_systems').where({ name: FZ3_NAME, active: true }).first('id');
  if (!active) {
    const payload = {
      name: FZ3_NAME,
      system_type: 'backpack',
      default_application_type: 'spot',
      tank_capacity_gal: 4.0,
      notes: FZ3_NEW_NOTE,
      active: true,
      ...(hasPrimaryCol && assetId ? { primary_equipment_id: assetId } : {}),
    };
    const [created] = await knex('equipment_systems').insert(payload).returning('*');
    const createdId = created?.id ?? created;
    await recordAudit(knex, runId, 'create_fz3', 'equipment_systems', createdId, { name: FZ3_NAME, snapshot: created });
    active = { id: createdId };
  }
  await ensureOwnerEstimateCalibration(knex, runId, active.id, FZ3_NAME);
}

async function ensureInvatech(knex, runId) {
  const hasPrimaryCol = await knex.schema.hasColumn('equipment_systems', 'primary_equipment_id');
  const existing = await knex('equipment_systems').where({ name: INVATECH_NAME, active: true }).first('id');
  if (existing) return;
  const assetId = await findAssetId(knex, { namePattern: 'Invatech Italia Mister Duster%' });
  const payload = {
    name: INVATECH_NAME,
    system_type: 'mist_blower',
    default_application_type: 'barrier',
    tank_capacity_gal: 3.7,
    notes: INVATECH_NEW_NOTE,
    active: true,
    ...(hasPrimaryCol && assetId ? { primary_equipment_id: assetId } : {}),
  };
  const [created] = await knex('equipment_systems').insert(payload).returning('*');
  const createdId = created?.id ?? created;
  await recordAudit(knex, runId, 'create_invatech', 'equipment_systems', createdId, { name: INVATECH_NAME, snapshot: created });
}

const CAL_REF_TABLES = [
  ['scheduled_services', 'assigned_calibration_id'],
  ['lawn_protocol_service_completions', 'calibration_id'],
];
const SYS_REF_TABLES = [
  ['equipment_calibrations', 'equipment_system_id'],
  ['scheduled_services', 'assigned_equipment_system_id'],
  ['lawn_protocol_service_completions', 'equipment_system_id'],
];

async function isReferencedIn(knex, checks, id) {
  for (const [table, col] of checks) {
    if ((await knex.schema.hasTable(table)) && (await knex.schema.hasColumn(table, col))) {
      if (await knex(table).where({ [col]: id }).first('id')) return true;
    }
  }
  return false;
}

function normVal(v) {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return String(v);
  const s = String(v);
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return String(Number(s));
  return s;
}

function rowMatchesSnapshot(row, snapshot) {
  if (!row || !snapshot || typeof snapshot !== 'object') return false;
  const keys = new Set([...Object.keys(row), ...Object.keys(snapshot)]);
  for (const key of keys) {
    if (normVal(row[key]) !== normVal(snapshot[key])) return false;
  }
  return true;
}

async function lockRow(knex, table, id) {
  const q = knex(table).where({ id });
  if (typeof q.forUpdate === 'function') q.forUpdate();
  return q.first();
}

async function undoCalibration(knex, calId, meta) {
  const current = await lockRow(knex, 'equipment_calibrations', calId);
  if (!current || !rowMatchesSnapshot(current, meta?.snapshot)) return;
  if (await isReferencedIn(knex, CAL_REF_TABLES, calId)) return;
  await knex('equipment_calibrations').where({ id: calId }).del();
}

async function undoReactivateFz2(knex, resourceId, meta) {
  const hasPrimaryCol = await knex.schema.hasColumn('equipment_systems', 'primary_equipment_id');
  const cols = hasPrimaryCol ? ['active', 'notes', 'primary_equipment_id'] : ['active', 'notes'];
  const current = await knex('equipment_systems').where({ id: resourceId }).first(cols);
  if (!current) return;
  const patch = { active: false, updated_at: knex.fn.now() };
  if (meta.updated_notes && current.notes === meta.new_notes) patch.notes = meta.old_notes;
  if (hasPrimaryCol && meta.linked_primary_equipment_id && String(current.primary_equipment_id || '') === String(meta.linked_primary_equipment_id)) {
    patch.primary_equipment_id = null;
  }
  await knex('equipment_systems').where({ id: resourceId }).update(patch);
}

async function undoSystem(knex, step, resourceId, meta) {
  if (step === 'fz1_note') {
    await knex('equipment_systems').where({ id: resourceId, notes: meta.new_notes }).update({ notes: meta.old_notes, updated_at: knex.fn.now() });
    return;
  }
  if (step === 'reactivate_fz2') {
    await undoReactivateFz2(knex, resourceId, meta);
    return;
  }
  if (step === 'create_fz2' || step === 'create_fz3' || step === 'create_invatech') {
    const current = await lockRow(knex, 'equipment_systems', resourceId);
    if (!current || !rowMatchesSnapshot(current, meta?.snapshot)) return;
    if (await isReferencedIn(knex, SYS_REF_TABLES, resourceId)) {
      await knex('equipment_systems').where({ id: resourceId }).update({ active: false, updated_at: knex.fn.now() });
      return;
    }
    await knex('equipment_systems').where({ id: resourceId }).del();
  }
}

exports.up = async function up(knex) {
  if (!(await hasTables(knex))) return;
  const runId = crypto.randomUUID();
  await updateFlowZone1Note(knex, runId);
  await ensureFlowZone2(knex, runId);
  await ensureFlowZone3(knex, runId);
  await ensureInvatech(knex, runId);
};

exports.down = async function down(knex) {
  if (!(await hasTables(knex))) return;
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
    const step = String(row.action || '').slice(`${ACTION_PREFIX}:`.length);
    if (step === 'seed_cal') await undoCalibration(knex, row.resource_id, parse(row.metadata));
  }
  for (const row of runLogs) {
    const step = String(row.action || '').slice(`${ACTION_PREFIX}:`.length);
    if (step !== 'seed_cal') await undoSystem(knex, step, row.resource_id, parse(row.metadata));
  }
  await recordAudit(knex, latestRunId, 'down', 'equipment_systems', latestRunId || MIGRATION, { reverted_count: runLogs.length });
};

exports._CONSTANTS = {
  MIGRATION,
  ACTION_PREFIX,
  FZ1_NAME,
  FZ1_OLD_NOTE,
  FZ1_NEW_NOTE,
  FZ2_NAME,
  FZ2_OLD_NOTE,
  FZ2_NEW_NOTE,
  FZ3_NAME,
  FZ3_NEW_NOTE,
  INVATECH_NAME,
  INVATECH_NEW_NOTE,
  FLOWZONE_OWNER_ESTIMATE,
};
