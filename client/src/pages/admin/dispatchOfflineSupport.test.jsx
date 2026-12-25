// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDispatchOnlineReplay } from './dispatchOfflineSupport';

const OUTBOX = 'waves_tech_sos_outbox_v2:tech-1';
const ALERT = { incidentId: 'sos-1', occurredAt: '2026-12-25T15:00:00.000Z', category: 'general', note: 'Fixture', serviceId: null };
const saved = () => JSON.parse(localStorage.getItem(OUTBOX) || '[]');

function Schedule({ staffId }) {
  useDispatchOnlineReplay({ staffId, date: '2026-12-25' });
  return null;
}

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'fixture-token');
  localStorage.setItem(OUTBOX, JSON.stringify([ALERT]));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

// Schedule is where Waves opens, so an alert the phone could not send must not wait for another page.
describe('an emergency alert saved with no signal', () => {
  it('goes to the office when Schedule opens', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
    render(<Schedule staffId="tech-1" />);
    await waitFor(() => expect(saved()).toEqual([]));
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe('/api/tech/sos/alert');
    expect(JSON.parse(options.body)).toEqual(ALERT);
  });

  it('stays on the phone while there is no signal, and goes when the signal returns', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    render(<Schedule staffId="tech-1" />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(saved()).toEqual([ALERT]);
    fetch.mockImplementation(async () => ({ ok: true, json: async () => ({}) }));
    act(() => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(saved()).toEqual([]));
  });

  it('is left alone while nobody is signed in', () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
    render(<Schedule staffId={null} />);
    expect(fetch).not.toHaveBeenCalled();
    expect(saved()).toEqual([ALERT]);
  });
});
