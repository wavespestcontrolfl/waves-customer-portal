const mockDefaultNotify = jest.fn(async () => ({ id: 'n-default' }));
const mockUpsertCommitments = jest.fn(async () => ({ written: 1, ownershipLost: false, keys: ['waves:callback'] }));
const mockPrepareCallbackCards = jest.fn(async () => 1);
jest.mock('../services/notification-service', () => ({ notifyAdmin: mockDefaultNotify }));
jest.mock('../services/call-commitments', () => ({ upsertCommitments: mockUpsertCommitments }));
jest.mock('../services/callback-cards', () => ({ enabled: () => true, prepareCallbackCards: mockPrepareCallbackCards }));

const retention = require('../services/admin-alert-retention');
const {
  OVERDUE_BUSINESS_MINUTES, classifyCallbackPriority, businessMinutesBetween, isPhoneCallbackSuppressed, normalizeCallbackPhone, buildBridgeCallbackMeta,
  resolveStaffRingTimeoutSec, createVoiceV2CallbackCard, maybeCreateFromLiveComplete, sweepOverdueVoiceV2Callbacks,
} = require('../services/voice-agent/realtime-v2-callbacks');

function makeMockDb(rows = [], { failCardUpdate = false, existingCommits = [], settledCommits = [], snoozedCommits = [], settledBells = [] } = {}) {
  const updates = [];
  const db = jest.fn((table) => {
    const q = {
      where: () => q,
      whereRaw: () => q,
      whereIn: () => q,
      whereNotNull: () => q, whereNull: () => q, orWhere: () => q, orWhereExists: () => q, forUpdate: () => q,
      select: async () => (table === 'call_log' ? rows : []),
      first: async (...cols) => {
        if (table === 'call_commitments') {
          if (cols.length === 1 && cols[0] === 'id') return existingCommits[0] || null;
          if (snoozedCommits.length) return { ...snoozedCommits[0], status: 'open' };
          if (settledCommits.length) return { status: 'fulfilled', ...settledCommits[0] };
          return existingCommits[0] || null;
        }
        return table === 'notifications' ? (settledBells[0] || null) : (table === 'call_log' ? { id: 'cl-lookup' } : null);
      },
      update: async (patch) => {
        if (table === 'call_log' && failCardUpdate) { const e = new Error('bind param leaked'); e.code = '23505'; throw e; }
        updates.push({ table, patch });
        return 1;
      },
    };
    return q;
  });
  db.raw = (sql, params) => ({ sql, params });
  db.transaction = async (fn) => fn(db);
  return { db, updates };
}

