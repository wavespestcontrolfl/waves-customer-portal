'use strict';

// Owner approved 2026-11-29 (Service Protocol overhaul PR 2):
// 1. Fix two seeded communication_scripts rows that contradict Waves' customer-copy and pricing rules:
//    - explaining_product_safety: said "safe for re-entry" and quoted "~20-45 min" drying time
//      (violates customerCopyViolations: no "safe" claim, no fixed drying-minute promise).
//    - objection_too_expensive: told techs to offer a "lower tier" (WaveGuard tiers are bundle
//      service counts, not cheaper service tiers).
// 2. Refresh three stale pest bait labels in equipment_checklists (service_line = 'pest', Baits)
//    to match the live products_catalog / published protocols while preserving every kit_key
//    (bg_sprayer, backpack_sprayer, bait_gun, cobweb_duster, flashlight) for truck-kit.js.
//
// Guarded per column / per item: rows are rewritten only while they hold the exact seeded text,
// so admin edits are never overwritten. Re-running changes nothing.
//
// down(): documented no-op (owner rule 2026-08-09): admin-editable values and rule-violating
// copy must not return on rollback.

const MIGRATION = '20261129063000_fix_stale_scripts_and_pest_baits';

const SCRIPT_UPDATES = {
  explaining_product_safety: {
    oldScript: 'Products are EPA-registered, applied at label rates. Once dry (~20-45 min), surfaces are safe for re-entry. Keep pets off treated areas until dry. Products bond to surfaces — won\'t transfer once dry.',
    newScript: 'Products are EPA-registered and applied at label rates. Keep people and pets off treated areas until completely dry — drying time depends on weather, sun, and surface. Once completely dry, normal use resumes.',
    oldTone: 'Never say "completely safe." Say "once dry, safe for re-entry" with specific timeline.',
    newTone: 'Never say "safe" or quote a fixed number of minutes to dry. Say "keep people and pets off treated areas until completely dry" and follow the product label.',
  },
  objection_too_expensive: {
    oldScript: 'Ask: comparing to competitor or budget concern? If competitor: detail what\'s included (unlimited callbacks, compliance tracking, reports). If budget: offer lower tier, one-time option, or show WaveGuard savings vs per-service.',
    newScript: 'Ask: comparing to a competitor or a budget concern? If competitor: explain what is included (re-service between visits, written service reports, photo documentation). If budget: compare individual services, a one-time treatment, or WaveGuard bundle savings across multiple services.',
    oldTone: 'Never discount on the spot. Present tiers as the path to lower price.',
    newTone: 'Never discount on the spot. WaveGuard tiers reflect how many services are bundled, not a stripped-down tier — offer a single-line plan or one-time option for smaller budgets.',
  },
};

const PEST_BAIT_RENAMES = {
  'Vendetta Plus gel (roach)': 'Advion Evolution Cockroach Gel Bait (roach)',
  'Advion Ant Gel': 'Advion Ant Bait Gel',
  'Advion WDG granular': 'Advion Insect Granule',
};

function renamePestBaits(groups) {
  let changed = false;
  const after = groups.map((group) => {
    if (!group || typeof group !== 'object' || !Array.isArray(group.items)) return group;
    return {
      ...group,
      items: group.items.map((item) => {
        if (!item || typeof item !== 'object' || !PEST_BAIT_RENAMES[item.item]) return item;
        changed = true;
        return { ...item, item: PEST_BAIT_RENAMES[item.item] };
      }),
    };
  });
  return { changed, after };
}

async function recordChecklistAudit(knex, id, before, after) {
  if (!(await knex.schema.hasTable('audit_log'))) return;
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action: 'pest_checklist_baits_refresh',
    resource_type: 'equipment_checklists',
    resource_id: id,
    metadata: { migration: MIGRATION, before, after },
    critical: true,
    trx: knex,
  });
}

async function updateScripts(knex) {
  if (!(await knex.schema.hasTable('communication_scripts'))) return;
  const scenarios = Object.keys(SCRIPT_UPDATES);
  const rows = await knex('communication_scripts').whereIn('scenario', scenarios).forUpdate();
  for (const row of rows) {
    const spec = SCRIPT_UPDATES[row.scenario];
    if (!spec) continue;
    if (row.script === spec.oldScript) {
      await knex('communication_scripts')
        .where({ id: row.id, script: spec.oldScript })
        .update({ script: spec.newScript });
    }
    if (row.tone_notes === spec.oldTone) {
      await knex('communication_scripts')
        .where({ id: row.id, tone_notes: spec.oldTone })
        .update({ tone_notes: spec.newTone });
    }
  }
}

async function updatePestBaits(knex) {
  if (!(await knex.schema.hasTable('equipment_checklists'))) return;
  const rows = await knex('equipment_checklists').where({ service_line: 'pest' }).forUpdate();
  for (const row of rows) {
    let before;
    try {
      before = typeof row.checklist_items === 'string' ? JSON.parse(row.checklist_items) : row.checklist_items;
    } catch {
      continue;
    }
    if (!Array.isArray(before)) continue;
    const { changed, after } = renamePestBaits(before);
    if (!changed) continue;
    await knex('equipment_checklists')
      .where({ id: row.id })
      .update({ checklist_items: JSON.stringify(after), updated_at: knex.fn.now() });
    await recordChecklistAudit(knex, row.id, before, after);
  }
}

exports.up = async function up(knex) {
  await updateScripts(knex);
  await updatePestBaits(knex);
};

exports.down = async function down() {
  // Documented no-op: see the header.
};

exports.SCRIPT_UPDATES = SCRIPT_UPDATES;
exports.PEST_BAIT_RENAMES = PEST_BAIT_RENAMES;
exports.renamePestBaits = renamePestBaits;
