'use strict';

/**
 * Bid drafting (GATE_BID_DRAFT, dark): one draft per bid, made when a person taps Draft. Each tap is one paid read, so a
 * second tap while one runs is refused. The files are the bid's emailed PDFs plus any the person adds; added files are read
 * and dropped, never stored. Nothing here is sent to anyone, sets a price, signs or submits.
 */
const { randomUUID } = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const gmailClient = require('../email/gmail-client');
const kitStore = require('../bid-kit-store');
const { errorTag } = require('../bid-kit-log');
const { bidDraftLive } = require('../../config/feature-gates');
const catalog = require('../../../shared/bid-kit-catalog.cjs');
const { etDateString } = require('../../utils/datetime-et');
const { readDocuments, DraftReadError, READ_BUDGET_MS } = require('./draft-reader');
const { buildDraftView, acceptsAnswer } = require('./draft-view');

const TABLE = 'bid_drafts';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const STALE_MS = READ_BUDGET_MS + 3 * 60 * 1000;
const STOPPED = 'The read stopped before it finished. Tap Draft again.';
const FAILED = 'The files could not be read. Try again.';

const isPdf = (doc) => /pdf/i.test(doc.mime_type || '') || /\.pdf$/i.test(doc.filename || '');

/** The emailed PDFs of one bid, oldest first. A file mailed twice is listed once. */
async function emailedPdfs(conn, bidId) {
  const rows = await conn('bid_opportunity_emails as l')
    .join('emails as e', 'e.id', 'l.email_id')
    .join('email_attachments as a', 'a.email_id', 'e.id')
    .where('l.bid_id', bidId).whereNotNull('a.gmail_attachment_id')
    .orderBy([{ column: 'l.received_at' }, { column: 'a.created_at' }, { column: 'a.id' }])
    .select('a.id', 'a.filename', 'a.mime_type', 'a.size_bytes', 'a.gmail_attachment_id', 'e.gmail_id');
  const seen = new Set();
  return rows.filter((row) => {
    const key = `${row.filename}:${row.size_bytes}`;
    if (!isPdf(row) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const isStale = (row) => row.status === 'reading' && Date.now() - new Date(row.started_at).getTime() > STALE_MS;

/** What the page shows: null while the gate is off, so the page is as it was. */
async function loadDraft(bid) {
  if (!bidDraftLive()) return null;
  const [row, pdfs] = await Promise.all([db(TABLE).where({ bid_id: bid.id }).first(), emailedPdfs(db, bid.id)]);
  const files = pdfs.map((doc) => ({ id: doc.id, name: doc.filename || 'attachment.pdf' }));
  if (!row) return { status: 'none', files };
  const status = isStale(row) ? 'failed' : row.status;
  const view = row.result ? buildDraftView({
    result: row.result, answers: row.answers, kitRows: await kitStore.listItems(), today: catalog.etToday(), dueDay: bid.due_at ? etDateString(new Date(bid.due_at)) : null,
  }) : null;
  return {
    status, files, read_id: row.read_id, documents: row.result?.documents || [], ...view,
    error: status === 'failed' ? (isStale(row) ? STOPPED : row.error || FAILED) : null,
  };
}

// Takes the bid's one read, or says who has it. The bid row is locked so two taps start one read.
async function claimRead(bidId, actorId) {
  return db.transaction(async (trx) => {
    if (!(await trx('bid_opportunities').where({ id: bidId }).forUpdate().first('id'))) return { status: 404, error: 'Not found' };
    const row = await trx(TABLE).where({ bid_id: bidId }).first();
    if (row?.status === 'reading' && !isStale(row)) return { status: 409, error: 'The files are already being read.' };
    const readId = randomUUID();
    const claim = { status: 'reading', read_id: readId, started_at: new Date(), error: null, requested_by: UUID.test(String(actorId || '')) ? actorId : null, updated_at: trx.fn.now() };
    await trx(TABLE).insert({ bid_id: bidId, ...claim }).onConflict('bid_id').merge(claim);
    return { readId };
  });
}

const settle = (bidId, readId, patch) => db(TABLE).where({ bid_id: bidId, read_id: readId, status: 'reading' }).update({ ...patch, updated_at: db.fn.now() });

async function runRead(bidId, readId, emailed, added) {
  try {
    const files = [];
    for (const doc of emailed) files.push({ name: doc.filename || 'attachment.pdf', attachment_id: doc.id, data: await gmailClient.getAttachment(doc.gmail_id, doc.gmail_attachment_id) });
    const result = await readDocuments([...files, ...added]);
    await settle(bidId, readId, { status: 'ready', result: JSON.stringify(result), read_at: db.fn.now() });
  } catch (err) {
    if (!(err instanceof DraftReadError)) logger.warn(`[bid-draft] read failed for ${bidId}: ${errorTag(err)}`);
    // A row this cannot reach reads as stopped once it is stale (isStale).
    await settle(bidId, readId, { status: 'failed', error: err instanceof DraftReadError ? err.message : FAILED })
      .catch((dbErr) => logger.warn(`[bid-draft] failure not saved for ${bidId}: ${errorTag(dbErr)}`));
  }
}

/** Starts the paid read. `finished` settles when the read has been saved; the route does not wait for it. */
async function startDraft({ bidId, attachmentIds, added, actorId }) {
  const emailed = (await emailedPdfs(db, bidId)).filter((doc) => attachmentIds.includes(doc.id));
  if (emailed.length !== attachmentIds.length) return { status: 409, error: 'The files on this bid changed. Reload and try again.' };
  if (!emailed.length && !added.length) return { status: 400, error: 'Add a PDF first.' };
  const claim = await claimRead(bidId, actorId);
  if (claim.error) return claim;
  return { status: 202, finished: runRead(bidId, claim.readId, emailed, added) };
}

/** Saves what the operator typed for one requirement; an empty value goes back to the kit or the draft. */
async function saveAnswer({ bidId, readId, itemId, value }) {
  if (catalog.detectTaxId(value)) return { status: 400, error: catalog.TAX_ID_REFUSED };
  return db.transaction(async (trx) => {
    const row = await trx(TABLE).where({ bid_id: bidId }).forUpdate().first();
    if (!row?.result || row.read_id !== readId || row.status === 'reading') return { status: 409, error: 'This draft changed. Reload and try again.' };
    const req = row.result.requirements.find((entry) => entry.id === itemId);
    const kept = row.answers[itemId];
    if (!req && !kept) return { status: 404, error: 'Not found' };
    if (req && !acceptsAnswer(req, value)) return { status: 400, error: 'Change this in the Kit.' };
    const { [itemId]: _old, ...rest } = row.answers;
    const answers = value ? { ...rest, [itemId]: { value, label: req?.label || kept.label } } : rest;
    await trx(TABLE).where({ bid_id: bidId }).update({ answers: JSON.stringify(answers), updated_at: trx.fn.now() });
    return { status: 200 };
  });
}

module.exports = { loadDraft, startDraft, saveAnswer };
