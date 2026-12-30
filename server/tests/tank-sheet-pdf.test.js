// The lawn mixing sheet's PDF says every word the screen says: both read shared/tank-sheet.cjs.
const PDFDocument = require('pdfkit');
const { buildTankSheet } = require('../../shared/tank-sheet.cjs');
const { tankSheetPdf } = require('../services/pdf/tank-sheet-pdf');

const product = (id, name, extra) => ({ id, name, labelVerifiedAt: '2026-01-01', mixingOrderCategory: 'dry_wg_wdg_wp_df', labelUrl: `https://example.com/${id}.pdf`, ...extra });
const fill = (gallons, amount) => ({ gallons, amount, amountUnit: 'oz' });
const plan = {
  month: 'Dec', track: { key: 'st_augustine' }, visit: { objective: 'Fixture objective' },
  equipment: { systemName: 'Fixture tank', carrierGalPer1000: 2, tankCoverageSqft: 55000 },
  warnings: [{ code: 'w', message: 'Fixture sprayer warning' }], blocks: [{ code: 'b', message: 'Fixture limit block' }],
  items: [
    { selected: true, raw: 'Fixture instruction', product: product('cel', 'Celsius WG', { mixingInstructions: 'Fixture directions' }),
      tankAmounts: { application: 'spray', ratePer1000: 0.1, rateUnit: 'oz', per100Gal: fill(100, 5), fullTank: fill(110, 5.5), backpack4Gal: fill(4, 0.2) } },
    { selected: true, product: product('nis', 'Fixture surfactant', { excludedTurfSpecies: ['St. Augustine'] }),
      tankAmounts: { application: 'spray', concentrationPercent: 0.25, mixWith: 'Celsius WG', mixWithProductIds: ['cel'], backpack4Gal: fill(4, 1.28) } },
  ],
  mixCheck: { pairs: [{ productAId: 'cel', productAName: 'Celsius WG', productBId: 'nis', productBName: 'Fixture surfactant', verdict: 'never', reason: 'Fixture reason' }] },
};

async function written(rules) {
  const spy = jest.spyOn(PDFDocument.prototype, 'text');
  try {
    const pdf = await tankSheetPdf(plan, rules);
    return { ...pdf, calls: spy.mock.calls.map(([text, , , options]) => ({ text: String(text), link: options?.link })) };
  } finally { spy.mockRestore(); }
}

test('the sheet is headed with the lawn it is for: Bahia by name, every other sheet as before', () => {
  expect(buildTankSheet({ ...plan, track: { key: 'st_augustine', lawnGrass: 'Bahia' } }).subtitle).toMatch(/^Bahia · Dec/);
  expect(buildTankSheet(plan).subtitle).toMatch(/^St\. Augustine · Dec/);
});

test('every line, amount, label fact, warning, closed rule and link of the sheet is in the PDF', async () => {
  const rules = ['Fixture product rule', 'N blackout Jun 1 – Sep 30'];
  const { buffer, filename, calls } = await written(rules);
  expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
  expect(filename).toMatch(/^waves-lawn-mix-dec-\d{4}-\d{2}-\d{2}\.pdf$/);
  const text = calls.map((call) => call.text).join('\n');
  const { sections } = buildTankSheet(plan, rules);
  const words = sections.flatMap(({ title, amount, blocks }) => [title, amount, ...blocks.flatMap((b) => [b.name, b.value, b.fact, b.text, b.heading, ...(b.alerts || []), ...(b.lines || []), ...(b.links || []).map((l) => l.text)])]).filter(Boolean);
  expect(words.length).toBeGreaterThan(35);
  expect(words.filter((word) => !text.includes(word))).toEqual([]);
  expect(calls.map((call) => call.link)).toEqual(expect.arrayContaining(['https://example.com/cel.pdf', 'https://example.com/nis.pdf']));
});

test('a Never pair, the warnings and the blocks print', async () => {
  const text = (await written([])).calls.map((call) => call.text);
  expect(text.filter((line) => line === 'Do not mix: Celsius WG + Fixture surfactant. Fixture reason. Ask the office before you mix this tank.').length).toBeGreaterThanOrEqual(3);
  expect(text).toEqual(expect.arrayContaining(['Fixture sprayer warning', 'Fixture limit block', 'Not labeled for St. Augustine.', '5.5 oz / 110 gal']));
  expect(text.join('\n')).not.toMatch(/Add to the Celsius WG mix|Tank with:/);
});
