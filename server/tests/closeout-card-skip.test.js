'use strict';

// Guard tests for PR 1: gated per-visit "Don't charge saved card" closeout choice
// (owner 2026-12-19, Fable 5.2 advised, GATE_CLOSEOUT_SKIP_CARD_CHARGE).
//
// Proves all 6 mandatory Fable guard invariants:
//   1. Skipped invoice makes zero Stripe charge calls across automated rails &
//      chargeInvoiceWithSavedCard chokepoint (explicit admin operatorOverride still allowed).
//   2. Post-commit retry without skipCardCharge shares core hash and stays skipped.
//   3. Next visit's completion-balance-sweep excludes skipped invoices without stopping.
//   4. Skipped invoice is NOT parked in silent autopay_hold and triggers report-only-payment-alert.
//   5. Gate OFF with an already-stored cardChargeSkippedAtCloseout fact still skips.
//   6. Untouched closeout is byte-identical; cash is 403 for non-admin; check/cash force
//      includePayLink=false and zelle forces includePayLink=true.

const {
  CHECKOUT_INVOICE_SENT_SKIP_ACTION,
  isChargeableCloseoutOutcome,
  parseSkipCardChargeReason,
  includePayLinkForSkipReason,
  buildCardChargeSkipNote,
  readCardChargeSkippedAtCloseout,
  isInvoiceCardChargeSkippedAtCloseout,
  loadSkippedInvoiceReasonMap,
  refuseCloseoutSkipBeforeClaim,
  validateCloseoutSkipInput,
  closeoutSkipNoteFragment,
} = require('../services/closeout-card-skip');
const { hashCompletionRequest } = require('../services/completion-attempts');
const { UNREGISTERED_INTERNAL_KEYS } = require('../config/visit-facts-contract');
const { closeoutSkipCardChargeLive } = require('../config/feature-gates');

function makeMockDb(tableRows = {}) {
  const queries = [];
  const fn = (rawTable) => {
    const table = String(rawTable).split(/\s+/)[0];
    const state = { table, rows: [...(tableRows[table] || [])], filters: [] };
    const builder = {
      where(arg, val) {
        if (typeof arg === 'function') {
          arg.call(builder);
        } else if (typeof arg === 'object' && arg !== null) {
          state.filters.push({ kind: 'obj', arg });
        } else if (arg !== undefined) {
          state.filters.push({ kind: 'eq', col: arg, val });
        }
        return builder;
      },
      orWhere(arg, val) {
        if (typeof arg === 'object' && arg !== null) state.filters.push({ kind: 'orObj', arg });
        else state.filters.push({ kind: 'orEq', col: arg, val });
        return builder;
      },
      whereIn(col, vals) { state.filters.push({ kind: 'in', col, vals }); return builder; },
      orWhereIn(col, vals) { state.filters.push({ kind: 'orIn', col, vals }); return builder; },
      whereNotIn(col, vals) { state.filters.push({ kind: 'notIn', col, vals }); return builder; },
      whereRaw(sql) { state.filters.push({ kind: 'raw', sql }); return builder; },
      orWhereRaw(sql) { state.filters.push({ kind: 'orRaw', sql }); return builder; },
      whereNull() { return builder; },
      whereNotNull() { return builder; },
      orWhereColumn() { return builder; },
      leftJoin() { return builder; },
      orderBy(col, dir) {
        state.orderBy = { col, dir: String(dir || 'asc').toLowerCase() };
        return builder;
      },
      forUpdate() { return builder; },
      limit() { return builder; },
      select() {
        queries.push({ table, filters: state.filters });
        return builder;
      },
      then(resolve, reject) {
        let matched = applyFilters(state.rows, state.filters);
        if (state.orderBy) {
          const { col, dir } = state.orderBy;
          matched = [...matched].sort((a, b) => {
            const av = a[col] instanceof Date ? a[col].getTime() : new Date(a[col] || 0).getTime();
            const bv = b[col] instanceof Date ? b[col].getTime() : new Date(b[col] || 0).getTime();
            return dir === 'desc' ? bv - av : av - bv;
          });
        }
        return Promise.resolve(matched).then(resolve, reject);
      },
      first() {
        queries.push({ table, filters: state.filters });
        const matched = applyFilters(state.rows, state.filters);
        return Promise.resolve(matched[0] || null);
      },
    };
    return builder;
  };
  fn.queries = queries;
  fn.fn = { now: () => new Date() };
  fn.raw = (s) => s;
  return fn;
}

function applyFilters(rows, filters) {
  return rows.filter((row) => {
    // Handle simple AND obj/in filters and OR groups for service_records lookup
    const orFilters = filters.filter((f) => f.kind === 'orObj' || f.kind === 'orIn');
    const andObjFilters = filters.filter((f) => f.kind === 'obj' || f.kind === 'in');
    const notInFilters = filters.filter((f) => f.kind === 'notIn');
    const rawFilters = filters.filter((f) => f.kind === 'raw');

    for (const nf of notInFilters) {
      if (nf.vals.map(String).includes(String(row[nf.col]))) return false;
    }

    for (const rf of rawFilters) {
      if (rf.sql.includes("status NOT IN ('released', 'cancelled', 'failed')")) {
        if (['released', 'cancelled', 'failed'].includes(String(row.status || '').toLowerCase())) return false;
      }
      if (rf.sql.includes("structured_notes->'cardChargeSkippedAtCloseout' IS NOT NULL")) {
        const notes = typeof row.structured_notes === 'string'
          ? JSON.parse(row.structured_notes || '{}')
          : (row.structured_notes || {});
        if (!notes.cardChargeSkippedAtCloseout) return false;
      }
    }
    if (orFilters.length > 0 && andObjFilters.length > 0) {
      const matchSingle = (f) => {
        if (f.kind === 'obj' || f.kind === 'orObj') {
          return Object.entries(f.arg).every(([k, v]) => String(row[k]) === String(v));
        }
        if (f.kind === 'in' || f.kind === 'orIn') {
          return f.vals.map(String).includes(String(row[f.col]));
        }
        return true;
      };
      return [...andObjFilters, ...orFilters].some(matchSingle);
    }
    for (const f of andObjFilters) {
      if (f.kind === 'obj' && !Object.entries(f.arg).every(([k, v]) => String(row[k]) === String(v))) return false;
      if (f.kind === 'in' && !f.vals.map(String).includes(String(row[f.col]))) return false;
    }
    return true;
  });
}

