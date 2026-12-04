// loadDigestRows: the pinned set (unread ACT/[Review], unresolved FIX) is
// fetched WITHOUT the time window so it can never be truncated out by the
// windowed query's ORDER BY + LIMIT, and the two sets merge by id.

const mockCalls = [];
function builder(rows) {
  const q = { _rows: rows, _ops: [] };
  for (const m of ['select', 'where', 'orWhere', 'andWhere', 'whereNull', 'andWhereRaw', 'whereRaw', 'orWhereRaw', 'orderBy', 'orderByRaw', 'limit']) {
    q[m] = jest.fn((...args) => {
      q._ops.push([m, ...args.map((a) => (typeof a === 'function' ? 'fn' : a))]);
      // knex grouped clauses: invoke the callback with the same builder so nested clauses are recorded too
      if (typeof args[0] === 'function') args[0](q);
      return q;
    });
  }
  q.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
  return q;
}
const mockQueue = [];
jest.mock('../models/db', () => {
  const fn = jest.fn(() => { const b = mockQueue.shift(); mockCalls.push(b); return b; });
  fn.raw = jest.fn((sql) => ({ raw: sql }));
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { _private } = require('../services/agent-activity');

test('pinned rows are loaded without the window, merged with windowed rows, deduped by id', async () => {
  const old = { id: 'old-fix', title: 'FIX: ancient', created_at: '2026-06-01T00:00:00Z', read_at: '2026-06-02T00:00:00Z', metadata: { opsKey: 'k', source: 'ops-crons' } };
  const both = { id: 'both', title: 'ACT: today', created_at: '2026-09-11T00:00:00Z', read_at: null, metadata: null };
  const recent = { id: 'recent-fyi', title: 'FYI: x', created_at: '2026-09-11T01:00:00Z', read_at: null, metadata: null };
  const pinned = builder([old, both]);
  const windowed = builder([both, recent]);
  mockQueue.push(pinned, windowed);
  const db = require('../models/db');
  const rows = await _private.loadDigestRows(db, new Date('2026-09-10T00:00:00Z'));
  expect(rows.map((r) => r.id)).toEqual(['old-fix', 'both', 'recent-fyi']);
  // pinned query: no created_at window, but the resolved marker + limit
  const pinnedOps = pinned._ops.map((o) => o[0] + (o[1] === 'created_at' ? ':created_at' : ''));
  expect(pinnedOps).not.toContain('where:created_at');
  expect(pinned._ops.some((o) => o[0] === 'limit')).toBe(true);
  // windowed query: created_at >= since
  expect(windowed._ops.some((o) => o[0] === 'where' && o[1] === 'created_at' && o[2] === '>=')).toBe(true);
});

test('every digest select (pinned, windowed, focus) carries the shared content-version expression AS version', async () => {
  const { NOTIFICATION_VERSION_SQL } = require('../services/notification-service')._private;
  const pinned = builder([]); const windowed = builder([]); const focused = builder([]);
  mockQueue.push(pinned, windowed, focused);
  const db = require('../models/db');
  await _private.loadDigestRows(db, new Date('2026-09-10T00:00:00Z'), 'some-id');
  for (const q of [pinned, windowed, focused]) {
    const select = q._ops.find((o) => o[0] === 'select');
    expect(select).toEqual(expect.arrayContaining([{ raw: `${NOTIFICATION_VERSION_SQL} AS version` }]));
  }
});

test('every digest select (pinned, windowed, focus) leaves out a digest in Claude\'s queue, so a sent digest is listed once', async () => {
  const pinned = builder([]); const windowed = builder([]); const focused = builder([]);
  mockQueue.push(pinned, windowed, focused);
  const db = require('../models/db');
  await _private.loadDigestRows(db, new Date('2026-09-10T00:00:00Z'), 'some-id');
  for (const q of [pinned, windowed, focused]) {
    expect(q._ops).toContainEqual(['whereRaw', "COALESCE(metadata->>'claudeQueue', '') = ''"]);
  }
});

test('the pinned predicate keeps unresolved FIX rows only when something can resolve them (source ops-crons or fallOff), else the read-or-window rule; cleared rows re-enter via resolvedAt', () => {
  const pinned = builder([]); const windowed = builder([]);
  mockQueue.push(pinned, windowed);
  const db = require('../models/db');
  return _private.loadDigestRows(db, new Date('2026-09-10T00:00:00Z')).then(() => {
    // The nested builders share the same mock object, so every raw clause lands in pinned._ops.
    const raws = pinned._ops.filter((o) => o[0] === 'whereRaw' || o[0] === 'andWhereRaw' || o[0] === 'orWhereRaw').map((o) => o[1]);
    expect(raws).toEqual(expect.arrayContaining([
      "COALESCE(metadata->>'resolved', '') <> 'true'",
      "metadata->>'source' = 'ops-crons'",
      "metadata->>'fallOff' = 'true'", // the in-process senders that call retireIfClean stamp this
    ]));
    expect(pinned._ops.filter((o) => o[0] === 'whereNull' && o[1] === 'read_at').length).toBe(1); // legacy FIX rule only: an opened ACT/[Review] stays pinned until done (read is not done)
    // the windowed query admits rows resolved inside the window
    expect(windowed._ops.some((o) => o[0] === 'orWhereRaw' && /resolvedAt/.test(String(o[1])))).toBe(true);
  });
});

// The far double-booking list (auto-dispatch D1) is an FYI ops digest its
// sender refreshes in place (created_at never moves) and retires on a clean
// run (fall-off): it stays pinned while it stands, whatever its kind, or the
// window would drop it a day after it first appeared (Codex #6478 r2 P2).
test('an unresolved fall-off row of any kind is pinned, not only a FIX row', () => {
  const pinned = builder([]); const windowed = builder([]);
  mockQueue.push(pinned, windowed);
  const db = require('../models/db');
  return _private.loadDigestRows(db, new Date('2026-09-10T00:00:00Z')).then(() => {
    const ops = pinned._ops.map((o) => `${o[0]} ${o[1]}`);
    const i = ops.findIndex((op, k) => op === "whereRaw COALESCE(metadata->>'resolved', '') <> 'true'"
      && ops[k + 1] === "andWhereRaw metadata->>'fallOff' = 'true'");
    expect(i).toBeGreaterThan(-1);
    // Its own OR branch: the clause right before it is a fresh orWhere, not the FIX clause's AND.
    expect(ops[i - 1]).toBe('orWhere fn');
  });
});

// Admin-alerts-brevity scope (2026-09-28): the bell's ?focus=<id> deep link
// (server/routes/admin-agents.js -> agent-activity.js) must reach a row
// that is READ and OLDER than the window — already dropped from the pinned
// set (read ACT/REVIEW rows only pin while unread) and from the windowed
// set (its created_at is outside `since`). loadDigestRows loads that one
// row by id, unconditionally, and merges it via the existing dedupe-by-id.
test('a focus id loads that ONE row by id, whatever its read state or age, and merges it in', async () => {
  const old = { id: 'old-read-act', title: 'Estimates — 3 promised quotes not sent', created_at: '2026-01-01T00:00:00Z', read_at: '2026-01-02T00:00:00Z', metadata: { kind: 'ACT' } };
  const recent = { id: 'recent', title: 'FYI: x', created_at: '2026-09-11T01:00:00Z', read_at: null, metadata: null };
  const pinned = builder([]); // old-read-act is read -> not pinned
  const windowed = builder([recent]); // old-read-act is outside the window -> not windowed
  const focused = builder([old]);
  mockQueue.push(pinned, windowed, focused);
  const db = require('../models/db');
  const rows = await _private.loadDigestRows(db, new Date('2026-09-10T00:00:00Z'), 'old-read-act');
  expect(rows.map((r) => r.id)).toEqual(['recent', 'old-read-act']);
  // The focused query scopes to this exact id, no window/read-state filter.
  expect(focused._ops.some((o) => o[0] === 'where' && o[1] === 'id' && o[2] === 'old-read-act')).toBe(true);
});

test('no focus id: no third query is issued at all', async () => {
  const pinned = builder([]); const windowed = builder([]);
  mockQueue.push(pinned, windowed);
  const db = require('../models/db');
  const before = mockCalls.length;
  await _private.loadDigestRows(db, new Date('2026-09-10T00:00:00Z'), null);
  expect(mockCalls.length - before).toBe(2); // only pinned + windowed, no focused query
});

// Admin-alerts-brevity scope (2026-09-28): new rows carry metadata.kind and
// no title prefix — the pinned query's ACT/REVIEW and FIX predicates must
// check metadata.kind FIRST, falling back to the legacy title regex only
// when metadata.kind is absent (a pre-scope row).
test("the pinned predicate checks metadata->>'kind' first, falling back to the legacy title regex only when kind is absent", () => {
  const pinned = builder([]); const windowed = builder([]);
  mockQueue.push(pinned, windowed);
  const db = require('../models/db');
  return _private.loadDigestRows(db, new Date('2026-09-10T00:00:00Z')).then(() => {
    const raws = pinned._ops.filter((o) => o[0] === 'whereRaw' || o[0] === 'andWhereRaw' || o[0] === 'orWhereRaw').map((o) => String(o[1]));
    const actOrReview = raws.find((sql) => sql.includes("kind' IN ('ACT', 'REVIEW')"));
    expect(actOrReview).toBeDefined();
    expect(actOrReview).toContain("metadata->>'kind' IS NULL AND title ~* '^(ACT:|\\[Review\\])'");
    const isFix = raws.find((sql) => sql.includes("kind' = 'FIX'"));
    expect(isFix).toBeDefined();
    expect(isFix).toContain("metadata->>'kind' IS NULL AND title ~* '^FIX:'");
  });
});

test('loadActivityFeedRows enforces ownerOnly for non-owner logins and keeps bid-kit overflow visible', async () => {
  const windowed = builder([{ id: 'act-fyi-1', category: 'inventory', title: 'Receipt agent logged a purchase', metadata: { feed: 'activity', severity: 'fyi' } }]);
  mockQueue.push(windowed);
  const db = require('../models/db');
  const rows = await _private.loadActivityFeedRows(db, new Date('2026-12-02T00:00:00Z'), null, false);
  expect(rows.map((r) => r.id)).toEqual(['act-fyi-1']);
  expect(windowed._ops).toContainEqual(['whereRaw', 'category <> ?', ['ops_digest']]);
  expect(windowed._ops).toContainEqual(['whereRaw', "COALESCE(metadata->>'claudeQueue', '') = ''"]);
  expect(windowed._ops).toContainEqual(['whereRaw', "metadata->>'feed' = 'activity'"]);
  expect(windowed._ops).toContainEqual(['whereRaw', "(COALESCE(metadata->>'quiet', '') <> 'true' OR COALESCE(metadata->>'dedupeKey', '') LIKE 'bid-kit:expiry-overflow:%')"]);
  expect(windowed._ops).toContainEqual(['whereRaw', "COALESCE(metadata->>'ownerOnly', '') <> 'true'"]);

  const ownerWindowed = builder([]);
  mockQueue.push(ownerWindowed);
  await _private.loadActivityFeedRows(db, new Date('2026-12-02T00:00:00Z'), null, true);
  expect(ownerWindowed._ops).not.toContainEqual(['whereRaw', "COALESCE(metadata->>'ownerOnly', '') <> 'true'"]);
});
