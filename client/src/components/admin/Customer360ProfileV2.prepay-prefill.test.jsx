// @vitest-environment jsdom
// AnnualPrepayModal estimate prefill: the server's estimate-derived suggestion
// fills the amount ONLY when nothing agreed with the customer (term / prepaid
// plan / profile rate) suggests first, and the hint always names its source.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnnualPrepayModal, AnnualPrepayInvoiceModal, estimateSuggestionMatchesService } from './Customer360ProfileV2';

beforeEach(() => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  vi.stubGlobal('fetch', vi.fn(async (url) => new Response(JSON.stringify(
    String(url).includes('/services/dropdown?') ? [
      { id: 'svc-pest', name: 'Pest Control', base_price: 999 },
      { id: 'svc-lawn', name: 'Lawn Care', base_price: 999 },
      { id: 'svc-commercial', name: 'Commercial Pest Control', base_price: 999 },
    ] : {},
  ), { status: 200 })));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

const BASE_CUSTOMER = {
  id: 'c-1',
  firstName: 'Pat',
  lastName: 'Sample',
  monthlyRate: 0,
  annualValue: 0,
};

const SUGGESTION = {
  estimateId: '5a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d',
  shortRef: '0B1C2D',
  status: 'viewed',
  amount: 384,
  baseAnnual: 384,
  discount: 0,
  serviceLabel: 'Quarterly Pest Control Service',
  coverageCadence: 'quarterly',
  coverageVisitCount: 4,
};

function renderModal(props = {}) {
  return render(
    <AnnualPrepayModal
      customer={BASE_CUSTOMER}
      activeTerm={null}
      prepaidPlans={[]}
      annualPrepayTerms={[]}
      onClose={() => {}}
      onSaved={() => {}}
      {...props}
    />,
  );
}

describe('a technician who handles billing', () => {
  const calls = (part) => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes(part));
  const answers = (routes) => vi.stubGlobal('fetch', vi.fn(async (url) => {
    const [, body, status = 200] = routes.find(([part]) => String(url).includes(part)) || [null, {}];
    return new Response(JSON.stringify(body), { status });
  }));
  const services = ['/services-dropdown', { groups: [{ items: [{ id: 's1', name: 'Lawn Care', serviceKey: 'lawn' }, { id: 's2', name: 'Old plan', retiredForSale: true }, { name: 'Fallback' }] }] }];
  beforeEach(() => localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician', canManageBilling: true })));

  it('records cash or a check, and picks from the services they book', async () => {
    answers([services]);
    renderModal();
    expect([...screen.getByRole('combobox', { name: 'Payment already collected by' }).options].map(({ value }) => value)).toEqual(['cash', 'check']);
    const { list } = screen.getByRole('combobox', { name: 'Service covered' });
    await waitFor(() => expect([...list.options].map(({ value }) => value)).toContain('Lawn Care'));
    expect([...list.options].map(({ value }) => value)).toEqual(expect.not.arrayContaining(['Old plan', 'Fallback']));
    expect(calls('/services/dropdown')).toEqual([]);
  });

  it.each([
    ['sends the bill once it is made', {}, [{ ok: true }], { delivery: { ok: true } }, 1],
    ['says so when it could not be sent', {}, [{ error: 'No phone' }, 409], { delivery: { ok: false, error: 'No phone' } }, 1],
    ['keeps what the server says it is not sure of', {}, [{ error: 'Not sure', code: 'INVOICE_DELIVERY_OUTCOME_UNCERTAIN' }, 400], { delivery: expect.objectContaining({ ok: false, code: 'INVOICE_DELIVERY_OUTCOME_UNCERTAIN' }) }, 1],
    ['does not call a lost answer a failure', {}, [{ error: 'Bad gateway' }, 502], { delivery: expect.objectContaining({ ok: false, code: 'OUTCOME_UNCERTAIN' }) }, 1],
    ['sends nothing when a deposit paid it all', { settledByDepositCredit: true, sendNext: false }, [{}], { settledByDepositCredit: true }, 0],
  ])('%s', async (_what, made, sent, saved, sends) => {
    answers([services, ['/annual-prepay-invoice', { success: true, invoice: { id: 'inv-1' }, sendNext: true, ...made }, 201], ['/invoices/inv-1/send', ...sent]]);
    const onSaved = vi.fn();
    render(<AnnualPrepayInvoiceModal customer={{ ...BASE_CUSTOMER, annualValue: 400 }} activeTerm={null} annualPrepayTerms={[]} onClose={() => {}} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create & send invoice' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining(saved)));
    expect(calls('/invoices/inv-1/send')).toHaveLength(sends);
  });
});

describe('AnnualPrepayServiceFields catalog load', () => {
  it('asks for sellable rows scoped to the customer, so every offered plan can be saved (codex r29 on #4786)', async () => {
    renderModal();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/services/dropdown?'))).toBe(true));
    const url = String(vi.mocked(fetch).mock.calls.find(([u]) => String(u).includes('/services/dropdown?'))[0]);
    expect(url).toContain('sellable=true');
    expect(url).toContain('sellable_customer_id=c-1');
  });
});

describe('AnnualPrepayServiceFields local options', () => {
  const catalogFetch = (rows) => vi.fn(async (url) => new Response(JSON.stringify(
    String(url).includes('/services/dropdown?') ? rows : {},
  ), { status: 200 }));
  const historyCustomer = { ...BASE_CUSTOMER, serviceTypes: 'Quarterly Tree & Shrub Care, Pest Control' };
  const offered = () => [...screen.getByRole('combobox', { name: 'Service covered' }).list.options].map((option) => option.value);

  it('drops a retired plan a non-holder only has in history, so the selector offers nothing the save refuses (codex r30 on #4786)', async () => {
    vi.stubGlobal('fetch', catalogFetch([{ id: 'svc-pest', name: 'Pest Control', base_price: 999 }]));
    renderModal({ customer: historyCustomer });
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/services/dropdown?'))).toBe(true));
    await waitFor(() => expect(offered()).toContain('Pest Control'));
    expect(offered()).not.toContain('Quarterly Tree & Shrub Care');
  });

  it('keeps the retired plan for the customer the sellable catalog says holds it', async () => {
    vi.stubGlobal('fetch', catalogFetch([
      { id: 'svc-pest', name: 'Pest Control', base_price: 999 },
      { id: 'svc-tsq', service_key: 'tree_shrub_quarterly', name: 'Quarterly Tree & Shrub Care', retired_for_sale: true },
    ]));
    renderModal({ customer: historyCustomer });
    await waitFor(() => expect(offered()).toContain('Quarterly Tree & Shrub Care'));
  });

  it('does not let a quarterly lawn holder unlock an unrelated retired quarterly Tree & Shrub option', async () => {
    vi.stubGlobal('fetch', catalogFetch([
      { id: 'svc-pest', name: 'Pest Control', base_price: 999 },
      { id: 'svc-lq', service_key: 'lawn_care_quarterly', name: 'Quarterly Lawn Care Service', retired_for_sale: true },
    ]));
    renderModal({ customer: historyCustomer });
    await waitFor(() => expect(offered()).toContain('Quarterly Lawn Care Service'));
    expect(offered()).not.toContain('Quarterly Tree & Shrub Care');
  });

  it('drops the previous holder\'s catalog when the customer changes, even if the new load fails (codex r32 on #4786)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (!String(url).includes('/services/dropdown?')) return new Response('{}', { status: 200 });
      if (String(url).includes('sellable_customer_id=c-1')) {
        return new Response(JSON.stringify([
          { id: 'svc-tsq', service_key: 'tree_shrub_quarterly', name: 'Quarterly Tree & Shrub Care', retired_for_sale: true },
        ]), { status: 200 });
      }
      return new Response('{"error":"boom"}', { status: 500 });
    }));
    const { rerender } = renderModal({ customer: historyCustomer });
    await waitFor(() => expect(offered()).toContain('Quarterly Tree & Shrub Care'));
    rerender(
      <AnnualPrepayModal
        customer={{ ...historyCustomer, id: 'c-2' }}
        activeTerm={null}
        prepaidPlans={[]}
        annualPrepayTerms={[]}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('sellable_customer_id=c-2'))).toBe(true));
    await waitFor(() => expect(offered()).not.toContain('Quarterly Tree & Shrub Care'));
  });
});

