// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import DocumentActionBar from '../components/DocumentActionBar';
import EstimateViewPage from './EstimateViewPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute('data-glass-theme');
});

function makeBaseData({ services = null, showOneTimeOption = false, isOneTimeOnly = false, oneTimeBreakdown = null, promoCode = null } = {}) {
  const pestFreqs = [
    {
      key: 'quarterly',
      label: 'Quarterly',
      recommended: true,
      monthly: 45,
      annual: 540,
      perVisit: 135,
      perTreatment: 135,
      visitsPerYear: 4,
      sameDayTreatmentTotal: 135,
      billedPerApplication: true,
      perServiceTreatments: [{
        service: 'pest_control',
        label: 'Pest Control',
        perTreatment: 135,
        displayPrice: 135,
        visitsPerYear: 4,
        monthly: 45,
        billedPerApplication: true,
      }],
    },
    {
      key: 'bi_monthly',
      label: 'Bi-Monthly',
      monthly: 59.4,
      annual: 712.8,
      perVisit: 118.8,
      perTreatment: 118.8,
      visitsPerYear: 6,
      sameDayTreatmentTotal: 118.8,
      billedPerApplication: true,
      perServiceTreatments: [{
        service: 'pest_control',
        label: 'Pest Control',
        perTreatment: 118.8,
        displayPrice: 118.8,
        visitsPerYear: 6,
        monthly: 59.4,
        billedPerApplication: true,
      }],
    },
  ];
  const defaultServices = services || [{
    key: 'pest_control',
    label: 'Pest Control',
    isRecurring: true,
    isPest: true,
    frequencies: pestFreqs,
  }];
  return {
    glassDefault: true,
    estimate: {
      id: 'est-layout-1',
      token: 'tok-layout-1',
      slug: 'EST-2026-9901',
      status: 'sent',
      category: 'RESIDENTIAL',
      customerFirstName: 'Jordan',
      customerName: 'Jordan Sample',
      customerEmail: 'jordan@example.invalid',
      customerPhone: '+19415550199',
      address: '100 Example Lane, Bradenton, FL 34202',
      createdAt: '2026-12-21T15:00:00.000Z',
      expiresAt: '2027-01-04T23:59:59.000Z',
      licenseNumber: 'JB351547',
      isOneTimeOnly,
      showOneTimeOption,
      serviceCategory: 'pest',
      billByInvoice: false,
      siteConfirmationHold: false,
    },
    pricing: {
      defaultServiceMode: isOneTimeOnly ? 'one_time' : 'recurring',
      anchorOneTimePrice: showOneTimeOption || isOneTimeOnly ? 250 : 0,
      frequencies: isOneTimeOnly ? [] : pestFreqs,
      services: isOneTimeOnly ? [] : defaultServices,
      combinedRecurring: isOneTimeOnly ? null : {
        waveGuardDiscountPct: 0,
        frequencies: pestFreqs,
      },
      setupFee: isOneTimeOnly ? null : { service: 'waveguard_setup', amount: 99, label: 'WaveGuard setup', waivedWithPrepay: true },
      firstVisitFees: isOneTimeOnly ? [] : [{ service: 'waveguard_setup', amount: 99, label: 'WaveGuard setup', waivedWithPrepay: true }],
      oneTimeBreakdown: oneTimeBreakdown || (showOneTimeOption || isOneTimeOnly
        ? { total: 250, items: [{ service: 'one_time_pest', label: 'One-Time Pest Control', amount: 250, kind: 'charge' }] }
        : { total: 0, items: [] }),
    },
    promoCode,
    cta: {
      canAccept: true,
      terminalState: null,
      quoteRequired: false,
      acceptance: { mode: 'standard_slot_pick' },
    },
    renderFlags: {
      showWaveGuardSetupFee: !isOneTimeOnly,
      showPestRecurringAddOns: false,
      showOneTimePestAddOns: false,
      showServiceDetailsRequest: false,
    },
  };
}

