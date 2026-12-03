jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.fn = { now: () => 'NOW()' };
  return fn;
});
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const db = require('../models/db');
const { suppressNonMobileOnBounce, suppressDeadNumberOnBounce } = require('../services/messaging/landline-suppression');
const { checkSuppression, recordNonMobileSuppression, recordDeadNumberSuppression } = require('../services/messaging/validators/suppression');

let lastSuppressionChain = null;
let lastCustomersChain = null;
let insertResult = ['+18777175476']; // non-empty => a new row was recorded

function makeSuppressionChain() {
  const c = { _rows: [], _wheres: [] };
  c.insert = jest.fn((row) => { c._rows.push(row); return c; });
  c.onConflict = jest.fn(() => c);
  c.ignore = jest.fn(() => Promise.resolve(insertResult));
  // guarded-merge contract: merge({...}).where(reason cleared).where(active
  // false) — chain stays awaitable at every step.
  c.merge = jest.fn(() => c);
  // where/orWhere invoke function args against the chain itself so nested
  // guard groups (the supersedable-reason block) still record their clauses.
  c.where = jest.fn((...a) => {
    if (typeof a[0] === 'function') a[0].call(c);
    else c._wheres.push(a);
    return c;
  });
  c.orWhere = jest.fn((...a) => {
    if (typeof a[0] === 'function') a[0].call(c);
    else c._wheres.push(['or', ...a]);
    return c;
  });
  c.whereIn = jest.fn((...a) => { c._wheres.push(['in', ...a]); return c; });
  c.whereRaw = jest.fn((...a) => { c._wheres.push(['raw', ...a]); return c; });
  c.returning = jest.fn(() => c);
  c.then = (resolve, reject) => Promise.resolve(insertResult).then(resolve, reject);
  lastSuppressionChain = c;
  return c;
}

function makeCustomersChain() {
  const c = { _updates: [] };
  c.whereRaw = jest.fn(() => c);
  c.whereNull = jest.fn(() => c);
  c.where = jest.fn((arg) => {
    if (typeof arg === 'function') {
      const sub = {};
      sub.whereNull = jest.fn(() => sub);
      sub.orWhereNot = jest.fn(() => sub);
      arg(sub);
    }
    return c;
  });
  c.update = jest.fn((patch) => { c._updates.push(patch); return Promise.resolve(1); });
  lastCustomersChain = c;
  return c;
}

function wireDb() {
  db.mockImplementation((table) => {
    if (table === 'messaging_suppression') return makeSuppressionChain();
    if (table === 'customers') return makeCustomersChain();
    throw new Error(`Unexpected db table ${table}`);
  });
  // Suppression + cache write run in a transaction under the shared
  // per-phone advisory lock (codex #3495 r16); the mock trx is db itself.
  db.isTransaction = true;
  db.raw = jest.fn(async () => ({}));
  db.transaction = jest.fn(async (fn) => fn(db));
}

