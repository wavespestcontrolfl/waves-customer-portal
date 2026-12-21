'use strict';

jest.mock('../services/irrigation-schedule-confirmation', () => ({
  confirmIrrigationFields: jest.fn().mockResolvedValue(1),
}));
const { confirmIrrigationFields } = require('../services/irrigation-schedule-confirmation');
jest.mock('../services/irrigation-weekly-email', () => ({
  hasLawnServiceEvidence: jest.fn(async () => false),
  hasIrrigationEmailOptIn: jest.fn(async () => false),
}));
jest.mock('../services/technician-visit-scope', () => ({
  visitMatchesPrimaryHomeForTechAccess: jest.fn(),
  loadActiveHomesByCustomerIds: jest.fn(),
}));

const {
  hasLawnServiceEvidence,
  hasIrrigationEmailOptIn,
} = require('../services/irrigation-weekly-email');
const {
  visitMatchesPrimaryHomeForTechAccess,
  loadActiveHomesByCustomerIds,
} = require('../services/technician-visit-scope');
const {
  MAX_RUN_MINUTES,
  parseTechIrrigationCapture,
  applyTechIrrigationCaptureToPrefs,
} = require('../services/tech-irrigation-capture');

function makeTrx({
  visit = null,
  customer = { id: 'cust-1', waveguard_tier: 'Gold', lawn_type: 'St. Augustine', address_line1: '100 Main St' },
  existingPref = { id: 'pref-1' },
} = {}) {
  const update = jest.fn().mockResolvedValue(1);
  const insert = jest.fn().mockResolvedValue(1);
  const visitFirst = jest.fn().mockResolvedValue(visit);
  const trx = jest.fn((table) => {
    if (table === 'scheduled_services') return { where: jest.fn(() => ({ first: visitFirst })) };
    if (table === 'customers') return { where: jest.fn(() => ({ first: jest.fn().mockResolvedValue(customer) })) };
    return {
      where: jest.fn(() => ({ first: jest.fn().mockResolvedValue(existingPref), update })),
      insert,
    };
  });
  trx.raw = jest.fn((sql, bindings) => ({ __raw: true, sql, bindings }));
  trx._update = update;
  trx._insert = insert;
  trx._visitFirst = visitFirst;
  return trx;
}

