'use strict';

jest.mock('../services/irrigation-schedule-confirmation', () => ({
  confirmIrrigationFields: jest.fn().mockResolvedValue(1),
}));
jest.mock('../services/technician-visit-scope', () => ({
  visitMatchesPrimaryHomeForTechAccess: jest.fn(),
  loadActiveHomesByCustomerIds: jest.fn(),
}));

const { confirmIrrigationFields } = require('../services/irrigation-schedule-confirmation');
const {
  visitMatchesPrimaryHomeForTechAccess,
  loadActiveHomesByCustomerIds,
} = require('../services/technician-visit-scope');
const {
  MAX_RUN_MINUTES,
  parseTechIrrigationCapture,
  applyTechIrrigationCaptureToPrefs,
} = require('../services/tech-irrigation-capture');

function makeTrx({ visit = null, customer = { address_line1: '100 Main St' }, existingPref = { id: 'pref-1' } } = {}) {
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
  trx.raw = jest.fn().mockResolvedValue({});
  trx._update = update;
  trx._visitFirst = visitFirst;
  return trx;
}

describe('tech-irrigation-capture', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    loadActiveHomesByCustomerIds.mockResolvedValue(new Map([['cust-1', [{ id: 'prop-1', is_primary: true }]]]));
    visitMatchesPrimaryHomeForTechAccess.mockResolvedValue(true);
  });

  test('parseTechIrrigationCapture validates minutes up to MAX_RUN_MINUTES, rejects booleans/arrays and inherited keys', () => {
    expect(MAX_RUN_MINUTES).toBe(240);
    expect(parseTechIrrigationCapture({})).toEqual({
      errors: [],
      fields: { irrigation_run_minutes: null, irrigation_system_type: null },
    });
    expect(parseTechIrrigationCapture({ irrigation_run_minutes: '240', irrigation_system_type: 'spray_rotor' })).toEqual({
      errors: [],
      fields: { irrigation_run_minutes: 240, irrigation_system_type: ['spray', 'rotor'] },
    });
    expect(parseTechIrrigationCapture({ irrigation_run_minutes: true, irrigation_system_type: 'toString' }).errors).toHaveLength(2);
    expect(parseTechIrrigationCapture({ irrigation_run_minutes: [15] }).errors).toHaveLength(1);
  });

  test('applyTechIrrigationCaptureToPrefs refuses missing serviceId and non-primary-home visits', async () => {
    const trx = makeTrx({ visit: { id: 'svc-2', customer_id: 'cust-1', property_id: 'prop-2' } });
    const missingVisit = await applyTechIrrigationCaptureToPrefs({
      trx,
      customerId: 'cust-1',
      serviceId: null,
      checks: { irrigation_run_minutes: 20, irrigation_system_type: ['spray'] },
    });
    expect(missingVisit).toMatchObject({ ok: false, status: 400 });

    visitMatchesPrimaryHomeForTechAccess.mockResolvedValueOnce(false);
    const secondary = await applyTechIrrigationCaptureToPrefs({
      trx,
      customerId: 'cust-1',
      serviceId: 'svc-2',
      checks: { irrigation_run_minutes: 20, irrigation_system_type: ['spray'] },
    });
    expect(secondary).toMatchObject({ ok: false, status: 409 });
    expect(trx._update).not.toHaveBeenCalled();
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
