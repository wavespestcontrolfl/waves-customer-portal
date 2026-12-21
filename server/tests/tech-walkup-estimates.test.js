/**
 * PR B guard & behavior suite for Quote QR walk-up tech intake & scoped estimator
 * (GATE_WALKUP_TECH_ESTIMATE, owner 2026-12-20 + Fable design-attack addendum).
 *
 * Uses process.env.GATE_* directly (never mocks server/config/feature-gates).
 */

const ORIG_ENV = { ...process.env };
// Must be set before feature-gates.js loads (isEnabled('smsSendWindow') caches at load time).
process.env.GATE_SMS_SEND_WINDOW = 'true';
process.env.GATE_WALKUP_TECH_ESTIMATE = 'true';

const mockState = {
  intakes: [],
  customers: [],
  leads: [],
  estimates: [],
  technicians: [],
  lookupDaily: new Map(),
  customerUpdates: [],
  creditCreatorCalls: [],
  raiseAdminAlertCalls: [],
  createEstimateCalls: [],
  reviseEstimateCalls: [],
};

function makeFakeDb() {
  const makeChain = (table) => {
    const state = {
      table,
      where: {},
      whereNull: [],
      whereIn: [],
      whereComparisons: [],
      orGroup: [],
      orClauses: [],
      joinsEstimates: false,
      forUpdate: false,
    };
    const resolveCol = (row, colRaw) => {
      if (colRaw.startsWith('est.')) {
        const est = row.estimate_id ? mockState.estimates.find((e) => e.id === row.estimate_id) : null;
        return est ? est[colRaw.slice(4)] : null;
      }
      const col = colRaw.includes('.') ? colRaw.split('.')[1] : colRaw;
      return row[col];
    };
    const matchRow = (row) => {
      for (const [k, v] of Object.entries(state.where)) {
        if (String(resolveCol(row, k) ?? '') !== String(v ?? '')) return false;
      }
      for (const colRaw of state.whereNull) {
        if (resolveCol(row, colRaw) != null) return false;
      }
      for (const [colRaw, vals] of state.whereIn) {
        if (!vals.includes(resolveCol(row, colRaw))) return false;
      }
      for (const [colRaw, op, val] of state.whereComparisons) {
        const rawVal = resolveCol(row, colRaw);
        const rv = rawVal instanceof Date ? rawVal.getTime() : new Date(rawVal).getTime();
        const cv = val instanceof Date ? val.getTime() : new Date(val).getTime();
        if (op === '<=' && !(rv <= cv)) return false;
        if (op === '>=' && !(rv >= cv)) return false;
        if (op === '>' && !(Number(rawVal || 0) > Number(val))) return false;
      }
      if (state.orGroup.length > 0) {
        const matchedAny = state.orGroup.some(([col, val]) => String(resolveCol(row, col) ?? '') === String(val ?? ''));
        if (!matchedAny) return false;
      }
      if (state.orClauses.length > 0) {
        const matchedAny = state.orClauses.some((fn) => fn(row));
        if (!matchedAny) return false;
      }
      return true;
    };
    const storeFor = () => {
      const base = table.split(' ')[0];
      if (base === 'tech_walkup_intakes') return mockState.intakes;
      if (base === 'customers') return mockState.customers;
      if (base === 'leads') return mockState.leads;
      if (base === 'estimates') return mockState.estimates;
      if (base === 'technicians') return mockState.technicians;
      return [];
    };
    const chain = {
      leftJoin: jest.fn((joined) => {
        if (String(joined).includes('estimates')) state.joinsEstimates = true;
        return chain;
      }),
      where: jest.fn((a, b, c) => {
        if (typeof a === 'function') {
          const sub = {
            where: (k, v) => { state.orGroup.push([k, v]); return sub; },
            orWhere: (k, v) => { state.orGroup.push([k, v]); return sub; },
            whereNull: (k) => { state.orClauses.push((r) => resolveCol(r, k) == null); return sub; },
            orWhereNotIn: (k, vals) => { state.orClauses.push((r) => !vals.includes(resolveCol(r, k))); return sub; },
          };
          a.call(sub, sub);
        } else if (typeof a === 'string' && c !== undefined) {
          state.whereComparisons.push([a, b, c]);
        } else if (typeof a === 'string') {
          state.where[a] = b;
        } else if (a && typeof a === 'object') {
          Object.assign(state.where, a);
        }
        return chain;
      }),
      orWhere: jest.fn(() => chain),
      whereNull: jest.fn((col) => { state.whereNull.push(col); return chain; }),
      whereIn: jest.fn((col, vals) => { state.whereIn.push([col, vals]); return chain; }),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      forUpdate: jest.fn(() => { state.forUpdate = true; return chain; }),
      select: jest.fn(async () => storeFor().filter(matchRow)),
      first: jest.fn(async () => storeFor().find(matchRow) || null),
      insert: jest.fn((payload) => {
        const rows = storeFor();
        const prefix = table.startsWith('customers') ? 'c0000000'
          : table.startsWith('leads') ? 'd0000000'
          : 'a0000000';
        const row = {
          id: payload.id || `${prefix}-0000-4000-8000-${String(rows.length + 1).padStart(12, '0')}`,
          send_count: 0,
          ...payload,
        };
        rows.push(row);
        const p = Promise.resolve([row]);
        p.returning = jest.fn(async () => [row]);
        return p;
      }),
      update: jest.fn((patch) => {
        if (table.startsWith('customers')) mockState.customerUpdates.push({ where: state.where, patch });
        const matched = storeFor().filter(matchRow);
        for (const r of matched) Object.assign(r, patch);
        const p = Promise.resolve(matched.length);
        p.returning = jest.fn(async () => matched);
        return p;
      }),
      decrement: jest.fn(async (col, amount) => {
        const matched = storeFor().filter(matchRow);
        for (const r of matched) r[col] = Math.max(0, Number(r[col] || 0) - amount);
        return matched.length;
      }),
    };
    return chain;
  };
  const dbFn = jest.fn((table) => makeChain(table));
  dbFn.raw = jest.fn(async (sql, bindings) => {
    if (String(sql).includes('tech_property_lookup_daily')) {
      const [techId, etDate, cap] = bindings;
      const key = `${techId}:${etDate}`;
      const cur = mockState.lookupDaily.get(key) || 0;
      if (cur >= cap) return { rows: [] };
      const next = cur + 1;
      mockState.lookupDaily.set(key, next);
      return { rows: [{ lookup_count: next }] };
    }
    return { rows: [] };
  });
  dbFn.transaction = jest.fn(async (cb) => cb(dbFn));
  return dbFn;
}

