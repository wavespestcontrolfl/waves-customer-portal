'use strict';

/**
 * Bid drafting (GATE_BID_DRAFT, dark): one draft per bid, made when a person taps Draft, or by the portal itself for a new
 * bid that fits our work (auto-read.js). Each read is paid, so a second one while one runs is refused. The files are the bid's
 * emails and their attachments, the files SAM.gov lists for it, and any the person adds (draft-files.js says which kinds);
 * added files are read and dropped, never stored. A finished read also fills a blank agency and due date
 * (rules.js readPatch) and starts the bid's unpriced quote (draft-quote.js). Nothing here is sent to anyone, sets a price, signs or submits.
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
const { shortDateET } = require('../admin-alert-names');
const { readDocuments, DraftReadError, MAX_BYTES, READ_BUDGET_MS } = require('./draft-reader');
const { formatOf, cannotRead, emailWords } = require('./draft-files');
const { downloadFile } = require('./sam-files');
const { buildDraftView, acceptsAnswer, answerName } = require('./draft-view');
const { startQuote } = require('./draft-quote');
const { readPatch } = require('./rules');
const { packetOf, buildPacket, buildPrices, packetFileName, pricesFileName } = require('./packet');

const TABLE = 'bid_drafts';
const OPEN = ['new', 'bid'];
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const STALE_MS = READ_BUDGET_MS + 3 * 60 * 1000;
const STOPPED = 'The read stopped before it finished. Tap Draft again.';
const CHANGED = 'The packet changed. Check it again.';
const FAILED = 'The files could not be read. Try again.';

const actorOf = (id) => (UUID.test(String(id || '')) ? id : null);
// An email shorter than this says nothing to read ("See attached.").
const EMAIL_WORDS_MIN = 40;
// A bid that came from a person, not a portal: its email can be the whole request. A portal's notice only points to its site.
const FROM_A_PERSON = ['email_subject', 'manual'];

const emailFile = (mail) => ({ id: mail.id, name: `Email, ${shortDateET(mail.received_at)}.txt`, words: emailWords(mail), sent: mail.received_at });
const attachedFile = (doc) => ({ id: doc.id, name: formatOf(doc.filename) ? doc.filename : `${doc.filename || 'attachment'}.pdf`, gmail: [doc.gmail_id, doc.gmail_attachment_id], sent: doc.received_at });
const samFile = ({ id, name }) => ({ id, name });

// Fetches one listed file. Only a paid read calls this, so opening the page fetches nothing.
async function fetchFile({ id, words, gmail }) {
  if (words) return Buffer.from(words);
  return gmail ? gmailClient.getAttachment(...gmail) : downloadFile(id, MAX_BYTES);
}

/**
 * Everything on one bid Draft can read, oldest first, each { id, name } and what fetchFile needs, and the names of the files it cannot.
 * Name and size do not prove two files are the same, so every one is listed; the read drops exact copies.
 */
async function bidFiles(conn, bidId) {
  const linked = () => conn('bid_opportunity_emails as l').join('emails as e', 'e.id', 'l.email_id').where('l.bid_id', bidId).orderBy('l.received_at');
  const mails = await linked().select('e.id', 'e.received_at', 'e.body_text', 'e.body_html');
  const attached = await linked().join('email_attachments as a', 'a.email_id', 'e.id').whereNotNull('a.gmail_attachment_id')
    .orderBy([{ column: 'a.created_at' }, { column: 'a.id' }])
    .select('a.id', 'a.filename', 'a.mime_type', 'a.gmail_attachment_id', 'e.gmail_id', 'e.received_at');
  const listed = (await conn('bid_opportunities').where({ id: bidId }).first('source_files'))?.source_files;
  return {
    files: [
      ...mails.filter((mail) => emailWords(mail).length >= EMAIL_WORDS_MIN).map(emailFile),
      ...attached.filter((doc) => formatOf(doc.filename, doc.mime_type)).map(attachedFile),
      ...(listed || []).filter((file) => formatOf(file.name)).map(samFile),
    ],
    unreadable: [...attached.map((doc) => doc.filename), ...(listed || []).map((file) => file.name)].filter(cannotRead),
  };
}

const isStale = (row) => row.status === 'reading' && Date.now() - new Date(row.started_at).getTime() > STALE_MS;

