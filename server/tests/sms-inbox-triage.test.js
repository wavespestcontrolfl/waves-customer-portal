const {
  clearThreadAfterHumanReply,
  setConversationInboxTriage,
  loadNeedsReplyConversationIds,
  effectiveNeedsReplyCutoff,
} = require('../services/sms-inbox-triage');

const CONV_A = '11111111-1111-4111-8111-111111111111';
const CONV_B = '22222222-2222-4222-8222-222222222222';
const ACTOR_ID = '33333333-3333-4333-8333-333333333333';

function makeMockDb({ updateSink = [], convRows = [], pinnedIds = [] } = {}) {
  const db = jest.fn((table) => {
    const chain = {
      whereIn: jest.fn(() => chain),
      where: jest.fn(() => chain),
      whereNotNull: jest.fn(() => chain),
      whereNull: jest.fn(() => chain),
      whereRaw: jest.fn(() => chain),
      orWhereRaw: jest.fn(() => chain),
      leftJoin: jest.fn(() => chain),
      join: jest.fn(() => chain),
      joinRaw: jest.fn(() => chain),
      distinct: jest.fn(() => chain),
      select: jest.fn(async () => (table === 'conversations'
        ? pinnedIds.map((id) => ({ id, inbox_pinned_at: '2026-12-09T10:00:00Z', inbox_handled_at: null, metadata: null }))
        : convRows)),
      pluck: jest.fn(async () => (table.startsWith('conversations') ? pinnedIds : [])),
      update: jest.fn(async (patch) => {
        updateSink.push({ table, patch });
        return 1;
      }),
    };
    return chain;
  });
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  return db;
}

