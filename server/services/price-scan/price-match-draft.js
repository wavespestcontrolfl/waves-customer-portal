// Price-match draft service. Composes a Mark price-match email from proof-backed
// opportunities and stages it as a PENDING draft (no auto-send); an admin sends
// or dismisses it from /admin. The send target is the external SiteOne rep, so it
// only goes out on an explicit admin action — never from the model/cron loop.

const { randomUUID } = require('crypto');
const sendgrid = require('../sendgrid-mail');
const logger = require('../logger');
const { composeMarkEmail, lineFor, esc } = require('./mark-email');
const { parseMatches, MARK_ANYTIME_YEARLY } = require('./asks');
const { addETDaysAtWallClock } = require('../../utils/datetime-et');

// Mark Roczkowski, SiteOne rep. Overridable via env; defaults to the known
// address so the feature works without extra config.
const markEmail = () => process.env.MARK_EMAIL || 'mmroczkowski@siteone.com';
const fromEmail = () => process.env.SENDGRID_FROM_EMAIL || 'contact@wavespestcontrol.com';
const FROM_NAME = process.env.SENDGRID_FROM_NAME || 'Waves Pest Control';

// Owner copy (owner 2026-12-23: "i think now the email goes to me, put keep the mark email
// as an option and i reach out to mark"): when a draft is STAGED, the owner gets it as a
// real email, ready to forward. It does not go through the in-app digest, which would
// replace the email with a bell.
// Opt-in (PRICE_MATCH_NOTIFY_OWNER=true) so it stays inert in dev/tests and is a
// flag-flip in prod. Recipient defaults to the owner address (the SendGrid from).
const ownerNotifyEnabled = () => process.env.PRICE_MATCH_NOTIFY_OWNER === 'true';
const ownerNotifyEmail = () => process.env.PRICE_MATCH_OWNER_EMAIL || fromEmail();
const adminPortalUrl = () => (process.env.ADMIN_PORTAL_URL || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '');
// Bound the best-effort owner-copy send: SendGrid's fetch has no timeout and createDraft
// runs under the price-scan-weekly advisory lock, so a stalled request must not hold the
// lock/DB connection. It's a convenience email — timing out just skips it.
const OWNER_NOTIFY_TIMEOUT_MS = Number(process.env.PRICE_MATCH_NOTIFY_TIMEOUT_MS) || 8000;
const sameAddress = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// Resolve `promise` but reject if it hasn't settled within `ms`. Clears its timer so a
// fast resolve leaves no dangling handle.
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// A 'sending' claim older than this is considered stuck (crash between claim and
// finalize) and is safe to reclaim — comfortably longer than any real send, so we
// never reopen a claim while sendDraft is still mid-flight. Used as a timestamp
// threshold INSIDE the conditional UPDATEs so the stale check is atomic.
const STALE_CLAIM_MS = 10 * 60 * 1000;
const staleBefore = (nowMs) => new Date(nowMs - STALE_CLAIM_MS);

// HTTP status of a SendGrid send failure, used to tell a DEFINITE rejection (4xx —
// not accepted) from an AMBIGUOUS 5xx/network failure (maybe accepted). Prefers the
// structured err.status that sendOne/apiCall set; falls back to parsing the
// "SendGrid <status>: ..." message so a definite rejection is still classified even
// if a mailer throws a plain Error.
function sendFailureStatus(err) {
  if (err && Number.isInteger(err.status)) return err.status;
  const m = err && typeof err.message === 'string' && err.message.match(/SendGrid (\d{3})\b/);
  return m ? Number(m[1]) : null;
}
const isDefiniteRejection = (err) => {
  const s = sendFailureStatus(err);
  return s != null && s >= 400 && s < 500;
};

const DRAFTS_CHANGED = 'drafts_changed';

/** Takes waiting drafts off the page. Returns how many were still waiting. */
async function retireDrafts(conn, ids) {
  if (!ids.length) return 0;
  return conn('price_match_drafts').whereIn('id', ids).where({ status: 'pending' }).update({ status: 'superseded' });
}

