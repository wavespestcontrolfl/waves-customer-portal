// Canonical "is a real customer" pipeline stages — shared so every KPI surface
// (dashboard tiles, Intelligence Bar, BI agent) counts customers the same way
// and can't drift. `customers.active` defaults to TRUE for CRM lead rows, so it
// does NOT distinguish customers from leads; pipeline_stage does. Mirrors the
// app's existing real-customer predicate (admin-customers.js, pipeline-manager.js,
// document-template-bulk-send.js) — owner-confirmed.
//
// NOTE: this excludes booked customers still stuck at new_lead (the lead-book
// reuse path doesn't promote pipeline_stage) — tracked as a data follow-up
// (promote stage on booking + backfill + persist customer_since).
const CUSTOMER_STAGES = ['active_customer', 'won', 'at_risk'];

// Stages meaning the row WAS a customer, so an existing member_since is their
// real start and every reactivation path must PRESERVE it (a member_since on a
// pre-sale lead stage is just an intake date and gets overwritten on
// conversion). Shared so booking promotion, proposal wins, estimate
// conversion, lead booking, IB edits, and the stage routes can't drift.
// ⚠️ Deliberately NOT used by churn analytics (retention cohort, churn
// pareto, MRR bridge churn attribution): `past_customer` is an archival
// label for stale/one-time relationships (owner ruling 2026-08-07), NOT a
// churn event — those surfaces stay keyed on churned/dormant + churned_at so
// bulk re-stages can never fake a churn spike.
const FORMER_CUSTOMER_STAGES = ['churned', 'past_customer', 'dormant'];

// Every legal pipeline_stage value — the validation set for ANY writer that
// accepts a stage from outside (admin routes, Intelligence Bar single+bulk).
// An invalid stage must be rejected BEFORE lifecycle stamps run, or a typo'd
// stage could clear churn history while persisting an unsupported value.
const ALL_PIPELINE_STAGES = [
  'new_lead', 'contacted', 'estimate_sent', 'estimate_viewed', 'follow_up',
  'negotiating', 'won', 'active_customer', 'at_risk', 'churned', 'past_customer', 'lost', 'dormant',
];

const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');

// A live customer right now = in a customer stage AND active AND not soft-deleted.
function whereLiveCustomer(qb) {
  return qb.where('active', true).whereNull('deleted_at').whereIn('pipeline_stage', CUSTOMER_STAGES);
}

// When the customer churned, if that was after `since` (a call, a text, a promise), else null: whatever staff still
// owed them from before is moot. churned_at is a DATE, so a churn on the same ET day as `since` is told apart by
// pipeline_stage_changed_at, which is the churn's own time only while the stage is still 'churned'. Callers decide
// whether the customer is gone NOW (churned_at is history a returned customer can still carry).
// Needs: churned_at, pipeline_stage, pipeline_stage_changed_at.
function churnedAfter(customer, since) {
  const churnDay = dateOnlyString(customer?.churned_at);
  const from = since ? new Date(since) : null;
  if (!validDateOnly(churnDay) || !from || Number.isNaN(from.getTime())) return null;
  const sinceDay = etDateString(from);
  if (churnDay !== sinceDay) return churnDay > sinceDay ? parseETDateTime(`${churnDay}T12:00`) : null;
  if (customer.pipeline_stage !== 'churned' || !customer.pipeline_stage_changed_at) return null;
  const changedAt = new Date(customer.pipeline_stage_changed_at);
  return changedAt > from ? changedAt : null;
}

// The same rule in SQL, true when the customer in `customerCol` has left since `sinceSql` (both trusted column SQL).
const customerLeftSql = (customerCol, sinceSql) => `EXISTS (SELECT 1 FROM customers left_c WHERE left_c.id = ${customerCol}
  AND left_c.pipeline_stage = 'churned' AND (left_c.churned_at > (${sinceSql} AT TIME ZONE 'America/New_York')::date
    OR (left_c.churned_at = (${sinceSql} AT TIME ZONE 'America/New_York')::date AND left_c.pipeline_stage_changed_at > ${sinceSql})))`;