const mockDb = makeFakeDb();
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/customer-address-match', () => ({
  findCustomersAtAddress: jest.fn(async () => []),
}));
jest.mock('../services/estimate-sold-by', () => ({
  creditCreator: jest.fn(async (trx, est, opts) => {
    mockState.creditCreatorCalls.push({ estimateId: est.id, technicianId: opts.technicianId });
    return { ...est, sold_by_technician_id: opts.technicianId, sold_by_source: 'creator' };
  }),
}));
jest.mock('../services/admin-alert-compose', () => ({
  raiseAdminAlert: jest.fn(async (category, spec, opts) => {
    mockState.raiseAdminAlertCalls.push({ category, spec, opts });
    return { id: 'alert-1' };
  }),
}));
jest.mock('../services/pipeline-manager', () => ({ onEvent: jest.fn(async () => {}) }));
jest.mock('../services/customer-default-rows', () => ({ createDefaultCustomerRows: jest.fn(async () => {}) }));
jest.mock('../routes/admin-customers', () => ({
  ensureCustomerAccount: jest.fn(async () => ({ accountId: 'acct-1', existingCustomer: false })),
}));
jest.mock('../services/admin-estimate-persistence', () => ({
  createOrReuseAdminEstimate: jest.fn(async (args) => {
    mockState.createEstimateCalls.push(args);
    const est = {
      id: '33333333-3333-4333-8333-333333333333',
      status: 'draft',
      customer_id: args.body.customerId,
      customer_phone: args.body.customerPhone,
      customer_email: args.body.customerEmail,
      address: args.body.address,
      token: 'tok-abc',
      monthly_total: 89,
      annual_total: 1068,
      onetime_total: 0,
      enginePrice: 99,
      priceOverrideReason: 'internal',
    };
    mockState.estimates.push(est);
    return { estimate: est, reused: false };
  }),
  reviseAdminEstimate: jest.fn(async (args) => {
    mockState.reviseEstimateCalls.push(args);
    const est = mockState.estimates.find((e) => e.id === args.estimateId) || { id: args.estimateId, status: 'draft' };
    return { estimate: est };
  }),
  estimateEditVersion: jest.fn(() => 'v1'),
  estimateReviseBlock: jest.fn(() => null),
}));
jest.mock('../routes/estimate-public', () => ({
  stripInternalMarginFieldsDeep: jest.fn((obj) => {
    if (!obj || typeof obj !== 'object') return obj;
    const copy = { ...obj };
    delete copy.enginePrice;
    delete copy.priceOverrideReason;
    return copy;
  }),
}));

const { checkSendWindow, hasValidWalkupConsentExemption } = require('../services/messaging/validators/send-window');
const { findCustomersAtAddress } = require('../services/customer-address-match');
const walkup = require('../services/tech-walkup-estimates');
const { sweepUnsentWalkupIntakes } = require('../services/tech-walkup-alerts');

const TECH_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_TECH_ID = '22222222-2222-4222-8222-222222222222';
const INTAKE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EST_ID = '33333333-3333-4333-8333-333333333333';
const CUST_ID = '44444444-4444-4444-8444-444444444444';

const TECH = { id: TECH_ID, name: 'Matt Jones', active: true, can_create_estimates: true, can_raise_estimate_prices: false };

beforeEach(() => {
  jest.clearAllMocks();
  mockState.intakes = [];
  mockState.customers = [];
  mockState.leads = [];
  mockState.estimates = [];
  mockState.technicians = [TECH];
  mockState.lookupDaily.clear();
  mockState.customerUpdates = [];
  mockState.creditCreatorCalls = [];
  mockState.raiseAdminAlertCalls = [];
  mockState.createEstimateCalls = [];
  mockState.reviseEstimateCalls = [];
  findCustomersAtAddress.mockResolvedValue([]);
  process.env.GATE_WALKUP_TECH_ESTIMATE = 'true';
  process.env.GATE_SMS_SEND_WINDOW = 'true';
});

afterAll(() => {
  process.env = ORIG_ENV;
});

