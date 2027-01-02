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
import { createEstimateTransport, sanitizeWalkupCalculateBody, sanitizeWalkupSavePayload } from './walkupEstimateHelpers';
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
    expect(screen.queryByRole('button', { name: 'Text' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Email' })).toBeInTheDocument();
  });

  it("shows a client's estimate the technician may not edit, and sends the version it shows", async () => {
    const intake = {
      intakeId: 'estimate-est-9', estimateId: 'est-9', clientEstimate: true, customerName: 'Route Sample', phone: '(941) 555-0142', email: '',
      address: '12 Sample Way, Bradenton, FL 34205', typedByTech: false, smsAllowed: true, emailAllowed: false, sendCount: 0, maxSends: null,
      readOnly: { reason: 'The customer accepted this estimate.', token: 'tok', editVersion: 'ver-9', canSend: true, status: 'draft', createdAt: '2026-12-29T15:00:00Z', monthlyTotal: 59 },
    };
    const fetchMock = vi.fn(async (url, init) => ({ ok: true, json: async () => (init?.method === 'POST' ? { ok: true, sent: true, channels: { sms: { ok: true } } } : intake) }));
    vi.stubGlobal('fetch', fetchMock);

    renderAt('estimate-est-9');
    expect(await screen.findByText('The customer accepted this estimate.')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-estimator')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.queryByText(/Sends used/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Text' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    await waitFor(() => expect(screen.getByText('Estimate sent.')).toBeInTheDocument());
    const [url, init] = fetchMock.mock.calls.find(([, options]) => options?.method === 'POST');
    expect(url).toContain('/intakes/estimate-est-9/send');
    expect(JSON.parse(init.body)).toMatchObject({ channel: 'sms', expectedEditVersion: 'ver-9', shownPhone: '(941) 555-0142' });
  });

  const CLIENT = {
    intakeId: 'estimate-est-9', estimateId: 'est-9', clientEstimate: true, canRaisePrices: true, canDiscount: true, customerName: 'Route Sample', phone: '(941) 555-0142', email: '',
    address: '12 Sample Way, Bradenton, FL 34205', typedByTech: false, smsAllowed: true, emailAllowed: false, sendCount: 0, maxSends: null,
  };
  const answers = (...sends) => vi.fn(async (_url, init) => {
    if (init?.method !== 'POST') return { ok: true, json: async () => CLIENT_NOW };
    const [status, body] = sends.shift();
    return { ok: status < 400, status, json: async () => body };
  });
  let CLIENT_NOW = CLIENT;
  const sentBodies = (fetchMock) => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(init.body));
  const textButton = () => screen.getByRole('button', { name: 'Text' });
  const openSend = async () => {
    renderAt('estimate-est-9');
    fireEvent.click(await screen.findByRole('button', { name: 'Open Walkup Send' }));
  };

  it.each([['Text', 'sms'], ['Email', 'email'], ['Both', 'both']])('%s sends by %s', async (label, channel) => {
    CLIENT_NOW = { ...CLIENT, email: 'route@example.com', emailAllowed: true };
    const fetchMock = answers([200, { ok: true, sent: true, channels: {} }]);
    vi.stubGlobal('fetch', fetchMock);
    await openSend();
    await waitFor(() => expect(screen.getByRole('button', { name: label })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: label }));
    await waitFor(() => expect(sentBodies(fetchMock)).toHaveLength(1));
    expect(sentBodies(fetchMock)[0].channel).toBe(channel);
    CLIENT_NOW = CLIENT;
  });

  it('shows every home that goes out together, with its price, and sends the versions it showed', async () => {
    CLIENT_NOW = { ...CLIENT, group: { versions: { a: 'v1', b: 'v2' }, homes: [
      { id: 'a', address: '12 Sample Way', status: 'draft', createdAt: '2026-12-29T15:00:00Z', monthlyTotal: 59 },
      { id: 'b', address: '99 Other Street', status: 'draft', createdAt: '2026-12-29T15:00:00Z', oneTimeTotal: 1800 },
    ] } };
    const fetchMock = answers([200, { ok: true, sent: true, channels: { sms: { ok: true } } }]);
    vi.stubGlobal('fetch', fetchMock);
    await openSend();
    expect(await screen.findByText('Sending 2 homes')).toBeInTheDocument();
    expect(screen.getByText('99 Other Street')).toBeInTheDocument();
    expect(screen.getByText(/1,800.* one time/)).toBeInTheDocument();
    fireEvent.click(textButton());
    await screen.findByText('Estimate sent.');
    expect(sentBodies(fetchMock)[0].groupVersions).toEqual({ a: 'v1', b: 'v2' });
    CLIENT_NOW = CLIENT;
  });

  it('asks the technician to check a flagged price and count the palms, then sends with both answers', async () => {
    const fetchMock = answers(
      [409, { code: 'ENGINE_REVIEW_REQUIRED', error: 'Check the sizes and prices before you send it.' }],
      [409, { code: 'PALM_COUNT_REQUIRED', error: 'Count the palms.' }],
      [200, { ok: true, sent: true, channels: { sms: { ok: true } } }],
    );
    vi.stubGlobal('fetch', fetchMock);
    await openSend();
    await waitFor(() => expect(textButton()).not.toBeDisabled());
    fireEvent.click(textButton());
    await screen.findByText('Check the sizes and prices before you send it.');
    expect(textButton()).toBeDisabled();
    fireEvent.click(screen.getByRole('switch', { name: 'I checked the sizes and prices' }));
    fireEvent.click(textButton());
    const palms = await screen.findByLabelText('Palms counted');
    expect(textButton()).toBeDisabled();
    fireEvent.change(palms, { target: { value: '6' } });
    fireEvent.click(textButton());
    await screen.findByText('Estimate sent.');
    const bodies = sentBodies(fetchMock);
    expect(bodies[0]).not.toHaveProperty('acknowledgeEngineReview');
    expect(bodies[2]).toMatchObject({ acknowledgeEngineReview: true, confirmedPalmCount: 6 });
  });

  it("carries a technician's price changes on a client's estimate, and none on a walk-up quote", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const manualDiscount = { source: 'legacy_custom', type: 'PERCENT', value: 10, internalReason: 'why' };
    const linePriceOverrides = { pest_control: { raiseAmount: 10, reason: 'why' } };
    const calculate = { profile: {}, selectedServices: ['PEST'], options: { manualDiscount, linePriceOverrides }, operatorSetupFeeWaiver: { waiveSetupFee: true, internalReason: 'why' } };
    const save = { estimateData: { engineRequest: calculate, inputs: { billByInvoice: true }, firstVisitDiscount: { amount: 50 }, result: { x: 1 } }, monthlyTotal: 1, priceChangeReason: 'gone', acknowledgeEngineReview: true };
    for (const intake of [CLIENT, { intakeId: 'intake-1' }]) {
      const transport = createEstimateTransport({ intakeId: intake.intakeId, intake });
      expect([transport.canRaisePrices, transport.canDiscount, transport.isAdminOperator(() => true)]).toEqual([Boolean(intake.clientEstimate), Boolean(intake.clientEstimate), false]);
      await transport.fetch('/api/admin/estimator/calculate-estimate', { method: 'POST', body: JSON.stringify(calculate) });
      await transport.fetch('/api/admin/estimates/est-9', { method: 'PUT', body: JSON.stringify(save) });
    }
    const [clientCalc, clientSave, walkupCalc, walkupSave] = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(clientCalc).toMatchObject({ options: { manualDiscount, linePriceOverrides }, operatorSetupFeeWaiver: { waiveSetupFee: true } });
    expect(clientSave).toMatchObject({ priceChangeReason: 'gone', acknowledgeEngineReview: true, estimateData: { firstVisitDiscount: { amount: 50 }, inputs: { billByInvoice: false } } });
    expect(clientSave.monthlyTotal).toBeUndefined();
    expect(clientSave.estimateData.result).toBeUndefined();
    for (const body of [walkupCalc, walkupSave]) expect(JSON.stringify(body)).not.toMatch(/why|gone|raiseAmount|"amount"/);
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
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));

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
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    await waitFor(() => expect(screen.getByText(/Outside texting hours/i)).toBeInTheDocument());
    expect(screen.queryByText('Estimate sent.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Email' }));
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
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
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
    expect(screen.getByRole('button', { name: 'Both' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Text' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Email' })).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/I reviewed this pricing warning/i));
    expect(screen.getByRole('button', { name: 'Both' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Text' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Email' })).not.toBeDisabled();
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
