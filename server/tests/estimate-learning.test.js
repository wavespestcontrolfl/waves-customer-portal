/**
 * Draft→sent learning loop (estimator backlog PR4).
 *
 * Pins: lazy baseline capture on first PRE-SEND revise only (AI sources
 * only, post-send edits skipped, conflict = counter bump), the pure edit
 * summary (totals/contact/address/tier/interest/service-key diffs, the
 * no-baseline ⇒ sent-unedited rule, non-comparable service shapes), and
 * the first-send-only sent event with lane pulled from the baseline's
 * estimatorEngine snapshot after a revise destroyed it on the live row.
 */

let mockDbState;

function freshDbState() {
  return {
    estimates: [],
    baselines: [],
    inserts: [],
    updates: [],
    deletes: [],
  };
}

jest.mock('../models/db', () => {
  const builderFor = (table) => {
    const state = { table, insert: null, conflicted: false, wheres: [] };
    const builder = {
      insert(payload) {
        state.insert = payload;
        return builder;
      },
      onConflict() {
        return builder;
      },
      ignore() {
        mockDbState.inserts.push({ table, payload: state.insert });
        if (table === 'estimate_draft_baselines') {
          state.conflicted = mockDbState.baselines.some(
            (row) => row.estimate_id === state.insert.estimate_id,
          );
        }
        return builder;
      },
      returning: async () => (state.conflicted ? [] : [{ id: 'new-row' }]),
      where(cond) {
        state.wheres.push(cond);
        return builder;
      },
      first: async () => {
        if (table === 'knex_migrations') return mockDbState.migrationRow || null;
        const rows = table === 'estimates' ? mockDbState.estimates : mockDbState.baselines;
        const cond = state.wheres[0] || {};
        const key = cond.id !== undefined ? 'id' : 'estimate_id';
        return rows.find((row) => row[key] === cond[key]) || null;
      },
      update: async (payload) => {
        mockDbState.updates.push({ table, payload, where: state.wheres[0] });
        return 1;
      },
      del: async () => {
        mockDbState.deletes.push({ table, where: state.wheres[0] });
        return 1;
      },
    };
    return builder;
  };
  const mock = jest.fn((table) => builderFor(table));
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.raw = jest.fn((sql) => ({ __raw: sql }));
  return mock;
});
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const {
  computeEditSummary,
  recordPreSendRevision,
  recordSentLearningEvent,
  resetDraftBaseline,
  _private,
} = require('../services/estimate-learning');

beforeEach(() => {
  jest.clearAllMocks();
  mockDbState = freshDbState();
  // Deterministic cutover per test: the module caches the ledger cutover
  // for the process lifetime, and a well-known default keeps the fixtures
  // (no created_at or far-future created_at) on the post-cutover branch.
  _private.resetLedgerCutoverCache();
  mockDbState.migrationRow = { migration_time: '2026-07-01T00:00:00Z' };
});

function baselineRow(overrides = {}) {
  return {
    estimate_id: 'est-1',
    source: 'estimator_engine',
    capture_point: 'first_revise',
    revise_count: 1,
    baseline_estimate_data: {
      engineInputs: { services: { pest: {}, lawn: {} } },
      estimatorEngine: { lane: 'yellow' },
    },
    baseline_fields: {
      address: '123 Main St, Bradenton, FL',
      customer_name: 'Caller Name',
      customer_phone: '9415550100',
      customer_email: null,
      monthly_total: 79,
      annual_total: 948,
      onetime_total: 0,
      waveguard_tier: 'Bronze',
      service_interest: 'Pest + Lawn',
      category: 'RESIDENTIAL',
      notes_digest: 'e3b0c44298fc1c14',
      show_one_time_option: false,
      bill_by_invoice: false,
    },
    ...overrides,
  };
}

function sentRow(overrides = {}) {
  return {
    id: 'est-1',
    source: 'estimator_engine',
    sent_at: '2026-07-18T10:00:00Z',
    address: '123 Main St, Bradenton, FL',
    customer_name: 'Caller Name',
    customer_phone: '9415550100',
    customer_email: null,
    monthly_total: '79.00',
    annual_total: '948.00',
    onetime_total: '0',
    waveguard_tier: 'Bronze',
    service_interest: 'Pest + Lawn',
    category: 'RESIDENTIAL',
    estimate_data: {
      engineRequest: { services: { pest: {}, lawn: {} } },
    },
    ...overrides,
  };
}

