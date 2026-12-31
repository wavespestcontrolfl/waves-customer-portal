'use strict';

// Monday review bell: ONE weekly bell for the work that sits (owner 2026-11-02,
// "build all", B2; builds item 6 of the 2026-09-30 notification rules: "a
// needs-you row unread 14 days goes into a Monday summary").
//
// Five lists get old without any bell ringing for them. Each is computed fresh
// on every run, and a line appears only when its count is above zero:
//   1. Customer alerts that fell off the bell after 3 quiet days with no
//      reply, by name (the quiet fall-off closes a row after 72 hours, so a
//      "needs-you alerts unread 14+ days" list can no longer fire;
//      monday-review-fell-off.js).
//   2. Overdue promises Waves made to callers: the watchdog's own selection
//      (call-commitments selectOverdue, then the internal-test filter and the
//      still-open fence). Past 5 of them the watchdog's daily row is
//      Activity-only and never reaches the bell, so a backlog sits unseen.
//   3. Completed visits whose only invoice is a draft nobody sent (the
//      dashboard's "unsent drafts" rule, same 3-day floor and same exclusions).
//   4. Past-dated visits still open (stale-visit-sweep findStaleVisits).
//   5. Google reviews with no reply that the auto-reply agent handed to a
//      person (auto_reply_status 'parked'). Its own "needs you" bell falls off
//      after 3 quiet days, so this is the live check that a parked review
//      cannot sit unseen. Fails open: if it cannot be read, the week goes out
//      without it and a warning is logged.
//
// One needs-you row per Monday (dedupeKey monday-review:<ET date>) with a
// detail line per list and the page that opens it. Older monday-review rows
// close first ("Replaced by this week's review"); with every count at zero the
// run raises nothing and closes the older ones ("Nothing to review"). A rerun
// the same day finds the same key and writes nothing. The row is 7 days old
// when it is replaced, so the 30-day retention sweep never takes it early, and
// the list-1 query skips this key so the bell never counts itself.
//
// Sends nothing to a customer, calls no paid API, and writes only admin
// notifications.

const db = require('../models/db');
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');
const { MAX_HEADLINE_CHARS, MAX_WHY_CHARS, cutAtWord, raiseAdminAlert } = require('./admin-alert-compose');
const { loadUnpinnedUpcomingBookedVisits } = require('./geocode-review-alert');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { dateOnlyString } = require('../utils/date-only');

const HUMAN_HOLD_REASONS = Object.freeze([
  'prior_complaint_unresolved',
  'after_hours_emergency',
  'cancellation_request',
  'commercial_requires_quote',
]);
const ADVISORY_EXCLUDED_HOLD_REASONS = new Set([
  'commercial_requires_quote',
  'after_hours_emergency',
]);
const HUMAN_HOLD_LABELS = Object.freeze({
  prior_complaint_unresolved: 'Complaint or safety hold',
  after_hours_emergency: 'After-hours emergency hold',
  cancellation_request: 'Cancellation request',
  commercial_requires_quote: 'Commercial quote hold',
  unpinned_booked_visit: 'Booked visit missing map pin (next 72h)',
});

const KEY_PREFIX = 'monday-review:';
const CATEGORY = 'system';
const SUBJECT_ID = 'monday-review';
const AREA = 'System';
const DAY_MS = 24 * 60 * 60 * 1000;
const DRAFT_FLOOR_DAYS = 3;
const PROMISE_PAGE = 200;
const PROMISE_MAX_PAGES = 25;
const ID_CHUNK = 500;
const ET = 'America/New_York';
const NON_LIVE_INVOICE_STATUSES = ['draft', 'void', 'voided', 'cancelled'];
const REPLACED = "Replaced by this week's review";
const NOTHING = 'Nothing to review';

