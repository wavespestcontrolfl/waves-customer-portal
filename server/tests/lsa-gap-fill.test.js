// The Local Services agent (services/ads/lsa-gap-fill.js, owner 2026-12-30): which places and services it picks, when it may
// change the ad, and what it remembers. Google is a small fake that keeps the ad's settings; nothing here reaches it.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn(() => { throw new Error('the module must use the conn it is given'); }));
const mockGoogle = {};
jest.mock('../services/ads/google-lsa', () => ({ getCustomer: () => mockGoogle.client }));
jest.mock('../services/ads/google-ads', () => ({ findPostalGeoTargets: async (zips, customer) => customer === mockGoogle.client && !mockGoogle.noZips && Object.fromEntries(zips.map((z) => [z, `9${z}`])) }));

const mockPaid = jest.fn();
jest.mock('../services/ads/lsa-paid-leads', () => ({ ...jest.requireActual('../services/ads/lsa-paid-leads'), loadPaidLeads: (...args) => mockPaid(...args) }));

const routeAreas = require('../services/ads/route-areas');
const { ACT_FROM, STATE_KEY, planFor, runLsaGapFill, gapFillLine, loadAgentPanel } = require('../services/ads/lsa-gap-fill');

const AREAS = { ranch: ['34202', '34211'], north_river: ['34219', '34221'], university: ['34201'], bradenton_west: ['34205', '34209'], sarasota: ['34231'], venice: ['34285'] };
const TERRITORY = Object.entries(AREAS).flatMap(([area, zips]) => zips.map((zip) => ({ zip, area })));
const MON = '2027-01-25';
const MATT_MON = '2027-02-01';
const stops = (date, zip, n) => Array.from({ length: n }, () => ({ date, zip, technicianId: 'adam' }));
const input = (over = {}) => ({
  dates: [MON], techIds: ['adam'], ownerIds: ['adam'], absent: new Set(), blackout: new Set(), stops: [], territory: TERRITORY,
  limits: { weekday_limit: 12, saturday_limit: 8, sunday_limit: 0 }, ...over,
});

describe('the gap and what fills it', () => {
  test('open places go to the areas the route is in, the closest work first, and never to fewer than three areas', () => {
    const plan = planFor(input({ dates: [MON, '2027-01-26'], stops: [...stops(MON, '34202', 3), ...stops('2027-01-26', '34221', 1)] }), {});
    expect([plan.open, plan.mattOpen, plan.lines]).toEqual([18, 0, null]);
    expect(plan.areas).toHaveLength(3);
    expect(plan.areas.slice(0, 2)).toEqual(['north_river', 'ranch']);
    expect(plan.zips).toEqual(expect.arrayContaining(['34202', '34211', '34219', '34221']));
  });

  test('a stop outside the Core Corridor takes a place but does not pull the ad there', () => {
    const plan = planFor(input({ dates: [MON, '2027-01-26'], stops: stops(MON, '34285', 2) }), {});
    expect(plan.open).toBe(20);
    expect(plan.zips).not.toContain('34285');
  });

  test('from his first solo day the open places of Matt decide, also before he has his own row', () => {
    // Monday Feb 1 has 4 stops: they are his, so 7 of his 11 places are open. Friday is Adam's alone.
    const plan = planFor(input({ dates: [MATT_MON, '2027-02-05'], stops: [...stops(MATT_MON, '34219', 4), ...stops('2027-02-05', '34231', 1)] }), { [MATT_MON]: ['lawn'], '2027-02-05': ['termite'] });
    expect([plan.open, plan.mattOpen]).toEqual([28, 7]);
    expect(plan.areas[0]).toBe('north_river');
    expect(plan.lines).toBeNull(); // 28 places are open: no service goes off because his part is small
  });

  test('Adam off on a day of Matt, who has no row yet: only Matt\'s places are open', () => {
    const plan = planFor(input({ dates: [MATT_MON], absent: new Set([`adam:${MATT_MON}`]) }), {});
    expect([plan.open, plan.mattOpen]).toEqual([11, 11]);
  });

  test('with a row of his own, his places count when Adam is off, and not when he is off himself', () => {
    const both = (off) => planFor(input({ dates: [MATT_MON], techIds: ['adam', 'matt'], absent: new Set(off.map((id) => `${id}:${MATT_MON}`)), stops: stops(MATT_MON, '34219', 2) }), {});
    expect([[], ['adam'], ['matt']].map((off) => { const { open, mattOpen } = both(off); return [open, mattOpen]; })).toEqual([[20, 9], [9, 9], [9, 0]]);
  });

  test('few places open in all: general pest and the work of the open day', () => {
    expect(planFor(input({ stops: stops(MON, '34219', 5) }), { [MON]: ['lawn'], '2027-02-05': ['termite'] }).lines).toEqual(['general', 'lawn']);
  });

  test('when his days are full, everyone else\'s open places decide', () => {
    const plan = planFor(input({ dates: [MATT_MON, '2027-02-05'], stops: stops(MATT_MON, '34219', 11) }), {});
    expect([plan.open, plan.mattOpen]).toEqual([22, 0]);
    expect(plan.lines).toBeNull();
  });

  test('a full route, a closed day and a Sunday ask for nothing', () => {
    expect(planFor(input({ stops: stops(MON, '34202', 7) }), {}).areas).toEqual([]);
    expect(planFor(input({ blackout: new Set([MON]) }), {}).open).toBe(0);
    expect(planFor(input({ dates: ['2027-01-24'] }), {}).open).toBe(0);
    expect(planFor(input({ absent: new Set([`adam:${MON}`]) }), {}).open).toBe(0);
  });
});

