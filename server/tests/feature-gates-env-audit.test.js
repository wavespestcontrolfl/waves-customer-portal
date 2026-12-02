const { auditGateEnv, knownGateCatalog } = require('../config/feature-gates');

describe('auditGateEnv', () => {
  test('reports zero issues for valid boolean, mode, and external-module gates', () => {
    const res = auditGateEnv({
      NODE_ENV: 'production',
      GATE_TWILIO_SMS: 'true',
      GATE_TRUCK_CLOCK_IN: 'start',
      GATE_ALERT_CATALOG: 'watch',
      GATE_ONETIME_PLAN_OFFER: 'live',
      GATE_REVIEW_AUTO_REPLY: 'auto',
      GATE_VISIT_ACCESS_FLAGS: 'on',
      GATE_SCHEDULING_CAPACITY: 'plan',
      GATE_VOICE_AI_BOOKING: 'true',
      GATE_ACCESS_CODES_CALLS_SINCE: '2026-10-24T02:06:00+00:00',
    });
    expect(res).toEqual({ unknown: [], blank: [], invalid: [] });
  });

  test('flags unknown and retired gate variables', () => {
    const res = auditGateEnv({
      GATE_NOT_A_REAL_GATE_ZZZ: 'true',
      GATE_PORTAL_GLASS: 'true',
    });
    expect(res).toEqual({
      unknown: ['GATE_NOT_A_REAL_GATE_ZZZ', 'GATE_PORTAL_GLASS'],
      blank: [],
      invalid: [],
    });
  });

  test('flags blank and whitespace-only gate values', () => {
    const res = auditGateEnv({
      GATE_TWILIO_SMS: '',
      GATE_CRON_JOBS: '   ',
    });
    expect(res).toEqual({
      unknown: [],
      blank: ['GATE_CRON_JOBS', 'GATE_TWILIO_SMS'],
      invalid: [],
    });
  });

  test('flags mode-only gates set to invalid values like GATE_TRUCK_CLOCK_IN=true', () => {
    const res = auditGateEnv({
      GATE_TRUCK_CLOCK_IN: 'true',
      GATE_ALERT_CATALOG: 'true',
      GATE_ONETIME_PLAN_OFFER: 'true',
    });
    expect(res).toEqual({
      unknown: [],
      blank: [],
      invalid: [
        'GATE_ALERT_CATALOG=true',
        'GATE_ONETIME_PLAN_OFFER=true',
        'GATE_TRUCK_CLOCK_IN=true',
      ],
    });
  });

  test('flags boolean gates with garbage values while accepting extraKnownGates', () => {
    const catalog = knownGateCatalog();
    expect(catalog.get('GATE_TWILIO_SMS').boolean).toBe(true);
    const res = auditGateEnv(
      {
        GATE_TWILIO_SMS: 'maybe',
        GATE_CUSTOM_EXTRA_TEST: 'true',
      },
      ['GATE_CUSTOM_EXTRA_TEST'],
    );
    expect(res).toEqual({
      unknown: [],
      blank: [],
      invalid: ['GATE_TWILIO_SMS=maybe'],
    });
  });
});
