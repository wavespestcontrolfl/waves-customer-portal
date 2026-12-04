jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/notification-triggers', () => ({
  triggerNotification: jest.fn(async () => ({ bellWritten: true, push: null })),
}));

const db = require('../models/db');
const { triggerNotification } = require('../services/notification-triggers');
const {
  alertTwilioFailure,
  closeCarrierFilterAlertOnSmsDelivery,
  closeCarrierFilterAlertOnServiceReportEmailDelivery,
  hashSid,
  publicDedupeKey,
  sanitizeFailureText,
  _test,
} = require('../services/twilio-failure-alerts');

const CLAIM_SQL_RE = /INSERT INTO twilio_alert_dedupe/i;

// One fresh chain object per db('twilio_alert_dedupe') invocation so the
// release (where({dedupe_key}) → del), confirm (where({dedupe_key}) →
// update), and prune (where('last_alerted_at', ...) → del) paths can be told
// apart after the fact.
let queries;

function newQuery() {
  const q = {
    where: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    select: jest.fn().mockResolvedValue([]),
    first: jest.fn().mockResolvedValue(null),
    del: jest.fn().mockResolvedValue(1),
    update: jest.fn().mockResolvedValue(1),
  };
  queries.push(q);
  return q;
}

function byKeyCalls(method) {
  return queries.filter((q) =>
    q.where.mock.calls.some(([arg]) => arg && typeof arg === 'object' && 'dedupe_key' in arg) &&
    q[method].mock.calls.length > 0
  );
}
const releaseCalls = () => byKeyCalls('del');
const confirmCalls = () => byKeyCalls('update');

// db.raw serves two roles: the awaited atomic claim (returns pg-shaped
// { rows }) and inert SQL fragments used as query-builder values (prune's
// interval). Route on the SQL text; `claims` yields one result per claim
// call, defaulting to "window claimed".
const PENDING_SQL_RE = /SELECT \(delivered_at IS NULL\)/i;

function mockDbRaw(claims = [], pendingStates = []) {
  const claimQueue = [...claims];
  const pendingQueue = [...pendingStates];
  db.raw = jest.fn((sql) => {
    const s = String(sql);
    if (CLAIM_SQL_RE.test(s)) {
      const claimed = claimQueue.length ? claimQueue.shift() : true;
      return Promise.resolve({
        rows: claimed ? [{ dedupe_key: 'claimed', claimed_at: '2026-07-27 12:00:00.123456+00' }] : [],
      });
    }
    if (PENDING_SQL_RE.test(s)) {
      // Default: the blocking row was a delivered duplicate.
      const state = pendingQueue.length ? pendingQueue.shift() : { pending: false, retry_in_s: 0 };
      return Promise.resolve({ rows: [state] });
    }
    return { __rawFragment: sql };
  });
}

function claimedKeys() {
  return db.raw.mock.calls
    .filter(([sql]) => CLAIM_SQL_RE.test(String(sql)))
    .map(([, params]) => params[0]);
}

