const PDFDocument = require('pdfkit');
const { drawFieldMasthead, drawFieldContinuationMasthead, drawFieldFooter } = require('./field-pdf');
const { PDF_COLORS: ink, PDF_TYPE } = require('./pdf-tokens');

// Helvetica's own letters have no sign for these two.
const printable = text => String(text).replace(/≥/g, '>=').replace(/≤/g, '<=');

/** A field document (an SOP, the mixing sheet) as a PDF buffer. `sections` are { title, lines }; a line is { text, url, alert, bold }, and a
 *  section with no title has no heading. */
function renderRowsPdf({ title, eyebrow, reference, tagline, footer, sections }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margins: { left: 40, right: 40, top: 46, bottom: 65 }, bufferPages: true });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    drawFieldMasthead(doc, { title, eyebrow, reference });
    // A page added mid-paragraph redraws the header, then puts the paragraph's type back.
    let type = { font: 'Helvetica', color: ink.body };
    const setType = () => doc.font(type.font).fontSize(PDF_TYPE.body).fillColor(type.color);
    doc.on('pageAdded', () => {
      drawFieldContinuationMasthead(doc, { title: `${title} · continued` });
      setType();
      doc.x = 40;
    });
    const heading = text => {
      if (doc.y > 659) doc.addPage();
      doc.font('Helvetica-Bold').fontSize(PDF_TYPE.h2).fillColor(ink.navy).text(printable(text), 40, doc.y, { width: 532 }).moveDown(0.3);
    };
    const line = ({ text, url, alert, bold }) => {
      type = { font: bold ? 'Helvetica-Bold' : 'Helvetica', color: (url && ink.blue) || (alert && ink.red) || ink.body };
      setType().text(printable(text), 40, doc.y, { width: 532, lineGap: 2, ...(url ? { link: url, underline: true } : {}) }).moveDown(0.45);
    };
    doc.x = 40;
    for (const section of sections) {
      if (!section.lines.length) continue;
      if (section.title) heading(section.title);
      section.lines.forEach(line);
    }
    const { count } = doc.bufferedPageRange();
    for (let i = 0; i < count; i++) {
      doc.switchToPage(i);
      drawFieldFooter(doc, { tagline, detail: `${footer}  /  ${i + 1} of ${count}` });
    }
    doc.end();
  });
}

module.exports = { renderRowsPdf };