// A fake of the one Google account: criteria by resource name, changed all at once, as Google does.
function google({ places = ['777'], services = ['ants', 'termite', 'lawn_care'], excluded = [], campaign = 'customers/1/campaigns/5' } = {}) {
  let next = 1;
  const criteria = new Map();
  const add = (c) => criteria.set(`customers/1/campaignCriteria/5~${next}`, { resource_name: `customers/1/campaignCriteria/5~${next++}`, negative: false, ...c });
  places.forEach((id) => add({ type: 7, location: { geo_target_constant: `geoTargetConstants/${id}` } }));
  excluded.forEach((id) => add({ type: 7, negative: true, location: { geo_target_constant: `geoTargetConstants/${id}` } }));
  services.forEach((id) => add({ type: 37, local_service_id: { service_id: id } }));
  const of = (type) => [...criteria.values()].filter((c) => c.type === type && !c.negative);
  const g = {
    writes: 0, checks: 0,
    places: () => of(7).map((c) => c.location.geo_target_constant.split('/')[1]).sort(),
    services: () => of(37).map((c) => c.local_service_id.service_id).sort(),
    excluded: () => [...criteria.values()].filter((c) => c.negative).length,
    set: (type, make, ids) => { of(type).forEach((c) => criteria.delete(c.resource_name)); ids.forEach((id) => add(make(id))); },
    exclude: (id) => add({ type: 7, negative: true, location: { geo_target_constant: `geoTargetConstants/${id}` } }),
    client: {
      query: async (sql) => {
        if (sql.includes('FROM campaign_criterion')) return [...criteria.values()].map((c) => ({ campaign_criterion: c }));
        if (sql.includes('geo_target_constant')) return [];
        return [{ campaign: { id: 5, resource_name: campaign, status: 2 } }];
      },
      mutateResources: async (operations, options) => {
        if (g.refuse) throw { errors: [{ message: 'not allowed' }] };
        if (options.validate_only) { g.checks += 1; return; }
        g.writes += 1;
        g.last = operations;
        for (const op of operations) {
          if (op.operation === 'remove') criteria.delete(op.resource);
          else add({ type: op.resource.location ? 7 : 37, ...op.resource });
        }
        if (g.loseAnswer) throw new Error('socket hang up');
      },
    },
  };
  Object.assign(mockGoogle, { client: g.client });
  return g;
}

