/**
 * Estimate slots rank by rain fit (owner 2026-10-08; wet-lead unpin 2026-12-14).
 * The estimate page's list keeps its promises:
 *  - confirmed forecast-wet outdoor slots (tier >= 2) are never pinned at card #1
 *    when drier slots exist, trailing behind dry cards with display_tier: 2;
 *  - when every slot is wet, the soonest wet slot still leads (never empties);
 *  - unread-forecast (tier 1) and rain-OK slots keep normal lead pinning;
 *  - firstDayAvailability advances to the lead dry day when the entire earliest
 *    day is wet so the scarcity badge matches the cards shown.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  selectCustomerFacingSlots,
  firstDayAvailabilityForLead,
  withMakeRoomSlot,
} = require('../services/estimate-slot-availability')._internals;
const { slotRainPlan, demoteByRainTier, _test: rankTest } = require('../services/scheduling/customer-rain-rank');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const dayOffset = (n) => etDateString(addETDays(parseETDateTime(`${etDateString()}T12:00`), n));
const D1 = dayOffset(1);
const D2 = dayOffset(2);
const D3 = dayOffset(3);
const slot = (date, windowStart, extra = {}) => ({
  date, windowStart, windowEnd: `${String(Number(windowStart.slice(0, 2)) + 1).padStart(2, '0')}:00`, slotId: `${date}-${windowStart}`, ...extra,
});
const label = (s) => `${s.date === D1 ? 'D1' : s.date === D2 ? 'D2' : 'D3'} ${s.windowStart}`;
// Wet = any D1 afternoon start.
const wetTier = (s) => (s.date === D1 && s.windowStart >= '13:00' ? 2 : 0);

describe('selectCustomerFacingSlots with a rain tier', () => {
  const pool = [slot(D1, '13:00'), slot(D1, '14:00'), slot(D1, '15:00'), slot(D2, '09:00'), slot(D2, '10:00'), slot(D2, '11:00')];

  test('no tier function: today\'s order', () => {
    const base = selectCustomerFacingSlots(pool, 6).map(label);
    expect(selectCustomerFacingSlots(pool, 6, { rainTierOf: null }).map(label)).toEqual(base);
    expect(base[0]).toBe('D1 13:00');
  });

  test('confirmed-wet outdoor lead day is unpinned behind dry days and stamped with display_tier', () => {
    const raw = selectCustomerFacingSlots(pool, 6, { rainTierOf: wetTier });
    const out = raw.map(label);
    expect(out.slice(0, 3)).toEqual(['D2 09:00', 'D2 10:00', 'D2 11:00']);
    expect(out.slice(3)).toEqual(['D1 13:00', 'D1 14:00', 'D1 15:00']);
    expect(raw.slice(0, 3).every((s) => s.display_tier === undefined)).toBe(true);
    expect(raw.slice(3).every((s) => s.display_tier === 2)).toBe(true);
    expect(pool.every((s) => !('display_tier' in s))).toBe(true);
  });

  test('the display slice keeps dry hours ahead of wet ones without pinning wet card #1', () => {
    const out = selectCustomerFacingSlots(pool, 4, { rainTierOf: wetTier }).map(label);
    expect(out).toEqual(['D2 09:00', 'D2 10:00', 'D2 11:00', 'D1 13:00']);
  });

  test('a scarce wet first day is unpinned and the scarce first dry day pins cleanly', () => {
    const scarce = [slot(D1, '13:00'), slot(D1, '14:00'), slot(D2, '09:00'), slot(D2, '10:00'), slot(D3, '09:00'), slot(D3, '10:00')];
    const out = selectCustomerFacingSlots(scarce, 4, { rainTierOf: wetTier }).map(label);
    expect(out.slice(0, 2)).toEqual(['D2 09:00', 'D2 10:00']);
    expect(out.every((l) => !l.startsWith('D1'))).toBe(true);
  });

  test('a partly-dry first day keeps its dry morning at card #1 and demotes its wet afternoon', () => {
    const mixed = [slot(D1, '09:00'), slot(D1, '14:00'), slot(D2, '09:00'), slot(D2, '10:00')];
    const out = selectCustomerFacingSlots(mixed, 4, { rainTierOf: wetTier });
    // D2 (dayIndex 1) rotates by 1 in diversifyByDay for time-of-day spread; wet D1 14:00 trails last.
    expect(out.map(label)).toEqual(['D1 09:00', 'D2 10:00', 'D2 09:00', 'D1 14:00']);
    expect(out[3].display_tier).toBe(2);
  });

  test('when every available slot is wet, the list never empties and the soonest slot leads', () => {
    const allWet = [slot(D1, '13:00'), slot(D1, '14:00'), slot(D2, '13:00')];
    const out = selectCustomerFacingSlots(allWet, 3, { rainTierOf: () => 2 }).map(label);
    expect(out).toEqual(['D1 13:00', 'D1 14:00', 'D2 13:00']);
  });

  test('unknown-inside-horizon (tier 1) keeps lead pinning so unread forecasts never demote card #1', () => {
    const tier1First = (s) => (s.date === D1 ? 1 : 0);
    const out = selectCustomerFacingSlots(pool, 4, { rainTierOf: tier1First }).map(label);
    expect(out[0]).toBe('D1 13:00');
  });
});

describe('firstDayAvailabilityForLead and withMakeRoomSlot rain alignment', () => {
  test('firstDayAvailabilityForLead advances to the lead dry day when all first-day slots are wet', () => {
    const allFirstWet = [slot(D1, '13:00'), slot(D1, '14:00'), slot(D2, '09:00'), slot(D2, '10:00')];
    expect(firstDayAvailabilityForLead(allFirstWet, wetTier)).toEqual({ date: D2, openCount: 2 });
    // Promoted lead day counts all bookable windows on that day (dry + wet) so scarcity is never overstated.
    const mixedPromotedTier = (s) => ((s.date === D1 || (s.date === D2 && s.windowStart >= '13:00')) ? 2 : 0);
    const promotedMixed = [slot(D1, '13:00'), slot(D2, '09:00'), slot(D2, '13:00'), slot(D2, '14:00')];
    expect(firstDayAvailabilityForLead(promotedMixed, mixedPromotedTier)).toEqual({ date: D2, openCount: 3 });
    // Partly dry first day stays on D1
    const mixed = [slot(D1, '09:00'), slot(D1, '14:00'), slot(D2, '09:00')];
    expect(firstDayAvailabilityForLead(mixed, wetTier)).toEqual({ date: D1, openCount: 2 });
    // All-wet pool stays on D1
    expect(firstDayAvailabilityForLead([slot(D1, '13:00'), slot(D2, '13:00')], () => 2)).toEqual({ date: D1, openCount: 1 });
  });

  test('withMakeRoomSlot does not promote a confirmed-wet make-room slot ahead of dry cards', () => {
    const drySelected = [slot(D2, '09:00'), slot(D2, '10:00'), slot(D3, '09:00')];
    const wetMakeRoom = slot(D1, '14:00', { makeRoom: true });
    const out = withMakeRoomSlot(drySelected, wetMakeRoom, { pool: drySelected, total: 4, rainTierOf: wetTier });
    expect(out.map(label)).toEqual(['D2 09:00', 'D2 10:00', 'D3 09:00', 'D1 14:00']);
    expect(out[3].display_tier).toBe(2);
  });

  test('withMakeRoomSlot promotes a dry make-room slot ahead of later dry cards even if an earlier wet day exists in pool', () => {
    const wetD1 = slot(D1, '14:00');
    const dryD3 = slot(D3, '09:00');
    const dryMakeRoomD2 = slot(D2, '11:00', { makeRoom: true });
    const out = withMakeRoomSlot([dryD3, { ...wetD1, display_tier: 2 }], dryMakeRoomD2, {
      pool: [wetD1, dryD3], total: 4, rainTierOf: wetTier,
    });
    expect(out.map(label)).toEqual(['D2 11:00', 'D3 09:00', 'D1 14:00']);
  });

  test('withMakeRoomSlot promotes a dry make-room slot to card #1 over an all-wet selected list and stamps wet cards', () => {
    const wetD1 = slot(D1, '14:00');
    const dryMakeRoomD2 = slot(D2, '09:00', { makeRoom: true });
    const out = withMakeRoomSlot([wetD1], dryMakeRoomD2, {
      pool: [wetD1], total: 4, rainTierOf: wetTier,
    });
    expect(out.map(label)).toEqual(['D2 09:00', 'D1 14:00']);
    expect(out[0].display_tier).toBeUndefined();
    expect(out[1].display_tier).toBe(2);
  });
});

describe('demoteByRainTier', () => {
  const list = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
  const tier = (x) => ({ a: 2, b: 2, c: 0, d: 2, e: 0 }[x.id]);
  const ids = (out) => out.map((x) => x.id);

  test('stable, and the pinned head never moves', () => {
    expect(ids(demoteByRainTier(list, tier, 1))).toEqual(['a', 'c', 'e', 'b', 'd']);
    expect(ids(demoteByRainTier(list, tier, 2))).toEqual(['a', 'b', 'c', 'e', 'd']);
    expect(demoteByRainTier(list, null, 1)).toBe(list);
  });

  test('a moved wet item carries display_tier; a dry one and the pinned head do not', () => {
    const out = demoteByRainTier(list, tier, 1);
    // 'a' is wet but pinned: untouched, the very same object.
    expect(out[0]).toBe(list[0]);
    expect(out.map((x) => x.display_tier)).toEqual([undefined, undefined, undefined, 2, 2]);
    // The input objects are not mutated.
    expect(list.every((x) => !('display_tier' in x))).toBe(true);
  });
});

describe('slotRainPlan', () => {
  const IN_AREA = { point: { lat: 27.4, lng: -82.4 } };
  const HOURLY = Array.from({ length: 13 }, (_, i) => {
    const h = 7 + i;
    return { startTime: `${D1}T${String(h).padStart(2, '0')}:00:00-04:00`, rainChance: h >= 13 ? 85 : 10 };
  });
  beforeEach(() => { rankTest._forecastStarts.length = 0; });

  test('an outdoor estimate: the wet window is tier 2, the dry one 0', async () => {
    const { rainTierOf: tierOf } = await slotRainPlan([slot(D1, '14:00'), slot(D1, '08:00')], { services: [{ label: 'Pest Control', service: 'pest_control' }], ...IN_AREA, deps: { hourlyRain: async () => HOURLY } });
    expect(tierOf(slot(D1, '14:00'))).toBe(2);
    expect(tierOf(slot(D1, '08:00'))).toBe(0);
  });

  test('a row\'s verified catalog key decides, whatever its label says', async () => {
    const profiles = require('../services/service-completion-profiles');
    const spy = jest.spyOn(profiles, 'resolveCompletionProfileForScheduledService')
      .mockImplementation(async ({ service_key_snapshot: key }) => ({ serviceKey: key || null, findingsType: null }));
    const opts = { ...IN_AREA, deps: { hourlyRain: async () => HOURLY } };
    // An inspection sold under a label that reads like spray work: rain-OK, so the wet window is tier 0.
    const { rainTierOf: inspection } = await slotRainPlan([slot(D1, '14:00')], { services: [{ label: 'Exterior Spray Package', catalogServiceKey: 'wdo_inspection' }], ...opts });
    expect(inspection(slot(D1, '14:00'))).toBe(0);
    expect(spy).toHaveBeenCalledWith({ service_type: 'Exterior Spray Package', service_key_snapshot: 'wdo_inspection' }, undefined);
    // Spray work sold under a label that reads like an inspection: outdoor, tier 2.
    const { rainTierOf: spray } = await slotRainPlan([slot(D1, '14:00')], { services: [{ label: 'Home Inspection Visit', catalogServiceKey: 'pest_general_quarterly' }], ...opts });
    expect(spray(slot(D1, '14:00'))).toBe(2);
    // A recurring row has no frozen key, only the one the catalog lookup resolved.
    const { rainTierOf: resolved } = await slotRainPlan([slot(D1, '14:00')], { services: [{ label: 'Rodent Program', service: 'rodent_bait', resolvedServiceKey: 'rodent_bait_quarterly' }], ...opts });
    expect(resolved(slot(D1, '14:00'))).toBe(0);
    spy.mockRestore();
  });

  test('capacity gate off: the ranking looks the catalog row up itself for a row with no key', async () => {
    const profiles = require('../services/service-completion-profiles');
    const spy = jest.spyOn(profiles, 'resolveCompletionProfileForScheduledService')
      .mockImplementation(async ({ service_key_snapshot: key }) => ({ serviceKey: key || null, findingsType: null }));
    const row = { label: 'Rodent Bait Stations', service: 'rodent_bait' };
    const profile = { serviceMode: 'recurring', services: [row] };
    const catalogLinkForProfile = jest.fn(async () => ({ service_key: 'rodent_bait_quarterly' }));
    const { rainTierOf: tierOf } = await slotRainPlan([slot(D1, '14:00')], { profile, ...IN_AREA, deps: { hourlyRain: async () => HOURLY, catalogLinkForProfile } });
    // The label alone reads as outdoor; the looked-up key is rain-OK.
    expect(tierOf(slot(D1, '14:00'))).toBe(0);
    expect(catalogLinkForProfile).toHaveBeenCalledWith(undefined, { ...profile, services: [row] });
    // A failed lookup leaves the label (word rules): outdoor, tier 2.
    const { rainTierOf: failing } = await slotRainPlan([slot(D1, '14:00')], { profile, ...IN_AREA, deps: { hourlyRain: async () => HOURLY, catalogLinkForProfile: async () => { throw new Error('down'); } } });
    expect(failing(slot(D1, '14:00'))).toBe(2);
    spy.mockRestore();
  });

  test('more than 12 service rows: the estimate is outdoor, never rain-OK', async () => {
    const profiles = require('../services/service-completion-profiles');
    const spy = jest.spyOn(profiles, 'resolveCompletionProfileForScheduledService')
      .mockImplementation(async ({ service_key_snapshot: key }) => ({ serviceKey: key || null, findingsType: null }));
    const inspections = Array.from({ length: 13 }, (_, i) => ({ label: `Inspection ${i}`, catalogServiceKey: 'wdo_inspection' }));
    const opts = { ...IN_AREA, deps: { hourlyRain: async () => HOURLY } };
    const { rainTierOf: over } = await slotRainPlan([slot(D1, '14:00')], { services: inspections, ...opts });
    expect(over(slot(D1, '14:00'))).toBe(2);
    const { rainTierOf: atCap } = await slotRainPlan([slot(D1, '14:00')], { services: inspections.slice(0, 12), ...opts });
    expect(atCap(slot(D1, '14:00'))).toBe(0);
    spy.mockRestore();
  });

  test('a recurring estimate is judged by the service this appointment performs, not its companions', async () => {
    const { appointmentServicesFor } = require('../services/estimate-slot-availability')._internals;
    const profiles = require('../services/service-completion-profiles');
    const spy = jest.spyOn(profiles, 'resolveCompletionProfileForScheduledService')
      .mockImplementation(async ({ service_key_snapshot: key }) => ({ serviceKey: key || null, findingsType: null }));
    // Primary = a rain-OK rodent check; companion = outdoor lawn, booked separately.
    const profile = { serviceMode: 'recurring', services: [
      { label: 'Rodent Bait Stations', service: 'rodent_bait', catalogServiceKey: 'rodent_bait_quarterly' },
      { label: 'Lawn Care', service: 'lawn_care', catalogServiceKey: 'lawn_care_monthly' },
    ] };
    expect(appointmentServicesFor(profile).map((s) => s.service)).toEqual(['rodent_bait']);
    const { rainTierOf: tierOf } = await slotRainPlan([slot(D1, '14:00')], { profile, services: appointmentServicesFor(profile), ...IN_AREA, deps: { hourlyRain: async () => HOURLY } });
    expect(tierOf(slot(D1, '14:00'))).toBe(0);
    // One-time work and a combined allocation keep every service.
    expect(appointmentServicesFor({ ...profile, serviceMode: 'one_time' })).toHaveLength(2);
    expect(appointmentServicesFor({ ...profile, reservationServiceMix: {} })).toHaveLength(2);
    // Pest is the primary when present.
    expect(appointmentServicesFor({ serviceMode: 'recurring', services: [{ service: 'lawn_care' }, { service: 'pest_control' }] })[0].service).toBe('pest_control');
    spy.mockRestore();
  });

  test('no slot inside the 3 dates: null, nothing read', async () => {
    const hourlyRain = jest.fn(async () => HOURLY);
    expect((await slotRainPlan([slot(dayOffset(9), '09:00')], { services: ['Pest Control'], ...IN_AREA, deps: { hourlyRain } })).rainTierOf).toBeNull();
    expect(hourlyRain).not.toHaveBeenCalled();
  });

  test('no coordinates: null (no forecast point)', async () => {
    const hourlyRain = jest.fn(async () => HOURLY);
    expect((await slotRainPlan([slot(D1, '14:00')], { services: ['Pest Control'], deps: { hourlyRain } })).rainTierOf).toBeNull();
    expect(hourlyRain).not.toHaveBeenCalled();
  });

  test('slotRainPlan detects observed 24h rain for one-time lawn weed estimates and keeps forecast demote-only', async () => {
    const { filterObservedWetSlots } = require('../services/scheduling/recent-observed-rain');
    const now = new Date('2026-12-14T22:00:00Z');
    const obsSnapshot = {
      updatedAt: now.toISOString(),
      days: { '2026-12-14': { SRQ: { 15: 0.35 } } },
    };
    const dryHourly = [];
    for (const d of ['2026-12-14', '2026-12-15', '2026-12-16']) {
      for (let h = 0; h < 24; h += 1) dryHourly.push({ startTime: `${d}T${String(h).padStart(2, '0')}:00:00-05:00`, rainChance: 5 });
    }
    const estSlots = [
      { date: '2026-12-15', windowStart: '09:00', windowEnd: '10:00' },
      { date: '2026-12-16', windowStart: '09:00', windowEnd: '10:00' },
    ];
    const plan = await slotRainPlan(estSlots, {
      services: [{ label: 'One-Time Lawn Weed Treatment', service: 'lawn_care' }],
      point: { lat: 27.3364, lng: -82.5307 },
      today: now,
      deps: { hourlyRain: async () => dryHourly, recentObservedRain: async () => obsSnapshot },
    });
    expect(plan.isLawn24h).toBe(true);
    expect(plan.isObservedWet(estSlots[0])).toBe(true);
    expect(plan.isObservedWet(estSlots[1])).toBe(false);
    expect(filterObservedWetSlots(estSlots, plan.isObservedWet, { allowHide: true }).map((s) => s.date)).toEqual(['2026-12-16']);
    // If all slots are observed wet, never empty the estimate picker.
    expect(filterObservedWetSlots([estSlots[0]], plan.isObservedWet, { allowHide: true })).toHaveLength(1);
    expect(plan.rainTierOf(estSlots[0])).toBe(2);
    expect(plan.rainTierOf(estSlots[1])).toBe(0);

    // resolveEstimateRainPlan: dry makeRoomSlot lets observed-wet free slots hide (and vice versa).
    const { resolveEstimateRainPlan } = require('../services/estimate-slot-availability')._internals;
    const profile = { serviceMode: 'one_time', services: [{ label: 'One-Time Lawn Weed Treatment', service: 'lawn_care' }] };
    const dryMrSurvives = await resolveEstimateRainPlan({
      funneledBookable: [estSlots[0]],
      countedBookable: [estSlots[0]],
      makeRoomSlot: estSlots[1],
      serviceProfile: profile,
      coords: { lat: 27.3364, lng: -82.5307 },
      dateFrom: '2026-12-15',
      dateTo: '2026-12-28',
      today: now,
      deps: { hourlyRain: async () => dryHourly, recentObservedRain: async () => obsSnapshot },
    });
    expect(dryMrSurvives.funneledBookable).toEqual([]);
    expect(dryMrSurvives.makeRoomSlot).toEqual(estSlots[1]);

    const wetMrDropped = await resolveEstimateRainPlan({
      funneledBookable: [estSlots[1]],
      countedBookable: [estSlots[1]],
      makeRoomSlot: estSlots[0],
      serviceProfile: profile,
      coords: { lat: 27.3364, lng: -82.5307 },
      dateFrom: '2026-12-15',
      dateTo: '2026-12-28',
      today: now,
      deps: { hourlyRain: async () => dryHourly, recentObservedRain: async () => obsSnapshot },
    });
    expect(wetMrDropped.funneledBookable).toEqual([estSlots[1]]);
    expect(wetMrDropped.makeRoomSlot).toBeNull();
  });
});

describe('estimateServiceIdentities (the fill list reads it strict)', () => {
  test('a failed read inside the real catalog lookup reads the label; strict throws', async () => {
    const { estimateServiceIdentities } = require('../services/scheduling/customer-rain-rank');
    const conn = { transaction: jest.fn(async () => { throw new Error('catalog down'); }) };
    const row = { service: 'waves_assessment', label: 'Waves Assessment', engineKey: 'waves_assessment' };
    const profile = { services: [row] };
    expect(await estimateServiceIdentities([row], { profile, db: conn })).toEqual([{ name: 'Waves Assessment', serviceKey: null }]);
    await expect(estimateServiceIdentities([row], { profile, db: conn, strict: true })).rejects.toThrow('catalog down');
    expect(conn.transaction).toHaveBeenCalledTimes(2);
  });
});
