'use strict';

/**
 * Inquiry- and lead-disposition relevance helpers for admin-alert-relevance.js.
 *
 * Keeps lead/inquiry closer rules cohesive and isolated from admin-alert-relevance.js:
 *   - Explicit post-bell terminal lead outcomes (deleted, handled, won, or an explicit
 *     post-bell status_change in lead_activities to lost/disqualified/spam/cancelled) —
 *     never auto-marked 'unresponsive' and never unrelated lead edits (notes/assignment).
 *   - Inquiry-specific closers for quote-wizard leads (new + duplicate),
 *     relay_hot_lead urgent callbacks (lead OR customer-only subject), and
 *     estimate-clarify draft asks (safe across approved/revised mid-send retries
 *     and mergePendingClarify lead re-pointing).
 */

const ESTIMATE_CLARIFY_PREFIX = 'estimate-clarify:';
const RELAY_HOT_LEAD_PREFIX = 'relay-hot-lead:';
const EXPLICIT_DISPOSITION_STATUSES = new Set(['lost', 'disqualified', 'spam', 'cancelled']);
const TERMINAL_CLARIFY_DRAFT_STATUSES = new Set(['rejected', 'expired', 'cancelled', 'archived', 'superseded', 'dismissed']);
const STATUS_ARROW_RE = /(?:→|->)\s*([a-z_]+)(?:\s*\([^)]*\))?\s*$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const afterStamp = (at, floor) => !!at && !!floor && new Date(at).getTime() > floor.getTime();
const parseJson = (v) => {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string') return {};
  try { const parsed = JSON.parse(v); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
};

function targetStatusOfActivity(row) {
  const meta = parseJson(row?.metadata);
  const fromMeta = String(meta.new_status || meta.to || meta.status || '').trim().toLowerCase();
  if (fromMeta) return fromMeta;
  const match = String(row?.description || '').match(STATUS_ARROW_RE);
  return match ? match[1].toLowerCase() : '';
}

async function loadLeadClosedTransitions(conn, leadIds) {
  const byLead = new Map();
  if (!leadIds.length) return byLead;
  const rows = await conn('lead_activities')
    .whereIn('lead_id', leadIds)
    .where('activity_type', 'status_change')
    .select('lead_id', 'description', 'metadata', 'created_at');
  for (const row of rows || []) {
    const status = targetStatusOfActivity(row);
    if (!EXPLICIT_DISPOSITION_STATUSES.has(status) || !row.created_at) continue;
    const lid = String(row.lead_id);
    if (!byLead.has(lid)) byLead.set(lid, new Map());
    const map = byLead.get(lid);
    const prev = map.get(status);
    if (!prev || new Date(row.created_at).getTime() > new Date(prev).getTime()) map.set(status, row.created_at);
  }
  return byLead;
}

function relayCustomerSubjectId(meta, cls) {
  if (cls?.key !== 'relay_hot_lead' || meta?.subject?.type !== 'customer') return null;
  const id = String(meta.subject.id || '').trim();
  return UUID_RE.test(id) ? id : null;
}

function explicitLeadClosedReason(lead, bellAt, closedStatuses) {
  if (!lead || !bellAt) return null;
  if (afterStamp(lead.deleted_at, bellAt)) return 'Lead was deleted';
  // A lead whose CURRENT status is 'handled' (a /book request its own booking, or
  // staff, closed) is moved on whatever the timestamps say: the close can land
  // before the bell is even written, which no time comparison could see.
  if (lead.status === 'handled') return 'Request was handled';
  if (lead.status === 'won' && afterStamp(lead.converted_at, bellAt)) return 'Lead was won';
  const lowStatus = String(lead.status || '').toLowerCase();
  if (EXPLICIT_DISPOSITION_STATUSES.has(lowStatus) && afterStamp(closedStatuses?.get(lowStatus), bellAt)) {
    return 'Lead was closed';
  }
  return null;
}

function settledByOutcomeOrDelivery(s) {
  const closed = explicitLeadClosedReason(s.lead, s.bellAt, s.leadClosedStatuses);
  if (closed) return closed;
  if (s.quoteHandedOff) return 'Estimate was sent';
  if (afterStamp(s.leadBookedAt, s.bellAt)) return 'A visit was booked';
  return null;
}

function quoteWizardNewLeadMovedOn(s) {
  if (!s.lead || !s.bellAt) return null;
  return settledByOutcomeOrDelivery(s);
}

// Urgent phone-assistant callback alert (relay_hot_lead): settled once a person reached
// the caller (callback, answered call, or staff text), a quote was handed off, a visit
// was booked, or the lead was explicitly closed after the alert.
function relayHotLeadSettled(s) {
  if (!s.bellAt) return null;
  return settledByOutcomeOrDelivery(s);
}

function relayHotLeadAnswered(s) {
  const c = s.contact;
  if (!c || !c.anchor) return null;
  if (afterStamp(c.backAt, c.anchor)) return 'A person called back';
  if (afterStamp(c.inAt, c.anchor)) return 'A person answered their call';
  if (afterStamp(c.textAt, c.anchor)) return 'Answered by text';
  return null;
}

// Missing-address clarifying draft alert (estimate-clarify:<draftId>): settled once the
// message_drafts row is sent, rejected/expired, or removed — never while approved/revised
// mid-send without sent_at (reopenClarifyAfterFailedSend restores pending on failure).
// Lead outcomes only apply while the draft still targets the bell's original lead
// (mergePendingClarify can re-point flags.lead_id to a newer request on the same phone).
function estimateClarifySettled(s) {
  if (!s.bellAt || !s.refs.clarifyDraftId) return null;
  if (s.clarifyDraftsLoaded) {
    if (!s.clarifyDraft) return 'Clarifying draft was removed';
    if (s.clarifyDraft.sent_at) return 'Clarifying draft was sent';
    const lowStatus = String(s.clarifyDraft.status || '').toLowerCase();
    if (TERMINAL_CLARIFY_DRAFT_STATUSES.has(lowStatus)) return 'Clarifying draft was handled';
    const flags = parseJson(s.clarifyDraft.flags);
    if (s.refs.leadId && Object.prototype.hasOwnProperty.call(flags, 'lead_id')) {
      const currentLeadId = flags.lead_id ? String(flags.lead_id) : null;
      if (currentLeadId !== String(s.refs.leadId)) return null;
    }
  }
  return settledByOutcomeOrDelivery(s);
}

async function loadLeadRelevanceData(conn, data, clarifyDraftIds) {
  const closedCandidateIds = [...data.leads.values()]
    .filter((l) => EXPLICIT_DISPOSITION_STATUSES.has(String(l.status || '').toLowerCase()))
    .map((l) => String(l.id));
  if (closedCandidateIds.length) data.leadClosedStatuses = await loadLeadClosedTransitions(conn, closedCandidateIds);
  if (clarifyDraftIds.length) {
    const rows = await conn('message_drafts').whereIn('id', clarifyDraftIds).select('id', 'status', 'sent_at', 'flags');
    data.clarifyDrafts = new Map((rows || []).map((r) => [String(r.id), r]));
    data.clarifyDraftsLoaded = true;
  }
}

module.exports = {
  ESTIMATE_CLARIFY_PREFIX,
  RELAY_HOT_LEAD_PREFIX,
  EXPLICIT_DISPOSITION_STATUSES,
  TERMINAL_CLARIFY_DRAFT_STATUSES,
  loadLeadClosedTransitions,
  loadLeadRelevanceData,
  relayCustomerSubjectId,
  explicitLeadClosedReason,
  quoteWizardNewLeadMovedOn,
  relayHotLeadSettled,
  relayHotLeadAnswered,
  estimateClarifySettled,
};
