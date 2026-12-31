'use strict';
// What a SOP adds for its pictures: the catalog id of each product, and the equipment of the visit it describes. Synthetic services.
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({ adminAuthenticate: jest.fn(), requireAdmin: jest.fn(), requireTechOrAdmin: jest.fn() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const router = require('../routes/admin-protocols');
const protocols = require('../config/protocols.json');
const { loadFieldServiceDetail } = require('../services/protocol-service-library');

const service = (n, over) => ({ id: `10000000-0000-4000-8000-00000000000${n}`, ...over });
const ROACH = service(1, { service_key: 'cockroach_control', category: 'pest_control', name: 'Cockroach Treatment Service' });
const PEST = service(2, { service_key: 'pest_general_quarterly', category: 'pest_control', name: 'Quarterly Pest Control Service' });
const TREE = service(3, { service_key: 'tree_shrub_program', category: 'tree_shrub', name: 'Tree & Shrub Care Program' });
const FIRE_ANT = service(4, { service_key: 'area_addon_fire_ant_yard', category: 'lawn_care', name: 'Fire Ant Yard Treatment' });
// The keyed tools of each equipment checklist, by service line.
const CHECKLISTS = Object.entries({ pest: ['bg_sprayer', 'backpack_sprayer', 'cobweb_duster', 'flashlight'], lawn: ['push_spreader', 'soil_probe'], tree_shrub: ['backpack_sprayer', 'hand_lens'] })
  .map(([service_line, keys]) => ({ service_line, checklist_items: [{ category: 'Tools', items: keys.map((kit_key) => ({ item: kit_key, required: true, kit_key })) }] }));

// `checklists: null` fails the read of the equipment checklists.
function stubDb(serviceRow, { catalog = [], checklists = CHECKLISTS } = {}) {
  db.mockImplementation((table) => {
    if (table === 'services') return { where: () => ({ first: async () => serviceRow }) };
    if (table === 'products_catalog') return { where: () => ({ select: async () => catalog }) };
    if (table !== 'equipment_checklists' || !checklists) return {};
    return { whereIn: (_column, lines) => ({ select: async () => checklists.filter((row) => lines.includes(row.service_line)) }) };
  });
}

async function openSop(serviceRow, stub) {
  stubDb(serviceRow, stub);
  const res = { setHeader: jest.fn(), json: jest.fn() };
  const next = jest.fn();
  const { handle } = router.stack.find((layer) => layer.route?.path === '/programs' && layer.route.methods.get).route.stack[0];
  await handle({ query: { serviceId: serviceRow.id, month: 'Dec' }, techRole: 'technician' }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0];
}

const load = (serviceRow, stub) => { stubDb(serviceRow, stub); return loadFieldServiceDetail(db, protocols, serviceRow.id, { month: 'Dec' }); };
const names = (sop) => sop.gear.map((item) => item.name);

describe('the equipment on a SOP', () => {
  test('is the gear of the visit the SOP describes, with a stock picture where there is one', async () => {
    const sop = await openSop(ROACH);
    expect(names(sop)).toEqual(['B&G sprayer', 'Pro-Trade 1 gal sprayer', 'Antapex cup (10, 20, 30 g)', 'Gloves', 'P100 respirator', 'Safety glasses', 'Hoover vacuum', 'AlorAir fan', 'Glue boards', 'Flashlight']);
    expect(sop.gear[0].photo).toMatch(/^data:image\/webp;base64,/);
    const unknown = [{ service_line: 'tree_shrub', checklist_items: [{ category: 'Tools', items: [{ item: 'Sample tool', required: true, kit_key: 'sample_tool' }] }] }];
    const tree = await openSop(TREE, { checklists: unknown });
    expect(tree.gear.find((item) => item.key === 'sample_tool').photo).toBeNull();
  });

  test('every SOP opens its safety with the street cone, then the rules of its own program', async () => {
    const { EVERY_VISIT_SAFETY } = require('../config/every-visit-safety');
    for (const row of [ROACH, PEST, TREE]) {
      const sop = await load(row);
      expect(sop.safetyRules[0]).toBe('Parked on the street: put the traffic cone at the back left of the truck.');
      expect(sop.safetyRules.length).toBeGreaterThan(1);
      expect(sop.everyVisit).toEqual(EVERY_VISIT_SAFETY);
    }
  });

  test('a general pest SOP brings the tools of its checklist', async () => {
    expect(names(await load(PEST))).toEqual(['B&G sprayer', 'FlowZone backpack', 'Webster duster', 'Flashlight', 'Extension pole', 'FlowZone battery']);
  });

  test('a granule brings the spreader and leaves the soil tools to a lawn visit', async () => {
    const granule = { id: '20000000-0000-4000-8000-000000000004', name: 'Topchoice Granular Insecticide', epa_reg_number: '101563-36', formulation: 'granular' };
    expect(names(await load(FIRE_ANT, { catalog: [granule] }))).toEqual(['LESCO spreader']);
  });

  test('equipment that cannot be read leaves the SOP standing without it', async () => {
    const sop = await openSop(PEST, { checklists: null });
    expect(sop).toMatchObject({ available: true, gear: [] });
    expect(sop.primaryLines.length).toBeGreaterThan(0);
  });
});

describe('a SOP keeps its revision', () => {
  test('neither the catalog id of a product nor the equipment is part of the wording', async () => {
    const product = { id: '20000000-0000-4000-8000-000000000001', name: 'Tekko Pro IGR', epa_reg_number: '53883-335' };
    const one = await load(ROACH, { catalog: [product] });
    const other = await load(ROACH, { catalog: [{ ...product, id: '20000000-0000-4000-8000-000000000002' }], checklists: null });
    expect(one.products.find((row) => row.product === product.name).id).toBe(product.id);
    expect(other.gear).not.toEqual(one.gear);
    expect(other.revision).toBe(one.revision);
  });

  test('the saved SOP holds the names of its equipment and no picture', async () => {
    const sop = await load(TREE);
    expect(sop.gear.length).toBeGreaterThan(0);
    for (const item of sop.gear) expect(Object.keys(item)).toEqual(['key', 'name']);
  });
});
