'use strict';

/**
 * The packet of one bid draft: the answers, then the kit's papers, as one PDF. `packetOf` is pure and says what is in it;
 * its `id` is a fingerprint, so an approval holds only while nothing in the packet has changed. The PDF is built each time and
 * never stored (a kit W-9 is the only place a tax ID lives). Nothing here is sent to anyone.
 */
const { createHash } = require('crypto');
const PDFKit = require('pdfkit');
const { PDFDocument } = require('pdf-lib');
const kitFiles = require('../bid-kit-files');
const catalog = require('../../../shared/bid-kit-catalog.cjs');
const { printable, collect } = require('./pdf-words');
const { LETTER, MARGIN, PICTURES, RED, PacketError, writeLines, writeText, heading, signatureLine, addPaper } = require('./packet-draw');
const { proposalOf, buildProposal, buildPrices } = require('./packet-proposal');

// A short answer longer than this reads as a paragraph, not as a cell beside its name.
const CELL_CHARS = 300;
const REFERENCE_LABEL = { entity: 'Name', contactRole: 'Contact', phone: 'Phone', email: 'Email', contractPeriod: 'Contract', scope: 'Work', annualValue: 'Yearly value', publicOrPrivate: 'Type' };

// What a cover says about us, each only while it is signed off in the Kit.
const COVER_FACTS = ['legal_name', 'mailing_address', 'phone', 'email'];

const canAttach = (row) => row?.file_content_type === 'application/pdf' || PICTURES.includes(row?.file_content_type);
const isReady = (row, day) => ['ready', 'expiring'].includes(catalog.itemStatus(row, { today: day }));

const inCell = (answer) => !answer.long && answer.value.length <= CELL_CHARS && answer.value.split('\n').length <= 6;
const pick = ({ name, value }) => ({ name, value });

// A reference as label and value lines. Whatever the kit holds in `value` leads when the entity is not named.
function referenceLines(row) {
  const details = catalog.REFERENCE_DETAIL_KEYS.map((key) => [REFERENCE_LABEL[key], row.details?.[key]]).filter(([, value]) => value !== undefined && value !== null && value !== '');
  return (row.details?.entity || !row.value ? details : [['Name', row.value], ...details]).map(([name, value]) => ({ name, value: String(value) }));
}

// What one group of answers puts in the packet: all of them, or the ones of one part of a proposal.
function contentOf({ requirements, answers, missing, rows, ready }) {
  const reqs = new Map(requirements.map((req) => [req.id, req]));
  const mine = answers.filter((answer) => reqs.has(answer.id));
  const written = mine.filter((answer) => !['paper', 'done'].includes(answer.source));
  const kitPapers = mine.filter((answer) => answer.source === 'paper' && reqs.get(answer.id).kind === 'document')
    .map((answer) => ({ name: answer.name, row: rows.find((row) => row.kind === 'document' && row.item_key === reqs.get(answer.id).kit_key) }))
    // Two lines of one bid can ask for the same paper; it goes in once.
    .filter(({ row }, index, all) => !row || all.findIndex((other) => other.row?.id === row.id) === index);
  return {
    lines: written.filter(inCell).map(pick),
    long: written.filter((answer) => !inCell(answer)).map(pick),
    references: mine.some((answer) => reqs.get(answer.id).kind === 'reference') ? rows.filter((row) => row.kind === 'reference' && ready(row)).map(referenceLines) : [],
    papers: kitPapers.filter(({ row }) => canAttach(row)).map(({ name, row }) => ({ name, kit_item: row.id, signed_off: row.attested_at })),
    missing: missing.filter((gap) => reqs.has(gap.id)).map((gap) => gap.name),
    byHand: [
      ...mine.filter((answer) => answer.source === 'done').map((answer) => answer.name),
      ...kitPapers.filter(({ row }) => !canAttach(row)).map(({ name }) => name),
      ...requirements.filter((req) => req.kind === 'tax_id').map((req) => req.label),
    ],
  };
}