// Compose + persist a PENDING draft from opportunities. Returns the row, or null
// when there's nothing proof-backed to ask Mark about (no empty drafts).
//   matches: see composeMarkEmail — each needs a competitor.source_url (proof).
//   opts.rest: smaller cheaper prices that are not asked about; opts.replaces: the ids of
//   the waiting drafts this one takes over from. One list is open at a time.
async function createDraft(db, matches, opts = {}) {
  const composed = composeMarkEmail(matches, opts);
  if (!composed) return null;
  const replaces = opts.replaces || [];
  const save = async (conn) => {
    // Sent or dismissed since the list was planned: nothing is saved, the caller plans again.
    if (await retireDrafts(conn, replaces) !== replaces.length) throw Object.assign(new Error('a waiting draft changed'), { code: DRAFTS_CHANGED });
    return insertDraft(conn, composed, opts);
  };
  const row = replaces.length ? await db.transaction(save) : await save(db);
  // Best-effort owner copy AFTER the draft is persisted — never let a notify
  // failure lose the draft (the draft is the source of truth; the email is a
  // convenience). notifyOwnerOfStagedDraft swallows its own errors.
  await notifyOwnerOfStagedDraft(row, composed, opts);
  return row;
}

async function insertDraft(conn, composed, opts) {
  const [row] = await conn('price_match_drafts')
    .insert({
      status: 'pending',
      recipient: opts.recipient || markEmail(),
      subject: composed.subject,
      html: composed.html,
      text_body: composed.text,
      // Persist ONLY the opportunities that made it into the email (proof-backed,
      // priced, positive savings) — never the raw input — so the admin review
      // snapshot matches exactly what will be sent (no proofless/no-savings rows
      // showing up in the review UI's proof links). Mirrors composed.includedCount.
      matches: JSON.stringify(composed.included || []),
      included_count: composed.includedCount,
      other_matches: JSON.stringify(opts.rest || []),
    })
    .returning('*');
  return row;
}

function yearly(match) {
  const line = lineFor(match);
  const worth = match.yearlySaving > 0 ? `, about $${Math.round(match.yearlySaving)} a year` : '';
  const side = (vendor, landed, size, firm) => `${vendor} $${landed.toFixed(2)}${size ? ` for ${size}` : ''}${firm ? '' : ' (shipping is an estimate)'}`;
  return `${line.product}: ${side('SiteOne', line.siteLanded, line.siteQty, true)}, ${side(line.compVendor, line.compLanded, line.compQty, line.shippingFirm)} delivered${worth}`;
}

// The owner's note above the ready-to-forward email: what each item is worth to us (never shown to the rep), the
// smaller ones that were left out, and what to do. Plain text lines.
function ownerNote(composed, { rest = [], note = [] }) {
  return [
    `Nothing was sent to SiteOne. Forward the email below to Mark, or send it from ${adminPortalUrl()}/admin/price-match.`,
    'Delete this note before you forward it.',
    'What each match is worth to us:',
    ...composed.included.map(yearly),
    ...(rest.length ? ['Also cheaper elsewhere, not in the email:', ...rest.map(yearly)] : []),
    ...(note.length ? ['', ...note] : []),
  ];
}

function logNotifyFailure(what, err) {
  // NEVER interpolate err.message: a SendGrid validation rejection echoes the
  // offending address (`SendGrid 400: ... does not match a verified Sender
  // Identity: <email>`), which would leak the owner/rep email into Railway logs
  // on this best-effort path. Log what it was plus a sanitized status/category.
  const status = sendFailureStatus(err);
  const reason = status != null
    ? `SendGrid ${status}`
    : (err && typeof err.message === 'string' && /timed out/.test(err.message))
      ? 'timed out'
      : 'send error';
  logger.warn(`[price-scan] owner draft-notify email failed (${what}): ${reason}`);
}

