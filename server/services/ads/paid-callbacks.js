const { isEnabled } = require('../../config/feature-gates');
const { isInternalTestContact } = require('../internal-test-customers');
const { NON_ENGAGED_LEAD_STATUSES } = require('../lead-statuses');
const { whereNotSandboxCall } = require('../voice-agent/relay-protocol');
const { whereAdLead } = require('./ad-results');

// Resolve the call BEFORE filtering for paid ads. A newer organic lead, a deleted lead,
// or an ambiguous call SID must never fall through to an older paid campaign.
// Customer-only matches are for review, never used to credit bookings or collections.
const stamp = "COALESCE(NULLIF(cl.metadata->>'lead_id', ''), NULLIF(cl.metadata->>'relay_lead_id', ''))";
const matchLead = `NULLIF(CASE
  WHEN direct.id IS NOT NULL THEN direct.lead_id::text
  WHEN cl.processing_token IS NOT NULL OR COALESCE(cl.processing_status, 'processed') <> 'processed' THEN NULL
  WHEN ${stamp} IS NOT NULL THEN CASE WHEN ${stamp} ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN ${stamp} END
  ELSE COALESCE(
    (SELECT CASE WHEN count(*) > 1 THEN '' ELSE min(s.id::text) END
       FROM leads s WHERE s.twilio_call_sid = NULLIF(cl.twilio_call_sid, '')),
    (SELECT c.id::text FROM leads c WHERE c.customer_id = cl.customer_id
       AND COALESCE(c.first_contact_at, c.created_at) BETWEEN cl.created_at - interval '14 days' AND cl.created_at
       ORDER BY COALESCE(c.first_contact_at, c.created_at) DESC, c.id LIMIT 1))
  END, '')::uuid`;

function internal(row) {
  return isInternalTestContact({ phone: row.contact_phone }) || ['lead', 'customer'].some((prefix) =>
    isInternalTestContact({
      customerId: row.customer_id, firstName: row[`${prefix}_first`], lastName: row[`${prefix}_last`],
      phone: row[`${prefix}_phone`], email: row[`${prefix}_email`],
    }));
}

// Read only. Do not prepare callback cards or send reminders from a dashboard read.
async function paidCallbacks(conn, now) {
  if (!isEnabled('callCommitments')) return [];
  const { effectiveDueSql, staleAiRowSql, quietCallSql } = require('../call-commitments');
  const due = effectiveDueSql('cc', 'cl');
  const rows = await conn('call_commitments as cc')
    .join('call_log as cl', 'cl.id', 'cc.call_log_id')
    .where({ 'cc.kind': 'callback', 'cc.party': 'waves', 'cc.status': 'open' })
    .modify(whereNotSandboxCall, 'cl.source')
    .whereRaw("cc.human_state IS DISTINCT FROM 'dismissed'")
    .whereRaw(`NOT ${staleAiRowSql('cc')} AND ${quietCallSql('cl')} IS NOT TRUE AND (${due}) < ?`, [now])
    .leftJoin('ad_service_attribution as direct', 'direct.source_call_id', 'cl.id')
    .joinRaw(`LEFT JOIN leads l ON l.id = (${matchLead})`)
    .joinRaw(`JOIN ad_service_attribution asa ON asa.id = direct.id OR (direct.id IS NULL AND asa.lead_id = l.id)`)
    .whereNull('l.deleted_at')
    .where(qb => qb.whereNull('l.status').orWhereNotIn('l.status', NON_ENGAGED_LEAD_STATUSES))
    .whereRaw('(asa.lead_id IS NULL OR l.id IS NOT NULL)')
    .modify(whereAdLead)
    .leftJoin('ad_campaigns as ac', 'ac.id', 'asa.campaign_id')
    .joinRaw('LEFT JOIN customers cu ON cu.id = COALESCE(l.customer_id, asa.customer_id, cl.customer_id)')
    .whereRaw('(cl.customer_id IS NULL OR cu.id = cl.customer_id)')
    .select('cl.id as call_id', 'ac.campaign_name', 'asa.lead_source', 'cu.id as customer_id',
      'cu.first_name as customer_first', 'cu.last_name as customer_last', 'cu.phone as customer_phone', 'cu.email as customer_email',
      'l.first_name as lead_first', 'l.last_name as lead_last', 'l.phone as lead_phone', 'l.email as lead_email',
      conn.raw("CASE WHEN cl.direction LIKE 'outbound%' THEN cl.to_phone ELSE cl.from_phone END AS contact_phone"),
      conn.raw(`(${due}) AS due, direct.id IS NULL AND ${stamp} IS NULL AND (NULLIF(cl.twilio_call_sid, '') IS NULL OR l.twilio_call_sid IS DISTINCT FROM cl.twilio_call_sid) AS possible`))
    .orderBy('due').orderBy('cc.id');

  return rows.filter(row => !internal(row)).map(row => ({
    callId: row.call_id, dueAt: row.due, possible: row.possible,
    campaign: row.campaign_name || row.lead_source?.replace(/_/g, ' ') || 'Paid ads',
  }));
}

module.exports = { paidCallbacks };
