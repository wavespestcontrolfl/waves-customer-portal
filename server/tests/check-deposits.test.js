'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../services/admin-alert-episodes', () => ({
  closeAdminAlertKeys: jest.fn(async () => ({ closed: 1 })),
}));

jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn(async () => ({})),
}));

jest.mock('../services/payment-plans', () => ({
  completeActivePlansForInvoice: jest.fn(async () => ({})),
}));

const {
  CHECK_PHOTO_PREFIX,
  MAX_CHECK_PHOTO_BYTES,
  normalizeCheckNumber,
  detectedPhotoMime,
  validateCheckPhoto,
  resolveCheckSettlementAt,
  enrollReviewForCheckInvoice,
  recordCheckDeposit,
  listCheckDeposits,
  dismissOrphanDeposit,
} = require('../services/check-deposits');
const { closeAdminAlertKeys } = require('../services/admin-alert-episodes');
const { recordAuditEvent } = require('../services/audit-log');

function makeDbStub(tables = {}) {
  const state = {
    customers: [{ id: 'cust-1', payer_id: null }],
    invoices: [],
    payments: [],
    check_deposits: [],
    check_deposit_invoices: [],
    check_deposit_orphans: [],
    ...tables,
  };
  const fn = (tableName) => {
    const base = String(tableName).split(/\s+as\s+/i)[0];
    let rows = [...(state[base] || [])];
    const chain = {
      where(cond) {
        if (typeof cond === 'object' && cond !== null) {
          rows = rows.filter((r) => Object.entries(cond).every(([k, v]) => {
            const col = k.includes('.') ? k.split('.')[1] : k;
            return r[col] === v;
          }));
        }
        return chain;
      },
      whereIn(col, vals) {
        const c = col.includes('.') ? col.split('.')[1] : col;
        const set = new Set((vals || []).map(String));
        rows = rows.filter((r) => set.has(String(r[c])));
        return chain;
      },
      whereNotIn(col, vals) {
        const c = col.includes('.') ? col.split('.')[1] : col;
        const set = new Set((vals || []).map(String));
        rows = rows.filter((r) => !set.has(String(r[c])));
        return chain;
      },
      whereRaw(sql, bindings = []) {
        if (String(sql).includes('LOWER(check_number)')) {
          const target = String(bindings[0] || '').toLowerCase();
          rows = rows.filter((r) => String(r.check_number || '').toLowerCase() === target);
        }
        return chain;
      },
      join(target) {
        if (base === 'check_deposit_invoices' && String(target).startsWith('invoices')) {
          rows = rows.map((link) => {
            const inv = state.invoices.find((i) => i.id === link.invoice_id) || {};
            return { ...link, invoice_number: inv.invoice_number, status: inv.status };
          });
        }
        return chain;
      },
      orderBy() { return chain; },
      limit(n) { rows = rows.slice(0, n); return chain; },
      forUpdate() { return chain; },
      select() { return Promise.resolve(rows); },
      first() { return Promise.resolve(rows[0] || null); },
      insert(payload) {
        const arr = Array.isArray(payload) ? payload : [payload];
        const inserted = arr.map((item) => {
          const full = { id: item.id || `gen-${state[base].length + 1}`, ...item };
          state[base].push(full);
          return full;
        });
        return {
          returning() { return Promise.resolve(inserted); },
          then(resolve, reject) { return Promise.resolve(inserted).then(resolve, reject); },
        };
      },
      update(patch) {
        const updated = [];
        for (const r of rows) {
          Object.assign(r, patch);
          updated.push(r);
        }
        return {
          returning() { return Promise.resolve(updated); },
          then(resolve, reject) { return Promise.resolve(updated.length).then(resolve, reject); },
        };
      },
      then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
    };
    return chain;
  };
  fn.fn = { now: () => new Date().toISOString() };
  fn.transaction = async (cb) => {
    const snap = JSON.parse(JSON.stringify(state));
    try {
      return await cb(fn);
    } catch (err) {
      for (const k of Object.keys(state)) state[k] = snap[k];
      throw err;
    }
  };
  fn._state = state;
  return fn;
}