// Email the OWNER, never Mark, and never throw: a mailer outage must not fail a scan or a draft. No-op unless opted in.
async function emailOwner({ subject, html, text }, { what, rep, mailer = sendgrid }) {
  if (!ownerNotifyEnabled()) return;
  try {
    if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) return;
    const to = ownerNotifyEmail();
    // FAIL CLOSED: the owner-copy address must never resolve to the external rep. A
    // mis-set PRICE_MATCH_OWNER_EMAIL (or a from-address fallback) that equals the draft
    // recipient would otherwise auto-deliver the draft to Mark before any admin approval,
    // breaking the never-auto-send invariant. Skip rather than leak.
    if (sameAddress(to, rep) || sameAddress(to, markEmail())) {
      // Don't log the address itself — email addresses in logs are PII (repo rule).
      logger.warn(`[price-scan] owner draft-notify SKIPPED (${what}) — owner-copy address resolves to the rep; set a distinct PRICE_MATCH_OWNER_EMAIL`);
      return;
    }
    const sendPromise = mailer.sendOne({
      to, fromEmail: fromEmail(), fromName: FROM_NAME, subject, html, text,
      categories: ['price-match', 'price-match-owner-copy'],
      // PII: a SendGrid validation body echoes the address — suppress sendOne's raw-body
      // log on this best-effort path; the catch below logs only a sanitized status.
      suppressErrorLog: true,
    });
    // Swallow a LATE rejection (if the timeout already won the race) so it can't surface
    // as an unhandled rejection; the awaited race below still reports a prompt failure.
    sendPromise.catch(() => {});
    await withTimeout(sendPromise, OWNER_NOTIFY_TIMEOUT_MS, 'owner draft-notify');
  } catch (err) {
    logNotifyFailure(what, err);
  }
}

const noteBlock = (lines) => `<div style="padding:12px 16px;margin:0 0 4px 0;background:#FFFFFF;border-bottom:2px solid #1B2C5B;font-family:Inter,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1B2C5B;">${lines.map(esc).join('<br>')}</div>`;

// Email the owner a freshly STAGED draft: a short note, then the exact email for Mark.
// `opts.sendgrid` is injectable for tests.
async function notifyOwnerOfStagedDraft(row, composed, opts = {}) {
  const note = ownerNote(composed, opts);
  await emailOwner({
    subject: composed.subject, // Mark sees it when it is forwarded, so it says nothing about what an item is worth to us
    // composed.html is a full document: the note goes just inside <body>, never above the doctype.
    html: composed.html.replace(/<body[^>]*>/i, (body) => `${body}${noteBlock(note)}`),
    text: `${note.join('\n')}\n\n----\n\n${composed.text}`,
  }, { what: `draft ${row.id}`, rep: row.recipient, mailer: opts.sendgrid });
}

/** The Monday note on its own, for a week with nothing new to ask Mark. */
async function emailOwnerNote(note, opts = {}) {
  if (!note.length) return;
  const lines = [...note, '', `${adminPortalUrl()}/admin/price-match`];
  await emailOwner({
    subject: 'Price match: this week at SiteOne', html: `<!DOCTYPE html><html><body style="margin:0;background:#FFFFFF;">${noteBlock(lines)}</body></html>`, text: lines.join('\n'),
  }, { what: 'Monday note', mailer: opts.sendgrid });
}

// A line per draft. The email itself (html, text, matches) is read one draft at a time, by getDraft.
const LIST_COLUMNS = ['id', 'status', 'subject', 'included_count', 'created_at', 'sent_at', 'dismissed_at'];

// status may be a single value or an array (e.g. the 'active' view shows pending
// AND sending so a stuck claim is never hidden). Falsy status -> all. Newest first, by id: ids rise with
// creation and never tie, so `before` (the id of the last line read) starts the next page exactly.
async function listDrafts(db, { status = 'pending', limit = 50, before } = {}) {
  const q = db('price_match_drafts').select(LIST_COLUMNS).orderBy('id', 'desc').limit(limit);
  if (Array.isArray(status)) q.whereIn('status', status);
  else if (status) q.where({ status });
  if (before) q.where('id', '<', before);
  return q;
}

async function getDraft(db, id) {
  return db('price_match_drafts').where({ id }).first();
}

// Mark is asked at most once in MARK_WAIT_DAYS, unless one item is worth MARK_ANYTIME_YEARLY a year (owner plan
// 2026-12-23). The owner can always forward their own copy. Returns the last send when it is too soon, else null.
const MARK_WAIT_DAYS = 30;
async function tooSoonToAskMark(db, id, now = new Date()) {
  const draft = await getDraft(db, id);
  if (!draft || draft.status !== 'pending') return null; // the claim below answers these
  if (parseMatches(draft.matches).some((m) => m.yearlySaving >= MARK_ANYTIME_YEARLY)) return null;
  // One read of all: a send can finish while this one asks. One that never finished, or was cleared by hand after it was
  // tried, may have reached Mark too.
  const since = addETDaysAtWallClock(now, -MARK_WAIT_DAYS);
  const asked = (await db('price_match_drafts').whereIn('status', ['sent', 'sending', 'dismissed']))
    .map((d) => d.sent_at || d.send_attempted_at || (d.status === 'sending' && d.claimed_at)).filter((at) => at && new Date(at) > since);
  return asked.sort((a, b) => new Date(b) - new Date(a))[0] || null;
}

