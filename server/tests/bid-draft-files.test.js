// The files a bid's Draft can read, in the shapes past requests came in. Synthetic words only; no model is called.
const { zipSync, strToU8 } = require('fflate');
const { PDFDocument } = require('pdf-lib');
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
const { dispatchWithFallback } = require('../services/llm/call');
const { formatOf, cannotRead, looksRight, emailWords, toPdf, wordsIn } = require('../services/bid-desk/draft-files');
const { readDocuments } = require('../services/bid-desk/draft-reader');
const { fileIds, nameFiles } = require('../services/bid-desk/sam-files');

const zip = (parts) => Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([name, body]) => [name, strToU8(body)]))));
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const p = (...runs) => `<w:p>${runs.map((run) => `<w:r><w:t xml:space="preserve">${run}</w:t></w:r>`).join('')}</w:p>`;
const docx = (body) => zip({ 'word/document.xml': `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>` });
const cell = (text) => `<w:tc>${p(text)}</w:tc>`;
const xlsx = ({ sheet1, sheet2, styles, book = '' } = {}) => zip({
  'xl/workbook.xml': `<workbook xmlns:r="r">${book}<sheets><sheet name="Prices" r:id="rId2"/><sheet name="Sites" r:id="rId1"/></sheets></workbook>`,
  ...(styles ? { 'xl/styles.xml': styles } : {}),
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>North office</t></si><si><r><t>Square </t></r><r><t>feet</t></r></si></sst>',
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${sheet1 ?? '<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c><v>4200</v></c></row>'}</sheetData></worksheet>`,
  'xl/worksheets/sheet2.xml': `<worksheet><sheetData>${sheet2 ?? '<row><c t="inlineStr"><is><t>Monthly price</t></is></c><c/></row>'}</sheetData></worksheet>`,
});

describe('which files Draft reads', () => {
  test('PDF, Word, Excel and text are read; old Office files, zips and drawings are named; a logo is neither', () => {
    expect(['Scope.PDF', 'PWS.docx', 'Sites.xlsx', 'wages.txt'].map((name) => formatOf(name))).toEqual(['pdf', 'docx', 'xlsx', 'text']);
    expect(['old.doc', 'old.xls', 'plans.zip', 'site.dwg'].map((name) => [formatOf(name), cannotRead(name)])).toEqual(Array(4).fill([null, true]));
    expect([formatOf('image001.png'), cannotRead('image001.png')]).toEqual([null, false]);
    expect(formatOf(null, 'application/pdf')).toBe('pdf');
  });
  test('a file that is not what its name says is refused before a read is paid for', () => {
    expect(looksRight('scope.docx', docx(p('x')))).toBe(true);
    expect(looksRight('scope.docx', Buffer.from('%PDF-1.7'))).toBe(false);
    expect(looksRight('photo.png', Buffer.from('\x89PNG'))).toBe(false);
    expect(looksRight('no extension', Buffer.from('%PDF-1.7'))).toBe(true);
  });
});

describe('words of an Office file', () => {
  test('Word: split runs join, a table row stays one line, and removed words are left out', async () => {
    const body = p('Treat for pests ', 'monthly') + `<w:tbl><w:tr>${cell('Clinic')}${cell('12,000 SF')}</w:tr></w:tbl><w:p><w:del><w:r><w:delText>weekly</w:delText></w:r></w:del></w:p>`;
    expect(await wordsIn('PWS.docx', docx(body))).toBe('Treat for pests monthly\nClinic | 12,000 SF');
  });
  test('Excel: every sheet by its own name, in order, with shared, rich and typed cells', async () => {
    expect(await wordsIn('Sites.xlsx', xlsx())).toBe('Sheet: Prices\nMonthly price\n\nSheet: Sites\nNorth office | Square feet | 4200');
  });
  test('a blank cell keeps its place, so no value moves under another heading', async () => {
    const c = (r, text) => `<c r="${r}" t="inlineStr"><is><t>${text}</t></is></c>`;
    const rows = [`<row>${c('A1', 'Site')}${c('C1', 'Building sq ft')}${c('D1', 'Lawn sq ft')}</row>`, `<row>${c('A2', 'Office')}<c r="C2"/>${c('D2', '4200')}</row>`];
    expect(await wordsIn('a.xlsx', xlsx({ sheet1: rows.join(''), sheet2: '' }))).toContain('Site | Building sq ft | Lawn sq ft\nOffice |  | 4200');
    const spans = `<w:tbl><w:tr>${cell('Office')}${cell('')}${cell('4,200')}</w:tr><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>${p('Total')}</w:tc>${cell('9,000')}</w:tr></w:tbl>`;
    expect(await wordsIn('a.docx', docx(spans))).toBe('Office |  | 4,200\nTotal |  | 9,000');
  });
  test('a date, a time and a percent read as Excel shows them, by its own formats and a workbook\'s', async () => {
    const styles = '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="[$-409]mmmm d, yyyy"/><numFmt numFmtId="165" formatCode="&quot;due&quot; 0.00"/><numFmt numFmtId="166" formatCode="0.0%"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="166"/><xf numFmtId="22"/><xf numFmtId="18"/></cellXfs></styleSheet>';
    const row = [['0', 46386], ['1', 46386], ['2', 46386], ['3', 46386], ['4', 0.075], ['5', 46386.625], ['6', 0.625]].map(([s, v]) => `<c s="${s}"><v>${v}</v></c>`).join('');
    const read = async (over) => (await wordsIn('a.xlsx', xlsx({ sheet1: `<row>${row}</row>`, sheet2: '', styles, ...over }))).split('\n').pop();
    expect(await read()).toBe('46386 | 2026-12-30 | 2026-12-30 | 46386 | 7.5% | 2026-12-30 15:00 | 15:00');
    expect(await read({ book: '<workbookPr date1904="1"/>' })).toContain('46386 | 2030-12-31 | 2030-12-31');
  });
  test('a file that would unpack to far more than a scope of work is refused', async () => {
    await expect(toPdf({ name: 'bomb.docx', data: zip({ 'word/document.xml': ' '.repeat(41 * 1024 * 1024) }) })).rejects.toThrow('unpacks too large');
  });
});

describe('an email as a file', () => {
  test('its words are kept, and the links that sign the reader in are not', () => {
    expect(emailWords({ body_text: 'Quote 185 homes.\nBid here ( https://portal.example/x?token=abc )\n[cid:image001.png]' })).toBe('Quote 185 homes.\nBid here ( )');
    expect(emailWords({ body_text: ' ', body_html: '<style>a{}</style><p>Invited to bid</p>' })).toBe('Invited to bid');
  });
});

describe('the read', () => {
  const reply = { requirements: [{ kind: 'price', kit_key: 'none', label: 'Monthly', detail: '', count: 1, limits: [], draft: '', document: 1, page: 1, quote: 'x' }], rules: [] };
  test('Word goes to the model as a PDF, and a line from it names the file, never a page it does not have', async () => {
    dispatchWithFallback.mockResolvedValue({ ok: true, json: reply });
    const result = await readDocuments([{ name: 'PWS.docx', data: docx(p('Treat monthly')), attachment_id: 'a' }]);
    const [sent] = dispatchWithFallback.mock.calls[0][1].documents;
    expect((await PDFDocument.load(Buffer.from(sent.data, 'base64'))).getPageCount()).toBe(1);
    expect(result.documents).toEqual([{ name: 'PWS.docx', pages: 1, attachment_ids: ['a'], words: true }]);
    expect(result.requirements[0]).toMatchObject({ document: 1, page: null });
  });
  test('a Word file whose name could hold a tax ID loses the name, not the read', async () => {
    dispatchWithFallback.mockResolvedValue({ ok: true, json: reply });
    const { documents } = await readDocuments([{ name: 'Solicitation_123456789.docx', data: docx(p('Treat monthly')) }]);
    expect(documents[0]).toMatchObject({ name: 'File 1.docx', words: true });
  });
  test('a Word file longer than the page limit is refused, not read in part', async () => {
    dispatchWithFallback.mockClear();
    await expect(readDocuments([{ name: 'long.docx', data: docx(p('word '.repeat(170000))) }])).rejects.toThrow(/The limit is 120/);
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });
  test('a broken or empty file says which one to take off', async () => {
    await expect(readDocuments([{ name: 'broken.docx', data: Buffer.from('PK') }])).rejects.toThrow('broken.docx could not be opened.');
    await expect(readDocuments([{ name: 'empty.docx', data: docx('') }])).rejects.toThrow('empty.docx could not be opened.');
  });
});

describe('SAM.gov files', () => {
  const HEX = 'caeb26383bc549fc897620ce99f311d3';
  const ID = 'caeb2638-3bc5-49fc-8976-20ce99f311d3';
  test('only SAM.gov file links count', () => {
    const link = `https://sam.gov/api/prod/opps/v3/opportunities/resources/files/${HEX}/download`;
    expect(fileIds({ resourceLinks: [link, link, `https://evil.example/${HEX}/download`, null] })).toEqual([ID]);
    expect(fileIds({ resourceLinks: null })).toEqual([]);
  });
  test('the name comes from the redirect, is asked for once, and a file with no name is left for the next run', async () => {
    const location = 'https://files.example/x?response-content-disposition=attachment%3B%20filename%3DAttachment%2B2%2BWORK%2BSTATEMENT.docx';
    const ask = jest.fn(async () => ({ headers: new Headers({ location }) }));
    const files = await nameFiles([ID], null, ask);
    expect(files).toEqual([{ id: ID, name: 'Attachment 2 WORK STATEMENT.docx' }]);
    expect(await nameFiles([ID], files, ask)).toEqual(files);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(await nameFiles([ID], [], jest.fn().mockRejectedValue(new Error('down')))).toEqual([]);
  });
});

describe('a file from SAM.gov', () => {
  const { downloadFile } = require('../services/bid-desk/sam-files');
  afterEach(() => jest.restoreAllMocks());
  test('that never says its size is stopped once it is over the limit, not read to the end', async () => {
    let sent = 0;
    const body = () => new ReadableStream({ pull(stream) { sent += 1; if (sent > 100) stream.close(); else stream.enqueue(new Uint8Array(10)); } });
    jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(body()));
    await expect(downloadFile('a'.repeat(32), 50)).rejects.toThrow('over the size limit');
    expect(sent).toBeLessThan(20);
    sent = 98;
    expect(await downloadFile('a'.repeat(32), 50)).toHaveLength(20);
  });
});
