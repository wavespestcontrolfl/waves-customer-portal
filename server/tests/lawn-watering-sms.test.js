const fs = require('fs');
const path = require('path');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/watering-home', () => ({ loadWateringHome: jest.fn() }));

const logger = require('../services/logger');
const {
  lawnWateringSmsPlan,
  lawnWateringSmsAlreadyHandled,
  sendLawnWateringSms,
} = require('../services/service-report/lawn-watering-sms');
const policy = require('../services/messaging/policy');
const { lawnWateringSmsLive } = require('../config/feature-gates');
const { REQUIRED_TEMPLATE_PLACEHOLDERS } = require('../routes/admin-sms-templates');
const { mapPurposeToMessageType } = require('../services/messaging/providers/twilio-sms');

const HOLD = { state: 'hold', lines: ['Skip watering until 8:00 PM tonight.', 'Water normally after that.'] };

function planArgs(over = {}) {
  return {
    instruction: HOLD,
    isBackfill: false,
    deliveryMode: 'auto_send',
    phone: '+19415550100',
    internalOnly: false,
    alreadySent: false,
    gateOn: true,
    ruleGateOn: true,
    completedAt: new Date().toISOString(),
    completionTextRequested: true,
    nowMs: Date.now(),
    ...over,
  };
}

describe('lawnWateringSmsPlan', () => {
  test.each(['hold', 'water_in', 'hold_then_water_in'])('sends for state %s', (state) => {
    const plan = lawnWateringSmsPlan(planArgs({ instruction: { state, lines: ['One.'] } }));
    expect(plan).toEqual({ send: true, vars: { watering_lines: 'One.' } });
  });

  test('a label mow hold on the frozen instruction never reaches the text body', () => {
    const mowHold = { days: 2, untilAt: '2026-10-02T19:00:00.000Z', untilDate: '2026-10-02', untilLabel: 'Fri 3 PM', line: 'Mowing: hold off until Fri 3 PM, 2 days after today\'s treatment.' };
    const plain = lawnWateringSmsPlan(planArgs({ instruction: HOLD }));
    const withMow = lawnWateringSmsPlan(planArgs({ instruction: { ...HOLD, mowHold } }));
    expect(withMow).toEqual(plain);
    expect(withMow.vars.watering_lines).not.toMatch(/mow/i);
    // A mow hold with no watering claim sends nothing.
    expect(lawnWateringSmsPlan(planArgs({ instruction: { state: null, lines: [], mowHold } }))).toEqual({ send: false, reason: 'no_instruction' });
  });

  test('joins the lines with a single space, verbatim', () => {
    const plan = lawnWateringSmsPlan(planArgs({ instruction: { state: 'hold_then_water_in', lines: ['A b.', 'C: 8:15 PM.', 'D "q".'] } }));
    expect(plan.vars.watering_lines).toBe('A b. C: 8:15 PM. D "q".');
  });

  test.each([
    ['state none', { state: 'none', lines: ['x.'] }],
    ['null instruction', null],
    ['unknown state', { state: 'bogus', lines: ['x.'] }],
    ['null state', { state: null, lines: ['x.'] }],
  ])('skips %s', (_name, instruction) => {
    expect(lawnWateringSmsPlan(planArgs({ instruction }))).toEqual({ send: false, reason: 'no_instruction' });
  });

  test.each([
    ['empty lines', []],
    ['blank lines only', ['', '   ']],
    ['non-array lines', 'x.'],
  ])('skips a sendable state with %s', (_name, lines) => {
    expect(lawnWateringSmsPlan(planArgs({ instruction: { state: 'hold', lines } }))).toEqual({ send: false, reason: 'no_lines' });
  });

  test.each([
    ['backfill', { isBackfill: true }, 'backfill'],
    ['manual delivery mode', { deliveryMode: 'manual' }, 'not_auto_send'],
    ['no delivery mode', { deliveryMode: null }, 'not_auto_send'],
    ['no phone', { phone: '' }, 'no_phone'],
    ['internal-only completion', { internalOnly: true }, 'internal_only'],
    ['already sent', { alreadySent: true }, 'already_sent'],
    ['watering SMS gate off', { gateOn: false }, 'gate_off'],
    ['watering rule gate off', { ruleGateOn: false }, 'rule_gate_off'],
  ])('skips for %s', (_name, over, reason) => {
    expect(lawnWateringSmsPlan(planArgs(over))).toEqual({ send: false, reason });
  });

  test('does not look at whether the completion text went out', () => {
    // Only whether it was REQUESTED matters: a withheld, failed or
    // already-handled completion text cannot suppress the watering text.
    expect(lawnWateringSmsPlan(planArgs())).toMatchObject({ send: true });
  });
});

describe('lawnWateringSmsAlreadyHandled', () => {
  test('empty notes are not handled', () => {
    expect(lawnWateringSmsAlreadyHandled({})).toBe(false);
    expect(lawnWateringSmsAlreadyHandled(null)).toBe(false);
  });
  test.each(['sent', 'failed', 'skipped_quiet_hours', 'skipped_blocked', 'skipped_anything'])('%s is final', (status) => {
    expect(lawnWateringSmsAlreadyHandled({ lawnWateringSmsStatus: status })).toBe(true);
  });
  test('an uncertainty fence is final too', () => {
    expect(lawnWateringSmsAlreadyHandled({ lawnWateringSmsStatus: 'sending', lawnWateringSmsDeliveryUnverifiedAt: 'x' })).toBe(true);
  });
});

