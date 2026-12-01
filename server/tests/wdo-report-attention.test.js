/**
 * WDO report attention sweep — exception-based bell for reports stalled
 * before send. Covers the pure helpers (item identity, prior-bell coverage,
 * summary copy), the gate short-circuit, and the ring/dedupe decision.
 */
jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  mock.schema = { hasColumn: jest.fn().mockResolvedValue(true) };
  return mock;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn().mockResolvedValue({}),
  adminBodyColumns: jest.fn((_category, body) => ({ body, detail: null })),
}));
jest.mock('../services/admin-alert-episodes', () => ({
  openAdminAlertKeys: jest.fn().mockResolvedValue([]),
  closeAdminAlertKeys: jest.fn().mockResolvedValue(0),
  closeAdminAlertIds: jest.fn().mockResolvedValue(0),
}));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn((_name, fn) => fn()) }));

const db = require('../models/db');
const NotificationService = require('../services/notification-service');
const episodes = require('../services/admin-alert-episodes');
const logger = require('../services/logger');
const { runWdoReportAttentionSweep, _private } = require('../services/wdo-report-attention');

function chain(overrides = {}) {
  return {
    where: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNotIn: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    whereNotNull: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    orWhere: jest.fn().mockReturnThis(),
    join: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockResolvedValue([]),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  NotificationService.notifyAdmin.mockResolvedValue({});
  episodes.openAdminAlertKeys.mockResolvedValue([]);
  episodes.closeAdminAlertKeys.mockResolvedValue(0);
  episodes.closeAdminAlertIds.mockResolvedValue(0);
});

describe('itemIds / summarize', () => {
  const items = {
    signedUnsent: [{ id: 'p1' }],
    stuckAppts: [{ id: 'a1' }, { id: 'a2' }],
    stuckHolds: [],
  };

  test('itemIds is stable and namespaced', () => {
    expect(_private.itemIds(items)).toEqual(['signed_unsent:p1', 'stuck_appt:a1', 'stuck_appt:a2']);
  });

  test('summarize names each flavor with counts', () => {
    const text = _private.summarize(items);
    expect(text).toContain('1 WDO report signed but never sent');
    expect(text).toContain('2 WDO inspections past date without a completed report');
    expect(text).not.toContain('not releasing');
  });
});

describe('findAttentionItems — reports marked sent another way', () => {
  test('the signed-unsent query excludes a report marked sent outside the portal and uses a 6-hour grace window', async () => {
    const projects = chain({ select: jest.fn().mockResolvedValue([]) });
    db.mockImplementation((table) => (table === 'projects' ? projects : chain()));
    await _private.findAttentionItems(new Date('2026-11-02T12:00:00Z'));
    expect(projects.whereNull).toHaveBeenCalledWith('sent_at');
    expect(projects.whereNull).toHaveBeenCalledWith('sent_outside_portal_at');
    expect(projects.whereNotNull).toHaveBeenCalledWith('wdo_signature');
    const cutoffCall = projects.whereRaw.mock.calls.find(([sql]) => String(sql).includes("wdo_signature->>'signed_at'"));
    expect(cutoffCall[1]).toEqual([new Date('2026-11-02T06:00:00.000Z')]);
  });
});

