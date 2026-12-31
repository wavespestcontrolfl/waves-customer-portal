const express = require('express');
const Joi = require('joi');
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { markEmailAsBid, columnsFor } = require('../services/bid-desk');
const checklist = require('../services/bid-desk/checklist');
const { TYPES: SOLICITATION_TYPES } = require('../models/migrations/20261023130000_bid_desk_checklist');
const { daysLeft } = require('../services/bid-desk/rules');
const { tradesOf } = require('../services/bid-desk/trades');
const { listSites } = require('../services/bid-desk/sites');
const { loadBidPacketReadiness } = require('../services/bid-desk/packet-readiness');
const { parseETDateTime, validCalendarDate, etParts, etWallClockOccurrences } = require('../utils/datetime-et');
const { closeDoneAlerts } = require('../services/bid-desk/close-alerts');
const { errorTag } = require('../services/bid-kit-log');
const multer = require('multer');
const { loadDraft, startDraft, startSavedQuote, saveAnswer, draftPacket, approvePacket } = require('../services/bid-desk/draft');
const { PacketError } = require('../services/bid-desk/packet');
const { MAX_BYTES } = require('../services/bid-desk/draft-reader');
const { looksRight } = require('../services/bid-desk/draft-files');
const { bidDraftLive } = require('../config/feature-gates');
const { applyListSearch } = require('../services/list-search-sql');
const { cleanSearchInput } = require('../../shared/search-query.cjs');

// Scrub raw DB error messages (which can quote buyer names/emails or notes) before handing to errorHandler.
function scrubBidDeskError(err) {
  const out = new Error(`Bid Desk request failed (${errorTag(err)})`);
  out.name = (err && err.name) || 'Error';
  if (err && err.code) out.code = err.code;
  if (err && err.status) out.status = err.status;
  out.stack = `${out.name}: ${out.message}`;
  return out;
}

// Bid Desk. Staff-only list, detail and decisions for bid invites found in the email table.
// Nothing here sends a message to anyone; a due date only becomes "confirmed" when the operator types or confirms it.
// Each bid also carries the solicitation type, the questions and job-walk dates, the estimate link, the documents, the
// per-bid checklist and the submission record.
const router = express.Router();
router.use(adminAuthenticate, requireAdmin);

const STATUSES = ['new', 'bid', 'no_bid', 'submitted', 'won', 'lost'];
const LIST_LIMIT = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Operator-typed ET wall time: "2026-10-05T14:00" (what a datetime-local input sends), or null to clear.
const etWallTime = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).allow(null);

const patchKeys = {
  due_at: etWallTime,
  confirm_due: Joi.boolean().strict().valid(true),
  expected_updated_at: Joi.string().isoDate(),
  job_walk_at: etWallTime,
  questions_due_at: etWallTime,
  status: Joi.string().valid(...STATUSES),
  decision_note: Joi.string().trim().max(2000).allow('', null),
};
// The checklist fields sit beside the date fields. jobWalkAt and questionsDueAt are the same two dates as job_walk_at and
// questions_due_at (a request may use one spelling of each, not both).
const patchSchema = Joi.object({
  ...patchKeys,
  solicitationType: Joi.string().valid(...SOLICITATION_TYPES).allow(null),
  scored: Joi.boolean().strict().allow(null),
  questionsDueAt: etWallTime,
  jobWalkAt: etWallTime,
  jobWalkMandatory: Joi.boolean().strict(),
  jobWalkConfirmed: Joi.boolean().strict().valid(true),
  estimateId: Joi.string().uuid().allow(null),
  submittedAt: etWallTime,
  submissionConfirmation: Joi.string().trim().max(500).allow('', null),
}).min(1).unknown(false).oxor('job_walk_at', 'jobWalkAt').oxor('questions_due_at', 'questionsDueAt');

const itemSchema = Joi.object({
  label: Joi.string().trim().min(1).max(500),
  sourceText: Joi.string().trim().max(2000).allow('', null),
  notes: Joi.string().trim().max(2000).allow('', null),
  required: Joi.boolean().strict(),
}).unknown(false);
const addItemSchema = itemSchema.fork(['label'], (field) => field.required());
const updateItemSchema = itemSchema.keys({ checked: Joi.boolean().strict() }).min(1);
const startSchema = Joi.object({ type: Joi.string().valid(...SOLICITATION_TYPES) }).unknown(false);
const reorderSchema = Joi.object({ ids: Joi.array().items(Joi.string().uuid()).min(1).max(200).required() }).unknown(false);

