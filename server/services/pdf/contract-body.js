// The agreement text, set as headings, facts, bullets and paragraphs. The words
// come from contract_text_snapshot and are never changed: this file only decides
// how each line looks and which short lines continue the line above them.
const { PDF_COLORS } = require('./pdf-tokens');
const { drawFieldSectionHeading } = require('./field-pdf');

const FONT_SIZE = 10.5;
const FACT = /^([^:.]{2,40}): (.+)$/;
const BULLET = /^- /;
const BOLD = /^\*\*(.+)\*\*$/;
const LEAD_IN = /^([A-Z]\S*(?: \S+){0,2}): (.+)$/s;
// A capitals line with a sentence break inside it is running text, not a title.
const isCapitals = (text) => text === text.toUpperCase() && /[A-Z]/.test(text) && !/\. /.test(text);

// A hard-wrapped line continues the one above; a finished sentence, a bullet, a
// bold line, a capitals line or a "Label: value" line stands on its own.
function continuesPrevious(line, previous, rawPrevious) {
  if (!previous || /[.:)]$|^•/.test(previous) || BOLD.test(previous) || isCapitals(previous)) return false;
  if (BOLD.test(line) || BULLET.test(line) || /^[A-Z][^:.]{2,60}: /.test(line)) return false;
  const wasWrapped = rawPrevious.length > 50 && rawPrevious.length <= 100;
  return /^[a-z(]/.test(line) || wasWrapped;
}

function joinWrappedLines(raw) {
  const lines = [];
  raw.forEach((line, index) => {
    if (continuesPrevious(line, lines[lines.length - 1], raw[index - 1])) lines[lines.length - 1] += ` ${line}`;
    else lines.push(line);
  });
  return lines;
}

function styledLine(line) {
  const bold = BOLD.exec(line);
  const text = bold ? bold[1].trim() : line;
  if (BULLET.test(text)) return { kind: 'bullet', text: text.slice(2) };
  if (isCapitals(text) && text.length < 90) return { kind: 'title', text };
  return { kind: bold ? 'bold' : 'text', text };
}

function paragraphBlock(raw, index, isLast) {
  const lines = joinWrappedLines(raw);
  if (raw.length > 1 && index < 2 && raw.every((line) => FACT.test(line))) {
    return { type: 'facts', rows: raw.map((line) => FACT.exec(line).slice(1, 3)) };
  }
  const [only] = lines;
  if (lines.length > 1 || BULLET.test(only) || BOLD.test(only)) return { type: 'lines', lines: lines.map(styledLine) };
  if (only.length < 70 && !/[.:;]$/.test(only) && !isLast) return { type: 'heading', text: only };
  const lead = LEAD_IN.exec(only);
  return lead ? { type: 'paragraph', lead: `${lead[1]}: `, text: lead[2] } : { type: 'paragraph', lead: '', text: only };
}

// The title and the customer's name already print above the body, so a body that
// repeats exactly those does not print them twice.
function contractBodyBlocks(bodyText, { title = '', recipient = '' } = {}) {
  const repeatsRecipient = (line) => {
    const fact = FACT.exec(line);
    return Boolean(recipient && fact && /^(Customer|Prepared for)$/.test(fact[1]) && fact[2] === recipient);
  };
  const paragraphs = String(bodyText || '').split(/\n\s*\n/)
    .map((paragraph) => paragraph.split('\n').map((line) => line.trim()).filter(Boolean))
    .filter((lines) => lines.length);
  if (paragraphs[0]?.length === 1 && paragraphs[0][0] === title) paragraphs.shift();
  return paragraphs
    .map((lines, index) => (index < 2 ? lines.filter((line) => !repeatsRecipient(line)) : lines))
    .filter((lines) => lines.length)
    .map((lines, index, all) => paragraphBlock(lines, index, index === all.length - 1));
}

// `onFont` tells the caller which body font is live, so its page-break handler can
// put it back after drawing the next page's header.
function drawContractBody(doc, blocks, { x, width, bottom, keepWithLast = 0, onFont }) {
  const use = (font, color = PDF_COLORS.body) => {
    onFont(font);
    doc.font(font).fontSize(FONT_SIZE).fillColor(color);
  };
  const height = (text, font, w = width) => {
    doc.font(font).fontSize(FONT_SIZE);
    return doc.heightOfString(text, { width: w, lineGap: 2.5 });
  };
  const room = (needed) => { if (doc.y + Math.min(needed, 400) > bottom) doc.addPage(); };

  const drawLine = ({ kind, text }, next) => {
    const bullet = kind === 'bullet';
    const font = kind === 'title' || kind === 'bold' ? 'Helvetica-Bold' : 'Helvetica';
    const indent = bullet ? 14 : 0;
    const keepNext = kind === 'title' && next ? height(next.text, 'Helvetica') + 8 : 0;
    room(height(text, font, width - indent) + keepNext);
    const top = doc.y;
    if (bullet) doc.circle(x + 4, top + 5, 1.6).fill(PDF_COLORS.blue);
    use(font, kind === 'title' ? PDF_COLORS.navy : PDF_COLORS.body);
    doc.text(text, x + indent, top, { width: width - indent, lineGap: 2.5 });
    doc.y += 2;
  };

  const draw = {
    facts: ({ rows }) => rows.forEach(([label, value]) => {
      room(height(value, 'Helvetica', width - 126) + 3);
      const top = doc.y;
      use('Helvetica', PDF_COLORS.muted);
      doc.text(label, x, top, { width: 120 });
      const labelBottom = doc.y;
      use('Helvetica');
      doc.text(value, x + 126, top, { width: width - 126 });
      doc.y = Math.max(doc.y, labelBottom) + 3;
    }),
    lines: ({ lines }, isLast) => {
      const own = lines.reduce((sum, line) => sum + height(line.text, 'Helvetica') + 2, 0);
      if (isLast && keepWithLast) room(own + keepWithLast);
      lines.forEach((line, index) => drawLine(line, lines[index + 1]));
    },
    paragraph: ({ lead, text }, isLast) => {
      room(height(lead + text, 'Helvetica') + (isLast ? keepWithLast : 0));
      if (lead) {
        use('Helvetica-Bold', PDF_COLORS.navy);
        doc.text(lead, x, doc.y, { width, lineGap: 2.5, continued: true });
      }
      use('Helvetica');
      if (lead) doc.text(text, { width, lineGap: 2.5 });
      else doc.text(text, x, doc.y, { width, lineGap: 2.5 });
    },
  };

  blocks.forEach((block, index) => {
    if (block.type === 'heading') {
      room(100);
      doc.y = drawFieldSectionHeading(doc, block.text, x, doc.y + 4, width);
      return;
    }
    draw[block.type](block, index === blocks.length - 1);
    doc.y += 8;
  });
  onFont(null);
  doc.font('Helvetica');
}

module.exports = { contractBodyBlocks, drawContractBody };
