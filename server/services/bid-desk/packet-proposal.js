'use strict';

/**
 * A proposal in the agency's own order (owner 2026-12-30, from a sample he looked at): a cover, a page that says where each part
 * is answered, then every part under the agency's name for it with its papers behind it, all pages numbered in one run. Used
 * only when the read found an order (draft-reader.js `packet`); any other bid keeps the short packet. When the agency wants
 * prices apart, they are left out here and come as their own file, with an order or without one.
 */
const path = require('path');
const PDFKit = require('pdfkit');
const { PDFDocument, StandardFonts, degrees, rgb } = require('pdf-lib');
const sharp = require('sharp');
const { etDateString, formatETDateWithYear, formatETTime } = require('../../utils/datetime-et');
const { printable, collect } = require('./pdf-words');
const { LETTER, MARGIN, RED, writeLines, writeText, heading, signatureLine, addPaper } = require('./packet-draw');

const NAVY = '#04395E';
const GREY = '#475569';
const RULE = '#cbd5e1';
const RIGHT = LETTER[0] - MARGIN;
const LOGO = path.join(__dirname, '..', '..', 'assets', 'brand', 'waves-logo.png');
const APART = 'In a separate file';
const COLUMNS = { number: [MARGIN, 34], title: [MARGIN + 40, 300], points: [MARGIN + 350, 90], page: [RIGHT - 60, 60] };

/** The answers part by part. `contentFor(requirements)` is packet.js's own, so a part holds what the short packet would. */
function proposalOf({ result, facts, isPrice, contentFor }) {
  const { sections } = result.packet;
  const part = (requirements) => ({ ...contentFor(requirements.filter((req) => !isPrice(req))), pricesApart: requirements.some(isPrice) });
  const numbers = sections.map((section) => section.number);
  const loose = result.requirements.filter((req) => !numbers.includes(req.section));
  return {
    facts,
    sections: [
      ...sections.map(({ number, title, points, signed }) => ({ number: String(number), title, points, signed, ...part(result.requirements.filter((req) => req.section === number)) })),
      ...(loose.length ? [{ number: '', title: 'Other answers', points: '', signed: false, ...part(loose) }] : []),
    ],
  };
}

const newDoc = (title) => new PDFKit({ size: LETTER, margin: MARGIN, info: { Title: printable(title) } });
const missingLines = (names) => names.map((name) => ({ name, value: 'Missing', color: RED }));

function sectionTitle(doc, { number, title }) {
  if (doc.y + 130 > LETTER[1] - MARGIN) doc.addPage();
  if (doc.y > MARGIN + 1) doc.y += 18;
  doc.font('Helvetica-Bold').fontSize(16).fillColor(NAVY).text(printable([number, title].filter(Boolean).join('  ')), MARGIN, doc.y, { width: RIGHT - MARGIN });
  doc.moveTo(MARGIN, doc.y + 4).lineTo(RIGHT, doc.y + 4).lineWidth(1.2).stroke(NAVY);
  doc.y += 14;
  doc.fillColor('#111');
}

// A name that only repeats the part's own title is not printed again.
function writeSection(doc, section) {
  sectionTitle(doc, section);
  for (const { name, value } of section.long) {
    if (name !== section.title) heading(doc, name);
    writeText(doc, value);
  }
  if (section.long.length) doc.y += 10;
  writeLines(doc, [
    ...section.lines, ...missingLines(section.missing),
    ...section.papers.map(({ name }) => ({ name, value: 'Attached' })),
    ...[...section.byHand, ...(section.pricesApart ? ['Prices'] : [])].map((name) => ({ name, value: APART })),
  ]);
  section.references.forEach((lines, index) => { heading(doc, `Reference ${index + 1}`); writeLines(doc, lines); });
  if (section.signed) signatureLine(doc);
}

async function addPages(out, bytes) {
  const source = await PDFDocument.load(bytes);
  for (const page of await out.copyPages(source, source.getPageIndices())) out.addPage(page);
}

// The parts run on from one another; one with papers ends its page, so its papers sit right behind it.
async function writeBody(packet) {
  const { sections } = packet.proposal;
  const out = await PDFDocument.create();
  const ours = new Set();
  const starts = [];
  let open = null;
  const page = () => {
    if (open) return open.doc;
    const doc = newDoc(packet.title);
    open = { doc, done: collect(doc), first: out.getPageCount(), pages: 1 };
    doc.on('pageAdded', () => { open.pages += 1; });
    return doc;
  };
  const close = async () => {
    if (!open) return;
    for (let index = 0; index < open.pages; index += 1) ours.add(open.first + index);
    open.doc.end();
    await addPages(out, await open.done);
    open = null;
  };
  for (const section of sections) {
    const doc = page();
    // The title can move to a new page, so where it starts is read once it could no longer move.
    if (doc.y + 130 > LETTER[1] - MARGIN) doc.addPage();
    starts.push(open.first + open.pages);
    writeSection(doc, section);
    if (section.papers.length) await close();
    for (const paper of section.papers) await addPaper(out, paper);
  }
  if (!sections.some((section) => section.signed)) signatureLine(page());
  await close();
  return { out, starts, ours };
}