/**
 * @param view  what buildDraftView returned for this draft
 * @returns {{ id, lines, long, references, papers, missing, byHand, proposal, prices }} papers: kit rows to attach; byHand: what the bid
 *          needs that the PDF does not hold (a signed form, a bond, a tax ID blank, a Word file); proposal: the same answers in
 *          the agency's own order, only when the read found one; prices: only when they must go in their own file
 */
function packetOf({ bid, result, view, kitRows, today, dueDay, readAt, fileIds }) {
  const rows = kitRows.filter((row) => !row.archived_at);
  const ready = (row) => isReady(row, today) && isReady(row, dueDay || today);
  // An answer kept from an older read answers nothing this one asks, so it stays out of the packet.
  const contentFor = (requirements) => contentOf({ requirements, answers: view.answers, missing: view.missing, rows, ready });
  const isPrice = (req) => Boolean(result.packet?.separate_price) && req.kind === 'price';
  const prices = result.requirements.filter(isPrice);
  const facts = COVER_FACTS.map((key) => rows.find((row) => row.item_key === key && ready(row))?.value).filter(Boolean);
  const content = {
    title: bid.project_title || bid.package_name || 'Bid', agency: bid.gc_or_agency || bid.buyer_name || '', number: bid.solicitation_number || '',
    ...contentFor(result.requirements.filter((req) => !isPrice(req))),
    ...(result.packet?.sections.length ? { proposal: proposalOf({ result, facts, isPrice, contentFor }) } : {}),
    ...(prices.length ? { prices: { ...contentFor(prices), from: facts[0] } } : {}),
  };
  if (content.prices) {
    content.byHand.push('Prices');
    // A price still missing holds back Approve like any other answer.
    content.missing.push(...content.prices.missing);
  }
  // The read and the bid's emailed files count too: a new due date, a new read, or an addendum that arrives after Approve, takes the approval away.
  const id = createHash('sha256').update(JSON.stringify([content, bid.due_at ? new Date(bid.due_at).getTime() : null, readAt, [...fileIds].sort()])).digest('hex');
  return { id, due_at: bid.due_at || null, ...content };
}

/** The packet's own pages: who and what, the short answers, the written ones, the references and a place to sign. */
async function answerPages(packet) {
  const doc = new PDFKit({ size: LETTER, margin: MARGIN, info: { Title: printable(packet.title) } });
  const done = collect(doc);
  doc.fillColor('#111').font('Helvetica-Bold').fontSize(17).text(printable(packet.title));
  doc.font('Helvetica').fontSize(11);
  for (const line of [packet.agency, packet.number].filter(Boolean)) doc.text(printable(line));
  doc.moveDown(1);
  writeLines(doc, [...packet.lines, ...packet.missing.map((name) => ({ name, value: 'Missing', color: RED }))]);
  for (const { name, value } of packet.long) {
    heading(doc, name);
    writeText(doc, value);
  }
  packet.references.forEach((lines, index) => { heading(doc, `Reference ${index + 1}`); writeLines(doc, lines); });
  signatureLine(doc);
  doc.end();
  return done;
}

/** @returns {Promise<Buffer>} the whole packet, or throws PacketError with what to fix. */
async function buildPacket(packet) {
  if (packet.proposal) return buildProposal(packet);
  const out = await PDFDocument.load(await answerPages(packet));
  for (const paper of packet.papers) await addPaper(out, paper);
  return Buffer.from(await out.save());
}

const packetFileName = (packet) => kitFiles.safeFileName(`Bid - ${packet.title}.pdf`);

const pricesFileName = (packet) => (packet.prices ? kitFiles.safeFileName(`Prices - ${packet.title}.pdf`) : null);

module.exports = { packetOf, buildPacket, buildPrices, packetFileName, pricesFileName, PacketError };
