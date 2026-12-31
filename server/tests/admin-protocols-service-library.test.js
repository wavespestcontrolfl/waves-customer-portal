jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(),
  requireAdmin: jest.fn(),
  requireTechOrAdmin: jest.fn(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

jest.mock('../services/epa-label-check-keep', () => ({
  ...jest.requireActual('../services/epa-label-check-keep'), keptEpaSourceStatus: jest.fn(),
}));
const { keptEpaSourceStatus } = require('../services/epa-label-check-keep');
const db = require('../models/db');
const router = require('../routes/admin-protocols');

const handler = router.stack.find(
  (layer) => layer.route?.path === '/programs' && layer.route.methods.get,
).route.stack[0].handle;

const SVC_MOSQ_BARRIER = {
  id: '11111111-1111-4111-8111-111111111111',
  service_key: 'mosquito_barrier',
  name: 'Mosquito Barrier Treatment',
  short_name: 'Mosquito Barrier',
  category: 'mosquito',
  subcategory: null,
  sort_order: 10,
};
const SVC_MOSQ_STATION = {
  id: '22222222-2222-4222-8222-222222222222',
  service_key: 'mosquito_station_service',
  name: 'Mosquito Station Service',
  short_name: 'Mosquito Station',
  category: 'mosquito',
  subcategory: null,
  sort_order: 20,
};
const SVC_UNAVAILABLE = {
  id: '33333333-3333-4333-8333-333333333333',
  service_key: 'unknown_unconfigured_item',
  name: 'Mystery Unconfigured Visit',
  short_name: null,
  category: 'pest_control',
  subcategory: null,
  sort_order: 30,
};
const SVC_WDO = {
  id: '44444444-4444-4444-8444-444444444444',
  service_key: 'wdo_inspection',
  name: 'WDO Inspection',
  short_name: 'WDO',
  category: 'inspection',
  subcategory: null,
  sort_order: 40,
};

function stubDb(serviceRows, catalogRows = []) {
  db.mockImplementation((table) => {
    if (table === 'services') {
      return {
        where: (cond) => {
          const filtered = serviceRows.filter((r) => {
            if (cond.id && r.id !== cond.id) return false;
            return true;
          });
          return {
            select: () => ({ orderBy: async () => filtered }),
            first: async () => filtered[0] || null,
          };
        },
      };
    }
    if (table === 'products_catalog') {
      return {
        where: (conditions) => ({ select: async () => catalogRows.filter(row =>
          Object.entries(conditions).every(([key, value]) => (key === 'active' ? row.active ?? true : row[key]) === value)) }),
      };
    }
    return {};
  });
}

async function callPrograms(query, techRole = 'technician') {
  const headers = {};
  const res = {
    statusCode: 200,
    headers,
    setHeader: jest.fn((k, v) => { headers[k] = v; }),
    status: jest.fn(),
    json: jest.fn(),
    send: jest.fn(),
  };
  res.status.mockImplementation((code) => {
    res.statusCode = code;
    return res;
  });
  const next = jest.fn();
  await handler({ query, techRole }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res;
}

describe('GET /api/admin/protocols/programs service-library and PDF endpoints', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('services=1 returns minimal staff projection with separate same-category services, no prices, and explicit unavailable status without defaulting to Pest', async () => {
    stubDb([SVC_MOSQ_BARRIER, SVC_MOSQ_STATION, SVC_UNAVAILABLE, SVC_WDO]);
    const res = await callPrograms({ services: '1', month: 'Apr' }, 'technician');

    expect(res.statusCode).toBe(200);
    const body = res.json.mock.calls[0][0];
    expect(body.viewerRole).toBe('technician');
    expect(body.services.filter((s) => s.id !== s.serviceKey)).toHaveLength(4);

    const barrier = body.services.find((s) => s.id === SVC_MOSQ_BARRIER.id);
    const station = body.services.find((s) => s.id === SVC_MOSQ_STATION.id);
    const unknown = body.services.find((s) => s.id === SVC_UNAVAILABLE.id);
    const wdo = body.services.find((s) => s.id === SVC_WDO.id);

    expect(barrier.available).toBe(true);
    expect(station.available).toBe(true);
    expect(barrier.pdfUrl).toContain(SVC_MOSQ_BARRIER.id);
    expect(station.pdfUrl).toContain(SVC_MOSQ_STATION.id);
    expect(barrier.pdfUrl).not.toBe(station.pdfUrl);

    // Unknown pest_control service never defaults to Pest and exposes unavailable status
    expect(unknown.available).toBe(false);
    expect(unknown.programKey).toBeNull();
    expect(unknown.pdfUrl).toBeNull();
    expect(unknown.unavailableReason).toMatch(/No treatment protocol/i);

    // Inspection procedure-only service resolves through canonical job-card helper
    expect(wdo.available).toBe(true);
    expect(wdo.procedureOnly).toBe(true);

    // No pricing fields anywhere in the projection
    const raw = JSON.stringify(body);
    expect(raw).not.toMatch(/base_price|price_range|typical_materials_cost|\$\d/);
  });

  test('pdf=1&serviceId=<uuid> returns a valid PDF for an available service and rejects unavailable or invalid ids', async () => {
    stubDb(
      [SVC_MOSQ_BARRIER, SVC_UNAVAILABLE],
      [{
        name: 'LESCO Crosscheck Plus',
        epa_reg_number: '10404-120',
        label_url: 'https://example.test/crosscheck-label.pdf',
        sds_url: 'https://example.test/crosscheck-sds.pdf',
      }],
    );

    const pdfRes = await callPrograms({ pdf: '1', serviceId: SVC_MOSQ_BARRIER.id }, 'technician');
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers['Content-Type']).toBe('application/pdf');
    expect(pdfRes.headers['Content-Disposition']).toContain('waves-sop-mosquito-barrier');
    expect(pdfRes.headers['X-SOP-Service-Id']).toBe(SVC_MOSQ_BARRIER.id);
    const buf = pdfRes.send.mock.calls[0][0];
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.slice(0, 5).toString('utf8')).toBe('%PDF-');

    const unavailRes = await callPrograms({ pdf: '1', serviceId: SVC_UNAVAILABLE.id }, 'technician');
    expect(unavailRes.statusCode).toBe(404);
    expect(unavailRes.json.mock.calls[0][0].error).toMatch(/No treatment protocol/i);

    const badIdRes = await callPrograms({ pdf: '1', serviceId: 'not-a-uuid' }, 'technician');
    expect(badIdRes.statusCode).toBe(400);
  });
});

