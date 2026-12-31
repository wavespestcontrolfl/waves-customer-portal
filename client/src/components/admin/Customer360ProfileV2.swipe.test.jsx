// @vitest-environment jsdom
// On a phone, a sideways finger opens the section beside the open one in a customer record (owner 2026-12-26).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import Customer360ProfileV2 from './Customer360ProfileV2';
import { FoundCodeCard } from './AccessCodePanels';
import { CustomerSmsProvider } from './customer360/CustomerSmsPanel';

vi.mock('./AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('./CustomerRequestsPanel', () => ({ default: () => null }));
vi.mock('./CallBridgeLink', () => ({
  default: ({ children }) => <span>{children}</span>,
  callViaBridge: vi.fn(),
}));
vi.mock('../../pages/admin/SchedulePage', () => ({
  ZoneMarkingStep: ({ onSetMark }) => <button type="button" onClick={() => onSetMark('Lanai', { type: 'circle', cx: 0.5, cy: 0.5, r: 0.1 })}>Draw zone</button>,
  StationMarkingStep: ({ onAddStation }) => <button type="button" onClick={() => onAddStation({ cx: 0.5, cy: 0.5 })}>Drop station</button>,
}));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlagReady: (key) => ({ enabled: key === 'station-map-v1', ready: true }),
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
  Element.prototype.scrollTo = vi.fn();
  vi.stubGlobal('innerWidth', 390);
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn((url) => {
    const path = String(url).split('?')[0];
    if (path.endsWith('/customer-a')) return response(customerDetail());
    if (path.endsWith('/property-map')) return response({ available: true, image: {}, zones: [{ label: 'Lanai' }], stations: [] });
    if (path.endsWith('/admin/document-templates')) return response({ templates: [{ templateKey: 'service', name: 'Service agreement' }] });
    if (path.endsWith('/document-templates/service/contracts')) return response({ signingUrl: 'https://example.invalid/sign' });
    if (path.endsWith('/customer-a/properties')) return response({ properties: [] });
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

const finger = (x) => ({ touches: [{ clientX: x, clientY: 500 }], cancelable: true });
function swipe(dx) {
  const page = screen.getByRole('tabpanel');
  fireEvent.touchStart(page, finger(200));
  fireEvent.touchMove(page, finger(200 + dx));
  fireEvent.touchEnd(page, { touches: [] });
}
const settle = () => new Promise((done) => { setTimeout(done, 220); });
// The tab shows before the page listens for a finger, and before a slide ends.
const open = async (name) => { await screen.findByRole('tab', { name, selected: true }); await settle(); };

it.each([['as its own page', true], ['over another page', false]])('goes to the section beside the open one, %s', async (_where, embedded) => {
  mount('admin', { embedded });
  await open('Summary');
  swipe(-150);
  await open('Activity');
  swipe(-150);
  await open('Billing');
  swipe(150);
  await open('Activity');
});

it('ends a technician at Documents, as the office', async () => {
  mount('technician', { embedded: true, initialTab: 'contacts' });
  await open('Contacts');
  swipe(-150);
  await open('Documents');
  swipe(-150);
  await settle();
  await open('Documents');
});

it('stays while a form is open, and goes on once it is closed', async () => {
  mount('admin', { embedded: true, initialTab: 'property' });
  fireEvent.click(await screen.findByRole('button', { name: 'Add service address' }));
  swipe(-150);
  await settle();
  await open('Property');
  expect(screen.getByRole('form', { name: 'Add service address' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  swipe(-150);
  await open('Contacts');
});

it.each([['Mark treated areas', 'Draw zone'], ['Mark stations', 'Drop station']])('stays while marks are not saved, even with the map hidden: %s', async (openMap, mark) => {
  mount('admin', { embedded: true, initialTab: 'property' });
  fireEvent.click(await screen.findByRole('button', { name: openMap }));
  fireEvent.click(await screen.findByRole('button', { name: mark }));
  fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
  swipe(-150);
  await settle();
  await open('Property');
});

it('holds a found code once any part of it is changed, buttons too', () => {
  const { container } = render(<FoundCodeCard row={{ id: 'f1', kind: 'door', life: 'standing', code: '0000' }} visits={[]} homes={[]} />);
  expect(container.querySelector('[data-swipe-hold]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'This visit only' }));
  expect(container.querySelector('[data-swipe-hold]')).not.toBeNull();
});

it('stays for one contract form while the other gets its link', async () => {
  mount('admin', { embedded: true, initialTab: 'contracts' });
  await open('Documents');
  const [autopayName, documentName] = await screen.findAllByLabelText(/^Service name/i);
  fireEvent.change(autopayName, { target: { value: 'Lawn agreement' } });
  fireEvent.change(documentName, { target: { value: 'Lawn service' } });
  const create = screen.getAllByRole('button', { name: 'Create Link', hidden: true }).at(-1);
  await waitFor(() => expect(create).toBeEnabled());
  fireEvent.click(create);
  await screen.findByText('Document link created.');
  swipe(150);
  await settle();
  await open('Documents');
});

it('stays when the only change to a document is its switch', async () => {
  mount('admin', { embedded: true, initialTab: 'contracts' });
  await open('Documents');
  fireEvent.click(await screen.findByRole('switch', { name: 'Allow unresolved merge fields', hidden: true }));
  swipe(150);
  await settle();
  await open('Documents');
});

it('goes on from a document whose link was made', async () => {
  mount('admin', { embedded: true, initialTab: 'contracts' });
  const documentName = (await screen.findAllByLabelText(/^Service name/i)).at(-1);
  fireEvent.change(documentName, { target: { value: 'Lawn service' } });
  swipe(150);
  await settle();
  await open('Documents');
  const create = screen.getAllByRole('button', { name: 'Create Link', hidden: true }).at(-1);
  await waitFor(() => expect(create).toBeEnabled());
  fireEvent.click(create);
  await screen.findByText('Document link created.');
  swipe(150);
  await open('Contacts');
});
