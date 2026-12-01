// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyOfflineOnSite,
  isOfflineNetworkError,
  loadOfflineOnSiteIds,
  queueOfflineOnSite,
  removeOfflineOnSite,
  replayOfflineOnSite,
} from './offlineOnSite';
import { clearStaffDeviceData, TECH_OFFLINE_ONSITE_KEY } from '../../lib/adminAuth';

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('offlineOnSite queue', () => {
  it('queues, deduplicates, and scopes arrivals to one tech and ET date', () => {
    expect(queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-1' })).toEqual({ saved: true, ids: ['svc-1'] });
    expect(queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-1' })).toEqual({ saved: true, ids: ['svc-1'] });
    expect(queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-2' })).toEqual({ saved: true, ids: ['svc-1', 'svc-2'] });

    // Different tech or different day never sees another login's or yesterday's queue and sweeps it.
    expect(loadOfflineOnSiteIds({ techId: 'tech-2', date: '2026-12-01' })).toEqual([]);
    expect(localStorage.getItem(TECH_OFFLINE_ONSITE_KEY)).toBeNull();
  });

  it('reports saved: false without modifying ids when storage rejects writes', () => {
    const failingStorage = {
      getItem: () => null,
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => {},
    };
    expect(queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-1' }, failingStorage))
      .toEqual({ saved: false, ids: [] });
  });

  it('clears queued arrivals when clearStaffDeviceData runs on sign-out', () => {
    queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-1' });
    expect(localStorage.getItem(TECH_OFFLINE_ONSITE_KEY)).toBeTruthy();
    clearStaffDeviceData();
    expect(localStorage.getItem(TECH_OFFLINE_ONSITE_KEY)).toBeNull();
  });

  it('optimistically promotes pre-arrival statuses to on_site without touching completed stops', () => {
    const rows = [
      { id: 'svc-1', status: 'confirmed' },
      { id: 'svc-2', status: 'en_route' },
      { id: 'svc-3', status: 'completed' },
      { id: 'svc-4', status: 'pending' },
    ];
    const next = applyOfflineOnSite(rows, ['svc-1', 'svc-2', 'svc-3']);
    expect(next.map((r) => [r.id, r.status, Boolean(r.offlineOnSiteQueued)])).toEqual([
      ['svc-1', 'on_site', true],
      ['svc-2', 'on_site', true],
      ['svc-3', 'completed', false],
      ['svc-4', 'pending', false],
    ]);
  });

  it('replays queued arrivals, drops accepted/permanent 4xx items, and preserves retryable 409 visit_fanout_incomplete and 5xx', async () => {
    queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-ok' });
    queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-409-permanent' });
    queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-409-fanout' });
    queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-503' });
    const fetchMock = vi.fn(async (url) => {
      if (url.includes('svc-ok')) return { ok: true, status: 200 };
      if (url.includes('svc-409-permanent')) return { ok: false, status: 409, json: async () => ({ code: 'future_scheduled_date' }) };
      if (url.includes('svc-409-fanout')) return { ok: false, status: 409, json: async () => ({ code: 'visit_fanout_incomplete' }) };
      return { ok: false, status: 503 };
    });

    const out = await replayOfflineOnSite({
      apiBase: '/api',
      token: 'tok',
      techId: 'tech-1',
      date: '2026-12-01',
      fetchImpl: fetchMock,
    });
    expect(out).toEqual({ synced: 1, remaining: ['svc-409-fanout', 'svc-503'] });
    expect(loadOfflineOnSiteIds({ techId: 'tech-1', date: '2026-12-01' })).toEqual(['svc-409-fanout', 'svc-503']);
    expect(removeOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-503' })).toEqual({ saved: true, ids: ['svc-409-fanout'] });
  });

  it('stops replay on a network error and preserves remaining items', async () => {
    queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-1' });
    queueOfflineOnSite({ techId: 'tech-1', date: '2026-12-01', serviceId: 'svc-2' });
    const fetchMock = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    const out = await replayOfflineOnSite({
      apiBase: '/api',
      token: 'tok',
      techId: 'tech-1',
      date: '2026-12-01',
      fetchImpl: fetchMock,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ synced: 0, remaining: ['svc-1', 'svc-2'] });
    expect(isOfflineNetworkError(new TypeError('Failed to fetch'))).toBe(true);
    expect(isOfflineNetworkError(new Error('HTTP 403'))).toBe(false);
  });
});
