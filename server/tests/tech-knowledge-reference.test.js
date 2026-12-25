'use strict';

const state = {
  knowledge_base: [],
  products_catalog: [],
};

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/knowledge/wiki-qa', () => ({ query: jest.fn(), lookup: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => { if (req.headers['x-role'] === 'signed-out') return res.status(401).json({ error: 'Sign in' }); req.techRole = req.headers['x-role'] || 'technician'; req.technicianId = 'tech-1'; return next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../models/db', () => jest.fn((table) => {
  const preds = [];
  const qb = {
    where(a, b) {
      if (typeof a === 'function') return qb;
      if (typeof a === 'object') {
        Object.entries(a).forEach(([k, v]) => preds.push((r) => r[k] === v));
      } else {
        preds.push((r) => r[a] === b);
      }
      return qb;
    },
    whereNull() { return qb; },
    whereNotIn() { return qb; },
    whereNotNull() { return qb; },
    whereIn(column, values) { preds.push((r) => values.includes(r[column])); return qb; },
    join() { return qb; },
    whereRaw() { return qb; },
    orderBy() { return qb; },
    select() { return qb; },
    then(resolve, reject) {
      return Promise.resolve((state[table] || []).filter((r) => preds.every((p) => p(r)))).then(resolve, reject);
    },
  };
  return qb;
}));

const express = require('express');
const router = require('../routes/tech-knowledge');

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/tech/knowledge', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