describe('computeEditSummary', () => {
  test('no baseline ⇒ never revised ⇒ sent unedited', () => {
    const summary = computeEditSummary({ baseline: null, sentRow: sentRow() });
    expect(summary).toEqual({ reviseCount: 0, baselineCapture: null, sentUnedited: true });
  });

  test('identical baseline and sent row records the save without marking it edited', () => {
    const summary = computeEditSummary({ baseline: baselineRow(), sentRow: sentRow() });
    expect(summary.reviseCount).toBe(1);
    expect(summary.totalsChanged).toBeUndefined();
    expect(summary.servicesComparable).toBe(true);
    // A no-op save with identical fields and comparable services counts as unedited.
    expect(summary.sentUnedited).toBe(true);
  });

  test('non-comparable services stay marked edited even when scalar totals match', () => {
    const summary = computeEditSummary({
      baseline: baselineRow({ baseline_estimate_data: { freeform: true } }),
      sentRow: sentRow(),
    });
    expect(summary.servicesComparable).toBe(false);
    expect(summary.sentUnedited).toBe(false);
  });

  test('totals, address, and service-key changes are itemized', () => {
    const summary = computeEditSummary({
      baseline: baselineRow(),
      sentRow: sentRow({
        monthly_total: '92.50',
        address: '456 Other Rd, Parrish, FL',
        estimate_data: { engineRequest: { services: { pest: {}, mosquito: {} } } },
      }),
    });
    expect(summary.totalsChanged.monthly_total).toEqual({ from: 79, to: 92.5 });
    expect(summary.totalsChanged.annual_total).toBeUndefined();
    expect(summary.addressChanged).toBe(true);
    expect(summary.servicesAdded).toEqual(['mosquito']);
    expect(summary.servicesRemoved).toEqual(['lawn']);
    expect(summary.sentUnedited).toBe(false);
  });

  test('string-vs-number totals and whitespace/case contact noise do not diff', () => {
    const summary = computeEditSummary({
      baseline: baselineRow(),
      sentRow: sentRow({ customer_name: '  caller  NAME ', monthly_total: 79 }),
    });
    expect(summary.totalsChanged).toBeUndefined();
    expect(summary.contactChanged).toBeUndefined();
  });

  test('unparseable service shapes report non-comparable, never a false empty diff', () => {
    const summary = computeEditSummary({
      baseline: baselineRow({ baseline_estimate_data: { freeform: true } }),
      sentRow: sentRow(),
    });
    expect(summary.servicesComparable).toBe(false);
    expect(summary.servicesAdded).toBeUndefined();
    expect(summary.servicesRemoved).toBeUndefined();
  });

  test('admin-builder service codes are translated to engine keys before the diff', () => {
    const summary = computeEditSummary({
      baseline: baselineRow(),
      sentRow: sentRow({
        // Admin revise persists the raw /calculate-estimate payload: an
        // ARRAY of builder codes (PEST), not the engine's object map (pest).
        estimate_data: { engineRequest: { profile: {}, selectedServices: ['PEST', 'MOSQUITO', 'PEST'], options: {} } },
      }),
    });
    expect(summary.servicesComparable).toBe(true);
    expect(summary.servicesAdded).toEqual(['mosquito']);
    expect(summary.servicesRemoved).toEqual(['lawn']);
  });

  test('the same services under builder codes are not a service change', () => {
    const summary = computeEditSummary({
      baseline: baselineRow({
        baseline_estimate_data: { engineInputs: { services: { pest: {}, oneTimePest: {}, rodentBait: {} } } },
      }),
      sentRow: sentRow({
        estimate_data: { engineRequest: { selectedServices: ['RODENT_BAIT', 'OT_PEST', 'PEST'] } },
      }),
    });
    expect(summary.servicesComparable).toBe(true);
    expect(summary.servicesAdded).toBeUndefined();
    expect(summary.servicesRemoved).toBeUndefined();
  });

  test('codes the translator does not know are not comparable, never a false change', () => {
    const summary = computeEditSummary({
      baseline: baselineRow(),
      sentRow: sentRow({ estimate_data: { engineRequest: { selectedServices: ['NOT_A_SERVICE'] } } }),
    });
    expect(summary.servicesComparable).toBe(false);
    expect(summary.servicesAdded).toBeUndefined();
    expect(summary.servicesRemoved).toBeUndefined();
  });

  test('engine key aliases are one service on both sides', () => {
    const summary = computeEditSummary({
      baseline: baselineRow({
        baseline_estimate_data: { engineInputs: { services: { termiteBait: {}, palm: {}, preSlabTermidor: {} } } },
      }),
      sentRow: sentRow({
        estimate_data: { engineRequest: { profile: {}, selectedServices: ['TERMITE_BAIT', 'PALM_INJECTION', 'PRESLAB'], options: {} } },
      }),
    });
    expect(summary.servicesComparable).toBe(true);
    expect(summary.servicesAdded).toBeUndefined();
    expect(summary.servicesRemoved).toBeUndefined();
  });

  test('the same property in another format is not an address change', () => {
    const same = (a, b) => computeEditSummary({
      baseline: baselineRow({ baseline_fields: { ...baselineRow().baseline_fields, address: a } }),
      sentRow: sentRow({ address: b }),
    }).addressChanged;
    expect(same('123 Main St, Bradenton, FL', '123 Main Street, Bradenton, FL 34205, USA')).toBeUndefined();
    expect(same('123 East Oak St, Bradenton, FL', '123 E Oak Street, Bradenton, FL 34205')).toBeUndefined();
    expect(same('123 Main St, Bradenton 34205', '123 Main St, Bradenton, FL 34205, USA')).toBeUndefined();
    // The builder often stores the street line alone.
    expect(same('123 Main St, Bradenton, FL 34205', '123 main st')).toBeUndefined();
    // The same unit in another spelling.
    expect(same('123 Main St #4, Bradenton, FL', '123 Main St Unit 4, Bradenton, FL 34205')).toBeUndefined();
    expect(same(null, null)).toBeUndefined();
    // Another house, street, direction, city or ZIP is a real change.
    expect(same('123 Main St, Bradenton, FL', '125 Main St, Bradenton, FL')).toBe(true);
    expect(same('123 Main St, Bradenton, FL', '123 Oak St, Bradenton, FL')).toBe(true);
    expect(same('123 East Oak St, Bradenton, FL', '123 East Pine St, Bradenton, FL 34205')).toBe(true);
    expect(same('123 Oak St, Bradenton, FL', '123 Oak Ave, Bradenton, FL')).toBe(true);
    expect(same('123 Main St, Bradenton, FL', '123 Main St, Sarasota, FL')).toBe(true);
    expect(same('123 Main St, Bradenton, FL 34205', '123 Main St, Bradenton, FL 34219')).toBe(true);
    expect(same('123 Main St, Bradenton, FL', '123 Main St, Bradenton, GA')).toBe(true);
    // A unit added, dropped or changed is a real change.
    expect(same('123 Main St, Bradenton, FL', '123 Main St Apt 4, Bradenton, FL 34205')).toBe(true);
    expect(same('123 Main St Apt 4, Bradenton, FL', '123 Main St, Bradenton, FL')).toBe(true);
    expect(same('123 Main St #4, Bradenton, FL', '123 Main St #5, Bradenton, FL')).toBe(true);
    expect(same('123 Main St', '123 Main St #1234')).toBe(true);
    // One side missing.
    expect(same(null, '123 Main St')).toBe(true);
  });

  test('the display label counts only when the service keys cannot be compared', () => {
    const relabeled = { service_interest: 'Pest Control' };
    expect(computeEditSummary({ baseline: baselineRow(), sentRow: sentRow(relabeled) }).serviceInterestChanged).toBeUndefined();
    const summary = computeEditSummary({
      baseline: baselineRow({ baseline_estimate_data: { freeform: true } }),
      sentRow: sentRow(relabeled),
    });
    expect(summary.servicesComparable).toBe(false);
    expect(summary.serviceInterestChanged).toBe(true);
  });

  test('customer-visible note edits and legacy baselines without notes_digest stay marked edited', () => {
    const editedNotes = computeEditSummary({
      baseline: baselineRow(),
      sentRow: sentRow({ notes: 'Gate code 1234 — call before arrival' }),
    });
    expect(editedNotes.notesChanged).toBe(true);
    expect(editedNotes.sentUnedited).toBe(false);
    // Raw note text must never leak into edit_summary.
    expect(JSON.stringify(editedNotes)).not.toContain('Gate code');

    const legacyFields = { ...baselineRow().baseline_fields };
    delete legacyFields.notes_digest;
    const legacy = computeEditSummary({
      baseline: baselineRow({ baseline_fields: legacyFields }),
      sentRow: sentRow(),
    });
    expect(legacy.notesChanged).toBeUndefined();
    expect(legacy.sentUnedited).toBe(false);

    // Toggling customer-visible offer options (show_one_time_option / bill_by_invoice) counts as an edit.
    const toggledOption = computeEditSummary({
      baseline: baselineRow(),
      sentRow: sentRow({ show_one_time_option: true }),
    });
    expect(toggledOption.optionsChanged).toBe(true);
    expect(toggledOption.sentUnedited).toBe(false);
    const toggledInvoice = computeEditSummary({
      baseline: baselineRow(),
      sentRow: sentRow({ bill_by_invoice: true }),
    });
    expect(toggledInvoice.optionsChanged).toBe(true);
    expect(toggledInvoice.sentUnedited).toBe(false);
  });

  test('totals are compared as stored; a builder setup-fee-only shift is unedited only when baseline owed that exact fee', () => {
    const builderData = (oneTime, selectedServices = ['PEST']) => ({
      engineRequest: { selectedServices },
      result: { oneTime },
    });
    const pestBaselineWithFee = baselineRow({
      baseline_estimate_data: {
        engineInputs: { services: { pest: {} } },
        engineResult: { lineItems: [{ service: 'pest', type: 'recurring', initialFee: 99 }] },
      },
    });
    const summary = computeEditSummary({
      baseline: pestBaselineWithFee,
      sentRow: sentRow({ onetime_total: '99.00', estimate_data: builderData({ membershipFee: 99, total: 99 }) }),
    });
    // Raw stored delta and fee are kept for auditability, while sentUnedited stays true.
    expect(summary.totalsChanged.onetime_total).toEqual({ from: 0, to: 99 });
    expect(summary.sentSetupFee).toBe(99);
    expect(summary.setupFeeOnlyChange).toBe(true);
    expect(summary.sentUnedited).toBe(true);
    // Removing a fee waiver on the baseline is a real price edit, not a storage shift.
    const waivedBaseline = baselineRow({
      baseline_estimate_data: {
        engineInputs: { services: { pest: {} } },
        setupFeeQuote: { waived: true },
        engineResult: { lineItems: [{ service: 'pest', type: 'recurring', initialFee: 99 }] },
      },
    });
    const unwaived = computeEditSummary({
      baseline: waivedBaseline,
      sentRow: sentRow({ onetime_total: '99.00', estimate_data: builderData({ membershipFee: 99, total: 99 }) }),
    });
    expect(unwaived.setupFeeOnlyChange).toBeUndefined();
    expect(unwaived.sentUnedited).toBe(false);
    // Existing-customer membership waiver also blocks treating a restored setup fee as unedited.
    const existingCustBaseline = baselineRow({
      baseline_estimate_data: {
        engineInputs: { services: { pest: {} } },
        membershipSnapshot: { isExistingCustomer: true },
        engineResult: { lineItems: [{ service: 'pest', type: 'recurring', initialFee: 99 }] },
      },
    });
    const existingCustRestored = computeEditSummary({
      baseline: existingCustBaseline,
      sentRow: sentRow({ onetime_total: '99.00', estimate_data: builderData({ membershipFee: 99, total: 99 }) }),
    });
    expect(existingCustRestored.setupFeeOnlyChange).toBeUndefined();
    expect(existingCustRestored.sentUnedited).toBe(false);
    // Operator setup-fee waiver or string-reason zero setupFeeQuote also blocks marking a restored fee unedited.
    const operatorWaivedBaseline = baselineRow({
      baseline_estimate_data: {
        engineInputs: { services: { pest: {} } },
        operatorPriceAdjustment: { waiveSetupFee: true },
        engineResult: { lineItems: [{ service: 'pest', type: 'recurring', initialFee: 99 }] },
      },
    });
    expect(computeEditSummary({
      baseline: operatorWaivedBaseline,
      sentRow: sentRow({ onetime_total: '99.00', estimate_data: builderData({ membershipFee: 99, total: 99 }) }),
    }).sentUnedited).toBe(false);
    const stringWaivedBaseline = baselineRow({
      baseline_estimate_data: {
        engineInputs: { services: { pest: {} } },
        setupFeeQuote: { amount: 0, waived: 'returning_customer' },
        engineResult: { lineItems: [{ service: 'pest', type: 'recurring', initialFee: 99 }] },
      },
    });
    expect(computeEditSummary({
      baseline: stringWaivedBaseline,
      sentRow: sentRow({ onetime_total: '99.00', estimate_data: builderData({ membershipFee: 99, total: 99 }) }),
    }).sentUnedited).toBe(false);
    // Solo mosquito uses PEST.initialFee (99) even though the mosquito line lacks initialFee.
    const soloMosquitoBaseline = baselineRow({
      baseline_estimate_data: {
        engineInputs: { services: { mosquito: {} } },
        engineResult: { lineItems: [{ service: 'mosquito', type: 'recurring' }] },
      },
    });
    const soloMosquitoSent = computeEditSummary({
      baseline: soloMosquitoBaseline,
      sentRow: sentRow({ onetime_total: '99.00', estimate_data: builderData({ membershipFee: 99, total: 99 }, ['MOSQUITO']) }),
    });
    expect(soloMosquitoSent.setupFeeOnlyChange).toBe(true);
    expect(soloMosquitoSent.sentUnedited).toBe(true);
    // Waiving the $99 setup fee on an engine draft leaves scalar totals 0 -> 0
    // but is a real customer-facing price edit (Codex P2).
    const waivedByOperator = computeEditSummary({
      baseline: pestBaselineWithFee,
      sentRow: sentRow({
        onetime_total: '0.00',
        estimate_data: {
          ...builderData({ membershipFee: 0, total: 0 }),
          operatorPriceAdjustment: { waiveSetupFee: true },
        },
      }),
    });
    expect(waivedByOperator.totalsChanged).toBeUndefined();
    expect(waivedByOperator.setupFeeChanged).toEqual({ from: 99, to: 0 });
    expect(waivedByOperator.sentUnedited).toBe(false);
    // Without baseline fee evidence, the increase stays a real edit.
    const noBaselineFee = computeEditSummary({
      baseline: baselineRow(),
      sentRow: sentRow({ onetime_total: '99.00', estimate_data: builderData({ membershipFee: 99, total: 99 }, ['PEST', 'LAWN']) }),
    });
    expect(noBaselineFee.setupFeeOnlyChange).toBeUndefined();
    expect(noBaselineFee.sentUnedited).toBe(false);
    // An extra one-time change beyond the setup fee still marks the draft edited.
    const plusExtra = computeEditSummary({
      baseline: pestBaselineWithFee,
      sentRow: sentRow({ onetime_total: '150.00', estimate_data: builderData({ membershipFee: 99, total: 150 }) }),
    });
    expect(plusExtra.setupFeeOnlyChange).toBeUndefined();
    expect(plusExtra.sentUnedited).toBe(false);
    // An engine-shaped sent row carries no builder fee, so a $99 one-time jump is a real edit.
    const engineShape = computeEditSummary({ baseline: pestBaselineWithFee, sentRow: sentRow({ onetime_total: '99.00' }) });
    expect(engineShape.totalsChanged.onetime_total).toEqual({ from: 0, to: 99 });
    expect(engineShape.sentSetupFee).toBeUndefined();
    expect(engineShape.sentUnedited).toBe(false);
    // Both sides builder-saved with the fee: nothing to note.
    const both = computeEditSummary({
      baseline: baselineRow({
        baseline_estimate_data: builderData({ membershipFee: 99, total: 99 }),
        baseline_fields: { ...baselineRow().baseline_fields, onetime_total: 99 },
      }),
      sentRow: sentRow({ onetime_total: '99.00', estimate_data: builderData({ membershipFee: 99, total: 99 }) }),
    });
    expect(both.totalsChanged).toBeUndefined();
    expect(both.sentSetupFee).toBeUndefined();
    expect(both.sentUnedited).toBe(true);
  });
});