describe('estimateSuggestionMatchesService', () => {
  it('requires cadence-neutral label identity plus cadence and visit-count agreement', () => {
    expect(estimateSuggestionMatchesService(SUGGESTION, 'Quarterly Pest Control', 'quarterly', 4)).toBe(true);
    // Estimate lines often store the plain service name — cadence words are
    // neutral in the LABEL because checks 2-3 enforce the schedule.
    expect(estimateSuggestionMatchesService({ ...SUGGESTION, serviceLabel: 'Pest Control' }, 'Quarterly Pest Control', 'quarterly', 4)).toBe(true);
    expect(estimateSuggestionMatchesService(SUGGESTION, 'Monthly Pest Control Plan', 'quarterly', 4)).toBe(true);
    // The SCHEDULE checks are what stop a cross-cadence money prefill.
    expect(estimateSuggestionMatchesService(SUGGESTION, 'Quarterly Pest Control', 'monthly', 12)).toBe(false);
    expect(estimateSuggestionMatchesService(SUGGESTION, 'Quarterly Pest Control', 'quarterly', 6)).toBe(false);
    expect(estimateSuggestionMatchesService(SUGGESTION, 'Quarterly Mosquito Service', 'quarterly', 4)).toBe(false);
    // "Pest Control" must NOT match "Commercial Pest Control" on money.
    expect(estimateSuggestionMatchesService(SUGGESTION, 'Commercial Pest Control', 'quarterly', 4)).toBe(false);
    // Unlabeled or cadence-less suggestions fail closed.
    expect(estimateSuggestionMatchesService({ ...SUGGESTION, serviceLabel: '' }, 'Quarterly Pest Control', 'quarterly', 4)).toBe(false);
    expect(estimateSuggestionMatchesService({ ...SUGGESTION, coverageCadence: null }, 'Quarterly Pest Control', 'quarterly', 4)).toBe(false);
  });

  it('never matches blocked or zero-amount suggestions', () => {
    expect(estimateSuggestionMatchesService({ ...SUGGESTION, blocked: true }, 'Quarterly Pest Control', 'quarterly', 4)).toBe(false);
    expect(estimateSuggestionMatchesService({ ...SUGGESTION, amount: 0 }, 'Quarterly Pest Control', 'quarterly', 4)).toBe(false);
    expect(estimateSuggestionMatchesService(null, 'Quarterly Pest Control', 'quarterly', 4)).toBe(false);
  });
});

