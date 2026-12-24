// Termite (WDO included) and commercial quotes are sent by a person (owner
// 2026-11-23 and 2026-12-01). Every lead draft here is built by the real lead
// builder and judged by the real sender rule, so a new draft shape that hides
// the service from the hold fails this file.
const { buildAutomatedLeadDraftEstimate, evaluateLeadEstimateAutomationReadiness } = require('../services/lead-estimate-automation');
const { leadEstimateAutoSendEligibility, processLeadEstimateAutoSendBatch } = require('../services/lead-estimate-auto-send');
const { assertNoHeldScope, estimateCarriesHeldScope } = require('../services/auto-send-held-scope');
const { isLeadWebhookDraftHeld } = require('../services/draft-review-reminder')._private;

const ADDRESS = '4521 Synthetic Palm Dr, Venice, FL 34285';
const HOLD = { eligible: false, reason: 'termite_or_commercial_hold' };
const NOW = new Date('2026-12-24T17:00:00.000Z');

async function leadDraftRow(serviceInterest, { readiness = {}, row = {} } = {}) {
  const intake = {
    serviceInterest,
    email: 'lead@example.com',
    fullAddress: ADDRESS,
    normalizedAddress: { line1: '4521 Synthetic Palm Dr', city: 'Venice', state: 'FL', zip: '34285', fullAddress: ADDRESS },
  };
  const ready = { ...evaluateLeadEstimateAutomationReadiness({ intake, customer: {}, body: {}, phone: '+19415550142' }), ...readiness };
  const draft = await buildAutomatedLeadDraftEstimate({
    intake,
    customer: {},
    body: {},
    readiness: ready,
    measurements: { homeSqFt: 2000, lotSqFt: 8000, propertyType: 'Single Family', source: 'county_assessed' },
  });
  return {
    id: 'estimate-1',
    source: 'lead_webhook',
    status: 'draft',
    pricing_authority: 'SERVER',
    customer_phone: '+19415550142',
    customer_email: 'lead@example.com',
    created_at: new Date(NOW.getTime() - 60 * 60 * 1000).toISOString(),
    updated_at: new Date(NOW.getTime() - 60 * 60 * 1000).toISOString(),
    estimate_data: draft.estimateData,
    ...row,
  };
}

// The live settings let county-sized drafts go out by themselves.
function verdict(row) {
  const { leadEstimateAutomation = {}, draftEstimateAutomation = {} } = row.estimate_data.automation;
  const allowedReviewReasons = [...(leadEstimateAutomation.review || []), ...(draftEstimateAutomation.review || [])];
  return leadEstimateAutoSendEligibility(row, { now: NOW, delayMinutes: 30, allowedReviewReasons });
}

