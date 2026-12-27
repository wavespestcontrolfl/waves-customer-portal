// The truck cards as a PDF: the same words as the screen (shared/truck-cards.cjs), in tables on the field page.
const PDFDocument = require('pdfkit');
const { truckCardSheets } = require('../../../shared/truck-cards.cjs');
const { FIELD_PDF_LAYOUT: page, drawFieldMasthead, drawFieldContinuationMasthead, drawFieldFooter } = require('./field-pdf');
const { PDF_COLORS: ink, PDF_TYPE } = require('./pdf-tokens');
const { printable } = require('./rows-pdf');

const PAD = 5;
const GAP = 2;
const TONES = { alert: ink.red, warn: ink.red, good: ink.green, muted: ink.muted };
const colorOf = ({ tone, badge }) => TONES[tone || badge] || ink.body;
const boldOf = ({ strong, badge }) => (strong || badge === 'alert' ? 'Helvetica-Bold' : 'Helvetica');

const MONTH_COLUMNS = [{ title: 'Month', size: 12 }, { title: 'How', size: 14 }, { title: 'Product', size: 40 }, { title: 'Spots', size: 34 }];
const monthRow = ({ month, kind, primary, spots }) => ({ cells: [[{ text: month, strong: true }], [{ text: kind }], [{ text: primary, strong: true }], [{ text: spots ? spots.replace('Spots: ', '') : '—' }]] });

const widthsOf = (columns) => {
  const total = columns.reduce((sum, { size }) => sum + size, 0);
  return columns.map(({ size }) => (size / total) * page.contentWidth);
};

const wordsOf = ({ lead, text }) => printable([lead, text].filter(Boolean).join(' '));

function cellHeight(doc, lines, width, size) {
  return lines.reduce((sum, line) => sum + doc.font(boldOf(line)).fontSize(size).heightOfString(wordsOf(line), { width }) + GAP, 0);
}

function drawCell(doc, lines, x, top, width, size) {
  let y = top;
  for (const line of lines) {
    const words = wordsOf(line);
    doc.font(boldOf(line)).fontSize(size).fillColor(colorOf(line)).text(words, x, y, { width });
    y += doc.heightOfString(words, { width }) + GAP;
  }
}

const tallest = (doc, cells, widths, size) => Math.max(...cells.map((lines, i) => cellHeight(doc, lines, widths[i] - PAD * 2, size))) + PAD * 2;

// A row stays on one page. One too tall for a whole page is set smaller.
function measureRow(doc, cells, widths) {
  let size = PDF_TYPE.caption;
  while (size > 5 && tallest(doc, cells, widths, size) > page.contentBottom - 110) size -= 0.5;
  return { size, height: tallest(doc, cells, widths, size) };
}

const nextPage = (doc, title) => { doc.addPage(); return drawFieldContinuationMasthead(doc, { title: `${title} · continued` }); };

function drawHead(doc, columns, widths, y) {
  const height = tallest(doc, columns.map(({ title }) => [{ text: title, strong: true }]), widths, PDF_TYPE.caption);
  doc.rect(page.left, y, page.contentWidth, height).fill(ink.band);
  let x = page.left;
  columns.forEach(({ title }, i) => {
    doc.font('Helvetica-Bold').fontSize(PDF_TYPE.caption).fillColor(ink.navy).text(title, x + PAD, y + PAD, { width: widths[i] - PAD * 2 });
    x += widths[i];
  });
  return y + height;
}

function drawTable(doc, sheet, { columns, rows }, top) {
  const widths = widthsOf(columns);
  const first = measureRow(doc, rows[0].cells, widths).height;
  let y = drawHead(doc, columns, widths, top + 30 + first > page.contentBottom ? nextPage(doc, sheet.title) : top);
  for (const { cells } of rows) {
    const { size, height } = measureRow(doc, cells, widths);
    if (y + height > page.contentBottom) y = drawHead(doc, columns, widths, nextPage(doc, sheet.title));
    let x = page.left;
    cells.forEach((lines, i) => { drawCell(doc, lines, x + PAD, y + PAD, widths[i] - PAD * 2, size); x += widths[i]; });
    y += height;
    doc.moveTo(page.left, y).lineTo(page.right, y).lineWidth(0.5).strokeColor(ink.rule).stroke();
  }
  return y + 16;
}

