// GET /api/tech/notifications ranks visit notices (visit_*) LAST inside the
// 20-row window: they never expire and a bulk assign can mint dozens, so
// they must not crowd a fresh storm warning out of the poll (pre-push audit P1 on the tech-visit-notices PR).
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/time-tracking', () => ({}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const db = require('../models/db');
const router = require('../routes/tech-notifications');

function getHandler() {
  const layer = router.stack.find((l) => l.route?.path === '/' && l.route.methods.get);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

test('buckets: tracking (0) → fresh others (2) → fresh storms (3) → visit notices AND stale rows on recency (4)', async () => {
  const calls = { orderByRaw: [], orderBy: [], limit: [] };
  const chain = {};
  for (const m of ['where', 'whereNull', 'whereNot', 'orWhereRaw', 'orWhereExists', 'select', 'from', 'whereRaw', 'whereNotIn', 'orWhere', 'join']) {
    chain[m] = jest.fn(function (arg) { if (typeof arg === 'function') arg.call(chain, chain); return chain; });
  }
  chain.orderByRaw = jest.fn((sql) => { calls.orderByRaw.push(sql); return chain; });
  chain.orderBy = jest.fn((col, dir) => { calls.orderBy.push([col, dir]); return chain; });
  chain.limit = jest.fn((n) => { calls.limit.push(n); return chain; });
  chain.then = (res, rej) => Promise.resolve([]).then(res, rej);
  db.mockImplementation(() => chain);

  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  await getHandler()({ technicianId: 't-1', query: {} }, res, jest.fn());

  expect(calls.orderByRaw).toHaveLength(2);
  const sql = calls.orderByRaw[0];
  // Stale legacy rows compete with visits on recency, never ahead of them.
  // Missing-tracking notices lead the window at ANY age, in their OWN bucket:
  // they exist only while the visit is still overdue with no arrival evidence
  // (the sweep dismisses them as soon as that stops being true), so one that
  // aged past six hours must not fall in behind 20 routine kept cards
  // (codex P2, PR #4403 rounds 8 and 17).
  expect(sql).toMatch(/WHEN type = 'follow_through_tracking' THEN 0/);
  expect(sql.indexOf("follow_through_tracking")).toBeLessThan(sql.indexOf("interval '6 hours'"));
  // Fresh others → 2; storms → 3; visit rows, texts and stale → 4. No geofence
  // arrival bucket any more: those cards are gone.
  expect(sql).not.toMatch(/geofence/);
  expect(sql).toMatch(/WHEN type LIKE 'visit\\_%' OR type IN \('tech_line_sms', 'customer_visit_photos'\) THEN 4/);
  expect(sql).toContain("WHEN type IN ('scoreboard_win', 'tech_win') THEN 5");
  expect(sql).toMatch(/WHEN type = 'storm_watch_alert' THEN 3/);
  expect(sql).toMatch(/WHEN type = 'weather_safety_advisory' THEN 3/);
  expect(sql).toMatch(/interval '6 hours' THEN 2 ELSE 4 END/);
  // Stage 2 before stage 1 inside the tracking bucket, before the limit
  // truncates — the client's stage-first sort cannot rescue a row the 20-row
  // window never returned (round-20 P2).
  expect(calls.orderByRaw[1]).toMatch(/follow_through_tracking' THEN COALESCE\(\(payload->>'stage'\)::int, 0\) ELSE 0 END DESC/);
  expect(calls.orderBy).toEqual([['created_at', 'desc']]);
  expect(calls.limit).toEqual([20]);
  expect(res.json).toHaveBeenCalledWith({ notifications: [] });
});

// GATE_NOSHOW_DETECTOR is the feature's kill switch, and turning it off stops
// the sweep that dismisses tracking notices when their visit completes, moves
// or is reassigned — so the feed must stop serving them too, or a disabled
// feature leaves stale cards leading every tech's window (codex P1, PR #4403
// round 9).
test('tracking notices are served only while GATE_NOSHOW_DETECTOR is on', async () => {
  const run = async () => {
    const notCalls = [];
    const chain = {};
    for (const m of ['where', 'whereNull', 'orWhereRaw', 'whereRaw', 'whereNotIn', 'orWhere']) {
      chain[m] = jest.fn(function (arg) { if (typeof arg === 'function') arg.call(chain, chain); return chain; });
    }
    chain.whereNot = jest.fn((arg) => { notCalls.push(arg); return chain; });
    chain.orderByRaw = jest.fn(() => chain);
    chain.orderBy = jest.fn(() => chain);
    chain.limit = jest.fn(() => chain);
    chain.then = (res, rej) => Promise.resolve([]).then(res, rej);
    db.mockImplementation(() => chain);
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    await getHandler()({ technicianId: 't-1', query: {} }, res, jest.fn());
    return notCalls;
  };

  delete process.env.GATE_NOSHOW_DETECTOR;
  expect(await run()).toContainEqual({ type: 'follow_through_tracking' });

  process.env.GATE_NOSHOW_DETECTOR = 'true';
  expect(await run()).not.toContainEqual({ type: 'follow_through_tracking' });
  delete process.env.GATE_NOSHOW_DETECTOR;
});

describe('customer_visit_photos cards follow the visit-prep photos gate at request time', () => {
  function run() {
    const chain = {};
    for (const m of ['where', 'whereNull', 'whereNot', 'orWhereRaw', 'orWhereExists', 'select', 'from', 'whereRaw', 'whereNotIn', 'orWhere', 'join', 'whereIn', 'orderByRaw', 'orderBy', 'limit']) {
      chain[m] = jest.fn(function (arg) { if (typeof arg === 'function') arg.call(chain, chain); return chain; });
    }
    chain.then = (res, rej) => Promise.resolve([]).then(res, rej);
    db.mockImplementation(() => chain);
    db.raw = jest.fn((sql) => sql);
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    // Wrapped: the chain is itself thenable, so returning it would resolve it.
    return getHandler()({ technicianId: 't-1', query: {} }, res, jest.fn()).then(() => ({ chain }));
  }
  const hidesPhotos = ({ chain }) => chain.whereNot.mock.calls.some(([arg]) => arg?.type === 'customer_visit_photos');

  afterEach(() => {
    delete process.env.GATE_VISIT_PREP_PHOTOS;
  });

  test('photos gate off → photo cards are filtered out entirely', async () => {
    const out = await run();
    expect(hidesPhotos(out)).toBe(true);
    expect(out.chain.orWhereExists).not.toHaveBeenCalled();
  });

  test('photos gate on → photo cards are served, but only while their visit is live for this tech', async () => {
    process.env.GATE_VISIT_PREP_PHOTOS = 'true';
    const { chain } = await run();
    // Not blanket-hidden: "not a photo card OR its visit is live" — the
    // whereNot below is the first half of that OR, next to the EXISTS.
    // The live-visit EXISTS scope: same technician, not off the route.
    expect(chain.orWhereExists).toHaveBeenCalled();
    expect(chain.whereRaw).toHaveBeenCalledWith('s.technician_id = tech_notifications.technician_id');
    expect(chain.whereNotIn).toHaveBeenCalledWith('s.status', expect.arrayContaining(['cancelled', 'completed', 'rescheduled']));
    // …and the technician is still a field tech (shared applyAssignable).
    expect(chain.join).toHaveBeenCalledWith('technicians as t', 't.id', 's.technician_id');
    expect(chain.where).toHaveBeenCalledWith('t.field_dispatchable', true);
    expect(chain.where).toHaveBeenCalledWith('t.employment_status', 'active');
    // …inside the canonical technician access window.
    expect(chain.where).toHaveBeenCalledWith('s.scheduled_date', '>=', require('../services/technician-visit-scope').techAccessCutoff());
  });
});

// Storm nudges keep a 6-hour cap (a stale storm warning misleads).
describe('feed age rules', () => {
  async function run() {
    const chain = {};
    for (const m of ['where', 'whereNull', 'whereNot', 'orWhereRaw', 'orWhereExists', 'select', 'from', 'whereRaw', 'join', 'whereIn', 'whereNotIn', 'orWhere', 'orderByRaw', 'orderBy', 'limit']) {
      chain[m] = jest.fn(function (arg) { if (typeof arg === 'function') arg.call(chain, chain); return chain; });
    }
    chain.then = (res, rej) => Promise.resolve([]).then(res, rej);
    db.mockImplementation(() => chain);
    db.raw = jest.fn((sql) => sql);
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    await getHandler()({ technicianId: 't-1', query: {} }, res, jest.fn());
  }

  test('no notice type is day-capped or Undo-windowed any more', async () => {
    await run();
    const chain = db.mock.results[db.mock.results.length - 1].value;
    expect(chain.orWhere).not.toHaveBeenCalled();
    expect(chain.whereNot).not.toHaveBeenCalledWith({ type: 'geofence_timer_stopped' });
    expect(chain.orWhereRaw).not.toHaveBeenCalledWith("created_at >= now() - interval '30 minutes'");
  });

  test('retired geofence notices never take a feed slot', async () => {
    await run();
    const chain = db.mock.results[db.mock.results.length - 1].value;
    expect(chain.whereRaw).toHaveBeenCalledWith("type NOT LIKE 'geofence\\_%'");
  });

  test('storm nudges and weather advisories keep their 6-hour cap', async () => {
    await run();
    expect(db.mock.results.length).toBeGreaterThan(0);
    const chain = db.mock.results[db.mock.results.length - 1].value;
    expect(chain.whereNot).toHaveBeenCalledWith({ type: 'storm_watch_alert' });
    expect(chain.whereNot).toHaveBeenCalledWith({ type: 'weather_safety_advisory' });
    expect(chain.orWhereRaw).toHaveBeenCalledWith("created_at >= now() - interval '6 hours'");
  });

  test('hides past-day arrival checks and day-scoped notices at read time without touching tech_line_sms, series_handover, or tech_auto_clock_out', async () => {
    await run();
    const chain = db.mock.results[db.mock.results.length - 1].value;
    const pastDayCall = chain.whereRaw.mock.calls.find(([sql]) => String(sql).includes("follow_through_tracking"));
    expect(pastDayCall).toBeTruthy();
    const [sql, bindings] = pastDayCall;
    // Authoritative promised_window branch for follow_through_tracking (scheduled_date only when promise is absent)
    expect(sql).toMatch(/promised_window'->>'start_at' ~ \?/);
    expect(sql).toMatch(/America\/New_York/);
    expect(sql).toMatch(/hv\.scheduled_date < \?::date/);
    expect(sql).toMatch(/customer_visit_photos/);
    expect(sql).toMatch(/tech_open_visit_nudge/);
    // Watering notes expire by completion/creation ET day, never by a prior scheduled_date
    expect(sql).toMatch(/IN \('lawn_watering_tech_note'\) AND to_char/);
    // Prefers scheduled_service_id (grouped photo notices) before visit_id
    expect(sql.indexOf("payload->>'scheduled_service_id'")).toBeGreaterThan(-1);
    expect(sql.indexOf("payload->>'visit_id'")).toBeGreaterThan(sql.indexOf("payload->>'scheduled_service_id'"));
    // Never hides direct tech-line texts, route handovers, or 11 PM auto clock-out disputes
    expect(sql).not.toMatch(/tech_line_sms/);
    expect(sql).not.toMatch(/series_handover/);
    expect(sql).not.toMatch(/tech_auto_clock_out/);
    expect(bindings).toHaveLength(7);
    expect(bindings[1]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Real Knex PG compiler must accept the raw predicate and emit exact positional $1..$7 bindings
    const pgKnex = require('knex')({ client: 'pg' });
    const compiled = pgKnex('tech_notifications').whereRaw(sql, bindings).toSQL().toNative();
    expect(compiled.bindings).toHaveLength(7);
    expect(compiled.sql).toContain('$1');
    expect(compiled.sql).toContain('$7');
    expect(compiled.sql).not.toContain('$8');
  });
});

test('a stored text card with card details is served to a technician without its words, and to an admin with them', async () => {
  const card = (body) => ({ id: body, type: 'tech_line_sms', message: `Text from Pat Example: ${body}`, payload: { headline: 'Text on your line', body, from: '+19415550101' } });
  const chain = {};
  for (const m of ['where', 'whereNull', 'whereNot', 'orWhereRaw', 'orWhereExists', 'select', 'from', 'whereRaw', 'whereNotIn', 'orWhere', 'join', 'whereIn', 'orderByRaw', 'orderBy', 'limit']) {
    chain[m] = jest.fn(function (arg) { if (typeof arg === 'function') arg.call(chain, chain); return chain; });
  }
  chain.then = (res, rej) => Promise.resolve([card('My card is 4242 4242 4242 4242'), card('The gate is open'), { ...card('The dog is out'), message: 'Text from Bill Example: The dog is out' }]).then(res, rej);
  db.mockImplementation(() => chain);
  db.raw = jest.fn((sql) => sql);
  const read = async (techRole) => {
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    await getHandler()({ technicianId: 't-1', techRole, query: {} }, res, jest.fn());
    return res.json.mock.calls[0][0].notifications.map((n) => [n.message, n.payload.body]);
  };
  const note = 'A message with card or account details. The office has it.';
  expect(await read('technician')).toEqual([[note, note], ['Text from Pat Example: The gate is open', 'The gate is open'], ['Text from Bill Example: The dog is out', 'The dog is out']]);
  expect((await read('admin'))[0][1]).toBe('My card is 4242 4242 4242 4242');

  // The first piece of a card number was saved before the second came; the text log holds both.
  const at = '2026-12-22T15:01:00Z';
  const saved = { ...card('4242'), created_at: at };
  chain.whereBetween = jest.fn(() => chain);
  const serve = (texts) => db.mockImplementation((table) => (table === 'sms_log'
    ? Object.assign(Object.create(chain), { where: () => log(texts) }) : chain));
  const log = (texts) => { const q = { select: async () => texts.map((message_body) => ({ message_body, from_phone: '+19415550101', created_at: at })) }; for (const m of ['whereIn', 'whereBetween', 'whereRaw']) q[m] = () => q; return q; };
  chain.then = (res, rej) => Promise.resolve([saved]).then(res, rej);
  serve(['4242', '4343']);
  expect(await read('technician')).toEqual([[note, note]]);
  expect((await read('admin'))[0][1]).toBe('4242');
  serve(['4242']);
  expect((await read('technician'))[0][1]).toBe('4242');
});
