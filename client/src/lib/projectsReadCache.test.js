import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests, clearAdminReadCache } from './adminReadCache';
import {
  clearCachedProjectsList,
  getAdminReadCacheContext,
  projectsListCacheKey,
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

  it('scopes project lists by filter key and token, and clears on invalidation', () => {
    const keyAll = projectsListCacheKey('', '');
    const keyWdo = projectsListCacheKey('sent', 'wdo_inspection');
    const ctx = getAdminReadCacheContext();

    writeCachedProjectsList(keyAll, [{ id: 'p1' }], ctx);
    writeCachedProjectsList(keyWdo, [{ id: 'p2' }], ctx);
    writeCachedProjectTypes({ wdo_inspection: { label: 'WDO' } }, ctx);

    expect(readCachedProjectsList(keyAll)).toEqual([{ id: 'p1' }]);
    expect(readCachedProjectsList(keyWdo)).toEqual([{ id: 'p2' }]);
    expect(readCachedProjectTypes()).toEqual({ wdo_inspection: { label: 'WDO' } });

    clearCachedProjectsList(keyAll);
    expect(readCachedProjectsList(keyAll)).toBeNull();
    expect(readCachedProjectsList(keyWdo)).toEqual([{ id: 'p2' }]);

    // Token swap isolates another account completely.
    store.set('waves_admin_token', 'tok-admin-b');
    expect(readCachedProjectsList(keyWdo)).toBeNull();
    expect(readCachedProjectTypes()).toBeNull();

    // Back to account A: clearAdminReadCache drops remaining entries.
    store.set('waves_admin_token', 'tok-admin-a');
    clearAdminReadCache();
    expect(readCachedProjectsList(keyWdo)).toBeNull();
  });
});
