// @vitest-environment jsdom
// Technician Customer 360 dead ends (owner 2026-11-04, "the dead ends get fixed"): a technician's copy has no
// Contracts tab, no Invoice or Book link, a Text link that names the customer, a conversation read from
// the SMS log (texts only), and no block that states a stripped field as a fact. Admins keep every one of them.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import Customer360ProfileV2 from './Customer360ProfileV2';
import { CustomerSmsProvider } from './customer360/CustomerSmsPanel';

vi.mock('./AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('./CustomerRequestsPanel', () => ({ default: () => null }));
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
    // A response that still carried the codes must not show them to a technician.
    preferences: { property_gate_code: '0000', neighborhood_gate_code: '1111', pet_details: 'Small dog' },
    healthScore: {},
    invoices: [], cards: [], paymentMethodConsents: [], contracts: [], photos: [],
    customerDiscounts: [], complianceRecords: [], nutrientLedger: {}, services: [],
    payments: [], scheduled: [], upcomingScheduled: [], accountProperties: [], annualPrepayTerms: [],
  };
}

const logMessage = {
  id: 'm1', conversationId: 'conv-1', twilioSid: 'SM1', direction: 'inbound', from: '+15555550103', to: '+15555550199',
  body: 'Please use the side door', status: 'received', messageType: 'general', customerId: 'customer-a',
  createdAt: '2026-11-03T15:00:00Z', media: [],
};

beforeEach(() => {
  Element.prototype.scrollTo = vi.fn();
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn((url) => {
    const path = String(url).split('?')[0];
    if (path.endsWith('/customer-a')) return response(customerDetail());
    if (path.endsWith('/admin/communications/log')) return response({ messages: [logMessage], hasMore: false, nextPage: null });
    return response({ comms: [], commitments: [], timeline: [], enabled: true, has_more: false });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(role, props) {
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: `staff-${role}`, role }));
  const isAdmin = role === 'admin';
  render(
    <MemoryRouter>
      <CustomerSmsProvider isAdmin={isAdmin} markReadOnOpen={isAdmin} userId={`staff-${role}`}>
        <Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} {...props} />
      </CustomerSmsProvider>
    </MemoryRouter>,
  );
}

const urls = () => fetch.mock.calls.map(([url]) => String(url));

describe('popup tabs', () => {
  const tabs = () => screen.getAllByRole('tab').map((tab) => tab.textContent);

  it('gives a technician and an admin the same tabs', async () => {
    mount('technician');
    await screen.findByRole('heading', { name: /Avery/ });
    expect(tabs()).toEqual(['Summary', 'Activity', 'Billing', 'Property', 'Contacts', 'Documents']);
    cleanup();
    mount('admin');
    await screen.findByRole('heading', { name: /Avery/ });
    expect(tabs()).toEqual(['Summary', 'Activity', 'Billing', 'Property', 'Contacts', 'Documents']);
  });

  it.each([['contracts', 'Documents'], ['compliance', 'Summary']])('a link asking for %s opens a technician on %s', async (initialTab, name) => {
    mount('technician', { initialTab });
    await screen.findByRole('heading', { name: /Avery/ });
    expect(screen.getByRole('tab', { name, selected: true })).toBeInTheDocument();
  });

  it('opens the service records on Activity when Schedule asks for services', async () => {
    mount('admin', { initialTab: 'services' });
    await screen.findByRole('heading', { name: /Avery/ });
    expect(screen.getByRole('tab', { name: 'Activity', selected: true })).toBeInTheDocument();
    expect(document.querySelector('.c360-service-records')).toHaveAttribute('open');
  });
});