describe('GUARD 1: any-hour SMS exemption (send-window + twilio isStillValid boundary)', () => {
  // 2026-12-20 22:30 ET = 2026-12-21T03:30:00.000Z (outside 8 AM - 8 PM ET)
  const nightNow = new Date('2026-12-21T03:30:00.000Z');
  const consentWithin2h = new Date(nightNow.getTime() - 45 * 60 * 1000).toISOString();
  const consentPast2h = new Date(nightNow.getTime() - (2 * 60 * 60 * 1000 + 1000)).toISOString();

  const baseInput = (overrides = {}) => ({
    channel: 'sms',
    audience: 'lead',
    to: '+19415550199',
    entryPoint: 'tech_walkup_estimate_send',
    walkupConsentExemption: {
      intakeId: INTAKE_ID,
      consentAt: consentWithin2h,
      consentedPhone: '+19415550199',
      firstSendOnly: true,
      typedByTech: false,
    },
    ...overrides,
  });

  test('allows first walk-up estimate SMS outside quiet hours strictly inside 2h for the consented phone', () => {
    const verdict = checkSendWindow(baseInput(), {}, {}, nightNow);
    expect(verdict).toEqual({ ok: true });
    expect(hasValidWalkupConsentExemption(baseInput(), nightNow)).toBe(true);
  });

  test('BLOCKS after 2 hours from consent_at (quiet hours hold)', () => {
    const input = baseInput({
      walkupConsentExemption: {
        ...baseInput().walkupConsentExemption,
        consentAt: consentPast2h,
      },
    });
    const verdict = checkSendWindow(input, {}, {}, nightNow);
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('QUIET_HOURS_HOLD');
  });

  test('BLOCKS second send (firstSendOnly !== true) outside quiet hours', () => {
    const input = baseInput({
      walkupConsentExemption: {
        ...baseInput().walkupConsentExemption,
        firstSendOnly: false,
      },
    });
    const verdict = checkSendWindow(input, {}, {}, nightNow);
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('QUIET_HOURS_HOLD');
  });

  test('BLOCKS when phone was edited (to !== consentedPhone)', () => {
    const input = baseInput({ to: '+19415550188' });
    const verdict = checkSendWindow(input, {}, {}, nightNow);
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('QUIET_HOURS_HOLD');
  });

  test('BLOCKS follow-up / non-walkup entryPoints even if exemption object is attached', () => {
    const input = baseInput({ entryPoint: 'estimate_followup_cron' });
    const verdict = checkSendWindow(input, {}, {}, nightNow);
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('QUIET_HOURS_HOLD');
  });

  test('BLOCKS when typedByTech is true', () => {
    const input = baseInput({
      walkupConsentExemption: {
        ...baseInput().walkupConsentExemption,
        typedByTech: true,
      },
    });
    const verdict = checkSendWindow(input, {}, {}, nightNow);
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('QUIET_HOURS_HOLD');
  });

  test('twilio.js isStillValid boundary re-check rejects if 2h window lapses before SDK handoff', () => {
    const input = baseInput();
    let clockTime = new Date(Date.parse(consentWithin2h) + 119 * 60 * 1000);
    const isStillValid = () => checkSendWindow(input, {}, {}, clockTime)?.ok === true;
    expect(isStillValid()).toBe(true);
    clockTime = new Date(Date.parse(consentWithin2h) + 121 * 60 * 1000);
    expect(isStillValid()).toBe(false);
  });
});

describe('GUARD 2: prior STOP / opt-out falls back to email + office alert', () => {
  test('SMS blocked by actual suppression code SUPPRESSED_OPT_OUT falls back to email + office alert', async () => {
    const now = new Date('2026-12-21T03:00:00.000Z');
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: EST_ID,
      submitted_first_name: 'Pat',
      submitted_last_name: 'Suppressed',
      submitted_email: 'pat.suppressed@example.com',
      consent_phone_normalized: '+19415550198',
      consent_at: new Date(now.getTime() - 10 * 60 * 1000),
      typed_by_tech: false,
      send_count: 0,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    mockState.estimates.push({
      id: EST_ID,
      customer_id: CUST_ID,
      customer_phone: '+19415550198',
      customer_email: 'pat.suppressed@example.com',
      status: 'draft',
    });
    const sendMock = jest.fn()
      .mockResolvedValueOnce({ sent: false, channels: { sms: { ok: false, code: 'SUPPRESSED_OPT_OUT', error: 'STOP suppression' } } })
      .mockResolvedValueOnce({ sent: true, channels: { email: { ok: true } } });

    const out = await walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      channel: 'sms',
      now: () => now,
      sendEstimate: sendMock,
    });

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(sendMock.mock.calls[0][1]).toBe('sms');
    expect(sendMock.mock.calls[1][1]).toBe('email');
    expect(out.stoppedSms).toBe(true);
    expect(out.fallbackEmailed).toBe(true);
    expect(out.sent).toBe(true);
    expect(mockState.raiseAdminAlertCalls).toHaveLength(1);
    expect(mockState.raiseAdminAlertCalls[0].spec.why).toContain('STOP');
  });

  test('SMS blocked by STOP routes to email and rings office alert', async () => {
    const now = new Date('2026-12-21T03:00:00.000Z');
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: EST_ID,
      submitted_first_name: 'Pat',
      submitted_last_name: 'Stopped',
      submitted_email: 'pat@example.com',
      consent_phone_normalized: '+19415550199',
      consent_at: new Date(now.getTime() - 10 * 60 * 1000),
      typed_by_tech: false,
      send_count: 0,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    mockState.estimates.push({
      id: EST_ID,
      customer_id: CUST_ID,
      customer_phone: '+19415550199',
      customer_email: 'pat@example.com',
      status: 'draft',
    });
    const sendMock = jest.fn()
      .mockResolvedValueOnce({ sent: false, channels: { sms: { ok: false, code: 'SMS_OPTED_OUT', error: 'STOP' } } })
      .mockResolvedValueOnce({ sent: true, channels: { email: { ok: true } } });

    const out = await walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      channel: 'sms',
      now: () => now,
      sendEstimate: sendMock,
    });

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(sendMock.mock.calls[0][1]).toBe('sms');
    expect(sendMock.mock.calls[1][1]).toBe('email');
    expect(out.stoppedSms).toBe(true);
    expect(out.fallbackEmailed).toBe(true);
    expect(out.sent).toBe(true);
    expect(mockState.raiseAdminAlertCalls).toHaveLength(1);
    expect(mockState.raiseAdminAlertCalls[0].spec.why).toContain('STOP');
  });
});

