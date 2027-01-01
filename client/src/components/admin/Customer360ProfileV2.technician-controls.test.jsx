// @vitest-environment jsdom
// Technician allow-list (owner 2026-10-02): the call bridge and the customer
// requests queue are owner-only routes, so a technician's customer profile
// offers neither a Call button nor the requests panel. Admins keep both.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import Customer360ProfileV2 from './Customer360ProfileV2';

vi.mock('./AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('./CustomerRequestsPanel', () => ({ default: () => <div data-testid="customer-requests-panel" /> }));
vi.mock('./CallBridgeLink', () => ({
  default: ({ children }) => <span>{children}</span>,
  callViaBridge: vi.fn(),
}));
vi.mock('../../pages/admin/SchedulePage', () => ({
  ZoneMarkingStep: () => null,
  StationMarkingStep: () => null,
}));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));

function response(body, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }));
}

function customerDetail() {
  return {
    customer: {
      id: 'customer-a',
      firstName: 'Avery',
      lastName: 'Customer',
      phone: '+15555550103',
      address: { line1: '1 Main St', city: 'Naples', state: 'FL', zip: '34102' },
      active: true,
    },
    notificationPrefs: {},
    preferences: {},
    healthScore: {},
    invoices: [], cards: [], paymentMethodConsents: [], contracts: [], photos: [],
    customerDiscounts: [], complianceRecords: [], nutrientLedger: {}, services: [],
    payments: [], scheduled: [], upcomingScheduled: [], accountProperties: [], annualPrepayTerms: [],
  };
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn((url) => {
    const path = String(url).split('?')[0];
    if (path.endsWith('/customer-a')) return response(customerDetail());
    return response({ comms: [], commitments: [], timeline: [], enabled: true, has_more: false });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(role, props) {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role }));
  render(<MemoryRouter><Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} {...props} /></MemoryRouter>);
}

describe.each([
  ['overlay', {}],
  ['embedded workspace', { embedded: true }],
])('customer profile (%s)', (_name, props) => {
  it('hides the Call button from a technician, who has the requests panel', async () => {
    mount('technician', props);
    await screen.findAllByText(/Avery/);
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/customer-a'))).toBe(true));
    expect(await screen.findByTestId('customer-requests-panel')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Call$/ })).not.toBeInTheDocument();
  });

  it('keeps the Call button and the requests panel for an admin', async () => {
    mount('admin', props);
    await screen.findAllByText(/Avery/);
    expect(await screen.findByTestId('customer-requests-panel')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Call$/ })).toBeInTheDocument();
  });
});

