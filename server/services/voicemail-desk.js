'use strict';

/**
 * Voicemail Desk (owner 2026-12-01 "go phase 1", internal-only, $0 spend, 0 new gates).
 *
 * Deterministically classifies inbound voicemails from the last N days into
 * lead / customer / vendor / spam, links any existing open lead or draft
 * estimate, ranks unworked leads first, and returns an hour-by-hour ET breakdown.
 * Never sends any customer text, email, or call.
 */

const db = require('../models/db');
const { etParts } = require('../utils/datetime-et');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { PRE_CUSTOMER_PIPELINE_STAGES } = require('./booking-contact-linked-handoff');
const { isEmptyVoicemailRecording } = require('./missed-call-bell');

const SPAM_RE = /\b(seo|google\s+listing|search\s+engine|extended\s+warranty|merchant\s+processing|card\s+services|payroll\s+loan|tax\s+relief|robocall|solar\s+panel|press\s+\d+\s+to\s+be\s+removed)\b/i;
const VENDOR_RE = /\b(siteone|veseris|univar|syngenta|basf|bayer|supply\s+house|accounts\s+payable|vendor\s+invoice|delivery\s+driver|freight|wholesale)\b/i;
const CATEGORY_ORDER = Object.freeze({ lead: 0, customer: 1, vendor: 2, spam: 3 });
const MAX_WINDOW_CALLS = 2000;
const TERMINAL_LEAD_STATUSES = Object.freeze(['won', 'lost', 'disqualified', 'duplicate', 'handled']);
const TERMINAL_LEAD_STATUS_SET = new Set(TERMINAL_LEAD_STATUSES);
const DEAD_AIR_TRANSCRIPTS = new Set(['[NO SPEECH]', '[VOICEMAIL]']);
const DEAD_AIR_REJECTED_PREFIX = '[Recording had no usable speech';
const DEAD_AIR_GRACE_MS = 10 * 60 * 1000;

