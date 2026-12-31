'use strict';

/**
 * Bid Desk intake. Files bid invites found in the `emails` table as bid_opportunities.
 *
 *   runBidDeskTick()      every 15 minutes: new emails since a stored watermark -> ingestEmail, then reminders
 *   runBackfill()         one-time, last 180 days; rows are `historical` (listed, never notified, never reminded)
 *   markEmailAsBid()      an operator marks one email as a bid by hand (source 'manual')
 *   ingestEmail()         detect, parse, group by thread else sender org + project title, attach or create
 *   sendDueReminders()    14, 7 and 2 days before a due date the operator CONFIRMED; each fires once. Also 2 days
 *                         before the questions date and the job walk
 *   closeLapsedBids()     a still-new bid whose due date passed closes itself as no bid
 *
 * No AI call, no change to leads or to the email classifier, and nothing is ever sent to a buyer or a contractor:
 * the only output is a row here and an admin notification.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { detectBidEmail, parseBidEmail, classifyKind, passesGmailSpam, mfmpUnreadCloseLine } = require('./detector');
const { etDateString } = require('../../utils/datetime-et');
const { attachPatch, reminderDue, datesDue, lapsedBid, OPEN_STATUSES, AUTO_CLOSE_NOTE, LAPSED_AFTER_MS, LAPSED_FLAGGED_AFTER_MS, UNCLEAR_AFTER_MS, notOurWork, NOT_OUR_WORK_NOTE } = require('./rules');
const alerts = require('./alerts');
const { closeDoneAlerts } = require('./close-alerts');
const { remindUndecidedBids } = require('./undecided-alert');
const { syncContractAlerts } = require('./contracts');
const { tradesOf } = require('./trades');
const { shortDateET } = require('../admin-alert-names');
const { hasAlignedAuth, hasStrictDmarcPass } = require('../email/inbox-hygiene');
const { domainFromAddress } = require('../email/spam-blocker');

// The email with `provider_verified` set: aligned SPF or DKIM for its own From domain in the stored
// Authentication-Results (the same check the receipts sweep and spam rescue use). The detector trusts a provider
// template only when this is true.
// `gmail_spam_verified` is the strict reading (resinfo clauses from Google's own authserv-id only, whatever
// GATE_EMAIL_AUTH_STRICT says): it alone may carry an email past Gmail's SPAM label.
// `provider_verified_strict` is the strict reading or Google's own DMARC pass for the From domain: the OpenGov and
// Charlotte County templates trust only it (Charlotte County's SPF names its bounce address only in a quoted string).
function withProviderCheck(email) {
  const domain = domainFromAddress(email.from_address);
  const strict = hasAlignedAuth(email.authentication_results, domain, { strict: true });
  return {
    ...email,
    provider_verified: hasAlignedAuth(email.authentication_results, domain),
    gmail_spam_verified: strict,
    provider_verified_strict: strict || hasStrictDmarcPass(email.authentication_results, domain),
  };
}

const LOG = '[bid-desk]';
const WATERMARK_KEY = 'bid_desk.watermark';
const BATCH_LIMIT = 200;
const BACKFILL_DAYS = 180;
const BACKFILL_BATCH = 500;
const FIRST_RUN_LOOKBACK_MS = 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const REMINDER_LIMIT = 100;
const RECHECK_WINDOW_MS = 30 * 60 * 1000;
// Pages of `limit` rows the late pass may read per tick (bounds one tick; 30 minutes of mail is far below it).
const LATE_MAX_PAGES = 10;
// The sync stores a row first and classifies it a moment later (spam is marked then). A row that is still
// unclassified is held this long before it can be filed, so spam is not filed (and rung) before the classifier
// sees it. After that it is filed anyway (a classifier outage must not stop the desk); the Gmail SPAM label still
// applies, and an owed bell re-checks the classification before it rings.
const CLASSIFY_SETTLE_MS = 10 * 60 * 1000;
const UNSETTLED = new Set(['', 'vendor']);
function unsettled(email, now) {
  return UNSETTLED.has(String(email.classification || '')) && new Date(email.cursor_at).getTime() > now.getTime() - CLASSIFY_SETTLE_MS;
}
const EMAIL_COLUMNS = ['id', 'gmail_thread_id', 'from_address', 'from_name', 'subject', 'body_text', 'body_html', 'received_at', 'classification', 'label_ids', 'authentication_results'];

// Mail the sync stored as spam (a blocked sender, Gmail's SPAM label) never becomes a bid or a bell. One exception:
// Gmail files every Blue Book Network invite as spam, so Blue Book mail is read past Gmail's SPAM label (never past
// our own spam classification), and isSpam lets it through only when its signature aligns with the Blue Book domain.
const NOT_SPAM_SQL = "COALESCE(classification, '') <> 'spam' AND (NOT jsonb_exists(COALESCE(label_ids, '[]'::jsonb), 'SPAM')"
  // No "?" in this SQL: knex reads it as a binding ("{0,1}" stands in).
  + " OR from_address ~* '[@.]thebluebook\\.com>{0,1}\\s*$')";
const NOT_SPAM_SQL_E = NOT_SPAM_SQL.replace(/classification/g, 'e.classification').replace(/label_ids/g, 'e.label_ids')
  .replace(/from_address/g, 'e.from_address');
// `email` carries provider_verified and gmail_spam_verified (withProviderCheck).
function isSpam(email) {
  if (String(email.classification || '') === 'spam') return true;
  let labels = email.label_ids;
  if (typeof labels === 'string') { try { labels = JSON.parse(labels); } catch { labels = []; } }
  return Array.isArray(labels) && labels.includes('SPAM') && !passesGmailSpam(email);
}

const BID_COLUMNS = [
  'id', 'source', 'buyer_name', 'buyer_email', 'gc_or_agency', 'project_title', 'package_name', 'solicitation_number', 'location',
  'due_at', 'due_source_line', 'due_confirmed', 'job_walk_at', 'questions_due_at', 'status', 'decision_note',
  'historical', 'needs_date_confirmation', 'first_email_id', 'gmail_thread_id', 'external_url', 'source_active', 'trade_unclear', 'created_at', 'updated_at',
];

// The columns the checklist adds to a bid.
const BID_CHECKLIST_COLUMNS = [
  'solicitation_type', 'scored', 'job_walk_mandatory', 'job_walk_confirmed', 'estimate_id', 'submitted_at', 'submission_confirmation',
];
const columnsFor = () => [...BID_COLUMNS, ...BID_CHECKLIST_COLUMNS];

// ---------- one email ----------

const ADDS_TO_EXISTING = new Set(['addendum', 'reminder']);
// MFMP re-sends one advertisement as a new notice (ITB-17200 came three times in Nov 2026). Its key is the state's
// advertisement number, which never names new work, so a repeat joins the bid even after a decision and rings
// nothing there (attachPatch: closed).
const REPEAT_JOINS_DECIDED = new Set(['mfmp']);
// Templates whose date is never confirmed by itself (see autoConfirmsDate).
const DAY_ONLY_TEMPLATES = new Set(['mfmp']);
const MFMP_SENDER_DOMAIN = 'dms.myflorida.com';

// The bid a repeat MFMP advertisement belongs to, open or decided. Candidates are the bids with its key AND the bids
// filed from its notices before the template existed (no key): such a bid is found by reading its own linked notices
// with today's parser and sender check, so only a verified MFMP notice of this advertisement counts (a forged one
// never verifies), and the caller then gives it the key (`!existing.group_key && parsed.group_key`). One order for
// all of them, as a keyed lookup: the oldest open bid, else the newest decided one. No row cap: a verified MFMP
// notice now always files with a key, so the keyless set is the few bids filed before the template (plus any filed
// while the template no longer parses).
async function mfmpRepeatBid(trx, groupKey) {
  const keyed = await trx('bid_opportunities').where({ group_key: groupKey }).select('id', 'status', 'created_at');
  // Only the notice that created the bid names it (a later email the old thread rule attached does not).
  const keyless = await trx('bid_opportunities as b').join('emails as e', 'e.id', 'b.first_email_id')
    .whereNull('b.group_key').whereRaw('lower(e.from_address) like ?', [`%${MFMP_SENDER_DOMAIN}`])
    .select('b.id', 'b.status', 'b.created_at', 'e.from_address', 'e.subject', 'e.body_text', 'e.body_html', 'e.authentication_results');
  // A legacy notice counts only as a solicitation of this advertisement (an Agency Decision the old subject rule
  // filed is not one, so a real solicitation never joins it).
  const legacy = keyless.filter((row) => {
    const checked = withProviderCheck(row);
    const parsed = parseBidEmail(checked);
    return parsed.template === 'mfmp' && parsed.group_key === groupKey && detectBidEmail(checked).bid === true;
  });
  const all = [...keyed, ...legacy].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  const hit = all.find((row) => OPEN_STATUSES.includes(row.status)) || all[all.length - 1];
  return hit ? trx('bid_opportunities').where({ id: hit.id }).first() : null;
}

// What a later email tells attachPatch. A date that names a day and no hour (MFMP, BuildingConnected) is not a new date
// when the bid is already due that Eastern day (an operator may have confirmed 2:00 PM), so it carries no date at all.
function patchInput(existing, parsed) {
  if (!parsed.due_day_only || !existing.due_at) return parsed;
  if (etDateString(new Date(existing.due_at)) !== etDateString(new Date(parsed.due_at))) return parsed;
  return { ...parsed, due_at: null, due_source_line: null };
}

// attachPatch for a later email, plus one MFMP rule: a repeat whose Close Date line is there but unreadable flags the
// bid (the stored date stays; a flag pauses its reminders and rings on an open bid), as a changed date would.
function attachFor(live, parsed, kind, email) {
  const result = attachPatch(live, patchInput(live, parsed), kind);
  if (!live.due_at || !mfmpUnreadCloseLine(email)) return result;
  const patch = live.needs_date_confirmation ? result.patch : { ...result.patch, needs_date_confirmation: true };
  const open = OPEN_STATUSES.includes(live.status) && !live.historical;
  return { patch, notifyAddendum: result.notifyAddendum || (open && patch.needs_date_confirmation === true) };
}

// The bid an email's Gmail thread belongs to. One thread can hold two bids (a keyed MFMP solicitation files apart
// from a decision notice in its thread): a follow-up then joins the thread's one open bid, else the oldest.
async function threadBid(trx, thread) {
  const rows = await trx('bid_opportunities')
    .where({ gmail_thread_id: thread })
    .orWhereIn('id', trx('bid_opportunity_emails as l').join('emails as e', 'e.id', 'l.email_id')
      .where('e.gmail_thread_id', thread).select('l.bid_id'))
    .orderBy('created_at');
  const open = rows.filter((row) => OPEN_STATUSES.includes(row.status));
  return (open.length === 1 ? open[0] : rows[0]) || null;
}

async function findBid(trx, email, groupKey, groupBase = null, kind = null, template = null) {
  // A keyed MFMP notice joins by its advertisement number only (mfmpRepeatBid also finds keyless bids filed before the
  // template): Gmail threads MFMP notices by subject, so a thread is no identity for it.
  if (groupKey && REPEAT_JOINS_DECIDED.has(template)) return mfmpRepeatBid(trx, groupKey);
  const thread = email.gmail_thread_id;
  if (thread) {
    const byThread = await threadBid(trx, thread);
    if (byThread) return byThread;
  }
  if (!groupKey) return null;
  // Only OPEN bids group by key: a GC's new solicitation with the same project and package after the old one was
  // decided is new work. (A reply in the bid's own thread above still joins it.)
  const exact = await trx('bid_opportunities').where({ group_key: groupKey }).whereIn('status', OPEN_STATUSES)
    .orderBy('created_at').first();
  if (exact) return exact;
  if (groupBase && groupKey === groupBase) {
    // No package named: join the project's open bid only when there is exactly one.
    const candidates = await trx('bid_opportunities').whereIn('status', OPEN_STATUSES)
      .where((q) => q.where({ group_key: groupBase }).orWhere('group_key', 'like', `${groupBase.replace(/[\\%_]/g, '\\$&')}#%`))
      .orderBy('created_at').limit(2);
    if (candidates.length === 1) return candidates[0];
  }
  // An addendum or a reminder is never new work: with no open bid to join, one for a bid already decided joins that
  // bid (the newest with the key), so a county's addendum to a bid we declined does not file it again. It rings
  // nothing there (attachPatch: closed).
  if (!ADDS_TO_EXISTING.has(kind)) return null;
  return (await trx('bid_opportunities').where({ group_key: groupKey }).orderBy('created_at', 'desc').first()) || null;
}

/**
 * Files one stored email. Idempotent (an email already linked is skipped). `manual` skips detection and rings no bell.
 * @returns {Promise<{ skipped?: string, bidId?: string, created?: boolean, kind?: string }>}
 */