function makeThreeServiceBundleData() {
  const pest = {
    key: 'pest_control',
    label: 'Pest Control',
    isRecurring: true,
    isPest: true,
    frequencies: [
      { key: 'quarterly', label: 'Quarterly', recommended: true, monthly: 45, annual: 540, perVisit: 135, perTreatment: 135, visitsPerYear: 4, billedPerApplication: true },
      { key: 'bi_monthly', label: 'Bi-Monthly', monthly: 59.4, annual: 712.8, perVisit: 118.8, perTreatment: 118.8, visitsPerYear: 6, billedPerApplication: true },
    ],
  };
  const lawn = {
    key: 'lawn_care',
    label: 'Lawn Care',
    isRecurring: true,
    frequencies: [
      { key: 'standard', label: 'Standard', recommended: true, monthly: 60, annual: 720, perVisit: 80, perTreatment: 80, visitsPerYear: 9, billedPerApplication: true },
    ],
  };
  const mosquito = {
    key: 'mosquito_control',
    label: 'Mosquito Control',
    isRecurring: true,
    frequencies: [
      { key: 'monthly12', label: 'Monthly', recommended: true, monthly: 70, annual: 840, perVisit: 70, perTreatment: 70, visitsPerYear: 12, billedPerApplication: true },
    ],
  };
  const comboQuarterly = {
    key: 'quarterly|standard|monthly12',
    serviceCadences: { pest_control: 'quarterly', lawn_care: 'standard', mosquito_control: 'monthly12' },
    monthly: 175,
    annual: 2100,
    billedPerApplication: true,
    perServiceTreatments: [
      { service: 'pest_control', label: 'Pest Control', perTreatment: 135, displayPrice: 135, visitsPerYear: 4, monthly: 45, billedPerApplication: true },
      { service: 'lawn_care', label: 'Lawn Care', perTreatment: 80, displayPrice: 80, visitsPerYear: 9, monthly: 60, billedPerApplication: true },
      { service: 'mosquito_control', label: 'Mosquito Control', perTreatment: 70, displayPrice: 70, visitsPerYear: 12, monthly: 70, billedPerApplication: true },
    ],
  };
  const comboBiMonthly = {
    key: 'bi_monthly|standard|monthly12',
    serviceCadences: { pest_control: 'bi_monthly', lawn_care: 'standard', mosquito_control: 'monthly12' },
    monthly: 189.4,
    annual: 2272.8,
    billedPerApplication: true,
    perServiceTreatments: [
      { service: 'pest_control', label: 'Pest Control', perTreatment: 118.8, displayPrice: 118.8, visitsPerYear: 6, monthly: 59.4, billedPerApplication: true },
      { service: 'lawn_care', label: 'Lawn Care', perTreatment: 80, displayPrice: 80, visitsPerYear: 9, monthly: 60, billedPerApplication: true },
      { service: 'mosquito_control', label: 'Mosquito Control', perTreatment: 70, displayPrice: 70, visitsPerYear: 12, monthly: 70, billedPerApplication: true },
    ],
  };
  const base = makeBaseData({ services: [pest, lawn, mosquito] });
  base.pricing.frequencies = [
    { key: 'quarterly', label: 'Quarterly', recommended: true, monthly: 175, annual: 2100, billedPerApplication: true, perServiceTreatments: comboQuarterly.perServiceTreatments },
    { key: 'bi_monthly', label: 'Bi-Monthly', monthly: 189.4, annual: 2272.8, billedPerApplication: true, perServiceTreatments: comboBiMonthly.perServiceTreatments },
  ];
  base.pricing.serviceCadenceCombos = [comboQuarterly, comboBiMonthly];
  base.pricing.combinedRecurring = { waveGuardDiscountPct: 0, frequencies: base.pricing.frequencies };
  base.pricing.setupFee = null;
  base.pricing.firstVisitFees = [];
  return base;
}

