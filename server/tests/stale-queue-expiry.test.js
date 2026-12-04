'use strict';

const mockRecordAuditEvent = jest.fn().mockResolvedValue(undefined);
jest.mock('../services/audit-log', () => ({ recordAuditEvent: (...args) => mockRecordAuditEvent(...args) }));

const expiry = require('../services/stale-queue-expiry');

function createFakeConn({ draftCount = 0, triageCount = 0 } = {}) {
  const calls = [];
  const conn = (table) => {
    const ctx = { table, where: [], updatePatch: null };
    const builder = {
      where(...args) { ctx.where.push(args); return builder; },
      async update(patch) {
        ctx.updatePatch = patch;
        calls.push(ctx);
        return table === 'message_drafts' ? draftCount : triageCount;
      },
    };
    return builder;
  };
  conn.raw = (sql, bindings) => ({ sql, bindings });
  return { conn, calls };
}

describe('stale-queue-expiry', () => {
  beforeEach(() => jest.clearAllMocks());

  test('expires pending AI message drafts older than 48 hours and dismisses open triage items older than 30 days', async () => {
    const now = new Date('2026-12-04T06:47:00.000Z');
    const { conn, calls } = createFakeConn({ draftCount: 12, triageCount: 4 });

    const res = await expiry.runStaleQueueExpiry({ conn, now });

    expect(res).toEqual({ expiredDrafts: 12, expiredTriage: 4 });
    expect(calls).toHaveLength(2);

    const draftCall = calls[0];
    expect(draftCall.table).toBe('message_drafts');
    expect(draftCall.where).toEqual([
      ['status', 'pending'],
      ['created_at', '<', new Date('2026-12-02T06:47:00.000Z')],
    ]);
    expect(draftCall.updatePatch.status).toBe('rejected');
    expect(JSON.parse(draftCall.updatePatch.flags.bindings[0])).toMatchObject({
      stale_expired: true,
      stale_expired_reason: 'pending_over_48h',
    });

    const triageCall = calls[1];
    expect(triageCall.table).toBe('triage_items');
    expect(triageCall.where).toEqual([
      ['status', 'open'],
      ['created_at', '<', new Date('2026-11-04T06:47:00.000Z')],
    ]);
    expect(triageCall.updatePatch).toMatchObject({
      status: 'dismissed',
      resolution_source: 'auto_stale_expiry',
      resolution_rule: 'stale_30d',
    });

    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'stale_queue_expiry.run',
      metadata: expect.objectContaining({ expired_drafts: 12, expired_triage: 4 }),
    }));
  });

  test('skips audit log when nothing expired', async () => {
    const { conn } = createFakeConn({ draftCount: 0, triageCount: 0 });
    const res = await expiry.runStaleQueueExpiry({ conn, now: new Date('2026-12-04T06:47:00.000Z') });
    expect(res).toEqual({ expiredDrafts: 0, expiredTriage: 0 });
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });
});
