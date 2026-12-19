'use strict';

const { firstDeliveryOutcome, resolvedSendOutcome } = require('../services/invoice-send-outcome');

describe('chemical add-on review hold classification, 409 send refusal, and $0 hold release', () => {
  test('firstDeliveryOutcome and resolvedSendOutcome classify INVOICE_CHEMICAL_ADDON_HOLD as held', () => {
    const err = new Error('Invoice inv-1 is held for office billing review of a chemical area add-on');
    err.code = 'INVOICE_CHEMICAL_ADDON_HOLD';
    expect(firstDeliveryOutcome(err, true)).toEqual({
      type: 'held',
      code: 'INVOICE_CHEMICAL_ADDON_HOLD',
      reason: err.message,
    });
    expect(firstDeliveryOutcome(err, false)).toEqual({
      type: 'held',
      code: 'INVOICE_CHEMICAL_ADDON_HOLD',
      reason: err.message,
    });
    expect(
      resolvedSendOutcome({
        ok: false,
        code: 'INVOICE_CHEMICAL_ADDON_HOLD',
        reason: 'invoice is held for office chemical add-on review',
      }),
    ).toEqual({
      type: 'held',
      code: 'INVOICE_CHEMICAL_ADDON_HOLD',
      reason: 'invoice is held for office chemical add-on review',
    });
  });

  test('POST /:id/send returns HTTP 409 instead of 500 when InvoiceService throws or resolves INVOICE_CHEMICAL_ADDON_HOLD', async () => {
    await jest.isolateModulesAsync(async () => {
      const sendErr = new Error('Invoice inv-chem-1 is held for office billing review of a chemical area add-on');
      sendErr.code = 'INVOICE_CHEMICAL_ADDON_HOLD';
      const mockSendViaSMSAndEmail = jest
        .fn()
        .mockRejectedValueOnce(sendErr)
        .mockResolvedValueOnce({
          ok: false,
          code: 'INVOICE_CHEMICAL_ADDON_HOLD',
          reason: 'invoice is held for office chemical add-on review',
        });

      jest.doMock('../models/db', () => jest.fn());
      jest.doMock('../services/invoice', () => ({
        sendViaSMSAndEmail: mockSendViaSMSAndEmail,
      }));

      const adminInvoices = require('../routes/admin-invoices');
      const layer = adminInvoices.stack.find((l) => l.route?.path === '/:id/send' && l.route.methods.post);
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;

      const invoke = async (body) => {
        let statusCode = 200;
        let jsonBody = null;
        const req = { params: { id: '11111111-1111-4111-8111-111111111111' }, body, technicianId: 'admin-1' };
        const res = {
          status(code) { statusCode = code; return this; },
          json(payload) { jsonBody = payload; return this; },
        };
        await handler(req, res, (err) => { throw err; });
        return { statusCode, jsonBody };
      };

      const thrownOut = await invoke({ firstDelivery: true });
      expect(thrownOut.statusCode).toBe(409);
      expect(thrownOut.jsonBody).toMatchObject({
        ok: false,
        code: 'INVOICE_CHEMICAL_ADDON_HOLD',
      });

      const resolvedOut = await invoke({ firstDelivery: true });
      expect(resolvedOut.statusCode).toBe(409);
      expect(resolvedOut.jsonBody).toMatchObject({
        ok: false,
        code: 'INVOICE_CHEMICAL_ADDON_HOLD',
      });
    });
  });

  test('PUT /:id { releaseChemicalReviewHold: true } clears hold under FOR UPDATE lock with zero outbound comms, and rejects invalid/unheld requests', async () => {
    await jest.isolateModulesAsync(async () => {
      let currentRow = {
        id: '11111111-1111-4111-8111-111111111111',
        status: 'draft',
        payer_id: null,
        payer_statement_id: null,
        scheduled_send_error: 'chemical_addon_review:svc-42',
        scheduled_send_at: null,
      };
      const updates = [];
      const accessedTables = [];

      const trx = jest.fn((table) => {
        accessedTables.push(table);
        const q = {
          where: jest.fn(() => q),
          forUpdate: jest.fn(() => q),
          first: jest.fn(async () => currentRow),
          update: jest.fn(async (patch) => {
            updates.push(patch);
            currentRow = { ...currentRow, ...patch };
            return 1;
          }),
        };
        return q;
      });
      const mockDb = jest.fn();
      mockDb.transaction = jest.fn(async (fn) => fn(trx));
      const mockGetById = jest.fn(async () => ({
        ...currentRow,
        chemical_review_hold: false,
      }));
      const mockSendViaSMSAndEmail = jest.fn();

      jest.doMock('../models/db', () => mockDb);
      jest.doMock('../services/invoice', () => ({
        getById: mockGetById,
        update: jest.fn(),
        sendViaSMSAndEmail: mockSendViaSMSAndEmail,
      }));

      const adminInvoices = require('../routes/admin-invoices');
      const layer = adminInvoices.stack.find((l) => l.route?.path === '/:id' && l.route.methods.put);
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;

      const invoke = async (body, extraReq = {}) => {
        let statusCode = 200;
        let jsonBody = null;
        const req = {
          params: { id: '11111111-1111-4111-8111-111111111111' },
          body,
          ...extraReq,
        };
        const res = {
          status(code) { statusCode = code; return this; },
          json(payload) { jsonBody = payload; return this; },
        };
        await handler(req, res, (err) => { throw err; });
        return { statusCode, jsonBody };
      };

      // Reject mixed payload keys
      const mixed = await invoke({ releaseChemicalReviewHold: true, title: 'Injected' });
      expect(mixed.statusCode).toBe(400);
      expect(updates).toHaveLength(0);

      // Clean release clears hold stamp and sends 0 comms / touches 0 followup tables
      const released = await invoke({ releaseChemicalReviewHold: true });
      expect(released.statusCode).toBe(200);
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        scheduled_send_error: null,
        scheduled_send_at: null,
      });
      expect(accessedTables).toEqual(['invoices', 'invoices']);
      expect(mockSendViaSMSAndEmail).not.toHaveBeenCalled();
      expect(released.jsonBody.chemical_review_hold).toBe(false);

      // Second call on already-released invoice returns 409 not_held_for_chemical_review
      const repeat = await invoke({ releaseChemicalReviewHold: true });
      expect(repeat.statusCode).toBe(409);
      expect(repeat.jsonBody).toMatchObject({ code: 'not_held_for_chemical_review' });

      // Paid/void invoice refuses release
      currentRow = { ...currentRow, status: 'paid', scheduled_send_error: 'chemical_addon_review:svc-42' };
      const paidRefusal = await invoke({ releaseChemicalReviewHold: true });
      expect(paidRefusal.statusCode).toBe(409);
      expect(paidRefusal.jsonBody).toMatchObject({ code: 'invoice_not_collectible' });
    });
  });
});