const plural = (n, one, many) => (n === 1 ? one : many);
const moneyWhole = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const moneyCents = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// "Oct 5" for an instant or a YYYY-MM-DD date, on the Eastern calendar.
function shortDate(value) {
  if (!value) return null;
  const text = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00Z` : value;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('en-US', { timeZone: ET, month: 'short', day: 'numeric' });
}

// ---------------------------------------------------------------------------
// The five loaders. Each returns { count, ... } and reads only.
// ---------------------------------------------------------------------------

// List 2. The watchdog's selection, read only (prepare stays false: this bell
// must not initialize callback cards).
async function loadOverduePromises({ now = new Date(), database = db } = {}) {
  const commitments = require('./call-commitments');
  const { isInternalTestCustomerId } = require('./internal-test-customers');
  const open = [];
  for (let page = 0; page < PROMISE_MAX_PAGES; page += 1) {
    const rows = await commitments.listOpenCommitments(database, {
      party: 'waves', limit: PROMISE_PAGE, offset: page * PROMISE_PAGE, includeHints: true, withBooked: true, prepare: false, now,
    });
    open.push(...rows);
    if (rows.length < PROMISE_PAGE) break;
  }
  const overdue = commitments.selectOverdue(open, { now }).filter((r) => !isInternalTestCustomerId(r.customer_id));
  const live = await commitments.stillOpenIds(database, overdue.map((r) => r.id), { now });
  const current = overdue.filter((r) => live.has(r.id));
  const due = current.map((r) => commitments.overdueAt(r)).filter(Boolean);
  due.sort((a, b) => a.getTime() - b.getTime());
  return { count: current.length, oldestAt: due[0] || null };
}

// List 3. A completed visit whose only invoice is an unsent draft.
async function loadDraftOnlyVisits({ now = new Date(), database = db } = {}) {
  const floor = new Date(now.getTime() - DRAFT_FLOOR_DAYS * DAY_MS);
  const rows = await database('invoices as i')
    .join('scheduled_services as ss', 'i.scheduled_service_id', 'ss.id')
    .where('i.status', 'draft')
    // A delivery can be stamped while the status stays draft (e.g. a summary text the customer accepted), so mirror
    // the dashboard's stale_draft_invoices guards: a draft that went out by email or text is not unsent work.
    .whereNull('i.sent_at')
    .whereNull('i.sms_sent_at')
    .whereNull('i.archived_at')
    .whereNull('i.payer_statement_id')
    .where('i.total', '>', 0)
    .where('i.created_at', '<', floor)
    .where('ss.status', 'completed')
    .whereNotExists(function anotherLiveInvoice() {
      this.select(1).from('invoices as o')
        .whereRaw('o.scheduled_service_id = i.scheduled_service_id')
        .whereRaw('o.id <> i.id')
        .whereNotIn('o.status', NON_LIVE_INVOICE_STATUSES);
    })
    .orderByRaw('i.created_at ASC, i.id ASC')
    .select('i.id', 'i.invoice_number', 'i.total', 'i.created_at');
  const total = rows.reduce((sum, r) => sum + (Number(r.total) || 0), 0);
  const oldest = rows[0] || null;
  return {
    count: rows.length,
    total: Math.round(total * 100) / 100,
    oldestId: oldest ? String(oldest.id) : null,
    oldestNumber: oldest ? (oldest.invoice_number || String(oldest.id).slice(0, 8)) : null,
  };
}

// List 4. Past-dated visits still open, with what they are worth when priced.
async function loadOpenPastVisits({ now = new Date(), database = db, findStaleVisits } = {}) {
  const sweep = require('./stale-visit-sweep')._private;
  const find = findStaleVisits || sweep.findStaleVisits;
  const { oldestDate } = sweep;
  const visits = await find(now);
  let priced = 0;
  const ids = visits.map((v) => v.id);
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const row = await database('scheduled_services').whereIn('id', ids.slice(i, i + ID_CHUNK))
      .where('estimated_price', '>', 0).sum({ total: 'estimated_price' }).first();
    priced += Number(row?.total) || 0;
  }
  return { count: visits.length, priced: Math.round(priced * 100) / 100, oldestDate: oldestDate(visits) };
}

// List 5. Reviews the auto-reply agent parked for a person that still have no
// real reply recorded (a "[DRAFT]" is not one), oldest first. The location
// rules are review-low-rating-alert.js needsAnswerQuery's: an active location,
// a real reviewer row, not dismissed, not gone from Google. No park reason is
// left out, so a park with no reply cannot drop off this list. A park whose
// reply may already be on Google (google_uncertain or persist_failed: ours may
// have landed; a google_failed park whose message says Google showed an owner
// reply not recorded here) is listed with "check Google first"; the sync
// records a live reply when it reads one, and the row then leaves the list.
async function loadParkedReviews({ database = db } = {}) {
  const { WAVES_LOCATIONS } = require('../config/locations');
  const { whereNeedsRealReply } = require('./review-reply/draft-prefix');
  const { RECONCILE_REASONS } = require('./review-reply/runner');
  const { RECONCILE_FAILED_MSG } = require('./review-reply/publisher');
  const rows = await database('google_reviews')
    .where('auto_reply_status', 'parked')
    .whereIn('location_id', WAVES_LOCATIONS.map((l) => l.id))
    // The Reviews page's own predicate (routes/admin-reviews.js): the list never names a review the linked page
    // hides (SQL "!=" leaves out a row with no reviewer name, as the page does).
    .where('reviewer_name', '!=', '_stats')
    .where((q) => q.where('dismissed', false).orWhereNull('dismissed'))
    .whereNull('missing_since')
    .modify((q) => whereNeedsRealReply(q))
    .orderByRaw('review_created_at ASC NULLS LAST, id ASC')
    .select('id', 'reviewer_name', 'review_created_at', 'location_id', 'auto_reply_reason', 'auto_reply_error');
  const locationNames = new Map(WAVES_LOCATIONS.map((l) => [l.id, l.name]));
  return {
    count: rows.length,
    entries: rows.map((r) => ({
      name: r.reviewer_name,
      at: r.review_created_at,
      location: locationNames.get(r.location_id) || null,
      // A reply may already be on Google. An exhausted reconciliation parks
      // as google_failed; only its message tells.
      checkGoogle: RECONCILE_REASONS.has(r.auto_reply_reason)
        || (r.auto_reply_reason === 'google_failed' && String(r.auto_reply_error || '').startsWith(RECONCILE_FAILED_MSG)),
    })),
  };
}

// ---------------------------------------------------------------------------
// Assembly (pure)
// ---------------------------------------------------------------------------

// The detail line that says how many listed alerts could not be checked for a reply (none = no line).
function uncheckedNote(alerts) {
  const n = Math.min(alerts.count, alerts.uncheckedCount ?? (alerts.unchecked ? alerts.count : 0));
  if (!(n > 0)) return [];
  return [`   The reply check could not run for ${n} of these, so ${n === 1 ? 'that one may have been' : 'those may have been'} answered.`];
}

// List 1: the customer alerts the quiet rule closed that no person answered, by name.
// The first ENTRY_SHOWN, newest first, then "+N more". Page: the bell's Recently done list, which offers Reopen for
// exactly these rows for 7 days.
function fellOffList(alerts) {
  const { entryLine, ENTRY_SHOWN } = require('./monday-review-fell-off');
  const shown = (alerts.entries || []).slice(0, ENTRY_SHOWN);
  const more = alerts.count - shown.length;
  return {
    key: 'fellOff',
    count: alerts.count,
    phrase: `${alerts.count}${alerts.capped ? '+' : ''} customer ${plural(alerts.count, 'alert', 'alerts')} fell off with no reply`,
    detail: [
      `Customer alerts that fell off the bell after 3 quiet days with no reply: ${alerts.count}${alerts.capped ? '+' : ''}. Page: the bell, Recently done (Reopen puts one back).`,
      ...uncheckedNote(alerts),
      ...shown.map((entry) => entryLine(entry, shortDate)),
      ...(more > 0 ? [`   +${more} more`] : []),
    ].join('\n'),
    link: '/admin/dashboard',
  };
}

function staleEntryBucket(entry) {
  if (entry.category === 'inbound_sms' || entry.classKey === 'tracking_text') return 'sms';
  if (entry.category === 'inbound_email') return 'email';
  const link = String(entry.link || '');
  if (link.startsWith('/admin/estimates')) return 'estimates';
  if (link.startsWith('/admin/email') || link.startsWith('/admin/communications#tab=email')) return 'email';
  if (link.startsWith('/admin/communications')) return 'sms';
  return 'lead';
}

function staleContactsLink({ hasSms, hasEmail, hasEstimates }) {
  if (hasSms) return '/admin/communications?needsResponse=true';
  if (hasEmail) return '/admin/communications#tab=email';
  return hasEstimates ? '/admin/estimates' : '/admin/leads';
}

function staleContactsCopy(count, capped, buckets) {
  const { hasSms, hasEmail, hasEstimates, hasLead } = buckets;
  const link = staleContactsLink(buckets);
  const pages = [
    hasSms && '/admin/communications?needsResponse=true (texts)',
    hasEmail && '/admin/communications#tab=email (emails)',
    hasEstimates && '/admin/estimates (draft estimates)',
    hasLead && '/admin/leads (leads)',
  ].filter(Boolean);
  const pageNote = pages.length > 1 ? `Pages: ${pages.join(' and ')}` : `Page: ${link}`;
  const countStr = `${count}${capped ? '+' : ''}`;
  if (hasLead && !hasSms && !hasEmail && !hasEstimates) {
    return {
      link,
      phrase: `${countStr} ${plural(count, 'unworked lead', 'unworked leads')} open 3+ days`,
      header: `Unworked leads still open after 3 days: ${countStr}. ${pageNote}`,
    };
  }
  if (hasEstimates && !hasSms && !hasEmail && !hasLead) {
    return {
      link,
      phrase: `${countStr} ${plural(count, 'draft estimate', 'draft estimates')} open 3+ days`,
      header: `Draft estimates still open after 3 days: ${countStr}. ${pageNote}`,
    };
  }
  const hasLeadOrDraft = hasLead || hasEstimates;
  const noun = hasLeadOrDraft
    ? `unanswered ${plural(count, 'contact or lead', 'contacts or leads')}`
    : `unanswered ${plural(count, 'text or email', 'texts or emails')}`;
  const label = hasLeadOrDraft ? 'Unanswered customer contacts and leads' : 'Unanswered customer texts and emails';
  return { link, phrase: `${countStr} ${noun} open 3+ days`, header: `${label} still open after 3 days: ${countStr}. ${pageNote}` };
}

// Unanswered customer texts, emails, and unworked new leads still open after 3 quiet days
// (owner 2026-12-04 "fast path" + Dec 4 notification audit "ok go": inbound_sms / inbound_email / new_lead
// no longer close via quiet-72h, so this list flags any that sat open 3+ days without follow-up).
function staleContactsList(stale) {
  const { entryLine, ENTRY_SHOWN } = require('./monday-review-fell-off');
  const entries = stale.entries || [];
  const shown = entries.slice(0, ENTRY_SHOWN);
  const more = stale.count - shown.length;
  const buckets = new Set(entries.map(staleEntryBucket));
  const { link, phrase, header } = staleContactsCopy(stale.count, stale.capped, {
    hasSms: buckets.has('sms'),
    hasEmail: buckets.has('email'),
    hasEstimates: buckets.has('estimates'),
    hasLead: buckets.has('lead'),
  });
  return {
    key: 'staleContacts',
    count: stale.count,
    phrase,
    detail: [
      header,
      ...uncheckedNote(stale),
      ...shown.map((entry) => entryLine(entry, shortDate)),
      ...(more > 0 ? [`   +${more} more`] : []),
    ].join('\n'),
    link,
  };
}

// A reviewer's name is free text from Google: first name and last initial only
// (letters, marks, apostrophe, hyphen, period), else "A reviewer".
function reviewerLabel(name) {
  const parts = String(name || '').replace(/[^\p{L}\p{M}'.\- ]/gu, ' ').split(/\s+/).filter((p) => /\p{L}/u.test(p));
  if (!parts.length) return 'A reviewer';
  const first = [...parts[0]].slice(0, 20).join('');
  return parts.length > 1 ? `${first} ${[...parts[parts.length - 1]][0].toUpperCase()}.` : first;
}

// List 5: parked Google reviews with no reply, last in the owner's order. [] when none (the caller spreads it).
function parkedReviewsList(parked) {
  if (!(parked?.count > 0)) return [];
  const { ENTRY_SHOWN } = require('./monday-review-fell-off');
  const shown = (parked.entries || []).slice(0, ENTRY_SHOWN);
  const more = parked.count - shown.length;
  return [{
    key: 'parkedReviews',
    count: parked.count,
    phrase: `${parked.count} Google ${plural(parked.count, 'review', 'reviews')} with no reply`,
    detail: [
      `Google reviews the auto-reply agent handed to a person that still have no reply: ${parked.count}. Page: /admin/reviews`,
      ...shown.map((e) => `   - ${reviewerLabel(e.name)} (${[e.location, shortDate(e.at)].filter(Boolean).join(', ')})${e.checkGoogle ? ': a reply may be on Google, check there first' : ''}`),
      ...(more > 0 ? [`   +${more} more`] : []),
    ].join('\n'),
    link: '/admin/reviews',
  }];
}

function shortHoldName(first, last) {
  const f = String(first || '').trim();
  const l = String(last || '').trim();
  if (!f && !l) return null;
  return l ? `${f} ${l[0].toUpperCase()}.` : f;
}

function unpinnedHoldAnchor(v) {
  const entryMs = v.windowEntryAt ? new Date(v.windowEntryAt).getTime() : NaN;
  const createdMs = v.createdAt ? new Date(v.createdAt).getTime() : NaN;
  if (Number.isFinite(entryMs) && Number.isFinite(createdMs)) return new Date(Math.max(createdMs, entryMs));
  if (Number.isFinite(entryMs)) return new Date(entryMs);
  return Number.isFinite(createdMs) ? new Date(createdMs) : null;
}
function holdCandidate(kind, who, anchor, dateLabel, link) {
  const ts = anchor ? new Date(anchor).getTime() : NaN;
  if (!Number.isFinite(ts)) return null;
  return { kind, label: HUMAN_HOLD_LABELS[kind] || 'Human hold', who: who || null, date: dateLabel || shortDate(anchor), link, ts };
}

function triageHoldLink(r) {
  if (r.call_log_id) return `/admin/communications#tab=calls&call=${encodeURIComponent(r.call_log_id)}`;
  const cid = r.call_customer_id || r.sms_customer_id || r.related_customer_id;
  if (cid) return `/admin/customers?customerId=${encodeURIComponent(cid)}&tab=comms`;
  return '/admin/communications#tab=triage';
}