describe('sendLawnWateringSms (completion path wiring, mocked IO)', () => {
  const ENV_KEYS = ['GATE_LAWN_WATERING_SMS', 'GATE_LAWN_WATERING_RULE', 'GATE_LAWN_WATERING_NO_PHOTOS'];
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.GATE_LAWN_WATERING_SMS = 'true';
    process.env.GATE_LAWN_WATERING_RULE = 'true';
    jest.clearAllMocks();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  function harness({ notes = {}, sendResult = { sent: true }, template = "Watering after today's visit: {watering_lines}" } = {}) {
    const merged = [];
    const sendCustomerMessage = jest.fn(async () => sendResult);
    const getTemplate = jest.fn(async (key, vars) => (template ? template.replace('{watering_lines}', vars.watering_lines) : null));
    const mergeNotes = jest.fn(async (id, delta) => { merged.push({ id, delta }); });
    const state = {
      record: { id: 'rec-1', structured_notes: {} },
      svc: { id: 'svc-1', customer_id: 'cust-1', cust_phone: '+19415550100' },
      notes: { lawnWateringFreeze: { wateringInstruction: { ...HOLD, completedAt: new Date().toISOString() } }, ...notes },
      isBackfill: false,
      deliveryMode: 'auto_send',
      internalOnly: false,
      completionTextRequested: true,
    };
    const deps = { db: {}, sendCustomerMessage, getTemplate, mergeNotes, throwIfDeliveryUnverified: (r) => r };
    return { state, deps, sendCustomerMessage, getTemplate, mergeNotes, merged };
  }

  test('gate on + hold instruction sends one watering text through the canonical sender', async () => {
    const h = harness();
    const out = await sendLawnWateringSms(h.state, h.deps);
    expect(out).toEqual({ status: 'sent' });
    expect(h.sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(h.sendCustomerMessage.mock.calls[0][0]).toEqual({
      preSendCheck: expect.any(Function),
      to: '+19415550100',
      body: "Watering after today's visit: Skip watering until 8:00 PM tonight. Water normally after that.",
      channel: 'sms',
      audience: 'customer',
      purpose: 'lawn_watering_instruction',
      customerId: 'cust-1',
      appointmentId: 'svc-1',
      identityTrustLevel: 'phone_matches_customer',
      metadata: {
        original_message_type: 'lawn_watering_instruction',
        service_record_id: 'rec-1',
        notificationEventKey: 'scheduled-service:svc-1:lawn-watering',
        useCustomerChannel: true,
        templateKey: 'lawn_watering_instruction',
      },
    });
    // The template is rendered with the joined lines and must keep the slot.
    expect(h.getTemplate).toHaveBeenCalledWith(
      'lawn_watering_instruction',
      { watering_lines: 'Skip watering until 8:00 PM tonight. Water normally after that.' },
      expect.any(Object),
      { requiredVars: ['watering_lines'] },
    );
  });

  // Owner 2026-12-24: a visit finished without photos, one-time or recurring, gets its text from the products used.
  test('no confirmed photos, gate on: the steps made from the products alone are texted, once; gate off: nothing', async () => {
    const steps = { ...HOLD, completedAt: new Date().toISOString() };
    const notes = { lawnWateringFreeze: null, reportRelevance: { v: 1, wateringInstruction: steps } };
    const off = harness({ notes });
    expect(await sendLawnWateringSms(off.state, off.deps)).toEqual({ status: 'skip_no_instruction' });
    expect(off.sendCustomerMessage).not.toHaveBeenCalled();
    process.env.GATE_LAWN_WATERING_NO_PHOTOS = 'true';
    const h = harness({ notes });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'sent' });
    expect(h.sendCustomerMessage.mock.calls[0][0].body).toBe("Watering after today's visit: Skip watering until 8:00 PM tonight. Water normally after that.");
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'skip_already_sent' });
    expect(h.sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('the lawn report\'s own steps win over the product-only ones', async () => {
    process.env.GATE_LAWN_WATERING_NO_PHOTOS = 'true';
    const h = harness({ notes: { reportRelevance: { wateringInstruction: { ...HOLD, lines: ['Other steps.'], completedAt: new Date().toISOString() } } } });
    await sendLawnWateringSms(h.state, h.deps);
    expect(h.sendCustomerMessage.mock.calls[0][0].body).not.toContain('Other steps.');
  });

  test('claims before the provider call, then stamps sent and keeps the in-memory notes in sync', async () => {
    const h = harness();
    let claimedBeforeSend = false;
    h.sendCustomerMessage.mockImplementationOnce(async () => {
      claimedBeforeSend = h.merged.length === 1 && h.merged[0].delta.lawnWateringSmsStatus === 'sending'
        && !!h.merged[0].delta.lawnWateringSmsDeliveryUnverifiedAt;
      return { sent: true };
    });
    await sendLawnWateringSms(h.state, h.deps);
    expect(claimedBeforeSend).toBe(true);
    expect(h.merged[1].delta).toMatchObject({ lawnWateringSmsStatus: 'sent', lawnWateringSmsDeliveryUnverifiedAt: null });
    expect(h.merged[1].delta.lawnWateringSmsAt).toEqual(expect.any(String));
    expect(h.state.notes.lawnWateringSmsStatus).toBe('sent');
    expect(h.state.record.structured_notes.lawnWateringSmsStatus).toBe('sent');
  });

  test('gate off: no template read, no send, no notes write', async () => {
    delete process.env.GATE_LAWN_WATERING_SMS;
    const h = harness();
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'gate_off' });
    expect(h.getTemplate).not.toHaveBeenCalled();
    expect(h.sendCustomerMessage).not.toHaveBeenCalled();
    expect(h.mergeNotes).not.toHaveBeenCalled();
  });

  test('only the exact string true opens the gate', async () => {
    for (const value of ['1', 'on', 'TRUE', 'yes']) {
      process.env.GATE_LAWN_WATERING_SMS = value;
      expect(lawnWateringSmsLive()).toBe(false);
    }
    process.env.GATE_LAWN_WATERING_SMS = 'true';
    expect(lawnWateringSmsLive()).toBe(true);
  });

  test('rule gate off: no send', async () => {
    delete process.env.GATE_LAWN_WATERING_RULE;
    const h = harness();
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'gate_off' });
    expect(h.sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a retried completion with the marker set never sends again', async () => {
    for (const notes of [
      { lawnWateringSmsStatus: 'sent' },
      { lawnWateringSmsStatus: 'skipped_quiet_hours' },
      { lawnWateringSmsStatus: 'skipped_blocked' },
      { lawnWateringSmsStatus: 'failed', lawnWateringSmsDeliveryUnverifiedAt: '2026-09-30T12:00:00Z' },
    ]) {
      const h = harness({ notes });
      expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'skip_already_sent' });
      expect(h.sendCustomerMessage).not.toHaveBeenCalled();
      expect(h.mergeNotes).not.toHaveBeenCalled();
    }
  });

  test('a definitely-rejected earlier attempt is never retried on a resumed completion (one try, then stop)', async () => {
    const h = harness({ notes: { lawnWateringSmsStatus: 'failed', lawnWateringSmsError: 'PROVIDER_FAILURE' } });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'skip_already_sent' });
    expect(h.sendCustomerMessage).not.toHaveBeenCalled();
  });

  test.each([
    ['completion text withheld (no report token)', { completionSmsStatus: 'failed', completionSmsError: 'report token unavailable — completion text withheld' }],
    ['completion text failed', { completionSmsStatus: 'failed', completionSmsError: 'provider down' }],
    ['completion text already sent on an earlier attempt', { completionSmsStatus: 'sent', sentSmsBody: 'Your report is ready' }],
    ['completion text deferred to the send window', { completionSmsStatus: 'deferred' }],
  ])('still sends when the %s', async (_name, notes) => {
    const h = harness({ notes });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'sent' });
    expect(h.sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['backfill', { isBackfill: true }],
    ['manual delivery', { deliveryMode: 'manual' }],
    ['internal-only', { internalOnly: true }],
    ['no phone', { svc: { id: 'svc-1', customer_id: 'cust-1', cust_phone: null } }],
  ])('skips for %s without any read or write', async (_name, over) => {
    const h = harness();
    const out = await sendLawnWateringSms({ ...h.state, ...over }, h.deps);
    expect(out.status).toMatch(/^skip_/);
    expect(h.getTemplate).not.toHaveBeenCalled();
    expect(h.sendCustomerMessage).not.toHaveBeenCalled();
    expect(h.mergeNotes).not.toHaveBeenCalled();
  });

  test('a none or missing frozen instruction sends nothing', async () => {
    for (const notes of [
      { lawnWateringFreeze: { wateringInstruction: { state: 'none', lines: ['x.'] } } },
      { lawnWateringFreeze: null },
    ]) {
      const h = harness({ notes });
      expect((await sendLawnWateringSms(h.state, h.deps)).status).toBe('skip_no_instruction');
      expect(h.sendCustomerMessage).not.toHaveBeenCalled();
    }
  });

  test('fails closed with a warning when the template is missing or inactive (no claim written)', async () => {
    const h = harness({ template: null });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'skip_no_template' });
    expect(h.sendCustomerMessage).not.toHaveBeenCalled();
    expect(h.mergeNotes).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('lawn_watering_instruction'));
  });

  test('does not send when the claim write fails', async () => {
    const h = harness();
    h.mergeNotes.mockRejectedValueOnce(new Error('db down'));
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'skip_claim_failed' });
    expect(h.sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a retryable block (lookup failed) is recorded as failed and never retried', async () => {
    const h = harness({ sendResult: { sent: false, blocked: true, retryable: true, deferred: true, code: 'CONSENT_LOOKUP_FAILED' } });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'failed' });
    expect(h.sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(h.state.notes).toMatchObject({ lawnWateringSmsStatus: 'failed', lawnWateringSmsError: 'CONSENT_LOOKUP_FAILED', lawnWateringSmsDeliveryUnverifiedAt: null });
    expect(lawnWateringSmsAlreadyHandled(h.state.notes)).toBe(true);
  });

  test('the handoff recheck passes a fresh instruction and refuses a stale one; a stale refusal is final', async () => {
    const h = harness();
    await sendLawnWateringSms(h.state, h.deps);
    const { preSendCheck } = h.sendCustomerMessage.mock.calls[0][0];
    expect(await preSendCheck({ channel: 'sms' })).toEqual({ ok: true });
    h.state.notes.lawnWateringFreeze.wateringInstruction.waterInBy = new Date(Date.now() - 1000).toISOString();
    expect(await preSendCheck({ channel: 'sms' })).toMatchObject({ ok: false, code: 'LAWN_WATERING_STALE', retryable: false });

    const s = harness({ sendResult: { sent: false, blocked: true, code: 'LAWN_WATERING_STALE' } });
    expect(await sendLawnWateringSms(s.state, s.deps)).toEqual({ status: 'skipped_stale' });
    expect(s.state.notes).toMatchObject({ lawnWateringSmsStatus: 'skipped_stale', lawnWateringSmsDeliveryUnverifiedAt: null });
    expect(lawnWateringSmsAlreadyHandled(s.state.notes)).toBe(true);
  });

  test('a policy block is final: skipped_blocked, never retried', async () => {
    const h = harness({ sendResult: { sent: false, blocked: true, code: 'OPTED_OUT' } });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'skipped_blocked' });
    expect(h.state.notes).toMatchObject({ lawnWateringSmsStatus: 'skipped_blocked', lawnWateringSmsBlockCode: 'OPTED_OUT', lawnWateringSmsDeliveryUnverifiedAt: null });
    expect(lawnWateringSmsAlreadyHandled(h.state.notes)).toBe(true);
  });

  test('a definite provider rejection is final: one try, then stop', async () => {
    const h = harness({ sendResult: { sent: false, code: 'PROVIDER_FAILURE' } });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'failed' });
    expect(h.sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(h.state.notes).toMatchObject({ lawnWateringSmsStatus: 'failed', lawnWateringSmsDeliveryUnverifiedAt: null });
    expect(lawnWateringSmsAlreadyHandled(h.state.notes)).toBe(true);
  });

  test('a throw after the provider handoff keeps the fence so a retry never double-texts', async () => {
    const h = harness();
    h.sendCustomerMessage.mockRejectedValueOnce(Object.assign(new Error('audit insert failed'), { code: 'AUDIT_FAILED' }));
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'unverified' });
    expect(lawnWateringSmsAlreadyHandled(h.state.notes)).toBe(true);
    const retry = harness({ notes: h.state.notes });
    expect((await sendLawnWateringSms(retry.state, retry.deps)).status).toBe('skip_already_sent');
    expect(retry.sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a throw that carries an accepted provider outcome is stamped sent', async () => {
    const h = harness();
    h.sendCustomerMessage.mockRejectedValueOnce(Object.assign(new Error('audit failed after accept'), { providerOutcome: { sent: true } }));
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'sent' });
    expect(h.state.notes.lawnWateringSmsStatus).toBe('sent');
  });

  test('a throw that carries a definite not_sent outcome is recorded as failed (final)', async () => {
    const h = harness();
    h.sendCustomerMessage.mockRejectedValueOnce(Object.assign(new Error('audit failed after reject'), { providerOutcome: { sent: false, deliveryOutcome: 'not_sent' } }));
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'failed' });
    expect(h.sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(h.state.notes).toMatchObject({ lawnWateringSmsStatus: 'failed', lawnWateringSmsDeliveryUnverifiedAt: null });
    // ...whereas an uncertain throw keeps the fence.
    const u = harness();
    u.sendCustomerMessage.mockRejectedValueOnce(Object.assign(new Error('timeout'), { providerOutcome: { sent: false, deliveryOutcome: 'uncertain' } }));
    expect(await sendLawnWateringSms(u.state, u.deps)).toEqual({ status: 'unverified' });
    expect(lawnWateringSmsAlreadyHandled(u.state.notes)).toBe(true);
  });

  test('never throws, even when the notes writer and sender both blow up', async () => {
    const h = harness();
    h.deps.throwIfDeliveryUnverified = () => { throw new Error('boom'); };
    h.mergeNotes.mockRejectedValue(new Error('db down'));
    h.mergeNotes.mockResolvedValueOnce(undefined); // claim succeeds
    await expect(sendLawnWateringSms(h.state, h.deps)).resolves.toEqual({ status: 'unverified' });
  });

  test('warnings carry no phone number and no message body', async () => {
    const h = harness({ sendResult: { sent: false, code: 'PROVIDER_FAILURE' } });
    await sendLawnWateringSms(h.state, h.deps);
    const logged = logger.warn.mock.calls.map((c) => c[0]).join('\n');
    expect(logged).not.toContain('+19415550100');
    expect(logged).not.toContain('Skip watering');
  });

  describe('quiet-hours hold', () => {
    function txHarness() {
      const inserts = [];
      const updates = [];
      const trx = jest.fn((table) => ({
        insert: async (row) => { inserts.push({ table, row }); },
        where: () => ({ update: async (patch) => { updates.push({ table, patch }); } }),
      }));
      trx.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
      const db = { transaction: jest.fn(async (fn) => fn(trx)) };
      return { db, inserts, updates };
    }

    test('a quiet-hours hold is a final skip, never requeued (the clock times are anchored to the visit day)', async () => {
      const h = harness({ sendResult: { sent: false, blocked: true, deferred: true, code: 'QUIET_HOURS_HOLD', nextAllowedAt: '2026-10-01T12:00:00.000Z' } });
      const tx = txHarness();
      h.deps.db = tx.db;
      expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'skipped_quiet_hours' });
      expect(tx.inserts).toHaveLength(0);
      expect(h.state.notes).toMatchObject({ lawnWateringSmsStatus: 'skipped_quiet_hours', lawnWateringSmsDeliveryUnverifiedAt: null });
      expect(lawnWateringSmsAlreadyHandled(h.state.notes)).toBe(true);
    });
  });
});

