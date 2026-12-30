// The bid packet: what goes in, when its fingerprint moves, and the PDF it makes. Synthetic data only.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/bid-kit-store', () => ({ fileInfo: jest.fn() }));
jest.mock('../services/bid-kit-files', () => ({ ...jest.requireActual('../services/bid-kit-files'), readFile: jest.fn() }));

const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');
const kitStore = require('../services/bid-kit-store');
const kitFiles = require('../services/bid-kit-files');
const { buildDraftView } = require('../services/bid-desk/draft-view');
const { packetOf, buildPacket, packetFileName, PacketError } = require('../services/bid-desk/packet');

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
