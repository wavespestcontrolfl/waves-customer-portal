// db is mocked so the write-path describe below can drive extendEstimate
// end-to-end; every other describe here exercises pure/pre-write paths that
// never touch it.
// Mutable pricing-authority send gate (#3750): off by default.
const mockGateState = { sendRequiresServerPricing: false };
jest.mock('../config/feature-gates', () => {
  const actual = jest.requireActual('../config/feature-gates');
  return { ...actual, isEnabled: (key) => (key === 'sendRequiresServerPricing' ? mockGateState.sendRequiresServerPricing : actual.isEnabled(key)) };
});
jest.mock('../models/db', () => {
  const mockDeletes = [];
  const mockRaws = [];
  const dbFn = jest.fn((table) => {
    const b = { _table: table, _whereIn: null, _whereRaw: [] };
    for (const m of ['where', 'whereNull', 'whereNotNull', 'forUpdate']) b[m] = jest.fn(() => b);
    b.whereRaw = jest.fn((sql) => { b._whereRaw.push(sql); mockRaws.push({ table, sql }); return b; });
    b.whereIn = jest.fn((...args) => { b._whereIn = args; return b; });
    b.first = jest.fn(async () => ({ estimate_data: {} }));
    b.update = jest.fn(() => Promise.resolve(1));
    b.del = jest.fn(() => {
      mockDeletes.push({ table: b._table, whereIn: b._whereIn });
      return Promise.resolve(1);
    });
    return b;
  });
  dbFn.transaction = jest.fn(async (run) => run(dbFn));
  dbFn.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  dbFn.fn = { now: jest.fn(() => 'NOW()') };
  dbFn._deletes = mockDeletes;
  dbFn._raws = mockRaws;
  return dbFn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The re-arm heals uncounted sends before deleting their rows — pin the
// boundary; repair behavior itself is pinned in the follow-up suites.
jest.mock('../services/estimate-follow-up', () => ({
  _private: { repairFollowupCounters: jest.fn(async () => null) },
}));
// The zero-comms describe drives a NON-silent call and asserts nothing
// customer-facing fires — mock the senders so a guard regression fails
// here instead of reaching real template plumbing.
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true })),
}));

const db = require('../models/db');
const smsTemplatesRouter = require('../routes/admin-sms-templates');
const { repairFollowupCounters } = require('../services/estimate-follow-up')._private;
const {
  extendEstimate,
  computeExtensionExpiry,
  extensionStatusUpdate,
  EXTENDABLE_STATUSES,
  extensionDeliverableUnderGate,
  fixedBidBlocksExtension,
} = require('../services/estimate-extension');

const DAY = 86400000;
const NOW = new Date('2026-07-10T12:00:00Z');
const FUTURE = new Date(NOW.getTime() + 3 * DAY).toISOString();
const PAST = new Date(NOW.getTime() - 3 * DAY).toISOString();

describe('computeExtensionExpiry (shared by admin extend + public auto-grant)', () => {
  it('extends an already-expired estimate from NOW through 23:59:59 ET, not from the lapsed expiry', () => {
    const result = computeExtensionExpiry({ expires_at: PAST }, 7, NOW);
    expect(result.toISOString()).toBe('2026-07-18T03:59:59.000Z');
  });

  it('pushes an active estimate out from its CURRENT expiry through 23:59:59 ET', () => {
    const result = computeExtensionExpiry({ expires_at: FUTURE }, 7, NOW);
    expect(result.toISOString()).toBe('2026-07-21T03:59:59.000Z');
  });

  it('treats a missing expiry as "now" (7d from today through 23:59:59 ET)', () => {
    const result = computeExtensionExpiry({ expires_at: null }, 7, NOW);
    expect(result.toISOString()).toBe('2026-07-18T03:59:59.000Z');
  });
});

