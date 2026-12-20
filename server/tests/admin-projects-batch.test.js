'use strict';

jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.raw = jest.fn((sql) => sql);
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.transaction = jest.fn(async (cb) => cb(mock));
  return mock;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technician = { id: 'admin-1', role: 'admin' };
    req.technicianId = 'admin-1';
    req.techRole = 'admin';
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/report-followup-appointment', () => ({
  findReportFollowupAppointment: jest.fn(async () => null),
}));
jest.mock('../services/project-completion', () => ({
  ...jest.requireActual('../services/project-completion'),
  buildProjectCloseoutPreview: jest.fn(async () => null),
}));
jest.mock('../services/service-report/report-data', () => ({
  resolveProjectReportPreviewFields: jest.fn(async () => ({
    applicatorFdacsId: 'JF123456', applicatorName: 'Adam Benetti', poisonControl: false,
  })),
}));

const db = require('../models/db');
const {
  loadBatchProjectReportPaths,
  projectReportPathForProject,
} = require('../services/project-report-links');
const projectsRouter = require('../routes/admin-projects');

function findGetHandler(path) {
  const layer = projectsRouter.stack.find((l) => l.route?.path === path && l.route.methods.get);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

describe('project-report-links batching and GET /api/admin/projects performance', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('loadBatchProjectReportPaths matches projectReportPathForProject parity across multi-report customers, drafts, invalid tokens, and DB failure with 1 flat query', async () => {
    const tok = (hex) => hex.repeat(32);
    const dbRows = [
      { id: 'p1', customer_id: 'c1' },
      { id: 'p2', customer_id: 'c1' },
      { id: 'p4', customer_id: 'c2' },
    ];
    let queryCount = 0;
    const fakeDb = jest.fn(() => {
      queryCount += 1;
      const state = { customerIds: null, singleCustomerId: null };
      const q = {
        where: jest.fn((cond) => { state.singleCustomerId = cond.customer_id; return q; }),
        whereIn: jest.fn((col, vals) => { if (col === 'customer_id') state.customerIds = vals; return q; }),
        whereNotNull: jest.fn(() => q),
        orderByRaw: jest.fn(() => q),
        orderBy: jest.fn(() => q),
        select: jest.fn(async () => {
          if (state.customerIds) return dbRows.filter((r) => state.customerIds.includes(r.customer_id));
          return dbRows.filter((r) => r.customer_id === state.singleCustomerId);
        }),
      };
      return q;
    });

    const projects = [
      { id: 'p1', customer_id: 'c1', first_name: 'Jane', last_name: 'Doe', report_token: tok('a') },
      { id: 'p2', customer_id: 'c1', first_name: 'Jane', last_name: 'Doe', report_token: tok('b') },
      // Draft project for c1 (not in sent/closed dbRows) -> sequence 3
      { id: 'p3', customer_id: 'c1', first_name: 'Jane', last_name: 'Doe', report_token: tok('c') },
      { id: 'p4', customer_id: 'c2', first_name: 'Bob', last_name: 'Smith', report_token: tok('d') },
      // Missing report_token -> excluded from map
      { id: 'p5', customer_id: 'c2', first_name: 'Bob', last_name: 'Smith', report_token: null },
      // Malformed non-32-hex token -> empty string parity
      { id: 'p6', customer_id: 'c2', first_name: 'Bob', last_name: 'Smith', report_token: 'short' },
    ];

    const batchMap = await loadBatchProjectReportPaths(fakeDb, projects);
    expect(queryCount).toBe(1);
    expect(batchMap.has('p5')).toBe(false);

    for (const p of projects.filter((x) => x.report_token)) {
      const single = await projectReportPathForProject(fakeDb, p, p);
      expect(batchMap.get(String(p.id))).toBe(single);
    }
    expect(batchMap.get('p1')).toBe(`/report/project/jane-doe-${'a'.repeat(12)}`);
    expect(batchMap.get('p2')).toBe(`/report/project/jane-doe-2-${'b'.repeat(12)}`);
    expect(batchMap.get('p3')).toBe(`/report/project/jane-doe-3-${'c'.repeat(12)}`);
    expect(batchMap.get('p6')).toBe('');

    // Empty / no-token inputs run zero DB queries.
    queryCount = 0;
    expect((await loadBatchProjectReportPaths(fakeDb, [])).size).toBe(0);
    expect((await loadBatchProjectReportPaths(fakeDb, [{ id: 'x', customer_id: 'c1', report_token: null }])).size).toBe(0);
    expect(queryCount).toBe(0);

    // Fail-soft on DB error matches projectReportSequence fallback (sequence 1).
    const brokenDb = jest.fn(() => {
      const q = {
        whereIn: () => q, whereNotNull: () => q, orderByRaw: () => q, orderBy: () => q,
        select: async () => { throw new Error('db down'); },
      };
      return q;
    });
    const fallbackMap = await loadBatchProjectReportPaths(brokenDb, [projects[1]]);
    expect(fallbackMap.get('p2')).toBe(`/report/project/jane-doe-${'b'.repeat(12)}`);
  });

  test('GET /api/admin/projects batches report sequences in 1 flat query for 12 rows and skips subqueries on empty results', async () => {
    const handler = findGetHandler('/');
    const invoke = async (query = {}) => {
      let body = null;
      let err = null;
      await handler(
        { query, params: {}, headers: {}, technician: { id: 'admin-1', role: 'admin' }, technicianId: 'admin-1', techRole: 'admin' },
        { status() { return this; }, json(p) { body = p; return this; } },
        (e) => { err = e; },
      );
      if (err) throw err;
      return body;
    };

    const callLog = [];
    const makeListQuery = (rows) => {
      const q = {
        columnInfo: jest.fn(async () => ({ id: {}, customer_id: {}, report_token: {}, wdo_signature: {} })),
        leftJoin: jest.fn(() => q),
        select: jest.fn(() => q),
        orderBy: jest.fn(() => q),
        orderByRaw: jest.fn(() => q),
        limit: jest.fn(() => q),
        offset: jest.fn(() => q),
        where: jest.fn(() => q),
        whereIn: jest.fn(() => q),
        whereNotNull: jest.fn(() => q),
        count: jest.fn(() => q),
        groupBy: jest.fn(() => q),
        then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
      };
      return q;
    };

    // Empty result: skips project_photos and sequence batch completely.
    db.mockImplementation((table) => {
      callLog.push(table);
      if (table === 'projects') return makeListQuery([]);
      if (table === 'projects as p') return makeListQuery([]);
      throw new Error(`Unexpected query on empty list: ${table}`);
    });
    expect(await invoke()).toEqual({ projects: [] });
    expect(callLog).toEqual(['projects', 'projects as p']);

    // 12 rows with report tokens: exactly 1 project_photos query + 1 batched projects sequence query.
    callLog.length = 0;
    const twelveRows = Array.from({ length: 12 }, (_, idx) => ({
      id: `proj-${idx + 1}`,
      customer_id: `cust-${(idx % 4) + 1}`,
      first_name: 'Sam',
      last_name: `Client${idx + 1}`,
      address_line1: `${idx + 1} Example Ave`,
      report_token: `${String(idx + 1).padStart(2, '0')}${'f'.repeat(30)}`,
      wdo_signed: idx % 2 === 0,
    }));
    const seqRows = twelveRows.map((r) => ({ id: r.id, customer_id: r.customer_id }));
    let seqQueries = 0;
    const listQuery = makeListQuery(twelveRows);
    db.mockImplementation((table) => {
      callLog.push(table);
      if (table === 'projects as p') return listQuery;
      if (table === 'project_photos') return makeListQuery([{ project_id: 'proj-1', n: '3' }]);
      if (table === 'projects') {
        const q = makeListQuery(seqRows);
        const origSelect = q.select;
        q.select = jest.fn((...args) => {
          seqQueries += 1;
          return origSelect(...args);
        });
        return q;
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const out = await invoke();
    expect(out.projects).toHaveLength(12);
    expect(seqQueries).toBe(1);
    expect(out.projects[0].photo_count).toBe(3);
    // The list's search finds a report by its street.
    expect(listQuery.select.mock.calls[0]).toContain('c.address_line1');
    expect(out.projects[0].address_line1).toBe('1 Example Ave');
    expect(out.projects[0].report_url).toBe(`/report/project/sam-client1-01${'f'.repeat(10)}`);
    expect(out.projects[4].report_url).toBe(`/report/project/sam-client5-2-05${'f'.repeat(10)}`);

    // The page asks for the next reports when one answer is full; the order is the same each time.
    expect(listQuery.offset).not.toHaveBeenCalled();
    await invoke({ limit: '500', offset: '500' });
    expect(listQuery.offset).toHaveBeenCalledWith(500);
    expect(listQuery.orderBy.mock.calls.slice(-2)).toEqual([['p.created_at', 'desc'], ['p.id']]);
    await invoke({ offset: 'abc' });
    await invoke({ offset: '-5' });
    expect(listQuery.offset).toHaveBeenCalledTimes(1);
  });
});
