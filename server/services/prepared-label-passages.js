// A second, read-only proposal for an existing Inventory draft. The eight
// passages and their linked context come from the pinned EPA PDFs (physical
// page numbers, pdftotext -raw, normalized whitespace). Never merge them
// into the original extraction or accept any passage text from the browser.
const { v5: uuidv5 } = require('uuid');
const editions = require('../data/prepared-label-passages.json');
const { RATE_VERSION, sameRateProduct, selectedRateFacts } = require('./product-label-rates');

function preparedRateDraft(draft) {
  if (!draft?.id || !draft.source || !['epa_rates_v1', RATE_VERSION].includes(draft.promptVersion)) return null;
  const edition = editions.find(({ product, source }) =>
    sameRateProduct(product, draft.productSnapshot)
    && Object.entries(source).every(([field, value]) => draft.source[field] === value));
  if (!edition) return null;

  const directions = edition.directions.map(({ citations, ...row }) => ({
    ...row, context: citations.map(key => edition.citations[key]),
  }));
  // A stale selection must never approve a different ordering, a different
  // edition, or a later extraction. Keep the original seven-day clock.
  const candidate = {
    ...draft,
    id: uuidv5(JSON.stringify([draft.id, edition]), uuidv5.URL),
    preparedFrom: draft.id,
    promptVersion: RATE_VERSION,
    facts: { directions },
  };
  return selectedRateFacts(candidate, directions.map((_, i) => i)) ? candidate : null;
}

module.exports = { preparedRateDraft };