describe('tech-irrigation-capture', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    hasLawnServiceEvidence.mockResolvedValue(false);
    hasIrrigationEmailOptIn.mockResolvedValue(false);
    loadActiveHomesByCustomerIds.mockResolvedValue(new Map([['cust-1', [{ id: 'prop-1', is_primary: true }]]]));
    visitMatchesPrimaryHomeForTechAccess.mockResolvedValue(true);
  });

  test('parseTechIrrigationCapture validates decimal inches (0-5), integer minutes (1-MAX_RUN_MINUTES), and legacy head types', () => {
    expect(MAX_RUN_MINUTES).toBe(240);
    expect(parseTechIrrigationCapture({})).toEqual({
      errors: [],
      fields: {
        irrigation_inches_per_week: null,
        irrigation_run_minutes: null,
        irrigation_system_type: null,
      },
    });
    expect(parseTechIrrigationCapture({}, { requireAny: true }).errors).toHaveLength(1);
    expect(parseTechIrrigationCapture({ irrigation_inches_per_week: '0.75', irrigation_run_minutes: '240' }, { requireAny: true })).toEqual({
      errors: [],
      fields: {
        irrigation_inches_per_week: 0.75,
        irrigation_run_minutes: 240,
        irrigation_system_type: null,
      },
    });
    expect(parseTechIrrigationCapture({ irrigationInchesPerWeek: 0 }, { requireAny: true })).toEqual({
      errors: [],
      fields: {
        irrigation_inches_per_week: 0,
        irrigation_run_minutes: null,
        irrigation_system_type: null,
      },
    });
    // Legacy client head-type payload stays supported.
    expect(parseTechIrrigationCapture({ irrigation_system_type: 'spray_rotor' }, { requireAny: true })).toEqual({
      errors: [],
      fields: {
        irrigation_inches_per_week: null,
        irrigation_run_minutes: null,
        irrigation_system_type: ['spray', 'rotor'],
      },
    });
    // Rejects out-of-range, non-integer minutes, booleans, arrays, and inherited keys.
    expect(parseTechIrrigationCapture({ irrigation_inches_per_week: -0.1 }).errors).toHaveLength(1);
    expect(parseTechIrrigationCapture({ irrigation_inches_per_week: 5.01 }).errors).toHaveLength(1);
    expect(parseTechIrrigationCapture({ irrigation_inches_per_week: true }).errors).toHaveLength(1);
    expect(parseTechIrrigationCapture({ irrigation_inches_per_week: [1.25] }).errors).toHaveLength(1);
    expect(parseTechIrrigationCapture({ irrigation_run_minutes: 15.5 }).errors).toHaveLength(1);
    expect(parseTechIrrigationCapture({ irrigation_run_minutes: true, irrigation_system_type: 'toString' }).errors).toHaveLength(2);
    expect(parseTechIrrigationCapture({ irrigation_run_minutes: [15] }).errors).toHaveLength(1);
  });

  test('applyTechIrrigationCaptureToPrefs refuses missing serviceId and non-primary-home visits', async () => {
    const trx = makeTrx({ visit: { id: 'svc-2', customer_id: 'cust-1', property_id: 'prop-2' } });
    const missingVisit = await applyTechIrrigationCaptureToPrefs({
      trx,
      customerId: 'cust-1',
      serviceId: null,
      checks: { irrigation_inches_per_week: 1, irrigation_run_minutes: 20, irrigation_system_type: null },
    });
    expect(missingVisit).toMatchObject({ ok: false, status: 400 });

    visitMatchesPrimaryHomeForTechAccess.mockResolvedValueOnce(false);
    const secondary = await applyTechIrrigationCaptureToPrefs({
      trx,
      customerId: 'cust-1',
      serviceId: 'svc-2',
      checks: { irrigation_inches_per_week: 1, irrigation_run_minutes: 20, irrigation_system_type: null },
    });
    expect(secondary).toMatchObject({ ok: false, status: 409 });
    expect(trx._update).not.toHaveBeenCalled();
  });

  test('enforces admin-customers weekly-inches eligibility (400 when ineligible, 503 on lookup failure)', async () => {
    const nonLawnCustomer = { id: 'cust-1', waveguard_tier: null, lawn_type: null, address_line1: '100 Main St' };
    const trxIneligible = makeTrx({
      visit: { id: 'svc-1', customer_id: 'cust-1', property_id: 'prop-1' },
      customer: nonLawnCustomer,
    });
    const rejected = await applyTechIrrigationCaptureToPrefs({
      trx: trxIneligible,
      customerId: 'cust-1',
      serviceId: 'svc-1',
      checks: { irrigation_inches_per_week: 1.25, irrigation_run_minutes: 20, irrigation_system_type: null },
    });
    expect(rejected).toMatchObject({ ok: false, status: 400 });
    expect(trxIneligible._update).not.toHaveBeenCalled();

    hasLawnServiceEvidence.mockRejectedValueOnce(new Error('db timeout'));
    const trxErr = makeTrx({
      visit: { id: 'svc-1', customer_id: 'cust-1', property_id: 'prop-1' },
      customer: nonLawnCustomer,
    });
    const lookupFailed = await applyTechIrrigationCaptureToPrefs({
      trx: trxErr,
      customerId: 'cust-1',
      serviceId: 'svc-1',
      checks: { irrigation_inches_per_week: 1.25, irrigation_run_minutes: null, irrigation_system_type: null },
    });
    expect(lookupFailed).toMatchObject({ ok: false, status: 503 });
    expect(trxErr._update).not.toHaveBeenCalled();
  });

  test.each([true, false])('confirms only the two measured numbers (existing row: %s)', async (existing) => {
    const trx = makeTrx({
      visit: { id: 'svc-1', customer_id: 'cust-1' },
      existingPref: existing ? { id: 'pref-1', irrigation_system_type: ['spray'] } : null,
    });
    const checks = { irrigation_inches_per_week: 0.25, irrigation_run_minutes: 10 };
    await applyTechIrrigationCaptureToPrefs({ trx, customerId: 'cust-1', serviceId: 'svc-1', checks });
    const write = existing ? trx._update : trx._insert;
    expect(write).toHaveBeenCalledWith(expect.objectContaining(checks));
    expect(write.mock.calls[0][0]).not.toHaveProperty('irrigation_system_type');
    expect(confirmIrrigationFields).toHaveBeenCalledWith(trx, 'cust-1', Object.keys(checks));
  });

  test('applyTechIrrigationCaptureToPrefs locks, verifies primary home via visitMatchesPrimaryHomeForTechAccess, updates, and confirms', async () => {
    const trx = makeTrx({ visit: { id: 'svc-1', customer_id: 'cust-1', property_id: 'prop-1' } });
    const res = await applyTechIrrigationCaptureToPrefs({
      trx,
      customerId: 'cust-1',
      serviceId: 'svc-1',
      checks: { irrigation_run_minutes: 20, irrigation_system_type: ['spray'] },
    });
    expect(res).toEqual({ ok: true, updated: ['irrigation_run_minutes', 'irrigation_system_type'] });
    expect(trx._visitFirst).toHaveBeenCalledWith(
      'id',
      'customer_id',
      'property_id',
      'source_estimate_id',
      'service_address_line1',
      'service_address_line2',
      'service_address_city',
      'service_address_state',
      'service_address_zip',
    );
    expect(visitMatchesPrimaryHomeForTechAccess).toHaveBeenCalledTimes(1);
    expect(trx._update).toHaveBeenCalledWith(expect.objectContaining({
      irrigation_system: true,
      irrigation_run_minutes: 20,
      irrigation_system_type: JSON.stringify(['spray']),
    }));
    expect(confirmIrrigationFields).toHaveBeenCalledWith(trx, 'cust-1', ['irrigation_run_minutes', 'irrigation_system_type']);
  });
});
