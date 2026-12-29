const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const gmailClient = require('../services/email/gmail-client');
const { syncEmails } = require('../services/email/email-sync');
const { classifyEmail } = require('../services/email/email-classifier');
const { executeAutoAction } = require('../services/email/email-actions');
const { mergePreservedDigestMeta } = require('../services/email/regulatory-email-rules');
const { unblockSender, manualBlockSender } = require('../services/email/spam-blocker');
const { sendEmailMessage, hasVisibleSignatureContent } = require('../services/email/send-message');
const { withLikes, likeEmail } = require('../services/email/email-like');
const { copyRecipients } = require('../services/email/copy-recipients');
const { receiveFile, storeFile, chosenFiles } = require('../services/email/email-files');
const { applyListSearch } = require('../services/list-search-sql');
const { cleanSearchInput } = require('../../shared/search-query.cjs');
const { emailSearchWords } = require('../services/email/email-search-words');
const { hasLabelSql, NOT_A_DRAFT_SQL } = require('../services/email/label-sql');
const { unansweredIds, WAIT_DAYS } = require('../services/email/no-reply');
const { DRAFT_READY_SQL, readyDraft } = require('../services/email/agent-drafts');
const logger = require('../services/logger');
const { publicPortalUrl } = require('../utils/portal-url');
const { parseETDateTime, etParts, etDateString, etWallClockOccurrences, startOfETDay, addETDays } = require('../utils/datetime-et');
const { countProcessedInvoices } = require('../services/email/invoice-outcome');
const {
  createStaffOAuthState,
  withClaimedStaffOAuthState,
} = require('../services/staff-oauth-state');

const MAX_PAGE_LIMIT = 200;
// The Vendor view: the classifier's two vendor classes plus 'vendor', the
// known-vendor-domain class email-sync stores at insert, which stays until
// (or if) the background classifier replaces it.
const VENDOR_CLASSES = ['vendor', 'vendor_invoice', 'vendor_communication'];
// The list filters that ask for mail by label.
const LABEL_FILTERS = {
  vendor: VENDOR_CLASSES, leads: ['lead_inquiry'], invoices: ['vendor_invoice'], customer: ['customer_request', 'scheduling'], complaints: ['complaint'],
};
// Owner ruling 2026-12-01 ("build all"): Business & Billing view surfaces
// vendor, invoice, and government/regulatory notices without GitHub CI noise,
// spam, or marketing newsletters.
const BUSINESS_BILLING_CLASSES = ['vendor', 'vendor_invoice', 'vendor_communication', 'regulatory'];

function applyBusinessBillingFilter(query) {
  let q = query.whereIn('classification', BUSINESS_BILLING_CLASSES);
  if (typeof q.whereRaw === 'function') {
    q = q.whereRaw("LOWER(COALESCE(from_address, '')) !~ '@github\\.com([>\\s]|$)'");
  }
  return q;
}
// One view of the list: `category`, or read and unread mail. Spam Hold is a list of its own.
function applyView(query, { category, is_read: isRead }) {
  if (category === 'unread') return query.where('is_read', false);
  if (category === 'starred') return query.where('is_starred', true);
  if (category === 'business') return applyBusinessBillingFilter(query);
  if (Object.hasOwn(LABEL_FILTERS, category)) return query.whereIn('classification', LABEL_FILTERS[category]);
  if (category !== 'quarantine' && ['true', 'false'].includes(isRead)) return query.where('is_read', isRead === 'true');
  return query;
}
// A snoozed email is out of the inbox until its time, then on top of it. No job runs: the list reads the time.
// Archived mail in it is sent mail with no answer: it stands where its wait ended.
const SNOOZED_SQL = 'COALESCE(emails.snoozed_until > now(), false)';
const INBOX_ORDER_SQL = `${SNOOZED_SQL}, GREATEST(emails.received_at, emails.snoozed_until, CASE WHEN emails.is_archived THEN emails.received_at + interval '${WAIT_DAYS} days' END) DESC`;
function snoozeView({ inInbox, narrowed, snoozed }) {
  // What waits, the next to come back first.
  if (snoozed) return { where: SNOOZED_SQL, order: 'emails.snoozed_until, emails.received_at DESC' };
  if (!inInbox) return { order: 'emails.received_at DESC' };
  // Words find a snoozed email too, as in Gmail.
  return { where: narrowed ? null : `NOT ${SNOOZED_SQL}`, order: INBOX_ORDER_SQL };
}
// The states typed in the search. Important is Gmail's own mark, kept in step by the mail sync.
function applyTypedStates(query, { unread, starred, important, sent }) {
  if (unread) query.where('is_read', false);
  if (starred) query.where('is_starred', true);
  if (important) query.whereRaw(hasLabelSql('IMPORTANT'));
  if (sent) query.whereRaw(hasLabelSql('SENT'));
  return query;
}
// Who, what file and when, as typed: "from richard", "cc sam", "has attachment", "last week". A website form comes from our
// own address and carries the customer as reply-to, so "from" reads that too.
const FIELD_COLUMNS = {
  from: ['emails.from_name', 'emails.from_address', 'emails.reply_to'], to: ['emails.to_address'], cc: ['emails.cc_address'], subject: ['emails.subject'],
};
function applyTypedFields(query, { fields, hasFile, since, until }) {
  for (const [field, words] of Object.entries(fields)) query = applyListSearch(query, words, { textExprs: FIELD_COLUMNS[field] });
  if (hasFile) query.where('emails.has_attachments', true);
  if (since) query.where('emails.received_at', '>=', startOfETDay(since));
  if (until) query.where('emails.received_at', '<', startOfETDay(addETDays(startOfETDay(until), 1)));
  return query;
}
// Which mail a request reads: Spam Hold, all mail, the archive or the inbox. A search reads all mail, as Gmail does: archived
// and sent too, but no spam, trash or held mail. "Unread" and "snoozed" stay in the inbox: put-away newsletters are unread
// by the hundred.
// Mail the portal itself trashed keeps its old labels until the next sync.
const ALL_MAIL_SQL = `NOT ${hasLabelSql('SPAM', 'TRASH')} AND NOT (COALESCE(emails.auto_action, '') = ANY (?))
  AND NOT (emails.is_archived AND COALESCE(emails.auto_action, '') ~ 'trash(ed|ing)')`;
function listScope({ category, is_archived: isArchived, is_read: isRead, search }, typed) {
  if (category === 'quarantine') return 'held';
  if (typed.archived || isArchived === 'true') return 'archive';
  const asksForInbox = [category, isArchived, isRead, typed.unread, typed.snoozed].some(Boolean);
  return !asksForInbox && cleanSearchInput(search) ? 'all' : 'inbox';
}
function applyScope(query, scope, { narrowed, waiting }) {
  if (scope === 'held') return query.whereIn('auto_action', SPAM_HOLD_ACTIONS);
  if (scope === 'all') return query.whereRaw(ALL_MAIL_SQL, [SPAM_HOLD_ACTIONS]);
  query.where((mail) => mail.where('is_archived', scope === 'archive').orWhereIn('emails.id', waiting));
  return scope === 'archive' && !narrowed ? query.whereRaw(PUT_AWAY_SQL) : query;
}
// A word that stands for several labels: "customer" is scheduling mail too, and "billing" is the Business & Billing view.
const inClasses = (classes) => `emails.classification IN (${classes.map((name) => `'${name}'`).join(', ')})`;
const LABEL_GROUP_SEARCH_SQL = `CASE lower(btrim(?::text, '%'))
  WHEN 'customer' THEN ${inClasses(LABEL_FILTERS.customer)} WHEN 'customers' THEN ${inClasses(LABEL_FILTERS.customer)}
  WHEN 'billing' THEN ${inClasses(BUSINESS_BILLING_CLASSES)} AND LOWER(COALESCE(emails.from_address, '')) !~ '@github\\.com([>\\s]|$)'
  ELSE false END`;
