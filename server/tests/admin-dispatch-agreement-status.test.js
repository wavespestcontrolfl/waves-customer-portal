/**
 * GET /admin/dispatch/:serviceId/agreement-status — verifies dispatch loads
 * actual service property address fields so attested signed third-party
 * agreements are recognized for the matching property and NOT for other properties.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

let mockDbCurrent = null;
jest.mock('../models/db', () => {
  const defaultChain = () => {
    const chain = {};
    const methods = [
      'where', 'whereIn', 'whereNot', 'whereNull', 'whereNotNull', 'whereRaw', 'andWhere',
      'orWhere', 'join', 'leftJoin', 'select', 'orderBy', 'groupBy', 'limit',
      'offset', 'update', 'insert', 'del', 'onConflict', 'merge', 'ignore',
    ];
    for (const m of methods) chain[m] = () => chain;
    chain.first = async () => null;
    chain.returning = async () => [];
    chain.count = async () => [{ count: 0 }];
    chain.columnInfo = async () => ({});
    chain.then = (resolve) => Promise.resolve([]).then(resolve);
    chain.catch = () => chain;
    return chain;
  };
  const proxy = (...args) => (mockDbCurrent ? mockDbCurrent(...args) : defaultChain());
  proxy.transaction = () => Promise.resolve();
  proxy.raw = (sql) => ({ toString: () => sql });
  proxy.fn = { now: () => new Date() };
  proxy.schema = { hasTable: async () => true, hasColumn: async () => true };
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/job-costing', () => ({
  calculateJobCost: jest.fn(async () => ({})),
  resolveServiceRecord: jest.requireActual('../services/job-costing').resolveServiceRecord,
}));
jest.mock('../services/time-tracking', () => ({ adminEditEntry: jest.fn(async () => ({})) }));
jest.mock('../services/service-completion-profiles', () => ({
  ...jest.requireActual('../services/service-completion-profiles'),
  resolveCompletionProfileForScheduledService: jest.fn(async () => null),
}));

const router = require('../routes/admin-dispatch');

function invokeAgreementStatus(serviceId, actor = { techRole: 'admin', technicianId: 'admin-1' }) {
  const layer = router.stack.find((l) => l.route && l.route.path === '/:serviceId/agreement-status' && l.route.methods.get);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  return new Promise((resolve, reject) => {
    handler({ params: { serviceId }, query: {}, ...actor }, res, (err) => (err ? reject(err) : resolve(res)))
      .then(() => resolve(res))
      .catch(reject);
  });
}

describe('GET /admin/dispatch/:serviceId/agreement-status (third-party property scoping)', () => {
  afterEach(() => {
    mockDbCurrent = null;
  });

  test('loads visit property address joins and matches signed third-party agreements by property', async () => {
    const joinedTables = [];
    const selectedCols = [];
    let svcRow = {
      id: 'svc-1',
      customer_id: 'cust-1',
      technician_id: 'tech-1',
      service_type: 'Bora-Care Wood Treatment',
      service_key_snapshot: 'boracare',
      source_estimate_id: null,
      status: 'confirmed',
      scheduled_date: new Date().toISOString().slice(0, 10),
      property_id: 'prop-rental',
      service_address_line1: null,
      property_address_line1: '999 Rental Way',
      property_address_line2: '#2',
      property_city: 'Sarasota',
      property_state: 'FL',
      property_zip: '34236',
      customer_address_line1: '100 Homeowner Dr',
    };
    const contracts = [{
      id: 'tp-1',
      customer_id: 'cust-1',
      contract_type: 'document_template',
      title: 'Bora-Care Wood Treatment Agreement',
      status: 'signed',
      recipient_type: 'third_party',
      signing_authority_attested: true,
      document_template_key: 'service_agreement.boracare_wood_treatment',
      document_template_document_type: 'service_agreement',
      requires_signature_snapshot: true,
      document_variables_snapshot: {
        customer: { name: 'Pat Homeowner', address: '999 Rental Way, Apt 2, Sarasota, FL 34236' },
      },
      created_at: new Date().toISOString(),
    }];

    mockDbCurrent = (table) => {
      const chain = {
        leftJoin(t) {
          if (table === 'scheduled_services') joinedTables.push(t);
          return chain;
        },
        where() { return chain; },
        select() { return chain; },
        orderBy() { return chain; },
        limit: async () => (table === 'customer_contracts as cc' ? contracts : []),
        first: async (...cols) => {
          if (table === 'scheduled_services') {
            selectedCols.push(...cols);
            return svcRow;
          }
          return null;
        },
      };
      return chain;
    };

    const matchRes = await invokeAgreementStatus('svc-1');
    expect(matchRes.statusCode).toBe(200);
    expect(matchRes.body).toMatchObject({ status: 'ok', requiresAgreement: true, signedCount: 1 });
    expect(joinedTables).toEqual(['customer_properties as cp', 'customers as c']);
    expect(selectedCols).toEqual(expect.arrayContaining([
      'scheduled_services.property_id',
      'scheduled_services.service_address_line1',
      'cp.address_line1 as property_address_line1',
      'c.address_line1 as customer_address_line1',
    ]));

    // A visit for a different rental property on the same customer must NOT be satisfied.
    svcRow = {
      ...svcRow,
      id: 'svc-2',
      property_id: 'prop-other',
      property_address_line1: '500 Other Rd',
      property_city: 'Bradenton',
      property_state: 'FL',
      property_zip: '34205',
    };
    const otherRes = await invokeAgreementStatus('svc-2');
    expect(otherRes.statusCode).toBe(200);
    expect(otherRes.body).toMatchObject({ status: 'missing', requiresAgreement: true, signedCount: 0 });

    // Different unit at the same street address must NOT match, nor may an incomplete street fragment.
    svcRow = {
      ...svcRow,
      id: 'svc-3',
      property_id: 'prop-unit-3',
      property_address_line1: '999 Rental Way',
      property_address_line2: 'Apt 3',
      property_city: 'Sarasota',
      property_state: 'FL',
      property_zip: '34236',
    };
    const otherUnitRes = await invokeAgreementStatus('svc-3');
    expect(otherUnitRes.statusCode).toBe(200);
    expect(otherUnitRes.body).toMatchObject({ status: 'missing', requiresAgreement: true, signedCount: 0 });

    svcRow = {
      ...svcRow,
      id: 'svc-4',
      property_id: 'prop-partial',
      property_address_line1: '999 Rental',
      property_address_line2: null,
      property_city: 'Sarasota',
      property_state: 'FL',
      property_zip: '34236',
    };
    const partialRes = await invokeAgreementStatus('svc-4');
    expect(partialRes.statusCode).toBe(200);
    expect(partialRes.body).toMatchObject({ status: 'missing', requiresAgreement: true, signedCount: 0 });
  });
});