describe('landline suppression on delivery bounce', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    insertResult = ['+18777175476'];
    lastSuppressionChain = null;
    lastCustomersChain = null;
    wireDb();
  });

  test('records a non_mobile suppression on a carrier 30006 bounce', async () => {
    const res = await suppressNonMobileOnBounce({ errorCode: '30006', to: '(877) 717-5476' });

    expect(res.acted).toBe(true);
    expect(res.recorded).toBe(true);
    expect(res.phone).toBe('+18777175476'); // normalized to E.164
    expect(lastSuppressionChain._rows[0]).toMatchObject({ reason: 'non_mobile', active: true });
    expect(lastSuppressionChain._rows[0].source).toBe('twilio_status_30006');
    // Refreshes the customers.line_type cache too.
    expect(lastCustomersChain._updates[0]).toEqual({ line_type: 'landline' });
  });

  test('never clobbers a real existing record — the merge is guarded to clearance tombstones only', async () => {
    await suppressNonMobileOnBounce({ errorCode: '30006', to: '+18777175476' });

    expect(lastSuppressionChain.onConflict).toHaveBeenCalledWith('phone');
    // A pure clearance tombstone (reason='cleared', inactive) AND a
    // START-cleared non_mobile row (clearSuppression keeps the original
    // reason) are supersedable by a genuine landline verdict (codex r7 P1);
    // every other existing row keeps the never-clobber contract via the
    // guards below.
    expect(lastSuppressionChain.merge).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'non_mobile', active: true, cleared_at: null }),
    );
    expect(lastSuppressionChain._wheres).toEqual(expect.arrayContaining([
      ['in', 'messaging_suppression.reason', ['cleared', 'non_mobile', 'dead_number']],
      ['messaging_suppression.active', false],
    ]));
  });

  test('opt_out cleared by an explicit START is supersedable by a genuinely newer 30006 (hook r17)', async () => {
    // clearSuppression keeps reason='opt_out' on a START clear but stamps
    // source='cleared_by:twilio_*' — the merge guard must accept that row
    // (a NEWER bounce is fresh carrier evidence the line cannot take SMS)
    // while ADMIN-cleared opt_out (any other source) and wrong_number/
    // manual_dnc stay untouchable.
    await suppressNonMobileOnBounce({ errorCode: '30006', to: '+18777175476' });
    expect(lastSuppressionChain._wheres).toEqual(expect.arrayContaining([
      ['messaging_suppression.reason', 'opt_out'],
      ['raw', "messaging_suppression.source LIKE 'cleared_by:twilio\\_%' ESCAPE '\\'"],
    ]));
  });

  test('ignores non-landline delivery codes (e.g. 30003 unreachable handset)', async () => {
    const res = await suppressNonMobileOnBounce({ errorCode: '30003', to: '+18777175476' });

    expect(res.acted).toBe(false);
    expect(res.reason).toBe('not_a_landline_code');
    expect(db).not.toHaveBeenCalledWith('messaging_suppression');
  });

  test('no-ops when there is no recipient number', async () => {
    const res = await suppressNonMobileOnBounce({ errorCode: '30006', to: '' });
    expect(res.acted).toBe(false);
    expect(res.reason).toBe('no_recipient');
  });

  test('reports recorded=false when the row already existed (conflict ignored)', async () => {
    insertResult = []; // conflict => nothing inserted
    const res = await suppressNonMobileOnBounce({ errorCode: '30006', to: '+18777175476' });
    expect(res.acted).toBe(true);
    expect(res.recorded).toBe(false);
  });

  test('leaves the customers.line_type cache untouched when the verdict did not record', async () => {
    // A stale 30006 (delayed callback losing to a newer START's clearance
    // tombstone) or any standing row leaves recorded=false — the line_type
    // cache write must stay silent too, or isLandline() re-blocks the
    // opted-in recipient through the cache after START deleted the
    // phone-keyed entry (codex r4 P1).
    insertResult = [];
    await suppressNonMobileOnBounce({ errorCode: '30006', to: '+18777175476' });
    expect(db).not.toHaveBeenCalledWith('customers');
    expect(lastCustomersChain).toBeNull();
  });

  test('recordNonMobileSuppression writes reason non_mobile via insert-if-absent', async () => {
    const res = await recordNonMobileSuppression({ phone: '+18777175476', source: 'twilio_status_30006' });
    expect(res.ok).toBe(true);
    expect(res.recorded).toBe(true);
    expect(lastSuppressionChain.merge).toHaveBeenCalled(); // guarded tombstone-only merge
    // RETURNING is what makes recorded trustworthy on Postgres — without it
    // an applied write and a guard-rejected conflict are indistinguishable
    // (codex r6 P2).
    expect(lastSuppressionChain.returning).toHaveBeenCalledWith('phone');
  });
});

