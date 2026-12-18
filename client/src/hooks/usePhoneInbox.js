import { useCallback, useRef } from "react";

export function requestInboxPreview(params, allowed, options, firstLoad) {
  if (!allowed || params.has("search") || params.get("page") !== "1" || options.append
    || options.returnPages > 1 || !(firstLoad || options.open)) return false;
  params.set("view", "inbox");
  if (options.open) params.set("expandId", options.open.id);
  return true;
}

export function requestNeedsReply(params, status, office) {
  if (status !== "unanswered") return;
  params.set("needsResponse", "true");
  if (office) params.set("excludeHandled", "true");
}

export function usePhoneInbox(outlet, location, view, rows, customer) {
  const list = useRef(null);
  const phone = outlet?.phoneLists && outlet.user?.role === "admin";
  list.current = {
    office: phone && !customer,
    enabled: phone && !location.search
      && !location.hash && view === "threads",
    previewsOnly: rows.length > 0 && rows.every((row) => row.inboxPreview),
  };
  return list;
}

// Done removes a contact's history from the filtered server results. Ignore
// older loads, then rebuild shifted pages only if Load older beats the poll.
export function useReplyPages(inbox, filter, loadSeq, notifyUnreadChanged) {
  const stale = useRef(false);
  const onDone = useCallback(() => {
    if (inbox.current.office && filter.current === "unanswered") {
      loadSeq.current += 1;
      stale.current = true;
    }
    notifyUnreadChanged();
  }, [inbox, filter, loadSeq, notifyUnreadChanged]);
  const nextPage = (rows, page) => stale.current || rows.some((m) => m.inboxPreview)
    ? { returnPages: page + 1 }
    : { page: page + 1, append: true };
  return { stale, onDone, nextPage };
}

export function unpackInboxPage(result, preview) {
  return preview && Array.isArray(result?.inboxRows)
    ? { ...result, messages: result.inboxRows } : result;
}