// A later email in a thread that already belongs to a bid joins it even with no bid words ("Reminder: <project>",
// a GC's follow-up). Our own mail and internal ops mail never do.
const THREAD_JOIN_REASONS = new Set(['not_bid', 'provider_not_bid']);
async function detectWithThread(email, historical) {
  const detected = detectBidEmail(email);
  // An agency's notice whose title names neither our work nor plainly another trade may hold pest work: it is listed as
  // Check. Old mail is not looked through again.
  if (detected.reason === 'outside_trade' && !historical && !tradesOf(parseBidEmail(email)).includes('other')) {
    return { bid: true, source: 'gov_email', unclear: true, reason: 'matched' };
  }
  if (detected.bid || !THREAD_JOIN_REASONS.has(detected.reason)) return detected;
  // An agency's own number in the subject names the bid from any thread ("Reminder: PR31-04", "due tomorrow").
  const { template, group_key: numberKey } = parseBidEmail(email);
  const kind = classifyKind(email);
  const saved = await findBid(db, email, template ? null : numberKey, null, kind);
  return saved ? { bid: true, source: saved.source, kind, reason: 'thread' } : detected;
}

// A date read from a provider's fixed template counts as confirmed when the bid is first
// filed. Not history, and not a first email that is an addendum (the date may have moved). A later email still goes
// through attachPatch, which flags a changed or late date for the operator.
// MFMP's Close Date names a day and no hour: 23:59 is our default, not the agency's, so it stays for the operator to
// confirm (reminders ring once it is confirmed). An unconfirmed date still closes a lapsed new bid (rules.lapsedBid).
function autoConfirmsDate(parsed, kind, historical) {
  return !historical && Boolean(parsed.template && parsed.due_at) && kind !== 'addendum' && !DAY_ONLY_TEMPLATES.has(parsed.template);
}