describe('findAttentionItems — held reports that nobody is releasing', () => {
  // Records every condition the stuck-hold query builds, nested groups included, as [method, ...args].
  function recorder(log, result) {
    const node = new Proxy({}, {
      get(_t, method) {
        if (method === 'then') return result ? (res, rej) => Promise.resolve(result).then(res, rej) : undefined;
        if (method === 'select') return jest.fn(async () => []);
        return (...args) => {
          log.push([method, ...args.map((a) => (typeof a === 'function' ? 'fn' : a))]);
          args.filter((a) => typeof a === 'function').forEach((fn) => fn(recorder(log)));
          return node;
        };
      },
    });
    return node;
  }

  test('the stuck-hold query picks every hold nobody is releasing', async () => {
    const log = [];
    db.mockImplementation((table) => (table === 'projects as p' ? recorder(log) : chain()));
    await _private.findAttentionItems(new Date('2026-11-02T12:00:00Z'));
    const has = (...entry) => log.some((l) => JSON.stringify(l) === JSON.stringify(entry));
    expect(has('leftJoin', 'invoices as i', 'i.id', 'p.invoice_id')).toBe(true);
    // failing over and over, invoice gone, or one that can no longer settle
    expect(has('where', 'p.report_hold_attempts', '>=', 5)).toBe(true);
    expect(has('orWhereNull', 'i.id')).toBe(true);
    expect(has('orWhereIn', 'i.status', ['void', 'refunded', 'canceled', 'cancelled', 'uncollectible', 'disputed'])).toBe(true);
    // an invoice still in draft a day later (the customer has nothing to pay)
    expect(has('where', 'i.status', 'draft')).toBe(true);
    expect(log.find((l) => l[0] === 'where' && l[1] === 'i.updated_at')[3]).toEqual(new Date('2026-11-01T12:00:00Z'));
    // an unpaid invoice that bills nothing
    expect(has('where', 'i.total', '<=', 0)).toBe(true);
    // a release stuck past the stale-claim recovery
    expect(has('where', 'p.report_hold_status', 'releasing')).toBe(true);
    expect(log.find((l) => l[1] === 'p.report_hold_locked_at')[3]).toEqual(new Date('2026-11-02T11:00:00Z'));
    // an invoice parked for review after an unknown-outcome email (a missed bell must not hide it)
    expect(has('where', 'i.status', 'scheduled')).toBe(true);
    expect(has('whereNull', 'i.scheduled_send_at')).toBe(true);
    expect(log.find((l) => l[1] === 'i.scheduled_send_error')[3]).toMatch(/^Recovered from stale sending claim.*%$/);
  });
});

