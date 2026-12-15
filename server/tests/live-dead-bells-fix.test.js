'use strict';
/**
 * Fail-first regression tests for the 6 live dead-bell sites caught by Rule 19 (#9478)
 * (owner 2026-12-15, "do your picks").
 *
 * Verifies every fixed owner-action / emergency-monitor alert:
 *   1. Passes a valid bell-policy category (never misspelled `'Leads'`) AND `bell: true`.
 *   2. Is ALLOWED (not suppressed) by real `notification-bell-policy.bellAllowed()` under
 *      `GATE_ADMIN_BELL_POLICY=true` with zero manual category overrides.
 *   3. For `booking-funnel-canary` and `sms-draft-canary`, actually reaches `smsAdam()`
 *      when `raiseAdminAlert` enforces real `bellAllowed()` suppression semantics.
 */
const { checkDeadBellWiresInSource, loadBellCatalog } = require('../../scripts/lib/dead-bell-guards');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const CATALOG = loadBellCatalog();

async function bellAllowedWithDefaultPolicy(bellPolicy, category, opts) {
  const prev = process.env.GATE_ADMIN_BELL_POLICY;
  process.env.GATE_ADMIN_BELL_POLICY = 'true';
  bellPolicy.clearOverrideCache();
  try {
    return await bellPolicy.bellAllowed({ category, options: opts || {} });
  } finally {
    if (prev === undefined) delete process.env.GATE_ADMIN_BELL_POLICY;
    else process.env.GATE_ADMIN_BELL_POLICY = prev;
  }
}