async function ingestEmail(rawEmail, { historical = false, manual = false } = {}) {
  const email = withProviderCheck(rawEmail);
  if (!manual && isSpam(email)) return { skipped: 'spam' };
  const detected = manual ? { bid: true, source: 'manual' } : await detectWithThread(email, historical);
  if (!detected.bid) return { skipped: detected.reason };
  const parsed = parseBidEmail(email);
  const kind = detected.reason === 'thread' ? detected.kind : parsed.kind;
  // A person marking an email by hand is already looking at it, and the backfill files history: no bell for either.
  const quiet = manual || historical;
  // Nor for a new Check bid. Mail joining a saved bid goes by that bid, not by its own title (undecidedCheck).
  const quietNew = quiet || detected.unclear;

  // Filing commits on its own. The notification is delivered after the commit (deliverOwedAlert), and an owed one
  // that fails is retried by every tick, so a bell outage never loses the bid record.
  const outcome = await db.transaction(async (trx) => {
    // One writer at a time: two emails of one thread must not both create the bid. Volume is a few a month.
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', ['bid-desk:ingest']);
    if (await trx('bid_opportunity_emails').where({ email_id: email.id }).first('id')) return { skipped: 'already_filed' };

    const found = await findBid(trx, email, parsed.group_key, parsed.group_base, kind, parsed.template);
    // Re-read the bid under a row lock: an operator saving a date between the read and the update must not be
    // overwritten (the advisory lock only orders intake writers).
    const existing = found ? await trx('bid_opportunities').where({ id: found.id }).forUpdate().first() : null;
    if (existing) {
      // Current mail on a bid the backfill filed as history makes it live again: alerts and reminders apply.
      const promote = !historical && existing.historical;
      const live = promote ? { ...existing, historical: false } : existing;
      const { patch, notifyAddendum } = attachFor(live, parsed, kind, email);
      if (promote) patch.historical = false;
      // A bid first filed from a plain email (no cross-thread key) takes the key of the first template email in it.
      if (!existing.group_key && parsed.group_key) patch.group_key = parsed.group_key;
      // The backfill attaching OLD mail to a live bid records it but changes no date state: an old invite or
      // addendum must not flag a live bid (and pause its reminders) without anyone being told.
      if (historical && !existing.historical) {
        delete patch.due_at;
        delete patch.due_source_line;
        delete patch.needs_date_confirmation;
      }
      const open = OPEN_STATUSES.includes(live.status);
      let alertKind = null;
      if (!quiet && notifyAddendum) alertKind = 'addendum';
      else if (!quiet && promote && open) alertKind = 'new';
      const [link] = await trx('bid_opportunity_emails')
        .insert({ bid_id: existing.id, email_id: email.id, kind, received_at: email.received_at, alert_kind: alertKind })
        .returning(['id']);
      // Every attached email moves the bid's version (updated_at), even with nothing else to change: a date
      // confirmation the page sends against the older version is then refused.
      // clock_timestamp(), not now(): the version must move even inside one long transaction.
      await trx('bid_opportunities').where({ id: existing.id }).update({ ...patch, updated_at: trx.raw('clock_timestamp()') });
      return { bidId: existing.id, created: false, kind, owedLinkId: alertKind ? link.id : null };
    }

    // A NEW bid for grounds upkeep is filed as no bid, with no bell. Never for a bid a person
    // marked by hand, and the bid is not reopened later (an addendum joins it and rings nothing).
    const declined = !manual
      && notOurWork([parsed.project_title, parsed.package_name].filter(Boolean).join(' ') || email.subject);
    const [bid] = await trx('bid_opportunities').insert({
      source: detected.source,
      trade_unclear: detected.unclear,
      buyer_name: parsed.buyer_name,
      buyer_email: parsed.buyer_email,
      gc_or_agency: parsed.gc_or_agency,
      project_title: parsed.project_title,
      package_name: parsed.package_name,
      solicitation_number: parsed.solicitation_number,
      location: parsed.location,
      due_at: parsed.due_at,
      due_source_line: parsed.due_source_line,
      due_confirmed: autoConfirmsDate(parsed, kind, historical),
      job_walk_at: parsed.job_walk_at,
      questions_due_at: parsed.questions_due_at,
      status: declined ? 'no_bid' : 'new',
      decision_note: declined ? NOT_OUR_WORK_NOTE : null,
      historical,
      needs_date_confirmation: false,
      first_email_id: email.id,
      gmail_thread_id: email.gmail_thread_id || null,
      group_key: parsed.group_key,
    }).returning(BID_COLUMNS);
    const alertKind = quietNew || declined ? null : 'new';
    const [link] = await trx('bid_opportunity_emails')
      .insert({ bid_id: bid.id, email_id: email.id, kind, received_at: email.received_at, alert_kind: alertKind })
      .returning(['id']);
    return { bidId: bid.id, created: true, kind, owedLinkId: alertKind ? link.id : null };
  });

  if (outcome.owedLinkId) {
    try {
      await deliverOwedAlert(outcome.owedLinkId);
    } catch (err) {
      logger.error(`${LOG} bell for bid ${outcome.bidId} failed; the next tick retries it: ${safeError(err)}`);
    }
  }
  const { owedLinkId: _owed, ...result } = outcome;
  return result;
}

