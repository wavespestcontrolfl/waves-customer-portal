'use strict';

// What a bid packet is drawn with: rows, headings, a line to sign and the kit's papers. Shared by the short packet (packet.js)
// and the proposal in the agency's own order (packet-proposal.js).
const { PDFDocument } = require('pdf-lib');
const sharp = require('sharp');
const kitFiles = require('../bid-kit-files');
const kitStore = require('../bid-kit-store');
const { printable } = require('./pdf-words');

const LETTER = [612, 792];
const MARGIN = 54;
const PICTURES = ['image/png', 'image/jpeg'];
const RED = '#b91c1c';

/** A failure whose message is safe to show on the page. */
class PacketError extends Error {}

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

const writeText = (doc, text) => doc.font('Helvetica').fontSize(11).fillColor('#111').text(printable(text), MARGIN, doc.y, { width: LETTER[0] - MARGIN * 2, lineGap: 2 });

function signatureLine(doc) {
  if (doc.y + 90 > LETTER[1] - MARGIN) doc.addPage();
  const at = doc.y + 56;
  for (const [label, left, width] of [['Signature', MARGIN, 220], ['Name and title', MARGIN + 240, 150], ['Date', MARGIN + 410, 94]]) {
    doc.moveTo(left, at).lineTo(left + width, at).lineWidth(0.75).stroke('#111');
    doc.font('Helvetica').fontSize(10).text(label, left, at + 4, { width });
  }
  doc.x = MARGIN;
  doc.y = at + 24;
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

module.exports = { LETTER, MARGIN, PICTURES, RED, PacketError, writeLines, writeText, heading, signatureLine, addPaper };
