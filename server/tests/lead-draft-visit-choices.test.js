'use strict';

// Owner 2026-12-30: "all application should show". An automatic quote offers every visit count we sell, at the price it was
// made at, whether the request came from the website or by email.
const { buildAutomatedLeadDraftEstimate } = require('../services/lead-estimate-automation');
const { buildPricingBundle } = require('../routes/estimate-public');
const { leadEstimateAutoSendEligibility } = require('../services/lead-estimate-auto-send');
const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');

const COUNTY = { homeSqFt: 2000, lotSqFt: 9000, stories: 1, source: 'county_assessed' };
const draftFor = (serviceInterest, leadSource) => buildAutomatedLeadDraftEstimate({
  intake: { serviceInterest }, customer: {}, body: { propertyType: 'Single Family', stories: 1 },
  readiness: { ready: true, serviceInterest }, measurements: COUNTY, leadSource,
});

let id = 0;
function pageFor(draft, estimateData = draft.estimateData) {
  id += 1;
  return buildPricingBundle({
    id: `visit-choices-${id}`, token: `visit-choices-${id}`, status: 'sent',
    monthly_total: draft.monthly, annual_total: draft.annual, onetime_total: draft.oneTimeTotal,
    estimate_data: JSON.parse(JSON.stringify(estimateData)),
  });
}
const counts = (page) => Object.fromEntries(page.services.map((s) => [s.key, s.frequencies.map((f) => f.visitsPerYear)]));
const opening = (page) => page.services.map((s) => s.frequencies.find((f) => f.key === s.defaultFrequencyKey));
const cents = (n) => Math.round(Number(n || 0) * 100);

const PEST = [4, 6, 12];
const MOSQUITO = [9, 12];
describe.each(['lead_webhook', 'email_inquiry'])('automatic quote from %s', (source) => {
  test.each([
    ['Recurring Pest Control', { pest_control: PEST }],
    ['Recurring Mosquito Control', { mosquito: MOSQUITO }],
    ['Recurring Pest Control + Recurring Mosquito Control', { pest_control: PEST, mosquito: MOSQUITO }],
    ['Recurring Pest Control + Termite Monitoring', { pest_control: PEST, termite_bait: [1] }],
  ])('%s shows every count and opens on the price it was made at', async (interest, expected) => {
    const draft = await draftFor(interest, source);
    expect(draft.automation.status).toBe('generated');
    const page = await pageFor(draft);
    expect(counts(page)).toEqual(expected);
    expect(opening(page).reduce((sum, f) => sum + cents(f.monthly), 0)).toBe(cents(draft.monthly));

    // The same quote with one count (how it was saved before) had the same fees.
    const { result: _result, engineInputs: _inputs, ...oneCount } = draft.estimateData;
    const before = await pageFor(draft, oneCount);
    const fees = (p) => p.firstVisitFees.map((f) => [f.service, f.amount, f.waivedWithPrepay]);
    expect(fees(page)).toEqual(fees(before));
    if (draft.estimateData.result) expect(page.anchorOneTimePrice).toBe(before.anchorOneTimePrice);

    // Whether it may send itself does not change.
    const mayAutoSend = (estimateData) => leadEstimateAutoSendEligibility({
      id: 'x', status: 'draft', source, pricing_authority: 'SERVER', customer_name: 'Jordan Sample', customer_phone: '+19415550101',
      customer_email: 'jordan@example.com', address: '100 Example Lane, Sarasota, FL 34232', service_interest: interest,
      monthly_total: draft.monthly, annual_total: draft.annual, onetime_total: draft.oneTimeTotal,
      created_at: '2026-12-21T15:00:00.000Z', estimate_data: estimateData,
    }, { now: new Date('2026-12-21T16:00:00Z'), delayMinutes: 15, allowedReviewReasons: ['property_measurements_from_county'] });
    expect(mayAutoSend(draft.estimateData)).toEqual(mayAutoSend(oneCount));
  });
});

test('pest and mosquito: every pair of counts has its own total', async () => {
  const draft = await draftFor('Recurring Pest Control + Recurring Mosquito Control', 'email_inquiry');
  const page = await pageFor(draft);
  expect(page.serviceCadenceCombos).toHaveLength(6);
  const [pest, mosquito] = ['pest_control', 'mosquito'].map((key) => page.services.find((s) => s.key === key));
  for (const combo of page.serviceCadenceCombos) {
    const price = (section) => cents(section.frequencies.find((f) => f.key === combo.selection[section.key]).monthly);
    expect(Math.abs(price(pest) + price(mosquito) - cents(combo.monthly))).toBeLessThanOrEqual(1);
  }
});

test('the office can re-price the quote from its saved request to the same total', async () => {
  const draft = await draftFor('Recurring Pest Control + Recurring Mosquito Control', 'lead_webhook');
  const again = await serverRecomputeFromEstimateData(draft.estimateData);
  expect(again.recomputed).toBe(true);
  expect(cents(again.serverTotals.annualTotal)).toBe(cents(draft.annual));
  expect(draft.estimateData.engineInputs.catalogPricing).toBeUndefined();
});

// The page always opens on quarterly pest, so these keep the one price they were made at.
test.each(['Monthly Pest Control', 'Monthly Pest Control + Recurring Mosquito Control'])('%s keeps one count', async (interest) => {
  const draft = await draftFor(interest, 'email_inquiry');
  expect(draft.automation.status).toBe('generated');
  expect(draft.estimateData).not.toHaveProperty('result');
  expect(cents((await pageFor(draft)).frequencies[0].monthly)).toBe(cents(draft.monthly));
});

test('a quote held for the office shows no choices', async () => {
  const draft = await draftFor('Recurring Pest Control + Recurring Lawn Care', 'lead_webhook');
  expect(draft.automation.status).toBe('manual_review_required');
  expect(draft.estimateData).not.toHaveProperty('result');
});

// Saved with one count, an accepted mosquito plan was read as "quarterly" and booked a single visit (found on a real accept).
test('mosquito opens on its own monthly count, never the generic quarterly one', async () => {
  const page = await pageFor(await draftFor('Recurring Mosquito Control', 'email_inquiry'));
  expect(page.frequencies.map((f) => f.key)).toEqual(['seasonal9', 'monthly12']);
  expect(page.services[0].defaultFrequencyKey).toBe('monthly12');
});

// Lawn alone reads its choices from the request; beside another service the saved choices carry the price they were made at
// (lead-lawn-draft-inputs.js; what an edited one does is in estimate-accept-new-customer-billing-mode.postgres.test.js).
test.each([['Lawn Care', false], ['Lawn Care + Pest Control', true], ['Lawn Care + Mosquito', true]])('%s: stamped choices saved %s', async (interest, saved) => {
  const draft = await buildAutomatedLeadDraftEstimate({
    intake: { serviceInterest: interest }, customer: {}, body: { propertyType: 'Single Family', stories: 1 },
    readiness: { ready: true, serviceInterest: interest }, leadSource: 'lead_webhook',
    measurements: { ...COUNTY, turf: { estimatedTurfSf: 4500, turfSource: 'satellite', turfCappedToParcel: false } },
  });
  expect(draft.automation.status).toBe('generated');
  expect(['result', 'lawnChoices'].map((key) => key in draft.estimateData)).toEqual([saved, saved]);
  expect(counts(await pageFor(draft)).lawn_care).toEqual([9, 12]);
});
