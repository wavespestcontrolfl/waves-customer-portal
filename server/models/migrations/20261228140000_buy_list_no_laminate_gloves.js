'use strict';

/**
 * The barrier laminate gloves come off the Buy list (owner 2026-12-28, asked to take them off: "Yes, and replace it with the blue gloves.").
 *
 * Closed as not buying, the same as the office's own answer, so it stays in the history. Only the line that
 * 20261228100100_buy_list_from_past_work loaded, and only while it is open: an answer already given stands.
 * down() is a no-op: nobody asked for it back.
 */
const LINE = '20261228-1001-4000-8000-000000000020';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('item_asks'))) return;
  const closed = await knex('item_asks').where({ client_id: LINE, status: 'open' }).update({ status: 'declined', closed_at: knex.fn.now() });
  if (!closed) console.warn('[20261228140000_buy_list_no_laminate_gloves] no open line to close');
  if (!closed || !(await knex.schema.hasTable('audit_log'))) return;
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: 'migration:20261228140000_buy_list_no_laminate_gloves:closed', resource_type: 'item_asks', resource_id: null,
    metadata: { clientId: LINE }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
