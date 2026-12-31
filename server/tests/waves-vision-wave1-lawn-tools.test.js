/**
 * Waves Vision Wave 1 — Lawn/Irrigation Read Tool (`get_lawn_stop_context`) tests:
 *  - Celsius last-applied lookup, irrigation numbers, unstamped single-home history
 *  - Secondary-property isolation (withholds primary turf + inherited primary irrigation + primary history)
 *  - application-limits jurisdiction/blackout reuse (North Port ZIP + City of North Port)
 *  - Unconditional tech redaction of known stored access codes (including bare pins like "6452")
 */
let mockState = {};
const stripAlias = (col) => String(col || '').replace(/^[a-z_]+\./, '');

function makeQuery(rawTable) {
  const table = String(rawTable || '').split(/\s+/)[0];
  let rows = Array.isArray(mockState[table]) ? mockState[table].map((r) => ({ ...r })) : [];
  const q = {
    leftJoin(joinTable) {
      if (String(joinTable).startsWith('scheduled_services')) {
        const svcs = new Map((mockState.scheduled_services || []).map((s) => [String(s.id), s]));
        rows = rows.map((r) => {
          const s = svcs.get(String(r.scheduled_service_id));
          return s
            ? {
              ...r,
              property_id: s.property_id || null,
              service_address_line1: s.service_address_line1 || null,
              service_address_line2: s.service_address_line2 || null,
              service_address_city: s.service_address_city || null,
              service_address_zip: s.service_address_zip || null,
              source_estimate_id: s.source_estimate_id || null,
            }
            : r;
        });
      }
      return q;
    },
    where(arg, val) {
      if (typeof arg === 'string') rows = rows.filter((r) => String(r[stripAlias(arg)]) === String(val));
      else if (arg && typeof arg === 'object') {
        rows = rows.filter((r) => Object.entries(arg).every(([k, v]) => String(r[stripAlias(k)]) === String(v)));
      }
      return q;
    },
    whereNotIn(col, vals) { rows = rows.filter((r) => !vals.includes(r[stripAlias(col)])); return q; },
    whereIn(col, vals) { const s = new Set(vals.map(String)); rows = rows.filter((r) => s.has(String(r[stripAlias(col)]))); return q; },
    distinct() { return q; },
    orderBy() { return q; },
    offset(n) { rows = rows.slice(n); return q; },
    limit(n) { rows = rows.slice(0, n); return q; },
    columnInfo: async () => ({ service_address_line1: {}, service_address_line2: {}, service_address_city: {}, service_address_zip: {}, property_id: {}, source_estimate_id: {} }),
    select() { return q; },
    then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
    first: async () => rows[0] || null,
  };
  return q;
}

const mockDb = jest.fn((table) => makeQuery(table));
const mockReadEffectivePreferences = jest.fn();
const mockReadAllAccessCodes = jest.fn();
const mockIsVisitLiveForTechAccess = jest.fn(async () => true);

jest.mock('../models/db', () => mockDb);
jest.mock('../services/property-preferences-store', () => ({
  readEffectivePreferences: (...args) => mockReadEffectivePreferences(...args),
  readAllCustomerAccessCodeSources: (...args) => mockReadAllAccessCodes(...args),
}));
jest.mock('../services/technician-visit-scope', () => ({
  ...jest.requireActual('../services/technician-visit-scope'),
  isVisitLiveForTechAccess: (...args) => mockIsVisitLiveForTechAccess(...args),
}));

const { getLawnStopContext, _test } = require('../services/intelligence-bar/lawn-field-tools');

const CUST_ID = '00000000-0000-4000-8000-00000000c101';
const PROP_A = '00000000-0000-4000-8000-00000000a001';
const PROP_B = '00000000-0000-4000-8000-00000000b002';
const SVC_B = '00000000-0000-4000-8000-000000005002';
const SVC_B_STAMPED = '00000000-0000-4000-8000-000000005003';