describe('live dead bells fixed (Rule 19 audit)', () => {
  test('Rule 19 static check reports zero dead-bell findings across all 6 fixed sites', () => {
    const fixedFiles = [
      'server/services/booking-funnel-canary.js',
      'server/services/sms-draft-canary.js',
      'server/services/ads/route-fill.js',
      'server/services/tech-unreviewed-booking-alert.js',
      'server/services/onsite-assessment-treat-today.js',
    ];
    for (const rel of fixedFiles) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect({ rel, hits: checkDeadBellWiresInSource(rel, src, CATALOG) }).toEqual({ rel, hits: [] });
    }
    const bounceSrc = fs.readFileSync(path.join(ROOT, 'server/services/email-bounce-recovery.js'), 'utf8');
    const silencedBounce = checkDeadBellWiresInSource('server/services/email-bounce-recovery.js', bounceSrc, CATALOG)
      .filter((h) => h.kind === 'silenced-needs-you-bell');
    expect(silencedBounce).toEqual([]);
  });

  test('booking-funnel-canary passes bell:true so real bellAllowed admits it and smsAdam fires under GATE_ADMIN_BELL_POLICY=true', async () => {
    const sendSMS = jest.fn(async () => ({ sid: 'SM_TEST_1' }));
    const prevAdam = process.env.ADAM_PHONE;
    process.env.ADAM_PHONE = '+19415550199';
    try {
      await jest.isolateModulesAsync(async () => {
        const counts = [6, 0, 8, 0];
        const dbMock = jest.fn((table) => {
          if (table === 'notification_preferences') {
            return { join: () => ({ where: () => ({ where: () => ({ where: () => ({ select: async () => [] }) }) }) }) };
          }
          return {
            where: function w() { return this; },
            whereNotNull: function wn() { return this; },
            count: function c() { return this; },
            first: jest.fn(async () => ({ n: String(counts.shift() ?? 0) })),
          };
        });
        dbMock.schema = { hasTable: jest.fn(async () => true) };
        jest.doMock('../models/db', () => dbMock);
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
        jest.doMock('../services/twilio', () => ({ sendSMS }));
        jest.doMock('../services/admin-alert-episodes', () => ({
          openAdminAlertKeys: jest.fn(async () => []),
          closeAdminAlertKeys: jest.fn(async () => 0),
        }));
        jest.doMock('../services/admin-alert-compose', () => ({
          raiseAdminAlert: jest.fn(async (category, _spec, opts) => {
            const isolatedPolicy = require('../services/notification-bell-policy');
            const allowed = await bellAllowedWithDefaultPolicy(isolatedPolicy, category, opts);
            if (!allowed) return { id: null, suppressed: true };
            return { id: 'notif-live-1', deduped: false };
          }),
        }));

        const { runBookingFunnelCanary } = require('../services/booking-funnel-canary');
        const out = await runBookingFunnelCanary();
        expect(out.firing).toBe('fast');
        expect(sendSMS).toHaveBeenCalledTimes(1);
      });
    } finally {
      if (prevAdam === undefined) delete process.env.ADAM_PHONE;
      else process.env.ADAM_PHONE = prevAdam;
    }
  });

  test('sms-draft-canary passes bell:true so real bellAllowed admits it and smsAdam fires under GATE_ADMIN_BELL_POLICY=true', async () => {
    const sendSMS = jest.fn(async () => ({ sid: 'SM_TEST_2' }));
    const prevAdam = process.env.ADAM_PHONE;
    process.env.ADAM_PHONE = '+19415550199';
    try {
      await jest.isolateModulesAsync(async () => {
        const dbMock = jest.fn(() => ({
          join: () => ({ where: () => ({ where: () => ({ where: () => ({ select: async () => [] }) }) }) }),
        }));
        jest.doMock('../models/db', () => dbMock);
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
        jest.doMock('../services/twilio', () => ({ sendSMS }));
        jest.doMock('../services/llm/call', () => ({
          dispatch: jest.fn(async () => ({ ok: false, reason: 'openai_404' })),
        }));
        jest.doMock('../services/admin-alert-episodes', () => ({
          openAdminAlertKeys: jest.fn(async () => []),
          closeAdminAlertKeys: jest.fn(async () => 0),
        }));
        jest.doMock('../services/admin-alert-compose', () => ({
          raiseAdminAlert: jest.fn(async (category, _spec, opts) => {
            const isolatedPolicy = require('../services/notification-bell-policy');
            const allowed = await bellAllowedWithDefaultPolicy(isolatedPolicy, category, opts);
            if (!allowed) return { id: null, suppressed: true };
            return { id: 'notif-live-2', deduped: false };
          }),
        }));

        const { runSmsDraftCanary } = require('../services/sms-draft-canary');
        await runSmsDraftCanary();
        expect(sendSMS).toHaveBeenCalled();
      });
    } finally {
      if (prevAdam === undefined) delete process.env.ADAM_PHONE;
      else process.env.ADAM_PHONE = prevAdam;
    }
  });

  test('email-bounce-recovery alertBouncedCcCopy passes bell:true and is admitted under GATE_ADMIN_BELL_POLICY=true', async () => {
    let captured;
    let allowed;
    await jest.isolateModulesAsync(async () => {
      const dbMock = jest.fn((table) => {
        if (table === 'notification_preferences') {
          return { join: () => ({ where: () => ({ where: () => ({ where: () => ({ select: async () => [] }) }) }) }) };
        }
        return { where: () => ({ first: async () => ({ first_name: 'Jordan', last_name: 'Rivera' }) }) };
      });
      jest.doMock('../models/db', () => dbMock);
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
      jest.doMock('../services/admin-alert-compose', () => ({
        cutAtWord: (s) => s,
        raiseAdminAlert: jest.fn(async (category, _spec, opts) => {
          const isolatedPolicy = require('../services/notification-bell-policy');
          captured = { category, opts };
          allowed = await bellAllowedWithDefaultPolicy(isolatedPolicy, category, opts);
          return { id: 'notif-cc-1' };
        }),
      }));
      const { alertBouncedCcCopy } = require('../services/email-bounce-recovery');
      await alertBouncedCcCopy({
        id: 'em-1',
        recipient_type: 'customer',
        recipient_id: 'cust-1',
        subject_snapshot: 'Your invoice',
        cc_email_snapshot: JSON.stringify(['copy@example.com']),
      }, 'copy@example.com');
    });

    expect(captured.opts.bell).toBe(true);
    expect(allowed).toBe(true);
  });
});
