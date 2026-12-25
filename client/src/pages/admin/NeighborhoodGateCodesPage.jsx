// admin-ui-standard: v1
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ActionFeedback, Button, Card, CardBody, Field, SearchInput, UiSurface } from "../../components/ui";
import { adminFetch as rawAdminFetch } from "../../lib/adminFetch";
import { FoundCodeCard } from "../../components/admin/AccessCodePanels";
import CommunityGatesPanel from "../../components/admin/CommunityGatesPanel";
import { NeighborhoodPicker, SEARCH_DEBOUNCE_MS, plural } from "./GateCodePicker";
import HoodRows from "./gates/HoodRows";
import NeighborhoodSheet from "./gates/NeighborhoodSheet";
import NewEntrance from "./gates/NewEntrance";

const PAGE_SIZE = 100;

class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

async function api(path, options = {}) {
  const res = await rawAdminFetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error || `HTTP ${res.status}`, res.status, body);
  return body;
}

// Codes found in customers' texts, waiting for a one-tap office save. The
// owner (the page) reads the first page to learn whether the section is on.
const FOUND_PAGE_SIZE = 50;

function FoundInMessages({ items, total, loading, error, onRetry, onMore, onSave, onDismiss, onLink, onSearch }) {
  return (
    <div>
      {error && <ActionFeedback error onRetry={onRetry} className="mb-3">{error}</ActionFeedback>}
      {loading && !items.length && (
        <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">Loading codes…</div>
      )}
      {!loading && !error && items.length === 0 && (
        <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">No codes are waiting.</div>
      )}
      <div className="grid gap-3 [&_button]:min-h-11 max-sm:[&>div>div:last-child]:grid max-sm:[&>div>div:last-child]:grid-cols-2 max-sm:[&>div>div:last-child>button]:w-full">
        {items.map((row) => (
          <FoundCodeCard
            key={`${row.id}:${row.updatedAt || ""}`}
            row={row}
            visits={row.visitChoices || []}
            onSave={onSave}
            onDismiss={onDismiss}
            onLink={onLink}
            onSearch={onSearch}
            renderHeading={(r) => (
              r.customerId
                ? <Link className="underline underline-offset-2 hover:no-underline u-focus-ring" to={`/admin/customers?customerId=${encodeURIComponent(r.customerId)}`}>{r.customerName || "Customer"}</Link>
                : (r.customerName || "No customer yet")
            )}
          />
        ))}
      </div>
      {items.length > 0 && items.length < total && (
        <div className="mt-3 text-center">
          <Button disabled={loading} onClick={onMore}>Show more ({total - items.length} left)</Button>
        </div>
      )}
    </div>
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What a merge moves, from its dry run, in the words the office reads.
function mergeSummary(source, target, preview) {
  const parts = [`Moves ${plural(preview.homes, "home", "homes")} and ${plural(preview.entries, "gate entry", "gate entries")} into ${target.name}.`];
  if (preview.duplicatesRetired) {
    parts.push(`${plural(preview.duplicatesRetired, "code", "codes")} on file in both ${preview.duplicatesRetired === 1 ? "is" : "are"} kept once.`);
  }
  parts.push(`"${source.name}" becomes another name for it. Undo merge puts it back.`);
  return parts.join(" ");
}

// Merge one neighborhood into another of its county (owner 2026-10-25): find the entry it joins, read what moves (a dry run that
// writes nothing), then merge.
function MergeIntoPanel({ neighborhood, initialTarget = null, busy, error, onSearch, onPreview, onMerge, onCancel }) {
  const [search, setSearch] = useState("");
  const [results, setResults] = useState([]);
  const [searched, setSearched] = useState(false);
  const [picked, setPicked] = useState(null);
  const [preview, setPreview] = useState(null);
  const [localError, setLocalError] = useState("");
  const searchSeq = useRef(0);
  const pickSeq = useRef(0);

  useEffect(() => {
    const q = search.trim();
    const seq = ++searchSeq.current;
    // A new query never shows the previous query's choices.
    setResults([]);
    setSearched(false);
    if (!q) return undefined;
    const timer = setTimeout(async () => {
      try {
        const found = await onSearch(q);
        if (seq !== searchSeq.current) return;
        setResults(found.filter((n) => n.id !== neighborhood.id && (n.county || null) === (neighborhood.county || null)));
        setSearched(true);
        setLocalError("");
      } catch (err) {
        if (seq !== searchSeq.current) return;
        setLocalError(err.message || "Could not search neighborhoods");
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search, neighborhood.id, neighborhood.county, onSearch]);

  const pick = useCallback(async (target) => {
    const seq = ++pickSeq.current;
    setPicked(target);
    setPreview(null);
    setLocalError("");
    try {
      const counts = await onPreview(target.id);
      if (seq === pickSeq.current) setPreview(counts);
    } catch (err) {
      if (seq !== pickSeq.current) return;
      setPicked(null);
      setLocalError(err.message || "Could not check this merge");
    }
  }, [onPreview]);
  // A suggested merge opens on its pair: the dry run starts at once.
  const started = useRef(false);
  useEffect(() => {
    if (!initialTarget || started.current) return;
    started.current = true;
    pick(initialTarget);
  }, [initialTarget, pick]);
  const unpick = () => { pickSeq.current += 1; setPicked(null); setPreview(null); };

  return (
    <div className="grid gap-2 rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-3">
      {picked ? (
        <div className="text-ui-body text-zinc-900">
          {preview ? mergeSummary(neighborhood, picked, preview) : <span className="text-ink-secondary">Checking what moves…</span>}
        </div>
      ) : (
        <>
          <Field id={`merge-${neighborhood.id}-search`} label="Merge into">
            <SearchInput aria-label="Merge into"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              autoComplete="off"
              disabled={busy}
            />
          </Field>
          {results.length > 0 && (
            <div className="grid gap-1">
              {results.map((n) => (
                <Button key={n.id} variant="ghost" className="h-auto w-full justify-start border-hairline border-zinc-200 whitespace-normal text-left" disabled={busy} onClick={() => pick(n)}>
                  {`${n.name} · ${plural(n.propertyCount || 0, "property", "properties")}`}
                </Button>
              ))}
            </div>
          )}
          {searched && results.length === 0 && (
            <div className="text-ui-body text-ink-secondary">No other neighborhood in this county matches.</div>
          )}
        </>
      )}
      {(localError || error) && <ActionFeedback error>{localError || error}</ActionFeedback>}
      <div className="u-mobile-slider flex flex-wrap gap-2">
        {picked && <Button disabled={busy || !preview} onClick={() => onMerge(picked)}>Merge</Button>}
        {picked && <Button variant="ghost" disabled={busy} onClick={unpick}>Pick another</Button>}
        <Button variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

const SUGGESTIONS_SHOWN = 5;

const pairKey = (s) => `${s.source.id}|${s.target.id}`;

// A help list whose last read failed. Rows already shown stay, marked as
// possibly out of date; with none, the panel says the list could not load.
// Either way it never reads as "nothing to show".
function HelperListFailed({ rows, onRetry }) {
  return (
    <ActionFeedback error onRetry={() => onRetry()}>
      {rows ? "Could not refresh this list. It may be out of date." : "Could not load this list."}
    </ActionFeedback>
  );
}

// Entries whose names read as one community (server rules: a phase, a
// spelling, "X at Y"). The office merges one or marks it Not the same; a
// person always decides (owner ruling 2026-10-25).
// Empty while the merge switch is off (the page clears the list). A refused
// Not the same shows in its row.
function SuggestedMerges({ items, failed, onRetry, hidden, reviewing, disabled, rowError, onReview, onDismiss, renderPanel }) {
  const [all, setAll] = useState(false);
  if (hidden || (!items.length && !failed)) return null;
  const shown = all ? items : items.slice(0, SUGGESTIONS_SHOWN);
  const side = (n) => `${n.name} · ${plural(n.propertyCount || 0, "property", "properties")}`;
  return (
    <div className="mb-3 grid gap-2 rounded-sm border-hairline border-zinc-200 bg-white px-3 py-3">
      <div className="text-ui-body font-medium text-zinc-900">{items.length ? `Possible duplicates (${items.length})` : "Possible duplicates"}</div>
      {failed && <HelperListFailed rows={items.length} onRetry={onRetry} />}
      {shown.map((s) => {
        const key = pairKey(s);
        return (
          <div key={key} className="grid gap-2 rounded-sm border-hairline border-zinc-200 px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words text-ui-body text-zinc-900">{`${side(s.source)} → ${side(s.target)}`}</span>
              {reviewing !== key && (
                <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
                  <Button className="w-full sm:w-auto" disabled={disabled} onClick={() => onReview(key)}>Review merge</Button>
                  <Button variant="ghost" className="w-full sm:w-auto" disabled={disabled} onClick={() => onDismiss(s)}>Not the same</Button>
                </div>
              )}
            </div>
            {rowError?.key === key && <ActionFeedback error>{rowError.message}</ActionFeedback>}
            {reviewing === key && renderPanel(s)}
          </div>
        );
      })}
      {items.length > SUGGESTIONS_SHOWN && (
        <div>
          <Button variant="ghost" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all (${items.length})`}</Button>
        </div>
      )}
    </div>
  );
}

// Why a home is on the Homes not placed list, in the office's words.
function unplacedReason(h) {
  const parts = [];
  if (h.countyLot) {
    const named = h.countyLot.community ? `the county puts it in ${h.countyLot.community}` : "the county gives no community";
    parts.push(`ZIP ${h.zip || "blank"} here, ${h.countyLot.zip} on the county's lot; ${named}.`);
  }
  if (h.savedCode) parts.push("Its saved gate code reaches only this customer's stops.");
  return parts.join(" ");
}

function matchesUnplaced(home, term) {
  if (!term) return true;
  const hay = [home.customerName, home.address, home.zip, home.countyLot?.community, home.countyLot?.county].filter(Boolean).join(" ").toLowerCase();
  return hay.includes(term.toLowerCase());
}

// Homes the directory cannot place (owner ruling 2026-10-26): a person always
// confirms or picks the neighborhood; nothing auto-links uncertain homes.
function UnplacedHomes({ items, failed, onRetry, disabled, rowError, onLink, onLinkPicked, onSearchNeighborhoods, query }) {
  const [pickingId, setPickingId] = useState("");
  const shown = items.filter((h) => matchesUnplaced(h, query));
  return (
    <div className="grid gap-3">
      {failed && <HelperListFailed rows={items.length} onRetry={onRetry} />}
      {!failed && items.length === 0 && (
        <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">No homes need placement.</div>
      )}
      {!failed && items.length > 0 && shown.length === 0 && (
        <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">No unplaced homes match.</div>
      )}
      {shown.map((h) => {
        const picking = pickingId === h.propertyId;
        return (
          <Card key={h.propertyId}>
            <CardBody className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-words text-ui-body text-zinc-900">
                  <Link className="underline underline-offset-2 hover:no-underline u-focus-ring" to={`/admin/customers?customerId=${encodeURIComponent(h.customerId)}`}>
                    {h.customerName || "Customer"}
                  </Link>
                  {h.address ? ` · ${h.address}` : ""}
                </span>
                <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
                  {h.countyLot?.community && (
                    <Button className="w-full sm:w-auto" disabled={disabled} onClick={() => onLink(h)}>{`Link to ${h.countyLot.community}`}</Button>
                  )}
                  <Button variant="ghost" className={h.countyLot?.community ? "w-full sm:w-auto" : "col-span-2 w-full sm:w-auto"} disabled={disabled} onClick={() => setPickingId(picking ? "" : h.propertyId)}>
                    {picking ? "Cancel" : "Pick neighborhood"}
                  </Button>
                </div>
              </div>
              {rowError?.key === h.propertyId && <ActionFeedback error>{rowError.message}</ActionFeedback>}
              <div className="text-ui-body text-ink-secondary">{unplacedReason(h)}</div>
              {picking && (
                <div className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 p-3">
                  <NeighborhoodPicker
                    idPrefix={`place-${h.propertyId}`}
                    onSearch={onSearchNeighborhoods}
                    onPick={(n) => { setPickingId(""); onLinkPicked(h, n); }}
                    busy={disabled}
                  />
                </div>
              )}
            </CardBody>
          </Card>
        );
      })}
    </div>
  );
}

const REQUESTED_VIEWS = {
  found: "found",
  gates: "gates",
  unplaced: "unplaced",
  review: "needs_confirm",
  needs_confirm: "needs_confirm",
  missing_codes: "missing_codes",
};
const FILTER_TABS = new Set(["needs_confirm", "missing_codes"]);
const SEARCH_TABS = new Set(["neighborhoods", "needs_confirm", "missing_codes", "unplaced"]);

const LIST_TITLES = { all: "Neighborhoods", needs_confirm: "Codes to confirm", missing_codes: "No code" };

function emptyListMessage(filter, query) {
  if (filter === "needs_confirm") return "Nothing needs confirming.";
  if (filter === "missing_codes") return query ? "No matching neighborhoods are missing codes." : "No neighborhoods are missing codes.";
  return "No neighborhoods match.";
}

function readGateCodeParams(searchParams) {
  const rawId = searchParams.get("neighborhood") || "";
  return {
    openId: UUID_RE.test(rawId) ? rawId : "",
    requestedView: REQUESTED_VIEWS[searchParams.get("view")] || "",
  };
}

// The address with one neighborhood open over the list, or with none.
const withNeighborhood = (id) => (now) => {
  const next = new URLSearchParams(now);
  if (id) next.set("neighborhood", id);
  else next.delete("neighborhood");
  return next;
};

function gateCodeSections({ unplaced, unplacedFailed, tab, found }) {
  const showUnplacedTab = unplaced.length > 0 || unplacedFailed || tab === "unplaced";
  return [
    { key: "neighborhoods", label: "Neighborhoods" },
    { key: "needs_confirm", label: "Review" },
    { key: "missing_codes", label: "Missing" },
    ...(showUnplacedTab ? [{ key: "unplaced", label: unplaced.length ? `Unplaced (${unplaced.length})` : "Unplaced" }] : []),
    { key: "gates", label: "Entrances" },
    ...(found.available ? [{ key: "found", label: `Found (${found.total})` }] : []),
  ];
}

function deriveGateCodesView({ tab, unplaced, unplacedFailed, found, query, searching }) {
  const matchingUnplacedCount = query && tab === "neighborhoods"
    ? unplaced.filter((h) => matchesUnplaced(h, query)).length
    : 0;
  return {
    filter: FILTER_TABS.has(tab) ? tab : "all",
    sections: gateCodeSections({ unplaced, unplacedFailed, tab, found }),
    showSearch: SEARCH_TABS.has(tab),
    matchingUnplacedCount,
    // They wait under Review. A search shows its matches directly under the bar, never below them.
    hideSuggestions: tab !== "needs_confirm" || searching,
  };
}

function GateCodesSearch({ showSearch, search, onSearchChange, toast }) {
  return (
    <>
      {showSearch && (
        <div className="ui-field mb-3">
          <SearchInput aria-label="Search people, addresses or neighborhoods"
              id="gate-code-search"
              value={search}
              onChange={(event) => onSearchChange(event.target.value)}
            />
        </div>
      )}
      {toast && <ActionFeedback className="mb-3">{toast}</ActionFeedback>}
    </>
  );
}

function GateCodesTabBody({ tab, found, unplacedProps, onRetry, onMore, onSave, onDismiss, onLink, onSearch, children }) {
  if (tab === "gates") return <CommunityGatesPanel />;
  if (tab === "unplaced") return <UnplacedHomes {...unplacedProps} />;
  if (tab === "found") {
    return (
      <FoundInMessages
        items={found.items} total={found.total} loading={found.loading} error={found.error}
        onRetry={onRetry} onMore={onMore} onSave={onSave} onDismiss={onDismiss} onLink={onLink} onSearch={onSearch}
      />
    );
  }
  return children;
}

export default function NeighborhoodGateCodesPage({ renderHubHeader }) {
  const { ask, dialog } = useAdminDialogs();
  // A link (a bell about a code that failed) opens one neighborhood over the list.
  const [searchParams, setSearchParams] = useSearchParams();
  const { openId, requestedView } = readGateCodeParams(searchParams);
  const [neighborhoods, setNeighborhoods] = useState([]);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState("");
  const [toast, setToast] = useState("");
  const [busyKey, setBusyKey] = useState("");
  // New: a neighborhood is picked first, then its pop-up opens on a new entrance.
  const [picking, setPicking] = useState(false);
  const [addingTo, setAddingTo] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  const [suggestionsFailed, setSuggestionsFailed] = useState(false);
  const [unplaced, setUnplaced] = useState([]);
  const [unplacedFailed, setUnplacedFailed] = useState(false);
  // A refused action started from a help-list row, shown in that row: { key, message }.
  const [rowError, setRowError] = useState(null);
  const [reviewing, setReviewing] = useState("");
  const [formError, setFormError] = useState("");

  // "Found in messages": codes customers texted, waiting for the office. The
  // tab exists only when the access codes section answers (404 = off). The
  // found-codes bell links here with ?view=found, which opens that view.
  const [tab, setTab] = useState(requestedView || "neighborhoods");
  const [found, setFound] = useState({ available: false, items: [], total: 0, loading: requestedView === "found", error: "" });
  const foundSeq = useRef(0);
  const loadFound = useCallback(async ({ offset = 0 } = {}) => {
    const seq = ++foundSeq.current;
    setFound((f) => ({ ...f, loading: true, error: "" }));
    try {
      const data = await api(`/admin/access-codes/found?limit=${FOUND_PAGE_SIZE}&offset=${offset}`);
      if (seq !== foundSeq.current) return;
      setFound((f) => ({
        available: true,
        items: offset ? [...f.items, ...(data.items || [])] : data.items || [],
        total: data.total || 0,
        loading: false,
        error: "",
      }));
    } catch (err) {
      if (seq !== foundSeq.current) return;
      if (err.status === 404 || err.status === 403) {
        setFound({ available: false, items: [], total: 0, loading: false, error: "" });
        setTab("neighborhoods");
      }
      // Any other failure keeps the tab, so its error and Try again stay reachable.
      else setFound((f) => ({ ...f, available: true, loading: false, error: err.message || "Could not load found codes" }));
    }
  }, []);

  const foundDecision = async (path, body) => {
    await api(`/admin/access-codes${path}`, { method: "POST", body: JSON.stringify(body || {}) });
    await loadFound();
  };
  // The customer search behind "Find a customer" on a code from an unknown number.
  const searchCustomers = async (term) => {
    const data = await api(`/admin/customers?search=${encodeURIComponent(term)}&limit=8&sort=name`);
    return data.customers || [];
  };

  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);

  const {
    filter, sections, showSearch, matchingUnplacedCount, hideSuggestions,
  } = deriveGateCodesView({ tab, unplaced, unplacedFailed, found, query, searching: Boolean(search.trim()) });
  const readSeq = useRef(0);
  // What the rows on screen were loaded for. A first page for a different
  // view (search or filter) drops the old rows at once, so a slow or failed
  // load never leaves another view's entries actionable; a reload of the same
  // view (after a save) keeps them in place.
  const shownView = useRef(null);
  const load = useCallback(async ({ offset = 0 } = {}) => {
    const seq = ++readSeq.current;
    const view = `${query}|${filter}`;
    if (!offset && shownView.current !== view) {
      setNeighborhoods([]);
      setTotal(0);
      shownView.current = view;
    }
    setLoading(true);
    setReadError("");
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (query) params.set("q", query);
      if (filter !== "all") params.set("filter", filter);
      const data = await api(`/admin/neighborhood-access?${params.toString()}`);
      if (seq !== readSeq.current) return;
      setNeighborhoods((prev) => (offset ? [...prev, ...(data.neighborhoods || [])] : data.neighborhoods || []));
      setTotal(data.total || 0);
    } catch (err) {
      if (seq !== readSeq.current) return;
      setReadError(err.message || "Could not load gate codes");
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  }, [query, filter]);

  useEffect(() => { load(); }, [load]);
  // After the neighborhood read, so that stays the first request the page makes.
  useEffect(() => { loadFound(); }, [loadFound]);
  // A bell link (?view=found) opens the found list, also on a page that is
  // already open (with a fresh read), then drops the marker so the next bell
  // link opens it again. The first render already started on that view.
  const viewSeen = useRef(false);
  useEffect(() => {
    const first = !viewSeen.current;
    viewSeen.current = true;
    if (!requestedView) return;
    setTab(requestedView);
    if (requestedView === "found" && !first) loadFound();
    setSearchParams((prev) => { const next = new URLSearchParams(prev); next.delete("view"); return next; }, { replace: true });
  }, [requestedView, loadFound, setSearchParams]);
  // A save that finishes after the search or filter changed reloads the
  // CURRENT view, never the one it started under.
  const loadRef = useRef(load);
  loadRef.current = load;

  const closeForms = () => { setReviewing(""); setFormError(""); };

  // The two help lists beside the directory. A failed read keeps the rows
  // already shown and marks the list failed, so its panel says so with Try
  // again (HelperListFailed); a panel hides only after a read that answered
  // empty. The latest read wins.
  const suggestionsSeq = useRef(0);
  const loadSuggestions = useCallback(async () => {
    const seq = ++suggestionsSeq.current;
    try {
      const data = await api("/admin/neighborhood-access/merge-suggestions");
      if (seq !== suggestionsSeq.current) return;
      setSuggestions(data.suggestions || []);
      setSuggestionsFailed(false);
    } catch {
      if (seq === suggestionsSeq.current) setSuggestionsFailed(true);
    }
  }, []);
  useEffect(() => { loadSuggestions(); }, [loadSuggestions]);

  const unplacedSeq = useRef(0);
  const loadUnplaced = useCallback(async () => {
    const seq = ++unplacedSeq.current;
    try {
      const data = await api("/admin/neighborhood-access/unplaced");
      if (seq !== unplacedSeq.current) return;
      setUnplaced(data.homes || []);
      setUnplacedFailed(false);
    } catch {
      if (seq === unplacedSeq.current) setUnplacedFailed(true);
    }
  }, []);
  useEffect(() => { loadUnplaced(); }, [loadUnplaced]);
  const reload = () => Promise.all([loadRef.current(), loadSuggestions(), loadUnplaced()]);
  const openNeighborhood = (id, adding = false) => {
    setPicking(false);
    setAddingTo(adding ? id : "");
    setSearchParams(withNeighborhood(id), { replace: true });
  };

  const mutate = async ({ key, path, method, body, successText, onError }) => {
    setBusyKey(key);
    setRowError(null);
    setToast("");
    try {
      await api(path, { method, body: JSON.stringify(body) });
      closeForms();
      await reload();
      setToast(successText);
    } catch (err) {
      onError(err.message || "Action failed");
    } finally {
      setBusyKey("");
    }
  };

  // The merge and home picker's search: every active neighborhood, empty ones included.
  const searchNeighborhoods = useCallback(async (term) => {
    const data = await api(`/admin/neighborhood-access?q=${encodeURIComponent(term)}&limit=8&picker=1`);
    return data.neighborhoods || [];
  }, []);
  const previewMerge = (neighborhood, targetId) => api(`/admin/neighborhood-access/${neighborhood.id}/merge`, {
    method: "POST",
    body: JSON.stringify({ into: targetId, dryRun: true }),
  });
  const onMerge = (neighborhood, target) => mutate({
    key: `${neighborhood.id}:merge`,
    path: `/admin/neighborhood-access/${neighborhood.id}/merge`,
    method: "POST",
    body: { into: target.id },
    successText: `Merged ${neighborhood.name} into ${target.name}`,
    onError: setFormError,
  });
  const onDismissSuggestion = (s) => mutate({
    key: `${s.source.id}:dismiss`,
    path: "/admin/neighborhood-access/merge-suggestions/dismiss",
    method: "POST",
    body: { sourceId: s.source.id, targetId: s.target.id },
    successText: `Marked ${s.source.name} and ${s.target.name} as not the same`,
    onError: (message) => setRowError({ key: pairKey(s), message }),
  });
  // The office pick on the county's community (the Customer 360 picker's own
  // route): it finds that community under any spelling, or adds it.
  const linkHome = async (h, name, body) => {
    if (!(await ask(
      `Link ${h.address || "this home"} to ${name}? That neighborhood's gate codes will show at this home.`,
      { confirmLabel: "Link home" },
    ))) return;
    mutate({
      key: `${h.propertyId}:link`,
      path: `/admin/neighborhood-access/properties/${h.propertyId}/neighborhood`,
      method: "PUT",
      body,
      successText: `Linked ${h.address || "the home"} to ${name}`,
      onError: (message) => setRowError({ key: h.propertyId, message }),
    });
  };
  const onLinkUnplaced = (h) => linkHome(h, h.countyLot.community, { create: { name: h.countyLot.community, county: h.countyLot.county } });
  const onLinkPickedNeighborhood = (h, target) => linkHome(h, target.name, { neighborhoodId: target.id });

  const showEmpty = !loading && !readError && neighborhoods.length === 0;

  return (
    <>
      {dialog}
      {/* A Schedule tab: its views are the second row of the Schedule header. */}
      {renderHubHeader({
        secondarySections: sections,
        secondaryActiveKey: tab,
        onSecondaryChange: setTab,
        secondaryAriaLabel: "Gate codes view",
        actions: [{ label: "New", onClick: () => setPicking(true) }],
      })}
    <UiSurface density="comfortable" className="min-h-full pb-36 md:pb-6">
      <GateCodesSearch showSearch={showSearch} search={search} onSearchChange={setSearch} toast={toast} />

      <GateCodesTabBody
        tab={tab} found={found}
        unplacedProps={{
          items: unplaced, failed: unplacedFailed, onRetry: loadUnplaced, disabled: busyKey !== "",
          rowError, onLink: onLinkUnplaced, onLinkPicked: onLinkPickedNeighborhood,
          onSearchNeighborhoods: searchNeighborhoods, query,
        }}
        onRetry={() => loadFound()}
        onMore={() => loadFound({ offset: found.items.length })}
        onSave={(row, body) => foundDecision(`/${row.id}/accept`, body)}
        onDismiss={(row) => foundDecision(`/${row.id}/dismiss`)}
        onLink={(row, customerId) => foundDecision(`/${row.id}/link`, { customerId })}
        onSearch={searchCustomers}
      >
      <>
          {matchingUnplacedCount > 0 && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-sm border-hairline border-zinc-200 bg-white px-3 py-2 text-ui-body text-ink-secondary">
              <span>{`${plural(matchingUnplacedCount, "unplaced home", "unplaced homes")} matched`}</span>
              <Button variant="ghost" onClick={() => setTab("unplaced")}>Review</Button>
            </div>
          )}

          <SuggestedMerges
            items={suggestions}
            failed={suggestionsFailed}
            onRetry={loadSuggestions}
            hidden={hideSuggestions}
            reviewing={reviewing}
            disabled={busyKey !== ""}
            rowError={rowError}
            onReview={(key) => { closeForms(); setReviewing(key); }}
            onDismiss={onDismissSuggestion}
            renderPanel={(s) => (
              <MergeIntoPanel
                neighborhood={s.source}
                initialTarget={s.target}
                busy={busyKey === `${s.source.id}:merge`}
                error={formError}
                onSearch={searchNeighborhoods}
                onPreview={(targetId) => previewMerge(s.source, targetId)}
                onMerge={(target) => onMerge(s.source, target)}
                onCancel={closeForms}
              />
            )}
          />

          {readError && <ActionFeedback error onRetry={() => load()} className="mb-3">{readError}</ActionFeedback>}
          {loading && !neighborhoods.length && <ActionFeedback>Loading</ActionFeedback>}
          {showEmpty && <ActionFeedback>{emptyListMessage(filter, query)}</ActionFeedback>}
          <HoodRows title={LIST_TITLES[filter]} hoods={neighborhoods} onOpen={openNeighborhood}
            onAdd={filter === "missing_codes" ? (id) => openNeighborhood(id, true) : undefined} />
          {neighborhoods.length > 0 && neighborhoods.length < total && (
            <Button className="mt-3 w-full" loading={loading} onClick={() => load({ offset: neighborhoods.length })}>Load</Button>
          )}
      </>
      </GateCodesTabBody>
      {picking && <NewEntrance onPick={({ id }) => openNeighborhood(id, true)} onClose={() => setPicking(false)} />}
      {openId && <NeighborhoodSheet key={openId} id={openId} adding={addingTo === openId} onClose={() => openNeighborhood("")} onChanged={reload} onMerged={(target) => openNeighborhood(target.id)} />}
    </UiSurface>
    </>
  );
}
