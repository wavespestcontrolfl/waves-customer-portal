// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let lastOpenSendPromise = null;
vi.mock('../admin/EstimateToolViewV2', () => ({
  default: ({ initialCustomerName, initialAddress, editEstimateId, walkupScope, onBack }) => (
    <div data-testid="mock-estimator">
      <div>{initialCustomerName}</div>
      <div>{initialAddress}</div>
      <div>scope:{walkupScope?.intakeId}</div>
      <div>edit:{editEstimateId || 'none'}</div>
      <button type="button" onClick={() => { lastOpenSendPromise = walkupScope?.openWalkupSend?.('est-1', { expectedEditVersion: 'ver-1' }); }}>
        Open Walkup Send
      </button>
      <button
        type="button"
        onClick={() => { lastOpenSendPromise = walkupScope?.openWalkupSend?.('est-1', { expectedEditVersion: 'ver-2', warning: 'Property data is provisional. Pricing may change.' }); }}
      >
        Open Walkup Send With Warning
      </button>
      <button type="button" onClick={() => onBack?.()}>
        Back
      </button>
    </div>
  ),
}));

import TechWalkupEstimatePage from './TechWalkupEstimatePage';
import { sanitizeWalkupCalculateBody, sanitizeWalkupSavePayload } from './walkupEstimateHelpers';
import { isPathAdminOnly } from '../../config/adminNavigation';

