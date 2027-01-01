// @vitest-environment jsdom
// Customers audit 2026-12-19: faults on the customer record that staff could see
// or act on. All names, addresses and numbers are synthetic.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render as renderView, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Customer360ProfileV2 from './Customer360ProfileV2';

// The record's header links need a router.
const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

vi.mock('./AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('./CustomerRequestsPanel', () => ({ default: () => null }));
vi.mock('./MessageMediaV2', () => ({ MessageMediaV2: ({ media }) => <span>{media.length} photo shown</span> }));
vi.mock('./CallBridgeLink', () => ({
  default: ({ children }) => <span>{children}</span>,
  callViaBridge: vi.fn(),
}));
vi.mock('../../pages/admin/SchedulePage', () => ({
  ZoneMarkingStep: () => null,
  StationMarkingStep: ({ stations, onAddStation }) => (
    <div>
      Station map
      <button type="button" onClick={() => onAddStation({ cx: 0.5, cy: 0.5 })}>Drop pin</button>
      {stations.map((station) => <span key={station.key}>Pin {station.number}</span>)}
    </div>
  ),
}));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlagReady: () => ({ enabled: true, ready: true }),
}));

function response(body, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }));
}

const detail = (id, over = {}) => ({
  customer: {
    id, firstName: 'Avery', lastName: 'Customer', phone: '+19415550188',
    address: { line1: '1 Main St', line2: null, city: 'Naples', state: 'FL', zip: '34102' },
    active: true, billingMode: 'per_application', property: { palmCount: 0 }, ...over.customer,
  },
  notificationPrefs: {}, preferences: {}, healthScore: {},
  invoices: [], cards: [], paymentMethodConsents: [], contracts: [], photos: [],
  customerDiscounts: [], complianceRecords: [], services: [], nutrientLedger: over.nutrientLedger || {},
  payments: [], scheduled: [], upcomingScheduled: [], accountProperties: [], annualPrepayTerms: [],
});

// `routes` answers by path ending; anything else is an empty success.
function installFetch({ over = {}, routes = {} } = {}) {
  const fetchMock = vi.fn((url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const path = String(url).split('?')[0];
    for (const [key, answer] of Object.entries(routes)) {
      const [verb, ending] = key.split(' ');
      if (verb === method && path.endsWith(ending)) return answer(init);
    }
    const id = /\/(customer-a)$/.exec(path)?.[1];
    return id ? response(method === 'GET' ? detail(id, over) : { success: true }) : response({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function openRecord(initialTab) {
  render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab={initialTab} />);
  await screen.findAllByText('Avery Customer');
}

describe('Customer record faults (audit 2026-12-19)', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'test-token');
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('prints nothing for a home with no palms', async () => {
    installFetch();
    await openRecord('property');
    await screen.findByText('Access');
    expect(screen.queryByText('Property details')).not.toBeInTheDocument();
    expect(screen.queryByText('Palm count')).not.toBeInTheDocument();
    // A lawn with nothing recorded is no section, not rows of zeros.
    expect(screen.queryByText(/Nutrient ledger|Application history/i)).not.toBeInTheDocument();
  });

  it('shows the calendar day a lawn product went down', async () => {
    installFetch({ over: { nutrientLedger: { year: 2026, rows: [{ id: 'n1', application_date: '2026-03-05T00:00:00.000Z', product_name: 'Sample 16-0-8' }] } } });
    await openRecord('property');
    expect((await screen.findByText('Sample 16-0-8')).closest('tr')).toHaveTextContent('Mar 5, 2026');
  });

  it('reads a phone number the way people write it', async () => {
    installFetch();
    await openRecord('overview');
    expect(screen.getAllByText('(941) 555-0188').length).toBeGreaterThan(0);
    expect(screen.queryByText('+19415550188')).not.toBeInTheDocument();
  });

  it('keeps a Negotiating customer on that stage in the edit form', async () => {
    installFetch({ over: { customer: { pipelineStage: 'negotiating' } } });
    await openRecord('overview');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit customer' });
    expect(within(dialog).getByLabelText('Stage')).toHaveDisplayValue('Negotiating');
  });

  it('keeps the edit form open until a delete is answered, so a refusal is seen', async () => {
    let refuse;
    installFetch({ routes: { 'DELETE /customer-a': () => new Promise((resolve) => { refuse = () => resolve(new Response(JSON.stringify({ error: 'customer_still_billing_or_scheduled', message: 'This customer still has a visit.' }), { status: 409, headers: { 'Content-Type': 'application/json' } })); }) } });
    await openRecord('overview');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit customer' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete customer' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete customer' })).getByRole('button', { name: 'Delete customer' }));
    await waitFor(() => expect(refuse).toBeTypeOf('function'));
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Edit customer' })).toBeInTheDocument();
    refuse();
    expect(await within(dialog).findByText('This customer still has a visit.')).toBeInTheDocument();
  });

  it('shows the photos in a text when the record opens over another page', async () => {
    const media = [{ type: 'image', url: '/synthetic.jpg' }];
    installFetch({ routes: { 'GET /comms': () => response({ comms: [{ id: 'm1', channel: 'sms', direction: 'inbound', body: 'See this', media, createdAt: '2026-12-01T15:00:00Z' }] }) } });
    await openRecord('overview');
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    expect(await screen.findByText('1 photo shown')).toBeInTheDocument();
  });

  it('saves the review switch one at a time and clears the last error', async () => {
    let fail = true;
    let release;
    installFetch({ routes: { 'PUT /google-review': () => (fail ? response({ error: 'Not saved' }, 500) : new Promise((resolve) => { release = () => resolve(new Response('{}', { status: 200 })); })) } });
    await openRecord('contacts');
    const toggle = await screen.findByRole('switch', { name: 'Already left a Google review' });
    fireEvent.click(toggle);
    expect(await screen.findByText('Not saved')).toBeInTheDocument();
    fail = false;
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeDisabled());
    expect(screen.queryByText('Not saved')).not.toBeInTheDocument();
    release();
    await waitFor(() => expect(toggle).toBeEnabled());
  });

  it('never draws stations over a list the server could not read', async () => {
    installFetch({ routes: { 'GET /property-map': () => response({ available: true, stationsLoaded: false, stations: [] }) } });
    await openRecord('property');
    fireEvent.click(await screen.findByRole('button', { name: 'Mark stations' }));
    expect(await screen.findByText('Saved stations could not be loaded')).toBeInTheDocument();
    expect(screen.queryByText('Station map')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save stations' })).not.toBeInTheDocument();
  });

  it('numbers a new station after the last one the server used in that program', async () => {
    const numbers = { termite: 4, rodent: 9, trapping: 1 };
    installFetch({ routes: { 'GET /property-map': () => response({ available: true, stationsLoaded: true, stations: [], nextStationNumberByProgram: numbers }) } });
    await openRecord('property');
    fireEvent.click(await screen.findByRole('button', { name: 'Mark stations' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Rodent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Drop pin' }));
    expect(screen.getByText('Pin 9')).toBeInTheDocument();
  });
});
