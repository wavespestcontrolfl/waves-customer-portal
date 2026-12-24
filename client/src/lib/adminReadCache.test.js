// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearStaffDeviceData } from './adminAuth';
import { installPortalVersionWatch, resetPortalVersionForTests } from './portalVersion';
import {
  _resetAdminReadCacheForTests,
  beginAdminWrite,
  clearAdminReadCache,
  deleteAdminCacheEntry,
  endAdminWrite,
  forgetLastLists,
  getAdminReadCacheContext,
  keepLastList,
  readAdminCache,
  readLastList,
  warmLastList,
  writeAdminCache,
} from './adminReadCache';

beforeEach(() => {
  localStorage.clear();
  _resetAdminReadCacheForTests();
  resetPortalVersionForTests();
});

afterEach(() => {
  localStorage.clear();
  _resetAdminReadCacheForTests();
  resetPortalVersionForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('adminReadCache', () => {
  it('fails closed when no admin token is stored', () => {
    expect(writeAdminCache('/admin/dashboard/alerts', { alerts: [] })).toBe(false);
    expect(readAdminCache('/admin/dashboard/alerts')).toBeNull();
  });

  it('stores and returns isolated deep clones scoped to the current token', () => {
    localStorage.setItem('waves_admin_token', 'token-a');
    const source = { alerts: [{ id: 1, label: 'original' }] };
    expect(writeAdminCache('/admin/dashboard/alerts', source, { now: 1000 })).toBe(true);

    source.alerts[0].label = 'mutated-source';
    const hit = readAdminCache('/admin/dashboard/alerts', { now: 2000 });
    expect(hit).toEqual({ value: { alerts: [{ id: 1, label: 'original' }] }, cachedAt: 1000 });

    hit.value.alerts[0].label = 'mutated-hit';
    expect(readAdminCache('/admin/dashboard/alerts', { now: 2500 }).value.alerts[0].label).toBe('original');

    // Token switch clears prior session data.
    localStorage.setItem('waves_admin_token', 'token-b');
    expect(readAdminCache('/admin/dashboard/alerts', { now: 2500 })).toBeNull();
    localStorage.setItem('waves_admin_token', 'token-a');
    expect(readAdminCache('/admin/dashboard/alerts', { now: 2500 })).toBeNull();
  });

  it('expires entries past maxAgeMs and rejects negative clock skew', () => {
    localStorage.setItem('waves_admin_token', 'token-a');
    writeAdminCache('/admin/kpi-targets', { targets: [] }, { now: 10_000 });
    expect(readAdminCache('/admin/kpi-targets', { maxAgeMs: 60_000, now: 70_000 })).not.toBeNull();
    expect(readAdminCache('/admin/kpi-targets', { maxAgeMs: 60_000, now: 70_001 })).toBeNull();

    writeAdminCache('/admin/kpi-targets', { targets: [] }, { now: 10_000 });
    expect(readAdminCache('/admin/kpi-targets', { maxAgeMs: 60_000, now: 9_999 })).toBeNull();
  });

  it('invalidates on clearStaffDeviceData epoch bumps and storage events', () => {
    localStorage.setItem('waves_admin_token', 'token-a');
    writeAdminCache('/admin/dashboard/alerts', { alerts: [] }, { now: 1000 });
    clearStaffDeviceData();
    expect(readAdminCache('/admin/dashboard/alerts', { now: 1100 })).toBeNull();

    writeAdminCache('/admin/dashboard/alerts', { alerts: [] }, { now: 1200 });
    window.dispatchEvent(new StorageEvent('storage', { key: 'waves_admin_token' }));
    expect(readAdminCache('/admin/dashboard/alerts', { now: 1300 })).toBeNull();
  });

  it('invalidates on push/SMS events and blocks stale pre-write responses from repopulating', () => {
    localStorage.setItem('waves_admin_token', 'token-a');
    const preWriteCtx = getAdminReadCacheContext();
    writeAdminCache('/admin/dashboard/alerts', { alerts: [{ id: 1 }] }, { now: 1000 });

    beginAdminWrite();
    expect(readAdminCache('/admin/dashboard/alerts', { now: 1050 })).toBeNull();
    expect(writeAdminCache('/admin/dashboard/alerts', { alerts: [{ id: 2 }] }, { now: 1050 })).toBe(false);
    endAdminWrite();

    // A read captured before the write cannot repopulate the cache after the write ends.
    expect(writeAdminCache('/admin/dashboard/alerts', { alerts: [{ id: 1 }] }, {
      expectedVersion: preWriteCtx.version,
      expectedScope: preWriteCtx.scope,
      now: 1100,
    })).toBe(false);
    expect(readAdminCache('/admin/dashboard/alerts', { now: 1150 })).toBeNull();

    // Fresh reads after the write succeed, then clear on SMS/notification events.
    const postWriteCtx = getAdminReadCacheContext();
    expect(writeAdminCache('/admin/dashboard/alerts', { alerts: [{ id: 3 }] }, {
      expectedVersion: postWriteCtx.version,
      expectedScope: postWriteCtx.scope,
      now: 1200,
    })).toBe(true);
    window.dispatchEvent(new Event('waves:sms-unread-changed'));
    expect(readAdminCache('/admin/dashboard/alerts', { now: 1250 })).toBeNull();

    writeAdminCache('/admin/dashboard/alerts', { alerts: [{ id: 4 }] }, { now: 1300 });
    window.dispatchEvent(new Event('waves:native-notification'));
    expect(readAdminCache('/admin/dashboard/alerts', { now: 1350 })).toBeNull();
  });

  it('clears cache on watched /api/* non-GET fetch writes via portalVersion', async () => {
    localStorage.setItem('waves_admin_token', 'token-a');
    const fetchMock = vi.fn(async () => ({ ok: true, headers: new Headers(), json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const uninstall = installPortalVersionWatch({ target: globalThis });
    try {
      writeAdminCache('/admin/dashboard/alerts', { alerts: [{ id: 1 }] }, { now: 1000 });
      expect(readAdminCache('/admin/dashboard/alerts', { now: 1050 })).not.toBeNull();
      await fetch('/api/admin/customers/1', { method: 'PATCH', body: '{}' });
      expect(readAdminCache('/admin/dashboard/alerts', { now: 1100 })).toBeNull();
    } finally {
      uninstall();
    }
  });

  it('evicts the oldest entry past capacity and supports single-entry deletion', () => {
    localStorage.setItem('waves_admin_token', 'token-a');
    for (let i = 0; i < 125; i += 1) {
      writeAdminCache(`/admin/feed/${i}`, { i }, { now: 1000 + i });
    }
    expect(readAdminCache('/admin/feed/0', { now: 2000 })).toBeNull();
    expect(readAdminCache('/admin/feed/124', { now: 2000 }).value).toEqual({ i: 124 });
    deleteAdminCacheEntry('/admin/feed/124');
    expect(readAdminCache('/admin/feed/124', { now: 2000 })).toBeNull();
    clearAdminReadCache();
    expect(readAdminCache('/admin/feed/123', { now: 2000 })).toBeNull();
  });
});

describe('last lists for the phone tabs', () => {
  const signIn = (token, role) => {
    localStorage.setItem('waves_admin_token', token);
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role }));
  };
  beforeEach(() => {
    vi.stubGlobal('innerWidth', 390);
    signIn('token-a', 'admin');
  });
  afterEach(() => vi.useRealTimers());

  it('keeps a list for one login and role, on a phone, for an hour', () => {
    vi.useFakeTimers();
    keepLastList('day', ['a']);
    expect(readLastList('day')).toEqual(['a']);
    vi.stubGlobal('innerWidth', 1440);
    expect(readLastList('day')).toBeNull();
    vi.stubGlobal('innerWidth', 390);
    signIn('token-a', 'technician');
    expect(readLastList('day')).toBeNull();
    keepLastList('day', ['b']);
    signIn('token-b', 'technician');
    expect(readLastList('day')).toBeNull();
    keepLastList('day', ['c']);
    vi.advanceTimersByTime(60 * 60_000);
    expect(readLastList('day')).toBeNull();
    keepLastList('day', ['d']);
    forgetLastLists();
    expect(readLastList('day')).toBeNull();
  });

  it('drops the oldest list past twenty', () => {
    for (let i = 0; i <= 20; i++) keepLastList(`day-${i}`, [i]);
    expect(readLastList('day-0')).toBeNull();
    expect(readLastList('day-20')).toEqual([20]);
  });

  it('loads ahead once, and never over a newer list or into another login', async () => {
    const load = vi.fn(async () => ['ahead']);
    await warmLastList('day', load);
    await warmLastList('day', load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(readLastList('day')).toEqual(['ahead']);

    let answer;
    const slow = () => new Promise((resolve) => { answer = resolve; });
    let pending = warmLastList('week', slow);
    keepLastList('week', ['newer']);
    answer(['ahead']);
    await pending;
    expect(readLastList('week')).toEqual(['newer']);

    pending = warmLastList('leads', slow);
    signIn('token-b', 'technician');
    answer(['private']);
    await pending;
    expect(readLastList('leads')).toBeNull();
    await expect(warmLastList('leads', async () => { throw new Error('offline'); })).resolves.toBeUndefined();
  });
});