async function readTriageHumanHolds(database) {
  const rows = await database('triage_items as t')
    .leftJoin('call_log as cl', 'cl.id', 't.call_log_id')
    .leftJoin('sms_log as sl', 'sl.id', 't.sms_log_id')
    .leftJoin('customers as c_call', 'c_call.id', 'cl.customer_id')
    .leftJoin('customers as c_sms', 'c_sms.id', 'sl.customer_id')
    .leftJoin('customers as c_rel', 'c_rel.id', 't.related_customer_id')
    .whereIn('t.status', ['open', 'in_progress'])
    .whereIn('t.reason_code', HUMAN_HOLD_REASONS)
    .orderBy('t.created_at', 'asc')
    .orderBy('t.id', 'asc')
    .select(
      't.id', 't.call_log_id', 't.related_customer_id', 't.reason_code', 't.severity', 't.created_at',
      'cl.customer_id as call_customer_id', 'sl.customer_id as sms_customer_id',
      'c_call.first_name as call_first_name', 'c_call.last_name as call_last_name',
      'c_sms.first_name as sms_first_name', 'c_sms.last_name as sms_last_name',
      'c_rel.first_name as rel_first_name', 'c_rel.last_name as rel_last_name',
    );
  return (rows || []).filter((r) => {
    if (r.severity === 'advisory' && ADVISORY_EXCLUDED_HOLD_REASONS.has(r.reason_code)) return false;
    const cid = r.call_customer_id || r.sms_customer_id || r.related_customer_id;
    return !cid || !isInternalTestCustomerId(cid);
  });
}

