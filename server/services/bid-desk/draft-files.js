'use strict';

/**
 * The files a bid's Draft can read. A PDF is read as it is. An email, a Word or Excel file and plain text become a PDF of
 * their words, so one reader, one page limit and one price cover them all. Nothing here is stored, and no model is called.
 */
const path = require('path');
const { unzipSync } = require('fflate');
const { Parser } = require('xml2js');
const PDFKit = require('pdfkit');
const { htmlToText } = require('./detector');
const { printable, collect } = require('./pdf-words');

// What a file may unpack to: a real scope of work is far smaller, and a zip can claim to be small and not be.
const MAX_UNPACKED = 40 * 1024 * 1024;
// About 130 pages of words, past the reader's page limit: a longer file is refused there, never read in part.
const MAX_WORDS = 800000;
const MAX_CELLS = 2000000;
const MAX_SPAN = 60;
const READS = { '.pdf': 'pdf', '.docx': 'docx', '.xlsx': 'xlsx', '.xlsm': 'xlsx', '.txt': 'text', '.csv': 'text' };
// Files a bid can hold that Draft cannot open. Pictures are left out: most are logos in a signature.
const CANNOT_READ = new Set(['.doc', '.xls', '.xlsb', '.rtf', '.odt', '.ods', '.ppt', '.pptx', '.zip', '.rar', '.7z', '.dwg', '.msg', '.eml', '.pages', '.numbers']);

const extOf = (name) => path.extname(String(name || '')).toLowerCase();
/** A name to show in place of one that cannot be, still saying what kind of file it is. */
const plainName = (name, number) => `File ${number}${READS[extOf(name)] ? extOf(name) : '.pdf'}`;
/** 'pdf' | 'docx' | 'xlsx' | 'text' | null, from the file's name; a PDF with no name is known by its type. */
const formatOf = (name, mime = '') => READS[extOf(name)] || (/pdf/i.test(mime || '') ? 'pdf' : null);
const cannotRead = (name) => CANNOT_READ.has(extOf(name));

// The bytes a file of each kind starts with, so a renamed file is refused before a read is paid for.
const STARTS = { pdf: '%PDF-', docx: 'PK', xlsx: 'PK' };
const looksRight = (name, data) => {
  const format = formatOf(name) || 'pdf';
  return (!STARTS[format] || data.subarray(0, STARTS[format].length).toString('latin1') === STARTS[format]);
};

// ---------- Office files ----------

function unpack(data, wanted) {
  let size = 0;
  return unzipSync(data, {
    filter: ({ name, originalSize }) => {
      if (!wanted.test(name)) return false;
      size += originalSize;
      if (size > MAX_UNPACKED) throw new Error('unpacks too large');
      return true;
    },
  });
}

// Each element as { name, attrs, text, children } with its children in the order they are written.
async function xml(bytes) {
  const parser = new Parser({ explicitRoot: false, explicitChildren: true, preserveChildrenOrder: true, charsAsChildren: true, includeWhiteChars: true });
  return parser.parseStringPromise(Buffer.from(bytes).toString('utf8'));
}
const nameOf = (node) => node['#name'].replace(/^.*:/, '');
const kids = (node, name) => (node?.$$ || []).filter((child) => !name || nameOf(child) === name);
const attr = (node, name) => node?.$?.[name];

const BREAKS = { tab: '\t', br: '\n', cr: '\n', noBreakHyphen: '-' };
// Removed text of a tracked change, field codes, and the older copy Word keeps of a text box.
const NOT_WORDS = new Set(['del', 'moveFrom', 'instrText', 'delText', 'Fallback']);

function wordsOf(node) {
  const name = nameOf(node);
  if (BREAKS[name]) return BREAKS[name];
  if (NOT_WORDS.has(name)) return '';
  if (name === 't') return kids(node).map((part) => part._ || '').join('');
  if (name === 'tr') return `${rowText(cellsOf(node))}\n`;
  return `${kids(node).map(wordsOf).join('')}${name === 'p' ? '\n' : ''}`;
}

