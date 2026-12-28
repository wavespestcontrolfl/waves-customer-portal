// @vitest-environment jsdom
//
// Job card "Why they booked" box (owner "ok go" 2026-10-03). Typed and texted
// words are quoted; a call's AI summary and the office's wording are not;
// nothing recorded renders nothing.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobCardCustomerRequest, JobCardTab } from './SchedulePage';

vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));

const D = { card: '#FFFFFF', text: '#111', muted: '#666', border: '#ccc' };
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('JobCardCustomerRequest', () => {
  it('quotes words the customer typed and lists the pests picked', () => {
    render(<JobCardCustomerRequest D={D} request={{ text: 'Roaches under the sink', source: 'picker', pests: ['german roach', 'ant'] }} />);
    expect(screen.getByText('Why they booked')).toBeTruthy();
    expect(screen.getByText('“Roaches under the sink”')).toBeTruthy();
    expect(screen.getByText('Customer wrote (re-service page):', { exact: false })).toBeTruthy();
    expect(screen.getByText('german roach, ant')).toBeTruthy();
  });

  it('never quotes a call summary', () => {
    render(<JobCardCustomerRequest D={D} request={{ text: 'Ants are back by the pool', source: 'call', pests: [] }} />);
    expect(screen.getByText('From the call (AI summary):', { exact: false })).toBeTruthy();
    expect(screen.getByText('Ants are back by the pool')).toBeTruthy();
    expect(screen.queryByText(/“/)).toBeNull();
  });

  it('renders nothing when nothing was recorded', () => {
    const { container } = render(<JobCardCustomerRequest D={D} request={null} />);
    expect(container.textContent).toBe('');
    const empty = render(<JobCardCustomerRequest D={D} request={{ text: null, source: 'office', pests: [] }} />);
    expect(empty.container.textContent).toBe('');
  });
});

// The customer's texts, photos and notes are the Brief's (owner 2026-12-26: "I don't want to be super redundant"): StopBrief.test.jsx.
it('Products says nothing of what the customer sent, and does not read it', () => {
  const read = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
  render(<JobCardTab loading={false} error={false} D={D} card={{
    enabled: true, serviceId: 'svc-9', customerId: 'cust-9', scheduledDate: '2026-11-29', visitTexts: true, products: [], tank: { calibrated: true, rigs: [] },
    strip: { name: 'Pat Sample', program: 'Quarterly Pest', phone: null, access: { codes: [] } }, sprayCheck: { window: 'not_today' }, awayWatch: { lines: ['Away until Jan 3'] },
    notes: { customerTexts: [{ date: '2026-11-28', text: 'Sample text' }], prepPhotos: [{ note: 'Nest by the lanai', photoIds: ['p1'] }], pets: 'Dog' },
  }} />);
  expect(screen.getByText('Pets: Dog')).toBeTruthy(); // it changes the spraying
  for (const said of [/Sample text/, /Nest by the lanai/, /Away until/]) expect(screen.queryByText(said)).toBeNull();
  expect(read.mock.calls.map(([url]) => String(url)).filter((url) => /visit-texts|visit-prep-photos|home-note/.test(url))).toEqual([]);
});
