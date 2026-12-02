'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const fs = require('fs');
const path = require('path');
const { parse: babelParse } = require('@babel/parser');

const mockState = {
  contact: null,
  withheld: false,
  scope: null,
  customerPropertyType: null,
  tables: {},
};

jest.mock('../middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.customerId = 'cust-1';
    req.customer = {
      id: 'cust-1',
      account_id: 'acct-1',
      active: true,
      property_type: mockState.customerPropertyType,
      waveguard_tier: 'Commercial',
    };
    if (mockState.contact) req.contactSession = mockState.contact;
    next();
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/photos', () => ({ CUSTOMER_DWELL_TTL_SECONDS: 86400, getViewUrl: jest.fn(async () => null) }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({ id: 'n1' })) }));
jest.mock('../services/cancellation-eligibility', () => ({ hasCancellableWork: jest.fn(async () => false) }));
jest.mock('../services/reservice-scheduler', () => ({
  reserviceSelfServeEnabled: () => false,
  reserviceLanesForCustomer: jest.fn(async () => []),
}));
jest.mock('../services/annual-plan-documents', () => ({
  AnnualPlanLabelsUnavailableError: class AnnualPlanLabelsUnavailableError extends Error {},
  listAnnualPlanDocumentsForCustomer: jest.fn(async () => []),
  getAnnualPlanDocumentForCustomer: jest.fn(async () => null),
}));
jest.mock('../services/contact-session-projection', () => ({
  ...jest.requireActual('../services/contact-session-projection'),
  contactSessionReportsWithheld: jest.fn(async () => mockState.withheld),
  contactRecordScope: jest.fn(async () => mockState.scope),
  scopeContactRecords: jest.fn((q) => q),
  sessionRecordScope: jest.fn(async () => mockState.scope),
}));
jest.mock('../services/account-properties', () => ({
  ...jest.requireActual('../services/account-properties'),
  resolveSessionScope: jest.fn(async () => mockState.scope),
  resolvedScopePayload: jest.fn(() => ({ enabled: false, propertyId: null, closed: false })),
  isSecondarySelection: jest.fn(() => false),
  applyPropertyPredicate: jest.fn((q) => q),
}));
jest.mock('../models/db', () => jest.fn());

const express = require('express');
const db = require('../models/db');
const documentsRouter = require('../routes/documents');
const scheduleRouter = require('../routes/schedule');
const { listPortalAppliedProducts } = require('../services/portal-applied-products');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');
const { contactSchedulePayload } = require('../services/contact-session-projection');

function makeChain(rows) {
  const state = { whereInFilter: null };
  const resolveRows = () => {
    let out = Array.isArray(rows) ? [...rows] : [];
    if (state.whereInFilter) {
      const { col, vals } = state.whereInFilter;
      const key = String(col).split('.').pop();
      const set = new Set(vals.map(String));
      out = out.filter((r) => {
        if (col === 'LOWER(name)') return set.has(String(r.name || '').toLowerCase());
        return set.has(String(r[key])) || set.has(String(r[col]));
      });
    }
    return out;
  };
  const q = {
    where: jest.fn(() => q),
    whereIn: jest.fn((col, vals) => {
      if (typeof col === 'string') state.whereInFilter = { col, vals: Array.isArray(vals) ? vals : [] };
      return q;
    }),
    whereNull: jest.fn(() => q),
    whereNot: jest.fn(() => q),
    orWhereNot: jest.fn(() => q),
    whereNotNull: jest.fn(() => q),
    orWhere: jest.fn(() => q),
    whereRaw: jest.fn(() => q),
    join: jest.fn(() => q),
    leftJoin: jest.fn(() => q),
    select: jest.fn(() => q),
    orderBy: jest.fn(() => q),
    orderByRaw: jest.fn(() => q),
    limit: jest.fn(() => q),
    offset: jest.fn(() => q),
    columnInfo: jest.fn(async () => ({ completion_source: {}, structured_notes: {}, scheduled_service_id: {}, report_hold_status: {} })),
    count: jest.fn(() => ({
      then: (resolve, reject) => Promise.resolve([{ count: String(resolveRows().length) }]).then(resolve, reject),
    })),
    first: jest.fn(async () => resolveRows()[0] || null),
    catch: jest.fn(() => q),
    then: (resolve, reject) => Promise.resolve(resolveRows()).then(resolve, reject),
  };
  return q;
}

function makeMockDb(tables) {
  const fn = jest.fn((table) => {
    const key = String(table).split(/\s+as\s+/i)[0];
    return makeChain(tables[key] || []);
  });
  fn.raw = jest.fn((sql) => sql);
  return fn;
}

function wireRouteDb(tables) {
  db.mockImplementation((table) => {
    const key = String(table).split(/\s+as\s+/i)[0];
    return makeChain(tables[key] || []);
  });
  db.raw = jest.fn((sql) => sql);
}

async function withApp(mountPath, router, fn) {
  const app = express();
  app.use(mountPath, router);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  mockState.contact = null;
  mockState.withheld = false;
  mockState.scope = null;
  mockState.customerPropertyType = null;
  mockState.tables = {};
});

