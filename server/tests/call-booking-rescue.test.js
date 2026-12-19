'use strict';

const { composeAdminAlert } = require('../services/admin-alert-compose');
const {
  OFFICE_RESCUE_GRACE_MINUTES,
  RESCUE_BOOKING_PREFIX,
  RESCUE_DRAFT_PREFIX,
  buildHeldRescueSpec,
  buildThirdPartyDraftRescueSpec,
  runHeldBookingRescuePass,
} = require('../services/call-booking-rescue');

describe('Phase 1: 3-minute office rescue alerts (call-booking-rescue)', () => {
  const NOW = new Date('2026-12-18T16:10:00Z');
  const spokenSlot = () => 'Sun Dec 20 at 5:00 PM';

  test('lock-screen-safe held residential & commercial rescue alerts pass composeAdminAlert with zero PII in headline/why', () => {
    const call = { id: 'call-1', customer_id: 'cust-1' };
    const slot = { dateET: '2026-12-20', minutes: 17 * 60, service: 'Waves Assessment', name: 'Alex Sample' };

    const resSpec = buildHeldRescueSpec(call, slot, { commercial: false, holdReason: 'the address is not confirmed', spokenSlot });
    const resComposed = composeAdminAlert({ ...resSpec });
    expect(resComposed.headline).not.toMatch(/Alex|Sample|941|34210/);
    expect(resComposed.why).not.toMatch(/Alex|Sample|941|34210/);
    expect(resSpec.link).toBe('/admin/dispatch?tab=schedule&date=2026-12-20');

    const commSpec = buildHeldRescueSpec(call, slot, { commercial: true, holdReason: 'a commercial job needs a quote first', spokenSlot });
    const commComposed = composeAdminAlert({ ...commSpec });
    expect(commComposed.headline).toContain('commercial');
    expect(commComposed.headline).not.toMatch(/Alex|Sample|941|34210/);

    const draftSpec = buildThirdPartyDraftRescueSpec(call, { id: 'est-1', estimate_number: 'EST-100' });
    const draftComposed = composeAdminAlert({ ...draftSpec });
    expect(draftComposed.headline).toContain('third-party quote draft');
    expect(draftSpec.link).toBe('/admin/estimates?editEstimateId=est-1');
  });

  test('fires 3 minutes after call end, skips calls under 3 minutes or already alerted', async () => {
    const raised = [];
    const deps = {
      callHoldReason: () => 'the address is not confirmed',
      heldWaitStart: (c) => new Date(c.ended_at),
      extractConfirmedSlot: () => ({ dateET: '2026-12-20', minutes: 17 * 60, service: 'Waves Assessment', name: 'Alex Sample' }),
      clearingRow: () => false,
      alreadyAlerted: jest.fn(async (key) => key === `${RESCUE_BOOKING_PREFIX}call-already`),
      spokenSlot,
      raiseAdminAlert: jest.fn(async (_cat, spec, opts) => {
        raised.push({ spec, opts });
        return { id: 'notif-1' };
      }),
    };

    const calls = [
      // Ended 2 min ago -> too fresh (< 3 min)
      { id: 'call-fresh', created_at: '2026-12-18T16:06:00Z', ended_at: '2026-12-18T16:08:00Z', ai_extraction_enriched: {} },
      // Ended 4 min ago -> eligible (>= 3 min)
      { id: 'call-due', created_at: '2026-12-18T16:04:00Z', ended_at: '2026-12-18T16:06:00Z', ai_extraction_enriched: {} },
      // Ended 5 min ago -> already alerted
      { id: 'call-already', created_at: '2026-12-18T16:03:00Z', ended_at: '2026-12-18T16:05:00Z', ai_extraction_enriched: {} },
    ];

    const count = await runHeldBookingRescuePass({ calls, bookedRows: [], namesakes: new Map(), now: NOW, budget: 6, deps });
    expect(OFFICE_RESCUE_GRACE_MINUTES).toBe(3);
    expect(count).toBe(1);
    expect(raised).toHaveLength(1);
    expect(raised[0].opts.dedupeKey).toBe(`${RESCUE_BOOKING_PREFIX}call-due`);
    expect(RESCUE_DRAFT_PREFIX).toBe('call-third-party-draft-rescue:');
  });
});