describe('freshness: never yesterday\'s instruction', () => {
  // 2:40 PM ET on Sep 30.
  const FROZEN = '2026-09-30T18:40:00Z';
  const at = (iso) => Date.parse(iso);
  test('same ET day before the deadline sends', () => {
    expect(lawnWateringSmsPlan(planArgs({ completedAt: FROZEN, nowMs: at('2026-09-30T19:00:00Z') })).send).toBe(true);
  });
  test('a completion resumed the next ET day is stale', () => {
    // 12:30 AM ET Oct 1.
    expect(lawnWateringSmsPlan(planArgs({ completedAt: FROZEN, nowMs: at('2026-10-01T04:30:00Z') }))).toEqual({ send: false, reason: 'stale' });
  });
  test('past the instruction deadline is stale, even the same day', () => {
    const instruction = { ...HOLD, expiresAt: '2026-09-30T22:00:00.000Z' };
    expect(lawnWateringSmsPlan(planArgs({ instruction, completedAt: FROZEN, nowMs: at('2026-09-30T22:00:00Z') }))).toEqual({ send: false, reason: 'stale' });
    expect(lawnWateringSmsPlan(planArgs({ instruction, completedAt: FROZEN, nowMs: at('2026-09-30T21:59:00Z') })).send).toBe(true);
  });
  test('a drying hold then water-in (expiresAt null) is stale at the water-in deadline', () => {
    const instruction = { ...HOLD, state: 'hold_then_water_in', expiresAt: null, waterInBy: '2026-09-30T20:00:00.000Z' };
    expect(lawnWateringSmsPlan(planArgs({ instruction, completedAt: FROZEN, nowMs: at('2026-09-30T19:59:00Z') })).send).toBe(true);
    expect(lawnWateringSmsPlan(planArgs({ instruction, completedAt: FROZEN, nowMs: at('2026-09-30T20:00:00Z') }))).toEqual({ send: false, reason: 'stale' });
  });
  test('an unknown completion time fails closed', () => {
    expect(lawnWateringSmsPlan(planArgs({ completedAt: null }))).toEqual({ send: false, reason: 'stale' });
  });
});

describe('round 1 fixes', () => {
  test('a flow that requested no completion text (operator toggle, Fast Complete, a grouped stop) sends no watering text', () => {
    expect(lawnWateringSmsPlan(planArgs({ completionTextRequested: false }))).toEqual({ send: false, reason: 'completion_text_not_requested' });
  });
  test('the text uses the ASCII apostrophe so it stays GSM-7', () => {
    const instruction = { ...HOLD, lines: ['Hold off watering until after today\u2019s treatment dries.'] };
    const plan = lawnWateringSmsPlan(planArgs({ instruction }));
    expect(plan.vars.watering_lines).toBe("Hold off watering until after today's treatment dries.");
  });
  test('the inch fractions are written 1/2, 1/4, 3/4 so the text stays GSM-7', () => {
    const instruction = { ...HOLD, lines: ['Today\u2019s treatment needs about ½ inch of water by Wed, Oct 14 at 2 PM.', 'Water in with about ¼ inch, or ¾ inch.'] };
    const plan = lawnWateringSmsPlan(planArgs({ instruction }));
    expect(plan.vars.watering_lines).toBe("Today's treatment needs about 1/2 inch of water by Wed, Oct 14 at 2 PM. Water in with about 1/4 inch, or 3/4 inch.");
  });
  test('freshness is judged against the completion instant, not a later freeze', () => {
    // Completed yesterday 2:40 PM ET; resumed (and frozen) today 10 AM ET.
    expect(lawnWateringSmsPlan(planArgs({ completedAt: '2026-09-30T18:40:00Z', nowMs: Date.parse('2026-10-01T14:00:00Z') })))
      .toEqual({ send: false, reason: 'stale' });
  });
});

describe('purpose, policy and template registry', () => {
  test('lawn_watering_instruction is a registered purpose with the completion text policy', () => {
    expect(policy.MESSAGE_PURPOSES).toContain('lawn_watering_instruction');
    expect(policy.PURPOSE_POLICY.lawn_watering_instruction).toEqual(policy.PURPOSE_POLICY.service_completion);
  });
  test('fits the audit table purpose column (varchar 32)', () => {
    expect('lawn_watering_instruction'.length).toBeLessThanOrEqual(32);
  });
  test('maps to its own template key for the per-template kill switch', () => {
    expect(mapPurposeToMessageType('lawn_watering_instruction')).toBe('lawn_watering_instruction');
  });
  test('the admin editor refuses a body that drops {watering_lines}', () => {
    expect(REQUIRED_TEMPLATE_PLACEHOLDERS.lawn_watering_instruction).toEqual(['watering_lines']);
  });
});

