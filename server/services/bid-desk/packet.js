'use strict';

/**
 * The packet of one bid draft: the answers, then the kit's papers, as one PDF. `packetOf` is pure and says what is in it;
 * its `id` is a fingerprint, so an approval holds only while nothing in the packet has changed. The PDF is built each time and
 * never stored (a kit W-9 is the only place a tax ID lives). Nothing here is sent to anyone.
 */
const { createHash } = require('crypto');
const PDFKit = require('pdfkit');
const { PDFDocument } = require('pdf-lib');
const sharp = require('sharp');
const kitFiles = require('../bid-kit-files');
const kitStore = require('../bid-kit-store');
const catalog = require('../../../shared/bid-kit-catalog.cjs');

const LETTER = [612, 792];
const MARGIN = 54;
const PICTURES = ['image/png', 'image/jpeg'];
// A short answer longer than this reads as a paragraph, not as a cell beside its name.
const CELL_CHARS = 300;
const REFERENCE_LABEL = { entity: 'Name', contactRole: 'Contact', phone: 'Phone', email: 'Email', contractPeriod: 'Contract', scope: 'Work', annualValue: 'Yearly value', publicOrPrivate: 'Type' };

/** A failure whose message is safe to show on the page. */
class PacketError extends Error {}

const canAttach = (row) => row?.file_content_type === 'application/pdf' || PICTURES.includes(row?.file_content_type);
const isReady = (row, day) => ['ready', 'expiring'].includes(catalog.itemStatus(row, { today: day }));

const inCell = (answer) => !answer.long && answer.value.length <= CELL_CHARS && answer.value.split('\n').length <= 6;
const pick = ({ name, value }) => ({ name, value });

// A reference as label and value lines. Whatever the kit holds in `value` leads when the entity is not named.
function referenceLines(row) {
  const details = catalog.REFERENCE_DETAIL_KEYS.map((key) => [REFERENCE_LABEL[key], row.details?.[key]]).filter(([, value]) => value !== undefined && value !== null && value !== '');
  return (row.details?.entity || !row.value ? details : [['Name', row.value], ...details]).map(([name, value]) => ({ name, value: String(value) }));
}

/**
 * @param view  what buildDraftView returned for this draft
 * @returns {{ id, lines, long, references, papers, missing, byHand }} papers: kit rows to attach; byHand: what the bid needs
 *          that the PDF does not hold (a signed form, a bond, a tax ID blank, a Word file)
 */
function packetOf({ bid, result, view, kitRows, today, dueDay, readAt, fileIds }) {
  const reqs = new Map(result.requirements.map((req) => [req.id, req]));
  // An answer kept from an older read answers nothing this one asks, so it stays out of the packet.
  const answers = view.answers.filter((answer) => reqs.has(answer.id));
  const written = answers.filter((answer) => !['paper', 'done'].includes(answer.source));
  const rows = kitRows.filter((row) => !row.archived_at);
  const kitPapers = answers.filter((answer) => answer.source === 'paper' && reqs.get(answer.id).kind === 'document')
    .map((answer) => ({ name: answer.name, row: rows.find((row) => row.kind === 'document' && row.item_key === reqs.get(answer.id).kit_key) }))
    // Two lines of one bid can ask for the same paper; it goes in once.
    .filter(({ row }, index, all) => !row || all.findIndex((other) => other.row?.id === row.id) === index);
  const asksReferences = answers.some((answer) => reqs.get(answer.id).kind === 'reference');
  const content = {
    title: bid.project_title || bid.package_name || 'Bid', agency: bid.gc_or_agency || bid.buyer_name || '', number: bid.solicitation_number || '',
    lines: written.filter(inCell).map(pick),
    long: written.filter((answer) => !inCell(answer)).map(pick),
    references: asksReferences ? rows.filter((row) => row.kind === 'reference' && isReady(row, today) && isReady(row, dueDay || today)).map(referenceLines) : [],
    papers: kitPapers.filter(({ row }) => canAttach(row)).map(({ name, row }) => ({ name, kit_item: row.id, signed_off: row.attested_at })),
    missing: view.missing.map((gap) => gap.name),
    byHand: [
      ...answers.filter((answer) => answer.source === 'done').map((answer) => answer.name),
      ...kitPapers.filter(({ row }) => !canAttach(row)).map(({ name }) => name),
      ...result.requirements.filter((req) => req.kind === 'tax_id').map((req) => req.label),
    ],
  };
  // The read and the bid's emailed files count too: a new due date, a new read, or an addendum that arrives after Approve, takes the approval away.
  const id = createHash('sha256').update(JSON.stringify([content, bid.due_at ? new Date(bid.due_at).getTime() : null, readAt, [...fileIds].sort()])).digest('hex');
  return { id, ...content };
}

// The built-in PDF letters cover Western European text. A sign outside them is spelled out, or shows as "?" so it is seen.
const SPELLED = { '\u2044': '/', '\u2212': '-', '\u2010': '-', '\u2011': '-', '\u2265': '>=', '\u2264': '<=', '\u2032': "'", '\u2033': '"', '\t': ' ', '\r': '' };
const PRINTS = /[\n\x20-\x7e\xa0-\xff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/;
const printChar = (char) => SPELLED[char] ?? (PRINTS.test(char) ? char : char.normalize('NFKD').replace(/[\u0300-\u036f\u200b-\u200f\ufe0f]/g, '').replace(/[^\n\x20-\x7e]/g, (part) => SPELLED[part] ?? '?'));
const printable = (text) => [...String(text ?? '').normalize('NFC')].map(printChar).join('');

const collect = (doc) => new Promise((resolve, reject) => {
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);
});

