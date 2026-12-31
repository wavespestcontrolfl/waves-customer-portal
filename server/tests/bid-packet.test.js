// The bid packet: what goes in, when its fingerprint moves, and the PDF it makes. Synthetic data only.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/bid-kit-store', () => ({ fileInfo: jest.fn() }));
jest.mock('../services/bid-kit-files', () => ({ ...jest.requireActual('../services/bid-kit-files'), readFile: jest.fn() }));

const sharp = require('sharp');
const { PDFDocument, PDFArray, decodePDFRawStream } = require('pdf-lib');
const kitStore = require('../services/bid-kit-store');
const kitFiles = require('../services/bid-kit-files');
const { buildDraftView } = require('../services/bid-desk/draft-view');
const { packetOf, buildPacket, buildPrices, packetFileName, pricesFileName, PacketError } = require('../services/bid-desk/packet');

const need = (id, kind, over = {}) => ({ id, kind, kit_key: null, label: id, detail: '', count: 1, limits: [], draft: '', document: 1, page: 2, ...over });
const paper = (key, over = {}) => ({ id: `row-${key}`, kind: 'document', item_key: key, label: key, has_file: true, file_content_type: 'application/pdf', attested_at: new Date('2026-12-01'), attested_by: 'u', archived_at: null, ...over });
const REQS = [
  need('price', 'price'), need('plan', 'narrative', { draft: 'We inspect every park.' }), need('w9', 'document', { kit_key: 'w9' }), need('w9-again', 'document', { kit_key: 'w9' }),
  need('capability', 'document', { kit_key: 'capability_sheet' }), need('form', 'signature'), need('Federal tax number', 'tax_id'),
];
const KIT = [paper('w9'), paper('capability_sheet', { file_content_type: kitFiles.DOCX_TYPE })];
const ANSWERS = { price: { value: '$90', label: 'price' }, form: { value: 'Done', label: 'form' }, gone: { value: 'typed on an older read', label: 'gone' } };
const make = ({ answers = ANSWERS, kitRows = KIT, reqs = REQS, bid = {}, readAt = 'r', fileIds = ['a', 'b'] } = {}) => {
  const result = { requirements: reqs, rules: [] };
  const view = buildDraftView({ result, answers, kitRows, today: '2026-12-30' });
  return packetOf({ bid: { project_title: 'City parks', ...bid }, result, view, kitRows, today: '2026-12-30', dueDay: null, readAt, fileIds });
};
const pagesOf = async (bytes) => (await PDFDocument.load(bytes)).getPageCount();
const pdfOf = async (pages) => { const doc = await PDFDocument.create(); for (let i = 0; i < pages; i += 1) doc.addPage(); return Buffer.from(await doc.save()); };
beforeEach(() => { kitStore.fileInfo.mockResolvedValue({ key: 'k', contentType: 'application/pdf' }); });

test('holds the answers and each paper once, and names what a person still adds', () => {
  expect(make()).toMatchObject({
    lines: [{ name: 'price', value: '$90' }], long: [{ name: 'plan', value: 'We inspect every park.' }], papers: [{ kit_item: 'row-w9' }],
    byHand: ['form', 'capability', 'Federal tax number'], missing: [],
  });
});

test('the fingerprint moves with an answer, a new sign-off, a new read, a new email and the bid itself, and not with order', () => {
  const same = make().id;
  expect(make({ fileIds: ['b', 'a'] }).id).toBe(same);
  const moved = [
    { answers: { ...ANSWERS, price: { value: '$91', label: 'price' } } }, { kitRows: [paper('w9', { attested_at: new Date('2026-12-02') }), KIT[1]] },
    { readAt: 'later' }, { fileIds: ['a', 'b', 'c'] }, { bid: { solicitation_number: 'RFQ 2' } }, { bid: { due_at: '2027-01-22T19:00:00Z' } }, { bid: { due_at: '2027-01-22T20:00:00Z' } }, { answers: { ...ANSWERS, form: undefined } },
  ].map((over) => make({ ...over, answers: Object.fromEntries(Object.entries(over.answers || ANSWERS).filter(([, value]) => value)) }).id);
  expect(new Set([same, ...moved]).size).toBe(9);
});

test('the PDF is our pages, then every page of every paper', async () => {
  kitFiles.readFile.mockResolvedValue(await pdfOf(3));
  expect(await pagesOf(await buildPacket(make()))).toBe(4);
});

