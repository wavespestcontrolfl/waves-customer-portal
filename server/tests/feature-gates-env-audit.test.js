const { auditGateEnv, knownGateCatalog } = require('../config/feature-gates');

describe('auditGateEnv', () => {
  test('reports zero issues for valid strict, loose, mode, and external-module gates', () => {
    const res = auditGateEnv({
      NODE_ENV: 'production',
      GATE_TWILIO_SMS: 'true',
      GATE_SMS_PROMPT_B1: '1',
      GATE_TRUCK_CLOCK_IN: 'start',
      GATE_ALERT_CATALOG: 'watch',
      GATE_ONETIME_PLAN_OFFER: 'live',
      GATE_REVIEW_AUTO_REPLY: 'auto',
      GATE_VISIT_ACCESS_FLAGS: 'on',
      GATE_SCHEDULING_CAPACITY: 'plan',
      GATE_UNIFIED_CARD_ADD_TRIGGER: 'shadow',
      GATE_SMS_HOUSEHOLD_AUTO_LINK: 'shadow',
      GATE_CHECK_DEPOSIT_RECEIPTS: 'shadow',
      GATE_CALL_CRM_ADDRESS_LINK: 'shadow',
      GATE_SMS_30007_LINK_FALLBACK: 'shadow',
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

  test('flags strict boolean gates set to loose aliases, uppercase, or padded whitespace', () => {
    const catalog = knownGateCatalog();
    expect(catalog.get('GATE_TWILIO_SMS')).toMatchObject({ boolean: true, reader: 'strict' });
    expect(catalog.get('GATE_CALL_LIVE_COPILOT_ACTIONS')).toMatchObject({ boolean: true, reader: 'strict' });
    expect(catalog.get('GATE_SMS_PROMPT_B1')).toMatchObject({ boolean: true, reader: 'loose' });

    const res = auditGateEnv({
      GATE_TWILIO_SMS: '1',
      GATE_CALL_LIVE_COPILOT_ACTIONS: 'TRUE',
      GATE_CRON_JOBS: ' true ',
      GATE_SMS_PROMPT_B1: 'ON',
    });
    expect(res).toEqual({
      unknown: [],
      blank: [],
      invalid: [
        'GATE_CALL_LIVE_COPILOT_ACTIONS=TRUE',
        'GATE_CRON_JOBS= true ',
        'GATE_TWILIO_SMS=1',
      ],
    });
  });

  test('flags mode-only gates set to invalid or wrong-case values like GATE_TRUCK_CLOCK_IN=true', () => {
    const res = auditGateEnv({
      GATE_TRUCK_CLOCK_IN: 'true',
      GATE_ALERT_CATALOG: 'true',
      GATE_ONETIME_PLAN_OFFER: 'Live',
      GATE_UNIFIED_CARD_ADD_TRIGGER: 'true',
      GATE_CHECK_DEPOSIT_RECEIPTS: 'live',
      GATE_SMS_HOUSEHOLD_AUTO_LINK: 'maybe',
    });
    expect(res).toEqual({
      unknown: [],
      blank: [],
      invalid: [
        'GATE_ALERT_CATALOG=true',
        'GATE_CHECK_DEPOSIT_RECEIPTS=live',
        'GATE_ONETIME_PLAN_OFFER=Live',
        'GATE_SMS_HOUSEHOLD_AUTO_LINK=maybe',
        'GATE_TRUCK_CLOCK_IN=true',
        'GATE_UNIFIED_CARD_ADD_TRIGGER=true',
      ],
    });
  });

  test('validates the shadow, live and version-number gates by what each reader accepts', () => {
    const shadowOnly = ['GATE_AUTO_DISPATCH_MULTIDAY_SOLVER', 'GATE_RECURRING_BIRTH_CORRIDOR', 'GATE_ALERT_CLEAR_AGENT', 'GATE_PHOTO_PRIVACY'];
    const shadowOrTrue = ['GATE_SMS_UNANSWERED_REPLY', 'GATE_PROMISE_RECORD_EVIDENCE', 'GATE_PREPAY_MINT_PRICE_HOLD'];
    const invalid = (name, value) => auditGateEnv({ [name]: value }).invalid;
    for (const name of [...shadowOnly, ...shadowOrTrue, 'GATE_SERVICE_LINE_MAP']) {
      for (const ok of ['shadow', 'off', 'false']) expect(invalid(name, ok)).toEqual([]);
      expect(invalid(name, 'maybe')).toEqual([`${name}=maybe`]);
    }
    for (const name of shadowOnly) for (const bad of ['true', 'live']) expect(invalid(name, bad)).toEqual([`${name}=${bad}`]);
    for (const name of shadowOrTrue) {
      expect(invalid(name, 'true')).toEqual([]);
      expect(invalid(name, 'live')).toEqual([`${name}=live`]);
    }
    expect(invalid('GATE_SERVICE_LINE_MAP', 'live')).toEqual([]);
    expect(invalid('GATE_SERVICE_LINE_MAP', 'true')).toEqual(['GATE_SERVICE_LINE_MAP=true']);
    // These two readers compare the raw string, so a capital letter reads as off.
    for (const name of ['GATE_ALERT_CLEAR_AGENT', 'GATE_SMS_UNANSWERED_REPLY']) expect(invalid(name, 'Shadow')).toEqual([`${name}=Shadow`]);
    for (const ok of ['161', '7']) expect(invalid('GATE_SMS_VOICE_PROFILE_PIN', ok)).toEqual([]);
    for (const bad of ['0', '-3', '5.5', 'v161', 'true', '1234567890']) {
      expect(invalid('GATE_SMS_VOICE_PROFILE_PIN', bad)).toEqual([`GATE_SMS_VOICE_PROFILE_PIN=${bad}`]);
    }
  });

  test('flags loose boolean gates with garbage values while accepting extraKnownGates', () => {
    const res = auditGateEnv(
      {
        GATE_SMS_PROMPT_B1: 'maybe',
        GATE_CUSTOM_EXTRA_TEST: 'true',
      },
      ['GATE_CUSTOM_EXTRA_TEST'],
    );
    expect(res).toEqual({
      unknown: [],
      blank: [],
      invalid: ['GATE_SMS_PROMPT_B1=maybe'],
    });
  });

  test('GATE_NAMED_COMPETITOR_AUTOPUBLISH fails closed when unset or anything other than true', () => {
    const prior = process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH;
    const load = () => {
      let mod;
      jest.isolateModules(() => { mod = require('../config/feature-gates'); });
      return mod.isEnabled('namedCompetitorAutopublish');
    };
    try {
      for (const bad of [undefined, '', 'false', '1', 'TRUE']) {
        if (bad === undefined) delete process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH;
        else process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH = bad;
        expect(load()).toBe(false);
      }
      process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH = 'true';
      expect(load()).toBe(true);
    } finally {
      if (prior === undefined) delete process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH;
      else process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH = prior;
    }
  });

  test('GATE_NAMED_COMPETITOR_AUTOPUBLISH reads env live after module load so disabling stops it without reload', () => {
    const prior = process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH;
    try {
      process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH = 'true';
      let mod;
      jest.isolateModules(() => { mod = require('../config/feature-gates'); });
      expect(mod.isEnabled('namedCompetitorAutopublish')).toBe(true);
      process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH = 'false';
      expect(mod.isEnabled('namedCompetitorAutopublish')).toBe(false);
      delete process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH;
      expect(mod.isEnabled('namedCompetitorAutopublish')).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH;
      else process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH = prior;
    }
  });
});
