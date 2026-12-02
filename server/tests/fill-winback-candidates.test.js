jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockDayStops = jest.fn();
jest.mock('../services/scheduling/day-stops', () => ({
  dayStopsQuery: (...args) => mockDayStops(...args),
  guardedCoordSelects: () => ['lat', 'lng'],
}));

const mockLoadHomes = jest.fn();
jest.mock('../services/scheduling/tech-start-point', () => ({
  loadTechStartPoints: (...args) => mockLoadHomes(...args),
  homeFromMap: (map, id) => map.get(id) || { lat: 27.3364, lng: -82.5307 },
}));

const {
  MAX_DRIVE_MIN,
  loadViewedExpiredQuotes,
  loadLapsedOneTimeCustomers,
  matchWinbackToBlocks,
  _internals: { buildWinbackDraftText },
} = require('../services/day-replan/fill-winback-candidates');

function makeChain(rows = []) {
  const c = {
    join: jest.fn(() => c),
    where: jest.fn(() => c),
    whereIn: jest.fn(() => c),
    whereNull: jest.fn(() => c),
    whereNotNull: jest.fn(() => c),
    whereNotIn: jest.fn(() => c),
    whereRaw: jest.fn(() => c),
    orderBy: jest.fn(() => c),
    limit: jest.fn(() => c),
    offset: jest.fn(() => c),
    select: jest.fn(() => Promise.resolve(rows)),
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return c;
}

function makeConn(queues = {}) {
  return jest.fn((tableKey) => {
    const base = String(tableKey).split(/\s+as\s+/i)[0];
    const q = queues[tableKey] || queues[base] || [];
    return makeChain(q.length ? q.shift() : []);
  });
}

describe('fill-winback-candidates', () => {
  const NOW = new Date('2026-12-01T12:00:00.000Z');
  const BLOCK = { day: '2026-12-02', techId: 'tech-2', start: 600, min: 120 };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('buildWinbackDraftText uses Waves only (never full company name or owner name)', () => {
    const expiredSms = buildWinbackDraftText('expired_quote', { name: 'Pat Lee', label: 'Lawn Care' }, BLOCK);
    const lapsedSms = buildWinbackDraftText('lapsed_customer', { name: 'Sam Taylor', label: 'Pest Control' }, BLOCK);

    expect(expiredSms).toMatch(/^Hi Pat, this is Waves\./);
    expect(lapsedSms).toMatch(/^Hi Sam, this is Waves\./);
    for (const msg of [expiredSms, lapsedSms]) {
      expect(msg).not.toMatch(/Waves Pest Control/i);
      expect(msg).not.toMatch(/Jason/i);
    }
  });

  test('loadViewedExpiredQuotes excludes internal test contacts, already-booked customers, and customers with a newer live quote', async () => {
    const conn = makeConn({
      'estimates as e': [[
        {
          id: 'est-good',
          customer_id: 'cust-1',
          token: 'tok-1',
          first_name: 'Pat',
          last_name: 'Lee',
          cust_email: 'pat@example.com',
          cust_phone: '+19415550111',
          cust_city: 'Sarasota',
          service_interest: 'Lawn Care',
          monthly_total: 48,
          created_at: '2026-10-01T12:00:00Z',
          viewed_at: '2026-10-02T12:00:00Z',
          expires_at: '2026-10-15T12:00:00Z',
          latitude: 27.34,
          longitude: -82.53,
        },
        {
          id: 'est-live-dupe',
          customer_id: 'cust-2',
          first_name: 'Maya',
          last_name: 'Lin',
          cust_email: 'maya@example.com',
          cust_phone: '+19415550222',
          service_interest: 'Pest Control',
          created_at: '2026-10-01T12:00:00Z',
          latitude: 27.34,
          longitude: -82.53,
        },
        {
          id: 'est-booked',
          customer_id: 'cust-3',
          first_name: 'Dan',
          last_name: 'Cruz',
          cust_email: 'dan@example.com',
          cust_phone: '+19415550333',
          service_interest: 'Pest Control',
          created_at: '2026-10-01T12:00:00Z',
          latitude: 27.34,
          longitude: -82.53,
        },
      ]],
      estimates: [[
        { customer_id: 'cust-2', status: 'sent', expires_at: '2026-12-20T12:00:00Z', archived_at: null },
      ]],
      scheduled_services: [[
        { customer_id: 'cust-3', created_at: '2026-10-05T12:00:00Z', scheduled_date: '2026-10-10' },
      ]],
    });

    const quotes = await loadViewedExpiredQuotes(conn, NOW);
    expect(quotes).toHaveLength(1);
    expect(quotes[0]).toMatchObject({
      kind: 'expired_quote',
      id: 'est-good',
      customerId: 'cust-1',
      label: 'Lawn Care',
      priceLabel: '$48/mo',
    });
  });

  test('loadLapsedOneTimeCustomers excludes active recurring members and upcoming visits', async () => {
    const conn = makeConn({
      'scheduled_services as ss': [[
        {
          service_id: 'svc-lapsed',
          customer_id: 'cust-lapsed',
          service_type: 'One-Time Pest Control',
          scheduled_date: '2026-08-01',
          first_name: 'Jordan',
          last_name: 'Diaz',
          email: 'jordan@example.com',
          phone: '+19415550444',
          city: 'Venice',
          latitude: 27.10,
          longitude: -82.45,
          active: false,
          pipeline_stage: 'past_customer',
          waveguard_tier: null,
          monthly_rate: 0,
        },
        {
          service_id: 'svc-member',
          customer_id: 'cust-member',
          service_type: 'Pest Control',
          scheduled_date: '2026-08-10',
          first_name: 'Active',
          last_name: 'Member',
          email: 'active@example.com',
          phone: '+19415550555',
          latitude: 27.10,
          longitude: -82.45,
          active: true,
          pipeline_stage: 'active_customer',
          waveguard_tier: 'Silver',
          monthly_rate: 45,
        },
        {
          service_id: 'svc-upcoming',
          customer_id: 'cust-upcoming',
          service_type: 'One-Time Lawn',
          scheduled_date: '2026-08-15',
          first_name: 'Booked',
          last_name: 'Soon',
          email: 'soon@example.com',
          phone: '+19415550666',
          latitude: 27.10,
          longitude: -82.45,
          active: false,
          pipeline_stage: 'past_customer',
          waveguard_tier: null,
          monthly_rate: 0,
        },
      ]],
      scheduled_services: [[{ customer_id: 'cust-upcoming' }]],
      estimates: [[]],
    });

    const lapsed = await loadLapsedOneTimeCustomers(conn, NOW, new Set(['cust-skip']));
    expect(lapsed).toHaveLength(1);
    expect(lapsed[0]).toMatchObject({
      kind: 'lapsed_customer',
      id: 'cust-lapsed',
      label: 'One-Time Pest Control',
    });

    const lapsedQuery = conn.mock.results[0].value;
    expect(lapsedQuery.whereRaw).toHaveBeenCalledWith(expect.stringContaining('c.active IS TRUE'), expect.any(Array));
    expect(lapsedQuery.whereNotIn).toHaveBeenCalledWith('ss.customer_id', ['cust-skip']);
    const upcomingQuery = conn.mock.results[1].value;
    const statusWhereCalls = [];
    const subQueryCapture = {
      whereIn: jest.fn((col, vals) => { statusWhereCalls.push([col, vals]); return subQueryCapture; }),
      orWhere: jest.fn(() => subQueryCapture),
    };
    const wherePredicate = upcomingQuery.where.mock.calls[0][0];
    wherePredicate(subQueryCapture);
    expect(statusWhereCalls).toContainEqual(['status', ['pending', 'confirmed', 'en_route', 'on_site']]);
  });

  test('matchWinbackToBlocks filters to nearby <= 20 min candidates using day stops', async () => {
    const conn = makeConn({
      'estimates as e': [[
        {
          id: 'est-near',
          customer_id: 'c-near',
          token: 't1',
          first_name: 'Near',
          last_name: 'Customer',
          cust_email: 'near@example.com',
          cust_phone: '+19415550777',
          service_interest: 'Lawn Care',
          monthly_total: 42,
          created_at: '2026-10-01T12:00:00Z',
          latitude: 27.337,
          longitude: -82.531,
        },
        {
          id: 'est-far',
          customer_id: 'c-far',
          token: 't2',
          first_name: 'Far',
          last_name: 'Customer',
          cust_email: 'far@example.com',
          cust_phone: '+19415550888',
          service_interest: 'Pest Control',
          monthly_total: 40,
          created_at: '2026-10-01T12:00:00Z',
          latitude: 26.15,
          longitude: -81.79,
        },
      ]],
      estimates: [[], []],
      scheduled_services: [[], []],
      'scheduled_services as ss': [[]],
    });
    mockLoadHomes.mockResolvedValue(new Map());
    mockDayStops.mockResolvedValue([{ technician_id: 'tech-2', lat: 27.3364, lng: -82.5307 }]);

    const matched = await matchWinbackToBlocks(conn, [BLOCK], NOW);
    expect(matched.byBlock).toHaveLength(1);
    expect(matched.byBlock[0]).toHaveLength(1);
    expect(matched.byBlock[0][0].id).toBe('est-near');
    expect(matched.byBlock[0][0].addedDriveMin).toBeLessThanOrEqual(MAX_DRIVE_MIN);
    expect(matched.counts).toMatchObject({
      expiredQuotesChecked: 2,
      expiredQuotesFitted: 1,
      lapsedChecked: 0,
      lapsedFitted: 0,
    });
  });
});
