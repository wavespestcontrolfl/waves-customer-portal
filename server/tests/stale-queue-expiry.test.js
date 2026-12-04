'use strict';

const mockRecordAuditEvent = jest.fn().mockResolvedValue(undefined);
jest.mock('../services/audit-log', () => ({ recordAuditEvent: (...args) => mockRecordAuditEvent(...args) }));

const expiry = require('../services/stale-queue-expiry');

function createFakeConn({ draftCount = 0 } = {}) {
  const calls = [];
  const conn = (table) => {
    const ctx = { table, where: [], whereRaw: [], updatePatch: null };
    const builder = {
      where(...args) { ctx.where.push(args); return builder; },
      whereRaw(sql, bindings) { ctx.whereRaw.push({ sql, bindings }); return builder; },
      async update(patch) {
        ctx.updatePatch = patch;
        calls.push(ctx);
        return draftCount;
      },
    };
    return builder;
  };
  conn.raw = (sql, bindings) => ({ sql, bindings });
  return { conn, calls };
}

describe('stale-queue-expiry', () => {
  beforeEach(() => jest.clearAllMocks());

  test('expires pending AI message drafts older than 48h respecting flags.refreshed_at and preserving array/object flags', async () => {
    const now = new Date('2026-12-04T06:47:00.000Z');
    const { conn, calls } = createFakeConn({ draftCount: 12 });

    const res = await expiry.runStaleQueueExpiry({ conn, now });

    expect(res).toEqual({ expiredDrafts: 12 });
    expect(calls).toHaveLength(1);

    const draftCall = calls[0];
    expect(draftCall.table).toBe('message_drafts');
    expect(draftCall.where).toEqual([['status', 'pending']]);
    expect(draftCall.whereRaw[0].sql).toContain("flags->>'refreshed_at'");
    expect(draftCall.whereRaw[0].bindings).toEqual([new Date('2026-12-02T06:47:00.000Z')]);
    expect(draftCall.updatePatch.status).toBe('rejected');
    expect(draftCall.updatePatch.flags.sql).toContain("jsonb_typeof(flags) = 'array'");
    expect(JSON.parse(draftCall.updatePatch.flags.bindings[0])).toEqual(['stale_expired_48h']);
    expect(JSON.parse(draftCall.updatePatch.flags.bindings[1])).toMatchObject({
      stale_expired: true,
      stale_expired_reason: 'pending_over_48h',
    });

    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'stale_queue_expiry.run',
      metadata: expect.objectContaining({ expired_drafts: 12, draft_stale_hours: 48 }),
    }));
  });

  test('skips audit log when nothing expired', async () => {
    const { conn } = createFakeConn({ draftCount: 0 });
    const res = await expiry.runStaleQueueExpiry({ conn, now: new Date('2026-12-04T06:47:00.000Z') });
    expect(res).toEqual({ expiredDrafts: 0 });
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });
});