describe('a lead quote with termite or commercial work never sends itself', () => {
  test.each([
    ['bait only', 'Termite bait monitoring'],
    ['recurring termite protection', 'Recurring Termite Protection'],
    ['bait and pest', 'Quarterly Pest Control + Termite Bait Monitoring'],
  ])('%s: priced, then held', async (_label, interest) => {
    const row = await leadDraftRow(interest);
    expect(row.estimate_data.automation.draftEstimateAutomation).toMatchObject({ status: 'generated', generated: true });
    expect(verdict(row)).toEqual(HOLD);
    // The service itself holds the draft, not only its label.
    row.estimate_data.automation.draftEstimateAutomation.serviceInterest = 'Quarterly Pest Control';
    expect(verdict({ ...row, service_interest: 'Quarterly Pest Control' })).toEqual(HOLD);
  });

  test('the keyed termite_bait lead is held', async () => {
    const row = await leadDraftRow('Termite Bait Station Service', { readiness: { serviceKey: 'termite_bait', serviceKeyInstant: true } });
    expect(row.estimate_data.automation.draftEstimateAutomation.generated).toBe(true);
    expect(verdict(row)).toEqual(HOLD);
  });

  test('a WDO lead never goes out', async () => {
    const row = await leadDraftRow('WDO Inspection');
    expect(verdict(row).eligible).toBe(false);
    expect(estimateCarriesHeldScope(row, row.estimate_data)).toBe(true);
  });

  test('a commercial quote under a plain label is held', async () => {
    const row = await leadDraftRow('Quarterly Pest Control');
    row.estimate_data.automation.draftEstimateAutomation.engineInput.isCommercial = true;
    expect(verdict(row)).toEqual(HOLD);
    expect(verdict(await leadDraftRow('Quarterly Pest Control', { row: { service_interest: 'Commercial Pest Control' } }))).toEqual(HOLD);
  });

  test('termite work the office added to a reopened lead draft is held', async () => {
    const row = await leadDraftRow('Quarterly Pest Control');
    row.estimate_data.inputs = { svcPest: true, svcTermiteBait: true };
    expect(verdict(row)).toEqual(HOLD);
  });

  test.each(['Quarterly Pest Control', 'Recurring Mosquito Control'])('%s still sends itself', async (interest) => {
    const row = await leadDraftRow(interest, { row: { service_interest: interest } });
    // Every lead quote carries pricing stamps named after termite; they are not termite work.
    expect(JSON.stringify(row.estimate_data)).toMatch(/termite/i);
    expect(verdict(row)).toEqual({ eligible: true, reason: null });
  });

  // One scan over one draft, with only the database and the sender faked.
  async function scan(row, sendEstimateNow) {
    const patches = [];
    const database = (table) => {
      let read = table === 'estimates' ? [row] : [];
      const chain = {
        where: (key) => { if (key?.status === 'sending') read = []; return chain; },
        returning: async () => [{ ...row }],
        update: (patch) => { patches.push(patch); return chain; },
        select: async () => read,
        first: async () => null,
      };
      for (const step of ['whereNull', 'whereNot', 'whereRaw', 'whereIn', 'whereNotIn', 'whereNotNull', 'orWhere', 'leftJoin', 'join', 'orderBy', 'limit']) chain[step] = () => chain;
      return chain;
    };
    database.fn = { now: () => 'NOW()' };
    database.raw = (sql, bindings) => ({ sql, bindings });
    const result = await processLeadEstimateAutoSendBatch({
      database,
      now: NOW,
      sendEstimateNow,
      config: { delayMinutes: 30, limit: 10, createdAfter: new Date(NOW.getTime() - 24 * 60 * 60 * 1000), allowedReviewReasons: ['property_measurements_from_county'], sendMethod: 'both' },
    });
    const stamp = patches.map((patch) => patch.estimate_data?.bindings?.[0]).filter(Boolean).map((json) => JSON.parse(json)).at(-1);
    return { result, stamp };
  }
  function remindedAfter(row, stamp) {
    row.estimate_data.automation.autoSend = stamp;
    return isLeadWebhookDraftHeld(row);
  }

  test('the scan sends nothing, stamps the draft held, and the office reminder picks it up', async () => {
    const row = await leadDraftRow('Quarterly Pest Control + Termite Bait Monitoring');
    expect(isLeadWebhookDraftHeld(row)).toBe(false);
    const sendEstimateNow = jest.fn();
    const { result, stamp } = await scan(row, sendEstimateNow);
    expect(sendEstimateNow).not.toHaveBeenCalled();
    expect(result).toMatchObject({ scanned: 1, sent: 0, blocked: 1 });
    expect(stamp.blockedReason).toBe('termite_or_commercial_hold');
    expect(remindedAfter(row, stamp)).toBe(true);
  });

  test('a pest draft whose grouped property has termite work is held for the office, not failed', async () => {
    const row = await leadDraftRow('Quarterly Pest Control');
    const termite = await leadDraftRow('Termite bait monitoring');
    const { result, stamp } = await scan(row, async () => {
      assertNoHeldScope(termite, termite.estimate_data);
      return { sent: true };
    });
    expect(result).toMatchObject({ sent: 0, failed: 0, blocked: 1 });
    expect(stamp).toMatchObject({ blockedReason: 'termite_or_commercial_hold' });
    expect(stamp.attemptedAt).toBeUndefined();
    expect(remindedAfter(row, stamp)).toBe(true);
  });

  test('any other send error is still a failure', async () => {
    const { result, stamp } = await scan(await leadDraftRow('Quarterly Pest Control'), async () => { throw new Error('provider down'); });
    expect(result).toMatchObject({ failed: 1, blocked: 0 });
    expect(stamp).toMatchObject({ result: 'failed' });
  });

  test('a grouped second property with termite work refuses the automatic group send', async () => {
    const termite = await leadDraftRow('Termite bait monitoring');
    const pest = await leadDraftRow('Quarterly Pest Control');
    expect(() => assertNoHeldScope(termite, termite.estimate_data)).toThrow(expect.objectContaining({ code: 'TERMITE_OR_COMMERCIAL_HOLD', statusCode: 422 }));
    expect(() => assertNoHeldScope(pest, pest.estimate_data)).not.toThrow();
  });
});

describe('the shared rule reads service names in every spelling a draft uses', () => {
  test.each(['termite', 'termiteBait', 'termite_bait', 'fumigation', 'commercial', 'commercialPest', 'commercial_lawn', 'trenching', 'boraCare', 'preSlabTermiticide', 'wdo', 'foam'])('%s is held', (key) => {
    expect(estimateCarriesHeldScope({}, { engineInputs: { services: { [key]: {} } } })).toBe(true);
    expect(estimateCarriesHeldScope({}, { services: { pest: {}, [key]: {} } })).toBe(true);
    expect(estimateCarriesHeldScope({ service_interest: 'Quarterly Pest Control' }, { automation: { draftEstimateAutomation: { engineInput: { services: { [key]: {} } } } } })).toBe(true);
  });

  test.each(['pest', 'lawn', 'mosquito', 'treeShrub', 'rodentBait', 'flea'])('%s is not', (key) => {
    expect(estimateCarriesHeldScope({}, { engineInputs: { isCommercial: false, services: { [key]: {} } } })).toBe(false);
  });
});
