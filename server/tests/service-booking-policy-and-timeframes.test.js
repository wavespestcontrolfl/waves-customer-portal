'use strict';

/**
 * Guard & calibration tests for Dec 8, 2026 owner-locked service timeframes,
 * server-side booking policy (Florida season lock, May-Oct attic morning rule,
 * 48h/72h prep lead, >2h cutoff), and catalog migration rollback safety.
 */

const {
  evaluateBookingSlotPolicy,
  filterSlotsByServicePolicy,
} = require('../services/scheduling/service-booking-policy');
const {
  estimateLineOnSiteMinutes,
  _internals: durInternals,
} = require('../services/pricing-engine/service-duration');
const { tableMinutes } = require('../services/scheduling/planning-minutes');
const { sizedServiceMinutes } = require('../services/scheduling/service-time-standards');
const { bookingServiceFor } = require('../routes/estimate-public');

describe('server-side service booking policy (service-booking-policy.js)', () => {
  test('locks Florida lawn renovations to growing season (dethatching Apr-Aug; plugging & top dressing Apr-Sep)', () => {
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['dethatching'], date: '2026-12-15', startTime: '09:00' }))
      .toMatchObject({ ok: false, code: 'OUT_OF_SEASON', blockedKey: 'dethatching' });
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['dethatching'], date: '2026-09-02', startTime: '09:00' }))
      .toMatchObject({ ok: false, code: 'OUT_OF_SEASON' });
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['dethatching'], date: '2026-06-15', startTime: '09:00' }))
      .toEqual({ ok: true });

    expect(evaluateBookingSlotPolicy({ serviceKeys: ['plugging'], date: '2026-12-10', startTime: '09:00' }))
      .toMatchObject({ ok: false, code: 'OUT_OF_SEASON' });
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['plugging'], date: '2026-09-15', startTime: '09:00' }))
      .toEqual({ ok: true });

    expect(evaluateBookingSlotPolicy({ serviceLabels: ['Lawn Top Dressing'], date: '2026-03-20', startTime: '09:00' }))
      .toMatchObject({ ok: false, code: 'OUT_OF_SEASON' });
    expect(evaluateBookingSlotPolicy({ serviceLabels: ['Lawn Top Dressing'], date: '2026-04-10', startTime: '09:00' }))
      .toEqual({ ok: true });
  });

  test('enforces May-Oct attic morning-only rule (start <= 09:00 ET) for Bora-Care & attic sanitation', () => {
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['bora_care'], date: '2026-07-15', startTime: '10:00' }))
      .toMatchObject({ ok: false, code: 'ATTIC_MORNING_ONLY' });
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['bora_care'], date: '2026-07-15', startTime: '09:00' }))
      .toEqual({ ok: true });
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['rodent_sanitation_light'], date: '2026-10-05', startTime: '13:00' }))
      .toMatchObject({ ok: false, code: 'ATTIC_MORNING_ONLY' });
    // November-April allows afternoon attic starts.
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['bora_care'], date: '2026-12-17', startTime: '13:00' }))
      .toEqual({ ok: true });
  });

  test('enforces 48h prep lead for German Roach / Flea and 72h for Bed Bug', () => {
    const now = new Date('2026-12-08T15:00:00Z'); // 10:00 AM ET
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['german_roach'], date: '2026-12-09', startTime: '14:00', now }))
      .toMatchObject({ ok: false, code: 'PREP_LEAD_TIME', requiredHours: 48 });
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['german_roach'], date: '2026-12-10', startTime: '10:00', now }))
      .toEqual({ ok: true });
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['flea_tick'], date: '2026-12-10', startTime: '09:00', now }))
      .toMatchObject({ ok: false, code: 'PREP_LEAD_TIME', requiredHours: 48 });
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['bed_bug'], date: '2026-12-10', startTime: '14:00', now }))
      .toMatchObject({ ok: false, code: 'PREP_LEAD_TIME', requiredHours: 72 });
    expect(evaluateBookingSlotPolicy({ serviceKeys: ['bed_bug'], date: '2026-12-11', startTime: '10:00', now }))
      .toEqual({ ok: true });
  });

  test('enforces >2h self-book cutoff when enforceDurationCutoff is true', () => {
    expect(evaluateBookingSlotPolicy({
      serviceKeys: ['bora_care'], date: '2026-12-17', startTime: '09:00', durationMinutes: 195, enforceDurationCutoff: true,
    })).toMatchObject({ ok: false, code: 'MULTI_HOUR_OFFICE_ONLY' });
    expect(evaluateBookingSlotPolicy({
      serviceKeys: ['cockroach_control'], date: '2026-12-17', startTime: '09:00', durationMinutes: 45, enforceDurationCutoff: true,
    })).toEqual({ ok: true });
  });

  test('filterSlotsByServicePolicy drops blocked slots cleanly', () => {
    const slots = [
      { date: '2026-07-15', start_time: '09:00' },
      { date: '2026-07-15', start_time: '11:00' },
      { date: '2026-07-15', start_time: '14:00' },
    ];
    expect(filterSlotsByServicePolicy(slots, { serviceKeys: ['bora_care'] })).toEqual([
      { date: '2026-07-15', start_time: '09:00' },
    ]);
  });
});