// Permanent human-only holds (owner 2026-12-19): complaints/safety, emergencies,
// cancellations, blocking commercial quotes (open or in_progress), and unpinned
// booked visits inside 72h. Each source fails open independently with `unread`
// marked so a partial read still surfaces the other source and never false-clears.
async function loadHumanHolds({ database = db, now = new Date() } = {}) {
  let unread = false;
  let triageHolds = [];
  let unpinnedVisits = [];
  try {
    triageHolds = await readTriageHumanHolds(database);
  } catch (err) {
    unread = true;
    logger.warn(`[monday-review] triage human-holds read failed; continuing without it: ${require('./notification-service').safeErrorSummary(err)}`);
  }
  try {
    unpinnedVisits = await loadUnpinnedUpcomingBookedVisits(database, now);
  } catch (err) {
    unread = true;
    logger.warn(`[monday-review] unpinned booked-visit read failed; continuing without it: ${require('./notification-service').safeErrorSummary(err)}`);
  }
  const holdWho = (r) => shortHoldName(r.call_first_name, r.call_last_name)
    || shortHoldName(r.sms_first_name, r.sms_last_name)
    || shortHoldName(r.rel_first_name, r.rel_last_name);
  const candidates = [
    ...triageHolds.map((r) => holdCandidate(r.reason_code, holdWho(r), r.created_at, shortDate(r.created_at), triageHoldLink(r))),
    ...unpinnedVisits.map((v) => {
      const ymd = dateOnlyString(v.scheduledDate);
      const anchor = unpinnedHoldAnchor(v);
      return holdCandidate('unpinned_booked_visit', v.name, anchor, ymd ? `for ${shortDate(ymd)}` : shortDate(anchor), '/admin/dispatch?tab=schedule');
    }),
  ].filter(Boolean).sort((a, b) => a.ts - b.ts);
  const oldest = candidates.length ? (({ ts: _ts, link: _link, ...rest }) => rest)(candidates[0]) : null;
  const link = candidates[0]?.link || '/admin/communications#tab=triage';
  return { count: triageHolds.length + unpinnedVisits.length, oldest, link, unread, hasTriageHolds: triageHolds.length > 0 };
}