// ---------- owed notifications ----------

const undecidedCheck = (bid) => bid.trade_unclear && bid.status === 'new';

/**
 * Rings the notification owed for one filed email, at most once. A bid that is no longer open (decided while the
 * bell was down) or was filed as history is marked delivered without ringing.
 */
async function deliverOwedAlert(linkId) {
  return db.transaction(async (trx) => {
    const link = await trx('bid_opportunity_emails').where({ id: linkId }).whereNotNull('alert_kind').whereNull('alerted_at').forUpdate().first();
    if (!link) return false;
    const bid = await trx('bid_opportunities').where({ id: link.bid_id }).forUpdate().first();
    const row = await trx('emails').where({ id: link.email_id })
      .first(['id', 'subject', 'from_name', 'from_address', 'classification', 'label_ids', 'authentication_results']);
    const email = row ? withProviderCheck(row) : null;
    // Moot: the bid is gone, history or closed, or the bell's own job is already done (a new-bid bell after the
    // decision; an addendum bell after the date was confirmed). A Check bid rings nothing until it is marked Bid.
    const moot = !bid || bid.historical || undecidedCheck(bid) || !OPEN_STATUSES.includes(bid.status) || !email || isSpam(email)
      || (link.alert_kind === 'new' && bid.status !== 'new')
      || (link.alert_kind === 'addendum' && !bid.needs_date_confirmation);
    if (!moot) {
      if (link.alert_kind === 'new') {
        await alerts.raise(alerts.newBidSpec(bid, email), `bid-desk:new:${bid.id}`, trx);
        await trx('bid_opportunities').where({ id: bid.id }).update({ notified_at: trx.fn.now() });
      } else {
        await alerts.raise(alerts.addendumSpec(bid, email), `bid-desk:addendum:${bid.id}:${link.email_id}`, trx);
      }
    }
    await trx('bid_opportunity_emails').where({ id: linkId }).update({ alerted_at: trx.fn.now() });
    return !moot;
  });
}

