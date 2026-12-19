import { useEffect, useRef } from "react";

export function requestInboxPreview(params, allowed, options, firstLoad) {
  if (!allowed || params.has("search") || params.get("page") !== "1" || options.append
    || options.returnPages > 1 || !(firstLoad || options.open)) return false;
  params.set("view", "inbox");
  if (options.open) params.set("expandId", options.open.id);
  return true;
}

export function usePhoneInbox(outlet, location, view, rows, customer) {
  const list = useRef(null);
  const phone = Boolean(outlet?.phoneLists && outlet.user?.role === "admin");
  list.current = {
    office: phone && !customer,
    enabled: phone && !location.search
      && !location.hash && view === "threads",
    previewsOnly: rows.length > 0 && rows.every((row) => row.inboxPreview),
  };
  return list;
}

function sameScope(a, b) {
  return a?.search === b.search && a.statusFilter === b.statusFilter && a.excludeHandled === b.excludeHandled;
}

// Track requested and loaded lists separately. Only the phone list excludes Done.
export function useReplyPages({ inbox, filter, search, request, loadSeq }) {
  const loaded = useRef(null);
  const pending = useRef(null);
  const stale = useRef(false);
  const scope = (query = search.current, statusFilter = filter.current) => ({
    search: query, statusFilter, excludeHandled: statusFilter === "unanswered" && inbox.current.office,
  });
  const begin = (params, query, status, options) => {
    const selected = scope(query, status);
    if (status === "unanswered") params.set("needsResponse", "true");
    if (selected.excludeHandled) params.set("excludeHandled", "true");
    pending.current = { selected, pages: options.returnPages || options.page || 1 };
    return selected;
  };
  const commit = (dataScope, { replyVersion, replyNextId }) => {
    loaded.current = { ...dataScope, replyVersion, replyNextId };
    stale.current = false;
  };
  const onDone = (reload) => {
    const selected = scope();
    if (!selected.excludeHandled) return;
    // Ignore old offsets and any poll that predates Done.
    loadSeq.current += 1;
    stale.current = true;
    const inflight = pending.current;
    if (!request.current || request.current.signal.aborted || !sameScope(inflight?.selected, selected)) return;
    // Preserve a pending Load older, or replace the first page of a new search.
    if (inflight.pages > 1 || !sameScope(loaded.current, selected)) {
      void reload(selected.search, { returnPages: inflight.pages });
    }
  };
  const nextPage = (rows, page) => {
    if (!sameScope(loaded.current, scope())) return {};
    // A history match can change search results without changing pending IDs.
    if (stale.current || (loaded.current.excludeHandled && loaded.current.search) || rows.some((m) => m.inboxPreview)) return { returnPages: page + 1 };
    return { page: page + 1, append: true };
  };
  return { loaded, begin, commit, onDone, nextPage,
    isOfficeList: (value, query, status) => value?.excludeHandled === true && sameScope(value, scope(query, status)),
    isCurrent: (value) => sameScope(value, scope()),
    isLoaded: (value) => sameScope(loaded.current, value) };
}

export function useReplyLayout(active, office, filter, search, loadData) {
  const previous = useRef(office);
  useEffect(() => {
    const changed = previous.current !== office;
    previous.current = office;
    if (changed && active && filter.current === "unanswered") void loadData(search.current);
  }, [active, office, filter, search, loadData]);
}

export function unpackInboxPage(result, preview) {
  return preview && Array.isArray(result?.inboxRows)
    ? { ...result, messages: result.inboxRows } : result;
}
