const {
  runCardPauseTruncationCheck,
  OPS_KEY,
  DEPLOY_FLOOR_ISO,
  RETIRES_AFTER_ET,
} = require('../services/card-pause-truncation-check');

function makeKnex({ callRows = [] } = {}) {
  const knex = jest.fn(() => {
    const chain = {
      where: jest.fn(() => chain),
      whereRaw: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      select: jest.fn(async () => callRows),
    };
    return chain;
  });
  knex.raw = (sql) => sql;
  return knex;
}

describe('card-pause-truncation-check (bounded, deploy-floor, read-only)', () => {
  test('uses DEPLOY_FLOOR_ISO (capturing deployment-day calls) and retires cleanly when 0 post-deploy pauses exist', async () => {
    const now = new Date('2026-12-18T04:30:00.000Z');
    const knex = makeKnex({ callRows: [] });
    const deliver = jest.fn();
    const retire = jest.fn(async () => ({ closed: 0 }));
    const res = await runCardPauseTruncationCheck({ knex, now, deliver, retire });
    expect(res.retired).toBe(false);
    expect(res.since).toBe(DEPLOY_FLOOR_ISO);
    expect(res.stats.total).toBe(0);
    expect(retire).toHaveBeenCalledWith(OPS_KEY);
    expect(deliver).not.toHaveBeenCalled();
  });

  test('self-retires and skips queries after RETIRES_AFTER_ET', async () => {
    const knex = makeKnex({ callRows: [{ id: 'c1' }] });
    const deliver = jest.fn();
    const retire = jest.fn(async () => ({ closed: 1 }));
    const res = await runCardPauseTruncationCheck({
      knex,
      now: new Date('2027-01-07T04:30:00.000Z'),
      deliver,
      retire,
    });
    expect(RETIRES_AFTER_ET).toBe('2027-01-05');
    expect(res.retired).toBe(true);
    expect(knex).not.toHaveBeenCalled();
    expect(retire).toHaveBeenCalledWith(OPS_KEY);
    expect(deliver).not.toHaveBeenCalled();
  });

  test('classifies live-only PAN blocks as panBlocked, counts partial coverage as unrecovered, and aggregates beyond 20 rows', async () => {
    const callRows = [
      { id: 'c1', supplemented: true, uncovered_windows: 0, pan_detected: false, quarantined: false, advisory_card_status: null, advisory_card_reason: null },
      { id: 'c-partial', supplemented: true, uncovered_windows: 1, pan_detected: false, quarantined: false, advisory_card_status: 'open', advisory_card_reason: 'partial_pause_window_coverage' },
      { id: 'c2', supplemented: false, uncovered_windows: 0, pan_detected: false, quarantined: false, advisory_card_status: 'open', advisory_card_reason: 'pan_masked_in_live_utterances' },
      ...Array.from({ length: 22 }, (_, i) => ({
        id: `unrec-${i}`,
        supplemented: false,
        uncovered_windows: 0,
        pan_detected: false,
        quarantined: false,
        advisory_card_status: 'open',
        advisory_card_reason: 'live_utterances_missing_or_purged',
      })),
    ];
    const knex = makeKnex({ callRows });
    const deliver = jest.fn(async (opts) => ({ ok: true, subject: opts.subject, itemKeys: opts.itemKeys }));
    const retire = jest.fn();
    const res = await runCardPauseTruncationCheck({
      knex,
      now: new Date('2026-12-20T04:30:00.000Z'),
      deliver,
      retire,
    });
    expect(res.stats.total).toBe(25);
    expect(res.stats.supplemented).toBe(1);
    expect(res.stats.partial).toBe(1);
    expect(res.stats.panBlocked).toBe(1);
    expect(res.stats.unrecoveredIds).toHaveLength(23);
    expect(res.stats.unrecoveredIds).toContain('c-partial');
    expect(res.stats.unrecoveredIds).not.toContain('c2');
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
      fallOff: true,
      key: OPS_KEY,
      count: 25,
    }));
    expect(deliver.mock.calls[0][0].itemKeys).toHaveLength(20);
    expect(retire).not.toHaveBeenCalled();
  });
});
