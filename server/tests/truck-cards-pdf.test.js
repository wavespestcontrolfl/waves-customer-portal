// The truck cards' PDF says every word the screen says: both read shared/truck-cards.cjs.
const PDFDocument = require('pdfkit');
const { truckCardSheets } = require('../../shared/truck-cards.cjs');
const { truckCardsPdf } = require('../services/pdf/truck-cards-pdf');
const { printable } = require('../services/pdf/rows-pdf');
const { buildTreeShrubGuide, extractProgramMixRows, buildLawnCalendar } = require('../services/truck-cards-data');

const stock = (status, label) => ({ status, label });
const spray = (id, more) => ({ id, name: `Spray ${id}`, epa: '1-2', sites: [], tank: { gal1: '1 fl oz' }, primarySiteLabel: 'Fixture lawn', mixingOrder: 'liquid_sc', stock: stock('ok', '2 qt'), ...more });
const data = {
  asOfDate: '2026-12-27', spreaderMeta: { spreader: 'Fixture spreader', firstUseRule: 'Weigh first.' }, lawnCalendar: buildLawnCalendar(),
  programMixes: { pest: extractProgramMixRows('pest', 'Pest'), termite: extractProgramMixRows('termite', 'Termite') }, treeShrub: buildTreeShrubGuide(),
  granulars: [{ id: 'g', name: 'Granule G', rateText: '2 lb/1k', bagWeightLb: 50, settingSummary: '#8', calibrated: true, sourceNote: 'Fixture note', warning: 'Fixture burn', stock: stock('low', 'Low (1 bag)') }],
  inventoryMixes: [
    spray('a', { sites: [{ siteLabel: 'Site one', rateLabel: '3 fl oz', basis: 'per_1000', carrierGalPer1000: 2, note: 'Site note', tank: { gal1: '1.5 fl oz', gal4: '6 fl oz', gal100: '150 fl oz' } }] }),
    spray('out', { stock: stock('out', '0 in stock') }), spray('unknown', { stock: stock('untracked', 'Untracked') })],
  mixSafetyRules: [{ id: 1, verdict: 'never', jarTestRequired: true, productA: 'Spray a', productB: 'Partner', reason: 'Fixture reason' }],
  warnings: { permanentQuarantines: [{ name: 'Held H', epa: '9-9', reason: 'Fixture hold' }], officeOnly: [{ id: 'o', name: 'Office O', reason: 'Fixture office' }],
    siteAndBurnWarnings: [{ id: 'w', name: 'Warned W', stock: stock('ok', '1 qt'), warning: 'Fixture warning' }] },
};

async function written(choice, from = data) {
  const text = jest.spyOn(PDFDocument.prototype, 'text');
  const pages = jest.spyOn(PDFDocument.prototype, 'addPage');
  try {
    const pdf = await truckCardsPdf(from, choice);
    return { ...pdf, pages: pages.mock.calls.length, words: text.mock.calls.map(([words]) => String(words)).join('\n') };
  } finally { text.mockRestore(); pages.mockRestore(); }
}

const wordsOf = (sheet) => sheet.blocks.flatMap((block) => [block.heading,
  ...(block.columns || []).map(({ title }) => title),
  ...(block.months || []).flatMap(({ month, kind, primary, spots }) => [month, kind, primary, spots && spots.replace('Spots: ', '')]),
  ...(block.rows || []).flatMap(({ cells }) => cells.flat().flatMap(({ lead, text }) => [lead, text])),
  ...(block.items || []).flatMap(({ tags = [], lead, text }) => [...tags.map((tag) => tag.text), lead, text])]).filter(Boolean);

test('every product, rate, amount, limit, stock word and warning of the cards is in the PDF', async () => {
  const { buffer, filename, words, pages } = await written({ sheet: 'all' });
  expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
  expect(buffer.length).toBeLessThan(1024 * 1024);
  expect(filename).toBe('waves-truck-cards-2026-12-27.pdf');
  const wanted = truckCardSheets(data).flatMap((sheet) => [sheet.title, sheet.subtitle, ...wordsOf(sheet)]).filter(Boolean);
  expect(wanted.length).toBeGreaterThan(300);
  expect(wanted.filter((word) => !words.includes(printable(word)))).toEqual([]);
  // No page this file did not ask for: pdfkit adds its own when text runs off one, and the rest of the table lands wrong.
  expect(pages).toBe(Number(words.match(/1 of (\d+)/)[1]));
});

test('one sheet, with only what is on hand', async () => {
  const { filename, words } = await written({ sheet: 'inventory', inStockOnly: true });
  expect(filename).toBe('waves-truck-cards-inventory-2026-12-27.pdf');
  expect(words).toContain('Spray a');
  expect(words).not.toMatch(/Spray out|Spray unknown|Granule G|Held H/);
});

test('a warning too long for a page stays whole, on one page', async () => {
  const warning = `Start ${'very long warning '.repeat(150)}end.`;
  const { words, pages } = await written({ sheet: 'inventory' }, { ...data, inventoryMixes: [spray('a', { warning })], mixSafetyRules: [] });
  expect(words).toContain(warning);
  expect(pages).toBe(2);
});

test('an amount keeps its value when the PDF has no sign for its fraction', () => {
  expect(printable('1⅓ to ⅔ lb, 1½ max, ≥10 → stop')).toBe('1 1/3 to 2/3 lb, 1½ max, >=10 -> stop');
});

test('a program row names the generic first, and says whose EPA number it prints', () => {
  const rows = truckCardSheets(data, { sheet: 'programs' })[0].blocks[0].rows.map(({ cells }) => cells[1].map(({ text }) => text));
  expect(rows).toContainEqual(['Navigator SC', 'or Taurus SC', 'Taurus SC EPA 53883-279']);
  expect(rows).toContainEqual(['Atticus Antapex WSG', 'formerly Alpine WSG', 'EPA 91234-401']);
});
