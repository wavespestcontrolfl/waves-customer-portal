'use strict';
// The equipment a visit calls for: its checklist, its products and the protocol's own steps. Synthetic products.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { gearFor, gearForCard, gearForVisit, gearPhotos, withGearPhotos, withLawnRig, GEAR, VISIT_GEAR, LAWN_CARD_GEAR } = require('../services/visit-gear');
const { EQUIPMENT_STEPS } = require('../config/equipment-steps');
const { withoutBaitGun } = require('../models/migrations/20261224200000_no_bait_gun');
const { withSoilToolsOptional } = require('../models/migrations/20261226234000_lawn_sprinkler_gauges_not_soil_tools');
const protocols = require('../config/protocols.json');

const use = (product, over = {}) => ({ product, selected: true, sprayers: [], tank: false, ...over });
const granule = use({ name: 'Sample fertilizer', formulation: 'granular' });
const liquid = use({ name: 'Sample liquid', formulation: 'liquid' }, { tank: true });
const tool = (kit_key) => ({ kit_key, label: `${kit_key} label` });
const keys = (name, { required = [], products = [], ...over } = {}) => gearFor({ services: [{ name }], required: [required], products, ...over }).map((item) => item.key);

describe('visit gear', () => {
  test('granules bring the spreader; a lawn visit with only liquids leaves it and brings the tip for the spray gun; every one brings the gauges and the spot sprayers', () => {
    const lawn = { required: [tool('push_spreader')], isLawn: true };
    expect(keys('Lawn Care Treatment', { ...lawn, products: [granule] })).toEqual(['push_spreader', 'sprinkler_gauges', 'weed_backpack', 'bg_sprayer', 'flowzone_battery', 'milwaukee_batteries']);
    expect(keys('Lawn Care Treatment', { ...lawn, products: [liquid] })).toEqual(['sprinkler_gauges', 'weed_backpack', 'bg_sprayer', 'lawn_gun_tip', 'flowzone_battery', 'milwaukee_batteries']);
    // No products known: the checklist stands.
    expect(keys('Lawn Care Treatment', lawn)).toEqual(['push_spreader', 'sprinkler_gauges', 'weed_backpack', 'bg_sprayer', 'flowzone_battery', 'milwaukee_batteries']);
    // An assessment and a fire ant job bring their own tools only.
    expect(keys('Lawn Assessment', { required: [tool('soil_probe')], isLawn: true })).toEqual(['soil_probe', 'milwaukee_batteries']);
    expect(keys('Fire Ant Yard Treatment', { isLawn: true, products: [granule] })).not.toContain('sprinkler_gauges');
    // One only "if needed" keeps the checklist's spreader and adds none.
    expect(keys('Quarterly Pest Control', { products: [{ ...granule, selected: false }] })).toEqual([]);
  });

  test('lawn and pest on one day bring the weed backpack, the pest backpack and the B&G', () => {
    const pest = keys('Quarterly Pest Control', { required: [tool('bg_sprayer'), tool('backpack_sprayer')] });
    const day = new Set([...keys('Lawn Care Treatment', { isLawn: true, products: [liquid] }), ...pest]);
    expect([...day]).toEqual(expect.arrayContaining(['weed_backpack', 'backpack_sprayer', 'bg_sprayer']));
    expect(pest).not.toContain('weed_backpack');
  });

  test('the web duster brings its pole, and a visit without one does not', () => {
    expect(keys('Quarterly Pest Control', { required: [tool('cobweb_duster')] })).toEqual(['cobweb_duster', 'extension_pole']);
    expect(keys('Quarterly Pest Control', { required: [tool('bg_sprayer')] })).not.toContain('extension_pole');
  });

  test('a roach treatment brings the B&G and its own tools, not the rest of the pest checklist', () => {
    expect(keys('Cockroach Control', { required: [tool('bg_sprayer'), tool('backpack_sprayer'), tool('cobweb_duster')], products: [use({ name: 'Sample' }, { sprayers: ['bg_1_gal', 'flowzone_4_gal'] })] }))
      .toEqual(['bg_sprayer', 'handheld_sprayer', 'antapex_cup', 'gloves', 'respirator', 'safety_glasses', 'vacuum', 'fan', 'glue_boards', 'flashlight']);
  });

  test('a tool a roach visit may leave behind says so, unless another service there needs it', () => {
    const notes = (...names) => Object.fromEntries(gearFor({ services: names.map((name) => ({ name })), required: names.map(() => []), products: [] }).map(({ key, note }) => [key, note]));
    expect(notes('Cockroach Control')).toMatchObject({ handheld_sprayer: 'Instead of the B&G', vacuum: 'Optional', fan: 'Optional', flashlight: 'Optional', gloves: undefined, safety_glasses: undefined });
    expect(notes('Cockroach Control', 'Bed Bug Treatment').flashlight).toBeUndefined();
    expect(notes('Bed Bug Treatment', 'Cockroach Control')).toMatchObject({ vacuum: undefined, fan: 'Optional' });
  });

  test('a sprayer the mix names is added only when none brought fits it', () => {
    const spray = (sprayers) => ({ products: [use({ name: 'Sample' }, { sprayers })] });
    expect(keys('Bed Bug Treatment', spray(['bg_1_gal', 'flowzone_4_gal']))).toEqual(['bg_sprayer', 'bulb_duster', 'flashlight', 'screwdriver', 'vacuum', 'bags', 'gloves', 'respirator', 'safety_glasses', 'interceptor_cups', 'encasement']);
    expect(keys('Flea Control Service', spray(['bg_1_gal']))).toEqual(['antapex_cup', 'flashlight', 'gloves', 'respirator', 'safety_glasses', 'bg_sprayer']);
    expect(keys('Quarterly Pest Control', { ...spray(['bg_1_gal', 'flowzone_4_gal']), required: [tool('backpack_sprayer')] })).toEqual(['backpack_sprayer', 'flowzone_battery']);
  });

  test('trapping has its gear, an add-on brings its own, a consultation brings nothing', () => {
    expect(keys('Rodent Trapping Service')).toEqual(['rat_traps', 'peanut_butter', 'headlamp', 'gloves']);
    // What fastens, marks and cleans belongs to exclusion and sanitation.
    expect(VISIT_GEAR['rodent/3'].keys).toEqual(expect.arrayContaining(['impact_driver', 'hex_screws', 'seal_washers', 'marker']));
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

  test('a bait station visit brings its own tools and leaves the moisture meter, and an inspection asks for one only when the checklist does', () => {
    const required = [tool('bait_station_key'), tool('flashlight'), tool('moisture_meter')];
    const bait = keys('Termite Bait Station Service', { required });
    expect(bait).not.toContain('moisture_meter');
    expect(bait).toEqual(expect.arrayContaining(['bait_station_key', 'flashlight', 'probe', 'station_drill', 'auger', 'tape_measure', 'marking_flags', 'treatment_sticker', 'gloves', 'safety_glasses']));
    expect(keys('Termite Inspection', { required })).toContain('moisture_meter');
    expect(keys('Termite Inspection')).not.toContain('moisture_meter');
  });

  test('a termite inspection brings what its card lists, and no moisture meter even when the checklist names one', () => {
    const gear = gearFor({ services: [{ name: 'Termite Inspection Service', serviceKey: 'termite_inspection' }], required: [[tool('moisture_meter')]], products: [] });
    expect(gear.map(({ key }) => key)).toEqual(['flashlight', 'screwdriver', 'headlamp', 'ladder', 'gloves', 'wdo_notice']);
  });

  test('a Brief pictures the go-to traps and sealing materials, and leaves the rest of the gear to Truck', async () => {
    const brief = async (serviceType, visitNumber) => (await gearForCard({ facts: { serviceId: 'v1', serviceType }, procedure: { programKey: 'rodent', visitNumber }, products: [], conn: () => ({ whereIn: () => ({ select: async () => [] }) }) }));
    // The sealing card pictures its own materials (rodent-seal-card.js), so the Brief leaves them out. The job with sanitation has no card.
    expect(await brief('Rodent Exclusion Service', 3)).toEqual([]);
    const sealing = (await brief('Rodent Exclusion Service', 11)).filter(({ key }) => key !== 'rat_traps');
    expect(sealing.map(({ name }) => name)).toEqual(['Steel wool', 'Wire mesh (hardware cloth), 1/4 in', 'DAP Concrete sealant, walls', 'ASI 502 silicone, metal']);
    expect(sealing.every(({ photo }) => /^data:image\/webp;base64,.+#/.test(photo))).toBe(true);
    expect((await brief('Rodent Trapping Service', 2)).map(({ name }) => name)).toEqual(['Victor rat snap traps']);
    // The key that opens a rodent bait station (owner 2026-12-31).
    expect((await brief('Rodent Bait Station Service', 5)).map(({ name }) => name)).toEqual(['EVO station key and stakes']);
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
    for (const key of ['flowzone_battery', 'glue_boards', 'mist_blower', 'injector', 'lawn_gun_tip', 'sprinkler_gauges', 'weed_backpack']) expect(photos[key]).toMatch(/^data:image\/webp;base64,/);
    expect(photos.flowzone_battery).not.toBe(photos.backpack_sprayer);
  });

  test('a sprayer says its flow on Truck and on a screen with pictures, and other gear says none', () => {
    const gear = gearFor({ services: [{ name: 'Cockroach Control' }], required: [[]], products: [] });
    const flows = (items) => items.map((item) => [item.key, item.flow]);
    expect(flows(gear)).toContainEqual(['bg_sprayer', 'Large pin 8.9 oz/min, coarse fan 14.1']);
    expect(flows(gear)).toContainEqual(['flashlight', undefined]);
    expect(flows(withGearPhotos(gear.map(({ key, name }) => ({ key, name }))))).toEqual(flows(gear));
  });

  test('a product whose label asks for a glove the disposable ones are not brings that glove, and says which product it is for', () => {
    const labelled = (name, epa_reg_number, over) => use({ name, epa_reg_number }, over);
    const gloves = (...products) => gearFor({ services: [{ name: 'Quarterly Pest Control' }], required: [[]], products })
      .filter(({ key }) => /gloves/.test(key)).map(({ name, note }) => [name, note]);
    // A distributor's number is the same label, and one product listed twice is said once.
    const trinity = labelled('Trinity', '7969-295-1234');
    expect(gloves(trinity, trinity, labelled('Medallion SC', '100-1448'))).toEqual([['14 mil nitrile gloves', 'For Trinity, Medallion SC']]);
    // The owner left these off the list.
    expect(gloves(labelled('Taurus SC', '53883-279'), labelled('Termidor SC', '7969-210'), labelled('Navigator SC', '93182-23'))).toEqual([]);
    // Bora-Care's label gives no thickness; the owner chose the 14 mil pair for it.
    expect(gloves(labelled('Bora-Care', '64405-1'))).toEqual([['14 mil nitrile gloves', 'For Bora-Care']]);
    // Used only if the pest is found: the gloves still have to be on the truck.
    expect(gloves(labelled('Fusilade II', '100-1084', { selected: false }))).toEqual([['14 mil nitrile gloves', 'For Fusilade II']]);
    // The owner chose the blue ones for Distance. Its label does not list them, so the line names no product.
    expect(gloves(labelled('Distance IGR', '59639-96'))).toEqual([['Gloves', undefined]]);
    // Stonewall 4L's label has no glove rule, a longer number is another product, and some products have no number.
    expect(gloves(labelled('LESCO Stonewall 4L', '10404-122'), labelled('Sample', '7969-2100'), labelled('Sample fertilizer', null), use({ name: 'Unknown' }))).toEqual([]);
  });

  test('every gear has a picture, and two tools that look alike have their own', () => {
    const photos = gearPhotos();
    expect(Object.keys(GEAR).filter((key) => !photos[key])).toEqual([]);
    expect(photos.gloves).not.toBe(photos.nitrile_gloves_14);
    expect(photos.driver).not.toBe(photos.drill);
    expect(photos.bait_station_key).not.toBe(photos.station_key);
  });

  test('the bait gun leaves the pest checklist and nothing else does', () => {
    const bait = { item: 'Sample gel', required: true };
    const groups = [{ category: 'Baits', items: [bait, { item: 'Bait gun', required: true, kit_key: 'bait_gun' }] }, { category: 'Tools', items: [{ item: 'Flashlight', kit_key: 'flashlight' }] }];
    const after = withoutBaitGun(groups);
    expect(after).toEqual([{ category: 'Baits', items: [bait] }, groups[1]]);
    expect(withoutBaitGun(after)).toBeNull();
    expect(withoutBaitGun(null)).toBeNull();
  });

  test('the soil tools turn optional on the lawn checklist and nothing else changes', () => {
    const groups = [{ category: 'Measurement', items: [{ item: 'Soil probe (thatch)', required: true, kit_key: 'soil_probe' }, { item: 'Soil thermometer', kit_key: 'soil_thermometer' }, { item: 'Coffee can', required: true }] }, { category: 'Granular', items: [{ item: 'Spreader', required: true, kit_key: 'push_spreader' }] }];
    const after = withSoilToolsOptional(groups);
    expect(after[0].items.map((item) => item.required)).toEqual([false, false, true]);
    expect(after[1]).toEqual(groups[1]);
    expect(withSoilToolsOptional(after)).toBeNull();
    expect(withSoilToolsOptional(null)).toBeNull();
  });

  test('a failed read leaves the gear out and never fails the check', async () => {
    const conn = () => { throw new Error('down'); };
    expect(await gearForVisit({ facts: { serviceId: 'v', serviceType: 'Quarterly Pest Control' }, products: [], conn })).toBeNull();
  });

  test('a native roach visit gets all its gear with pictures, one with a step card leaves it to the card, and another program gets only what has steps to open', async () => {
    const conn = () => { const q = { where: () => q, whereIn: () => q, whereNull: () => q, andWhere: () => q, orderBy: () => q, select: async () => [], first: async () => null, then: (ok) => Promise.resolve([]).then(ok) }; return q; };
    const facts = { serviceId: 'v', serviceType: 'Cockroach Treatment Service' };
    const gear = await gearForCard({ facts, procedure: { programKey: 'cockroach', visitNumber: 2 }, products: [], conn });
    expect(gear.map(({ name }) => name)).toEqual(expect.arrayContaining(['Pro-Trade 1 gal sprayer', 'Antapex cup (10, 20, 30 g)', 'Gloves', 'P100 respirator', 'Safety glasses']));
    for (const visitNumber of [1, 3, 4, 5]) expect(await gearForCard({ facts, procedure: { programKey: 'cockroach', visitNumber }, products: [], conn })).toEqual([]);
    expect(gear.every(({ photo }) => /^data:image\/webp/.test(photo))).toBe(true);
    const pest = await gearForCard({ facts: { serviceId: 'v', serviceType: 'Quarterly Pest Control' }, procedure: { programKey: 'pest', visitNumber: 4 }, products: [use({ name: 'Sample' }, { sprayers: ['flowzone_4_gal'] })], conn });
    // A general pest visit's own card lists its sprayers (pest-card.js), so the equipment list does not.
    const general = await gearForCard({ facts: { serviceId: 'v', serviceType: 'Quarterly Pest Control' }, procedure: { programKey: 'pest', visitNumber: 1 }, products: [use({ name: 'Sample' }, { sprayers: ['flowzone_4_gal'] })], conn });
    expect(general.map(({ key }) => key)).not.toContain('backpack_sprayer');
    expect(pest.map(({ key, steps }) => [key, steps[0].title])).toContainEqual(['backpack_sprayer', 'Safety']);
    expect(pest.every(({ steps }) => steps?.length)).toBe(true);
    // The gloves its products need are on the Brief too, with their picture; the blue ones name no product.
    const special = [use({ name: 'Trinity', epa_reg_number: '7969-295' }), use({ name: 'Distance IGR', epa_reg_number: '59639-96' })];
    const gloved = await gearForCard({ facts: { serviceId: 'v', serviceType: 'Quarterly Pest Control' }, procedure: { programKey: 'pest', visitNumber: 4 }, products: special, conn });
    expect(gloved.filter(({ key }) => /gloves/.test(key)).map(({ name, note, photo }) => [name, note, /^data:image\/webp/.test(photo)])).toEqual([['14 mil nitrile gloves', 'For Trinity', true], ['Gloves', undefined, true]]);
    expect(pest.some(({ key }) => key === 'gloves')).toBe(false);
    const down = () => { throw new Error('read'); };
    expect(await gearForCard({ facts, procedure: { programKey: 'pest', visitNumber: 1 }, products: [], conn: down })).toBeNull();
  });

  test('a lawn Brief leaves its equipment to its card, and keeps the gloves a product needs', async () => {
    const conn = () => { const q = { where: () => q, whereIn: () => q, whereNull: () => q, andWhere: () => q, orderBy: () => q, select: async () => [], first: async () => null, then: (ok) => Promise.resolve([]).then(ok) }; return q; };
    const brief = (procedure, products) => gearForCard({ facts: { serviceId: 'v', serviceType: 'Lawn Care Treatment', isLawn: true }, procedure, products, conn });
    const products = [liquid, use({ name: 'Trinity', epa_reg_number: '7969-295' })];
    const all = Object.fromEntries(LAWN_CARD_GEAR.map((key) => [key, {}]));
    const keysOf = async (gear) => (await brief({ programKey: 'bermuda', lawn: { gear } }, products)).map(({ key }) => key);
    expect(await keysOf(all)).toEqual(['nitrile_gloves_14']);
    // A piece the card does not show stays in the Brief: a spreader an add-on brings to a hose visit.
    const { bg_sprayer: _shown, ...noBg } = all;
    expect(await keysOf(noBg)).toContain('bg_sprayer');
    expect((await brief({ programKey: 'bermuda' }, products)).map(({ key }) => key)).toContain('lawn_rig');
  });

  test('a tree & shrub Brief leaves to its card only what that card lists', async () => {
    const conn = () => { const q = { where: () => q, whereIn: () => q, whereNull: () => q, andWhere: () => q, orderBy: () => q, select: async () => [], first: async () => null, then: (ok) => Promise.resolve([]).then(ok) }; return q; };
    const products = [use({ name: 'Trinity', epa_reg_number: '7969-295' }, { sprayers: ['flowzone_4_gal'] }), use({ name: 'Snapshot 2.5TG granules' })];
    const keysOf = async (treeShrub) => (await gearForCard({ facts: { serviceId: 'v', serviceType: 'Tree & Shrub Care' }, procedure: { programKey: 'tree_shrub', visitNumber: 1, treeShrub }, products, conn })).map(({ key }) => key);
    expect(await keysOf(undefined)).toEqual(expect.arrayContaining(['backpack_sprayer', 'hand_spreader', 'nitrile_gloves_14']));
    expect(await keysOf({ gear: ['bg_sprayer', 'backpack_sprayer', 'hand_spreader', 'nitrile_gloves_14'] })).toEqual([]);
    expect(await keysOf({ gear: ['bg_sprayer', 'backpack_sprayer'] })).toEqual(expect.arrayContaining(['hand_spreader', 'nitrile_gloves_14']));
  });

  test('a flea Brief leaves its own equipment to its card, and keeps what an add-on brings', async () => {
    const conn = () => { const q = { where: () => q, whereIn: () => q, whereNull: () => q, andWhere: () => q, orderBy: () => q, select: async () => [], first: async () => null, then: (ok) => Promise.resolve([]).then(ok) }; return q; };
    const brief = (visitNumber, products) => gearForCard({ facts: { serviceId: 'v', serviceType: 'Flea Control Service' }, procedure: { programKey: 'flea', visitNumber }, products, conn });
    const own = use({ name: 'Sample' }, { sprayers: ['bg_1_gal'] });
    expect(await brief(1, [own])).toEqual([]);
    expect(await brief(2, [own])).toEqual([]);
    expect((await brief(1, [own, use({ name: 'Trinity', epa_reg_number: '7969-295' })])).map(({ key }) => key)).toEqual(['nitrile_gloves_14']);
  });

  test('a Bora-Care Brief leaves the sprayer and gloves to its card, and never names the FlowZone', async () => {
    const conn = () => { const q = { where: () => q, whereIn: () => q, whereNull: () => q, andWhere: () => q, orderBy: () => q, select: async () => [], first: async () => null, then: (ok) => Promise.resolve([]).then(ok) }; return q; };
    const { sprayers } = require('../config/protocols.json').termite.visits.find(({ visit }) => visit === 5).mixRates[0];
    const products = [use({ name: 'Bora-Care', epa_reg_number: '64405-1' }, { sprayers })];
    expect(await gearForCard({ facts: { serviceId: 'v', serviceType: 'Bora-Care Wood Treatment' }, procedure: { programKey: 'termite', visitNumber: 5 }, products, conn })).toEqual([]);
  });

  test('a bee and wasp stop brings what its safety rules say to wear, and its Brief leaves that to its card', async () => {
    const conn = () => { const q = { where: () => q, whereIn: () => q, whereNull: () => q, andWhere: () => q, orderBy: () => q, select: async () => [], first: async () => null, then: (ok) => Promise.resolve([]).then(ok) }; return q; };
    const products = [use({ name: 'Sample' }, { sprayers: ['bg_1_gal'] })];
    const services = [{ name: 'Bee / Wasp Nest Removal Service', serviceKey: 'bee_wasp_removal' }];
    expect(gearFor({ services, required: [[]], products }).map(({ key }) => key)).toEqual(expect.arrayContaining(['bee_suit', 'boot_tape', 'gloves', 'safety_glasses', 'respirator', 'ladder']));
    for (const visitNumber of [1, 2]) {
      expect(await gearForCard({ facts: { serviceId: 'v', serviceType: services[0].name, serviceKey: 'bee_wasp_removal' }, procedure: { programKey: 'bee_wasp', visitNumber }, products, conn })).toEqual([]);
    }
  });

  test('a mosquito visit that sprays nothing leaves the blower, a callback says it may, and the Brief leaves it all to the card', async () => {
    const blower = { required: [tool('mist_blower')] };
    expect(keys('Mosquito Barrier Treatment', blower)).toEqual(['mist_blower', 'trufuel', 'eye_ear_protection', 'yard_sign', 'gloves', 'safety_glasses', 'particle_mask']);
    for (const visit of [2, 5, 8]) expect(gearFor({ services: [{ name: 'Mosquito', protocolVisit: `mosquito/${visit}` }], required: blower.required.map((item) => [item]), products: [] }).map(({ key }) => key)).toEqual(['gloves', 'safety_glasses', 'particle_mask']);
    const callback = gearFor({ services: [{ name: 'Mosquito', protocolVisit: 'mosquito/4' }], required: [blower.required], products: [] });
    expect(callback.filter(({ note }) => note === 'Only if you spray').map(({ key }) => key)).toEqual(['mist_blower', 'trufuel', 'eye_ear_protection', 'yard_sign']);
    const conn = () => { const q = { where: () => q, whereIn: () => q, whereNull: () => q, andWhere: () => q, orderBy: () => q, select: async () => [], first: async () => null, then: (ok) => Promise.resolve([]).then(ok) }; return q; };
    expect(await gearForCard({ facts: { serviceId: 'v', serviceType: 'Mosquito Barrier Treatment' }, procedure: { programKey: 'mosquito', visitNumber: 1 }, products: [use({ name: 'Sample' }, { sprayers: ['mist_blower_3_7_gal'] })], conn })).toEqual([]);
  });

  test('a trenching visit brings the spade, tape, flags, sticker and green gloves its card lists', () => {
    const gear = gearFor({ services: [{ name: 'Termite Trenching Service', serviceKey: 'termite_trenching' }], required: [[]], products: [] });
    expect(gear.map(({ key }) => key)).toEqual(['trenching_spade', 'tape_measure', 'marking_flags', 'treatment_sticker', 'nitrile_gloves_14', 'safety_glasses', 'spill_kit']);
  });
  test('a termite foam visit brings what its card lists', () => {
    const gear = gearFor({ services: [{ name: 'Termite Spot Treatment Service', serviceKey: 'termite_spot_treatment' }], required: [[]], products: [] });
    expect(gear.map(({ key }) => key)).toEqual(['foam_drill_kit', 'foam_drill', 'milwaukee_batteries', 'hole_fillers', 'vacuum', 'flashlight', 'probe', 'gloves', 'safety_glasses', 'treatment_sticker']);
  });

  test('a bed bug Brief leaves its own equipment to its card, and Truck lists it, the encasements only if bought', async () => {
    const conn = () => { const q = { where: () => q, whereIn: () => q, whereNull: () => q, andWhere: () => q, orderBy: () => q, select: async () => [], first: async () => null, then: (ok) => Promise.resolve([]).then(ok) }; return q; };
    const own = use({ name: 'Sample' }, { sprayers: ['bg_1_gal'] });
    for (const [visitNumber, serviceType, products] of [[1, 'Bed Bug Inspection', []], [2, 'Bed Bug Treatment', [own]], [3, 'Bed Bug Follow-Up', []]]) {
      expect(await gearForCard({ facts: { serviceId: 'v', serviceType }, procedure: { programKey: 'bed_bug', visitNumber }, products, conn })).toEqual([]);
    }
    const truck = gearFor({ services: [{ name: 'Bed Bug Treatment' }], required: [[]], products: [own] });
    expect(truck.filter(({ note }) => note).map(({ key, note }) => [key, note])).toEqual([['encasement', 'If bought']]);
    expect(truck.map(({ key }) => key)).toEqual(expect.arrayContaining(['bags', 'interceptor_cups', 'screwdriver']));
  });

  test('a palm injection Brief leaves its own equipment to its card, and Truck lists it on all four visits', async () => {
    const conn = () => { const q = { where: () => q, whereIn: () => q, whereNull: () => q, andWhere: () => q, orderBy: () => q, select: async () => [], first: async () => null, then: (ok) => Promise.resolve([]).then(ok) }; return q; };
    const brief = (visitNumber) => gearForCard({ facts: { serviceId: 'v', serviceType: 'Palm Injection' }, procedure: { programKey: 'palm_injection', visitNumber }, products: [use({ name: 'Arborjet Tree-Age G-4 Injectable Insecticide', epa_reg_number: '74578-10' })], conn });
    expect(await brief(2)).toEqual([]);
    expect((await brief(3)).map(({ key }) => key)).toEqual(['nitrile_gloves_14']);
    expect(VISIT_GEAR['palm_injection/1'].keys).toEqual(['palm_test_kit', 'gloves', 'safety_glasses']);
    expect(VISIT_GEAR['palm_injection/4'].keys).toEqual(['drill', 'injector', 'gloves', 'safety_glasses']);
  });

  test('the pump leads the equipment of a lawn it sprays, and Truck never lists it', () => {
    const tank = [use({ name: 'Sample liquid' }, { tank: true })];
    const lawn = (products) => gearFor({ services: [{ name: 'Lawn Care' }], required: [[]], products, isLawn: true });
    expect(lawn(tank).map(({ key }) => key)).not.toContain('lawn_rig');
    expect(withLawnRig(lawn(tank))).toEqual([{ key: 'lawn_rig', name: 'Udor KAPPA-55/GR5 Pump + Honda GX160' }, ...lawn(tank)]);
    expect(withLawnRig(lawn([]))).toEqual(lawn([]));
  });

  test('every page of steps belongs to a real piece of equipment, and says nothing that is not tested', () => {
    expect(Object.keys(EQUIPMENT_STEPS).filter((key) => !GEAR[key])).toEqual(['tank_2_pump']);
    for (const page of Object.values(EQUIPMENT_STEPS)) for (const { title, rows, lines } of page) expect([title, (rows || lines).length > 0]).toEqual([title, true]);
    const settings = (key) => Object.fromEntries(EQUIPMENT_STEPS[key].find(({ title }) => title === 'Settings').rows);
    expect(settings('lawn_rig')).toEqual({ Tip: 'Yellow, 2 gal/min' });
    expect(settings('mist_blower')).toEqual({ Fuel: 'TruFuel 50:1, add no oil' });
    expect(JSON.stringify(EQUIPMENT_STEPS.hand_spreader)).not.toMatch(/dial/i); // no setting is tested
  });
});
