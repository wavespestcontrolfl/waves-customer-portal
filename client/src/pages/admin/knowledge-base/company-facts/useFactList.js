import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readLastList, startLastList } from "../../../../lib/adminReadCache";
import { adminFetch } from "../../../../utils/admin-fetch";
import { errorMessage } from "./factCopy";

const PAGE_SIZE = 25;
const listPath = (status, cursor) => `/admin/company-facts?status=${status}&limit=${PAGE_SIZE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
const ANY_WIDTH = { anyWidth: true };
const lastKey = (status) => `company-facts:${status}`;
const EMPTY = { facts: [], nextCursor: null, ownerActions: false };

// Adds a page to what is loaded, once per fact id: a row already shown (a card kept for its open editor) stays in its place with the
// newer data, so its editor keeps its state and the card is never listed twice.
function mergeById(shown, incoming) {
  const fresh = new Map(incoming.map((fact) => [fact.id, fact]));
  const merged = shown.map((fact) => fresh.get(fact.id) || fact);
  const have = new Set(shown.map((fact) => fact.id));
  return [...merged, ...incoming.filter((fact) => !have.has(fact.id))];
}

// Reads `pages` pages of one status, following nextCursor. Returns everything read, the cursor after it and the viewer flag.
async function readPages(status, pages) {
  let facts = [];
  let cursor = null;
  let ownerActions = false;
  for (let read = 0; read < pages; read += 1) {
    const body = await adminFetch(listPath(status, cursor));
    facts = mergeById(facts, body.facts || []);
    ownerActions = body.viewer?.ownerActions === true;
    cursor = body.nextCursor || null;
    if (!cursor) break;
  }
  return { facts, nextCursor: cursor, ownerActions };
}

// One status of the bank, a page at a time. Switching status starts a fresh read; an answer for a status the page has left is ignored.
// A quiet refresh (after a change) re-reads every page already loaded and keeps what an admin may be typing into:
// a card whose edit form is open (`isEditing(id)`) is kept even if it left this status, and a failed quiet refresh keeps the list.
// While a status is read, `loading` is on and its last facts show, for the page to lock.
export default function useFactList(status, isEditing = () => false) {
  const last = useMemo(() => readLastList(lastKey(status), ANY_WIDTH) || EMPTY, [status]);
  const [{ of, ...held }, setPage] = useState({ ...EMPTY, of: null });
  // The first draw of another status comes before its read: that one shows its own last facts, never the ones before.
  const page = of === status ? held : last;
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const token = useRef(0);
  // One list operation at a time: while a refresh runs, Load more is ignored; a refresh that starts while a Load more runs wins (that page is dropped).
  const [refreshing, setRefreshing] = useState(false);
  const pagesLoaded = useRef(1);
  // The status the page shows now. A reload or page read started for another status (a save that finished after the admin
  // switched tabs) is dropped, so it can never fill this status with another status's facts.
  const shown = useRef(status);
  shown.current = status;
  const editing = useRef(isEditing);
  editing.current = isEditing;

  // quiet: a refresh after a change keeps the cards on screen instead of flashing "Loading".
  const reload = useCallback(async (quiet = false) => {
    if (shown.current !== status) return;
    const mine = ++token.current;
    const isQuiet = quiet === true;
    setRefreshing(true);
    if (!isQuiet) {
      pagesLoaded.current = 1;
      setLoading(true);
      setPage({ ...last, of: status });
    }
    setError("");
    const keep = startLastList(lastKey(status), ANY_WIDTH);
    try {
      const fresh = await readPages(status, isQuiet ? pagesLoaded.current : 1);
      if (mine !== token.current) return;
      // One page: more of them load again on a tap.
      if (pagesLoaded.current === 1) keep(fresh);
      setPage((prev) => {
        if (!isQuiet) return { ...fresh, of: status };
        const freshIds = new Set(fresh.facts.map((fact) => fact.id));
        const kept = prev.facts.filter((fact) => !freshIds.has(fact.id) && editing.current(fact.id));
        return { ...fresh, facts: [...fresh.facts, ...kept], of: status };
      });
    } catch (requestError) {
      if (mine !== token.current) return;
      if (!isQuiet) setPage({ ...EMPTY, of: status });
      setError(errorMessage(requestError, "The facts could not be loaded."));
    } finally {
      if (mine === token.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [status, last]);

  useEffect(() => { reload(); }, [reload]);

  const loadMore = async () => {
    if (!page.nextCursor || loadingMore || refreshing || shown.current !== status) return;
    const mine = token.current;
    setLoadingMore(true);
    setError("");
    try {
      const body = await adminFetch(listPath(status, page.nextCursor));
      if (mine === token.current) {
        pagesLoaded.current += 1;
        setPage((prev) => ({ ...prev, facts: mergeById(prev.facts, body.facts || []), nextCursor: body.nextCursor || null }));
      }
    } catch (requestError) {
      if (mine === token.current) setError(errorMessage(requestError, "More facts could not be loaded."));
    } finally {
      setLoadingMore(false);
    }
  };

  return { ...page, loading: loading || of !== status, loadingMore, refreshing, error, reload, loadMore };
}