const DATE_CHANGED = 'The due date changed since you opened this bid. Reload and check it again.';
const BID_CHANGED = 'This bid changed since you opened it. Reload and check it again.';

const fromEmailSchema = Joi.object({ email_id: Joi.string().uuid().required() }).unknown(false);

// An operator-typed ET wall time must be exactly one real Eastern clock reading: hours 00-23, minutes 00-59, a
// real calendar day, not inside the spring-forward gap (parseETDateTime would roll it forward) and not the
// repeated fall-back hour (two instants; the operator must pick another time).
function toInstant(value) {
  if (value === null) return { ok: true, at: null };
  const [day, clock] = value.split('T');
  const [hour, minute] = clock.split(':').map(Number);
  if (!validCalendarDate(day) || !(hour >= 0 && hour <= 23) || !(minute >= 0 && minute <= 59)) return { ok: false };
  const at = parseETDateTime(value);
  if (Number.isNaN(at.getTime())) return { ok: false };
  const p = etParts(at);
  const pad = (n) => String(n).padStart(2, '0');
  const roundTrip = `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
  if (roundTrip !== value || etWallClockOccurrences(at) !== 1) return { ok: false };
  return { ok: true, at };
}

// The column changes a PATCH asks for, or the refusal. A date save or confirmation is accepted only against the bid
// version the operator looked at (`fenced`): an addendum filed since the page loaded moves updated_at and the write
// is refused. Compared at millisecond precision, the precision the page has.
function datePatch(bid, value) {
  if (value.due_at !== undefined) {
    const parsed = toInstant(value.due_at);
    if (!parsed.ok) return { error: { status: 400, body: { error: 'due_at is not a real Eastern date and time' } } };
    // A date a person typed is the confirmed date. Clearing it un-confirms. Reminders start over for the new date.
    // The email line it was read from no longer describes it, unless the typed date is that same date.
    const unchanged = parsed.at && bid.due_at && new Date(bid.due_at).getTime() === parsed.at.getTime();
    return {
      patch: {
        due_at: parsed.at,
        due_source_line: unchanged ? bid.due_source_line : null,
        due_confirmed: parsed.at !== null,
        needs_date_confirmation: false,
        reminder_7d_sent_at: null,
        reminder_2d_sent_at: null,
        reminder_14d_sent_at: null,
      },
    };
  }
  if (!value.confirm_due) return { patch: {} };
  if (!bid.due_at) return { error: { status: 400, body: { error: 'There is no date to confirm' } } };
  return { patch: { due_confirmed: true, needs_date_confirmation: false } };
}

const sameInstantOrBothNull = (a, b) => (a == null && b == null) || (a != null && b != null && new Date(a).getTime() === new Date(b).getTime());
// The stamp each of the two extra dates keeps; changing the date clears it so the reminder fires once for the new date.
const DATE_STAMPS = { job_walk_at: 'job_walk_reminder_sent_at', questions_due_at: 'questions_reminder_sent_at' };

// The checklist fields of a bid update.
function checklistPatch(value) {
  const patch = {};
  if (value.solicitationType !== undefined) patch.solicitation_type = value.solicitationType;
  if (value.scored !== undefined) patch.scored = value.scored;
  if (value.jobWalkMandatory !== undefined) patch.job_walk_mandatory = value.jobWalkMandatory;
  if (value.estimateId !== undefined) patch.estimate_id = value.estimateId;
  if (value.submissionConfirmation !== undefined) patch.submission_confirmation = value.submissionConfirmation || null;
  if (value.submittedAt !== undefined) {
    const parsed = toInstant(value.submittedAt);
    if (!parsed.ok) return { error: { status: 400, body: { error: 'submittedAt is not a real date' } } };
    patch.submitted_at = parsed.at;
  }
  return { patch };
}

function buildPatch(bid, value) {
  const dateFenced = value.due_at !== undefined || value.confirm_due === true;
  if (dateFenced && !value.expected_updated_at) return { error: { status: 409, body: { error: DATE_CHANGED } } };
  const patch = {};
  for (const key of ['job_walk_at', 'questions_due_at']) {
    if (value[key] === undefined) continue;
    const parsed = toInstant(value[key]);
    if (!parsed.ok) return { error: { status: 400, body: { error: `${key} is not a real date` } } };
    patch[key] = parsed.at;
    if (!sameInstantOrBothNull(bid[key], parsed.at)) patch[DATE_STAMPS[key]] = null;
    // A site-visit date the operator actually changed is the confirmed date (a new value, even a retyped one that
    // differs). Sending the stored value again is not an edit: the flag stays as it is, so saving the type with the
    // prefilled date never confirms a date that was read from an invite. Clearing the date un-confirms.
    if (key === 'job_walk_at') {
      if (parsed.at === null) patch.job_walk_confirmed = false;
      else if (!sameInstantOrBothNull(bid.job_walk_at, parsed.at)) patch.job_walk_confirmed = true;
    }
  }
  // Confirm the site-visit date as read, without editing it (the page's "Confirm site visit date"); it needs a date.
  if (value.jobWalkConfirmed === true) {
    if (!(value.job_walk_at !== undefined ? patch.job_walk_at : bid.job_walk_at)) {
      return { error: { status: 400, body: { error: 'There is no site visit date to confirm' } } };
    }
    patch.job_walk_confirmed = true;
  }
  const dates = datePatch(bid, value);
  if (dates.error) return dates;
  Object.assign(patch, dates.patch);
  if (value.status !== undefined) patch.status = value.status;
  if (value.decision_note !== undefined) patch.decision_note = value.decision_note || null;
  const extra = checklistPatch(value);
  if (extra.error) return extra;
  Object.assign(patch, extra.patch);
  return { patch, dateFenced };
}

// The checklist form spells the two extra dates in camelCase; they are the same columns as job_walk_at and
// questions_due_at.
function withDateAliases(value) {
  const { jobWalkAt, questionsDueAt, ...rest } = value;
  return {
    ...rest,
    ...(jobWalkAt !== undefined ? { job_walk_at: jobWalkAt } : {}),
    ...(questionsDueAt !== undefined ? { questions_due_at: questionsDueAt } : {}),
  };
}

function present(row, extra = {}) {
  return { ...row, days_left: daysLeft(row.due_at), ...extra };
}

router.get('/', async (req, res, next) => {
  try {
    const rows = await db('bid_opportunities as b')
      .leftJoin('emails as fe', 'fe.id', 'b.first_email_id')
      .select(columnsFor().map((column) => `b.${column}`))
      .select('fe.subject as first_subject', 'fe.from_name as first_from_name', 'fe.from_address as first_from_address')
      .select(db('bid_opportunity_emails as l').whereRaw('l.bid_id = b.id').count('*').as('email_count'))
      // Open bids first by due date (undated last), then the decided ones, newest first.
      .orderByRaw("(b.status IN ('new', 'bid')) DESC, CASE WHEN b.status IN ('new', 'bid') THEN b.due_at END ASC NULLS LAST, b.created_at DESC")
      .limit(LIST_LIMIT);
    const progress = await checklist.progressForBids(db, rows.map((row) => row.id));
    return res.json({
      bids: rows.map((row) => present({ ...row, email_count: Number(row.email_count) }, { trades: tradesOf(row), checklist_progress: progress[row.id] || { checked: 0, required: 0 } })),
    });
  } catch (err) {
    return next(err);
  }
});

// The bid sites, and whether we are signed up (Bids > Sites). Registered before '/:id'.
router.get('/sites', async (req, res, next) => {
  try {
    res.json({ sites: await listSites() });
  } catch (err) {
    next(err);
  }
});

// Registered before '/:id' so "from-email" is never read as an id.
router.post('/from-email', async (req, res, next) => {
  try {
    const { error, value } = fromEmailSchema.validate(req.body || {});
    if (error) return res.status(400).json({ error: 'email_id must be an email id' });
    const outcome = await markEmailAsBid(value.email_id);
    if (outcome.error === 'email_not_found') return res.status(404).json({ error: 'Email not found' });
    return res.status(outcome.created ? 201 : 200).json({ ok: true, bid_id: outcome.bidId, created: !!outcome.created });
  } catch (err) {
    return next(err);
  }
});

// Estimates the operator can link to a bid, by estimate number (slug), id, customer name or address, one page at a time.
// Registered before '/:id'. Lightweight rows only; the proposal itself opens on its own page.
router.get('/estimates', async (req, res, next) => {
  try {
    const q = cleanSearchInput(req.query.q).slice(0, 100);
    if (q.length < 2) return res.json({ estimates: [], total: 0 });
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 10), 100);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const live = db('estimates').whereNull('archived_at');
    const found = UUID.test(q) ? live.where({ id: q })
      : applyListSearch(live, q, { nameExprs: ['customer_name'], textExprs: ['estimate_slug', 'customer_name', 'address'] });
    const [rows, { count }] = await Promise.all([
      found.clone().orderBy('created_at', 'desc').orderBy('id').limit(limit).offset((page - 1) * limit).select('id', 'estimate_slug', 'customer_name', 'status'),
      found.clone().count('* as count').first(),
    ]);
    res.json({ estimates: rows.map(estimateSummary), total: Number(count) });
  } catch (err) {
    next(err);
  }
});

// The linked estimate as the page shows it: its number, who it is for, and the proposal link.
function estimateSummary(row) {
  return {
    id: row.id,
    slug: row.estimate_slug || null,
    name: row.customer_name || null,
    status: row.status || null,
    proposal_path: `/admin/estimates/${row.id}/proposal`,
  };
}

// Every attachment of every email linked to the bid, by reference: the file stays in the mailbox and is downloaded
// through the existing email-attachment route. The reply names the email and the Gmail attachment id; the page builds
// the download request itself (the server builds no path string).
async function bidDocuments(conn, bidId) {
  const rows = await conn('bid_opportunity_emails as l')
    .join('emails as e', 'e.id', 'l.email_id')
    .join('email_attachments as a', 'a.email_id', 'e.id')
    .where('l.bid_id', bidId)
    .orderBy([{ column: 'l.received_at' }, { column: 'a.created_at' }, { column: 'a.id' }])
    .select('a.id', 'a.filename', 'a.mime_type', 'a.size_bytes', 'a.gmail_attachment_id', 'e.id as email_id', 'e.subject', 'l.received_at');
  return rows.map((row) => ({
    id: row.id,
    name: row.filename || 'attachment',
    size: row.size_bytes == null ? null : Number(row.size_bytes),
    mime_type: row.mime_type || null,
    email_id: row.email_id,
    email_subject: row.subject || null,
    received_at: row.received_at,
    // Null when the mailbox row has no Gmail attachment id: the download route cannot serve it.
    gmail_attachment_id: row.gmail_attachment_id || null,
  }));
}

async function loadEstimateForBid(bid) {
  if (!bid?.estimate_id) return null;
  return db('estimates')
    .where({ id: bid.estimate_id })
    .first('id', 'estimate_slug', 'customer_name', 'status', 'archived_at', 'estimate_data', 'expires_at', 'monthly_total', 'onetime_total', 'address');
}

async function loadReadinessForBid(bid) {
  const items = await checklist.listItems(db, bid.id);
  const archivedTemplateKeys = items.length ? [] : await checklist.archivedTemplateKeys(db, bid.id);
  const estimate = await loadEstimateForBid(bid);
  const readiness = await loadBidPacketReadiness({ bid, checklistItems: items, archivedTemplateKeys, estimate });
  return { items, estimate, readiness };
}

router.get('/:id', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const bid = await db('bid_opportunities').where({ id: req.params.id }).first(columnsFor());
    if (!bid) return res.status(404).json({ error: 'Not found' });
    const emails = await db('bid_opportunity_emails as l')
      .join('emails as e', 'e.id', 'l.email_id')
      .where('l.bid_id', bid.id)
      .orderBy('l.received_at')
      .select('l.email_id', 'l.kind', 'l.received_at', 'e.subject', 'e.from_name', 'e.from_address');
    const { items, estimate, readiness } = await loadReadinessForBid(bid);
    return res.json({
      bid: present(bid),
      emails,
      checklist: items,
      checklist_progress: checklist.progressOf(items),
      // Template lines for the bid's type that it does not carry (what "Add missing lines" would add).
      checklist_missing: await checklist.missingCount(db, bid.id, bid.solicitation_type),
      estimate: estimate ? estimateSummary(estimate) : null,
      documents: await bidDocuments(db, bid.id),
      readiness,
      draft: await loadDraft(bid),
    });
  } catch (err) {
    return next(err);
  }
});

async function closeAlertsOf(trx, bid, updated) {
  try {
    await trx.raw('SAVEPOINT bid_desk_close_alerts');
    await closeDoneAlerts(trx, bid.id, bid, updated);
    await trx.raw('RELEASE SAVEPOINT bid_desk_close_alerts');
  } catch (err) {
    // The save stands; an alert left open is closed by hand. Class and code only (row values stay out of logs).
    await trx.raw('ROLLBACK TO SAVEPOINT bid_desk_close_alerts').catch(() => {});
    logger.warn(`[bid-desk] closing done alerts for ${bid.id} failed: ${err?.name || 'Error'}${err?.code ? ` ${err.code}` : ''}`);
  }
}

// The Bid desk's save step (the page's Save decision and date edits, and the bell's No bid / Bid buttons in
// services/bid-desk/alert-buttons.js, so a tap has the page's checks). The read, the write, the fresh read and the
// closing of done alerts run under one bid-row lock: intake and the owed-bell delivery lock the same row, so an
// addendum is either before this save (and the version fence refuses it) or after it (and its bell is never closed
// by this save). `precheck(bid)` may refuse under that lock, before anything is written.
async function saveBidUpdate(trx, bidId, value, { precheck = null } = {}) {
  const bid = await trx('bid_opportunities').where({ id: bidId }).forUpdate().first(columnsFor());
  if (!bid) return { status: 404, body: { error: 'Not found' } };
  const refusal = precheck ? precheck(bid) : null;
  if (refusal) return refusal;
  const dateFencedEarly = value.due_at !== undefined || value.confirm_due === true;
  if (dateFencedEarly && !value.expected_updated_at) {
    return { status: 409, body: { error: DATE_CHANGED } };
  }
  // Enforce the optimistic-version fence BEFORE field-level validation (such as
  // jobWalkConfirmed when a concurrent save cleared job_walk_at) so stale edits
  // always surface 409 conflict recovery instead of a misleading 400.
  if (value.expected_updated_at && bid.updated_at) {
    const rowMs = Math.trunc(new Date(bid.updated_at).getTime());
    const expectedMs = Math.trunc(new Date(value.expected_updated_at).getTime());
    if (Number.isFinite(rowMs) && Number.isFinite(expectedMs) && rowMs !== expectedMs) {
      return { status: 409, body: { error: dateFencedEarly ? DATE_CHANGED : BID_CHANGED } };
    }
  }
  // A linked estimate must exist and not be archived (matching GET /estimates).
  // FOR SHARE holds the estimate row against a concurrent archive until this transaction commits.
  if (value.estimateId && !(await trx('estimates').where({ id: value.estimateId }).whereNull('archived_at').forShare().first('id'))) {
    return { status: 400, body: { error: 'That estimate does not exist or is archived' } };
  }
  const built = buildPatch(bid, value);
  if (built.error) return built.error;
  const { patch, dateFenced } = built;
  const fenced = dateFenced || Boolean(value.expected_updated_at);

  const written = await trx('bid_opportunities').where({ id: bid.id })
    .modify((q) => { if (fenced) q.whereRaw("date_trunc('milliseconds', updated_at) = ?::timestamptz", [value.expected_updated_at]); })
    .update({ ...patch, updated_at: trx.raw('clock_timestamp()') });
  if (!written) return { status: 409, body: { error: dateFenced ? DATE_CHANGED : BID_CHANGED } };
  if (patch.status === 'bid' && bid.status !== 'bid') await startSavedQuote(trx, bid.id);
  const updated = await trx('bid_opportunities').where({ id: bid.id }).first(columnsFor());
  await closeAlertsOf(trx, bid, updated);
  return { status: 200, body: { ok: true, bid: present(updated) } };
}

router.patch('/:id', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const { error, value: raw } = patchSchema.validate(req.body || {});
    if (error) return res.status(400).json({ error: 'Invalid bid update' });
    const value = withDateAliases(raw);
    const outcome = await db.transaction((trx) => saveBidUpdate(trx, req.params.id, value));
    if (outcome.status === 200 && outcome.body?.bid) {
      try {
        const { readiness } = await loadReadinessForBid(outcome.body.bid);
        outcome.body.readiness = readiness;
      } catch (err) {
        logger.warn(`[bid-desk] readiness reload after PATCH for ${req.params.id} failed: ${err?.name || 'Error'}`);
        outcome.body.readiness = null;
        outcome.body.readiness_unavailable = true;
      }
    }
    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    next(err);
  }
});

// ---------- the per-bid checklist ----------

const invalid = (res) => res.status(400).json({ error: 'Invalid checklist update' });
const notFound = (res) => res.status(404).json({ error: 'Not found' });
const bidExists = async (conn, id, lock = false) => conn('bid_opportunities').where({ id }).modify((q) => { if (lock) q.forUpdate(); }).first('id', 'solicitation_type');

// Starts the checklist for the bid's type. Idempotent: lines already there are left alone. ?add=missing adds only the
// template lines the bid does not carry. A type in the body is the type the operator picked; it is saved on the bid.
router.post('/:id/checklist/start', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) return notFound(res);
    const { error, value } = startSchema.validate(req.body || {});
    if (error || (req.query.add !== undefined && req.query.add !== 'missing')) return invalid(res);
    const outcome = await db.transaction(async (trx) => {
      // The bid row is locked, so two presses of the button insert one list.
      const bid = await bidExists(trx, req.params.id, true);
      if (!bid) return null;
      const type = value.type || bid.solicitation_type || null;
      if (value.type && value.type !== bid.solicitation_type) {
        await trx('bid_opportunities')
          .where({ id: bid.id })
          .update({ solicitation_type: value.type, updated_at: trx.raw('clock_timestamp()') });
      }
      const result = await checklist.startChecklist(trx, bid.id, type, { addMissing: req.query.add === 'missing' });
      const items = await checklist.listItems(trx, bid.id);
      return { ...result, type, checklist: items, checklist_progress: checklist.progressOf(items), checklist_missing: await checklist.missingCount(trx, bid.id, type) };
    });
    if (!outcome) return notFound(res);
    return res.status(outcome.added ? 201 : 200).json({ ok: true, ...outcome });
  } catch (err) {
    return next(err);
  }
});

router.post('/:id/checklist/reorder', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) return notFound(res);
    const { error, value } = reorderSchema.validate(req.body || {});
    if (error) return invalid(res);
    const outcome = await db.transaction(async (trx) => {
      if (!(await bidExists(trx, req.params.id, true))) return null;
      if (!(await checklist.reorderItems(trx, req.params.id, value.ids))) return { stale: true };
      return { checklist: await checklist.listItems(trx, req.params.id) };
    });
    if (!outcome) return notFound(res);
    if (outcome.stale) return res.status(409).json({ error: 'The list changed. Reload and try again.' });
    return res.json({ ok: true, checklist: outcome.checklist, checklist_progress: checklist.progressOf(outcome.checklist) });
  } catch (err) {
    return next(err);
  }
});

// A custom line, with the quote or page cite it came from.
router.post('/:id/checklist', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) return notFound(res);
    const { error, value } = addItemSchema.validate(req.body || {});
    if (error) return invalid(res);
    const outcome = await db.transaction(async (trx) => {
      if (!(await bidExists(trx, req.params.id, true))) return null;
      const item = await checklist.addItem(trx, req.params.id, value);
      return { item, items: await checklist.listItems(trx, req.params.id) };
    });
    if (!outcome) return notFound(res);
    return res.status(201).json({ ok: true, item: outcome.item, checklist_progress: checklist.progressOf(outcome.items) });
  } catch (err) {
    return next(err);
  }
});

// Edit, tick (checked: true) or untick (checked: false) one line.
router.patch('/:id/checklist/:itemId', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id) || !UUID.test(req.params.itemId)) return notFound(res);
    const { error, value } = updateItemSchema.validate(req.body || {});
    if (error) return invalid(res);
    const outcome = await db.transaction(async (trx) => {
      const item = await checklist.updateItem(trx, req.params.id, req.params.itemId, value, req.technicianId);
      return item ? { item, items: await checklist.listItems(trx, req.params.id) } : null;
    });
    if (!outcome) return notFound(res);
    return res.json({ ok: true, item: outcome.item, checklist_progress: checklist.progressOf(outcome.items) });
  } catch (err) {
    return next(err);
  }
});

// Archive: the line leaves the list; the row stays.
router.delete('/:id/checklist/:itemId', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id) || !UUID.test(req.params.itemId)) return notFound(res);
    const outcome = await db.transaction(async (trx) => {
      if (!(await checklist.archiveItem(trx, req.params.id, req.params.itemId))) return null;
      return { items: await checklist.listItems(trx, req.params.id) };
    });
    if (!outcome) return notFound(res);
    return res.json({ ok: true, checklist_progress: checklist.progressOf(outcome.items) });
  } catch (err) {
    return next(err);
  }
});

// ---------- the draft (services/bid-desk/draft.js); every route is a 404 while GATE_BID_DRAFT is off ----------

const draftGate = (req, res, next) => (bidDraftLive() && UUID.test(req.params.id) ? next() : notFound(res));
// Every file on the bid is chosen by default, copies too, so this is far above any real bid; the reader's own limits hold the cost.
const startDraftSchema = Joi.object({ attachment_ids: Joi.array().items(Joi.string().uuid()).single().max(200).unique().default([]) }).unknown(false);
const answerSchema = Joi.object({
  read_id: Joi.string().uuid().required(),
  item_id: Joi.string().max(120).required(),
  value: Joi.string().trim().max(12000).allow('').required(),
}).unknown(false);

const approveSchema = Joi.object({ packet: Joi.string().hex().length(64).required() }).unknown(false);
const draftBid = (id) => db('bid_opportunities').where({ id }).first(columnsFor());

const draftUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 10 } }).array('files', 10);
function receiveDraftFiles(req, res, next) {
  draftUpload(req, res, (err) => {
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'That file is over 20 MB.' });
    if (err instanceof multer.MulterError) return res.status(400).json({ error: 'Add up to 10 files.' });
    if (err) return next(err);
    if ((req.files || []).some((file) => !looksRight(file.originalname, file.buffer))) return res.status(400).json({ error: 'Add PDF, Word (.docx), Excel (.xlsx) or text files only.' });
    return next();
  });
}

router.get('/:id/draft', draftGate, async (req, res, next) => {
  try {
    const bid = await draftBid(req.params.id);
    if (!bid) return notFound(res);
    return res.json({ draft: await loadDraft(bid) });
  } catch (err) {
    return next(err);
  }
});

// One tap, one paid read. Answers at once; the page asks again until the read is done.
router.post('/:id/draft', draftGate, receiveDraftFiles, async (req, res, next) => {
  try {
    const { error, value } = startDraftSchema.validate({ ...req.body });
    if (error) return res.status(400).json({ error: 'Invalid draft request' });
    const added = (req.files || []).map((file) => ({ name: file.originalname.slice(0, 200), data: file.buffer }));
    const outcome = await startDraft({ bidId: req.params.id, attachmentIds: value.attachment_ids, added, actorId: req.technicianId });
    if (outcome.error) return res.status(outcome.status).json({ error: outcome.error });
    return res.status(202).json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

router.patch('/:id/draft/answer', draftGate, async (req, res, next) => {
  try {
    const { error, value } = answerSchema.validate(req.body || {});
    if (error) return res.status(400).json({ error: 'Invalid answer' });
    const outcome = await saveAnswer({ bidId: req.params.id, readId: value.read_id, itemId: value.item_id, value: value.value });
    if (outcome.error) return res.status(outcome.status).json({ error: outcome.error });
    return res.json({ draft: await loadDraft(await draftBid(req.params.id)) });
  } catch (err) {
    return next(err);
  }
});

// The packet as one PDF, built now. It can hold the W-9, so nothing on the way may keep a copy.
router.get('/:id/draft/packet', draftGate, async (req, res, next) => {
  try {
    const bid = await draftBid(req.params.id);
    const pdf = bid && await draftPacket(bid, { prices: req.query.part === 'prices' });
    if (!pdf) return notFound(res);
    return res.set('Cache-Control', 'private, no-store').type('application/pdf').send(pdf);
  } catch (err) {
    return err instanceof PacketError ? res.status(409).json({ error: err.message }) : next(err);
  }
});

router.post('/:id/draft/approve', draftGate, async (req, res, next) => {
  try {
    const { error, value } = approveSchema.validate(req.body || {});
    if (error) return res.status(400).json({ error: 'Invalid approval' });
    const outcome = await approvePacket({ bidId: req.params.id, packetId: value.packet, actorId: req.technicianId });
    if (outcome.error) return res.status(outcome.status).json({ error: outcome.error });
    return res.json({ draft: await loadDraft(await draftBid(req.params.id)) });
  } catch (err) {
    return next(err);
  }
});

// Scrub unhandled DB errors across every Bid Desk handler before errorHandler logs them.
router.use((err, _req, _res, next) => next(scrubBidDeskError(err)));

module.exports = router;
// The save step, for the bell's bid buttons (services/bid-desk/alert-buttons.js).
module.exports.saveBidUpdate = saveBidUpdate;