describe('Billing for a technician', () => {
  const PAYMENT = {
    id: 'pay-1', amount: '120.00', status: 'paid', processor: 'stripe', payment_date: '2026-12-20', card_brand: 'visa', last_four: '4242',
  };
  const INVOICE = {
    id: 'inv-1', invoice_number: 'WPC-1', status: 'sent', created_at: '2026-12-20T12:00:00Z', total: 107, tax_amount: 7, credit_applied: 0, amount_paid: 47, amount_due: 60,
    line_items: [{ description: 'Quarterly Pest Control', quantity: 1, unit_price: 100, amount: 100 }],
  };
  const mountTech = (user) => {
    const requests = [];
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url).split('?')[0];
      requests.push(path);
      const detail = customerDetail();
      if (path.endsWith('/customer-a')) return response({
        ...detail, payments: [PAYMENT], invoices: [INVOICE], customer: { ...detail.customer, billingMode: 'monthly_membership', monthlyRate: 49 },
        billingSummary: { complete: true, openBalance: 60, overdueBalance: 0, overdueCount: 0 },
        prepaidPlans: [{ seriesParentId: 's1', serviceType: 'Lawn Care', usedVisits: 1, paidVisits: 4, remainingVisits: 3, perVisitAmount: 75, seriesTotal: 300 }],
      });
      return response({ comms: [], commitments: [], timeline: [], enabled: true, has_more: false });
    }));
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician', ...user }));
    render(<MemoryRouter><Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} /></MemoryRouter>);
    return requests;
  };

  it('one who handles billing sees the payments and can open Refund, without the office billing panels', async () => {
    const requests = mountTech({ canManageBilling: true });
    fireEvent.click(await screen.findByRole('tab', { name: 'Billing' }));
    expect(await screen.findByText('Payments')).toBeInTheDocument();
    expect(screen.queryByText('Lifetime revenue')).not.toBeInTheDocument();
    // Auto Pay and credit are read for a technician too (owner 2026-12-30); a collections hold never is.
    expect(requests.filter((path) => /autopay|credits|collection-hold/.test(path)).map((path) => path.split('/').at(-1)).sort()).toEqual(['autopay-state', 'credits']);
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', expect.stringContaining('customerId=customer-a&invoice=inv-1'));
    expect(screen.getByRole('button', { name: 'Record collected payment' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Send prepay invoice' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Refund' }));
    expect(await screen.findByLabelText('Refund amount')).toHaveValue(120);
  });

  it('any other technician reads the balance, plans, invoice lines and payments, with nothing to press', async () => {
    const requests = mountTech({});
    fireEvent.click(await screen.findByRole('tab', { name: 'Billing' }));
    const panel = await screen.findByRole('tabpanel');
    for (const text of ['Balance$60.00', 'Lawn Care', '$75.00/visit', '#WPC-1', 'Quarterly Pest Control$100.00', 'Tax$7.00', '$120.00', 'Monthly rate$49.00']) {
      expect(panel).toHaveTextContent(text);
    }
    expect(within(panel).queryAllByRole('button')).toEqual([]);
    expect(within(panel).queryAllByRole('link')).toEqual([]);
    // Auto Pay and credit are read for a technician too (owner 2026-12-30); a collections hold never is.
    expect(requests.filter((path) => /autopay|credits|collection-hold/.test(path)).map((path) => path.split('/').at(-1)).sort()).toEqual(['autopay-state', 'credits']);
  });
});

describe('Edit for a technician', () => {
  const putCalls = () => fetch.mock.calls.filter(([, options]) => options?.method === 'PUT');
  const openEditor = async () => {
    mount('technician', {});
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    return screen.findByRole('dialog', { name: 'Edit customer' });
  };

  it('has the name, phone, email and address only, and saves just the one that changed', async () => {
    const dialog = await openEditor();
    expect(within(dialog).getAllByRole('textbox').map((box) => box.id && dialog.querySelector(`label[for="${box.id}"]`).textContent)).toEqual(['First name', 'Last name', 'Phone', 'Email', 'Address', 'Unit', 'City', 'ZIP']);
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Email'), { target: { value: 'avery@example.invalid' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit customer' })).toBeNull());
    expect(putCalls().map(([url, options]) => [String(url).replace(/^.*\/admin/, '/admin'), JSON.parse(options.body)]))
      .toEqual([['/admin/customers/customer-a/contact', { email: 'avery@example.invalid' }]]);
  });

  it('keeps what was typed and says why when it is refused', async () => {
    const usual = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (options?.method === 'PUT' ? response({ error: 'Another customer has that phone. Ask the office.' }, 409) : usual(url, options)));
    const dialog = await openEditor();
    fireEvent.change(within(dialog).getByLabelText('Phone'), { target: { value: '941 555 0199' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Another customer has that phone. Ask the office.');
    expect(within(dialog).getByLabelText('Phone')).toHaveValue('941 555 0199');
  });
});

it('offers Book on a customer this technician just added, and not on others', async () => {
  mount('technician', { embedded: true });
  await screen.findAllByText(/Avery/);
  expect(screen.queryByRole('button', { name: 'Book' })).not.toBeInTheDocument();
  cleanup();
  fetch.mockImplementation((url) => (String(url).split('?')[0].endsWith('/customer-a')
    ? response({ ...customerDetail(), bookFor: 'tech-1' })
    : response({ groups: [], comms: [], commitments: [], timeline: [], enabled: true, has_more: false })));
  mount('technician', { embedded: true });
  fireEvent.click(await screen.findByRole('button', { name: 'Book' }));
  expect(await screen.findByLabelText('Service')).toBeInTheDocument();
});
