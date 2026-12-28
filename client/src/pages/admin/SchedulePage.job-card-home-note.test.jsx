// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pickedFeetByStop, shownFeetByStop } from '../../lib/pest-tanks';
import protocols from '../../../../server/config/protocols.json';
import { ProtocolPanel } from './SchedulePage';

vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlagReady: () => ({ enabled: false, ready: true }) }));

const CARD = {
  enabled: true,
  serviceId: 'svc-42',
  customerId: 'cust-42',
  strip: { name: 'Jordan M.', program: 'Quarterly Pest', phone: null, access: { codes: [] } },
  paragraph: { text: 'First visit on record.', source: 'template' },
  notes: {},
  sprayCheck: { windowHours: 4, forecast: null, window: 'not_today', coordsSource: 'property' },
  tank: { calibrated: true, rigs: [] },
  products: [],
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); pickedFeetByStop.clear(); shownFeetByStop.clear(); });

// The home note and the customer's facts are on the visit's one screen (owner 2026-12-27); these run it with the app's own fetch.
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const showBrief = () => {
  const visit = { id: 'svc-42', customerId: 'cust-42', propertyId: 'home-1', address: '1 Test Lane', customerName: 'Fixture account' };
  render(<MemoryRouter><ProtocolPanel service={visit} dayServices={[visit]} onOpenDetails={() => {}} onClose={() => {}} /></MemoryRouter>);
};

describe('About this home on the Brief', () => {
  it('loads and saves About this home via /admin/schedule/:id/home-note and recovers cleanly on 409 conflicts', async () => {
    let stored = { id: 'hn-1', body: 'Lift left side gate latch.', revision: 1, updatedAt: '2026-11-28T15:00:00.000Z', updatedByFirstName: 'Ada' };
    const newer = { id: 'hn-2', body: 'Updated by office: call before entering.', revision: 2, updatedAt: '2026-11-28T16:00:00.000Z', updatedByFirstName: 'Sam' };
    let putCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts = {}) => {
      const s = String(url);
      if (s.endsWith('/admin/schedule/svc-42/home-note')) {
        if (opts.method === 'PUT') {
          putCount += 1;
          if (putCount === 1) {
            return reply({ error: 'Someone else changed this note.', code: 'note_changed', note: newer }, 409);
          }
          stored = { ...newer, body: 'Merged note', revision: 3 };
          return reply({ note: stored });
        }
        return reply({ note: stored, editable: true, customerId: 'cust-42' });
      }
      if (s.includes('/visit-brief')) return reply({ facts: {}, homeNote: { customerId: 'cust-42', editable: true, note: stored } });
      return reply({ error: 'Not found' }, 404);
    });

    showBrief();
    expect(await screen.findByText('Lift left side gate latch.')).toBeInTheDocument();

    fireEvent.click(within(screen.getByTestId('home-note-section')).getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'Merged note' } });
    fireEvent.click(within(screen.getByTestId('home-note-section')).getByRole('button', { name: 'Save' }));

    // Proves the app's own adminFetch preserves err.body/err.details on 409 conflicts.
    expect(await screen.findByText('Someone else changed this note.')).toBeInTheDocument();
    expect(screen.getByText('Updated by office: call before entering.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    fireEvent.click(within(screen.getByTestId('home-note-section')).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(screen.getByText('Merged note')).toBeInTheDocument();
  });
});

describe('Diagnose on the Brief', () => {
  it('is one button, above what to know and the steps, and opens over the visit', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = new URL(String(url), 'http://localhost').pathname;
      if (path.endsWith('/visit-brief')) return reply({ facts: {} });
      if (path.endsWith('/admin/protocols/job-card/svc-42')) return reply({ ...CARD, serviceLine: 'pest', addons: [], planBlocks: [] });
      return reply({ error: 'Not found' }, 404);
    });
    showBrief();
    const diagnose = await screen.findByRole('button', { name: 'Diagnose' });
    expect(diagnose.compareDocumentPosition(screen.getByTestId('stop-brief')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(diagnose);
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Diagnose' })).toBeInTheDocument());
  });
});

