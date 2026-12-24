'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/lawn-grass-context', () => ({
  ...jest.requireActual('../services/lawn-grass-context'),
  grassTypeLabel: (t) => ({ st_augustine: 'St. Augustine', bermuda: 'Bermuda', zoysia: 'Zoysia', bahia: 'Bahia' }[t] || null),
}));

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

function fakeKnex(tables = {}) {
  const knex = jest.fn((table) => {
    const rows = tables[table];
    const chain = {
      where: () => chain,
      select: async () => (Array.isArray(rows) ? rows : (rows ? [rows] : [])),
      first: async () => (Array.isArray(rows) ? (rows[0] ?? null) : (rows ?? null)),
    };
    return chain;
  });
  knex.raw = (sql) => ({ sql });
  return knex;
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
    expect(matchMessages(ctx.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/NOT labeled for Bahiagrass/i);
  });

  test('Bermuda lawns warn on Waves-policy Atrazine, Recognition + Fusilade tank mix, Fusilade II, Segment II, and liquid Headway 30-day cap without flagging Headway G or Monument/Tribute Total', () => {
    const ctx = activeGrassProductRules({ grassType: 'bermuda' });
    expect(matchMessages(ctx.rules, 'Atrazine 4L')[0]).toMatch(/Waves policy.*do NOT use on Bermuda/i);
    expect(matchMessages(ctx.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/tank-mix with Fusilade II/i);
    expect(matchMessages(ctx.rules, 'Fusilade II Post Emergent Liquid Herbicide')[0]).toMatch(/kills Bermudagrass/i);
    expect(matchMessages(ctx.rules, 'Headway Fungicide')[0]).toMatch(/Headway \(liquid\) on Bermudagrass.*3 fl oz/i);
    expect(matchMessages(ctx.rules, 'Quali-Pro Strobe Pro SC')[0]).toMatch(/Headway \(liquid\) on Bermudagrass.*3 fl oz/i);
    expect(matchMessages(ctx.rules, 'Strobe Pro G')).toEqual([]);
    expect(matchMessages(ctx.rules, 'Headway G')[0]).toMatch(/Headway G \(granular\) on Bermudagrass.*3 lb/i);
    expect(matchMessages(ctx.rules, 'Monument 75WG')).toEqual([]);
    expect(matchMessages(ctx.rules, 'Tribute Total WDG')).toEqual([]);
  });

  test('Torocity warns on St. Augustine, Bermuda, Zoysia, and an unconfirmed lawn', () => {
    const warning = (grassType) => matchMessages(activeGrassProductRules({ grassType }).rules, 'Torocity Herbicide')[0];
    expect(warning('st_augustine')).toMatch(/sod farms only/i);
    expect(warning('bermuda')).toMatch(/do not spray on Bermudagrass/i);
    expect(warning('zoysia')).toMatch(/Zoysiagrass/i);
    expect(warning(null)).toMatch(/Check grass first/i);
    const patches = activeGrassProductRules({ grassType: 'bahia', otherGrasses: ['bermudagrass'] });
    expect(matchMessages(patches.rules, 'Torocity Herbicide').join(' ')).toMatch(/Bermudagrass patches noted/i);
    expect(warning('bahia')).toMatch(/not on the label/i);
  });

  test('Zoysia lawns warn on Waves-policy Atrazine, Segment II, Dismiss Zoysia cultivars, and Zoysia-specific Fusilade II / Recognition 2(ee) cautions', () => {
    const ctx = activeGrassProductRules({ grassType: 'zoysia' });
    expect(matchMessages(ctx.rules, 'Atrazine 4L')[0]).toMatch(/Zoysia/i);
    expect(matchMessages(ctx.rules, 'Segment II Herbicide')[0]).toMatch(/Zoysia/i);
    expect(matchMessages(ctx.rules, 'Dismiss 64 oz')[0]).toMatch(/Zoysia/i);
    expect(matchMessages(ctx.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/Zoysiagrass/i);
    expect(matchMessages(ctx.rules, 'Fusilade II Post Emergent Liquid Herbicide')[0]).toMatch(/injure Zoysia if used alone.*2\(ee\)/i);
  });

  test('St. Augustine warns on Drive XLR8, Monument, Tribute Total, Segment II, SpeedZone, Recognition/Fusilade, and mixed patches', () => {
    const clean = activeGrassProductRules({ grassType: 'st_augustine', otherGrasses: [] });
    expect(matchMessages(clean.rules, 'Celsius WG')).toEqual([]);
    expect(matchMessages(clean.rules, 'Blindside Herbicide')).toEqual([]);
    expect(matchMessages(clean.rules, 'Atrazine 4L')).toEqual([]);
    expect(matchMessages(clean.rules, 'Drive XLR8 Post Emergent Liquid Herbicide')[0]).toMatch(/St\. Augustine/i);
    expect(matchMessages(clean.rules, 'Monument 75WG')[0]).toMatch(/St\. Augustine/i);
    expect(matchMessages(clean.rules, 'Tribute Total WDG')[0]).toMatch(/St\. Augustine/i);
    expect(matchMessages(clean.rules, 'SpeedZone Southern')[0]).toMatch(/do NOT spray on any St\. Augustine lawn/i);
    expect(matchMessages(clean.rules, 'SpeedZone Southern EW')[0]).toMatch(/do NOT spray on any St\. Augustine lawn/i);
    for (const name of ['SpeedZone Broadleaf', 'SpeedZone', 'Speed Zone', 'Speed-Zone', 'SPEEDZONE EW', 'Speed-Zone Southern', 'SpeedZoneSouthern', 'SpeedZone® Southern', 'SpeedZone®']) {
      expect(matchMessages(clean.rules, name)).toEqual([expect.stringMatching(/do NOT spray on any St\. Augustine lawn/i)]);
    }
    // The Southern temperature limits stay on Southern; another SpeedZone has its own label.
    const bermuda = activeGrassProductRules({ grassType: 'bermuda', otherGrasses: [] });
    expect(matchMessages(bermuda.rules, 'SpeedZone Broadleaf')).toEqual([]);
    for (const name of ['Speed-Zone Southern', 'SpeedZone® Southern EW', 'SpeedZone']) {
      expect(matchMessages(bermuda.rules, name)).toEqual([expect.stringMatching(/50–85°F/)]);
    }
    expect(matchMessages(clean.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/ProVista/i);

    const carpetgrass = activeGrassProductRules({ grassType: 'st_augustine', otherGrasses: ['carpetgrass'] });
    expect(matchMessages(carpetgrass.rules, 'Celsius WG')[0]).toMatch(/carpetgrass/i);
    expect(matchMessages(carpetgrass.rules, 'Blindside Herbicide')[0]).toMatch(/carpetgrass/i);
    expect(matchMessages(carpetgrass.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/carpetgrass/i);
    expect(matchMessages(carpetgrass.rules, 'Atrazine 4L')[0]).toMatch(/carpetgrass/i);
    expect(matchMessages(carpetgrass.rules, 'SpeedZone Southern')[0]).toMatch(/carpetgrass/i);

    const unknownCarpet = activeGrassProductRules({ grassType: null, otherGrasses: ['carpetgrass'] });
    expect(matchMessages(unknownCarpet.rules, 'Recognition Post Emergent Herbicide')[0]).toMatch(/Check grass first.*NOT labeled for carpetgrass/i);

    const bermudaPatch = activeGrassProductRules({ grassType: 'st_augustine', otherGrasses: ['bermudagrass'] });
    expect(matchMessages(bermudaPatch.rules, 'Atrazine 4L')[0]).toMatch(/Waves policy.*Bermuda/i);
    expect(matchMessages(bermudaPatch.rules, 'Recognition Post Emergent Herbicide')[0]).not.toMatch(/do NOT tank-mix/i);
  });

  test('Mixed-lawn patches propagate Drive XLR8, Celsius, Recognition, and Certainty warnings cleanly', () => {
    const bermudaCarpet = activeGrassProductRules({ grassType: 'bermuda', otherGrasses: ['carpetgrass'] });
    expect(matchMessages(bermudaCarpet.rules, 'Drive XLR8 Post Emergent Liquid Herbicide')[0]).toMatch(/carpetgrass/i);
    expect(matchMessages(bermudaCarpet.rules, 'Celsius WG')[0]).toMatch(/carpetgrass/i);
    expect(matchMessages(bermudaCarpet.rules, 'Monument 75WG')[0]).toMatch(/carpetgrass/i);
    expect(matchMessages(bermudaCarpet.rules, 'Tribute Total WDG')[0]).toMatch(/carpetgrass/i);

    const zoysiaBermuda = activeGrassProductRules({ grassType: 'zoysia', otherGrasses: ['bermudagrass'] });
    expect(matchMessages(zoysiaBermuda.rules, 'Headway Fungicide')[0]).toMatch(/Bermudagrass patches noted.*3 fl oz/i);
    expect(matchMessages(zoysiaBermuda.rules, 'Headway G')[0]).toMatch(/Bermudagrass patches noted.*3 lb/i);
    expect(matchMessages(zoysiaBermuda.rules, 'Atrazine 4L')[0]).toMatch(/Waves policy.*Bermuda/i);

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
      expect(matchMessages(ctx.rules, 'SpeedZone Southern EW')[0]).toMatch(/NOT for any St\. Augustine/i);
      expect(matchMessages(ctx.rules, 'SpeedZone Broadleaf')).toEqual([expect.stringMatching(/NOT for any St\. Augustine/i)]);
      expect(matchMessages(ctx.rules, 'Headway Fungicide')[0]).toMatch(/Headway \(liquid\) on Bermudagrass.*3 fl oz/i);
      expect(matchMessages(ctx.rules, 'Headway G')[0]).toMatch(/Headway G \(granular\) on Bermudagrass.*3 lb/i);
      expect(matchMessages(ctx.rules, 'Dismiss 64 oz')[0]).toMatch(/85°F/i);
    }
  });
});

describe('grassBriefWarnings & DB loaders', () => {
  test('grassBriefWarnings dynamically matches mixed carpetgrass, bahiagrass, and bermudagrass restrictions on Visit Brief', () => {
    const out = grassBriefWarnings({ grassType: 'st_augustine', otherGrasses: ['carpetgrass', 'bahiagrass', 'bermudagrass'] });
    expect(out.heading).toBe('St. Augustine on file');
    const carpetLine = out.lines.find((l) => /Carpetgrass also noted/i.test(l));
    const bahiaLine = out.lines.find((l) => /Bahiagrass patches also noted/i.test(l));
    const bermudaLine = out.lines.find((l) => /Bermudagrass patches also noted/i.test(l));
    expect(carpetLine).toMatch(/Celsius WG/i);
    expect(carpetLine).toMatch(/Blindside/i);
    expect(carpetLine).toMatch(/Atrazine/i);
    expect(carpetLine).toMatch(/Recognition/i);
    expect(carpetLine).toMatch(/Drive XLR8/i);
    expect(carpetLine).toMatch(/Monument/i);
    expect(carpetLine).toMatch(/Tribute Total/i);
    expect(carpetLine).toMatch(/SpeedZone Southern/i);
    expect(bahiaLine).toMatch(/Drive XLR8/i);
    expect(bahiaLine).toMatch(/Monument/i);
    expect(bahiaLine).toMatch(/Celsius WG/i);
    expect(bermudaLine).toMatch(/Atrazine/i);
    expect(bermudaLine).toMatch(/3 fl oz.*3 lb/i);
  });

  test('grassBriefWarningsForVisit returns warnings for lawn treatments, null for pest/WDO, and fails soft on errors', async () => {
    const bahiaDb = fakeKnex({
      customer_properties: [],
      customer_turf_profiles: [{ id: 'tp1', grass_type: 'bahia', other_grasses: [] }],
    });
    const lawn = await grassBriefWarningsForVisit({ id: 'v1', customer_id: 'c1', service_type: 'Lawn Care Treatment' }, bahiaDb);
    expect(lawn.heading).toBe('Bahia on file');

    const pest = await grassBriefWarningsForVisit({ id: 'v2', customer_id: 'c1', service_type: 'Quarterly Pest Control' }, bahiaDb);
    expect(pest).toBeNull();

    const failingDb = jest.fn(() => { throw new Error('db down'); });
    const failed = await grassBriefWarningsForVisit({ id: 'v3', customer_id: 'c1', service_type: 'Lawn Care' }, failingDb);
    expect(failed.heading).toBe('Grass type not confirmed on file');
  });

  test('buildGrassProductWarningContext handles address scoping, multi-property primary match, secondary property, and legacy Bahia conflict', async () => {
    expect(await buildGrassProductWarningContext(null, fakeKnex())).toBeNull();

    const stampedDiffersFromSoleProp = fakeKnex({
      customer_properties: [{ id: 'prop-only', is_primary: true, address_line1: '500 Pine St', address_line2: null, city: 'Sarasota', zip: '34231' }],
      customer_turf_profiles: [{ id: 'tp1', grass_type: 'st_augustine', other_grasses: [] }],
      customers: { address_line1: '100 Main St', address_line2: null, city: 'Sarasota', zip: '34231' },
    });
    const stamped = await buildGrassProductWarningContext({
      id: 'v-other',
      customer_id: 'c1',
      service_address_line1: '100 Main St',
      service_address_city: 'Sarasota',
      service_address_zip: '34231',
    }, stampedDiffersFromSoleProp);
    expect(stamped.grassLabel).toBe('Unknown');
    expect(matchMessages(stamped.rules, 'Celsius WG')[0]).toMatch(/Check grass first/i);

    const multiPropDb = fakeKnex({
      customer_properties: [
        { id: 'prop-primary', is_primary: true, address_line1: '100 Main St', address_line2: null, city: 'Sarasota', zip: '34231' },
        { id: 'prop-second', is_primary: false, address_line1: '999 Oak Ave', address_line2: null, city: 'Sarasota', zip: '34231' },
      ],
      estimates: { address: '100 Main St, Sarasota, FL 34231' },
      customer_turf_profiles: [{ id: 'tp1', grass_type: 'st_augustine', other_grasses: [] }],
    });
    const multiMatched = await buildGrassProductWarningContext({
      id: 'v-multi',
      customer_id: 'c1',
      source_estimate_id: 'est-primary',
    }, multiPropDb);
    expect(multiMatched.grassLabel).toBe('St. Augustine');

    const secondaryCtx = await buildGrassProductWarningContext({
      id: 'v-second',
      customer_id: 'c1',
      property_id: 'prop-second',
    }, multiPropDb);
    expect(secondaryCtx.grassLabel).toBe('Unknown');
    expect(matchMessages(secondaryCtx.rules, 'Headway Fungicide')[0]).toMatch(/Check grass first/i);

    const secondaryBahiaDb = fakeKnex({
      customer_properties: [
        { id: 'prop-primary', is_primary: true, lawn_type: 'St. Augustine' },
        { id: 'prop-second', is_primary: false, lawn_type: 'Bahia' },
      ],
      customer_turf_profiles: [{ id: 'tp-home', grass_type: 'st_augustine', other_grasses: ['carpetgrass'] }],
    });
    // Override first() on customer_properties to return the targeted secondary property row
    const secondaryTargetedDb = jest.fn((table) => {
      if (table === 'customer_properties') {
        const rows = [
          { id: 'prop-primary', customer_id: 'c1', is_primary: true, lawn_type: 'St. Augustine', address_line1: '100 Main St', city: 'Sarasota', zip: '34231' },
          { id: 'prop-second', customer_id: 'c1', is_primary: false, lawn_type: 'Bahia', address_line1: '999 Oak Ave', city: 'Sarasota', zip: '34231' },
        ];
        return {
          where: (cond) => ({
            select: async () => rows.filter((r) => !cond?.customer_id || r.customer_id === cond.customer_id),
            first: async () => rows.find((r) => (!cond?.id || r.id === cond.id) && (!cond?.customer_id || r.customer_id === cond.customer_id)) || null,
          }),
        };
      }
      return secondaryBahiaDb(table);
    });
    const secondaryBahiaCtx = await buildGrassProductWarningContext({
      id: 'v-second-bahia',
      customer_id: 'c1',
      property_id: 'prop-second',
    }, secondaryTargetedDb);
    expect(secondaryBahiaCtx.grassType).toBe('bahia');
    expect(secondaryBahiaCtx.otherGrasses).toEqual([]);
    expect(matchMessages(secondaryBahiaCtx.rules, 'Celsius WG')[0]).toMatch(/NOT labeled for Bahiagrass/i);
    expect(matchMessages(secondaryBahiaCtx.rules, 'Celsius WG')[0]).not.toMatch(/carpetgrass/i);

    const stampedSecondaryCtx = await buildGrassProductWarningContext({
      id: 'v-stamped-second',
      customer_id: 'c1',
      service_address_line1: '999 Oak Ave',
      service_address_city: 'Sarasota',
      service_address_zip: '34231',
    }, secondaryTargetedDb);
    expect(stampedSecondaryCtx.grassType).toBe('bahia');

    const foreignPropCtx = await buildGrassProductWarningContext({
      id: 'v-foreign-prop',
      customer_id: 'c2',
      property_id: 'prop-second',
    }, secondaryTargetedDb);
    expect(foreignPropCtx.grassLabel).toBe('Unknown');

    const mixedLegacyZoysiaDb = fakeKnex({
      customer_properties: [],
      customer_turf_profiles: null,
      customers: { lawn_type: 'St. Augustine and Zoysia' },
    });
    const zoysiaLegacyCtx = await buildGrassProductWarningContext({ id: 'v-legacy-zoysia', customer_id: 'c1' }, mixedLegacyZoysiaDb);
    expect(zoysiaLegacyCtx.otherGrasses).toContain('zoysiagrass');
    expect(matchMessages(zoysiaLegacyCtx.rules, 'Atrazine 4L')[0]).toMatch(/Waves policy.*Zoysia/i);

    const conflictingLegacyDb = fakeKnex({
      customer_properties: [],
      customer_turf_profiles: [{ id: 'tp-legacy', grass_type: 'st_augustine', track_key: 'bahia', active: null, other_grasses: [] }],
    });
    const conflictCtx = await buildGrassProductWarningContext({ id: 'v-conflict', customer_id: 'c1' }, conflictingLegacyDb);
    expect(conflictCtx.otherGrasses).toContain('bahiagrass');
    expect(matchMessages(conflictCtx.rules, 'Celsius WG')[0]).toMatch(/Bahia/i);
    expect(matchMessages(conflictCtx.rules, 'Drive XLR8')[0]).toMatch(/St\. Augustine/i);

    const profileErrorDb = jest.fn((table) => {
      if (table === 'customer_properties') return fakeKnex({ customer_properties: [] })('customer_properties');
      if (table === 'customer_turf_profiles') {
        const fail = {
          where: () => fail,
          first: async () => { throw new Error('turf profile read failed'); },
        };
        return fail;
      }
      return fakeKnex({ customers: { lawn_type: 'St. Augustine' } })(table);
    });
    const failedProfileCtx = await buildGrassProductWarningContext({ id: 'v-err', customer_id: 'c1' }, profileErrorDb);
    expect(failedProfileCtx.grassLabel).toBe('Unknown');
    expect(matchMessages(failedProfileCtx.rules, 'Celsius WG')[0]).toMatch(/Check grass first/i);

    const mixedLegacyDb = fakeKnex({
      customer_properties: [],
      customer_turf_profiles: null,
      customers: { lawn_type: 'St. Augustine and Bermudagrass' },
    });
    const mixedLegacyCtx = await buildGrassProductWarningContext({ id: 'v-legacy-mix', customer_id: 'c1' }, mixedLegacyDb);
    expect(mixedLegacyCtx.grassType).toBe('st_augustine');
    expect(mixedLegacyCtx.otherGrasses).toContain('bermudagrass');
    expect(matchMessages(mixedLegacyCtx.rules, 'Headway Fungicide')[0]).toMatch(/Bermudagrass patches noted.*3 fl oz/i);
    expect(matchMessages(mixedLegacyCtx.rules, 'Headway G')[0]).toMatch(/Bermudagrass patches noted.*3 lb/i);
    expect(matchMessages(mixedLegacyCtx.rules, 'Atrazine 4L')[0]).toMatch(/Waves policy.*Bermuda/i);
  });
});