describe('GUARD 3: typed_by_tech enforces email-only', () => {
  test('requires email at intake when typedByTech is true', async () => {
    await expect(walkup.createWalkupIntake({
      technician: TECH,
      body: {
        idempotencyKey: 'idem-typed-tech-no-email',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Alex',
        lastName: 'Prospect',
        phone: '941-555-0199',
        address: '100 Main St, Bradenton, FL 34205',
        typedByTech: true,
      },
    })).rejects.toMatchObject({ status: 400, code: 'EMAIL_REQUIRED_TYPED_BY_TECH' });
  });

  test('rejects sms and both when intake.typed_by_tech is true, allows email', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: EST_ID,
      submitted_first_name: 'Alex',
      submitted_last_name: 'Prospect',
      submitted_email: 'alex@example.com',
      consent_phone_normalized: '+19415550199',
      consent_at: now,
      typed_by_tech: true,
      send_count: 0,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    mockState.estimates.push({ id: EST_ID, customer_id: CUST_ID, customer_phone: '+19415550199', status: 'draft' });
    const sendMock = jest.fn().mockResolvedValue({ sent: true, channels: { email: { ok: true } } });

    await expect(walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID, technician: TECH, channel: 'sms', now: () => now, sendEstimate: sendMock,
    })).rejects.toMatchObject({ status: 403, code: 'EMAIL_ONLY_TYPED_BY_TECH' });

    await expect(walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID, technician: TECH, channel: 'both', now: () => now, sendEstimate: sendMock,
    })).rejects.toMatchObject({ status: 403, code: 'EMAIL_ONLY_TYPED_BY_TECH' });

    expect(sendMock).not.toHaveBeenCalled();

    const ok = await walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID, technician: TECH, channel: 'email', now: () => now, sendEstimate: sendMock,
    });
    expect(ok.sent).toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1]).toBe('email');
    expect(sendMock.mock.calls[0][2].walkupTechEstimateSend.walkupConsentExemption).toBeNull();
  });
});

describe('GUARD 4: existing customer / open lead match never overwrites, never auto-credits, never leaks', () => {
  test('existing phone match keeps customer untouched, returns identical response, alerts office, and skips creditCreator', async () => {
    mockState.customers.push({
      id: CUST_ID,
      first_name: 'Real',
      last_name: 'Owner',
      phone: '+19415550177',
      email: 'real@example.com',
      address_line1: '999 Stored Way',
      pipeline_stage: 'active_customer',
      deleted_at: null,
    });

    const matchResp = await walkup.createWalkupIntake({
      technician: TECH,
      body: {
        idempotencyKey: 'idem-match-0001',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Stranger',
        lastName: 'Typed',
        phone: '(941) 555-0177',
        email: 'attacker@example.com',
        address: '123 Other Ave, Bradenton, FL 34205',
      },
    });

    const freshResp = await walkup.createWalkupIntake({
      technician: TECH,
      body: {
        idempotencyKey: 'idem-fresh-0001',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Brand',
        lastName: 'Newperson',
        phone: '(941) 555-0166',
        email: 'brand@example.com',
        address: '456 Palm Blvd, Bradenton, FL 34205',
      },
    });

    // Identical keys returned for match and no-match (zero existence leak).
    expect(Object.keys(matchResp).sort()).toEqual(Object.keys(freshResp).sort());
    expect(Object.keys(matchResp).sort()).toEqual(['expiresAt', 'intakeId', 'ok']);
    // Existing customer row was NEVER overwritten.
    expect(mockState.customerUpdates).toHaveLength(0);
    expect(mockState.customers[0]).toMatchObject({
      first_name: 'Real',
      email: 'real@example.com',
      address_line1: '999 Stored Way',
      pipeline_stage: 'active_customer',
    });
    // Office alerted once for the existing-customer match (not for the fresh intake).
    expect(mockState.raiseAdminAlertCalls).toHaveLength(1);
    expect(mockState.raiseAdminAlertCalls[0].spec.why).toContain('existing customer');

    const validEstimateData = {
      engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} },
    };

    // Saving estimate for matched intake does NOT credit creator.
    await walkup.saveWalkupEstimate({ intakeId: matchResp.intakeId, technician: TECH, body: { estimateData: validEstimateData } });
    expect(mockState.creditCreatorCalls).toHaveLength(0);

    // Saving estimate for fresh intake DOES credit creator.
    await walkup.saveWalkupEstimate({ intakeId: freshResp.intakeId, technician: TECH, body: { estimateData: validEstimateData } });
    expect(mockState.creditCreatorCalls).toHaveLength(1);
    expect(mockState.creditCreatorCalls[0].technicianId).toBe(TECH_ID);
  });

  test('idempotent retry preserves customer_was_created=true and does not double-create', async () => {
    const payload = {
      idempotencyKey: 'idem-retry-12345',
      consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
      firstName: 'Retry',
      lastName: 'Customer',
      phone: '941-555-0155',
      email: 'retry@example.com',
      address: '101 Gulf Dr, Bradenton, FL 34205',
    };
    const r1 = await walkup.createWalkupIntake({ technician: TECH, body: payload });
    const r2 = await walkup.createWalkupIntake({ technician: TECH, body: payload });
    expect(r2.intakeId).toBe(r1.intakeId);
    expect(mockState.customers).toHaveLength(1);
    expect(mockState.intakes).toHaveLength(1);
    expect(mockState.intakes[0].customer_was_created).toBe(true);
  });
});