describe('listPortalAppliedProducts', () => {
  test('returns [] immediately without querying when visibleRecordIds is empty', async () => {
    const mockDb = makeMockDb({});
    expect(await listPortalAppliedProducts({ visibleRecordIds: [], database: mockDb })).toEqual([]);
    expect(mockDb).not.toHaveBeenCalled();
  });

  test('dedupes, respects NULLS LAST sorting, formats date-only, keeps inactive catalog rows, and strips non-https URLs', async () => {
    const mockDb = makeMockDb({
      service_products: [
        {
          service_record_id: 'sr-null-date',
          product_id: 'p1',
          product_name: 'Taurus SC',
          active_ingredient: 'Fipronil',
          epa_reg_number: '53883-279',
          service_date: null,
          created_at: '2026-12-01T12:00:00Z',
        },
        {
          service_record_id: 'sr-new',
          product_id: 'p1',
          product_name: 'Taurus SC',
          active_ingredient: 'Fipronil',
          epa_reg_number: '53883-279',
          service_date: '2026-11-28',
          created_at: '2026-11-28T10:00:00Z',
        },
        {
          service_record_id: 'sr-old',
          product_id: null,
          product_name: 'Legacy Dust',
          active_ingredient: null,
          epa_reg_number: null,
          service_date: new Date(2026, 9, 15),
          created_at: '2026-10-15T10:00:00Z',
        },
      ],
      products_catalog: [
        {
          id: 'p1',
          name: 'Taurus SC',
          active_ingredient: 'Fipronil 9.1%',
          epa_reg_number: '53883-279',
          signal_word: 'Caution',
          label_url: 'https://example.com/taurus-label.pdf',
          sds_url: 'http://insecure.example.com/sds.pdf',
          active: false,
        },
        {
          id: 'p2',
          name: 'Legacy Dust',
          active_ingredient: 'Deltamethrin',
          epa_reg_number: '432-772',
          signal_word: 'Caution',
          label_url: 'javascript:alert(1)',
          sds_url: 'https://example.com/delta-sds.pdf',
          active: false,
        },
      ],
    });

    const items = await listPortalAppliedProducts({
      visibleRecordIds: ['sr-null-date', 'sr-new', 'sr-old'],
      database: mockDb,
    });

    expect(items).toEqual([
      {
        key: 'id:p1',
        name: 'Taurus SC',
        activeIngredient: 'Fipronil',
        epaReg: '53883-279',
        signalWord: 'Caution',
        labelUrl: 'https://example.com/taurus-label.pdf',
        sdsUrl: null,
        lastAppliedDate: '2026-11-28',
      },
      {
        key: 'id:p2',
        name: 'Legacy Dust',
        activeIngredient: 'Deltamethrin',
        epaReg: '432-772',
        signalWord: 'Caution',
        labelUrl: null,
        sdsUrl: 'https://example.com/delta-sds.pdf',
        lastAppliedDate: '2026-10-15',
      },
    ]);
  });

  test('caps unique applied products at 40 by default', async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({
      service_record_id: 'sr-1',
      product_id: `prod-${i}`,
      product_name: `Product ${i}`,
      service_date: '2026-11-01',
      created_at: `2026-11-01T00:00:${String(i).padStart(2, '0')}Z`,
    }));
    const mockDb = makeMockDb({ service_products: many, products_catalog: [] });
    const items = await listPortalAppliedProducts({ visibleRecordIds: ['sr-1'], database: mockDb });
    expect(items).toHaveLength(40);
  });
});