describe('Twilio failure alerts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    queries = [];
    db.mockImplementation(() => newQuery());
    db.fn = { now: jest.fn(() => 'NOW()') };
    mockDbRaw();
  });

  test('sanitizes provider text before admin notification dispatch', async () => {
    await alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      phase: 'send_api',
      status: 'failed',
      sid: 'SM1234567890abcdef1234567890abcdef',
      errorCode: '30007',
      errorMessage: 'Twilio failed for +19415551212 and SM1234567890abcdef1234567890abcdef sent to owner@example.com',
      from: '+19413187612',
      to: '+19415551212',
      dedupeKey: 'twilio:sms:outbound:+19415551212:SM1234567890abcdef1234567890abcdef',
    });

    expect(triggerNotification).toHaveBeenCalledWith('twilio_failure', expect.objectContaining({
      errorMessage: 'Twilio failed for [phone] and SM...abcdef sent to [email]',
      fromMasked: '***7612',
      toMasked: '***1212',
      // Owner ruling 2026-07-30: the bell shows the real numbers (the
      // twilio_failure trigger is allowContactDetails). remoteName/customerId
      // stay null here — the customers lookup is unavailable in this mock.
      fromPhone: '+19413187612',
      toPhone: '+19415551212',
      remoteName: null,
      customerId: null,
      sidMasked: 'SM...abcdef',
      dedupeKey: expect.stringMatching(/^twilio:[a-f0-9]{16}$/),
    }));

    const payload = triggerNotification.mock.calls[0][1];
    expect(payload).not.toHaveProperty('sid');
    expect(payload.dedupeKey).not.toContain('+19415551212');
    expect(payload.dedupeKey).not.toContain('SM1234567890abcdef1234567890abcdef');
  });

  test('sanitizes lookup urls, phone numbers, emails, and Twilio SIDs', () => {
    expect(sanitizeFailureText(
      'GET https://lookups.twilio.com/v2/PhoneNumbers/%2B19415551212?Fields=caller_name failed for +19415551212 ZZ1234567890abcdef1234567890abcdef test@example.com'
    )).toBe(
      'GET https://lookups.twilio.com/v2/PhoneNumbers/[phone]?Fields=caller_name failed for [phone] ZZ...abcdef [email]'
    );
  });

  test('hashes caller-provided dedupe keys before persistence', () => {
    expect(publicDedupeKey('raw:+19415551212:SM1234567890abcdef1234567890abcdef'))
      .toMatch(/^twilio:[a-f0-9]{16}$/);
  });

  test('keys inbound failures by the caller, not the shared business line', async () => {
    const shared = {
      channel: 'voice',
      direction: 'inbound',
      phase: 'webhook',
      status: 'failed',
      to: '+19413187612', // Waves business line — identical on every inbound failure
    };
    await alertTwilioFailure({ ...shared, sid: 'CA1', from: '+19415550001' });
    await alertTwilioFailure({ ...shared, sid: 'CA2', from: '+19415550002' });
    await alertTwilioFailure({ ...shared, sid: 'CA3', from: '+19415550001' });

    const keys = claimedKeys();
    expect(keys).toHaveLength(3);
    // Different callers must never share a key (one caller's failure would
    // suppress the others' alerts for the whole window).
    expect(keys[0]).not.toBe(keys[1]);
    // Same caller dedupes together even though every event has a fresh SID.
    expect(keys[2]).toBe(keys[0]);
  });

  test('outbound repeat failures to one number share a key across SIDs and statuses', async () => {
    mockDbRaw([true, false]);
    const shared = {
      channel: 'sms',
      direction: 'outbound',
      phase: 'delivery',
      from: '+19413187612',
      to: '+19415550009',
      errorCode: '30003',
    };
    const first = await alertTwilioFailure({ ...shared, sid: 'SM1', status: 'failed' });
    const second = await alertTwilioFailure({ ...shared, sid: 'SM2', status: 'undelivered' });

    const keys = claimedKeys();
    expect(keys[1]).toBe(keys[0]);
    expect(first).toEqual({ bellWritten: true, push: null });
    expect(second).toEqual({ skipped: true, reason: 'duplicate' });
    expect(triggerNotification).toHaveBeenCalledTimes(1);
  });

  test('formatted, bare, and E.164 forms of one number share a key', async () => {
    const shared = { channel: 'sms', direction: 'outbound', phase: 'delivery', status: 'failed' };
    await alertTwilioFailure({ ...shared, sid: 'SM1', to: '(941) 555-0009' });
    await alertTwilioFailure({ ...shared, sid: 'SM2', to: '+19415550009' });
    await alertTwilioFailure({ ...shared, sid: 'SM3', to: '9415550009' });

    const keys = claimedKeys();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toBe(keys[0]);
  });

  test('non-phone remote values take the per-event fallback', async () => {
    const shared = { channel: 'voice', direction: 'inbound', phase: 'webhook', status: 'failed', to: '+19413187612' };
    await alertTwilioFailure({ ...shared, sid: 'CA1', from: 'client:anonymous' });
    await alertTwilioFailure({ ...shared, sid: 'CA2', from: 'client:anonymous' });

    const keys = claimedKeys();
    expect(keys[0]).not.toBe(keys[1]);
  });

  test('unknown direction takes the per-event fallback, never a shared-line key', async () => {
    // The voice /call-status catch path passes direction 'unknown'. Guessing
    // outbound there would key on `to` — a Waves business line — and one
    // error would suppress every other caller to that line for the window.
    const shared = {
      channel: 'voice',
      direction: 'unknown',
      phase: 'status',
      status: 'failed',
      from: '+19415550001',
      to: '+19413187612',
    };
    await alertTwilioFailure({ ...shared, sid: 'CA1' });
    await alertTwilioFailure({ ...shared, sid: 'CA2' });

    const keys = claimedKeys();
    expect(keys[0]).not.toBe(keys[1]);
    expect(triggerNotification).toHaveBeenCalledTimes(2);
  });

  test('events with no phone and no SID never share a key', async () => {
    // Malformed webhooks can arrive with an empty body — a constant fallback
    // key would suppress every later such failure for the whole window.
    const shared = { channel: 'sms', direction: 'inbound', phase: 'webhook', status: 'failed' };
    await alertTwilioFailure({ ...shared });
    await alertTwilioFailure({ ...shared });

    const keys = claimedKeys();
    expect(keys[0]).not.toBe(keys[1]);
    expect(triggerNotification).toHaveBeenCalledTimes(2);
  });

  test('fails open when the dedupe table is unavailable, and never releases what it does not own', async () => {
    db.raw = jest.fn((sql) => {
      if (CLAIM_SQL_RE.test(String(sql))) return Promise.reject(new Error('claim down'));
      return { __rawFragment: sql };
    });
    triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: null, error: 'still down' });

    const result = await alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      status: 'failed',
      to: '+19415550009',
    });

    expect(triggerNotification).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ bellWritten: false, push: null, error: 'still down' });
    // Unowned claim: no release, no confirm — releasing could delete a valid
    // in-window row established by an earlier delivered alert.
    expect(releaseCalls()).toHaveLength(0);
    expect(confirmCalls()).toHaveLength(0);
  });

  test('confirms the lease to the full window after successful delivery', async () => {
    await alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      status: 'failed',
      to: '+19415550009',
    });

    expect(confirmCalls()).toHaveLength(1);
    expect(confirmCalls()[0].update).toHaveBeenCalledWith({ delivered_at: 'NOW()' });
    // Confirmation is scoped to the exact claim we took (timestamp token) —
    // a newer claim by another process must never be confirmed by us.
    expect(confirmCalls()[0].whereRaw).toHaveBeenCalledWith(
      expect.stringContaining('timestamptz'),
      ['2026-07-27 12:00:00.123456+00']
    );
    expect(releaseCalls()).toHaveLength(0);
  });

  test('push-only delivery confirms the claimed window', async () => {
    triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: { sent: 2, failed: 0 } });

    await alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      status: 'failed',
      to: '+19415550009',
    });

    expect(confirmCalls()).toHaveLength(1);
    expect(releaseCalls()).toHaveLength(0);
  });

  test('a bell-policy silence confirms the window instead of releasing it', async () => {
    // The admin chose to mute this bell: nothing failed, so the next failure to
    // the same number must stay a duplicate rather than re-run the alert.
    triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: { sent: 0, skipped: 'bell_policy' }, policySilenced: true });

    await alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      status: 'failed',
      to: '+19415550009',
    });

    expect(confirmCalls()).toHaveLength(1);
    expect(releaseCalls()).toHaveLength(0);
  });

  test('releases the claimed window when notification dispatch throws', async () => {
    triggerNotification.mockRejectedValueOnce(new Error('bell down'));

    await expect(alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      status: 'failed',
      to: '+19415550009',
    })).rejects.toThrow('bell down');

    expect(releaseCalls()).toHaveLength(1);
    expect(confirmCalls()).toHaveLength(0);
  });

  test('releases the window when dispatch reports no channel succeeded', async () => {
    // triggerNotification never throws in practice — bell/push failures come
    // back as a result object. That result must still give the window back.
    triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: null, error: 'db down' });

    const result = await alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      status: 'failed',
      to: '+19415550009',
    });

    expect(result).toEqual({ bellWritten: false, push: null, error: 'db down' });
    expect(releaseCalls()).toHaveLength(1);
    // Release is scoped to the exact claim we took, and only while still
    // pending — a re-claimed or confirmed row is left alone.
    expect(releaseCalls()[0].whereRaw).toHaveBeenCalledWith(
      expect.stringContaining('timestamptz'),
      ['2026-07-27 12:00:00.123456+00']
    );
    expect(releaseCalls()[0].whereNull).toHaveBeenCalledWith('delivered_at');
    expect(confirmCalls()).toHaveLength(0);
  });

  test('a caller blocked by another process\'s pending lease retries after expiry', async () => {
    jest.useFakeTimers();
    try {
      // First claim refused by a PENDING row (cross-process lease); after the
      // lease window passes, the retry claims and dispatches.
      mockDbRaw([false, true], [{ pending: true, retry_in_s: 1 }]);

      const promise = alertTwilioFailure({
        channel: 'sms',
        direction: 'outbound',
        status: 'failed',
        to: '+19415550009',
      });
      await jest.advanceTimersByTimeAsync(20000);

      const result = await promise;
      expect(result).toEqual({ bellWritten: true, push: null });
      expect(claimedKeys()).toHaveLength(2);
      expect(triggerNotification).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a lease still contested after one retry is skipped, a delivered row is a duplicate', async () => {
    jest.useFakeTimers();
    try {
      mockDbRaw(
        [false, false],
        [{ pending: true, retry_in_s: 0 }, { pending: true, retry_in_s: 0 }]
      );

      const promise = alertTwilioFailure({
        channel: 'sms',
        direction: 'outbound',
        status: 'failed',
        to: '+19415550009',
      });
      await jest.advanceTimersByTimeAsync(20000);

      expect(await promise).toEqual({ skipped: true, reason: 'pending_conflict' });
      expect(triggerNotification).not.toHaveBeenCalled();

      // Refused claim + delivered row (default pending state) → duplicate, no retry.
      mockDbRaw([false]);
      expect(await alertTwilioFailure({
        channel: 'sms',
        direction: 'outbound',
        status: 'failed',
        to: '+19415550009',
      })).toEqual({ skipped: true, reason: 'duplicate' });
    } finally {
      jest.useRealTimers();
    }
  });

  test('an overlapping same-key caller takes over after a failed dispatch', async () => {
    // The losing claimant must not be skipped while the winner's delivery is
    // still unknown: it waits, and if the winner fails and releases the
    // window, it claims and dispatches itself.
    let resolveFirst;
    triggerNotification
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(async () => ({ bellWritten: true, push: null }));

    const shared = { channel: 'sms', direction: 'outbound', status: 'failed', to: '+19415550009' };
    // Same tick, no await between them — the exact race where an
    // asynchronously-checked map would let both proceed independently.
    const first = alertTwilioFailure({ ...shared, sid: 'SM1' });
    const second = alertTwilioFailure({ ...shared, sid: 'SM2' });
    await new Promise((r) => setImmediate(r));

    expect(triggerNotification).toHaveBeenCalledTimes(1);
    resolveFirst({ bellWritten: false, push: null, error: 'db down' });

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toEqual({ bellWritten: false, push: null, error: 'db down' });
    expect(r2).toEqual({ bellWritten: true, push: null });
    expect(triggerNotification).toHaveBeenCalledTimes(2);
    // The failed winner released; the taker confirmed its own claim.
    expect(releaseCalls()).toHaveLength(1);
    expect(confirmCalls()).toHaveLength(1);
  });

  test('skips duplicate outbound SMS 30005/30003 twilio_failure bell when an open dead-number alert already covers that phone', async () => {
    db.mockImplementation((table) => {
      const q = newQuery();
      if (table === 'notifications') {
        q.first = jest.fn(async () => (
          q.whereNull.mock.calls.some(([col]) => col === 'done_at')
            ? { id: 'open-dead-number-notif' }
            : null
        ));
      }
      return q;
    });

    const skipped30005 = await alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      phase: 'delivery',
      status: 'undelivered',
      sid: 'SM30005',
      errorCode: '30005',
      from: '+19413187612',
      to: '+19415550199',
    });
    expect(skipped30005).toEqual({ skipped: true, reason: 'covered_by_dead_number_alert' });
    expect(triggerNotification).not.toHaveBeenCalled();

    // Unrelated error code (e.g. 30007 carrier filtering) still raises even if a dead-number row exists
    const sent30007 = await alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      phase: 'delivery',
      status: 'undelivered',
      sid: 'SM30007',
      errorCode: '30007',
      from: '+19413187612',
      to: '+19415550199',
    });
    expect(sent30007).toEqual({ bellWritten: true, push: null });
    expect(triggerNotification).toHaveBeenCalledTimes(1);
  });

  test('auto-closes open 30007 bell when a later outbound SMS delivers and releases only that alert dedupe claim', async () => {
    const alertAt = new Date('2026-12-03T20:45:00Z');
    const deliveredAt = new Date('2026-12-03T20:50:56Z');
    const smsRowQuery = newQuery();
    smsRowQuery.first.mockResolvedValue({
      direction: 'outbound',
      status: 'delivered',
      to_phone: '+19415550101',
      created_at: deliveredAt,
    });
    const newerFailureQuery = newQuery();
    newerFailureQuery.first.mockResolvedValue(null);
    const notifSelectQuery = newQuery();
    notifSelectQuery.select.mockResolvedValue([{ id: 'notif-1', created_at: alertAt }]);
    const notifUpdateQuery = newQuery();
    notifUpdateQuery.update.mockResolvedValue(1);
    const dedupeQuery = newQuery();

    let smsCall = 0;
    let notifCall = 0;
    db.mockImplementation((table) => {
      if (table === 'sms_log') {
        smsCall += 1;
        return smsCall === 1 ? smsRowQuery : newerFailureQuery;
      }
      if (table === 'twilio_alert_dedupe') return dedupeQuery;
      notifCall += 1;
      return notifCall === 1 ? notifSelectQuery : notifUpdateQuery;
    });

    const closed = await closeCarrierFilterAlertOnSmsDelivery({
      sid: 'SM00000000000000000000000000000002',
      status: 'delivered',
      to: '+19415550101',
    });

    expect(closed).toBe(1);
    const expectedKey = publicDedupeKey('twilio:sms:outbound:party:19415550101:30007');
    expect(notifSelectQuery.whereRaw).toHaveBeenCalledWith("metadata->'payload'->>'errorCode' = ?", ['30007']);
    expect(notifSelectQuery.whereRaw).toHaveBeenCalledWith("metadata->'payload'->>'dedupeKey' = ?", [expectedKey]);
    expect(notifSelectQuery.where).toHaveBeenCalledWith('created_at', '<=', deliveredAt);
    expect(notifUpdateQuery.update).toHaveBeenCalledWith(expect.objectContaining({
      done_by: 'system:twilio-30007-autoclose',
      resolution: 'A later text to this number was delivered',
    }));
    expect(dedupeQuery.where).toHaveBeenCalledWith({ dedupe_key: expectedKey });
    expect(dedupeQuery.where).toHaveBeenCalledWith('last_alerted_at', '<=', alertAt);
    expect(dedupeQuery.del).toHaveBeenCalledTimes(1);
  });

  test('keeps 30007 bell open when a newer 30007 failure sits after the delivered SMS', async () => {
    const smsRowQuery = newQuery();
    smsRowQuery.first.mockResolvedValue({
      direction: 'outbound',
      status: 'delivered',
      to_phone: '+19415550101',
      created_at: new Date('2026-12-03T20:50:56Z'),
    });
    const newerFailureQuery = newQuery();
    newerFailureQuery.first.mockResolvedValue({ id: 'newer-30007-sms' });

    let smsCall = 0;
    db.mockImplementation(() => {
      smsCall += 1;
      return smsCall === 1 ? smsRowQuery : newerFailureQuery;
    });

    expect(await closeCarrierFilterAlertOnSmsDelivery({
      sid: 'SM00000000000000000000000000000002',
      status: 'delivered',
      to: '+19415550101',
    })).toBe(0);
  });

  test('does not close 30007 bell on non-delivered status, inbound SMS, or stored failed status', async () => {
    expect(await closeCarrierFilterAlertOnSmsDelivery({ sid: 'SM1', status: 'sent', to: '+19415550101' })).toBe(0);
    expect(db).not.toHaveBeenCalled();

    const inboundQuery = newQuery();
    inboundQuery.first.mockResolvedValue({
      direction: 'inbound',
      status: 'delivered',
      to_phone: '+19415550199',
      created_at: new Date('2026-12-03T20:55:05Z'),
    });
    db.mockImplementation(() => inboundQuery);
    expect(await closeCarrierFilterAlertOnSmsDelivery({ sid: 'SM2', status: 'delivered', to: '+19415550199' })).toBe(0);

    const conflictingStatusQuery = newQuery();
    conflictingStatusQuery.first.mockResolvedValue({
      direction: 'outbound',
      status: 'undelivered',
      to_phone: '+19415550101',
      created_at: new Date('2026-12-03T20:55:05Z'),
    });
    db.mockImplementation(() => conflictingStatusQuery);
    expect(await closeCarrierFilterAlertOnSmsDelivery({ sid: 'SM3', status: 'delivered', to: '+19415550101' })).toBe(0);
  });

  test('skips replayed 30007 callback for the exact same SID digest already auto-closed within 24h', async () => {
    const sid = 'SM00000000000000000000000000000001';
    const notifQuery = newQuery();
    notifQuery.first = jest.fn().mockResolvedValue({ id: 'already-closed-notif' });
    db.mockImplementation((table) => (table === 'notifications' ? notifQuery : newQuery()));

    const result = await alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      phase: 'delivery',
      status: 'undelivered',
      sid,
      errorCode: '30007',
      from: '+19415550199',
      to: '+19415550102',
    });

    expect(result).toEqual({ skipped: true, reason: 'already_auto_closed' });
    expect(notifQuery.whereRaw).toHaveBeenCalledWith("metadata->'payload'->>'sidHash' = ?", [hashSid(sid)]);
    expect(triggerNotification).not.toHaveBeenCalled();
  });

  test('auto-closes open 30007 bell when service report email delivers to primary email for the exact service record', async () => {
    const blockedSid = 'SM00000000000000000000000000000001';
    const alertAt = new Date('2026-12-03T20:41:27Z');
    const notifSelectQuery = newQuery();
    notifSelectQuery.select.mockResolvedValue([
      {
        id: 'notif-report-1',
        created_at: alertAt,
        metadata: {
          payload: {
            sidHash: hashSid(blockedSid),
            errorCode: '30007',
            customerId: 'cust-1',
            fallbackEmail: 'customer@example.com',
            dedupeKey: 'twilio:synthetic-key-1',
          },
        },
      },
      {
        id: 'notif-other-visit-2',
        created_at: alertAt,
        metadata: {
          payload: {
            sidHash: hashSid('SM00000000000000000000000000000099'),
            errorCode: '30007',
            customerId: 'cust-1',
            fallbackEmail: 'customer@example.com',
            dedupeKey: 'twilio:synthetic-key-2',
          },
        },
      },
    ]);
    const auditLogQuery = newQuery();
    auditLogQuery.select.mockResolvedValue([{ provider_message_id: blockedSid }]);
    const smsLogQuery = newQuery();
    smsLogQuery.select.mockResolvedValue([{ twilio_sid: blockedSid }]);
    const notifUpdateQuery = newQuery();
    notifUpdateQuery.update.mockResolvedValue(1);
    const dedupeQuery = newQuery();

    let notifCall = 0;
    db.mockImplementation((table) => {
      if (table === 'messaging_audit_log') return auditLogQuery;
      if (table === 'sms_log') return smsLogQuery;
      if (table === 'twilio_alert_dedupe') return dedupeQuery;
      notifCall += 1;
      return notifCall === 1 ? notifSelectQuery : notifUpdateQuery;
    });

    const closed = await closeCarrierFilterAlertOnServiceReportEmailDelivery({
      recipient_type: 'customer',
      recipient_id: 'cust-1',
      recipient_email_snapshot: 'customer@example.com',
      idempotency_key: 'service_report_ready:rec-123:primary',
      template_key: 'service.report_ready.legacy',
      categories: JSON.stringify(['service_report_v1']),
    }, { deliveredAt: new Date('2026-12-03T20:45:06Z') });

    expect(closed).toBe(1);
    // End-of-second fence accounts for SendGrid's whole-second event timestamps.
    expect(notifSelectQuery.where).toHaveBeenCalledWith('created_at', '<=', new Date('2026-12-03T20:45:06.999Z'));
    // Uncovered-failure check runs through reconciliation time (no upper emailAt cap).
    expect(smsLogQuery.where).not.toHaveBeenCalledWith('created_at', '<=', expect.anything());
    expect(auditLogQuery.whereRaw).toHaveBeenCalledWith("metadata->>'service_record_id' = ?", ['rec-123']);
    expect(auditLogQuery.whereRaw).toHaveBeenCalledWith(
      "metadata->>'original_message_type' = ANY(?)",
      [_test.SERVICE_REPORT_EMAIL_COVERED_SMS_TYPES]
    );
    expect(_test.SERVICE_REPORT_EMAIL_COVERED_SMS_TYPES).not.toContain('service_complete_with_invoice');
    expect(_test.SERVICE_REPORT_EMAIL_COVERED_SMS_TYPES).not.toContain('service_report_v1_with_invoice');
    expect(_test.SERVICE_REPORT_EMAIL_COVERED_SMS_TYPES).not.toContain('service_complete_paid_receipt');
    expect(notifUpdateQuery.whereIn).toHaveBeenCalledWith('id', ['notif-report-1']);
    expect(dedupeQuery.where).toHaveBeenCalledWith({ dedupe_key: 'twilio:synthetic-key-1' });
    expect(dedupeQuery.where).toHaveBeenCalledWith('last_alerted_at', '<=', alertAt);
    expect(dedupeQuery.del).toHaveBeenCalledTimes(1);
  });

  test('keeps 30007 bell open when another uncovered 30007 failure sits in the same 24h window', async () => {
    const blockedSid = 'SM00000000000000000000000000000001';
    const notifSelectQuery = newQuery();
    notifSelectQuery.select.mockResolvedValue([
      {
        id: 'notif-report-1',
        created_at: new Date('2026-12-03T20:41:27Z'),
        metadata: {
          payload: {
            sidHash: hashSid(blockedSid),
            errorCode: '30007',
            customerId: 'cust-1',
            fallbackEmail: 'customer@example.com',
          },
        },
      },
    ]);
    const auditLogQuery = newQuery();
    auditLogQuery.select.mockResolvedValue([{ provider_message_id: blockedSid }]);
    const smsLogQuery = newQuery();
    smsLogQuery.select.mockResolvedValue([
      { twilio_sid: blockedSid },
      { twilio_sid: 'SM00000000000000000000000000000077' },
    ]);

    db.mockImplementation((table) => {
      if (table === 'messaging_audit_log') return auditLogQuery;
      if (table === 'sms_log') return smsLogQuery;
      return notifSelectQuery;
    });

    const closed = await closeCarrierFilterAlertOnServiceReportEmailDelivery({
      recipient_type: 'customer',
      recipient_id: 'cust-1',
      recipient_email_snapshot: 'customer@example.com',
      idempotency_key: 'service_report_ready:rec-123:primary',
      template_key: 'service.report_ready.legacy',
      categories: ['service_report_v1'],
    });
    expect(closed).toBe(0);
  });

  test('does not close 30007 bell when service report email delivered only to a secondary/billing contact', async () => {
    const notifSelectQuery = newQuery();
    notifSelectQuery.select.mockResolvedValue([
      {
        id: 'notif-report-1',
        created_at: new Date('2026-12-03T20:41:27Z'),
        metadata: {
          payload: {
            sidHash: hashSid('SM00000000000000000000000000000001'),
            errorCode: '30007',
            customerId: 'cust-1',
            fallbackEmail: 'customer@example.com',
          },
        },
      },
    ]);
    db.mockImplementation(() => notifSelectQuery);

    const closed = await closeCarrierFilterAlertOnServiceReportEmailDelivery({
      recipient_type: 'customer',
      recipient_id: 'cust-1',
      recipient_email_snapshot: 'billing-copy@example.com',
      idempotency_key: 'service_report_ready:rec-123:billing',
      template_key: 'service.report_ready.legacy',
      categories: ['service_report_v1'],
    });
    expect(closed).toBe(0);
  });

  test('ignores non-service-report emails for 30007 email auto-close', async () => {
    const closed = await closeCarrierFilterAlertOnServiceReportEmailDelivery({
      recipient_type: 'customer',
      recipient_id: 'cust-1',
      recipient_email_snapshot: 'customer@example.com',
      idempotency_key: 'estimate:123',
      template_key: 'estimate.sent',
      categories: ['estimate'],
    });
    expect(closed).toBe(0);
    expect(db).not.toHaveBeenCalled();
  });
});
