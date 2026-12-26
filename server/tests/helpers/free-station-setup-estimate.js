'use strict';
// The same made-up yearly termite quote twice, saved the way the staff save stores it: free station setup, and regular.
const { generateEstimate } = require('../../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../../services/pricing-engine/v1-legacy-mapper');
const { NEW_TERMITE_BAIT_OFFER } = require('../../services/pricing-engine/new-termite-bait-offer');

function estimate(operatorTermiteTerms) {
  const engineInputs = {
    homeSqFt: 2000, lotSqFt: 8000, stories: 1, propertyType: 'single_family',
    services: { termite: { ...NEW_TERMITE_BAIT_OFFER, measurements: { perimeterLF: 140 } } },
  };
  const result = mapV1ToLegacyShape(generateEstimate({ ...engineInputs, operatorTermiteTerms }));
  return {
    id: 'fixture-station-setup', customer_name: 'Morgan Example', address: '600 Sample Dr, Sarasota, FL 34299',
    created_at: '2026-12-24T15:00:00Z', annual_total: result.recurring.annualAfterDiscount, monthly_total: result.recurring.monthlyTotal,
    onetime_total: result.oneTime.total, estimate_data: { engineInputs, operatorTermiteTerms, result },
  };
}

module.exports = { free: estimate({ waiveSetup: true, otherYearlyPrice: null }), priced: estimate(undefined) };
