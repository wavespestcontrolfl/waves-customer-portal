import {
  deleteAdminCacheEntry,
  getAdminReadCacheContext,
  readAdminCache,
  writeAdminCache,
} from './adminReadCache';

const PROJECTS_LIST_TTL_MS = 60_000;
const PROJECT_TYPES_TTL_MS = 300_000;
const PROJECT_TYPES_KEY = 'projects:types';

export function projectsListCacheKey(filterStatus = '', filterType = '') {
  return `projects:list:${filterStatus || 'all'}:${filterType || 'all'}`;
}

export function readCachedProjectsList(key) {
  const hit = readAdminCache(key, { maxAgeMs: PROJECTS_LIST_TTL_MS });
  return hit ? hit.value : null;
}

export function writeCachedProjectsList(key, projects, ctx) {
  writeAdminCache(key, projects, {
    expectedVersion: ctx?.version,
    expectedScope: ctx?.scope,
  });
}

export function clearCachedProjectsList(key) {
  deleteAdminCacheEntry(key);
}

export function readCachedProjectTypes() {
  const hit = readAdminCache(PROJECT_TYPES_KEY, { maxAgeMs: PROJECT_TYPES_TTL_MS });
  return hit ? hit.value : null;
}

export function writeCachedProjectTypes(types, ctx) {
  writeAdminCache(PROJECT_TYPES_KEY, types, {
    expectedVersion: ctx?.version,
    expectedScope: ctx?.scope,
  });
}

export function beginCachedProjectsLoad(filterStatus, filterType, setProjects, setLoading) {
  const key = projectsListCacheKey(filterStatus, filterType);
  const ctx = getAdminReadCacheContext();
  const cached = readCachedProjectsList(key);
  if (cached) {
    setProjects(cached);
    setLoading(false);
  } else {
    setLoading(true);
  }
  return { key, ctx };
}

export { getAdminReadCacheContext };