function humanHoldsPagesText(humanHolds, link) {
  const triagePath = '/admin/communications#tab=triage';
  const hasTriage = Boolean(humanHolds.hasTriageHolds) || (humanHolds.oldest && humanHolds.oldest.kind !== 'unpinned_booked_visit');
  if (hasTriage && link !== triagePath) {
    return `Pages: ${link} (oldest) and ${triagePath} (resolve triage)`;
  }
  return `Page: ${link}`;
}

function humanHoldsList(humanHolds) {
  if (!humanHolds?.count) return [];
  const o = humanHolds.oldest;
  const meta = [o?.date, o?.who].filter(Boolean).join(', ');
  const partial = Boolean(humanHolds.unread);
  const countLabel = partial ? `${humanHolds.count}+` : `${humanHolds.count}`;
  const phrase = `${countLabel} human ${plural(humanHolds.count, 'hold', 'holds')}${partial ? ' (partial)' : ''}`;
  const oldestHeading = partial ? 'Oldest readable unhandled hold' : 'Oldest unhandled hold';
  const oldestText = o ? ` ${oldestHeading}: ${o.label}${meta ? ` (${meta})` : ''}.` : '';
  const partialNote = partial ? ' (partial read — one hold source could not be checked)' : '';
  const link = humanHolds.link || '/admin/communications#tab=triage';
  const pagesText = humanHoldsPagesText(humanHolds, link);
  return [{
    key: 'humanHolds',
    count: humanHolds.count,
    phrase,
    detail: `Permanent human holds waiting (complaints, cancellations, commercial quotes, unpinned 72h stops): ${countLabel}${partialNote}.${oldestText} ${pagesText}`,
    link,
  }];
}

