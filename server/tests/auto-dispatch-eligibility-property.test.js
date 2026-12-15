'use strict';

/**
 * Property-based invariant tests for auto-dispatch eligibility
 * (`server/services/auto-dispatch/eligibility.js`).
 *
 * Uses a deterministic seeded PRNG (no external dependency) to generate 1,500
 * randomized visit + context combinations and assert structural invariants that
 * must hold across every combination of status, flags, dates, geo, and lock mode.
 */

const { isEligibleForAutoDispatch, heldOutOfAutoDispatch } = require('../services/auto-dispatch/eligibility');
const { daysBetween, tierRadiusForDaysOut } = require('../services/auto-dispatch/route-tiers');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function addDaysYmd(baseYmd, delta) {
  const [y, m, d] = baseYmd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

const ALL_STATUSES = [
  'pending', 'confirmed', 'rescheduled', 'completed', 'cancelled',
  'skipped', 'en_route', 'on_site', '', 'unknown_status',
];
const VALID_STATUSES = new Set(['pending', 'confirmed']);
const TODAY = '2026-12-15';

function genService(rng) {
  const deltaDays = Math.floor(rng() * 90) - 10; // -10 to +79 days from TODAY
  const validDate = rng() > 0.08;
  const hasGeo = rng() > 0.12;
  const isRecurring = pick(rng, [true, false, null]);
  const parentId = pick(rng, [null, 101, 202]);
  const dueDate = rng() > 0.8 ? addDaysYmd(TODAY, deltaDays) : null;
  const windowStart = rng() > 0.25 ? pick(rng, ['08:00:00', '10:00:00', '13:00:00']) : null;

  return {
    id: Math.floor(rng() * 10000) + 1,
    customer_id: Math.floor(rng() * 500) + 1,
    is_recurring: isRecurring,
    recurring_parent_id: parentId,
    status: rng() < 0.65 ? pick(rng, ['pending', 'confirmed']) : pick(rng, ALL_STATUSES),
    auto_dispatch_locked: rng() < 0.15 ? true : pick(rng, [false, null]),
    auto_dispatch_excluded: rng() < 0.15 ? true : pick(rng, [false, null]),
    scheduled_date: validDate ? addDaysYmd(TODAY, deltaDays) : pick(rng, [null, '', 'not-a-date']),
    recurring_dispatch_due_date: dueDate,
    window_start: windowStart,
    customer_active: rng() < 0.15 ? false : pick(rng, [true, null]),
    lat: hasGeo ? 27.3 + rng() * 0.4 : null,
    lng: hasGeo ? -82.6 + rng() * 0.4 : null,
    estimated_duration_minutes: pick(rng, [20, 25, 30, 60, 120, 150, 180, null]),
  };
}

function genCtx(rng) {
  const mode = pick(rng, ['flat', 'routeTiers', 'flexTier', 'none']);
  if (mode === 'flexTier') return { today: TODAY, flexTier: { enabled: true } };
  if (mode === 'routeTiers') return { today: TODAY, routeTiers: { enabled: true, today: TODAY } };
  if (mode === 'flat') {
    const lockDays = pick(rng, [3, 7, 14]);
    return { today: TODAY, lockWindowDays: lockDays, lockBoundary: addDaysYmd(TODAY, lockDays) };
  }
  return { today: TODAY };
}

describe('auto-dispatch eligibility property invariants (1,500 randomized trials)', () => {
  test('never admits disallowed statuses, boosters, locks, inactive customers, missing geo, or locked dates', () => {
    const rng = mulberry32(20261215);
    let eligibleCount = 0;
    let deniedCount = 0;

    for (let i = 0; i < 1500; i += 1) {
      const svc = genService(rng);
      const ctx = genCtx(rng);
      const res = isEligibleForAutoDispatch(svc, ctx);
      const res2 = isEligibleForAutoDispatch(svc, ctx);

      // Determinism and uniform shape
      expect(res).toEqual(res2);
      expect(typeof res.eligible).toBe('boolean');
      if (res.eligible) {
        eligibleCount += 1;
        expect(res.reason_code).toBeNull();
        expect(res.reason_description).toBeNull();
      } else {
        deniedCount += 1;
        expect(typeof res.reason_code).toBe('string');
        expect(res.reason_code.length).toBeGreaterThan(0);
      }

      // Invariant 1: Booster-month row (is_recurring !== true && recurring_parent_id != null) NEVER eligible
      if (svc.is_recurring !== true && svc.recurring_parent_id != null) {
        expect(res.eligible).toBe(false);
        expect(res.reason_code).toBe('NON_RECURRING');
        continue;
      }

      // Invariant 1b: Recurring Visit 1 (is_recurring === true && recurring_parent_id == null) NEVER eligible
      if (svc.is_recurring === true && svc.recurring_parent_id == null) {
        expect(res.eligible).toBe(false);
        expect(res.reason_code).toBe('RECURRING_FIRST_VISIT');
        continue;
      }

      // Invariant 2: Non-valid statuses NEVER eligible
      if (!VALID_STATUSES.has(String(svc.status || ''))) {
        expect(res.eligible).toBe(false);
        continue;
      }

      // Invariant 3: Staff lock / exclusion / multi-hour block (>120 min) ALWAYS denies and matches heldOutOfAutoDispatch
      const held = heldOutOfAutoDispatch(svc);
      if (svc.auto_dispatch_locked === true || svc.auto_dispatch_excluded === true || Number(svc.estimated_duration_minutes) > 120) {
        expect(held).not.toBeNull();
        expect(res.eligible).toBe(false);
        expect(res.reason_code).toBe(held.reason_code);
        continue;
      } else {
        expect(held).toBeNull();
      }

      // Invariant 4: Invalid date NEVER eligible
      if (!svc.scheduled_date || !/^\d{4}-\d{2}-\d{2}$/.test(svc.scheduled_date)) {
        expect(res.eligible).toBe(false);
        expect(res.reason_code).toBe('INVALID_DATE');
        continue;
      }

      // Invariant 5: Placed visits inside flat lock or route-tier zero-radius lock NEVER eligible
      const isUnplacedDue = Boolean(svc.recurring_dispatch_due_date && !svc.window_start);
      if (!isUnplacedDue && !ctx.flexTier?.enabled) {
        if (ctx.routeTiers?.enabled) {
          const daysOut = daysBetween(ctx.routeTiers.today || ctx.today, svc.scheduled_date);
          if (daysOut == null || tierRadiusForDaysOut(daysOut) === 0) {
            expect(res.eligible).toBe(false);
            expect(res.reason_code).toBe('TIER_LOCKED');
            continue;
          }
        } else if (ctx.lockBoundary && svc.scheduled_date <= ctx.lockBoundary) {
          expect(res.eligible).toBe(false);
          expect(res.reason_code).toBe('INSIDE_LOCK_WINDOW');
          continue;
        }
      }

      // Invariant 6: Explicitly inactive customer NEVER eligible
      if (svc.customer_active === false) {
        expect(res.eligible).toBe(false);
        expect(res.reason_code).toBe('CUSTOMER_INACTIVE');
        continue;
      }

      // Invariant 7: Missing geo NEVER eligible
      if (svc.lat == null || svc.lng == null) {
        expect(res.eligible).toBe(false);
        expect(res.reason_code).toBe('MISSING_GEO');
        continue;
      }

      // Every guard cleared -> MUST be eligible
      expect(res.eligible).toBe(true);
    }

    // Sanity check that the generator exercised both outcomes meaningfully
    expect(eligibleCount).toBeGreaterThan(50);
    expect(deniedCount).toBeGreaterThan(500);
  });
});