// Pre-flight: don't CLAIM a draft we definitely can't send. sendgrid.sendOne
// throws before any network call when SENDGRID_API_KEY is missing; claiming
// first would strand the draft in 'sending' until stale recovery, and each
// retry would re-stick it. (Ambiguous transport failures AFTER the claim stay
// claimed — a timeout isn't proof the email wasn't accepted.)
async function cannotSend(db, id, mailer) {
  if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) return { ok: false, reason: 'not_configured' };
  const lastSentAt = await tooSoonToAskMark(db, id);
  return lastSentAt ? { ok: false, reason: 'too_soon', lastSentAt } : null;
}

// Takes a pending draft for sending. One claim at a time, so two drafts cannot both pass the month's limit.
async function claimDraft(db, id, { mailer, token }) {
  return db.transaction(async (trx) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('price_match_send'))");
    const refusal = await cannotSend(trx, id, mailer);
    if (refusal) return { refusal };
    const [draft] = await trx('price_match_drafts')
      .where({ id, status: 'pending' })
      .update({ status: 'sending', claimed_at: db.fn.now(), claim_token: token })
      .returning('*');
    if (draft) return { draft };
    const existing = await getDraft(trx, id);
    return { refusal: { ok: false, reason: existing ? `already_${existing.status}` : 'not_found' } };
  });
}

// Send a PENDING draft to its recipient (Mark). Concurrency-safe: atomically
// CLAIMS the draft (pending -> sending) before sending, so two concurrent approve
// clicks can't both call sendOne; the loser matches zero rows and gets a conflict.
// A send failure releases the claim back to pending so it stays retryable.
// Returns { ok, draft?, messageId?, reason? }. sendgrid is injectable for tests.
async function sendDraft(db, id, { actor } = {}, deps = {}) {
  const mailer = deps.sendgrid || sendgrid;
  // Unique per-claim token: the finalize update matches it, so a STALE send that
  // returns after the draft was reset + re-claimed can't finalize the newer claim.
  const token = deps.token || randomUUID();

  const { draft, refusal } = await claimDraft(db, id, { mailer, token });
  if (refusal) return refusal;

  // Durably record that a send is being ATTEMPTED against this claim BEFORE calling
  // SendGrid. Once this stamp is set the email may have gone out, so resetStuckDraft
  // will NOT reopen the row for a resend (that's how we avoid a duplicate external
  // email when the finalize write later fails). If THIS write fails we have not sent
  // yet, so bail without sending — the row is still attempt-unstamped and a later
  // stale reset can safely recover it.
  let stamped;
  try {
    stamped = await db('price_match_drafts')
      .where({ id, status: 'sending', claim_token: token })
      .update({ send_attempted_at: db.fn.now() })
      .returning('*');
  } catch (markErr) {
    return { ok: false, reason: 'send_attempt_unrecorded' };
  }
  // This is also a RE-CHECK that we still own the claim immediately before the
  // external send: if the worker paused and the row was reset/dismissed/re-claimed
  // in the meantime, the WHERE (claim_token) matches 0 rows. We no longer own this
  // send — abort BEFORE sendOne, or we'd email a dismissed draft or duplicate a
  // re-claimed one. (The current owner, if any, will send under its own claim.)
  if (!stamped.length) {
    return { ok: false, reason: 'claim_lost' };
  }

  let res;
  try {
    res = await mailer.sendOne({
      to: draft.recipient,
      fromEmail: fromEmail(),
      fromName: FROM_NAME,
      subject: draft.subject,
      html: draft.html,
      text: draft.text_body,
      categories: ['price-match'],
    });
  } catch (err) {
    // A 4xx from SendGrid means the request was RECEIVED and REJECTED (bad
    // sender/recipient, auth, validation) — the email was definitively NOT
    // accepted, so it's safe to RELEASE the claim back to pending and clear the
    // attempt stamp so the draft stays retryable (otherwise the send_attempted_at
    // guard would strand a clearly-failed send forever, recoverable only by DB
    // surgery). The release is claim-scoped, so it never touches a row we no
    // longer own.
    if (isDefiniteRejection(err)) {
      await db('price_match_drafts')
        .where({ id, status: 'sending', claim_token: token })
        .update({ status: 'pending', claimed_at: null, claim_token: null, send_attempted_at: null });
      return { ok: false, reason: 'rejected', status: sendFailureStatus(err) };
    }
    // Any other failure (5xx, or a network error/timeout with no status) is
    // AMBIGUOUS — SendGrid may have accepted the email — so do NOT reopen the
    // claim: an immediate retry could email the external rep twice. Leave it
    // 'sending' with send_attempted_at set; resetStuckDraft won't auto-resend it,
    // and an admin reconciles against SendGrid (then dismisses) if it's stuck.
    throw err;
  }

  // The email WAS sent. From here on a DB problem must NEVER surface as a normal
  // error: the route would 500, the draft would sit in 'sending', and after the
  // stale window an admin could reset + RE-SEND — a second identical price-match
  // email to the external rep. So a finalize that THROWS collapses to the same
  // reconcile result as a finalize that touches zero rows: report the send
  // happened, leave the row as-is, and let a human verify status vs. SendGrid
  // before any retry (the route logs reconcile as an error).
  let updated;
  try {
    updated = await db('price_match_drafts')
      .where({ id, status: 'sending', claim_token: token })
      .update({
        status: 'sent',
        sent_at: db.fn.now(),
        sent_by: actor || null,
        message_id: (res && res.messageId) || null,
      })
      .returning('*');
  } catch (finalizeErr) {
    return { ok: true, reconcile: true, messageId: res && res.messageId };
  }
  // Zero rows: our claim was reset/superseded by a newer claim, or a crash —
  // surface reconcile rather than silently reporting success OR overwriting the
  // newer claim.
  if (!updated.length) {
    return { ok: true, reconcile: true, messageId: res && res.messageId };
  }
  return { ok: true, draft: updated[0], messageId: res && res.messageId };
}

