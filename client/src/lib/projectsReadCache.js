import {
  deleteAdminCacheEntry,
  getAdminReadCacheContext,
  readAdminCache,
  writeAdminCache,
} from './adminReadCache';

const PROJECTS_LIST_TTL_MS = 60_000;
const PROJECT_TYPES_TTL_MS = 300_000;
const PROJECT_TYPES_KEY = 'projects:types';
const PROJECTS_LIST_KEY = 'projects:list';

export function readCachedProjectsList() {
  const hit = readAdminCache(PROJECTS_LIST_KEY, { maxAgeMs: PROJECTS_LIST_TTL_MS });
  return hit ? hit.value : null;
}

export function writeCachedProjectsList(projects, ctx) {
  writeAdminCache(PROJECTS_LIST_KEY, projects, {
    expectedVersion: ctx?.version,
    expectedScope: ctx?.scope,
  });
}

export function clearCachedProjectsList() {
  deleteAdminCacheEntry(PROJECTS_LIST_KEY);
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

export { getAdminReadCacheContext };