// The lists with a count above zero, in the owner's order, each with the short
// phrase for the "why" and the detail text.
function buildLists({ alerts, staleContacts, promises, drafts, visits, parked, humanHolds }) {
  const lists = [];
  if (alerts?.count > 0) lists.push(fellOffList(alerts));
  if (staleContacts?.count > 0) lists.push(staleContactsList(staleContacts));
  if (promises?.count > 0) {
    lists.push({
      key: 'promises',
      count: promises.count,
      phrase: `${promises.count} late ${plural(promises.count, 'promise', 'promises')}`,
      detail: `Promises to callers that are overdue: ${promises.count}.${promises.oldestAt ? ` Oldest due ${shortDate(promises.oldestAt)}.` : ''} Page: /admin/communications#tab=owed`,
      link: '/admin/communications#tab=owed',
    });
  }
  if (drafts?.count > 0) {
    const link = drafts.oldestId ? `/admin/invoices?invoice=${encodeURIComponent(drafts.oldestId)}` : '/admin/invoices';
    lists.push({
      key: 'drafts',
      count: drafts.count,
      phrase: `${drafts.count} unsent ${plural(drafts.count, 'draft', 'drafts')}`,
      detail: `Completed visits whose only invoice is an unsent draft: ${drafts.count}, ${moneyCents(drafts.total)}.${drafts.oldestNumber ? ` Oldest: ${drafts.oldestNumber}.` : ''} Page: ${link}`,
      link,
    });
  }
  if (visits?.count > 0) {
    lists.push({
      key: 'visits',
      count: visits.count,
      phrase: `${visits.count} open past ${plural(visits.count, 'visit', 'visits')}`,
      detail: `Past-dated visits still open: ${visits.count}${visits.priced > 0 ? `, ${moneyWhole(visits.priced)} priced` : ''}.${visits.oldestDate ? ` Oldest ${shortDate(visits.oldestDate)}.` : ''} Page: /admin/dashboard`,
      link: '/admin/dashboard',
    });
  }
  lists.push(...parkedReviewsList(parked));
  lists.push(...humanHoldsList(humanHolds));
  return lists;
}