function parseObj(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function phoneLast10(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function isCanonicalSpamCall(row, enriched, meta, disp, cls) {
  const legacy = parseObj(row.ai_extraction);
  const spamVerdict = String(enriched.spam_verdict?.verdict || '').toLowerCase();
  return disp === 'spam'
    || disp === 'spam_discarded'
    || cls === 'spam'
    || meta.is_spam === true
    || legacy.is_spam === true
    || spamVerdict === 'spam';
}

function isConfirmedDeadAirVoicemail(row, nowMs = Date.now()) {
  if (!row || row.customer_id) return false;
  if (isEmptyVoicemailRecording(row)) return true;
  const t = String(row.transcription || '').trim();
  if (DEAD_AIR_TRANSCRIPTS.has(t) || t.startsWith(DEAD_AIR_REJECTED_PREFIX)) return true;
  const hasRecording = Boolean(row.recording_sid || row.recording_url);
  const createdMs = row.created_at ? new Date(row.created_at).getTime() : Number.NaN;
  return !hasRecording && !t && Number.isFinite(createdMs) && (nowMs - createdMs) > DEAD_AIR_GRACE_MS;
}

function classifyVoicemail(row) {
  const enriched = parseObj(row.ai_extraction_enriched);
  const meta = parseObj(enriched.meta);
  const disp = String(row.disposition || '').toLowerCase();
  const cls = String(row.classification || '').toLowerCase();
  const text = [row.transcription, row.ai_summary, row.call_summary, row.lead_synopsis]
    .filter(Boolean)
    .join(' ');

  if (isCanonicalSpamCall(row, enriched, meta, disp, cls) || SPAM_RE.test(text)) return 'spam';
  if (cls === 'vendor' || disp === 'vendor' || disp === 'vendor_logged' || VENDOR_RE.test(text)) return 'vendor';
  if (row.customer_id) {
    const stage = String(row.customer_pipeline_stage || '').trim().toLowerCase();
    return PRE_CUSTOMER_PIPELINE_STAGES.has(stage) ? 'lead' : 'customer';
  }
  return 'lead';
}

function extractServiceInterest(row) {
  const enriched = parseObj(row.ai_extraction_enriched);
  const legacy = parseObj(row.ai_extraction);
  const intent = enriched.intent || {};
  const fromEnriched = enriched.service_request?.primary_service_category
    || intent.service_requested
    || enriched.service_interest;
  const fromLegacy = legacy.requested_service || legacy.service_interest;
  return fromEnriched || fromLegacy || row.lead_service_interest || null;
}

function priorityRankForItem(item) {
  const catRank = CATEGORY_ORDER[item.category] ?? 4;
  const unworkedBoost = item.category === 'lead' && (!item.lead_status || item.lead_status === 'new') ? 0 : 1;
  const draftBoost = item.draft_estimate_id ? 0 : 1;
  return catRank * 10 + unworkedBoost * 2 + draftBoost;
}

function buildHourlyBreakdown(rows) {
  const buckets = Array.from({ length: 24 }, (_, hourEt) => ({
    hour_et: hourEt,
    total: 0,
    lead: 0,
    customer: 0,
    vendor: 0,
    spam: 0,
  }));
  for (const item of rows) {
    const hr = Number(item.hour_et);
    if (!Number.isInteger(hr) || hr < 0 || hr > 23) continue;
    buckets[hr].total += 1;
    if (buckets[hr][item.category] != null) buckets[hr][item.category] += 1;
  }
  return buckets;
}

function summarizeItems(items) {
  const counts = { total: items.length, lead: 0, customer: 0, vendor: 0, spam: 0, unworked_leads: 0, with_draft_quote: 0 };
  for (const item of items) {
    if (counts[item.category] != null) counts[item.category] += 1;
    if (item.category === 'lead' && (!item.lead_status || item.lead_status === 'new')) counts.unworked_leads += 1;
    if (item.draft_estimate_id) counts.with_draft_quote += 1;
  }
  return counts;
}

async function loadVoicemailCalls(conn, cutoff) {
  const calls = await whereNotSandboxCall(conn('call_log as cl')
    .leftJoin('customers as c', function joinCustomer() {
      this.on('c.id', 'cl.customer_id').andOnNull('c.deleted_at');
    })
    .where('cl.direction', 'inbound')
    .where('cl.created_at', '>=', cutoff)
    .where((q) => {
      q.where('cl.answered_by', 'voicemail')
        .orWhere('cl.call_outcome', 'voicemail')
        .orWhere('cl.processing_status', 'voicemail');
    }), 'cl.source')
    .orderBy('cl.created_at', 'desc')
    .limit(MAX_WINDOW_CALLS)
    .select(
      'cl.id',
      'cl.customer_id',
      'cl.from_phone',
      'cl.to_phone',
      'cl.twilio_call_sid',
      'cl.created_at',
      'cl.duration_seconds',
      'cl.recording_sid',
      'cl.recording_url',
      'cl.transcription_status',
      'cl.transcription',
      'cl.ai_summary',
      'cl.call_summary',
      'cl.lead_synopsis',
      'cl.classification',
      'cl.disposition',
      'cl.ai_extraction',
      'cl.ai_extraction_enriched',
      'c.first_name as customer_first_name',
      'c.last_name as customer_last_name',
      'c.pipeline_stage as customer_pipeline_stage',
    );
  return (calls || []).filter((r) => !isInternalTestCustomerId(r.customer_id) && !isConfirmedDeadAirVoicemail(r));
}

function indexVoicemailLeadRows(leads) {
  const leadBySid = new Map();
  const leadByCustomer = new Map();
  const handledBySid = new Map();
  const estimateIds = new Set();
  for (const l of leads || []) {
    const status = String(l.status || '').toLowerCase();
    const isTerminal = Boolean(l.converted_at || TERMINAL_LEAD_STATUS_SET.has(status));
    if (!isTerminal) {
      if (l.twilio_call_sid && !leadBySid.has(l.twilio_call_sid)) leadBySid.set(l.twilio_call_sid, l);
      if (l.customer_id && !leadByCustomer.has(l.customer_id)) leadByCustomer.set(l.customer_id, l);
      if (l.estimate_id) estimateIds.add(l.estimate_id);
    } else if (l.twilio_call_sid && !leadBySid.has(l.twilio_call_sid) && !handledBySid.has(l.twilio_call_sid)) {
      handledBySid.set(l.twilio_call_sid, l.converted_at ? 'converted' : status);
    }
  }
  return { leadBySid, leadByCustomer, handledBySid, estimateIds: [...estimateIds] };
}

async function loadOpenVoicemailLeads(conn, sids, customerIds) {
  const leads = (sids.length || customerIds.length)
    ? await conn('leads')
      .whereNull('deleted_at')
      .where((q) => {
        if (sids.length) q.orWhereIn('twilio_call_sid', sids);
        if (customerIds.length) {
          q.orWhere((cq) => {
            cq.whereIn('customer_id', customerIds)
              .whereNull('converted_at')
              .whereNotIn('status', TERMINAL_LEAD_STATUSES);
          });
        }
      })
      .orderBy('created_at', 'desc')
      .select('id', 'twilio_call_sid', 'customer_id', 'status', 'converted_at', 'service_interest', 'estimate_id')
    : [];

  return indexVoicemailLeadRows(leads);
}

async function loadDraftVoicemailEstimates(conn, estimateIds, customerIds, callIds) {
  const estimates = (estimateIds.length || customerIds.length || callIds.length)
    ? await conn('estimates')
      .whereNull('archived_at')
      .whereRaw("LOWER(COALESCE(status, '')) = 'draft'")
      .whereNull('sent_at')
      .where((q) => {
        if (estimateIds.length) q.orWhereIn('id', estimateIds);
        if (customerIds.length) q.orWhereIn('customer_id', customerIds);
        if (callIds.length) {
          q.orWhereRaw("estimate_data->'estimatorEngine'->>'callLogId' = ANY(?::text[])", [callIds.map(String)]);
        }
      })
      .orderBy('created_at', 'desc')
      .select('id', 'customer_id', 'status', 'sent_at', 'annual_total', 'onetime_total', 'estimate_data')
    : [];

  const estById = new Map();
  const estByCustomer = new Map();
  const estByCallId = new Map();
  for (const est of estimates || []) {
    estById.set(est.id, est);
    if (est.customer_id && !estByCustomer.has(est.customer_id)) estByCustomer.set(est.customer_id, est);
    const engine = parseObj(est.estimate_data).estimatorEngine;
    if (engine && engine.callLogId && !estByCallId.has(engine.callLogId)) estByCallId.set(engine.callLogId, est);
  }
  return { estById, estByCustomer, estByCallId };
}

async function loadVoicemailLinks(conn, visibleCalls) {
  const callIds = visibleCalls.map((r) => r.id).filter(Boolean);
  const customerIds = [...new Set(visibleCalls.map((r) => r.customer_id).filter(Boolean))];
  const sids = [...new Set(visibleCalls.map((r) => r.twilio_call_sid).filter(Boolean))];
  const { leadBySid, leadByCustomer, handledBySid, estimateIds } = await loadOpenVoicemailLeads(conn, sids, customerIds);
  const { estById, estByCustomer, estByCallId } = await loadDraftVoicemailEstimates(
    conn,
    estimateIds,
    customerIds,
    callIds,
  );
  return { leadBySid, leadByCustomer, handledBySid, estById, estByCustomer, estByCallId };
}

function resolveLinkedRecords(row, links) {
  const sidLead = row.twilio_call_sid ? links.leadBySid.get(row.twilio_call_sid) : null;
  const handledStatus = !sidLead && row.twilio_call_sid
    ? links.handledBySid?.get(row.twilio_call_sid) || null
    : null;
  const custLead = !handledStatus && row.customer_id ? links.leadByCustomer.get(row.customer_id) : null;
  const lead = sidLead || custLead || null;

  const callEst = handledStatus ? null : links.estByCallId.get(row.id);
  const leadEst = lead?.estimate_id ? links.estById.get(lead.estimate_id) : null;
  const custEst = !handledStatus && row.customer_id ? links.estByCustomer.get(row.customer_id) : null;
  const est = callEst || leadEst || custEst || null;
  return { lead, est, handledStatus };
}

function buildVoicemailActions(row, est) {
  const digits = phoneLast10(row.from_phone);
  return {
    call_tel: digits ? `tel:+1${digits}` : null,
    open_draft_url: est?.id ? `/admin/estimates?estimateId=${est.id}` : null,
    open_call_url: `/admin/communications#tab=calls&call=${row.id}`,
  };
}

function formatCallerName(row) {
  const full = [row.customer_first_name, row.customer_last_name].filter(Boolean).join(' ').trim();
  return full || null;
}

function formatTranscriptSnippet(row) {
  const raw = row.transcription || row.lead_synopsis || row.ai_summary || row.call_summary || '';
  const cleaned = String(raw).replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 180) : null;
}

function buildVoicemailItem(row, links) {
  const { lead, est, handledStatus } = resolveLinkedRecords(row, links);
  const merged = { ...row, lead_service_interest: lead?.service_interest || null };
  const et = etParts(new Date(row.created_at || Date.now()));
  const item = {
    id: row.id,
    created_at: row.created_at,
    hour_et: et.hour,
    category: classifyVoicemail(merged),
    caller_phone: row.from_phone || null,
    customer_id: row.customer_id || null,
    customer_name: formatCallerName(row),
    lead_id: lead?.id || null,
    lead_status: lead?.status || handledStatus || null,
    service_interest: extractServiceInterest(merged),
    duration_seconds: row.duration_seconds ?? null,
    transcription_snippet: formatTranscriptSnippet(row),
    draft_estimate_id: est?.id || null,
    draft_estimate_status: est?.status || null,
    actions: buildVoicemailActions(row, est),
  };
  return { ...item, priority_rank: priorityRankForItem(item) };
}

async function listVoicemailDesk({ days = 30, limit = 100, conn = db } = {}) {
  const safeDays = Math.min(Math.max(Number.parseInt(days, 10) || 30, 1), 90);
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 250);
  const cutoff = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);

  const visibleCalls = await loadVoicemailCalls(conn, cutoff);
  const links = await loadVoicemailLinks(conn, visibleCalls);
  const rankedItems = visibleCalls
    .map((row) => buildVoicemailItem(row, links))
    .sort((a, b) => a.priority_rank - b.priority_rank || new Date(b.created_at) - new Date(a.created_at));

  return {
    windowDays: safeDays,
    summary: summarizeItems(rankedItems),
    byHourET: buildHourlyBreakdown(rankedItems),
    items: rankedItems.slice(0, safeLimit),
  };
}

module.exports = {
  isConfirmedDeadAirVoicemail,
  classifyVoicemail,
  listVoicemailDesk,
  buildHourlyBreakdown,
};