describe('AnnualPrepayModal estimate prefill', () => {
  it('prefills the amount from the estimate when the profile has no rate', () => {
    renderModal({ estimateSuggestion: SUGGESTION });
    expect(screen.getByText(/From estimate #0B1C2D/)).toBeInTheDocument();
    const amountInput = document.querySelector('input[type="number"][step="0.01"]');
    expect(amountInput).toHaveValue(384);
  });

  it('profile rate wins over the estimate suggestion', () => {
    renderModal({
      customer: { ...BASE_CUSTOMER, monthlyRate: 40 },
      estimateSuggestion: { ...SUGGESTION, amount: 384 },
    });
    const amountInput = document.querySelector('input[type="number"][step="0.01"]');
    expect(amountInput).toHaveValue(480);
  });

  it('blocked suggestion shows the reason and leaves the amount blank', () => {
    renderModal({
      estimateSuggestion: {
        estimateId: SUGGESTION.estimateId,
        shortRef: '0B1C2D',
        status: 'viewed',
        blocked: true,
        blockReason: 'estimate bundles multiple recurring services',
      },
    });
    expect(screen.getByText(/bundles multiple recurring services/)).toBeInTheDocument();
    const amountInput = document.querySelector('input[type="number"][step="0.01"]');
    expect(amountInput).toHaveValue(null);
  });

  it('clears an estimate-derived amount when the service changes away from the estimate', () => {
    renderModal({ estimateSuggestion: SUGGESTION });
    const amountInput = document.querySelector('input[type="number"][step="0.01"]');
    expect(amountInput).toHaveValue(384);
    const serviceInput = screen.getByRole('combobox', { name: 'Service covered' });
    fireEvent.change(serviceInput, { target: { value: 'Quarterly Mosquito Service' } });
    // Different service, no profile rate: the pest quote must NOT survive as
    // the mosquito amount.
    expect(amountInput).toHaveValue(null);
    expect(screen.queryByText(/From estimate/)).not.toBeInTheDocument();
    // Switching back to the estimate's service restores the prefill.
    fireEvent.change(serviceInput, { target: { value: 'Quarterly Pest Control' } });
    expect(amountInput).toHaveValue(384);
    expect(screen.getByText(/From estimate #0B1C2D/)).toBeInTheDocument();
  });

  it('clears an estimate-derived amount when the visit count changes away from the estimate', () => {
    renderModal({ estimateSuggestion: SUGGESTION });
    const amountInput = document.querySelector('input[type="number"][step="0.01"]');
    expect(amountInput).toHaveValue(384);
    const visitInput = document.querySelector('input[type="number"][step="1"]');
    fireEvent.change(visitInput, { target: { value: '6' } });
    // A 4-visit quote must not persist as a 6-visit term's amount.
    expect(amountInput).toHaveValue(null);
    expect(screen.queryByText(/From estimate/)).not.toBeInTheDocument();
    fireEvent.change(visitInput, { target: { value: '4' } });
    expect(amountInput).toHaveValue(384);
  });

  it('a manually selected cadence is never overridden by the label inference', () => {
    renderModal({ estimateSuggestion: SUGGESTION });
    const amountInput = document.querySelector('input[type="number"][step="0.01"]');
    expect(amountInput).toHaveValue(384);
    // Operator manually selects monthly — the quarterly quote must clear.
    const cadenceSelect = screen.getByRole('combobox', { name: 'Cadence' });
    fireEvent.change(cadenceSelect, { target: { value: 'monthly' } });
    expect(amountInput).toHaveValue(null);
    // Re-typing a "Quarterly" label must NOT restore the amount: the
    // submitted cadence is still the manually chosen monthly.
    const serviceInput = screen.getByRole('combobox', { name: 'Service covered' });
    fireEvent.change(serviceInput, { target: { value: 'Quarterly Pest Control' } });
    expect(amountInput).toHaveValue(null);
    expect(screen.queryByText(/From estimate/)).not.toBeInTheDocument();
  });

  it('a cadence-neutral estimate label still prefills against the cadenced default', () => {
    renderModal({ estimateSuggestion: { ...SUGGESTION, serviceLabel: 'Pest Control' } });
    const amountInput = document.querySelector('input[type="number"][step="0.01"]');
    expect(amountInput).toHaveValue(384);
    expect(screen.getByText(/From estimate #0B1C2D/)).toBeInTheDocument();
  });

  it('seeds service, cadence, and visit count from a non-pest estimate for a brand-new customer', () => {
    renderModal({
      estimateSuggestion: {
        ...SUGGESTION,
        serviceLabel: 'Lawn Care Program',
        coverageCadence: 'every_6_weeks',
        coverageVisitCount: 9,
        amount: 810,
      },
    });
    const serviceInput = screen.getByRole('combobox', { name: 'Service covered' });
    expect(serviceInput.value).toMatch(/Lawn Care/);
    const visitInput = document.querySelector('input[type="number"][step="1"]');
    expect(visitInput).toHaveValue(9);
    const amountInput = document.querySelector('input[type="number"][step="0.01"]');
    expect(amountInput).toHaveValue(810);
    expect(screen.getByText(/From estimate #0B1C2D/)).toBeInTheDocument();
  });

  it('renders exactly as before with no suggestion', () => {
    renderModal();
    expect(screen.queryByText(/From estimate/)).not.toBeInTheDocument();
    const amountInput = document.querySelector('input[type="number"][step="0.01"]');
    expect(amountInput).toHaveValue(null);
  });
});


describe.each([['Record', AnnualPrepayModal], ['Invoice', AnnualPrepayInvoiceModal]])('%s service selection', (_name, Modal) => {
  it('offers one service box that starts from the saved plan and searches the library without taking catalog prices', async () => {
    render(<Modal customer={{ ...BASE_CUSTOMER, serviceTypes: 'Pest Control' }} activeTerm={null} />);
    expect(screen.queryByRole('combobox', { name: 'Service plan' })).toBeNull();
    const covered = screen.getByRole('combobox', { name: 'Service covered' });
    expect(covered).toHaveValue('Quarterly Pest Control');
    await waitFor(() => expect([...covered.list.options].map((option) => option.value)).toContain('Lawn Care'));
    fireEvent.change(covered, { target: { value: 'Lawn Care' } });
    expect(covered).toHaveValue('Lawn Care');
    expect(document.querySelector('input[type="number"][step="0.01"]')).toHaveValue(null);
    fireEvent.change(covered, { target: { value: 'Special coverage' } });
    expect(covered).toHaveValue('Special coverage');
  });

  it.each([
    ['Every 2 months', 'bimonthly', 6],
    ['Every 4 months', 'triannual', 3],
    ['Every 6 weeks', 'every_6_weeks', 9],
  ])('recognizes %s without dropping service identity or schedule guards', async (prefix, cadence, visits) => {
    render(<Modal customer={{ ...BASE_CUSTOMER, serviceTypes: 'Pest Control' }} activeTerm={null} />);
    const covered = screen.getByRole('combobox', { name: 'Service covered' });
    fireEvent.change(covered, { target: { value: `${prefix} Pest Control` } });
    expect(screen.getByRole('combobox', { name: 'Cadence' })).toHaveValue(cadence);
    expect(screen.getByRole('spinbutton', { name: 'Applications covered' })).toHaveValue(visits);
    await waitFor(() => expect([...covered.list.options].map((option) => option.value)).toContain('Commercial Pest Control'));

    const suggestion = { ...SUGGESTION, serviceLabel: 'Pest Control', coverageCadence: cadence, coverageVisitCount: visits };
    expect(estimateSuggestionMatchesService(suggestion, `${prefix} Pest Control`, cadence, visits)).toBe(true);
    expect(estimateSuggestionMatchesService(suggestion, `${prefix} Pest Control`, 'monthly', visits)).toBe(false);
    expect(estimateSuggestionMatchesService(suggestion, `${prefix} Pest Control`, cadence, visits + 1)).toBe(false);
    expect(estimateSuggestionMatchesService(suggestion, `${prefix} Commercial Pest Control`, cadence, visits)).toBe(false);
  });

  it('keeps manual service entry available when the catalog fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })));
    render(<Modal customer={BASE_CUSTOMER} activeTerm={null} />);
    await screen.findByText(/Service library unavailable/);
    const covered = screen.getByRole('combobox', { name: 'Service covered' });
    fireEvent.change(covered, { target: { value: 'Custom pest coverage' } });
    expect(covered).toHaveValue('Custom pest coverage');
  });
});

describe.each([['Record', AnnualPrepayModal], ['Invoice', AnnualPrepayInvoiceModal]])('%s modal — lawn rounds cadence', (_name, Modal) => {
  const cadenceSelectOf = () => Array.from(document.querySelectorAll('select'))
    .find((s) => Array.from(s.options).some((o) => o.value === 'every_6_weeks'));
  const render_ = (props = {}) => render(
    <Modal customer={BASE_CUSTOMER} activeTerm={null} prepaidPlans={[]} annualPrepayTerms={[]} onClose={() => {}} onSaved={() => {}} {...props} />,
  );

  it('a customer on a lawn_rounds_9 plan gets the rounds cadence, 9 visits and the staff label', () => {
    render_({ prepaidPlans: [{ serviceType: 'Lawn Care', recurringPattern: 'lawn_rounds_9' }] });
    const select = cadenceSelectOf();
    expect(select.value).toBe('lawn_rounds_9');
    expect(Array.from(select.options).find((o) => o.value === 'lawn_rounds_9').textContent).toBe('Lawn rounds (9 a year)');
    expect(document.querySelector('input[type="number"][step="1"]')).toHaveValue(9);
  });

  it('a lawn_rounds_9 term keeps its cadence', () => {
    render_({ activeTerm: { status: 'active', coverageCadence: 'lawn_rounds_9', coverageServiceType: 'Lawn Care' } });
    expect(cadenceSelectOf().value).toBe('lawn_rounds_9');
  });

  it('the rounds cadence is offered only when it applies', () => {
    render_();
    expect(Array.from(cadenceSelectOf().options).some((o) => o.value === 'lawn_rounds_9')).toBe(false);
  });

  it('a 42-day plan is still every_6_weeks, and a label that says "every 6 weeks" does not flip a rounds cadence', () => {
    render_({ prepaidPlans: [{ serviceType: 'Lawn Care', recurringPattern: 'every_6_weeks' }] });
    expect(cadenceSelectOf().value).toBe('every_6_weeks');
    cleanup();
    render_({ prepaidPlans: [{ serviceType: 'Lawn Care', recurringPattern: 'lawn_rounds_9' }] });
    const serviceInput = screen.getByRole('combobox', { name: 'Service covered' });
    fireEvent.change(serviceInput, { target: { value: 'Every 6 weeks Lawn Care' } });
    expect(cadenceSelectOf().value).toBe('lawn_rounds_9');
  });

  it('switching Service covered to a non-lawn six-week service leaves the rounds cadence (Codex #7008 r6)', () => {
    render_({ prepaidPlans: [{ serviceType: 'Lawn Care', recurringPattern: 'lawn_rounds_9' }] });
    const serviceInput = screen.getByRole('combobox', { name: 'Service covered' });
    fireEvent.change(serviceInput, { target: { value: 'Tree & Shrub Care (Every 6 Weeks)' } });
    const select = cadenceSelectOf();
    expect(select.value).toBe('every_6_weeks');
    // The rounds option is the lawn plan's own: not offered for another service.
    expect(Array.from(select.options).some((o) => o.value === 'lawn_rounds_9')).toBe(false);
  });

  it('a non-lawn label that names no cadence also leaves rounds (9-visit every 6 weeks)', () => {
    render_({ prepaidPlans: [{ serviceType: 'Lawn Care', recurringPattern: 'lawn_rounds_9' }] });
    fireEvent.change(screen.getByRole('combobox', { name: 'Service covered' }), { target: { value: 'Tree & Shrub Care' } });
    expect(cadenceSelectOf().value).toBe('every_6_weeks');
    expect(document.querySelector('input[type="number"][step="1"]')).toHaveValue(9);
  });

  it('a pest bundle that mentions lawn is not the lawn plan', () => {
    render_({ prepaidPlans: [{ serviceType: 'Lawn Care', recurringPattern: 'lawn_rounds_9' }] });
    fireEvent.change(screen.getByRole('combobox', { name: 'Service covered' }), { target: { value: 'Pest Control + Lawn (Every 6 Weeks)' } });
    expect(cadenceSelectOf().value).toBe('every_6_weeks');
  });
});

// A plan change replaces the amount THIS form suggested and clears it when the
// new plan has no suggestion; a typed amount is never touched (sweep #3960 A3, codex P1).
describe.each([['Record', AnnualPrepayModal], ['Invoice', AnnualPrepayInvoiceModal]])('%s modal — suggested amount follows the plan', (_name, Modal) => {
  const PLANS = [
    { serviceType: 'Lawn Care - Every 2 Months', seriesTotal: 600 },
    { serviceType: 'Lawn Care - Every 3 Months', seriesTotal: 400 },
  ];
  const open = () => {
    render(<Modal customer={BASE_CUSTOMER} activeTerm={null} prepaidPlans={PLANS} annualPrepayTerms={[]} onClose={() => {}} onSaved={() => {}} />);
    return {
      amountInput: document.querySelector('input[type="number"][step="0.01"]'),
      serviceInput: screen.getByRole('combobox', { name: 'Service covered' }),
    };
  };

  it('swaps the suggested total plan to plan', () => {
    const { amountInput, serviceInput } = open();
    expect(amountInput).toHaveValue(600);
    fireEvent.change(serviceInput, { target: { value: 'Lawn Care - Every 3 Months' } });
    expect(amountInput).toHaveValue(400);
    fireEvent.change(serviceInput, { target: { value: 'Lawn Care - Every 2 Months' } });
    expect(amountInput).toHaveValue(600);
  });

  it('clears the previous plan total when the new plan has no match', () => {
    const { amountInput, serviceInput } = open();
    expect(amountInput).toHaveValue(600);
    fireEvent.change(serviceInput, { target: { value: 'Lawn Care - Every 4 Months' } });
    expect(amountInput).toHaveValue(null);
  });

  it('keeps an amount the admin typed when the plan changes', () => {
    const { amountInput, serviceInput } = open();
    fireEvent.change(amountInput, { target: { value: '123.45' } });
    fireEvent.change(serviceInput, { target: { value: 'Lawn Care - Every 3 Months' } });
    expect(amountInput).toHaveValue(123.45);
    fireEvent.change(serviceInput, { target: { value: 'Lawn Care - Every 4 Months' } });
    expect(amountInput).toHaveValue(123.45);
  });
});

describe('Annual prepay invoice: first visit filled from the schedule', () => {
  const VISIT = { service_type: 'Quarterly Pest Control Service', scheduled_date: '2027-01-08T00:00:00.000Z', window_start: '09:00:00' };
  const PLANS = [{ serviceType: 'Quarterly Pest Control', seriesTotal: 520 }];
  const open = (upcomingScheduled) => {
    render(<AnnualPrepayInvoiceModal customer={BASE_CUSTOMER} activeTerm={null} prepaidPlans={PLANS} annualPrepayTerms={[]} upcomingScheduled={upcomingScheduled} onClose={() => {}} onSaved={() => {}} />);
    return { date: screen.getByLabelText(/^First visit(?! time)/), time: screen.getByLabelText(/^First visit time/) };
  };
  beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-24T16:00:00Z'), toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('fills the booked date and time and sends them with the invoice', async () => {
    const { date, time } = open([VISIT]);
    expect(date).toHaveValue('2027-01-08');
    expect(time).toHaveValue('09:00');
    fireEvent.click(screen.getByRole('button', { name: 'Create & send invoice' }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const post = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(post[1].body)).toMatchObject({ firstVisitDate: '2027-01-08', firstVisitWindowStart: '09:00' });
  });

  it('keeps what staff set, blank included', () => {
    const { date, time } = open([VISIT]);
    fireEvent.change(date, { target: { value: '2027-01-11' } });
    expect(time).toHaveValue('09:00');
    fireEvent.change(date, { target: { value: '' } });
    expect(date).toHaveValue('');
    expect(time).toHaveValue('');
  });

  it.each([
    ['another service', { service_type: 'Lawn Care' }],
    ['a free re-service', { service_type: 'Pest Control Re-Service' }],
    ['a callback', { is_callback: true }],
    ['one a technician is only told to skip', { prepay_skips: true }],
    ['a visit another term paid for', { annual_prepay_term_id: 'term-1' }],
    ['a visit too late to fit all four applications', { scheduled_date: '2027-05-01' }],
  ])('leaves it blank for %s', (_name, change) => {
    const { date, time } = open([{ ...VISIT, ...change }]);
    expect(date).toHaveValue('');
    expect(time).toHaveValue('');
  });

  it('leaves only the time blank when the visit is booked off the hour', () => {
    const { date, time } = open([{ ...VISIT, window_start: '09:30:00' }]);
    expect(date).toHaveValue('2027-01-08');
    expect(time).toHaveValue('');
  });
});