describe('completion route wiring', () => {
  const source = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');

  test('the watering text is attempted on every exit of the completion text lane', () => {
    const calls = source.match(/await sendLawnWateringSmsOnce\(\);/g) || [];
    expect(calls).toHaveLength(4);
    // dispute-hold hand-over failure, before its release-for-resume 503
    expect(source).toMatch(/await sendLawnWateringSmsOnce\(\);\s*\n\s*await queueServiceReportEmailIfEligible\(\);\s*\n\s*await sendPayerInvoiceToApIfEligible\(\);\s*\n\s*const released = await CompletionAttempts\.releaseCompletionAttemptForResume\(completionAttempt, handOverErr\)/);
    // token-withheld early exit, before the release-for-resume 503
    expect(source).toMatch(/await sendLawnWateringSmsOnce\(\);\s*\n\s*\/\/ The payer AP channel[\s\S]*?const withheldErr/);
    // completion-text resume exit
    expect(source).toMatch(/const exitForCompletionSmsResume = async \(sendErr\) => \{\s*\n\s*await queueServiceReportEmailIfEligible\(\);\s*\n[^\n]*\n\s*await sendLawnWateringSmsOnce\(\);/);
    // end of the completion text chain, before the email queue
    expect(source).toMatch(/skipping retry send`\);\s*\n\s*\}\s*\n\s*\/\/ After the completion text[^\n]*\n\s*await sendLawnWateringSmsOnce\(\);\s*\n\s*\n\s*await queueServiceReportEmailIfEligible\(\);/);
  });

  test('the closure hands the sender the live delivery posture and the shared notes object', () => {
    const closure = source.slice(source.indexOf('const sendLawnWateringSmsOnce'), source.indexOf('const sendLawnWateringSmsOnce') + 900);
    expect(closure).toContain('notes: recordStructuredNotes');
    expect(closure).toContain('isBackfill: isBackfillCompletion');
    expect(closure).toContain('deliveryMode: typedDeliveryMode');
    expect(closure).toContain('internalOnly: isInternalOnlyCompletion');
    expect(closure).toContain('mergeNotes: mergeRecordNotesKeys');
  });
});

// GATE_LAWN_WATERING_EVERY_VISIT (owner 2026-10-22: "for all combinations, a text goes out, but the text is accurate").
describe('every lawn visit gets a watering text or an office alert', () => {
  const { composeAdminAlert } = require('../services/admin-alert-compose');
  const ENV_KEYS = ['GATE_LAWN_WATERING_SMS', 'GATE_LAWN_WATERING_RULE', 'GATE_LAWN_WATERING_EVERY_VISIT'];
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.GATE_LAWN_WATERING_SMS = 'true';
    process.env.GATE_LAWN_WATERING_RULE = 'true';
    process.env.GATE_LAWN_WATERING_EVERY_VISIT = 'true';
    jest.clearAllMocks();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  const NONE = { state: 'none', lines: ['No watering change from today’s treatment.'] };
  const LONG_NAME = 'LESCO T-Storm Flowable Thiophanate-Methyl 46.2 Systemic Liquid Fungicide';

  function harness({ notes = {}, noClaim = null } = {}) {
    const sendCustomerMessage = jest.fn(async () => ({ sent: true }));
    const getTemplate = jest.fn(async (key, vars) => `Watering after today's visit: ${vars.watering_lines}`);
    const mergeNotes = jest.fn(async () => {});
    // The real composer: an alert that breaks the notification rules throws here.
    const raiseAdminAlert = jest.fn(async (category, spec) => ({ id: 'n-1', composed: composeAdminAlert(spec) }));
    const state = {
      record: { id: 'rec-1', structured_notes: {} },
      svc: { id: 'svc-1', customer_id: 'cust-1', cust_phone: '+19415550100' },
      notes,
      isBackfill: false,
      deliveryMode: 'auto_send',
      internalOnly: false,
      completionTextRequested: true,
      noClaim,
    };
    const deps = { db: {}, sendCustomerMessage, getTemplate, mergeNotes, raiseAdminAlert, throwIfDeliveryUnverified: (r) => r };
    return { state, deps, sendCustomerMessage, mergeNotes, raiseAdminAlert };
  }

  test('the plan sends a "no watering change" visit only under the gate', () => {
    expect(lawnWateringSmsPlan(planArgs({ instruction: NONE, everyVisit: true }))).toMatchObject({ send: true });
    expect(lawnWateringSmsPlan(planArgs({ instruction: NONE }))).toEqual({ send: false, reason: 'no_instruction' });
  });

  test('a frozen "none" instruction goes out as its own text', async () => {
    const h = harness({ notes: { lawnWateringFreeze: { wateringInstruction: { ...NONE, completedAt: new Date().toISOString() } } } });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'sent' });
    expect(h.sendCustomerMessage.mock.calls[0][0].body).toBe("Watering after today's visit: No change. Keep your usual schedule.");
  });

  test.each([
    ['unruled_product', [LONG_NAME], /T-Storm.*has no watering rule/],
    // A guessed rule (label first): the alert names the guessed product.
    ['unchecked_rules', ['LESCO 24-0-10 Turfgrass Granular Fertilizer'], /LESCO 24-0-10.*has no checked watering rule/],
    ['water_in_conflict', ['Dylox 6.2 G Granular Insecticide', 'LESCO Three-Way Selective Herbicide'], /Dylox.*and LESCO Three-Way.*need opposite watering/],
    ['same_day_too_late', ['Dylox 6.2 G Granular Insecticide'], /Dylox.*must be watered in today/],
    ['inputs_unreadable', [], /watering settings could not be read/],
    // The report was built, with no tech-confirmed photo read: the alert says that, not that the report failed.
    ['no_lawn_read', [], /Watering steps could not be made for this visit/],
    ['report_not_built', [], /lawn report for this visit could not be built/],
  ])('no instruction (%s): one marker, one office alert that meets the notification rules', async (reason, products, why) => {
    const h = harness({ noClaim: { reason, products } });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'alerted_no_instruction' });
    expect(h.sendCustomerMessage).not.toHaveBeenCalled();
    expect(h.mergeNotes).toHaveBeenCalledWith('rec-1', { lawnWateringSmsStatus: 'skipped_no_instruction', lawnWateringNoClaimReason: reason });
    expect(h.raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [category, spec, opts] = h.raiseAdminAlert.mock.calls[0];
    expect(category).toBe('service');
    expect(spec).toMatchObject({ area: 'Comms', severity: 'needs-you', subject: { type: 'visit', id: 'svc-1' } });
    expect(spec.why).toMatch(why);
    expect(spec.why.length).toBeLessThanOrEqual(110);
    expect(opts).toMatchObject({ dedupeKey: 'lawn-watering-no-instruction:rec-1', metadata: { reason, products } });
    expect(opts.detail).toContain(products[0] || (reason === 'no_lawn_read' ? 'no confirmed lawn photos' : 'could not be'));
    const fix = {
      inputs_unreadable: /check the products logged on this visit\.$/,
      report_not_built: /check the products logged on this visit\.$/,
      no_lawn_read: /customer got no watering text\. Text the customer the watering steps from the product labels\.$/,
    }[reason] || /fix the product's watering rule\.$/;
    expect(opts.detail).toMatch(fix);
  });

  // Owner 2026-10-27: a visit closed on a later day than it was worked gets no text, no alert and no
  // technician note; the marker records why and ends the obligation for a resume.
  test('a late close: the marker only, no text, no office alert, no technician note', async () => {
    const h = harness({ noClaim: { reason: 'late_close', products: [] } });
    const sendTechNotification = jest.fn(async () => ({ id: 'tn-1' }));
    const out = await sendLawnWateringSms(h.state, { ...h.deps, sendTechNotification });
    expect(out).toEqual({ status: 'skipped_late_close' });
    expect(h.mergeNotes).toHaveBeenCalledTimes(1);
    expect(h.mergeNotes).toHaveBeenCalledWith('rec-1', { lawnWateringSmsStatus: 'skipped_late_close', lawnWateringNoClaimReason: 'late_close' });
    expect(h.state.notes).toMatchObject({ lawnWateringSmsStatus: 'skipped_late_close' });
    expect(h.raiseAdminAlert).not.toHaveBeenCalled();
    expect(sendTechNotification).not.toHaveBeenCalled();
    expect(h.sendCustomerMessage).not.toHaveBeenCalled();
    // The marker ends the obligation: a resumed completion does nothing more.
    expect(lawnWateringSmsAlreadyHandled(h.state.notes)).toBe(true);
  });

  test('a late close whose marker write fails still sends and raises nothing', async () => {
    const h = harness({ noClaim: { reason: 'late_close', products: [] } });
    h.deps.mergeNotes = jest.fn(async () => { throw new Error('db down'); });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'skipped_late_close' });
    expect(h.raiseAdminAlert).not.toHaveBeenCalled();
    expect(h.sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a visit that logged no product, or had no text due, raises nothing', async () => {
    const empty = harness({ noClaim: { reason: 'no_products', products: [] } });
    expect(await sendLawnWateringSms(empty.state, empty.deps)).toEqual({ status: 'skip_no_instruction' });
    const noPhone = harness({ noClaim: { reason: 'unruled_product', products: ['X'] } });
    noPhone.state.svc.cust_phone = null;
    expect(await sendLawnWateringSms(noPhone.state, noPhone.deps)).toEqual({ status: 'skip_no_phone' });
    for (const h of [empty, noPhone]) {
      expect(h.raiseAdminAlert).not.toHaveBeenCalled();
      expect(h.mergeNotes).not.toHaveBeenCalled();
    }
  });

  test('gate off: no alert and a "none" instruction still sends nothing', async () => {
    delete process.env.GATE_LAWN_WATERING_EVERY_VISIT;
    const h = harness({ noClaim: { reason: 'unruled_product', products: ['X'] } });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'skip_no_instruction' });
    expect(h.raiseAdminAlert).not.toHaveBeenCalled();
  });
});

