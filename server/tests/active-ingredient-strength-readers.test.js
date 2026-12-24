// Readers that print or match an active ingredient once the catalog states strengths.
const { buildTreatmentSummary } = require('../services/service-report/treatment-summary');
const { buildTreatmentNarrativePrompt } = require('../services/service-report/treatment-narrative');
const { answerEstimateQuestionFallback } = require('../services/estimate-assistant');

const summary = (activeIngredient) => buildTreatmentSummary({ products: [{ name: 'Brand', activeIngredient, kind: 'herbicide' }] });
const prompt = (activeIngredient) => buildTreatmentNarrativePrompt({
  serviceLine: 'lawn', products: [{ name: 'Brand', activeIngredient, kind: 'herbicide' }], findingsText: '', photoSummary: '',
});

test('the report names every active of a mixed product, with no strength', () => {
  expect(summary('Sulfentrazone 60% + Metsulfuron 6%')).toBe('Today we applied sulfentrazone + metsulfuron.');
  expect(summary('Glyphosate 20.46% (isopropylamine salt) + Diquat 0.89% (dibromide) + Indaziflam 0.089%'))
    .toBe('Today we applied glyphosate + diquat + indaziflam.');
  expect(summary('Imidacloprid 21.8% (2 lb/gal)')).toBe('Today we applied imidacloprid.');
});

test('the narrative writer gets the same names, and never a fertilizer analysis as an active', () => {
  expect(prompt('Sulfentrazone 60% + Metsulfuron 6%')).toContain('- sulfentrazone + metsulfuron — herbicide');
  expect(prompt('Prodiamine 0.37% + 18-0-10')).toContain('- prodiamine — herbicide');
});

test('a number in a customer question never matches a strength', () => {
  const row = (activeIngredient, reentry) => ({
    source: 'admin_product_catalog', category: 'herbicide', labelVerified: true, signalWord: 'Caution',
    activeIngredient, reentry, rainfastMinutes: null, irrigationNotes: null, serviceKeys: ['lawn_care'],
  });
  const ask = (rows) => answerEstimateQuestionFallback('Is it safe for my dog after 60 minutes?', {
    serviceMode: 'recurring',
    services: [{ label: 'Lawn Care', detail: 'Weed control applications', summary: 'Lawn Care — weed control' }],
    supportContext: { productCatalog: rows },
  });
  const plain = ask([row('Sulfentrazone + Metsulfuron', 'Keep off until dry.'), row('Quinclorac', 'Keep off until dry.')]);
  const strong = ask([row('Sulfentrazone 60% + Metsulfuron 6%', 'Keep off until dry.'), row('Quinclorac 18.92%', 'Keep off until dry.')]);
  const text = (answer) => JSON.stringify(answer).replace(/\s*\d+(?:\.\d+)?%/g, '');
  expect(text(strong)).toBe(text(plain));
});