describe('closeout-card-skip rules, role enforcement, and contract registration', () => {
  afterEach(() => {
    delete process.env.GATE_CLOSEOUT_SKIP_CARD_CHARGE;
  });

  test('gate defaults dark (strict true only) and cardChargeSkippedAtCloseout is registered office-only', () => {
    delete process.env.GATE_CLOSEOUT_SKIP_CARD_CHARGE;
    expect(closeoutSkipCardChargeLive()).toBe(false);
    process.env.GATE_CLOSEOUT_SKIP_CARD_CHARGE = '1';
    expect(closeoutSkipCardChargeLive()).toBe(false);
    process.env.GATE_CLOSEOUT_SKIP_CARD_CHARGE = 'true';
    expect(closeoutSkipCardChargeLive()).toBe(true);
    expect(UNREGISTERED_INTERNAL_KEYS.cardChargeSkippedAtCloseout).toMatch(/never rendered on the customer report/i);
  });

  test('techs get check and zelle only; cash is refused 403 for non-admin (Nov 4 ruling + Fable)', () => {
    expect(parseSkipCardChargeReason(null, { isAdmin: false })).toEqual({ ok: true, reason: null });
    // What the sheet's one checkbox sends (owner 2026-12-30); the others are closeouts already saved on a phone.
    expect(parseSkipCardChargeReason('other', { isAdmin: false })).toEqual({ ok: true, reason: 'other' });
    expect(parseSkipCardChargeReason('check', { isAdmin: false })).toEqual({ ok: true, reason: 'check' });
    expect(parseSkipCardChargeReason('Zelle', { isAdmin: false })).toEqual({ ok: true, reason: 'zelle' });
    expect(parseSkipCardChargeReason('cash', { isAdmin: false })).toMatchObject({ ok: false, status: 403, code: 'cash_skip_admin_only' });
    expect(parseSkipCardChargeReason('cash', { isAdmin: true })).toEqual({ ok: true, reason: 'cash' });
    expect(parseSkipCardChargeReason('venmo', { isAdmin: true })).toMatchObject({ ok: false, status: 400, code: 'invalid_skip_card_charge_reason' });
  });

  test('pay-link posture derives strictly from reason (other/check/cash -> false, zelle -> true, null -> unchanged)', () => {
    expect(includePayLinkForSkipReason('other', true)).toBe(false);
    expect(includePayLinkForSkipReason('check', true)).toBe(false);
    expect(includePayLinkForSkipReason('cash', true)).toBe(false);
    expect(includePayLinkForSkipReason('zelle', false)).toBe(true);
    expect(includePayLinkForSkipReason(null, true)).toBe(true);
    expect(includePayLinkForSkipReason(null, false)).toBe(false);
  });

  test('Guard #2: skipCardCharge sits in MODE segment — untouched hash is byte-identical and post-commit retry without flag matches core', () => {
    const baseBody = { visitOutcome: 'completed', sendCompletionSms: true, includePayLink: true, requestReview: true, products: [] };
    const untouchedHash = hashCompletionRequest(baseBody);
    const untouchedWithNull = hashCompletionRequest({ ...baseBody, skipCardCharge: null });
    expect(untouchedWithNull).toBe(untouchedHash);

    const [skippedCore, skippedMode] = hashCompletionRequest({ ...baseBody, skipCardCharge: 'zelle' }).split(':');
    const [retryCore, retryMode] = hashCompletionRequest(baseBody).split(':');
    // Same core so post-commit resume matches; different mode so pre-commit retry cannot flip it.
    expect(skippedCore).toBe(retryCore);
    expect(skippedMode).not.toBe(retryMode);
  });

  test('Guard #5: gate OFF still honors already-stored cardChargeSkippedAtCloseout on service record', async () => {
    delete process.env.GATE_CLOSEOUT_SKIP_CARD_CHARGE;
    expect(closeoutSkipCardChargeLive()).toBe(false);

    const note = buildCardChargeSkipNote({ reason: 'zelle', recordedByRole: 'technician' });
    expect(readCardChargeSkippedAtCloseout({ cardChargeSkippedAtCloseout: note })).toEqual({ skipped: true, reason: 'zelle' });

    const mockDb = makeMockDb({
      service_records: [
        { id: 'rec-1', scheduled_service_id: 'svc-1', structured_notes: { cardChargeSkippedAtCloseout: note } },
      ],
    });
    const res = await isInvoiceCardChargeSkippedAtCloseout(mockDb, {
      id: 'inv-1',
      service_record_id: 'rec-1',
      scheduled_service_id: 'svc-1',
    });
    expect(res).toEqual({ skipped: true, reason: 'zelle' });

    // Invoice with neither service_record_id nor scheduled_service_id makes zero DB queries
    const emptyDb = makeMockDb({});
    const unlinked = await isInvoiceCardChargeSkippedAtCloseout(emptyDb, { id: 'inv-2', service_record_id: null, scheduled_service_id: null });
    expect(unlinked).toEqual({ skipped: false, reason: null });
    expect(emptyDb.queries).toHaveLength(0);
  });

  test('Guard #3: loadSkippedInvoiceReasonMap excludes skipped invoices for completion-balance-sweep', async () => {
    const mockDb = makeMockDb({
      service_records: [
        { id: 'rec-skip', scheduled_service_id: 'svc-skip', structured_notes: { cardChargeSkippedAtCloseout: { reason: 'zelle' } } },
        { id: 'rec-normal', scheduled_service_id: 'svc-normal', structured_notes: { visitOutcome: 'completed' } },
      ],
    });
    const map = await loadSkippedInvoiceReasonMap(mockDb, [
      { id: 'inv-skip', service_record_id: 'rec-skip', scheduled_service_id: 'svc-skip' },
      { id: 'inv-normal', service_record_id: 'rec-normal', scheduled_service_id: 'svc-normal' },
      { id: 'inv-adhoc', service_record_id: null, scheduled_service_id: null },
    ]);
    expect(map.get('inv-skip')).toBe('zelle');
    expect(map.has('inv-normal')).toBe(false);
    expect(map.has('inv-adhoc')).toBe(false);
  });

  test('Guard #4 (office alert copy): report-only-payment-alert names check / cash / Zelle clearly', () => {
    const { _private: { alertSpec } } = require('../services/report-only-payment-alert');
    const inv = { id: 'inv-1', total: '117.00', amount_paid: '0.00', status: 'draft' };
    const checkSpec = alertSpec(inv, {
      first_name: 'Sample', last_name: 'Customer', technician_name: 'Tech One',
      created_at: '2026-12-18T16:00:00Z',
      structured_notes: { cardChargeSkippedAtCloseout: { reason: 'check' } },
    });
    expect(checkSpec.why).toContain('closed with check (saved card skipped)');
    const zelleSpec = alertSpec({ ...inv, status: 'sent' }, {
      first_name: 'Sample', last_name: 'Customer', technician_name: 'Tech One',
      created_at: '2026-12-18T16:00:00Z',
      structured_notes: { cardChargeSkippedAtCloseout: { reason: 'zelle' } },
    });
    expect(zelleSpec.why).toContain('closed for Zelle (saved card skipped)');
    expect(alertSpec(inv, {
      technician_name: 'Tech One', created_at: '2026-12-18T16:00:00Z', structured_notes: { cardChargeSkippedAtCloseout: { reason: 'other' } },
    }).why).toBe('Tech One closed without charging the saved card Dec 18, and the $117.00 bill is still open.');
  });
});

