const { EventEmitter } = require('events');
const express = require('express');

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const logger = require('../services/logger');
const {
  adminTimingMiddleware,
  installKnexTiming,
  getTimingSummary,
  resetTimingsForTests,
  _internal,
} = require('../middleware/admin-timing');

function fakeKnex() {
  const emitter = new EventEmitter();
  return emitter;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startApp(routesSetup) {
  const app = express();
  app.use('/api/admin', adminTimingMiddleware);
  routesSetup(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('adminTimingMiddleware', () => {
  beforeEach(() => {
    resetTimingsForTests();
    jest.clearAllMocks();
  });

  test('attaches Server-Timing and attributes concurrent queries accurately across async callbacks', async () => {
    const knex = fakeKnex();
    expect(installKnexTiming(knex)).toBe(true);
    // Idempotent installation does not double-count queries.
    expect(installKnexTiming(knex)).toBe(false);

    const srv = await startApp((app) => {
      const router = express.Router();
      router.use((req, _res, next) => {
        req.technicianId = 'admin-1';
        next();
      });
      router.get('/schedule', async (_req, res) => {
        for (let i = 0; i < 3; i += 1) {
          const uid = `sched-${i}`;
          knex.emit('query', { __knexQueryUid: uid });
          await sleep(5);
          // Fire response via unbound timer to simulate pooled pg socket callback.
          knex.emit('query-response', [], { __knexQueryUid: uid });
        }
        res.json({ ok: true });
      });
      router.get('/customers/:id', async (_req, res) => {
        const uid = 'cust-1';
        knex.emit('query', { __knexQueryUid: uid });
        await sleep(3);
        knex.emit('query-response', [], { __knexQueryUid: uid });
        res.json({ ok: true });
      });
      app.use('/api/admin', router);
    });

    try {
      const [r1, r2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/admin/schedule?date=2026-12-18`),
        fetch(`${srv.baseUrl}/api/admin/customers/11111111-1111-4111-8111-111111111111?search=Smith`),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);

      const h1 = r1.headers.get('server-timing');
      const h2 = r2.headers.get('server-timing');
      expect(h1).toMatch(/^total;dur=\d+\.\d, db;dur=\d+\.\d;desc="queries=3"$/);
      expect(h2).toMatch(/^total;dur=\d+\.\d, db;dur=\d+\.\d;desc="queries=1"$/);

      const summary = getTimingSummary({ sort: 'queries' });
      expect(summary.sampleCount).toBe(2);
      expect(summary.routes).toHaveLength(2);
      expect(summary.routes[0]).toMatchObject({
        method: 'GET',
        route: '/api/admin/schedule',
        count: 1,
        avgQueries: 3,
        maxQueries: 3,
      });
      expect(summary.routes[1]).toMatchObject({
        method: 'GET',
        route: '/api/admin/customers/:id',
        count: 1,
        avgQueries: 1,
        maxQueries: 1,
      });
      // No raw UUID or query string leaks into route keys.
      expect(JSON.stringify(summary)).not.toContain('11111111');
      expect(JSON.stringify(summary)).not.toContain('Smith');
      expect(_internal.uidToStore.size).toBe(0);
    } finally {
      await srv.close();
    }
  });

  test('omits Server-Timing and skips recording for unauthenticated, 404, and /api/admin/auth routes', async () => {
    const knex = fakeKnex();
    installKnexTiming(knex);

    const srv = await startApp((app) => {
      app.get('/api/admin/private', (_req, res) => {
        res.status(401).json({ error: 'Admin authentication required' });
      });
      const authRouter = express.Router();
      authRouter.post('/login', (req, res) => {
        req.technicianId = 'admin-1';
        knex.emit('query', { __knexQueryUid: 'auth-q1' });
        knex.emit('query-response', [], { __knexQueryUid: 'auth-q1' });
        res.json({ ok: true });
      });
      app.use('/api/admin/auth', authRouter);
    });

    try {
      const r401 = await fetch(`${srv.baseUrl}/api/admin/private`);
      expect(r401.status).toBe(401);
      expect(r401.headers.get('server-timing')).toBeNull();

      const r404 = await fetch(`${srv.baseUrl}/api/admin/does-not-exist/secret-customer-name`);
      expect(r404.status).toBe(404);
      expect(r404.headers.get('server-timing')).toBeNull();

      const rAuth = await fetch(`${srv.baseUrl}/api/admin/auth/login`, { method: 'POST' });
      expect(rAuth.status).toBe(200);
      expect(rAuth.headers.get('server-timing')).toBeNull();

      const summary = getTimingSummary();
      expect(summary.sampleCount).toBe(0);
      expect(summary.routes).toEqual([]);
      expect(logger.info).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });

  test('logs slow requests by query-count threshold and cleans up errored/lingering query UIDs', async () => {
    const knex = fakeKnex();
    installKnexTiming(knex);

    const srv = await startApp((app) => {
      app.get('/api/admin/heavy', (req, res) => {
        req.technicianId = 'admin-1';
        for (let i = 0; i < _internal.SLOW_QUERY_COUNT; i += 1) {
          const uid = `heavy-${i}`;
          knex.emit('query', { __knexQueryUid: uid });
          if (i === 0) {
            knex.emit('query-error', new Error('boom'), { __knexQueryUid: uid });
          } else if (i > 1) {
            knex.emit('query-response', [], { __knexQueryUid: uid });
          }
          // Leave heavy-1 dangling to verify finish releases leaked UIDs.
        }
        res.json({ ok: true });
      });
    });

    try {
      const res = await fetch(`${srv.baseUrl}/api/admin/heavy?customerName=SecretPerson`);
      expect(res.status).toBe(200);
      expect(_internal.uidToStore.size).toBe(0);

      expect(logger.info).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(
        '[admin-timing] slow request',
        expect.objectContaining({
          method: 'GET',
          route: '/api/admin/heavy',
          status: 200,
          queries: _internal.SLOW_QUERY_COUNT,
          longestStallMs: expect.any(Number),
        }),
      );
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain('SecretPerson');

      const summary = getTimingSummary();
      expect(summary.routes[0].slowCount).toBe(1);
      expect(summary.routes[0].maxQueries).toBe(_internal.SLOW_QUERY_COUNT);
    } finally {
      await srv.close();
    }
  });

  test('bounds ring buffer to MAX_SAMPLES and supports sort options', async () => {
    const srv = await startApp((app) => {
      app.get('/api/admin/ping', (req, res) => {
        req.technicianId = 'admin-1';
        res.json({ ok: true });
      });
    });

    try {
      const res = await fetch(`${srv.baseUrl}/api/admin/ping`);
      expect(res.status).toBe(200);
      for (const sort of ['impact', 'p95', 'queries', 'count', 'invalid-fallback']) {
        const s = getTimingSummary({ sort, limit: 10 });
        expect(s.maxSamples).toBe(_internal.MAX_SAMPLES);
        expect(s.routes).toHaveLength(1);
      }
    } finally {
      await srv.close();
    }
  });

  test('ignores detached post-finish queries without leaking UIDs', async () => {
    const knex = fakeKnex();
    installKnexTiming(knex);
    let postFinish;
    const srv = await startApp((app) => {
      app.get('/api/admin/detached', (req, res) => {
        req.technicianId = 'admin-1';
        res.on('finish', () => {
          postFinish = setTimeout(() => {
            knex.emit('query', { __knexQueryUid: 'detached-after-finish' });
          }, 5);
        });
        res.json({ ok: true });
      });
    });

    try {
      const res = await fetch(`${srv.baseUrl}/api/admin/detached`);
      expect(res.status).toBe(200);
      await sleep(25);
      expect(_internal.uidToStore.size).toBe(0);
      expect(getTimingSummary().routes[0].maxQueries).toBe(0);
    } finally {
      if (postFinish) clearTimeout(postFinish);
      await srv.close();
    }
  });

  test('scrubs parameterized router mount IDs from baseUrl in summaries and slow logs', async () => {
    const knex = fakeKnex();
    installKnexTiming(knex);

    const srv = await startApp((app) => {
      const areasRouter = express.Router({ mergeParams: true });
      areasRouter.get('/', (req, res) => {
        req.technicianId = 'admin-1';
        for (let i = 0; i < _internal.SLOW_QUERY_COUNT; i += 1) {
          const uid = `mount-${i}`;
          knex.emit('query', { __knexQueryUid: uid });
          knex.emit('query-response', [], { __knexQueryUid: uid });
        }
        res.json({ ok: true });
      });
      app.use('/api/admin/customers/:customerId/properties/:propertyId/areas', areasRouter);
    });

    try {
      const custId = '11111111-1111-4111-8111-111111111111';
      const propId = '22222222-2222-4222-8222-222222222222';
      const res = await fetch(`${srv.baseUrl}/api/admin/customers/${custId}/properties/${propId}/areas`);
      expect(res.status).toBe(200);

      const summary = getTimingSummary();
      expect(summary.routes).toHaveLength(1);
      expect(summary.routes[0].route).toBe('/api/admin/customers/:customerId/properties/:propertyId/areas');
      expect(JSON.stringify(summary)).not.toContain(custId);
      expect(JSON.stringify(summary)).not.toContain(propId);
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain(custId);
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain(propId);
    } finally {
      await srv.close();
    }
  });

  test('excludes mixed-case auth paths, forwarded auth errors, authenticated 404s, and wildcard catch-alls', async () => {
    const knex = fakeKnex();
    installKnexTiming(knex);

    const srv = await startApp((app) => {
      const authRouter = express.Router();
      authRouter.get('/me', (req, res) => {
        req.technicianId = 'admin-1';
        res.json({ ok: true });
      });
      authRouter.get('/boom', (req, _res, next) => {
        req.technicianId = 'admin-1';
        next(new Error('auth-boom'));
      });
      app.use('/api/admin/auth', authRouter);

      app.get('/api/admin/items/:id', (req, res) => {
        req.technicianId = 'admin-1';
        res.status(404).json({ error: 'Not found' });
      });
      app.get('/api/admin/*', (req, res) => {
        req.technicianId = 'admin-1';
        res.status(200).json({ fallback: true });
      });
      app.use((err, _req, res, _next) => {
        res.status(500).json({ error: err.message });
      });
    });

    try {
      const rMixedAuth = await fetch(`${srv.baseUrl}/api/admin/AUTH/me`);
      expect(rMixedAuth.status).toBe(200);
      expect(rMixedAuth.headers.get('server-timing')).toBeNull();

      const rAuthErr = await fetch(`${srv.baseUrl}/api/admin/auth/boom`);
      expect(rAuthErr.status).toBe(500);
      expect(rAuthErr.headers.get('server-timing')).toBeNull();

      const rAuth404 = await fetch(`${srv.baseUrl}/api/admin/items/12345`);
      expect(rAuth404.status).toBe(404);
      expect(rAuth404.headers.get('server-timing')).toBeNull();

      const rWildcard = await fetch(`${srv.baseUrl}/api/admin/unmatched/secret-slug`);
      expect(rWildcard.status).toBe(200);
      expect(rWildcard.headers.get('server-timing')).toBeNull();

      expect(getTimingSummary().sampleCount).toBe(0);
    } finally {
      await srv.close();
    }
  });

  test('preserves mounted router path when next(err) unwinds to app error handler', async () => {
    const srv = await startApp((app) => {
      const customersRouter = express.Router();
      customersRouter.get('/', (req, _res, next) => {
        req.technicianId = 'admin-1';
        next(new Error('customers-boom'));
      });
      const invoicesRouter = express.Router();
      invoicesRouter.get('/', (req, _res, next) => {
        req.technicianId = 'admin-1';
        next(new Error('invoices-boom'));
      });
      const docsRouter = express.Router({ mergeParams: true });
      docsRouter.get('/', (req, _res, next) => {
        req.technicianId = 'admin-1';
        next(new Error('docs-boom'));
      });

      app.use('/api/admin/customers', customersRouter);
      app.use('/api/admin/invoices', invoicesRouter);
      app.use('/api/admin/customers/:customerId/documents', docsRouter);
      app.use((err, _req, res, _next) => {
        res.status(500).json({ error: err.message });
      });
    });

    try {
      const custId = '33333333-3333-4333-8333-333333333333';
      const [r1, r2, r3] = await Promise.all([
        fetch(`${srv.baseUrl}/api/admin/customers`),
        fetch(`${srv.baseUrl}/api/admin/invoices`),
        fetch(`${srv.baseUrl}/api/admin/customers/${custId}/documents`),
      ]);
      expect(r1.status).toBe(500);
      expect(r2.status).toBe(500);
      expect(r3.status).toBe(500);
      expect(r1.headers.get('server-timing')).toMatch(/^total;dur=/);

      const routes = getTimingSummary().routes.map((r) => r.route).sort();
      expect(routes).toEqual([
        '/api/admin/customers',
        '/api/admin/customers/:customerId/documents',
        '/api/admin/invoices',
      ]);
      expect(JSON.stringify(getTimingSummary())).not.toContain(custId);
    } finally {
      await srv.close();
    }
  });
});
