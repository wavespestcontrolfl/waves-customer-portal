/**
 * Live admin API latency and SQL query-count instrumentation.
 *
 * Wraps /api/admin/* requests in an AsyncLocalStorage context so Knex query
 * events attribute every SQL round-trip to its originating HTTP request even
 * across concurrent traffic and pooled pg callbacks.
 *
 * Privacy & security contract:
 *   - Only authenticated requests (req.technicianId set by adminAuthenticate)
 *     that matched a real Express route (req.route) are recorded or receive a
 *     Server-Timing header.
 *   - Auth routes (/api/admin/auth/*) are excluded to avoid timing side-channels.
 *   - Route keys use Express templates (baseUrl + route.path), never raw URLs,
 *     query strings, customer IDs, phone numbers, or SQL text.
 *   - Bounded in-memory ring buffer (MAX_SAMPLES) and in-flight UID cap
 *     prevent unbounded memory growth.
 */
const { AsyncLocalStorage } = require('async_hooks');
const logger = require('../services/logger');

const MAX_SAMPLES = 2000;
const MAX_INFLIGHT_QUERIES = 4096;
const SLOW_REQUEST_MS = 300;
const SLOW_QUERY_COUNT = 25;
const AUTH_ROUTE_RE = /^\/(?:api\/)?admin\/auth(?:\/|$)/;
const INSTALLED_SYM = Symbol('wavesAdminTimingKnexInstalled');

const timingStorage = new AsyncLocalStorage();
const uidToStore = new Map();
const samples = [];
let startedAt = new Date().toISOString();

function round1(value) {
  return Math.round(value * 10) / 10;
}

function normalizeRoute(req) {
  const routePath = req?.route?.path;
  let suffix = '';
  if (typeof routePath === 'string') {
    suffix = routePath;
  } else if (Array.isArray(routePath) && typeof routePath[0] === 'string') {
    suffix = routePath[0];
  } else {
    return null;
  }
  const combined = `${req.baseUrl || ''}${suffix}`.replace(/\/+/g, '/');
  return combined.length > 1 ? combined.replace(/\/+$/, '') : combined || '/';
}

function shouldExposeTiming(req) {
  if (!req || !req.technicianId) return false;
  const route = normalizeRoute(req);
  if (!route || AUTH_ROUTE_RE.test(route)) return false;
  return true;
}

function formatServerTiming(totalMs, dbMs, queries) {
  return `total;dur=${round1(totalMs).toFixed(1)}, db;dur=${round1(dbMs).toFixed(1)};desc="queries=${queries}"`;
}

function headersObjectHasServerTiming(headersArg) {
  if (!headersArg || typeof headersArg !== 'object') return false;
  if (Array.isArray(headersArg)) {
    for (let i = 0; i < headersArg.length; i += 2) {
      if (String(headersArg[i] || '').toLowerCase() === 'server-timing') return true;
    }
    return false;
  }
  return Object.keys(headersArg).some((k) => k.toLowerCase() === 'server-timing');
}

function recordQueryStart(queryObj) {
  const store = timingStorage.getStore();
  if (!store || store.finalized) return;
  store.queryCount += 1;
  const uid = queryObj && queryObj.__knexQueryUid;
  if (!uid) return;
  if (uidToStore.size >= MAX_INFLIGHT_QUERIES) {
    const oldestKey = uidToStore.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = uidToStore.get(oldestKey);
      uidToStore.delete(oldestKey);
      oldest?.store?.uids?.delete(oldestKey);
    }
  }
  uidToStore.set(uid, { store, startNs: process.hrtime.bigint() });
  store.uids.add(uid);
}

function recordQueryEnd(queryObj) {
  const uid = queryObj && queryObj.__knexQueryUid;
  if (!uid) return;
  const entry = uidToStore.get(uid);
  if (!entry) return;
  uidToStore.delete(uid);
  entry.store.uids.delete(uid);
  const elapsedMs = Number(process.hrtime.bigint() - entry.startNs) / 1e6;
  if (Number.isFinite(elapsedMs) && elapsedMs >= 0) {
    entry.store.dbMs += elapsedMs;
  }
}

function installKnexTiming(knexInstance) {
  if (!knexInstance || typeof knexInstance.on !== 'function') return false;
  if (knexInstance[INSTALLED_SYM]) return false;
  knexInstance[INSTALLED_SYM] = true;
  knexInstance.on('query', recordQueryStart);
  knexInstance.on('query-response', (_response, queryObj) => recordQueryEnd(queryObj));
  knexInstance.on('query-error', (_error, queryObj) => recordQueryEnd(queryObj));
  return true;
}

function releaseInflightUids(store) {
  for (const uid of store.uids) {
    uidToStore.delete(uid);
  }
  store.uids.clear();
}

function pushSample(sample) {
  if (samples.length >= MAX_SAMPLES) {
    samples.shift();
  }
  samples.push(sample);
}

