import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests, clearAdminReadCache } from './adminReadCache';
import {
  clearCachedProjectsList,
  getAdminReadCacheContext,
  readCachedProjectsList,
  readCachedProjectTypes,
  writeCachedProjectsList,
  writeCachedProjectTypes,
} from './projectsReadCache';

describe('projectsReadCache', () => {
  let store;

  beforeEach(() => {
    store = new Map([['waves_admin_token', 'tok-admin-a']]);
    vi.stubGlobal('localStorage', {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    });
    _resetAdminReadCacheForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the report list and types per signed-in account, and clears on invalidation', () => {
    const ctx = getAdminReadCacheContext();
    writeCachedProjectsList([{ id: 'p1' }], ctx);
    writeCachedProjectTypes({ wdo_inspection: { label: 'WDO' } }, ctx);
    expect(readCachedProjectsList()).toEqual([{ id: 'p1' }]);
    expect(readCachedProjectTypes()).toEqual({ wdo_inspection: { label: 'WDO' } });

    clearCachedProjectsList();
    expect(readCachedProjectsList()).toBeNull();
    expect(readCachedProjectTypes()).toEqual({ wdo_inspection: { label: 'WDO' } });

    // Token swap isolates another account completely.
    writeCachedProjectsList([{ id: 'p1' }], ctx);
    store.set('waves_admin_token', 'tok-admin-b');
    expect(readCachedProjectsList()).toBeNull();
    expect(readCachedProjectTypes()).toBeNull();

    // Back to account A: clearAdminReadCache drops remaining entries.
    store.set('waves_admin_token', 'tok-admin-a');
    clearAdminReadCache();
    expect(readCachedProjectsList()).toBeNull();
  });
});