// Spam Hold: mail held for the 8 PM sweep, and mail whose hold or release did not
// finish. Staff must be able to find both.
const SPAM_HOLD_ACTIONS = ['spam_quarantined', 'spam_quarantine_ambiguous', 'spam_reclass_retry'];
// Sent, spam and trashed mail is archived too. The Archived list shows only what was put away;
// a search there still finds the rest. Mail from our mailbox to itself (a website form) came in, so it counts.
const PUT_AWAY_SQL = `NOT ${hasLabelSql('SPAM', 'TRASH')}
  AND (NOT ${hasLabelSql('SENT')} OR lower(from_address) = ANY (regexp_split_to_array(lower(to_address), '[\\s<>,;"()]+')))`;
// A whole word of the mail's label ("invoice", "leads", "complaints") finds that mail.
const LABEL_SEARCH_SQL = "regexp_replace(lower(btrim(?::text, '%')), 's$', '') = ANY (string_to_array(COALESCE(emails.classification, ''), '_'))";
// HTML-only mail has no text part: a search word is found between the tags, not inside a tag or a style rule.
// Our own replies start with plain words, so the start and the end of the mail count as edges too.
// Inbox mail and our own replies only, since the whole archive takes far too long. The cheap checks stand first.
const SEARCH_WORD_REGEX_SQL = "regexp_replace(regexp_replace(?::text, '^%|%$', '', 'g'), '([.+*\\?()[\\]{}|^$])', '\\\\\\1', 'g')";
const HTML_WORDS_SQL = `(COALESCE(emails.body_text, '') = '' AND (NOT emails.is_archived OR ${hasLabelSql('SENT')})
  AND emails.body_html ~* ('(^|>)[^<]*' || ${SEARCH_WORD_REGEX_SQL} || '[^<]*($|<(\\?!/style))'))`;
// Read on its own so it can use emails_body_text_trgm_idx: beside the other checks every message would be opened.
const BODY_TEXT_SQL = 'emails.id IN (SELECT found.id FROM emails found WHERE found.body_text ILIKE ?)';
const FILE_NAME_SQL = 'EXISTS (SELECT 1 FROM email_attachments file WHERE file.email_id = emails.id AND file.filename ILIKE ?)';
const LIST_COLUMNS = ['id', 'gmail_id', 'gmail_thread_id', 'from_address', 'from_name', 'to_address', 'cc_address',
  'reply_to', 'subject', 'snippet', 'has_attachments', 'received_at', 'is_read', 'is_starred',
  'is_archived', 'classification', 'extracted_data', 'customer_id', 'auto_action', 'expense_id', 'label_ids', 'draft_office_note', 'snoozed_until'];
// One read gives the page and the count: a search reads every message, so it must not run twice.
async function readListPage(query, { offset, limit, order, waiting }) {
  const rows = await query.clone()
    .orderByRaw(order)
    .offset(offset)
    .limit(limit)
    .select([...LIST_COLUMNS, db.raw(`${DRAFT_READY_SQL} AS draft_ready`), db.raw('count(*) OVER ()::int AS total')]);
  if (!rows.length && offset) {
    // Past the last page no row carries the count, and the pager needs it to lead back.
    const [{ count }] = await query.count('* as count');
    return { emails: [], total: parseInt(count) };
  }
  const files = await attachmentNames(rows);
  return {
    emails: rows.map(({ total, ...email }) => ({ ...email, attachment_names: files.get(email.id) || [], ...(waiting.includes(email.id) && { no_reply: true }) })),
    total: rows[0]?.total || 0,
  };
}
// The file names each row of the list shows, read once for the whole page.
async function attachmentNames(rows) {
  const ids = rows.filter((row) => row.has_attachments).map((row) => row.id);
  const names = new Map();
  if (!ids.length) return names;
  const files = await db('email_attachments').whereIn('email_id', ids).whereNotNull('filename')
    .orderBy(['created_at', 'filename']).select('email_id', 'filename');
  for (const { email_id: id, filename } of files) names.set(id, [...(names.get(id) || []), filename]);
  return names;
}
// "Today" is the Eastern day: the server runs in UTC, where local midnight
// is 8 PM (EDT) or 7 PM (EST) the evening before.
const etMidnight = () => parseETDateTime(`${etDateString()}T00:00:00`);
const GMAIL_OAUTH_STATE_PREFIX = 'gmail.oauth_state:';
const GMAIL_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

// Gate everything except Google's OAuth callback.
// /oauth/callback is hit by Google's redirect (no Authorization header possible)
// All other routes require admin auth.
// Named (not inline) so the public-route allowlist scanner can recognise it
// as an auth guard — see server/config/route-auth-guards.json, which also
// records the /oauth/callback exemption.
const OAUTH_PUBLIC_PATHS = new Set(['/oauth/callback']);
function adminAuthenticateExceptOauthCallback(req, res, next) {
  // GET only, matching the registry's exempts entry — Google's redirect is a
  // GET; any other method (or a future sibling route) stays behind admin auth.
  if (req.method === 'GET' && OAUTH_PUBLIC_PATHS.has(req.path)) return next();
  return adminAuthenticate(req, res, (err) => {
    if (err) return next(err);
    return requireAdmin(req, res, next);
  });
}
router.use(adminAuthenticateExceptOauthCallback);

// ============================================
// OAuth flow
// ============================================

async function createOauthState(technician, staffToken) {
  return createStaffOAuthState({
    prefix: GMAIL_OAUTH_STATE_PREFIX,
    technician,
    staffToken,
    ttlMs: GMAIL_OAUTH_STATE_TTL_MS,
    description: 'Gmail OAuth one-time state',
  });
}

