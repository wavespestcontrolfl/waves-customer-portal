// The Compliance page's per-customer Limits readout and its dashboard number (services/compliance.js),
// on a mocked db: no table is read.
//  - a seasonal ban is judged for every place that covers the customer, the way the planning check and the
//    nitrogen list judge it (North Port ahead of its county, both counties of a shared ZIP);
//  - a rule the page has no evaluator for reads "not_evaluated", never "ok";
//  - the dashboard counts, and lists, the products some lawn has used up to its cap or one short of it.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const ComplianceService = require('../services/compliance');

function chain({ rows = [], first } = {}) {
  const q = {};
  for (const m of ['where', 'whereIn', 'whereRaw', 'whereNull', 'whereNotNull', 'select', 'orderBy', 'limit', 'offset', 'leftJoin', 'count', 'countDistinct', 'distinct']) {
    q[m] = jest.fn(() => q);
  }
  q.first = jest.fn(async () => first);
  q.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
  return q;
}

const ban = (jurisdiction, start, end) => ({
  id: `ban-${jurisdiction}`, product_id: null, match_type: 'nitrogen', match_value: null, limit_type: 'seasonal_blackout',
  limit_value: null, severity: 'hard_block', jurisdiction, season_start: start, season_end: end, description: 'Fixture ordinance',
});

// getProductLimits reads, in order: the customer, this year's applications, the limit rows.
async function limitsFor(customer, limitRows, applications = []) {
  db.mockReturnValueOnce(chain({ first: { id: 'cust-1', first_name: 'Alex', last_name: 'Sample', ...customer } }))
    .mockReturnValueOnce(chain({ rows: applications }))
    .mockReturnValueOnce(chain({ rows: limitRows }));
  const out = await ComplianceService.getProductLimits('cust-1');
  return Object.fromEntries(out.limits.map((limit) => [limit.limitId, limit]));
}

beforeEach(() => { db.mockReset(); db.raw = jest.fn(async () => ({ rows: [] })); });
afterEach(() => { jest.useRealTimers(); });

describe('per-customer Limits readout', () => {
  test('North Port: the city ban is in force in April, two months before the county ban', async () => {
    jest.useFakeTimers({ now: new Date('2026-04-15T16:00:00Z') });
    const limits = await limitsFor({ zip: '34287', city: 'North Port' }, [
      ban('north_port', '2026-04-01', '2026-09-30'), ban('sarasota_county', '2026-06-01', '2026-09-30'),
    ]);
    expect(limits['ban-north_port'].status).toBe('blackout_active');
    expect(limits['ban-sarasota_county'].status).toBe('ok');
  });

  test('a ZIP shared by two counties is covered by both counties\' bans; another county\'s ban stays ok', async () => {
    jest.useFakeTimers({ now: new Date('2026-07-15T16:00:00Z') });
    const limits = await limitsFor({ zip: '34243', city: 'Sarasota' }, [
      ban('manatee_county', '2026-06-01', '2026-09-30'), ban('sarasota_county', '2026-06-01', '2026-09-30'), ban('charlotte_county', '2026-06-01', '2026-09-30'),
    ]);
    expect(limits['ban-manatee_county'].status).toBe('blackout_active');
    expect(limits['ban-sarasota_county'].status).toBe('blackout_active');
    expect(limits['ban-charlotte_county'].status).toBe('ok');
  });

  test('a rule with no evaluator on this page reads not_evaluated with no usage figure', async () => {
    const limits = await limitsFor({ zip: '34231' }, [
      { id: 'rotation', product_id: null, match_type: 'moa_group', match_value: '3A', limit_type: 'moa_rotation_max', limit_value: 2, severity: 'warning', description: 'Fixture rotation rule' },
      { id: 'stored-rate', product_id: 'prod-1', product_name: 'Sample Fertilizer', match_type: 'product', limit_type: 'annual_max_rate', limit_value: 4, limit_unit: 'lb N per 1,000 sq ft', severity: 'warning', description: 'Fixture yearly rate' },
    ], [{ product_id: 'prod-1', moa_group: '3A', application_date: '2026-03-01' }]);
    expect(limits.rotation).toMatchObject({ status: 'not_evaluated', currentUsage: null });
    expect(limits['stored-rate']).toMatchObject({ status: 'not_evaluated', currentUsage: null });
  });

  test('each row names its product and unit, and a yearly count still warns one short of the cap', async () => {
    const limits = await limitsFor({ zip: '34231' }, [
      { id: 'count', product_id: 'prod-2', product_name: 'Sample Herbicide', match_type: 'product', limit_type: 'annual_max_apps', limit_value: 2, limit_unit: 'applications', severity: 'hard_block', description: 'Fixture cap' },
    ], [{ product_id: 'prod-2', application_date: '2026-03-01', property_id: 'lawn-a' }]);
    expect(limits.count).toMatchObject({
      productName: 'Sample Herbicide', limitUnit: 'applications', rollingYear: false, limitValue: 2, currentUsage: 1, status: 'warning',
    });
  });
});

describe('dashboard warnings', () => {
  const cap = (id, name, value) => ({ id: `cap-${id}`, product_id: id, product_name: name, match_type: 'product', limit_type: 'annual_max_apps', limit_value: value, severity: 'hard_block' });

  test('counts and lists the products at or one short of their cap on some lawn; a product never applied is left out', async () => {
    db.mockReturnValueOnce(chain({ rows: [{ count: '12' }] }))   // applications this year
      .mockReturnValueOnce(chain({ rows: [{ count: '4' }] }))    // products used
      .mockReturnValueOnce(chain({ rows: [{ count: '0' }] }))    // restricted use
      .mockReturnValueOnce(chain({ rows: [cap('once', 'Once A Year', 1), cap('twice', 'Twice A Year', 2), cap('full', 'At The Cap', 2), cap('roomy', 'Plenty Left', 3)] }))
      .mockReturnValueOnce(chain({ rows: [{ id: 'cust-9', first_name: 'Alex', last_name: 'Sample' }] })) // names of the customers behind the warnings
      .mockReturnValueOnce(chain({ rows: [] }))                  // technicians with a license
      .mockReturnValueOnce(chain({ rows: [{ id: 'app-1', application_date: '2026-12-01', product_name_snapshot: 'Custom Mix', product_name: null, sp_product_name: null, first_name: 'Alex', last_name: 'Sample', tech_name: 'Field Tech' }] }));
    // The busiest lawn of each capped product, as the one grouped query answers ("once" has no application).
    db.raw = jest.fn(async () => ({ rows: [
      { product_id: 'twice', busiest: 1, customer_id: 'cust-9', customers: 4 }, { product_id: 'full', busiest: 2, customer_id: 'cust-9', customers: 1 },
      { product_id: 'roomy', busiest: 1, customer_id: 'cust-8', customers: 2 },
    ] }));

    const dashboard = await ComplianceService.getDashboard();

    expect(dashboard.warningCount).toBe(2);
    // Each row names one customer at that count and how many share it.
    expect(dashboard.warnings).toEqual([
      { productId: 'full', productName: 'At The Cap', applied: 2, cap: 2, rollingYear: false, customerId: 'cust-9', customerName: 'Alex Sample', customerCount: 1 },
      { productId: 'twice', productName: 'Twice A Year', applied: 1, cap: 2, rollingYear: false, customerId: 'cust-9', customerName: 'Alex Sample', customerCount: 4 },
    ]);
    // The recent list reads the name frozen on the row, so a custom product is not blank.
    expect(dashboard.recentApplications[0]).toMatchObject({ product: 'Custom Mix', customer: 'Alex Sample' });
  });
});