describe('sms-inbox-triage', () => {
  test('GUARD: automated system sends NEVER clear unread state or unpin', async () => {
    const updates = [];
    const db = makeMockDb({ updateSink: updates });
    const markInboundSmsRead = jest.fn();

    for (const source of ['appointment_reminder_24h', 'tech_en_route', 'visit_move_script', 'scheduled_sms_cron', '', null]) {
      const res = await clearThreadAfterHumanReply({
        source,
        conversationIds: [CONV_A],
        adminUserId: ACTOR_ID,
        db,
        markInboundSmsRead,
      });
      expect(res.cleared).toBe(false);
      expect(res.reason).toBe('non_human_source');
    }
    expect(markInboundSmsRead).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  test('human reply marks prior inbound read bounded to screen replyToCreatedAt (prevents send race)', async () => {
    const updates = [];
    const db = makeMockDb({ updateSink: updates });
    const markInboundSmsRead = jest.fn(async () => ({ updated: 2, notificationsCleared: 1 }));

    const screenBoundary = '2026-12-08T15:00:00.000Z';
    const expectedInclusive = '2026-12-08T15:00:00.001Z';
    const sendStartedAt = new Date('2026-12-08T15:00:10.000Z');
    const res = await clearThreadAfterHumanReply({
      source: 'admin_communications_manual_sms',
      conversationIds: [CONV_A],
      replyToCreatedAt: screenBoundary,
      sendStartedAt,
      adminUserId: ACTOR_ID,
      role: 'admin',
      db,
      markInboundSmsRead,
    });

    expect(res.cleared).toBe(true);
    expect(res.readBefore).toBe(expectedInclusive);
    expect(markInboundSmsRead).toHaveBeenCalledWith({
      conversationIds: [CONV_A],
      readBefore: new Date(expectedInclusive),
      adminUserId: ACTOR_ID,
      role: 'admin',
    });
    expect(updates).toHaveLength(1);
    expect(updates[0].patch.inbox_pinned_at).toBeNull();
  });

  test('human reply clamps future replyToCreatedAt to sendStartedAt', async () => {
    const db = makeMockDb();
    const markInboundSmsRead = jest.fn(async () => ({ updated: 1, notificationsCleared: 0 }));

    const sendStartedAt = new Date('2026-12-08T15:00:10.000Z');
    const futureBoundary = '2026-12-08T15:05:00.000Z';
    const res = await clearThreadAfterHumanReply({
      source: 'intelligence_bar_comms_send_sms',
      conversationIds: [CONV_A],
      replyToCreatedAt: futureBoundary,
      sendStartedAt,
      adminUserId: ACTOR_ID,
      db,
      markInboundSmsRead,
    });

    expect(res.readBefore).toBe(new Date(sendStartedAt.getTime() + 1).toISOString());
  });

  test('P0 GUARD: technician reply with no authorized customerId clears nothing (never phone-scans other customers)', async () => {
    const db = makeMockDb({ pinnedIds: [CONV_A] });
    const markInboundSmsRead = jest.fn();

    const res = await clearThreadAfterHumanReply({
      source: 'admin_communications_manual_sms',
      phone: '+19415550101',
      customerId: null,
      role: 'technician',
      isTechnician: true,
      adminUserId: ACTOR_ID,
      db,
      markInboundSmsRead,
    });

    expect(res.cleared).toBe(false);
    expect(res.reason).toBe('no_conversation');
    expect(markInboundSmsRead).not.toHaveBeenCalled();
  });

  test('Done stamps inbox_handled_at + actor, clears pin, and marks inbound read', async () => {
    const updates = [];
    const db = makeMockDb({ updateSink: updates });
    const markInboundSmsRead = jest.fn(async () => ({ updated: 3, notificationsCleared: 1 }));

    const res = await setConversationInboxTriage({
      conversationIds: [CONV_A],
      action: 'done',
      readBefore: '2026-12-08T16:00:00.000Z',
      adminUserId: ACTOR_ID,
      role: 'admin',
      db,
      markInboundSmsRead,
    });

    expect(res.action).toBe('done');
    expect(res.inboxHandledBy).toBe(ACTOR_ID);
    expect(updates).toHaveLength(1);
    expect(updates[0].patch.inbox_handled_by).toBe(ACTOR_ID);
    expect(updates[0].patch.inbox_pinned_at).toBeNull();
    expect(markInboundSmsRead).toHaveBeenCalledTimes(1);
  });

  test('Done with contactPhone resolves peer via phoneIdentityKey and writes atomic jsonb_set', async () => {
    const updates = [];
    const db = makeMockDb({
      updateSink: updates,
      convRows: [{ id: '44444444-4444-4444-8444-444444444444', conversation_id: CONV_A, is_read: false }],
    });
    const markInboundSmsRead = jest.fn(async () => ({ updated: 1, notificationsCleared: 1 }));

    const res = await setConversationInboxTriage({
      conversationIds: [CONV_A],
      contactPhone: '+1 (941) 555-0199',
      action: 'done',
      readBefore: '2026-12-08T16:00:00.000Z',
      adminUserId: ACTOR_ID,
      role: 'admin',
      db,
      markInboundSmsRead,
    });

    expect(res.action).toBe('done');
    expect(res.conversationIds).toEqual(expect.arrayContaining([CONV_A]));
    expect(markInboundSmsRead).toHaveBeenCalledWith({
      messageIds: ['44444444-4444-4444-8444-444444444444'],
      adminUserId: ACTOR_ID,
      role: 'admin',
    });
    expect(db.raw).toHaveBeenCalledWith(expect.stringContaining('jsonb_set'), expect.arrayContaining(['9415550199']));
  });

  test('Done with contactPhone persists handled boundary across additional peer conversations resolved by phone', async () => {
    const updates = [];
    const db = makeMockDb({
      updateSink: updates,
      convRows: [{ id: '44444444-4444-4444-8444-444444444444', conversation_id: CONV_B, is_read: false }],
    });
    const markInboundSmsRead = jest.fn(async () => ({ updated: 1, notificationsCleared: 0 }));

    const res = await setConversationInboxTriage({
      conversationIds: [CONV_A],
      contactPhone: '+1 (941) 555-0199',
      action: 'done',
      readBefore: '2026-12-08T16:00:00.000Z',
      adminUserId: ACTOR_ID,
      role: 'admin',
      db,
      markInboundSmsRead,
    });

    expect(res.conversationIds).toEqual(expect.arrayContaining([CONV_A, CONV_B]));
  });

  test('Keep on top (pin) sets inbox_pinned_at without marking read or sending SMS', async () => {
    const updates = [];
    const db = makeMockDb({ updateSink: updates });
    const markInboundSmsRead = jest.fn();

    const res = await setConversationInboxTriage({
      conversationIds: [CONV_A],
      action: 'pin',
      adminUserId: ACTOR_ID,
      db,
      markInboundSmsRead,
    });

    expect(res.action).toBe('pin');
    expect(res.inboxPinnedAt).toBeTruthy();
    expect(updates[0].patch.inbox_handled_at).toBeNull();
    expect(markInboundSmsRead).not.toHaveBeenCalled();
  });

  test('invalid triage action rejects with 400', async () => {
    await expect(setConversationInboxTriage({
      conversationIds: [CONV_A],
      action: 'delete',
      db: makeMockDb(),
    })).rejects.toMatchObject({ status: 400 });
  });

  test('loadNeedsReplyConversationIds excludes handled threads unless newer inbound arrived, and includes pinned', async () => {
    const db = makeMockDb({
      convRows: [
        { id: CONV_A, inbound_at: '2026-12-08T14:00:00Z', inbox_handled_at: '2026-12-08T15:00:00Z' }, // handled after inbound -> excluded
        { id: CONV_B, inbound_at: '2026-12-08T16:00:00Z', inbox_handled_at: '2026-12-08T15:00:00Z' }, // newer inbound -> reopened!
      ],
      pinnedIds: [CONV_A], // explicitly pinned -> included
    });
    const loadPendingSmsConversations = jest.fn(async () => [
      { id: 'msg-1', source: 'canonical' },
      { id: 'msg-2', source: 'canonical' },
    ]);

    const ids = await loadNeedsReplyConversationIds({
      db,
      loadPendingSmsConversations,
      now: new Date('2026-12-09T12:00:00Z'),
    });

    expect(ids).toEqual(expect.arrayContaining([CONV_A, CONV_B]));
    expect(effectiveNeedsReplyCutoff(new Date('2026-12-09T12:00:00Z')).toISOString()).toBe('2026-12-08T00:00:00.000Z');
  });

  test('human reply to outbound-only pinned thread resolves and clears pin without inbound history', async () => {
    const updates = [];
    const db = makeMockDb({ updateSink: updates, convRows: [], pinnedIds: [CONV_A] });
    const markInboundSmsRead = jest.fn();

    const res = await clearThreadAfterHumanReply({
      source: 'admin_communications_manual_sms',
      phone: '+19415550177',
      sendStartedAt: new Date('2026-12-09T14:00:00.000Z'),
      adminUserId: ACTOR_ID,
      role: 'admin',
      db,
      markInboundSmsRead,
    });

    expect(res.cleared).toBe(true);
    expect(res.conversationIds).toEqual([CONV_A]);
    expect(markInboundSmsRead).not.toHaveBeenCalled();
    expect(updates.some((u) => u.table === 'conversations' && u.patch.inbox_pinned_at === null)).toBe(true);
    expect(db.raw).toHaveBeenCalledWith(expect.stringContaining('jsonb_set'), ['9415550177']);
  });
});
