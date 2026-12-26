'use strict';

/**
 * Pack 3a — Unified EOD reconciliation, manual-payment promise linkage,
 * cron-lock interactive slot reservation + 503 copy, and permit-sync office bell.
 */
const fs = require('node:fs');
const path = require('node:path');

describe('Pack 3a — manual payment metadata & call-commitments reader', () => {
  test('buildManualPaymentLedgerRow always stamps metadata.invoice_id on every manual payment', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/invoice-manual-payment.js'), 'utf8');
    expect(src).toContain('const meta = { invoice_id: row.id };');
    expect(src).toContain('paymentRow.metadata = JSON.stringify(meta);');
    // Must NOT gate metadata on payer_id/credit_applied/partBefore anymore.
    expect(src).not.toContain('if (row.payer_id || Number(row.credit_applied) > 0');
  });

  test('call-commitments resolveMakePayment keeps strict per-invoice match and matches legacy NULL-metadata manual payments by invoice number prefix', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/call-commitments.js'), 'utf8');
    expect(src).toContain("p.metadata::jsonb ->> 'invoice_id' = i.id::text");
    expect(src).toContain("p.metadata IS NULL AND p.customer_id = i.customer_id AND i.invoice_number IS NOT NULL");
    expect(src).toContain("LEFT(p.description, LENGTH('Invoice ' || i.invoice_number || ' —')) = 'Invoice ' || i.invoice_number || ' —'");
  });

  test('admin-communications maps cron-lock no_connection to 503 busy copy and keeps 409 for real lease_held', () => {
    const src = fs.readFileSync(path.join(__dirname, '../routes/admin-communications.js'), 'utf8');
    expect(src).toContain("function cronLockSkipResponse(result, busyMessage, heldMessage)");
    expect(src).toContain("if (result?.reason === 'no_connection') return { status: 503, error: busyMessage };");
    expect(src).toContain("'System is busy right now — try sending again in a moment.'");
  });
});

describe('Pack 3a — permit-sync consecutive failure office bell', () => {
  test('raises office bell on 2+ consecutive failures and auto-clears on recovery', async () => {
    jest.isolateModules(async () => {});
    const raiseAdminAlert = jest.fn(async () => ({ id: 'alert-1' }));
    const openAdminAlertKeys = jest.fn(async () => []);
    const closeAdminAlertKeys = jest.fn(async () => 1);
    const makeFakeDb = (priorFailures) => jest.fn((table) => {
      expect(table).toBe('job_health');
      return {
        where: () => ({ first: async () => ({ consecutive_failures: priorFailures }) }),
      };
    });

    await new Promise((resolve, reject) => {
      jest.isolateModules(() => {
        (async () => {
          jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
          jest.doMock('../services/admin-alert-compose', () => ({ raiseAdminAlert }));
          jest.doMock('../services/admin-alert-episodes', () => ({ openAdminAlertKeys, closeAdminAlertKeys }));
          const { notifyPermitSyncOutcome, PERMIT_SYNC_ALERT_KEY } = require('../services/property-lookup/permit-sync-run');

          // 1st failure (prior=0 -> total=1): stays quiet
          const first = await notifyPermitSyncOutcome({ ok: false, errorMessage: 'HTTP 403', dbConn: makeFakeDb(0) });
          expect(first).toEqual({ alerted: false, cleared: false });
          expect(raiseAdminAlert).not.toHaveBeenCalled();

          // 2nd consecutive failure (prior=1 -> total=2): raises office bell
          const second = await notifyPermitSyncOutcome({ ok: false, errorMessage: 'HTTP 403', dbConn: makeFakeDb(1) });
          expect(second).toEqual({ alerted: true, cleared: false });
          expect(raiseAdminAlert).toHaveBeenCalledWith(
            'system',
            expect.objectContaining({ area: 'System', severity: 'needs-you' }),
            expect.objectContaining({ dedupeKey: PERMIT_SYNC_ALERT_KEY, dedupeOpenOnly: true }),
          );

          // Recovery when bell is open: closes it
          openAdminAlertKeys.mockResolvedValueOnce([PERMIT_SYNC_ALERT_KEY]);
          const recovered = await notifyPermitSyncOutcome({ ok: true, dbConn: makeFakeDb(2) });
          expect(recovered).toEqual({ alerted: false, cleared: true });
          expect(closeAdminAlertKeys).toHaveBeenCalledWith(
            expect.anything(),
            [PERMIT_SYNC_ALERT_KEY],
            'permit_sync_recovered',
            expect.objectContaining({ resolution: expect.stringMatching(/completed cleanly/i) }),
          );
        })().then(resolve, reject);
      });
    });
  });
});