function drawItems(doc, sheet, items, top) {
  let y = top;
  for (const { tags = [], lead, text } of items) {
    const lines = [{ text: [...tags.map((tag) => tag.text), lead].join(' · '), strong: true, tone: tags[0]?.tone }, { text }];
    const height = cellHeight(doc, lines, page.contentWidth, PDF_TYPE.body) + 5;
    if (y + height > page.contentBottom) y = nextPage(doc, sheet.title);
    drawCell(doc, lines, page.left, y, page.contentWidth, PDF_TYPE.body);
    y += height;
  }
  return y + 10;
}

function drawBlock(doc, sheet, block, top) {
  let y = top;
  if (block.heading) {
    if (y + 80 > page.contentBottom) y = nextPage(doc, sheet.title);
    doc.font('Helvetica-Bold').fontSize(PDF_TYPE.lead).fillColor(TONES[block.tone] || ink.navy).text(printable(block.heading), page.left, y, { width: page.contentWidth });
    y = doc.y + 6;
  }
  if (block.items) return drawItems(doc, sheet, block.items, y);
  return drawTable(doc, sheet, block.months ? { columns: MONTH_COLUMNS, rows: block.months.map(monthRow) } : block, y);
}

// The logo is on the first page only: each copy of it adds half a megabyte to what is shared.
function drawTitle(doc, title, asOfDate, isFirst) {
  if (isFirst) return drawFieldMasthead(doc, { title, eyebrow: 'Truck card', reference: asOfDate });
  const top = drawFieldContinuationMasthead(doc, { title: `Truck card · ${asOfDate}` });
  doc.font('Helvetica-Bold').fontSize(19).fillColor(ink.navy).text(title, page.left, top, { width: page.contentWidth });
  return doc.y + 10;
}

// Each sheet starts on its own page, so one can be taken out for a truck.
function drawSheet(doc, sheet, asOfDate, isFirst) {
  doc.addPage();
  let y = drawTitle(doc, printable(sheet.title), asOfDate, isFirst);
  if (sheet.subtitle) {
    doc.font('Helvetica').fontSize(PDF_TYPE.body).fillColor(ink.body).text(printable(sheet.subtitle), page.left, y, { width: page.contentWidth });
    y = doc.y + 10;
  }
  for (const block of sheet.blocks) y = drawBlock(doc, sheet, block, y);
  if (!sheet.blocks.length) doc.font('Helvetica').fontSize(PDF_TYPE.body).fillColor(ink.muted).text('None in stock.', page.left, y);
}

/** `choice` is { sheet, inStockOnly }, as the screen shows them. */
function truckCardsPdf(data, choice) {
  const sheets = truckCardSheets(data, choice);
  return new Promise((resolve, reject) => {
    // No bottom margin of its own: this file starts each page itself.
    const doc = new PDFDocument({ size: 'LETTER', margins: { left: 40, right: 40, top: 46, bottom: 0 }, bufferPages: true, autoFirstPage: false });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve({ buffer: Buffer.concat(chunks), filename: `waves-truck-cards-${choice.sheet === 'all' ? '' : `${choice.sheet.replace('_', '-')}-`}${data.asOfDate}.pdf` }));
    doc.on('error', reject);
    sheets.forEach((sheet, i) => drawSheet(doc, sheet, data.asOfDate, i === 0));
    const { count } = doc.bufferedPageRange();
    for (let i = 0; i < count; i++) {
      doc.switchToPage(i);
      drawFieldFooter(doc, { tagline: 'Truck card', detail: `${data.asOfDate}  /  ${i + 1} of ${count}` });
    }
    doc.end();
  });
}

module.exports = { truckCardsPdf };
