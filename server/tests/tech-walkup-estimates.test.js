/**
 * PR B guard & behavior suite for Quote QR walk-up tech intake & scoped estimator
 * (GATE_WALKUP_TECH_ESTIMATE, owner 2026-12-20 + Fable design-attack addendum +
 * Carbon PR B rethink: reuse office persistence & send handlers directly).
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
  rowLocks: new Map(),
};

function acquireFakeRowLock(lockKey) {
  const prev = mockState.rowLocks.get(lockKey) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mockState.rowLocks.set(lockKey, prev.then(() => gate));
  return prev.then(() => release);
}

function makeFakeDb() {
  const buildDbHandle = (txReleases = null) => {
    const makeChain = (table) => {
      const state = {
        table,
        where: {},
        whereNull: [],
        whereIn: [],
        whereNotIn: [],
        whereComparisons: [],
        rawPredicates: [],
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
        for (const [colRaw, vals] of state.whereNotIn) {
          if (vals.includes(resolveCol(row, colRaw))) return false;
        }
        for (const [colRaw, op, val] of state.whereComparisons) {
          const rawVal = resolveCol(row, colRaw);
          const rv = rawVal instanceof Date ? rawVal.getTime() : new Date(rawVal).getTime();
          const cv = val instanceof Date ? val.getTime() : new Date(val).getTime();
          if (op === '<=' && !(rv <= cv)) return false;
          if (op === '>=' && !(rv >= cv)) return false;
          if (op === '>' && !(Number(rawVal || 0) > Number(val))) return false;
        }
        for (const fn of state.rawPredicates) {
          if (!fn(row)) return false;
        }
        if (state.orGroup.length > 0) {
          const matchedAny = state.orGroup.some((term) => (typeof term === 'function'
            ? term(row)
            : String(resolveCol(row, term[0]) ?? '') === String(term[1] ?? '')));
          if (!matchedAny) return false;
        }
        if (state.orClauses.length > 0) {
          const matchedAny = state.orClauses.some((fn) => fn(row));
          if (!matchedAny) return false;
        }
        return true;
      };
      const phonePredicate = (sql, bindings) => (r) => {
        const trimmed = String(r.phone || '').trim();
        const rowDigits = trimmed.replace(/\D/g, '');
        if (sql.includes('IN (?, ?)')) {
          const [d10, d11] = bindings.map(String);
          const okPrefix = !trimmed.startsWith('+') || trimmed.startsWith('+1');
          return okPrefix && (rowDigits === d10 || rowDigits === d11);
        }
        return rowDigits === String(bindings[0] || '');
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
        join: jest.fn(() => chain),
        innerJoin: jest.fn(() => chain),
        leftJoin: jest.fn((joined) => {
          if (String(joined).includes('estimates')) state.joinsEstimates = true;
          return chain;
        }),
        columnInfo: jest.fn(async () => ({})),
        whereNotNull: jest.fn(() => chain),
        where: jest.fn((a, b, c) => {
          if (typeof a === 'function') {
            const sub = {
              where: (k, v) => { state.orGroup.push([k, v]); return sub; },
              orWhere: (k, v) => { state.orGroup.push([k, v]); return sub; },
              whereRaw: (sql, bindings) => { state.orGroup.push(phonePredicate(sql, bindings)); return sub; },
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
        andWhere: jest.fn((...args) => chain.where(...args)),
        whereNull: jest.fn((col) => { state.whereNull.push(col); return chain; }),
        whereIn: jest.fn((col, vals) => { state.whereIn.push([col, vals]); return chain; }),
        whereNotIn: jest.fn((col, vals) => { state.whereNotIn.push([col, vals]); return chain; }),
        whereRaw: jest.fn((sql, bindings = []) => {
          const s = String(sql || '');
          if (s.includes('manualSendAttempts') && s.includes('NOT') && bindings[0]) {
            let probe = [];
            try { probe = JSON.parse(bindings[0]); } catch { probe = []; }
            const key = probe[0]?.key;
            if (key) {
              state.rawPredicates.push((r) => {
                const ed = typeof r.estimate_data === 'string' ? JSON.parse(r.estimate_data || '{}') : (r.estimate_data || {});
                return !(Array.isArray(ed.manualSendAttempts) && ed.manualSendAttempts.some((e) => e?.key === key));
              });
            }
          } else if (s.includes('regexp_replace') && s.includes('phone')) {
            state.rawPredicates.push(phonePredicate(s, bindings));
          }
          return chain;
        }),
        modify: jest.fn((fn) => { fn(chain); return chain; }),
        orderBy: jest.fn(() => chain),
        limit: jest.fn(() => chain),
        forUpdate: jest.fn(() => { state.forUpdate = true; return chain; }),
        select: jest.fn(async () => storeFor().filter(matchRow).map((r) => ({ ...r }))),
        first: jest.fn(async () => {
          if (state.forUpdate && txReleases && state.where.id) {
            const base = table.split(' ')[0];
            const lockKey = `${base}:${state.where.id}`;
            if (!txReleases.held.has(lockKey)) {
              const rel = await acquireFakeRowLock(lockKey);
              txReleases.held.add(lockKey);
              txReleases.list.push(rel);
            }
          }
          const hit = storeFor().find(matchRow);
          return hit ? { ...hit } : null;
        }),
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
          const cleanPatch = { ...patch };
          if (cleanPatch.estimate_data && typeof cleanPatch.estimate_data.__rawJson === 'string') {
            cleanPatch.estimate_data = cleanPatch.estimate_data.__rawJson;
          }
          const matched = storeFor().filter(matchRow);
          for (const r of matched) Object.assign(r, cleanPatch);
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
    dbFn.fn = { now: () => new Date() };
    dbFn.schema = { hasTable: jest.fn(async () => false) };
    dbFn.raw = jest.fn((sql, bindings) => {
      if (String(sql).includes('tech_property_lookup_daily')) {
        const [techId, etDate, cap] = bindings;
        const key = `${techId}:${etDate}`;
        const cur = mockState.lookupDaily.get(key) || 0;
        if (cur >= cap) return Promise.resolve({ rows: [] });
        const next = cur + 1;
        mockState.lookupDaily.set(key, next);
        return Promise.resolve({ rows: [{ lookup_count: next }] });
      }
      const p = Promise.resolve({ rows: [] });
      if (Array.isArray(bindings) && typeof bindings[0] === 'string' && bindings[0].trim().startsWith('{')) {
        p.__rawJson = bindings[0];
      }
      return p;
    });
    dbFn.transaction = jest.fn(async (cb) => {
      if (txReleases) return cb(dbFn);
      const myReleases = { held: new Set(), list: [] };
      const txDb = buildDbHandle(myReleases);
      try {
        return await cb(txDb);
      } finally {
        while (myReleases.list.length) {
          const rel = myReleases.list.pop();
          rel();
        }
      }
    });
    return dbFn;
  };
  return buildDbHandle(null);
}

const mockDb = makeFakeDb();
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/customer-address-match', () => ({
  findCustomersAtAddress: jest.fn(async () => []),
}));
jest.mock('../services/estimate-sold-by', () => ({
  creditCreator: jest.fn(async (_trx, est, opts) => {
    mockState.creditCreatorCalls.push({ estimateId: est.id, technicianId: opts.technicianId });
    return { ...est, sold_by_technician_id: opts.technicianId, sold_by_source: 'creator' };
  }),
  autoFillSoldBy: jest.fn(async (_trx, est) => est),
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
jest.mock('../services/admin-estimate-persistence', () => {
  const adjustments = jest.requireActual('../services/pricing-engine/operator-price-adjustments');
  return {
    ...adjustments,
    createOrReuseAdminEstimate: jest.fn(async (args) => {
      mockState.createEstimateCalls.push(args);
      await new Promise((r) => setTimeout(r, 5));
      const est = {
        id: args.body.clientDraftId || '33333333-3333-4333-8333-333333333333',
        status: 'draft',
        customer_id: args.body.customerId,
        customer_phone: args.body.customerPhone,
        customer_email: args.body.customerEmail,
        address: args.body.address,
        token: 'tok-abc',
        pricing_authority: 'SERVER',
        monthly_total: 89,
        annual_total: 1068,
        onetime_total: 0,
        enginePrice: 99,
        priceOverrideReason: 'internal',
        estimate_data: JSON.stringify(args.body.estimateData || {}),
      };
      mockState.estimates.push(est);
      return { estimate: est, reused: false };
    }),
    reviseAdminEstimate: jest.fn(async (args) => {
      mockState.reviseEstimateCalls.push(args);
      const est = mockState.estimates.find((e) => e.id === args.estimateId) || { id: args.estimateId, status: 'draft', token: 'tok-abc' };
      return { estimate: est };
    }),
    estimateEditVersion: jest.fn(() => 'v1'),
    estimateReviseBlock: jest.fn(() => null),
    serverRecomputeFromEstimateData: (...args) => jest.requireActual('../services/admin-estimate-persistence')
      .serverRecomputeFromEstimateData(args[0], { ...args[1], needsSync: () => false, withTrustedCatalogPricing: async (x) => x }),
  };
});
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
const { sweepUnsentWalkupIntakes, claimIntakeForUnsentAlert } = require('../services/tech-walkup-alerts');

const TECH_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_TECH_ID = '22222222-2222-4222-8222-222222222222';
const INTAKE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EST_ID = '33333333-3333-4333-8333-333333333333';
const CUST_ID = '44444444-4444-4444-8444-444444444444';

const TECH = { id: TECH_ID, name: 'Matt Jones', active: true, can_create_estimates: true, can_raise_estimate_prices: false };

function makeSendableEstimateRow(overrides = {}) {
  return {
    id: EST_ID,
    token: 'tok-sendable-1',
    pricing_authority: 'SERVER',
    monthly_total: 89,
    annual_total: 1068,
    onetime_total: 0,
    customer_id: CUST_ID,
    customer_phone: '+19415550199',
    customer_email: 'prospect@example.com',
    status: 'draft',
    archived_at: null,
    price_locked_at: null,
    estimate_group_id: null,
    estimate_data: JSON.stringify({}),
    ...overrides,
  };
}

function pushSeededIntake(intakeRow) {
  if (intakeRow.customer_id && !mockState.customers.some((c) => c.id === intakeRow.customer_id)) {
    mockState.customers.push({
      id: intakeRow.customer_id,
      first_name: intakeRow.submitted_first_name || 'Walkup',
      last_name: intakeRow.submitted_last_name || 'Customer',
      phone: intakeRow.consent_phone_normalized || '+19415550199',
      email: intakeRow.submitted_email || null,
      address: intakeRow.submitted_address || '200 Main St, Bradenton, FL 34205',
      deleted_at: null,
    });
  }
  mockState.intakes.push(intakeRow);
  return intakeRow;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockState.intakes = [];
  mockState.customers = [];
  mockState.leads = [];
  mockState.estimates = [];
  mockState.technicians = [TECH];
  mockState.lookupDaily.clear();
  mockState.rowLocks.clear();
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
    expect(checkSendWindow(baseInput(), {}, {}, nightNow)).toEqual({ ok: true });
    expect(hasValidWalkupConsentExemption(baseInput(), nightNow)).toBe(true);
  });

  test('BLOCKS after 2 hours from consent_at (quiet hours hold)', () => {
    const input = baseInput({
      walkupConsentExemption: { ...baseInput().walkupConsentExemption, consentAt: consentPast2h },
    });
    const verdict = checkSendWindow(input, {}, {}, nightNow);
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('QUIET_HOURS_HOLD');
  });

  test('BLOCKS second send (firstSendOnly !== true) outside quiet hours', () => {
    const input = baseInput({
      walkupConsentExemption: { ...baseInput().walkupConsentExemption, firstSendOnly: false },
    });
    const verdict = checkSendWindow(input, {}, {}, nightNow);
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('QUIET_HOURS_HOLD');
  });

  test('BLOCKS when phone was edited (to !== consentedPhone)', () => {
    const verdict = checkSendWindow(baseInput({ to: '+19415550188' }), {}, {}, nightNow);
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('QUIET_HOURS_HOLD');
  });

  test('BLOCKS follow-up / non-walkup entryPoints even if exemption object is attached', () => {
    const verdict = checkSendWindow(baseInput({ entryPoint: 'estimate_followup_cron' }), {}, {}, nightNow);
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('QUIET_HOURS_HOLD');
  });

  test('BLOCKS when typedByTech is true', () => {
    const input = baseInput({
      walkupConsentExemption: { ...baseInput().walkupConsentExemption, typedByTech: true },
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

describe('GUARD 2: prior STOP / opt-out falls back to email + office alert via shared send handler', () => {
  test('SMS blocked by SUPPRESSED_OPT_OUT falls back to email + office alert', async () => {
    const now = new Date('2026-12-21T03:00:00.000Z');
    pushSeededIntake({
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
    mockState.estimates.push(makeSendableEstimateRow({
      customer_phone: '+19415550198',
      customer_email: 'pat.suppressed@example.com',
    }));
    const sendMock = jest.fn()
      .mockResolvedValueOnce({ sent: false, channels: { sms: { ok: false, code: 'SUPPRESSED_OPT_OUT', error: 'STOP suppression' } } })
      .mockResolvedValueOnce({ sent: true, channels: { email: { ok: true } } });

    const out = await walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-1' },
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

  test('SMS blocked by SMS_OPTED_OUT routes to email and rings office alert', async () => {
    const now = new Date('2026-12-21T03:00:00.000Z');
    pushSeededIntake({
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
    mockState.estimates.push(makeSendableEstimateRow({ customer_email: 'pat@example.com' }));
    const sendMock = jest.fn()
      .mockResolvedValueOnce({ sent: false, channels: { sms: { ok: false, code: 'SMS_OPTED_OUT', error: 'STOP' } } })
      .mockResolvedValueOnce({ sent: true, channels: { email: { ok: true } } });

    const out = await walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-2' },
      intakeId: INTAKE_ID,
      technician: TECH,
      channel: 'sms',
      now: () => now,
      sendEstimate: sendMock,
    });

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(out.stoppedSms).toBe(true);
    expect(out.fallbackEmailed).toBe(true);
    expect(out.sent).toBe(true);
    expect(mockState.raiseAdminAlertCalls).toHaveLength(1);
  });
});

describe('GUARD 3: typed_by_tech enforces email-only', () => {
  test('requires email at intake when typedByTech is true', async () => {
    await expect(walkup.createWalkupIntake({
      technician: TECH,
      body: {
        idempotencyKey: 'idem-typed-tech-no-email',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Dana',
        lastName: 'Prospect',
        phone: '941-555-0122',
        email: '',
        address: '123 Palm Ave, Bradenton, FL 34209',
        typedByTech: true,
      },
    })).rejects.toMatchObject({ status: 400, code: 'EMAIL_REQUIRED_TYPED_BY_TECH' });
  });

  test('rejects sms and both when intake.typed_by_tech is true, allows email', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    pushSeededIntake({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: EST_ID,
      submitted_first_name: 'Dana',
      submitted_last_name: 'Prospect',
      submitted_email: 'dana@example.com',
      consent_phone_normalized: '+19415550122',
      consent_at: now,
      typed_by_tech: true,
      send_count: 0,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    mockState.estimates.push(makeSendableEstimateRow({
      customer_phone: '+19415550122',
      customer_email: 'dana@example.com',
    }));
    const sendMock = jest.fn().mockResolvedValue({ sent: true, channels: { email: { ok: true } } });

    await expect(walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-3' },
      intakeId: INTAKE_ID, technician: TECH, channel: 'sms', now: () => now, sendEstimate: sendMock,
    })).rejects.toMatchObject({ status: 403, code: 'EMAIL_ONLY_TYPED_BY_TECH' });

    await expect(walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-4' },
      intakeId: INTAKE_ID, technician: TECH, channel: 'both', now: () => now, sendEstimate: sendMock,
    })).rejects.toMatchObject({ status: 403, code: 'EMAIL_ONLY_TYPED_BY_TECH' });

    expect(sendMock).not.toHaveBeenCalled();

    const ok = await walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-5' },
      intakeId: INTAKE_ID, technician: TECH, channel: 'email', now: () => now, sendEstimate: sendMock,
    });
    expect(ok.sent).toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1]).toBe('email');
  });
});

describe('GUARD 4: existing customer / open lead match never overwrites, never auto-credits, never leaks', () => {
  test('existing phone match keeps customer untouched, returns identical response, alerts office, and skips creditCreator', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    mockState.customers.push({
      id: CUST_ID,
      first_name: 'Original',
      last_name: 'Owner',
      phone: '+19415550155',
      email: 'real.owner@example.com',
      address: '999 Real Home Ln, Sarasota, FL 34236',
      pipeline_stage: 'active',
      deleted_at: null,
    });

    const matchResp = await walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-match-existing-1',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Stranger',
        lastName: 'Input',
        phone: '(941) 555-0155',
        email: 'stranger@example.com',
        address: '111 Different St, Bradenton, FL 34205',
        typedByTech: false,
      },
    });

    const newResp = await walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-brand-new-1',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Fresh',
        lastName: 'Neighbor',
        phone: '(941) 555-0177',
        email: 'fresh@example.com',
        address: '222 Fresh St, Bradenton, FL 34205',
        typedByTech: false,
      },
    });

    expect(Object.keys(matchResp).sort()).toEqual(['expiresAt', 'intakeId', 'ok']);
    expect(Object.keys(matchResp).sort()).toEqual(Object.keys(newResp).sort());
    expect(mockState.customerUpdates).toHaveLength(0);
    expect(mockState.customers[0].first_name).toBe('Original');
    expect(mockState.raiseAdminAlertCalls).toHaveLength(1);

    await walkup.saveWalkupEstimate({
      intakeId: matchResp.intakeId,
      technician: TECH,
      body: { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
      now: () => now,
    });
    expect(mockState.creditCreatorCalls).toHaveLength(0);

    await walkup.saveWalkupEstimate({
      intakeId: newResp.intakeId,
      technician: TECH,
      body: { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
      now: () => now,
    });
    expect(mockState.creditCreatorCalls).toHaveLength(1);
    expect(mockState.creditCreatorCalls[0].technicianId).toBe(TECH_ID);
  });

  test('idempotent retry preserves customer_was_created=true and does not double-create', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    const payload = {
      idempotencyKey: 'idem-retry-preserve-1',
      consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
      firstName: 'Retry',
      lastName: 'Person',
      phone: '9415550166',
      email: 'retry@example.com',
      address: '500 Oak St, Bradenton, FL 34205',
      typedByTech: false,
    };
    const r1 = await walkup.createWalkupIntake({ technician: TECH, body: payload, now: () => now });
    const r2 = await walkup.createWalkupIntake({ technician: TECH, body: payload, now: () => now });
    expect(r2.intakeId).toBe(r1.intakeId);
    expect(mockState.customers).toHaveLength(1);
    expect(mockState.intakes[0].customer_was_created).toBe(true);
  });
});

describe('CARBON RETHINK: direct office persistence & send reuse (all 7 required invariants)', () => {
  const realPersistence = jest.requireActual('../services/admin-estimate-persistence');
  const { ENGINE_PRICE_ADJUSTMENT_KEYS, assertNoOperatorPriceAdjustments } = jest.requireActual('../services/pricing-engine/estimate-engine');
  const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
  const router = require('../routes/tech-walkup-estimates');

  test('1. $1 client result refused (missing server inputs -> 422 rollback; any adjustment input -> 403 from canonical engine list)', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    pushSeededIntake({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: null,
      submitted_first_name: 'Forge',
      submitted_last_name: 'Attempt',
      submitted_email: 'forge@example.com',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550188',
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });

    // (a) $1 client result with no replayable engine inputs -> 422 SERVER_PRICING_REQUIRED via real persistence; writes nothing.
    const scopedForged = walkup.buildScopedEstimateBody(
      mockState.intakes[0],
      { monthlyTotal: 1, annualTotal: 12, estimateData: { result: { recurring: { grandTotal: 1 } } } },
      { isAdmin: false },
    );
    await expect(realPersistence.resolveEstimateWritePayload({
      database: mockDb,
      body: scopedForged,
      technicianId: TECH_ID,
      technician: TECH,
      now: () => now,
      requireServerPricing: true,
      disallowPriceAdjustments: true,
      recompute: (ed, deps) => realPersistence.serverRecomputeFromEstimateData(ed, { ...deps, needsSync: () => false }),
    })).rejects.toMatchObject({ statusCode: 422, code: 'SERVER_PRICING_REQUIRED' });
    expect(mockState.estimates).toHaveLength(0);

    // (b) Every category of engine/persistence adjustment input is refused with 403 from the canonical exported list.
    expect(ENGINE_PRICE_ADJUSTMENT_KEYS.objectCarriers).toContain('manualDiscount');
    expect(ENGINE_PRICE_ADJUSTMENT_KEYS.objectCarriers).toContain('linePriceOverrides');
    const forbiddenPayloads = [
      { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: { manualDiscount: { type: 'PERCENT', value: 50 } } } } },
      { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: { linePriceOverrides: { pest_control: { price: 1 } } } } } },
      { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: { serviceSpecificDiscounts: [{ service: 'pest_control', amount: 40 }] } } } },
      { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['EXCLUSION'], options: { exclWaiveInspection: true } } } },
      { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PALM_INJECTION'], options: { palmCustomPricePerPalm: 1 } } } },
      { estimateData: { operatorPriceAdjustment: { waiveSetupFee: true, internalReason: 'free' }, engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
      { estimateData: { firstVisitDiscount: { amount: 50 }, engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
      { estimateData: { customLines: [{ description: 'Custom $1', price: 1 }], engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
      { estimateData: { summary: { manualDiscount: { type: 'FIXED', value: 50, oneTimeAmount: 0 } }, engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
    ];
    for (const bad of forbiddenPayloads) {
      expect(() => assertNoOperatorPriceAdjustments(bad)).toThrow();
      await expect(walkup.saveWalkupEstimate({
        intakeId: INTAKE_ID,
        technician: TECH,
        body: bad,
        now: () => now,
      })).rejects.toMatchObject({ status: 403, code: 'TECH_PRICE_ADJUSTMENT_FORBIDDEN' });
    }
    expect(mockState.createEstimateCalls).toHaveLength(0);

    // (c) $1 client result alongside a valid engineRequest is overwritten by the real server recompute (never $1).
    const cleanWithTamperedClientPrice = walkup.buildScopedEstimateBody(
      mockState.intakes[0],
      {
        monthlyTotal: 1,
        annualTotal: 12,
        estimateData: {
          result: { recurring: { grandTotal: 1 }, totals: { year2mo: 1, year2: 12 } },
          summary: { manualDiscount: null, serviceSpecificDiscounts: [] },
          engineRequest: {
            profile: { homeSqFt: 2200, lotSqFt: 8000, stories: 1, propertyType: 'SINGLE_FAMILY' },
            selectedServices: ['PEST'],
            options: { pestFreq: 4, manualDiscount: null, serviceSpecificDiscounts: [], exclWaiveInspection: false, bedbugSubcontractCost: '' },
          },
        },
      },
      { isAdmin: false },
    );
    const realSaved = await realPersistence.resolveEstimateWritePayload({
      database: mockDb,
      body: cleanWithTamperedClientPrice,
      technicianId: TECH_ID,
      technician: TECH,
      now: () => now,
      requireServerPricing: true,
      disallowPriceAdjustments: true,
      recompute: (ed, deps) => realPersistence.serverRecomputeFromEstimateData(ed, {
        ...deps, needsSync: () => false, withTrustedCatalogPricing: async (x) => x,
      }),
    });
    expect(realSaved.pricing_authority).toBe('SERVER');
    expect(realSaved.monthly_total).toBeGreaterThan(30);
    expect(JSON.parse(realSaved.estimate_data).result.recurring.grandTotal).toBe(realSaved.monthly_total);
  });

  test('2. mixed lawn + one-time pest prices both services on the real engine', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    const intake = {
      id: INTAKE_ID,
      customer_id: CUST_ID,
      submitted_first_name: 'Mixed',
      submitted_last_name: 'Quote',
      submitted_email: 'mixed@example.com',
      submitted_address: '300 Oak Ave, Bradenton, FL 34209',
      consent_phone_normalized: '+19415550177',
    };
    const scoped = walkup.buildScopedEstimateBody(intake, {
      estimateData: {
        inputs: { homeSqFt: '2000', lotSqFt: '8500', svcLawn: true, svcOnetimePest: true },
        summary: { manualDiscount: null, serviceSpecificDiscounts: [] },
        engineRequest: {
          profile: { homeSqFt: 2000, footprint: 2000, lotSqFt: 8500, stories: 1, propertyType: 'SINGLE_FAMILY', estimatedTurfSf: 5200, turfSource: 'manatee_aerial_pixel' },
          selectedServices: ['LAWN', 'OT_PEST'],
          options: { lawnFreq: 9, grassType: 'st_augustine' },
        },
      },
    }, { isAdmin: false });

    const written = await realPersistence.resolveEstimateWritePayload({
      database: mockDb,
      body: scoped,
      technicianId: TECH_ID,
      technician: TECH,
      now: () => now,
      requireServerPricing: true,
      disallowPriceAdjustments: true,
      recompute: (ed, deps) => realPersistence.serverRecomputeFromEstimateData(ed, {
        ...deps, needsSync: () => false, withTrustedCatalogPricing: async (x) => x,
      }),
    });
    expect(written.pricing_authority).toBe('SERVER');
    expect(written.monthly_total).toBeGreaterThan(0);
    expect(written.onetime_total).toBeGreaterThan(0);
    const savedBlob = JSON.parse(written.estimate_data);
    const pricedKeys = (savedBlob.engineResult?.lineItems || []).map((li) => li.service);
    expect(pricedKeys).toEqual(expect.arrayContaining(['lawn_care', 'one_time_pest']));
  });

  test('3. termite annual plan keeps plan/system/tier/bond through scoped body + real translator', () => {
    const intake = {
      id: INTAKE_ID,
      customer_id: CUST_ID,
      submitted_first_name: 'Pat',
      submitted_last_name: 'Termite',
      submitted_email: 'pat@example.com',
      submitted_address: '300 Oak Ave, Bradenton, FL 34209',
      consent_phone_normalized: '+19415550177',
    };
    const scoped = walkup.buildScopedEstimateBody(intake, {
      estimateData: {
        inputs: {
          homeSqFt: '2400',
          svcTermiteBait: true,
          termitePlan: 'annual_protection',
          termiteBaitSystem: 'sentricon',
          termiteMonitoringTier: 'enhanced',
          termiteBondTerm: '5_year',
        },
        engineRequest: {
          profile: { homeSqFt: 2400, lotSqFt: 8000, stories: 1, propertyType: 'SINGLE_FAMILY' },
          selectedServices: ['TERMITE_BAIT'],
          options: {
            termitePlan: 'annual_protection',
            termiteBaitSystem: 'sentricon',
            termiteMonitoringTier: 'enhanced',
            termiteBondTerm: '5_year',
            termiteBaitComplexity: 'high',
          },
        },
      },
    }, { isAdmin: false });

    const er = scoped.estimateData.engineRequest;
    const v1 = translateV2CallToV1Input(er.profile, er.selectedServices, er.options);
    expect(v1.services.termite).toMatchObject({
      plan: 'annual_protection',
      system: 'sentricon',
      monitoringTier: 'enhanced',
      bondTerm: '5_year',
    });
  });

  test('4. auto turf measurement priced from estimatedTurfSf + turfSource (never dropped to fallback lot geometry)', async () => {
    const intake = {
      id: INTAKE_ID,
      customer_id: CUST_ID,
      submitted_first_name: 'Auto',
      submitted_last_name: 'Turf',
      submitted_email: 'turf@example.com',
      submitted_address: '410 River Dr, Bradenton, FL 34208',
      consent_phone_normalized: '+19415550166',
    };

    // Large 22,000 sq ft lot where auto pixel turf measured only 2,800 sq ft of actual grass.
    // Dropping estimatedTurfSf/turfSource would fall back to ~15,000+ sq ft heuristic lot geometry!
    const autoTurfProfile = {
      homeSqFt: 2100,
      lotSqFt: 22000,
      stories: 1,
      propertyType: 'SINGLE_FAMILY',
      estimatedTurfSf: 2800,
      turfSource: 'manatee_aerial_pixel',
      turfMethod: 'manatee_aerial_pixel',
      pixelTurf: { stripSf: 300, lotSqFt: 22000 },
    };

    const previewScoped = router.scopeCalculateEstimateBody(intake, {
      profile: autoTurfProfile,
      selectedServices: ['LAWN'],
      options: { lawnFreq: 9, grassType: 'st_augustine' },
    }, { isAdmin: false });

    expect(previewScoped.profile.estimatedTurfSf).toBe(2800);
    expect(previewScoped.profile.turfSource).toBe('manatee_aerial_pixel');

    const v1AutoTurf = translateV2CallToV1Input(previewScoped.profile, previewScoped.selectedServices, previewScoped.options);
    expect(v1AutoTurf.estimatedTurfSf).toBe(2800);
    expect(v1AutoTurf.turfSource).toBe('manatee_aerial_pixel');
    expect(v1AutoTurf.pixelTurfStripSf).toBe(300);

    const fallbackLotProfile = { homeSqFt: 2100, lotSqFt: 22000, stories: 1, propertyType: 'SINGLE_FAMILY' };
    const pricedAuto = await realPersistence.serverRecomputeFromEstimateData(
      { engineRequest: previewScoped },
      { needsSync: () => false, withTrustedCatalogPricing: async (x) => x },
    );
    const pricedFallbackLot = await realPersistence.serverRecomputeFromEstimateData(
      { engineRequest: { profile: fallbackLotProfile, selectedServices: ['LAWN'], options: { lawnFreq: 9, grassType: 'st_augustine' } } },
      { needsSync: () => false, withTrustedCatalogPricing: async (x) => x },
    );
    expect(pricedAuto.recomputed).toBe(true);
    expect(pricedFallbackLot.recomputed).toBe(true);
    // 3,100 sq ft (2,800 + 300 strip) prices markedly lower than 22,000 sq ft lot fallback geometry.
    expect(pricedAuto.serverTotals.monthlyTotal).toBeLessThan(pricedFallbackLot.serverTotals.monthlyTotal);
  });

  test('5. uncertain send persists unresolved manualSendAttempts and blocks a second send from BOTH tech AND office', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    pushSeededIntake({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: EST_ID,
      submitted_first_name: 'Timeout',
      submitted_last_name: 'Guard',
      submitted_email: 'timeout@example.com',
      consent_phone_normalized: '+19415550199',
      consent_at: new Date(now.getTime() - 5 * 60 * 1000),
      typed_by_tech: false,
      send_count: 0,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    mockState.estimates.push(makeSendableEstimateRow({ customer_email: 'timeout@example.com' }));

    const uncertainProviderMock = jest.fn(async () => ({
      sent: false,
      channels: { sms: { ok: false, uncertain: true, error: 'Provider read timeout' } },
    }));

    const firstAttempt = await walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      channel: 'sms',
      body: { idempotencyKey: 'walkup-attempt-1' },
      now: () => now,
      sendEstimate: uncertainProviderMock,
    });

    expect(firstAttempt.sent).toBe(false);
    expect(firstAttempt.uncertain).toBe(true);
    expect(uncertainProviderMock).toHaveBeenCalledTimes(1);

    // Durable unresolved attempt receipt written onto estimate_data.manualSendAttempts.
    const storedData = JSON.parse(mockState.estimates[0].estimate_data);
    expect(storedData.manualSendAttempts).toHaveLength(1);
    expect(storedData.manualSendAttempts[0].key).toBe('walkup-attempt-1');
    expect(storedData.manualSendAttempts[0].startedAt).toBeTruthy();
    expect(storedData.manualSendAttempts[0].result).toBeUndefined();
    expect(storedData.manualSendAttempts[0].channels.sms.uncertain).toBe(true);

    // Second send from TECH (even with a new attempt key or trying to smuggle acknowledgeUncertainSend) -> 409 SEND_OUTCOME_UNCERTAIN.
    const secondSender = jest.fn();
    await expect(walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      channel: 'sms',
      body: { idempotencyKey: 'walkup-attempt-2', acknowledgeUncertainSend: true },
      now: () => now,
      sendEstimate: secondSender,
    })).rejects.toMatchObject({ status: 409, code: 'SEND_OUTCOME_UNCERTAIN' });
    expect(secondSender).not.toHaveBeenCalled();
    // Blocked pre-dispatch attempt did not burn an extra send slot.
    expect(mockState.intakes[0].send_count).toBe(1);

    // Second send from OFFICE (admin-estimates executeEstimateSend without acknowledgeUncertainSend) -> 409 SEND_OUTCOME_UNCERTAIN.
    const { executeEstimateSend } = require('../routes/admin-estimates');
    const officeBlocked = await executeEstimateSend({
      database: mockDb,
      estimateId: EST_ID,
      sendFn: secondSender,
      body: { sendMethod: 'sms', idempotencyKey: 'office-attempt-2' },
    });
    expect(officeBlocked.status).toBe(409);
    expect(officeBlocked.json.code).toBe('SEND_OUTCOME_UNCERTAIN');
    expect(secondSender).not.toHaveBeenCalled();
  });

  test('6. two concurrent creates on the same intake (even with had_open_lead_match=true and no clientDraftId) yield ONE estimate', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    pushSeededIntake({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      lead_id: '66666666-6666-4666-8666-666666666666',
      estimate_id: null,
      submitted_first_name: 'Concurrent',
      submitted_last_name: 'Create',
      submitted_email: 'race@example.com',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550188',
      had_existing_customer_match: false,
      had_open_lead_match: true,
      customer_was_created: false,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });

    const body = {
      estimateData: {
        inputs: { homeSqFt: '2100', svcPest: true },
        engineRequest: { profile: { homeSqFt: 2100 }, selectedServices: ['PEST'], options: { pestFreq: 4 } },
      },
    };

    const [resA, resB] = await Promise.all([
      walkup.saveWalkupEstimate({ intakeId: INTAKE_ID, technician: TECH, body, now: () => now }),
      walkup.saveWalkupEstimate({ intakeId: INTAKE_ID, technician: TECH, body, now: () => now }),
    ]);

    expect(resA.id).toBe(resB.id);
    expect([resA.reused, resB.reused].sort()).toEqual([false, true]);
    expect(mockState.createEstimateCalls).toHaveLength(1);
    expect(mockState.estimates).toHaveLength(1);
    expect(mockState.intakes[0].estimate_id).toBe(resA.id);
  });

  test('7. reopen returns builder inputs, stripped result, and engineProfile after tech save', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    pushSeededIntake({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: null,
      submitted_first_name: 'Reopen',
      submitted_last_name: 'Check',
      submitted_email: 'reopen@example.com',
      submitted_address: '500 Palm Ct, Bradenton, FL 34209',
      consent_phone_normalized: '+19415550144',
      customer_was_created: true,
      had_existing_customer_match: false,
      had_open_lead_match: false,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });

    const saveBody = {
      serviceInterest: 'General Pest, Lawn Care',
      showOneTimeOption: true,
      estimateData: {
        inputs: {
          homeSqFt: '2350',
          lotSqFt: '9200',
          stories: '1',
          svcPest: true,
          svcLawn: true,
          pestFreq: '4',
          lawnFreq: '9',
          grassType: 'st_augustine',
          customerId: 'spoofed-id',
          address: '999 Spoofed Ln',
        },
        result: { recurring: { grandTotal: 145 }, enginePrice: 160, priceOverrideReason: 'secret' },
        summary: { manualDiscount: null, serviceSpecificDiscounts: [] },
        engineRequest: {
          profile: { homeSqFt: 2350, lotSqFt: 9200, stories: 1, estimatedTurfSf: 5100, turfSource: 'manatee_aerial_pixel' },
          selectedServices: ['PEST', 'LAWN'],
          options: { pestFreq: 4, lawnFreq: 9, grassType: 'st_augustine' },
        },
      },
    };

    const saved = await walkup.saveWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      body: saveBody,
      now: () => now,
    });
    // A technician previews the customer's page (owner 2026-12-26).
    expect(saved.token).toBe('tok-abc');
    expect(saved.viewUrl).toBe('/estimate/tok-abc');

    const reopened = await walkup.loadScopedEditSource({
      intakeId: INTAKE_ID,
      estimateId: saved.id,
      technician: TECH,
      isAdmin: false,
      now: () => now,
    });
    expect(reopened.token).toBe('tok-abc');

    const reopenedAdmin = await walkup.loadScopedEditSource({
      intakeId: INTAKE_ID,
      estimateId: saved.id,
      technician: TECH,
      isAdmin: true,
      now: () => now,
    });
    expect(reopenedAdmin.token).toBe('tok-abc');

    expect(reopened.inputs).toMatchObject({
      homeSqFt: '2350',
      lotSqFt: '9200',
      svcPest: true,
      svcLawn: true,
      customerId: CUST_ID,
      address: '500 Palm Ct, Bradenton, FL 34209',
    });
    expect(reopened.result).toEqual({ recurring: { grandTotal: 145 } });
    expect(reopened.result.enginePrice).toBeUndefined();
    expect(reopened.engineProfile).toMatchObject({
      homeSqFt: 2350,
      estimatedTurfSf: 5100,
      turfSource: 'manatee_aerial_pixel',
    });
    expect(reopened.customer).toBeNull();
  });
});

describe('GUARD 5: additional scope, concurrency, caps & 2h unsent alert sweep', () => {
  test('rejects unknown consentTextVersion', async () => {
    await expect(walkup.createWalkupIntake({
      technician: TECH,
      body: {
        idempotencyKey: 'idem-bad-version',
        consentTextVersion: 'forged_v99',
        firstName: 'Test',
        lastName: 'User',
        phone: '9415550100',
        address: '100 Main St, Bradenton, FL 34205',
        typedByTech: false,
      },
    })).rejects.toMatchObject({ status: 400, code: 'INVALID_CONSENT_VERSION' });
  });

  test('matched open lead with an existing office draft is never passed to createOrReuseAdminEstimate', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    const officeLeadId = '66666666-6666-4666-8666-666666666666';
    mockState.leads.push({
      id: officeLeadId,
      customer_id: CUST_ID,
      phone: '+19415550188',
      status: 'new',
      estimate_id: '77777777-7777-4777-8777-777777777777',
    });
    pushSeededIntake({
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

    await walkup.saveWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      body: { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
      now: () => now,
    });
    expect(mockState.createEstimateCalls[0].body.leadId).toBeUndefined();
    expect(mockState.createEstimateCalls[0].body.customerId).toBe(CUST_ID);
  });

  test('admin walk-up save still strips explicit estimateGroupId / estimate_group_id / groupWithEstimateId', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    const foreignGroupId = '99999999-9999-4999-8999-999999999999';
    pushSeededIntake({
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
      body: { estimateGroupId: foreignGroupId, estimate_group_id: foreignGroupId, groupWithEstimateId: foreignGroupId, estimateData: {} },
      now: () => now,
    });
    expect(mockState.createEstimateCalls[0].body.estimateGroupId).toBeUndefined();
    expect(mockState.createEstimateCalls[0].body.estimate_group_id).toBeUndefined();
    expect(mockState.createEstimateCalls[0].body.groupWithEstimateId).toBeUndefined();
  });

  test('shared office send handler claims estimate as sending, blocks double-tap with 409, and releases claim on failure', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    pushSeededIntake({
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
    mockState.estimates.push(makeSendableEstimateRow({ customer_email: 'claim@example.com' }));

    let observedStatusInsideSender = null;
    let doubleTapErr = null;
    const sendMock = jest.fn(async (est) => {
      observedStatusInsideSender = { rowStatus: mockState.estimates[0].status, argStatus: est.status };
      try {
        await walkup.sendWalkupEstimate({
          body: { idempotencyKey: 'walkup-send-6' },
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
      body: { idempotencyKey: 'walkup-send-7' },
      intakeId: INTAKE_ID,
      technician: TECH,
      channel: 'sms',
      now: () => now,
      sendEstimate: sendMock,
    });

    expect(observedStatusInsideSender).toEqual({ rowStatus: 'sending', argStatus: 'sending' });
    expect(doubleTapErr).toMatchObject({ status: 409, code: 'ESTIMATE_ALREADY_SENDING' });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(failedOut.sent).toBe(false);
    expect(mockState.estimates[0].status).toBe('draft');
  });

  test('enforces 3-send cap per intake and cross-tech 404 isolation', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    pushSeededIntake({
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
    mockState.estimates.push(makeSendableEstimateRow({ customer_phone: '+19415550133' }));

    await expect(walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-8' },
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

  test('2-hour unsent intake sweep alerts once per intake, respects gate, and skips office-sent estimates', async () => {
    const now = new Date('2026-12-20T20:00:00.000Z');
    pushSeededIntake({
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

    process.env.GATE_WALKUP_TECH_ESTIMATE = 'true';
    expect(await sweepUnsentWalkupIntakes({ now: () => now })).toEqual({ checked: 1, alerted: 1 });
    expect(await sweepUnsentWalkupIntakes({ now: () => now })).toEqual({ checked: 0, alerted: 0 });

    const officeSentAt = new Date('2026-12-20T18:30:00.000Z');
    const racedEstId = '77777777-7777-4777-8777-777777777778';
    const racedIntakeId = '88888888-8888-4888-8888-888888888889';
    mockState.estimates.push({ id: racedEstId, customer_id: CUST_ID, status: 'sent', sent_at: officeSentAt });
    pushSeededIntake({
      id: racedIntakeId,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: racedEstId,
      first_sent_at: null,
      revoked_at: null,
      unsent_alert_sent_at: null,
      created_at: new Date(now.getTime() - 3 * 60 * 60 * 1000),
    });
    expect(await claimIntakeForUnsentAlert(mockDb, racedIntakeId, now)).toBe(false);
    expect(mockState.intakes.find((r) => r.id === racedIntakeId).first_sent_at).toEqual(officeSentAt);
  });
});

describe('ROUND-0 CODEX REGRESSIONS (all 10 P0/P1 findings)', () => {
  const realPersistence = jest.requireActual('../services/admin-estimate-persistence');
  const { assertNoOperatorPriceAdjustments, assertLeadDraftReuseAllowed } = jest.requireActual('../services/pricing-engine/operator-price-adjustments');
  const { checkWalkupEmailOnlySms } = jest.requireActual('../services/messaging/validators/walkup-email-only');

  test('P0-1 & P0-2: rejects engineInputs.serviceSpecificCredits alias AND string "false" boolean coercion on exclWaiveInspection', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    pushSeededIntake({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      customer_was_created: true,
      submitted_first_name: 'Guard',
      submitted_last_name: 'Check',
      submitted_email: 'guard@example.com',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550188',
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });

    const creditsBypass = {
      estimateData: {
        engineInputs: {
          property: { sqft: 2200, lotSqFt: 8000, stories: 1 },
          services: { pest: { selected: true, frequency: 4 } },
          serviceSpecificCredits: [{ service: 'pest_control', amount: 75 }],
        },
      },
    };
    expect(() => assertNoOperatorPriceAdjustments(creditsBypass)).toThrow(/serviceSpecificCredits/);
    await expect(realPersistence.resolveEstimateWritePayload({
      database: mockDb,
      body: { customerName: 'Guard Check', address: '200 Main St, Bradenton, FL 34205', ...creditsBypass },
      technicianId: TECH_ID,
      technician: TECH,
      now: () => now,
      requireServerPricing: true,
      disallowPriceAdjustments: true,
    })).rejects.toMatchObject({ statusCode: 403, code: 'TECH_PRICE_ADJUSTMENT_FORBIDDEN' });

    const stringFalseWaiverBypass = {
      estimateData: {
        engineRequest: {
          profile: { homeSqFt: 2200, lotSqFt: 8000, stories: 1 },
          selectedServices: ['EXCLUSION'],
          options: { exclSimple: 3, exclWaiveInspection: 'false' },
        },
      },
    };
    expect(() => assertNoOperatorPriceAdjustments(stringFalseWaiverBypass)).toThrow(/exclWaiveInspection/);
    await expect(walkup.saveWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      body: stringFalseWaiverBypass,
      now: () => now,
    })).rejects.toMatchObject({ status: 403, code: 'TECH_PRICE_ADJUSTMENT_FORBIDDEN' });
  });

  test('P0-3: contradicted phone match does NOT link customer_id on estimate and blocks tech send until office resolves; corroborated match links & sends', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    mockState.customers.push({
      id: CUST_ID,
      first_name: 'Original',
      last_name: 'Owner',
      phone: '+19415550155',
      email: 'real.owner@example.com',
      address: '999 Real Home Ln, Sarasota, FL 34236',
      address_line1: '999 Real Home Ln',
      city: 'Sarasota',
      zip: '34236',
      deleted_at: null,
    });

    // Contradicted stranger on same phone: intake succeeds without leak, estimate saves with customerId=null, send blocked for office review.
    const conflictIntake = await walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-conflict-phone-1',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Stranger',
        lastName: 'Tenant',
        phone: '(941) 555-0155',
        email: 'stranger@example.com',
        address: '111 Different St, Bradenton, FL 34205',
        typedByTech: false,
      },
    });
    const savedConflict = await walkup.saveWalkupEstimate({
      intakeId: conflictIntake.intakeId,
      technician: TECH,
      body: { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
      now: () => now,
    });
    expect(mockState.createEstimateCalls[0].body.customerId).toBeNull();
    mockState.estimates[0].id = savedConflict.id;
    await expect(walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-9' },
      intakeId: conflictIntake.intakeId,
      technician: TECH,
      channel: 'sms',
      now: () => now,
      sendEstimate: jest.fn(),
    })).rejects.toMatchObject({ status: 409, code: 'CUSTOMER_IDENTITY_REVIEW_REQUIRED' });

    // Corroborated existing customer on same phone (same name + address): links customer_id and sends cleanly.
    const corroboratedIntake = await walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-corroborated-phone-1',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Original',
        lastName: 'Owner',
        phone: '(941) 555-0155',
        email: 'real.owner@example.com',
        address: '999 Real Home Ln, Sarasota, FL 34236',
        typedByTech: false,
      },
    });
    const savedCorroborated = await walkup.saveWalkupEstimate({
      intakeId: corroboratedIntake.intakeId,
      technician: TECH,
      body: { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
      now: () => now,
    });
    expect(mockState.createEstimateCalls[1].body.customerId).toBe(CUST_ID);
    const sendOk = jest.fn(async () => ({ sent: true, channels: { sms: { ok: true } } }));
    const sent = await walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-10' },
      intakeId: corroboratedIntake.intakeId,
      technician: TECH,
      channel: 'sms',
      now: () => now,
      sendEstimate: sendOk,
    });
    expect(sent.sent).toBe(true);
    expect(savedCorroborated.id).toBeTruthy();
  });

  test('P0-4: blocks delivery (including STOP email fallback) when estimate phone or email diverges from consented intake recipient', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    pushSeededIntake({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      customer_was_created: true,
      estimate_id: EST_ID,
      submitted_first_name: 'Consent',
      submitted_last_name: 'Guard',
      submitted_email: 'consented@example.com',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550199',
      consent_at: new Date(now.getTime() - 5 * 60 * 1000),
      typed_by_tech: false,
      send_count: 0,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    // Office changed estimate email to a non-consented address.
    mockState.estimates.push(makeSendableEstimateRow({
      customer_phone: '+19415550199',
      customer_email: 'office-edited@example.com',
    }));

    // Direct email send rejected with 409 INTAKE_RECIPIENT_MISMATCH.
    const sender = jest.fn();
    await expect(walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-11' },
      intakeId: INTAKE_ID,
      technician: TECH,
      channel: 'email',
      now: () => now,
      sendEstimate: sender,
    })).rejects.toMatchObject({ status: 409, code: 'INTAKE_RECIPIENT_MISMATCH' });
    expect(sender).not.toHaveBeenCalled();

    // SMS hits STOP -> fallback email ALSO verifies consented email under claim and refuses to email office-edited@example.com!
    const stopSender = jest.fn()
      .mockResolvedValueOnce({ sent: false, channels: { sms: { ok: false, code: 'SUPPRESSED_OPT_OUT', error: 'STOP' } } })
      .mockResolvedValueOnce({ sent: true, channels: { email: { ok: true } } });
    const stopOut = await walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-12' },
      intakeId: INTAKE_ID,
      technician: TECH,
      channel: 'sms',
      now: () => now,
      sendEstimate: stopSender,
    });
    expect(stopSender).toHaveBeenCalledTimes(1);
    expect(stopOut.fallbackEmailed).toBe(false);
    expect(stopOut.sent).toBe(false);
  });

  test('P0-5: concurrent office draft attached to lead under lock is never overwritten; walk-up falls back to standalone draft', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    const leadId = '66666666-6666-4666-8666-666666666666';
    const officeDraftId = '77777777-7777-4777-8777-777777777777';
    expect(() => assertLeadDraftReuseAllowed(
      { disallowLeadDraftReuse: true },
      { id: leadId, estimate_id: officeDraftId },
      walkup.walkupDraftEstimateId(INTAKE_ID),
    )).toThrow(/attached to this lead concurrently/);

    mockState.leads.push({ id: leadId, customer_id: CUST_ID, status: 'new', estimate_id: null });
    pushSeededIntake({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      customer_was_created: true,
      lead_id: leadId,
      estimate_id: null,
      submitted_first_name: 'Race',
      submitted_last_name: 'Lead',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550188',
      had_existing_customer_match: false,
      had_open_lead_match: false,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });

    const persistenceMock = require('../services/admin-estimate-persistence');
    persistenceMock.createOrReuseAdminEstimate.mockImplementationOnce(async (args) => {
      expect(args.body.leadId).toBe(leadId);
      // Simulate office attaching a draft right before persistence locked the lead row:
      assertLeadDraftReuseAllowed(args, { id: leadId, estimate_id: officeDraftId }, args.body.clientDraftId);
      throw new Error('unreachable');
    });

    const saved = await walkup.saveWalkupEstimate({
      intakeId: INTAKE_ID,
      technician: TECH,
      body: { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
      now: () => now,
    });
    expect(saved.id).toBe(walkup.walkupDraftEstimateId(INTAKE_ID));
    expect(mockState.createEstimateCalls[0].body.leadId).toBeUndefined();
  });

  test('P1-1 & P1-2: typed_by_tech enforces email-only automated follow-ups via server-owned tech_walkup_intakes row, and office delivery consumes first-send SMS exemption', async () => {
    const now = new Date('2026-12-21T02:30:00.000Z');
    const typedIntake = {
      id: INTAKE_ID,
      customer_id: CUST_ID,
      estimate_id: EST_ID,
      submitted_first_name: 'Dana',
      submitted_last_name: 'Typed',
      submitted_email: 'dana@example.com',
      submitted_address: '200 Main St, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550122',
      typed_by_tech: true,
    };
    mockState.intakes.push(typedIntake);
    const scoped = walkup.buildScopedEstimateBody(typedIntake, { estimateData: {} }, { isAdmin: false });
    expect(scoped.estimateData.walkupTypedByTechEmailOnly).toBeUndefined();
    expect(await checkWalkupEmailOnlySms({
      channel: 'sms',
      audience: 'customer',
      estimateId: EST_ID,
      customerId: CUST_ID,
      to: '+19415550122',
    }, null, null, mockDb)).toMatchObject({
      ok: false,
      code: 'EMAIL_ONLY_TYPED_BY_TECH',
    });
    mockState.estimates.push(makeSendableEstimateRow({
      id: EST_ID,
      customer_id: CUST_ID,
      customer_phone: '+19415550122',
      status: 'accepted',
    }));
    // Once accepted, service-day appointment reminders work normally.
    expect(await checkWalkupEmailOnlySms({
      channel: 'sms',
      audience: 'customer',
      estimateId: EST_ID,
      customerId: CUST_ID,
      to: '+19415550122',
    }, null, null, mockDb)).toEqual({ ok: true });

    // P1-2: Office sent the estimate first (intake.send_count is still 0, but estimate.sent_at / deliveryHistory is populated).
    const normalIntake = {
      ...typedIntake,
      typed_by_tech: false,
      send_count: 0,
      first_sent_at: null,
      consent_at: new Date(now.getTime() - 15 * 60 * 1000),
    };
    const officeDeliveredEstimate = makeSendableEstimateRow({
      customer_phone: '+19415550122',
      status: 'sent',
      sent_at: new Date(now.getTime() - 5 * 60 * 1000),
    });
    expect(walkup.buildWalkupSendExemption(normalIntake, officeDeliveredEstimate, now)).toBeNull();
  });

  test('P1-4 & P1-5: address-match failure blocks automatic creator credit + alerts office; null alert receipt releases unsent claim', async () => {
    const now = new Date('2026-12-20T20:00:00.000Z');
    const addrMatch = require('../services/customer-address-match');
    addrMatch.findCustomersAtAddress.mockRejectedValueOnce(new Error('DB savepoint timeout'));

    const created = await walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-addr-lookup-fail-1',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Unknown',
        lastName: 'Match',
        phone: '9415550131',
        email: 'unknown@example.com',
        address: '777 Mystery Ln, Bradenton, FL 34205',
        typedByTech: false,
      },
    });
    expect(mockState.raiseAdminAlertCalls).toHaveLength(1);
    expect(mockState.raiseAdminAlertCalls[0].spec.why).toContain('unconfirmed address match');

    await walkup.saveWalkupEstimate({
      intakeId: created.intakeId,
      technician: TECH,
      body: { estimateData: { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} } } },
      now: () => now,
    });
    expect(mockState.creditCreatorCalls).toHaveLength(0);

    // P1-5: null return from raiseAdminAlert releases unsent_alert_sent_at for retry on next sweep.
    const alertCompose = require('../services/admin-alert-compose');
    alertCompose.raiseAdminAlert.mockResolvedValueOnce(null);
    process.env.GATE_WALKUP_TECH_ESTIMATE = 'true';
    const unsentId = '99999999-9999-4999-8999-999999999991';
    pushSeededIntake({
      id: unsentId,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      submitted_first_name: 'Retry',
      submitted_last_name: 'Alert',
      first_sent_at: null,
      revoked_at: null,
      unsent_alert_sent_at: null,
      created_at: new Date(now.getTime() - 3 * 60 * 60 * 1000),
    });
    const sweepFailed = await sweepUnsentWalkupIntakes({ now: () => now });
    expect(sweepFailed.alerted).toBe(0);
    expect(mockState.intakes.find((r) => r.id === unsentId).unsent_alert_sent_at).toBeNull();
  });

  test('R6-P1: caller-supplied walkupIdentityResolvedByOffice (or approval/confirm/review markers) never bypasses identity review or persists in estimate_data', async () => {
    const now = new Date('2026-12-20T18:00:00.000Z');
    mockState.customers.push({
      id: CUST_ID,
      first_name: 'Original',
      last_name: 'Owner',
      phone: '+19415550155',
      email: 'real.owner@example.com',
      address: '999 Real Home Ln, Sarasota, FL 34236',
      address_line1: '999 Real Home Ln',
      city: 'Sarasota',
      zip: '34236',
      deleted_at: null,
    });

    const conflictIntake = await walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-r6-smuggled-marker-1',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Stranger',
        lastName: 'Smuggler',
        phone: '(941) 555-0155',
        email: 'stranger@example.com',
        address: '111 Different St, Bradenton, FL 34205',
        typedByTech: false,
      },
    });

    const saved = await walkup.saveWalkupEstimate({
      intakeId: conflictIntake.intakeId,
      technician: TECH,
      now: () => now,
      body: {
        confirmAddress: true,
        estimateData: {
          walkupIdentityResolvedByOffice: true,
          addressUnverified: false,
          engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} },
        },
      },
    });

    mockState.estimates[0].id = saved.id;

    const sendSpy = jest.fn(async () => ({ sent: true, channels: { sms: { ok: true } } }));
    await expect(walkup.sendWalkupEstimate({
      intakeId: conflictIntake.intakeId,
      technician: TECH,
      channel: 'sms',
      body: {
        idempotencyKey: 'walkup-send-13',
        walkupIdentityResolvedByOffice: true,
        acknowledgeEngineReview: true,
      },
      now: () => now,
      sendEstimate: sendSpy,
    })).rejects.toMatchObject({ status: 409, code: 'CUSTOMER_IDENTITY_REVIEW_REQUIRED' });
    expect(sendSpy).not.toHaveBeenCalled();

    expect(mockState.createEstimateCalls[0].body.confirmAddress).toBeUndefined();
    const persistedBlob = JSON.parse(mockState.estimates[0].estimate_data);
    expect(persistedBlob.walkupIdentityResolvedByOffice).toBeUndefined();
    expect(persistedBlob.addressUnverified).toBeUndefined();

    // Only server-owned office linkage (linking estimates.customer_id to a distinct live customer record) resolves it.
    const resolvedCustomerId = '77777777-7777-4777-8777-777777777779';
    mockState.customers.push({
      id: resolvedCustomerId,
      first_name: 'Stranger',
      last_name: 'Smuggler',
      phone: '+19415550155',
      email: 'stranger@example.com',
      address: '111 Different St, Bradenton, FL 34205',
      deleted_at: null,
    });
    mockState.estimates[0].customer_id = resolvedCustomerId;
    const afterOfficeLink = await walkup.sendWalkupEstimate({
      body: { idempotencyKey: 'walkup-send-14' },
      intakeId: conflictIntake.intakeId,
      technician: TECH,
      channel: 'sms',
      now: () => now,
      sendEstimate: sendSpy,
    });
    expect(afterOfficeLink.sent).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  test('R6-R0: blocks approvedTotal/specialtyCustomTotal/costPlusListBasis overrides, formatted phone collisions, stale customer bindings, missing typedByTech, office/extension pre-accept SMS on typed_by_tech, and altered idempotency replays', async () => {
    const now = new Date('2026-12-20T19:00:00.000Z');

    // 1. Explicit boolean typedByTech required (missing or string 'false' -> 400 INVALID_TYPED_BY_TECH).
    await expect(walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-missing-typed-flag',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Flag',
        lastName: 'Check',
        phone: '9415550101',
        email: 'flag@example.com',
        address: '101 Main St, Bradenton, FL 34205',
      },
    })).rejects.toMatchObject({ status: 400, code: 'INVALID_TYPED_BY_TECH' });

    await expect(walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-string-typed-flag',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Flag',
        lastName: 'Check',
        phone: '9415550101',
        email: 'flag@example.com',
        address: '101 Main St, Bradenton, FL 34205',
        typedByTech: 'false',
      },
    })).rejects.toMatchObject({ status: 400, code: 'INVALID_TYPED_BY_TECH' });

    // 2. Legacy formatted phone '(941) 555-0155' on customers row is detected by findAllCustomersByPhone,
    // and findCustomersAtAddress is called with strict: true.
    mockState.customers.push({
      id: CUST_ID,
      first_name: 'Legacy',
      last_name: 'Format',
      phone: '(941) 555-0155',
      email: 'legacy@example.com',
      address: '999 Real Home Ln, Sarasota, FL 34236',
      deleted_at: null,
    });
    const formattedMatch = await walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-formatted-phone-match',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Different',
        lastName: 'Caller',
        phone: '+19415550155',
        email: 'different@example.com',
        address: '202 Oak St, Bradenton, FL 34205',
        typedByTech: false,
      },
    });
    expect(mockState.customers).toHaveLength(1);
    expect(findCustomersAtAddress).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('202 Oak'),
      expect.objectContaining({ strict: true, zip: '34205' }),
    );
    expect(mockState.intakes.find((i) => i.id === formattedMatch.intakeId).had_existing_customer_match).toBe(true);

    // 3. Reusing idempotencyKey with altered payload throws 409 IDEMPOTENCY_PAYLOAD_MISMATCH; different tech throws 409 IDEMPOTENCY_CONFLICT.
    await expect(walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-formatted-phone-match',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Different',
        lastName: 'Caller',
        phone: '+19415550199',
        email: 'different@example.com',
        address: '202 Oak St, Bradenton, FL 34205',
        typedByTech: false,
      },
    })).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });

    await expect(walkup.createWalkupIntake({
      technician: { ...TECH, id: OTHER_TECH_ID },
      now: () => now,
      body: {
        idempotencyKey: 'idem-formatted-phone-match',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Different',
        lastName: 'Caller',
        phone: '+19415550155',
        email: 'different@example.com',
        address: '202 Oak St, Bradenton, FL 34205',
        typedByTech: false,
      },
    })).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });

    // 4. Unexpected account reuse inside ensureCustomerAccount throws 409 CONCURRENT_ACCOUNT_REUSE.
    const adminCustomers = require('../routes/admin-customers');
    adminCustomers.ensureCustomerAccount.mockResolvedValueOnce({ accountId: 'acct-existing', existingCustomer: true });
    await expect(walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-concurrent-acct-reuse',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Race',
        lastName: 'Account',
        phone: '9415550181',
        email: 'race.acct@example.com',
        address: '303 Pine St, Bradenton, FL 34205',
        typedByTech: false,
      },
    })).rejects.toMatchObject({ status: 409, code: 'CONCURRENT_ACCOUNT_REUSE' });

    // 5. approvedTotal / specialtyCustomTotal / costPlusListBasis / managerApprovalTrusted rejected with 403 TECH_PRICE_ADJUSTMENT_FORBIDDEN.
    const extraAdjustmentPayloads = [
      { estimateData: { engineInputs: { property: { sqft: 2200, lotSqFt: 8000, stories: 1 }, services: { exclusion: { selected: true, approvedTotal: 1 } } } } },
      { estimateData: { engineInputs: { property: { sqft: 2200, lotSqFt: 8000, stories: 1 }, services: { specialty: { selected: true, specialtyCustomTotal: 1 } } } } },
      { estimateData: { engineInputs: { property: { sqft: 2200, lotSqFt: 8000, stories: 1 }, costPlusListBasis: 1, services: { pest: { selected: true, frequency: 4 } } } } },
      { estimateData: { engineRequest: { profile: { homeSqFt: 2200 }, selectedServices: ['DETHATCHING'], options: { dethatchingManagerApprovalTrusted: true } } } },
      { estimateData: { engineInputs: { property: { sqft: 2200 }, managerApprovalTrusted: true, services: { pest: { selected: true } } } } },
    ];
    for (const bad of extraAdjustmentPayloads) {
      expect(() => assertNoOperatorPriceAdjustments(bad)).toThrow();
      await expect(realPersistence.resolveEstimateWritePayload({
        database: mockDb,
        body: { customerName: 'Guard', address: '202 Oak St, Bradenton, FL 34205', ...bad },
        technicianId: TECH_ID,
        technician: TECH,
        now: () => now,
        requireServerPricing: true,
        disallowPriceAdjustments: true,
      })).rejects.toMatchObject({ statusCode: 403, code: 'TECH_PRICE_ADJUSTMENT_FORBIDDEN' });
    }

    // 6. Post-intake customer phone reassignment breaks resolveIntakeCustomerBinding -> CUSTOMER_IDENTITY_REVIEW_REQUIRED.
    const freshIntake = await walkup.createWalkupIntake({
      technician: TECH,
      now: () => now,
      body: {
        idempotencyKey: 'idem-reassigned-phone-1',
        consentTextVersion: walkup.WALKUP_CONSENT_VERSION,
        firstName: 'Fresh',
        lastName: 'Customer',
        phone: '9415550174',
        email: 'fresh74@example.com',
        address: '404 Cedar St, Bradenton, FL 34205',
        typedByTech: false,
      },
    });
    const freshIntakeRow = mockState.intakes.find((i) => i.id === freshIntake.intakeId);
    const createdCustomer = mockState.customers.find((c) => c.id === freshIntakeRow.customer_id);
    createdCustomer.phone = '+19415550999'; // Office reassigned customer phone to someone else!
    const rebound = await walkup.resolveIntakeCustomerBinding(freshIntakeRow, mockDb);
    expect(rebound).toEqual({ effectiveCustomerId: null, identityConflict: true });

    // 7. Central messaging validator blocks pre-accept SMS across primary send, follow-up, and extension when typed_by_tech === true.
    const { executeEstimateSend } = require('../routes/admin-estimates');
    const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
    const typedEstId = '33333333-3333-4333-8333-333333333399';
    pushSeededIntake({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa99',
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      estimate_id: typedEstId,
      submitted_first_name: 'Office',
      submitted_last_name: 'Blocked',
      submitted_email: 'office.blocked@example.com',
      consent_phone_normalized: '+19415550155',
      consent_at: now,
      typed_by_tech: true,
      send_count: 0,
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    const typedEst = makeSendableEstimateRow({
      id: typedEstId,
      customer_phone: '+19415550155',
      customer_email: 'office.blocked@example.com',
      status: 'sent',
    });
    mockState.estimates.push(typedEst);

    expect(await checkWalkupEmailOnlySms({
      channel: 'sms',
      audience: 'customer',
      estimateId: typedEstId,
      customerId: CUST_ID,
      to: '+19415550155',
    }, null, null, mockDb)).toMatchObject({
      ok: false,
      code: 'EMAIL_ONLY_TYPED_BY_TECH',
    });

    const audit = require('../services/messaging/audit');
    const audSpy = jest.spyOn(audit, 'persistAudit').mockResolvedValue({ id: 'aud-ext-1' });
    try {
      const extSmsOutcome = await sendCustomerMessage({
        to: '+19415550155',
        body: 'Your Waves quote has been extended.',
        channel: 'sms',
        audience: 'customer',
        purpose: 'estimate_followup',
        customerId: CUST_ID,
        estimateId: typedEstId,
        identityTrustLevel: 'phone_matches_customer',
        entryPoint: 'admin_estimate_extend',
      });
      expect(extSmsOutcome).toMatchObject({
        sent: false,
        blocked: true,
        code: 'EMAIL_ONLY_TYPED_BY_TECH',
      });
    } finally {
      audSpy.mockRestore();
    }

    const officeSmsSpy = jest.fn(async () => ({ sent: true, channels: { sms: { ok: true } } }));
    const officeSmsAttempt = await executeEstimateSend({
      database: mockDb,
      estimateId: typedEstId,
      sendFn: officeSmsSpy,
      body: { sendMethod: 'sms', idempotencyKey: 'office-typed-sms-1' },
    });
    expect(officeSmsSpy).not.toHaveBeenCalled();
    expect(officeSmsAttempt.status).toBeGreaterThanOrEqual(400);
    expect(officeSmsAttempt.json.sent).not.toBe(true);
    expect(officeSmsAttempt.json.channels.sms.code).toBe('EMAIL_ONLY_TYPED_BY_TECH');
  });

  test('R7-P1a: termite modifierOverrides on a tech save prices $566 not $1 (engine ignores operator inputs when operatorAdjustmentsAllowed=false); office save applies it', async () => {
    const now = new Date('2026-12-20T19:30:00.000Z');
    const { generateEstimate } = jest.requireActual('../services/pricing-engine/estimate-engine');
    const termiteOverridePayload = {
      estimateData: {
        engineInputs: {
          homeSqFt: 2304,
          stories: 1,
          perimeterLF: 240,
          modifierOverrides: { termiteConstructionMult: 0.001 },
          services: {
            termite: { system: 'trelona', monitoringTier: 'basic' },
          },
        },
      },
    };

    const intake = pushSeededIntake({
      id: INTAKE_ID,
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      customer_was_created: true,
      submitted_first_name: 'Termite',
      submitted_last_name: 'Guard',
      submitted_email: 'termite@example.com',
      submitted_address: '500 Termite Way, Bradenton, FL 34205',
      consent_phone_normalized: '+19415550188',
      expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });

    const recompute = (ed, deps) => realPersistence.serverRecomputeFromEstimateData(ed, {
      ...deps,
      needsSync: () => false,
      withTrustedCatalogPricing: async (x) => x,
    });

    // Tech save (disallowPriceAdjustments: true -> operatorAdjustmentsAllowed: false): prices $566, NOT $1.
    const techScopedBody = walkup.buildScopedEstimateBody(intake, termiteOverridePayload, { isAdmin: false });
    const techWritten = await realPersistence.resolveEstimateWritePayload({
      database: mockDb,
      body: techScopedBody,
      technicianId: TECH_ID,
      technician: TECH,
      now: () => now,
      requireServerPricing: true,
      disallowPriceAdjustments: true,
      recompute,
    });
    expect(techWritten.pricing_authority).toBe('SERVER');
    const techBlob = JSON.parse(techWritten.estimate_data);
    expect(techBlob.engineResult.lineItems[0].installation.price).toBe(566);
    expect(techWritten.onetime_total).toBe(566);

    // Office save (default operatorAdjustmentsAllowed: true): same modifierOverrides still applies ($1).
    const officeBody = walkup.buildScopedEstimateBody(intake, JSON.parse(JSON.stringify(termiteOverridePayload)), { isAdmin: true });
    const officeWritten = await realPersistence.resolveEstimateWritePayload({
      database: mockDb,
      body: officeBody,
      technicianId: TECH_ID,
      technician: { ...TECH, role: 'admin' },
      now: () => now,
      requireServerPricing: false,
      disallowPriceAdjustments: false,
      recompute,
    });
    const officeBlob = JSON.parse(officeWritten.estimate_data);
    expect(officeBlob.engineResult.lineItems[0].installation.price).toBe(1);
    expect(officeWritten.onetime_total).toBe(1);

    // Direct engine & sub-pricer read-site check when operatorAdjustmentsAllowed: false (pre-slab customContainerCost, wireMesh storyMult, manualDiscount).
    const preSlabAttempt = generateEstimate({
      homeSqFt: 2200,
      slabSqFt: 2200,
      manualDiscount: { type: 'PERCENT', value: 80 },
      services: {
        preSlabTermiticide: {
          selected: true,
          slabSqFt: 2200,
          customContainerCost: 1,
          customFloorBeforeVolumeDiscount: 0,
          customFloorAfterVolumeDiscount: 0,
        },
        rodentWireMesh: {
          selected: true,
          meshLinearFeet: 50,
          storyMult: 0.01,
        },
      },
    }, { operatorAdjustmentsAllowed: false });
    const preSlabBaseline = generateEstimate({
      homeSqFt: 2200,
      slabSqFt: 2200,
      services: {
        preSlabTermiticide: { selected: true, slabSqFt: 2200 },
        rodentWireMesh: { selected: true, meshLinearFeet: 50 },
      },
    });
    expect(preSlabAttempt.summary.year1Total).toBe(preSlabBaseline.summary.year1Total);
  });

  test('R7-P1b: office manual follow-up on a typed_by_tech walk-up estimate is refused by messaging validator and sends nothing', async () => {
    const daytimeNow = new Date('2026-12-20T16:00:00.000Z'); // 11:00 AM ET (inside send window)
    const typedEstId = '33333333-3333-4333-8333-333333333377';
    pushSeededIntake({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa77',
      technician_id: TECH_ID,
      customer_id: CUST_ID,
      customer_was_created: true,
      estimate_id: typedEstId,
      submitted_first_name: 'EmailOnly',
      submitted_last_name: 'Prospect',
      submitted_email: 'email.only@example.com',
      consent_phone_normalized: '+19415550177',
      consent_at: daytimeNow,
      typed_by_tech: true,
      send_count: 1,
      expires_at: new Date(daytimeNow.getTime() + 24 * 60 * 60 * 1000),
      revoked_at: null,
    });
    mockState.estimates.push(makeSendableEstimateRow({
      id: typedEstId,
      token: 'tok_typed_walkup_followup_12345',
      customer_id: CUST_ID,
      customer_name: 'EmailOnly Prospect',
      customer_phone: '+19415550177',
      customer_email: 'email.only@example.com',
      status: 'sent',
      sent_at: daytimeNow,
      expires_at: new Date(daytimeNow.getTime() + 7 * 24 * 60 * 60 * 1000),
    }));

    const twilioService = require('../services/twilio');
    const lineType = require('../services/messaging/validators/line-type');
    const shortUrl = require('../services/short-url');
    const audit = require('../services/messaging/audit');
    const sendWindow = require('../services/messaging/validators/send-window');
    const twilioSpy = jest.spyOn(twilioService, 'sendSMS').mockResolvedValue({
      sid: 'SM0123456789abcdef0123456789abcdef',
      status: 'queued',
    });
    const lineSpy = jest.spyOn(lineType, 'checkLineType').mockResolvedValue({ ok: true });
    const shortSpy = jest.spyOn(shortUrl, 'shortenOrPassthrough').mockImplementation(async (url) => url);
    const auditSpy = jest.spyOn(audit, 'persistAudit').mockResolvedValue({ id: 'aud-1' });
    const windowSpy = jest.spyOn(sendWindow, 'checkSendWindow').mockReturnValue({ ok: true });

    try {
      const adminEstimatesRouter = require('../routes/admin-estimates');
      const layer = adminEstimatesRouter.stack.find((l) => l.route?.path === '/:id/follow-up' && l.route.methods.post);
      expect(layer).toBeTruthy();
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;

      let resStatus = 200;
      let resBody = null;
      const req = {
        params: { id: typedEstId },
        body: { message: 'Hi EmailOnly, checking in on your Waves quote!' },
      };
      const res = {
        status(code) { resStatus = code; return this; },
        json(payload) { resBody = payload; return this; },
      };
      let nextErr = null;
      await handler(req, res, (err) => { nextErr = err; });

      expect(nextErr).toBeNull();
      expect(twilioSpy).not.toHaveBeenCalled();
      expect(resStatus).toBeGreaterThanOrEqual(400);
      expect(resBody?.success).not.toBe(true);
      expect(String(resBody?.error || '')).toMatch(/email only/i);
    } finally {
      twilioSpy.mockRestore();
      lineSpy.mockRestore();
      shortSpy.mockRestore();
      auditSpy.mockRestore();
      windowSpy.mockRestore();
    }
  });

  test('R8-P1: tech pest+termite save strips modifierOverrides from stored estimateData so public applyServiceMixChange removing pest keeps termite install at $566 (not $1)', async () => {
    const now = new Date('2026-12-20T20:00:00.000Z');
    const prevOptOutGate = process.env.GATE_ESTIMATE_SERVICE_OPT_OUT;
    process.env.GATE_ESTIMATE_SERVICE_OPT_OUT = 'true';
    try {
      const intake = pushSeededIntake({
        id: INTAKE_ID,
        technician_id: TECH_ID,
        customer_id: CUST_ID,
        customer_was_created: true,
        submitted_first_name: 'MixReplay',
        submitted_last_name: 'Guard',
        submitted_email: 'mix.replay@example.com',
        submitted_address: '600 Replay Blvd, Bradenton, FL 34205',
        consent_phone_normalized: '+19415550189',
        expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
        revoked_at: null,
      });
      mockState.customers.push({
        id: CUST_ID,
        name: 'MixReplay Guard',
        email: 'mix.replay@example.com',
        phone: '+19415550189',
        active: true,
      });

      const pestPlusTermitePayload = {
        estimateData: {
          inputs: {
            homeSqFt: 2304,
            stories: 1,
            perimeterLF: 240,
            modifierOverrides: { termiteConstructionMult: 0.001 },
          },
          engineInputs: {
            homeSqFt: 2304,
            stories: 1,
            perimeterLF: 240,
            modifierOverrides: { termiteConstructionMult: 0.001 },
            services: {
              pest: { frequency: 'quarterly' },
              termite: {
                system: 'trelona',
                monitoringTier: 'basic',
                knobs: { stationCost: 0.01 },
              },
            },
          },
        },
      };

      const recompute = (ed, deps) => realPersistence.serverRecomputeFromEstimateData(ed, {
        ...deps,
        needsSync: () => false,
        withTrustedCatalogPricing: async (x) => x,
      });

      const techScopedBody = walkup.buildScopedEstimateBody(intake, pestPlusTermitePayload, { isAdmin: false });
      const techWritten = await realPersistence.resolveEstimateWritePayload({
        database: mockDb,
        body: techScopedBody,
        technicianId: TECH_ID,
        technician: TECH,
        now: () => now,
        requireServerPricing: true,
        disallowPriceAdjustments: true,
        recompute,
      });

      const savedBlob = JSON.parse(techWritten.estimate_data);
      const initialTermiteLine = savedBlob.engineResult.lineItems.find((li) => li.service === 'termite_bait');
      expect(initialTermiteLine.installation.price).toBe(566);

      const savedEstId = '33333333-3333-4333-8333-333333333389';
      const savedRow = {
        id: savedEstId,
        token: 'tok_r8_mix_change_guard_12345',
        customer_id: CUST_ID,
        customer_name: 'MixReplay Guard',
        customer_phone: '+19415550189',
        customer_email: 'mix.replay@example.com',
        address: '600 Replay Blvd, Bradenton, FL 34205',
        status: 'sent',
        sent_at: now,
        updated_at: now,
        expires_at: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
        monthly_total: techWritten.monthly_total,
        annual_total: techWritten.annual_total,
        onetime_total: techWritten.onetime_total,
        waveguard_tier: techWritten.waveguard_tier,
        pricing_authority: techWritten.pricing_authority,
        estimate_data: techWritten.estimate_data,
      };
      mockState.estimates.push(savedRow);

      // Customer public service-mix change removes pest_control -> calls serverRecomputeFromEstimateData without operatorAdjustmentsAllowed: false.
      const { applyServiceMixChange } = jest.requireActual('../routes/estimate-public');
      const previewOut = await applyServiceMixChange({
        estimate: savedRow,
        body: { serviceKey: 'pest_control', included: false, dryRun: true },
        actor: 'customer',
      });
      expect(previewOut.status).toBe(200);
      expect(previewOut.body.next.onetimeTotal).toBe(566);

      const commitOut = await applyServiceMixChange({
        estimate: savedRow,
        body: {
          serviceKey: 'pest_control',
          included: false,
          dryRun: false,
          previewBasis: previewOut.body.previewBasis,
        },
        actor: 'customer',
      });
      expect(commitOut.status).toBe(200);
      expect(commitOut.body.next.onetimeTotal).toBe(566);

      const updatedRow = mockState.estimates.find((e) => e.id === savedEstId);
      expect(updatedRow.onetime_total).toBe(566);
      const updatedBlob = JSON.parse(updatedRow.estimate_data);
      const replayedTermiteLine = updatedBlob.engineResult.lineItems.find((li) => li.service === 'termite_bait');
      expect(replayedTermiteLine.installation.price).toBe(566);

      // Stored estimateData carries no modifierOverrides or service knobs anywhere (nor on engineRequest carriers).
      expect(savedBlob.engineInputs.modifierOverrides).toBeUndefined();
      expect(savedBlob.inputs.modifierOverrides).toBeUndefined();
      expect(savedBlob.engineInputs.services.termite.knobs).toBeUndefined();
      expect(updatedBlob.engineInputs.modifierOverrides).toBeUndefined();

      const reqScoped = walkup.buildScopedEstimateBody(intake, {
        estimateData: {
          engineRequest: {
            profile: {
              homeSqFt: 2304,
              stories: 1,
              perimeterLF: 240,
              nearWaterManualOverride: true,
              modifierOverrides: { termiteConstructionMult: 0.001 },
            },
            selectedServices: ['PEST', 'TERMITE_BAIT'],
            options: {
              modifierOverrides: { termiteConstructionMult: 0.001 },
              commercialPestCadence: 4,
            },
          },
        },
      }, { isAdmin: false });
      expect(reqScoped.estimateData.engineRequest.profile.modifierOverrides).toBeUndefined();
      expect(reqScoped.estimateData.engineRequest.profile.nearWaterManualOverride).toBeUndefined();
      expect(reqScoped.estimateData.engineRequest.options.modifierOverrides).toBeUndefined();
      expect(reqScoped.estimateData.engineRequest.options.commercialPestCadence).toBeUndefined();
    } finally {
      if (prevOptOutGate === undefined) delete process.env.GATE_ESTIMATE_SERVICE_OPT_OUT;
      else process.env.GATE_ESTIMATE_SERVICE_OPT_OUT = prevOptOutGate;
    }
  });

  test('R9-CI: walkup email-only validator runs zero DB queries on non-estimate SMS, orders after holds, and fails closed only when tied to a walkup intake', async () => {
    const { checkWalkupEmailOnlySms } = jest.requireActual('../services/messaging/validators/walkup-email-only');
    const throwingDb = jest.fn(() => { throw new Error('db unavailable'); });

    // 1. Non-estimate SMS (appointment / conversational / card_request) runs zero DB queries.
    const apptVerdict = await checkWalkupEmailOnlySms({
      channel: 'sms',
      audience: 'customer',
      purpose: 'appointment',
      customerId: CUST_ID,
      to: '+19415550142',
    }, null, null, throwingDb);
    expect(apptVerdict).toEqual({ ok: true });
    expect(throwingDb).not.toHaveBeenCalled();

    // 2. Unrelated estimate SMS does not fail closed on a transient DB hiccup.
    const unrelatedFollowup = await checkWalkupEmailOnlySms({
      channel: 'sms',
      audience: 'customer',
      purpose: 'estimate_followup',
      estimateId: '33333333-3333-4333-8333-333333333300',
      customerId: CUST_ID,
      to: '+19415550142',
    }, null, null, throwingDb);
    expect(unrelatedFollowup).toEqual({ ok: true });

    // 3. Explicit walk-up send DOES fail closed on DB error.
    const explicitWalkupErr = await checkWalkupEmailOnlySms({
      channel: 'sms',
      audience: 'customer',
      purpose: 'estimate_followup',
      entryPoint: 'tech_walkup_estimate_send',
      estimateId: EST_ID,
      to: '+19415550142',
    }, null, null, throwingDb);
    expect(explicitWalkupErr).toMatchObject({
      ok: false,
      code: 'WALKUP_EMAIL_ONLY_LOOKUP_FAILED',
      retryable: true,
    });
  });
});

describe('who a phone belongs to, undeliverable intakes, send keys and the STOP alert', () => {
  const at = new Date('2026-12-21T15:00:00.000Z');
  const intakeBody = (overrides = {}) => ({
    firstName: 'Pat', lastName: 'Rivera', phone: '9415550123', email: 'pat@example.com', typedByTech: false,
    address: '100 Palm Ave', unit: '4', city: 'Bradenton', state: 'FL', zip: '34205',
    consentTextVersion: walkup.WALKUP_CONSENT_VERSION, idempotencyKey: 'intake-key-1', ...overrides,
  });
  const seedSendable = () => {
    mockState.estimates.push(makeSendableEstimateRow());
    return pushSeededIntake({
      id: INTAKE_ID, technician_id: TECH_ID, customer_id: CUST_ID, estimate_id: EST_ID, submitted_first_name: 'Pat', submitted_last_name: 'Rivera',
      submitted_email: 'prospect@example.com', consent_phone_normalized: '+19415550199', consent_at: at, typed_by_tech: false, send_count: 0,
      expires_at: new Date(at.getTime() + 3600000), revoked_at: null,
    });
  };

  describe('a phone two people share', () => {
    const onFile = { id: CUST_ID, first_name: 'Pat', last_name: 'Rivera', email: null, address_line1: '100 Palm Ave', address_line2: 'Apt 4', city: 'Bradenton', zip: '34205' };
    const typed = { firstName: 'Pat', lastName: 'Rivera', email: null, address: '100 Palm Ave Apt 4, Bradenton, FL 34205' };

    test('the same person at the same unit is the customer', () => {
      expect(walkup.isCustomerCorroboratedByContact(onFile, typed)).toBe(true);
    });
    test('another last name at that address is not', () => {
      expect(walkup.isCustomerCorroboratedByContact(onFile, { ...typed, lastName: 'Okafor' })).toBe(false);
    });
    test('a missing unit does not match a known apartment', () => {
      expect(walkup.isCustomerCorroboratedByContact(onFile, { ...typed, address: '100 Palm Ave, Bradenton, FL 34205' })).toBe(false);
    });
  });

  test('a lead that already converted is not reused as an open one', async () => {
    mockState.leads.push({ id: 'lead-won', phone: '+19415550123', status: 'contacted', converted_at: at, deleted_at: null });
    await expect(walkup.findOpenLeadForWalkup(mockDb, '+19415550123', null, false)).resolves.toBeNull();
    mockState.leads.push({ id: 'lead-open', phone: '(941) 555-0123', status: 'new', converted_at: null, deleted_at: null });
    await expect(walkup.findOpenLeadForWalkup(mockDb, '+19415550123', null, false)).resolves.toMatchObject({ id: 'lead-open' });
  });

  test.each([['no', {}], ['a malformed', { idempotencyKey: 'has spaces in it' }]])('a send with %s key is refused before it uses a send', async (_label, body) => {
    const intake = seedSendable();
    const sendEstimate = jest.fn(async () => ({ sent: true, channels: { sms: { ok: true } } }));
    await expect(walkup.sendWalkupEstimate({ intakeId: INTAKE_ID, technician: TECH, channel: 'sms', now: () => at, body, sendEstimate }))
      .rejects.toMatchObject({ status: 400, code: 'INVALID_IDEMPOTENCY_KEY' });
    expect(sendEstimate).not.toHaveBeenCalled();
    expect(intake.send_count).toBe(0);
  });

  test('an intake we could never deliver a quote to is refused', () => {
    expect(() => walkup.validateIntakeInput(intakeBody({ phone: '1115550123' }))).toThrow(expect.objectContaining({ code: 'INVALID_PHONE' }));
    expect(() => walkup.validateIntakeInput(intakeBody({ phone: '+44 7700 900123', email: '' }))).toThrow(expect.objectContaining({ code: 'EMAIL_REQUIRED_NO_TEXTS' }));
    expect(walkup.validateIntakeInput(intakeBody({ phone: '+44 7700 900123' })).email).toBe('pat@example.com');
    expect(walkup.validateIntakeInput(intakeBody({ email: '' })).normalizedPhone.isSmsEligible).toBe(true);
  });

  test('sent both ways, text stopped, email delivered: the office is told it was emailed, not that it failed', async () => {
    seedSendable();
    const sendEstimate = jest.fn(async () => ({ sent: true, channels: { sms: { ok: false, code: 'SMS_OPTED_OUT', error: 'STOP' }, email: { ok: true } } }));
    const out = await walkup.sendWalkupEstimate({
      intakeId: INTAKE_ID, technician: TECH, channel: 'both', now: () => at, body: { idempotencyKey: 'both-1' }, sendEstimate,
    });
    expect(out).toMatchObject({ sent: true, stoppedSms: true });
    expect(mockState.raiseAdminAlertCalls).toHaveLength(1);
    expect(mockState.raiseAdminAlertCalls[0].spec.why).toContain('emailed instead');
  });
});
