// Under GATE_LAWN_V13 every grass runs one lawn program, and the pricing knowledge entry written by the
// KB sync says so. The customer guide at /service-details/lawn_care names no grass at all (owner
// 2026-11-26: "dont mention the lawn types"), gate on or off.
jest.mock('../models/db', () => jest.fn());
const { lawnTrackKnowledgeLines, lawnTrackNames } = require('../services/lawn-program');
const { buildServiceDetailsContent } = require('../services/estimate-service-details');

afterEach(() => { delete process.env.GATE_LAWN_V13; });

const lawnRow = (content) => content.systemBox.rows.find((row) => row[0] === 'Built for your lawn');
const guide = async () => {
  const db = require('../models/db');
  db.mockImplementation(() => { throw new Error('no registry in this test'); });
  return buildServiceDetailsContent('lawn_care', {}, {});
};

describe('gate off', () => {
  test('the knowledge line is the old text and the guide row names no grass', async () => {
    expect(lawnTrackKnowledgeLines()).toEqual(['Tracks: St. Augustine | Bermuda | Zoysia | Bahia']);
    expect(lawnTrackNames()).toEqual(['St. Augustine', 'Bermuda', 'Zoysia', 'Bahia']);
    expect(lawnRow(await guide())).toEqual(['Built for your lawn', 'We inspect your lawn before anything goes down and use only products labeled for it']);
  });
});

describe('gate on', () => {
  beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; });

  test('the knowledge entry says one program and splits by no grass', () => {
    expect(lawnTrackKnowledgeLines()).toEqual(['Program: one lawn program for every grass']);
  });

  test('the customer guide row is the same plain row and names no grass', async () => {
    const content = await guide();
    expect(lawnRow(content)).toEqual(['Built for your lawn', 'We inspect your lawn before anything goes down and use only products labeled for it']);
    expect(JSON.stringify(content.systemBox)).not.toMatch(/Bahia|Bermuda|Zoysia|St\. Augustine/);
  });
});

describe('the public quote contract for a bahia lawn', () => {
  const quoteText = (rel) => require('fs').readFileSync(require('path').join(__dirname, '..', '..', rel), 'utf8');

  test('no bahia hold is left in the public quote or its contract, and an unknown grass keeps its message', () => {
    const route = quoteText('server/routes/public-quote.js');
    expect(route).not.toContain('lawn_v13_bahia_no_program');
    expect(route).toContain("unknown_grass_type_priced_st_augustine: 'Your grass type needs a quick look from our team");
    expect(quoteText('docs/public-route-contracts.md')).not.toContain('lawn_v13_bahia_no_program');
  });

  test('a bahia lawn carries no review reason', () => {
    process.env.GATE_LAWN_V13 = 'true';
    const { priceLawnCare } = require('../services/pricing-engine/service-pricing');
    const line = priceLawnCare({ turfSf: 4500, turfConfidence: 'HIGH' }, { track: 'bahia' });
    expect(line.customQuoteReason).toBeUndefined();
    expect(line.requiresManualReview).toBe(false);
  });
});