describe('extensionStatusUpdate (view-blocking status revival)', () => {
  it('revives a sweep-expired row to viewed when the customer had viewed', () => {
    expect(extensionStatusUpdate({ status: 'expired', viewed_at: PAST })).toBe('viewed');
  });

  it('revives a sweep-expired unviewed row to sent', () => {
    expect(extensionStatusUpdate({ status: 'expired', viewed_at: null })).toBe('sent');
  });

  it('revives send_failed (view-blocked regardless of expiry) the same way', () => {
    expect(extensionStatusUpdate({ status: 'send_failed', viewed_at: PAST })).toBe('viewed');
    expect(extensionStatusUpdate({ status: 'send_failed', viewed_at: null })).toBe('sent');
  });

  it('revives a DATE-EXPIRED stuck sending row with publication evidence (codex P2)', () => {
    // Left as 'sending', the extension's updated_at bump delays
    // recoverStaleScheduledEstimateClaims, and that recovery later flips the
    // row to send_failed/scheduled — killing the just-extended link.
    expect(extensionStatusUpdate({ status: 'sending', sent_at: PAST, expires_at: PAST }, NOW)).toBe('sent');
    expect(extensionStatusUpdate({ status: 'sending', viewed_at: PAST, expires_at: PAST }, NOW)).toBe('viewed');
  });

  it('leaves already-viewable statuses untouched (returns null = no status write)', () => {
    expect(extensionStatusUpdate({ status: 'sent', viewed_at: null })).toBe(null);
    expect(extensionStatusUpdate({ status: 'viewed', viewed_at: PAST })).toBe(null);
    // An ACTIVE (future-expiry) or evidence-less 'sending' row belongs to the
    // in-flight send machinery.
    expect(extensionStatusUpdate({ status: 'sending', sent_at: PAST, expires_at: FUTURE }, NOW)).toBe(null);
    expect(extensionStatusUpdate({ status: 'sending', sent_at: null, viewed_at: null, expires_at: PAST }, NOW)).toBe(null);
  });
});

