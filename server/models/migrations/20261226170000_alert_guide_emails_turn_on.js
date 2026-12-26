'use strict';

/**
 * The iPhone and Android alert guides (seeded by 20261120200000) send customers to Service notifications and name
 * its old buttons. Those settings are now the Visit reminders screen, with one "Turn on" button (owner 2026-12-26).
 *
 * Applied only where the active version still carries a seeded sentence; an edited email keeps its words.
 */
const KEYS = ['howto.alerts_iphone', 'howto.alerts_android'];
// [seeded, new]
const SENTENCES = [
  ['Open the Waves app, tap Visits and scroll down to Service notifications. It should say "This device is connected." If you see Connect this device or Turn on app notifications, tap it.',
    'Open the Waves app, tap Visits, then Visit reminders. If you see Turn on, tap it.'],
  ['Use the choices under Service notifications in the same place.', 'Use the choices on the same screen.'],
];

const swap = (text, pairs) => pairs.reduce((words, [from, to]) => words.replace(from, to), text);

async function rewrite(knex, pairs) {
  if (!(await knex.schema.hasTable('email_templates')) || !(await knex.schema.hasTable('email_template_versions'))) return;
  const versions = await knex('email_template_versions')
    .whereIn('id', knex('email_templates').whereIn('template_key', KEYS).select('active_version_id'));
  for (const version of versions) {
    const blocks = typeof version.blocks === 'string' ? JSON.parse(version.blocks) : version.blocks;
    if (!Array.isArray(blocks)) continue;
    const next = blocks.map((block) => (typeof block?.content === 'string' ? { ...block, content: swap(block.content, pairs) } : block));
    if (next.every((block, index) => block?.content === blocks[index]?.content)) continue;
    await knex('email_template_versions').where({ id: version.id }).update({ blocks: JSON.stringify(next), updated_at: new Date() });
  }
}

exports.up = (knex) => rewrite(knex, SENTENCES);
exports.down = (knex) => rewrite(knex, SENTENCES.map(([from, to]) => [to, from]));
exports.swapNew = (text) => swap(text, SENTENCES);
