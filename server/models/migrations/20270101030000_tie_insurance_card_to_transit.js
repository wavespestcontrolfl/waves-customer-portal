'use strict';

/**
 * Ties the insurance card already on file to the 2024 Ford Transit (owner 2026-12-31: "tie the existing insurance card to the
 * Transit after merge"), so it opens on the Truck tab. Only when there is exactly one such card and one such truck. Otherwise it
 * changes nothing and says so, and the office picks the vehicle in Staff, Documents.
 */
const { recordAuditEvent } = require('../../services/audit-log');

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('company_documents')) || !(await knex.schema.hasColumn('company_documents', 'equipment_id'))) return;
  const trucks = await knex('equipment').where({ category: 'vehicle', asset_tag: 'VEH-001', make: 'Ford', year: 2024, status: 'active' }).select('id');
  const cards = await knex('company_documents').where({ category: 'insurance', is_archived: false }).select('id', 'equipment_id');
  if (trucks.length !== 1 || cards.length !== 1 || cards[0].equipment_id) {
    console.warn(`[insurance-card] not tied: ${trucks.length} trucks, ${cards.length} cards, already tied: ${Boolean(cards[0]?.equipment_id)}`);
    return;
  }
  await knex('company_documents').where({ id: cards[0].id }).whereNull('equipment_id').update({ equipment_id: trucks[0].id, updated_at: new Date() });
  await recordAuditEvent({
    actor_type: 'system',
    action: 'company_document.updated',
    resource_type: 'company_documents',
    resource_id: cards[0].id,
    metadata: { equipment_id: trucks[0].id, migration: '20270101030000' },
    critical: true,
    trx: knex,
  });
  console.log('[insurance-card] tied the card on file to the Transit');
};

// The link may have been changed by the office since, so it stays.
exports.down = async function down() {};