describe('resetDraftBaseline', () => {
  test('drops the baseline row so the re-composed draft reads as unedited again', async () => {
    mockDbState.baselines.push(baselineRow());
    await resetDraftBaseline({ estimateId: 'est-1' });
    expect(mockDbState.deletes).toEqual([
      { table: 'estimate_draft_baselines', where: { estimate_id: 'est-1' } },
    ]);
  });

  test('rides a provided transaction executor instead of the root connection', async () => {
    const trxDeletes = [];
    const trx = () => ({
      where: (cond) => ({
        del: async () => {
          trxDeletes.push(cond);
          return 1;
        },
      }),
    });
    await resetDraftBaseline({ estimateId: 'est-1', trx });
    expect(trxDeletes).toEqual([{ estimate_id: 'est-1' }]);
    expect(mockDbState.deletes).toHaveLength(0);
  });

  test('missing estimateId is a no-op', async () => {
    expect(await resetDraftBaseline({ estimateId: null })).toBeNull();
    expect(mockDbState.deletes).toHaveLength(0);
  });
});

describe('recordPreSendRevision', () => {
  test('captures the pre-edit row for an AI draft on first revise', async () => {
    await recordPreSendRevision({
      priorEstimate: { ...sentRow(), sent_at: null, status: 'draft' },
    });
    const insert = mockDbState.inserts.find((i) => i.table === 'estimate_draft_baselines');
    expect(insert).toBeTruthy();
    expect(insert.payload.estimate_id).toBe('est-1');
    expect(insert.payload.source).toBe('estimator_engine');
    expect(insert.payload.revise_count).toBe(1);
    const fields = JSON.parse(insert.payload.baseline_fields);
    expect(fields.monthly_total).toBe(79);
    expect(mockDbState.updates).toHaveLength(0);
  });

  test('second revise bumps the counter instead of re-capturing', async () => {
    mockDbState.baselines.push(baselineRow());
    await recordPreSendRevision({
      priorEstimate: { ...sentRow(), sent_at: null, status: 'draft' },
    });
    expect(mockDbState.updates).toHaveLength(1);
    expect(mockDbState.updates[0].table).toBe('estimate_draft_baselines');
    expect(mockDbState.updates[0].payload.revise_count).toEqual({ __raw: 'revise_count + 1' });
  });

  test('manual sources and post-send edits are skipped', async () => {
    await recordPreSendRevision({
      priorEstimate: { ...sentRow(), sent_at: null, source: 'manual' },
    });
    await recordPreSendRevision({ priorEstimate: sentRow() });
    expect(mockDbState.inserts).toHaveLength(0);
    expect(mockDbState.updates).toHaveLength(0);
  });

  test('errors propagate to the caller instead of being swallowed', async () => {
    // Inside the revise transaction a caught PG error would poison the trx
    // anyway — the capture must surface failures, not pretend to be soft.
    const trx = () => ({
      insert: () => {
        throw new Error('connection reset');
      },
    });
    trx.fn = { now: () => 'NOW' };
    trx.raw = (sql) => ({ __raw: sql });
    await expect(recordPreSendRevision({
      priorEstimate: { ...sentRow(), sent_at: null, status: 'draft' },
      trx,
    })).rejects.toThrow('connection reset');
  });
});

