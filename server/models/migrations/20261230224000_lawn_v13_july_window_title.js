/**
 * The v13 July window's title names no product. Every plan's July visit reads this one window (its title goes on the job card and the
 * completion record), but only the 12-visit plan spreads the 0-0-50 that 20261230223000 added. "July Potassium Feeding (spreader)" becomes
 * "July Lawn Visit", with the title inside the note template and the report context. A window an admin edited since is left alone.
 *
 * down() puts the title back, except while a visit or completion references v13 (as in 20261230223000, whose own down() needs its title).
 */
const { isDeepStrictEqual } = require('node:util');
const { V13_VERSION } = require('./20261005120000_lawn_protocol_v13_staged');
const { WINDOW_KEY, NEW_WINDOW } = require('./20261230223000_lawn_v13_july_potassium');
const { anyV13ProtocolReferenced } = require('../../services/lawn-v13-rollback-guard');

const MIGRATION = '20261230224000_lawn_v13_july_window_title';
const TITLE = 'July Lawn Visit';
const TABLES = ['lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_audit_log'];
const titled = (title) => ({
  title,
  customer_note_templates: NEW_WINDOW.customer_note_templates.map((text) => text.replace(NEW_WINDOW.title, title)),
  service_report_context: { ...NEW_WINDOW.service_report_context, title },
});
const BEFORE = titled(NEW_WINDOW.title);
const AFTER = titled(TITLE);

async function retitle(knex, from, to, action) {
  const windows = await knex('lawn_protocol_windows as w').join('lawn_protocols as p', 'p.id', 'w.lawn_protocol_id')
    .where({ 'p.version': V13_VERSION, 'w.window_key': WINDOW_KEY })
    .select('w.id', 'w.lawn_protocol_id', 'w.title', 'w.customer_note_templates', 'w.service_report_context');
  for (const { id, lawn_protocol_id: protocolId, ...stored } of windows) {
    if (!isDeepStrictEqual(stored, from)) {
      console.log(`[${MIGRATION}] July window ${id} is not as expected, left alone`);
      continue;
    }
    await knex('lawn_protocol_windows').where({ id }).update({
      title: to.title, customer_note_templates: JSON.stringify(to.customer_note_templates), service_report_context: JSON.stringify(to.service_report_context), updated_at: knex.fn.now(),
    });
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: protocolId, actor_name: 'migration 20261230224000', entity_type: 'window', entity_id: id, action,
      changed_fields: JSON.stringify(Object.keys(to)), before_snapshot: JSON.stringify(from), after_snapshot: JSON.stringify(to), metadata: JSON.stringify({ migration: MIGRATION }),
    });
  }
}

async function hasAll(knex) {
  for (const table of TABLES) if (!(await knex.schema.hasTable(table))) return false;
  return true;
}

exports.up = async function up(knex) {
  if (await hasAll(knex)) await retitle(knex, BEFORE, AFTER, 'v13_july_window_title');
};

exports.down = async function down(knex) {
  if (!(await hasAll(knex)) || await anyV13ProtocolReferenced(knex)) return;
  await retitle(knex, AFTER, BEFORE, 'v13_july_window_title_down');
};

Object.assign(exports, { MIGRATION, TITLE, BEFORE, AFTER });
