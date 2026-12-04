'use strict';

const fs = require('fs');
const path = require('path');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const mockNotifyAdmin = jest.fn(async () => ({ id: 'notif-new' }));
const mockAdminBodyColumns = jest.fn((_cat, body) => ({ body }));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: mockNotifyAdmin,
  adminBodyColumns: mockAdminBodyColumns,
}));

const dbRows = { existing: null, updates: [] };
jest.mock('../models/db', () => {
  const fn = jest.fn(() => {
    const chain = {
      where: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      first: jest.fn(async () => dbRows.existing),
      update: jest.fn(async (patch) => { dbRows.updates.push(patch); return 1; }),
    };
    return chain;
  });
  return fn;
});

const { notify } = require('../services/estimator-engine');

describe('estimator-engine notify activityOnly (owner 2026-12-03 "cut both")', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    dbRows.existing = null;
    dbRows.updates = [];
  });

  test('activityOnly=true writes feed:activity and quiet:true on fresh insert', async () => {
    const ok = await notify({
      call: { twilio_call_sid: 'CA-blocked-1' },
      context: { lead: { id: 'lead-1' } },
      title: 'Quote promised on call — estimate already open',
      body: 'Caller already has an open quote.',
      lane: 'red',
      quotePromised: true,
      activityOnly: true,
    });
    expect(ok).toBe(true);
    expect(mockNotifyAdmin).toHaveBeenCalledWith(
      'lead',
      'Quote promised on call — estimate already open',
      'Caller already has an open quote.',
      expect.objectContaining({
        metadata: expect.objectContaining({
          callSid: 'CA-blocked-1',
          feed: 'activity',
          quiet: true,
          promise: true,
        }),
      }),
    );
  });

  test('in-place upgrade to activityOnly moves an existing row to Activity without clearing read_at, and a non-activityOnly upgrade restores main-bell visibility', async () => {
    dbRows.existing = {
      id: 'notif-existing',
      metadata: { callSid: 'CA-blocked-2', quote_promised: true },
      read_at: '2026-12-03T15:00:00Z',
    };
    await notify({
      call: { twilio_call_sid: 'CA-blocked-2' },
      context: {},
      title: 'Quote promised on call — estimate already open',
      body: 'Open quote exists.',
      lane: 'red',
      quotePromised: true,
      activityOnly: true,
    });
    expect(dbRows.updates).toHaveLength(1);
    const meta1 = JSON.parse(dbRows.updates[0].metadata);
    expect(meta1).toMatchObject({ feed: 'activity', quiet: true });
    expect(dbRows.updates[0].read_at).toBeUndefined();

    // Upgrading an Activity-only row back to a real draft bell strips stale feed/quiet and re-surfaces unread.
    dbRows.existing = {
      id: 'notif-existing',
      metadata: { callSid: 'CA-blocked-2', estimator_engine: true, feed: 'activity', quiet: true },
    };
    await notify({
      call: { twilio_call_sid: 'CA-blocked-2' },
      context: {},
      title: 'AI estimate draft needs review — $120/mo',
      body: 'Draft ready.',
      lane: 'yellow',
      estimateId: 'est-99',
      quotePromised: true,
      forceUpdate: true,
      activityOnly: false,
    });
    expect(dbRows.updates).toHaveLength(2);
    const meta2 = JSON.parse(dbRows.updates[1].metadata);
    expect(meta2.feed).toBeUndefined();
    expect(meta2.quiet).toBeUndefined();
    expect(dbRows.updates[1].read_at).toBeNull();
  });

  test('both blockedTitle call sites wire activityOnly for call-origin duplicate bells', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/estimator-engine/index.js'), 'utf8');
    const matches = src.match(/title:\s*S\.blockedTitle[\s\S]{0,220}activityOnly:\s*origin\.channel === 'call'/g) || [];
    expect(matches).toHaveLength(2);
  });
});