// A quote or a lead (`t` is its table or alias) nobody chases any more: its customer has left since they last had to do
// with it. Opening the quote or tapping its link, or (a lead) calling or texting us, after leaving is somebody coming back, so it counts again.
// So does a draft staff wrote for the lead after that (`draftAt`, its created_at).
// The touches are the call list's own (lastEngagementMs, shared/estimate-call-today.cjs), a "still deciding" answer included:
// read once for all quotes, because activity_log has no index on estimate_id.
const toldAfterLeavingSql = `SELECT told.estimate_id FROM activity_log told JOIN estimates told_e ON told_e.id = told.estimate_id
  WHERE told.action = 'estimate_customer_still_deciding'
    AND NOT ${customerLeftSql('told_e.customer_id', "COALESCE((told.metadata->>'reason_at')::timestamptz, told.created_at)")}`;
const quoteCustomerLeftSql = (t) => `(${customerLeftSql(`${t}.customer_id`, `GREATEST(${t}.created_at, ${t}.sent_at, ${t}.viewed_at, ${t}.last_viewed_at,
  (SELECT MAX(tap.last_clicked_at) FROM short_codes tap WHERE tap.entity_type = 'estimates' AND tap.entity_id = ${t}.id))`)} AND ${t}.id NOT IN (${toldAfterLeavingSql}))`;
const leadCustomerLeftSql = (t, draftAt = 'NULL') => customerLeftSql(`${t}.customer_id`, `GREATEST(${t}.created_at, ${draftAt}, ${['call_log', 'sms_log']
  .map((log) => `(SELECT MAX(wrote.created_at) FROM ${log} wrote WHERE wrote.customer_id = ${t}.customer_id AND wrote.direction = 'inbound')`).join(', ')})`);

// Marks each call_log row ({ customer_id, created_at }) whose linked customer has left since the call with
// `customer_left_at`: nothing agreed on it is still to be booked (owner 2026-12-28). A call after the churn (a
// customer coming back) and an unlinked call are never marked. Returns the same rows.
async function loadCustomerLeft(conn, calls) {
  const ids = [...new Set(calls.map((call) => call.customer_id).filter(Boolean))];
  if (!ids.length) return calls;
  const churned = await conn('customers').whereIn('id', ids).where({ pipeline_stage: 'churned' })
    .select('id', 'churned_at', 'pipeline_stage', 'pipeline_stage_changed_at');
  const byId = new Map(churned.map((customer) => [customer.id, customer]));
  for (const call of calls) call.customer_left_at = churnedAfter(byId.get(call.customer_id), call.created_at);
  return calls;
}

// Conversion date for KPI windows (an ET DATE): member_since (the "became a
// customer" date) when set, else created_at as an ET date. The fallback is
// defensive — most customer-creation paths stamp member_since (book route,
// estimate-converter, stage routes, IB tools), but new/other paths (e.g.
// quick-add, imports) may not, and for a directly-created customer created_at IS
// the conversion date. So a row is never silently dropped from new-customer /
// retention / acquisition windows. created_at is timestamptz → AT TIME ZONE once.
const CONVERSION_DATE_SQL = "COALESCE(member_since, (created_at AT TIME ZONE 'America/New_York')::date)";

