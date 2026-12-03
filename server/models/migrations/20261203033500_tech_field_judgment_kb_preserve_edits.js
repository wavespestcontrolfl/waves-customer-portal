/**
 * Supersede rollback-ownership metadata on the three field-judgment KB articles
 * seeded by `20261203033000_tech_field_judgment_kb_articles` so rolling back
 * cannot delete rows an administrator subsequently edited.
 *
 * Why a new migration:
 *   `20261203033000_tech_field_judgment_kb_articles` was already pushed and is
 *   frozen. Its `down()` removes rows whose `metadata->>'seededByMigration'`
 *   equals `20261203033000_tech_field_judgment_kb_articles`, whereas
 *   `PUT /api/admin/knowledge/article/:id` preserves `metadata` on admin edits.
 *   Moving that tag to `originalSeedMigration` preserves any subsequent admin
 *   edits on rollback while retaining full provenance in both `metadata` and
 *   `audit_log`.
 */
const MIGRATION = '20261203033500_tech_field_judgment_kb_preserve_edits';
const PRIOR_MIGRATION = '20261203033000_tech_field_judgment_kb_articles';
const AUDIT_ACTION = 'knowledge_base.tech_field_rules_preserve_edits';

const TARGETS = [
  {
    path: 'protocols/pest-cockroach-field-judgment-rules.md',
    slug: 'pest-cockroach-field-judgment-rules',
  },
  {
    path: 'protocols/termite-wdo-field-judgment-rules.md',
    slug: 'termite-wdo-field-judgment-rules',
  },
  {
    path: 'protocols/mosquito-field-judgment-rules.md',
    slug: 'mosquito-field-judgment-rules',
  },
];

function parseMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) || {}; } catch { return {}; }
  }
  return typeof raw === 'object' ? { ...raw } : {};
}

async function runUp(trx) {
  if (!(await trx.schema.hasTable('knowledge_base'))) return;
  const hasAudit = await trx.schema.hasTable('audit_log');
  const now = new Date();

  for (const target of TARGETS) {
    const rows = await trx('knowledge_base')
      .where((qb) => qb.where('path', target.path).orWhere('slug', target.slug))
      .orderBy('id', 'asc')
      .forUpdate();

    for (const row of rows) {
      const meta = parseMetadata(row.metadata);
      if (meta.seededByMigration !== PRIOR_MIGRATION) continue;

      const nextMeta = { ...meta };
      delete nextMeta.seededByMigration;
      nextMeta.originalSeedMigration = PRIOR_MIGRATION;
      nextMeta.rollbackProtectedBy = MIGRATION;

      await trx('knowledge_base')
        .where({ id: row.id })
        .update({
          metadata: JSON.stringify(nextMeta),
          updated_at: now,
        });

      if (hasAudit) {
        const { recordAuditEvent } = require('../../services/audit-log');
        await recordAuditEvent({
          actor_type: 'system',
          action: AUDIT_ACTION,
          resource_type: 'knowledge_base',
          resource_id: String(row.id),
          metadata: {
            migration: MIGRATION,
            priorMigration: PRIOR_MIGRATION,
            path: target.path,
            slug: target.slug,
          },
          critical: true,
          trx,
        });
      }
    }
  }
}

exports.up = (knex) => (knex.isTransaction ? runUp(knex) : knex.transaction(runUp));

// Documented no-op (waves-db rule for data seeds that must preserve admin edits):
// re-arming `seededByMigration` on down() would expose human-edited articles
// to deletion by 20261203033000's rollback. Audit rows retain full provenance.
exports.down = async function down() {};

exports._MIGRATION = MIGRATION;
exports._PRIOR_MIGRATION = PRIOR_MIGRATION;
exports._AUDIT_ACTION = AUDIT_ACTION;
exports._TARGETS = TARGETS;
