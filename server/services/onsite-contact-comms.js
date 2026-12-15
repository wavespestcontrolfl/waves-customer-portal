'use strict';

/**
 * Admin communications guards for standalone single-visit on-site contact
 * calls and texts (`POST /api/admin/communications/sms` and `/call`).
 */
const db = require('../models/db');
const { normalizePhone } = require('../utils/phone');
const { resolveVisitContact, isOnSiteSmsBlocked } = require('./onsite-contact');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ONSITE_HANDOFF_CONFLICT_CODES = new Set([
  'ONSITE_SMS_OPTED_OUT',
  'ONSITE_TARGET_CHANGED',
  'ONSITE_CONTACT_NOT_FOUND',
  'INTERNAL_PHONE',
  'INVALID_ONSITE_PHONE',
]);

async function resolveAdminOnSiteTarget({ req, onSiteVisitId, to, checkSmsBlocked = false, conn = db }) {
  if (onSiteVisitId === undefined || onSiteVisitId === null || onSiteVisitId === '') return null;
  if (req.techRole !== 'admin') return { error: 'Admin access required', status: 403 };
  if (!UUID_RE.test(String(onSiteVisitId))) return { error: 'Invalid onSiteVisitId', status: 400 };
  const resolved = await resolveVisitContact(conn, { scheduledServiceId: onSiteVisitId, target: 'onsite' });
  if (resolved.error) return resolved;
  const normalizedTo = normalizePhone(to);
  if (!normalizedTo || normalizedTo !== resolved.phone) {
    return { error: 'to must match the visit on-site contact phone', status: 400 };
  }
  if (checkSmsBlocked) {
    const blocked = await isOnSiteSmsBlocked({
      phoneE164: resolved.phone,
      phoneKey: resolved.phoneKey,
      customerId: resolved.visit.customer_id,
      conn,
      strict: true,
    });
    if (blocked) {
      return { error: 'Opted out of texts — call only', status: 409, code: 'ONSITE_SMS_OPTED_OUT' };
    }
  }
  return resolved;
}

function bearerCheckHasCustomerBoundLink(bearerCheck) {
  return Boolean(
    bearerCheck && (
      bearerCheck.customerId || bearerCheck.contracts || bearerCheck.cards
      || bearerCheck.projectReports || bearerCheck.statements
      || bearerCheck.preps || bearerCheck.moves
      || bearerCheck.consultationLeadId || bearerCheck.estimateLeadId
    ),
  );
}

function isOnSiteHandoffConflict(code) {
  return ONSITE_HANDOFF_CONFLICT_CODES.has(code);
}

module.exports = {
  ONSITE_HANDOFF_CONFLICT_CODES,
  resolveAdminOnSiteTarget,
  bearerCheckHasCustomerBoundLink,
  isOnSiteHandoffConflict,
};