function stubEstimateFetch(payload, { onPromoSubmit = null } = {}) {
  const fetchMock = vi.fn(async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/promo-code') && opts.method === 'POST') {
      const result = onPromoSubmit ? onPromoSubmit(JSON.parse(opts.body)) : { promoCode: { canEnter: false, applied: { code: 'SAVE20', creditAmount: 20, credited: false } } };
      return { ok: true, status: 200, json: async () => result };
    }
    if (u.includes('/data')) {
      return { ok: true, status: 200, json: async () => payload };
    }
    if (u.includes('/slots') || u.includes('/availability')) {
      return { ok: true, status: 200, json: async () => ({ slots: [{ id: 'slot-1', date: '2026-12-23', dow: 'Wed', time: '9:00 AM', startTime: '09:00', endTime: '11:00', available: true }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ reviews: [] }) };
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderEstimatePage() {
  return render(
    <MemoryRouter initialEntries={['/estimate/tok-layout-1']}>
      <Routes>
        <Route path="/estimate/:token" element={<EstimateViewPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('PR A: estimate page layout improvements', () => {
  it('DocumentActionBar renders one neutral icon row with >=44px targets and aria-labels', () => {
    const { container } = render(<DocumentActionBar pdfUrl="/api/estimates/tok/pdf" />);
    const bar = container.querySelector('.doc-action-bar');
    expect(bar).not.toBeNull();
    // Neutral style: no gold primary accent on Download PDF.
    expect(bar.querySelector('[data-glass-accent]')).toBeNull();
    const pdfLink = screen.getByRole('link', { name: 'Download PDF' });
    const shareBtn = screen.getByRole('button', { name: 'Share' });
    const printBtn = screen.getByRole('button', { name: 'Print' });
    const loginLink = screen.getByRole('link', { name: 'Portal Login' });
    for (const el of [pdfLink, shareBtn, printBtn, loginLink]) {
      expect(el.getAttribute('aria-label')).toBeTruthy();
      expect(parseInt(el.style.minHeight, 10)).toBeGreaterThanOrEqual(44);
    }
  });

  it('Bundle total up top: shows per-application prices and plan average above first service card, updates with frequency, keeps bottom total', async () => {
    const payload = makeThreeServiceBundleData();
    stubEstimateFetch(payload);
    const { container } = renderEstimatePage();

    const topSummary = await waitFor(() => {
      const el = container.querySelector('[data-bundle-top-summary]');
      expect(el).not.toBeNull();
      return el;
    });
    expect(topSummary.textContent).toContain('$135.00');
    expect(topSummary.textContent).toContain('$80.00');
    expect(topSummary.textContent).toContain('$70.00');
    expect(topSummary.textContent).toContain('$175.00 a month');
    expect(topSummary.textContent).toContain('Averaged over the year. You pay after each application.');
    expect(topSummary.textContent).not.toMatch(/\$175\.00\/mo/);

    // Appears BEFORE the first service card and keeps the bottom summary too.
    const bottomSummary = container.querySelector('[data-monthly-average-summary]');
    expect(bottomSummary).not.toBeNull();
    expect(topSummary.compareDocumentPosition(bottomSummary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Switching pest frequency to Bi-Monthly updates the top summary live.
    fireEvent.click(screen.getByRole('button', { name: 'Bi-Monthly frequency' }));
    await waitFor(() => {
      expect(container.querySelector('[data-bundle-top-summary]')?.textContent).toContain('$118.80');
      expect(container.querySelector('[data-bundle-top-summary]')?.textContent).toContain('$189.40 a month');
    });
  });

  it('the title drops the recurring guarantees while the one-time option is picked, and restores them after', async () => {
    const payload = makeBaseData({ showOneTimeOption: true });
    payload.estimate.serviceCategory = 'pest_control';
    stubEstimateFetch(payload);
    const { container } = renderEstimatePage();
    const title = () => container.querySelector('h1').parentElement.textContent;
    await waitFor(() => expect(title()).toMatch(/unlimited free callbacks, and a 90-day money-back guarantee/));

    fireEvent.click(screen.getByRole('button', { name: 'One-Time Pest Control' }));
    await waitFor(() => expect(title()).toMatch(/One visit, priced from your actual property/));
    expect(title()).not.toMatch(/callbacks|money-back/i);

    fireEvent.click(screen.getByRole('button', { name: 'Recurring Pest Control' }));
    await waitFor(() => expect(title()).toMatch(/90-day money-back guarantee/));
  });

  it('Floating approve bar hides whenever Recurring / One-Time choice overlaps the bottom bar zone at 390x844 and 320px', async () => {
    const payload = makeBaseData({ showOneTimeOption: true });
    stubEstimateFetch(payload);
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const { container } = renderEstimatePage();

    const modeChoice = await waitFor(() => {
      const el = container.querySelector('[data-mode-choice]');
      expect(el).not.toBeNull();
      return el;
    });
    // Simulate toggle overlapping bottom 104px sticky zone at 390x844.
    vi.spyOn(modeChoice, 'getBoundingClientRect').mockReturnValue({
      top: 760, bottom: 820, left: 16, right: 374, width: 358, height: 60,
    });
    fireEvent(window, new Event('resize'));
    await waitFor(() => expect(container.querySelector('.gc-mbb')).toBeNull());

    // Once scrolled clear above the sticky zone, sticky bar appears.
    modeChoice.getBoundingClientRect.mockReturnValue({
      top: 120, bottom: 180, left: 16, right: 374, width: 358, height: 60,
    });
    fireEvent(window, new Event('scroll'));
    await waitFor(() => expect(container.querySelector('.gc-mbb')).not.toBeNull());
  });

  it('Promo code box renders AFTER appointment times and refreshes estimate data on apply before approval', async () => {
    let applied = false;
    const payload = makeBaseData({ promoCode: { canEnter: true, applied: null } });
    const fetchMock = vi.fn(async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/promo-code') && opts.method === 'POST') {
        applied = true;
        return { ok: true, status: 200, json: async () => ({ promoCode: { canEnter: false, applied: { code: 'SAVE20', creditAmount: 20, credited: false } } }) };
      }
      if (u.includes('/data')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ...payload,
            promoCode: applied
              ? { canEnter: false, applied: { code: 'SAVE20', creditAmount: 20, credited: false } }
              : { canEnter: true, applied: null },
          }),
        };
      }
      if (u.includes('/slots') || u.includes('/availability')) {
        return { ok: true, status: 200, json: async () => ({ slots: [{ id: 'slot-1', date: '2026-12-23', dow: 'Wed', time: '9:00 AM', startTime: '09:00', endTime: '11:00', available: true }] }) };
      }
      return { ok: true, status: 200, json: async () => ({ reviews: [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const { container } = renderEstimatePage();
    const promoSection = await waitFor(() => {
      const el = container.querySelector('[data-section="promo-code"]');
      expect(el).not.toBeNull();
      return el;
    });
    const bookingEl = container.querySelector('#estimate-booking-section') || container.querySelector('[id*="booking"]');
    expect(bookingEl).not.toBeNull();
    // Promo code section must appear AFTER booking/appointment times.
    expect(bookingEl.compareDocumentPosition(promoSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Entering a promo code triggers a /data refresh (repricing before approval).
    const dataCallsBefore = fetchMock.mock.calls.filter(([u]) => String(u).includes('/data')).length;
    fireEvent.change(within(promoSection).getByRole('textbox'), { target: { value: 'SAVE20' } });
    fireEvent.click(within(promoSection).getByRole('button', { name: /apply/i }));
    await waitFor(() => {
      expect(container.querySelector('[data-promo-applied="true"]')).not.toBeNull();
      const dataCallsAfter = fetchMock.mock.calls.filter(([u]) => String(u).includes('/data')).length;
      expect(dataCallsAfter).toBeGreaterThan(dataCallsBefore);
    });
  });

  it('One-time-only quote never uses "plan" in approve button labels', async () => {
    const payload = makeBaseData({ isOneTimeOnly: true });
    stubEstimateFetch(payload);
    renderEstimatePage();

    const approveBtn = await waitFor(() => screen.getByRole('button', { name: /Approve and schedule/i }));
    expect(approveBtn.textContent.toLowerCase()).not.toContain('plan');
  });
});
