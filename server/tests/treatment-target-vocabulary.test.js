const { canonicalTargetVocabulary } = require('../services/email-division/area-intel');

// Minimal knex-shaped stub: conn('products_catalog').select(...) -> rows.
function stubConn(catalogRows) {
  return (table) => {
    expect(table).toBe('products_catalog');
    return { select: async () => catalogRows };
  };
}

describe('canonicalTargetVocabulary (area-intel.js): the picker lists union products_catalog.target_pests', () => {
  test('a picker-suggestion target and a catalog-only target (never on any picker list) are both in the vocabulary, case-/space-insensitively', async () => {
    const vocab = await canonicalTargetVocabulary(stubConn([
      { target_pests: ['roaches', 'turf disease'] }, // never on any picker list
      { target_pests: [] }, { target_pests: null },
    ]));
    expect(vocab.has('fire ants')).toBe(true); // PEST_TARGET_SUGGESTIONS
    expect(vocab.has('crabgrass')).toBe(true); // LAWN_TARGET_SUGGESTIONS
    expect(vocab.has('roaches')).toBe(true); // catalog-only
    expect(vocab.has(' Roaches ')).toBe(false); // the caller must normalise first, same as treatmentTargetKey
    expect(vocab.has('technicians treated no pests - prevention')).toBe(false); // a free-text chip
  });

  test('a catalog with no rows still returns the full static picker vocabulary', async () => {
    const vocab = await canonicalTargetVocabulary(stubConn([]));
    expect(vocab.has('fire ants')).toBe(true);
    expect(vocab.has('ghost ants')).toBe(true);
  });
});