describe('the no-instruction alert is on record before the visit is marked handled', () => {
  const saved = Object.fromEntries(['GATE_LAWN_WATERING_SMS', 'GATE_LAWN_WATERING_RULE', 'GATE_LAWN_WATERING_EVERY_VISIT'].map((k) => [k, process.env[k]]));
  beforeEach(() => {
    process.env.GATE_LAWN_WATERING_SMS = 'true';
    process.env.GATE_LAWN_WATERING_RULE = 'true';
    process.env.GATE_LAWN_WATERING_EVERY_VISIT = 'true';
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const state = () => ({
    record: { id: 'rec-2', structured_notes: {} },
    svc: { id: 'svc-2', customer_id: 'cust-2', cust_phone: '+19415550100' },
    notes: {},
    deliveryMode: 'auto_send',
    completionTextRequested: true,
    noClaim: { reason: 'unruled_product', products: ['Medallion SC'] },
  });

  test.each([
    ['returns null', async () => null],
    ['throws', async () => { throw new Error('insert failed'); }],
  ])('an alert that %s leaves the visit unmarked, so a retry raises it', async (_, raiseAdminAlert) => {
    const mergeNotes = jest.fn(async () => {});
    const out = await sendLawnWateringSms(state(), { mergeNotes, raiseAdminAlert, sendCustomerMessage: jest.fn(), getTemplate: jest.fn() });
    expect(out).toEqual({ status: 'skip_no_instruction' });
    expect(mergeNotes).not.toHaveBeenCalled();
  });

  test('the marker follows a recorded alert', async () => {
    const calls = [];
    const raiseAdminAlert = jest.fn(async () => { calls.push('alert'); return { id: 'n-2' }; });
    const mergeNotes = jest.fn(async () => { calls.push('marker'); });
    const out = await sendLawnWateringSms(state(), { mergeNotes, raiseAdminAlert, sendCustomerMessage: jest.fn(), getTemplate: jest.fn() });
    expect(out).toEqual({ status: 'alerted_no_instruction' });
    expect(calls).toEqual(['alert', 'marker']);
  });
});

describe('GATE_LAWN_WATERING_TEXT_FORECAST: the rain sentence closes the text', () => {
  const ENV_KEYS = ['GATE_LAWN_WATERING_SMS', 'GATE_LAWN_WATERING_RULE', 'GATE_LAWN_WATERING_FORECAST', 'GATE_LAWN_WATERING_TEXT_FORECAST'];
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) process.env[k] = 'true';
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });
  const LINE = 'About ½ inch of rain is forecast by Thu 8 AM. If at least ¼ inch has fallen by then, it counts as watering in today’s treatment. If it has not, run the watering above right away.';
  const frozen = () => ({
    state: 'water_in',
    lines: ['Water in today’s treatment with about ¼ inch by Thu 2 PM.', 'Run it even if it is not your usual day.'],
    completedAt: new Date().toISOString(),
    waterInBy: new Date(Date.now() + 3600000).toISOString(),
    waterInInches: 0.25,
    forecast: { line: LINE, inches: 0.5, source: 'open_meteo', agreement: { source: 'nws', peakChance: 70, hours: 3 } },
  });
  const run = async () => {
    const getTemplate = jest.fn(async (key, vars) => `Watering after today's visit: ${vars.watering_lines}`);
    const state = {
      record: { id: 'rec-f', structured_notes: {} },
      svc: { id: 'svc-f', customer_id: 'cust-f', cust_phone: '+19415550100' },
      notes: { lawnWateringFreeze: { wateringInstruction: frozen() } },
      isBackfill: false,
      deliveryMode: 'auto_send',
      internalOnly: false,
      completionTextRequested: true,
    };
    await sendLawnWateringSms(state, { db: {}, sendCustomerMessage: jest.fn(async () => ({ sent: true })), getTemplate, mergeNotes: jest.fn(async () => {}), throwIfDeliveryUnverified: (r) => r });
    return getTemplate.mock.calls[0][1].watering_lines;
  };

  test('the plan appends the sentence after the steps, in GSM-7 characters', () => {
    const plan = lawnWateringSmsPlan(planArgs({ instruction: { state: 'water_in', lines: ['One.'] }, forecastLine: LINE }));
    expect(plan.vars.watering_lines).toBe("One. About 1/2 inch of rain is forecast by Thu 8 AM. If at least 1/4 inch has fallen by then, it counts as watering in today's treatment. If it has not, run the watering above right away.");
    expect(lawnWateringSmsPlan(planArgs({ instruction: { state: 'water_in', lines: ['One.'] } })).vars.watering_lines).toBe('One.');
  });

  test('both forecast gates on: the frozen sentence is in the text', async () => {
    expect(await run()).toBe("Water in today's treatment with about 1/4 inch by Thu 2 PM. Run it even if it is not your usual day. About 1/2 inch of rain is forecast by Thu 8 AM. If at least 1/4 inch has fallen by then, it counts as watering in today's treatment. If it has not, run the watering above right away.");
  });

  test('a short water-in beside a long one (instruction.later) never carries the sentence', () => {
    const { textForecastLine } = require('../services/service-report/lawn-watering-forecast');
    expect(textForecastLine(frozen())).toBe(LINE);
    expect(textForecastLine({ ...frozen(), later: { waterInInches: 0.5, waterInBy: new Date(Date.now() + 7 * 86400000).toISOString() } })).toBeNull();
  });

  test('a sentence frozen from Open-Meteo alone (no NWS agreement) never reaches the text', async () => {
    const steps = "Water in today's treatment with about 1/4 inch by Thu 2 PM. Run it even if it is not your usual day.";
    for (const agreement of [undefined, { source: 'nws', peakChance: 50, hours: 2 }, { source: 'open_meteo', peakChance: 90, hours: 2 }]) {
      const getTemplate = jest.fn(async (key, vars) => vars.watering_lines);
      const instruction = frozen();
      if (agreement) instruction.forecast.agreement = agreement; else delete instruction.forecast.agreement;
      const state = {
        record: { id: 'rec-l', structured_notes: {} },
        svc: { id: 'svc-l', customer_id: 'cust-l', cust_phone: '+19415550100' },
        notes: { lawnWateringFreeze: { wateringInstruction: instruction } },
        isBackfill: false,
        deliveryMode: 'auto_send',
        internalOnly: false,
        completionTextRequested: true,
      };
      await sendLawnWateringSms(state, { db: {}, sendCustomerMessage: jest.fn(async () => ({ sent: true })), getTemplate, mergeNotes: jest.fn(async () => {}), throwIfDeliveryUnverified: (r) => r });
      expect(getTemplate.mock.calls[0][1].watering_lines).toBe(steps);
    }
  });

  test.each(['GATE_LAWN_WATERING_TEXT_FORECAST', 'GATE_LAWN_WATERING_FORECAST'])('%s off: the text is the steps only, as today', async (key) => {
    delete process.env[key];
    expect(await run()).toBe("Water in today's treatment with about 1/4 inch by Thu 2 PM. Run it even if it is not your usual day.");
  });
});