// A blank cell keeps its place, or every value after it reads under the wrong heading. A row with nothing in it says nothing.
const rowText = (cells) => (cells.some(Boolean) ? cells.join(' | ') : '');

// A table row's cells, those inside a content control too. One that spans three columns is followed by two blanks.
function cellsOf(row) {
  return kids(row).flatMap((child) => {
    if (nameOf(child) !== 'tc') return ['sdt', 'sdtContent', 'ins', 'customXml'].includes(nameOf(child)) ? cellsOf(child) : [];
    const span = Number(attr(kids(kids(child, 'tcPr')[0], 'gridSpan')[0], 'w:val')) || 1;
    return [wordsOf(child).trim().replace(/\s*\n\s*/g, ' '), ...Array(Math.min(span, MAX_SPAN) - 1).fill('')];
  });
}

async function docxText(data) {
  const parts = unpack(data, /^word\/(document|header\d*|footer\d*|footnotes)\.xml$/);
  if (!parts['word/document.xml']) throw new Error('no document');
  const order = Object.keys(parts).sort((a, b) => (b === 'word/document.xml') - (a === 'word/document.xml') || a.localeCompare(b));
  const texts = [];
  for (const name of order) texts.push(wordsOf(await xml(parts[name])));
  return texts.join('\n');
}

const richText = (node) => kids(node).filter((child) => nameOf(child) !== 'rPh').map((child) => (nameOf(child) === 't' ? wordsOf(child) : richText(child))).join('');

// Excel stores a date as a day count and a percent as a fraction; only the cell's number format says which it is. The formats
// below are Excel's own; a workbook's custom ones are read from its code ("m/d/yyyy", "0.0%").
const DATE_FORMATS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const TIME_FORMATS = new Set([18, 19, 20, 21, 32, 33, 45, 46, 47]);

function kindOf(id, code) {
  if (code === undefined) {
    if (id === 9 || id === 10) return 'percent';
    return DATE_FORMATS.has(id) || TIME_FORMATS.has(id) ? 'date' : 'number';
  }
  const letters = code.split(';')[0].replace(/"[^"]*"|\\.|_.|\*.|\[(?!h|m|s)[^\]]*\]/gi, '');
  if (letters.includes('%')) return 'percent';
  return /[dmyhs]/i.test(letters.replace(/general/gi, '')) ? 'date' : 'number';
}

/** What each cell style shows: 'date', 'percent' or 'number', by the index a cell names. */
async function stylesOf(part) {
  if (!part) return [];
  const sheet = await xml(part);
  const codes = new Map(kids(kids(sheet, 'numFmts')[0], 'numFmt').map((format) => [Number(attr(format, 'numFmtId')), attr(format, 'formatCode')]));
  return kids(kids(sheet, 'cellXfs')[0], 'xf').map((style) => Number(attr(style, 'numFmtId')) || 0).map((id) => kindOf(id, codes.get(id)));
}

// Day 1 is January 1, 1900 (Excel counts a February 29, 1900 that never was), or day 0 is January 1, 1904 in an old Mac file.
function dateText(value, from1904) {
  const days = Math.floor(value);
  const time = new Date(Math.round((value - days) * 24 * 60) * 60 * 1000).toISOString().slice(11, 16);
  if (!days && !from1904) return time;
  const day = new Date(Date.UTC(1904, 0, 1 + (from1904 ? days : days - 1462 + (days < 60 ? 1 : 0)))).toISOString().slice(0, 10);
  return time === '00:00' ? day : `${day} ${time}`;
}

const SHOWN = {
  date: (value, book) => (value >= 0 && value < 2958466 ? dateText(value, book.from1904) : String(value)),
  percent: (value) => `${Number((value * 100).toFixed(6))}%`,
};

function cellText(cell, book) {
  const type = attr(cell, 't');
  if (type === 'inlineStr') return richText(kids(cell, 'is')[0]);
  const value = kids(kids(cell, 'v')[0]).map((part) => part._ || '').join('');
  if (type === 's') return book.shared[Number(value)] || '';
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE';
  const shown = SHOWN[book.styles[Number(attr(cell, 's') || 0)]];
  return shown && value && (!type || type === 'n') ? shown(Number(value), book) : value;
}