function writeLines(doc, lines) {
  const half = (LETTER[0] - MARGIN * 2) / 2;
  for (const { name, value, color = '#111' } of lines) {
    const [label, text] = [printable(name), printable(value)];
    doc.font('Helvetica').fontSize(11);
    const labelHeight = doc.heightOfString(label, { width: half - 12 });
    doc.font('Helvetica-Bold');
    const height = Math.max(labelHeight, doc.heightOfString(text, { width: half }));
    if (doc.y + height + 14 > LETTER[1] - MARGIN) doc.addPage();
    const top = doc.y;
    doc.font('Helvetica').text(label, MARGIN, top, { width: half - 12 });
    doc.font('Helvetica-Bold').fillColor(color).text(text, MARGIN + half, top, { width: half }).fillColor('#111');
    doc.moveTo(MARGIN, top + height + 5).lineTo(LETTER[0] - MARGIN, top + height + 5).lineWidth(0.5).stroke('#94a3b8');
    doc.x = MARGIN;
    doc.y = top + height + 12;
  }
}

const heading = (doc, text) => {
  if (doc.y + 60 > LETTER[1] - MARGIN) doc.addPage();
  doc.moveDown(0.8).font('Helvetica-Bold').fontSize(12).fillColor('#111').text(printable(text), MARGIN).moveDown(0.4);
};

/** The packet's own pages: who and what, the short answers, the written ones, the references and a place to sign. */
async function answerPages(packet) {
  const doc = new PDFKit({ size: LETTER, margin: MARGIN, info: { Title: printable(packet.title) } });
  const done = collect(doc);
  doc.fillColor('#111').font('Helvetica-Bold').fontSize(17).text(printable(packet.title));
  doc.font('Helvetica').fontSize(11);
  for (const line of [packet.agency, packet.number].filter(Boolean)) doc.text(printable(line));
  doc.moveDown(1);
  writeLines(doc, [...packet.lines, ...packet.missing.map((name) => ({ name, value: 'Missing', color: '#b91c1c' }))]);
  for (const { name, value } of packet.long) {
    heading(doc, name);
    doc.font('Helvetica').fontSize(11).text(printable(value), MARGIN, doc.y, { width: LETTER[0] - MARGIN * 2, lineGap: 2 });
  }
  packet.references.forEach((lines, index) => { heading(doc, `Reference ${index + 1}`); writeLines(doc, lines); });
  if (doc.y + 90 > LETTER[1] - MARGIN) doc.addPage();
  const at = doc.y + 56;
  for (const [label, left, width] of [['Signature', MARGIN, 220], ['Name and title', MARGIN + 240, 150], ['Date', MARGIN + 410, 94]]) {
    doc.moveTo(left, at).lineTo(left + width, at).lineWidth(0.75).stroke('#111');
    doc.font('Helvetica').fontSize(10).text(label, left, at + 4, { width });
  }
  doc.end();
  return done;
}

// Turned the way the phone held it, on white, and no larger than a printed page needs.
async function addPicture(out, bytes) {
  const jpeg = await sharp(bytes).rotate().resize({ width: 2200, height: 2200, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#fff' }).jpeg({ quality: 88 }).toBuffer();
  const picture = await out.embedJpg(jpeg);
  const { width, height } = picture.scaleToFit(LETTER[0] - MARGIN * 2, LETTER[1] - MARGIN * 2);
  out.addPage(LETTER).drawImage(picture, { x: (LETTER[0] - width) / 2, y: (LETTER[1] - height) / 2, width, height });
}

const openPdf = (bytes) => PDFDocument.load(bytes, { updateMetadata: false });
// Typed form fields become page text, or the copied pages could lose them. A form this cannot flatten is copied as it is.
async function flatPdf(bytes) {
  const source = await openPdf(bytes);
  try {
    if (source.getForm().getFields().length) source.getForm().flatten();
    return source;
  } catch {
    return openPdf(bytes);
  }
}

async function addPdf(out, bytes) {
  const source = await flatPdf(bytes);
  for (const page of await out.copyPages(source, source.getPageIndices())) out.addPage(page);
}

async function addPaper(out, paper) {
  const info = await kitStore.fileInfo(paper.kit_item);
  if (!info?.key) throw new PacketError(`${paper.name} has no file in the Kit.`);
  const bytes = await kitFiles.readFile(info.key);
  try {
    await (PICTURES.includes(info.contentType) ? addPicture(out, bytes) : addPdf(out, bytes));
  } catch {
    throw new PacketError(`${paper.name} could not be opened. It may be locked. Replace it in the Kit.`);
  }
}

/** @returns {Promise<Buffer>} the whole packet, or throws PacketError with what to fix. */
async function buildPacket(packet) {
  const out = await PDFDocument.load(await answerPages(packet));
  for (const paper of packet.papers) await addPaper(out, paper);
  return Buffer.from(await out.save());
}

const packetFileName = (packet) => kitFiles.safeFileName(`Bid - ${packet.title}.pdf`);

module.exports = { packetOf, buildPacket, packetFileName, PacketError };
