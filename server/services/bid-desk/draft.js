'use strict';

/**
 * Bid drafting (GATE_BID_DRAFT, dark): one draft per bid, made when a person taps Draft, or by the portal itself for a new
 * bid that fits our work (auto-read.js). Each read is paid, so a second one while one runs is refused. The files are the bid's emailed PDFs plus any the person adds; added files are read
 * and dropped, never stored. A finished read also starts the bid's unpriced quote (draft-quote.js). Nothing here is sent to
 * anyone, sets a price, signs or submits.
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
const { buildDraftView, acceptsAnswer, answerName } = require('./draft-view');
const { startQuote } = require('./draft-quote');
const { packetOf, buildPacket, packetFileName } = require('./packet');

const TABLE = 'bid_drafts';
const OPEN = ['new', 'bid'];
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const STALE_MS = READ_BUDGET_MS + 3 * 60 * 1000;
const STOPPED = 'The read stopped before it finished. Tap Draft again.';
const CHANGED = 'The packet changed. Check it again.';
const FAILED = 'The files could not be read. Try again.';

const actorOf = (id) => (UUID.test(String(id || '')) ? id : null);
const isPdf = (doc) => /pdf/i.test(doc.mime_type || '') || /\.pdf$/i.test(doc.filename || '');

/** The emailed PDFs of one bid, oldest first. Name and size do not prove two files are the same, so every one is listed; the read drops exact copies. */
async function emailedPdfs(conn, bidId) {
  const rows = await conn('bid_opportunity_emails as l')
    .join('emails as e', 'e.id', 'l.email_id')
    .join('email_attachments as a', 'a.email_id', 'e.id')
    .where('l.bid_id', bidId).whereNotNull('a.gmail_attachment_id')
    .orderBy([{ column: 'l.received_at' }, { column: 'a.created_at' }, { column: 'a.id' }])
    .select('a.id', 'a.filename', 'a.mime_type', 'a.gmail_attachment_id', 'e.gmail_id');
  return rows.filter(isPdf);
}

const isStale = (row) => row.status === 'reading' && Date.now() - new Date(row.started_at).getTime() > STALE_MS;

// A saved draft as it stands now: what the page shows and what its packet holds.
async function stateOf(bid, row, pdfs) {
  const [today, dueDay, kitRows] = [catalog.etToday(), bid.due_at ? etDateString(new Date(bid.due_at)) : null, await kitStore.listItems()];
  const view = buildDraftView({ result: row.result, answers: row.answers, kitRows, today, dueDay });
  const packet = packetOf({ bid, result: row.result, view, kitRows, today, dueDay, readAt: row.read_at, fileIds: pdfs.map((doc) => doc.id) });
  return { view, packet };
}

/** What the page shows for one bid row: null while the gate is off, so the page is as it was. */
async function loadDraft(bid) {
  if (!bidDraftLive()) return null;
  const [row, pdfs] = await Promise.all([db(TABLE).where({ bid_id: bid.id }).first(), emailedPdfs(db, bid.id)]);
  const files = pdfs.map((doc) => ({ id: doc.id, name: doc.filename || 'attachment.pdf' }));
  if (!row) return { status: 'none', files };
  const status = isStale(row) ? 'failed' : row.status;
  const { view, packet } = row.result ? await stateOf(bid, row, pdfs) : {};
  return {
    status, files, read_id: row.read_id, documents: row.result?.documents || [], ...view,
    packet: packet ? { id: packet.id, file_name: packetFileName(packet), by_hand: packet.byHand, approved: isApproved(row, packet) } : null,
    error: status === 'failed' ? (isStale(row) ? STOPPED : row.error || FAILED) : null,
  };
}

const isApproved = (row, packet) => !packet.missing.length && row.approved_packet === packet.id;

/** The packet as it stands now, as a PDF, or null when there is no draft. Nothing is stored. */
async function draftPacket(bid) {
  const row = await db(TABLE).where({ bid_id: bid.id }).first();
  if (!row?.result) return null;
  return buildPacket((await stateOf(bid, row, await emailedPdfs(db, bid.id))).packet);
}

/** Approves exactly the packet the person had on the page; anything that changed since is refused. It sends nothing. */
async function approvePacket({ bidId, packetId, actorId }) {
  return db.transaction(async (trx) => {
    const bid = await trx('bid_opportunities').where({ id: bidId }).forUpdate().first();
    if (!bid) return { status: 404, error: 'Not found' };
    if (!OPEN.includes(bid.status)) return { status: 409, error: 'This bid is already decided.' };
    const row = await trx(TABLE).where({ bid_id: bidId }).forUpdate().first();
    if (!row?.result || (row.status === 'reading' && !isStale(row))) return { status: 409, error: CHANGED };
    const { packet } = await stateOf(bid, row, await emailedPdfs(trx, bidId));
    if (packet.id !== packetId) return { status: 409, error: CHANGED };
    if (packet.missing.length) return { status: 409, error: 'Something is still missing.' };
    await trx(TABLE).where({ bid_id: bidId }).update({ approved_packet: packet.id, approved_at: trx.fn.now(), approved_by: actorOf(actorId), updated_at: trx.fn.now() });
    return { status: 200 };
  });
}

