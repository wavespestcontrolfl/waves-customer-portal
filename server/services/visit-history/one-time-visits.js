/**
 * Whether a visit is a one-time treatment rather than part of a recurring
 * plan. Re-service and callback visits are extra visits on an active plan,
 * so they are never one-time.
 */

const { resolveCompletionProfileForScheduledService } = require('../service-completion-profiles');

// The explicit one-time / single-visit markers Waves writes in
// service_records.service_type ("One-Time Pest Treatment", "Single Visit
// Mosquito Event"). A label with no cadence word ("General Pest Control") is
// not one-time.
function isOneTimeServiceLabel(serviceTypeText) {
  if (!serviceTypeText || typeof serviceTypeText !== 'string') return false;
  return /\b(one[-\s]?time|one[-\s]?off|single[-\s]?visit|just[-\s]?once|spot[-\s]?treatment)\b/i.test(serviceTypeText);
}

// The billing profile catches one-time services whose names carry no cadence
// word (tick control, fire ant, nest removals). `scheduledService` is a
// scheduled_services row. Errors reach the caller.
async function isOneTimeBilledService(scheduledService, knex) {
  const profile = await resolveCompletionProfileForScheduledService(scheduledService, knex);
  return String(profile?.billingType || '').toLowerCase() === 'one_time'
    && profile?.serviceKey !== 'pest_re_service';
}

// One completed service record. A failed lookup reads as not one-time.
async function isOneTimeVisit(serviceRecord, knex) {
  if (!serviceRecord) return false;
  if (isOneTimeServiceLabel(serviceRecord.service_type)) return true;
  if (serviceRecord.is_callback || !serviceRecord.scheduled_service_id) return false;
  try {
    const row = await knex('scheduled_services')
      .where({ id: serviceRecord.scheduled_service_id })
      .first('id', 'service_id', 'service_type', 'service_key_snapshot', 'is_recurring');
    return row ? await isOneTimeBilledService(row, knex) : false;
  } catch {
    return false;
  }
}

module.exports = { isOneTimeServiceLabel, isOneTimeBilledService, isOneTimeVisit };
