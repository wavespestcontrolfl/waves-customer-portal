'use strict';
// The equipment a visit calls for: its checklist, its products and the protocol's own steps. Synthetic products.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { gearFor, gearForVisit, gearPhotos, GEAR, VISIT_GEAR } = require('../services/visit-gear');
const { withoutBaitGun } = require('../models/migrations/20261224200000_no_bait_gun');
const protocols = require('../config/protocols.json');

const use = (product, over = {}) => ({ product, selected: true, sprayers: [], tank: false, ...over });
const granule = use({ name: 'Sample fertilizer', formulation: 'granular' });
const liquid = use({ name: 'Sample liquid', formulation: 'liquid' }, { tank: true });
const tool = (kit_key) => ({ kit_key, label: `${kit_key} label` });
const keys = (name, { required = [], products = [], ...over } = {}) => gearFor({ services: [{ name }], required: [required], products, ...over }).map((item) => item.key);

describe('visit gear', () => {
  test('granules bring the spreader; a lawn visit with only liquids leaves it and brings the spray gun', () => {
    const lawn = { required: [tool('push_spreader'), tool('soil_probe')], isLawn: true };
    expect(keys('Lawn Care Treatment', { ...lawn, products: [granule] })).toEqual(['push_spreader', 'soil_probe', 'milwaukee_batteries']);
    expect(keys('Lawn Care Treatment', { ...lawn, products: [liquid] })).toEqual(['soil_probe', 'lawn_spray_gun', 'milwaukee_batteries']);
    // No products known: the checklist stands.
    expect(keys('Lawn Care Treatment', lawn)).toEqual(['push_spreader', 'soil_probe', 'milwaukee_batteries']);
    // One only "if needed" keeps the checklist's spreader and adds none.
    expect(keys('Quarterly Pest Control', { products: [{ ...granule, selected: false }] })).toEqual([]);
  });

  test('a roach treatment brings the B&G and its own tools, not the rest of the pest checklist', () => {
    expect(keys('Cockroach Control', { required: [tool('bg_sprayer'), tool('backpack_sprayer'), tool('cobweb_duster')], products: [use({ name: 'Sample' }, { sprayers: ['bg_1_gal', 'flowzone_4_gal'] })] }))
      .toEqual(['bg_sprayer', 'vacuum', 'glue_boards', 'flashlight']);
  });

  test('a sprayer the mix names is added only when none brought fits it', () => {
    const spray = (sprayers) => ({ products: [use({ name: 'Sample' }, { sprayers })] });
    expect(keys('Bed Bug Treatment', spray(['bg_1_gal', 'flowzone_4_gal']))).toEqual(['vacuum', 'flashlight', 'bg_sprayer']);
    expect(keys('Quarterly Pest Control', { ...spray(['bg_1_gal', 'flowzone_4_gal']), required: [tool('backpack_sprayer')] })).toEqual(['backpack_sprayer', 'flowzone_battery']);
  });

  test('trapping has its gear, an add-on brings its own, a consultation brings nothing', () => {
    expect(keys('Rodent Trapping Service')).toEqual(['rat_traps', 'peanut_butter', 'headlamp', 'gloves']);
    // What fastens, marks and cleans belongs to exclusion and sanitation.
    expect(VISIT_GEAR['rodent/3'].keys).toEqual(expect.arrayContaining(['driver', 'marker']));
    expect(VISIT_GEAR['rodent/8'].keys).toContain('bleach');
    expect(keys('Dead Rodent Removal & Sanitation')).toEqual(['bleach', 'respirator', 'safety_glasses', 'headlamp', 'gloves']);
    const both = gearFor({ services: [{ name: 'Quarterly Pest Control' }, { name: 'Rodent Bait Station Service' }], required: [[tool('flashlight')], []], products: [] });
    expect(both).toEqual([
      { key: 'flashlight', name: 'Flashlight', checklist: 'flashlight label' },
      { key: 'station_key', name: 'EVO station key and stakes', checklist: null },
      { key: 'gloves', name: 'Gloves', checklist: null },
    ]);
    expect(keys('Waves Assessment')).toEqual([]);
  });

  test('every entry names a real protocol visit and known gear', () => {
    for (const [visit, { keys: gear }] of Object.entries(VISIT_GEAR)) {
      const [program, number] = visit.split('/');
      expect(protocols[program].visits.some((v) => String(v.visit) === number)).toBe(true);
      expect(gear.filter((key) => !GEAR[key])).toEqual([]);
    }
  });

  test('the FlowZone battery, the glue boards, the Invatech and the air injector show their own stock pictures', () => {
    const photos = gearPhotos();
    for (const key of ['flowzone_battery', 'glue_boards', 'mist_blower', 'injector']) expect(photos[key]).toMatch(/^data:image\/webp;base64,/);
    expect(photos.flowzone_battery).not.toBe(photos.backpack_sprayer);
  });

  test('the bait gun leaves the pest checklist and nothing else does', () => {
    const bait = { item: 'Sample gel', required: true };
    const groups = [{ category: 'Baits', items: [bait, { item: 'Bait gun', required: true, kit_key: 'bait_gun' }] }, { category: 'Tools', items: [{ item: 'Flashlight', kit_key: 'flashlight' }] }];
    const after = withoutBaitGun(groups);
    expect(after).toEqual([{ category: 'Baits', items: [bait] }, groups[1]]);
    expect(withoutBaitGun(after)).toBeNull();
    expect(withoutBaitGun(null)).toBeNull();
  });

  test('a failed read leaves the gear out and never fails the check', async () => {
    const conn = () => { throw new Error('down'); };
    expect(await gearForVisit({ facts: { serviceId: 'v', serviceType: 'Quarterly Pest Control' }, products: [], conn })).toBeNull();
  });
});