describe('the daily run', () => {
  let store;
  const conn = (table) => {
    if (table === 'technicians') return { whereIn: () => ({ select: async () => [] }) };
    if (table === 'scheduled_services') return { whereBetween: () => ({ whereNotIn: () => ({ where: () => ({ distinct: async () => [{ date: '2027-01-12', service_type: 'Quarterly Pest Control' }] }) }) }) };
    return {
      where: ({ key }) => ({ first: async () => store.get(key) }),
      insert: ({ key, value }) => ({ onConflict: () => ({ merge: async () => { store.set(key, { value }); } }) }),
    };
  };
  conn.raw = (sql) => sql;
  const state = () => JSON.parse(store.get(STATE_KEY).value);
  const run = (date, mode = 'true') => runLsaGapFill({ now: new Date(`${date}T10:10:00Z`), conn, mode });
  let perDay;
  beforeEach(() => {
    store = new Map();
    perDay = 2;
    mockPaid.mockReset().mockResolvedValue({ weekBudget: 300, leads: [], total: { leads: 0 }, byArea: [{ area: 'ranch', leads: 1 }, { area: null, leads: 2 }] });
    jest.spyOn(routeAreas, 'loadRouteAreasInput').mockImplementation(async (_conn, _now, { dates }) => input({ dates, stops: dates.flatMap((d) => stops(d, '34202', perDay)) }));
  });
  afterEach(() => jest.restoreAllMocks());

  test('watching: Google checks the change and nothing changes', async () => {
    const g = google();
    await run('2027-01-05', 'shadow');
    expect([g.checks, g.writes, g.places()]).toEqual([1, 0, ['777']]);
    expect(gapFillLine(state(), '2027-01-05')).toMatch(/It would show the ad in Ranch, .* every service you turned on\. It only watches for now\.$/);
  });

  test('the page gets every day once, in words, with the budget the places are worth', async () => {
    google();
    await run('2027-01-05', 'shadow');
    perDay = 9;
    await run('2027-01-06', 'shadow');
    await run('2027-01-06', 'shadow');
    const now = new Date('2027-01-06T15:00:00Z');
    expect(await loadAgentPanel({ conn, now })).toBeNull(); // switched off
    process.env.GATE_LSA_GAP_FILL = 'shadow';
    try {
      const panel = await loadAgentPanel({ conn, now });
      expect(panel.days.map((d) => [d.date, d.areas.includes('Ranch'), d.spend.week, d.spend.wait])).toEqual([['2027-01-05', true, 300, 'calls'], ['2027-01-06', true, 300, null]]);
      expect([panel.mode, panel.mattOnly, panel.leads.areas.map((a) => a.area)]).toEqual(['shadow', false, ['Ranch', null]]);
      store.clear();
      expect(await loadAgentPanel({ conn, now })).toBeNull(); // no first run yet
    } finally {
      delete process.env.GATE_LSA_GAP_FILL;
    }
  });

  test('after the owner raised the budget, the next raise waits a week', async () => {
    google();
    const now = (weekBudget) => mockPaid.mockResolvedValue({ weekBudget, leads: [...Array(20)].map(() => ({ type: 'calls', date: '2027-01-08', answered: true, won: true })) });
    perDay = 0;
    now(300);
    await run('2027-01-12', 'shadow');
    expect([state().spend.week, state().spend.wait]).toEqual([400, null]);
    now(400);
    await run('2027-01-13', 'shadow');
    expect([state().spend.week, state().spend.wait]).toEqual([400, 'recent']);
  });

  test('paid leads that cannot be read cost the advice, never the change', async () => {
    const g = google();
    mockPaid.mockRejectedValue(new Error('timeout'));
    await run('2027-01-12');
    expect([g.writes, state().spend, state().problem]).toEqual([1, null, null]);
  });

  test('on, but before the $300 test is over: still nothing changes', async () => {
    const g = google();
    await run('2027-01-10');
    expect([g.checks, g.writes]).toEqual([1, 0]);
  });

  test('the change lands in one call, leaves excluded places alone, and sends no budget or status', async () => {
    const g = google({ excluded: ['934211'] });
    await run(ACT_FROM);
    expect(g.writes).toBe(1);
    expect(g.places()).toContain('934202');
    expect(g.places()).not.toContain('934211');
    expect(g.places()).not.toContain('777');
    expect([g.excluded(), g.services()]).toEqual([1, ['ants', 'lawn_care', 'termite']]);
    expect(new Set(g.last.map((op) => op.entity))).toEqual(new Set(['campaign_criterion']));
    expect(gapFillLine(state(), ACT_FROM)).toMatch(/It now shows the ad in Ranch/);
  });

  test('few open places: services with no work on those days go off, and come back when there is room; a second change waits a week', async () => {
    const g = google();
    jest.spyOn(routeAreas, 'loadRouteAreasInput').mockImplementation(async (_c, _n, { dates }) => input({ dates, stops: stops(dates[0], '34202', perDay), techIds: ['adam'], absent: new Set(dates.slice(1).map((d) => `adam:${d}`)) }));
    await run('2027-01-11');
    expect(g.services()).toEqual(['ants']);
    jest.spyOn(routeAreas, 'loadRouteAreasInput').mockImplementation(async (_c, _n, { dates }) => input({ dates, stops: stops(dates[0], '34221', 1) }));
    await run('2027-01-14');
    expect([g.writes, state().outcome]).toEqual([1, 'recent']);
    await run('2027-01-18');
    expect(g.services()).toEqual(['ants', 'lawn_care', 'termite']);
  });

  test('a change by hand wins: the agent waits two weeks and keeps the services the owner turned on and off', async () => {
    const g = google();
    await run('2027-01-11');
    g.set(7, (id) => ({ type: 7, location: { geo_target_constant: `geoTargetConstants/${id}` } }), ['888']);
    g.set(37, (id) => ({ type: 37, local_service_id: { service_id: id } }), ['ants', 'mosquito']);
    await run('2027-01-19');
    expect([g.places(), state().outcome, state().heldUntil]).toEqual([['888'], 'by_hand', '2027-02-02']);
    await run('2027-02-03');
    expect(g.places()).not.toContain('888');
    expect(g.services()).toEqual(['ants', 'mosquito']);
  });

  test('a place the owner only excluded is a change by hand too', async () => {
    const g = google();
    perDay = 10; // few open places: some services go off
    await run('2027-01-12');
    g.exclude('934285');
    perDay = 2; // now every service should come back
    await run('2027-01-19');
    expect([g.writes, state().outcome, state().heldUntil]).toEqual([1, 'by_hand', '2027-02-02']);
    await run('2027-01-20');
    expect(state().heldUntil).toBe('2027-02-02');
  });

  test('a change by hand while the agent only watched holds it back too, for the full two weeks', async () => {
    const g = google();
    await run('2027-01-08', 'shadow');
    g.set(7, (id) => ({ type: 7, location: { geo_target_constant: `geoTargetConstants/${id}` } }), ['888']);
    await run('2027-01-09', 'shadow');
    await run('2027-01-22');
    expect([g.writes, state().outcome]).toEqual([0, 'by_hand']);
    await run('2027-01-23');
    expect(g.writes).toBe(1);
  });

  test('another Google account starts fresh: nothing of the old one comes along, not even with restore', async () => {
    perDay = 10; // few places open: the agent turns termite and lawn off in the old account
    const old = google();
    await run('2027-01-11');
    expect(old.services()).toEqual(['ants']);
    perDay = 2;
    const other = google({ places: ['999'], services: ['ants'], campaign: 'customers/2/campaigns/6' });
    await run('2027-01-12', 'restore');
    expect([other.writes, other.places(), state().owner.services]).toEqual([0, ['999'], ['ants']]);
  });

  test('a failed first run on another account leaves nothing of the old one behind either', async () => {
    perDay = 10; // few places open: the agent turns termite and lawn off in the old account
    const old = google();
    await run('2027-01-11');
    expect(old.services()).toEqual(['ants']);
    perDay = 2;
    const other = google({ places: ['999'], services: ['ants'], campaign: 'customers/2/campaigns/6' });
    mockGoogle.noZips = true;
    try { await expect(run('2027-01-12')).rejects.toThrow('ZIP lookup'); } finally { mockGoogle.noZips = false; }
    await run('2027-01-12', 'restore');
    expect([other.writes, other.services(), state().owner.services]).toEqual([0, ['ants'], ['ants']]);
  });

  test('Google refuses: the run fails, the ad is as before, and the next run tries again', async () => {
    const g = google();
    g.refuse = true;
    await expect(run('2027-01-11')).rejects.toThrow('not allowed');
    expect(gapFillLine(state(), '2027-01-11')).toMatch(/not allowed/);
    g.refuse = false;
    await run('2027-01-11');
    expect([g.writes, state().outcome]).toEqual([1, 'changed']);
    expect(state().owner.geoIds).toEqual(['777']);
  });

  test('the answer is lost after Google made the change: the next run knows it as its own, and restore still works', async () => {
    const g = google();
    g.loseAnswer = true;
    await expect(run('2027-01-11')).rejects.toThrow('socket hang up');
    g.loseAnswer = false;
    await run('2027-01-12');
    expect([g.writes, state().outcome, state().heldUntil]).toEqual([1, 'as_is', null]);
    await run('2027-01-12', 'restore');
    expect([g.places(), state().outcome]).toEqual([['777'], 'restored']);
  });

  test('restore before any change does nothing', async () => {
    const g = google();
    await run('2027-01-12', 'restore');
    expect([g.writes, g.checks, state().outcome]).toEqual([0, 0, 'as_is']);
  });

  test('a full route leaves the ad as it is, and the second run of a morning does nothing', async () => {
    const g = google();
    perDay = 11;
    await run('2027-01-11');
    perDay = 0;
    await run('2027-01-11');
    expect([g.writes, state().outcome]).toEqual([0, 'as_is']);
  });

  test('off: not even a read', async () => {
    expect(await runLsaGapFill({ conn: () => { throw new Error('read'); }, mode: 'off' })).toBeNull();
  });
});