describe('GET /api/tech/knowledge/reference', () => {
  beforeEach(() => {
    state.knowledge_base = [
      {
        id: 'kb-tech-ok',
        path: 'kb/operations/rodent-sop.md',
        title: 'Rodent Callback SOP',
        category: 'operations',
        summary: 'Inspect attic first.',
        content: 'Seal entry points.\nBest Price: $99.00 (Test Vendor)\nDefault Rate: 5 ml/gal\nDefault Rate: 0.5 oz/gal',
        tags: '["rodent"]',
        source: 'manual',
        visible_to_techs: true,
        status: 'active',
        active: true,
      },
      {
        id: 'kb-office-only',
        path: 'kb/pricing/margins.md',
        title: 'Loaded Labor Margin',
        category: 'pricing',
        content: '$85/hr margin target',
        source: 'manual',
        visible_to_techs: false,
        status: 'active',
        active: true,
      },
      {
        id: 'kb-wiki-meta',
        path: 'wiki/_summaries.md',
        title: 'Internal Summaries',
        category: 'index',
        content: 'Hidden summary',
        source: 'manual',
        visible_to_techs: true,
        status: 'active',
        active: true,
      },
    ];
    state.products_catalog = [
      {
        id: 'prod-verified',
        name: 'Demand CS',
        category: 'insecticide',
        active_ingredient: 'Lambda-cyhalothrin',
        moa_group: '3A',
        formulation: 'CS',
        default_rate: '0.2-0.8',
        default_unit: 'fl_oz/gal',
        signal_word: 'Caution',
        rei_hours: 0,
        reentry_text: 'Until sprays have dried',
        rainfast_minutes: 60,
        rain_free_hours: 4,
        max_wind_mph: 10,
        restricted_use: false,
        label_verified_at: '2026-10-01T00:00:00Z',
        best_price: 89.5,
        best_vendor: 'Hidden Vendor',
        active: true,
      },
      {
        id: 'prod-unverified',
        name: 'Unverified Herbicide',
        category: 'herbicide',
        active_ingredient: 'Sample AI',
        default_rate: '1.5',
        default_unit: 'oz/acre',
        rainfast_minutes: 180,
        rain_free_hours: null,
        label_verified_at: null,
        active: true,
      },
      {
        id: 'prod-ml',
        name: 'Metric Kelp',
        category: 'biostimulant',
        default_rate: '5-10',
        default_unit: 'ml/gal',
        label_verified_at: '2026-10-01T00:00:00Z',
        active: true,
      },
      {
        id: 'prod-granule',
        name: 'Heritage G',
        category: 'fungicide',
        formulation: 'granular',
        active_ingredient: 'Azoxystrobin',
        label_verified_at: '2026-10-01T00:00:00Z',
        active: true,
      },
    ];
  });

  test('returns fail-closed articles, cost-stripped protocols, price-free/label-verified products, and approved species', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/tech/knowledge/reference`, {
        headers: { 'x-role': 'technician' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();

      // Articles: only visible_to_techs=true, no wiki/_*, no vendor price, no mL rate. The palm table comes last.
      expect(body.articles.map((a) => a.id)).toEqual(['kb-tech-ok', 'palm-types']);
      expect(body.articles[0].content).not.toMatch(/Best Price|Test Vendor|\$|ml\/gal/i);
      expect(body.articles[0].content).toContain('Default Rate: 0.5 oz/gal');

      // Products: no best_price/best_vendor, verified non-mL rate kept, unverified and mL rates withheld, rei_hours=0 omitted
      const verified = body.products.find((p) => p.id === 'prod-verified');
      expect(verified).toMatchObject({
        name: 'Demand CS',
        defaultRate: '0.2-0.8',
        defaultUnit: 'fl_oz/gal',
        rateNote: null,
        reiHours: null,
        reentry: 'Until sprays have dried',
        rainfastMinutes: 60,
        rainFreeHours: 1,
      });
      expect(verified).not.toHaveProperty('best_price');
      expect(verified).not.toHaveProperty('best_vendor');

      const unverified = body.products.find((p) => p.id === 'prod-unverified');
      expect(unverified.defaultRate).toBeNull();
      expect(unverified.rateNote).toMatch(/label/i);
      expect(unverified.rainFreeHours).toBe(3);

      const metric = body.products.find((p) => p.id === 'prod-ml');
      expect(metric.defaultRate).toBeNull();
      expect(metric.defaultUnit).toBeNull();
      expect(metric.spreader).toBeUndefined();

      const granule = body.products.find((p) => p.id === 'prod-granule');
      expect(granule.spreader).toMatchObject({
        spreader: 'LESCO rotary',
        rows: expect.arrayContaining([
          expect.objectContaining({ lbPer1000: 2, settingLabel: '#10½' }),
          expect.objectContaining({ lbPer1000: 3, settingLabel: '#13½' }),
          expect.objectContaining({ lbPer1000: 4, settingLabel: '#15½' }),
        ]),
      });

      const areaAddonFireAnt = body.protocols.find((p) => p.id === 'area_addon')?.visits.find((v) => v.visit === 3);
      const topchoiceMix = (areaAddonFireAnt?.mixRates || []).find((r) => /Topchoice/i.test(r.product));
      if (topchoiceMix) {
        expect(topchoiceMix.spreader).toMatchObject({ setting: 8 });
      }

      // Protocols: non-empty, free of $ tokens or owner cost keys, and preserves Area Add-On visitType/productHints/labelFacts
      expect(body.protocols.length).toBeGreaterThan(0);
      expect(JSON.stringify(body.protocols)).not.toMatch(/material_cost|labor_cost|costing_assumptions|\$\d/);
      const areaAddon = body.protocols.find((p) => p.id === 'area_addon');
      expect(areaAddon).toBeDefined();
      const fireAntVisit = areaAddon.visits.find((v) => v.visit === 3);
      expect(fireAntVisit.visitType).toMatch(/fire ant/i);
      expect(fireAntVisit.productHints).toContain('Topchoice Granular Insecticide');
      expect(fireAntVisit.labelFacts).toMatchObject({
        limit: expect.stringMatching(/12 months/i),
        safety: expect.stringMatching(/certified applicator/i),
      });
      const spotVisit = areaAddon.visits.find((v) => v.visit === 2);
      expect(spotVisit.labelFacts.safety).toMatch(/FIFRA 2\(ee\)/i);

      // Protocols include price-free, mL-free mixRates for field dosing lookup (2026-12-03).
      const pest = body.protocols.find((p) => p.id === 'pest');
      expect(pest.safetyRules.join(' ')).toMatch(/25 ft water setback/);
      expect(pest.visits[0].mixRates).toEqual(expect.arrayContaining([
        expect.objectContaining({ product: 'LESCO Crosscheck Plus', perGallon: { amount: 0.625, unit: 'fl oz' } }),
      ]));
      const termite = body.protocols.find((p) => p.id === 'termite');
      expect(termite.visits.find((v) => v.visit === 4).mixRates).toEqual([
        expect.objectContaining({ product: 'Termidor Foam', dose: expect.stringMatching(/Ready-to-use/i) }),
      ]);
      expect(termite.visits.find((v) => v.visit === 8).visitType).toMatch(/Annual Member Termite Inspection/i);
      const nonchem = body.protocols.find((p) => p.id === 'field_nonchemical');
      expect(nonchem.visits.map((v) => v.visitType)).toEqual(['Mud Dauber Nest Removal', 'Web Sweep', 'Wildlife Trapping — Refer Out']);

      // Species: approved entries, each with its fully credited pictures
      const ant = body.species.find((s) => s.id === 'ghost-ant');
      expect(ant.libraryPhotos.length).toBeGreaterThan(0);
      for (const photo of body.species.flatMap((s) => s.libraryPhotos)) {
        expect(photo.author).toBeTruthy();
        expect(photo.license).toMatch(/^(CC|Public domain)/);
        expect(photo.licenseUrl).toMatch(/^https:/);
        expect(photo.source).toMatch(/^https:/);
      }
      const noPicture = body.species.find((s) => s.id === 'dull-blade-shredding');
      expect(noPicture.libraryPhotos).toEqual([]);
      expect(noPicture.fieldChecks).toEqual([]);
      expect(body.species.find((s) => s.id === 'large-patch').fieldChecks).toEqual([expect.stringMatching(/rotted leaf bases/)]);
      // A draft entry stays hidden, field check and all.
      expect(body.species.find((s) => s.id === 'laurel-wilt')).toBeUndefined();
    });
  });

  test('supports section and query filtering cleanly', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/tech/knowledge/reference?section=products&q=demand`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.articles).toEqual([]);
      expect(body.protocols).toEqual([]);
      expect(body.species).toEqual([]);
      expect(body.products.map((p) => p.name)).toEqual(['Demand CS']);
    });
  });

  test('the palm table is a Tree & Shrub guide: each palm, then its facts', async () => {
    await withServer(async (base) => {
      const { articles } = await (await fetch(`${base}/api/tech/knowledge/reference?section=articles&q=frizzle-top`)).json();
      expect(articles.map(({ title, tags }) => [title, tags])).toEqual([['Palm types', ['tree_shrub']]]);
      expect(articles[0].content).toContain([
        '- **Royal palm** (*Roystonea spp.*)',
        '  - Lethal bronzing host (UF list): not listed',
        '  - Nutrient problems it is prone to: Potassium, manganese (frizzle-top)',
        '  - Drops its own dead fronds: yes',
        '  - Not currently listed as a confirmed host (UF). Potassium deficiency is the leading cause of royal palm death in south Florida.',
        '- **Foxtail palm**',
      ].join('\n'));
      expect(articles[0].content).toMatch(/- \*\*Other \/ not sure\*\*\n/);
      expect(articles[0].content).toMatch(/- \[UF\/IFAS EP443 · Pruning Palms\]\(https:\/\/edis\.ifas\.ufl\.edu\/publication\/EP443\)/);
    });
  });

  test('lawn guides: numbers match the spreader sheet, only a real test reads "Field tested", and unapproved steps stay out', async () => {
    const { spreaderCatalog } = require('../services/spreader-settings');
    const guidePath = 'guides/using-the-spreader';
    state.knowledge_base = [{ id: 'g', path: guidePath, title: 'Using the spreader', content: 'Draft steps', visible_to_techs: false, status: 'active', active: true }];
    state['equipment_calibrations as c'] = [
      { 'c.active': true, 's.active': true, name: 'Fixture tank', carrier_gal_per_1000: '2.000', calibration_status: 'field_verified', expires_at: null },
      { 'c.active': true, 's.active': true, name: 'Fixture old test', carrier_gal_per_1000: '1.500', calibration_status: 'field_verified', expires_at: '2020-01-01' },
      { 'c.active': true, 's.active': true, name: 'Fixture guess', carrier_gal_per_1000: '4.000', calibration_status: 'owner_estimate', expires_at: null },
    ];
    await withServer(async (base) => {
      const read = async () => (await (await fetch(`${base}/api/tech/knowledge/reference?section=articles`)).json());
      const [spreader, spray] = (await read()).guides;
      expect(spreader.content).toBeNull();
      expect(spreader.numbers.rows.map((row) => [row.label, row.value, row.basis])).toEqual(spreaderCatalog().rows.map((row) => [row.productMatch, row.settingLabel, row.basisLabel]));
      // A setting for another spreader or walking width says so, and no caution on the sheet is left out.
      const sheet = spreaderCatalog();
      sheet.rows.forEach((row, i) => { if (row.note) expect(spreader.numbers.rows[i].cautions).toContain(row.note); });
      expect(spreader.numbers.rows.find((row) => /Grubout/.test(row.label)).cautions[0]).toBe('Only for the LESCO 705698 (7 ft swath). Walk 7 ft apart.');
      expect(spreader.numbers.rows[0].cautions).toEqual([]);
      expect(spray.numbers.rows.map((row) => [row.value, row.basis])).toEqual([['2 gal', 'Field tested'], ['1.5 gal', 'Test out of date'], ['4 gal', 'Estimate']]);
      state.knowledge_base[0].visible_to_techs = true;
      expect((await read()).guides[0].content).toBe('Draft steps');
    });
  });
});