describe('realtime-v2-callbacks & 30-business-minute SLA', () => {
  const saved = { v2: process.env.GATE_VOICE_REALTIME_V2, prod: process.env.GATE_VOICE_GPT_LIVE_PRODUCTION, key: process.env.OPENAI_API_KEY };
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_VOICE_REALTIME_V2 = 'true';
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = 'true';
    process.env.OPENAI_API_KEY = 'sk-test';
  });
  afterAll(() => {
    process.env.GATE_VOICE_REALTIME_V2 = saved.v2;
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = saved.prod;
    process.env.OPENAI_API_KEY = saved.key;
  });

  test('gates card creation & sweep, refuses DNC, and skips notify on DB write failure', async () => {
    process.env.GATE_VOICE_REALTIME_V2 = 'false';
    const notifyAdmin = jest.fn();
    const { db } = makeMockDb();
    expect(await createVoiceV2CallbackCard({ db, notificationService: { notifyAdmin }, callSid: 'CA-1' }))
      .toEqual({ skipped: true, reason: 'gate_off' });
    expect(await sweepOverdueVoiceV2Callbacks({ db, notificationService: { notifyAdmin } }))
      .toEqual({ skipped: true, checked: 0, overdue: 0, alerted: 0 });
    expect(db).not.toHaveBeenCalled();

    process.env.GATE_VOICE_REALTIME_V2 = 'true';
    expect(await maybeCreateFromLiveComplete({ db, callSid: 'CA-dnc', liveMeta: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', callback_eligible: false, contact_restricted: true } }))
      .toEqual({ skipped: true });
    const failDb = makeMockDb([], { failCardUpdate: true }).db;
    const res = await createVoiceV2CallbackCard({ db: failDb, notificationService: { notifyAdmin }, callSid: 'CA-fail', summary: 'Secret note' });
    expect(res.persisted).toBe(false);
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  test('prioritizes urgent > booked_needs_confirm, carries relay_lead_id, and syncs call_commitments', async () => {
    expect(classifyCallbackPriority({ summary: 'Wasp swarm inside eaves' })).toEqual({ priority: 'urgent', rank: 3 });
    expect(classifyCallbackPriority({ closeState: 'booked', bookedNeedsConfirm: true })).toEqual({ priority: 'booked_needs_confirm', rank: 2 });

    const { db, updates } = makeMockDb();
    const res = await maybeCreateFromLiveComplete({
      db, callSid: 'CA-pend', liveMeta: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', booking_pending: true, callback_eligible: true },
      row: { id: 'cl-42', from_phone: '+19415550199', call_summary: 'Requested Friday visit', metadata: { relay_lead_id: 'lead-42' } },
    });
    expect(res.persisted).toBe(true);
    expect(res.notified).toBe(true);
    expect(res.commitmentSynced).toBe(true);
    expect(mockUpsertCommitments).toHaveBeenCalledWith(db, 'cl-42', [expect.objectContaining({ party: 'waves', kind: 'callback', channel: 'call' })], { generation: null, extractorVersion: 'realtime-v2' });
    expect(mockPrepareCallbackCards).toHaveBeenCalledWith(db, { callId: 'cl-42' });
    expect(res.card).toMatchObject({ status: 'pending', priority: 'booked_needs_confirm', rank: 2, lead_id: 'lead-42', outbound_ai_call: false });
    expect(mockDefaultNotify).toHaveBeenCalledWith('new_lead', expect.any(String), expect.any(String), expect.objectContaining({
      bell: true,
      link: '/admin/leads?leadId=lead-42',
      metadata: expect.objectContaining({ triggerKey: 'relay_unbooked_call' }),
    }));
    expect(updates.length).toBeGreaterThanOrEqual(1);
  });

  test('sweeper counts 8 AM-6 PM ET staffed hours, settles call_commitments + bells, and alerts past 30 biz min', async () => {
    expect(OVERDUE_BUSINESS_MINUTES).toBe(30);
    expect(businessMinutesBetween('2026-06-26T21:00:00Z', '2026-06-26T21:30:00Z')).toBe(30); // Fri 5:00-5:30 PM ET
    expect(businessMinutesBetween('2026-06-26T21:50:00Z', '2026-06-29T12:20:00Z')).toBe(30); // Fri 5:50 PM-Mon 8:20 AM ET

    const rows = [
      { id: 1, twilio_call_sid: 'CA-fresh', created_at: new Date('2026-06-24T13:00:00Z'), metadata: { relay_lead_id: 'lead-1', gpt_live: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', callback_eligible: true, callback_card: { status: 'pending', priority: 'standard', created_at: '2026-06-24T13:05:00Z', summary: 'Wait' } } } },
      { id: 2, twilio_call_sid: 'CA-late', from_phone: '+19415550101', created_at: new Date('2026-06-24T12:45:00Z'), call_summary: 'Missed urgent call', metadata: { relay_lead_id: 'lead-2', gpt_live: { mode: 'production', engine: 'realtime_v2', close_state: 'no_action', callback_eligible: true } } },
    ];
    const { db } = makeMockDb(rows);
    const notifyAdmin = jest.fn(async () => ({ id: 'n-2' }));
    const res = await sweepOverdueVoiceV2Callbacks({ db, notificationService: { notifyAdmin }, now: new Date('2026-06-24T13:30:00Z') });
    expect(res).toEqual({ skipped: false, checked: 2, overdue: 1, alerted: 1 });
    expect(notifyAdmin).toHaveBeenCalledWith('alert', expect.stringContaining('45 biz min'), 'Missed urgent call', expect.objectContaining({
      dedupeKey: 'voice_v2_callback_overdue:CA-late', dedupeOpenOnly: true, link: '/admin/leads?leadId=lead-2',
    }));

    const { db: settledDb, updates: settledUpdates } = makeMockDb([rows[1]], { settledBells: [{ id: 88 }] });
    const notifySettled = jest.fn();
    expect(await sweepOverdueVoiceV2Callbacks({ db: settledDb, notificationService: { notifyAdmin: notifySettled }, now: new Date('2026-06-24T13:30:00Z') }))
      .toEqual({ skipped: false, checked: 1, overdue: 0, alerted: 0 });
    expect(notifySettled).not.toHaveBeenCalled();
    expect(settledUpdates.some((u) => u.table === 'notifications')).toBe(true);
    expect(settledUpdates.some((u) => u.table === 'call_commitments')).toBe(true);

    // Existing commitment preserves evidence (upsert not called); active snooze & deduped bell do not increment alerted
    mockUpsertCommitments.mockClear();
    const { db: existDb } = makeMockDb(rows, { existingCommits: [{ id: 'c-1', status: 'open', snoozed_until: '2026-06-24T15:00:00Z' }], snoozedCommits: [{ id: 'c-1', snoozed_until: '2026-06-24T15:00:00Z' }] });
    const notifyDedup = jest.fn(async () => ({ id: 'n-dedup', deduped: true }));
    const existRes = await sweepOverdueVoiceV2Callbacks({ db: existDb, notificationService: { notifyAdmin: notifyDedup }, now: new Date('2026-06-24T13:30:00Z') });
    expect(existRes).toEqual({ skipped: false, checked: 2, overdue: 0, alerted: 0 });
    expect(mockUpsertCommitments).not.toHaveBeenCalled();

    // Reopened commitment restores fulfilled card to pending and includes commitment_id + versioned dedupeKey on bell
    const reopenedRow = { id: 9, twilio_call_sid: 'CA-reopen', from_phone: '+19415550109', created_at: new Date('2026-06-24T11:00:00Z'), call_summary: 'Reopened callback', metadata: { gpt_live: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', callback_eligible: true, callback_card: { status: 'fulfilled', commitment_synced: true, notified_at: '2026-06-24T11:05:00Z', created_at: '2026-06-24T11:01:00Z' } } } };
    const { db: reopenDb } = makeMockDb([reopenedRow], { existingCommits: [{ id: 'c-reopen', status: 'open', reviewed_at: '2026-06-24T12:00:00Z' }] });
    const notifyReopen = jest.fn(async () => ({ id: 'n-reopen' }));
    expect(await sweepOverdueVoiceV2Callbacks({ db: reopenDb, notificationService: { notifyAdmin: notifyReopen }, now: new Date('2026-06-24T12:35:00Z') }))
      .toEqual({ skipped: false, checked: 1, overdue: 1, alerted: 1 });
    expect(notifyReopen).toHaveBeenCalledWith('alert', expect.stringContaining('35 biz min'), 'Reopened callback', expect.objectContaining({
      bell: true,
      dedupeKey: expect.stringMatching(/^voice_v2_callback_overdue:CA-reopen:v\d+$/),
      metadata: expect.objectContaining({ commitment_id: 'c-reopen', triggerKey: 'call_commitment_overdue' }),
    }));

    // Staff-edited future due_at suppresses overdue bell past 30 biz min, and alerts once due_at passes
    const futureRow = { id: 10, twilio_call_sid: 'CA-due', from_phone: '+19415550110', created_at: new Date('2026-06-24T12:00:00Z'), call_summary: 'Scheduled callback', metadata: { gpt_live: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', callback_eligible: true, callback_card: { status: 'pending', commitment_synced: true, commitment_id: 'c-due', notified_at: '2026-06-24T12:02:00Z', created_at: '2026-06-24T12:01:00Z' } } } };
    const { db: dueDb } = makeMockDb([futureRow], { existingCommits: [{ id: 'c-due', status: 'open', due_at: '2026-06-24T16:00:00Z' }] });
    const notifyDue = jest.fn(async () => ({ id: 'n-due' }));
    expect(await sweepOverdueVoiceV2Callbacks({ db: dueDb, notificationService: { notifyAdmin: notifyDue }, now: new Date('2026-06-24T13:00:00Z') }))
      .toEqual({ skipped: false, checked: 1, overdue: 0, alerted: 0 });
    expect(await sweepOverdueVoiceV2Callbacks({ db: dueDb, notificationService: { notifyAdmin: notifyDue }, now: new Date('2026-06-24T16:15:00Z') }))
      .toEqual({ skipped: false, checked: 1, overdue: 1, alerted: 1 });
    expect(notifyDue).toHaveBeenCalledWith('alert', expect.stringContaining('15 min past due'), 'Scheduled callback', expect.any(Object));

    const { db: noSnoozeDb } = makeMockDb([rows[1]]);
    const dedupOnly = await sweepOverdueVoiceV2Callbacks({ db: noSnoozeDb, notificationService: { notifyAdmin: notifyDedup }, now: new Date('2026-06-24T13:30:00Z') });
    expect(dedupOnly).toEqual({ skipped: false, checked: 1, overdue: 1, alerted: 0 });
  });

  test('isPhoneCallbackSuppressed, normalizeCallbackPhone, and callbackTargetPhone honor spoken numbers & DNC', () => {
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'Stop texting me; call me instead', preferred_contact_method: 'phone' })).toBe(false);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'Stop emailing me' })).toBe(false);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true })).toBe(true);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, preferred_contact_method: 'phone' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'no me llames' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'text only' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ contact_preference: 'text only' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'Stop calling me', preferred_contact_method: 'phone' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'Take my phone number off your list' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'Do not contact me at all', preferred_contact_method: 'phone' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ preferred_contact_method: 'email' })).toBe(true);
    expect(normalizeCallbackPhone('anonymous')).toBeNull();
    expect(normalizeCallbackPhone('(941) 555-0199')).toBe('+19415550199');
    expect(buildBridgeCallbackMeta({ isProduction: true, ready: true, callbackSuppressed: false, spamClassified: true, pendingBooked: false, closeState: 'callback_owed', fromPhone: '+19415550199', callbackPhone: null }).callback_eligible).toBeUndefined();
    expect(buildBridgeCallbackMeta({ isProduction: true, ready: true, callbackSuppressed: false, spamClassified: false, pendingBooked: false, closeState: 'callback_owed', fromPhone: 'anonymous', callbackPhone: '+19415550199' })).toMatchObject({ callback_phone: '+19415550199', callback_eligible: true });
    expect(buildBridgeCallbackMeta({ isProduction: true, ready: true, callbackSuppressed: false, spamClassified: false, pendingBooked: false, closeState: 'callback_owed', fromPhone: '+19415550100', callbackPhone: '+19415550199' })).toMatchObject({ callback_phone: '+19415550199', callback_eligible: true });

    const { callbackTargetPhone, isRealtimeV2Call } = jest.requireActual('../services/callback-cards');
    expect(isRealtimeV2Call({ gpt_live: { engine: 'realtime_v2' } })).toBe(true);
    expect(isRealtimeV2Call({})).toBe(false);
    expect(callbackTargetPhone({ direction: 'inbound', from_phone: 'anonymous', metadata: { gpt_live: { callback_phone: '+19415550199' } } })).toBe('+19415550199');
    expect(callbackTargetPhone({ direction: 'inbound', from_phone: '+19415550100', to_phone: '+19415550000' })).toBe('+19415550100');
    expect(callbackTargetPhone({ direction: 'outbound', from_phone: '+19415550000', to_phone: '+19415550100' })).toBe('+19415550100');
  });

  test('admin-alert-retention RERING and resolveStaffRingTimeoutSec opt-in/non-WS guards', async () => {
    const entry = retention.RERING.find((e) => e.prefixes.includes('voice_v2_callback_overdue:'));
    expect(entry).toMatchObject({ kind: 'periodic', files: ['services/voice-agent/realtime-v2-callbacks.js'] });
    const cfg = { agentEndpoint: 'wss://portal.wavespestcontrol.com/ws/voice-live', ringTimeoutSec: 25, v2StagedPickup: true };
    expect(resolveStaffRingTimeoutSec(cfg, new Date('2026-06-24T16:00:00Z'))).toBe(18);
    expect(resolveStaffRingTimeoutSec({ agentEndpoint: 'wss://portal.wavespestcontrol.com/ws/voice-live', ringTimeoutSec: 25 }, new Date('2026-06-24T16:00:00Z'))).toBe(25);
    expect(resolveStaffRingTimeoutSec({ agentEndpoint: '+19415550100', ringTimeoutSec: 25, v2StagedPickup: true }, new Date('2026-06-24T16:00:00Z'))).toBe(25);
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = 'false';
    expect(resolveStaffRingTimeoutSec(cfg, new Date('2026-06-24T16:00:00Z'))).toBe(25);
  });
});
