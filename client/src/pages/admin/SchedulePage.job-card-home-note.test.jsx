// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobCardTab } from './SchedulePage';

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

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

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
