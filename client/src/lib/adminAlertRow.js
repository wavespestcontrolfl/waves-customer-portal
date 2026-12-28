// How an admin alert row reads, where it opens and which quick actions it offers.
import { etDateString, formatETDate, formatETDateOnly, formatETTime } from './timezone';

// ops_digest legacy prefix (pre admin-alerts-brevity scope, 2026-09-28): a
// row written before that scope still carries ACT:/FIX:/FIRST:/FYI:/OK:/
// [Review] on its title. A new row never does — the same grammar rides in
// metadata.kind instead (digestKindChip below), so this is display-only
// cleanup for old rows, never something a new row needs stripped.
const LEGACY_DIGEST_PREFIX = /^(ACT:|FIX:|FIRST:|FYI:|OK:|\[Review\])\s*/i;
export function displayTitle(n) {
  return n && n.category === 'ops_digest' && n.title ? n.title.replace(LEGACY_DIGEST_PREFIX, '') : (n && n.title) || '';
}

export function parsedMetadata(n) {
  if (!n) return null;
  if (n.metadata && typeof n.metadata === 'object') return n.metadata;
  if (typeof n.metadata === 'string') {
    try { return JSON.parse(n.metadata); } catch { return null; }
  }
  return null;
}

// The server names a row's Area (`areaChip`, one of the nine Areas) only on the admin list, which it ranks.
// One small neutral chip, so it never competes with the Needs you / Broken chip beside it.
export function areaChipLabel(n) {
  return n && typeof n.areaChip === 'string' && n.areaChip ? n.areaChip : null;
}

// An ops_digest row whose link is the shared Activity feed gets `&focus=<id>`
// appended on click, so AgentActivityTab can expand and scroll straight to
// this row's item instead of landing on the top of a long feed.
export const ACTIVITY_FEED_LINK_RE = /^\/admin\/agents\?tab=activity\b/;
export function linkFor(n) {
  const link = n && n.link;
  if (!link) return link;
  // Older daily bells still point at the day board.
  if (n.category === 'billing' && parsedMetadata(n)?.subject?.id === 'forgotten-money-daily') {
    return '/admin/dispatch?tab=schedule&view=follow-ups';
  }
  if (n.category === 'ops_digest' && ACTIVITY_FEED_LINK_RE.test(link)) {
    return `${link}${link.includes('?') ? '&' : '?'}focus=${encodeURIComponent(n.id)}`;
  }
  return link;
}

// The clock time today, the date before that (owner 2026-12-24: "it should be time").
export function bellTime(value) {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return etDateString(at) === etDateString() ? formatETTime(at) : formatETDate(at, { month: 'short', day: 'numeric' });
}

// The top right corner of a row: the due date of a bill or a visit, else when it rang.
export function cornerDateFor(n) {
  const due = formatETDateOnly(parsedMetadata(n)?.dueDate, { month: 'short', day: 'numeric' });
  return due ? `Due ${due}` : bellTime(n.created_at);
}

