const mockDefaultNotify = jest.fn(async () => ({ id: 'n-default' }));
const mockUpsertCommitments = jest.fn(async () => ({ written: 1, ownershipLost: false, keys: ['waves:callback'] }));
const mockPrepareCallbackCards = jest.fn(async () => 1);
jest.mock('../services/notification-service', () => ({ notifyAdmin: mockDefaultNotify }));
jest.mock('../services/call-commitments', () => ({ ...jest.requireActual('../services/call-commitments'), upsertCommitments: mockUpsertCommitments }));
jest.mock('../services/callback-cards', () => ({ ...jest.requireActual('../services/callback-cards'), enabled: () => true, prepareCallbackCards: mockPrepareCallbackCards }));

const callbackCards = require('../services/callback-cards');
const {
  OVERDUE_BUSINESS_MINUTES, classifyCallbackPriority, businessMinutesBetween, isPhoneCallbackSuppressed, normalizeCallbackPhone, buildBridgeCallbackMeta,
  resolveStaffRingTimeoutSec, createVoiceV2CallbackCard, maybeCreateFromLiveComplete, sweepOverdueVoiceV2Callbacks,
} = require('../services/voice-agent/realtime-v2-callbacks');

function makeMockDb(rows = [], { failCardUpdate = false, existingCommits = [], callLogRow = { id: 'cl-lookup', customer_id: 'cust-lookup', status: 'completed', duration_seconds: 45 } } = {}) {
  const updates = [];
  const db = jest.fn((table) => {
    const q = {
      where: () => q, whereRaw: () => q, whereIn: () => q,
      orWhere: () => q, forUpdate: () => q,
      select: () => ({ ...q, first: async () => (table.startsWith('call_commitments') ? (existingCommits[0] || null) : null), then: (res, rej) => Promise.resolve(table.startsWith('call_log') ? rows : []).then(res, rej) }),
      first: async () => (table.startsWith('call_commitments') ? (existingCommits[0] || null) : (table.startsWith('call_log') ? callLogRow : null)),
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

describe('realtime-v2-callbacks & canonical 30-business-minute SLA handoff', () => {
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
    const { db } = makeMockDb();
    expect(await createVoiceV2CallbackCard({ db, callSid: 'CA-1' }))
      .toEqual({ skipped: true, reason: 'gate_off' });
    expect(await sweepOverdueVoiceV2Callbacks({ db }))
      .toEqual({ skipped: true, checked: 0, reconciled: 0 });
    expect(db).not.toHaveBeenCalled();

    process.env.GATE_VOICE_REALTIME_V2 = 'true';
    expect(await maybeCreateFromLiveComplete({ db, callSid: 'CA-dnc', liveMeta: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', callback_eligible: false, contact_restricted: true } }))
      .toEqual({ skipped: true });
    const failDb = makeMockDb([], { failCardUpdate: true }).db;
    const res = await createVoiceV2CallbackCard({ db: failDb, callSid: 'CA-fail', summary: 'Secret note' });
    expect(res.persisted).toBe(false);
    expect(mockDefaultNotify).not.toHaveBeenCalled();
  });

  test('carries customer_id into new_lead bell, respects callback-cards gate, and stamps suppressed test-customer bells', async () => {
    expect(classifyCallbackPriority({ summary: 'Wasp swarm inside eaves' })).toEqual({ priority: 'urgent', rank: 3 });
    for (const urgentSummary of ['Termite swarmers in kitchen', 'Active infestation under sink', 'Hornets nesting by garage', 'Bed-bugs in guest bedroom', 'Fleas biting our dog', 'Caller stung on porch', 'No ants but wasps inside', 'Caller cannot enter without getting stung', 'No relief from wasps', 'No fleas, wasps are nesting by the door', 'No fleas, and wasps are nesting by the door', 'Caller cannot avoid wasps at the entrance']) {
      expect([urgentSummary, classifyCallbackPriority({ summary: urgentSummary }).priority]).toEqual([urgentSummary, 'urgent']);
    }
    for (const routineSummary of ['No active infestation, routine WDO inspection', 'No signs of an infestation', 'Wants to prevent swarmers before spring', 'No bed bugs or fleas, just requesting a quote', 'Quarterly pest quote']) {
      expect([routineSummary, classifyCallbackPriority({ summary: routineSummary }).priority]).toEqual([routineSummary, 'standard']);
    }
    expect(classifyCallbackPriority({ closeState: 'booked', bookedNeedsConfirm: true })).toEqual({ priority: 'booked_needs_confirm', rank: 2 });

    const { db, updates } = makeMockDb();
    const res = await maybeCreateFromLiveComplete({
      db, callSid: 'CA-pend', liveMeta: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', booking_pending: true, callback_eligible: true },
      row: { id: 'cl-42', customer_id: 'cust-42', from_phone: '+19415550199', call_summary: 'Requested Friday visit', metadata: { relay_lead_id: 'lead-42' } },
    });
    expect(res.persisted).toBe(true);
    expect(res.notified).toBe(true);
    expect(res.commitmentSynced).toBe(true);
    expect(mockUpsertCommitments).toHaveBeenCalledWith(db, 'cl-42', [expect.objectContaining({ party: 'waves', kind: 'callback', channel: 'call' })], { generation: null, extractorVersion: 'realtime-v2' });
    expect(mockPrepareCallbackCards).toHaveBeenCalledWith(db, { callId: 'cl-42' });
    expect(mockDefaultNotify).toHaveBeenCalledWith('new_lead', expect.any(String), expect.any(String), expect.objectContaining({
      bell: true,
      link: '/admin/leads?leadId=lead-42',
      metadata: expect.objectContaining({ triggerKey: 'relay_unbooked_call', customer_id: 'cust-42' }),
    }));
    expect(updates.length).toBeGreaterThanOrEqual(1);

    // When webhook row lacked customer_id, resolveCallLogRow fetches customer_id from call_log; suppressed internal-test bell still stamps notified_at
    mockDefaultNotify.mockResolvedValueOnce({ id: null, suppressed: true });
    const { db: supDb, updates: supUpdates } = makeMockDb([], { callLogRow: { id: 'cl-99', customer_id: 'internal-test-cust', status: 'completed', duration_seconds: 30 } });
    const supRes = await maybeCreateFromLiveComplete({
      db: supDb, callSid: 'CA-sup',
      liveMeta: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', callback_eligible: true },
      row: { id: 'cl-99', from_phone: '+19415550199', call_summary: 'Internal test 2026-06-24! [tag]', metadata: {} },
    });
    expect(mockDefaultNotify).toHaveBeenLastCalledWith('new_lead', expect.stringMatching(/^Comms — /), expect.not.stringContaining('['), expect.objectContaining({
      metadata: expect.objectContaining({ customer_id: 'internal-test-cust' }),
    }));
    expect(supRes.notified).toBe(false);
    expect(supUpdates.some((u) => JSON.stringify(u.patch).includes('notified_at'))).toBe(true);

    // Gate off callback-cards: never upserts call_commitments
    mockUpsertCommitments.mockClear();
    jest.spyOn(callbackCards, 'enabled').mockReturnValueOnce(false);
    const gateOffRes = await createVoiceV2CallbackCard({ db: makeMockDb().db, callSid: 'CA-no-cards', callLogId: 'cl-off', customerId: 'cust-off', fromPhone: '+19415550199' });
    expect(gateOffRes.commitmentSynced).toBe(false);
    expect(mockUpsertCommitments).not.toHaveBeenCalled();

    // Defer prepareCallbackCards when call is still in-progress with zero duration, then prepare once completed
    mockPrepareCallbackCards.mockClear();
    const { db: earlyDb } = makeMockDb([], { callLogRow: { id: 'cl-early', customer_id: 'cust-early', status: 'in-progress', duration_seconds: 0, created_at: '2026-06-24T13:00:00Z' } });
    const earlyRes = await createVoiceV2CallbackCard({ db: earlyDb, callSid: 'CA-early', callLogId: 'cl-early', customerId: 'cust-early', fromPhone: '+19415550199', now: new Date('2026-06-24T13:02:00Z') });
    expect(earlyRes.commitmentSynced).toBe(true);
    expect(earlyRes.prepared).toBe(false);
    expect(earlyRes.card.commitment_synced).toBe(false);
    expect(mockPrepareCallbackCards).not.toHaveBeenCalled();

    const { db: laterDb } = makeMockDb([{ id: 'cl-early', twilio_call_sid: 'CA-early', customer_id: 'cust-early', from_phone: '+19415550199', created_at: new Date('2026-06-24T13:00:00Z'), duration_seconds: 480, call_summary: 'Late finish', metadata: { gpt_live: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', callback_eligible: true, callback_card: earlyRes.card } } }], { callLogRow: { id: 'cl-early', status: 'completed', duration_seconds: 480, created_at: '2026-06-24T13:00:00Z' } });
    expect(await sweepOverdueVoiceV2Callbacks({ db: laterDb, now: new Date('2026-06-24T13:10:00Z') }))
      .toEqual({ skipped: false, checked: 1, reconciled: 1 });
    expect(mockPrepareCallbackCards).toHaveBeenCalledWith(laterDb, { callId: 'cl-early' });
  });

  test('reconciles missed cards/commitments without emitting duplicate overdue bells and retires settled or stale commitments', async () => {
    expect(OVERDUE_BUSINESS_MINUTES).toBe(30);
    expect(businessMinutesBetween('2026-06-26T21:00:00Z', '2026-06-26T21:30:00Z')).toBe(30);
    expect(businessMinutesBetween('2026-06-26T21:50:00Z', '2026-06-29T12:20:00Z')).toBe(30);

    const missedRow = { id: 2, twilio_call_sid: 'CA-miss', customer_id: 'cust-2', from_phone: '+19415550101', created_at: new Date('2026-06-24T12:45:00Z'), call_summary: 'Missed urgent call', metadata: { relay_lead_id: 'lead-2', gpt_live: { mode: 'production', engine: 'realtime_v2', close_state: 'no_action', callback_eligible: true } } };
    const { db } = makeMockDb([missedRow]);
    const res = await sweepOverdueVoiceV2Callbacks({ db, now: new Date('2026-06-24T13:30:00Z') });
    expect(res).toEqual({ skipped: false, checked: 1, reconciled: 1 });
    expect(mockDefaultNotify).toHaveBeenCalledTimes(1);
    expect(mockDefaultNotify).toHaveBeenCalledWith('new_lead', expect.any(String), 'Missed urgent call', expect.objectContaining({
      metadata: expect.objectContaining({ customer_id: 'cust-2', triggerKey: 'relay_unbooked_call' }),
    }));
    expect(mockDefaultNotify).not.toHaveBeenCalledWith('alert', expect.anything(), expect.anything(), expect.anything());

    // Settled or withdrawn (is_stale: true) AI commitments never re-notify and mark metadata card fulfilled
    mockDefaultNotify.mockClear();
    const pendingCardRow = { id: 3, twilio_call_sid: 'CA-stale', customer_id: 'cust-3', from_phone: '+19415550103', created_at: new Date('2026-06-24T12:45:00Z'), call_summary: 'Replaced call', metadata: { gpt_live: { mode: 'production', engine: 'realtime_v2', close_state: 'callback_owed', callback_eligible: true, callback_card: { status: 'pending', priority: 'standard', rank: 1 } } } };
    const { db: staleDb, updates: staleUpdates } = makeMockDb([pendingCardRow], { existingCommits: [{ id: 'c-stale', status: 'open', is_stale: true }] });
    expect(await sweepOverdueVoiceV2Callbacks({ db: staleDb, now: new Date('2026-06-24T13:30:00Z') }))
      .toEqual({ skipped: false, checked: 1, reconciled: 0 });
    expect(mockDefaultNotify).not.toHaveBeenCalled();
    expect(staleUpdates.some((u) => String(u.patch?.metadata?.params?.[0] || '').includes('"fulfilled"'))).toBe(true);

    const { db: doneDb, updates: doneUpdates } = makeMockDb([pendingCardRow], { existingCommits: [{ id: 'c-done', status: 'fulfilled', is_stale: false }] });
    expect(await sweepOverdueVoiceV2Callbacks({ db: doneDb, now: new Date('2026-06-24T13:30:00Z') }))
      .toEqual({ skipped: false, checked: 1, reconciled: 0 });
    expect(mockDefaultNotify).not.toHaveBeenCalled();
    expect(doneUpdates.some((u) => String(u.patch?.metadata?.params?.[0] || '').includes('"fulfilled"'))).toBe(true);
  });

  test('isPhoneCallbackSuppressed, normalizeCallbackPhone, and callbackTargetPhone honor spoken numbers, curly apostrophes & DNC', () => {
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'Stop texting me; call me instead', preferred_contact_method: 'phone' })).toBe(false);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'Stop emailing me' })).toBe(false);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true })).toBe(true);
    expect(isPhoneCallbackSuppressed({ contact_preference: 'Don\u2019t call me' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'no me llames' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'text only' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ contact_preference: 'text only' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'Stop calling me', preferred_contact_method: 'phone' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'Take my phone number off your list' })).toBe(true);
    expect(isPhoneCallbackSuppressed({ preferred_contact_method: 'email' })).toBe(true);
    expect(normalizeCallbackPhone('anonymous')).toBeNull();
    expect(normalizeCallbackPhone('(941) 555-0199')).toBe('+19415550199');
    expect(buildBridgeCallbackMeta({ isProduction: true, ready: true, callbackSuppressed: false, spamClassified: true, pendingBooked: false, closeState: 'callback_owed', fromPhone: '+19415550199', callbackPhone: null }).callback_eligible).toBeUndefined();
    expect(buildBridgeCallbackMeta({ isProduction: true, ready: true, callbackSuppressed: false, spamClassified: false, pendingBooked: false, closeState: 'callback_owed', fromPhone: 'anonymous', callbackPhone: '+19415550199' })).toMatchObject({ callback_phone: '+19415550199', callback_eligible: true });

    const { callbackTargetPhone, isRealtimeV2Call } = jest.requireActual('../services/callback-cards');
    expect(isRealtimeV2Call({ gpt_live: { engine: 'realtime_v2' } })).toBe(true);
    expect(isRealtimeV2Call({})).toBe(false);
    expect(callbackTargetPhone({ direction: 'inbound', from_phone: 'anonymous', metadata: { gpt_live: { callback_phone: '+19415550199' } } })).toBe('+19415550199');
    expect(callbackTargetPhone({ direction: 'inbound', from_phone: '+19415550100', to_phone: '+19415550000' })).toBe('+19415550100');
    expect(callbackTargetPhone({ direction: 'outbound', from_phone: '+19415550000', to_phone: '+19415550100' })).toBe('+19415550100');
  });

  test('resolveStaffRingTimeoutSec enforces opt-in & non-WS guards', async () => {
    const cfg = { agentEndpoint: 'wss://portal.wavespestcontrol.com/ws/voice-live', ringTimeoutSec: 25, v2StagedPickup: true };
    expect(resolveStaffRingTimeoutSec(cfg, new Date('2026-06-24T16:00:00Z'))).toBe(18);
    expect(resolveStaffRingTimeoutSec({ agentEndpoint: 'wss://portal.wavespestcontrol.com/ws/voice-live', ringTimeoutSec: 25 }, new Date('2026-06-24T16:00:00Z'))).toBe(25);
    expect(resolveStaffRingTimeoutSec({ agentEndpoint: '+19415550100', ringTimeoutSec: 25, v2StagedPickup: true }, new Date('2026-06-24T16:00:00Z'))).toBe(25);
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = 'false';
    expect(resolveStaffRingTimeoutSec(cfg, new Date('2026-06-24T16:00:00Z'))).toBe(25);
  });
});