describe('runWdoReportAttentionSweep', () => {
  test('clean lane → no bell', async () => {
    db.mockImplementation(() => chain());
    const r = await runWdoReportAttentionSweep();
    expect(r.clean).toBe(true);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('internal test customers (Adam Martinez, App Review demo, Shakedown Test) are excluded from all buckets', async () => {
    db.mockImplementation((table) => {
      if (table === 'projects') {
        return chain({
          select: jest.fn().mockResolvedValue([
            { id: 'p-adam', customer_id: 'c-adam', project_date: '2026-07-13', updated_at: '2026-07-16' },
            { id: 'p-demo', customer_id: '3274944a-f509-413c-9dee-a8b0cdb16493', project_date: '2026-07-14', updated_at: '2026-07-16' },
            { id: 'p-real', customer_id: 'c-real', project_date: '2026-07-15', updated_at: '2026-07-16' },
          ]),
        });
      }
      if (table === 'projects as dp') {
        return chain({
          select: jest.fn().mockResolvedValue([
            { id: 'd-shakedown', customer_id: 'c-shake', scheduled_service_id: null, project_date: '2026-07-15', created_at: '2026-07-15' },
          ]),
        });
      }
      if (table === 'customers') {
        return chain({
          select: jest.fn().mockResolvedValue([
            { id: 'c-adam', first_name: 'Adam', last_name: 'Martinez', email: 'test-internal@example.com', phone: '+19415550199' },
            { id: 'c-shake', first_name: 'Shakedown', last_name: 'Test', email: 't@example.com', phone: '+19415550100' },
            { id: 'c-real', first_name: 'Taylor', last_name: 'Brooks', email: 'taylor@example.com', phone: '+19415550101' },
          ]),
        });
      }
      if (table === 'notifications') return chain({ select: jest.fn().mockResolvedValue([]) });
      return chain();
    });
    const r = await runWdoReportAttentionSweep();
    expect(r.rang).toBe(true);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [, , , opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(opts.metadata.item_ids).toEqual(['signed_unsent:p-real']);
  });

  test('uncovered stall rings one bell with item metadata', async () => {
    db.mockImplementation((table) => {
      if (table === 'projects') {
        // First projects query = signedUnsent, second = stuckHolds. Return one
        // signed-unsent row on the whereNotNull('wdo_signature') variant only.
        return chain({
          whereNotNull: jest.fn().mockReturnThis(),
          select: jest.fn().mockImplementation(function selectImpl() {
            const wantsHolds = this.whereIn.mock.calls.length > 0;
            return Promise.resolve(wantsHolds ? [] : [{ id: 'p1', customer_id: 'c1', project_date: '2026-07-15', updated_at: '2026-07-17' }]);
          }),
        });
      }
      if (table === 'notifications') return chain({ select: jest.fn().mockResolvedValue([]) });
      return chain();
    });
    const r = await runWdoReportAttentionSweep();
    expect(r.rang).toBe(true);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, body, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(category).toBe('wdo_report_attention');
    expect(title).toContain('WDO');
    expect(body).toContain('signed but never sent');
    expect(opts.metadata.item_ids).toEqual(['signed_unsent:p1']);
  });

  test('already-covered items stay silent', async () => {
    db.mockImplementation((table) => {
      if (table === 'projects' || table === 'projects as p') {
        return chain({
          select: jest.fn().mockImplementation(function selectImpl() {
            const wantsHolds = this.whereIn.mock.calls.length > 0;
            return Promise.resolve(wantsHolds ? [] : [{ id: 'p1' }]);
          }),
        });
      }
      if (table === 'notifications') {
        return chain({
          select: jest.fn().mockResolvedValue([{ metadata: { item_ids: ['signed_unsent:p1'] } }]),
        });
      }
      return chain();
    });
    const r = await runWdoReportAttentionSweep();
    expect(r.deduped).toBe(true);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('a query failure fails the sweep loudly instead of reporting clean', async () => {
    db.mockImplementation((table) => {
      if (table === 'projects') {
        return chain({ select: jest.fn().mockRejectedValue(new Error('relation missing')) });
      }
      return chain();
    });
    await expect(runWdoReportAttentionSweep()).rejects.toThrow('relation missing');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('stuck-appt query allowlists active visit states', async () => {
    let apptChain;
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as ss') {
        apptChain = chain();
        return apptChain;
      }
      return chain();
    });
    await runWdoReportAttentionSweep();
    // Allowlist, not a terminal-state blocklist — rescheduled/skipped/any
    // future terminal status must never ring.
    expect(apptChain.whereIn).toHaveBeenCalledWith('ss.status', ['pending', 'confirmed', 'en_route', 'on_site']);
    // scheduled_date is an ET wall-clock DATE — the cutoff must be an ET
    // calendar-date string, never a JS Date instant.
    expect(apptChain.where).toHaveBeenCalledWith(
      'ss.scheduled_date',
      '<',
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    );
    // LEFT join — an inner join would drop legacy rows with null service_id
    // (their WDO-ness lives in the free-text service_type fallback).
    expect(apptChain.leftJoin).toHaveBeenCalledWith('services as s', 's.id', 'ss.service_id');
  });

  test('held pay-before-report drafts are excluded from signed-unsent', async () => {
    const projectsChains = [];
    db.mockImplementation((table) => {
      const c = chain();
      if (table === 'projects') projectsChains.push(c);
      return c;
    });
    const exclusionSql = async () => {
      projectsChains.length = 0;
      await _private.findAttentionItems(new Date('2026-11-02T12:00:00Z'));
      const sql = [];
      for (const [arg] of projectsChains[0].where.mock.calls) {
        if (typeof arg === 'function') arg({ whereRaw: (text) => sql.push(text) });
      }
      return sql;
    };
    // First projects query = signedUnsent: held/releasing rows are parked by
    // design (pay-before-report), not stalled — they must not ring here.
    expect(await exclusionSql()).toEqual([expect.stringContaining("NOT IN ('held', 'releasing')")]);
    // A database without the hold columns keeps the older check working: no exclusion, and no stuck-hold query.
    db.schema.hasColumn.mockResolvedValueOnce(false);
    const tables = [];
    db.mockImplementation((table) => { tables.push(table); const c = chain(); if (table === 'projects') projectsChains.push(c); return c; });
    expect(await exclusionSql()).toEqual([]);
    expect(tables).not.toContain('projects as p');
  });

  test('a failed bell insert fails the sweep instead of recording a ring', async () => {
    NotificationService.notifyAdmin.mockResolvedValue(null); // insert failed
    db.mockImplementation((table) => {
      if (table === 'projects' || table === 'projects as p') {
        return chain({
          select: jest.fn().mockImplementation(function selectImpl() {
            const wantsHolds = this.whereIn.mock.calls.length > 0;
            return Promise.resolve(wantsHolds ? [] : [{ id: 'p1' }]);
          }),
        });
      }
      if (table === 'notifications') return chain({ select: jest.fn().mockResolvedValue([]) });
      return chain();
    });
    await expect(runWdoReportAttentionSweep()).rejects.toThrow('bell not recorded');
  });
});

// Rings (owner 2026-11-05): the bell rings again under GATE_ADMIN_BELL_POLICY, a muted result is not a
// ring, a clean lane closes the sweep's own rows, and a standing row's count follows the set.
describe('runWdoReportAttentionSweep — rings', () => {
  const NOW = new Date('2026-11-06T12:00:00Z');
  const KEY = (...ids) => `wdo_report_attention:${ids.join('|').slice(0, 200)}`;

  // db fake: `signed` ids from projects, `priors` for the cover read, `standing` for the open-row read. Each
  // db('notifications') call is its own query; one that orders (standingRows) reads `standing`, the other `priors`.
  function setup({ signed = [], priors = [], standing = [], holds = [] } = {}) {
    const calls = { updates: [], whereRaw: [] };
    db.mockImplementation((table) => {
      // The projects queries: signed-unsent (no whereIn) and stuck holds (whereIn on project_type).
      if (table === 'projects' || table === 'projects as p') {
        return chain({
          select: jest.fn().mockImplementation(function selectImpl() {
            const wantsHolds = this.whereIn.mock.calls.length > 0;
            return Promise.resolve((wantsHolds ? holds : signed).map((id) => ({ id })));
          }),
        });
      }
      if (table !== 'notifications') return chain();
      let ordered = false;
      const q = {
        where: jest.fn(() => q),
        whereNull: jest.fn(() => q),
        whereRaw: jest.fn((sql) => { calls.whereRaw.push(sql); return q; }),
        orderBy: jest.fn(() => { ordered = true; return q; }),
        select: jest.fn(async () => (ordered ? standing : priors)),
        update: jest.fn(async (patch) => { calls.updates.push(patch); return 1; }),
      };
      return q;
    });
    return calls;
  }
  const standingRow = (id, ids) => ({ id, metadata: { dedupeKey: KEY(...ids), item_ids: ids } });

  beforeEach(() => {
  });

  test('the ring carries bellDefault; the rest of the call is what it was', async () => {
    setup({ signed: ['p1'] });
    const r = await runWdoReportAttentionSweep({ now: NOW });
    expect(r).toEqual({ ok: true, rang: true, items: 1 });
    const [category, title, body, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(category).toBe('wdo_report_attention');
    expect(title).toBe('WDO reports need attention');
    expect(body).toContain('1 WDO report signed but never sent');
    expect(opts).toEqual({
      link: '/admin/projects',
      bellDefault: true,
      metadata: { dedupeKey: KEY('signed_unsent:p1'), item_ids: ['signed_unsent:p1'], signed_unsent: ['p1'], stuck_appointments: [], stuck_holds: [] },
    });
  });

  test('a held report whose release keeps failing rings through the stuck-hold bucket', async () => {
    setup({ holds: ['h1'] });
    const r = await runWdoReportAttentionSweep({ now: NOW });
    expect(r).toEqual({ ok: true, rang: true, items: 1 });
    const [, , body, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(body).toContain('1 held report not releasing');
    expect(opts.metadata).toEqual(expect.objectContaining({ item_ids: ['stuck_hold:h1'], stuck_holds: ['h1'] }));
  });

  test('a muted result is not a ring (warn log, rang false, nothing closed)', async () => {
    setup({ signed: ['p1'], standing: [standingRow('n1', ['signed_unsent:p0'])] });
    NotificationService.notifyAdmin.mockResolvedValue({ id: null, suppressed: true, deduped: false });
    const r = await runWdoReportAttentionSweep({ now: NOW });
    expect(r).toEqual({ ok: true, rang: false, suppressed: true });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain('muted');
    expect(logger.info).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('a failed insert still fails the sweep', async () => {
    setup({ signed: ['p1'] });
    NotificationService.notifyAdmin.mockResolvedValue(null);
    await expect(runWdoReportAttentionSweep({ now: NOW })).rejects.toThrow('bell not recorded');
  });

  test('the cover read ignores rows the sweep closed', async () => {
    const calls = setup({ signed: ['p1'], priors: [{ metadata: { item_ids: ['signed_unsent:p1'] } }] });
    const r = await runWdoReportAttentionSweep({ now: NOW });
    expect(r).toEqual(expect.objectContaining({ deduped: true, items: 1 }));
    expect(calls.whereRaw.some((sql) => sql.includes("'autoCleared'"))).toBe(true);
  });

  test('lane clean: the sweep closes its own open rows with a plain resolution', async () => {
    setup();
    episodes.openAdminAlertKeys.mockResolvedValue([KEY('signed_unsent:p1'), KEY('signed_unsent:p1', 'signed_unsent:p2')]);
    episodes.closeAdminAlertKeys.mockResolvedValue(2);
    const r = await runWdoReportAttentionSweep({ now: NOW });
    expect(r).toEqual({ ok: true, clean: true, closed: 2 });
    expect(episodes.openAdminAlertKeys).toHaveBeenCalledWith(db, 'wdo_report_attention:');
    expect(episodes.closeAdminAlertKeys).toHaveBeenCalledWith(
      db,
      [KEY('signed_unsent:p1'), KEY('signed_unsent:p1', 'signed_unsent:p2')],
      'wdo_reports_clear',
      { now: NOW, resolution: 'All WDO reports are sent and no WDO inspection is waiting.' },
    );
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('lane clean, no open row: nothing to close', async () => {
    setup();
    expect(await runWdoReportAttentionSweep({ now: NOW })).toEqual({ ok: true, clean: true, closed: 0 });
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('the set shrank (one report marked sent another way): the open row is rewritten in place, quietly', async () => {
    const calls = setup({
      signed: ['p2'],
      priors: [{ metadata: { item_ids: ['signed_unsent:p1', 'signed_unsent:p2'] } }],
      standing: [standingRow('n1', ['signed_unsent:p1', 'signed_unsent:p2'])],
    });
    const r = await runWdoReportAttentionSweep({ now: NOW });
    expect(r).toEqual({ ok: true, deduped: true, items: 1, refreshed: 1, closed: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0].body).toContain('1 WDO report signed but never sent');
    expect(calls.updates[0].body).not.toContain('2 WDO');
    const [sql, [json]] = [calls.updates[0].metadata.sql, calls.updates[0].metadata.bindings];
    expect(sql).toContain("COALESCE(metadata, '{}'::jsonb) || ?::jsonb");
    expect(JSON.parse(json)).toEqual({
      dedupeKey: KEY('signed_unsent:p2'), item_ids: ['signed_unsent:p2'], signed_unsent: ['p2'], stuck_appointments: [], stuck_holds: [],
    });
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertIds).not.toHaveBeenCalled();
  });

  test('the same set is still open: nothing is rewritten or closed', async () => {
    const calls = setup({
      signed: ['p1'],
      priors: [{ metadata: { item_ids: ['signed_unsent:p1'] } }],
      standing: [standingRow('n1', ['signed_unsent:p1'])],
    });
    const r = await runWdoReportAttentionSweep({ now: NOW });
    expect(r).toEqual({ ok: true, deduped: true, items: 1, refreshed: 0, closed: 0 });
    expect(calls.updates).toEqual([]);
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertIds).not.toHaveBeenCalled();
  });

  test('a row with exactly the current set is open beside a stale one: the stale one is closed, not rewritten', async () => {
    const calls = setup({
      signed: ['p2'],
      priors: [{ metadata: { item_ids: ['signed_unsent:p2'] } }],
      standing: [standingRow('n2', ['signed_unsent:p2']), standingRow('n1', ['signed_unsent:p1', 'signed_unsent:p2'])],
    });
    const r = await runWdoReportAttentionSweep({ now: NOW });
    expect(r).toEqual(expect.objectContaining({ refreshed: 0, closed: 0 }));
    expect(calls.updates).toEqual([]);
    expect(episodes.closeAdminAlertIds).toHaveBeenCalledWith(
      db, ['n1'], 'wdo_superseded', { now: NOW, resolution: 'Replaced by a newer WDO alert.' },
    );
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('the set grew: it rings once, then the smaller row is closed as replaced', async () => {
    setup({
      signed: ['p1', 'p2'],
      priors: [{ metadata: { item_ids: ['signed_unsent:p1'] } }],
      standing: [standingRow('n1', ['signed_unsent:p1'])],
    });
    const r = await runWdoReportAttentionSweep({ now: NOW });
    expect(r).toEqual({ ok: true, rang: true, items: 2 });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(episodes.closeAdminAlertIds).toHaveBeenCalledWith(
      db, ['n1'], 'wdo_superseded', { now: NOW, resolution: 'Replaced by a newer WDO alert.' },
    );
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('an uncovered item with a muted ring leaves the open row alone', async () => {
    setup({ signed: ['p1', 'p2'], standing: [standingRow('n1', ['signed_unsent:p1'])] });
    NotificationService.notifyAdmin.mockResolvedValue({ id: null, suppressed: true });
    await runWdoReportAttentionSweep({ now: NOW });
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertIds).not.toHaveBeenCalled();
  });

  // The dedupeKey is cut at 200 characters, so two different long sets can share one key. Every close here is by
  // notification id (or, for a clean lane, closes every row under the prefix), never a key that one row of a different
  // set also carries.
  describe('item lists long enough that the dedupeKey is cut', () => {
    const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const manyIds = (count) => Array.from({ length: count }, (_v, i) => uuid(i + 1));
    const itemsOf = (projectIds) => projectIds.map((id) => `signed_unsent:${id}`).sort();
    // 7 ids of 50 characters each: past 200 characters, and the 7th id sorts last, so it is cut off the key.
    const OLD = manyIds(6);
    const NEW = manyIds(7);

    test('the test data does collide: both sets cut to the same dedupeKey', () => {
      expect(KEY(...itemsOf(OLD))).toBe(KEY(...itemsOf(NEW)));
      expect(itemsOf(OLD).join('|').length).toBeGreaterThan(200);
    });

    test('the set grew past the cut: the new row rings with no dedupeKey option, then the stale row is closed by id', async () => {
      setup({
        signed: NEW,
        priors: [{ metadata: { item_ids: itemsOf(OLD) } }],
        standing: [{ id: 'n-old', metadata: { dedupeKey: KEY(...itemsOf(OLD)), item_ids: itemsOf(OLD) } }],
      });
      const r = await runWdoReportAttentionSweep({ now: NOW });
      expect(r).toEqual({ ok: true, rang: true, items: 7 });
      const opts = NotificationService.notifyAdmin.mock.calls[0][3];
      // The key is metadata only: notifyAdmin's own dedupe (top-level dedupeKey) can never swallow the ring.
      expect(opts).not.toHaveProperty('dedupeKey');
      expect(opts.metadata.dedupeKey).toBe(KEY(...itemsOf(OLD)));
      expect(opts.metadata.item_ids).toEqual(itemsOf(NEW));
      expect(episodes.closeAdminAlertIds).toHaveBeenCalledTimes(1);
      expect(episodes.closeAdminAlertIds).toHaveBeenCalledWith(
        db, ['n-old'], 'wdo_superseded', { now: NOW, resolution: 'Replaced by a newer WDO alert.' },
      );
      expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    });

    test('a second sweep after that: only the new row is open, nothing is closed, rewritten or rung', async () => {
      const calls = setup({
        signed: NEW,
        priors: [{ metadata: { item_ids: itemsOf(NEW) } }],
        standing: [{ id: 'n-new', metadata: { dedupeKey: KEY(...itemsOf(NEW)), item_ids: itemsOf(NEW) } }],
      });
      const r = await runWdoReportAttentionSweep({ now: NOW });
      expect(r).toEqual({ ok: true, deduped: true, items: 7, refreshed: 0, closed: 0 });
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
      expect(calls.updates).toEqual([]);
      expect(episodes.closeAdminAlertIds).not.toHaveBeenCalledWith(db, expect.anything(), expect.anything(), expect.anything());
    });

    test('a stale row that shares the current key is still closed (by id), beside the current row', async () => {
      setup({
        signed: NEW,
        priors: [{ metadata: { item_ids: itemsOf(NEW) } }],
        standing: [
          { id: 'n-new', metadata: { dedupeKey: KEY(...itemsOf(NEW)), item_ids: itemsOf(NEW) } },
          { id: 'n-old', metadata: { dedupeKey: KEY(...itemsOf(OLD)), item_ids: itemsOf(OLD) } },
        ],
      });
      await runWdoReportAttentionSweep({ now: NOW });
      expect(episodes.closeAdminAlertIds).toHaveBeenCalledWith(
        db, ['n-old'], 'wdo_superseded', { now: NOW, resolution: 'Replaced by a newer WDO alert.' },
      );
      expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    });

    test('the set shrank past the cut: the open row is rewritten by id, no ring', async () => {
      const calls = setup({
        signed: OLD,
        priors: [{ metadata: { item_ids: itemsOf(NEW) } }],
        standing: [{ id: 'n-new', metadata: { dedupeKey: KEY(...itemsOf(NEW)), item_ids: itemsOf(NEW) } }],
      });
      const r = await runWdoReportAttentionSweep({ now: NOW });
      expect(r).toEqual({ ok: true, deduped: true, items: 6, refreshed: 1, closed: 0 });
      expect(calls.updates).toHaveLength(1);
      expect(JSON.parse(calls.updates[0].metadata.bindings[0]).item_ids).toEqual(itemsOf(OLD));
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    });

    test('clean lane: rows with colliding keys all close (one key, every row under it)', async () => {
      setup();
      // openAdminAlertKeys returns distinct keys: the two rows share one.
      episodes.openAdminAlertKeys.mockResolvedValue([KEY(...itemsOf(NEW))]);
      episodes.closeAdminAlertKeys.mockResolvedValue(2);
      const r = await runWdoReportAttentionSweep({ now: NOW });
      expect(r).toEqual({ ok: true, clean: true, closed: 2 });
      expect(episodes.closeAdminAlertKeys).toHaveBeenCalledWith(
        db, [KEY(...itemsOf(NEW))], 'wdo_reports_clear', expect.objectContaining({ now: NOW }),
      );
      expect(episodes.closeAdminAlertIds).not.toHaveBeenCalled();
    });
  });

  describe('unsignedDrafts (>24h unsigned drafts)', () => {
    test('includes unsigned_draft ids and summary while deduping projects whose visit is already in stuckAppts', async () => {
      const stuckAppt = { id: 'a1' };
      const projects = chain({ select: jest.fn().mockResolvedValue([]) });
      const draftProjects = chain({
        select: jest.fn().mockResolvedValue([
          { id: 'draft-keep', scheduled_service_id: 'a-other' },
          { id: 'draft-dup', scheduled_service_id: 'a1' },
        ]),
      });
      db.mockImplementation((table) => {
        if (table === 'projects as dp') return draftProjects;
        if (table === 'projects' || table === 'projects as p') return projects;
        if (table.startsWith('scheduled_services')) return chain({ select: jest.fn().mockResolvedValue([stuckAppt]) });
        return chain();
      });
      const items = await _private.findAttentionItems(new Date('2026-11-29T12:00:00Z'));
      expect(items.unsignedDrafts).toEqual([{ id: 'draft-keep', scheduled_service_id: 'a-other' }]);
      expect(_private.itemIds(items)).toEqual(['stuck_appt:a1', 'unsigned_draft:draft-keep']);
      expect(_private.summarize(items)).toContain('1 WDO report draft open over 24h without a licensee signature');
    });
  });
});