const okDeps = () => ({
  inspectPiFn: jest.fn(async () => ({ ok: true })),
  retirePiFn: jest.fn(async () => null),
  depositReadyFn: jest.fn(async () => {}),
  planChoiceGuardFn: jest.fn(async () => {}),
  lockPlanChoiceFn: jest.fn(async () => null),
  payCombined: {
    lockCombinedCustomers: jest.fn(async () => {}),
    releaseCombinedSessionBeforeCollection: jest.fn(async () => {}),
  },
  stripeSvc: { assertNoInvoiceChargeReconciliationPending: jest.fn(async () => {}) },
  recordCloseoutPinFn: jest.fn(async () => {}),
  runEffectsFn: jest.fn(async () => {}),
});

beforeEach(() => jest.clearAllMocks());

describe('check photo security & magic-byte validation', () => {
  test('accepts JPEG, PNG, and WebP only; rejects PDF, HTML, empty, and >10MB', () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);

    expect(detectedPhotoMime(jpeg)).toBe('image/jpeg');
    expect(detectedPhotoMime(png)).toBe('image/png');
    expect(detectedPhotoMime(webp)).toBe('image/webp');
    expect(validateCheckPhoto({ buffer: jpeg, size: jpeg.length })).toBe('image/jpeg');

    const pdf = Buffer.from('%PDF-1.7 fake check');
    expect(() => validateCheckPhoto({ buffer: pdf, size: pdf.length })).toThrow(/JPG, PNG, or WebP/i);
    const html = Buffer.from('<html><body>xss</body></html>');
    expect(() => validateCheckPhoto({ buffer: html, size: html.length })).toThrow(/JPG, PNG, or WebP/i);
    expect(() => validateCheckPhoto({ buffer: jpeg, size: MAX_CHECK_PHOTO_BYTES + 1 })).toThrow(/10 MB/i);
    expect(() => validateCheckPhoto({ buffer: Buffer.alloc(0), size: 0 })).toThrow(/empty/i);
    expect(CHECK_PHOTO_PREFIX).toBe('check-photos/');
  });
});

