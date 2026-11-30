'use strict';

/**
 * Visit hold suggestions from customer calls and texts (GATE_VISIT_HOLD, owner 2026-11-27).
 *
 * When a customer says "I'll get back to you" (or equivalent) on a call or text,
 * this module NEVER puts the visit on hold automatically. It finds the customer's
 * next eligible upcoming visit and raises one owner-review bell with a "Put on hold"
 * button (and a "Not now" dismiss button).
 */

const db = require('../models/db');
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');
const {
  HOLDABLE_STATUSES,
  visitHoldLive,
  putVisitOnHold,
} = require('./visit-hold');

const SUGGEST_KIND = 'visit_hold_suggestion';
const SUGGEST_KEY_PREFIX = 'visit-hold-suggest:';
const SUGGEST_DONE_WHEN = 'hold_suggestion_decided';
const SNIPPET_MAX_CHARS = 140;

const NEGATED_HOLD_RE = /\b(?:don'?t|do\s+not|never|stop)\s+(?:(?:put|place|keep)\s+(?:(?:it|this|that|(?:the|my|our)\s+(?:visit|service|appointment))\s+)?on\s+hold|hold\s+off)\b/i;

const HOLD_DEFERRAL_PATTERNS = [
  /\b(?:i(?:'|’)?ll|i\s+will|we(?:'|’)?ll|we\s+will|going\s+to|gonna)\s+(?:get\s+back\s+to\s+(?:you|y'?all)|call\s+(?:you|y'?all)?\s*(?:back\s+)?when|reach\s+(?:back\s+)?out\s+when|let\s+(?:you|y'?all)\s+know\s+when)\b[^.!?\n]{0,80}/i,
  /\b(?:put|place|keep)\s+(?:it|this|the\s+visit|my\s+visit|our\s+visit|the\s+service|the\s+appointment|my\s+appointment)\s+on\s+hold\b[^.!?\n]{0,80}/i,
  /\bhold\s+off\s+(?:for\s+now|until\s+(?:i|we)\s+(?:call|let\s+you\s+know|get\s+back|reach\s+out)|on\s+(?:the|my|our)\s+(?:visit|service|appointment))\b[^.!?\n]{0,80}/i,
  /\b(?:not\s+ready|don'?t\s+know\s+when|unsure\s+when)\b[^.!?\n]{0,45}\b(?:call\s+(?:you|back)|get\s+back\s+to\s+you|let\s+you\s+know)\b[^.!?\n]{0,60}/i,
];

const QUOTE_OR_BILLING_CONTEXT_RE = /\b(?:quote|estimate|pricing|price|proposal|bid|invoice|bill|payment|contract)\b/i;
const VISIT_OR_HOLD_CONTEXT_RE = /\b(?:visit|service|appointment|schedule|reschedule|on\s+hold|hold\s+off|tech|technician)\b/i;

function normalizePhraseText(text) {
  return String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pure $0 hold-deferral phrase detector. Rejects negations and pure quote/billing
 * deferrals unless the text also references a visit/schedule/hold.
 */
function detectHoldDeferralPhrase(text) {
  const normalized = normalizePhraseText(text);
  if (!normalized || NEGATED_HOLD_RE.test(normalized)) {
    return { matched: false, quote: null };
  }
  for (const pattern of HOLD_DEFERRAL_PATTERNS) {
    const match = normalized.match(pattern);
    if (!match) continue;
    const snippet = match[0].trim();
    if (QUOTE_OR_BILLING_CONTEXT_RE.test(normalized) && !VISIT_OR_HOLD_CONTEXT_RE.test(normalized)) {
      return { matched: false, quote: null };
    }
    return { matched: true, quote: snippet.slice(0, SNIPPET_MAX_CHARS) };
  }
  return { matched: false, quote: null };
}

/**
 * Keeps ONLY caller/customer-labeled turns from a transcript so agent speech
 * ("I'll get back to you") never triggers a visit hold suggestion.
 */
function extractCallerTextFromTranscript(transcript) {
  if (!transcript) return '';
  const callerLines = [];
  for (const rawLine of String(transcript).split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(caller|customer)\s*:\s*(.+)$/i);
    if (match && match[2]) callerLines.push(match[2].trim());
  }
  return callerLines.join(' ');
}

function visitHoldSuggestionButtons() {
  return {
    kind: SUGGEST_KIND,
    items: [
      {
        id: 'put_on_hold',
        label: 'Put on hold',
        prompt: 'Put this visit on hold and take it off the route (no customer text is sent)?',
      },
      { id: 'not_now', label: 'Not now' },
    ],
  };
}

async function findHoldSuggestionCandidate(customerId, { conn = db, now = new Date() } = {}) {
  if (!customerId || !visitHoldLive()) return null;
  const todayEt = etDateString(now);
  return conn('scheduled_services as ss')
    .leftJoin('customers as c', 'ss.customer_id', 'c.id')
    .where('ss.customer_id', customerId)
    .whereIn('ss.status', HOLDABLE_STATUSES)
    .whereNull('ss.held_at')
    .whereNull('ss.visit_id')
    .where('ss.scheduled_date', '>=', todayEt)
    .orderBy('ss.scheduled_date', 'asc')
    .orderBy('ss.window_start', 'asc')
    .first('ss.id', 'ss.customer_id', 'ss.service_type', 'ss.scheduled_date', 'c.first_name', 'c.last_name');
}

function suggestionWhy(name, sourceType, serviceType) {
  const { cutAtWord } = require('./admin-alert-compose');
  const sourceWord = sourceType === 'call' ? 'call' : 'text';
  const serviceLabel = String(serviceType || 'scheduled').replace(/\s+/g, ' ').trim();
  const raw = `${name} said they will get back to us (${sourceWord}) about their ${serviceLabel} visit.`;
  const clipped = cutAtWord(raw.replace(/!/g, ''), 109);
  return clipped.endsWith('.') ? clipped : `${clipped}.`;
}

async function raiseHoldSuggestionBell({ customerId, sourceType, sourceId = null, quote, now = new Date(), conn = db }) {
  if (!customerId || !visitHoldLive()) return { raised: false, reason: 'disabled' };
  const visit = await findHoldSuggestionCandidate(customerId, { conn, now });
  if (!visit) return { raised: false, reason: 'no_upcoming_visit' };

  const { raiseAdminAlert } = require('./admin-alert-compose');
  const { fitAction, tidyName } = require('./admin-alert-names');
  const name = tidyName([visit.first_name, visit.last_name].filter(Boolean).join(' ')) || 'A customer';

  const result = await raiseAdminAlert('schedule', {
    area: 'Schedule',
    action: fitAction('Schedule', name, [(who) => `consider holding ${who}'s visit`]),
    why: suggestionWhy(name, sourceType, visit.service_type),
    severity: 'needs-you',
    link: `/admin/customers?customerId=${customerId}`,
    subject: { type: 'visit', id: String(visit.id) },
    doneWhen: SUGGEST_DONE_WHEN,
    who: 'person',
    buttons: visitHoldSuggestionButtons(),
  }, {
    dedupeKey: `${SUGGEST_KEY_PREFIX}${visit.id}`,
    bellDefault: true,
    extraMeta: {
      visitId: String(visit.id),
      sourceType,
      ...(sourceId ? { sourceId: String(sourceId) } : {}),
      ...(quote ? { quote } : {}),
    },
  });

  return {
    raised: Boolean(result && !result.deduped && !result.suppressed),
    deduped: Boolean(result?.deduped),
    visitId: String(visit.id),
  };
}

async function suggestVisitHoldFromText({ customerId, smsLogId = null, body, now = new Date(), conn = db } = {}) {
  if (!visitHoldLive() || !customerId || !body) return { raised: false, reason: 'skipped' };
  const verdict = detectHoldDeferralPhrase(body);
  if (!verdict.matched) return { raised: false, reason: 'no_phrase_match' };
  return raiseHoldSuggestionBell({
    customerId,
    sourceType: 'sms',
    sourceId: smsLogId,
    quote: verdict.quote,
    now,
    conn,
  });
}

async function suggestVisitHoldFromCall({ callId = null, customerId, transcript, now = new Date(), conn = db } = {}) {
  if (!visitHoldLive() || !customerId || !transcript) return { raised: false, reason: 'skipped' };
  const callerText = extractCallerTextFromTranscript(transcript);
  if (!callerText) return { raised: false, reason: 'no_caller_text' };
  const verdict = detectHoldDeferralPhrase(callerText);
  if (!verdict.matched) return { raised: false, reason: 'no_phrase_match' };
  return raiseHoldSuggestionBell({
    customerId,
    sourceType: 'call',
    sourceId: callId,
    quote: verdict.quote,
    now,
    conn,
  });
}

async function closeHoldSuggestionBell(visitId, reason = 'hold_started', { now = new Date(), conn = db } = {}) {
  if (!visitId) return 0;
  try {
    return Number(await require('./admin-alert-episodes').closeAdminAlertKeys(
      conn,
      [`${SUGGEST_KEY_PREFIX}${visitId}`],
      reason,
      { now, resolution: 'Visit hold decision completed' },
    )) || 0;
  } catch (err) {
    logger.warn(`[visit-hold-suggest] bell close failed for ${visitId}: ${err.code || err.name || 'error'}`);
    return 0;
  }
}

function parseRowMeta(row) {
  const raw = row?.metadata;
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

async function runNotNowButton({ row, technicianId, claimedVersion }) {
  const NotificationService = require('./notification-service');
  const updated = await NotificationService.markAdminDone([row.id], {
    by: String(technicianId),
    resolution: 'Left on schedule',
    role: 'admin',
    expectedVersion: claimedVersion,
  });
  if (!updated) return { ok: false, code: 'changed' };
  return { ok: true, closed: true, message: 'Left on schedule.', resolution: 'Left on schedule' };
}

function unavailableVisitResult(fresh) {
  if (!fresh) return { ok: false, code: 'already_resolved', message: 'That visit no longer exists.', close: 'Visit removed' };
  if (fresh.held_at) return { ok: false, code: 'already_held', message: 'That visit is already on hold.', close: 'Already on hold' };
  return {
    ok: false,
    code: 'not_holdable',
    message: 'That visit can no longer be placed on hold.',
    close: 'Visit no longer holdable',
  };
}

async function runPutOnHoldButton({ row, technicianId, claimedVersion }) {
  const NotificationService = require('./notification-service');
  const meta = parseRowMeta(row);
  const visitId = meta.visitId || meta.subject?.id;
  if (!visitId) return { ok: false, code: 'missing_visit', message: 'Visit not found.', close: 'Visit missing' };

  const fresh = await db('scheduled_services')
    .where({ id: visitId })
    .first('id', 'status', 'held_at', 'visit_id');
  if (!fresh || fresh.held_at || fresh.visit_id || !HOLDABLE_STATUSES.includes(String(fresh.status || '').toLowerCase())) {
    return unavailableVisitResult(fresh);
  }

  const sourceLabel = meta.sourceType === 'call' ? 'call' : 'text';
  try {
    await putVisitOnHold({
      visitId,
      note: `Customer said they will call back (${sourceLabel})`,
      heldBy: technicianId,
      closeSuggestionBell: false,
    });
  } catch (err) {
    if (err && (err.status === 409 || err.status === 404)) {
      return { ok: false, code: err.code || 'not_holdable', message: err.message, close: 'Visit no longer holdable' };
    }
    throw err;
  }
  const updated = await NotificationService.markAdminDone([row.id], {
    by: String(technicianId),
    resolution: 'Put on hold',
    role: 'admin',
    expectedVersion: claimedVersion,
  });
  return {
    ok: true,
    closed: Boolean(updated),
    message: 'Visit placed on hold (no text sent).',
    resolution: 'Put on hold',
  };
}

const buttonHandler = {
  live: () => visitHoldLive(),
  async visibleItems(rows) {
    const allowed = new Map();
    const visitIds = [];
    const byVisit = new Map();
    for (const row of rows || []) {
      const visitId = row?.metadata?.visitId || row?.metadata?.subject?.id;
      if (!visitId) continue;
      const key = String(visitId);
      visitIds.push(key);
      if (!byVisit.has(key)) byVisit.set(key, []);
      byVisit.get(key).push(row.id);
    }
    if (!visitIds.length) return allowed;
    const eligible = await db('scheduled_services')
      .whereIn('id', [...new Set(visitIds)])
      .whereIn('status', HOLDABLE_STATUSES)
      .whereNull('held_at')
      .whereNull('visit_id')
      .select('id');
    const eligibleSet = new Set(eligible.map((r) => String(r.id)));
    for (const [visitId, rowIds] of byVisit) {
      for (const rowId of rowIds) {
        allowed.set(rowId, eligibleSet.has(visitId) ? ['put_on_hold', 'not_now'] : ['not_now']);
      }
    }
    return allowed;
  },
  async run({ row, item, technicianId, claimedVersion }) {
    if (item.id === 'not_now') return runNotNowButton({ row, technicianId, claimedVersion });
    if (item.id === 'put_on_hold') return runPutOnHoldButton({ row, technicianId, claimedVersion });
    return { ok: false, code: 'unknown_action', message: 'This button is not known.' };
  },
};

module.exports = {
  SUGGEST_KIND,
  SUGGEST_KEY_PREFIX,
  SUGGEST_DONE_WHEN,
  detectHoldDeferralPhrase,
  extractCallerTextFromTranscript,
  visitHoldSuggestionButtons,
  findHoldSuggestionCandidate,
  suggestVisitHoldFromText,
  suggestVisitHoldFromCall,
  closeHoldSuggestionBell,
  buttonHandler,
};
