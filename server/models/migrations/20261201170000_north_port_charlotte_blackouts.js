// Seeds warn-only seasonal nitrogen blackout rows for City of North Port
// (April 1 through September 30) and Charlotte County (June 1 through
// September 30) in product_limits (owner ruling 2026-12-01, Protocols
// Finish Pack; warn-only per owner 2026-11-26 rule).
//
// Idempotent: skips any jurisdiction that already has a nitrogen
// seasonal_blackout row so admin-edited limits are never overwritten.
// down() removes only rows whose exact description matches this seed.

const MIGRATION = '20261201170000_north_port_charlotte_blackouts';
const AUDIT_ACTION = 'north_port_charlotte_blackout_seed';

const BLACKOUT_ROWS = [
  {
    product_id: null,
    match_type: 'nitrogen',
    limit_type: 'seasonal_blackout',
    limit_value: 0,
    limit_unit: 'applications',
    season_start: '2026-04-01',
    season_end: '2026-09-30',
    jurisdiction: 'north_port',
    severity: 'warning',
    description: 'City of North Port turf nitrogen/phosphorus blackout: April 1 through September 30 (landscape plants exempt).',
  },
  {
    product_id: null,
    match_type: 'nitrogen',
    limit_type: 'seasonal_blackout',
    limit_value: 0,
    limit_unit: 'applications',
    season_start: '2026-06-01',
    season_end: '2026-09-30',
    jurisdiction: 'charlotte_county',
    severity: 'warning',
    description: 'Charlotte County nitrogen/phosphorus blackout: June 1 through September 30.',
  },
];

async function recordSeedAudit(knex, insertedId, row) {
  if (!(await knex.schema.hasTable('audit_log'))) return;
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action: AUDIT_ACTION,
    resource_type: 'product_limits',
    resource_id: insertedId || null,
    metadata: {
      migration: MIGRATION,
      jurisdiction: row.jurisdiction,
      season_start: row.season_start,
      season_end: row.season_end,
      severity: row.severity,
    },
    critical: true,
    trx: knex,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('product_limits'))) return;
  for (const row of BLACKOUT_ROWS) {
    const existing = await knex('product_limits')
      .where({
        match_type: row.match_type,
        limit_type: row.limit_type,
        jurisdiction: row.jurisdiction,
      })
      .first();
    if (existing) continue;
    const inserted = await knex('product_limits').insert(row).returning('id');
    const insertedId = inserted?.[0]?.id ?? inserted?.[0] ?? null;
    await recordSeedAudit(knex, insertedId, row);
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('product_limits'))) return;
  for (const row of BLACKOUT_ROWS) {
    await knex('product_limits')
      .where({
        match_type: row.match_type,
        limit_type: row.limit_type,
        jurisdiction: row.jurisdiction,
        description: row.description,
      })
      .delete();
  }
};

exports.BLACKOUT_ROWS = BLACKOUT_ROWS;
exports.AUDIT_ACTION = AUDIT_ACTION;