describe('recordCheckDeposit (atomic settlement, privacy, & money/comms guards)', () => {
  test('atomically settles two invoices, keeps internal note off invoices.notes, aligns payment_date to received_date, stamps checkDepositId on audit marker, and hides photo_s3_key', async () => {
    const db = makeDbStub({
      invoices: [
        { id: 'inv-1', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1001', status: 'viewed', total: '120.00', credit_applied: '0', amount_paid: '0', notes: 'Original customer note' },
        { id: 'inv-2', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1002', status: 'viewed', total: '80.00', credit_applied: '0', amount_paid: '0', notes: null },
      ],
    });
    const deps = okDeps();
    const uploadPhotoFn = jest.fn(async (id) => ({
      key: `check-photos/${id}/front.jpg`, mimeType: 'image/jpeg', fileName: 'front.jpg', sizeBytes: 2048,
    }));
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);

    const out = await recordCheckDeposit({
      invoiceIds: ['inv-1', 'inv-2'],
      checkNumber: '1042',
      amountCents: 20000,
      receivedDate: '2026-12-14',
      note: 'Internal desk reconciliation note',
      photoFile: { buffer: jpeg, size: jpeg.length, originalname: 'front.jpg' },
      recordedBy: 'OfficeAdmin',
      database: db,
      uploadPhotoFn,
      ...deps,
    });

    expect(out.has_photo).toBe(true);
    expect(out.photo_s3_key).toBeUndefined();
    expect(out.received_date).toBe('2026-12-14');
    expect(db._state.invoices.every((i) => i.status === 'paid' && i.payment_method === 'check')).toBe(true);
    // Internal check notes MUST NOT copy onto customer-visible invoices.notes.
    expect(db._state.invoices[0].notes).toBe('Original customer note');
    expect(db._state.invoices[1].notes).toBeNull();
    // Both payments rows use the exact check received_date (2026-12-14) and carry check_deposit_id.
    expect(db._state.payments).toHaveLength(2);
    expect(db._state.payments.every((p) => p.payment_date === '2026-12-14')).toBe(true);
    expect(db._state.payments[0].description).toBe('Invoice WPC-TEST-1001 — check (1042)');
    expect(JSON.parse(db._state.payments[0].metadata).check_deposit_id).toBe(out.id);
    // Audit markers carry checkDepositId and link row blocks single-invoice manual Undo.
    expect(recordAuditEvent).toHaveBeenCalledTimes(2);
    expect(recordAuditEvent.mock.calls[0][0].metadata.checkDepositId).toBe(out.id);
    expect(db._state.check_deposits).toHaveLength(1);
    expect(db._state.check_deposits[0].notes).toBe('Internal desk reconciliation note');
    expect(db._state.check_deposit_invoices).toHaveLength(2);
    expect(deps.runEffectsFn).toHaveBeenCalledTimes(1);
  });

  test('rolls back ALL invoices when second invoice fails locked guard (zero partial settlement)', async () => {
    const db = makeDbStub({
      invoices: [
        { id: 'inv-1', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1001', status: 'viewed', total: '120.00', credit_applied: '0', amount_paid: '0' },
        { id: 'inv-2', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1002', status: 'viewed', total: '80.00', credit_applied: '0', amount_paid: '0' },
      ],
    });
    const deps = okDeps();
    deps.stripeSvc.assertNoInvoiceChargeReconciliationPending = jest.fn(async (invId) => {
      if (invId === 'inv-2') {
        const err = new Error('Card charge in progress');
        err.code = 'STRIPE_CHARGE_IN_PROGRESS';
        throw err;
      }
    });

    await expect(recordCheckDeposit({
      invoiceIds: ['inv-1', 'inv-2'],
      amountCents: 20000,
      receivedDate: '2026-12-14',
      database: db,
      ...deps,
    })).rejects.toThrow(/Card charge in progress/i);

    expect(db._state.invoices.every((i) => i.status === 'viewed')).toBe(true);
    expect(db._state.payments).toHaveLength(0);
    expect(db._state.check_deposits).toHaveLength(0);
    expect(deps.runEffectsFn).not.toHaveBeenCalled();
  });

  test('refuses draft invoices, cross-customer invoices, future dates, and mismatched totals before touching DB', async () => {
    const db = makeDbStub({
      invoices: [
        { id: 'inv-draft', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1000', status: 'draft', total: '80.00', credit_applied: '0', amount_paid: '0' },
        { id: 'inv-a', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1001', status: 'sent', total: '120.00', credit_applied: '0', amount_paid: '0' },
        { id: 'inv-b', customer_id: 'cust-2', invoice_number: 'WPC-TEST-1002', status: 'sent', total: '80.00', credit_applied: '0', amount_paid: '0' },
      ],
    });
    const deps = okDeps();
    const uploadPhotoFn = jest.fn();

    await expect(recordCheckDeposit({ invoiceIds: ['inv-draft'], amountCents: 8000, database: db, uploadPhotoFn, ...deps })).rejects.toThrow(/draft/i);
    await expect(recordCheckDeposit({ invoiceIds: ['inv-a', 'inv-b'], amountCents: 20000, database: db, uploadPhotoFn, ...deps })).rejects.toThrow(/same customer/i);
    await expect(recordCheckDeposit({ invoiceIds: ['inv-a'], amountCents: 11500, database: db, uploadPhotoFn, ...deps })).rejects.toThrow(/must match/i);
    await expect(recordCheckDeposit({ invoiceIds: ['inv-a'], amountCents: 12000, receivedDate: '2099-01-01', database: db, uploadPhotoFn, ...deps })).rejects.toThrow(/future/i);
    expect(uploadPhotoFn).not.toHaveBeenCalled();
    expect(deps.runEffectsFn).not.toHaveBeenCalled();
  });

  test('manualPaymentUndoRefusal blocks single-invoice undo when invoice belongs to check_deposit_invoices', async () => {
    const { manualPaymentUndoRefusal } = require('../services/invoice-manual-payment-undo');
    const nowIso = new Date().toISOString();
    const conn = jest.fn((table) => {
      const chain = {
        where: () => chain,
        whereNull: () => chain,
        whereRaw: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        select: async () => (table === 'audit_log'
          ? [{ created_at: nowIso, metadata: { paymentId: 'pay-1', partial: false, automated: false, checkDepositId: 'chk-1' } }]
          : []),
        first: async () => (table === 'audit_log'
          ? { id: 'done-1' }
          : { id: 'pay-1', customer_id: 'cust-1', status: 'paid', amount: '120.00', created_at: nowIso }),
      };
      return chain;
    });
    conn.raw = jest.fn(async (sql) => ({
      rows: String(sql).includes('FROM check_deposit_invoices') ? [{ '?column?': 1 }] : [],
    }));
    const { refusal } = await manualPaymentUndoRefusal(conn, {
      id: 'inv-1',
      customer_id: 'cust-1',
      invoice_number: 'WPC-TEST-1001',
      status: 'paid',
      payment_method: 'check',
      total: '120.00',
      amount_paid: '0',
      payment_recorded_at: nowIso,
      updated_at: nowIso,
    });
    expect(refusal).toEqual(expect.objectContaining({ code: 'check_deposit_linked' }));
  });

  test('listCheckDeposits strips private photo_s3_key and dismissOrphanDeposit closes the billing alert', async () => {
    const db = makeDbStub({
      invoices: [{ id: 'inv-1', invoice_number: 'WPC-TEST-1001', status: 'paid' }],
      check_deposits: [{
        id: 'chk-1', customer_id: 'cust-1', check_number: '1042', amount_cents: 12000,
        received_date: '2026-12-15', status: 'received', photo_s3_key: 'check-photos/chk-1/secret.jpg', photo_file_name: 'front.jpg',
      }],
      check_deposit_invoices: [{ check_deposit_id: 'chk-1', invoice_id: 'inv-1', amount_cents: 12000 }],
      check_deposit_orphans: [{
        id: 'orp-1', plaid_transaction_id: 'plaid-310', txn_date: '2026-12-16', amount_cents: 31000,
        account_label: 'capital-one-checking-3965', description: 'Mobile Deposit', status: 'open', candidates: [{ invoice_id: 'inv-9' }],
      }],
    });

    const listed = await listCheckDeposits({ database: db });
    expect(listed.checks).toHaveLength(1);
    expect(listed.checks[0].has_photo).toBe(true);
    expect(listed.checks[0].photo_s3_key).toBeUndefined();
    expect(listed.orphans).toHaveLength(1);

    const dismissed = await dismissOrphanDeposit('orp-1', { techId: 'tech-1', database: db });
    expect(dismissed).toEqual({ ok: true, id: 'orp-1' });
    expect(db._state.check_deposit_orphans[0].status).toBe('dismissed');
    expect(closeAdminAlertKeys).toHaveBeenCalledWith(db, ['check-deposit-orphan:plaid-310'], 'check deposit dismissed', {
      resolution: 'Dismissed on the Invoices page',
    });
  });

  test('preserves uploaded photo when COMMIT outcome is unknown, and deletes photo on confirmed pre-commit rollback', async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
    // 1. Transaction callback finishes, then COMMIT fails (lost ack -> outcome unknown) -> MUST preserve photo.
    const deletePhotoUnknown = jest.fn(async () => {});
    const dbUnknown = makeDbStub({
      invoices: [{ id: 'inv-1', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1001', status: 'sent', total: '120.00', credit_applied: '0', amount_paid: '0' }],
    });
    dbUnknown.transaction = async (cb) => {
      await cb(dbUnknown);
      throw new Error('connection terminated during COMMIT');
    };
    await expect(recordCheckDeposit({
      invoiceIds: ['inv-1'], amountCents: 12000, photoFile: { buffer: jpeg, size: jpeg.length, originalname: 'front.jpg' },
      database: dbUnknown, uploadPhotoFn: async (id) => ({ key: `check-photos/${id}/front.jpg`, mimeType: 'image/jpeg', fileName: 'front.jpg', sizeBytes: 20 }),
      deletePhotoFn: deletePhotoUnknown, ...okDeps(),
    })).rejects.toThrow(/COMMIT/i);
    expect(deletePhotoUnknown).not.toHaveBeenCalled();

    // 2. Failure inside transaction body (before COMMIT -> confirmed rolled_back) -> deletes orphan photo.
    const deletePhotoRollback = jest.fn(async () => {});
    const dbRollback = makeDbStub({
      invoices: [{ id: 'inv-1', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1001', status: 'sent', total: '120.00', credit_applied: '0', amount_paid: '0' }],
    });
    const depsRollback = okDeps();
    depsRollback.stripeSvc.assertNoInvoiceChargeReconciliationPending = jest.fn(async () => { throw Object.assign(new Error('Card charge in progress'), { code: 'STRIPE_CHARGE_IN_PROGRESS' }); });
    await expect(recordCheckDeposit({
      invoiceIds: ['inv-1'], amountCents: 12000, photoFile: { buffer: jpeg, size: jpeg.length, originalname: 'front.jpg' },
      database: dbRollback, uploadPhotoFn: async (id) => ({ key: `check-photos/${id}/front.jpg`, mimeType: 'image/jpeg', fileName: 'front.jpg', sizeBytes: 20 }),
      deletePhotoFn: deletePhotoRollback, ...depsRollback,
    })).rejects.toThrow(/Card charge in progress/i);
    expect(deletePhotoRollback).toHaveBeenCalledTimes(1);
  });

  test('preflights all open Stripe PIs before retiring any PI so a blocked second invoice never cancels the first', async () => {
    const db = makeDbStub({
      invoices: [
        { id: 'inv-1', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1001', status: 'viewed', total: '120.00', credit_applied: '0', amount_paid: '0', stripe_payment_intent_id: 'pi_inert_1' },
        { id: 'inv-2', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1002', status: 'viewed', total: '80.00', credit_applied: '0', amount_paid: '0', stripe_payment_intent_id: 'pi_inflight_2' },
      ],
    });
    const deps = okDeps();
    const inspectPiFn = jest.fn(async (inv) => (
      inv.id === 'inv-2'
        ? { ok: false, reason: 'payment_in_flight', piStatus: 'processing' }
        : { ok: true, piId: inv.stripe_payment_intent_id }
    ));

    await expect(recordCheckDeposit({
      invoiceIds: ['inv-1', 'inv-2'],
      amountCents: 20000,
      database: db,
      ...deps,
      inspectPiFn,
    })).rejects.toThrow(/already in flight/i);

    expect(inspectPiFn).toHaveBeenCalledTimes(2);
    expect(deps.retirePiFn).not.toHaveBeenCalled();
  });

  test('backdated check resolves to exact Eastern midnight (UTC-5 in Dec) for paid_at, settled_event_at, and billing-pause ordering', async () => {
    const db = makeDbStub({
      invoices: [
        { id: 'inv-1', customer_id: 'cust-1', invoice_number: 'WPC-TEST-1001', status: 'viewed', total: '120.00', credit_applied: '0', amount_paid: '0' },
      ],
    });
    const deps = okDeps();
    await recordCheckDeposit({
      invoiceIds: ['inv-1'],
      amountCents: 12000,
      receivedDate: '2026-12-01',
      database: db,
      ...deps,
    });
    // Independently calculated: 2026-12-01 00:00 America/New_York (EST = UTC-5) === 2026-12-01T05:00:00.000Z.
    const expectedIso = '2026-12-01T05:00:00.000Z';
    expect(resolveCheckSettlementAt('2026-12-01', '2026-12-15').toISOString()).toBe(expectedIso);
    const payMeta = JSON.parse(db._state.payments[0].metadata);
    expect(payMeta.settled_event_at).toBe(expectedIso);
    expect(db._state.invoices[0].paid_at.toISOString()).toBe(expectedIso);
    expect(deps.runEffectsFn.mock.calls[0][1].settlementAt.toISOString()).toBe(expectedIso);
  });

  test('rejects mutually exclusive plan-choice pair in one batch and runs estimate deposit + counterpart guards under lock', async () => {
    const { prepayInvoiceNote } = require('../services/pay-plan-choice');
    const db = makeDbStub({
      invoices: [
        { id: 'inv-first', customer_id: 'cust-1', invoice_number: 'WPC-TEST-2001', status: 'sent', total: '120.00', credit_applied: '0', amount_paid: '0', notes: 'Auto-generated from accepted estimate #11111111-1111-4111-8111-111111111111' },
        { id: 'inv-prepay', customer_id: 'cust-1', invoice_number: 'WPC-TEST-2002', status: 'sent', total: '500.00', credit_applied: '0', amount_paid: '0', annual_prepay_term_id: 'term-1', notes: prepayInvoiceNote('WPC-TEST-2001') },
      ],
    });
    const deps = okDeps();
    await expect(recordCheckDeposit({
      invoiceIds: ['inv-first', 'inv-prepay'],
      amountCents: 62000,
      database: db,
      ...deps,
    })).rejects.toThrow(/mutually exclusive/i);

    // Pending estimate deposit blocks settlement before any payment row is written.
    deps.depositReadyFn = jest.fn(async () => { const e = new Error('A received deposit is awaiting invoice reconciliation'); e.statusCode = 409; throw e; });
    await expect(recordCheckDeposit({
      invoiceIds: ['inv-first'],
      amountCents: 12000,
      database: db,
      ...deps,
    })).rejects.toThrow(/deposit is awaiting/i);
    expect(db._state.payments).toHaveLength(0);
  });

  test('normalizes numeric checkNumber, ignores voided deposits, populates payments.payer_id, and preflights duplicates before retiring Stripe PIs', async () => {
    expect(normalizeCheckNumber(1042)).toBe('1042');
    expect(() => normalizeCheckNumber({ bad: true })).toThrow(/text or a number/i);

    // Existing received check blocks numeric 1042 BEFORE retiring Stripe PI.
    const db = makeDbStub({
      invoices: [
        { id: 'inv-1', customer_id: 'cust-1', payer_id: 77, invoice_number: 'WPC-TEST-3001', status: 'sent', total: '120.00', credit_applied: '0', amount_paid: '0', stripe_payment_intent_id: 'pi_keep_me' },
      ],
      check_deposits: [
        { id: 'chk-existing', customer_id: 'cust-1', check_number: '1042', amount_cents: 12000, received_date: '2026-12-14', status: 'received' },
      ],
    });
    const deps = okDeps();
    await expect(recordCheckDeposit({
      invoiceIds: ['inv-1'], checkNumber: 1042, amountCents: 12000, receivedDate: '2026-12-14', database: db, ...deps,
    })).rejects.toThrow(/already recorded/i);
    expect(deps.retirePiFn).not.toHaveBeenCalled();
    expect(db._state.invoices[0].status).toBe('sent');

    // Voided prior deposit MUST NOT block replacement entry, and payer-funded invoice populates payments.payer_id column.
    db._state.check_deposits[0].status = 'voided';
    const replaced = await recordCheckDeposit({
      invoiceIds: ['inv-1'], checkNumber: 1042, amountCents: 12000, receivedDate: '2026-12-14', database: db, ...deps,
    });
    expect(replaced.check_number).toBe('1042');
    expect(db._state.payments[0].payer_id).toBe(77);
    expect(JSON.parse(db._state.payments[0].metadata).payer_id).toBe(77);
  });

  test('uploads photo before retiring Stripe PIs so S3 failure cancels zero sessions, and cleans photo on PI retire failure', async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
    const db = makeDbStub({
      invoices: [
        { id: 'inv-1', customer_id: 'cust-1', invoice_number: 'WPC-TEST-4001', status: 'sent', total: '120.00', credit_applied: '0', amount_paid: '0', stripe_payment_intent_id: 'pi_open_1' },
      ],
    });
    const deps = okDeps();
    await expect(recordCheckDeposit({
      invoiceIds: ['inv-1'], amountCents: 12000, photoFile: { buffer: jpeg, size: jpeg.length, originalname: 'front.jpg' },
      database: db, uploadPhotoFn: jest.fn(async () => { throw new Error('S3 down'); }), ...deps,
    })).rejects.toThrow(/S3 down/i);
    expect(deps.retirePiFn).not.toHaveBeenCalled();

    const deletePhotoFn = jest.fn(async () => {});
    const deps2 = okDeps();
    deps2.retirePiFn = jest.fn(async () => ({ status: 409, error: 'PI cancel failed' }));
    await expect(recordCheckDeposit({
      invoiceIds: ['inv-1'], amountCents: 12000, photoFile: { buffer: jpeg, size: jpeg.length, originalname: 'front.jpg' },
      database: db, uploadPhotoFn: jest.fn(async (id) => ({ key: `check-photos/${id}/front.jpg`, mimeType: 'image/jpeg', fileName: 'front.jpg', sizeBytes: 20 })),
      deletePhotoFn, ...deps2,
    })).rejects.toThrow(/PI cancel failed/i);
    expect(deletePhotoFn).toHaveBeenCalledTimes(1);
  });

  test('enrollReviewForCheckInvoice raises visit_closeout_review alert when enrollment returns recorded:false', async () => {
    const ReviewService = require('../services/review-request');
    const DispatchAlerts = require('../services/dispatch-alerts');
    const enrollSpy = jest.spyOn(ReviewService, 'enrollForPaidInvoice').mockResolvedValueOnce({ recorded: false });
    const alertSpy = jest.spyOn(DispatchAlerts, 'createAlert').mockResolvedValueOnce({ id: 'alert-1' });
    try {
      await enrollReviewForCheckInvoice({ id: 'inv-unrec-1' });
      expect(alertSpy).toHaveBeenCalledWith(expect.objectContaining({
        type: 'visit_closeout_review',
        severity: 'warn',
        payload: expect.objectContaining({ reason: 'review_enrollment_unrecorded', invoiceIds: ['inv-unrec-1'] }),
      }));
    } finally {
      enrollSpy.mockRestore();
      alertSpy.mockRestore();
    }
  });
});
