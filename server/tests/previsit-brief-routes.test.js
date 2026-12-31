/**
 * Visit-brief read + regenerate routes (routes/admin-schedule.js):
 *  - GET /:id/visit-brief returns the stored brief TYPED; /:id/wdo-brief is
 *    a behavior-identical alias; tech-ownership scoping preserved (404 on
 *    an unowned visit).
 *  - POST /:id/regenerate-brief routes by brief type: WDO visits replay
 *    the tagger hook (unchanged behavior); others regenerate the visit
 *    brief ONLY when GATE_PREVISIT_BRIEF is on — 409 and no side effects
 *    otherwise.
 */
jest.mock('../models/db', () => {
  const dbFn = jest.fn();
  dbFn.transaction = jest.fn();
  dbFn.fn = { now: () => 'NOW' };
  return dbFn;
});
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  // Role switchable per request so the tech-scoping path is testable.
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = 'tech-1';
    req.techRole = req.headers['x-test-role'] || 'admin';
    return next();
  },
  // Mirrors production: technician tokens are refused outright.
  requireAdmin: (req, res, next) => (
    req.headers['x-test-role'] === 'technician'
      ? res.status(403).json({ error: 'Admin access required' })
      : next()
  ),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
const mockOnServiceScheduled = jest.fn(async () => {});
jest.mock('../services/appointment-tagger', () => ({
  classifyAppointmentType: (serviceType) => (
    /wdo|wood destroying/i.test(String(serviceType || ''))
      ? { tag: 'wdo_inspection', label: 'WDO Inspection' }
      : { tag: 'pest_general', label: 'Pest Control' }
  ),
  onServiceScheduled: (...args) => mockOnServiceScheduled(...args),
}));
const mockGateEnabled = jest.fn(() => false);
const mockGenerateVisitBrief = jest.fn(async () => ({ generated: true }));
const mockFactsGateEnabled = jest.fn(() => false);
const mockDeterministicVisitFacts = jest.fn(async () => ({
  access: { codes: { propertyGate: '4482' } },
  last_visit: { date: '2026-08-01', type: 'Pest Control Service', products: [{ name: 'Talstar P' }] },
}));
jest.mock('../services/previsit-brief', () => ({
  briefGateEnabled: (...args) => mockGateEnabled(...args),
  visitFactsGateEnabled: (...args) => mockFactsGateEnabled(...args),
  deterministicVisitFacts: (...args) => mockDeterministicVisitFacts(...args),
  generateVisitBrief: (...args) => mockGenerateVisitBrief(...args),
  // Mirrors the production predicate's contract (missing stamps fail
  // closed; date checked before service); the real ET calendar-day
  // comparison is unit-tested in previsit-brief.test.js — fixtures here
  // use plain date strings.
  briefStaleReason: (brief, svc) => {
    if (!brief || !brief.for_date || brief.for_date !== String(svc.scheduled_date)) return 'date_moved';
    if (!brief.for_service || brief.for_service !== String(svc.service_type || '')) return 'service_changed';
    return null;
  },
  WDO_BRIEF_TYPE: 'wdo_inspection',
  VISIT_BRIEF_TYPE: 'visit_brief_v1',
}));

// "About this home" rides every answer once the visit has a customer; its own routes test (home-note-routes.test.js) pins that.
// Here the answers stay exactly the brief's own.
jest.mock('../services/home-note', () => ({
  ...jest.requireActual('../services/home-note'),
  readHomeNote: async () => ({ status: 200, note: null, editable: false }),
}));

// GATE_AWAY_WATCH: the window reader is unit-tested in away-watch.test.js; here only its answer for this visit.
const mockAwayWatchCardLines = jest.fn(async () => null);
jest.mock('../services/away-watch', () => ({
  ...jest.requireActual('../services/away-watch'),
  awayWatchCardLines: (...args) => mockAwayWatchCardLines(...args),
}));