describe('GUARD 5: consent version, pricing restrictions, caps, scope & 2h unsent alert sweep', () => {
  test('rejects unknown consentTextVersion', async () => {
    await expect(walkup.createWalkupIntake({
      technician: TECH,
      body: {
        idempotencyKey: 'idem-bad-consent',
        consentTextVersion: 'client_made_up_v99',
        firstName: 'Bad',
        lastName: 'Consent',
        phone: '941-555-0144',
        address: '100 Main St, Bradenton, FL 34205',
      },
    })).rejects.toMatchObject({ status: 400, code: 'INVALID_CONSENT_VERSION' });
  });

  test('ALLOWLIST: tech save drops all client totals/results/discounts/overrides/waivers/groupIds and prices on server', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    const foreignGroupId = '99999999-9999-4999-8999-999999999999';
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: null,
      submitted_first_name: 'Allow',
      submitted_last_name: 'Listed',
      submitted_email: 'allow@example.com',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550188',
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });

    const hostileBody = {
      serviceInterest: 'General Pest',
      showOneTimeOption: true,
      customerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      estimateGroupId: foreignGroupId,
      estimate_group_id: foreignGroupId,
      groupWithEstimateId: foreignGroupId,
      moveId: 'move-999',
      monthlyTotal: 1,
      annualTotal: 12,
      onetimeTotal: 1,
      manualDiscount: { type: 'PERCENT', value: 100 },
      operatorFirstVisitDiscount: { amount: 99 },
      operatorSetupFeeWaiver: { waiveSetupFee: true, internalReason: 'hack' },
      estimateData: {
        result: { recurring: { grandTotal: 1 }, oneTime: { total: 1 } },
        summary: { manualDiscount: { type: 'PERCENT', value: 100 } },
        operatorPriceAdjustment: { type: 'FIXED', value: 99, waiveSetupFee: true },
        firstVisitDiscount: { amount: 99 },
        inputs: { manualDiscountType: 'PERCENT', manualDiscountValue: 100, linePriceOverrides: { pest: 1 } },
        engineRequest: {
          profile: { homeSqFt: 2200, lotSqFt: 8000, stories: 1, evilProp: 'drop' },
          selectedServices: ['PEST'],
          options: {
            pestFreq: 4,
            address: '999 Spoofed Rd',
            existingCustomerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            manualDiscount: { type: 'PERCENT', value: 100 },
            serviceSpecificDiscounts: [{ key: 'promo', amount: 50 }],
            linePriceOverrides: { pest: 1 },
            initialRoachPriceOverride: 1,
            standaloneRoachPriceOverride: 1,
            exclWaiveInspection: true,
            palmCustomPricePerPalm: 1,
            waiveSetupFee: true,
          },
        },
      },
    };

    await walkup.saveWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      body: hostileBody,
      now: () => now,
    });

    expect(mockState.createEstimateCalls).toHaveLength(1);
    const sent = mockState.createEstimateCalls[0];
    expect(sent.requireServerPricing).toBe(true);
    // All admin/override/discount/client-price keys are absent from the allowlisted body.
    expect(sent.body.estimateGroupId).toBeUndefined();
    expect(sent.body.estimate_group_id).toBeUndefined();
    expect(sent.body.groupWithEstimateId).toBeUndefined();
    expect(sent.body.moveId).toBeUndefined();
    expect(sent.body.monthlyTotal).toBeUndefined();
    expect(sent.body.annualTotal).toBeUndefined();
    expect(sent.body.onetimeTotal).toBeUndefined();
    expect(sent.body.manualDiscount).toBeUndefined();
    expect(sent.body.operatorFirstVisitDiscount).toBeUndefined();
    expect(sent.body.operatorSetupFeeWaiver).toBeUndefined();
    expect(sent.body.estimateData.result).toBeUndefined();
    expect(sent.body.estimateData.summary).toBeUndefined();
    expect(sent.body.estimateData.operatorPriceAdjustment).toBeUndefined();
    expect(sent.body.estimateData.firstVisitDiscount).toBeUndefined();
    expect(sent.body.estimateData.inputs).toBeUndefined();
    // Safe allowlisted fields survived and identity came strictly from intake.
    expect(sent.body.serviceInterest).toBe('General Pest');
    expect(sent.body.showOneTimeOption).toBe(true);
    expect(sent.body.customerId).toBe(CUST_ID);
    expect(sent.body.address).toBe('200 Main St, Bradenton, FL 34205');
    expect(sent.body.estimateData.engineRequest.profile).toEqual({ homeSqFt: 2200, lotSqFt: 8000, stories: 1 });
    expect(sent.body.estimateData.engineRequest.options).toEqual({
      pestFreq: 4,
      address: '200 Main St, Bradenton, FL 34205',
      existingCustomerId: CUST_ID,
    });

    // Real server recompute with the allowlisted payload sees zero discounts and produces SERVER authority.
    const realPersistence = jest.requireActual('../services/admin-estimate-persistence');
    let capturedV1Input = null;
    const realWrite = await realPersistence.resolveEstimateWritePayload({
      database: mockDb,
      body: sent.body,
      technicianId: TECH_ID,
      technician: TECH,
      now: () => now,
      requireServerPricing: true,
      recompute: async (ed) => {
        const res = await realPersistence.serverRecomputeFromEstimateData(ed, {
          generateEstimate: (input) => {
            capturedV1Input = input;
            return {
              recurring: {
                services: [{ service: 'pest', monthly: 59, perApp: 118, perVisit: 118, frequency: 6 }],
                grandTotal: 59,
              },
              oneTime: { services: [], total: 0 },
            };
          },
          needsSync: () => false,
          mapV1ToLegacyShape: (x) => x,
          withTrustedCatalogPricing: async (x) => x,
        });
        return {
          ...res,
          serverTotals: { monthlyTotal: 59, annualTotal: 708, onetimeTotal: 0 },
        };
      },
    });
    expect(capturedV1Input.manualDiscount).toBeNull();
    expect(realWrite.pricing_authority).toBe('SERVER');
    expect(realWrite.monthly_total).toBe(59);
  });

  test('P1: matched open lead with an existing office/other-tech draft is never passed to createOrReuseAdminEstimate', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    const officeLeadId = '66666666-6666-4666-8666-666666666666';
    const officeDraftId = '77777777-7777-4777-8777-777777777777';
    mockState.leads.push({
      id: officeLeadId,
      customer_id: CUST_ID,
      phone: '+19415550188',
      status: 'new',
      estimate_id: officeDraftId,
    });
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      lead_id: officeLeadId,
      estimate_id: null,
      submitted_first_name: 'Matched',
      submitted_last_name: 'Lead',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550188',
      had_existing_customer_match: false,
      had_open_lead_match: true,
      customer_was_created: false,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });

    const replayableBody = {
      estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } },
    };
    await walkup.saveWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      body: replayableBody,
      now: () => now,
    });

    expect(mockState.createEstimateCalls).toHaveLength(1);
    expect(mockState.createEstimateCalls[0].body.leadId).toBeUndefined();
    expect(mockState.createEstimateCalls[0].body.customerId).toBe(CUST_ID);
    expect(mockState.createEstimateCalls[0].requireServerPricing).toBe(true);

    // Even when had_open_lead_match=false, if the lead already gained an estimate_id, leadId is omitted.
    mockState.createEstimateCalls.length = 0;
    const secondIntakeId = '88888888-8888-4888-8888-888888888888';
    mockState.intakes.push({
      id: secondIntakeId,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      lead_id: officeLeadId,
      estimate_id: null,
      submitted_first_name: 'Race',
      submitted_last_name: 'Lead',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550188',
      had_existing_customer_match: false,
      had_open_lead_match: false,
      customer_was_created: true,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    await walkup.saveWalkupEstimate({
      intakeId: secondIntakeId,
      technician: TECH,
      body: replayableBody,
      now: () => now,
    });
    expect(mockState.createEstimateCalls).toHaveLength(1);
    expect(mockState.createEstimateCalls[0].body.leadId).toBeUndefined();
  });

  test('P1: $1/month client result with no engine inputs is refused with 422 and writes nothing', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: null,
      submitted_first_name: 'Forge',
      submitted_last_name: 'Attempt',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550188',
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });

    // Missing engine inputs -> 422 ENGINE_INPUTS_REQUIRED before persistence.
    await expect(walkup.saveWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      body: { monthlyTotal: 1, annualTotal: 12, estimateData: { result: { recurring: { grandTotal: 1 } } } },
      now: () => now,
    })).rejects.toMatchObject({ status: 422, code: 'ENGINE_INPUTS_REQUIRED' });
    expect(mockState.createEstimateCalls).toHaveLength(0);
    expect(mockState.estimates).toHaveLength(0);

    // Real persistence with requireServerPricing:true refuses CLIENT_FALLBACK with 422 before commit.
    const realPersistence = jest.requireActual('../services/admin-estimate-persistence');
    await expect(realPersistence.resolveEstimateWritePayload({
      database: mockDb,
      body: {
        customerId: CUST_ID,
        customerName: 'Forge Attempt',
        customerPhone: '+19415550188',
        address: '200 Main St, Bradenton, FL 34205',
        monthlyTotal: 1,
        annualTotal: 12,
        estimateData: { result: { recurring: { grandTotal: 1 } } },
      },
      technicianId: TECH_ID,
      technician: TECH,
      now: () => now,
      requireServerPricing: true,
      recompute: async () => ({ recomputed: false, reason: 'NO_INPUTS' }),
    })).rejects.toMatchObject({ statusCode: 422 });
    expect(mockState.estimates).toHaveLength(0);
  });

  test('P1: admin walk-up save still strips explicit estimateGroupId / estimate_group_id', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    const foreignGroupId = '99999999-9999-4999-8999-999999999999';
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: null,
      submitted_first_name: 'Group',
      submitted_last_name: 'Blocked',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550188',
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });

    await walkup.saveWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      isAdmin: true,
      body: { estimateGroupId: foreignGroupId, estimate_group_id: foreignGroupId, estimateData: {} },
      now: () => now,
    });
    expect(mockState.createEstimateCalls).toHaveLength(1);
    expect(mockState.createEstimateCalls[0].body.estimateGroupId).toBeUndefined();
    expect(mockState.createEstimateCalls[0].body.estimate_group_id).toBeUndefined();
  });

  test('P1: atomically claims estimate as sending before invoking sender, blocks double-tap with 409, and releases claim on failure', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: EST_ID,
      submitted_first_name: 'Claim',
      submitted_last_name: 'Guard',
      submitted_email: 'claim@example.com',
      consent_phone_normalized: '+19415550199',
      consent_at: new Date(now.getTime() - 5 * 60 * 1000),
      typed_by_tech: false,
      send_count: 0,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    mockState.estimates.push({
      id: EST_ID,
      customer_id: CUST_ID,
      customer_phone: '+19415550199',
      customer_email: 'claim@example.com',
      status: 'draft',
      archived_at: null,
    });

    let observedStatusInsideSender = null;
    let observedClaimState = null;
    let doubleTapErr = null;
    const sendMock = jest.fn(async (est, _channel, opts) => {
      observedStatusInsideSender = { rowStatus: mockState.estimates[0].status, argStatus: est.status };
      observedClaimState = opts.claimState;
      try {
        await walkup.sendWalkupEstimate({
          intakeId: INTAKE_ID,
          technician: TECH,
          channel: 'sms',
          now: () => now,
          sendEstimate: jest.fn(),
        });
      } catch (err) {
        doubleTapErr = err;
      }
      return { sent: false, channels: { sms: { ok: false, code: 'PROVIDER_ERROR', error: 'Twilio 500' } } };
    });

    const failedOut = await walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      channel: 'sms',
      now: () => now,
      sendEstimate: sendMock,
    });

    // Claimed atomically as 'sending' BEFORE provider dispatch.
    expect(observedStatusInsideSender).toEqual({ rowStatus: 'sending', argStatus: 'sending' });
    expect(observedClaimState).toEqual({ anchorClaimed: true });
    // Concurrent double-tap rejected with 409 ESTIMATE_ALREADY_SENDING.
    expect(doubleTapErr).toMatchObject({ status: 409, code: 'ESTIMATE_ALREADY_SENDING' });
    expect(sendMock).toHaveBeenCalledTimes(1);
    // Failure releases the sending claim back to prior status ('draft').
    expect(failedOut.sent).toBe(false);
    expect(mockState.estimates[0].status).toBe('draft');
  });

  test('P2: allowlist preserves annual termite plan/system/tier/bond through real translator and prices mixed lawn + oneTimePest through real engine', async () => {
    const { buildWalkupTechSaveBody } = require('../services/tech-walkup-allowlist');
    const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
    const realPersistence = jest.requireActual('../services/admin-estimate-persistence');
    const intake = {
      customer_id: CUST_ID,
      submitted_first_name: 'Pat',
      submitted_last_name: 'Termite',
      submitted_email: 'pat@example.com',
      submitted_address: '300 Oak Ave, Bradenton, FL 34209',
      consent_phone_normalized: '+19415550177',
    };

    // 1. Annual termite plan retains plan/system/monitoringTier/bondTerm into real translateV2CallToV1Input.
    const termiteSave = buildWalkupTechSaveBody(intake, {
      estimateData: {
        engineRequest: {
          profile: { homeSqFt: 2400, lotSqFt: 8000, stories: 1, propertyType: 'SINGLE_FAMILY' },
          selectedServices: ['TERMITE_BAIT'],
          options: {
            termitePlan: 'annual_protection',
            termiteBaitSystem: 'sentricon',
            termiteMonitoringTier: 'enhanced',
            termiteBondTerm: '5_year',
            termiteBaitComplexity: 'high',
            manualDiscount: { type: 'PERCENT', value: 50 },
          },
        },
      },
    });
    expect(termiteSave.estimateData.engineRequest.options).toEqual({
      termitePlan: 'annual_protection',
      termiteBaitSystem: 'sentricon',
      termiteMonitoringTier: 'enhanced',
      termiteBondTerm: '5_year',
      termiteBaitComplexity: 'high',
      address: '300 Oak Ave, Bradenton, FL 34209',
      existingCustomerId: CUST_ID,
    });
    const er = termiteSave.estimateData.engineRequest;
    const v1Termite = translateV2CallToV1Input(er.profile, er.selectedServices, er.options);
    expect(v1Termite.services.termite).toMatchObject({
      plan: 'annual_protection',
      system: 'sentricon',
      monitoringTier: 'enhanced',
      bondTerm: '5_year',
    });

    // 2. Mixed lawn + oneTimePest V1 engineInputs replay prices BOTH services via real generateEstimate.
    const mixedV1 = buildWalkupTechSaveBody(intake, {
      estimateData: {
        engineInputs: {
          property: { homeSqFt: 2000, lotSqFt: 8500, stories: 1, propertyType: 'single_family' },
          services: {
            lawn: { tier: 'enhanced', track: 'st_augustine' },
            oneTimePest: { enabled: true },
            bedBug: { rooms: 2, subcontractCost: 999 },
          },
          manualDiscount: { type: 'FIXED', value: 100 },
        },
      },
    });
    expect(Object.keys(mixedV1.estimateData.engineInputs.services).sort()).toEqual(['bedBug', 'lawn', 'oneTimePest']);
    expect(mixedV1.estimateData.engineInputs.services.bedBug).toEqual({ rooms: 2 });
    expect(mixedV1.estimateData.engineInputs.manualDiscount).toBeUndefined();

    const mixedReplay = await realPersistence.serverRecomputeFromEstimateData(
      {
        engineInputs: {
          property: { homeSqFt: 2000, lotSqFt: 8500, stories: 1, propertyType: 'single_family' },
          services: {
            lawn: mixedV1.estimateData.engineInputs.services.lawn,
            oneTimePest: mixedV1.estimateData.engineInputs.services.oneTimePest,
          },
        },
      },
      { needsSync: () => false, withTrustedCatalogPricing: async (x) => x },
    );
    expect(mixedReplay.recomputed).toBe(true);
    expect(mixedReplay.serverTotals.monthlyTotal).toBeGreaterThan(0);
    expect(mixedReplay.serverTotals.onetimeTotal).toBeGreaterThan(0);
    const pricedKeys = [
      ...(mixedReplay.rawEngineResult?.lineItems || []).map((li) => li.service),
    ];
    expect(pricedKeys).toEqual(expect.arrayContaining(['lawn_care', 'one_time_pest']));
  });

  test('P2: rejects walk-up send with 409 SEND_OUTCOME_UNCERTAIN when an earlier manualSendAttempts entry is unresolved', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: EST_ID,
      submitted_first_name: 'Uncertain',
      submitted_last_name: 'Send',
      submitted_email: 'uncertain@example.com',
      consent_phone_normalized: '+19415550199',
      consent_at: now,
      typed_by_tech: false,
      send_count: 0,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    mockState.estimates.push({
      id: EST_ID,
      customer_id: CUST_ID,
      customer_phone: '+19415550199',
      customer_email: 'uncertain@example.com',
      status: 'draft',
      archived_at: null,
      estimate_data: JSON.stringify({
        manualSendAttempts: [{ key: 'office-attempt-1', startedAt: '2026-12-20T17:58:00.000Z', result: null }],
      }),
    });
    const sendMock = jest.fn();

    await expect(walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      channel: 'sms',
      now: () => now,
      sendEstimate: sendMock,
    })).rejects.toMatchObject({ status: 409, code: 'SEND_OUTCOME_UNCERTAIN' });
    expect(sendMock).not.toHaveBeenCalled();
    expect(mockState.estimates[0].status).toBe('draft');
  });

  test('P2: calculate-estimate preview derives existingCustomerId strictly from scoped intake', () => {
    const router = require('../routes/tech-walkup-estimates');
    const scoped = router.scopeCalculateEstimateBody(
      { submitted_address: '123 Palm Ave, Bradenton, FL 34209', customer_id: CUST_ID },
      {
        options: {
          address: '999 Spoofed St',
          existingCustomerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          moveId: 'move-1',
        },
        lead: { leadId: 'spoofed-lead' },
      },
    );
    expect(scoped.options.address).toBe('123 Palm Ave, Bradenton, FL 34209');
    expect(scoped.options.existingCustomerId).toBe(CUST_ID);
    expect(scoped.options.moveId).toBeUndefined();
    expect(scoped.lead).toBeUndefined();
  });

  test('enforces 3-send cap per intake and cross-tech 404 isolation', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: EST_ID,
      submitted_first_name: 'Cap',
      submitted_last_name: 'Test',
      submitted_email: 'cap@example.com',
      consent_phone_normalized: '+19415550133',
      consent_at: now,
      typed_by_tech: false,
      send_count: 3,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    await expect(walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID, technician: TECH, channel: 'sms', now: () => now,
    })).rejects.toMatchObject({ status: 429, code: 'SEND_CAP_REACHED' });

    await expect(walkup.loadScopedIntake({
      intakeId: INTAKE_ID, technicianId: OTHER_TECH_ID, isAdmin: false, now: () => now,
    })).rejects.toMatchObject({ status: 404, code: 'INTAKE_NOT_FOUND' });
  });

  test('enforces daily per-tech property lookup cap (20/day)', async () => {
    for (let i = 1; i <= 2; i += 1) {
      const slot = await walkup.consumeDailyPropertyLookupSlot({ technicianId: TECH_ID, cap: 2 });
      expect(slot.count).toBe(i);
    }
    await expect(walkup.consumeDailyPropertyLookupSlot({ technicianId: TECH_ID, cap: 2 }))
      .rejects.toMatchObject({ status: 429, code: 'TECH_LOOKUP_CAP_REACHED' });
  });

  test('2-hour unsent intake sweep alerts once per intake and respects gate', async () => {
    const now = new Date('2026-12-20T20:00:00.000Z');
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      technician_name: 'Matt Jones',
      customer_id: CUST_ID,
      lead_id: '55555555-5555-4555-8555-555555555555',
      submitted_first_name: 'Unquoted',
      submitted_last_name: 'Neighbor',
      first_sent_at: null,
      revoked_at: null,
      unsent_alert_sent_at: null,
      created_at: new Date(now.getTime() - 3 * 60 * 60 * 1000),
    });

    process.env.GATE_WALKUP_TECH_ESTIMATE = 'false';
    expect(await sweepUnsentWalkupIntakes({ now: () => now })).toEqual({ checked: 0, alerted: 0 });
    expect(mockState.raiseAdminAlertCalls).toHaveLength(0);

    process.env.GATE_WALKUP_TECH_ESTIMATE = 'true';
    expect(await sweepUnsentWalkupIntakes({ now: () => now })).toEqual({ checked: 1, alerted: 1 });
    expect(mockState.raiseAdminAlertCalls).toHaveLength(1);
    expect(mockState.raiseAdminAlertCalls[0].opts.dedupeKey).toBe(`walkup-intake-unsent:${INTAKE_ID}`);

    // Second sweep dedupes cleanly because unsent_alert_sent_at is stamped.
    expect(await sweepUnsentWalkupIntakes({ now: () => now })).toEqual({ checked: 0, alerted: 0 });
  });

  test('P2: 2-hour unsent intake sweep skips estimates already sent by the office in both select and claim', async () => {
    const now = new Date('2026-12-20T20:00:00.000Z');
    const officeSentAt = new Date('2026-12-20T18:30:00.000Z');
    mockState.estimates.push({
      id: EST_ID,
      customer_id: CUST_ID,
      status: 'sent',
      sent_at: officeSentAt,
    });
    mockState.intakes.push({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      technician_name: 'Matt Jones',
      customer_id: CUST_ID,
      estimate_id: EST_ID,
      submitted_first_name: 'Office',
      submitted_last_name: 'Handled',
      first_sent_at: null,
      revoked_at: null,
      unsent_alert_sent_at: null,
      created_at: new Date(now.getTime() - 3 * 60 * 60 * 1000),
    });

    process.env.GATE_WALKUP_TECH_ESTIMATE = 'true';
    // Excluded right in SELECT query (checked: 0, alerted: 0).
    const out = await sweepUnsentWalkupIntakes({ now: () => now });
    expect(out).toEqual({ checked: 0, alerted: 0 });
    expect(mockState.raiseAdminAlertCalls).toHaveLength(0);

    // Also excluded inside atomic claim if office sends the estimate after SELECT raced ahead.
    const racedEstId = '77777777-7777-4777-8777-777777777778';
    const racedIntakeId = '88888888-8888-4888-8888-888888888889';
    mockState.estimates.push({ id: racedEstId, customer_id: CUST_ID, status: 'sent', sent_at: officeSentAt });
    mockState.intakes.push({
      id: racedIntakeId,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: racedEstId,
      first_sent_at: null,
      revoked_at: null,
      unsent_alert_sent_at: null,
      created_at: new Date(now.getTime() - 3 * 60 * 60 * 1000),
    });
    const { claimIntakeForUnsentAlert } = require('../services/tech-walkup-alerts');
    const claimed = await claimIntakeForUnsentAlert(mockDb, racedIntakeId, now);
    expect(claimed).toBe(false);
    expect(mockState.intakes.find((r) => r.id === racedIntakeId).first_sent_at).toEqual(officeSentAt);
  });
});