describe('extendEstimate validation (pre-write throws)', () => {
  it('allows an ordinary group and blocks an unreadable group before a public grant', async () => {
    const query = { select: jest.fn(async () => [{ estimate_data: { proposal: {} } }]) };
    for (const method of ['where', 'whereNot', 'whereNull', 'whereIn', 'whereRaw']) query[method] = jest.fn(() => query);
    const database = jest.fn(() => query);
    const anchor = { id: 'group-anchor', estimate_group_id: 'ordinary-group' };
    expect(await fixedBidBlocksExtension(database, anchor)).toBe(false);
    query.select.mockRejectedValueOnce(new Error('read failed'));
    expect(await fixedBidBlocksExtension(database, anchor)).toBe(true);
  });

  it('reads every live sibling for the fixed-hold verdict, not only the revivable ones (GH codex P1 on #4309)', async () => {
    const query = { select: jest.fn(async () => []) };
    for (const method of ['where', 'whereNot', 'whereNull', 'whereIn', 'whereRaw']) query[method] = jest.fn(() => query);
    const database = jest.fn(() => query);
    expect(await fixedBidBlocksExtension(database, { id: 'group-anchor', estimate_group_id: 'ordinary-group' })).toBe(false);
    expect(query.whereIn).toHaveBeenCalledWith('status', ['draft', 'scheduled', 'sending', 'send_failed', 'sent', 'viewed', 'expired']);
    expect(query.whereNull).toHaveBeenCalledWith('archived_at');
    expect(query.whereNull).not.toHaveBeenCalledWith('price_locked_at');
    expect(query.whereRaw).toHaveBeenCalledWith(expect.stringMatching(/^NOT \(COALESCE\(estimate_data->'proposal'->>'validThrough'/));
  });

  it.each(['sending', 'scheduled', 'sent', 'expired'])('refuses the entire extension before writing when a %s sibling has fixed validity', async (status) => {
    const update = jest.fn();
    const query = { update, select: jest.fn(async () => [{ status, estimate_data: { proposal: { validThrough: '2020-01-01' } } }]) };
    for (const method of ['where', 'whereNot', 'whereNull', 'whereIn', 'whereRaw']) query[method] = jest.fn(() => query);
    db.mockImplementationOnce(() => query);
    await expect(extendEstimate({
      estimate: { id: 'group-anchor', estimate_group_id: 'fixed-group', status: 'viewed', sent_at: PAST, expires_at: PAST },
      days: 7, silent: true, entryPoint: 'test', workflow: 'test',
    })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/fixed validity/) });
    expect(update).not.toHaveBeenCalled();
  });

  it('rechecks a fixed sibling after acquiring the group lock without writing either row', async () => {
    const anchor = { id: 'anchor', estimate_group_id: 'group', status: 'viewed', expires_at: PAST };
    const update = jest.fn();
    let locked = false;
    const query = { update, select: jest.fn(async (...columns) => columns.includes('id')
      ? [anchor]
      : [{ estimate_data: { proposal: locked ? { validThrough: '2099-12-21' } : {} } }]) };
    for (const method of ['where', 'whereNot', 'whereNull', 'whereIn', 'whereRaw', 'orderBy', 'forUpdate']) query[method] = jest.fn(() => query);
    const trx = jest.fn(() => query);
    trx.raw = jest.fn(async () => { locked = true; });
    db.mockImplementationOnce(() => query);
    db.transaction.mockImplementationOnce(async (run) => run(trx));
    await expect(extendEstimate({ estimate: anchor, days: 7, silent: true }))
      .rejects.toMatchObject({ code: 'FIXED_BID_VALIDITY' });
    expect(locked).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });

  it('classifies a fixed hold added to an ungrouped row after preflight before any extension write', async () => {
    const estimate = { id: 'ordinary', status: 'viewed', sent_at: PAST, expires_at: PAST, estimate_data: {} };
    const query = { update: jest.fn(), first: jest.fn(async () => ({
      estimate_data: { proposal: { enabled: true, validThrough: '2099-12-21' } },
    })) };
    for (const method of ['where', 'whereNull', 'forUpdate']) query[method] = jest.fn(() => query);
    const trx = jest.fn(() => query);
    db.transaction.mockImplementationOnce(async (run) => run(trx));
    await expect(extendEstimate({ estimate, days: 7, silent: true }))
      .rejects.toMatchObject({ statusCode: 400, code: 'FIXED_BID_VALIDITY' });
    expect(query.forUpdate).toHaveBeenCalledTimes(1);
    expect(query.update).not.toHaveBeenCalled();
  });

  it('refuses a LIVE sending claim — in-flight finalization owns status and expiry', async () => {
    // Thrown BEFORE any DB access: an extension mid-send would either be
    // overwritten by the send's final expires_at write or steal its claim.
    await expect(extendEstimate({
      estimate: { id: 1, status: 'sending', expires_at: FUTURE },
      days: 7,
      entryPoint: 'test',
      workflow: 'test',
    })).rejects.toMatchObject({ statusCode: 400 });
    // Null expiry = mid-send window not written yet: also live, also refused.
    await expect(extendEstimate({
      estimate: { id: 1, status: 'sending', expires_at: null },
      days: 7,
      entryPoint: 'test',
      workflow: 'test',
    })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('refuses a STALE sending row with no publication evidence — re-send, not extend', async () => {
    // No sent_at/viewed_at means the crashed send never reached the customer:
    // there is no link to extend, and the row would stay status='sending' for
    // the stale-send recovery to flip to send_failed later.
    await expect(extendEstimate({
      estimate: { id: 1, status: 'sending', expires_at: PAST, sent_at: null, viewed_at: null },
      days: 7,
      entryPoint: 'test',
      workflow: 'test',
    })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('extendEstimate post-write: engine expiring re-arm (codex 2736 r9)', () => {
  it('deletes the engine expiring jobs + ledger rows after the guarded update (silent extension)', async () => {
    db._deletes.length = 0;
    const res = await extendEstimate({
      estimate: { id: 'est-9', status: 'viewed', archived_at: null, expires_at: FUTURE, viewed_at: PAST },
      days: 7,
      silent: true,
      entryPoint: 'test',
      workflow: 'test',
    });
    expect(res.newExpiry).toBeInstanceOf(Date);
    // Uncounted sends are healed into the estimate's counters BEFORE their
    // rows are deleted (codex 2736 r11) — never destroy uncounted evidence.
    // Age-thresholded (r14): a seconds-old row can be a live processor's
    // pre-send claim — counting it would leave a phantom touch.
    expect(repairFollowupCounters).toHaveBeenCalledWith('est-9', { olderThanMinutes: 10 });
    // The one-lifecycle enqueue guard + sends-group budget key on these rows;
    // deleting them IS the re-arm for the new deadline (mirrors the
    // followup_expiring_sent reset).
    expect(db._deletes).toEqual([
      { table: 'estimate_followup_jobs', whereIn: ['rule_key', ['expiring_engaged', 'expiring_never_viewed']] },
      { table: 'estimate_followup_sends', whereIn: ['rule_key', ['expiring_engaged', 'expiring_never_viewed']] },
    ]);
  });

  it('the guarded expiry update refuses a row under a clarify re-price hold (codex r7 P0 on #3804)', async () => {
    db._raws.length = 0;
    await extendEstimate({
      estimate: { id: 'est-10', status: 'send_failed', archived_at: null, expires_at: PAST, viewed_at: PAST },
      days: 7,
      silent: true,
      entryPoint: 'test',
      workflow: 'test',
    });
    const { REPRICE_PENDING_ABSENT_SQL } = require('../utils/estimate-claim-sql');
    expect(db._raws).toContainEqual({ table: 'estimates', sql: REPRICE_PENDING_ABSENT_SQL });
  });
});

describe('extendEstimate zero-comms opt-out (#3391 round 9 in-hook audit)', () => {
  it('forces SILENT when estimate_data.noEngagementAutomation is true — a non-silent caller still sends nothing', async () => {
    // The public extension-request flow calls extendEstimate non-silently;
    // a click-mint's token holder extending after expiry must not trigger
    // the automatic SMS/email the lane promises never fire.
    const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
    sendCustomerMessage.mockClear();
    const res = await extendEstimate({
      estimate: {
        id: 'est-optout-1', status: 'viewed', archived_at: null,
        expires_at: PAST, viewed_at: PAST, customer_phone: '+15550100999',
        estimate_data: JSON.stringify({ noEngagementAutomation: true }),
      },
      days: 7,
      entryPoint: 'public_estimate_extension_request',
      workflow: 'public_estimate_extension_request',
    });
    expect(res.newExpiry).toBeInstanceOf(Date);
    expect(res.smsResult).toEqual({ sent: false, reason: 'silent' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  it('object-form estimate_data (jsonb hydration) forces silent identically', async () => {
    const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
    sendCustomerMessage.mockClear();
    const res = await extendEstimate({
      estimate: {
        id: 'est-optout-2', status: 'viewed', archived_at: null,
        expires_at: PAST, viewed_at: PAST, customer_phone: '+15550100999',
        estimate_data: { noEngagementAutomation: true },
      },
      days: 7,
      entryPoint: 'test',
      workflow: 'test',
    });
    expect(res.smsResult).toEqual({ sent: false, reason: 'silent' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('extendEstimate post-write SMS: annual-offer delivery guard (delivery-guards slice, re-cut of #4569)', () => {
  it('passes estimateId to sendCustomerMessage, and a withheld verdict never reports the confirmation SMS as sent', async () => {
    const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
    sendCustomerMessage.mockClear();
    // Simulates what the real send-customer-message chokepoint does when
    // annualHandoffGuard blocks — this suite mocks that chokepoint, so the
    // guard itself is proven elsewhere (estimate-annual-guard.test.js,
    // send-customer-message-predispatch.test.js); this pins the wiring.
    sendCustomerMessage.mockResolvedValueOnce({
      sent: false, blocked: true, code: 'ANNUAL_OFFER_WITHHELD', reason: 'annual_offer_withheld',
    });
    const getTemplateSpy = jest.spyOn(smsTemplatesRouter, 'getTemplate')
      .mockResolvedValueOnce('Your estimate was extended: {{estimate_url}}');
    try {
      const res = await extendEstimate({
        estimate: {
          id: 'est-annual-1', status: 'viewed', archived_at: null,
          expires_at: PAST, viewed_at: PAST, customer_phone: '+15550100999',
          customer_id: 'cust-1', customer_email: null, estimate_data: {},
        },
        days: 7,
        entryPoint: 'test',
        workflow: 'test',
      });
      expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({ estimateId: 'est-annual-1' }));
      expect(res.smsResult.sent).toBe(false);
    } finally {
      getTemplateSpy.mockRestore();
    }
  });
});

describe('a revived offer sheds the reclaim\'s SYSTEM booked-another-way stamp (locked anchor row)', () => {
  async function extendWithLockedRow(locked) {
    const updates = [];
    const orig = db.getMockImplementation();
    db.mockImplementation((table) => {
      const b = orig(table);
      if (table === 'estimates') {
        b.first = jest.fn(async () => ({ estimate_data: {}, ...locked }));
        b.update = jest.fn((payload) => { updates.push(payload); return Promise.resolve(1); });
      }
      return b;
    });
    try {
      await extendEstimate({
        estimate: { id: 'est-sys', status: 'expired', archived_at: null, expires_at: PAST, sent_at: PAST, viewed_at: PAST },
        days: 7, silent: true, entryPoint: 'test', workflow: 'test',
      });
    } finally {
      db.mockImplementation(orig);
    }
    return updates[0];
  }

  it('clears a SYSTEM converted_other_path on the revived anchor', async () => {
    const update = await extendWithLockedRow({ disposition: 'converted_other_path', disposition_source: 'system' });
    expect(update.status).toBe('viewed');
    expect(update).toMatchObject({ disposition: null, disposition_source: null, disposition_at: null, disposition_note: null });
  });

  it('leaves a staff-stamped converted_other_path alone', async () => {
    const update = await extendWithLockedRow({ disposition: 'converted_other_path', disposition_source: 'staff' });
    expect(update).not.toHaveProperty('disposition');
  });
});

describe('EXTENDABLE_STATUSES', () => {
  it('covers every published status the public eligibility predicate can admit', () => {
    // Superset requirement: isEstimateExtensionRequestEligible admits
    // date-expired send_failed/sending rows with sent_at, so the service must
    // accept them or the public POST 500s on a row the UI offered the button
    // for (codex P1, 2026-07-10).
    expect(EXTENDABLE_STATUSES).toEqual(['sent', 'viewed', 'expired', 'send_failed', 'sending']);
  });
});

describe('extendEstimate — engine-authoritative pricing gate (#3750, GH codex P1 r14 / uncapped P0 r17)', () => {
  afterEach(() => { mockGateState.sendRequiresServerPricing = false; });

  test('gate on: a delivered row the engine never verified is refused before any mutation, with a customer-safe message and a code', async () => {
    mockGateState.sendRequiresServerPricing = true;
    await expect(extendEstimate({
      estimate: { id: 'est-cf', status: 'expired', pricing_authority: 'CLIENT_FALLBACK', estimate_data: '{}', expires_at: '2026-06-01T00:00:00Z' },
      days: 7,
      entryPoint: 'test',
    })).rejects.toMatchObject({ statusCode: 409, code: 'PRICING_AUTHORITY_NOT_SERVER', message: expect.stringMatching(/call the office/i) });
  });
});

describe('a grouped sibling that prices lawn work Waves does not do (owner 2026-12-26)', () => {
  it('cannot be extended by staff either: refused before any write', async () => {
    await expect(extendEstimate({
      estimate: { id: 'old', status: 'expired', expires_at: PAST, viewed_at: PAST, estimate_data: { result: { oneTime: { items: [{ service: 'top_dressing', name: 'Top Dressing', price: 250 }] } } } },
      days: 7, silent: true, entryPoint: 'test', workflow: 'test',
    })).rejects.toMatchObject({ statusCode: 409, code: 'RETIRED_LAWN_WORK' });
  });

  it('stays expired when another home in the group is extended', async () => {
    const line = (service) => ({ result: { oneTime: { items: [{ service, name: service, price: 165 }] } } });
    const group = [
      { id: 'anchor', status: 'expired', expires_at: PAST, estimate_data: {} },
      { id: 'dethatch-home', status: 'expired', expires_at: PAST, estimate_data: line('dethatching') },
      { id: 'plugging-home', status: 'expired', expires_at: PAST, estimate_data: line('plugging') },
    ];
    const left = [];
    const query = new Proxy({}, {
      get: (_t, method) => {
        if (method === 'then') return undefined;
        if (method === 'select') return async () => group;
        if (method === 'first') return async () => group[0];
        if (method === 'update') return async () => [];
        return (...args) => { if (method === 'whereNotIn' && args[0] === 'id') left.push(args[1]); return query; };
      },
    });
    const trx = Object.assign(jest.fn(() => query), { raw: jest.fn(async () => ({ rows: [] })), fn: db.fn });
    db.mockImplementationOnce(() => query);
    db.transaction.mockImplementationOnce(async (run) => run(trx));
    await extendEstimate({
      estimate: { ...group[0], estimate_group_id: 'group', viewed_at: PAST, customer_id: 'cust-1' },
      days: 7, silent: true, entryPoint: 'test', workflow: 'test',
    });
    expect(left).toEqual([['dethatch-home']]);
  });
});

describe('a plan offer quote is never revived as a grouped sibling (owner 2026-11-19; pre-push audit P0)', () => {
  // The offer quote ends on its own date with the setup fee waived. Its own link cannot ask for an extension, and
  // the extension of a sibling in its group must not bring it back: the revive UPDATE and the verdict that judges
  // "what this extension would revive" both carry the stamp's SQL mirror.
  const { PLAN_OFFER_ABSENT_SQL } = require('../services/plan-offer-estimate');
  const src = require('fs').readFileSync(require.resolve('../services/estimate-extension'), 'utf8');
  const OFFER_RULE = ".whereRaw(require('./plan-offer-estimate').PLAN_OFFER_ABSENT_SQL)";

  test('the revivable-sibling verdict leaves an offer quote out', () => {
    const verdict = src.slice(src.indexOf('function revivableSiblingsQuery('), src.indexOf('async function extensionDeliverableUnderGate('));
    expect(verdict).toContain(OFFER_RULE);
  });

  test('the sibling revive UPDATE leaves an offer quote as it is', () => {
    const start = src.indexOf('Multi-property group: the ONE link renders every sibling');
    const revive = src.slice(start, src.indexOf('followup_expiring_sent: true', start));
    expect(start).toBeGreaterThan(-1);
    expect(revive).toContain(".whereNot({ id: estimate.id })");
    expect(revive).toContain(OFFER_RULE);
    // Before the write, never after it.
    expect(revive.indexOf(OFFER_RULE)).toBeLessThan(revive.indexOf('.update({'));
  });

  test('the two predicates are the only uses: the anchor write stays open to a staff extension of the offer itself', () => {
    expect(src.split(OFFER_RULE).length - 1).toBe(2);
    expect(PLAN_OFFER_ABSENT_SQL).toContain("'planStart'->'offer'");
  });
});

describe('extensionDeliverableUnderGate — the siblings an extension would REVIVE are judged too (uncapped codex P0 r20)', () => {
  afterEach(() => { mockGateState.sendRequiresServerPricing = false; });
  function fakeDatabase(visible, revivable) {
    let call = 0;
    const database = jest.fn(() => {
      const rows = call++ === 0 ? visible : revivable; // visible-sibling read, then revivable read
      const chain = {
        where: (c) => { if (typeof c === 'function') c(chain); return chain; },
        orWhere: (c) => { if (typeof c === 'function') c(chain); return chain; },
        whereNot: () => chain, whereNull: () => chain, whereRaw: () => chain, whereIn: () => chain, whereNotIn: () => chain, orWhereIn: () => chain, orWhereNotNull: () => chain,
        select: async () => rows,
      };
      return chain;
    });
    return database;
  }
  const anchor = { id: 'est-a', estimate_group_id: 'grp-1', status: 'expired', pricing_authority: 'SERVER', estimate_data: '{}' };

  test('an expired CLIENT_FALLBACK sibling (invisible today, revived by the extension) refuses; all-verified siblings pass; gate off always passes', async () => {
    mockGateState.sendRequiresServerPricing = true;
    expect(await extensionDeliverableUnderGate(fakeDatabase([], [{ id: 'est-b', status: 'expired', pricing_authority: 'CLIENT_FALLBACK', estimate_data: '{}' }]), anchor)).toBe(false);
    expect(await extensionDeliverableUnderGate(fakeDatabase([], [{ id: 'est-b', status: 'expired', pricing_authority: 'SERVER', estimate_data: '{}' }]), anchor)).toBe(true);
    expect(await extensionDeliverableUnderGate(fakeDatabase([], []), { ...anchor, estimate_group_id: null })).toBe(true);
    mockGateState.sendRequiresServerPricing = false;
    expect(await extensionDeliverableUnderGate(fakeDatabase([], [{ id: 'est-b', status: 'expired', pricing_authority: 'CLIENT_FALLBACK', estimate_data: '{}' }]), anchor)).toBe(true);
  });
});

describe('extendEstimate post-write notifications: delivery claim (codex #4667 r41 P1)', () => {
  it('takes a token-fenced delivery claim under the address-hold predicate before the legs, and withholds both legs when the row left the surface', async () => {
    const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
    sendCustomerMessage.mockClear();
    db._raws.length = 0;
    // First transaction = the extension write; second = the claim, whose
    // locked read finds the row off-surface (a county hold landed).
    const offSurface = { first: jest.fn(async () => null), update: jest.fn(async () => 1) };
    for (const m of ['where', 'whereNull', 'whereNotNull', 'forUpdate', 'whereIn']) offSurface[m] = jest.fn(() => offSurface);
    offSurface.whereRaw = jest.fn((sql) => { db._raws.push({ table: 'estimates', sql, claim: true }); return offSurface; });
    const claimTrx = jest.fn(() => offSurface);
    claimTrx.raw = db.raw; claimTrx.fn = db.fn;
    db.transaction
      .mockImplementationOnce(async (run) => run(db))
      .mockImplementationOnce(async (run) => run(claimTrx));
    const res = await extendEstimate({
      estimate: {
        id: 'est-claim-1', status: 'viewed', archived_at: null,
        expires_at: PAST, viewed_at: PAST, customer_phone: '+15550100999', customer_email: 'c@example.com',
        customer_id: 'cust-1', estimate_data: {},
      },
      days: 7, entryPoint: 'test', workflow: 'test',
    });
    const claimRaws = db._raws.filter((r) => r.claim).map((r) => r.sql);
    expect(claimRaws.some((sql) => sql.includes('delivering_at'))).toBe(true);
    expect(claimRaws.some((sql) => sql.includes('addressUnverified'))).toBe(true);
    expect(res.smsResult).toEqual({ sent: false, reason: 'off_surface_before_notification' });
    expect(res.emailResult).toEqual({ sent: false, reason: 'off_surface_before_notification' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(offSurface.update).not.toHaveBeenCalled();
  });

  it('stamps the claim with jsonb_set on the locked row, and releases it token-fenced through the shared anchor release', () => {
    const src = require('fs').readFileSync(require.resolve('../services/estimate-extension'), 'utf8');
    const claim = src.slice(src.indexOf('const deliveryClaimToken = '), src.indexOf('let smsResult = '));
    expect(claim).toContain('.whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL)');
    expect(claim).toContain('.whereRaw(ADDRESS_UNVERIFIED_ABSENT_SQL)');
    expect(claim).toContain(".forUpdate()");
    expect(claim).toContain("jsonb_build_object('delivering_at', ?::text, 'delivering_token', ?::text)");
    expect(src).toContain('adminEstimates.clearEstimateDeliveryClaim(estimate.id, deliveryClaimToken)');
    expect(src.indexOf('clearEstimateDeliveryClaim(estimate.id')).toBeGreaterThan(src.indexOf('let emailResult = '));
  });
});

describe('extendEstimate Second-Look guards: refusePriceIncrease, refuseStaffLoss, anchorFromNow', () => {
  it('refusePriceIncrease aborts 409 inside the FOR UPDATE tx when locked price rose or stale waiver would strip, without writing', async () => {
    const baseEst = {
      id: 'est-sl-price',
      status: 'expired',
      sent_at: PAST,
      viewed_at: PAST,
      expires_at: PAST,
      annual_total: 660,
      monthly_total: 55,
      onetime_total: 0,
      estimate_data: {
        result: {
          recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 },
          oneTime: { membershipFee: 0, total: 0 },
          totals: { year1: 660 },
        },
      },
    };
    const queryA = {
      update: jest.fn(),
      first: jest.fn(async () => ({
        ...baseEst,
        annual_total: 720,
        monthly_total: 60,
      })),
    };
    for (const m of ['where', 'whereNull', 'whereRaw', 'forUpdate']) queryA[m] = jest.fn(() => queryA);
    const trxA = jest.fn(() => queryA);
    db.transaction.mockImplementationOnce(async (run) => run(trxA));

    await expect(extendEstimate({
      estimate: baseEst,
      days: 14,
      silent: true,
      preserveExpiringSent: true,
      refusePriceIncrease: true,
    })).rejects.toMatchObject({ statusCode: 409, code: 'PRICE_INCREASED_ON_EXTEND' });
    expect(queryA.forUpdate).toHaveBeenCalledTimes(1);
    expect(queryA.update).not.toHaveBeenCalled();

    // Stale returning-customer setup-fee waiver stripped inside tx -> refused 409 before any write
    const waivedData = {
      operatorPriceAdjustment: {
        waiveSetupFee: true,
        returningCustomerGap: { rule: 'returning_customer_gap', lastCompletedVisitDate: '2025-01-01', windowDays: 121 },
      },
      result: {
        recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 },
        oneTime: { membershipFee: 0, total: 0 },
        totals: { year1: 660 },
      },
    };
    const waivedEst = { ...baseEst, id: 'est-sl-waiver', customer_id: 'cust-w', estimate_data: waivedData };
    const queryB = {
      update: jest.fn(),
      first: jest.fn(async () => ({ ...waivedEst })),
    };
    for (const m of ['where', 'whereNull', 'whereRaw', 'forUpdate']) queryB[m] = jest.fn(() => queryB);
    const trxB = jest.fn(() => queryB);
    db.transaction.mockImplementationOnce(async (run) => run(trxB));

    await expect(extendEstimate({
      estimate: waivedEst,
      days: 14,
      silent: true,
      preserveExpiringSent: true,
      refusePriceIncrease: true,
    })).rejects.toMatchObject({ statusCode: 409, code: 'PRICE_INCREASED_ON_EXTEND' });
    expect(queryB.update).not.toHaveBeenCalled();
  });

  it('refuseStaffLoss aborts 409 ESTIMATE_STAFF_LOSS inside the FOR UPDATE tx when locked row gained a staff loss, without clearing or reviving', async () => {
    const expiredSnap = {
      id: 'est-sl-loss',
      status: 'expired',
      sent_at: PAST,
      viewed_at: PAST,
      expires_at: PAST,
      disposition: 'expired_viewed',
      disposition_source: 'system',
      estimate_data: {},
    };
    const query = {
      update: jest.fn(),
      first: jest.fn(async () => ({
        estimate_data: {},
        disposition: 'declined_competitor',
        disposition_source: 'staff',
        decline_reason: 'Went with competitor',
        competitor_name: 'Other Co',
        competitor_price: 49,
      })),
    };
    for (const m of ['where', 'whereNull', 'whereRaw', 'forUpdate']) query[m] = jest.fn(() => query);
    const trx = jest.fn(() => query);
    db.transaction.mockImplementationOnce(async (run) => run(trx));

    await expect(extendEstimate({
      estimate: expiredSnap,
      days: 14,
      silent: true,
      preserveExpiringSent: true,
      refuseStaffLoss: true,
    })).rejects.toMatchObject({ statusCode: 409, code: 'ESTIMATE_STAFF_LOSS' });
    expect(query.forUpdate).toHaveBeenCalledTimes(1);
    expect(query.update).not.toHaveBeenCalled();
  });

  it('anchorFromNow refreshes a partially-elapsed live quote to end of ET day now + days rather than stacking onto remaining days', async () => {
    const eightDaysOut = new Date(NOW.getTime() + 8 * DAY).toISOString();
    expect(computeExtensionExpiry({ expires_at: eightDaysOut }, 14, NOW, { anchorFromNow: true }).toISOString())
      .toBe('2026-07-25T03:59:59.000Z');
    expect(computeExtensionExpiry({ expires_at: eightDaysOut }, 14, NOW).toISOString())
      .toBe('2026-08-02T03:59:59.000Z');

    const updates = [];
    const query = {
      first: jest.fn(async () => ({ estimate_data: {}, disposition: null, disposition_source: null })),
      update: jest.fn(async (patch) => { updates.push(patch); return 1; }),
    };
    for (const m of ['where', 'whereNull', 'whereRaw', 'forUpdate']) query[m] = jest.fn(() => query);
    const trx = jest.fn(() => query);
    db.transaction.mockImplementationOnce(async (run) => run(trx));

    const res = await extendEstimate({
      estimate: {
        id: 'est-sl-retry',
        status: 'viewed',
        sent_at: PAST,
        viewed_at: PAST,
        expires_at: eightDaysOut,
        estimate_data: {},
      },
      days: 14,
      silent: true,
      preserveExpiringSent: true,
      refusePriceIncrease: true,
      refuseStaffLoss: true,
      anchorFromNow: true,
      now: NOW,
    });
    expect(res.newExpiry.toISOString()).toBe('2026-07-25T03:59:59.000Z');
    expect(updates).toHaveLength(1);
    expect(updates[0].expires_at.toISOString()).toBe('2026-07-25T03:59:59.000Z');
    expect(updates[0].followup_expiring_sent).toBe(true);
  });
});