// The recorder takes the claimed PRE-FINALIZE snapshot — sent_at is still
// null on a true first send; a set sent_at marks a resend and is skipped.
function claimedSnapshot(overrides = {}) {
  return { ...sentRow(), sent_at: null, ...overrides };
}

describe('recordSentLearningEvent', () => {
  test('never-revised AI draft stamps a sent-unedited event', async () => {
    const summary = await recordSentLearningEvent({ estimateId: 'est-1', sentRow: claimedSnapshot() });
    expect(summary.sentUnedited).toBe(true);
    const insert = mockDbState.inserts.find((i) => i.table === 'estimate_learning_events');
    expect(insert.payload.event_type).toBe('sent');
    expect(insert.payload.sent_unedited).toBe(true);
    // Lane survives on the snapshot when no revise destroyed it.
    expect(insert.payload.lane).toBeNull();
  });

  test('revised draft diffs against the baseline and recovers the lane from it', async () => {
    mockDbState.baselines.push(baselineRow());
    await recordSentLearningEvent({
      estimateId: 'est-1',
      sentRow: claimedSnapshot({ monthly_total: '95.00' }),
    });
    const insert = mockDbState.inserts.find((i) => i.table === 'estimate_learning_events');
    expect(insert.payload.lane).toBe('yellow');
    expect(insert.payload.sent_unedited).toBe(false);
    const summary = JSON.parse(insert.payload.edit_summary);
    expect(summary.totalsChanged.monthly_total).toEqual({ from: 79, to: 95 });
  });

  test('manual estimates never stamp events', async () => {
    const result = await recordSentLearningEvent({
      estimateId: 'est-1',
      sentRow: claimedSnapshot({ source: 'manual' }),
    });
    expect(result).toBeNull();
    expect(mockDbState.inserts).toHaveLength(0);
  });

  test('a resend snapshot (prior sent_at) never stamps — first send only', async () => {
    // If the first send's stamp was lost to a transient failure, a resend
    // must not back-fill it with the post-edit composition.
    const result = await recordSentLearningEvent({ estimateId: 'est-1', sentRow: sentRow() });
    expect(result).toBeNull();
    expect(mockDbState.inserts).toHaveLength(0);
  });

  test('a missing snapshot never stamps — the live row is not a substitute', async () => {
    mockDbState.estimates.push(sentRow());
    const result = await recordSentLearningEvent({ estimateId: 'est-1' });
    expect(result).toBeNull();
    expect(mockDbState.inserts).toHaveLength(0);
  });

  test('pre-ledger drafts stamp an explicit unknown, never a false unedited', async () => {
    // Draft created before the ledger migration ran, no baseline: its edit
    // history is unknowable (the capture hook did not exist yet).
    mockDbState.migrationRow = { migration_time: '2026-07-18T12:00:00Z' };
    const summary = await recordSentLearningEvent({
      estimateId: 'est-1',
      sentRow: claimedSnapshot({ created_at: '2026-07-10T09:00:00Z' }),
    });
    expect(summary).toEqual({ reviseCount: null, baselineCapture: 'pre_ledger', sentUnedited: null });
    const insert = mockDbState.inserts.find((i) => i.table === 'estimate_learning_events');
    expect(insert.payload.sent_unedited).toBeNull();
  });

  test('post-cutover drafts keep the no-baseline ⇒ unedited rule', async () => {
    mockDbState.migrationRow = { migration_time: '2026-07-18T12:00:00Z' };
    const summary = await recordSentLearningEvent({
      estimateId: 'est-1',
      sentRow: claimedSnapshot({ created_at: '2026-07-18T15:00:00Z' }),
    });
    expect(summary.sentUnedited).toBe(true);
  });

  test('drafts created in the migrate→rollout window read as unknown too', async () => {
    // Railway migrates before the app rollout — a hook-less old pod can
    // still create/revise drafts just after migration_time.
    mockDbState.migrationRow = { migration_time: '2026-07-18T12:00:00Z' };
    const summary = await recordSentLearningEvent({
      estimateId: 'est-1',
      sentRow: claimedSnapshot({ created_at: '2026-07-18T12:30:00Z' }),
    });
    expect(summary).toEqual({ reviseCount: null, baselineCapture: 'pre_ledger', sentUnedited: null });
  });

  test('the snapshot is diffed even when a customer already rewrote the live row', async () => {
    // Acceptance rewrites totals/estimate_data with the CUSTOMER's choices;
    // diffing the live row would report them as pre-send operator edits.
    mockDbState.estimates.push(sentRow({ status: 'accepted', monthly_total: '129.00' }));
    mockDbState.baselines.push(baselineRow());
    await recordSentLearningEvent({ estimateId: 'est-1', sentRow: claimedSnapshot() });
    const insert = mockDbState.inserts.find((i) => i.table === 'estimate_learning_events');
    const summary = JSON.parse(insert.payload.edit_summary);
    expect(summary.totalsChanged).toBeUndefined();
  });

  test('a failed cutover lookup stamps unknown, never a guessed unedited', async () => {
    // First-send-wins makes a wrong stamp permanent — an unreadable
    // knex_migrations row must not default a baseline-less draft to true.
    mockDbState.migrationRow = null;
    const summary = await recordSentLearningEvent({
      estimateId: 'est-1',
      sentRow: claimedSnapshot({ created_at: '2026-07-18T15:00:00Z' }),
    });
    expect(summary).toEqual({ reviseCount: null, baselineCapture: 'cutover_unknown', sentUnedited: null });
    const insert = mockDbState.inserts.find((i) => i.table === 'estimate_learning_events');
    expect(insert.payload.sent_unedited).toBeNull();
  });

  test('commercial proposal rows never stamp events — proposal edits bypass revise', async () => {
    expect(await recordSentLearningEvent({
      estimateId: 'est-1',
      sentRow: claimedSnapshot({ category: 'COMMERCIAL' }),
    })).toBeNull();
    expect(await recordSentLearningEvent({
      estimateId: 'est-1',
      sentRow: claimedSnapshot({
        estimate_data: { engineInputs: { services: { pest: {} } }, proposal: { enabled: true } },
      }),
    })).toBeNull();
    expect(mockDbState.inserts).toHaveLength(0);
  });
});