/**
 * Rings the notification owed on a bid that has no email (a SAM.gov notice: owed_alert_kind / owed_alert_key on the
 * bid), at most once, by the same moot rules as an email's owed bell.
 */
async function deliverOwedBidAlert(bidId) {
  return db.transaction(async (trx) => {
    const bid = await trx('bid_opportunities').where({ id: bidId }).forUpdate().first();
    if (!bid || !bid.owed_alert_kind) return false;
    // A closed SAM.gov notice's bell asks for a decision, so a confirmed date does not make it moot.
    const closedNotice = bid.source === 'sam_gov' && bid.source_active === false;
    const moot = bid.historical || !OPEN_STATUSES.includes(bid.status)
      || (bid.owed_alert_kind === 'new' && bid.status !== 'new')
      || (bid.owed_alert_kind === 'addendum' && !bid.needs_date_confirmation && !closedNotice);
    if (!moot && bid.owed_alert_kind === 'new') {
      await alerts.raise(alerts.newBidSpec(bid, null), bid.owed_alert_key, trx);
      await trx('bid_opportunities').where({ id: bid.id }).update({ notified_at: trx.fn.now() });
    } else if (!moot) {
      // The key carries the deadline, and SAM.gov can move a date away and back (B, C, B): an earlier episode the
      // operator's confirmation closed must ring again, so this goes through the reopening path.
      await alerts.raiseReopening(alerts.addendumSpec(bid, null), bid.owed_alert_key, trx);
    }
    await trx('bid_opportunities').where({ id: bid.id }).update({ owed_alert_kind: null, owed_alert_key: null });
    return !moot;
  });
}

// Every owed bell, email-linked and bid-level, retried by each 15-minute tick.
async function deliverOwedAlerts({ limit = REMINDER_LIMIT } = {}) {
  const owedLinks = await db('bid_opportunity_emails').whereNotNull('alert_kind').whereNull('alerted_at')
    .orderBy('created_at').limit(limit).select('id');
  const owedBids = await db('bid_opportunities').whereNotNull('owed_alert_kind')
    .orderBy('updated_at').limit(limit).select('id');
  const deliveries = [
    ...owedLinks.map(({ id }) => ({ id, deliver: deliverOwedAlert })),
    ...owedBids.map(({ id }) => ({ id, deliver: deliverOwedBidAlert })),
  ];
  let rung = 0;
  for (const { id, deliver } of deliveries) {
    try {
      if (await deliver(id)) rung += 1;
    } catch (err) {
      logger.error(`${LOG} owed bell ${id} still failing: ${safeError(err)}`);
    }
  }
  return rung;
}

// A database or provider error can carry row values; the log keeps its class and code only.
function safeError(err) {
  const name = err?.name || 'Error';
  const code = err?.code ? ` ${err.code}` : '';
  return `${name}${code}`;
}

// ---------- the 15-minute job ----------

async function readWatermark(conn = db) {
  const row = await conn('system_settings').where({ key: WATERMARK_KEY }).first('value');
  try {
    const parsed = row?.value ? JSON.parse(row.value) : null;
    return parsed && parsed.at ? parsed : null;
  } catch {
    return null;
  }
}

async function writeWatermark(state, conn = db) {
  const value = JSON.stringify(state);
  await conn('system_settings').insert({ key: WATERMARK_KEY, value, category: 'bid_desk', description: 'Bid Desk intake: last email filed' })
    .onConflict('key').merge({ value, updated_at: conn.fn.now() });
}

/**
 * Reads a bounded batch of emails newer than the watermark, files the ones that are bids, then sends due reminders.
 * An email that keeps failing blocks the batch for MAX_ATTEMPTS ticks and is then skipped, so one bad row cannot
 * stop the desk for good.
 */
// Files one email and counts it. Throws what ingestEmail throws.
async function fileAndCount(email, result) {
  const outcome = await ingestEmail(email);
  if (outcome.bidId) result.filed += 1;
  if (outcome.created) result.created += 1;
}