// The composeAdminAlert spec and the detail text for a non-empty review.
function composeReview(lists) {
  const n = lists.length;
  const action = `review ${n} ${plural(n, 'list', 'lists')} that ${plural(n, 'sits', 'sit')}`;
  let why = `Waiting for you: ${lists.map((l) => l.phrase).join(', ')}.`;
  if (why.length > MAX_WHY_CHARS) why = `${cutAtWord(why.replace(/\.$/, ''), MAX_WHY_CHARS - 1)}.`;
  const detail = [
    `${n} ${plural(n, 'list has', 'lists have')} work that sits. Each line names its page. This check sent nothing to a customer.`,
    ...lists.map((l, i) => `${i + 1}. ${l.detail}`),
  ].join('\n');
  const spec = {
    area: AREA,
    action,
    why,
    severity: 'needs-you',
    // One list opens its own page (list 5: Reviews); several open the dashboard.
    link: n === 1 && lists[0].link ? lists[0].link : '/admin/dashboard',
    subject: { type: 'check', id: SUBJECT_ID },
    doneWhen: 'reviewed',
    who: 'person',
  };
  if (`${AREA} — ${action}`.length > MAX_HEADLINE_CHARS) throw new Error('monday review headline too long');
  return { spec, detail };
}

// ---------------------------------------------------------------------------
// Close and raise
// ---------------------------------------------------------------------------

// Close every open monday-review row except `keepKey` (the system close, done_by
// 'episodes': a person's earlier done keeps its own stamps).
async function closeReviewRows({ database = db, now = new Date(), keepKey = null, resolution, reason }) {
  const episodes = require('./admin-alert-episodes');
  const keys = (await episodes.openAdminAlertKeys(database, KEY_PREFIX)).filter((k) => k !== keepKey);
  if (!keys.length) return 0;
  return Number(await episodes.closeAdminAlertKeys(database, keys, reason, { now, resolution })) || 0;
}

// List 1: the customer alerts that fell off with no reply.
// The fell-off list fails open: if it cannot be read at all, the week goes out with the other three lists and a warning.
async function loadFirstList(ctx) {
  try {
    return await require('./monday-review-fell-off').loadFellOffAlerts(ctx);
  } catch (err) {
    logger.warn(`[monday-review] fell-off list not read; this week goes out without it: ${require('./notification-service').safeErrorSummary(err)}`);
    return { kind: 'fell-off', count: 0, capped: false, unchecked: true, unread: true, entries: [] };
  }
}

