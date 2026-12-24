// Reads a SiteOne price bid (the PDF the rep sends) from its text layout: `pdftotext -layout`. Pure, no AI.
//
// One line of a bid is a cell of one or more text rows; its number, item, quantity and prices sit on the middle row, so
// a cell has as many text rows under that row as above it. "Item Note:" starts the rep's note.
//
// A bid whose lines do not add up to its printed subtotal is refused: a price read wrong is worse than none.
const ROW_PRICES = /\s(\d+)\s+([A-Z]{2})\s+([\d,]+\.\d{2,3})\s+([\d,]+\.\d{2})\s*$/;
const HEADER_ROW = /^\s*(?:\S*\s+)?Item #.*Item Desc/;
const END_ROW = /^\s*(?:Subtotal:|Tax Total:|Estimated Total:|Quoted price is for material only)/;

const amount = (text) => Number(String(text).replace(/,/g, ''));
const isoDay = (us) => { const [m, d, y] = us.split('/'); return `${y}-${m}-${d}`; };

// The table's text rows, page by page, without the headings and totals.
function tableRows(text) {
  return String(text).split('\f').map((page) => {
    const rows = page.split('\n');
    const header = rows.findIndex((row) => HEADER_ROW.test(row));
    const body = (header < 0 ? rows : rows.slice(header + 1)).filter((row) => row.trim());
    const end = body.findIndex((row) => END_ROW.test(row));
    return (end < 0 ? body : body.slice(0, end)).filter((row) => !/^\s*#(?:\s+Price)*\s*$/.test(row));
  });
}

// The middle rows of a page: they carry the bid's own line numbers, in order.
function numberedRows(rows, firstNumber) {
  const found = [];
  rows.forEach((row, index) => {
    const m = row.match(/^\s*(\d{1,3})\s+(\S+)(.*)$/);
    if (m && Number(m[1]) === firstNumber + found.length) found.push({ index, itemNumber: m[2], rest: m[3] });
  });
  return found;
}

function lineOf(lineNo, { itemNumber, rest }, above, below) {
  const prices = rest.match(ROW_PRICES);
  const desc = prices ? rest.slice(0, prices.index) : rest;
  const cell = [...above, desc, ...below].map((part) => part.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ');
  const [title, note] = cell.split(/\s*Item Note:\s*/);
  return {
    lineNo, itemNumber, title: title || null, note: note || null,
    quantity: prices ? Number(prices[1]) : null, uom: prices ? prices[2] : null,
    unitPrice: prices ? amount(prices[3]) : null, extended: prices ? amount(prices[4]) : 0,
    noLongerSold: /-NLA$/i.test(itemNumber),
  };
}

function pageLines(rows, firstNumber) {
  const middles = numberedRows(rows, firstNumber);
  let from = 0;
  return middles.map((middle, i) => {
    const above = rows.slice(from, middle.index);
    from = middle.index + 1 + above.length;
    return lineOf(firstNumber + i, middle, above, rows.slice(middle.index + 1, from));
  });
}

/** @returns {{ number, createdOn, expiresOn, lines: object[] }} Throws when the text is not a bid it can trust. */
function parseBidText(text) {
  const head = String(text).match(/^\s*(\d{2}\/\d{2}\/\d{4})\s+(\d{6,9})\s.*?(\d{2}\/\d{2}\/\d{4})\s*$/m);
  const subtotal = String(text).match(/Subtotal:\s*\$\s*([\d,]+\.\d{2})/);
  if (!head || !subtotal) throw new Error('not a SiteOne bid: no quote number, dates or subtotal');
  const lines = [];
  for (const rows of tableRows(text)) lines.push(...pageLines(rows, lines.length + 1));
  const wrong = lines.find((line) => line.unitPrice != null && Math.abs(line.quantity * line.unitPrice - line.extended) > 0.01 + line.quantity * 0.005);
  if (wrong) throw new Error(`bid ${head[2]}: line ${wrong.lineNo} does not multiply out to its total`);
  const sum = lines.reduce((total, line) => total + line.extended, 0);
  if (Math.abs(sum - amount(subtotal[1])) > 0.02) throw new Error(`bid ${head[2]}: its lines add up to ${sum.toFixed(2)}, not its subtotal ${subtotal[1]}`);
  return { number: head[2], createdOn: isoDay(head[1]), expiresOn: isoDay(head[3]), lines };
}

module.exports = { parseBidText };