function cover(doc, packet, logo) {
  doc.image(logo, MARGIN, MARGIN, { width: 96 });
  doc.font('Helvetica-Bold').fontSize(28).fillColor(NAVY).text(printable(packet.title), MARGIN, 250, { width: RIGHT - MARGIN, height: 200, ellipsis: true });
  if (packet.agency) doc.moveDown(0.4).font('Helvetica').fontSize(14).fillColor(GREY).text(printable(`Proposal for ${packet.agency}`), { width: RIGHT - MARGIN, height: 60, ellipsis: true });
  const lines = [['Request number', packet.number], ['Closing', packet.due_at ? `${formatETDateWithYear(etDateString(new Date(packet.due_at)))}, ${formatETTime(new Date(packet.due_at))} ET` : ''], ['Submitted by', packet.proposal.facts.join('\n')]].filter(([, value]) => value);
  doc.y = 560;
  doc.moveTo(MARGIN, 548).lineTo(RIGHT, 548).lineWidth(1.2).stroke(NAVY);
  for (const [name, value] of lines) {
    const top = doc.y;
    doc.font('Helvetica').fontSize(11).fillColor(GREY).text(name, MARGIN, top);
    doc.font('Helvetica-Bold').fillColor(NAVY).text(printable(value), MARGIN + 130, top, { width: RIGHT - MARGIN - 130 });
    doc.y += 8;
  }
}

function contentsRow(doc, cells, bold = false) {
  doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10.5).fillColor(bold ? NAVY : '#111');
  const height = Math.max(...['title', 'points'].map((key) => doc.heightOfString(printable(cells[key]) || ' ', { width: COLUMNS[key][1] })));
  if (doc.y + height + 12 > LETTER[1] - MARGIN) doc.addPage();
  const top = doc.y;
  for (const [key, [left, width]] of Object.entries(COLUMNS)) doc.text(printable(cells[key]), left, top, { width, align: key === 'page' ? 'right' : 'left' });
  doc.moveTo(MARGIN, top + height + 5).lineTo(RIGHT, top + height + 5).lineWidth(0.5).stroke(bold ? NAVY : RULE);
  doc.y = top + height + 11;
}

// The page numbers are known only once the parts are laid out, so this is drawn after them.
async function frontPages(packet, starts, before, logo) {
  const doc = newDoc(packet.title);
  const done = collect(doc);
  cover(doc, packet, logo);
  doc.addPage();
  sectionTitle(doc, { title: 'Where each part is answered' });
  const { sections } = packet.proposal;
  const scored = sections.some((section) => section.points);
  contentsRow(doc, { number: 'Part', title: 'What was asked for', points: scored ? 'Points' : '', page: 'Page' }, true);
  sections.forEach(({ number, title, points }, index) => contentsRow(doc, { number, title, points, page: String(starts[index] + before) }));
  doc.end();
  return done;
}

// Where a point of the page as it is seen falls on a page stored on its side.
const TURNED = {
  0: ({ x, y }) => [x, y], 90: ({ x, y, width }) => [width - y, x], 180: ({ x, y, width, height }) => [width - x, height - y], 270: ({ x, y, height }) => [y, height - x],
};

function numberPage(page, font, { left, right }) {
  const turn = ((page.getRotation().angle % 360) + 360) % 360;
  const box = page.getCropBox();
  const across = turn % 180 ? box.height : box.width;
  const write = (words, x) => {
    const [px, py] = TURNED[turn]({ x, y: 24, width: box.width, height: box.height });
    page.drawText(words, { x: box.x + px, y: box.y + py, size: 8.5, font, color: rgb(0.28, 0.33, 0.41), rotate: degrees(turn) });
  };
  if (left) write(left, MARGIN);
  write(right, across - MARGIN - font.widthOfTextAtSize(right, 8.5));
}

/** @returns {Promise<Buffer>} the whole proposal, or throws PacketError with what to fix. */
async function buildProposal(packet) {
  const logo = await sharp(LOGO).resize({ width: 400 }).png().toBuffer();
  const body = await writeBody(packet);
  const before = (await PDFDocument.load(await frontPages(packet, body.starts, 0, logo))).getPageCount();
  const out = await PDFDocument.load(await frontPages(packet, body.starts, before, logo));
  for (const page of await out.copyPages(body.out, body.out.getPageIndices())) out.addPage(page);
  const font = await out.embedFont(StandardFonts.Helvetica);
  const pages = out.getPages();
  const name = printable([packet.proposal.facts[0], packet.number].filter(Boolean).join('  |  ')).slice(0, 90);
  pages.forEach((page, index) => numberPage(page, font, { left: index < before || body.ours.has(index - before) ? name : '', right: `Page ${index + 1} of ${pages.length}` }));
  return Buffer.from(await out.save());
}

/** The prices as their own file, or null when the agency wants them in the packet. */
async function buildPrices(packet) {
  const { prices } = packet;
  if (!prices) return null;
  const doc = newDoc(`Prices, ${packet.title}`);
  const done = collect(doc);
  sectionTitle(doc, { title: 'Prices' });
  for (const line of [packet.title, packet.agency, packet.number, prices.from].filter(Boolean)) writeText(doc, line);
  doc.y += 14;
  writeLines(doc, [...prices.lines, ...prices.long, ...missingLines(prices.missing)]);
  signatureLine(doc);
  doc.end();
  return done;
}

module.exports = { proposalOf, buildProposal, buildPrices };