describe('a step of our protocols that no service shows', () => {
  const rows = async (services) => {
    stubDb(services);
    const { services: listed } = (await callPrograms({ services: '1', month: 'Apr' })).json.mock.calls[0][0];
    const steps = listed.filter((s) => s.id === s.serviceKey);
    const specialty = steps.filter((s) => s.programKey === 'specialty_pest');
    return { steps: steps.filter((s) => !specialty.includes(s)), specialty };
  };

  test('is listed under the program of a listed service, once, and by its own name', async () => {
    const { steps } = await rows([SVC_MOSQ_BARRIER, SVC_MOSQ_STATION, { ...SVC_MOSQ_STATION, service_key: 'tree_shrub_program', category: 'tree_shrub', name: 'Tree & Shrub' }]);
    // The barrier is step 1 and the station is step 5. A Tree & Shrub step is a month, which its service shows.
    expect(steps.map((s) => s.id)).toEqual(['mosquito-2', 'mosquito-3', 'mosquito-4', 'mosquito-6', 'mosquito-7', 'mosquito-8']);
    expect(steps[2]).toMatchObject({ name: 'Mosquito Callback', category: 'mosquito', programKey: 'mosquito', visitNumber: 4, available: true, isMonthly: false });
    expect((await rows([SVC_UNAVAILABLE])).steps).toEqual([]);
  });

  test('the pests with no service of their own are always listed, under Pest', async () => {
    const { specialty } = await rows([]);
    expect(specialty.length).toBeGreaterThan(10);
    expect(specialty.every((s) => s.category === 'pest_control' && s.available)).toBe(true);
    expect(specialty.map((s) => s.name)).toEqual(expect.arrayContaining(['Bird and rodent mites', 'Powderpost and other wood-boring beetles']));
    const beetles = (await callPrograms({ serviceId: specialty.find((s) => /Powderpost/.test(s.name)).id })).json.mock.calls[0][0];
    expect(beetles.products.map(({ product }) => product)).toEqual(['Bora-Care']);
    // Florida: a signed contract comes before any treatment of a wood-destroying organism.
    // After the line every visit starts with (config/every-visit-safety.js).
    expect(beetles.safetyRules[1]).toMatch(/signed before work begins/);
  });

  test('opens and prints as an SOP, without a service to look up', async () => {
    db.mockClear();
    stubDb([]);
    const sop = (await callPrograms({ serviceId: 'mosquito-4' })).json.mock.calls[0][0];
    expect(sop).toMatchObject({ available: true, service: { id: 'mosquito-4', name: 'Mosquito Callback', visitNumber: 4 } });
    expect(sop.primaryLines).toContain('Ask the customer where and when they are bitten');
    expect(sop.products.map(({ product }) => product)).toContain('LESCO Crosscheck Plus');
    expect(sop.revision).toMatch(/^[0-9a-f]{10}$/);
    const pdf = await callPrograms({ serviceId: 'mosquito-4', pdf: '1' });
    expect(pdf.headers['Content-Disposition']).toContain('waves-sop-mosquito-4-visit-4');
    expect(pdf.headers['X-SOP-Service-Id']).toBe('mosquito-4');
    expect(db.mock.calls.flat()).not.toContain('services');
    expect((await callPrograms({ serviceId: 'mosquito-4', visit: '1' })).statusCode).toBe(404);
    for (const serviceId of ['mosquito-9', 'tree_shrub-2', 'lawn-1', 'constructor-1']) expect((await callPrograms({ serviceId })).statusCode).toBe(404);
    for (const serviceId of ['mosquito', 'mosquito-', 'mosquito-4 ', ['mosquito-4']]) expect((await callPrograms({ serviceId })).statusCode).toBe(400);
  });
});