describe('short lawn watering text', () => {
  const { buildWateringInstruction } = require('../services/service-report/lawn-watering-instruction');
  const ENV_KEYS = ['GATE_LAWN_WATERING_SMS', 'GATE_LAWN_WATERING_RULE'];
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.GATE_LAWN_WATERING_SMS = 'true';
    process.env.GATE_LAWN_WATERING_RULE = 'true';
    jest.clearAllMocks();
    // A daytime completion: from late evening on, the next 4 AM is past this water-in's deadline.
    jest.useFakeTimers({ now: new Date('2026-12-30T19:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] });
  });
  afterEach(() => {
    jest.useRealTimers();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  const DRY = { mode: 'hold', hold_until: 'dry', source: 'label' };
  const WATER = { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, source: 'label' };
  const fresh = () => buildWateringInstruction({ rules: [DRY, WATER], completedAt: new Date().toISOString(), plainWhenNoSetup: true, labelFirst: true });

  test('plan: short steps under the short template; the full-lines fallback keeps the plan shape', () => {
    const instruction = fresh();
    const off = lawnWateringSmsPlan(planArgs({ instruction, completedAt: instruction.completedAt, shortText: false }));
    expect(Object.keys(off)).toEqual(['send', 'vars']);
    expect(off.vars.watering_lines).toMatch(/^Skip your turf watering until [A-Z][a-z]{2} 4 AM\./);
    const on = lawnWateringSmsPlan(planArgs({ instruction, completedAt: instruction.completedAt }));
    expect(on.templateKey).toBe('lawn_watering_instruction_short');
    expect(on.vars.watering_lines).toMatch(/^Skip lawn watering until [A-Z][a-z]{2} 4 AM\. Then water about 1\/4 inch by .+, even on an off day\.$/);
  });

  test('plan: an unknown shape sends the full lines', () => {
    const plan = lawnWateringSmsPlan(planArgs());
    expect(plan).toEqual({ send: true, vars: { watering_lines: 'Skip watering until 8:00 PM tonight. Water normally after that.' } });
  });

  test('plan: the forecast sentence goes short too', () => {
    const instruction = { ...fresh(), forecast: { inches: 0.4, checkpointLabel: 'Sat 1 PM' } };
    const plan = lawnWateringSmsPlan(planArgs({ instruction, completedAt: instruction.completedAt, forecastLine: 'About 0.4 inch of rain is forecast by Sat 1 PM. Long.' }));
    expect(plan.vars.watering_lines).toMatch(/Rain forecast: about 0\.4 inch by Sat 1 PM\. If 1\/4 inch falls by then, skip the run\. If not, run it\.$/);
  });

  function harness(templates) {
    const sendCustomerMessage = jest.fn(async () => ({ sent: true }));
    const getTemplate = jest.fn(async (key, vars) => (templates[key] ? templates[key].replace('{watering_lines}', vars.watering_lines) : null));
    const state = {
      record: { id: 'rec-1', structured_notes: {} },
      svc: { id: 'svc-1', customer_id: 'cust-1', cust_phone: '+19415550100' },
      notes: { lawnWateringFreeze: { wateringInstruction: fresh() } },
      isBackfill: false,
      deliveryMode: 'auto_send',
      internalOnly: false,
      completionTextRequested: true,
    };
    const deps = { db: {}, sendCustomerMessage, getTemplate, mergeNotes: jest.fn(async () => {}), throwIfDeliveryUnverified: (r) => r };
    return { state, deps, sendCustomerMessage, getTemplate };
  }
  const TEMPLATES = {
    lawn_watering_instruction: "Watering after today's visit: {watering_lines}",
    lawn_watering_instruction_short: 'Lawn watering: {watering_lines}',
  };

  test('sends the short text under the short template', async () => {
    const h = harness(TEMPLATES);
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'sent' });
    const sent = h.sendCustomerMessage.mock.calls[0][0];
    expect(sent.body).toMatch(/^Lawn watering: Skip lawn watering until [A-Z][a-z]{2} 4 AM\. Then water about 1\/4 inch by /);
    expect(sent.body.length).toBeLessThanOrEqual(160);
    expect(sent.purpose).toBe('lawn_watering_instruction');
    expect(sent.metadata.original_message_type).toBe('lawn_watering_instruction');
    expect(sent.metadata.templateKey).toBe('lawn_watering_instruction_short');
  });

  test('short row missing: sends the full text under the original row', async () => {
    const h = harness({ lawn_watering_instruction: TEMPLATES.lawn_watering_instruction });
    expect(await sendLawnWateringSms(h.state, h.deps)).toEqual({ status: 'sent' });
    const sent = h.sendCustomerMessage.mock.calls[0][0];
    expect(sent.body).toMatch(/^Watering after today's visit: Skip your turf watering until [A-Z][a-z]{2} 4 AM\./);
    expect(sent.metadata.templateKey).toBe('lawn_watering_instruction');
  });
});

describe('GATE_LAWN_WATERING_TEXT_HOURS: the short text names the morning window', () => {
  const { loadWateringHome } = require('../services/watering-home');
  const { parseETDateTime } = require('../utils/datetime-et');
  const ENV_KEYS = ['GATE_LAWN_WATERING_SMS', 'GATE_LAWN_WATERING_RULE', 'GATE_LAWN_WATERING_TEXT_HOURS', 'IRRIGATION_RESTRICTION_POLICY'];
  const NOW = parseETDateTime('2026-11-12T18:00');
  const ORDER = {
    maxDaysPerWeek: 1,
    effectiveFrom: '2026-08-27',
    expiresOn: '2027-03-31',
    label: 'Test order',
    hoursNote: 'on your assigned day, during your area\'s allowed hours',
    allowedHours: [{ start: '00:01', end: '04:00' }, { start: '20:00', end: '23:59' }],
    coverage: { counties: ['Manatee'], partial: [] },
  };
  const HOME = { address_line1: '1 Test St', address_line2: null, city: 'Bradenton', zip: '34205' };
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.GATE_LAWN_WATERING_SMS = 'true';
    process.env.GATE_LAWN_WATERING_RULE = 'true';
    process.env.GATE_LAWN_WATERING_TEXT_HOURS = 'true';
    process.env.IRRIGATION_RESTRICTION_POLICY = JSON.stringify(ORDER);
    jest.clearAllMocks();
    jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
    loadWateringHome.mockResolvedValue({ prefs: {}, county: 'Manatee', moveStamp: null, home: HOME });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  const frozen = (over = {}) => ({
    state: 'water_in',
    lines: ['Water in today\u2019s treatment with about \u00bc inch by Fri 12 PM.'],
    completedAt: NOW.toISOString(),
    waterInBy: parseETDateTime('2026-11-13T12:00').toISOString(),
    waterInByLabel: 'Fri 12 PM',
    waterInInches: 0.25,
    amountOnly: true,
    ...over,
  });
  async function send({ instruction = frozen(), svc = {}, template = 'Lawn watering: {watering_lines}' } = {}) {
    const getTemplate = jest.fn(async (key, vars) => template.replace('{watering_lines}', () => vars.watering_lines));
    const state = {
      record: { id: 'rec-h', structured_notes: {} },
      svc: { id: 'svc-h', customer_id: 'cust-h', cust_phone: '+19415550100', city: 'Bradenton', customer_zip: '34205', service_address_line1: null, ...svc },
      notes: { lawnWateringFreeze: { wateringInstruction: instruction } },
      isBackfill: false,
      deliveryMode: 'auto_send',
      internalOnly: false,
      completionTextRequested: true,
    };
    const deps = { db: {}, sendCustomerMessage: jest.fn(async () => ({ sent: true })), getTemplate, mergeNotes: jest.fn(async () => {}), throwIfDeliveryUnverified: (r) => r };
    const result = await sendLawnWateringSms(state, deps);
    // `lines` = the render that was sent (the last one; a body past the segment target renders again).
    return { result, body: deps.sendCustomerMessage.mock.calls[0]?.[0].body, lines: getTemplate.mock.calls.at(-1)?.[1].watering_lines, renders: getTemplate.mock.calls.length, deps };
  }
  const LEGACY = 'Water about 1/4 inch by Fri 12 PM, even on an off day.';
  const MORNING_4_6 = 'Water about 1/4 inch Fri morning starting at 4 AM, even on an off day.';

  test('gate on: always names the 4 to 6 AM morning window regardless of county drought policy', async () => {
    const out = await send();
    expect(out.result).toEqual({ status: 'sent' });
    expect(out.body).toBe(`Lawn watering: ${MORNING_4_6}`);
    expect(out.body).not.toMatch(/12:01|8 PM|midnight/i);
    expect(loadWateringHome).not.toHaveBeenCalled();

    // Still recommends 4-6 AM even when county policy is expired, zero-day, evening-only, or unset
    for (const policy of [
      null,
      { ...ORDER, expiresOn: '2026-11-01' },
      { ...ORDER, maxDaysPerWeek: 0, allowedHours: undefined, noHourRestriction: true },
      { ...ORDER, allowedHours: [{ start: '20:00', end: '23:59' }] },
    ]) {
      if (policy === null) delete process.env.IRRIGATION_RESTRICTION_POLICY;
      else process.env.IRRIGATION_RESTRICTION_POLICY = JSON.stringify(policy);
      expect((await send()).body).toBe(`Lawn watering: ${MORNING_4_6}`);
    }
  });

  test('gate on, 24h hold with dry flag: preserves drying requirement and names the next 4-6 AM morning window', async () => {
    const out = await send({ instruction: frozen({
      state: 'hold_then_water_in',
      holdUntil: parseETDateTime('2026-11-13T18:00').toISOString(),
      holdUntilLabel: 'Fri 6 PM',
      holdUntilPlanLabel: 'Fri 6 PM and the spray has dried',
      waterInBy: parseETDateTime('2026-11-14T18:00').toISOString(),
      waterInByLabel: 'Sat 6 PM',
    }) });
    expect(out.lines).toBe('Skip lawn watering until Fri 6 PM and the treatment is dry. Then water about 1/4 inch Sat morning starting at 4 AM, even on an off day.');
  });

  test('gate off: legacy text, byte for byte', async () => {
    delete process.env.GATE_LAWN_WATERING_TEXT_HOURS;
    const off = await send();
    expect(off.lines).toBe(LEGACY);
    expect(loadWateringHome).not.toHaveBeenCalled();
    process.env.GATE_LAWN_WATERING_TEXT_HOURS = '1';
    expect((await send()).lines).toBe(LEGACY);
    expect(loadWateringHome).not.toHaveBeenCalled();
  });

  test('a text with no plain run clause keeps its wording', async () => {
    const out = await send({ instruction: { ...HOLD, completedAt: NOW.toISOString() } });
    expect(out.result).toEqual({ status: 'sent' });
    expect(loadWateringHome).not.toHaveBeenCalled();
    await send({ instruction: frozen({ longWindow: true }) });
    expect(loadWateringHome).not.toHaveBeenCalled();
  });

  test('a text that carries the rain sentence keeps deadline wording when voice gate is off', async () => {
    process.env.GATE_LAWN_WATERING_FORECAST = 'true';
    process.env.GATE_LAWN_WATERING_TEXT_FORECAST = 'true';
    try {
      const out = await send({ instruction: frozen({ forecast: { line: 'About 1/2 inch of rain is forecast by Fri 6 AM. If at least 1/4 inch has fallen by then, skip the run.', inches: 0.5, checkpointLabel: 'Fri 6 AM', source: 'open_meteo', agreement: { source: 'nws', peakChance: 70, hours: 3 } } }) });
      expect(out.lines).toMatch(/^Water about 1\/4 inch by Fri 12 PM, even on an off day\. Rain forecast/);
      expect(out.lines).not.toMatch(/12:01|8 PM|starting at 4 AM/);
    } finally {
      delete process.env.GATE_LAWN_WATERING_FORECAST;
      delete process.env.GATE_LAWN_WATERING_TEXT_FORECAST;
    }
  });

  // A hold-then-water shape whose length is tuned by padding the hold label (present in both wordings).
  const { shortWateringText } = require('../services/service-report/lawn-watering-short-text');
  const { countSegments } = require('../services/messaging/segment-counter');
  const fit = (pad) => frozen({
    state: 'hold_then_water_in',
    holdUntil: parseETDateTime('2026-11-13T18:00').toISOString(),
    holdUntilLabel: `Fri 6 PM${'x'.repeat(pad)}`,
    waterInBy: parseETDateTime('2026-11-14T18:00').toISOString(),
    waterInByLabel: 'Sat 6 PM',
    amountOnly: false,
    minutes: { spray: 12, rotor: 30 },
  });
  const segments = (template, instruction, morningWindow) => countSegments(template.replace('{watering_lines}', () => shortWateringText(instruction, { morningWindow, conciseTimedHold: true }))).segmentCount;
  // The largest padding at which deadline wording still renders in two segments with this template.
  const tightest = (template) => {
    let pad = 0;
    while (segments(template, fit(pad + 1), null) <= 2) pad += 1;
    return fit(pad);
  };

  test('a shape the morning window would push past two segments keeps deadline wording', async () => {
    const instruction = tightest('Lawn watering: {watering_lines}');
    expect(segments('Lawn watering: {watering_lines}', instruction, 'Sat morning starting at 4 AM')).toBe(3);
    const out = await send({ instruction });
    expect(out.lines).toBe(lawnWateringSmsPlan(planArgs({ instruction, completedAt: instruction.completedAt, conciseTimedHold: true })).vars.watering_lines);
    expect(out.lines).not.toMatch(/12:01|8 PM|starting at 4 AM/);
    expect(out.lines).toMatch(/Then water by Sat 6 PM: spray zones/);
    expect(out.body).toBe(`Lawn watering: ${out.lines}`);
    expect(out.renders).toBe(2);
  });

  test('the segment check measures the template as rendered, not a fixed lead-in (GH Codex #7889 r1)', async () => {
    // Staff edited the row to a longer body: the morning wording fits two segments under "Lawn watering: " but not here.
    const template = 'Lawn watering from your Waves technician: {watering_lines} Reply with any questions.';
    const instruction = tightest(template);
    expect(segments('Lawn watering: {watering_lines}', instruction, 'Sat morning starting at 4 AM')).toBe(2);
    expect(segments(template, instruction, 'Sat morning starting at 4 AM')).toBe(3);
    const out = await send({ instruction, template });
    expect(out.result).toEqual({ status: 'sent' });
    expect(out.lines).toMatch(/Then water by Sat 6 PM: spray zones/);
    expect(out.body).toBe(template.replace('{watering_lines}', () => out.lines));
    expect(out.renders).toBe(2);
  });

  test('a morning body within the target renders once', async () => {
    const out = await send();
    expect(out.body).toBe(`Lawn watering: ${MORNING_4_6}`);
    expect(out.renders).toBe(1);
  });
});

describe('GATE_LAWN_WATERING_TEXT_VOICE: natural tech-voice + people-and-pets keep-off text', () => {
  const { loadWateringHome } = require('../services/watering-home');
  const { parseETDateTime } = require('../utils/datetime-et');
  const ENV_KEYS = [
    'GATE_LAWN_WATERING_SMS',
    'GATE_LAWN_WATERING_RULE',
    'GATE_LAWN_WATERING_TEXT_HOURS',
    'GATE_LAWN_WATERING_TEXT_VOICE',
    'GATE_LAWN_WEED_ONLY_TEXT',
    'GATE_LAWN_WATERING_FORECAST',
    'GATE_LAWN_WATERING_TEXT_FORECAST',
    'IRRIGATION_RESTRICTION_POLICY',
  ];
  const NOW = parseETDateTime('2026-11-12T18:00');
  const ORDER = {
    maxDaysPerWeek: 1,
    effectiveFrom: '2026-08-27',
    expiresOn: '2027-03-31',
    label: 'Test order',
    hoursNote: "on your assigned day, during your area's allowed hours",
    allowedHours: [{ start: '00:01', end: '04:00' }, { start: '20:00', end: '23:59' }],
    coverage: { counties: ['Manatee'], partial: [] },
  };
  const HOME = { address_line1: '1 Test St', address_line2: null, city: 'Bradenton', zip: '34205' };
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.GATE_LAWN_WATERING_SMS = 'true';
    process.env.GATE_LAWN_WATERING_RULE = 'true';
    process.env.GATE_LAWN_WATERING_TEXT_HOURS = 'true';
    process.env.GATE_LAWN_WATERING_TEXT_VOICE = 'true';
    process.env.IRRIGATION_RESTRICTION_POLICY = JSON.stringify(ORDER);
    jest.clearAllMocks();
    jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
    loadWateringHome.mockResolvedValue({ prefs: {}, county: 'Manatee', moveStamp: null, home: HOME });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  const frozen = (over = {}) => ({
    state: 'water_in',
    lines: ['Water in today\u2019s treatment with about \u00bc inch by Fri 12 PM.'],
    completedAt: NOW.toISOString(),
    waterInBy: parseETDateTime('2026-11-13T12:00').toISOString(),
    waterInByLabel: 'Fri 12 PM',
    waterInInches: 0.25,
    amountOnly: true,
    ...over,
  });

  async function sendVoice({
    instruction = frozen(),
    record = {},
    svc = {},
    reentryRule = 'watered_in_and_dry',
    reentryAdjusted = false,
    completingTechnicianId = 2,
    getTemplate,
    db,
  } = {}) {
    const defaultGetTemplate = jest.fn(async (key, vars) => (
      key === 'lawn_watering_instruction_voice' ? vars.watering_lines : `Lawn watering: ${vars.watering_lines}`
    ));
    const defaultDb = jest.fn((table) => {
      if (table === 'technicians') return { where: jest.fn(() => ({ first: jest.fn(async () => ({ name: 'Matt Schwab' })) })) };
      return {
        where: jest.fn(() => ({ first: jest.fn(async () => null) })),
        join: jest.fn(() => ({ where: jest.fn(() => ({ first: jest.fn(async () => null) })) })),
      };
    });
    const state = {
      record: { id: 'rec-v', technician_id: 2, structured_notes: {}, ...record },
      svc: { id: 'svc-v', customer_id: 'cust-v', cust_phone: '+19415550100', city: 'Bradenton', customer_zip: '34205', service_address_line1: null, technician_id: 2, tech_name: 'Matt Schwab', ...svc },
      notes: {
        lawnWateringFreeze: { wateringInstruction: instruction },
        ...(reentryRule ? { lawnReportFacts: { v: 1, reentry: { rule: reentryRule, source: 'facts', products: [{ id: 'p1', rule: reentryRule, source: 'facts' }] } } } : {}),
        ...(reentryAdjusted ? { reentryAdjusted: true } : {}),
      },
      completingTechnicianId,
      isBackfill: false,
      deliveryMode: 'auto_send',
      internalOnly: false,
      completionTextRequested: true,
    };
    const deps = {
      db: db || defaultDb,
      sendCustomerMessage: jest.fn(async () => ({ sent: true })),
      getTemplate: getTemplate || defaultGetTemplate,
      mergeNotes: jest.fn(async () => {}),
      throwIfDeliveryUnverified: (r) => r,
    };
    const result = await sendLawnWateringSms(state, deps);
    return { result, body: deps.sendCustomerMessage.mock.calls[0]?.[0].body, getTemplate: deps.getTemplate, db: deps.db };
  }

  test('gate on: sends natural tech-voice text with keep-off line FIRST and start at 4 AM after verifying active template', async () => {
    const out = await sendVoice();
    expect(out.result).toEqual({ status: 'sent' });
    expect(out.body).toBe("Hey, it's Matt with Waves. Keep people and pets off the lawn until it's watered in and dry. Run about 1/4 inch Fri morning (start 4 AM, ok on an off day).");
    expect(out.body).not.toMatch(/confirms? timing|12:01/i);
    expect(out.getTemplate).toHaveBeenCalledTimes(1);
  });

  test('words staff added to the voice template drop the early-morning sentence before it costs a second segment', async () => {
    const instruction = frozen({
      state: 'hold', waterInBy: null, waterInByLabel: null, waterInInches: null,
      holdUntil: parseETDateTime('2026-11-14T04:00').toISOString(), holdUntilLabel: 'Sat 4 AM',
    });
    const plain = await sendVoice({ instruction, reentryRule: 'dry' });
    expect(plain.body).toMatch(/Hold off watering until Sat 4 AM\. Early morning is the best time to water\.$/);
    const edited = await sendVoice({ instruction, reentryRule: 'dry', getTemplate: jest.fn(async (_key, vars) => `Lawn watering: ${vars.watering_lines}`) });
    expect(edited.body).toMatch(/^Lawn watering: .*Hold off watering until Sat 4 AM\.$/);
    expect(require('../services/messaging/segment-counter').countSegments(edited.body).segmentCount).toBe(1);
  });

  test('gate on with home pets on file: personalizes keep-off with pet names or count ("your 3 dogs") and fails closed on non-home stamped visits', async () => {
    const homePetsDb = jest.fn((table) => {
      if (table === 'technicians') return { where: jest.fn(() => ({ first: jest.fn(async () => ({ name: 'Adam Benetti' })) })) };
      if (table === 'property_preferences') {
        return {
          where: jest.fn(() => ({
            first: jest.fn(async () => ({
              pet_count: 3,
              pets_structured: [
                { name: 'Biscuit', type: 'Dog', indoor: 'Both' },
                { name: 'Mochi', type: 'Dog', indoor: 'Both' },
                { name: 'Clover', type: 'Dog', indoor: 'Both' },
              ],
            })),
          })),
        };
      }
      return { join: jest.fn(() => ({ where: jest.fn(() => ({ first: jest.fn(async () => null) })) })) };
    });
    // 2-segment baseline (spray/rotor runtimes) names all 3 dogs in full voice with zero extra segments
    const namedTwoSeg = await sendVoice({
      instruction: frozen({ amountOnly: false, minutes: { spray: 15, rotor: 40 } }),
      completingTechnicianId: 1,
      record: { technician_id: 1 },
      svc: { technician_id: 1 },
      db: homePetsDb,
    });
    expect(namedTwoSeg.body).toBe("Hey, it's Adam with Waves. Keep people, Biscuit, Mochi, and Clover off the lawn until it's watered in and dry. Run Fri morning (start 4 AM, ok on an off day): spray zones about 15 min, rotors about 40 min.");

    // 1-segment baseline (short amountOnly text) steps down to "your 3 dogs" + short lead to stay 1 segment ($0 extra SMS spend)
    const namedOneSeg = await sendVoice({ completingTechnicianId: 1, record: { technician_id: 1 }, svc: { technician_id: 1 }, db: homePetsDb });
    expect(namedOneSeg.body).toBe("Adam at Waves: Keep people and your 3 dogs off the lawn until it's watered in and dry. Run about 1/4 inch Fri morning (start 4 AM, ok on an off day).");

    const rentalDb = jest.fn((table) => {
      if (table === 'technicians') return { where: jest.fn(() => ({ first: jest.fn(async () => ({ name: 'Adam Benetti' })) })) };
      if (table === 'scheduled_services as ss') {
        return {
          join: jest.fn(() => ({
            where: jest.fn(() => ({
              first: jest.fn(async () => ({
                service_address_line1: '99 Rental Rd',
                service_address_city: 'Sarasota',
                service_address_zip: '34236',
                address_line1: '1 Home St',
                city: 'Bradenton',
                zip: '34205',
              })),
            })),
          })),
        };
      }
      return { where: jest.fn(() => ({ first: jest.fn(async () => ({ pet_count: 1, pets_structured: [{ name: 'Biscuit', type: 'Dog' }] })) })) };
    });
    const rental = await sendVoice({
      completingTechnicianId: 1,
      record: { technician_id: 1 },
      svc: { technician_id: 1, service_address_line1: '99 Rental Rd' },
      db: rentalDb,
    });
    expect(rental.body).toBe("Hey, it's Adam with Waves. Keep people and pets off the lawn until it's watered in and dry. Run about 1/4 inch Fri morning (start 4 AM, ok on an off day).");
    expect(rental.body).not.toContain('Biscuit');
  });

  test('liquid hold + granular water-in keeps watered_in_and_dry keep-off, hold condition, and 4-6 AM morning window without tech-confirms hedge', async () => {
    const out = await sendVoice({
      instruction: frozen({
        state: 'hold_then_water_in',
        holdUntil: parseETDateTime('2026-11-13T17:00').toISOString(),
        holdUntilLabel: 'Fri 5 PM',
        holdUntilPlanLabel: 'Fri 5 PM and the spray has dried',
        waterInBy: parseETDateTime('2026-11-14T17:00').toISOString(),
        waterInByLabel: 'Sat 5 PM',
      }),
      reentryRule: 'watered_in_and_dry',
    });
    expect(out.result).toEqual({ status: 'sent' });
    expect(out.body).toBe("Hey, it's Matt with Waves. Keep people and pets off the lawn until it's watered in and dry. Hold off watering until Fri 5 PM and it's dry, then run about 1/4 inch Sat morning (ok on an off day).");
    expect(out.body).not.toMatch(/confirms? timing/i);
  });

  test('uses tech first name only when completingTechnicianId matches assigned svc.technician_id', async () => {
    const first = jest.fn(async () => ({ name: 'Adam Benetti' }));
    const where = jest.fn(() => ({ first }));
    const db = jest.fn((table) => (table === 'technicians' ? { where } : { where: jest.fn(() => ({ first: jest.fn(async () => null) })) }));
    const matched = await sendVoice({
      completingTechnicianId: 1,
      record: { technician_id: 1 },
      svc: { technician_id: 1, tech_name: 'Adam Benetti' },
      db,
    });
    expect(db).toHaveBeenCalledWith('technicians');
    expect(where).toHaveBeenCalledWith({ id: 1 });
    expect(matched.body.startsWith("Hey, it's Adam with Waves. ")).toBe(true);

    // Office user or different tech closing another tech's visit -> Waves-only greeting
    const mismatchDb = jest.fn(() => ({ where: jest.fn(() => ({ first: jest.fn(async () => null) })) }));
    const mismatch = await sendVoice({
      completingTechnicianId: 99,
      svc: { technician_id: 2, tech_name: 'Matt Schwab' },
      db: mismatchDb,
    });
    expect(mismatchDb).not.toHaveBeenCalledWith('technicians');
    expect(mismatch.body.startsWith("Hey, it's Waves. ")).toBe(true);

    const noActorDb = jest.fn(() => ({ where: jest.fn(() => ({ first: jest.fn(async () => null) })) }));
    const noActor = await sendVoice({ completingTechnicianId: null, db: noActorDb });
    expect(noActorDb).not.toHaveBeenCalledWith('technicians');
    expect(noActor.body.startsWith("Hey, it's Waves. ")).toBe(true);
  });

  test('honors admin reentryAdjusted override via frozenReentryForRecord (omits keep-off condition)', async () => {
    const out = await sendVoice({ reentryAdjusted: true });
    expect(out.result).toEqual({ status: 'sent' });
    expect(out.body).not.toMatch(/Keep people and pets off/i);
    expect(out.body).toBe("Hey, it's Matt with Waves. Run about 1/4 inch Fri morning (start 4 AM, ok on an off day).");
  });

  test('respects disabled SMS templates: skips send when both watering templates are inactive', async () => {
    const out = await sendVoice({ getTemplate: jest.fn(async () => null) });
    expect(out.result).toEqual({ status: 'skip_no_template' });
    expect(out.body).toBeUndefined();
  });

  test('rain forecast + morning window: names 4-6 AM morning window when it falls AFTER rain checkpoint, else keeps deadline', async () => {
    process.env.GATE_LAWN_WATERING_FORECAST = 'true';
    process.env.GATE_LAWN_WATERING_TEXT_FORECAST = 'true';
    // Checkpoint Fri 6 PM, deadline Sat 3 PM -> Sat morning 4-6 AM fits cleanly AFTER checkpoint
    const fits = await sendVoice({
      instruction: frozen({
        waterInBy: parseETDateTime('2026-11-14T15:00').toISOString(),
        waterInByLabel: 'Sat 3 PM',
        forecast: {
          line: 'About 1/2 inch of rain is forecast by Fri 6 PM.',
          inches: 0.5,
          checkpointLabel: 'Fri 6 PM',
          checkpointAt: parseETDateTime('2026-11-13T18:00').toISOString(),
          source: 'open_meteo',
          agreement: { source: 'nws', peakChance: 70, hours: 3 },
        },
      }),
    });
    expect(fits.body).toContain('Sat morning (start 4 AM');
    expect(fits.body).toContain('About 1/2 inch of rain is forecast by Fri 6 PM');

    // Checkpoint Fri 6 AM, deadline Fri 12 PM -> Fri 4-6 AM already passed, so keep "by Fri 12 PM"
    const past = await sendVoice({
      instruction: frozen({
        forecast: {
          line: 'About 1/2 inch of rain is forecast by Fri 6 AM.',
          inches: 0.5,
          checkpointLabel: 'Fri 6 AM',
          checkpointAt: parseETDateTime('2026-11-13T06:00').toISOString(),
          source: 'open_meteo',
          agreement: { source: 'nws', peakChance: 70, hours: 3 },
        },
      }),
    });
    expect(past.body).toContain('by Fri 12 PM');
    expect(past.body).not.toContain('4-6 AM');
  });

  test('gate off (unset or "1"): byte-identical legacy text with zero technicians lookup', async () => {
    delete process.env.GATE_LAWN_WATERING_TEXT_VOICE;
    const db = jest.fn();
    const off = await sendVoice({ db });
    expect(off.body).toBe('Lawn watering: Water about 1/4 inch Fri morning starting at 4 AM, even on an off day.');
    expect(db).not.toHaveBeenCalled();

    process.env.GATE_LAWN_WATERING_TEXT_VOICE = '1';
    const one = await sendVoice({ db });
    expect(one.body).toBe('Lawn watering: Water about 1/4 inch Fri morning starting at 4 AM, even on an off day.');
    expect(db).not.toHaveBeenCalled();
  });

  describe('GATE_LAWN_WEED_ONLY_TEXT', () => {
    const celsius = () => frozen({
      state: 'hold', lines: ['Skip your turf watering until Fri 6 PM.'], waterInBy: null, waterInByLabel: null, waterInInches: null,
      holdUntil: parseETDateTime('2026-11-14T04:00').toISOString(), holdUntilLabel: 'Sat 4 AM', holdUntilPlanLabel: 'Sat 4 AM',
      products: [{ name: 'Celsius WG', mode: 'hold', source: 'owner' }],
    });
    const PETS = "Keep people and pets off the lawn until it's dry.";

    test('on: a Celsius visit gets its own text, with the keep-off line even when no drying rule was frozen', async () => {
      process.env.GATE_LAWN_WEED_ONLY_TEXT = 'true';
      const out = await sendVoice({ instruction: celsius(), reentryRule: null });
      expect(out.body).toBe(`Hey, it's Matt with Waves. I treated weeds in your lawn today. ${PETS} No watering until Sat 4 AM.`);
    });

    test('on: an adjusted return time points at the report', async () => {
      process.env.GATE_LAWN_WEED_ONLY_TEXT = 'true';
      const out = await sendVoice({ instruction: celsius(), reentryRule: 'dry', reentryAdjusted: true });
      expect(out.body).toContain('Check your report for when people and pets can go back on the lawn.');
    });

    test('on: a missing voice template, or one staff made longer, never loses the keep-off line', async () => {
      process.env.GATE_LAWN_WEED_ONLY_TEXT = 'true';
      const noVoice = await sendVoice({ instruction: celsius(), reentryRule: null, getTemplate: jest.fn(async (key, vars) => (key === 'lawn_watering_instruction_voice' ? null : `Lawn watering: ${vars.watering_lines}`)) });
      expect(noVoice.body).toBe(`Lawn watering: I treated weeds in your lawn today. ${PETS} No watering until Sat 4 AM.`);
      const long = await sendVoice({ instruction: celsius(), reentryRule: null, getTemplate: jest.fn(async (_key, vars) => `${vars.watering_lines} ${'Thank you. '.repeat(30)}`) });
      expect(long.body).toContain(PETS);
      const none = await sendVoice({ instruction: celsius(), reentryRule: null, getTemplate: jest.fn(async () => null) });
      expect(none.result).toEqual({ status: 'skip_no_template' });
    });

    test('off, or another product on the visit: the general text stands', async () => {
      delete process.env.GATE_LAWN_WEED_ONLY_TEXT;
      const general = `Hey, it's Matt with Waves. ${PETS} Hold off watering until Sat 4 AM. Early morning is the best time to water.`;
      expect((await sendVoice({ instruction: celsius(), reentryRule: 'dry' })).body).toBe(general);
      process.env.GATE_LAWN_WEED_ONLY_TEXT = 'true';
      const mixed = { ...celsius(), products: [{ name: 'Celsius WG', mode: 'hold' }, { name: 'Certainty Turf Herbicide', mode: 'hold' }] };
      expect((await sendVoice({ instruction: mixed, reentryRule: 'dry' })).body).toBe(general);
    });
  });
});