// The main pass: mail newer than the cursor, in insert order. The cursor is the row's INSERT time (created_at),
// not Gmail's receive time: a sync retry or a newest-first recovery can store an older message after newer ones.
// It keeps PostgreSQL's microseconds (a JS Date would cut them and re-read the last row). An email that keeps
// failing blocks the batch for MAX_ATTEMPTS ticks and is then passed.
async function mainPass(state, limit, result, now) {
  const rows = await db('emails')
    .whereRaw('(created_at, id) > (?::timestamptz, ?::uuid)', [state.at, state.id])
    .whereRaw(NOT_SPAM_SQL)
    .orderBy([{ column: 'created_at' }, { column: 'id' }])
    .limit(limit)
    .select([...EMAIL_COLUMNS, db.raw('created_at::text AS cursor_at')]);
  result.read = rows.length;
  let next = state;
  for (const email of rows) {
    // Not classified yet: stop here and pick it up on a later tick (the cursor does not pass it).
    if (unsettled(email, now)) return { state: next, rows };
    const failure = await fileAndCount(email, result).then(() => null, (err) => err);
    const attempts = failure && next.retry?.id === email.id ? next.retry.count + 1 : 1;
    if (failure) {
      logger.error(`${LOG} email ${email.id} failed (attempt ${attempts}): ${safeError(failure)}`);
      result.failed += 1;
    }
    if (failure && attempts < MAX_ATTEMPTS) return { state: { ...next, retry: { id: email.id, count: attempts } }, rows };
    next = { at: email.cursor_at, id: email.id };
  }
  return { state: next, rows };
}

// Concurrent inserts can commit out of created_at order. Re-read the last RECHECK_WINDOW behind the cursor for rows
// not yet filed; ingestEmail is idempotent, so a row seen twice is skipped. The pass pages through the whole
// window, so non-bid mail (never filed, so never excluded) cannot hold a late bid row past the limit.
async function latePass(state, limit, result, now) {
  let cursor = null;
  for (let page = 0; page < LATE_MAX_PAGES; page += 1) {
    const late = await db('emails as e')
      .whereRaw('e.created_at > ?::timestamptz - make_interval(secs => ?)', [state.at, RECHECK_WINDOW_MS / 1000])
      .whereRaw('e.created_at <= ?::timestamptz', [state.at])
      .modify((q) => { if (cursor) q.whereRaw('(e.created_at, e.id) > (?::timestamptz, ?::uuid)', [cursor.at, cursor.id]); })
      .whereNotExists(db('bid_opportunity_emails as l').whereRaw('l.email_id = e.id'))
      .whereRaw(NOT_SPAM_SQL_E)
      .orderBy([{ column: 'e.created_at' }, { column: 'e.id' }])
      .limit(limit)
      .select([...EMAIL_COLUMNS.map((c) => `e.${c}`), db.raw('e.created_at::text AS cursor_at')]);
    for (const email of late.filter((row) => !unsettled(row, now))) {
      await fileAndCount(email, result).catch((err) => logger.error(`${LOG} late email ${email.id} failed: ${safeError(err)}`));
    }
    if (late.length < limit) return;
    cursor = { at: late[late.length - 1].cursor_at, id: late[late.length - 1].id };
  }
}

async function runBidDeskTick({ now = new Date(), limit = BATCH_LIMIT } = {}) {
  const stored = await readWatermark();
  // First run: start an hour back (the backfill covers history). Nothing older is notified as new.
  const start = stored || { at: new Date(now.getTime() - FIRST_RUN_LOOKBACK_MS).toISOString(), id: '00000000-0000-0000-0000-000000000000' };
  const result = { read: 0, filed: 0, created: 0, failed: 0 };
  const { state, rows } = await mainPass(start, limit, result, now);
  await latePass(state, limit, result, now);
  if (rows.length || !stored) await writeWatermark(state);
  result.owedAlerts = await deliverOwedAlerts();
  result.reminders = await sendDueReminders({ now });
  result.autoClosed = await closeLapsedBids({ now });
  result.undecided = await remindUndecidedBids({ now });
  result.contracts = await syncContractAlerts({ now });
  return result;
}

// ---------- reminders ----------

/**
 * One reminder per bid per window, on an open, non-historical bid whose due date is confirmed or that is marked Bid. A 14-day window comes
 * before the 7-day one, and the questions and job-walk dates get their own reminders (sendDateReminders).
 */