test('a photo is one page, turned the way it was taken', async () => {
  kitStore.fileInfo.mockResolvedValue({ key: 'k', contentType: 'image/jpeg' });
  kitFiles.readFile.mockResolvedValue(await sharp({ create: { width: 40, height: 20, channels: 3, background: '#fff' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer());
  expect(await pagesOf(await buildPacket(make()))).toBe(2);
});

test('a paper that will not open is named, never left out quietly', async () => {
  kitFiles.readFile.mockResolvedValue(Buffer.from('%PDF-1.4 broken'));
  await expect(buildPacket(make())).rejects.toThrow(PacketError);
  await expect(buildPacket(make())).rejects.toThrow('w9 could not be opened');
  kitStore.fileInfo.mockResolvedValue(null);
  await expect(buildPacket(make())).rejects.toThrow('w9 has no file in the Kit.');
});

test('long answers and odd signs print: no page is lost and a fraction stays a fraction', async () => {
  const answers = { ...ANSWERS, price: { value: '1½ × 3⅓ ≥ 4 \u{1F41C}\n'.repeat(400), label: 'price' } };
  const packet = make({ answers, kitRows: [], reqs: [need('price', 'price'), need('x'.repeat(400), 'other', { draft: 'y'.repeat(299) })] });
  expect(packet.long).toHaveLength(1);
  expect(await pagesOf(await buildPacket(packet))).toBeGreaterThan(5);
});

test('a paper the kit cannot match is named for a person to add, and nothing breaks', () => {
  const kitRows = [{ ...paper('legal_name', { kind: 'fact', value: 'Sample LLC' }) }];
  expect(make({ kitRows, answers: {}, reqs: [need('Name paper', 'document', { kit_key: 'legal_name' })] })).toMatchObject({ papers: [], byHand: ['Name paper'] });
});

test('the file is named after the bid', () => {
  expect(packetFileName(make({ bid: { project_title: 'Parks / Pest: 2027' } }))).toBe('Bid - Parks _ Pest_ 2027.pdf');
});

describe('a proposal in the agency’s own order', () => {
  const part = (number, title, over = {}) => ({ number, title, asks: '', points: '', signed: false, ...over });
  const SECTIONS = [part(1, 'Letter of interest', { signed: true }), part(2, 'Licenses', { points: '20' }), part(3, 'Fee schedule', { points: '30' })];
  const ASKED = [
    need('letter', 'narrative', { section: 1, draft: 'We would like to serve your parks.' }), need('w9', 'document', { section: 2, kit_key: 'w9' }),
    need('price', 'price', { section: 3 }), need('form', 'signature', { section: 3 }), need('phone at night', 'other'),
  ];
  const proposal = ({ apart = false, answers = ANSWERS, sections = SECTIONS } = {}) => {
    const result = { requirements: ASKED, rules: [], packet: { sections, separate_price: apart } };
    const kitRows = [...KIT, paper('legal_name', { kind: 'fact', value: 'Sample LLC' }), paper('phone', { kind: 'fact', value: '555', attested_at: null })];
    return packetOf({ bid: { project_title: 'City parks' }, result, view: buildDraftView({ result, answers, kitRows, today: '2026-12-30' }), kitRows, today: '2026-12-30', dueDay: null, readAt: 'r', fileIds: [] });
  };
  // The words of each page, one line for each piece of text drawn on it.
  const pageWords = async (bytes) => (await PDFDocument.load(bytes)).getPages().map((page) => {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => page.doc.context.lookup(ref)) : [contents].filter(Boolean);
    const drawn = streams.map((stream) => Buffer.from(stream.getUnencodedContents ? stream.getUnencodedContents() : decodePDFRawStream(stream).decode()).toString('latin1')).join('\n');
    return (drawn.match(/(\[[^\]]*\]\s*TJ|<[0-9a-fA-F]*>\s*Tj)/g) || []).map((run) => run.match(/<[0-9a-fA-F]*>/g).map((hex) => Buffer.from(hex.slice(1, -1), 'hex').toString('latin1')).join('')).join('\n');
  });
  const wordsOf = async (bytes) => (await pageWords(bytes)).join('\n');

  beforeEach(async () => { kitFiles.readFile.mockResolvedValue(await pdfOf(2)); });

  test('each answer sits in its part, what fits none comes last, and only signed-off facts reach the cover', () => {
    const { proposal: made } = proposal();
    expect(made.sections.map(({ number, long, lines, papers, byHand, missing }) => [number, long.length, lines.length, papers.length, byHand, missing])).toEqual([
      ['1', 1, 0, 0, [], []], ['2', 0, 0, 1, [], []], ['3', 0, 1, 0, ['form'], []], ['', 0, 0, 0, [], ['phone at night']],
    ]);
    expect(made.facts).toEqual(['Sample LLC']);
    expect(proposal()).not.toHaveProperty('prices');
  });

  test('the contents page names the page each part is really on, papers counted, and every page is numbered', async () => {
    const pages = await pageWords(await buildPacket(proposal()));
    // Cover, contents, the letter with the licenses, the W-9's two pages, then the fees.
    expect(pages).toHaveLength(6);
    const listed = (title) => Number(pages[1].split(`${title}\n`)[1].match(/^(?:\d+\n)?(\d+)\n/)[1]);
    for (const title of ['Letter of interest', 'Licenses', 'Fee schedule', 'Other answers']) expect(pages[listed(title) - 1]).toContain(title);
    expect(listed('Fee schedule')).toBe(6);
    pages.forEach((words, index) => expect(words).toContain(`Page ${index + 1} of 6`));
  });

  test.each([['in the agency’s order', SECTIONS], ['with no order set', []]])('prices that must go apart are in no page of the packet, and are their own file: %s', async (_, sections) => {
    const packet = proposal({ apart: true, sections });
    expect(Boolean(packet.proposal)).toBe(sections.length > 0);
    expect(await wordsOf(await buildPacket(packet))).not.toContain('$90');
    expect(await wordsOf(await buildPrices(packet))).toContain('$90');
    expect(packet.byHand).toContain('Prices');
    expect(pricesFileName(packet)).toBe('Prices - City parks.pdf');
    const missing = proposal({ apart: true, answers: {}, sections });
    expect(missing.missing).toContain('price');
    expect(await wordsOf(await buildPrices(missing))).toContain('Missing');
    expect(await buildPrices(proposal({ sections }))).toBeNull();
  });

  test('a price that changes takes the approval away, in the proposal or apart', () => {
    const dearer = { ...ANSWERS, price: { value: '$91', label: 'price' } };
    for (const apart of [false, true]) expect(proposal({ apart, answers: dearer }).id).not.toBe(proposal({ apart }).id);
  });
});
