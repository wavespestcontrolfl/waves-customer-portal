'use strict';

// The rodent guide's monthly station check names the key that opens the stations (owner 2026-12-31: the bait box key goes on the
// bait box Brief and SOP "and whatever else"). It replaces one exact phrase, so office edits stay; a phrase that is not there is
// logged. down() is a documented no-op: it would erase office edits made since.

const PATH = 'protocols/rodent-service-phases.md';
const FROM = '1. **Inspect exterior bait/monitoring stations.** Check for activity';
const TO = '1. **Inspect exterior bait/monitoring stations.** Bring the EVO station key to open each one. Check for activity';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  const row = await knex('knowledge_base').where({ path: PATH }).forUpdate().first();
  if (!row) return;
  const before = String(row.content || '');
  if (!before.includes(FROM)) {
    console.warn(`[rodent-guide-station-key] ${PATH}: left alone, phrase not found`);
    return;
  }
  const content = before.replace(FROM, () => TO);
  await knex('knowledge_base').where({ id: row.id }).update({
    content,
    word_count: content.split(/\s+/).filter(Boolean).length,
    version: (Number(row.version) || 1) + 1,
    updated_at: knex.fn.now(),
  });
};

exports.down = async function down() {};
