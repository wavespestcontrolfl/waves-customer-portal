// GET /api/admin/report-archive — the staff list of past service reports.
// Auth and the database are doubles; the SQL itself was run against Postgres.
const mockAuth = jest.fn();
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => mockAuth(req, res, next),
  requireTechOrAdmin: (req, res, next) => (['admin', 'technician'].includes(req.techRole) ? next() : res.status(403).json({ error: 'Staff access required' })),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockRows = jest.fn();
const mockBuilder = {};
for (const method of ['join', 'leftJoin', 'where', 'whereNotNull', 'orderBy', 'limit', 'offset']) {
  mockBuilder[method] = jest.fn(() => mockBuilder);
}
mockBuilder.select = jest.fn(() => mockRows());
jest.mock('../models/db', () => Object.assign(jest.fn(() => mockBuilder), { raw: jest.fn((sql) => sql) }));
jest.mock('../services/list-search-sql', () => ({ applyListSearch: jest.fn((query) => query) }));

const express = require('express');
const { applyListSearch } = require('../services/list-search-sql');
const router = require('../routes/admin-report-archive');

async function get(query = '') {
  const app = express();
  app.use('/api/admin/report-archive', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/report-archive${query}`);
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const row = (n) => ({
  id: `r${n}`, service_date: new Date('2026-12-13T00:00:00Z'), service_type: 'Quarterly Pest Control Service',
  report_view_token: `token${n}`, first_name: 'Dana', last_name: 'Cole', company_name: null,
  address_line1: '12 Palm Way', city: 'Venice',
});

describe('admin report archive route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockImplementation((req, _res, next) => { req.techRole = 'technician'; req.technicianId = 't1'; next(); });
    mockRows.mockResolvedValue([row(1)]);
  });

  test('a technician gets every customer\'s reports, unscoped, with the report link', async () => {
    const res = await get('?search=dana');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      reports: [{
        id: 'r1', serviceDate: '2026-12-13', serviceType: 'Quarterly Pest Control Service',
        customerName: 'Dana Cole', address: '12 Palm Way, Venice', reportUrl: '/report/token1',
      }],
      hasMore: false,
    });
    expect(applyListSearch.mock.calls[0][1]).toBe('dana');
    expect(mockBuilder.where).toHaveBeenCalledWith('service_records.status', 'completed');
    expect(mockBuilder.whereNotNull).toHaveBeenCalledWith('service_records.report_view_token');
    expect(JSON.stringify(mockBuilder.where.mock.calls)).not.toContain('technician_id');
  });

  test('a caller who is not staff is refused before any query', async () => {
    mockAuth.mockImplementation((req, _res, next) => { req.techRole = 'customer'; next(); });
    expect((await get()).status).toBe(403);
    expect(mockBuilder.select).not.toHaveBeenCalled();
  });

  test('a full page reports that more exist and a bad offset starts at the top', async () => {
    mockRows.mockResolvedValue(Array.from({ length: 26 }, (_, n) => row(n)));
    const res = await get('?offset=abc');
    expect(res.body.reports).toHaveLength(25);
    expect(res.body.hasMore).toBe(true);
    expect(mockBuilder.offset).toHaveBeenCalledWith(0);
  });
});