beforeEach(() => {
  window.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderAt(intakeId = 'intake-1') {
  return render(
    <MemoryRouter initialEntries={[`/admin/walkup-estimate/${intakeId}`]}>
      <Routes>
        <Route path="/admin/walkup-estimate/:intakeId" element={<TechWalkupEstimatePage />} />
        <Route path="/admin/today" element={<div>Today Home</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('TechWalkupEstimatePage', () => {
  it('loads the scoped intake and shows email-only send when typedByTech is true', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        intakeId: 'intake-1',
        customerName: 'Jordan Smith',
        phone: '(941) 555-0101',
        email: 'jordan@example.com',
        address: '456 Oak St, Bradenton, FL 34209',
        typedByTech: true,
        smsAllowed: false,
        emailAllowed: true,
        sendCount: 0,
        maxSends: 3,
      }),
    }));

    renderAt('intake-1');
    await waitFor(() => expect(screen.getByTestId('mock-estimator')).toBeInTheDocument());
    expect(screen.getByText('scope:intake-1')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open Walkup Send' }));
    expect(screen.getByText(/Entered by technician\. Email delivery only/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send by text' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send by email' })).toBeInTheDocument();
  });

  it('surfaces STOP email fallback notice and forwards idempotencyKey and expectedEditVersion', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          intakeId: 'intake-2',
          customerName: 'Casey Doe',
          phone: '(941) 555-0102',
          email: 'casey@example.com',
          address: '789 Pine St, Sarasota, FL 34236',
          typedByTech: false,
          smsAllowed: true,
          emailAllowed: true,
          sendCount: 0,
          maxSends: 3,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          sent: true,
          sendCount: 1,
          maxSends: 3,
          fallbackEmailed: true,
          stoppedSms: true,
          channels: { sms: { ok: false, code: 'SUPPRESSED_OPT_OUT' }, email: { ok: true } },
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    renderAt('intake-2');
    await waitFor(() => expect(screen.getByTestId('mock-estimator')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Open Walkup Send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send by text' }));

    await waitFor(() => {
      expect(screen.getByText(/previously opted out of SMS \(STOP\), so Waves emailed the estimate/i)).toBeInTheDocument();
    });
    const sendBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(sendBody.channel).toBe('sms');
    expect(sendBody.expectedEditVersion).toBe('ver-1');
    expect(typeof sendBody.idempotencyKey).toBe('string');
    expect(sendBody.idempotencyKey.length).toBeGreaterThanOrEqual(8);
  });

  it('shows the server plain reason when HTTP 200 reports sent:false or uncertain:true, refreshes editVersion before next attempt, and resolves truthy on close', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          intakeId: 'intake-hold',
          estimateId: 'est-1',
          customerName: 'Taylor Roe',
          phone: '(941) 555-0104',
          email: 'taylor@example.com',
          address: '400 Gulf Dr, Bradenton, FL 34209',
          typedByTech: false,
          smsAllowed: true,
          emailAllowed: true,
          sendCount: 0,
          maxSends: 3,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: false,
          sent: false,
          fallbackEmailed: false,
          stoppedSms: false,
          sendCount: 0,
          maxSends: 3,
          channels: { sms: { ok: false, code: 'QUIET_HOURS_HOLD', error: 'Outside texting hours (8 AM - 8 PM ET).' } },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'est-1', editVersion: 'ver-after-hold' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: false,
          sent: false,
          uncertain: true,
          fallbackEmailed: false,
          stoppedSms: false,
          sendCount: 1,
          maxSends: 3,
          channels: { email: { ok: false, uncertain: true } },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'est-1', editVersion: 'ver-after-uncertain' }),
      });
    vi.stubGlobal('fetch', fetchMock);

    renderAt('intake-hold');
    await waitFor(() => expect(screen.getByTestId('mock-estimator')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Open Walkup Send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send by text' }));
    await waitFor(() => expect(screen.getByText(/Outside texting hours/i)).toBeInTheDocument());
    expect(screen.queryByText('Estimate sent.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Send by email' }));
    await waitFor(() => expect(screen.getByText(/Delivery outcome is uncertain/i)).toBeInTheDocument());
    expect(screen.queryByText('Estimate sent.')).not.toBeInTheDocument();
    const secondSendBody = JSON.parse(fetchMock.mock.calls[3][1].body);
    expect(secondSendBody.expectedEditVersion).toBe('ver-after-hold');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(await lastOpenSendPromise).toMatchObject({ sent: false, uncertain: true });
  });

  it('shows server plain error when send is refused with HTTP 409', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          intakeId: 'intake-409',
          customerName: 'Morgan Key',
          phone: '(941) 555-0105',
          email: 'morgan@example.com',
          address: '500 Bay St, Bradenton, FL 34209',
          typedByTech: false,
          smsAllowed: true,
          emailAllowed: true,
          sendCount: 0,
          maxSends: 3,
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          error: 'This phone number matches an existing customer with different details.',
          code: 'CUSTOMER_IDENTITY_REVIEW_REQUIRED',
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    renderAt('intake-409');
    await waitFor(() => expect(screen.getByTestId('mock-estimator')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Open Walkup Send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send by text' }));
    await waitFor(() => expect(screen.getByText(/matches an existing customer with different details/i)).toBeInTheDocument());
  });

  it('resets editEstimateId when navigating from an existing intake to a fresh intake', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          intakeId: 'intake-a',
          estimateId: 'est-a',
          customerName: 'First Customer',
          phone: '(941) 555-0101',
          email: 'a@example.com',
          address: '100 First St, Bradenton, FL 34209',
          typedByTech: false,
          smsAllowed: true,
          emailAllowed: true,
          sendCount: 0,
          maxSends: 3,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          intakeId: 'intake-b',
          estimateId: null,
          customerName: 'Second Customer',
          phone: '(941) 555-0102',
          email: 'b@example.com',
          address: '200 Second St, Bradenton, FL 34209',
          typedByTech: false,
          smsAllowed: true,
          emailAllowed: true,
          sendCount: 0,
          maxSends: 3,
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    function Switcher() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate('/admin/walkup-estimate/intake-b')}>
          Switch intake
        </button>
      );
    }

    render(
      <MemoryRouter initialEntries={['/admin/walkup-estimate/intake-a']}>
        <Switcher />
        <Routes>
          <Route path="/admin/walkup-estimate/:intakeId" element={<TechWalkupEstimatePage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('edit:est-a')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Switch intake' }));
    await waitFor(() => expect(screen.getByText('scope:intake-b')).toBeInTheDocument());
    expect(screen.getByText('edit:none')).toBeInTheDocument();
  });

  it('requires acknowledging pricing warning before enabling send buttons', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        intakeId: 'intake-warn',
        customerName: 'Warned Customer',
        phone: '(941) 555-0103',
        email: 'warn@example.com',
        address: '300 Warning Ln, Bradenton, FL 34209',
        typedByTech: false,
        smsAllowed: true,
        emailAllowed: true,
        sendCount: 0,
        maxSends: 3,
      }),
    }));

    renderAt('intake-warn');
    await waitFor(() => expect(screen.getByTestId('mock-estimator')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Open Walkup Send With Warning' }));
    expect(screen.getByText(/Property data is provisional/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send text and email' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send by text' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send by email' })).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/I reviewed this pricing warning/i));
    expect(screen.getByRole('button', { name: 'Send text and email' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send by text' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send by email' })).not.toBeDisabled();
  });

  it('strips prices, discounts, overrides, and office markers from walk-up calculate/save payloads', () => {
    const calc = sanitizeWalkupCalculateBody({
      profile: { homeSqFt: 2200, lotSqFt: 8000, pestProgramFloorArmed: false },
      selectedServices: ['PEST', 'LAWN'],
      options: {
        manualDiscount: { type: 'PERCENT', value: 50 },
        linePriceOverrides: { pest_control: { price: 1 } },
        serviceSpecificDiscounts: [{ service: 'pest_control', amount: 25 }],
        exclWaiveInspection: true,
        dethatchingManagerApproved: true,
        palmInjection: { palmCount: 3, customPricePerPalm: 1 },
      },
      lead: { leadId: 'lead-1' },
      operatorSetupFeeWaiver: { waiveSetupFee: true },
      operatorFirstVisitDiscount: { amount: 50 },
    });
    expect(calc.lead).toBeUndefined();
    expect(calc.operatorSetupFeeWaiver).toBeUndefined();
    expect(calc.operatorFirstVisitDiscount).toBeUndefined();
    expect(calc.profile.pestProgramFloorArmed).toBeUndefined();
    expect(calc.options.manualDiscount).toBeUndefined();
    expect(calc.options.linePriceOverrides).toBeUndefined();
    expect(calc.options.serviceSpecificDiscounts).toBeUndefined();
    expect(calc.options.exclWaiveInspection).toBeUndefined();
    expect(calc.options.dethatchingManagerApproved).toBeUndefined();
    expect(calc.options.palmInjection).toEqual({ palmCount: 3 });

    const saved = sanitizeWalkupSavePayload({
      expectedEditVersion: 'ver-9',
      monthlyTotal: 1,
      annualTotal: 12,
      onetimeTotal: 1,
      confirmAddress: true,
      billByInvoice: true,
      notes: 'secret',
      customerId: 'cust-1',
      estimateData: {
        inputs: { homeSqFt: '2200', manualDiscountType: 'PERCENT', manualDiscountValue: '50', exclWaive: 'YES', notes: 'secret' },
        result: { recurring: { grandTotal: 1 } },
        summary: { manualDiscount: { type: 'FIXED', value: 50 } },
        engineRequest: { profile: { homeSqFt: 2200 }, selectedServices: ['PEST'], options: { manualDiscount: { type: 'FIXED', value: 50 } } },
      },
      showOneTimeOption: true,
      offerTiers: false,
      offerTiersDeclined: false,
    });
    expect(saved.monthlyTotal).toBeUndefined();
    expect(saved.annualTotal).toBeUndefined();
    expect(saved.onetimeTotal).toBeUndefined();
    expect(saved.confirmAddress).toBeUndefined();
    expect(saved.billByInvoice).toBeUndefined();
    expect(saved.customerId).toBeUndefined();
    expect(saved.estimateData.result).toBeUndefined();
    expect(saved.estimateData.summary).toBeUndefined();
    expect(saved.estimateData.inputs.manualDiscountType).toBe('NONE');
    expect(saved.estimateData.inputs.exclWaive).toBe('NO');
    // The note to the customer travels; an amount never does, and a typed discount has no key to send.
    expect(saved.notes).toBe('secret');
    expect(saved.estimateData.catalogDiscountKey).toBeUndefined();
    expect(saved.estimateData.engineRequest.options.manualDiscount).toBeUndefined();
    expect(saved.expectedEditVersion).toBe('ver-9');
  });

  it('sends a discount from the list by its key alone', () => {
    const manualDiscount = { source: 'catalog_preset', presetKey: 'senior', type: 'PERCENT', value: 50 };
    const calc = sanitizeWalkupCalculateBody({ options: { manualDiscount } });
    expect(calc.options).toEqual({ catalogDiscountKey: 'senior' });
    const saved = sanitizeWalkupSavePayload({
      estimateData: { inputs: { manualDiscountPreset: 'senior', manualDiscountType: 'PERCENT', manualDiscountValue: '50' }, engineRequest: { options: { manualDiscount } } },
    });
    expect(saved.estimateData.catalogDiscountKey).toBe('senior');
    expect(saved.estimateData.engineRequest.options).toEqual({});
    expect(JSON.stringify(saved)).not.toContain('50');
  });

  it('allows only the scoped walk-up estimate route in TECH_ALLOWED_PATH_PREFIXES', () => {
    expect(isPathAdminOnly('/admin/walkup-estimate/11111111-2222-3333-4444-555555555555')).toBe(false);
    expect(isPathAdminOnly('/admin/pipeline')).toBe(true);
    expect(isPathAdminOnly('/admin/estimates')).toBe(true);
  });
});
