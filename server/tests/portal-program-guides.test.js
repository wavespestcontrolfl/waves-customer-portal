'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const express = require('express');
const db = require('../models/db');
const { findBannedCustomerCopy } = require('../services/service-report/activity-indicators');
const { validateCustomerCopy } = require('../services/service-report/premium-experience');
const { NORTH_PORT_RULE } = require('../models/migrations/20261118190000_north_port_outline_fertilizer_rule');

const mockAuthState = {
  unauthenticated: false,
  contactSession: null,
  cancelled: false,
  customer: {
    id: '11111111-1111-4111-8111-111111111111',
    first_name: 'Pat',
    last_name: 'Resident',
    address_line1: '100 Palm Way',
    city: 'Sarasota',
    state: 'FL',
    zip: '34240',
    county: 'Sarasota',
    lawn_type: 'St. Augustine',
    property_type: 'residential',
  },
};

jest.mock('../middleware/auth', () => ({
  authenticate: (req, res, next) => {
    if (mockAuthState.unauthenticated) return res.status(401).json({ error: 'Authentication required' });
    if (mockAuthState.cancelled) return res.status(401).json({ error: 'Account cancelled' });
    if (mockAuthState.contactSession) return res.status(403).json({ error: 'ACCOUNT_HOLDER_ONLY' });
    req.customerId = mockAuthState.customer.id;
    req.customer = mockAuthState.customer;
    return next();
  },
}));

jest.mock('../models/db', () => jest.fn());

const programGuidesRouter = require('../routes/program-guides');
const { buildPortalProgramGuide } = require('../services/portal-program-guides');

const PROP_PRIMARY_ID = '22222222-2222-4222-8222-222222222222';
const PROP_OTHER_OWNER_ID = '33333333-3333-4333-8333-333333333333';

const SARASOTA_RULE = {
  jurisdiction_id: 'sarasota_county_fl',
  jurisdiction_name: 'Sarasota County, FL',
  version: '2026-05-30',
  public_summary: 'Local fertilizer rules may restrict nitrogen and phosphorus applications during the summer rainy season.',
  restricted_start_month: 6,
  restricted_start_day: 1,
  restricted_end_month: 9,
  restricted_end_day: 30,
};

