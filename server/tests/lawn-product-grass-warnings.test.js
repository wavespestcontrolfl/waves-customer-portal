'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/lawn-grass-context', () => ({
  grassTypeLabel: (t) => ({ st_augustine: 'St. Augustine', bermuda: 'Bermuda', zoysia: 'Zoysia', bahia: 'Bahia' }[t] || null),
  recordedGrassNamesBahia: (p, l) => [p?.grass_type, p?.track_key, l].some((v) => /bahia/i.test(String(v || ''))),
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
  test('Bahia lawns warn on Celsius, Blindside, Atrazine, MSM, Recognition, Fusilade, Drive XLR8, Monument, Tribute Total, Segment II, and Waves-policy Certainty caution', () => {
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
    expect(matchMessages(ctx.rules, 'Certainty Turf Herbicide')[0]).toMatch(/Waves policy/i);
    expect(matchMessages(ctx.rules, 'Certainty Turf Herbicide')[0]).not.toMatch(/NOT labeled for Bahiagrass/i);
    expect(matchMessages(ctx.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/Waves policy.*do not use on Bahiagrass/i);
  });

  test('Bermuda lawns warn on Waves-policy Atrazine, Recognition + Fusilade tank mix, Fusilade II, Segment II, and liquid Headway 30-day cap without flagging Headway G or Monument/Tribute Total', () => {
    const ctx = activeGrassProductRules({ grassType: 'bermuda' });
    expect(matchMessages(ctx.rules, 'Atrazine 4L')[0]).toMatch(/Waves policy.*do NOT use on Bermuda/i);
    expect(matchMessages(ctx.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/tank-mix with Fusilade II/i);
    expect(matchMessages(ctx.rules, 'Fusilade II Post Emergent Liquid Herbicide')[0]).toMatch(/kills Bermudagrass/i);
    expect(matchMessages(ctx.rules, 'Headway Fungicide')[0]).toMatch(/Headway \(liquid\) on Bermudagrass.*3 fl oz/i);
    expect(matchMessages(ctx.rules, 'Headway G')).toEqual([]);
    expect(matchMessages(ctx.rules, 'Monument 75WG')).toEqual([]);
    expect(matchMessages(ctx.rules, 'Tribute Total WDG')).toEqual([]);
  });

  test('Zoysia lawns warn on Waves-policy Atrazine, Segment II, Dismiss Zoysia cultivars, and Zoysia-specific Fusilade II / Recognition 2(ee) cautions', () => {
    const ctx = activeGrassProductRules({ grassType: 'zoysia' });
    expect(matchMessages(ctx.rules, 'Atrazine 4L')[0]).toMatch(/Zoysia/i);
    expect(matchMessages(ctx.rules, 'Segment II Herbicide')[0]).toMatch(/Zoysia/i);
    expect(matchMessages(ctx.rules, 'Dismiss 64 oz')[0]).toMatch(/Zoysia/i);
    expect(matchMessages(ctx.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/Zoysiagrass/i);
    expect(matchMessages(ctx.rules, 'Fusilade II Post Emergent Liquid Herbicide')[0]).toMatch(/injure Zoysia if used alone.*2\(ee\)/i);
  });

  test('St. Augustine warns on Drive XLR8, Monument, Tribute Total, Segment II, SpeedZone Floratam/Bitterblue cultivars, and Recognition/Fusilade; Celsius and Blindside warn when carpetgrass is noted', () => {
    const clean = activeGrassProductRules({ grassType: 'st_augustine', otherGrasses: [] });
    expect(matchMessages(clean.rules, 'Celsius WG')).toEqual([]);
    expect(matchMessages(clean.rules, 'Blindside Herbicide')).toEqual([]);
    expect(matchMessages(clean.rules, 'Drive XLR8 Post Emergent Liquid Herbicide')[0]).toMatch(/St\. Augustine/i);
    expect(matchMessages(clean.rules, 'Monument 75WG')[0]).toMatch(/St\. Augustine/i);
    expect(matchMessages(clean.rules, 'Tribute Total WDG')[0]).toMatch(/St\. Augustine/i);
    expect(matchMessages(clean.rules, 'SpeedZone Southern')[0]).toMatch(/Floratam or Bitterblue.*50–85°F.*<40°F.*10 days/i);
    expect(matchMessages(clean.rules, 'SpeedZone Southern EW')[0]).toMatch(/Floratam or Bitterblue.*50–85°F.*<40°F.*10 days/i);
    expect(matchMessages(clean.rules, 'SpeedZone Broadleaf')).toEqual([]);
    expect(matchMessages(clean.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/ProVista/i);

    const carpetgrass = activeGrassProductRules({ grassType: 'st_augustine', otherGrasses: ['carpetgrass'] });
    expect(matchMessages(carpetgrass.rules, 'Celsius WG')[0]).toMatch(/carpetgrass/i);
    expect(matchMessages(carpetgrass.rules, 'Blindside Herbicide')[0]).toMatch(/carpetgrass/i);
  });

  test('Mixed-lawn patches propagate Drive XLR8 + Celsius warnings on Bermuda with carpetgrass and Zoysia with bahiagrass', () => {
    const bermudaCarpet = activeGrassProductRules({ grassType: 'bermuda', otherGrasses: ['carpetgrass'] });
    expect(matchMessages(bermudaCarpet.rules, 'Drive XLR8 Post Emergent Liquid Herbicide')[0]).toMatch(/carpetgrass/i);
    expect(matchMessages(bermudaCarpet.rules, 'Celsius WG')[0]).toMatch(/carpetgrass/i);

    const zoysiaBahia = activeGrassProductRules({ grassType: 'zoysia', otherGrasses: ['bahiagrass'] });
    expect(matchMessages(zoysiaBahia.rules, 'Drive XLR8 Post Emergent Liquid Herbicide')[0]).toMatch(/Bahiagrass/i);
    expect(matchMessages(zoysiaBahia.rules, 'Celsius WG')[0]).toMatch(/Bahiagrass/i);

    const stAugBahia = activeGrassProductRules({ grassType: 'st_augustine', otherGrasses: ['bahiagrass'] });
    expect(matchMessages(stAugBahia.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/ProVista.*Bahia/i);
    expect(matchMessages(stAugBahia.rules, 'Certainty Turf Herbicide')[0]).toMatch(/Bahia.*Celsius WG/i);
  });

  test('Unknown or mixed grass warns tech to check grass first on grass-sensitive herbicides', () => {
    for (const grassType of [null, 'unknown', 'mixed']) {
      const ctx = activeGrassProductRules({ grassType });
      expect(ctx.grassLabel).toBe('Unknown');
      expect(matchMessages(ctx.rules, 'Celsius WG')[0]).toMatch(/Check grass first/i);
      expect(matchMessages(ctx.rules, 'Atrazine 4L')[0]).toMatch(/Check grass first/i);
      expect(matchMessages(ctx.rules, 'Drive XLR8')[0]).toMatch(/Check grass first/i);
      expect(matchMessages(ctx.rules, 'Recognition')[0]).toMatch(/Fusilade II on Bermudagrass/i);
      expect(matchMessages(ctx.rules, 'SpeedZone Southern EW')[0]).toMatch(/Floratam or Bitterblue/i);
      expect(matchMessages(ctx.rules, 'Headway Fungicide')[0]).toMatch(/Headway \(liquid\) on Bermudagrass.*3 fl oz/i);
      expect(matchMessages(ctx.rules, 'Headway G')).toEqual([]);
      expect(matchMessages(ctx.rules, 'Dismiss 64 oz')[0]).toMatch(/85°F/i);
    }
  });
});

describe('grassBriefWarnings & DB loaders', () => {
  test('grassBriefWarnings dynamically matches mixed carpetgrass and bahiagrass restrictions on Visit Brief', () => {
    const out = grassBriefWarnings({ grassType: 'bermuda', otherGrasses: ['carpetgrass', 'bahiagrass'] });
    expect(out.heading).toBe('Bermuda on file');
    const carpetLine = out.lines.find((l) => /Carpetgrass also noted/i.test(l));
    const bahiaLine = out.lines.find((l) => /Bahiagrass patches also noted/i.test(l));
    expect(carpetLine).toMatch(/Celsius WG/i);
    expect(carpetLine).toMatch(/Drive XLR8/i);
    expect(bahiaLine).toMatch(/Drive XLR8/i);
    expect(bahiaLine).toMatch(/Monument/i);
    expect(bahiaLine).toMatch(/Celsius WG/i);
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

  test('stamped visit address or source_estimate_id at another property falls back to unknown-grass warnings', async () => {
    loadLawnLimitFlags.mockResolvedValue({ grassKey: 'st_augustine', otherGrasses: [] });
    const mockKnex = jest.fn((table) => ({
      where: () => ({
        select: async () => (table === 'customer_properties'
          ? [{ id: 'prop-only', address_line1: '500 Pine St', address_line2: null, city: 'Sarasota', zip: '34231' }]
          : []),
        first: async () => (table === 'estimates'
          ? { address: '999 Oak Ave, Sarasota, FL 34231' }
          : { address_line1: '100 Main St', address_line2: null, city: 'Sarasota', zip: '34231' }),
      }),
    }));
    const stamped = await buildGrassProductWarningContext({
      id: 'v-other',
      customer_id: 'c1',
      service_address_line1: '100 Main St',
      service_address_city: 'Sarasota',
      service_address_zip: '34231',
    }, mockKnex);
    expect(stamped.grassLabel).toBe('Unknown');
    expect(matchMessages(stamped.rules, 'Celsius WG')[0]).toMatch(/Check grass first/i);

    const est = await buildGrassProductWarningContext({
      id: 'v-est',
      customer_id: 'c1',
      source_estimate_id: 'est-99',
    }, mockKnex);
    expect(est.grassLabel).toBe('Unknown');
    expect(matchMessages(est.rules, 'Celsius WG')[0]).toMatch(/Check grass first/i);

    const multiPrimaryKnex = jest.fn((table) => ({
      where: () => ({
        select: async () => (table === 'customer_properties'
          ? [
            { id: 'prop-primary', is_primary: true, address_line1: '100 Main St', address_line2: null, city: 'Sarasota', zip: '34231' },
            { id: 'prop-second', is_primary: false, address_line1: '999 Oak Ave', address_line2: null, city: 'Sarasota', zip: '34231' },
          ]
          : []),
        first: async () => (table === 'estimates'
          ? { address: '100 Main St, Sarasota, FL 34231' }
          : { address_line1: '100 Main St', address_line2: null, city: 'Sarasota', zip: '34231' }),
      }),
    }));
    const multiMatched = await buildGrassProductWarningContext({
      id: 'v-multi',
      customer_id: 'c1',
      source_estimate_id: 'est-primary',
    }, multiPrimaryKnex);
    expect(multiMatched.grassLabel).toBe('St. Augustine');
    expect(loadLawnLimitFlags).toHaveBeenLastCalledWith('c1', 'prop-primary', multiPrimaryKnex);

    loadLawnLimitFlags.mockResolvedValue({ grassKey: 'st_augustine', otherGrasses: [] });
    const chain = (data) => {
      const q = {
        where: () => q,
        select: async () => data,
        first: async () => (Array.isArray(data) ? data[0] : data),
      };
      return q;
    };
    const conflictingBahiaKnex = jest.fn((table) => {
      if (table === 'customer_properties') return chain([]);
      if (table === 'customer_turf_profiles') return chain([{ grass_type: 'st_augustine', track_key: 'bahia', active: null }]);
      return chain(null);
    });
    const conflictCtx = await buildGrassProductWarningContext({ id: 'v-conflict', customer_id: 'c1' }, conflictingBahiaKnex);
    expect(conflictCtx.otherGrasses).toContain('bahiagrass');
    expect(matchMessages(conflictCtx.rules, 'Celsius WG')[0]).toMatch(/Bahia/i);
    expect(matchMessages(conflictCtx.rules, 'Drive XLR8')[0]).toMatch(/St\. Augustine/i);

    loadLawnLimitFlags.mockResolvedValue({ grassKey: null, otherGrasses: [] });
    const secondaryPropKnex = jest.fn((table) => {
      if (table === 'customer_properties') {
        return chain([
          { id: 'prop-primary', is_primary: true },
          { id: 'prop-second', is_primary: false },
        ]);
      }
      if (table === 'customer_turf_profiles') return chain([{ grass_type: 'bahia', track_key: 'bahia', active: true }]);
      return chain(null);
    });
    const secondaryCtx = await buildGrassProductWarningContext({
      id: 'v-second',
      customer_id: 'c1',
      property_id: 'prop-second',
    }, secondaryPropKnex);
    expect(secondaryCtx.grassLabel).toBe('Unknown');
    expect(matchMessages(secondaryCtx.rules, 'Headway Fungicide')[0]).toMatch(/Check grass first/i);
  });
});
