const db = require('../../models/db');
const { lateLinesOut } = require('../lawn-weed-mix');
const { minutesFromElapsed } = require('../../utils/duration-minutes');

function computeOnSiteMin(record = {}) {
  const explicit = minutesFromElapsed(record.timeOnSite);
  if (explicit > 0) return explicit;
  const allocation = record.visitDurationAllocation;
  if (allocation?.version === 1
    && Object.prototype.hasOwnProperty.call(allocation, 'allocatedMinutes')
    && (allocation.allocatedMinutes === null
      || (Number.isInteger(allocation.allocatedMinutes) && allocation.allocatedMinutes >= 0))) {
    return allocation.allocatedMinutes;
  }
  if (!record.started_at || !record.ended_at) return null;
  const started = new Date(record.started_at).getTime();
  const ended = new Date(record.ended_at).getTime();
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return null;
  const minutes = Math.round((ended - started) / 60000);
  return minutes >= 0 ? minutes : null;
}

async function computeLinearFt(serviceRecordId, knex = db, structuredNotes = null) {
  const rows = await knex('service_products')
    .where({ service_record_id: serviceRecordId, area_unit: 'linear_ft' })
    .select('product_id', 'area_addon_key', 'area_value').then(lateLinesOut(knex, { id: serviceRecordId, structured_notes: structuredNotes }));
  const total = rows.reduce((sum, row) => sum + Number(row.area_value || 0), 0);
  return total > 0 ? Math.round(total) : null;
}

module.exports = {
  computeLinearFt,
  computeOnSiteMin,
};
