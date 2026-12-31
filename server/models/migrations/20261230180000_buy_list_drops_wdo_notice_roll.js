'use strict';

/**
 * A WDO inspection posts the termite protection notice we already stock (owner 2026-12-30), so the roll of separate WDO inspection
 * notices comes off the Buy list. Only that line, and only while it is open: one already bought or closed stays as it is. The audit row
 * holds its id. down() is a documented no-op: the list is the office's to edit.
 */
const MIGRATION = '20261230180000_buy_list_drops_wdo_notice_roll';
const LINE = { client_id: '20261228-1001-4000-8000-000000000016', name: 'WDO inspection notice stickers, roll, 5.45 x 4 in', status: 'open' };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('item_asks'))) return;
  const [row] = await knex('item_asks').where(LINE).update({ status: 'declined', closed_at: knex.fn.now() }).returning('id');
  if (!row || !(await knex.schema.hasTable('audit_log'))) return;
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({ actor_type: 'system', action: 'buy_list_line_declined', resource_type: 'item_asks',
    resource_id: row.id, metadata: { migration: MIGRATION, name: LINE.name }, critical: true, trx: knex });
};

exports.down = async function down() {};