async function sendDueReminders({ now = new Date() } = {}) {
  const horizon = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
  const sevenDays = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const twoDays = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
  const candidates = await db('bid_opportunities')
    .where({ historical: false })
    .whereNot((q) => q.where({ trade_unclear: true, status: 'new' }))
    // A date not confirmed, or waiting on an addendum check, reminds only a bid marked Bid (rules.reminderDue).
    .where((q) => q.where({ due_confirmed: true, needs_date_confirmation: false }).orWhere({ status: 'bid' }))
    // A notice closed on SAM.gov never reminds (email bids have no source_active, NULL).
    .whereRaw('source_active IS DISTINCT FROM false')
    .whereIn('status', ['new', 'bid'])
    .where('due_at', '>', now).where('due_at', '<=', horizon)
    // Only bids still owed a window, so already-reminded rows cannot fill the limit and starve later ones.
    .where((q) => {
      q.where((w) => w.whereNull('reminder_2d_sent_at').where('due_at', '<=', twoDays))
        .orWhere((w) => w.whereNull('reminder_7d_sent_at').where('due_at', '>', twoDays).where('due_at', '<=', sevenDays));
      q.orWhere((w) => w.whereNull('reminder_14d_sent_at').where('due_at', '>', sevenDays));
    })
    .orderBy('due_at').limit(REMINDER_LIMIT).select('id');
  let sent = 0;
  for (const { id } of candidates) {
    try {
      const done = await db.transaction(async (trx) => {
        // Re-read under a row lock: a double tick or a status change between the list and here sends nothing.
        const bid = await trx('bid_opportunities').where({ id }).forUpdate().first();
        const window = reminderDue(bid, now);
        if (!window) return false;
        // The due date is in the key: a changed date (PATCH clears the stamps) gets its own reminders.
        await alerts.raiseReopening(alerts.reminderSpec(bid, window, now), `bid-desk:remind:${bid.id}:${window}:${new Date(bid.due_at).toISOString()}`, trx);
        // Inside 2 days the 7-day reminder is moot: stamp both so it can never fire late. The 14-day reminder stamps
        // only itself (the 7-day window is still ahead).
        const stamps = window === '14d'
          ? { reminder_14d_sent_at: trx.fn.now() }
          : {
            reminder_2d_sent_at: window === '2d' ? trx.fn.now() : bid.reminder_2d_sent_at,
            reminder_7d_sent_at: bid.reminder_7d_sent_at || trx.fn.now(),
          };
        // updated_at is the version the operator's date save is fenced on; a reminder stamp is not an edit of the bid, so
        // it leaves it alone (an open page must not get a 409 because a reminder fired).
        await trx('bid_opportunities').where({ id }).update(stamps);
        return true;
      });
      if (done) sent += 1;
    } catch (err) {
      logger.error(`${LOG} reminder for bid ${id} failed: ${safeError(err)}`);
    }
  }
  sent += await sendDateReminders({ now });
  return sent;
}

/**
 * One reminder 2 days before the questions date and one 2 days before the job walk, each once for
 * the date it was computed for (the dates are in the keys; the route clears a stamp when its date changes). Admin bell
 * only. Returns the number rung.
 */
async function sendDateReminders({ now = new Date() } = {}) {
  const twoDays = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
  const window = (column, stamp) => (q) => q.whereNull(stamp).where(column, '>', now).where(column, '<=', twoDays);
  const candidates = await db('bid_opportunities')
    .where({ historical: false, needs_date_confirmation: false })
    .whereNot((q) => q.where({ trade_unclear: true, status: 'new' }))
    .whereRaw('source_active IS DISTINCT FROM false')
    .whereIn('status', ['new', 'bid'])
    // A questions date is typed (confirmed); a job-walk date needs the operator's confirmation.
    .where((q) => q.where(window('questions_due_at', 'questions_reminder_sent_at'))
      .orWhere((w) => w.where('job_walk_confirmed', true).where(window('job_walk_at', 'job_walk_reminder_sent_at'))))
    .orderBy('updated_at').limit(REMINDER_LIMIT).select('id');
  let sent = 0;
  for (const { id } of candidates) {
    try {
      const rung = await db.transaction(async (trx) => {
        const bid = await trx('bid_opportunities').where({ id }).forUpdate().first();
        const owed = datesDue(bid, now);
        const stamps = {};
        if (owed.includes('questions')) {
          await alerts.raiseReopening(alerts.questionsReminderSpec(bid, now), `bid-desk:remind-questions:${bid.id}:${new Date(bid.questions_due_at).toISOString()}`, trx);
          stamps.questions_reminder_sent_at = trx.fn.now();
        }
        if (owed.includes('job_walk')) {
          await alerts.raiseReopening(alerts.jobWalkReminderSpec(bid, now), `bid-desk:remind-jobwalk:${bid.id}:${new Date(bid.job_walk_at).toISOString()}`, trx);
          stamps.job_walk_reminder_sent_at = trx.fn.now();
        }
        if (!owed.length) return 0;
        await trx('bid_opportunities').where({ id }).update(stamps); // not an edit: updated_at stays (see above)
        return owed.length;
      });
      sent += rung;
    } catch (err) {
      logger.error(`${LOG} date reminder for bid ${id} failed: ${safeError(err)}`);
    }
  }
  return sent;
}

// ---------- bids that close themselves ----------

/**
 * A bid still marked 'new' whose due date passed with no decision closes as 'no_bid', with a
 * note saying so, and its bells close exactly as an operator's decision closes them (closeDoneAlerts). Each bid has its
 * own transaction: the row is locked and the rule is checked again on the locked row. Returns the number closed.
 */
