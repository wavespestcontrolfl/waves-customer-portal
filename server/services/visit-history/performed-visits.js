/**
 * Which past visits count as performed, customer-visible history, and whether
 * a customer already has one on a service line.
 */

const { applyCustomerVisibleServiceRecordFilter } = require('./history-filter');

// Outcomes where nothing was performed — the same set the recap flow uses
// (pest-recap.js) and the completion flow's visitPerformed/incomplete split.
// Such a visit neither gets the first-visit activity rating default nor
// counts as a prior visit.
const NON_PERFORMED_VISIT_OUTCOMES = Object.freeze(['inspection_only', 'customer_declined', 'incomplete']);

function isPerformedVisitOutcome(visitOutcome) {
  return !NON_PERFORMED_VISIT_OUTCOMES.includes(String(visitOutcome || 'completed'));
}

// The history a first visit is judged against, as a filter on a
// service_records query aliased `alias`: completed, customer-visible,
// performed visits on the given line — legacy rows with no service_line
// count too. `serviceLine` is a value; `serviceLineColumn` correlates
// with an outer row's line instead. One definition, shared by
// customerHasPriorVisitOnLine and the email-division activity averages'
// reconstruction of pre-flag defaults (owner ruling 2026-09-29).
function applyPerformedVisitHistoryFilter(query, { alias = 'service_records', serviceLine = null, serviceLineColumn = null } = {}) {
  query.where(`${alias}.status`, 'completed');
  applyCustomerVisibleServiceRecordFilter(query, { alias });
  query.whereRaw(
    `COALESCE(${alias}.structured_notes->>'visitOutcome', '') NOT IN (${NON_PERFORMED_VISIT_OUTCOMES.map(() => '?').join(', ')})`,
    NON_PERFORMED_VISIT_OUTCOMES,
  );
  if (serviceLine || serviceLineColumn) {
    query.where(function priorServiceLine() {
      if (serviceLineColumn) this.whereColumn(`${alias}.service_line`, serviceLineColumn);
      else this.where(`${alias}.service_line`, serviceLine);
      this.orWhereNull(`${alias}.service_line`);
    });
  }
  return query;
}

// A missing customer never reads as new.
async function customerHasPriorVisitOnLine(knex, { customerId, serviceLine, excludeServiceRecordId = null }) {
  if (!customerId) return true;
  const query = knex('service_records').where('customer_id', customerId);
  applyPerformedVisitHistoryFilter(query, { serviceLine });
  if (excludeServiceRecordId) query.whereNot('id', excludeServiceRecordId);
  return Boolean(await query.first('id'));
}

module.exports = {
  applyPerformedVisitHistoryFilter,
  NON_PERFORMED_VISIT_OUTCOMES,
  isPerformedVisitOutcome,
  customerHasPriorVisitOnLine,
};