describe('Guard #1 & #4 integration: stripe.js chokepoint & autopay-invoice-hold predicate', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
  });

  test('Guard #1: chargeInvoiceWithSavedCard refuses automated charge on skipped invoice with ZERO Stripe API calls', async () => {
    jest.resetModules();
    const stripeCreatePi = jest.fn();
    jest.doMock('stripe', () => jest.fn(() => ({ paymentIntents: { create: stripeCreatePi } })));
    jest.doMock('../config/stripe-config', () => ({ secretKey: 'sk_test_synthetic' }));
    const mockDb = makeMockDb({
      invoices: [{
        id: 'inv-skip-1',
        customer_id: 'cust-1',
        invoice_number: 'WPC-2026-9901',
        status: 'sent',
        total: '117.00',
        amount_paid: '0.00',
        payer_id: null,
        service_record_id: 'rec-skip-1',
        scheduled_service_id: 'svc-skip-1',
      }],
      stripe_invoice_charge_attempts: [],
      stripe_orphan_charges: [],
      estimate_deposits: [],
      service_records: [{
        id: 'rec-skip-1',
        scheduled_service_id: 'svc-skip-1',
        structured_notes: { cardChargeSkippedAtCloseout: { reason: 'zelle' } },
      }],
    });
    jest.doMock('../models/db', () => mockDb);
    jest.doMock('../services/estimate-deposits', () => ({
      assertInvoiceDepositSettlementReady: jest.fn(async () => {}),
    }));

    const StripeService = require('../services/stripe');
    await expect(
      StripeService.chargeInvoiceWithSavedCard('inv-skip-1', 'pm-1', {}),
    ).rejects.toMatchObject({ code: 'CARD_CHARGE_SKIPPED_AT_CLOSEOUT', skipReason: 'zelle' });
    expect(stripeCreatePi).not.toHaveBeenCalled();
  });

  test('Guard #1 (office undo path): explicit operatorOverride bypasses closeout skip guard', async () => {
    jest.resetModules();
    const mockDb = makeMockDb({
      invoices: [{
        id: 'inv-skip-2',
        customer_id: 'cust-1',
        invoice_number: 'WPC-2026-9902',
        status: 'sent',
        total: '117.00',
        amount_paid: '0.00',
        payer_id: null,
        service_record_id: 'rec-skip-2',
        scheduled_service_id: 'svc-skip-2',
      }],
      stripe_invoice_charge_attempts: [],
      stripe_orphan_charges: [],
      payment_methods: [], // Stops right after skip check with 'Payment method not found'
      service_records: [{
        id: 'rec-skip-2',
        scheduled_service_id: 'svc-skip-2',
        structured_notes: { cardChargeSkippedAtCloseout: { reason: 'check' } },
      }],
    });
    jest.doMock('stripe', () => jest.fn(() => ({ paymentIntents: { create: jest.fn() } })));
    jest.doMock('../config/stripe-config', () => ({ secretKey: 'sk_test_synthetic' }));
    jest.doMock('../models/db', () => mockDb);
    jest.doMock('../services/estimate-deposits', () => ({
      assertInvoiceDepositSettlementReady: jest.fn(async () => {}),
    }));

    const StripeService = require('../services/stripe');
    // Must pass the skip guard and reach payment_methods lookup (not CARD_CHARGE_SKIPPED_AT_CLOSEOUT)
    await expect(
      StripeService.chargeInvoiceWithSavedCard('inv-skip-2', 'pm-missing', { operatorOverride: true }),
    ).rejects.toThrow('Payment method not found');
  });

  test('Guard #4: autopayHoldsInvoice returns false for a closeout-skipped Zelle invoice with no live payment blockers', async () => {
    jest.resetModules();
    jest.doMock('../services/autopay-eligibility', () => ({
      customerOnAutopay: jest.fn(async () => true),
      getChargeableAutopayMethod: jest.fn(async () => ({ id: 'pm-1', method_type: 'card' })),
      isBankMethodType: () => false,
      isPaused: () => false,
    }));
    jest.doMock('../services/stripe', () => ({
      assertNoInvoiceChargeReconciliationPending: jest.fn(async () => {}),
    }));
    jest.doMock('../services/bill-by-invoice', () => ({
      invoiceVisitId: jest.fn(async () => 'svc-zelle'),
      billByInvoiceInvoice: jest.fn(async () => false),
    }));

    const mockDb = makeMockDb({
      service_records: [{
        id: 'rec-zelle',
        scheduled_service_id: 'svc-zelle',
        structured_notes: { cardChargeSkippedAtCloseout: { reason: 'zelle' } },
      }],
      scheduled_services: [{ id: 'svc-zelle', status: 'completed' }],
      payment_plans: [],
      payments: [],
    });
    const { autopayHoldsInvoice } = require('../services/autopay-invoice-hold');
    const held = await autopayHoldsInvoice(
      mockDb,
      {
        id: 'inv-zelle',
        customer_id: 'cust-1',
        invoice_number: 'WPC-2026-9903',
        status: 'sent',
        total: '117.00',
        service_record_id: 'rec-zelle',
        scheduled_service_id: 'svc-zelle',
      },
      { id: 'cust-1', autopay_enabled: true },
    );
    expect(held).toBe(false);
  });

  test('Guard #1 & #6 (source wiring): complete-scheduled-service honors committed record and skips all 3 lanes + balance sweep', () => {
    const fs = require('fs');
    const src = fs.readFileSync(require.resolve('../services/complete-scheduled-service'), 'utf8');
    // Reads skip decision from committed record.structured_notes and resolves pending checkout skips live
    expect(src).toContain('const committedCardChargeSkip = await resolveCommittedCloseoutSkip(db, record, invoice);');
    // Gates all 3 completion charge lanes
    expect(src).toContain('&& !cardChargeSkippedAtCloseout\n      && !annualPrepayOfficeReview\n      && customerAutopayActive');
    // Refuses skip (explicit, invoiceAlreadySent, or persisted checkout send) when live card hold exists under stop lock
    expect(src).toContain('refuseCloseoutSkipBeforeClaim(lockTrx, svc, completionInput)');
    // Retry derives payment-link posture from committed skip reason in both directions
    expect(src).toContain('resolveSkipCompletionLinkFlags({');
    const helperSrc = fs.readFileSync(require('path').join(__dirname, '../services/closeout-card-skip.js'), 'utf8');
    expect(helperSrc).toContain("code: 'active_card_hold_office_must_release'");
  });

  test('P0 #1: combined packet invoice honors skip on ANY billed packet member & visit-completion-payment treats skip as terminal', async () => {
    jest.resetModules();
    jest.dontMock('../services/stripe');
    const mockDb = makeMockDb({
      visit_completion_packet_items: [
        { packet_id: 'pkt-1', invoice_id: 'inv-comb', scheduled_service_id: 'svc-a', service_record_id: 'rec-a' },
        { packet_id: 'pkt-1', invoice_id: 'inv-comb', scheduled_service_id: 'svc-b', service_record_id: 'rec-b' },
      ],
      service_records: [
        { id: 'rec-a', scheduled_service_id: 'svc-a', structured_notes: { visitOutcome: 'completed' } },
        { id: 'rec-b', scheduled_service_id: 'svc-b', structured_notes: { cardChargeSkippedAtCloseout: { reason: 'check' } } },
      ],
      audit_log: [],
    });
    const combinedInv = {
      id: 'inv-comb',
      service_record_id: 'rec-a',
      scheduled_service_id: 'svc-a',
      visit_completion_packet_id: 'pkt-1',
    };
    const singleCheck = await isInvoiceCardChargeSkippedAtCloseout(mockDb, combinedInv);
    expect(singleCheck).toEqual({ skipped: true, reason: 'check' });

    const batchMap = await loadSkippedInvoiceReasonMap(mockDb, [combinedInv]);
    expect(batchMap.get('inv-comb')).toBe('check');

    const { classifyVisitPaymentError } = require('../services/visit-completion-payment');
    expect(classifyVisitPaymentError({ code: 'CARD_CHARGE_SKIPPED_AT_CLOSEOUT', skipReason: 'zelle' })).toEqual({
      outcome: undefined,
      reason: 'payment_needed',
      billingHold: false,
    });
    expect(classifyVisitPaymentError({ code: 'CARD_CHARGE_SKIPPED_AT_CLOSEOUT', skipReason: 'other' })).toMatchObject({ reason: 'office_required', billingHold: true });
    expect(classifyVisitPaymentError({ code: 'CARD_CHARGE_SKIPPED_AT_CLOSEOUT', skipReason: 'check' })).toEqual({
      outcome: undefined,
      reason: 'office_required',
      billingHold: true,
    });
  });

  test('P0 #2: follow_up_needed and customer_concern preserve saved-card skip; non-chargeable outcomes refuse 400', () => {
    expect(isChargeableCloseoutOutcome('completed')).toBe(true);
    expect(isChargeableCloseoutOutcome('follow_up_needed')).toBe(true);
    expect(isChargeableCloseoutOutcome('customer_concern')).toBe(true);
    expect(isChargeableCloseoutOutcome('incomplete')).toBe(false);
    expect(isChargeableCloseoutOutcome('inspection_only')).toBe(false);
    expect(isChargeableCloseoutOutcome('customer_declined')).toBe(false);

    for (const outcome of ['completed', 'follow_up_needed', 'customer_concern']) {
      const frag = closeoutSkipNoteFragment({
        gateOn: true, visitOutcome: outcome, isBackfillCompletion: false,
        systemQuietCloseout: false, issuedInvoiceCloseout: null,
        skipCardChargeReason: 'check', invoiceAlreadySent: false, recordedByRole: 'admin',
      });
      expect(frag.cardChargeSkippedAtCloseout).toMatchObject({ reason: 'check' });
      expect(validateCloseoutSkipInput({ rawSkipCardCharge: 'check', isAdmin: true, visitOutcome: outcome }).ok).toBe(true);
    }

    for (const outcome of ['incomplete', 'inspection_only', 'customer_declined']) {
      expect(validateCloseoutSkipInput({ rawSkipCardCharge: 'check', isAdmin: true, visitOutcome: outcome })).toMatchObject({
        ok: false,
        response: { status: 400, body: { code: 'skip_card_charge_non_chargeable_outcome' } },
      });
    }
  });

  test('P0 #3: Checkout Send Invoice persists skip across sheet reopen and automated collection even if gate later turns off', async () => {
    jest.resetModules();
    const insertedAudits = [];
    jest.doMock('../services/audit-log', () => ({
      recordAuditEvent: jest.fn(async (ev) => { insertedAudits.push(ev); return 'audit-1'; }),
    }));
    const {
      CHECKOUT_INVOICE_SENT_SKIP_ACTION: ACTION,
      recordCheckoutSendInvoiceSkipIfEligible: recordSkip,
      hasPersistedCheckoutSendSkipForVisit: hasVisitSkip,
      isInvoiceCardChargeSkippedAtCloseout: isInvSkipped,
      loadSkippedInvoiceReasonMap: loadBatch,
      closeoutSkipNoteFragment: buildNote,
    } = require('../services/closeout-card-skip');

    process.env.GATE_CLOSEOUT_SKIP_CARD_CHARGE = 'true';
    const sendDb = makeMockDb({
      invoices: [{ id: 'inv-co-1', scheduled_service_id: 'svc-co-1', status: 'sent', payer_id: null, sent_at: new Date() }],
      scheduled_services: [{ id: 'svc-co-1', status: 'in_progress' }],
      estimate_card_holds: [],
      audit_log: [],
    });
    const rec = await recordSkip(sendDb, { invoiceId: 'inv-co-1', actorId: 'tech-1', recordedByRole: 'technician' });
    expect(rec).toMatchObject({ recorded: true, alreadyRecorded: false });
    expect(rec.attemptId).toBeTruthy();
    expect(insertedAudits).toHaveLength(1);
    expect(insertedAudits[0]).toMatchObject({
      action: ACTION,
      resource_type: 'invoice',
      resource_id: 'inv-co-1',
    });

    // Gate now OFF, visit reopened later without client invoiceAlreadySent flag
    delete process.env.GATE_CLOSEOUT_SKIP_CARD_CHARGE;
    const reopenDb = makeMockDb({
      invoices: [{ id: 'inv-co-1', scheduled_service_id: 'svc-co-1', status: 'sent', payer_id: null, sent_at: new Date() }],
      service_records: [],
      audit_log: [{ id: 'audit-1', resource_type: 'invoice', resource_id: 'inv-co-1', action: ACTION }],
    });
    expect(await hasVisitSkip(reopenDb, 'svc-co-1')).toBe(true);
    expect(await isInvSkipped(reopenDb, { id: 'inv-co-1', scheduled_service_id: 'svc-co-1', status: 'sent', sent_at: new Date() })).toEqual({
      skipped: true,
      reason: 'invoice_already_sent',
    });
    const sweepMap = await loadBatch(reopenDb, [{ id: 'inv-co-1', scheduled_service_id: 'svc-co-1', status: 'sent', sent_at: new Date() }]);
    expect(sweepMap.get('inv-co-1')).toBe('invoice_already_sent');
    const note = buildNote({
      gateOn: false, visitOutcome: 'completed', isBackfillCompletion: false,
      systemQuietCloseout: false, issuedInvoiceCloseout: null,
      skipCardChargeReason: null, invoiceAlreadySent: false, persistedCheckoutSendSkip: true,
      recordedByRole: 'technician',
    });
    expect(note.cardChargeSkippedAtCloseout).toMatchObject({ reason: 'invoice_already_sent' });
  });

  test('P1 #1 & #2: active card hold refuses BOTH skipCardCharge and invoiceAlreadySent/persisted send; gate OFF allows committed retries', async () => {
    process.env.GATE_CLOSEOUT_SKIP_CARD_CHARGE = 'true';
    const holdDb = makeMockDb({
      estimate_card_holds: [{ id: 'hold-1', scheduled_service_id: 'svc-hold', status: 'held' }],
      invoices: [{ id: 'inv-hold', scheduled_service_id: 'svc-hold', status: 'sent' }],
      audit_log: [{ id: 'a-hold', resource_type: 'invoice', resource_id: 'inv-hold', action: CHECKOUT_INVOICE_SENT_SKIP_ACTION }],
    });
    const svcOpen = { id: 'svc-hold', status: 'in_progress' };

    // P1 #1: invoiceAlreadySent with gate ON refuses active card hold
    const sendHoldRes = await refuseCloseoutSkipBeforeClaim(holdDb, svcOpen, {
      actor: { techRole: 'admin' },
      body: { invoiceAlreadySent: true, visitOutcome: 'completed' },
    });
    expect(sendHoldRes).toMatchObject({ action: 'conflict', status: 409, payload: { code: 'active_card_hold_office_must_release' } });

    // P1 #1: persisted Checkout Send Invoice marker without body flag refuses active card hold even if gate OFF
    delete process.env.GATE_CLOSEOUT_SKIP_CARD_CHARGE;
    const persistedHoldRes = await refuseCloseoutSkipBeforeClaim(holdDb, svcOpen, {
      actor: { techRole: 'technician' },
      body: { invoiceAlreadySent: false, visitOutcome: 'completed' },
    });
    expect(persistedHoldRes).toMatchObject({ action: 'conflict', status: 409, payload: { code: 'active_card_hold_office_must_release' } });

    // P1 #2: gate OFF blocks a NEW uncommitted skip write with 400
    const newWriteDb = makeMockDb({ service_completion_attempts: [], service_records: [], estimate_card_holds: [] });
    const newWriteRes = await refuseCloseoutSkipBeforeClaim(newWriteDb, { id: 'svc-new', status: 'in_progress' }, {
      actor: { techRole: 'admin' },
      body: { skipCardCharge: 'check', visitOutcome: 'completed' },
    });
    expect(newWriteRes).toMatchObject({ action: 'conflict', status: 400, payload: { code: 'closeout_skip_card_charge_disabled' } });

    // P1 #2: gate OFF ALLOWS a committed retry matching its stored skip reason to resume
    const retryDb = makeMockDb({
      service_completion_attempts: [{ id: 'att-1', service_id: 'svc-retry', status: 'side_effects_pending' }],
      service_records: [{
        id: 'rec-retry',
        scheduled_service_id: 'svc-retry',
        structured_notes: { cardChargeSkippedAtCloseout: { reason: 'check' } },
      }],
      estimate_card_holds: [],
    });
    const retryRes = await refuseCloseoutSkipBeforeClaim(retryDb, { id: 'svc-retry', status: 'completed' }, {
      actor: { techRole: 'admin' },
      body: { skipCardCharge: 'check', visitOutcome: 'completed' },
    });
    expect(retryRes).toBeNull();

    // P0 #2 (resume safety): retry omitting skipCardCharge is allowed, while newly added or conflicting skip refuses 409
    const omittedRetryRes = await refuseCloseoutSkipBeforeClaim(retryDb, { id: 'svc-retry', status: 'completed' }, {
      actor: { techRole: 'admin' },
      body: { visitOutcome: 'completed' },
    });
    expect(omittedRetryRes).toBeNull();

    const conflictingRetryRes = await refuseCloseoutSkipBeforeClaim(retryDb, { id: 'svc-retry', status: 'completed' }, {
      actor: { techRole: 'admin' },
      body: { skipCardCharge: 'zelle', visitOutcome: 'completed' },
    });
    expect(conflictingRetryRes).toMatchObject({ action: 'conflict', status: 409, payload: { code: 'completion_resume_payload_mismatch' } });

    const unskippedCommittedDb = makeMockDb({
      service_completion_attempts: [{ id: 'att-2', service_id: 'svc-norm', status: 'side_effects_pending' }],
      service_records: [{
        id: 'rec-norm',
        scheduled_service_id: 'svc-norm',
        structured_notes: { visitOutcome: 'completed' },
      }],
      estimate_card_holds: [],
    });
    const addedSkipOnResume = await refuseCloseoutSkipBeforeClaim(unskippedCommittedDb, { id: 'svc-norm', status: 'completed' }, {
      actor: { techRole: 'admin' },
      body: { skipCardCharge: 'zelle', visitOutcome: 'completed' },
    });
    expect(addedSkipOnResume).toMatchObject({ action: 'conflict', status: 409, payload: { code: 'completion_resume_payload_mismatch' } });
  });

  test('P1 #2 (draft-invoice-auto-send) & P1 #3 (report-only-payment-alert): check/cash blocks draft auto-send and combined-packet alerts resolve via packet items', () => {
    const fs = require('fs');
    const draftSrc = fs.readFileSync(require.resolve('../services/draft-invoice-auto-send'), 'utf8');
    expect(draftSrc).toContain("readCardChargeSkippedAtCloseout(notes)");
    expect(draftSrc).toContain("isPaidAtVisitReason(cardSkip.reason) || cardSkip.reason === 'invoice_already_sent'");
    const alertSrc = fs.readFileSync(require.resolve('../services/report-only-payment-alert'), 'utf8');
    expect(alertSrc).toContain("visit_completion_packet_items");
    const routeSrc = fs.readFileSync(require.resolve('../routes/admin-invoices'), 'utf8');
    expect(routeSrc).toContain('const isCheckoutSendInvoice = firstDeliveryOnly && checkoutSendInvoice === true;');
  });

  test('P0 #1/#2 & P1 #1/#2 (r3): completed-visit checkout skip, unsent release vs delivered retention, pending-send separation, and autopay_hold reconcile', async () => {
    jest.resetModules();
    const auditRows = [];
    let tick = 1000;
    jest.doMock('../services/audit-log', () => ({
      recordAuditEvent: jest.fn(async (ev) => {
        tick += 1000;
        auditRows.push({
          id: `audit-${auditRows.length + 1}`,
          resource_type: ev.resource_type,
          resource_id: ev.resource_id,
          action: ev.action,
          metadata: ev.metadata,
          created_at: new Date(tick),
        });
        return `audit-${auditRows.length}`;
      }),
    }));
    const releaseHoldMock = jest.fn(async () => {});
    jest.doMock('../services/invoice-followups', () => ({
      releaseFromAutopayHold: releaseHoldMock,
    }));
    const holdMock = jest.fn(async () => false);
    jest.doMock('../services/autopay-invoice-hold', () => ({
      autopayHoldsInvoice: holdMock,
    }));

    const mod = require('../services/closeout-card-skip');
    process.env.GATE_CLOSEOUT_SKIP_CARD_CHARGE = 'true';

    // P0 #2: completed visit with collectible invoice records checkout skip; cancelled visit refuses; active card hold refuses 409
    const completedDb = makeMockDb({
      invoices: [
        { id: 'inv-done-1', scheduled_service_id: 'svc-done-1', status: 'draft', payer_id: null, sent_at: null },
        { id: 'inv-canc-1', scheduled_service_id: 'svc-canc-1', status: 'draft', payer_id: null, sent_at: null },
        { id: 'inv-hold-co', scheduled_service_id: 'svc-hold-co', status: 'draft', payer_id: null, sent_at: null },
        { id: 'inv-sched-1', scheduled_service_id: 'svc-sched-1', status: 'scheduled', payer_id: null, sent_at: null },
      ],
      scheduled_services: [
        { id: 'svc-done-1', status: 'completed' },
        { id: 'svc-canc-1', status: 'cancelled' },
        { id: 'svc-hold-co', status: 'in_progress' },
        { id: 'svc-sched-1', status: 'in_progress' },
      ],
      estimate_card_holds: [
        { id: 'hold-co-1', scheduled_service_id: 'svc-hold-co', status: 'held' },
      ],
      audit_log: auditRows,
      service_records: [],
    });
    const firstAttempt = await mod.recordCheckoutSendInvoiceSkipIfEligible(completedDb, { invoiceId: 'inv-done-1' });
    expect(firstAttempt).toMatchObject({ recorded: true, alreadyRecorded: false });
    expect(await mod.recordCheckoutSendInvoiceSkipIfEligible(completedDb, { invoiceId: 'inv-canc-1' }))
      .toEqual({ recorded: false, reason: 'visit_cancelled' });
    // P1 #3: Checkout Send Invoice refuses active card hold BEFORE sending or writing skip
    expect(await mod.recordCheckoutSendInvoiceSkipIfEligible(completedDb, { invoiceId: 'inv-hold-co' }))
      .toMatchObject({ recorded: false, reason: 'active_card_hold', conflict: { status: 409, body: { code: 'active_card_hold_office_must_release' } } });
    expect(await mod.isInvoiceCardChargeSkippedAtCloseout(completedDb, { id: 'inv-done-1', scheduled_service_id: 'svc-done-1', status: 'draft' }))
      .toEqual({ skipped: true, reason: 'invoice_pending_send' });

    // P1 #2: active skip on draft or scheduled (never yet delivered) separates charge skip from delivered invoice_already_sent
    const draftState = await mod.getPersistedCheckoutSendStateForVisit(completedDb, 'svc-done-1');
    expect(draftState).toEqual({ skipped: true, delivered: false });
    await mod.recordCheckoutSendInvoiceSkipIfEligible(completedDb, { invoiceId: 'inv-sched-1' });
    expect(await mod.getPersistedCheckoutSendStateForVisit(completedDb, 'svc-sched-1')).toEqual({ skipped: true, delivered: false });
    const pendingFrag = mod.closeoutSkipNoteFragment({
      gateOn: true, visitOutcome: 'completed', isBackfillCompletion: false,
      systemQuietCloseout: false, issuedInvoiceCloseout: null,
      skipCardChargeReason: null, invoiceAlreadySent: false,
      persistedCheckoutSendSkip: draftState.skipped,
      persistedCheckoutSendDelivered: draftState.delivered,
      recordedByRole: 'technician',
    });
    expect(pendingFrag.cardChargeSkippedAtCloseout).toMatchObject({ reason: 'invoice_pending_send' });
    expect(mod.includePayLinkForSkipReason('invoice_pending_send', true)).toBe(true);

    // P0 #1 (r4) + GitHub Codex P2 (PRRT_kwDOR3YQi87GdnEI): per-attempt SKIP/RELEASE pairing
    // prevents both cross-request wipeout AND orphaned skips when a competing send fails.
    const secondAttempt = await mod.recordCheckoutSendInvoiceSkipIfEligible(completedDb, { invoiceId: 'inv-done-1' });
    expect(secondAttempt.attemptId).not.toBe(firstAttempt.attemptId);
    // Request 1 failing releases ONLY Request 1; Request 2 remains active and protects the invoice
    expect(await mod.releaseCheckoutSendInvoiceSkipIfUnsent(completedDb, { invoiceId: 'inv-done-1', attemptId: firstAttempt.attemptId, reason: 'send_failed' }))
      .toEqual({ released: true });
    expect(await mod.isInvoiceCardChargeSkippedAtCloseout(completedDb, {
      id: 'inv-done-1', scheduled_service_id: 'svc-done-1', status: 'draft', sent_at: null,
    })).toEqual({ skipped: true, reason: 'invoice_pending_send' });

    // Competing checkout send (Request 3) hits delivery_in_progress while Request 2 owns the claim ->
    // reconcileCompetingCheckoutSendSkip cedes Request 3 back to Request 2 so when Request 2 later fails,
    // zero orphaned skip remains (and a pending service_record resolves to NOT skipped).
    const thirdAttempt = await mod.recordCheckoutSendInvoiceSkipIfEligible(completedDb, { invoiceId: 'inv-done-1' });
    const sendingDb = makeMockDb({
      invoices: [{ id: 'inv-done-1', scheduled_service_id: 'svc-done-1', status: 'sending', send_claim_token: 'tok-live', sent_at: null }],
      audit_log: auditRows,
    });
    expect(await mod.reconcileCompetingCheckoutSendSkip(sendingDb, { invoiceId: 'inv-done-1', attemptId: thirdAttempt.attemptId }))
      .toEqual({ reconciled: true, handedOffToOtherCheckout: true });
    // Now Request 2 fails unsent and releases its own attempt -> zero active skip remains
    expect(await mod.releaseCheckoutSendInvoiceSkipIfUnsent(completedDb, { invoiceId: 'inv-done-1', attemptId: secondAttempt.attemptId, reason: 'send_failed' }))
      .toEqual({ released: true });
    const failedPendingRecordDb = makeMockDb({
      invoices: [{ id: 'inv-done-1', scheduled_service_id: 'svc-done-1', service_record_id: 'rec-pend-1', status: 'draft', sent_at: null }],
      service_records: [{ id: 'rec-pend-1', scheduled_service_id: 'svc-done-1', structured_notes: pendingFrag }],
      audit_log: auditRows,
    });
    expect(await mod.isInvoiceCardChargeSkippedAtCloseout(failedPendingRecordDb, {
      id: 'inv-done-1', scheduled_service_id: 'svc-done-1', service_record_id: 'rec-pend-1', status: 'draft', sent_at: null,
    })).toEqual({ skipped: false, reason: null });
    expect((await mod.loadSkippedInvoiceReasonMap(failedPendingRecordDb, [{
      id: 'inv-done-1', scheduled_service_id: 'svc-done-1', service_record_id: 'rec-pend-1', status: 'draft', sent_at: null,
    }])).size).toBe(0);

    // Competing NON-checkout office send holding the claim: checkout request hits delivery_in_progress ->
    // reconcile binds a claim-scoped requireDeliveryOnceIdle marker that protects while that claim is
    // sending or once delivered, and auto-expires if that office send fails unsent.
    const officeRaceInv = { id: 'inv-off-1', scheduled_service_id: 'svc-off-1', status: 'sending', send_claim_token: 'tok-office-1', payer_id: null, sent_at: null };
    const officeRaceDb = makeMockDb({
      invoices: [officeRaceInv],
      scheduled_services: [{ id: 'svc-off-1', status: 'in_progress' }],
      estimate_card_holds: [],
      audit_log: auditRows,
      service_records: [],
    });
    const officeCheckoutAttempt = await mod.recordCheckoutSendInvoiceSkipIfEligible(officeRaceDb, { invoiceId: 'inv-off-1' });
    expect(await mod.reconcileCompetingCheckoutSendSkip(officeRaceDb, { invoiceId: 'inv-off-1', attemptId: officeCheckoutAttempt.attemptId }))
      .toEqual({ reconciled: true, boundToCompetingClaim: true });
    // Active while that exact competing send claim is in flight
    expect(await mod.isInvoiceCardChargeSkippedAtCloseout(officeRaceDb, { ...officeRaceInv }))
      .toEqual({ skipped: true, reason: 'invoice_pending_send' });
    // Auto-expires if the competing office send fails back to unsent draft
    expect(await mod.isInvoiceCardChargeSkippedAtCloseout(officeRaceDb, { ...officeRaceInv, status: 'draft', send_claim_token: null, sent_at: null }))
      .toEqual({ skipped: false, reason: null });
    // Stays inactive during a DIFFERENT later unrelated send claim
    expect(await mod.isInvoiceCardChargeSkippedAtCloseout(officeRaceDb, { ...officeRaceInv, status: 'sending', send_claim_token: 'tok-later-other', sent_at: null }))
      .toEqual({ skipped: false, reason: null });
    // Active if the competing send succeeds with durable sent_at
    expect(await mod.isInvoiceCardChargeSkippedAtCloseout(officeRaceDb, { ...officeRaceInv, status: 'sent', send_claim_token: null, sent_at: new Date() }))
      .toEqual({ skipped: true, reason: 'invoice_already_sent' });

    // GitHub Codex r4 P2 (PRRT_kwDOR3YQi87GeJYn): resolveCommittedCloseoutSkip resolves frozen
    // invoice_pending_send against the fresh DB invoice/audit state so failed checkout sends
    // never suppress completion charges, while delivered/in-flight sends stay skipped.
    const pendingRecord = { id: 'rec-pend-1', scheduled_service_id: 'svc-done-1', structured_notes: pendingFrag };
    expect(await mod.resolveCommittedCloseoutSkip(failedPendingRecordDb, pendingRecord, { id: 'inv-done-1' }))
      .toEqual({ skipped: false, reason: null });
    const deliveredPendingDb = makeMockDb({
      invoices: [{ id: 'inv-done-1', scheduled_service_id: 'svc-done-1', service_record_id: 'rec-pend-1', status: 'sent', sent_at: new Date() }],
      service_records: [pendingRecord],
      audit_log: auditRows,
    });
    expect(await mod.resolveCommittedCloseoutSkip(deliveredPendingDb, pendingRecord, { id: 'inv-done-1', status: 'draft', sent_at: null }))
      .toEqual({ skipped: true, reason: 'invoice_already_sent' });
    const nonPendingDb = makeMockDb({});
    expect(await mod.resolveCommittedCloseoutSkip(nonPendingDb, { structured_notes: { cardChargeSkippedAtCloseout: { reason: 'check' } } }, { id: 'inv-done-1' }))
      .toEqual({ skipped: true, reason: 'check' });
    expect(nonPendingDb.queries).toHaveLength(0);

    // GitHub Codex r5 P2 (PRRT_kwDOR3YQi87GeNk5): provisional client invoiceAlreadySent:true
    // without DB delivery evidence stores invoice_pending_send (never permanent invoice_already_sent),
    // so if the competing send fails unsent, completion charges are NOT suppressed.
    const provisionalCtx = await mod.buildCloseoutSkipRecordContext(failedPendingRecordDb, {
      svcId: 'svc-done-1', gateOn: true, visitOutcome: 'completed',
      isBackfillCompletion: false, systemQuietCloseout: false, issuedInvoiceCloseout: null,
      skipCardChargeReason: null, invoiceAlreadySent: true, includePayLink: true, recordedByRole: 'technician',
    });
    expect(provisionalCtx.cardChargeSkippedAtCloseout).toMatchObject({ reason: 'invoice_pending_send' });
    expect(await mod.resolveCommittedCloseoutSkip(
      failedPendingRecordDb,
      { id: 'rec-prov', scheduled_service_id: 'svc-done-1', structured_notes: { cardChargeSkippedAtCloseout: provisionalCtx.cardChargeSkippedAtCloseout } },
      { id: 'inv-done-1' },
    )).toEqual({ skipped: false, reason: null });

    // P0 #1: once invoice has durable sent_at, release refuses and skip remains active
    const sentDb = makeMockDb({
      invoices: [{ id: 'inv-sent-1', scheduled_service_id: 'svc-sent-1', status: 'sent', payer_id: null, sent_at: new Date() }],
      scheduled_services: [{ id: 'svc-sent-1', status: 'in_progress' }],
      estimate_card_holds: [],
      audit_log: auditRows,
      service_records: [],
    });
    const sentAttempt = await mod.recordCheckoutSendInvoiceSkipIfEligible(sentDb, { invoiceId: 'inv-sent-1' });
    expect(sentAttempt).toMatchObject({ recorded: true, alreadyRecorded: false });
    expect(await mod.releaseCheckoutSendInvoiceSkipIfUnsent(sentDb, { invoiceId: 'inv-sent-1', attemptId: sentAttempt.attemptId, reason: 'send_failed' }))
      .toEqual({ released: false, reason: 'already_delivered' });
    expect(await mod.isInvoiceCardChargeSkippedAtCloseout(sentDb, { id: 'inv-sent-1', scheduled_service_id: 'svc-sent-1', status: 'sent', sent_at: new Date() }))
      .toEqual({ skipped: true, reason: 'invoice_already_sent' });
    const deliveredCtx = await mod.buildCloseoutSkipRecordContext(sentDb, {
      svcId: 'svc-sent-1', gateOn: true, visitOutcome: 'completed',
      isBackfillCompletion: false, systemQuietCloseout: false, issuedInvoiceCloseout: null,
      skipCardChargeReason: null, invoiceAlreadySent: true, includePayLink: true, recordedByRole: 'technician',
    });
    expect(deliveredCtx.cardChargeSkippedAtCloseout).toMatchObject({ reason: 'invoice_already_sent' });

    // P1 #1 (r4): completion loads real customer row and passes it into autopayHoldsInvoice before releasing
    const custRow = { id: 'cust-1', autopay_enabled: true };
    const seqDb = makeMockDb({
      invoice_followup_sequences: [{ id: 'seq-1', invoice_id: 'inv-sent-1', status: 'autopay_hold' }],
      customers: [custRow],
    });
    expect(await mod.reconcileAutopayHoldForSkippedInvoice(seqDb, { id: 'inv-sent-1', customer_id: 'cust-1' }, { skipReason: 'check' }))
      .toEqual({ released: false });
    expect(releaseHoldMock).not.toHaveBeenCalled();
    expect(await mod.reconcileAutopayHoldForSkippedInvoice(seqDb, { id: 'inv-sent-1', customer_id: 'cust-1' }, { skipReason: 'invoice_already_sent' }))
      .toEqual({ released: true });
    expect(holdMock).toHaveBeenCalledWith(seqDb, { id: 'inv-sent-1', customer_id: 'cust-1' }, custRow, { failClosed: true });
    expect(releaseHoldMock).toHaveBeenCalledWith('inv-sent-1');
  });
});