describe('Customer info on the Brief', () => {
  it('pets changed on the one visit screen are saved there, and what the card says next', async () => {
    let plan = 'Dogs inside';
    const info = () => ({
      customerId: 'cust-42', editable: true, reason: null, secondHome: false,
      pets: { pets: [], petsSecuredPlan: plan, petDetails: '', version: plan },
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts = {}) => {
      const path = new URL(String(url), 'http://localhost').pathname;
      if (path.endsWith('/admin/visit-customer-info/svc-42')) {
        if (opts.method === 'PUT') plan = JSON.parse(opts.body).changes.petsSecuredPlan;
        return reply({ info: info() });
      }
      if (path.endsWith('/visit-brief')) return reply({ facts: {} });
      if (path.endsWith('/admin/protocols/job-card/svc-42')) return reply({ ...CARD, addons: [], planBlocks: [], notes: { petsSecured: plan } });
      return reply({ error: 'Not found' }, 404);
    });
    showBrief();
    fireEvent.click(await screen.findByRole('button', { name: /^Pets, second contact/ }));
    const card = within(await screen.findByTestId('customer-info-card'));
    fireEvent.click(await card.findByRole('button', { name: 'Edit pets' }));
    fireEvent.change(card.getByLabelText('Where are the pets on visit day?'), { target: { value: 'Dogs in the garage' } });
    fireEvent.click(card.getByRole('button', { name: 'Save pets' }));
    expect(await card.findByText('Saved.')).toBeInTheDocument();
    cleanup();
    render(<MemoryRouter><ProtocolPanel service={{ id: 'svc-42', customerId: 'cust-42', serviceType: 'Quarterly Pest Control', customerName: 'Fixture account' }} onClose={() => {}} /></MemoryRouter>);
    expect(await screen.findByText('Pets: Dogs in the garage')).toBeInTheDocument();
  });

  it('shows no customer facts when the visit now belongs to another customer than the Brief names', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = new URL(String(url), 'http://localhost').pathname;
      if (path.endsWith('/admin/visit-customer-info/svc-42')) return reply({ info: { customerId: 'cust-99', editable: true, pets: { pets: [], petsSecuredPlan: 'Other dogs inside', petDetails: '', version: 'p1' } } });
      if (path.endsWith('/visit-brief')) return reply({ facts: {} });
      return reply({ error: 'Not found' }, 404);
    });
    showBrief();
    fireEvent.click(await screen.findByRole('button', { name: /^Pets, second contact/ }));
    const card = within(await screen.findByTestId('customer-info-card'));
    expect(await card.findByText(/now belongs to another customer/)).toBeInTheDocument();
    expect(card.queryByText('Other dogs inside')).toBeNull();
  });
});

describe('Job tab feet around the home', () => {
  it('sends a corrected size to be saved for the home of this visit', async () => {
    const mixRates = protocols.pest.visits.find((visit) => visit.visit === 1).mixRates.map((row) => ({ ...row, productId: row.product }));
    const card = {
      ...CARD, addons: [], planBlocks: [], serviceLine: 'pest', products: mixRates.map((row) => ({ id: row.product, name: row.product, verdict: 'ok' })),
      protocol: { procedure: { mixRates }, addons: [] }, pestSizing: { linearFtPerimeter: 220, taurusYearly: { eligible: true, count: 1 } },
    };
    const saved = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts = {}) => {
      const s = String(url);
      if (s.includes('/job-card')) return { ok: true, status: 200, json: async () => card };
      if (s.endsWith('/home-feet')) { saved.push([s.replace(/^.*\/admin\//, ''), opts.method, JSON.parse(opts.body)]); return { ok: true, status: 200, json: async () => ({ feet: 300 }) }; }
      return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
    });
    render(<MemoryRouter><ProtocolPanel service={{ id: 'svc-42', serviceType: 'Quarterly Pest Control', customerId: 'cust-42' }} onClose={() => {}} /></MemoryRouter>);
    const sizes = await screen.findByRole('group', { name: 'Feet around the home' });
    fireEvent.click(within(sizes).getByRole('button', { name: '300 ft' }));
    expect(await screen.findByText('Size saved for this home.')).toBeInTheDocument();
    expect(saved).toEqual([['dispatch/svc-42/home-feet', 'POST', { feet: 300 }]]);
  });
});

describe('Products screen: who lets them in and the codes', () => {
  it('shows the on-site contact and the gate code of the visit', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = new URL(String(url), 'http://localhost').pathname;
      if (path.endsWith('/admin/protocols/job-card/svc-42')) return reply({ ...CARD, addons: [], planBlocks: [] });
      if (path.endsWith('/visit-notes')) return reply({ lines: [], contact: null, offers: [] });
      if (path.endsWith('/admin/access-codes/visits/svc-42')) return reply({ accessCodes: [] });
      return reply({ error: 'Not found' }, 404);
    });
    render(<MemoryRouter><ProtocolPanel service={{ id: 'svc-42', customerId: 'cust-42', serviceType: 'Cockroach Treatment Service',
      onSiteContact: { name: 'Fixture Tenant', role: 'tenant', roleLabel: 'Tenant' }, propertyAlerts: [{ type: 'gate', text: 'Gate: 1234' }] }} onClose={() => {}} /></MemoryRouter>);
    expect(await screen.findByText('Fixture Tenant')).toBeInTheDocument();
    expect(screen.getByText('Tenant')).toBeInTheDocument();
    expect(screen.getByText('1234')).toBeInTheDocument();
  });
});