// The title says what the row is about, so the area is not repeated: "<Area> — <rest>" drops that prefix.
export function titleWithoutArea(title, area) {
  const prefix = area ? `${area} \u2014 ` : '';
  if (!prefix || !title.startsWith(prefix)) return title;
  const rest = title.slice(prefix.length);
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

// The customer an admin row is about (the server reads it from the record behind the alert).
// Shown under the title unless the title already carries the whole name.
export function customerNameFor(n, type) {
  const name = type === 'admin' && typeof n?.customer?.name === 'string' ? n.customer.name.trim() : '';
  if (!name) return null;
  return String(n.title || '').toLowerCase().includes(name.toLowerCase()) ? null : name;
}

// Local, unverified role hint from the staff JWT — gates nothing
// security-sensitive (same pattern as push-subscribe.js): the server
// already scopes counts and push badge fields to admin-role users; this
// only keeps a technician's portal session from painting a badge onto
// their home-screen icon, matching the push side's admin-only scope.
export function staffRoleFromToken() {
  try {
    const raw = localStorage.getItem('waves_admin_token');
    if (!raw) return null;
    const payload = JSON.parse(atob(raw.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return payload.role || null;
  } catch {
    return null;
  }
}

// Where the phone was at a spoken SOS (server tech-sos-alert.js), on a map.
export function placeLinkFor(n, type) {
  const place = type === 'admin' ? parsedMetadata(n)?.place : null;
  return Number.isFinite(place?.lat) && Number.isFinite(place?.lng) ? `https://www.google.com/maps/search/?api=1&query=${place.lat},${place.lng}` : null;
}

// A positive-WDO finding bell carries metadata.draftQuoteLink (relative /admin/
// URL to open the estimate builder prefilled for a termite treatment quote).
const ADMIN_DRAFT_QUOTE_LINK_RE = /^\/admin\/(?:estimates|pipeline)(?:[/?#]|$)/;
export function draftQuoteLinkFor(n, type) {
  if (type !== 'admin' || !n) return null;
  const meta = parsedMetadata(n);
  const raw = typeof meta?.draftQuoteLink === 'string' ? meta.draftQuoteLink.trim() : '';
  return ADMIN_DRAFT_QUOTE_LINK_RE.test(raw) ? raw : null;
}

// An admin row's body is cut to one sentence (notification-service's brevity
// guard) and the full original text is stored in `detail`. Every admin row
// but an ops_digest one (its full report is the Activity feed's "Full report"
// link above) reads that text back inline from the bell.
export function fullTextFor(n, type) {
  if (type !== 'admin' || !n || n.category === 'ops_digest') return null;
  return typeof n.detail === 'string' && n.detail.trim() ? n.detail : null;
}

function isPersistedAdminRow(n, type) {
  return type === 'admin' && n?.id != null && !String(n.id).startsWith('live:');
}

// A persisted admin row can be marked done by an admin (docs/admin-notifications.md
// section 4.3: read is not done; PUT /:id/done is requireAdmin). The `live:`
// dashboard overlay rows have no persisted id and customer/technician bells
// cannot close shared admin alerts, so none of them offer Done.
export function canMarkDone(n, type) {
  return isPersistedAdminRow(n, type) && staffRoleFromToken() === 'admin';
}

// A voicemail bell's recording (owner 2026-11-04: "a button where we can click on the voicemail and listen to it
// within the admin section"): the call the row names (call-recording-processor.js puts its call_log id in the
// payload), played through the admin-only audio proxy that the Calls tab uses. Shown to the admin role by the local
// role hint (the proxy enforces it). Not on the AI-call callback (reason sandy_provider_failure): that bell is
// raised during the call, before there is a recording.
const CALL_LOG_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function voicemailRecordingFor(n, type) {
  if (!canMarkDone(n, type) || n.category !== 'voicemail_callback' || staffRoleFromToken() !== 'admin') return null;
  const meta = parsedMetadata(n);
  const payload = meta?.triggerKey === 'customer_voicemail_callback' ? meta.payload : null;
  if (!payload || typeof payload !== 'object' || payload.reason === 'sandy_provider_failure') return null;
  const id = String(payload.callLogId || '');
  return CALL_LOG_ID_RE.test(id) ? id : null;
}

// Admin SMS bell rows get a primary "Reply →" jump straight to that thread with
// focus=reply so CommunicationsPageV2 focuses the reply composer on load (owner 2026-12-04 "fast path").
const SMS_THREAD_LINK_RE = /^\/admin\/communications\?(?:.*&)?(?:thread|message)=/;
export function replyLinkFor(n, type) {
  if (n?.text || !canMarkDone(n, type) || n.category !== 'inbound_sms') return null; // `text`: answered in the row
  const href = linkFor(n);
  if (typeof href !== 'string' || !SMS_THREAD_LINK_RE.test(href)) return null;
  try {
    const u = new URL(href, 'https://waves.local');
    u.searchParams.set('focus', 'reply');
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return null;
  }
}

// What opening the record is called on the kinds a person acts on from the bell (owner 2026-12-24). Other rows open on a
// tap of the row, or with Open.
const OPEN_LABELS = {
  'stock-low': 'Order', 'stock-unit': 'Fix', 'estimate-viewed': 'View', 'estimate-declined': 'View', 'estimate-expiring': 'View',
  'estimate-unsent': 'View', 'invoice-overdue': 'View', 'invoice-unsent': 'View', 'promo-charge-blocked': 'View', 'visit-overdue': 'View', estimate_accepted: 'View', payment_failed: 'View',
  'visit-alert': 'View', 'visit-check': 'View', 'billing-alert': 'View',
};
export function openLabelFor(n) {
  const meta = parsedMetadata(n);
  return OPEN_LABELS[String(meta?.dedupeKey || '').split(':')[0]] || OPEN_LABELS[meta?.triggerKey] || null;
}

// The note shown when a stale alert is refused (409 'changed'), shared by the
// Reopen and row-button paths.
export const CHANGED_NOTE = 'That alert changed \u2014 the list was refreshed.';

// Buttons the server set on an open persisted admin row (`actions`: an array of
// { id, label, prompt? }). Never on a `live:` row or a customer bell.
export function actionsFor(n, type) {
  if (!isPersistedAdminRow(n, type) || staffRoleFromToken() === 'technician' || !Array.isArray(n.actions)) return [];
  return n.actions.filter((a) => a && typeof a.id === 'string' && a.id && typeof a.label === 'string' && a.label);
}

// The note for a row button the server refused (409 body): the row changed, was already handled, or the step said why.
export function refusedActionNote(body) {
  if (body?.error === 'changed') return CHANGED_NOTE;
  return typeof body?.message === 'string' && body.message ? body.message : 'That alert was already handled.';
}