function adminTimingMiddleware(req, res, next) {
  const store = {
    startNs: process.hrtime.bigint(),
    queryCount: 0,
    dbMs: 0,
    uids: new Set(),
    finalized: false,
  };

  const origWriteHead = res.writeHead;
  res.writeHead = function wrappedWriteHead(...args) {
    try {
      const explicitHeaders = args.length >= 2 && typeof args[args.length - 1] === 'object'
        ? args[args.length - 1]
        : null;
      if (
        shouldExposeTiming(req)
        && !res.headersSent
        && !res.getHeader('Server-Timing')
        && !headersObjectHasServerTiming(explicitHeaders)
      ) {
        const totalMs = Number(process.hrtime.bigint() - store.startNs) / 1e6;
        res.setHeader('Server-Timing', formatServerTiming(totalMs, store.dbMs, store.queryCount));
      }
    } catch {
      // Never allow timing instrumentation to break an HTTP response.
    }
    return origWriteHead.apply(this, args);
  };

  const finalize = (completed) => {
    if (store.finalized) return;
    store.finalized = true;
    releaseInflightUids(store);
    if (!completed || !shouldExposeTiming(req)) return;
    const totalMs = round1(Number(process.hrtime.bigint() - store.startNs) / 1e6);
    const dbMs = round1(store.dbMs);
    const queries = store.queryCount;
    const route = normalizeRoute(req);
    const method = String(req.method || 'GET').toUpperCase();
    const status = res.statusCode;
    pushSample({ method, route, status, totalMs, dbMs, queries, at: Date.now() });
    if (totalMs >= SLOW_REQUEST_MS || queries >= SLOW_QUERY_COUNT) {
      logger.info('[admin-timing] slow request', {
        method, route, status, totalMs, dbMs, queries,
      });
    }
  };

  res.on('finish', () => finalize(true));
  res.on('close', () => finalize(false));

  return timingStorage.run(store, () => next());
}

function percentile(sortedValues, pct) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx];
}

function summarizeGroup(entry) {
  const totals = entry.totals.slice().sort((a, b) => a - b);
  const dbs = entry.dbs.slice().sort((a, b) => a - b);
  const count = entry.count;
  return {
    method: entry.method,
    route: entry.route,
    count,
    slowCount: entry.slowCount,
    p50Ms: round1(percentile(totals, 50)),
    p95Ms: round1(percentile(totals, 95)),
    maxMs: round1(totals[totals.length - 1] || 0),
    avgDbMs: round1(entry.dbSum / count),
    p95DbMs: round1(percentile(dbs, 95)),
    avgQueries: round1(entry.querySum / count),
    maxQueries: entry.maxQueries,
    impactMs: round1(entry.totalSum),
  };
}

const SORT_COMPARATORS = {
  impact: (a, b) => b.impactMs - a.impactMs || b.p95Ms - a.p95Ms,
  p95: (a, b) => b.p95Ms - a.p95Ms || b.impactMs - a.impactMs,
  queries: (a, b) => b.maxQueries - a.maxQueries || b.avgQueries - a.avgQueries,
  count: (a, b) => b.count - a.count || b.impactMs - a.impactMs,
};

function getTimingSummary({ sort = 'impact', limit = 50 } = {}) {
  const groups = Object.create(null);
  for (const s of samples) {
    const key = `${s.method} ${s.route}`;
    if (!groups[key]) {
      groups[key] = {
        method: s.method,
        route: s.route,
        count: 0,
        slowCount: 0,
        totalSum: 0,
        dbSum: 0,
        querySum: 0,
        maxQueries: 0,
        totals: [],
        dbs: [],
      };
    }
    const g = groups[key];
    g.count += 1;
    if (s.totalMs >= SLOW_REQUEST_MS || s.queries >= SLOW_QUERY_COUNT) g.slowCount += 1;
    g.totalSum += s.totalMs;
    g.dbSum += s.dbMs;
    g.querySum += s.queries;
    if (s.queries > g.maxQueries) g.maxQueries = s.queries;
    g.totals.push(s.totalMs);
    g.dbs.push(s.dbMs);
  }

  const sortKey = Object.prototype.hasOwnProperty.call(SORT_COMPARATORS, sort) ? sort : 'impact';
  const clampedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
  const routes = Object.values(groups)
    .map(summarizeGroup)
    .sort(SORT_COMPARATORS[sortKey])
    .slice(0, clampedLimit);

  return {
    startedAt,
    sampleCount: samples.length,
    maxSamples: MAX_SAMPLES,
    slowThresholdMs: SLOW_REQUEST_MS,
    slowQueryThreshold: SLOW_QUERY_COUNT,
    sort: sortKey,
    routes,
  };
}

function resetTimingsForTests() {
  samples.length = 0;
  uidToStore.clear();
  startedAt = new Date().toISOString();
}

module.exports = {
  adminTimingMiddleware,
  installKnexTiming,
  getTimingSummary,
  resetTimingsForTests,
  _internal: {
    MAX_SAMPLES,
    MAX_INFLIGHT_QUERIES,
    SLOW_REQUEST_MS,
    SLOW_QUERY_COUNT,
    normalizeRoute,
    formatServerTiming,
    uidToStore,
  },
};