describe('GET /api/tech/knowledge/species-photos/:id', () => {
  const get = (base, id, role = 'technician') => fetch(`${base}/api/tech/knowledge/species-photos/${id}`, { headers: { 'x-role': role } });

  test('serves the large and small picture to staff, cached on that phone only', async () => {
    await withServer(async (base) => {
      const large = await get(base, 'ghost-ant-1');
      const small = await get(base, 'ghost-ant-1?size=small');
      expect([large.status, small.status]).toEqual([200, 200]);
      expect(large.headers.get('content-type')).toBe('image/webp');
      expect(large.headers.get('cache-control')).toBe('private, max-age=86400');
      expect((await small.arrayBuffer()).byteLength).toBeLessThan((await large.arrayBuffer()).byteLength);
    });
  });

  test('refuses a signed-out request, an unknown id and a path', async () => {
    await withServer(async (base) => {
      expect((await get(base, 'ghost-ant-1', 'signed-out')).status).toBe(401);
      expect((await get(base, 'nope-1')).status).toBe(404);
      expect((await get(base, encodeURIComponent('../species-catalog-v1/index.json'))).status).toBe(404);
    });
  });
});

describe('GET /api/tech/knowledge/species/:slug', () => {
  const get = (base, slug, role = 'technician') => fetch(`${base}/api/tech/knowledge/species/${slug}`, { headers: { 'x-role': role } });

  test('gives staff one approved entry, as the list shows it, with its look-alikes', async () => {
    await withServer(async (base) => {
      const { entry } = await (await get(base, 'chinch-bug')).json();
      const list = await (await fetch(`${base}/api/tech/knowledge/reference?section=species`)).json();
      const { lookAlikes, ...same } = entry;
      expect(same).toEqual(list.species.find((item) => item.id === 'chinch-bug'));
      expect(lookAlikes).toEqual([expect.objectContaining({ id: 'big-eyed-bug' })]);
    });
  });

  test('refuses a signed-out request, a draft and an unknown entry', async () => {
    await withServer(async (base) => {
      expect((await get(base, 'chinch-bug', 'signed-out')).status).toBe(401);
      expect((await get(base, 'laurel-wilt')).status).toBe(404);
      expect((await get(base, 'nope')).status).toBe(404);
    });
  });
});