// Takes the bid's one read, or says who has it. The bid row is locked so two taps start one read. The portal's own read
// (`auto`) is only ever a bid's first: never after a person's, and never a second time.
async function claimRead(bidId, actorId, auto = false) {
  return db.transaction(async (trx) => {
    const bid = await trx('bid_opportunities').where({ id: bidId }).forUpdate().first('id', 'status');
    if (!bid) return { status: 404, error: 'Not found' };
    const row = await trx(TABLE).where({ bid_id: bidId }).first();
    if (auto && (row || !OPEN.includes(bid.status))) return { status: 409, error: 'This bid was read or decided.' };
    if (row?.status === 'reading' && !isStale(row)) return { status: 409, error: 'The files are already being read.' };
    const readId = randomUUID();
    const claim = { status: 'reading', read_id: readId, started_at: new Date(), error: null, requested_by: actorOf(actorId), updated_at: trx.fn.now(), ...(auto ? { auto_read_at: new Date() } : {}) };
    await trx(TABLE).insert({ bid_id: bidId, ...claim }).onConflict('bid_id').merge(claim);
    return { readId };
  });
}

const settle = (bidId, readId, patch, conn = db) => conn(TABLE).where({ bid_id: bidId, read_id: readId, status: 'reading' }).update({ ...patch, updated_at: db.fn.now() });

// The read and the quote it starts show up together. A quote that cannot be started never loses the paid read, and a read
// that was replaced starts nothing. A bid the portal read by itself gets its quote once a person marks it Bid (startSavedQuote).
async function saveRead(bidId, readId, result, auto) {
  await db.transaction(async (trx) => {
    const bid = await trx('bid_opportunities').where({ id: bidId }).forUpdate().first('id', 'status'); // bid, then draft: the order claimRead locks in
    const saved = await settle(bidId, readId, { status: 'ready', result: JSON.stringify(result), read_at: new Date() }, trx);
    if (saved && !(auto && bid.status === 'new')) await startQuote(trx, bidId, result.scope).catch((err) => logger.warn(`[bid-draft] quote not started for ${bidId}: ${errorTag(err)}`));
  });
}

/** Marked Bid: starts the quote from the read already on file, if there is one. Never fails the decision it runs in. */
async function startSavedQuote(conn, bidId) {
  if (!bidDraftLive()) return;
  await conn.transaction(async (trx) => {
    const row = await trx(TABLE).where({ bid_id: bidId }).first('result');
    await startQuote(trx, bidId, row?.result?.scope);
  }).catch((err) => logger.warn(`[bid-draft] quote not started for ${bidId}: ${errorTag(err)}`));
}

async function runRead(bidId, readId, emailed, added, meter = null) {
  try {
    const files = [];
    for (const doc of emailed) files.push({ name: doc.filename || 'attachment.pdf', attachment_id: doc.id, data: await gmailClient.getAttachment(doc.gmail_id, doc.gmail_attachment_id) });
    const result = await readDocuments([...files, ...added], meter);
    await saveRead(bidId, readId, result, Boolean(meter));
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

/** The portal's own read of a bid nobody has read (auto-read.js), start to finish. False when the bid is not its to read. */
async function readByItself(bidId, meter) {
  const emailed = await emailedPdfs(db, bidId);
  if (!emailed.length) return false;
  const claim = await claimRead(bidId, null, true);
  if (claim.error) return false;
  await runRead(bidId, claim.readId, emailed, [], meter);
  return true;
}

/** Saves what the operator typed for one requirement; an empty value goes back to the kit or the draft. */
async function saveAnswer({ bidId, readId, itemId, value }) {
  if (catalog.detectTaxId(value)) return { status: 400, error: catalog.TAX_ID_REFUSED };
  return db.transaction(async (trx) => {
    const row = await trx(TABLE).where({ bid_id: bidId }).forUpdate().first();
    if (!row?.result || row.read_id !== readId || (row.status === 'reading' && !isStale(row))) return { status: 409, error: 'This draft changed. Reload and try again.' };
    const req = row.result.requirements.find((entry) => entry.id === itemId);
    const kept = row.answers[itemId];
    if (!req && !kept) return { status: 404, error: 'Not found' };
    if (req && !acceptsAnswer(req, value)) return { status: 400, error: 'Change this in the Kit.' };
    const { [itemId]: _old, ...rest } = row.answers;
    const answers = value ? { ...rest, [itemId]: { value, label: req ? answerName(req) : kept.label } } : rest;
    await trx(TABLE).where({ bid_id: bidId }).update({ answers: JSON.stringify(answers), updated_at: trx.fn.now() });
    return { status: 200 };
  });
}

module.exports = { loadDraft, startDraft, readByItself, startSavedQuote, saveAnswer, draftPacket, approvePacket };
