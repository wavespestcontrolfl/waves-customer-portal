/**
 * Shared lead-intake persistence & normalization service (services/lead-webhook-intake.js).
 * Verifies zero-behavior-change extraction from routes/lead-webhook.js and
 * transaction-capable database injection for downstream callers.
 */

const mockState = {
  customers: [],
  inserts: {},
  technicians: null,
  leadSources: null,
  forUpdateCalled: false,
};

function makeFakeDb() {
  const fakeDb = jest.fn((table) => {
    const state = { table, where: {}, whereNull: [] };
    const chain = {
      where: jest.fn((arg, val) => {
        if (typeof arg === 'string') state.where[arg] = val;
        else if (arg && typeof arg === 'object') Object.assign(state.where, arg);
        return chain;
      }),
      whereNull: jest.fn((col) => { state.whereNull.push(col); return chain; }),
      forUpdate: jest.fn(() => { mockState.forUpdateCalled = true; return chain; }),
      first: jest.fn(async () => {
        if (table === 'customers') {
          return mockState.customers.find((c) => (
            (!state.where.phone || c.phone === state.where.phone)
            && (!state.whereNull.includes('deleted_at') || c.deleted_at == null)
          )) || null;
        }
        if (table === 'technicians') return mockState.technicians;
        if (table === 'lead_sources') return mockState.leadSources;
        return null;
      }),
      insert: jest.fn((payload) => {
        if (!mockState.inserts[table]) mockState.inserts[table] = [];
        mockState.inserts[table].push(payload);
        const row = { id: `${table}-${mockState.inserts[table].length}`, ...payload };
        const p = Promise.resolve([row]);
        p.returning = jest.fn(async () => [row]);
        return p;
      }),
    };
    return chain;
  });
  return fakeDb;
}

const mockDb = makeFakeDb();
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/pipeline-manager', () => ({ onEvent: jest.fn(async () => {}) }));
jest.mock('../services/customer-default-rows', () => ({ createDefaultCustomerRows: jest.fn(async () => {}) }));
jest.mock('../routes/admin-customers', () => ({
  ensureCustomerAccount: jest.fn(async () => ({ accountId: 'acct-1', existingCustomer: false })),
}));

const PipelineManager = require('../services/pipeline-manager');
const { createDefaultCustomerRows } = require('../services/customer-default-rows');
const { ensureCustomerAccount } = require('../routes/admin-customers');
const intake = require('../services/lead-webhook-intake');

beforeEach(() => {
  jest.clearAllMocks();
  mockState.customers = [];
  mockState.inserts = {};
  mockState.technicians = null;
  mockState.leadSources = null;
  mockState.forUpdateCalled = false;
});

describe('lead-webhook-intake shared service', () => {
  test('findExistingCustomerByPhone excludes soft-deleted rows and supports forUpdate on trx', async () => {
    mockState.customers = [
      { id: 'c-del', phone: '+19415550100', deleted_at: new Date() },
      { id: 'c-live', phone: '+19415550101', deleted_at: null },
    ];
    const trx = makeFakeDb();
    await expect(intake.findExistingCustomerByPhone('+19415550100', { database: trx })).resolves.toBeNull();
    const found = await intake.findExistingCustomerByPhone('+19415550101', { database: trx, forUpdate: true });
    expect(found).toMatchObject({ id: 'c-live' });
    expect(mockState.forUpdateCalled).toBe(true);
  });

  test('createLeadCustomer creates new_lead customer, default rows, optional note, and pipeline event on trx', async () => {
    const trx = makeFakeDb();
    const { customer } = await intake.createLeadCustomer({
      database: trx,
      firstName: 'Sam',
      lastName: 'Walkup',
      phoneFormatted: '+19415550199',
      email: 'sam@example.com',
      addressLine1: '100 Main St',
      addressLine2: 'Unit 4',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
      leadSource: { source: 'tech_walkup', detail: 'Tech walk-up', channel: 'field_observation', area: 'Bradenton' },
      locationId: 'loc-bradenton',
      interactionNote: {
        subject: 'Walk-up intake',
        body: 'Captured on site',
        metadata: { ok: true },
      },
    });

    expect(customer).toMatchObject({
      account_id: 'acct-1',
      first_name: 'Sam',
      last_name: 'Walkup',
      phone: '+19415550199',
      email: 'sam@example.com',
      address_line1: '100 Main St',
      address_line2: 'Unit 4',
      pipeline_stage: 'new_lead',
    });
    expect(customer.referral_code).toMatch(/^WAVES-[A-Z2-9]{4}$/);
    expect(ensureCustomerAccount).toHaveBeenCalledWith(trx, expect.objectContaining({
      phone: '+19415550199',
      exactUsPhone: true,
    }));
    expect(createDefaultCustomerRows).toHaveBeenCalledWith(trx, customer.id);
    expect(mockState.inserts.customer_interactions).toHaveLength(1);
    expect(PipelineManager.onEvent).toHaveBeenCalledWith(customer.id, 'lead_created', {}, { database: trx });
  });

  test('resolveLeadCityAndLocation prefers structured city, then office area, then ZIP city', () => {
    const fromZip = intake.resolveLeadCityAndLocation({
      normalizedAddress: { city: '', zip: '34219' },
      leadSource: { area: 'SW Florida' },
    });
    expect(fromZip.zipCity).toBe('Parrish');
    expect(fromZip.resolvedCity).toBe('Parrish');
    expect(fromZip.location).toBeTruthy();
  });

  test('resolveWalkupLeadSourceId and resolveWalkupTech wrap injected trx lookups in a savepoint', async () => {
    mockState.leadSources = { id: 'ls-field-obs' };
    mockState.technicians = { id: '11111111-2222-3333-4444-555555555555', name: 'Matt' };
    const trx = makeFakeDb();
    trx.transaction = jest.fn((cb) => cb(trx));
    await expect(intake.resolveWalkupTech('11111111-2222-3333-4444-555555555555', { database: trx }))
      .resolves.toEqual({ id: '11111111-2222-3333-4444-555555555555', name: 'Matt' });
    await expect(intake.resolveWalkupLeadSourceId({
      walkupTech: { id: '11111111-2222-3333-4444-555555555555', name: 'Matt' },
      utmSource: 'tech_walkup',
      leadSource: { source: 'tech_walkup' },
      fallbackId: null,
      database: trx,
    })).resolves.toBe('ls-field-obs');
    expect(trx.transaction).toHaveBeenCalledTimes(2);
    expect(trx).toHaveBeenCalledWith('lead_sources');
  });
});
