// The live cards, with Antapex at 20 g per gallon put back on the bed bug treatment and follow-up cards (it left them 2026-12-28).
// The one card that declared a rate inside the catalog band and shared the product with another card (flea, 10 g).
const protocols = require('../../config/protocols.json');

const ANTAPEX = 'Atticus Antapex WSG';
const LINES = { 2: 'Antapex 20 g per gallon as a spot spray on baseboards', 3: 'Bugs found off the bed: Antapex 20 g per gallon on those baseboards' };
const withAntapex = (visit) => {
  const line = LINES[visit.visit];
  if (!line) return visit;
  const field = visit.visit === 2 ? 'primary' : 'secondary';
  return {
    ...visit, [field]: `${visit[field]}\n${line}`,
    lineMeta: { ...visit.lineMeta, [line]: { scope: 'interior', treatmentApplied: true, catalogProductHints: [ANTAPEX], completionApplicationMethod: 'spot_treatment', tankRatePerGallon: { amount: 20, unit: 'g' } } },
    ...(visit.completionDefaultProducts && { completionDefaultProducts: [...visit.completionDefaultProducts, ANTAPEX] }),
  };
};

module.exports = { ...protocols, bed_bug: { ...protocols.bed_bug, visits: protocols.bed_bug.visits.map(withAntapex) } };
