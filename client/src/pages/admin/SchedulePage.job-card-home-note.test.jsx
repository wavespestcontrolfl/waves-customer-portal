// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pickedFeetByStop, shownFeetByStop } from '../../lib/pest-tanks';
import protocols from '../../../../server/config/protocols.json';
import { JobCardTab, ProtocolPanel } from './SchedulePage';

vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlagReady: () => ({ enabled: false, ready: true }) }));

const D = {
  bg: '#F4F4F5', card: '#FFFFFF', border: '#E4E4E7', input: '#FFFFFF',
  text: '#3F3F46', muted: '#71717A', white: '#FFFFFF', heading: '#18181B', inputBorder: '#D4D4D8',
};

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

describe('JobCardTab About this home integration', () => {
  it('loads and saves About this home via /admin/schedule/:id/home-note and recovers cleanly on 409 conflicts', async () => {
    const stored = { id: 'hn-1', body: 'Lift left side gate latch.', revision: 1, updatedAt: '2026-11-28T15:00:00.000Z', updatedByFirstName: 'Ada' };
    const newer = { id: 'hn-2', body: 'Updated by office: call before entering.', revision: 2, updatedAt: '2026-11-28T16:00:00.000Z', updatedByFirstName: 'Sam' };
    let putCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts = {}) => {
      const s = String(url);
      if (s.endsWith('/admin/schedule/svc-42/home-note')) {
        if (opts.method === 'PUT') {
          putCount += 1;
          if (putCount === 1) {
            return { ok: false, status: 409, json: async () => ({ error: 'Someone else changed this note.', code: 'note_changed', note: newer }) };
          }
          return { ok: true, status: 200, json: async () => ({ note: { ...newer, body: 'Merged note', revision: 3 } }) };
        }
        return { ok: true, status: 200, json: async () => ({ note: stored, editable: true, customerId: 'cust-42' }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
    });

    render(<JobCardTab card={CARD} loading={false} error={false} D={D} />);
    expect(await screen.findByText('About this home')).toBeInTheDocument();
    expect(await screen.findByText('Lift left side gate latch.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'Merged note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // Proves SchedulePage adminFetch preserves err.body/err.details on 409 conflicts.
    expect(await screen.findByText('Someone else changed this note.')).toBeInTheDocument();
    expect(screen.getByText('Updated by office: call before entering.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(screen.getByText('Merged note')).toBeInTheDocument();
  });
});

describe('Job tab Customer info integration', () => {
  it('a saved pet plan is read again into the card\'s own Pets line', async () => {
    let plan = 'Dogs inside';
    const info = () => ({
      customerId: 'cust-42', editable: true, reason: null, secondHome: false,
      pets: { pets: [], petsSecuredPlan: plan, petDetails: '', version: plan },
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts = {}) => {
      const path = new URL(String(url), 'http://localhost').pathname;
      const answer = (body) => ({ ok: true, status: 200, json: async () => body });
      if (path.endsWith('/admin/visit-customer-info/svc-42')) {
        if (opts.method === 'PUT') plan = JSON.parse(opts.body).changes.petsSecuredPlan;
        return answer({ info: info() });
      }
      if (path.endsWith('/admin/protocols/job-card/svc-42')) return answer({ ...CARD, addons: [], planBlocks: [], notes: { petsSecured: plan } });
      return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
    });
    render(<MemoryRouter><ProtocolPanel service={{ id: 'svc-42', customerId: 'cust-42', serviceType: 'Quarterly Pest Control', customerName: 'Fixture account' }} onClose={() => {}} /></MemoryRouter>);
    expect(await screen.findByText('Pets: Dogs inside')).toBeInTheDocument();
    const card = within(await screen.findByTestId('customer-info-card'));
    fireEvent.click(await card.findByRole('button', { name: 'Edit pets' }));
    fireEvent.change(card.getByLabelText('Where are the pets on visit day?'), { target: { value: 'Dogs in the garage' } });
    fireEvent.click(card.getByRole('button', { name: 'Save pets' }));
    expect(await screen.findByText('Pets: Dogs in the garage')).toBeInTheDocument();
    // The card stayed in place while the tab read itself again.
    expect(card.getByText('Saved.')).toBeInTheDocument();
  });

  it('shows no customer facts when the visit now belongs to another customer than the tab names', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = new URL(String(url), 'http://localhost').pathname;
      const answer = (body) => ({ ok: true, status: 200, json: async () => body });
      if (path.endsWith('/admin/visit-customer-info/svc-42')) return answer({ info: { customerId: 'cust-99', editable: true, pets: { pets: [], petsSecuredPlan: 'Other dogs inside', petDetails: '', version: 'p1' } } });
      if (path.endsWith('/admin/protocols/job-card/svc-42')) return answer({ ...CARD, addons: [], planBlocks: [] });
      return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
    });
    render(<MemoryRouter><ProtocolPanel service={{ id: 'svc-42', customerId: 'cust-42', serviceType: 'Quarterly Pest Control', customerName: 'Fixture account' }} onClose={() => {}} /></MemoryRouter>);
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
