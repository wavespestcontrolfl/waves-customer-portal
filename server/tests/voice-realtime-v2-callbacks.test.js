const retention = require('../services/admin-alert-retention');
const {
  OVERDUE_BUSINESS_MINUTES, classifyCallbackPriority, businessMinutesBetween,
  resolveStaffRingTimeoutSec, createVoiceV2CallbackCard, maybeCreateFromLiveComplete, sweepOverdueVoiceV2Callbacks,
} = require('../services/voice-agent/realtime-v2-callbacks');

function makeMockDb(rows = [], { failCardUpdate = false, settledCommits = [], settledBells = [] } = {}) {
  const updates = [];
  const db = jest.fn((table) => {
    const q = {
      where: () => q,
      whereRaw: () => q,
      whereIn: () => q,
      whereNotNull: () => q,
      select: async () => (table === 'call_log' ? rows : []),
      first: async () => (table === 'call_commitments' ? settledCommits[0] || null : (table === 'notifications' ? settledBells[0] || null : null)),
      update: async (patch) => {
        if (table === 'call_log' && failCardUpdate) {
          const e = new Error('bind param leaked');
          e.code = '23505';
          throw e;
        }
        updates.push(patch);
        return 1;
      },
    };
    return q;
  });
  db.raw = (sql, params) => ({ sql, params });
  return { db, updates };
}

