'use strict';

jest.mock('../services/admin-alert-episodes', () => ({
  openAdminAlertKeys: jest.fn(async () => []),
  closeAdminAlertKeys: jest.fn(async () => 0),
}));

const episodes = require('../services/admin-alert-episodes');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const { recordingKey } = require('../services/call-sound-check');
const {
  runWeeklyRiskyClaimBell,
  KEY_PREFIX,
  _private,
} = require('../services/call-risky-claim-weekly');

function makeFakeConn(rows) {
  const chain = {
    leftJoin: () => chain,
    where: () => chain,
    whereRaw: () => chain,
    orderBy: () => chain,
    select: async () => rows,
  };
  return () => chain;
}

describe('call-risky-claim-weekly', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    episodes.openAdminAlertKeys.mockResolvedValue([]);
    episodes.closeAdminAlertKeys.mockResolvedValue(0);
  });

  test('stays quiet when zero risky claims were flagged in the trailing week', async () => {
    const alertFn = jest.fn();
    const conn = makeFakeConn([
      {
        id: 'call-safe',
        created_at: '2026-12-15T16:00:00Z',
        direction: 'inbound',
        customer_id: 'cust-1',
        first_name: 'Alex',
        last_name: 'Rivera',
        recording_url: 'https://example.invalid/rec-safe.mp3',
        metadata: {
          sound_check: {
            status: 'done',
            recording_key: recordingKey('https://example.invalid/rec-safe.mp3'),
            note: {
              no_conversation: false,
              caller_upset: true,
              risky_claim: { flag: false, what: null },
            },
          },
        },
      },
    ]);

    const res = await runWeeklyRiskyClaimBell({
      now: new Date('2026-12-21T12:30:00Z'), // Mon Dec 21 7:30 AM ET
      conn,
      alertFn,
    });
    expect(res).toEqual({ claims: 0, upsetCount: 1, outcome: 'no_claims' });
    expect(alertFn).not.toHaveBeenCalled();
  });

  test('raises ONE admin-only bell listing flagged safety claims with short names and deep links', async () => {
    episodes.openAdminAlertKeys.mockResolvedValue([`${KEY_PREFIX}2026-12-07`]);
    const alertFn = jest.fn(async (_cat, spec) => {
      composeAdminAlert(spec);
      return { id: 'notif-rc-1', deduped: false };
    });
    const conn = makeFakeConn([
      {
        id: 'call-risky-1',
        created_at: '2026-12-16T18:15:00Z',
        direction: 'inbound',
        customer_id: 'cust-10',
        first_name: 'Jordan',
        last_name: 'Patel',
        recording_url: 'https://example.invalid/rec-risky-1.mp3',
        metadata: {
          sound_check: {
            status: 'done',
            recording_key: recordingKey('https://example.invalid/rec-risky-1.mp3'),
            note: {
              no_conversation: false,
              caller_upset: false,
              risky_claim: {
                flag: true,
                what: 'The employee claimed the spray is 100% safe for pets to eat.',
              },
            },
          },
        },
      },
      {
        id: 'call-stale-recording',
        created_at: '2026-12-16T18:30:00Z',
        direction: 'inbound',
        customer_id: 'cust-11',
        first_name: 'Taylor',
        last_name: 'Stale',
        recording_url: 'https://example.invalid/rec-replaced.mp3',
        metadata: {
          sound_check: {
            status: 'done',
            recording_key: recordingKey('https://example.invalid/rec-old.mp3'),
            note: {
              no_conversation: false,
              risky_claim: { flag: true, what: 'Obsolete replaced recording claim' },
            },
          },
        },
      },
      {
        id: 'call-demo',
        created_at: '2026-12-16T19:00:00Z',
        direction: 'inbound',
        customer_id: '3274944a-f509-413c-9dee-a8b0cdb16493', // internal demo account — filtered
        first_name: 'Demo',
        last_name: 'Account',
        email: 'appreview+demo@wavespestcontrol.com',
        recording_url: 'https://example.invalid/rec-demo.mp3',
        metadata: {
          sound_check: {
            status: 'done',
            recording_key: recordingKey('https://example.invalid/rec-demo.mp3'),
            note: {
              no_conversation: false,
              risky_claim: { flag: true, what: 'Demo noise' },
            },
          },
        },
      },
    ]);

    const res = await runWeeklyRiskyClaimBell({
      now: new Date('2026-12-21T12:30:00Z'),
      conn,
      alertFn,
    });
    expect(res).toEqual({ claims: 1, upsetCount: 0, outcome: 'raised' });
    expect(alertFn).toHaveBeenCalledTimes(1);

    const [category, spec, opts] = alertFn.mock.calls[0];
    expect(category).toBe('comms');
    expect(spec.area).toBe('Comms');
    expect(spec.severity).toBe('needs-you');
    expect(() => composeAdminAlert(spec)).not.toThrow();
    expect(spec.who).toBe('person');
    expect(spec.link).toBe('/admin/communications#tab=calls&call=call-risky-1');
    expect(opts.bell).toBe(true);
    expect(opts.dedupeKey).toBe(`${KEY_PREFIX}2026-12-14`);
    expect(opts.detail).toContain('Jordan P.');
    expect(opts.detail).not.toContain('Patel');
    expect(opts.detail).toContain('100% safe for pets to eat');
    expect(opts.detail).not.toContain('Demo noise');
    expect(episodes.closeAdminAlertKeys).toHaveBeenCalledWith(
      conn,
      [`${KEY_PREFIX}2026-12-07`],
      'replaced',
      expect.any(Object),
    );
  });

  test('reportWeek selects trailing Eastern Monday through Sunday', () => {
    const week = _private.reportWeek(new Date('2026-12-21T12:30:00Z'));
    expect(week.start).toBe('2026-12-14');
    expect(week.sunday).toBe('2026-12-20');
  });

  test('composeWeeklyRiskyClaims sanitizes risky excerpts so composeAdminAlert never rejects them', () => {
    const { spec } = _private.composeWeeklyRiskyClaims(
      { start: '2026-12-14', sunday: '2026-12-20' },
      {
        claims: [{
          callLogId: 'c-1',
          createdAt: new Date('2026-12-15T15:00:00Z'),
          caller: 'Jordan P.',
          what: '[FLAG] 100% pet_safe! Guaranteed zero bugs on 2026-12-15. Extra sentence.',
          link: '/admin/communications#tab=calls&call=c-1',
        }],
        upsetCount: 1,
      },
    );
    expect(() => composeAdminAlert(spec)).not.toThrow();
  });
});