describe('service identity and label evidence', () => {
  test('a station visit cannot be printed as a barrier treatment, even with a valid sibling stage', async () => {
    stubDb([SVC_MOSQ_BARRIER, SVC_MOSQ_STATION]);
    const request = { serviceId: SVC_MOSQ_BARRIER.id, pdf: '1', visit: '5' };
    expect((await callPrograms(request)).statusCode).toBe(404);
    expect((await callPrograms({ ...request, visit: ['1'] })).statusCode).toBe(400);
    const station = await callPrograms({ serviceId: SVC_MOSQ_STATION.id });
    expect(station.json.mock.calls[0][0].service.visitNumber).toBe(5);
    expect(station.json.mock.calls[0][0].revision).toMatch(/^[0-9a-f]{10}$/);
    expect(station.json.mock.calls[0][0].generatedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(station.headers['Cache-Control']).toContain('no-store');
    expect(station.json.mock.calls[0][0].labels).toMatchObject({ sections: ['Safety', 'Steps', 'If needed', 'Notes'] });
  });

  test('selects the actual month and rejects an unknown service in a configured category', async () => {
    const tree = { ...SVC_MOSQ_BARRIER, category: 'tree_shrub', service_key: 'tree_shrub_program', name: 'Tree & Shrub' };
    stubDb([tree, { ...SVC_MOSQ_STATION, service_key: 'unknown_new_service' }]);
    for (const month of ['Jan', 'Jul', 'Dec']) {
      const { services } = (await callPrograms({ services: '1', month })).json.mock.calls[0][0];
      expect(services[0].month).toBe(month);
      expect(services[1].available).toBe(false);
    }
  });

  test('withholds rates for unreviewed, duplicate or mismatched products and rejects script URLs', async () => {
    const match = { name: 'Tekko Pro IGR', epa_reg_number: '53883-335', label_url: 'https://example.test/label.pdf',
      sds_url: 'javascript:alert(1)', default_rate: 9876, base_price: 200, tech_selectable: true };
    for (const rows of [[match], [match, match], [{ ...match, epa_reg_number: '123-999' }]]) {
      stubDb([SVC_MOSQ_BARRIER], rows);
      const res = await callPrograms({ serviceId: SVC_MOSQ_BARRIER.id });
      const data = res.json.mock.calls[0][0];
      const product = data.products.find(p => p.product === match.name);
      expect(product.directions).toEqual([]);
      expect(product.labelUrl).toBe(rows[0] === match && rows.length === 1 ? match.label_url : null);
      expect(JSON.stringify(data)).not.toMatch(/javascript:|9876|base_price|material_cost|labor_cost|\$\d/);
    }
  });
});


describe('Field product reference', () => {
  afterEach(() => jest.restoreAllMocks());
  const productId = SVC_MOSQ_BARRIER.id;
  const productSnapshot = { name: 'Training A', formulation: 'liquid', epa_reg_number: '123-456' };
  const product = { ...productSnapshot, id: productId, active: true, tech_selectable: true,
    label_url: '/labels/training-a.pdf', sds_url: '//unsafe.test/label.pdf', material_cost: 9876, default_rate: 6543,
    label_rate_review: { draft: { note: 'Internal only' } } };

  test('lists only active field products and checks access again for direct requests', async () => {
    const inactive = { ...product, id: SVC_MOSQ_STATION.id, active: false };
    const hidden = { ...product, id: SVC_WDO.id, tech_selectable: false };
    stubDb([], [inactive, hidden, product]);
    const catalog = await callPrograms({ services: '1', includeProducts: '1' });
    expect(catalog.json.mock.calls[0][0].products).toEqual([
      { id: productId, product: 'Training A', formulation: 'liquid', epa: '123-456' },
    ]);
    stubDb([], [{ ...product, active_ingredient: 'Bifenthrin 7.9%', category: 'insecticide', moa_group: 'Group 3A' }]);
    expect((await callPrograms({ services: '1', includeProducts: '1' })).json.mock.calls[0][0].products[0].searchAlias).toBe('Bifenthrin 7.9% · insecticide · Group 3A');
    stubDb([], [inactive, hidden, product]);
    for (const id of [inactive.id, hidden.id, SVC_UNAVAILABLE.id]) {
      expect((await callPrograms({ productId: id })).statusCode).toBe(404);
    }
    for (const query of [{ productId: [productId] }, { productId: 'bad' }, { productId, pdf: '1' }, { productId, serviceId: productId }]) {
      expect((await callPrograms(query)).statusCode).toBe(400);
    }
    const result = await callPrograms({ productId });
    expect(result.headers['Cache-Control']).toContain('no-store');
    expect(result.json.mock.calls[0][0].products).toEqual([{ id: productId, product: 'Training A', formulation: 'liquid', epa: '123-456',
      labelUrl: 'https://portal.wavespestcontrol.com/labels/training-a.pdf', sdsUrl: null, directions: [] }]);
  });

  test('quotes only approved passages for the same formulation and current page, with no fallback rate', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, GATE_LABEL_PIPELINE: 'true', GATE_LABEL_RATE_REVIEW: 'true' });
    const passage = { page: 2, quote: 'Example passage', useSite: 'Turf', targets: 'Ants', method: 'Backpack' };
    const active = { status: 'approved', productSnapshot, source: { url: 'https://example.test/a.pdf#old', pageCount: 3 },
      facts: { directions: [passage, { ...passage, page: 8 }, { ...passage, page: 0 }] } };
    const reviewed = { ...product, label_rate_review: { active }, label_url: '/labels/../bad.pdf' };
    async function lookup(row, status) {
      stubDb([], [row]);
      keptEpaSourceStatus.mockResolvedValue(status);
      const result = await callPrograms({ productId });
      const [match] = result.json.mock.calls[0][0].products;
      expect(match.labelUrl).toBeNull();
      return match.directions;
    }
    expect(await lookup(reviewed, 'current')).toEqual([{ ...passage, url: 'https://example.test/a.pdf#page=2' }]);
    const heading = { kind: 'heading', page: 1, quote: 'Column heading' };
    const limit = { kind: 'restriction', page: 3, quote: 'Limit for this site' };
    const table = { ...passage, basis: 'table', context: [heading, limit] };
    const v2 = { ...active, promptVersion: 'epa_rates_v2', facts: { directions: [table,
      { ...table, basis: 'incomplete' }, { ...table, context: [limit] },
      { ...table, context: [heading, { ...limit, page: 8 }] },
      { ...table, context: [heading, { ...limit, url: 'https://untrusted.test' }] }, passage] } };
    const current = { ...product, label_url: null, label_rate_review: { active: v2 } };
    expect(await lookup(current, 'current')).toEqual([{ ...passage, url: 'https://example.test/a.pdf#page=2',
      context: [{ ...heading, url: 'https://example.test/a.pdf#page=1' }, { ...limit, url: 'https://example.test/a.pdf#page=3' }] }]);
    expect(await lookup(current, 'changed')).toEqual([]);
    expect(await lookup(reviewed, 'changed')).toEqual([]);
    expect(await lookup({ ...reviewed, formulation: 'dry' }, 'current')).toEqual([]);
    expect(await lookup({ ...reviewed, label_rate_review: { active: { ...active, status: 'revoked' } } }, 'current')).toEqual([]);
  });
});
