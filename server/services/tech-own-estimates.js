/**
 * A technician's estimates, newest first (owner 2026-12-30): every estimate of a customer on their route, whoever made it,
 * and the ones they made, on their route or not. No staff notes, costs or discounts.
 */
const db = require('../models/db');
const { technicianCustomerIdsSubquery } = require('./technician-visit-scope');
const logger = require('./logger');
const { isCommercialProposalData } = require('./estimate-proposal');
const { EARLIER_SEND } = require('./tech-client-estimates');

// An estimate for several homes, for the home a customer is moving to, or a commercial proposal: each can reach a home or a
// payer off the technician's route. And one whose last send failed, or may have gone: the office finishes that.
const withOffice = ({ estimate_group_id: group, estimate_data: data, last_send_error: failed }) => Boolean(group) || Boolean(data?.move?.moveId)
  || EARLIER_SEND.includes(failed) || isCommercialProposalData(data);

const LIST_LIMIT = 200;
const money = (value) => (Number(value) > 0 ? Math.round(Number(value) * 100) / 100 : null);
// Once the customer has answered, or it ran out, there is nothing left to edit.
const EDITABLE = new Set(['draft', 'sent', 'viewed', 'send_failed']);

// Whether the customer's page opens for staff: the verdicts that page itself uses.
function opens(row) {
  const { isEstimateCustomerViewable, adminDraftPreviewEligible } = require('../routes/estimate-public');
  return isEstimateCustomerViewable(row) || adminDraftPreviewEligible(row, '1');
}

// What Edit opens: the estimate itself for a customer on their route, else their own walk-up quote while it lasts.
function editIdOf(row, now) {
  if (!EDITABLE.has(row.status)) return null;
  if (row.on_route) return `estimate-${row.id}`;
  return row.intake_id && new Date(row.intake_expires_at) > now ? row.intake_id : null;
}

// What the shared menu goes by (client estimateRowActions.jsx), for an estimate the technician may act on (tech-estimate-actions.js):
// null for every other one. Why the customer said no is the office's, so only "opened, then ran out" is told, never a reason.
const hasMenu = (row) => row.on_route && !withOffice(row);
function menuFields(row, { handlesBilling, followedUp, riskReview }) {
  if (!hasMenu(row)) return null;
  const openedThenRanOut = row.disposition === 'expired_viewed' && row.disposition_source !== 'staff';
  return {
    customerId: row.customer_id, customerName: row.customer_name, customerPhone: row.email_only ? null : row.customer_phone, address: row.address, followedUp: followedUp.has(row.id),
    source: row.source, viewedAt: row.viewed_at, expiresAt: row.expires_at, showOneTimeOption: row.show_one_time_option === true,
    billByInvoice: row.bill_by_invoice === true, disposition: openedThenRanOut ? row.disposition : null,
    undeliveredSelfServe: require('./self-serve-estimates').isUndeliveredSelfServe(row.source, row.estimate_data), canWin: handlesBilling,
    extendEligible: require('./estimate-extension').isExtendEligibleRow(row), riskTypeNeedsReview: riskReview.has(row.id),
    repricePending: require('./estimate-clarify-asks').repricePendingActive(row.estimate_data?.estimatorEngine),
  };
}

// The estimates a person already followed up on since the customer last looked: the office's own rule and lookups, answered as a
// yes. A lookup that fails says no, as on the office's list.
async function followedUpIds(estimates) {
  const callList = require('./estimate-call-list');
  const { staffFollowedUp } = require('../../shared/estimate-call-today.cjs');
  const ids = estimates.map((e) => e.id);
  const [clicks, handled, called, outcomes, deciding] = await Promise.all([
    callList.clickStatsByEstimateId(db, ids), callList.handledByEstimateId(db, estimates), callList.lastCalledAtByEstimateId(db, estimates),
    callList.lastCallOutcomeByEstimateId(db, ids), callList.stillDecidingByEstimateId(db, ids),
  ].map((read) => read.catch((err) => { logger.warn(`[tech-estimates] follow-up read failed (${err.code || 'no code'})`); return new Map(); })));
  return new Set(estimates.filter((e) => staffFollowedUp({
    ...handled.get(e.id),
    ...callList.callTodayFields(e, { lastClickedAt: clicks.get(e.id)?.last_clicked_at, lastCalledAt: called.get(e.id), lastCallOutcome: outcomes.get(e.id), stillDeciding: deciding.get(e.id) }),
  })).map((e) => e.id));
}

// The ones whose business type the office has not settled: not won until then. The rule reads the whole saved quote.
async function riskReviewIds(estimates) {
  const { commercialRiskTypeReviewNeeded } = require('./estimate-delivery-options');
  const saved = await db('estimates').whereIn('id', estimates.map((e) => e.id)).select('id', 'estimate_data');
  return new Set(saved.filter((e) => commercialRiskTypeReviewNeeded(e.estimate_data)).map((e) => e.id));
}

