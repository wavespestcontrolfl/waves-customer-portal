'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/lawn-grass-context', () => ({
  grassTypeLabel: (t) => ({ st_augustine: 'St. Augustine', bermuda: 'Bermuda', zoysia: 'Zoysia', bahia: 'Bahia' }[t] || null),
}));
jest.mock('../services/estimate-lawn-limits', () => ({
  loadLawnLimitFlags: jest.fn(),
}));

const { loadLawnLimitFlags } = require('../services/estimate-lawn-limits');
const {
  grassBriefWarnings,
  activeGrassProductRules,
  grassBriefWarningsForVisit,
  buildGrassProductWarningContext,
} = require('../services/lawn-product-grass-warnings');

function matchMessages(rules, productName) {
  return (rules || [])
    .filter((r) => new RegExp(r.pattern, 'i').test(productName))
    .map((r) => r.message);
}

afterEach(() => jest.clearAllMocks());

describe('activeGrassProductRules — non-blocking product/grass label warnings', () => {
  test('Bahia lawns warn on Celsius, Certainty, Blindside, Atrazine, MSM, Recognition, Fusilade, Drive XLR8, Monument, Tribute Total, and Segment II', () => {
    const ctx = activeGrassProductRules({ grassType: 'bahia' });
    expect(ctx.grassLabel).toBe('Bahia');
    for (const product of [
      'Celsius WG',
      'Certainty Turf Herbicide',
      'Blindside Herbicide',
      'Atrazine 4L',
      'QP MSM 60DF Turf Herbicide',
      'Manor',
      'Recognition Post Emergent Herbicide',
      'Fusilade II Post Emergent Liquid Herbicide',
      'Drive XLR8 Herbicide Crabgrass Killer',
      'Monument 75WG',
      'Tribute Total WDG',
      'Segment II Herbicide',
    ]) {
      expect(matchMessages(ctx.rules, product).length).toBeGreaterThan(0);
    }
  });

  test('Bermuda lawns warn on Atrazine, Recognition, Fusilade, Segment II, and liquid Headway 30-day cap without flagging Headway G or Monument/Tribute Total', () => {
    const ctx = activeGrassProductRules({ grassType: 'bermuda' });
    expect(matchMessages(ctx.rules, 'Atrazine 4L')[0]).toMatch(/do NOT use on Bermuda/i);
    expect(matchMessages(ctx.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/kills Bermuda/i);
    expect(matchMessages(ctx.rules, 'Fusilade II Post Emergent Liquid Herbicide')[0]).toMatch(/kills Bermudagrass/i);
    expect(matchMessages(ctx.rules, 'Headway Fungicide')[0]).toMatch(/Headway \(liquid\) on Bermudagrass.*3 fl oz/i);
    expect(matchMessages(ctx.rules, 'Headway G')).toEqual([]);
    expect(matchMessages(ctx.rules, 'Monument 75WG')).toEqual([]);
    expect(matchMessages(ctx.rules, 'Tribute Total WDG')).toEqual([]);
  });

  test('Zoysia lawns warn on Atrazine and Segment II plus Recognition/Fusilade pair cautions', () => {
    const ctx = activeGrassProductRules({ grassType: 'zoysia' });
    expect(matchMessages(ctx.rules, 'Atrazine 4L')[0]).toMatch(/Zoysia/i);
    expect(matchMessages(ctx.rules, 'Segment II Herbicide')[0]).toMatch(/Zoysia/i);
    expect(matchMessages(ctx.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/Zoysia/i);
  });

  test('St. Augustine warns on Drive XLR8, Monument, Tribute Total, Segment II, SpeedZone, and Recognition/Fusilade cultivars; Celsius warns ONLY when carpetgrass is noted', () => {
    const clean = activeGrassProductRules({ grassType: 'st_augustine', otherGrasses: [] });
    expect(matchMessages(clean.rules, 'Celsius WG')).toEqual([]);
    expect(matchMessages(clean.rules, 'Drive XLR8 Post Emergent Liquid Herbicide')[0]).toMatch(/St\. Augustine/i);
    expect(matchMessages(clean.rules, 'Monument 75WG')[0]).toMatch(/St\. Augustine/i);
    expect(matchMessages(clean.rules, 'Tribute Total WDG')[0]).toMatch(/St\. Augustine/i);
    expect(matchMessages(clean.rules, 'SpeedZone Southern')[0]).toMatch(/50–85°F/i);
    expect(matchMessages(clean.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/ProVista/i);

    const carpetgrass = activeGrassProductRules({ grassType: 'st_augustine', otherGrasses: ['carpetgrass'] });
    expect(matchMessages(carpetgrass.rules, 'Celsius WG')[0]).toMatch(/carpetgrass/i);
  });

  test('Unknown or mixed grass warns tech to check grass first on grass-sensitive herbicides', () => {
    for (const grassType of [null, 'unknown', 'mixed']) {
      const ctx = activeGrassProductRules({ grassType });
      expect(ctx.grassLabel).toBe('Unknown');
      expect(matchMessages(ctx.rules, 'Celsius WG')[0]).toMatch(/Check grass first/i);
      expect(matchMessages(ctx.rules, 'Atrazine 4L')[0]).toMatch(/Check grass first/i);
      expect(matchMessages(ctx.rules, 'Drive XLR8')[0]).toMatch(/Check grass first/i);
      expect(matchMessages(ctx.rules, 'SpeedZone Southern EW')[0]).toMatch(/Check grass first/i);
      expect(matchMessages(ctx.rules, 'Dismiss 64 oz')[0]).toMatch(/85°F/i);
    }
  });
});

describe('grassBriefWarnings & DB loaders', () => {
  test('grassBriefWarnings adds mixed carpetgrass and bahiagrass lines when noted on otherGrasses', () => {
    const out = grassBriefWarnings({ grassType: 'st_augustine', otherGrasses: ['carpetgrass', 'bahiagrass'] });
    expect(out.heading).toBe('St. Augustine on file');
    expect(out.lines.some((l) => /Carpetgrass also noted/i.test(l))).toBe(true);
    expect(out.lines.some((l) => /Bahiagrass patches also noted/i.test(l))).toBe(true);
  });

  test('grassBriefWarningsForVisit returns warnings for lawn treatments, null for pest/WDO, and fails soft on errors', async () => {
    loadLawnLimitFlags.mockResolvedValue({ grassKey: 'bahia', otherGrasses: [] });
    const lawn = await grassBriefWarningsForVisit({ id: 'v1', customer_id: 'c1', service_type: 'Lawn Care Treatment' }, {});
    expect(lawn.heading).toBe('Bahia on file');

    const pest = await grassBriefWarningsForVisit({ id: 'v2', customer_id: 'c1', service_type: 'Quarterly Pest Control' }, {});
    expect(pest).toBeNull();

    loadLawnLimitFlags.mockRejectedValue(new Error('db down'));
    const failed = await grassBriefWarningsForVisit({ id: 'v3', customer_id: 'c1', service_type: 'Lawn Care' }, {});
    expect(failed.heading).toBe('Grass type not confirmed on file');
  });

  test('buildGrassProductWarningContext fails soft and returns null without svc', async () => {
    expect(await buildGrassProductWarningContext(null, {})).toBeNull();
    loadLawnLimitFlags.mockRejectedValue(new Error('boom'));
    const ctx = await buildGrassProductWarningContext({ id: 'v1', customer_id: 'c1' }, {});
    expect(ctx.grassLabel).toBe('Unknown');
    expect(ctx.rules.length).toBeGreaterThan(5);
  });
});