describe('get_lawn_stop_context', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsVisitLiveForTechAccess.mockResolvedValue(true);
    mockReadAllAccessCodes.mockResolvedValue([{ garage_code: '6452', neighborhood_gate_code: '9911#' }]);
    mockReadEffectivePreferences.mockResolvedValue({
      prefs: {
        irrigation_system: true,
        irrigation_zones: 4,
        irrigation_run_minutes: null,
        watering_days: JSON.stringify(['Mon', 'Thu']),
        irrigation_schedule_notes: 'Zone 1: 15 min, Zone 2: 10 min',
        irrigation_controller_location: 'Controller inside shed 6452',
      },
      isSecondary: false,
      inherited: false,
      propertyId: PROP_A,
    });
    mockState = {
      customer_properties: [
        { id: PROP_A, customer_id: CUST_ID, active: true, is_primary: true, address_line1: '100 Oak St', city: 'Bradenton', zip: '34202' },
      ],
      customer_turf_profiles: [{
        customer_id: CUST_ID, grass_type: 'st_augustine', cultivar: 'Floratam', sun_exposure: 'full_sun',
        county: 'Manatee', ordinance_zone: 'manatee', irrigation_type: 'in_ground', irrigation_status: 'dry', known_drought_stress: true,
      }],
      scheduled_services: [
        // Legacy unstamped single-home visit (proves customerHasOnlyPrimaryPremises works with real args).
        { id: 'svc-legacy', customer_id: CUST_ID, technician_id: 't-1', status: 'completed', scheduled_date: '2026-05-15' },
      ],
      service_records: [
        { id: 'sr-1', customer_id: CUST_ID, scheduled_service_id: 'svc-legacy', status: 'completed', service_date: new Date('2026-05-15T00:00:00Z'), service_type: 'Bi-Monthly Lawn Care Service', technician_id: 't-1', technician_notes: 'Private note' },
      ],
      service_products: [
        { service_record_id: 'sr-1', product_name: 'Celsius WG', product_category: 'herbicide', application_rate: 10, rate_unit: 'ml/gal', total_amount: 0.4, amount_unit: 'oz' },
      ],
      technicians: [{ id: 't-1', name: 'Adam' }],
    };
  });

  test('includes unstamped single-home Celsius history and redacts bare known stored codes (6452) + notes + mL for technicians', async () => {
    const out = await getLawnStopContext(
      { customer_id: CUST_ID, product_query: 'Celsius' },
      {
        techId: 't-1',
        technician: true,
        forTech: true,
        resolveAuthorizedCustomer: async () => ({ id: CUST_ID, first_name: 'Pat', last_name: 'Sample', address_line1: '100 Oak St', city: 'Bradenton', zip: '34202', lawn_type: 'st_augustine' }),
        isMlUnit: (u) => String(u || '').toLowerCase().includes('ml'),
      },
    );

    expect(out.has_irrigation_numbers).toBe(true);
    expect(out.irrigation.controller_location).not.toContain('6452');
    expect(out.turf_profile.grass_type).toBe('st_augustine');
    expect(out.turf_profile.known_risks).toContain('drought_stress');
    expect(out.last_matching_application).toEqual(expect.objectContaining({ found: true, date: '2026-05-15' }));
    expect(out.recent_lawn_visits[0].notes).not.toContain('Private note'); // this mock cannot read the codes to hide
    expect(out.recent_lawn_visits[0].products[0].rate).toBeNull();
  });

  test('secondary visit withholds primary turf profile, inherited primary irrigation, and primary history', async () => {
    mockState.customer_properties.push({ id: PROP_B, customer_id: CUST_ID, active: true, is_primary: false, address_line1: '200 Pine Ave', city: 'North Port', zip: '34286' });
    mockState.scheduled_services.push(
      { id: SVC_B, customer_id: CUST_ID, technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-07-15', property_id: PROP_B, service_address_line1: '200 Pine Ave', service_address_city: 'North Port', service_address_zip: '34286' },
      { id: SVC_B_STAMPED, customer_id: CUST_ID, technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-07-15', property_id: null, service_address_line1: '200 Pine Ave', service_address_city: 'North Port', service_address_zip: '34286' },
    );
    mockReadEffectivePreferences.mockResolvedValueOnce({
      prefs: { irrigation_system: true, irrigation_run_minutes: 20 },
      isSecondary: true,
      inherited: true,
      explicitOverrides: null,
      propertyId: PROP_B,
    });
    const outInherited = await getLawnStopContext(
      { customer_id: CUST_ID, service_id: SVC_B, product_query: 'Celsius' },
      {
        techId: 't-1', technician: true, forTech: true,
        resolveAuthorizedCustomer: async () => ({ id: CUST_ID, first_name: 'Pat', last_name: 'Sample', address_line1: '100 Oak St', city: 'Bradenton', zip: '34202' }),
        isMlUnit: () => false,
      },
    );
    expect(outInherited.turf_profile).toBeNull();
    expect(outInherited.has_irrigation_numbers).toBe(false);
    expect(outInherited.irrigation).toBeNull();
    expect(outInherited.last_matching_application.found).toBe(false);

    // Secondary address stamp without property_id must NOT read primary preferences or turf.
    const outStamped = await getLawnStopContext(
      { customer_id: CUST_ID, service_id: SVC_B_STAMPED },
      {
        techId: 't-1', technician: true, forTech: true,
        resolveAuthorizedCustomer: async () => ({ id: CUST_ID, first_name: 'Pat', last_name: 'Sample', address_line1: '100 Oak St', city: 'Bradenton', zip: '34202' }),
        isMlUnit: () => false,
      },
    );
    expect(outStamped.turf_profile).toBeNull();
    expect(outStamped.irrigation).toBeNull();
  });

  test('reuses application-limits jurisdiction rules including North Port ZIPs and City of North Port', () => {
    const aprilDate = new Date('2026-04-15T15:00:00Z');
    expect(_test.fertilizerBlackoutAdvisory({}, { city: 'Venice', zip: '34286' }, aprilDate)).toEqual(
      expect.objectContaining({ active: true, jurisdiction: 'City of North Port' }),
    );
    expect(_test.fertilizerBlackoutAdvisory({}, { city: 'City of North Port' }, aprilDate).active).toBe(true);
    expect(_test.fertilizerBlackoutAdvisory({}, { city: 'Sarasota', zip: '34231' }, aprilDate).active).toBe(false);
    // Unsupported ordinance_zone ("other") must remain in unknown state instead of fabricating other_county.
    expect(_test.fertilizerBlackoutAdvisory({ ordinance_zone: 'other' }, {}, aprilDate)).toEqual(
      expect.objectContaining({ active: null, jurisdiction: 'Unknown jurisdiction' }),
    );
  });

  test('withholds unconfirmed former-home irrigation settings and turf fallback after a primary address move', async () => {
    mockState.customer_turf_profiles[0].irrigation_inches_per_week = 1.25;
    mockReadEffectivePreferences.mockResolvedValueOnce({
      prefs: {
        irrigation_system: true,
        irrigation_home_changed_at: '2026-12-01T12:00:00.000Z',
        irrigation_confirmed_fields: JSON.stringify(['irrigation_run_minutes']),
        irrigation_zones: 6,
        irrigation_run_minutes: 18,
        watering_days: JSON.stringify(['Mon', 'Thu']),
        irrigation_system_type: JSON.stringify(['spray']),
        irrigation_inches_per_week: 1.0,
        irrigation_schedule_notes: 'Zone 1: 15 min',
        irrigation_water_source: 'well',
        rain_sensor: true,
      },
      isSecondary: false,
      inherited: false,
      propertyId: PROP_A,
    });
    const partial = await getLawnStopContext(
      { customer_id: CUST_ID },
      {
        techId: 't-1', technician: true, forTech: true,
        resolveAuthorizedCustomer: async () => ({ id: CUST_ID, first_name: 'Pat', last_name: 'Sample', address_line1: '100 Oak St', city: 'Bradenton', zip: '34202' }),
        isMlUnit: () => false,
      },
    );
    expect(partial.irrigation_unconfirmed_after_move).toBe(true);
    expect(partial.has_irrigation_numbers).toBe(true);
    expect(partial.irrigation.run_minutes_per_zone).toBe(18);
    expect(partial.irrigation.watering_days).toEqual([]);
    expect(partial.irrigation.head_types).toEqual([]);
    expect(partial.irrigation.inches_per_week).toBeNull();
    expect(partial.irrigation.water_source).toBeNull();
    expect(partial.irrigation.rain_sensor).toBeNull();
    expect(partial.irrigation.schedule_notes).toBeNull();

    // With zero confirmed fields after move, has_irrigation_numbers is false even when turf fallback exists.
    mockReadEffectivePreferences.mockResolvedValueOnce({
      prefs: {
        irrigation_system: true,
        irrigation_home_changed_at: '2026-12-01T12:00:00.000Z',
        irrigation_confirmed_fields: JSON.stringify([]),
        irrigation_run_minutes: 20,
        irrigation_schedule_notes: 'Zone 1: 20 min',
      },
      isSecondary: false,
      inherited: false,
      propertyId: PROP_A,
    });
    const noneConfirmed = await getLawnStopContext(
      { customer_id: CUST_ID },
      {
        techId: 't-1', technician: true, forTech: true,
        resolveAuthorizedCustomer: async () => ({ id: CUST_ID, first_name: 'Pat', last_name: 'Sample', address_line1: '100 Oak St', city: 'Bradenton', zip: '34202' }),
        isMlUnit: () => false,
      },
    );
    expect(noneConfirmed.has_irrigation_numbers).toBe(false);
    expect(noneConfirmed.irrigation.run_minutes_per_zone).toBeNull();
    expect(noneConfirmed.irrigation.inches_per_week).toBeNull();
  });

  test('ignores unconfirmed former-home North Port turf ordinance_zone after moving to Bradenton in April', async () => {
    jest.useFakeTimers({ now: new Date('2026-04-15T15:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      mockState.customer_turf_profiles[0] = {
        ...mockState.customer_turf_profiles[0],
        municipality: 'North Port',
        county: 'Sarasota',
        ordinance_zone: 'north_port',
      };
      mockReadEffectivePreferences.mockResolvedValueOnce({
        prefs: {
          irrigation_system: true,
          irrigation_home_changed_at: '2026-04-01T12:00:00.000Z',
          irrigation_confirmed_fields: JSON.stringify([]),
        },
        isSecondary: false,
        inherited: false,
        propertyId: PROP_A,
      });
      const moved = await getLawnStopContext(
        { customer_id: CUST_ID },
        {
          techId: 't-1', technician: true, forTech: true,
          resolveAuthorizedCustomer: async () => ({ id: CUST_ID, first_name: 'Pat', last_name: 'Sample', address_line1: '100 Oak St', city: 'Bradenton', zip: '34202' }),
          isMlUnit: () => false,
        },
      );
      expect(moved.fertilizer_blackout.active).toBe(false);
      expect(moved.fertilizer_blackout.jurisdiction).toBe('manatee county');
    } finally {
      jest.useRealTimers();
    }
  });

  test('refuses revoked visit access for technicians', async () => {
    mockState.scheduled_services.push({ id: SVC_B, customer_id: CUST_ID, technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-07-15' });
    mockIsVisitLiveForTechAccess.mockResolvedValueOnce(false);
    const revoked = await getLawnStopContext(
      { customer_id: CUST_ID, service_id: SVC_B },
      { techId: 't-1', technician: true, forTech: true, resolveAuthorizedCustomer: async () => ({ id: CUST_ID }), isMlUnit: () => false },
    );
    expect(revoked).toEqual({ error: 'Customer not found' });
  });

  test('multi-home customer without a visit today or service_id withholds primary turf, irrigation, history, and blackout location', async () => {
    mockState.customer_properties.push({ id: PROP_B, customer_id: CUST_ID, active: true, is_primary: false, address_line1: '200 Pine Ave', city: 'North Port', zip: '34286' });
    const out = await getLawnStopContext(
      { customer_id: CUST_ID, product_query: 'Celsius' },
      {
        techId: 't-1', technician: true, forTech: true,
        resolveAuthorizedCustomer: async () => ({ id: CUST_ID, first_name: 'Pat', last_name: 'Sample', address_line1: '100 Oak St', city: 'Bradenton', zip: '34202' }),
        isMlUnit: () => false,
      },
    );
    expect(out.property_scope_required).toBe(true);
    expect(out.turf_profile).toBeNull();
    expect(out.irrigation).toBeNull();
    expect(out.recent_lawn_visits).toEqual([]);
    expect(out.last_matching_application.found).toBe(false);
    expect(out.fertilizer_blackout.active).toBeNull();
    expect(out.fertilizer_blackout.jurisdiction).toBe('Unknown jurisdiction');
  });

  test('unstamped secondary visits via property_id or source_estimate_id resolve secondary North Port blackout instead of primary Bradenton', async () => {
    jest.useFakeTimers({ now: new Date('2026-04-15T15:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const EST_NP = '00000000-0000-4000-8000-00000000e001';
      const SVC_NP_PROP = '00000000-0000-4000-8000-000000005011';
      const SVC_NP_EST = '00000000-0000-4000-8000-000000005012';
      const SVC_BROKEN = '00000000-0000-4000-8000-000000005013';
      mockState.customer_properties.push({ id: PROP_B, customer_id: CUST_ID, active: true, is_primary: false, address_line1: '200 Pine Ave', city: 'North Port', zip: '34286' });
      mockState.estimates = [{ id: EST_NP, address: '300 Sumter Blvd, North Port, FL 34287' }];
      mockState.scheduled_services.push(
        { id: SVC_NP_PROP, customer_id: CUST_ID, technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-04-15', property_id: PROP_B },
        { id: SVC_NP_EST, customer_id: CUST_ID, technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-04-15', source_estimate_id: EST_NP },
        { id: SVC_BROKEN, customer_id: CUST_ID, technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-04-15', property_id: '00000000-0000-4000-8000-00000000dead' },
      );
      mockReadEffectivePreferences.mockResolvedValue({ prefs: null, isSecondary: true, inherited: true, explicitOverrides: null, propertyId: PROP_B });
      const opts = {
        techId: 't-1', technician: true, forTech: true,
        resolveAuthorizedCustomer: async () => ({ id: CUST_ID, first_name: 'Pat', last_name: 'Sample', address_line1: '100 Oak St', city: 'Bradenton', zip: '34202' }),
        isMlUnit: () => false,
      };
      const byProp = await getLawnStopContext({ customer_id: CUST_ID, service_id: SVC_NP_PROP }, opts);
      expect(byProp.fertilizer_blackout).toEqual(expect.objectContaining({ active: true, jurisdiction: 'City of North Port' }));

      const byEst = await getLawnStopContext({ customer_id: CUST_ID, service_id: SVC_NP_EST }, opts);
      expect(byEst.fertilizer_blackout).toEqual(expect.objectContaining({ active: true, jurisdiction: 'City of North Port' }));

      const broken = await getLawnStopContext({ customer_id: CUST_ID, service_id: SVC_BROKEN }, opts);
      expect(broken.fertilizer_blackout.active).toBeNull();
      expect(broken.fertilizer_blackout.jurisdiction).toBe('Unknown jurisdiction');
    } finally {
      jest.useRealTimers();
    }
  });

  test('pages past other-property records so 105+ primary visits do not hide secondary Celsius history', async () => {
    mockState.customer_properties.push({ id: PROP_B, customer_id: CUST_ID, active: true, is_primary: false, address_line1: '200 Pine Ave', city: 'North Port', zip: '34286' });
    mockState.scheduled_services = [];
    mockState.service_records = [];
    mockState.service_products = [];
    for (let i = 0; i < 105; i += 1) {
      const sid = `svc-a-${i}`;
      const rid = `sr-a-${i}`;
      mockState.scheduled_services.push({ id: sid, customer_id: CUST_ID, technician_id: 't-1', status: 'completed', scheduled_date: '2026-06-01', property_id: PROP_A });
      mockState.service_records.push({ id: rid, customer_id: CUST_ID, scheduled_service_id: sid, status: 'completed', service_date: new Date('2026-06-01T00:00:00Z'), service_type: 'Quarterly Pest Control', technician_id: 't-1' });
    }
    mockState.scheduled_services.push(
      { id: SVC_B, customer_id: CUST_ID, technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-07-15', property_id: PROP_B },
      { id: 'svc-b-old', customer_id: CUST_ID, technician_id: 't-1', status: 'completed', scheduled_date: '2026-03-10', property_id: PROP_B },
    );
    mockState.service_records.push({
      id: 'sr-b-old', customer_id: CUST_ID, scheduled_service_id: 'svc-b-old', status: 'completed',
      service_date: new Date('2026-03-10T00:00:00Z'), service_type: 'Bi-Monthly Lawn Care Service', technician_id: 't-1',
    });
    mockState.service_products.push({
      service_record_id: 'sr-b-old', product_name: 'Celsius WG', product_category: 'herbicide', application_rate: 8, rate_unit: 'oz/acre', total_amount: 0.4, amount_unit: 'oz',
    });
    mockReadEffectivePreferences.mockResolvedValueOnce({ prefs: null, isSecondary: true, inherited: true, explicitOverrides: null, propertyId: PROP_B });

    const out = await getLawnStopContext(
      { customer_id: CUST_ID, service_id: SVC_B, product_query: 'Celsius' },
      {
        techId: 't-1', technician: true, forTech: true,
        resolveAuthorizedCustomer: async () => ({ id: CUST_ID, first_name: 'Pat', last_name: 'Sample', address_line1: '100 Oak St', city: 'Bradenton', zip: '34202' }),
        isMlUnit: () => false,
      },
    );
    expect(out.last_matching_application).toEqual(expect.objectContaining({ found: true, date: '2026-03-10' }));
    expect(out.recent_lawn_visits).toHaveLength(1);
  });
});
