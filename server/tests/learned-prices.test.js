'use strict';
// What an approved raise does to one AI draft: the price the engine gives, and the hold that keeps it from sending itself.
const Learned = require('../services/learned-prices');
const { buildEngineInput } = require('../services/estimator-engine/draft-builder');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { callEstimateAutoSendEligibility } = require('../services/estimator-engine/call-estimate-auto-send');

const SERVICES = { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine', lawnFreq: 9 }, mosquito: { tier: 'monthly12' }, treeShrub: {}, palm: { palmCount: 4, treatmentType: 'nutrition' }, rodentBait: {} };
const facts = { home: { value: 2000, source: 'county' }, lot: { value: 9000, source: 'county' }, propertyType: 'Single Family', stories: 1 };
const draft = (services, learnedRaises, more = {}) => {
  const intent = { decision: 'draft', address: '1 Fixture Way, Bradenton, FL 34205', services, ...more };
  const input = buildEngineInput({ intent, propertyFacts: facts, context: {}, learnedRaises });
  return { input, result: generateEstimate({ ...input, measuredTurfSf: 4500 }) };
};
const line = ({ result }, service) => result.lineItems.find((item) => item.service === service);

describe('a learned price on a new AI draft', () => {
  test.each(Object.keys(SERVICES))('%s starts exactly that much above the calculated price', (key) => {
    const services = { [key]: SERVICES[key] };
    const plain = draft(services, null);
    const service = Learned.LINES.find((each) => line(plain, each));
    const raised = line(draft(services, { [service]: 6 }), service);
    expect(raised.priceRaiseAmount).toBe(6);
    expect((raised.perApp ?? raised.perVisit) - (line(plain, service).perApp ?? line(plain, service).perVisit)).toBeCloseTo(6);
  });

  test('a service without a rule, and a business, keep the calculated price', () => {
    expect(draft({ pest: SERVICES.pest }, { lawn_care: 6 }).input.linePriceOverrides).toBeUndefined();
    expect(Learned.learnedOverrides({ pest_control: 6 }, { is_commercial: true, services: { pest: {} } })).toEqual({});
    expect(Learned.learnedOverrides(null, { services: { pest: {} } })).toEqual({});
  });

  test('it waits for a person, so the automatic send refuses it', () => {
    const { result } = draft({ lawn: SERVICES.lawn }, { lawn_care: 6 });
    const held = Learned.holdForLearnedPrice({ lane: 'green', reasons: [] }, result);
    expect(held).toEqual({ lane: 'yellow', reasons: ['lawn starts $6 higher per visit, learned from your edits'] });
    const old = new Date(Date.now() - 3 * 3600 * 1000);
    const row = (verdict) => ({ source: 'estimator_engine', status: 'draft', customer_email: 'fixture@example.com', pricing_authority: 'SERVER', created_at: old, updated_at: old,
      estimate_data: { estimatorEngine: { callLogId: 'c1', lane: verdict.lane, laneReasons: verdict.reasons, autoSendShadow: { verdict: 'would_send', reasons: [], fixes: [] } } } });
    expect(callEstimateAutoSendEligibility(row({ lane: 'green', reasons: [] }))).toEqual({ eligible: true, reason: null });
    expect(callEstimateAutoSendEligibility(row(held)).eligible).toBe(false);
  });

  test('a draft at the calculated price is not held', () => {
    const green = { lane: 'green', reasons: [] };
    expect(Learned.holdForLearnedPrice(green, draft({ lawn: SERVICES.lawn }, null).result)).toBe(green);
  });
});

describe('when his edits are worth asking about', () => {
  test.each([
    ['three raises are too few', [6, 6, 6], 0, null],
    ['half of the drafts is not most of them', [6, 6, 6, 6, 0, 0, 0, 0], 0, null],
    ['four of seven, at the middle raise in whole dollars', [5, 6, 7, 8, 0, 0, 0], 0, 6],
    ['the raise already in use', [6, 6, 6, 6], 6, null],
    ['higher again on most drafts', [10, 10, 10, 10, 6], 6, 10],
    ['taken off most drafts', [0, 0, 0, 0, 6], 6, 0],
    ['mixed both ways', [0, 0, 0, 10, 10, 10], 6, null],
  ])('%s', (_name, raises, now, offer) => expect(Learned.raiseToOffer(raises, now)).toBe(offer));
});