describe('realtime-v2-callbacks & 30-business-minute SLA', () => {
  const saved = {
    v2: process.env.GATE_VOICE_REALTIME_V2,
    prod: process.env.GATE_VOICE_GPT_LIVE_PRODUCTION,
    key: process.env.OPENAI_API_KEY,
  };
  beforeEach(() => {
    process.env.GATE_VOICE_REALTIME_V2 = 'true';
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = 'true';
    process.env.OPENAI_API_KEY = 'sk-test';
  });
  afterAll(() => {
    process.env.GATE_VOICE_REALTIME_V2 = saved.v2;
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = saved.prod;
    process.env.OPENAI_API_KEY = saved.key;
  });

  test('gates card creation & sweep when GATE_VOICE_REALTIME_V2 is off and returns persisted=false without notifying on DB write error', async () => {
    process.env.GATE_VOICE_REALTIME_V2 = 'false';
    const notifyAdmin = jest.fn();
    const { db } = makeMockDb();
    expect(await createVoiceV2CallbackCard({ db, notificationService: { notifyAdmin }, callSid: 'CA-1' }))
      .toEqual({ skipped: true, reason: 'gate_off' });
    expect(await sweepOverdueVoiceV2Callbacks({ db, notificationService: { notifyAdmin } }))
      .toEqual({ skipped: true, checked: 0, overdue: 0, alerted: 0 });
    expect(db).not.toHaveBeenCalled();

    process.env.GATE_VOICE_REALTIME_V2 = 'true';
    const failDb = makeMockDb([], { failCardUpdate: true }).db;
    const res = await createVoiceV2CallbackCard({ db: failDb, notificationService: { notifyAdmin }, callSid: 'CA-fail', summary: 'Secret caller note' });
    expect(res.persisted).toBe(false);
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  test('prioritizes urgent > booked_needs_confirm (from booking_pending) > standard with zero outbound AI calls', async () => {
    expect(classifyCallbackPriority({ summary: 'Wasp swarm inside eaves' })).toEqual({ priority: 'urgent', rank: 3 });
    expect(classifyCallbackPriority({ closeState: 'booked', bookedNeedsConfirm: true })).toEqual({ priority: 'booked_needs_confirm', rank: 2 });
    expect(classifyCallbackPriority({ closeState: 'callback_owed', summary: 'Pricing follow up' })).toEqual({ priority: 'standard', rank: 1 });

    const { db, updates } = makeMockDb();
    const notifyAdmin = jest.fn(async () => ({ id: 'n-1' }));
    const res = await maybeCreateFromLiveComplete({
      db, callSid: 'CA-pend', liveMeta: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', booking_pending: true },
      row: { from_phone: '+19415550199', call_summary: 'Requested Friday visit' },
    });
    expect(res.persisted).toBe(true);
    expect(res.card).toMatchObject({ status: 'pending', priority: 'booked_needs_confirm', rank: 2, outbound_ai_call: false });
    expect(updates).toHaveLength(1);

    await createVoiceV2CallbackCard({
      db, notificationService: { notifyAdmin }, callSid: 'CA-cb1', closeState: 'callback_owed',
      fromPhone: '+19415550199', summary: 'Biting ants in kitchen', now: new Date('2026-06-24T13:00:00Z'),
    });
    expect(notifyAdmin).toHaveBeenCalledWith('lead', expect.stringContaining('URGENT'), 'Biting ants in kitchen', expect.objectContaining({
      dedupeKey: 'voice_v2_callback:CA-cb1', dedupeOpenOnly: false, metadata: expect.objectContaining({ outboundAiCall: false }),
    }));
  });

  test('sweeper reconciles missing cards, suppresses settled callbacks, skips weekends, and alerts past 30 business min', async () => {
    expect(OVERDUE_BUSINESS_MINUTES).toBe(30);
    expect(businessMinutesBetween('2026-06-26T20:50:00Z', '2026-06-29T12:20:00Z')).toBe(30);
    expect(businessMinutesBetween('2026-06-24T13:00:00Z', '2026-06-24T13:29:00Z')).toBe(29);

    const rows = [
      { id: 1, twilio_call_sid: 'CA-fresh', created_at: new Date('2026-06-24T13:00:00Z'), metadata: { gpt_live: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', callback_card: { status: 'pending', priority: 'standard', created_at: '2026-06-24T13:05:00Z', summary: 'Wait' } } } },
      { id: 2, twilio_call_sid: 'CA-late', created_at: new Date('2026-06-24T12:45:00Z'), call_summary: 'Missed urgent call', metadata: { gpt_live: { mode: 'production', engine: 'realtime_v2', close_state: 'no_action' } } },
    ];
    const { db } = makeMockDb(rows);
    const notifyAdmin = jest.fn(async () => ({ id: 'n-2' }));
    const res = await sweepOverdueVoiceV2Callbacks({ db, notificationService: { notifyAdmin }, now: new Date('2026-06-24T13:30:00Z') });
    expect(res).toEqual({ skipped: false, checked: 2, overdue: 1, alerted: 1 });
    expect(notifyAdmin).toHaveBeenCalledWith('lead', expect.stringContaining('Staff callback'), 'Missed urgent call', expect.any(Object));
    expect(notifyAdmin).toHaveBeenCalledWith('alert', expect.stringContaining('45 biz min'), 'Missed urgent call', expect.objectContaining({
      dedupeKey: 'voice_v2_callback_overdue:CA-late', dedupeOpenOnly: true,
    }));

    const settledDb = makeMockDb([rows[1]], { settledCommits: [{ id: 99 }] }).db;
    const notifySettled = jest.fn();
    expect(await sweepOverdueVoiceV2Callbacks({ db: settledDb, notificationService: { notifyAdmin: notifySettled }, now: new Date('2026-06-24T13:30:00Z') }))
      .toEqual({ skipped: false, checked: 1, overdue: 0, alerted: 0 });
    expect(notifySettled).not.toHaveBeenCalled();
  });

  test('admin-alert-retention RERING registers overdue key and resolveStaffRingTimeoutSec honors opt-out/non-WS guards', async () => {
    const entry = retention.RERING.find((e) => e.prefixes.includes('voice_v2_callback_overdue:'));
    expect(entry).toMatchObject({ kind: 'periodic', files: ['services/voice-agent/realtime-v2-callbacks.js'] });
    const cfg = { agentEndpoint: 'wss://portal.wavespestcontrol.com/ws/voice-live', ringTimeoutSec: 25 };
    expect(resolveStaffRingTimeoutSec(cfg, new Date('2026-06-24T16:00:00Z'))).toBe(18);
    expect(resolveStaffRingTimeoutSec({ ...cfg, v2StagedPickup: false }, new Date('2026-06-24T16:00:00Z'))).toBe(25);
    expect(resolveStaffRingTimeoutSec({ agentEndpoint: '+19415550100', ringTimeoutSec: 25 }, new Date('2026-06-24T16:00:00Z'))).toBe(25);
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = 'false';
    expect(resolveStaffRingTimeoutSec(cfg, new Date('2026-06-24T16:00:00Z'))).toBe(25);
    expect(await maybeCreateFromLiveComplete({ callSid: 'CA-sbx', liveMeta: { mode: 'sandbox', engine: 'realtime_v2', close_state: 'no_action' } }))
      .toEqual({ skipped: true });
  });
});
