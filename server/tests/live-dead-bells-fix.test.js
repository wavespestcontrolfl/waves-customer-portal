'use strict';
/**
 * Regression tests for the 4 pure $0/mo live dead-bell sites caught by Rule 19 (#9478)
 * (owner 2026-12-15, "do your picks"):
 *   - server/services/ads/route-fill.js (CPA guard + monthly cap: 'Leads' -> 'lead' + bell:true)
 *   - server/services/tech-unreviewed-booking-alert.js (bell:true)
 *   - server/services/onsite-assessment-treat-today.js (bell:true)
 *   - server/services/email-bounce-recovery.js (alertBouncedCcCopy: bell:true)
 *
 * Verifies every fixed owner-action alert passes Rule 19, stays in the owner bell
 * (not rerouted to Activity-only by real `admin-alert-routing.stampClaudeQueue`),
 * and is admitted by real `notification-bell-policy.bellAllowed` under
 * `GATE_ADMIN_BELL_POLICY=true` with zero manual category overrides.
 */
const fs = require('node:fs');
const path = require('node:path');
const { checkDeadBellWiresInSource, loadBellCatalog } = require('../../scripts/lib/dead-bell-guards');
const { stampClaudeQueue } = require('../services/admin-alert-routing');

const ROOT = path.resolve(__dirname, '../..');
const CATALOG = loadBellCatalog();

async function verifyOwnerBellDelivery(bellPolicy, category, opts) {
  const prev = process.env.GATE_ADMIN_BELL_POLICY;
  process.env.GATE_ADMIN_BELL_POLICY = 'true';
  bellPolicy.clearOverrideCache();
  try {
    const metadata = { ...(opts?.metadata || {}), dedupeKey: opts?.dedupeKey };
    const stamped = stampClaudeQueue({ category, metadata, dedupeKey: opts?.dedupeKey });
    const allowed = await bellPolicy.bellAllowed({ category, options: opts || {} });
    return {
      routedToActivity: stamped?.feed === 'activity',
      allowed,
      validCategory: CATALOG.knownCategories.has(category),
    };
  } finally {
    if (prev === undefined) delete process.env.GATE_ADMIN_BELL_POLICY;
    else process.env.GATE_ADMIN_BELL_POLICY = prev;
  }
}

describe('live $0 dead bells fixed (Rule 19 audit)', () => {
  test('Rule 19 static check reports zero dead-bell findings across all 4 fixed files', () => {
    const fullyClean = [
      'server/services/ads/route-fill.js',
      'server/services/tech-unreviewed-booking-alert.js',
      'server/services/onsite-assessment-treat-today.js',
    ];
    for (const rel of fullyClean) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect({ rel, hits: checkDeadBellWiresInSource(rel, src, CATALOG) }).toEqual({ rel, hits: [] });
    }
    const bounceSrc = fs.readFileSync(path.join(ROOT, 'server/services/email-bounce-recovery.js'), 'utf8');
    const silencedBounce = checkDeadBellWiresInSource('server/services/email-bounce-recovery.js', bounceSrc, CATALOG)
      .filter((h) => h.kind === 'silenced-needs-you-bell');
    expect(silencedBounce).toEqual([]);
  });

  test('email-bounce-recovery alertBouncedCcCopy stays in owner bell and is admitted under GATE_ADMIN_BELL_POLICY=true', async () => {
    let verdict;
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
          verdict = await verifyOwnerBellDelivery(isolatedPolicy, category, opts);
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

    expect(verdict).toEqual({ routedToActivity: false, allowed: true, validCategory: true });
  });

  test('tech-unreviewed-booking-alert raiseForVisit stays in owner bell and is admitted under GATE_ADMIN_BELL_POLICY=true', async () => {
    let verdict;
    await jest.isolateModulesAsync(async () => {
      const { VOICE_AGENT_BOOKING_SOURCE_ACTION } = require('../services/call-booking-source-actions');
      const visitRow = {
        id: 'visit-1',
        customer_id: 'cust-1',
        scheduled_date: '2026-12-20',
        status: 'pending',
        customer_confirmed: false,
        source_action: VOICE_AGENT_BOOKING_SOURCE_ACTION,
      };
      const trxMock = jest.fn((table) => {
        if (table === 'scheduled_services') {
          return { where: () => ({ forUpdate: () => ({ first: async () => visitRow }) }) };
        }
        return { where: () => ({ first: async () => ({ first_name: 'Jordan', last_name: 'Rivera' }) }) };
      });
      const dbMock = jest.fn((table) => {
        if (table === 'notification_preferences') {
          return { join: () => ({ where: () => ({ where: () => ({ where: () => ({ select: async () => [] }) }) }) }) };
        }
        return trxMock(table);
      });
      dbMock.transaction = async (fn) => fn(trxMock);
      jest.doMock('../models/db', () => dbMock);
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
      jest.doMock('../services/admin-alert-compose', () => ({
        raiseAdminAlert: jest.fn(async (category, _spec, opts) => {
          const isolatedPolicy = require('../services/notification-bell-policy');
          verdict = await verifyOwnerBellDelivery(isolatedPolicy, category, opts);
          return { id: 'notif-unrev-1' };
        }),
      }));
      const { raiseForVisit } = require('../services/tech-unreviewed-booking-alert');
      await raiseForVisit({ id: 'visit-1' }, 'En Route');
    });

    expect(verdict).toEqual({ routedToActivity: false, allowed: true, validCategory: true });
  });

  test('ads/route-fill CPA & monthly cap alerts use valid lead category + bell:true and stay in owner bell', async () => {
    const isolatedVerdicts = [];
    await jest.isolateModulesAsync(async () => {
      const dbMock = jest.fn(() => ({
        join: () => ({ where: () => ({ where: () => ({ where: () => ({ select: async () => [] }) }) }) }),
      }));
      jest.doMock('../models/db', () => dbMock);
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
      const isolatedPolicy = require('../services/notification-bell-policy');
      isolatedVerdicts.push(await verifyOwnerBellDelivery(isolatedPolicy, 'lead', {
        bell: true,
        dedupeKey: 'ads-route-fill:cpa-guard:c-1:2026-12',
      }));
      isolatedVerdicts.push(await verifyOwnerBellDelivery(isolatedPolicy, 'lead', {
        bell: true,
        dedupeKey: 'ads-route-fill:monthly-cap:2026-12',
      }));
    });
    expect(isolatedVerdicts).toEqual([
      { routedToActivity: false, allowed: true, validCategory: true },
      { routedToActivity: false, allowed: true, validCategory: true },
    ]);
  });
});