describe('checkSuppression non_mobile branch', () => {
  test.each(['sms', undefined, 'unknown'])('blocks non_mobile for %s with a dedicated code', async (channel) => {
    const result = await checkSuppression(
      { to: '+18777175476', channel },
      {},
      { suppression: { reason: 'non_mobile', created_at: '2026-06-20T10:00:00Z' } },
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe('SUPPRESSED_NON_MOBILE');
  });

  test.each(['email', 'push'])('non_mobile allows verified %s delivery', async (channel) => {
    expect(await checkSuppression({ channel }, {}, {
      suppressionLoaded: true, suppression: { reason: 'non_mobile' },
    })).toEqual({ ok: true });
  });

  test.each(['email', 'push'])('non_mobile never authorizes %s with an unverified suppression read', async (channel) => {
    expect(await checkSuppression({ channel }, {}, {
      suppression: { reason: 'non_mobile' },
    })).toMatchObject({ ok: false, code: 'SUPPRESSION_LOOKUP_FAILED' });
  });

  test.each(['email', 'push'].flatMap(channel => [
    'manual_dnc', 'opt_out_keyword', 'opt_out_natural_language', 'wrong_number', 'unknown',
  ].map(reason => [channel, reason])))('%s still refuses hard suppression %s', async (channel, reason) => {
    expect(await checkSuppression({ channel }, {}, {
      suppressionLoaded: true, suppression: { reason },
    })).toMatchObject({ ok: false });
  });
});

// Owner ruling 2026-09-27: a STOP text and a wrong-number flag are facts
// about the phone, so they never stop a payment or billing email; a staff
// do-not-contact (and any unknown reason) still does. Texts and App keep
// the HARD semantics.
describe('checkSuppression payment-email carve-out', () => {
  const billingEmails = [
    ['the billing email authority recheck', { channel: 'email', to: '+19415550100', metadata: { billingDeliveryLeg: true } }],
    ['a routed billing Email leg', { channel: 'email', metadata: { billingDeliveryLeg: 'email', billingDeliveryCategory: 'invoice' } }],
    ['a billing-purpose email', { channel: 'email', audience: 'customer', customerId: 'c1', purpose: 'billing' }],
  ];
  const loaded = (reason) => ({ suppressionLoaded: true, suppression: { reason, created_at: '2026-09-01T12:00:00Z' } });

  test.each(billingEmails.flatMap(([label, input]) => [
    'opt_out', 'opt_out_keyword', 'opt_out_natural_language', 'wrong_number',
  ].map((reason) => [label, reason, input])))('%s is not stopped by %s', async (_label, reason, input) => {
    expect(await checkSuppression(input, {}, loaded(reason))).toEqual({ ok: true });
  });

  test.each(billingEmails.flatMap(([label, input]) => [
    ['manual_dnc', 'SUPPRESSED_MANUAL_DNC'], ['mystery_reason', 'SUPPRESSED_OTHER'],
  ].map(([reason, code]) => [label, reason, input, code])))('%s is still stopped by %s', async (_label, reason, input, code) => {
    expect(await checkSuppression(input, {}, loaded(reason))).toMatchObject({ ok: false, code });
  });

  test('an unreadable suppression state still fails closed for a billing email', async () => {
    expect(await checkSuppression(billingEmails[0][1], {}, { suppression: { reason: 'opt_out_keyword' } }))
      .toMatchObject({ ok: false, code: 'SUPPRESSION_LOOKUP_FAILED' });
  });

  test.each([
    ['a billing text', { channel: 'sms', purpose: 'billing', metadata: { billingDeliveryLeg: 'sms' } }, 'SUPPRESSED_OPT_OUT'],
    ['a billing App leg', { channel: 'push', metadata: { billingDeliveryLeg: 'push', billingDeliveryCategory: 'invoice' } }, 'SUPPRESSED_OPT_OUT'],
    ['a non-billing email', { channel: 'email', audience: 'customer', purpose: 'appointment' }, 'SUPPRESSED_OPT_OUT'],
  ])('%s keeps STOP as a hard stop', async (_label, input, code) => {
    expect(await checkSuppression(input, {}, loaded('opt_out_keyword'))).toMatchObject({ ok: false, code });
  });
});

describe('dead-number (30005) 3-consecutive-bounce suppression (owner 2026-12-02)', () => {
  let smsLogRows = [];
  function makeSmsLogChain() {
    const c = {};
    c.where = jest.fn((arg) => {
      if (typeof arg === 'function') arg.call(c);
      return c;
    });
    c.whereNotNull = jest.fn(() => c);
    c.whereRaw = jest.fn(() => c);
    c.whereIn = jest.fn(() => c);
    c.orWhere = jest.fn(() => c);
    c.orderBy = jest.fn(() => c);
    c.select = jest.fn(async () => smsLogRows);
    return c;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    smsLogRows = [];
    insertResult = ['+19415550199'];
    lastSuppressionChain = null;
    lastCustomersChain = null;
    db.mockImplementation((table) => {
      if (table === 'sms_log') return makeSmsLogChain();
      if (table === 'messaging_suppression') return makeSuppressionChain();
      if (table === 'customers') return makeCustomersChain();
      throw new Error(`Unexpected db table ${table}`);
    });
    db.isTransaction = true;
    db.raw = jest.fn(async () => ({}));
    db.transaction = jest.fn(async (fn) => fn(db));
  });

  const bounce = (sid, minsAgo, code = '30005', status = 'undelivered') => ({
    twilio_sid: sid,
    status,
    created_at: new Date(Date.now() - minsAgo * 60 * 1000).toISOString(),
    metadata: code ? { twilio_error_code: code } : {},
  });

  test('does NOT suppress on 1 or 2 consecutive 30005 bounces, or on 30003, or when a delivery or other code breaks the streak', async () => {
    // 1 bounce
    smsLogRows = [bounce('SM1', 10)];
    expect(await suppressDeadNumberOnBounce({ errorCode: '30005', status: 'undelivered', to: '+19415550199', sid: 'SM1' }))
      .toMatchObject({ acted: false, reason: 'below_threshold', consecutive: 1 });
    expect(lastSuppressionChain).toBeNull();

    // 2 bounces
    smsLogRows = [bounce('SM1', 20), bounce('SM2', 10)];
    expect(await suppressDeadNumberOnBounce({ errorCode: '30005', status: 'undelivered', to: '+19415550199', sid: 'SM2' }))
      .toMatchObject({ acted: false, reason: 'below_threshold', consecutive: 2 });
    expect(lastSuppressionChain).toBeNull();

    // Delivery breaks the streak -> only 2 consecutive after delivery
    smsLogRows = [bounce('SM1', 40), bounce('SM2', 30), bounce('SM-ok', 20, null, 'delivered'), bounce('SM3', 10), bounce('SM4', 5)];
    expect(await suppressDeadNumberOnBounce({ errorCode: '30005', status: 'undelivered', to: '+19415550199', sid: 'SM4' }))
      .toMatchObject({ acted: false, reason: 'below_threshold', consecutive: 2 });
    expect(lastSuppressionChain).toBeNull();

    // 30003 in the middle breaks the 30005 streak
    smsLogRows = [bounce('SM1', 30, '30005'), bounce('SM2', 20, '30003'), bounce('SM3', 10, '30005')];
    expect(await suppressDeadNumberOnBounce({ errorCode: '30005', status: 'undelivered', to: '+19415550199', sid: 'SM3' }))
      .toMatchObject({ acted: false, reason: 'below_threshold', consecutive: 1 });
    expect(lastSuppressionChain).toBeNull();

    // 30003 never triggers dead-number suppression even on 3 in a row
    smsLogRows = [bounce('SM1', 30, '30003'), bounce('SM2', 20, '30003'), bounce('SM3', 10, '30003')];
    expect(await suppressDeadNumberOnBounce({ errorCode: '30003', status: 'undelivered', to: '+19415550199', sid: 'SM3' }))
      .toMatchObject({ acted: false, reason: 'not_a_dead_number_code' });
    expect(lastSuppressionChain).toBeNull();
  });

  test('suppresses SMS with reason dead_number on 3rd consecutive 30005 bounce with zero deliveries between, without touching customers.line_type', async () => {
    smsLogRows = [bounce('SM1', 30, '30005'), bounce('SM2', 20, '30005'), bounce('SM3', 10, '30005')];
    const res = await suppressDeadNumberOnBounce({ errorCode: '30005', status: 'undelivered', to: '(941) 555-0199', sid: 'SM3' });
    expect(res).toMatchObject({ acted: true, recorded: true, consecutive: 3, phone: '+19415550199' });
    expect(lastSuppressionChain._rows[0]).toMatchObject({
      phone: '+19415550199',
      reason: 'dead_number',
      source: 'twilio_status_30005_3x',
      active: true,
    });
    expect(lastCustomersChain).toBeNull();
  });

  test('checkSuppression blocks SMS for dead_number while keeping verified email, push, and billing emails allowed', async () => {
    expect(await checkSuppression(
      { to: '+19415550199', channel: 'sms' },
      {},
      { suppressionLoaded: true, suppression: { reason: 'dead_number', created_at: '2026-12-02T10:00:00Z' } },
    )).toMatchObject({ ok: false, code: 'SUPPRESSED_DEAD_NUMBER' });

    for (const input of [
      { channel: 'email', audience: 'customer', purpose: 'appointment' },
      { channel: 'push', audience: 'customer', purpose: 'appointment' },
      { channel: 'email', audience: 'customer', purpose: 'billing', metadata: { billingDeliveryLeg: true } },
    ]) {
      expect(await checkSuppression(
        input,
        {},
        { suppressionLoaded: true, suppression: { reason: 'dead_number', created_at: '2026-12-02T10:00:00Z' } },
      )).toEqual({ ok: true });
    }
    expect(typeof recordDeadNumberSuppression).toBe('function');
  });
});