describe('GET /api/documents appliedProducts visibility guards', () => {
  test('excludes suppressed records and returns [] for withheld contacts', async () => {
    wireRouteDb({
      service_records: [
        { id: 'sr-vis', service_date: '2026-11-10', service_type: 'Pest Control', structured_notes: null },
        { id: 'sr-sup', service_date: '2026-11-12', service_type: 'Pest Control', structured_notes: { typedReportDelivery: 'internal_only' } },
      ],
      service_products: [
        { service_record_id: 'sr-vis', product_id: 'p1', product_name: 'Taurus SC', service_date: '2026-11-10' },
        { service_record_id: 'sr-sup', product_id: 'p2', product_name: 'Hidden Product', service_date: '2026-11-12' },
      ],
      products_catalog: [],
      customer_documents: [],
      projects: [],
    });

    await withApp('/api/documents', documentsRouter, async (base) => {
      const holderRes = await (await fetch(`${base}/api/documents`)).json();
      expect(holderRes.appliedProducts.map((p) => p.name)).toEqual(['Taurus SC']);

      mockState.contact = { slot: 1, phoneKey: '9415550101', contactRole: 'tenant' };
      mockState.withheld = true;
      const withheldRes = await (await fetch(`${base}/api/documents`)).json();
      expect(withheldRes).toEqual({ documents: {}, total: 0, appliedProducts: [] });
    });
  });
});

describe('GET /api/schedule isCommercial flag', () => {
  test('derives per-visit isCommercial from property/service without reading waveguard_tier and survives contactSchedulePayload', async () => {
    mockState.customerPropertyType = 'single_family';
    wireRouteDb({
      scheduled_services: [
        { id: 'v-res', scheduled_date: '2026-12-10', service_type: 'Pest Control', status: 'confirmed', property_property_type: 'single_family' },
        { id: 'v-com-prop', scheduled_date: '2026-12-11', service_type: 'Pest Control', status: 'confirmed', property_property_type: 'restaurant' },
        { id: 'v-com-svc', scheduled_date: '2026-12-12', service_type: 'Commercial Pest Control', status: 'confirmed', property_property_type: 'single_family' },
      ],
    });

    await withApp('/api/schedule', scheduleRouter, async (base) => {
      const res = await (await fetch(`${base}/api/schedule`)).json();
      expect(res.upcoming.map((v) => ({ id: v.id, isCommercial: v.isCommercial }))).toEqual([
        { id: 'v-res', isCommercial: false },
        { id: 'v-com-prop', isCommercial: true },
        { id: 'v-com-svc', isCommercial: true },
      ]);

      mockState.contact = { slot: 1, phoneKey: '9415550202', contactRole: '' };
      const contactRes = await (await fetch(`${base}/api/schedule`)).json();
      expect(contactRes.upcoming.map((v) => v.isCommercial)).toEqual([false, true, true]);
    });

    const projected = contactSchedulePayload({ upcoming: [{ id: 'v1', isCommercial: true, serviceFamily: 'pest_control' }] });
    expect(projected.upcoming[0].isCommercial).toBe(true);
    expect(projected.upcoming[0].serviceFamily).toBeUndefined();
  });
});

describe('customer-facing copy compliance', () => {
  function collectStringLiterals(filePath) {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', filePath), 'utf8');
    const ast = babelParse(src, { sourceType: 'module', plugins: ['jsx'] });
    const strings = [];
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'StringLiteral') strings.push(node.value);
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      }
    };
    visit(ast);
    return strings;
  }

  test('every VisitPrepGuidance and AppliedProductsCard heading/bullet passes customerCopyViolations', () => {
    const prepStrings = collectStringLiterals('client/src/components/portal/VisitPrepGuidance.jsx')
      .filter((s) => s.includes(' ') && !s.startsWith('#') && !s.includes('solid'));
    const productsStrings = collectStringLiterals('client/src/components/portal/AppliedProductsCard.jsx')
      .filter((s) => s.includes(' ') && !s.startsWith('#') && !s.includes('solid'));

    expect(prepStrings.length).toBeGreaterThan(20);
    expect(productsStrings.length).toBeGreaterThan(3);

    for (const line of [...prepStrings, ...productsStrings]) {
      expect({ line, violations: customerCopyViolations(line) }).toEqual({ line, violations: [] });
    }
  });
});