describe('owner-locked Dec 8 service timeframe formulas and routing', () => {
  test('Bora-Care 25m/gal + 20m setup matches 7-gallon job at 195m (<= 3.5h)', () => {
    expect(durInternals.boraCareOnSiteMinutes({ gallons: 1 })).toBe(45);
    expect(durInternals.boraCareOnSiteMinutes({ gallons: 3 })).toBe(95);
    expect(durInternals.boraCareOnSiteMinutes({ gallons: 7 })).toBe(195);
    expect(durInternals.boraCareOnSiteMinutes({ gallons: 10 })).toBe(270);
  });

  test('rejects composite bookings with 2-visit packages and enforces catalog booking_enabled + active status on offer and confirm', async () => {
    const policy = require('../services/scheduling/service-booking-policy');
    expect(policy.evaluateBookingSlotPolicy({ serviceKeys: ['cockroach_control', 'pest_control'], date: '2026-07-15', startTime: '10:00', enforceFunnelCombo: true }))
      .toMatchObject({ ok: false, code: 'PACKAGE_COMBO_UNSUPPORTED' });

    const makeMockDb = (row) => {
      const conn = jest.fn(() => ({
        where: jest.fn(() => ({ first: jest.fn(async () => row) })),
      }));
      conn.schema = { hasColumn: jest.fn(async () => true) };
      return conn;
    };

    // Catalog switch off -> blocked on both offer and confirm
    const disabledDb = makeMockDb({ id: 'svc-veh', service_key: 'vehicle_german_roach', is_active: true, is_archived: false, booking_enabled: false });
    expect(await policy.isSelfBookingCatalogBookable(disabledDb, { serviceKey: 'vehicle_german_roach' })).toBe(false);
    await expect(policy.resolveSelfBookingCatalogLink(disabledDb, {
      callbackVisit: null, serviceKey: 'vehicle_german_roach', catalogKeys: policy.UNLOCKED_FUNNEL_CATALOG_KEYS,
    })).rejects.toMatchObject({ statusCode: 409, code: 'SERVICE_NOT_BOOKABLE' });

    // Missing/archived catalog row for package -> refused on confirm instead of silently dropping service_id
    const missingDb = makeMockDb(null);
    expect(await policy.isSelfBookingCatalogBookable(missingDb, { serviceKey: 'cockroach_control' })).toBe(false);
    await expect(policy.resolveSelfBookingCatalogLink(missingDb, {
      callbackVisit: null, serviceKey: 'cockroach_control', catalogKeys: policy.UNLOCKED_FUNNEL_CATALOG_KEYS,
    })).rejects.toMatchObject({ statusCode: 409, code: 'SERVICE_NOT_BOOKABLE' });

    // Composite containing a package -> refused on confirm too
    const okDb = makeMockDb({ id: 'svc-roach', service_key: 'cockroach_control', is_active: true, is_archived: false, booking_enabled: true });
    expect(await policy.isSelfBookingCatalogBookable(okDb, { serviceKey: 'cockroach_control+pest_control' })).toBe(false);
    await expect(policy.resolveSelfBookingCatalogLink(okDb, {
      callbackVisit: null, serviceKey: 'cockroach_control+pest_control', catalogKeys: policy.UNLOCKED_FUNNEL_CATALOG_KEYS,
    })).rejects.toMatchObject({ statusCode: 409, code: 'PACKAGE_COMBO_UNSUPPORTED' });

    // Active + booking_enabled=true -> allowed and stamped with service_id + service_key_snapshot
    expect(await policy.isSelfBookingCatalogBookable(okDb, { serviceKey: 'cockroach_control' })).toBe(true);
    expect(await policy.resolveSelfBookingCatalogLink(okDb, {
      callbackVisit: null, serviceKey: 'cockroach_control', catalogKeys: policy.UNLOCKED_FUNNEL_CATALOG_KEYS,
    })).toEqual({ service_id: 'svc-roach', service_key_snapshot: 'cockroach_control' });
  });

  test('Slab Pre-Treat: Dec 8 sliding scale <=3,000 sf and pricing rig-refill hours >3,000 sf (6,500 sf = 271m -> 5h)', () => {
    expect(durInternals.preSlabOnSiteMinutes({ slabSqFt: 200 })).toBe(30);
    expect(durInternals.preSlabOnSiteMinutes({ slabSqFt: 250 })).toBe(30);
    expect(durInternals.preSlabOnSiteMinutes({ slabSqFt: 500 })).toBe(35);
    expect(durInternals.preSlabOnSiteMinutes({ slabSqFt: 1000 })).toBe(45);
    expect(durInternals.preSlabOnSiteMinutes({ slabSqFt: 2000 })).toBe(65);
    expect(durInternals.preSlabOnSiteMinutes({ slabSqFt: 3000 })).toBe(85);
    expect(durInternals.preSlabOnSiteMinutes({ slabSqFt: 5000 })).toBe(230);
    expect(durInternals.preSlabOnSiteMinutes({ slabSqFt: 6500 })).toBe(271);
    expect(durInternals.preSlabOnSiteMinutes({ slabSqFt: 6500, laborHrs: 4.52 })).toBe(271);
  });

  test('Whole-hour rounding (>60m blocks): :29 rounds down, :30+ rounds up', () => {
    const { roundToNearestHour } = require('../services/pricing-engine/service-duration');
    expect(roundToNearestHour(61)).toBe(60);
    expect(roundToNearestHour(89)).toBe(60);
    expect(roundToNearestHour(90)).toBe(120);
    expect(roundToNearestHour(130)).toBe(120);
    expect(roundToNearestHour(149)).toBe(120);
    expect(roundToNearestHour(150)).toBe(180);
    expect(roundToNearestHour(151)).toBe(180);
    expect(roundToNearestHour(195)).toBe(180);
    expect(roundToNearestHour(271)).toBe(300);
    expect(roundToNearestHour(445)).toBe(420);
  });

  test('Rodent Exclusion sliding scale: 30m 1st pt, +20m pts 2-4, +15m pts 5-8, +12m pts 9+', () => {
    expect(durInternals.rodentExclusionOnSiteMinutes({ quantities: { standardWireMeshPoints: 1 } })).toBe(30);
    expect(durInternals.rodentExclusionOnSiteMinutes({ quantities: { standardWireMeshPoints: 3 } })).toBe(70);
    expect(durInternals.rodentExclusionOnSiteMinutes({ quantities: { standardWireMeshPoints: 6 } })).toBe(120);
    expect(durInternals.rodentExclusionOnSiteMinutes({ quantities: { standardWireMeshPoints: 10 } })).toBe(174);
  });

  test('planning-minutes splits Honey Bee (45m) from Wasp (30m) and Vehicle Roach (30m / V2 20m)', () => {
    expect(tableMinutes({ service_type: 'Honey Bee Removal Service' })).toBe(45);
    expect(tableMinutes({ service_type: 'Wasp Nest Removal' })).toBe(30);
    expect(tableMinutes({ service_type: 'Vehicle German Roach Treatment' })).toBe(30);
    expect(tableMinutes({ service_type: 'Vehicle German Roach Treatment', followup_included: true })).toBe(20);
    expect(tableMinutes({ service_type: 'Cockroach Treatment Service' })).toBe(45);
    expect(tableMinutes({ service_type: 'Cockroach Treatment Service', followup_included: true })).toBe(30);
    expect(tableMinutes({ service_type: 'Flea & Tick Treatment Service' })).toBe(45);
    expect(tableMinutes({ service_type: 'Flea & Tick Treatment Service', followup_included: true })).toBe(30);
    expect(sizedServiceMinutes('wdoInspection', { homeSqFt: 1200 })).toBe(45);
    expect(sizedServiceMinutes('wdoInspection', { homeSqFt: 2000 })).toBe(60);
    expect(sizedServiceMinutes('wdoInspection', { homeSqFt: 3200 })).toBe(90);
    expect(estimateLineOnSiteMinutes({ service: 'honey_bee_removal' })).toBe(45);
    expect(estimateLineOnSiteMinutes({ service: 'palm_injection', palmCount: 4 })).toBe(42);
  });

  test('bookingServiceFor requires verified catalog keys for 2-visit packages and maps non-package unlocked services cleanly', () => {
    // 1-visit add-ons / unverified labels never route to auto-paired 2-visit packages.
    expect(bookingServiceFor('Vehicle Roach Add-On')).toEqual({ id: 'pest_control', label: 'Pest Control' });
    expect(bookingServiceFor('Cockroach Treatment Service')).toEqual({ id: 'pest_control', label: 'Pest Control' });
    // Verified catalog keys route to their exact 2-visit package funnel keys.
    expect(bookingServiceFor('Cockroach Treatment Service', { catalogServiceKey: 'cockroach_control' })).toEqual({ id: 'cockroach_control', label: 'Cockroach Treatment Service' });
    expect(bookingServiceFor('Vehicle German Roach Treatment', { catalogServiceKey: 'vehicle_german_roach' })).toEqual({ id: 'vehicle_german_roach', label: 'Vehicle German Roach Treatment' });
    expect(bookingServiceFor('Kitchen Cleanout Package', 'cockroach_control')).toEqual({ id: 'cockroach_control', label: 'Cockroach Treatment Service' });
    // Non-package unlocked <=2h services still map cleanly by label or key.
    expect(bookingServiceFor('Fire Ant Yard Treatment')).toEqual({ id: 'area_addon_fire_ant_yard', label: 'Fire Ant Yard Treatment' });
    expect(bookingServiceFor('Web Sweep Service')).toEqual({ id: 'area_addon_web_sweep', label: 'Web Sweep Service' });
    expect(bookingServiceFor('WDO Inspection Service')).toEqual({ id: 'wdo_inspection', label: 'WDO Inspection Service' });
    // Trusted flea_package pricer line (serviceKey: 'flea') maps to flea_tick so 48h prep + 2nd visit stay enforced.
    expect(bookingServiceFor('Flea Elimination Package', { service: 'flea_package', serviceKey: 'flea', label: 'Flea Elimination Package' }))
      .toEqual({ id: 'flea_tick', label: 'Flea & Tick Treatment Service' });
    // Shared office-only predicate blocks short 1-room chemical bed bug and lawn renovations too.
    const policyMod = require('../services/scheduling/service-booking-policy');
    expect(policyMod.hasOfficeOnlyWizardQuote([{ service: 'bed_bug', label: 'Bed Bug Chemical Treatment' }], 'Bed Bug Treatment')).toBe(true);
    expect(policyMod.POLICY_REFUSAL_CODES.has('PREP_LEAD_TIME')).toBe(true);
    expect(policyMod.POLICY_REFUSAL_CODES.has('SERVICE_NOT_BOOKABLE')).toBe(true);
    expect(policyMod.POLICY_REFUSAL_CODES.has('AREA_ADDON_YEARLY_LIMIT_REACHED')).toBe(true);
  });

  test('single vehicle_german_roach passes policy, fire-ant composites are blocked, honey_bee_removal stays office-only, and fire-ant yearly limit runs on self-book confirm', async () => {
    const policy = require('../services/scheduling/service-booking-policy');
    const now = new Date('2026-07-10T14:00:00Z');
    // Single vehicle_german_roach with canonical label must NOT trip PACKAGE_COMBO_UNSUPPORTED or 48h German Roach prep.
    expect(policy.evaluateBookingSlotPolicy({
      serviceKeys: ['vehicle_german_roach'],
      serviceLabels: ['Vehicle German Roach Treatment'],
      date: '2026-07-12',
      startTime: '10:00',
      now,
    })).toEqual({ ok: true });
    // Fire ant yard (TopChoice annual limit) must book solo on public /book (enforceFunnelCombo: true),
    // while multi-addon accepted estimates (which persist scheduled_service_addons rows atomically) remain allowed.
    expect(policy.evaluateBookingSlotPolicy({
      serviceKeys: ['pest_control', 'area_addon_fire_ant_yard'],
      date: '2026-07-15',
      startTime: '10:00',
      enforceFunnelCombo: true,
      now,
    })).toMatchObject({ ok: false, code: 'PACKAGE_COMBO_UNSUPPORTED' });
    expect(() => policy.assertSelfBookingPolicy({
      callbackVisit: null,
      keys: ['pest_control', 'area_addon_fire_ant_yard'],
      date: '2026-07-15',
      startTime: '10:00',
      duration: 60,
    })).toThrow(/booked on their own/);
    expect(policy.evaluateBookingSlotPolicy({
      serviceKeys: ['area_addon_bed_pre_emergent', 'area_addon_fire_ant_yard'],
      date: '2026-07-15',
      startTime: '10:00',
      now,
    })).toEqual({ ok: true });
    expect(policy.UNLOCKED_FUNNEL_DURATIONS.rodent_dead_animal_removal).toBe(90);
    expect(policy.UNLOCKED_FUNNEL_DURATIONS.area_addon_fire_ant_yard).toBe(60);

    // Honey bee estimates/labels stay office-confirmed while wasps remain allowed.
    expect(policy.evaluateBookingSlotPolicy({ serviceKeys: ['honey_bee_removal'], date: '2026-07-15', startTime: '10:00', now }))
      .toMatchObject({ ok: false, code: 'OFFICE_CONFIRM_ONLY' });
    expect(policy.evaluateBookingSlotPolicy({ serviceKeys: ['stinging_insect'], serviceLabels: ['Honeybees Treatment'], date: '2026-07-15', startTime: '10:00', now }))
      .toMatchObject({ ok: false, code: 'OFFICE_CONFIRM_ONLY' });
    expect(policy.evaluateBookingSlotPolicy({ serviceKeys: ['bee_wasp_removal'], serviceLabels: ['Paper Wasp Removal'], date: '2026-07-15', startTime: '10:00', now }))
      .toEqual({ ok: true });

    // Confirming area_addon_fire_ant_yard invokes assertSelfBookingAddOnLimits (fails closed when history unavailable).
    const areaLimits = require('../services/area-addon-limits');
    const limitSpy = jest.spyOn(areaLimits, 'assertSelfBookingAddOnLimits').mockRejectedValueOnce(
      Object.assign(new Error('Yearly limit reached'), { statusCode: 409, code: 'AREA_ADDON_YEARLY_LIMIT_REACHED' }),
    );
    const okFireAntDb = jest.fn(() => ({
      where: jest.fn(() => ({ first: jest.fn(async () => ({ id: 'svc-fa', service_key: 'area_addon_fire_ant_yard', is_active: true, is_archived: false, booking_enabled: true })) })),
    }));
    okFireAntDb.schema = { hasColumn: jest.fn(async () => true) };
    await expect(policy.resolveSelfBookingCatalogLink(okFireAntDb, {
      callbackVisit: null,
      serviceKey: 'area_addon_fire_ant_yard',
      catalogKeys: policy.UNLOCKED_FUNNEL_CATALOG_KEYS,
      customerId: '11111111-1111-4111-8111-111111111111',
      propertyId: '22222222-2222-4222-8222-222222222222',
      date: '2026-07-15',
    })).rejects.toMatchObject({ statusCode: 409, code: 'AREA_ADDON_YEARLY_LIMIT_REACHED' });
    expect(limitSpy).toHaveBeenCalledWith(okFireAntDb, expect.objectContaining({
      keys: ['area_addon_fire_ant_yard'],
      appliedOn: '2026-07-15',
    }));
    limitSpy.mockRestore();

    // Estimate-linked fire-ant confirm resolves property/address from sourceEstimateId using existing estimates columns (property_id, address).
    const estLimitSpy = jest.spyOn(areaLimits, 'assertSelfBookingAddOnLimits').mockResolvedValueOnce(undefined);
    const estFirstSpy = jest.fn(async () => ({ property_id: '33333333-3333-4333-8333-333333333333', address: '456 Palm Way' }));
    const estDb = jest.fn((table) => ({
      where: jest.fn(() => ({
        first: table === 'estimates' ? estFirstSpy : jest.fn(async () => ({ id: 'svc-fa', service_key: 'area_addon_fire_ant_yard', is_active: true, is_archived: false, booking_enabled: true })),
      })),
    }));
    estDb.schema = { hasColumn: jest.fn(async () => true) };
    await policy.resolveSelfBookingCatalogLink(estDb, {
      callbackVisit: null,
      serviceKey: 'area_addon_fire_ant_yard',
      catalogKeys: policy.UNLOCKED_FUNNEL_CATALOG_KEYS,
      customerId: '11111111-1111-4111-8111-111111111111',
      propertyId: null,
      sourceEstimateId: '44444444-4444-4444-8444-444444444444',
      address: '',
      date: '2026-07-15',
    });
    expect(estFirstSpy).toHaveBeenCalledWith('property_id', 'address');
    expect(estLimitSpy).toHaveBeenCalledWith(estDb, expect.objectContaining({
      propertyId: '33333333-3333-4333-8333-333333333333',
      address: '456 Palm Way',
    }));
    estLimitSpy.mockRestore();

    // Direct /book fire-ant visit with no propertyId/sourceEstimateId loads customer address, stamps visit columns, and refuses untrackable visits.
    const directLimitSpy = jest.spyOn(areaLimits, 'assertSelfBookingAddOnLimits').mockResolvedValueOnce(undefined);
    const directDb = jest.fn((table) => ({
      where: jest.fn(() => ({
        first: table === 'customers'
          ? jest.fn(async () => ({ address_line1: '789 Gulf Blvd', address_line2: null, city: 'Sarasota', state: 'FL', zip: '34236' }))
          : jest.fn(async () => ({ id: 'svc-fa', service_key: 'area_addon_fire_ant_yard', is_active: true, is_archived: false, booking_enabled: true })),
      })),
    }));
    directDb.schema = { hasColumn: jest.fn(async () => true) };
    const directResult = await policy.resolveSelfBookingCatalogLink(directDb, {
      callbackVisit: null, serviceKey: 'area_addon_fire_ant_yard', catalogKeys: policy.UNLOCKED_FUNNEL_CATALOG_KEYS,
      customerId: '11111111-1111-4111-8111-111111111111', propertyId: null, sourceEstimateId: null, address: '', date: '2026-07-15',
    });
    expect(directResult).toMatchObject({ service_id: 'svc-fa', service_key_snapshot: 'area_addon_fire_ant_yard', service_address_line1: '789 Gulf Blvd', service_address_zip: '34236' });
    expect(directLimitSpy).toHaveBeenCalledWith(directDb, expect.objectContaining({ address: '789 Gulf Blvd, Sarasota, FL, 34236' }));
    directLimitSpy.mockRestore();
    const blankAddrDb = jest.fn((table) => ({
      where: jest.fn(() => ({
        first: table === 'customers'
          ? jest.fn(async () => ({ address_line1: null }))
          : jest.fn(async () => ({ id: 'svc-fa', service_key: 'area_addon_fire_ant_yard', is_active: true, is_archived: false, booking_enabled: true })),
      })),
    }));
    blankAddrDb.schema = { hasColumn: jest.fn(async () => true) };
    await expect(policy.resolveSelfBookingCatalogLink(blankAddrDb, {
      callbackVisit: null, serviceKey: 'area_addon_fire_ant_yard', catalogKeys: policy.UNLOCKED_FUNNEL_CATALOG_KEYS,
      customerId: '11111111-1111-4111-8111-111111111111', propertyId: null, sourceEstimateId: null, address: '', date: '2026-07-15',
    })).rejects.toMatchObject({ statusCode: 409, code: 'AREA_ADDON_HISTORY_UNAVAILABLE' });

    // wizardDraftSelfServeBookable refuses honey bee and dethatching wizard drafts on handoff redemption.
    const { wizardDraftSelfServeBookable } = require('../services/booking-pay-at-visit');
    expect(wizardDraftSelfServeBookable({
      source: 'quote_wizard', status: 'draft', service_interest: 'Honey Bee Removal',
      estimate_data: { engineResult: { summary: { oneTimeTotal: 250 }, lineItems: [{ service: 'stinging_insect', species: 'HONEY_BEE', price: 250 }] } },
    })).toBe(false);
    expect(wizardDraftSelfServeBookable({
      source: 'quote_wizard', status: 'draft', service_interest: 'Lawn Dethatching',
      estimate_data: { engineResult: { summary: { oneTimeTotal: 300 }, lineItems: [{ service: 'dethatching', price: 300 }] } },
    })).toBe(false);
  });
});
