'use strict';

const state = {
  knowledge_base: [],
  products_catalog: [],
};

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/knowledge/wiki-qa', () => ({ query: jest.fn(), lookup: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = req.headers['x-role'] || 'technician'; req.technicianId = 'tech-1'; next(); },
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
        rain_free_hours: 2,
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
    ];
  });

  test('returns fail-closed articles, cost-stripped protocols, price-free/label-verified products, and approved species', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/tech/knowledge/reference`, {
        headers: { 'x-role': 'technician' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();

      // Articles: only visible_to_techs=true, no wiki/_*, no vendor price, no mL rate
      expect(body.articles.map((a) => a.id)).toEqual(['kb-tech-ok']);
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
      });
      expect(verified).not.toHaveProperty('best_price');
      expect(verified).not.toHaveProperty('best_vendor');

      const unverified = body.products.find((p) => p.id === 'prod-unverified');
      expect(unverified.defaultRate).toBeNull();
      expect(unverified.rateNote).toMatch(/label/i);

      const metric = body.products.find((p) => p.id === 'prod-ml');
      expect(metric.defaultRate).toBeNull();
      expect(metric.defaultUnit).toBeNull();

      // Protocols: non-empty and completely free of $ tokens or owner cost keys
      expect(body.protocols.length).toBeGreaterThan(0);
      expect(JSON.stringify(body.protocols)).not.toMatch(/material_cost|labor_cost|costing_assumptions|\$\d/);

      // Species: approved entries present
      expect(Array.isArray(body.species)).toBe(true);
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
});
