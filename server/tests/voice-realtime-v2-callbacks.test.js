const retention = require('../services/admin-alert-retention');
const {
  OVERDUE_BUSINESS_MINUTES, classifyCallbackPriority, businessMinutesBetween,
  resolveStaffRingTimeoutSec, createVoiceV2CallbackCard, maybeCreateFromLiveComplete, sweepOverdueVoiceV2Callbacks,
} = require('../services/voice-agent/realtime-v2-callbacks');

function makeMockDb(rows = []) {
  const updates = [];
  const db = jest.fn((table) => {
    if (table !== 'call_log') return {};
    const q = {
      where: () => q,
      whereRaw: () => q,
      whereIn: () => q,
      select: async () => rows,
      update: async (patch) => { updates.push(patch); return 1; },
    };
    return q;
  });
  db.raw = (sql, params) => ({ sql, params });
  return { db, updates };
}

describe('realtime-v2-callbacks & 30-business-minute SLA', () => {
  const savedGate = process.env.GATE_VOICE_REALTIME_V2;
  beforeEach(() => { process.env.GATE_VOICE_REALTIME_V2 = 'true'; });
  afterAll(() => { process.env.GATE_VOICE_REALTIME_V2 = savedGate; });

  test('gates card creation & sweep when GATE_VOICE_REALTIME_V2 is off', async () => {
    process.env.GATE_VOICE_REALTIME_V2 = 'false';
    const notifyAdmin = jest.fn();
    const { db } = makeMockDb();
    expect(await createVoiceV2CallbackCard({ db, notificationService: { notifyAdmin }, callSid: 'CA-1' }))
      .toEqual({ skipped: true, reason: 'gate_off' });
    expect(await sweepOverdueVoiceV2Callbacks({ db, notificationService: { notifyAdmin } }))
      .toEqual({ skipped: true, checked: 0, overdue: 0, alerted: 0 });
    expect(db).not.toHaveBeenCalled();
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  test('prioritizes urgent > booked_needs_confirm > standard with zero outbound AI calls', async () => {
    expect(classifyCallbackPriority({ summary: 'Wasp swarm inside eaves' })).toEqual({ priority: 'urgent', rank: 3 });
    expect(classifyCallbackPriority({ closeState: 'booked', bookedNeedsConfirm: true })).toEqual({ priority: 'booked_needs_confirm', rank: 2 });
    expect(classifyCallbackPriority({ closeState: 'callback_owed', summary: 'Pricing follow up' })).toEqual({ priority: 'standard', rank: 1 });

    const { db, updates } = makeMockDb();
    const notifyAdmin = jest.fn(async () => ({ id: 'n-1' }));
    const res = await createVoiceV2CallbackCard({
      db, notificationService: { notifyAdmin }, callSid: 'CA-cb1', closeState: 'callback_owed',
      fromPhone: '+19415550199', summary: 'Biting ants in kitchen', now: new Date('2026-06-24T13:00:00Z'),
    });
    expect(res.card).toMatchObject({ status: 'pending', priority: 'urgent', rank: 3, outbound_ai_call: false });
    expect(updates).toHaveLength(1);
    expect(notifyAdmin).toHaveBeenCalledWith('lead', expect.stringContaining('URGENT'), 'Biting ants in kitchen', expect.objectContaining({
      dedupeKey: 'voice_v2_callback:CA-cb1', dedupeOpenOnly: false, metadata: expect.objectContaining({ outboundAiCall: false }),
    }));
  });

  test('continues overdue sweep even if one notification write throws', async () => {
    const rows = [
      { twilio_call_sid: 'CA-err', created_at: new Date('2026-06-24T12:40:00Z'), metadata: { gpt_live: { engine: 'realtime_v2', close_state: 'callback_owed', callback_card: { status: 'pending', created_at: '2026-06-24T12:40:00Z', summary: 'Err' } } } },
      { twilio_call_sid: 'CA-ok2', created_at: new Date('2026-06-24T12:40:00Z'), metadata: { gpt_live: { engine: 'realtime_v2', close_state: 'no_action', callback_card: { status: 'pending', created_at: '2026-06-24T12:40:00Z', summary: 'Recover' } } } },
    ];
    const { db } = makeMockDb(rows);
    const notifyAdmin = jest.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValueOnce({ id: 'ok' });
    expect(await sweepOverdueVoiceV2Callbacks({ db, notificationService: { notifyAdmin }, now: new Date('2026-06-24T13:30:00Z') }))
      .toEqual({ skipped: false, checked: 2, overdue: 2, alerted: 1 });
  });

  test('businessMinutesBetween skips evenings & weekends and sweeper emits dedupeOpenOnly past 30 business min', async () => {
    // 2026-06-26 Fri 16:50 ET (20:50Z) -> 2026-06-29 Mon 08:20 ET (12:20Z) = 10 + 20 = 30 business minutes
    expect(OVERDUE_BUSINESS_MINUTES).toBe(30);
    expect(businessMinutesBetween('2026-06-26T20:50:00Z', '2026-06-29T12:20:00Z')).toBe(30);
    expect(businessMinutesBetween('2026-06-24T13:00:00Z', '2026-06-24T13:29:00Z')).toBe(29);

    const rows = [
      {
        twilio_call_sid: 'CA-fresh', created_at: new Date('2026-06-24T13:00:00Z'),
        metadata: { gpt_live: { engine: 'realtime_v2', close_state: 'callback_owed', callback_card: { status: 'pending', priority: 'standard', created_at: '2026-06-24T13:05:00Z', summary: 'Wait' } } },
      },
      {
        twilio_call_sid: 'CA-late', created_at: new Date('2026-06-24T12:50:00Z'),
        metadata: { gpt_live: { engine: 'realtime_v2', close_state: 'no_action', callback_card: { status: 'pending', priority: 'urgent', created_at: '2026-06-24T12:50:00Z', summary: 'Missed urgent call' } } },
      },
    ];
    const { db } = makeMockDb(rows);
    const notifyAdmin = jest.fn(async () => ({ id: 'n-2' }));
    const res = await sweepOverdueVoiceV2Callbacks({ db, notificationService: { notifyAdmin }, now: new Date('2026-06-24T13:30:00Z') });
    expect(res).toEqual({ skipped: false, checked: 2, overdue: 1, alerted: 1 });
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    expect(notifyAdmin).toHaveBeenCalledWith('alert', expect.stringContaining('40 biz min'), 'Missed urgent call', expect.objectContaining({
      dedupeKey: 'voice_v2_callback_overdue:CA-late', dedupeOpenOnly: true,
    }));
  });

  test('admin-alert-retention RERING registers voice_v2_callback_overdue:', async () => {
    const entry = retention.RERING.find((e) => e.prefixes.includes('voice_v2_callback_overdue:'));
    expect(entry).toMatchObject({ kind: 'periodic', files: ['services/voice-agent/realtime-v2-callbacks.js'] });
    expect(resolveStaffRingTimeoutSec({ ringTimeoutSec: 25 }, new Date('2026-06-24T16:00:00Z'))).toBe(18);
    process.env.GATE_VOICE_REALTIME_V2 = 'false';
    expect(resolveStaffRingTimeoutSec({ ringTimeoutSec: 25 }, new Date('2026-06-24T16:00:00Z'))).toBe(25);
    expect(await maybeCreateFromLiveComplete({ callSid: 'CA-sbx', liveMeta: { mode: 'sandbox', engine: 'realtime_v2', close_state: 'no_action' } }))
      .toEqual({ skipped: true });
  });
});