describe('popup actions', () => {
  it('gives a technician only Message, and reads the thread from the SMS log without marking it read', async () => {
    mount('technician');
    await screen.findByRole('heading', { name: /Avery/ });
    expect(screen.queryByRole('link', { name: 'Book appointment' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Invoices' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    expect(await within(await screen.findByRole('dialog', { name: /^Conversation with/ })).findByText('Please use the side door')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Filter communication history' })).not.toBeInTheDocument();
    expect(urls().some((url) => url.includes('/admin/communications/log?customerId=customer-a'))).toBe(true);
    expect(urls().some((url) => url.includes('phone='))).toBe(false);
    expect(urls().some((url) => url.includes('/customer-a/comms'))).toBe(false);
    expect(urls().some((url) => url.includes('/admin/communications/messages/read'))).toBe(false);
  });

  it('keeps booking and invoices for an admin, whose thread comes from the customer route with a channel filter', async () => {
    mount('admin');
    await screen.findByRole('heading', { name: /Avery/ });
    expect(screen.getByRole('link', { name: 'Book appointment' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Invoices' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    expect(await screen.findByRole('combobox', { name: 'Filter communication history' })).toBeInTheDocument();
    await waitFor(() => expect(urls().some((url) => url.includes('/customer-a/comms'))).toBe(true));
    expect(urls().some((url) => url.includes('/admin/communications/log'))).toBe(false);
  });
});

describe('summary facts', () => {
  it('shows a technician the pet warning and the balance, and no gate code', async () => {
    mount('technician');
    await screen.findByRole('heading', { name: /Avery/ });
    expect(screen.getByText(/Pet: Small dog/)).toBeInTheDocument();
    expect(screen.queryByText(/Property gate/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Neighborhood gate/)).not.toBeInTheDocument();
    expect(screen.getByText(/overdue|owed|Balance unverified/)).toBeInTheDocument();
    // The review mark is on Contacts, as in the office.
    fireEvent.click(screen.getByRole('tab', { name: 'Contacts' }));
    expect(await screen.findByRole('switch', { name: 'Already left a Google review' })).toBeEnabled();
  });

  it('keeps the gate code, the balance and the review switch for an admin', async () => {
    mount('admin');
    await screen.findByRole('heading', { name: /Avery/ });
    expect(await screen.findByText(/Property gate: 0000/)).toBeInTheDocument();
    expect(screen.getByText(/overdue|owed|Balance unverified/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Contacts' }));
    expect(await screen.findByText('Already left a Google review')).toBeInTheDocument();
  });
});

describe('embedded workspace', () => {
  async function openTab(name) {
    await screen.findAllByText(/Avery/);
    fireEvent.click(await screen.findByRole('tab', { name }));
  }

  it('shows a technician the documents without the office\'s contract tools', async () => {
    mount('technician', { embedded: true });
    await openTab('Documents');
    expect(await screen.findByText('Uploaded Documents')).toBeInTheDocument();
    expect(urls().some((url) => url.includes('/admin/document-templates'))).toBe(false);
    expect(screen.queryByText(/Contract history/)).not.toBeInTheDocument();
  });

  it('renders the Contracts section for an admin', async () => {
    mount('admin', { embedded: true });
    await openTab('Documents');
    expect(await screen.findByText(/Contract history/)).toBeInTheDocument();
  });

  it('says where a technician finds access codes instead of "No access instructions recorded"', async () => {
    mount('technician', { embedded: true });
    await screen.findAllByText(/Avery/);
    expect(await screen.findByText(/show on the visit card on service day/)).toBeInTheDocument();
  });
});

it('shows no empty stage badge to a technician, whose record carries no stage', async () => {
  const detail = customerDetail();
  delete detail.customer.pipelineStage;
  fetch.mockImplementation((url) => response(String(url).split('?')[0].endsWith('/customer-a')
    ? detail : { comms: [], commitments: [], timeline: [], enabled: true, has_more: false }));
  mount('technician', { embedded: true });
  await screen.findByRole('button', { name: 'Text' });
  const facts = [...document.querySelector('.c360-workspace-meta').children].map((fact) => fact.textContent);
  expect(facts.length).toBeGreaterThan(0);
  expect(facts).not.toContain('');
});