const ACTIVE_CATALOG = [
  { name: 'Taurus SC', display_name: null, active_ingredient: 'Fipronil', category: 'insecticide', product_type: 'pesticide', active: true },
  { name: 'LESCO Crosscheck Plus', display_name: null, active_ingredient: 'Bifenthrin 7.9%', category: 'insecticide', product_type: 'pesticide', active: true },
  { name: 'Atticus Antapex WSG', display_name: null, active_ingredient: 'Dinotefuran 40.0%', category: 'insecticide', product_type: 'pesticide', active: true },
  { name: 'Advion Ant Bait Gel', display_name: null, active_ingredient: 'Indoxacarb', category: 'insecticide', product_type: null, active: true },
  { name: 'Suspend Polyzone', display_name: null, active_ingredient: 'Deltamethrin 4.75%', category: 'insecticide', product_type: 'pesticide', active: true },
  { name: 'Tekko Pro IGR', display_name: null, active_ingredient: 'Pyriproxyfen + Novaluron', category: 'insecticide', product_type: 'pesticide', active: true },
  { name: 'Snapshot 2.5TG', display_name: null, active_ingredient: 'Trifluralin + Isoxaben', category: 'herbicide', product_type: 'pesticide', active: true },
  { name: 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', display_name: null, active_ingredient: '8-0-12', category: 'fertilizer', product_type: 'fertilizer', active: true },
  { name: 'Reliant Systemic Fungicide', display_name: null, active_ingredient: 'Phosphite', category: 'fungicide', product_type: 'pesticide', active: true },
  { name: 'Southern Ag Copper Fungicide 27.15%', display_name: null, active_ingredient: 'Copper', category: 'fungicide', product_type: 'pesticide', active: false },
];

function setupDb({
  properties = [{
    id: PROP_PRIMARY_ID,
    customer_id: mockAuthState.customer.id,
    active: true,
    is_primary: true,
    property_type: 'residential',
    occupancy_type: 'owner_occupied',
    address_line1: '100 Palm Way',
    city: 'Sarasota',
    state: 'FL',
    zip: '34240',
  }],
  scheduledServices = [],
  estimates = [],
  rule = SARASOTA_RULE,
  catalog = ACTIVE_CATALOG,
} = {}) {
  db.mockImplementation((table) => {
    const filters = { where: {}, whereIn: {} };
    const resolveTable = () => {
      if (table === 'estimates') return Promise.resolve(estimates);
      if (table === 'scheduled_services') return Promise.resolve(scheduledServices);
      if (table === 'products_catalog') {
        const names = filters.whereIn.name;
        const activeOnly = filters.where.active === true;
        const rows = catalog.filter((r) => (!names || names.includes(r.name)) && (!activeOnly || r.active === true));
        return Promise.resolve(rows);
      }
      return Promise.resolve([]);
    };
    const chain = {
      where: jest.fn((arg1, arg2) => {
        if (typeof arg1 === 'function') {
          arg1.call(chain, chain);
        } else if (typeof arg1 === 'object' && arg1 !== null) {
          Object.assign(filters.where, arg1);
        } else if (arg2 !== undefined) {
          filters.where[arg1] = arg2;
        }
        return chain;
      }),
      whereIn: jest.fn((col, vals) => {
        filters.whereIn[col] = vals;
        return chain;
      }),
      leftJoin: jest.fn(() => chain),
      whereNull: jest.fn(() => chain),
      orWhere: jest.fn(() => chain),
      orWhereNull: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      select: jest.fn(() => chain),
      first: jest.fn(async () => {
        if (table === 'customer_properties') {
          return properties.find((p) => (
            (!filters.where.id || p.id === filters.where.id)
            && (!filters.where.customer_id || p.customer_id === filters.where.customer_id)
            && (filters.where.active === undefined || p.active === filters.where.active)
          )) || null;
        }
        if (table === 'jurisdiction_fertilizer_rules') return rule;
        return null;
      }),
      catch: jest.fn((fn) => resolveTable().catch(fn)),
      then: (resolve, reject) => resolveTable().then(resolve, reject),
    };
    return chain;
  });
  db.fn = { now: jest.fn(() => '2026-12-02T12:00:00Z') };
}

async function withServer(fn) {
  const app = express();
  app.use('/api/program-guides', programGuidesRouter);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
  const server = app.listen(0);
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('GET /api/program-guides/:serviceLine', () => {
  const savedLawnV13 = process.env.GATE_LAWN_V13;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_LAWN_V13 = 'true';
    mockAuthState.unauthenticated = false;
    mockAuthState.contactSession = null;
    mockAuthState.cancelled = false;
    mockAuthState.customer = {
      id: '11111111-1111-4111-8111-111111111111',
      first_name: 'Pat',
      last_name: 'Resident',
      address_line1: '100 Palm Way',
      city: 'Sarasota',
      state: 'FL',
      zip: '34240',
      county: 'Sarasota',
      lawn_type: 'St. Augustine',
      property_type: 'residential',
    };
    setupDb();
  });

  afterEach(() => {
    if (savedLawnV13 === undefined) delete process.env.GATE_LAWN_V13;
    else process.env.GATE_LAWN_V13 = savedLawnV13;
  });

  test('enforces authentication, holder-only access, supported line, and valid UUID propertyId', async () => {
    await withServer(async (baseUrl) => {
      mockAuthState.unauthenticated = true;
      expect((await fetch(`${baseUrl}/api/program-guides/lawn_care`)).status).toBe(401);

      mockAuthState.unauthenticated = false;
      mockAuthState.cancelled = true;
      expect((await fetch(`${baseUrl}/api/program-guides/lawn_care`)).status).toBe(401);

      mockAuthState.cancelled = false;
      mockAuthState.contactSession = { phoneKey: '9415550199' };
      expect((await fetch(`${baseUrl}/api/program-guides/lawn_care`)).status).toBe(403);

      mockAuthState.contactSession = null;
      expect((await fetch(`${baseUrl}/api/program-guides/termite`)).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/program-guides/lawn_care?propertyId=not-a-uuid`)).status).toBe(400);
    });
  });

  test.each(['lawn_care', 'pest_control', 'tree_shrub', 'mosquito'])(
    'returns sanitized, copy-compliant seasonal guide for %s even with no stored estimates',
    async (serviceLine) => {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/program-guides/${serviceLine}`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.available).toBe(true);
        expect(body.serviceLine).toBe(serviceLine);
        expect(body.content.cta).toBeNull();
        expect(body.content.intro).not.toMatch(/Based on your estimate/i);
        expect(body.content.property).not.toHaveProperty('customerName');
        expect(body.content.property.addressSummary).toBe('100 Palm Way, Sarasota');
        expect(body.content.sections.length).toBeGreaterThan(3);

        const texts = [
          body.content.title,
          body.content.intro,
          ...body.content.sections.flatMap((s) => [s.title, s.body, ...(s.bullets || [])]),
        ].filter(Boolean);
        for (const text of texts) {
          expect(findBannedCustomerCopy(text)).toEqual([]);
          expect(validateCustomerCopy(text)).toBe(true);
        }
        expect(JSON.stringify(body.content)).not.toMatch(/Pat Resident|Southern Ag Copper/i);
      });
    },
    20000,
  );

  test('blocks commercial accounts, commercial scheduled rows, and cross-customer properties, never a bahia lawn', async () => {
    await withServer(async (baseUrl) => {
      mockAuthState.customer.property_type = 'commercial';
      const comRes = await fetch(`${baseUrl}/api/program-guides/pest_control`);
      expect(comRes.status).toBe(404);
      expect((await comRes.json()).reason).toBe('commercial_account');

      mockAuthState.customer.property_type = 'residential';
      setupDb({
        scheduledServices: [{
          service_type: 'Commercial Lawn Care',
          property_id: PROP_PRIMARY_ID,
          catalog_service_key: 'commercial_lawn',
          catalog_service_name: 'Commercial Lawn',
        }],
      });
      const comRowRes = await fetch(`${baseUrl}/api/program-guides/lawn_care`);
      expect(comRowRes.status).toBe(404);
      const allowedPestRes = await fetch(`${baseUrl}/api/program-guides/pest_control`);
      expect(allowedPestRes.status).toBe(200);
      const allowedMosquitoRes = await fetch(`${baseUrl}/api/program-guides/mosquito`);
      expect(allowedMosquitoRes.status).toBe(200);

      setupDb();
      const crossProp = await fetch(`${baseUrl}/api/program-guides/pest_control?propertyId=${PROP_OTHER_OWNER_ID}`);
      expect(crossProp.status).toBe(404);
      expect((await crossProp.json()).reason).toBe('property_not_found');

      mockAuthState.customer.lawn_type = 'Bahia';
      const bahiaRes = await fetch(`${baseUrl}/api/program-guides/lawn_care`);
      expect(bahiaRes.status).toBe(200);
      const guide = await bahiaRes.json();
      expect(guide.available).toBe(true);
      // `turf` is the record behind the guide, for every grass; no page draws it.
      const { turf: _turf, ...shown } = guide.content;
      expect(JSON.stringify(shown)).not.toMatch(/bahia|no (lawn )?program|Celsius|Blindside/i);
    });
  });

  test('uses accepted pest exterior-only preferences and resolved North Port rules without leaking across properties', async () => {
    const PROP_SECOND_ID = '44444444-4444-4444-8444-444444444444';
    setupDb({
      properties: [
        {
          id: PROP_PRIMARY_ID,
          customer_id: mockAuthState.customer.id,
          active: true,
          is_primary: true,
          property_type: 'residential',
          occupancy_type: 'owner_occupied',
          address_line1: '100 Pine Ave',
          city: 'North Port',
          state: 'FL',
          zip: '34286',
        },
        {
          id: PROP_SECOND_ID,
          customer_id: mockAuthState.customer.id,
          active: true,
          is_primary: false,
          property_type: 'residential',
          occupancy_type: 'owner_occupied',
          address_line1: '500 Oak St',
          city: 'North Port',
          state: 'FL',
          zip: '34286',
        },
      ],
      estimates: [{
        id: 'est-pest',
        property_id: PROP_PRIMARY_ID,
        status: 'accepted',
        service_interest: 'Pest Control',
        monthly_total: '52.00',
        estimate_data: { preferences: { interior_spray: false, exterior_sweep: true } },
      }],
      rule: NORTH_PORT_RULE,
    });

    const pest = await buildPortalProgramGuide({
      db,
      customer: mockAuthState.customer,
      serviceLine: 'pest_control',
      propertyId: PROP_PRIMARY_ID,
      now: new Date('2026-04-15T12:00:00Z'),
    });
    expect(pest.available).toBe(true);
    const serializedPest = JSON.stringify(pest.content);
    expect(serializedPest).toContain('Your plan is exterior-only');
    expect(serializedPest).not.toMatch(/please have an adult home/i);

    const secondPropertyPest = await buildPortalProgramGuide({
      db,
      customer: mockAuthState.customer,
      serviceLine: 'pest_control',
      propertyId: PROP_SECOND_ID,
      now: new Date('2026-04-15T12:00:00Z'),
    });
    expect(secondPropertyPest.available).toBe(true);
    expect(JSON.stringify(secondPropertyPest.content)).toContain('Your first visit treats the outside and the inside');
    expect(JSON.stringify(secondPropertyPest.content)).not.toContain('Your plan is exterior-only');

    const lawn = await buildPortalProgramGuide({
      db,
      customer: mockAuthState.customer,
      serviceLine: 'lawn_care',
      propertyId: PROP_PRIMARY_ID,
      now: new Date('2026-04-15T12:00:00Z'),
    });
    expect(lawn.available).toBe(true);
    expect(lawn.content.localRule.jurisdictionId).toBe('north_port_fl');
  });

  test('resolves county from the selected property address, whatever grass it or the customer records', async () => {
    const PROP_MANATEE_BAHIA = '55555555-5555-4555-8555-555555555555';
    const PROP_MANATEE_STAUG = '66666666-6666-4666-8666-666666666666';
    setupDb({
      properties: [
        {
          id: PROP_PRIMARY_ID,
          customer_id: mockAuthState.customer.id,
          active: true,
          is_primary: true,
          property_type: 'residential',
          occupancy_type: 'owner_occupied',
          address_line1: '100 Palm Way',
          city: 'Sarasota',
          state: 'FL',
          zip: '34240',
          lawn_type: 'St. Augustine',
        },
        {
          id: PROP_MANATEE_BAHIA,
          customer_id: mockAuthState.customer.id,
          active: true,
          is_primary: false,
          property_type: 'residential',
          occupancy_type: 'owner_occupied',
          address_line1: '200 Bay Rd',
          city: 'Parrish',
          state: 'FL',
          zip: '34219',
          lawn_type: 'Bahia',
        },
        {
          id: PROP_MANATEE_STAUG,
          customer_id: mockAuthState.customer.id,
          active: true,
          is_primary: false,
          property_type: 'residential',
          occupancy_type: 'owner_occupied',
          address_line1: '300 Creek Ct',
          city: 'Parrish',
          state: 'FL',
          zip: '34219',
          lawn_type: 'St. Augustine',
        },
      ],
      rule: {
        jurisdiction_id: 'manatee_county_fl',
        jurisdiction_name: 'Manatee County, FL',
        version: '2026-05-30',
        public_summary: 'Manatee summer fertilizer rules.',
        restricted_start_month: 6,
        restricted_start_day: 1,
        restricted_end_month: 9,
        restricted_end_day: 30,
      },
    });

    const capturedJurisdictions = [];
    const baseImpl = db.getMockImplementation();
    db.mockImplementation((table) => {
      const chain = baseImpl(table);
      if (table === 'jurisdiction_fertilizer_rules') {
        const origWhere = chain.where;
        chain.where = jest.fn((arg1, arg2) => {
          if (typeof arg1 === 'object' && arg1?.jurisdiction_id) {
            capturedJurisdictions.push(arg1.jurisdiction_id);
          }
          return origWhere(arg1, arg2);
        });
      }
      return chain;
    });

    const bahiaSecondary = await buildPortalProgramGuide({
      db,
      customer: mockAuthState.customer,
      serviceLine: 'lawn_care',
      propertyId: PROP_MANATEE_BAHIA,
    });
    expect(bahiaSecondary).toMatchObject({ available: true, content: { property: { turfType: null } } });

    mockAuthState.customer.lawn_type = 'Bahia';
    const stAugSecondary = await buildPortalProgramGuide({
      db,
      customer: mockAuthState.customer,
      serviceLine: 'lawn_care',
      propertyId: PROP_MANATEE_STAUG,
    });
    expect(stAugSecondary.available).toBe(true);
    expect(capturedJurisdictions).toContain('manatee_county_fl');
    expect(capturedJurisdictions).not.toContain('sarasota_county_fl');
  });
});