async function closeLapsedBids({ now = new Date() } = {}) {
  const lapsedBefore = new Date(now.getTime() - LAPSED_AFTER_MS);
  const flaggedBefore = new Date(now.getTime() - LAPSED_FLAGGED_AFTER_MS);
  // The same rule as lapsedBid, so rows it would refuse cannot fill the limit.
  const candidates = await db('bid_opportunities')
    .where({ status: 'new' }).whereNull('submitted_at')
    .where((q) => q.whereNull('decision_note').orWhereRaw('decision_note NOT LIKE ?', [`${AUTO_CLOSE_NOTE}%`]))
    .where((q) => q.where((w) => w.where('needs_date_confirmation', false).where('due_at', '<', lapsedBefore))
      .orWhere('due_at', '<', flaggedBefore)
      .orWhere((w) => w.where('trade_unclear', true).whereNull('due_at').where('created_at', '<', new Date(now.getTime() - UNCLEAR_AFTER_MS))))
    .orderBy('due_at').limit(REMINDER_LIMIT).select('id');
  let closed = 0;
  for (const { id } of candidates) {
    try {
      const done = await db.transaction(async (trx) => {
        const before = await trx('bid_opportunities').where({ id }).forUpdate().first();
        if (!lapsedBid(before, now)) return false;
        const after = {
          ...before,
          status: 'no_bid',
          decision_note: `${AUTO_CLOSE_NOTE}: ${before.due_at ? `the due date (${shortDateET(before.due_at)}) passed` : '14 days passed'} with no decision.`,
        };
        // clock_timestamp(), not now(): the version the page fences a date save on must move.
        await trx('bid_opportunities').where({ id }).update({
          status: after.status, decision_note: after.decision_note, updated_at: trx.raw('clock_timestamp()'),
        });
        await closeDoneAlerts(trx, id, before, after);
        return true;
      });
      if (done) closed += 1;
    } catch (err) {
      logger.error(`${LOG} auto-close for bid ${id} failed: ${safeError(err)}`);
    }
  }
  if (closed) logger.info(`${LOG} ${closed} bid(s) closed by themselves`);
  return closed;
}

// ---------- backfill and manual ----------

/**
 * Files the last `days` days of mail as historical rows, oldest first. `dryRun` counts and writes nothing.
 * Never notifies. Safe to re-run: filed emails are skipped.
 */
async function backfillOne(rawEmail, { dryRun, previewThreads, result }) {
  const email = withProviderCheck(rawEmail);
  // The query lets Blue Book mail past Gmail's SPAM label; the same check as ingestEmail decides, so the dry run
  // never counts an email the real run would skip.
  if (isSpam(email)) return;
  const detected = await detectWithThread(email);
  const thread = email.gmail_thread_id;
  const previewJoin = dryRun && !detected.bid && THREAD_JOIN_REASONS.has(detected.reason) && thread && previewThreads.has(thread);
  if (!detected.bid && !previewJoin) return;
  result.matched += 1;
  if (dryRun) {
    if (thread) previewThreads.add(thread);
    return;
  }
  try {
    const outcome = await ingestEmail(email, { historical: true });
    if (outcome.created) result.created += 1;
    else if (outcome.bidId) result.attached += 1;
  } catch (err) {
    result.failed += 1;
    logger.error(`${LOG} backfill email ${email.id} failed: ${safeError(err)}`);
  }
}

/**
 * Files the last `days` of mail as history. It stops where the live intake starts: the stored cursor, or (before
 * the first tick) an hour back, and then writes that cursor so the first tick starts exactly where the backfill
 * stopped. Recent mail is therefore always filed live (with its bell), never as history.
 */
async function runBackfill({ days = BACKFILL_DAYS, dryRun = true, now = new Date() } = {}) {
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const stored = await readWatermark();
  // The live intake owns everything AFTER this (created_at, id) point; the backfill takes it and everything before.
  // The id matters: several rows can share one created_at, and the cursor may stop between them.
  const until = stored
    ? { at: stored.at, id: stored.id }
    : { at: new Date(now.getTime() - FIRST_RUN_LOOKBACK_MS).toISOString(), id: '00000000-0000-0000-0000-000000000000' };
  const result = { read: 0, matched: 0, created: 0, attached: 0, failed: 0 };
  // The dry run files nothing, so a later email that would join an earlier match by thread is counted here.
  const previewThreads = new Set();
  let cursor = { at: since.toISOString(), id: '00000000-0000-0000-0000-000000000000' };
  for (;;) {
    const rows = await db('emails')
      .whereRaw('(received_at, id) > (?::timestamptz, ?::uuid)', [cursor.at, cursor.id])
      .whereRaw('(created_at, id) <= (?::timestamptz, ?::uuid)', [until.at, until.id])
      .whereRaw(NOT_SPAM_SQL)
      .orderBy([{ column: 'received_at' }, { column: 'id' }])
      .limit(BACKFILL_BATCH)
      .select([...EMAIL_COLUMNS, db.raw('received_at::text AS cursor_at')]);
    if (!rows.length) break;
    for (const email of rows) {
      result.read += 1;
      cursor = { at: email.cursor_at, id: email.id };
      await backfillOne(email, { dryRun, previewThreads, result });
    }
    if (rows.length < BACKFILL_BATCH) break;
  }
  if (!dryRun && !stored) await writeWatermark(until);
  return result;
}

/** The operator marks one stored email as a bid. It joins the bid of its thread when there is one. */
async function markEmailAsBid(emailId) {
  const email = await db('emails').where({ id: emailId }).first(EMAIL_COLUMNS);
  if (!email) return { error: 'email_not_found' };
  const outcome = await ingestEmail(email, { manual: true });
  if (outcome.skipped === 'already_filed') {
    const link = await db('bid_opportunity_emails').where({ email_id: emailId }).first('bid_id');
    return { bidId: link?.bid_id, created: false, alreadyFiled: true };
  }
  return outcome;
}

module.exports = {
  ingestEmail, runBidDeskTick, sendDueReminders, sendDateReminders, closeLapsedBids, deliverOwedAlerts, deliverOwedBidAlert, runBackfill, markEmailAsBid, NOT_SPAM_SQL, BID_COLUMNS, BID_CHECKLIST_COLUMNS, columnsFor, EMAIL_COLUMNS, WATERMARK_KEY,
};