const mockVisitPrice = jest.fn();
jest.mock('../services/visit-price', () => ({ visitPrice: (...args) => mockVisitPrice(...args) }));

const express = require('express');
const db = require('../models/db');
const router = require('../routes/admin-schedule');

function stubTables(rows, { ownsVisit = true, recheckOwns = null, movedTo = null, propertyNow } = {}) {
  db.mockImplementation((table) => {
    const q = {};
    q.where = jest.fn((...args) => {
      if (args[0] === 'scheduled_services.scheduled_date') q.dateBound = args[1];
      if (args[0] === 'scheduled_services.property_id') q.propertyBound = args[1];
      return q;
    });
    q.whereNull = jest.fn((column) => { if (column === 'scheduled_services.property_id') q.propertyBound = null; return q; });
    q.whereNotIn = jest.fn(() => q);
    q.whereNot = jest.fn(() => q);
    q.modify = jest.fn((cb) => { cb(q); return q; });
    // The tech-ownership probe selects exactly 'scheduled_services.id' and
    // the atomic ownership-scoped reads select 'scheduled_services.*' —
    // both honor ownsVisit so a test can present a visit that EXISTS but
    // is not the tech's. Plain column lists are unscoped data reads.
    // recheckOwns (default: follow ownsVisit) drives ONLY the
    // 'scheduled_services.id' probe — the visit-brief facts path re-runs
    // it AFTER computing facts, so a test can simulate a reassignment
    // landing between the atomic fetch and the facts response.
    q.first = jest.fn(async (...cols) => {
      // movedTo: the visit's date changed mid-request; a recheck bound to the date read at the start no longer finds it.
      if (cols[0] === 'scheduled_services.id' && movedTo && q.dateBound && q.dateBound !== movedTo) return undefined;
      // propertyNow: the visit's property changed mid-request (undefined = not simulated); a recheck bound to the property read at the start no longer finds it.
      if (cols[0] === 'scheduled_services.id' && propertyNow !== undefined && q.propertyBound !== undefined && q.propertyBound !== propertyNow) return undefined;
      if (cols[0] === 'scheduled_services.id') return (recheckOwns ?? ownsVisit) ? { id: 'svc-1' } : undefined;
      if (cols[0] === 'scheduled_services.*') return ownsVisit ? rows[table] : undefined;
      return rows[table];
    });
    return q;
  });
}

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/admin/schedule', router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const VISIT_BRIEF_ROW = {
  id: 'svc-1',
  service_type: 'Pest Control Service',
  scheduled_date: '2026-08-13',
  pre_service_brief: JSON.stringify({ version: 'visit_brief_v1', for_date: '2026-08-13', for_service: 'Pest Control Service', priorities: ['Check garage'] }),
  pre_service_brief_type: 'visit_brief_v1',
  pre_service_brief_generated_at: '2026-08-13T09:15:00.000Z',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGateEnabled.mockReturnValue(false);
  mockFactsGateEnabled.mockReturnValue(false);
  mockDeterministicVisitFacts.mockResolvedValue({
    access: { codes: { propertyGate: '4482' } },
    last_visit: { date: '2026-08-01', type: 'Pest Control Service', products: [{ name: 'Talstar P' }] },
  });
  mockGenerateVisitBrief.mockResolvedValue({ generated: true });
});