// "C2" is column 3. A cell that names no place follows the one before it.
const columnOf = (ref) => [...(/^[A-Z]+/.exec(ref || '')?.[0] || '')].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);

/** A sheet's rows, each value under its own column. A column that is blank all the way down is left out. */
function sheetText(rows, book) {
  const used = new Set();
  const read = rows.map((row) => {
    const cells = new Map();
    let column = 0;
    for (const cell of kids(row, 'c')) {
      column = columnOf(attr(cell, 'r')) || column + 1;
      const text = cellText(cell, book).trim().replace(/\s*\n\s*/g, ' ');
      if (text) { cells.set(column, text); used.add(column); }
    }
    return cells;
  }).filter((cells) => cells.size);
  if (read.length * used.size > MAX_CELLS) throw new Error('too many cells');
  const columns = [...used].sort((a, b) => a - b);
  return read.map((cells) => rowText(columns.map((column) => cells.get(column) || '')));
}

// The sheets in the order the workbook lists them, by the names people gave them. A hidden sheet is read too.
async function sheetList(parts, book) {
  const links = await xml(parts['xl/_rels/workbook.xml.rels']);
  const targets = new Map(kids(links).map((link) => [attr(link, 'Id'), String(attr(link, 'Target') || '').replace(/^\/?(xl\/)?/, 'xl/')]));
  return kids(kids(book, 'sheets')[0], 'sheet').map((sheet) => ({ name: attr(sheet, 'name'), part: parts[targets.get(attr(sheet, 'r:id'))] })).filter(({ part }) => part);
}

async function xlsxText(data) {
  const parts = unpack(data, /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/);
  const workbook = await xml(parts['xl/workbook.xml']);
  const book = {
    shared: parts['xl/sharedStrings.xml'] ? kids(await xml(parts['xl/sharedStrings.xml']), 'si').map(richText) : [],
    styles: await stylesOf(parts['xl/styles.xml']),
    from1904: ['1', 'true'].includes(attr(kids(workbook, 'workbookPr')[0], 'date1904')),
  };
  const texts = [];
  for (const { name, part } of await sheetList(parts, workbook)) {
    texts.push([`Sheet: ${name}`, ...sheetText(kids(kids(await xml(part), 'sheetData')[0], 'row'), book)].join('\n'));
  }
  return texts.join('\n\n');
}

const TEXT_OF = { docx: docxText, xlsx: xlsxText, text: async (data) => data.toString('utf8') };
/** The words of a Word, Excel or text file. */
const wordsIn = async (name, data) => (await TEXT_OF[formatOf(name)](data)).trim();

// ---------- emails ----------

const LINK = /<?\bhttps?:\/\/[^\s<>()]+>?/gi;
/** An email's own words: links out (many sign the reader in), and what is left. '' when it says nothing. */
function emailWords({ body_text: plain, body_html: html }) {
  const body = String(plain || '').trim() || htmlToText(html || '');
  return body.replace(LINK, '').replace(/\[cid:[^\]]*\]/gi, '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

// ---------- to PDF ----------

async function wordsPdf(words) {
  const doc = new PDFKit({ size: 'LETTER', margin: 54 });
  const done = collect(doc);
  doc.font('Helvetica').fontSize(10).text(printable(words.replace(/\n{3,}/g, '\n\n').slice(0, MAX_WORDS)), { lineGap: 2 });
  doc.end();
  return done;
}

/** A file as the reader takes it: { ...file, data: PDF, words: true when it was made from words }. Throws when it cannot be opened or is empty. */
async function toPdf(file) {
  if ((formatOf(file.name) || 'pdf') === 'pdf') return file;
  const words = await wordsIn(file.name, file.data);
  if (!words) throw new Error('no words');
  return { ...file, data: await wordsPdf(words), words: true };
}

module.exports = { formatOf, plainName, cannotRead, looksRight, emailWords, wordsIn, toPdf };
