// @vitest-environment jsdom
// Held WDO report clearance-timing notice on PayPageV2 (owner 2026-11-28 "ok go"):
// When invoice.heldReport is true, show a passive one-sentence notice above the
// payment form (and on the ACH bank-processing screen) explaining that card/debit
// unlocks the report in minutes while bank transfers take 3-5 business days.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PayPageV2 from './PayPageV2';
import ReceiptPage from './ReceiptPage';

vi.mock('../glass/glass-engine', () => ({ useGlassSurface: vi.fn() }));
vi.mock('../components/brand', async (importOriginal) => ({
  ...(await importOriginal()),
  WavesShell: ({ children }) => <div>{children}</div>,
  CustomerColumn: ({ children, ...props }) => <div {...props}>{children}</div>,
  BrandCard: ({ children }) => <section>{children}</section>,
  BrandButton: ({ children, ...props }) => <button type="button" {...props}>{children}</button>,
  SerifHeading: ({ children }) => <h1>{children}</h1>,
  HelpPhoneLink: () => <span>call Waves</span>,
}));
vi.mock('../components/BrandFooter', () => ({ default: () => null }));
vi.mock('../components/DocumentActionBar', () => ({ default: () => null }));
vi.mock('../lib/stripeLoader', () => ({ getStripe: vi.fn() }));

function response(status, body = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

function payload(invoiceOverrides = {}) {
  return {
    invoice: {
      id: 'inv-wdo-1',
      invoiceNumber: 'WPC-2026-0999',
      title: 'WDO Inspection',
      status: 'sent',
      heldReport: false,
      version: 1,
      saveRequired: false,
      captureNeeded: false,
      lineItems: [],
      subtotal: 175,
      discountAmount: 0,
      discountLabel: null,
      taxRate: 0,
      taxAmount: 0,
      total: 175,
      amountDue: 175,
      creditApplied: 0,
      dueDate: '2026-11-28',
      paidAt: null,
      notes: null,
      annualPrepay: null,
      attachments: [],
      ...invoiceOverrides,
    },
    service: { type: 'WDO Inspection', date: '2026-11-28', productsApplied: [], photos: [] },
    customer: { firstName: 'Taylor', lastName: 'Brooks', email: 'taylor@example.com', city: 'Parrish', state: 'FL', zip: '34219' },
    payer: null,
    processor: 'stripe',
    stripe: { available: true, publishableKey: 'pk_test_1' },
  };
}

function fakeStripe() {
  const make = () => ({
    on: vi.fn((evt, cb) => { if (evt === 'ready') setTimeout(cb, 0); }),
    mount: vi.fn(),
    destroy: vi.fn(),
    unmount: vi.fn(),
  });
  return {
    elements: vi.fn(() => ({ create: make, submit: vi.fn(async () => ({})), update: vi.fn() })),
    createPaymentMethod: vi.fn(async () => ({ paymentMethod: { id: 'pm_1' } })),
    confirmPayment: vi.fn(),
  };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/pay/deadbeefdeadbeefdeadbeef']}>
      <Routes>
        <Route path="/pay/:token" element={<PayPageV2 />} />
        <Route path="/receipt/:token" element={<div>receipt page</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PayPageV2 held WDO report clearance notice', () => {
  it('shows the card-vs-bank clearance notice above the payment form when invoice.heldReport is true', async () => {
    const { getStripe } = await import('../lib/stripeLoader');
    getStripe.mockResolvedValue(fakeStripe());
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (!init || !init.method || init.method === 'GET') return response(200, payload({ heldReport: true }));
      if (String(url).endsWith('/setup')) {
        return response(200, {
          clientSecret: 'cs_1',
          paymentIntentId: 'pi_1',
          amount: 175,
          baseAmount: 175,
          publishableKey: 'pk_test_1',
          status: 'requires_payment_method',
          version: 1,
          cardSurchargeRate: 0.029,
        });
      }
      return response(204, {});
    }));

    renderPage();
    const notice = await screen.findByTestId('held-wdo-report-notice', {}, { timeout: 4000 });
    expect(notice).toHaveTextContent(/emails automatically once payment clears/i);
    expect(notice).toHaveTextContent(/card or debit unlocks it in about a minute/i);
    expect(notice).toHaveTextContent(/bank transfer takes 3–5 business days/i);
  });

  it('hides the held WDO report notice when invoice.heldReport is false', async () => {
    const { getStripe } = await import('../lib/stripeLoader');
    getStripe.mockResolvedValue(fakeStripe());
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (!init || !init.method || init.method === 'GET') return response(200, payload({ heldReport: false }));
      if (String(url).endsWith('/setup')) {
        return response(200, {
          clientSecret: 'cs_1',
          paymentIntentId: 'pi_1',
          amount: 175,
          baseAmount: 175,
          publishableKey: 'pk_test_1',
          status: 'requires_payment_method',
          version: 1,
          cardSurchargeRate: 0.029,
        });
      }
      return response(204, {});
    }));

    renderPage();
    await screen.findByRole('group', { name: 'Payment method' }, { timeout: 4000 });
    expect(screen.queryByTestId('held-wdo-report-notice')).toBeNull();
  });

  it('adds the held-report release sentence to the bank-processing screen when invoice.heldReport is true', async () => {
    const { getStripe } = await import('../lib/stripeLoader');
    getStripe.mockResolvedValue(fakeStripe());
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (!init || !init.method || init.method === 'GET') return response(200, payload({ heldReport: true }));
      if (String(url).endsWith('/setup')) {
        return response(409, { error: 'Bank payment in progress', inProgress: true });
      }
      return response(204, {});
    }));

    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Your WDO inspection report will email automatically as soon as your bank transfer clears\./i)).toBeInTheDocument();
    });
  });

  it('shows the held-report release notice on the processing ReceiptPage when invoice.heldReport is true', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(200, {
      ...payload({ status: 'processing', heldReport: true }),
      payment: { amount: 175, state: 'processing', paymentDate: '2026-11-28T12:00:00Z' },
    })));
    render(
      <MemoryRouter initialEntries={['/receipt/deadbeefdeadbeefdeadbeef']}>
        <Routes>
          <Route path="/receipt/:token" element={<ReceiptPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const notice = await screen.findByTestId('receipt-held-wdo-report-notice', {}, { timeout: 4000 });
    expect(notice).toHaveTextContent(/WDO inspection report will email automatically as soon as your bank transfer clears/i);
  });
});