describe('Pack 3a — admin-command-center pagination, sort, invoice badge & EOD extras', () => {
  test('supports oldest-first sort, offset pagination, combined/SR invoice badges, Billing Recovery reuse, stale submitted claims, and explicit read errors', async () => {
    await new Promise((resolve, reject) => {
      jest.isolateModules(() => {
        (async () => {
          const callsByTable = [];
          let failInvoiceRead = false;
          const makeChain = (table, resolveRows) => {
            const calls = [];
            callsByTable.push({ table, calls });
            const c = {
              where(...a) { calls.push(['where', ...a]); if (typeof a[0] === 'function') a[0].call(c, c); return c; },
              orWhere(...a) { calls.push(['orWhere', ...a]); if (typeof a[0] === 'function') a[0].call(c, c); return c; },
              whereIn(...a) { calls.push(['whereIn', ...a]); return c; },
              orWhereIn(...a) { calls.push(['orWhereIn', ...a]); return c; },
              whereNotIn(...a) { calls.push(['whereNotIn', ...a]); return c; },
              whereNull(...a) { calls.push(['whereNull', ...a]); return c; },
              whereNotNull(...a) { calls.push(['whereNotNull', ...a]); return c; },
              orWhereNull(...a) { calls.push(['orWhereNull', ...a]); return c; },
              orWhereNotIn(...a) { calls.push(['orWhereNotIn', ...a]); return c; },
              whereNotExists(...a) { calls.push(['whereNotExists', ...a]); return c; },
              whereRaw(...a) { calls.push(['whereRaw', ...a]); return c; },
              leftJoin(...a) { calls.push(['leftJoin', ...a]); return c; },
              join(...a) { calls.push(['join', ...a]); return c; },
              orderBy(...a) { calls.push(['orderBy', ...a]); return c; },
              limit(...a) { calls.push(['limit', ...a]); return c; },
              offset(...a) { calls.push(['offset', ...a]); return c; },
              select(...a) { calls.push(['select', ...a]); return c; },
              then(res, rej) { return Promise.resolve().then(() => resolveRows(calls)).then(res, rej); },
            };
            return c;
          };
          const mockDb = jest.fn((table) => {
            if (table === 'scheduled_services as s') {
              return makeChain(table, (calls) => {
                if (calls.some(([m, a]) => m === 'select' && a?.__raw?.includes('COUNT(*)'))) {
                  return [{ count: 120, recent_count: 4 }];
                }
                return [
                  { id: 'v-old', customer_id: 'c-1', service_type: 'Lawn Care', scheduled_date: '2026-11-01', status: 'pending', source_estimate_id: null, first_name: 'Sam', last_name: 'Backlog', technician_id: 't-1', tech_name: 'Tech One' },
                  { id: 'v-comb', customer_id: 'c-2', service_type: 'Mosquito', scheduled_date: '2026-11-02', status: 'confirmed', arrived_at: new Date('2026-11-02T14:00:00Z'), window_start: '09:00:00', window_end: '10:30:00', estimated_duration_minutes: 90, source_estimate_id: 'est-1', first_name: 'Pat', last_name: 'Combined' },
                ];
              });
            }
            if (table === 'invoices as i') {
              return makeChain(table, () => {
                if (failInvoiceRead) throw new Error('db timeout');
                return [
                  { id: 'inv-draft-1', scheduled_service_id: 'v-old', sr_scheduled_service_id: null, status: 'draft' },
                ];
              });
            }
            if (table === 'stripe_invoice_charge_attempts as a') {
              return makeChain(table, () => [{
                id: 'att-1', invoice_id: 'inv-9', amount: '129.00', error_message: 'timeout',
                created_at: new Date('2026-12-15T10:00:00Z'), invoice_number: 'WPC-900', customer_id: 'c-9', first_name: 'Pat', last_name: 'Stuck',
              }]);
            }
            return makeChain(table, () => []);
          });
          mockDb.raw = (sql, bindings) => ({ __raw: sql, bindings });

          const listUninvoicedLeaks = jest.fn(async () => ({
            leaks: [{ scheduled_service_id: 'unb-1', customer_id: 'c-9', customer: 'Pat Unbilled', service_type: 'General Pest', scheduled_date: '2026-12-10', price: 149 }],
            needs_review: [],
          }));
          jest.doMock('../models/db', () => mockDb);
          jest.doMock('../routes/admin-billing-recovery', () => ({ listUninvoicedLeaks }));
          jest.doMock('../services/billing-lane', () => ({
            siblingInvoiceCoverageVerdict: jest.fn(async (row) => (
              row.id === 'v-comb' ? { status: 'covered', invoice: { id: 'inv-comb-1', status: 'paid' } } : { status: 'none', invoice: null }
            )),
          }));
          jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
          jest.doMock('../middleware/admin-auth', () => ({
            adminAuthenticate: (_r, _s, n) => n(),
            requireAdmin: (_r, _s, n) => n(),
          }));
          jest.doMock('../services/admin-alerts', () => ({
            syncCommandCenterAlerts: jest.fn(), applyAlertLifecycle: jest.fn(), updateAlert: jest.fn(), listEvents: jest.fn(),
          }));
          jest.doMock('../services/closeout-alerts', () => ({
            loadCloseoutStatuses: jest.fn(), closeoutIssuesForVisit: jest.fn(), CLOSEOUT_ALERT_LABELS: {},
          }));

          const { __private } = require('../routes/admin-command-center');
          const now = new Date('2026-12-15T12:00:00Z');
          const page = await __private.getStaleVisits(now, { limit: 25, offset: 50, sort: 'oldest' });
          expect(page.total).toBe(120);
          expect(page.sort).toBe('oldest');
          expect(page.hasMore).toBe(true);
          expect(page.invoiceStatusUnavailable).toBe(false);
          // Whose visit it is, and nobody for one that was never assigned.
          expect(page.visits.map((visit) => visit.employee)).toEqual([{ id: 't-1', name: 'Tech One', role: 'technician' }, null]);
          expect(page.visits[0].metadata).toMatchObject({ invoiceId: 'inv-draft-1', invoiceStatus: 'draft' });
          expect(page.visits[1].metadata).toMatchObject({ invoiceId: 'inv-comb-1', invoiceStatus: 'paid' });
          expect(page.visits.map((visit) => visit.metadata.arrived)).toEqual([false, true]);
          expect(page.visits[1].metadata).toMatchObject({ windowStart: '09:00:00', windowEnd: '10:30:00', estimatedDuration: 90 });
          const listCalls = callsByTable.filter((x) => x.table === 'scheduled_services as s')[1].calls;
          expect(listCalls).toContainEqual(['orderBy', 's.scheduled_date', 'asc']);
          expect(listCalls).toContainEqual(['offset', 50]);

          const extras = await __private.getEodReconciliationExtras(now);
          expect(listUninvoicedLeaks).toHaveBeenCalledWith(30);
          expect(extras.unbilledCompletedError).toBeNull();
          expect(extras.unbilledCompleted).toEqual([
            expect.objectContaining({ id: 'unb-1', estimatedPrice: 149, customerName: 'Pat Unbilled' }),
          ]);
          expect(extras.ambiguousChargesError).toBeNull();
          expect(extras.ambiguousCharges).toEqual([
            expect.objectContaining({
              id: 'att-1', invoiceNumber: 'WPC-900', amount: 129,
              href: '/admin/invoices?invoice=inv-9',
              guidance: expect.stringMatching(/Stripe Dashboard/i),
            }),
          ]);
          const chargeCalls = callsByTable.find((x) => x.table === 'stripe_invoice_charge_attempts as a').calls;
          expect(chargeCalls).toContainEqual(['where', 'a.status', 'claimed']);
          expect(chargeCalls).toContainEqual(['whereNotNull', 'a.submitted_at']);

          // Explicit availability error when invoice lookup fails (must NOT fake 'none')
          failInvoiceRead = true;
          const degraded = await __private.getStaleVisits(now, { limit: 25, offset: 0, sort: 'newest' });
          expect(degraded.invoiceStatusUnavailable).toBe(true);
          expect(degraded.visits[0].metadata.invoiceStatus).toBeNull();

          // Explicit availability error when Billing Recovery throws
          listUninvoicedLeaks.mockRejectedValueOnce(new Error('recovery db down'));
          const failedExtras = await __private.getEodReconciliationExtras(now);
          expect(failedExtras.unbilledCompletedError).toMatch(/could not be loaded/i);
          expect(failedExtras.ambiguousCharges).toHaveLength(1);
        })().then(resolve, reject);
      });
    });
  });
});
