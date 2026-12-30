import { useEffect, useRef, useState } from 'react';

// One typed search over a list the server pages: the first page comes by itself, `paging` (see MoreMatches) loads the rest, so
// nothing that matches is out of reach. `ask(words, page, { limit, signal })` answers `{ rows, total }`; a null `ask` finds nothing.
// Read through a ref, so a new `ask` does not search again. A failure is reported, never shown as no match.
const PAGE_SIZE = 100;
const IDLE = { rows: [], total: 0, page: 1, status: 'idle' };
const LOADING = { ...IDLE, status: 'loading' };

function append(before, next, page) {
  const seen = new Set(before.rows.map((row) => row.id));
  return { ...before, page, total: next.total, rows: [...before.rows, ...next.rows.filter((row) => !seen.has(row.id))] };
}

// `keepRows`: the rows of the shorter text stay on screen while a longer one is searched.
export default function usePagedSearch({ search, ask, off = false, minLength = 2, wait = 250, keepRows = false }) {
  const [list, setList] = useState(IDLE);
  const [more, setMore] = useState('idle');
  const [attempt, setAttempt] = useState(0);
  const request = useRef(null);
  const latest = useRef(null);
  latest.current = { ask, keepRows };

  useEffect(() => {
    const words = String(search || '').trim();
    const { ask: read, keepRows: keep } = latest.current;
    const before = request.current?.words;
    setMore('idle');
    if (off || !read || words.length < minLength) {
      request.current = null;
      setList(IDLE);
      return undefined;
    }
    const controller = new AbortController();
    const { signal } = controller;
    request.current = { words, read, signal };
    const refines = keep && before && words.toLowerCase().startsWith(before.toLowerCase());
    setList((shown) => (refines ? { ...shown, status: 'loading' } : LOADING));
    const timer = setTimeout(async () => {
      const answer = await read(words, 1, { limit: PAGE_SIZE, signal }).then((found) => ({ ...IDLE, ...found, status: 'done' }), () => ({ ...IDLE, status: 'error' }));
      if (!signal.aborted) setList(answer);
    }, wait);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [search, off, minLength, wait, attempt]);

  const onMore = async () => {
    const { words, read, signal } = request.current;
    const page = list.page + 1;
    setMore('loading');
    try {
      const next = await read(words, page, { limit: PAGE_SIZE, signal });
      if (signal.aborted) return;
      setList((before) => append(before, next, page));
      setMore('idle');
    } catch {
      if (!signal.aborted) setMore('failed');
    }
  };

  return {
    results: list.rows, status: list.status, loading: list.status === 'loading', failed: list.status === 'error',
    retry: () => setAttempt((n) => n + 1),
    paging: { shown: Math.min(list.page * PAGE_SIZE, list.total), total: list.total, more: list.status === 'loading' ? 'loading' : more, onMore },
  };
}
