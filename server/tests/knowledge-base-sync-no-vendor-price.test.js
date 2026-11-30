/**
 * Technician visibility audit B3 (owner ruling 2026-11-04; updated 2026-11-29):
 * product catalog snapshots carry label facts and never emit vendor prices
 * ("Best Price: $X (<vendor>)"), and the legacy KB mirror auto-sync route
 * is retired (410 Gone).
 */
const { formatProductCatalogContent } = require('../services/knowledge-index/live-snapshots');

test('product catalog snapshot carries label facts and no vendor price or vendor name', () => {
  const rendered = formatProductCatalogContent({
    name: 'Sample Herbicide',
    active: true,
    active_ingredient: 'Sampleazole',
    default_rate: '2',
    default_unit: 'oz',
    best_price: '139.50',
    best_vendor: 'Test Vendor',
    signal_word: 'Caution',
    category: 'herbicide',
  }, { includeCategory: true });
  expect(rendered).toContain('Default Rate: 2 oz');
  expect(rendered).toContain('Signal Word: Caution');
  expect(rendered).not.toMatch(/Best Price|Test Vendor|139\.50/);
});