function estimateRow(row, now = new Date()) {
  return {
    id: row.id,
    name: [row.submitted_first_name, row.submitted_last_name].filter(Boolean).join(' ') || row.customer_name || null,
    address: String(row.submitted_address || row.address || '').split(',')[0].trim() || null,
    status: row.status,
    createdAt: row.created_at,
    sentAt: row.sent_at || null,
    acceptedAt: row.accepted_at || null,
    monthlyTotal: money(row.monthly_total),
    // The customer picks one or the other. The one-time price they see is not this total, so it is not shown.
    oneTimeInstead: row.show_one_time_option === true,
    oneTimeTotal: row.show_one_time_option ? null : money(row.onetime_total),
    token: (row.intake_id || row.on_route) && opens(row) ? row.token : null, // for Preview
    editIntakeId: editIdOf(row, now),
  };
}

// The estimates a technician's screens may name: not one put away by the office, a customer's own checkout in progress, or a
// walk-up quote taken back. The estimate screen refuses those (tech-client-estimates.js). `alias` is the estimates table in `query`.
const namedToTechnicians = (query, alias) => query.whereNull(`${alias}.archived_at`)
  .whereRaw('??.source IS DISTINCT FROM ?', [alias, 'one_tap_purchase'])
  .whereNotExists(db('tech_walkup_intakes').whereRaw('estimate_id = ??.id', [alias]).whereNotNull('revoked_at').select(db.raw('1')));

// Customers on the technician's route. A visit outlives an archived customer, so that is asked too.
const routeCustomers = (technicianId) => db('customers').whereNull('deleted_at')
  .whereIn('id', technicianCustomerIdsSubquery({ techRole: 'technician', technicianId }, db)).select('id');

async function listOwnEstimates(technicianId, { now = new Date(), handlesBilling = false } = {}) {
  const rows = await namedToTechnicians(db('estimates as e'), 'e')
    .leftJoin('tech_walkup_intakes as w', (join) => join.on('w.estimate_id', 'e.id').andOnVal('w.technician_id', technicianId).andOnNull('w.revoked_at'))
    .leftJoin('tech_estimates as t', (join) => join.on('t.estimate_id', 'e.id').andOnVal('t.technician_id', technicianId))
    .where((own) => own.whereNotNull('w.id').orWhereNotNull('t.estimate_id').orWhereIn('e.customer_id', routeCustomers(technicianId))
      // Started on a visit. A walk-up quote is theirs through its intake, until that is revoked.
      .orWhere((made) => made.where('e.created_by_technician_id', technicianId).whereNotExists(db('tech_walkup_intakes').whereRaw('estimate_id = e.id').select(db.raw('1')))))
    .orderBy('e.created_at', 'desc').limit(LIST_LIMIT)
    .select('e.id', 'e.token', 'e.status', 'e.created_at', 'e.sent_at', 'e.accepted_at', 'e.monthly_total', 'e.onetime_total', 'e.show_one_time_option', 'e.address',
      'e.customer_name', 'e.customer_id', 'e.customer_phone', 'e.source', 'e.viewed_at', 'e.last_viewed_at', 'e.last_follow_up_at', 'e.bill_by_invoice', 'e.disposition', 'e.disposition_source', 'e.estimate_group_id', 'e.last_send_error',
      'w.id as intake_id', 'w.expires_at as intake_expires_at', 'w.submitted_first_name', 'w.submitted_last_name', 'w.submitted_address', 'e.expires_at', 'e.archived_at',
      // A walk-up quote the technician typed goes by email only (validators/walkup-email-only.js).
      db.raw('EXISTS (SELECT 1 FROM tech_walkup_intakes typed WHERE typed.estimate_id = e.id AND typed.typed_by_tech) as email_only'),
      db.raw('(e.customer_id IN (?)) as on_route', [routeCustomers(technicianId)]),
      db.raw("jsonb_build_object('addressUnverified', e.estimate_data->'addressUnverified', 'estimatorEngine', e.estimate_data->'estimatorEngine', 'proposal', e.estimate_data->'proposal', 'move', e.estimate_data->'move', 'deliveryState', e.estimate_data->'deliveryState') as estimate_data"));
  const followedUp = await followedUpIds(rows.filter(hasMenu));
  const riskReview = await riskReviewIds(rows.filter((row) => handlesBilling && hasMenu(row) && ['sent', 'viewed'].includes(row.status)));
  return rows.map((row) => ({ ...estimateRow(row, now), menu: menuFields(row, { handlesBilling, followedUp, riskReview }) }));
}

module.exports = { routeCustomers, withOffice, listOwnEstimates, namedToTechnicians, estimateRow, opens };