// A saved draft as it stands now: what the page shows and what its packet holds.
async function stateOf(bid, row, files) {
  const [today, dueDay, kitRows] = [catalog.etToday(), bid.due_at ? etDateString(new Date(bid.due_at)) : null, await kitStore.listItems()];
  const view = buildDraftView({ result: row.result, answers: row.answers, kitRows, today, dueDay });
  const packet = packetOf({ bid, result: row.result, view, kitRows, today, dueDay, readAt: row.read_at, fileIds: files.map((file) => file.id) });
  return { view, packet };
}

/** What the page shows for one bid row: null while the gate is off, so the page is as it was. */
async function loadDraft(bid) {
  if (!bidDraftLive()) return null;
  const [row, found] = await Promise.all([db(TABLE).where({ bid_id: bid.id }).first(), bidFiles(db, bid.id)]);
  const list = { files: found.files.map(({ id, name }) => ({ id, name })), unreadable: found.unreadable };
  if (!row) return { status: 'none', ...list };
  const status = isStale(row) ? 'failed' : row.status;
  const { view, packet } = row.result ? await stateOf(bid, row, found.files) : {};
  return {
    status, ...list, read_id: row.read_id, documents: row.result?.documents || [], ...view,
    packet: packet ? { id: packet.id, file_name: packetFileName(packet), prices_file_name: pricesFileName(packet), by_hand: packet.byHand, approved: isApproved(row, packet) } : null,
    error: status === 'failed' ? (isStale(row) ? STOPPED : row.error || FAILED) : null,
  };
}

const isApproved = (row, packet) => !packet.missing.length && row.approved_packet === packet.id;

/** The packet as it stands now, or its prices when they go in their own file, as a PDF. Null when there is none. Nothing is stored. */
async function draftPacket(bid, { prices = false } = {}) {
  const row = await db(TABLE).where({ bid_id: bid.id }).first();
  if (!row?.result) return null;
  return (prices ? buildPrices : buildPacket)((await stateOf(bid, row, (await bidFiles(db, bid.id)).files)).packet);
}

/** Approves exactly the packet the person had on the page; anything that changed since is refused. It sends nothing. */
async function approvePacket({ bidId, packetId, actorId }) {
  return db.transaction(async (trx) => {
    const bid = await trx('bid_opportunities').where({ id: bidId }).forUpdate().first();
    if (!bid) return { status: 404, error: 'Not found' };
    if (!OPEN.includes(bid.status)) return { status: 409, error: 'This bid is already decided.' };
    const row = await trx(TABLE).where({ bid_id: bidId }).forUpdate().first();
    if (!row?.result || (row.status === 'reading' && !isStale(row))) return { status: 409, error: CHANGED };
    const { packet } = await stateOf(bid, row, (await bidFiles(trx, bidId)).files);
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
    const bid = await trx('bid_opportunities').where({ id: bidId }).forUpdate().first('id', 'status', 'gc_or_agency', 'due_at'); // bid, then draft: the order claimRead locks in
    const saved = await settle(bidId, readId, { status: 'ready', result: JSON.stringify(result), read_at: new Date() }, trx);
    const found = saved && OPEN.includes(bid.status) ? readPatch(bid, result) : {};
    if (Object.keys(found).length) await trx('bid_opportunities').where({ id: bidId }).update({ ...found, updated_at: trx.raw('clock_timestamp()') });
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

async function runRead(bidId, readId, chosen, added, meter = null) {
  try {
    const files = [];
    for (const file of chosen) files.push({ name: file.name, attachment_id: file.id, sent: file.sent, data: await fetchFile(file) });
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
  if (!attachmentIds.length && !added.length) return { status: 400, error: 'Add a file first.' };
  const chosen = (await bidFiles(db, bidId)).files.filter((file) => attachmentIds.includes(file.id));
  if (chosen.length !== attachmentIds.length) return { status: 409, error: 'The files on this bid changed. Reload and try again.' };
  const claim = await claimRead(bidId, actorId);
  if (claim.error) return claim;
  return { status: 202, finished: runRead(bidId, claim.readId, chosen, added) };
}

/** The portal's own read of a bid nobody has read (auto-read.js), start to finish. False when the bid is not its to read. */
async function readByItself(bidId, meter) {
  const { files } = await bidFiles(db, bidId);
  const { source } = await db('bid_opportunities').where({ id: bidId }).first('source');
  if (!files.some((file) => !file.words || FROM_A_PERSON.includes(source))) return false;
  const claim = await claimRead(bidId, null, true);
  if (claim.error) return false;
  await runRead(bidId, claim.readId, files, [], meter);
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