describe('GET /:id/visit-brief?price=1', () => {
  const read = async (path = '?price=1', headers = {}) => {
    let body;
    await withServer(async (base) => { body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief${path}`, { headers })).json(); });
    return body;
  };
  const PRICE = { name: 'Pest Control Service', amount: '$117', rows: [], groups: [] };
  beforeEach(() => { mockVisitPrice.mockReset().mockResolvedValue(PRICE); stubTables({ scheduled_services: VISIT_BRIEF_ROW }); });

  test('carries the price for the office and the assigned technician, and only when asked', async () => {
    expect((await read()).price).toEqual(PRICE);
    expect((await read('?price=1', { 'x-test-role': 'technician' })).price).toEqual(PRICE);
    expect(await read('')).not.toHaveProperty('price');
  });

  test('a visit that went to another technician meanwhile answers with no price', async () => {
    stubTables({ scheduled_services: VISIT_BRIEF_ROW }, { recheckOwns: false });
    expect(await read('?price=1', { 'x-test-role': 'technician' })).not.toHaveProperty('price');
  });

  test('a price that cannot be read never breaks the Brief', async () => {
    mockVisitPrice.mockRejectedValue(new Error('down'));
    expect(await read()).toMatchObject({ brief: null });
  });
});

describe('GET /:id/visit-brief (+ /wdo-brief alias)', () => {
  test('returns the stored brief typed on both paths (gate on)', async () => {
    mockGateEnabled.mockReturnValue(true);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    await withServer(async (base) => {
      for (const path of ['visit-brief', 'wdo-brief']) {
        const res = await fetch(`${base}/admin/schedule/svc-1/${path}`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.type).toBe('visit_brief_v1');
        expect(body.brief.priorities).toEqual(['Check garage']);
        expect(body.generatedAt).toBe('2026-08-13T09:15:00.000Z');
      }
    });
  });

  test('gate OFF withdraws a cached generic visit brief (kill switch outranks persisted state)', async () => {
    mockGateEnabled.mockReturnValue(false);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    await withServer(async (base) => {
      for (const path of ['visit-brief', 'wdo-brief']) {
        const res = await fetch(`${base}/admin/schedule/svc-1/${path}`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.brief).toBeNull();
        // Nothing about the withheld brief leaks.
        expect(body.type).toBeUndefined();
        expect(body.generatedAt).toBeUndefined();
      }
    });
  });

  test('gate OFF still serves the legacy WDO brief exactly as before', async () => {
    mockGateEnabled.mockReturnValue(false);
    stubTables({
      scheduled_services: {
        ...VISIT_BRIEF_ROW,
        pre_service_brief: JSON.stringify({ risk_score: 'High' }),
        pre_service_brief_type: 'wdo_inspection',
      },
    });
    await withServer(async (base) => {
      for (const path of ['visit-brief', 'wdo-brief']) {
        const res = await fetch(`${base}/admin/schedule/svc-1/${path}`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.brief).toEqual({ risk_score: 'High' });
        expect(body.type).toBe('wdo_inspection');
      }
    });
  });

  test('gate OFF still serves an untyped legacy brief (only this lane\'s type is withdrawn)', async () => {
    mockGateEnabled.mockReturnValue(false);
    stubTables({
      scheduled_services: {
        ...VISIT_BRIEF_ROW,
        pre_service_brief: JSON.stringify({ note: 'pre-lane brief' }),
        pre_service_brief_type: null,
      },
    });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`);
      expect(res.status).toBe(200);
      expect((await res.json()).brief).toEqual({ note: 'pre-lane brief' });
    });
  });

  test('a date-moved brief is withdrawn on read (stale: date_moved), not served', async () => {
    mockGateEnabled.mockReturnValue(true);
    // Visit rescheduled off the brief's day — the stored guidance
    // (old day's protocol-window products) must not reach the tech.
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, scheduled_date: '2026-08-15' } });
    await withServer(async (base) => {
      for (const path of ['visit-brief', 'wdo-brief']) {
        const res = await fetch(`${base}/admin/schedule/svc-1/${path}`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.brief).toBeNull();
        expect(body.stale).toBe('date_moved');
        expect(body.type).toBeUndefined();
      }
    });
  });

  test('a service-changed brief is withdrawn on read (stale: service_changed) — direct writers bypass update-details', async () => {
    mockGateEnabled.mockReturnValue(true);
    // e.g. estimate acceptance rewrote service_type directly: the stored
    // pest guidance must not stand in for the lawn visit's protocol
    // window.
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, service_type: 'Lawn Care Service' } });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.brief).toBeNull();
      expect(body.stale).toBe('service_changed');
    });
  });

  test('a visit brief without a for_date stamp fails closed on read', async () => {
    mockGateEnabled.mockReturnValue(true);
    stubTables({
      scheduled_services: {
        ...VISIT_BRIEF_ROW,
        pre_service_brief: JSON.stringify({ version: 'visit_brief_v1', priorities: ['Check garage'] }),
      },
    });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`);
      expect(res.status).toBe(200);
      expect((await res.json()).brief).toBeNull();
    });
  });

  test('date staleness never touches the legacy WDO brief', async () => {
    mockGateEnabled.mockReturnValue(true);
    stubTables({
      scheduled_services: {
        ...VISIT_BRIEF_ROW,
        scheduled_date: '2026-08-15',
        pre_service_brief: JSON.stringify({ risk_score: 'High' }),
        pre_service_brief_type: 'wdo_inspection',
      },
    });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`);
      expect(res.status).toBe(200);
      expect((await res.json()).brief).toEqual({ risk_score: 'High' });
    });
  });

  test('Away Watch: a member away on the visit day gets the job card lines on the brief, after the ownership recheck', async () => {
    const AWAY = { lines: ['Away Watch: member away until 2026-09-30. Take 3 photos of the outside of the home from the ground and note standing water.'] };
    mockAwayWatchCardLines.mockResolvedValue(AWAY);
    process.env.GATE_AWAY_WATCH = 'true';
    try {
      stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, customer_id: 'cust-1', pre_service_brief: null, pre_service_brief_type: null } });
      await withServer(async (base) => {
        const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
        expect(body).toEqual({ brief: null, awayWatch: AWAY });
        expect(mockAwayWatchCardLines).toHaveBeenCalledWith(db, 'svc-1');
      });
      // A served brief carries them too.
      mockGateEnabled.mockReturnValue(true);
      stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, customer_id: 'cust-1' } });
      await withServer(async (base) => {
        const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
        expect(body.awayWatch).toEqual(AWAY);
        expect(body.brief).toBeTruthy();
      });
      // Reassigned between the fetch and the lines: the former technician gets nothing at all, not the away window
      // and not the served brief either (the same withhold-everything rule as the facts block).
      stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, customer_id: 'cust-1' } }, { ownsVisit: true, recheckOwns: false });
      await withServer(async (base) => {
        const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
        expect(body).toEqual({ brief: null });
      });
      // A read failure omits the key, never the brief.
      mockAwayWatchCardLines.mockRejectedValue(new Error('db down'));
      stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, customer_id: 'cust-1', pre_service_brief: null, pre_service_brief_type: null } });
      await withServer(async (base) => {
        const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ brief: null, incomplete: true });
      });
    } finally { delete process.env.GATE_AWAY_WATCH; mockAwayWatchCardLines.mockReset(); mockAwayWatchCardLines.mockResolvedValue(null); }
  });

  // Most visits have no away window: the lookup answering nothing (or failing) still ran after the facts block's
  // recheck, so a reassignment during it withholds the served brief and its facts too (Codex r3 P2 on #7321).
  test.each([
    ['no lines', () => mockAwayWatchCardLines.mockResolvedValue(null)],
    ['a lookup failure', () => mockAwayWatchCardLines.mockRejectedValue(new Error('db down'))],
  ])('Away Watch gate on, %s, reassigned during the lookup: nothing at all', async (_label, arrange) => {
    arrange();
    process.env.GATE_AWAY_WATCH = 'true';
    mockGateEnabled.mockReturnValue(true);
    mockFactsGateEnabled.mockReturnValue(true);
    try {
      // The facts block's recheck still owns the visit; the reassignment lands during the Away Watch lookup.
      let probes = 0;
      stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, customer_id: 'cust-1' } });
      const plain = db.getMockImplementation();
      db.mockImplementation((table) => {
        const q = plain(table);
        const first = q.first;
        q.first = jest.fn(async (...cols) => {
          if (cols[0] === 'scheduled_services.id') { probes += 1; return probes === 1 ? { id: 'svc-1' } : undefined; }
          return first(...cols);
        });
        return q;
      });
      await withServer(async (base) => {
        expect(await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json()).toEqual({ brief: null });
      });
      expect(probes).toBe(2);
      // Still owned: the served brief and its facts, and no awayWatch key.
      stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, customer_id: 'cust-1' } });
      await withServer(async (base) => {
        const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
        expect(body.brief).toBeTruthy();
        expect(body.facts).toBeTruthy();
        expect(body).not.toHaveProperty('awayWatch');
      });
    } finally { delete process.env.GATE_AWAY_WATCH; mockAwayWatchCardLines.mockReset(); mockAwayWatchCardLines.mockResolvedValue(null); }
  });

  test('Away Watch gate off: no lookup and no extra recheck, the answer exactly as before', async () => {
    delete process.env.GATE_AWAY_WATCH;
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, customer_id: 'cust-1' } }, { ownsVisit: true, recheckOwns: false });
    await withServer(async (base) => {
      // Facts gate off and no Away Watch: nothing runs a recheck, so the served brief goes out as it always has.
      mockGateEnabled.mockReturnValue(true);
      const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      expect(body.brief).toBeTruthy();
      expect(body).not.toHaveProperty('awayWatch');
    });
    expect(mockAwayWatchCardLines).not.toHaveBeenCalled();
  });

  test('no stored brief → { brief: null }', async () => {
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, pre_service_brief: null, pre_service_brief_type: null } });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`);
      expect(res.status).toBe(200);
      expect((await res.json()).brief).toBeNull();
    });
  });

  test('GATE_VISIT_FACTS unset → no facts key on any { brief: null } answer (byte-identical to before)', async () => {
    mockFactsGateEnabled.mockReturnValue(false);
    // no stored brief
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, pre_service_brief: null, pre_service_brief_type: null } });
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      expect(body).toEqual({ brief: null });
    });
    // gate-off withdrawal of a cached visit brief
    mockGateEnabled.mockReturnValue(false);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      expect(body).toEqual({ brief: null });
    });
    expect(mockDeterministicVisitFacts).not.toHaveBeenCalled();
  });

  test('facts gate ON attaches deterministic facts to all three { brief: null } paths', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    const expectFacts = (body) => {
      expect(body.brief).toBeNull();
      expect(body.facts.access.codes.propertyGate).toBe('4482');
      expect(body.facts.last_visit.products).toEqual([{ name: 'Talstar P' }]);
    };
    // 1. no stored brief
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, pre_service_brief: null, pre_service_brief_type: null } });
    await withServer(async (base) => {
      expectFacts(await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json());
    });
    // 2. brief gate off withdraws the cached visit brief — facts still ride
    mockGateEnabled.mockReturnValue(false);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    await withServer(async (base) => {
      expectFacts(await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json());
    });
    // 3. stale withdrawal keeps the stale reason alongside the facts
    mockGateEnabled.mockReturnValue(true);
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, scheduled_date: '2026-08-15' } });
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      expectFacts(body);
      expect(body.stale).toBe('date_moved');
    });
  });

  test('a SERVED visit brief carries live facts too (the cached access block is a sweep-time snapshot)', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    mockGateEnabled.mockReturnValue(true);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      expect(body.brief.priorities).toEqual(['Check garage']);
      expect(body.type).toBe('visit_brief_v1');
      expect(body.facts.access.codes.propertyGate).toBe('4482');
    });
  });

  test('facts gate OFF: a served brief answers exactly as before (no facts key)', async () => {
    mockFactsGateEnabled.mockReturnValue(false);
    mockGateEnabled.mockReturnValue(true);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      expect(body.brief.priorities).toEqual(['Check garage']);
      expect(body.facts).toBeUndefined();
    });
    expect(mockDeterministicVisitFacts).not.toHaveBeenCalled();
  });

  test('a reassignment during the facts queries withholds the codes (post-facts ownership recheck)', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    // Atomic fetch succeeds, but by the time the facts queries finish the
    // visit belongs to another tech — the recheck must drop the facts key.
    stubTables(
      { scheduled_services: { ...VISIT_BRIEF_ROW, pre_service_brief: null, pre_service_brief_type: null } },
      { ownsVisit: true, recheckOwns: false },
    );
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`, {
        headers: { 'x-test-role': 'technician' },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ brief: null });
    });
    expect(mockDeterministicVisitFacts).toHaveBeenCalled();
  });

  test('customer_asked on the answer binds the final recheck to the visit date read at the start', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    mockDeterministicVisitFacts.mockResolvedValue({ access: null, last_visit: null, customer_asked: { items: [{ kind: 'booking_note', at: '2026-08-10T15:00:00.000Z', text: 'Please text first' }] } });
    const row = { ...VISIT_BRIEF_ROW, pre_service_brief: null, pre_service_brief_type: null };
    stubTables({ scheduled_services: row }, { movedTo: '2026-08-20' });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`);
      expect(await res.json()).toEqual({ brief: null });
    });
    // The date did not move: the answer carries the words.
    stubTables({ scheduled_services: row }, { movedTo: '2026-08-13' });
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      expect(body.facts.customer_asked.items[0].text).toBe('Please text first');
    });
  });

  test('customer_asked on the answer also binds the final recheck to the premises read at the start', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    mockDeterministicVisitFacts.mockResolvedValue({ access: null, last_visit: null, customer_asked: { items: [{ kind: 'portal_request', at: '2026-08-10T15:00:00.000Z', text: 'Gate sticks', source: 'portal' }] } });
    const row = { ...VISIT_BRIEF_ROW, pre_service_brief: null, pre_service_brief_type: null, property_id: 'prop-1', service_address_line1: '100 Example Ave', source_estimate_id: null };
    // The visit was moved to another property mid-request: the whole answer is withheld.
    stubTables({ scheduled_services: row }, { propertyNow: 'prop-2' });
    await withServer(async (base) => {
      expect(await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json()).toEqual({ brief: null });
    });
    // Unchanged: the words ride the answer. The recheck bound every premises column present on the row (a null one by whereNull).
    stubTables({ scheduled_services: row }, { propertyNow: 'prop-1' });
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      expect(body.facts.customer_asked.items[0].text).toBe('Gate sticks');
    });
  });

  test('without customer_asked the premises are not bound', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    mockDeterministicVisitFacts.mockResolvedValue({ access: null, last_visit: null });
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, pre_service_brief: null, pre_service_brief_type: null, property_id: 'prop-1' } }, { propertyNow: 'prop-2' });
    await withServer(async (base) => {
      expect((await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json()).facts).toBeTruthy();
    });
  });

  test('facts without customer_asked do not add the date binding (the answer is as before)', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    mockDeterministicVisitFacts.mockResolvedValue({ access: null, last_visit: null });
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, pre_service_brief: null, pre_service_brief_type: null } }, { movedTo: '2026-08-20' });
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      expect(body.facts).toBeTruthy();
    });
  });

  test('a reassignment detected mid-request withholds a SERVED brief too (cached codes never reach the former tech)', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    mockGateEnabled.mockReturnValue(true);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW }, { ownsVisit: true, recheckOwns: false });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`, {
        headers: { 'x-test-role': 'technician' },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ brief: null });
    });
  });

  test('a served WDO brief carries facts too (its schema has no access/last_visit)', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    stubTables({
      scheduled_services: {
        ...VISIT_BRIEF_ROW,
        pre_service_brief: JSON.stringify({ risk_score: 'High' }),
        pre_service_brief_type: 'wdo_inspection',
      },
    });
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      expect(body.brief).toEqual({ risk_score: 'High' });
      expect(body.type).toBe('wdo_inspection');
      expect(body.facts.access.codes.propertyGate).toBe('4482');
    });
  });

  test('a facts computation failure still answers — never a 500, no facts key, and it says something is missing', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    mockDeterministicVisitFacts.mockRejectedValue(new Error('property_preferences outage'));
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, pre_service_brief: null, pre_service_brief_type: null } });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ brief: null, incomplete: true });
    });
  });

  test('facts that came without one of their reads say so, and complete facts do not', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    stubTables({ scheduled_services: { ...VISIT_BRIEF_ROW, pre_service_brief: null, pre_service_brief_type: null } });
    await withServer(async (base) => {
      const read = async () => (await fetch(`${base}/admin/schedule/svc-1/visit-brief`)).json();
      mockDeterministicVisitFacts.mockImplementationOnce(async () => { require('../services/read-misses').noteMiss(); return { access: null, last_visit: null }; });
      expect(await read()).toMatchObject({ facts: { access: null }, incomplete: true });
      // The next answer has its own count.
      expect(await read()).not.toHaveProperty('incomplete');
    });
  });

  test('facts gate ON: unowned visit still 404s and facts are never computed', async () => {
    mockFactsGateEnabled.mockReturnValue(true);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW }, { ownsVisit: false });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/visit-brief`, {
        headers: { 'x-test-role': 'technician' },
      });
      expect(res.status).toBe(404);
    });
    expect(mockDeterministicVisitFacts).not.toHaveBeenCalled();
  });

  test('tech who does not own the visit gets 404 (both paths)', async () => {
    stubTables({ scheduled_services: VISIT_BRIEF_ROW }, { ownsVisit: false });
    await withServer(async (base) => {
      for (const path of ['visit-brief', 'wdo-brief']) {
        const res = await fetch(`${base}/admin/schedule/svc-1/${path}`, {
          headers: { 'x-test-role': 'technician' },
        });
        expect(res.status).toBe(404);
      }
    });
  });
});

describe('POST /:id/regenerate-brief', () => {
  test('WDO visit replays the tagger hook regardless of the gate (unchanged behavior)', async () => {
    stubTables({
      scheduled_services: {
        id: 'svc-1',
        service_type: 'WDO Inspection',
        pre_service_brief: JSON.stringify({ risk_score: 'High' }),
        pre_service_brief_type: 'wdo_inspection',
      },
    });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/regenerate-brief`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.brief.risk_score).toBe('High');
      expect(mockOnServiceScheduled).toHaveBeenCalledWith('svc-1', { suppressWelcome: true });
      expect(mockGenerateVisitBrief).not.toHaveBeenCalled();
    });
  });

  test('a visit already carrying a WDO brief routes to the WDO path even with a generic service type', async () => {
    stubTables({
      scheduled_services: {
        id: 'svc-1',
        service_type: 'Termite Monitoring',
        pre_service_brief: JSON.stringify({ risk_score: 'Low' }),
        pre_service_brief_type: 'wdo_inspection',
      },
    });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/regenerate-brief`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(mockOnServiceScheduled).toHaveBeenCalled();
      expect(mockGenerateVisitBrief).not.toHaveBeenCalled();
    });
  });

  test('non-WDO visit with the gate OFF still replays the tagger; brief regen skipped', async () => {
    // The tagger replay is the operator's retry for a failed booking-time
    // prep run — it must work while the brief gate is off (the default).
    mockGateEnabled.mockReturnValue(false);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/regenerate-brief`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.briefSkipped).toBe('gate_off');
      expect(mockOnServiceScheduled).toHaveBeenCalledWith('svc-1', { suppressWelcome: true });
      expect(mockGenerateVisitBrief).not.toHaveBeenCalled();
    });
  });

  test('non-WDO visit with the gate ON regenerates the visit brief', async () => {
    mockGateEnabled.mockReturnValue(true);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/regenerate-brief`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.unchanged).toBe(false);
      expect(body.brief.version).toBe('visit_brief_v1');
      expect(mockGenerateVisitBrief).toHaveBeenCalledWith('svc-1');
      // The tagger replay is the operator retry for a failed booking-time
      // run (idempotent per appointment-tagger) — it rides non-WDO
      // regeneration too.
      expect(mockOnServiceScheduled).toHaveBeenCalledWith('svc-1', { suppressWelcome: true });
    });
  });

  test('skip reasons are not success: terminal/WDO-conflict -> 409 with reason', async () => {
    mockGateEnabled.mockReturnValue(true);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    for (const reason of ['terminal_status', 'wdo_brief_present']) {
      mockGenerateVisitBrief.mockResolvedValueOnce({ skipped: true, reason });
      await withServer(async (base) => {
        const res = await fetch(`${base}/admin/schedule/svc-1/regenerate-brief`, { method: 'POST' });
        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.reason).toBe(reason);
        expect(body.success).toBeUndefined();
        expect(body.error).toContain(reason);
      });
    }
  });

  test('skip reasons are not success: not_found/no_customer -> 404', async () => {
    mockGateEnabled.mockReturnValue(true);
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    for (const reason of ['not_found', 'no_customer']) {
      mockGenerateVisitBrief.mockResolvedValueOnce({ skipped: true, reason });
      await withServer(async (base) => {
        const res = await fetch(`${base}/admin/schedule/svc-1/regenerate-brief`, { method: 'POST' });
        expect(res.status).toBe(404);
        expect((await res.json()).reason).toBe(reason);
      });
    }
  });

  test('unchanged-hash regeneration reports unchanged: true', async () => {
    mockGateEnabled.mockReturnValue(true);
    mockGenerateVisitBrief.mockResolvedValue({ skipped: true, reason: 'unchanged' });
    stubTables({ scheduled_services: VISIT_BRIEF_ROW });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/regenerate-brief`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect((await res.json()).unchanged).toBe(true);
    });
  });

  test('jsonb-object pre_service_brief (node-postgres) does not 500 the regenerate response — visit branch', async () => {
    mockGateEnabled.mockReturnValue(true);
    stubTables({
      scheduled_services: {
        ...VISIT_BRIEF_ROW,
        // node-postgres returns jsonb columns as OBJECTS, not strings.
        pre_service_brief: { version: 'visit_brief_v1', priorities: ['Check garage'] },
      },
    });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/regenerate-brief`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.brief.priorities).toEqual(['Check garage']);
    });
  });

  test('jsonb-object pre_service_brief does not 500 the regenerate response — WDO branch', async () => {
    stubTables({
      scheduled_services: {
        id: 'svc-1',
        service_type: 'WDO Inspection',
        pre_service_brief: { risk_score: 'High' },
        pre_service_brief_type: 'wdo_inspection',
      },
    });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/regenerate-brief`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.brief.risk_score).toBe('High');
    });
  });

  test('technician tokens cannot regenerate at all (admin-only mutation)', async () => {
    // Ownership races are moot for techs: regeneration triggers side
    // effects that outlive any assignment check, so the endpoint is
    // requireAdmin — even the visit's own tech gets 403.
    stubTables({ scheduled_services: VISIT_BRIEF_ROW }, { ownsVisit: true });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/schedule/svc-1/regenerate-brief`, {
        method: 'POST',
        headers: { 'x-test-role': 'technician' },
      });
      expect(res.status).toBe(403);
      expect(mockOnServiceScheduled).not.toHaveBeenCalled();
      expect(mockGenerateVisitBrief).not.toHaveBeenCalled();
    });
  });
});