// Lifecycle field stamps to apply when a customer's pipeline_stage CHANGES —
// the single source of truth for member_since / churned_at / active
// consistency, shared by the admin stage routes, the general customer edit,
// and the Intelligence Bar single-update path (bulk mirrors it in SQL).
// `today` is the ET calendar date — member_since and churned_at are DATE
// columns, so a JS Date would land on the wrong day after ET midnight.
// Returns {} for a no-op (same-stage) save so it never resets
// pipeline_stage_changed_at or restamps churned_at on a churned→churned
// re-save.
function stageLifecycleStamps(oldStage, newStage, customer, { today, churnReason, churnReasonCode } = {}) {
  if (newStage === oldStage) {
    // No-op (same-stage) save: never restamp churned_at / pipeline_stage_changed_at,
    // but still let an admin correct/add a churn reason or taxonomy code on an
    // already-churned row.
    if (newStage !== 'churned') return {};
    const patch = {};
    if (churnReason) patch.churn_reason = churnReason;
    if (churnReasonCode) patch.churn_reason_code = churnReasonCode;
    return patch;
  }
  const stamps = { pipeline_stage_changed_at: new Date() };
  if (newStage === 'churned') {
    // Always timestamp the churn so retention can see it; reason optional. Set
    // the reason explicitly (to the new value or null) so a stale reason from a
    // prior churn never carries over to a fresh one.
    stamps.churned_at = today;
    stamps.churn_reason = churnReason || null;
    if (churnReasonCode !== undefined || customer?.churn_reason_code) {
      stamps.churn_reason_code = churnReasonCode || null;
    }
  } else {
    // Churn stamps clear ONLY on a real reactivation — entry into a live
    // CUSTOMER_STAGE (codex #3282 r1+r3 P2s): archival/lateral moves
    // (past_customer, dormant, lost, back-to-lead) preserve the original
    // cancellation history; clearing on any non-churned target would lose
    // churned_at forever on a past_customer → dormant/lost relabel and
    // shift churn reporting to the later stage-change date.
    if (CUSTOMER_STAGES.includes(newStage)) {
      // Keyed on the STAMP's presence, not just oldStage, since churned_at or
      // a backfilled churn_reason_code can exist on a dormant/non-churned row.
      if (oldStage === 'churned' || customer.churned_at || customer.churn_reason_code) {
        stamps.churned_at = null;
        stamps.churn_reason = null;
        stamps.churn_reason_code = null;
        // The churn EPISODE (cancellation-processor mints it) ends with the
        // reactivation — the next churn is a new one with fresh side effects.
        stamps.churn_episode_id = null;
      }
      // Entering a live customer stage is a (re)activation: the row must be
      // live for whereLiveCustomer or the UI shows an active stage the
      // metrics can't see (codex #3282 audit P1 — churned rows archived as
      // past_customer kept active=false through a later stage reactivation).
      stamps.active = true;
      if (![...CUSTOMER_STAGES, ...FORMER_CUSTOMER_STAGES].includes(oldStage)) {
        // Converting from a lead stage → member_since is the conversion date,
        // overwriting any lead-intake date a capture path stamped earlier.
        stamps.member_since = today;
      } else if (!customer.member_since) {
        // Re-activating a former customer with no recorded start — best effort.
        stamps.member_since = today;
      }
    }
  }
  return stamps;
}

// Booking always means an ACTIVE customer — the promotion every booking path
// owes the customer row when a lead converts (mirrors the admin-leads
// schedule-appointment route; shared so the paths can't drift):
//  1) stage promotion only when still in a lead/churned stage — the create
//     paths insert 'won' directly and a live-stage customer is left alone;
//     member_since keeps a former customer's real start (churned/dormant
//     re-booking) but overwrites a lead's intake date with today's ET date.
//  2) reactivation — always flip a deactivated or churn-stamped row back to
//     active and clear churn, even one already in a customer stage.
// `database` is the knex instance or an open transaction; returns whether a
// write happened. No internal try/catch: inside a transaction a swallowed SQL
// error would leave the txn aborted and doom the commit — callers own
// containment.
// `serviceType` — the booked service. A Waves Assessment is NOT a win (owner
// ruling 2026-09-08, services/assessment-booking.js): the owner is going out
// to look and quote, nothing has sold, so the row keeps its lead stage and
// no member_since is stamped. Callers that know what was booked pass it;
// the deal converts later on quote acceptance / a paid booking as usual.
async function promoteCustomerOnBooking(database, customerId, { serviceType = null } = {}) {
  if (!customerId) return false;
  if (require('./assessment-booking').isAssessmentServiceType(serviceType)) return false;
  const customer = await database('customers')
    .where({ id: customerId })
    .first('id', 'pipeline_stage', 'member_since', 'active', 'churned_at');
  if (!customer) return false;
  const inCustomerStage = CUSTOMER_STAGES.includes(customer.pipeline_stage);
  const updates = {};
  if (!inCustomerStage) {
    updates.pipeline_stage = 'won';
    updates.pipeline_stage_changed_at = new Date();
    updates.member_since = FORMER_CUSTOMER_STAGES.includes(customer.pipeline_stage)
      ? (customer.member_since || etDateString())
      : etDateString();
  }
  if (!inCustomerStage || customer.active === false || customer.churned_at) {
    updates.active = true;
    updates.churned_at = null;
    updates.churn_reason = null;
    updates.churn_reason_code = null;
    updates.churn_episode_id = null;
  }
  if (!Object.keys(updates).length) return false;
  updates.updated_at = new Date();
  await database('customers').where({ id: customerId }).update(updates);
  return true;
}

module.exports = {
  churnedAfter, loadCustomerLeft, quoteCustomerLeftSql, leadCustomerLeftSql,
  CUSTOMER_STAGES, FORMER_CUSTOMER_STAGES, ALL_PIPELINE_STAGES, whereLiveCustomer,
  CONVERSION_DATE_SQL, stageLifecycleStamps, promoteCustomerOnBooking,
};
