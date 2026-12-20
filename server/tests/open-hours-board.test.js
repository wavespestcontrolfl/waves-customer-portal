const { getOpenHoursBoard, _internals } = require('../services/day-replan/open-hours-board');

jest.mock('../services/day-replan/open-blocks-alert', () => {
  const actual = jest.requireActual('../services/day-replan/open-blocks-alert');
  return {
    ...actual,
    buildOpenBlocksSnapshot: jest.fn(),
  };
});

const { buildOpenBlocksSnapshot } = require('../services/day-replan/open-blocks-alert');

function mockConn({ estimates = [], leads = [], visits = [] } = {}) {
  const rowsByTable = { estimates, leads, scheduled_services: visits };
  return (tableRaw) => {
    const table = String(tableRaw).split(' ')[0];
    const rows = rowsByTable[table] || [];
    const chain = {
      leftJoin: () => chain,
      whereIn: () => chain,
      select: async () => rows,
    };
    return chain;
  };
}

describe('open-hours-board', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('enriches matched estimates, leads, and movable visits with customer contact, price, and Waves-only draftText', async () => {
    buildOpenBlocksSnapshot.mockResolvedValue({
      fresh: [{ run_id: 'r1' }],
      sum: { totalMin: 180, slots: 2, blocks: [{ day: '2026-11-30', tech: 'Adam', techId: 't1', start: 600, min: 180, source: 'plan' }] },
      listed: [{ day: '2026-11-30', tech: 'Adam', techId: 't1', start: 600, min: 180, source: 'plan' }],
      fill: {
        checked: 2,
        fitted: 1,
        leads: { checked: 2, fitted: 2 },
        visits: { checked: 1, fitted: 1, remindersOff: 0, sharedDay: 0 },
        rain: { checked: true, leftOut: 0 },
        byBlock: [[
          { kind: 'estimate', id: 'est-1', name: 'Sam Taylor', label: 'Quarterly Pest', length: 60, onSiteMin: 25, addedDriveMin: 4, windowStart: '10:00', startMin: 600, endMin: 660 },
          { kind: 'visit', id: 'vis-1', name: 'Pat Lee', label: 'Bi-Monthly Pest', length: 60, onSiteMin: 25, addedDriveMin: 6, windowStart: '11:00', startMin: 660, endMin: 720, from: { day: '2026-12-03', start: 780 } },
          { kind: 'lead', id: 'lead-1', name: 'Riley Cole', label: 'WDO Inspection Service', length: 60, onSiteMin: 45, addedDriveMin: 5, windowStart: '12:00', startMin: 720, endMin: 780 },
          { kind: 'lead', id: 'lead-2', name: 'Morgan Ray', label: 'Waves Assessment', length: 60, onSiteMin: 30, addedDriveMin: 5, windowStart: '12:00', startMin: 720, endMin: 780 },
        ]],
      },
    });

    const conn = mockConn({
      estimates: [{ id: 'est-1', customer_id: 'cust-1', token: 'tok1', monthly_total: 40, onetime_total: 99, cust_phone: '+19415550100', cust_city: 'Bradenton' }],
      visits: [{ id: 'vis-1', customer_id: 'cust-2', estimated_price: 115, cust_phone: '+19415550200', cust_city: 'Sarasota' }],
      leads: [
        { id: 'lead-1', customer_id: 'cust-3', cust_phone: '+19415550300', cust_city: 'Venice' },
        { id: 'lead-2', customer_id: 'cust-4', cust_phone: '+19415550400', cust_city: 'Nokomis' },
      ],
    });

    const board = await getOpenHoursBoard({ conn, now: new Date('2026-11-29T12:00:00Z') });

    expect(buildOpenBlocksSnapshot).toHaveBeenCalledWith({ conn, now: expect.any(Date), live: true });
    expect(board.totalOpenHours).toBe(3);
    expect(board.slots).toBe(2);
    expect(board.blocks).toHaveLength(1);
    expect(board.blocks[0]).toMatchObject({ techName: 'Adam', startLabel: '10:00 AM', endMin: 780, endLabel: '1:00 PM' });
    expect(board.blocks[0].candidates).toHaveLength(4);

    const [est, visit, wdoLead, assessLead] = board.blocks[0].candidates;
    expect(est.customerId).toBe('cust-1');
    expect(est.priceDollars).toBeNull();
    expect(est.priceLabel).toBe('$40/mo + $99 one-time');
    expect(est.draftText).toContain('Waves');
    expect(est.draftText).not.toMatch(/Waves Pest Control|Adam/i);

    expect(visit.customerId).toBe('cust-2');
    expect(visit.priceDollars).toBe(115);
    expect(visit.priceLabel).toBe('$115');
    expect(visit.from.day).toBe('2026-12-03');
    expect(visit.draftText).toContain('move your Bi-Monthly Pest up');

    expect(wdoLead.draftText).toContain('WDO Inspection Service');
    expect(wdoLead.draftText).not.toContain('free Waves Assessment');
    expect(assessLead.draftText).toContain('free Waves Assessment');
  });

  test('returns empty candidates safely when no fill matches or blocks exist', async () => {
    buildOpenBlocksSnapshot.mockResolvedValue({
      fresh: null,
      sum: { totalMin: 0, slots: 0, blocks: [] },
      listed: [],
      fill: null,
    });
    const board = await getOpenHoursBoard({ conn: mockConn(), now: new Date('2026-11-29T12:00:00Z') });
    expect(board.blocks).toEqual([]);
    expect(board.totalOpenMin).toBe(0);
    expect(board.winbackFailed).toBe(false);
    expect(_internals.estimatePriceLabel({ monthly_total: 0, annual_total: 480 })).toBe('$480/yr');
    expect(_internals.estimatePriceLabel({ monthly_total: 40, annual_total: 480, onetime_total: 99 })).toBe('$40/mo + $99 one-time');
  });

  test('says when expired quotes and lapsed customers could not be checked', async () => {
    const listed = [{ day: '2026-11-30', tech: 'Adam', techId: 't1', start: 600, min: 180, source: 'plan' }];
    buildOpenBlocksSnapshot.mockResolvedValue({ fresh: null, sum: { totalMin: 180, slots: 2, blocks: listed }, listed, fill: null });
    const conn = () => { throw new Error('read failed'); };
    const board = await getOpenHoursBoard({ conn, now: new Date('2026-11-29T12:00:00Z') });
    expect(board.winbackFailed).toBe(true);
    expect(board.blocks).toHaveLength(1);
  });

  test('throws when live opening rules fail to read instead of reporting zero open hours', async () => {
    buildOpenBlocksSnapshot.mockResolvedValue({
      fresh: null,
      rulesRead: false,
      sum: { totalMin: 0, slots: 0, blocks: [] },
      listed: [],
      fill: null,
    });
    await expect(getOpenHoursBoard({ conn: mockConn(), now: new Date('2026-11-29T12:00:00Z') }))
      .rejects.toThrow('Could not read live schedule openings right now.');
  });
});