// Dismiss via ATOMIC conditional updates (the predicate lives in the WHERE, not a
// read-then-update, so a concurrent send-claim can't slip in between). Pending
// dismisses freely; a 'sending' row only if its claim is STALE — never yank a
// draft a send may still be mid-flight on.
async function dismissDraft(db, id, { actor, nowMs = Date.now() } = {}) {
  const set = { status: 'dismissed', dismissed_at: db.fn.now(), sent_by: actor || null };
  const [pending] = await db('price_match_drafts').where({ id, status: 'pending' }).update(set).returning('*');
  if (pending) return pending;
  const [stale] = await db('price_match_drafts')
    .where({ id, status: 'sending' })
    .where('claimed_at', '<', staleBefore(nowMs))
    .update({ ...set, claim_token: null })
    .returning('*');
  return stale || null;
}

// Recover a draft STUCK in 'sending' because it was claimed but the process died
// BEFORE the send was attempted: reset it to pending so it can be re-reviewed/sent.
// Two guards live IN the UPDATE so neither a fresh claim nor a sent-but-unfinalized
// row is ever reopened:
//   - claimed_at < staleBefore  — never touch a fresh in-flight claim.
//   - send_attempted_at IS NULL — never reopen a row whose send was attempted; the
//     email may already have reached Mark, so reopening it would risk a DUPLICATE
//     external send. Those stay 'sending' for manual reconcile (verify in SendGrid,
//     then dismiss) rather than auto-resend.
async function resetStuckDraft(db, id, { nowMs = Date.now() } = {}) {
  const [row] = await db('price_match_drafts')
    .where({ id, status: 'sending' })
    .where('claimed_at', '<', staleBefore(nowMs))
    .whereNull('send_attempted_at')
    .update({ status: 'pending', claimed_at: null, claim_token: null })
    .returning('*');
  return row || null;
}

module.exports = {
  createDraft, emailOwnerNote, retireDrafts, DRAFTS_CHANGED, listDrafts, getDraft, sendDraft, dismissDraft, resetStuckDraft, markEmail,
};