// Still-open customer texts and emails idle 3+ days with no reply. Fails open like list 1.
async function loadStaleContactsList(ctx) {
  try {
    return await require('./monday-review-fell-off').loadStaleOpenContacts(ctx);
  } catch (err) {
    logger.warn(`[monday-review] stale-open-contacts list not read; this week goes out without it: ${require('./notification-service').safeErrorSummary(err)}`);
    return { kind: 'stale-open-contacts', count: 0, capped: false, unchecked: true, unread: true, entries: [] };
  }
}

const defaultLoaders = {
  alerts: loadFirstList,
  staleContacts: loadStaleContactsList,
  promises: loadOverduePromises,
  drafts: loadDraftOnlyVisits,
  visits: loadOpenPastVisits,
  parked: loadParkedReviews,
  humanHolds: loadHumanHolds,
};

/**
 * Monday cron entry point. Returns { count, outcome }: raised | unchanged | suppressed | closed | clear | unknown.
 * `unknown`: no list has work, but one could not be read (the fell-off or parked-reviews list failed open) or
 * list 1 stopped at its page cap before it found a row (the rows it did not scan may qualify), so its count is
 * not zero, it is unknown: nothing is raised and nothing is closed.
 * A read failure throws (runExclusive records it in job_health) and closes
 * nothing. `loaders` replaces the five list readers (tests). The parked-reviews list fails
 * open like the fell-off list: an unreadable list goes out without it.
 */
async function runMondayReview({ now = new Date(), database = db, loaders = {} } = {}) {
  const read = { ...defaultLoaders, ...loaders };
  const ctx = { now, database };
  const [alerts, staleContacts, promises, drafts, visits] = [
    await read.alerts(ctx), await read.staleContacts(ctx), await read.promises(ctx), await read.drafts(ctx), await read.visits(ctx),
  ];
  const parked = await read.parked(ctx).catch((err) => {
    logger.warn(`[monday-review] parked-reviews list not read; this week goes out without it: ${require('./notification-service').safeErrorSummary(err)}`);
    return null;
  });
  const humanHolds = await read.humanHolds(ctx).catch((err) => {
    logger.warn(`[monday-review] human-holds list not read; this week goes out without it: ${require('./notification-service').safeErrorSummary(err)}`);
    return null;
  });
  const lists = buildLists({ alerts, staleContacts, promises, drafts, visits, parked, humanHolds });
  const dedupeKey = `${KEY_PREFIX}${etDateString(now)}`;
  const incomplete = parked === null || [alerts, staleContacts, humanHolds].some((x) => !x || x.unread || x.capped);
  if (!lists.length && incomplete) {
    return { count: 0, outcome: 'unknown' };
  }
  if (!lists.length) {
    const closed = await closeReviewRows({ database, now, resolution: NOTHING, reason: 'count_zero' });
    return { count: 0, outcome: closed ? 'closed' : 'clear' };
  }
  const { spec, detail } = composeReview(lists);
  await closeReviewRows({ database, now, keepKey: dedupeKey, resolution: REPLACED, reason: 'replaced' });
  const counts = Object.fromEntries(lists.map((l) => [l.key, l.count]));
  const result = await raiseAdminAlert(CATEGORY, spec, {
    dedupeKey,
    // GATE_ADMIN_BELL_POLICY drops an admin row that does not ask to ring.
    bell: true,
    detail,
    metadata: { mondayReview: true, weekOf: etDateString(now), counts },
  });
  if (!result) throw new Error('monday review bell was not written');
  let outcome = 'raised';
  if (result.suppressed) outcome = 'suppressed';
  else if (result.deduped) outcome = 'unchanged';
  logger.info(`[monday-review] ${lists.length} list(s): ${lists.map((l) => `${l.key} ${l.count}`).join(', ')} (${outcome})`);
  return { count: lists.length, counts, outcome };
}

module.exports = {
  runMondayReview,
  KEY_PREFIX,
  _private: {
    loadOverduePromises, loadDraftOnlyVisits, loadOpenPastVisits, loadParkedReviews, loadHumanHolds,
    reviewerLabel, buildLists, composeReview, closeReviewRows, shortDate,
    DRAFT_FLOOR_DAYS, REPLACED, NOTHING,
  },
};