// GET /oauth/auth-url — create signed OAuth URL for an authenticated admin
router.get('/oauth/auth-url', async (req, res) => {
  try {
    const state = await createOauthState(req.technician, req.staffToken);
    res.json({ url: gmailClient.getAuthUrl(state) });
  } catch (err) {
    logger.error(`[email] OAuth start error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /oauth/start — authenticated redirect fallback for non-SPA callers
router.get('/oauth/start', async (req, res) => {
  try {
    const state = await createOauthState(req.technician, req.staffToken);
    res.redirect(gmailClient.getAuthUrl(state));
  } catch (err) {
    logger.error(`[email] OAuth start error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /oauth/callback — handle Google callback (public).
// Never echo query params or error messages as text/html on the portal origin
// (reflected-XSS vector where admin tokens live in localStorage). Log detail
// server-side and always bounce back to the SPA with a generic outcome flag.
router.get('/oauth/callback', async (req, res) => {
  const emailUrl = (outcome) => (
    outcome
      ? `${publicPortalUrl()}/admin/email?gmailOAuth=${outcome}`
      : `${publicPortalUrl()}/admin/email`
  );
  try {
    const { code, state, error, error_description } = req.query;
    if (error) {
      logger.warn(`[email] Gmail OAuth denied: ${String(error_description || error).slice(0, 200)}`);
      return res.redirect(emailUrl('error'));
    }
    if (!code || !state) {
      logger.warn('[email] Gmail OAuth callback missing authorization code or state');
      return res.redirect(emailUrl('error'));
    }

    await withClaimedStaffOAuthState({
      prefix: GMAIL_OAUTH_STATE_PREFIX,
      rawState: String(state),
      callback: () => gmailClient.handleCallback(code),
    });
    logger.info('[email] Gmail OAuth connected successfully');

    // Trigger initial sync in the background
    syncEmails().then(result => {
      logger.info(`[email] Initial sync complete: ${result.newEmails} emails`);
    }).catch(err => {
      logger.error(`[email] Initial sync failed: ${err.message}`);
    });

    // Redirect to the email page
    return res.redirect(emailUrl());
  } catch (err) {
    logger.error(`[email] OAuth callback error: ${err.message}`);
    return res.redirect(emailUrl('error'));
  }
});

// GET /oauth/status — check connection
router.get('/oauth/status', async (req, res) => {
  try {
    const connected = await gmailClient.isConnected();
    const state = await db('email_sync_state').first();
    res.json({
      connected,
      address: gmailClient.ownAddress(),
      lastSync: state?.last_sync_at,
      emailsSynced: state?.emails_synced || 0,
      lastError: state?.errors,
    });
  } catch (err) {
    res.json({ connected: false, error: err.message });
  }
});

// ============================================
// Inbox
// ============================================

// GET /inbox — list emails with filters
router.get('/inbox', async (req, res) => {
  try {
    const { category, is_read, is_archived, page = 1, limit = 50 } = req.query;
    const typed = emailSearchWords(req.query.search, etDateString());
    const search = typed.text;
    const scope = listScope(req.query, typed);
    const parsedLimit = Math.min(Math.max(parseInt(limit) || 50, 1), MAX_PAGE_LIMIT);
    const parsedPage = Math.max(parseInt(page) || 1, 1);
    const offset = (parsedPage - 1) * parsedLimit;

    // The plain inbox also holds sent mail nobody has answered.
    const plain = ![category, is_read, is_archived, req.query.search].some(Boolean);
    const waiting = plain ? await unansweredIds(db) : [];
    let query = applyScope(db('emails').whereRaw(NOT_A_DRAFT_SQL), scope, { narrowed: typed.narrowed, waiting });
    query = applyView(query, { category, is_read });
    query = applyTypedFields(applyTypedStates(query, typed), typed);
    const snooze = snoozeView({ inInbox: scope === 'inbox', narrowed: typed.narrowed, snoozed: typed.snoozed });
    if (snooze.where) query = query.whereRaw(snooze.where);
    if (search) {
      query = applyListSearch(query, search, {
        textExprs: ['emails.subject', 'emails.from_name', 'emails.from_address', 'emails.to_address', 'emails.cc_address', 'emails.bcc_address', 'emails.reply_to', 'emails.snippet'],
        unitExistsSqls: [LABEL_SEARCH_SQL, LABEL_GROUP_SEARCH_SQL, BODY_TEXT_SQL, FILE_NAME_SQL, HTML_WORDS_SQL],
      });
    }

    const { emails, total } = await readListPage(query, { offset, limit: parsedLimit, order: snooze.order, waiting });

    res.json({ emails, total, page: parsedPage, limit: parsedLimit });
  } catch (err) {
    logger.error(`[email] Inbox error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /thread/:threadId — all emails in a thread
router.get('/thread/:threadId', async (req, res) => {
  try {
    const emails = await db('emails')
      .where('gmail_thread_id', req.params.threadId)
      .whereRaw(NOT_A_DRAFT_SQL)
      .orderBy('received_at', 'asc');

    // Get attachments for all emails in thread
    const emailIds = emails.map(e => e.id);
    const attachments = emailIds.length > 0
      ? await db('email_attachments').whereIn('email_id', emailIds)
      : [];

    const emailsWithAttachments = emails.map(e => ({
      ...e,
      attachments: attachments.filter(a => a.email_id === e.id),
    }));

    res.json({ thread: withLikes(emailsWithAttachments) });
  } catch (err) {
    logger.error(`[email] Thread error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Gmail is the source of truth for read, star, archive and trash: the sync
// copies its labels back onto the row. Each action therefore asks Gmail
// first and changes the row only after Gmail accepts, so a refused action
// answers 502 instead of a success the next sync would quietly reverse.
// A message Gmail no longer has (404, as email-sync treats it) has nothing
// left to disagree with, so the portal change stands.
const gmailMessageGone = (err) => err?.code === 404 || err?.response?.status === 404;
const GMAIL_REFUSED = 'Gmail did not accept the change. Try again.';
async function applyInGmail(change) {
  try {
    await change();
    return true;
  } catch (err) {
    if (gmailMessageGone(err)) return true;
    logger.warn(`[email] Gmail label change failed: ${err.message}`);
    return false;
  }
}

// GET /message/:id — full email with body
router.get('/message/:id', async (req, res) => {
  try {
    const email = await db('emails').where('id', req.params.id).whereRaw(NOT_A_DRAFT_SQL).first('emails.*', db.raw(`${DRAFT_READY_SQL} AS draft_ready`));
    if (!email) return res.status(404).json({ error: 'Email not found' });

    const attachments = await db('email_attachments').where('email_id', email.id);

    // Mark as read, Gmail first (see applyInGmail). A refusal still opens
    // the email: it is answered unread, and the client's read toggle then
    // retries with visible feedback.
    let isRead = email.is_read;
    if (!email.is_read) {
      isRead = await applyInGmail(() => gmailClient.modifyLabels(email.gmail_id, [], ['UNREAD']));
      if (isRead) await db('emails').where('id', email.id).update({ is_read: true });
    }

    // Reopened by its address, a reminder still offers Dismiss.
    const noReply = email.is_archived && (await unansweredIds(db, email.id)).length > 0;
    res.json({ ...email, is_read: isRead, attachments, no_reply: noReply });
  } catch (err) {
    logger.error(`[email] Message error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

const EMAIL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// POST /message/:id/like — sends the sender a thumbs-up as a Gmail reaction (services/email/email-like.js)
router.post('/message/:id/like', async (req, res) => {
  try {
    if (!EMAIL_UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Email not found' });
    const { status, json } = await likeEmail(db, req.params.id, { id: req.technicianId, name: req.technician?.name });
    res.status(status).json(json);
  } catch (err) {
    logger.error(`[email] like failed (${err.code || err.name || 'error'})`);
    res.status(500).json({ error: 'The like was not sent. Try again.' });
  }
});

// GET /message/:id/attachment/:attachmentId — download attachment
router.get('/message/:id/attachment/:attachmentId', async (req, res) => {
  try {
    if (!EMAIL_UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Email not found' });
    const email = await db('emails').where('id', req.params.id).first();
    if (!email) return res.status(404).json({ error: 'Email not found' });

    const att = await db('email_attachments')
      .where({ email_id: email.id, gmail_attachment_id: req.params.attachmentId })
      .first();
    if (!att) return res.status(404).json({ error: 'Attachment not found' });

    const data = await gmailClient.getAttachment(email.gmail_id, req.params.attachmentId);
    const safeName = (att.filename || 'attachment').replace(/[\x00-\x1f\x7f"\\/]/g, '_');
    // Log internal ids only — staff name/email and the filename are PII and
    // stay out of application logs (the id resolves the record when needed).
    logger.info(`[email] Attachment downloaded: actor=${req.technicianId || 'unknown'} email=${email.id} attachment=${req.params.attachmentId}`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.attachment(safeName);
    res.setHeader('Content-Type', att.mime_type || 'application/octet-stream');
    res.send(data);
  } catch (err) {
    const tag = String(err?.code || err?.name || 'Error').slice(0, 40);
    logger.error(`[email] Attachment download failed (${tag})`);
    res.status(500).json({ error: 'Could not download attachment.' });
  }
});

// GET /message/:id/pictures — the pictures inside an email, and the ones attached to it.
router.get('/message/:id/pictures', async (req, res) => {
  try {
    if (!EMAIL_UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Email not found' });
    const email = await db('emails').where('id', req.params.id).whereRaw(NOT_A_DRAFT_SQL).first('gmail_id');
    if (!email) return res.status(404).json({ error: 'Email not found' });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await require('../services/email/email-pictures').loadPictures(email.gmail_id, gmailClient));
  } catch (err) {
    logger.error(`[email] Pictures not loaded (${String(err?.code || err?.name || 'Error').slice(0, 40)})`);
    res.status(502).json({ error: 'Could not load the pictures.' });
  }
});

// ============================================
// Actions
// ============================================

router.post('/message/:id/read', async (req, res) => {
  try {
    const email = await db('emails').where('id', req.params.id).first();
    if (!email) return res.status(404).json({ error: 'Not found' });
    const hasExplicit = typeof req.body?.is_read === 'boolean';
    const newRead = hasExplicit ? req.body.is_read : !email.is_read;
    if (hasExplicit && Boolean(email.is_read) === newRead) {
      return res.json({ is_read: newRead });
    }
    const applied = await applyInGmail(() => (newRead
      ? gmailClient.modifyLabels(email.gmail_id, [], ['UNREAD'])
      : gmailClient.modifyLabels(email.gmail_id, ['UNREAD'], [])));
    if (!applied) return res.status(502).json({ error: GMAIL_REFUSED });
    await db('emails').where('id', req.params.id).update({ is_read: newRead });
    res.json({ is_read: newRead });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/message/:id/archive', async (req, res) => {
  try {
    const email = await db('emails').where('id', req.params.id).first();
    if (!email) return res.status(404).json({ error: 'Not found' });
    if (!(await applyInGmail(() => gmailClient.archiveMessage(email.gmail_id)))) return res.status(502).json({ error: GMAIL_REFUSED });
    await db('emails').where('id', req.params.id).update({ is_archived: true });
    res.json({ archived: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/message/:id/star', async (req, res) => {
  try {
    const email = await db('emails').where('id', req.params.id).first();
    if (!email) return res.status(404).json({ error: 'Not found' });
    const newStarred = !email.is_starred;
    const applied = await applyInGmail(() => (newStarred
      ? gmailClient.modifyLabels(email.gmail_id, ['STARRED'], [])
      : gmailClient.modifyLabels(email.gmail_id, [], ['STARRED'])));
    if (!applied) return res.status(502).json({ error: GMAIL_REFUSED });
    await db('emails').where('id', req.params.id).update({ is_starred: newStarred });
    res.json({ is_starred: newStarred });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /message/:id/important { important } — Gmail's Important mark, Gmail first.
router.post('/message/:id/important', async (req, res) => {
  try {
    const { important } = req.body || {};
    if (typeof important !== 'boolean') return res.status(400).json({ error: 'important must be true or false' });
    const email = await db('emails').where('id', req.params.id).first('id', 'gmail_id');
    if (!email) return res.status(404).json({ error: 'Not found' });
    const applied = await applyInGmail(() => gmailClient.modifyLabels(email.gmail_id, important ? ['IMPORTANT'] : [], important ? [] : ['IMPORTANT']));
    if (!applied) return res.status(502).json({ error: GMAIL_REFUSED });
    // Only this label changes: the mail sync may have written the others since the read above.
    const [row] = await db('emails').where('id', email.id)
      .update({ label_ids: db.raw("(COALESCE(label_ids, '[]'::jsonb) - 'IMPORTANT') || ?::jsonb", [JSON.stringify(important ? ['IMPORTANT'] : [])]) }, ['label_ids']);
    res.json({ label_ids: row?.label_ids || [] });
  } catch (err) {
    logger.error(`[email] Important failed (${err.code || 'error'})`);
    res.status(500).json({ error: 'The email could not be updated.' });
  }
});

// POST /message/:id/snooze { until } — Eastern wall clock (YYYY-MM-DDTHH:MM), or null to take the snooze back.
// Only the portal's list knows it: Google gives other apps no way to snooze in Gmail.
router.post('/message/:id/snooze', async (req, res) => {
  try {
    const { until } = req.body || {};
    const { when = null, error } = until === null ? {} : scheduleTimeError(until);
    if (error) return res.status(400).json({ error });
    const [row] = await db('emails').where({ id: req.params.id, is_archived: false }).update({ snoozed_until: when }, ['snoozed_until']);
    if (!row) return res.status(404).json({ error: 'This email is not in the inbox.' });
    res.json(row);
  } catch (err) {
    logger.error(`[email] Snooze failed (${err.code || 'error'})`);
    res.status(500).json({ error: 'The email could not be snoozed.' });
  }
});

// POST /message/:id/no-reply-done — staff put away "No reply yet" on a sent email.
router.post('/message/:id/no-reply-done', async (req, res) => {
  try {
    const changed = await db('emails').where('id', req.params.id).update({ no_reply_dismissed_at: db.fn.now() });
    if (!changed) return res.status(404).json({ error: 'Not found' });
    res.json({ dismissed: true });
  } catch (err) {
    logger.error(`[email] No-reply dismiss failed (${err.code || 'error'})`);
    res.status(500).json({ error: 'The reminder could not be dismissed.' });
  }
});

router.post('/message/:id/trash', async (req, res) => {
  try {
    const email = await db('emails').where('id', req.params.id).first();
    if (!email) return res.status(404).json({ error: 'Not found' });
    if (!(await applyInGmail(() => gmailClient.trashMessage(email.gmail_id)))) return res.status(502).json({ error: GMAIL_REFUSED });
    const labels = (Array.isArray(email.label_ids) ? email.label_ids : []).filter((label) => label !== 'INBOX' && label !== 'TRASH');
    const patch = { is_archived: true, label_ids: JSON.stringify([...labels, 'TRASH']) };
    if (SPAM_HOLD_ACTIONS.includes(email.auto_action)) {
      patch.auto_action = 'spam_trashed_manual';
      patch.quarantined_at = null;
      patch.updated_at = new Date();
    }
    await db('emails').where('id', req.params.id).update(patch);
    res.json({ trashed: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The replied-to email's RFC Message-ID, from a row in the reply's own
// thread (headers from another conversation would contradict the thread
// id). A failed lookup, or a row synced before the header was captured,
// only loses the threading headers: the reply still goes with its thread id
// (scheduled-email-sender's rule).
async function sourceMessageId(replyEmailId, threadId) {
  if (typeof replyEmailId !== 'string') return null;
  try {
    const source = await db('emails').where({ id: replyEmailId, ...(threadId ? { gmail_thread_id: threadId } : {}) }).first('message_id');
    return source?.message_id || null;
  } catch (err) {
    logger.warn(`[email] reply source lookup failed (${err.code || 'error'})`);
    return null;
  }
}

// POST /files: stores one file picked for an email. The send or schedule names it by id.
router.post('/files', receiveFile, async (req, res) => {
  try {
    res.status(201).json({ file: await storeFile(req.file, req.technicianId) });
  } catch (err) {
    logger.error(`[email] attachment not stored (${err.code || err.name || 'error'})`);
    res.status(502).json({ error: 'The file was not attached. Try again.' });
  }
});

// POST /files/video — a video uploaded in parts, made small enough to email.
router.post('/files/video', require('../services/email/email-video').videoRoute);

// POST /send — send or reply. The send itself is services/email/send-message.js, shared with the Intelligence Bar's
// compose_email card.
router.post('/send', async (req, res) => {
  try {
    const { to, subject, body, threadId, replyEmailId, forwardEmailId } = req.body;
    if (!to || !(body || forwardEmailId)) return res.status(400).json({ status: 'failed', error: 'to and body required' });
    const { error: refused, cc, bcc, files } = { ...await chosenFiles(req.body), ...copyRecipients(req.body) };
    if (refused) return res.status(400).json({ status: 'failed', error: refused });

    const rawKey = req.get?.('X-Idempotency-Key') || req.headers?.['x-idempotency-key'] || req.body?.idempotencyKey;
    const idempotencyKey = typeof rawKey === 'string' && /^[\w:-]{8,128}$/.test(rawKey.trim()) ? rawKey.trim() : null;

    // A reply joins its conversation only with the source Message-ID in
    // In-Reply-To / References as well as the thread id (Gmail's threading
    // rules). The page sends the replied-to row's id; the header comes from
    // the stored row, as the scheduled send resolves it.
    const inReplyTo = req.body.inReplyTo || (replyEmailId ? await sourceMessageId(replyEmailId, threadId) : undefined);
    const { status, json } = await sendEmailMessage({ to, cc, bcc, subject, body, threadId, inReplyTo, idempotencyKey, forwardEmailId, files });
    res.status(status).json(json);
  } catch (err) {
    // A malformed body (no req.body) is the only way here: sendEmailMessage answers its own failures.
    logger.error('[email] Send outcome: failed');
    res.status(502).json({ status: 'failed', error: 'The email was not accepted. Try again.' });
  }
});

// ============================================
// Schedule send (table scheduled_emails)
// ============================================

const SCHEDULE_ET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === 'string' && UUID_RE.test(value);
const textOf = (value) => (typeof value === 'string' ? value : '');
const isClientKey = (value) => typeof value === 'string' && /^[\w-]{8,64}$/.test(value);
const SCHEDULE_MAX_DAYS = 366;
const CANCELLABLE = ['scheduled', 'failed', 'outcome_unknown'];
const CANCELLED_DAYS = 30;
const SENT_CHECK_IN_SENT = 'Office check: found in the Gmail Sent folder';
const SENT_CHECK_NOT_SENT = 'Office check: not in the Gmail Sent folder';
const CANCELLED_LIST_CAP = 100;
const { OUTCOME_UNKNOWN_ERRORS } = require('../services/email/scheduled-email-sender');
const scheduledView = (row) => ({
  id: row.id, to: row.to_address, cc: row.cc_address || '', bcc: row.bcc_address || '', subject: row.subject, draftText: row.draft_text, threadId: row.thread_id,
  replyEmailId: row.reply_email_id, forwardEmailId: row.forward_email_id, files: row.files || [], sendAt: row.send_at, status: row.status, sentAt: row.sent_at,
  // Gmail may have accepted it (outcome_unknown, or cancelled from there):
  // its restored draft must wait for the office's Sent-folder check.
  mayHaveSent: OUTCOME_UNKNOWN_ERRORS.includes(row.last_error),
});

// The send time a schedule request may use, or the reason it may not. The
// instant must read back as the same Eastern wall clock (no Feb 31, no
// spring-forward gap), name one moment (not the repeated fall-back hour), and
// sit between one minute and a year from now.
function scheduleTimeError(sendAt, now = Date.now()) {
  if (typeof sendAt !== 'string' || !SCHEDULE_ET_RE.test(sendAt)) return { error: 'sendAt must be YYYY-MM-DDTHH:MM (Eastern)' };
  const when = parseETDateTime(sendAt);
  const p = etParts(when);
  const pad = (n) => String(n).padStart(2, '0');
  const readBack = `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
  if (readBack !== sendAt || etWallClockOccurrences(when) !== 1) return { error: 'That time does not exist once in Eastern time. Pick another.' };
  const ahead = when.getTime() - now;
  if (!(ahead >= 60 * 1000)) return { error: 'Pick a time at least a minute from now.' };
  if (ahead > SCHEDULE_MAX_DAYS * 86400000) return { error: 'Pick a time within a year.' };
  return { when };
}

// A retry whose first request ended 'failed' keeps its draft in the composer,
// so the row's own recovery copy is used up in the same step: it leaves the
// list (cancelled + restored), and Back to draft cannot hand the same text
// out again after the kept draft is sent. The answer still says 'failed'.
// A row another tab already took back is returned as it is.
async function consumeFailedRetry(known) {
  if (known.status !== 'failed') return known;
  const [consumed] = await db('scheduled_emails').where({ id: known.id, status: 'failed' })
    .update({ status: 'cancelled', cancelled_at: db.fn.now(), restored_at: db.fn.now(), updated_at: db.fn.now() }).returning('id');
  return consumed ? known : db('scheduled_emails').where({ id: known.id }).first();
}

// POST /schedule — queue an email for a later send. `sendAt` is ET wall clock
// (YYYY-MM-DDTHH:MM, like the SMS composer's scheduledFor); `body` is the
// composer's encoded HTML (as on /send) and `draftText` its plain text, which
// "Back to draft" restores. A repeated `clientKey` returns the first row.
router.post('/schedule', async (req, res) => {
  try {
    const { to, subject, body, draftText, threadId, replyEmailId, forwardEmailId, sendAt, clientKey } = req.body || {};
    const trimmedTo = typeof to === 'string' ? to.trim() : '';
    if (!trimmedTo || !(forwardEmailId || (body && draftText))) return res.status(400).json({ error: 'to, body and draftText required' });
    if ([replyEmailId, forwardEmailId].some((id) => id && !isUuid(id))) {
      return res.status(400).json({ error: 'replyEmailId and forwardEmailId must be valid UUIDs' });
    }
    if (!isClientKey(clientKey)) return res.status(400).json({ error: 'clientKey required' });
    // A retried request finds its first row before any time check: by the
    // retry the chosen time may be under a minute away, or already sent.
    const known = await db('scheduled_emails').where({ client_key: clientKey }).first();
    if (known) return res.json({ success: true, scheduled: scheduledView(await consumeFailedRetry(known)) });
    const { when, cc, bcc, files, error } = { ...scheduleTimeError(sendAt), ...await chosenFiles(req.body), ...copyRecipients(req.body) };
    if (error) {
      // The refusal voids the key in the same step, so a first request
      // still on its way cannot queue under it later; then the browser may
      // drop the key (keyChecked). A row that landed meanwhile is returned.
      const { voided, known: landed } = await voidClientKey(clientKey, req.technicianId);
      if (!voided) return res.json({ success: true, scheduled: scheduledView(await consumeFailedRetry(landed)) });
      return res.status(400).json({ error, keyChecked: true });
    }
    const [row] = await db('scheduled_emails').insert({
      to_address: trimmedTo, cc_address: cc, bcc_address: bcc, subject: String(subject || '').trim() || '(no subject)', body_html: textOf(body), draft_text: textOf(draftText),
      thread_id: threadId || null, reply_email_id: replyEmailId || null, forward_email_id: forwardEmailId, send_at: when, created_by: req.technicianId || null, client_key: clientKey, files: JSON.stringify(files),
    }).onConflict('client_key').ignore().returning('*');
    const saved = row || await db('scheduled_emails').where({ client_key: clientKey }).first();
    res.json({ success: true, scheduled: scheduledView(saved) });
  } catch (err) {
    logger.error(`[email] schedule failed (${err.code || 'error'})`);
    res.status(500).json({ error: 'The email was not scheduled. Try again.' });
  }
});

// Stores a void row under clientKey (cancelled and restored: never listed,
// never sent), unless a row is already there. Either way the key is settled
// for good: { voided: true }, or { voided: false, known } with that row.
async function voidClientKey(clientKey, createdBy) {
  const [voided] = await db('scheduled_emails').insert({
    to_address: '', subject: '(withdrawn)', body_html: '', draft_text: '', send_at: db.fn.now(), status: 'cancelled',
    cancelled_at: db.fn.now(), restored_at: db.fn.now(), created_by: createdBy || null, client_key: clientKey,
  }).onConflict('client_key').ignore().returning('id');
  if (voided) return { voided: true };
  return { voided: false, known: await db('scheduled_emails').where({ client_key: clientKey }).first() };
}

// POST /schedule/reconcile — settles a schedule request whose answer never
// came, before the browser lets plain Send go. It returns the row stored
// under `clientKey`; when there is none, it stores a void row under that key
// (cancelled and restored: never listed, never sent), so the original
// request, if it is still on its way, can no longer queue a copy.
// It sends nothing, so it answers with the gate off too: a browser guard
// left by a request the gate refused can always be settled.
router.post('/schedule/reconcile', async (req, res) => {
  const clientKey = req.body?.clientKey;
  if (!isClientKey(clientKey)) return res.status(400).json({ error: 'clientKey required' });
  try {
    const { voided, known } = await voidClientKey(clientKey, req.technicianId);
    if (voided) return res.json({ success: true, scheduled: null });
    res.json({ success: true, scheduled: scheduledView(await consumeFailedRetry(known)) });
  } catch (err) {
    logger.error(`[email] schedule reconcile failed (${err.code || 'error'})`);
    res.status(500).json({ error: 'Could not check that request. Try again.' });
  }
});

// GET /scheduled — what is still waiting or needs the office, and recent
// cancels (read-only); sent rows drop off. Answers {enabled:false} with the
// gate off so the client hides the menu and the tab.
// With the gate off the list still answers (enabled:false): emails already
// queued stay visible and cancellable, since only creating and sending are
// gated.
router.get('/scheduled', async (req, res) => {
  try {
    // Every email still queued or sending, and every one that needs the
    // office (failed, outcome_unknown: their alert says Back to draft), so
    // history never hides one. Cancelled emails of the last CANCELLED_DAYS
    // days are listed read-only (Show text): a cancel whose answer was lost
    // still shows its text, but never hands it to a composer a second time.
    const [open, cancelled] = await Promise.all([
      db('scheduled_emails').whereIn('status', ['scheduled', 'sending', ...CANCELLABLE.slice(1)]),
      db('scheduled_emails').where('status', 'cancelled').whereNot('to_address', '')
        .where('cancelled_at', '>', db.raw(`now() - interval '${CANCELLED_DAYS} days'`))
        .orderBy('cancelled_at', 'desc').limit(CANCELLED_LIST_CAP),
    ]);
    const rows = [...open, ...cancelled].sort((a, b) => new Date(a.send_at) - new Date(b.send_at));
    res.json({ emails: rows.map(scheduledView) });
  } catch (err) {
    logger.error(`[email] scheduled list failed (${err.code || 'error'})`);
    res.status(500).json({ error: 'Scheduled emails are unavailable.' });
  }
});

// POST /scheduled/:id/sent-check — the office's answer after checking the
// Gmail Sent folder for an email that may have gone out: { inSent: true }
// records it as sent; false means it never went out, and the row's recovery
// copy is used up (the draft the office holds is the only copy). Atomic on
// outcome_unknown; a row already taken back stays as it is. The sweep then
// closes its alert. Sends nothing, so it answers with the gate off too.
//
// { takenBack: true } is the tab that took this email back itself (Back to
// draft): its row is already cancelled, and the check records the verdict on
// it. Without it, the row must still be outcome_unknown; one taken back
// elsewhere answers 409, since another tab may hold the same text. Either
// way the verdict replaces the may-have-sent marker, so the sweep can close
// the alert only once the office has answered.
router.post('/scheduled/:id/sent-check', async (req, res) => {
  const inSent = req.body?.inSent;
  if (typeof inSent !== 'boolean') return res.status(400).json({ error: 'inSent must be true or false.' });
  const verdict = inSent ? SENT_CHECK_IN_SENT : SENT_CHECK_NOT_SENT;
  try {
    const changed = req.body?.takenBack === true
      ? await db('scheduled_emails').where({ id: req.params.id, status: 'cancelled' }).whereIn('last_error', [...OUTCOME_UNKNOWN_ERRORS, verdict])
        .update({ last_error: verdict, updated_at: db.fn.now() })
      : await db('scheduled_emails').where({ id: req.params.id, status: 'outcome_unknown' }).update(inSent
        ? { status: 'sent', sent_at: db.fn.now(), last_error: verdict, updated_at: db.fn.now() }
        : { status: 'cancelled', cancelled_at: db.fn.now(), restored_at: db.fn.now(), last_error: verdict, updated_at: db.fn.now() });
    if (changed) return res.json({ success: true });
    // Nothing changed: the email was already settled elsewhere (taken back
    // to a draft in another tab, or already checked). Its state goes back,
    // never a success the browser could read as its own answer recorded.
    const current = await db('scheduled_emails').where({ id: req.params.id }).first('status');
    res.status(409).json({ status: current?.status || null, error: 'This email was already settled elsewhere.' });
  } catch (err) {
    logger.error(`[email] scheduled sent-check failed (${err.code || 'error'})`);
    res.status(500).json({ error: 'Could not record the check. Try again.' });
  }
});

// POST /scheduled/:id/cancel — Gmail's "Cancel send": the row stops and its
// text comes back for the composer, once. The same UPDATE uses up the row's
// recovery copy (restored_at), so no repeat, other tab or other admin can
// take the same text into a composer again: a repeat answers 409 and the
// Scheduled list shows the text read-only. A row Gmail is sending or has
// sent cannot be cancelled (409).
// Sends nothing, so it works with the gate off too (a rollback must still
// be able to stop emails already queued).
router.post('/scheduled/:id/cancel', async (req, res) => {
  try {
    const [row] = await db('scheduled_emails').where({ id: req.params.id }).whereIn('status', CANCELLABLE)
      .update({ status: 'cancelled', cancelled_at: db.fn.now(), restored_at: db.fn.now(), updated_at: db.fn.now() }).returning('*');
    // Its alert closes on the next sweep (the row is no longer unresolved).
    if (row) return res.json({ success: true, draft: scheduledView(row) });
    const current = await db('scheduled_emails').where({ id: req.params.id }).first('status');
    if (current?.status === 'cancelled') {
      return res.status(409).json({ cancelled: true, error: 'This email was already cancelled. Its text is under Scheduled: tap Show text.' });
    }
    res.status(409).json({ error: 'This email is already sending or sent, so it cannot be cancelled.' });
  } catch (err) {
    logger.error(`[email] scheduled cancel failed (${err.code || 'error'})`);
    res.status(500).json({ error: 'The scheduled email was not cancelled. Try again.' });
  }
});

// ============================================
// Stats
// ============================================

router.get('/stats', async (req, res) => {
  try {
    const [unread] = await db('emails').where({ is_read: false, is_archived: false }).whereRaw(`NOT ${SNOOZED_SQL}`).count('* as count');
    const [total] = await db('emails').where({ is_archived: false }).count('* as count');
    const [vendor] = await db('emails')
      .where({ is_archived: false })
      .whereIn('classification', VENDOR_CLASSES)
      .count('* as count');
    const [business] = await applyBusinessBillingFilter(db('emails').where({ is_archived: false }))
      .count('* as count');
    const [starred] = await db('emails').where({ is_starred: true, is_archived: false }).count('* as count');

    const [todayCount] = await db('emails').where('received_at', '>=', etMidnight()).count('* as count');
    const [quarantined] = await db('emails').whereIn('auto_action', SPAM_HOLD_ACTIONS).count('* as count');

    // How long until the next snoozed email is back, by the database's clock: an open page reloads its list then.
    const [nextBack] = await db('emails').where({ is_archived: false }).whereRaw(SNOOZED_SQL)
      .select(db.raw('(EXTRACT(EPOCH FROM min(emails.snoozed_until) - now()) * 1000)::float8 AS ms'));

    res.json({
      snooze_back_in_ms: nextBack?.ms ?? null,
      unread: parseInt(unread.count),
      total: parseInt(total.count),
      vendor: parseInt(vendor.count),
      business: parseInt(business.count),
      starred: parseInt(starred.count),
      today: parseInt(todayCount.count),
      quarantined: parseInt(quarantined.count),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// AI Draft Reply (Session 3)
// ============================================

// `useReady`: the draft the email agent already saved for this email, if one waits, instead of a new one.
// `files_in_gmail` names the files added to that draft in Gmail: the reply does not carry them.
router.post('/message/:id/ai-draft', async (req, res) => {
  try {
    const { draftEmailReply } = require('../services/intelligence-bar/email-tools');
    const ready = req.body.useReady === true ? await readyDraft(req.params.id) : { text: '', files: [], note: '' };
    const result = await draftEmailReply(req.params.id, null, null, req.body.instructions, [], ready.text);
    res.json({ office_note: ready.note, ...result, files_in_gmail: ready.files });
  } catch (err) {
    logger.error(`[email] AI draft error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// AI Classification & Auto-Actions (Session 2)
// ============================================

// GET /signature — the Gmail signature every send appends, for the composer's
// preview. Empty when none is saved, which is also when a send is refused.
router.get('/signature', async (req, res) => {
  try {
    const signature = await gmailClient.getSendAsSignature({ fresh: req.query.fresh === '1' });
    res.json({ signature: hasVisibleSignatureContent(signature) ? signature : '' });
  } catch (err) {
    logger.error(`[email] Signature preview failed: ${err?.code || 'error'}`);
    res.status(502).json({ error: 'The Gmail signature could not be loaded.' });
  }
});

// GET /reclassify-options — the labels staff may pick on Reclassify.
router.get('/reclassify-options', (req, res) => {
  const { EMAIL_CATEGORIES } = require('../services/email/email-classifier');
  res.json({ categories: EMAIL_CATEGORIES });
});

const clearDeferredClaim = (email) => (/^classify_cap_/.test(email?.auto_action || '')
  ? db('emails').where({ id: email.id }).where('auto_action', 'like', 'classify_cap_%').update({ auto_action: null, updated_at: new Date() })
  : Promise.resolve());

// POST /message/:id/reclassify — re-run Sonnet classification, or
// (body.classification) set the label staff picked.
router.post('/message/:id/reclassify', async (req, res) => {
  try {
    let staffPick = null;
    if (req.body && req.body.classification !== undefined && req.body.classification !== null) {
      const { EMAIL_CATEGORIES } = require('../services/email/email-classifier');
      if (typeof req.body.classification !== 'string' || !EMAIL_CATEGORIES.includes(req.body.classification)) {
        return res.status(400).json({ error: 'Unknown email label' });
      }
      staffPick = req.body.classification;
    }
    const email = await db('emails').where('id', req.params.id).first();
    if (!email) return res.status(404).json({ error: 'Not found' });

    // An in-flight trash claim cannot be cancelled — the sweep may already
    // be inside trashMessage. A FRESH claim (seconds old) gets a retry-soon
    // 409; a STALE one (sweep died mid-trash; next recovery is the daily
    // cron) is reconciled inline against live Gmail state so the operator
    // isn't blocked for a day.
    if ((email.auto_action || '') === 'spam_trashed_blocking') {
      // settleDeferredBlock holds a seconds-long claim (Gmail filter
      // creation in flight); a crashed claim is reverted to block_pending by
      // the sweep's grace-period recovery, which this route handles.
      return res.status(409).json({ error: 'Sender block is being applied — retry in a moment' });
    }
    if ((email.auto_action || '') === 'spam_trashing') {
      const claimAgeMs = Date.now() - new Date(email.updated_at || 0).getTime();
      if (claimAgeMs < 10 * 60000) {
        return res.status(409).json({ error: 'Message is mid-trash (quarantine sweep) — retry in a moment' });
      }
      const gmailClient = require('../services/email/gmail-client');
      const labels = await gmailClient.getMessageLabels(email.gmail_id);
      if (labels.includes('TRASH')) {
        // Same settle path as the scheduled recovery: block-pending first,
        // then the deferred sender block — skipping it here would leave the
        // sender permanently unblocked after an inline recovery.
        const settled = await db('emails').where({ id: email.id, auto_action: 'spam_trashing' })
          .update({ auto_action: 'spam_trashed_block_pending', quarantined_at: null, updated_at: new Date() });
        if (settled) {
          const { settleDeferredBlock } = require('../services/email/inbox-hygiene');
          await settleDeferredBlock(email);
        }
        return res.status(409).json({ error: 'Message was already trashed by the sweep — restore it from Gmail Trash first, then reclassify' });
      }
      // Never trashed — hand the row back to the quarantined state and let
      // this reclassification proceed normally.
      await db('emails').where({ id: email.id, auto_action: 'spam_trashing' })
        .update({ auto_action: 'spam_quarantined', updated_at: new Date() });
      email.auto_action = 'spam_quarantined';
    }
    // Rows the sweep already trashed are reclassifiable ONLY after the
    // operator restores them from Gmail Trash — verify live, then treat the
    // restored row like any quarantined one (cancellation clears the label
    // and the trashed accounting).
    let restoredFromTrash = false;
    if (/^spam_trashed_(after_quarantine|block_pending)/.test(email.auto_action || '')) {
      const gmailClient = require('../services/email/gmail-client');
      const labels = await gmailClient.getMessageLabels(email.gmail_id);
      if (labels.includes('TRASH')) {
        return res.status(409).json({ error: 'Message is in Gmail Trash — restore it there first, then reclassify' });
      }
      // CAS the trashed state into the reclassification claim so the daily
      // sweep's block-pending retry can't act on this row concurrently.
      const trashedState = email.auto_action;
      const claimedTrashed = await db('emails')
        .where({ id: email.id, auto_action: trashedState })
        .update({ auto_action: 'spam_reclassifying', updated_at: new Date() });
      if (!claimedTrashed) {
        return res.status(409).json({ error: 'Another process is acting on this message — retry in a moment' });
      }
      email.auto_action = 'spam_reclassifying';
      restoredFromTrash = true;
      // (Revert restores the original trashed state on failure paths.)
      // The sweep's deferred sender block already fired for this row — the
      // operator's restore+reclassify vetoes it too, but the unblock only
      // COMMITS after a valid non-spam verdict (below); a failed
      // classification must leave the sender block untouched.
      var restoredClaimOrigin = trashedState;
    }
    // quarantined_at survives a handler overwriting auto_action (it only
    // clears on a SUCCESSFUL cancel), so a failed Gmail restore stays
    // retryable on the next reclassify regardless of auto_action state.
    let wasQuarantined = restoredFromTrash
      || /^spam_(quarantined|quarantine_ambiguous|reclass_retry)/.test(email.auto_action || '')
      || !!email.quarantined_at;

    // Atomically claim a plain-quarantined row for reclassification so the
    // sweep (which compare-and-sets on 'spam_quarantined') can't trash it
    // while the classifier runs. Losing the claim race → retry-soon 409.
    let claimedForReclass = false;
    let claimedFromState = null;
    if (restoredFromTrash) {
      claimedForReclass = true;
      claimedFromState = typeof restoredClaimOrigin !== 'undefined' ? restoredClaimOrigin : 'spam_trashed_after_quarantine';
    }
    const CLAIMABLE_STATES = ['spam_quarantined', 'spam_quarantine_ambiguous', 'spam_reclass_retry'];
    if (!claimedForReclass && CLAIMABLE_STATES.includes(email.auto_action || '')) {
      claimedFromState = email.auto_action;
      const claimed = await db('emails')
        .where({ id: email.id, auto_action: claimedFromState })
        .update({ auto_action: 'spam_reclassifying', updated_at: new Date() });
      if (!claimed) {
        return res.status(409).json({ error: 'Another process is acting on this message — retry in a moment' });
      }
      claimedForReclass = true;
      email.auto_action = 'spam_reclassifying';
    } else if (!claimedForReclass && (email.auto_action || '') === 'spam_reclassifying') {
      // Active claim from another request — only a STALE one (crashed call)
      // may be taken over; a live one gets a retry-soon 409 so two verdicts
      // can never race the same cancellation.
      const claimAgeMs = Date.now() - new Date(email.updated_at || 0).getTime();
      if (claimAgeMs < 10 * 60000) {
        return res.status(409).json({ error: 'Another reclassification is in progress — retry in a moment' });
      }
      const takeover = await db('emails')
        .where({ id: email.id, auto_action: 'spam_reclassifying' })
        .where('updated_at', '<', new Date(Date.now() - 10 * 60000))
        .update({ auto_action: 'spam_reclassifying', updated_at: new Date() });
      if (!takeover) {
        return res.status(409).json({ error: 'Another reclassification is in progress — retry in a moment' });
      }
      claimedForReclass = true;
      claimedFromState = email.quarantined_at ? 'spam_quarantined' : 'spam_quarantine_ambiguous';
      // EVERY entry path into 'spam_reclassifying' starts from a
      // quarantine-lane state (quarantined / ambiguous / restored
      // spam_trashed_*), but a crash before the verdict persisted may have
      // wiped the in-row evidence — a restored-trash origin carries a NULL
      // quarantined_at, so the flag computed above reads false. Treat any
      // stale takeover as quarantine-origin so a non-spam verdict still
      // runs the commit phase (sender unblock + quarantine cancel) instead
      // of reporting success while the sender's Gmail filter stays active.
      wasQuarantined = true;
    }
    const revertReclassClaim = async ({ markRetryPending = false } = {}) => {
      if (!claimedForReclass && !markRetryPending) return;
      if (markRetryPending) {
        // Post-verdict failure (unblockSender / cancelQuarantine): never put a
        // non-spam email back into 'spam_quarantined' (sweepQuarantine could
        // trash it when the undo window expires). Use 'spam_reclass_retry'
        // (excluded from sweep, retryable immediately without 409, and keeps
        // wasQuarantined true for restoredFromTrash rows). Fenced so a late
        // failure cannot overwrite another operator's completed restore.
        await db('emails')
          .where({ id: email.id })
          .whereNot('auto_action', 'quarantine_cancelled_reclassified')
          .update({ auto_action: 'spam_reclass_retry', updated_at: new Date() })
          .catch(() => {});
        return;
      }
      await db('emails').where({ id: email.id, auto_action: 'spam_reclassifying' })
        .update({ auto_action: claimedFromState || 'spam_quarantined', updated_at: new Date() })
        .catch(() => {});
    };

    // PURE classification first (classifyEmailContent has no side effects) —
    // vocabulary is validated BEFORE anything is persisted or any auto-action
    // fires, so an off-vocabulary verdict truthfully leaves every state
    // unchanged. Only after validation does the route persist the category
    // and run the auto-action exactly once.
    const { EMAIL_CATEGORIES, classifyEmailContent } = require('../services/email/email-classifier');
    let classification;
    let aiVerdict = null;
    if (staffPick) {
      // Staff picked the label (already checked against EMAIL_CATEGORIES):
      // no model call. Everything below runs as it does for an AI relabel.
      const pickModule = require('../services/email/email-reclassify-incident');
      aiVerdict = pickModule.aiVerdictOf(email);
      classification = pickModule.staffClassification(email, staffPick, aiVerdict);
    } else {
      try {
        classification = await classifyEmailContent(email);
      } catch (classifyErr) {
        await revertReclassClaim();
        throw classifyErr;
      }
      if (!classification || !EMAIL_CATEGORIES.includes(classification.category)) {
        await revertReclassClaim();
        return res.status(502).json({ error: 'Classifier unavailable or off-vocabulary — quarantine state unchanged' });
      }
    }
    await db('emails').where('id', email.id).update({
      classification: classification.category, classification_confidence: classification.confidence,
      extracted_data: JSON.stringify(mergePreservedDigestMeta(email.extracted_data, { ...classification, manual_reclassified: true })),
      updated_at: new Date(),
    });
    await clearDeferredClaim(email);
    if (staffPick) {
      // Best effort: recordStaffReclassify logs a failed insert and returns.
      await require('../services/email/email-reclassify-incident')
        .recordStaffReclassify({ dbi: db, email, verdict: aiVerdict, pick: staffPick, staffUserId: req.technicianId });
    }
    if (classification.category === 'spam') {
      if (restoredFromTrash || claimedFromState === 'spam_reclass_retry') {
        // The message is live in Gmail again (restoredFromTrash) or was waiting
        // on a failed non-spam retry (spam_reclass_retry) — reverting to the
        // prior state would lie about reality or strand it outside quarantine.
        // Give it a fresh quarantine cycle.
        claimedForReclass = false;
        await executeAutoAction(email, classification, { allowStale: true });
      } else if (claimedForReclass) {
        // Already quarantined — hand the claim back so the normal
        // quarantine flow (window + sweep) resumes untouched.
        await revertReclassClaim();
      } else {
        // Ordinary inbox mail freshly judged spam must actually quarantine.
        await executeAutoAction(email, classification, { allowStale: true });
      }
    } else {
      // The handler's failure must NOT flow into the commit below — clearing
      // the claim/quarantine over an action that never ran would strip the
      // stale-reclass sweep of its only retry marker. Revert the claim and
      // surface a retryable error instead (the persisted verdict is
      // re-derived on retry; handlers are idempotent).
      const actionOutcome = await executeAutoAction(email, classification, { allowStale: true });
      if (!actionOutcome?.ok) {
        await revertReclassClaim({ markRetryPending: wasQuarantined });
        return res.status(502).json({ error: 'Reclassified, but the follow-up action failed — quarantine kept; run reclassify again to retry it' });
      }
    }

    // A successful NON-spam verdict on a quarantined row is the operator
    // saying "not spam" — undo the quarantine (Gmail labels + sweep stamp).
    // cancelQuarantine propagates a failed Gmail restore, keeping the
    // quarantine intact for a retry rather than orphaning the message.
    if (classification.category !== 'spam') {
      // COMMIT phase — the sender-unblock check runs on EVERY non-spam
      // verdict, NOT just quarantine-lane rows: crash recovery can wipe the
      // origin evidence entirely (a restored-trash claim that died before
      // its verdict persisted decays to ambiguous → quarantine_failed, with
      // quarantined_at NULL), but an operator's non-spam verdict on a
      // sender holding a spam_auto block always means that block is wrong
      // and Gmail is still trash-routing them. Unblock first (idempotent:
      // the block row deletes only on success), then cancel the quarantine.
      {
        const blocked = await db('blocked_email_senders')
          .whereRaw('LOWER(email_address) = ?', [String(email.from_address || '').toLowerCase()])
          .where({ reason: 'spam_auto' })
          .first();
        if (blocked) {
          const { unblockSender } = require('../services/email/spam-blocker');
          const unblock = await unblockSender(blocked.id).catch((e) => ({ error: e.message }));
          if (!unblock?.success) {
            await revertReclassClaim({ markRetryPending: wasQuarantined });
            return res.status(502).json({ error: 'Reclassified, but the sender is still trash-filtered (Gmail unblock failed) — run reclassify again to finish the unblock' });
          }
        }
      }
      if (wasQuarantined) {
        const { cancelQuarantine, shouldRestoreInboxAfterCancel } = require('../services/email/inbox-hygiene');
        // marketing_newsletter's own handler archives or trashes the message —
        // but ONLY when it actually ran: an authenticated known sender is
        // deliberately NOT archived (newsletter_skipped_known_*), and
        // restoreInbox:false on a skipped row would strand that protected
        // message in All Mail. Share the single decision helper with
        // inbox-hygiene recovery.
        let restoreInbox = true;
        if (classification.category === 'marketing_newsletter') {
          const postAction = await db('emails').where({ id: email.id }).first();
          restoreInbox = shouldRestoreInboxAfterCancel(classification.category, postAction?.auto_action);
        }
        try {
          await cancelQuarantine(email, { restoreInbox });
        } catch (cancelErr) {
          await revertReclassClaim({ markRetryPending: true });
          logger.warn(`[email] cancelQuarantine failed during reclassify (${email.id}): ${cancelErr.message}`);
          return res.status(502).json({ error: 'Reclassified, but restoring the email from quarantine in Gmail failed — quarantine kept; run reclassify again to retry' });
        }
      }
    }

    const updatedEmail = await db('emails').where({ id: email.id }).first().catch(() => null);
    logger.info(`[email] Reclassified ${email.id} as ${classification.category}`);
    res.json({ classification, ...(updatedEmail ? { email: updatedEmail } : {}) });
  } catch (err) {
    logger.error(`[email] Reclassify error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /daily-digest — today's email activity summary
router.get('/daily-digest', async (req, res) => {
  try {
    const today = etMidnight();

    const todayEmails = await db('emails').where('received_at', '>=', today);

    const digest = {
      total_received: todayEmails.length,
      unread: todayEmails.filter(e => !e.is_read).length,
      by_category: {},
      leads_created: 0,
      spam_blocked: 0,
      invoices_processed: 0,
    };

    todayEmails.forEach(e => {
      const cat = e.classification || 'unclassified';
      digest.by_category[cat] = (digest.by_category[cat] || 0) + 1;
    });

    digest.leads_created = digest.by_category.lead_inquiry || 0;
    // Quarantine-lane outcomes only — a known-sender skip or failed
    // quarantine left the message available and is not "handled spam".
    digest.spam_quarantined = todayEmails
      .filter(e => /^spam_(quarantined|trashing|trashed|blocked)/.test(e.auto_action || '')).length;
    // Kept for API back-compat; now mirrors the accurate count.
    digest.spam_blocked = digest.spam_quarantined;
    // Only invoices that reached the booking step: invoice_detected:* (not paid,
    // no amount, failed, unauthenticated sender) is not a processed invoice.
    digest.invoices_processed = countProcessedInvoices(todayEmails);

    // Blocked count today
    const [blocked] = await db('blocked_email_senders')
      .where('created_at', '>=', today)
      .count('* as count');
    digest.domains_blocked_today = parseInt(blocked.count);

    res.json(digest);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// Blocked senders
// ============================================

// GET /blocked — list all blocked senders
router.get('/blocked', async (req, res) => {
  try {
    const blocked = await db('blocked_email_senders')
      .orderBy('created_at', 'desc');
    res.json({ blocked, total: blocked.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /block — manually block a domain/sender. Shared implementation with
// the IB block_sender card (GH r9 on #3648: one manual blocker, never two):
// validation, Gmail filter, blocklist row, and orphan-filter rollback all
// live in spam-blocker.manualBlockSender. email_address wins when both are
// supplied (the filter always targeted the address in that case anyway).
router.post('/block', async (req, res) => {
  try {
    const { email_address, domain, reason } = req.body;
    const result = await manualBlockSender({ email_address, domain, reason });
    if (result.error) return res.status(400).json({ error: result.error });
    res.json({ ...(result.entry || {}), ...(result.warning ? { warning: result.warning } : {}) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /blocked/:id — unblock a sender
router.delete('/blocked/:id', async (req, res) => {
  try {
    const result = await unblockSender(req.params.id);
    if (!result?.success) {
      // The block record was retained (e.g. Gmail filter removal failed) —
      // the sender is STILL trash-routed; never report success.
      return res.status(502).json({ error: result?.error || 'Unblock failed — sender is still blocked; retry' });
    }
    res.json({ unblocked: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
