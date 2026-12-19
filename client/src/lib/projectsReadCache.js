import { useCallback, useEffect, useRef, useState } from 'react';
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

export function useProjectsDirectory({ filterStatus, filterType, wdoType, fetcher, readJson, mergeUnique }) {
  const [projects, setProjects] = useState([]);
  const [loading, setLoading] = useState(true);
  const [typesRegistry, setTypesRegistry] = useState(null);
  const [error, setError] = useState('');
  const loadSeqRef = useRef(0);

  const loadProjects = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const cacheKey = projectsListCacheKey(filterStatus, filterType);
    const cacheCtx = getAdminReadCacheContext();
    const cached = readCachedProjectsList(cacheKey);
    if (cached) {
      setProjects(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError('');
    const qs = new URLSearchParams({ limit: '500' });
    if (filterStatus) qs.set('status', filterStatus);
    if (filterType) qs.set('project_type', filterType);
    try {
      const requests = [fetcher(`/admin/projects?${qs.toString()}`)];
      if (!filterType) {
        const wdoQs = new URLSearchParams(qs);
        wdoQs.set('project_type', wdoType);
        requests.push(fetcher(`/admin/projects?${wdoQs.toString()}`));
      }
      const responses = await Promise.all(requests);
      const payloads = await Promise.all(responses.map((res) => readJson(res, 'Could not load projects')));
      if (seq !== loadSeqRef.current) return;
      const merged = mergeUnique(payloads.flatMap((data) => data.projects || []));
      writeCachedProjectsList(cacheKey, merged, cacheCtx);
      setProjects(merged);
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      clearCachedProjectsList(cacheKey);
      setError(e.message || 'Could not load projects');
      setProjects([]);
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [filterStatus, filterType, wdoType, fetcher, readJson, mergeUnique]);

  useEffect(() => {
    loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    const cachedTypes = readCachedProjectTypes();
    if (cachedTypes) setTypesRegistry(cachedTypes);
    const cacheCtx = getAdminReadCacheContext();
    fetcher('/admin/projects/types')
      .then((r) => readJson(r, 'Could not load project types'))
      .then((d) => {
        writeCachedProjectTypes(d.types, cacheCtx);
        setTypesRegistry(d.types);
      })
      .catch((e) => setError(e.message || 'Could not load project types'));
  }, [fetcher, readJson]);

  return { projects, loading, typesRegistry, error, loadProjects };
}

export { getAdminReadCacheContext };
