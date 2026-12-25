// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ActionFeedback, Button, SearchInput, UiSurface } from "../../components/ui";
import { adminFetch as rawAdminFetch } from "../../lib/adminFetch";
import { FoundCodeCard } from "../../components/admin/AccessCodePanels";
import CommunityGatesPanel from "../../components/admin/CommunityGatesPanel";
import HoodList from "./gates/HoodList";
import NeighborhoodSheet from "./gates/NeighborhoodSheet";
import NewEntrance from "./gates/NewEntrance";
import Review from "./gates/Review";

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

const REQUESTED_VIEWS = {
  found: "found",
  gates: "gates",
  review: "review",
  needs_confirm: "review",
  unplaced: "review",
  missing_codes: "missing_codes",
};
const SEARCH_TABS = new Set(["neighborhoods", "review", "missing_codes"]);
const SEARCH_WAIT_MS = 250;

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

function gateCodeSections(found) {
  return [
    { key: "neighborhoods", label: "Neighborhoods" },
    { key: "review", label: "Review" },
    { key: "missing_codes", label: "Missing" },
    { key: "gates", label: "Entrances" },
    ...(found.available ? [{ key: "found", label: `Found (${found.total})` }] : []),
  ];
}

function GateCodesSearch({ search, onSearchChange }) {
  return (
    <div className="ui-field mb-3">
      <SearchInput aria-label="Search people, addresses or neighborhoods" id="gate-code-search" value={search} onChange={(event) => onSearchChange(event.target.value)} />
    </div>
  );
}

function GateCodesTabBody({ tab, listProps, linkTo, found, onRetry, onMore, onSave, onDismiss, onLink, onSearch }) {
  if (tab === "gates") return <CommunityGatesPanel />;
  if (tab === "review") return <Review {...listProps} linkTo={linkTo} />;
  if (tab === "found") {
    return (
      <FoundInMessages
        items={found.items} total={found.total} loading={found.loading} error={found.error}
        onRetry={onRetry} onMore={onMore} onSave={onSave} onDismiss={onDismiss} onLink={onLink} onSearch={onSearch}
      />
    );
  }
  return <HoodList key={tab} missing={tab === "missing_codes"} {...listProps} />;
}

export default function NeighborhoodGateCodesPage({ renderHubHeader }) {
  // A link (a bell about a code that failed) opens one neighborhood over the list.
  const [searchParams, setSearchParams] = useSearchParams();
  const { openId, requestedView } = readGateCodeParams(searchParams);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  // Goes up when a pop-up changed what the lists hold, so they are read again.
  const [version, setVersion] = useState(0);
  // New: a neighborhood is picked first, then its pop-up opens on a new entrance.
  const [picking, setPicking] = useState(false);
  const [addingTo, setAddingTo] = useState("");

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
    const t = setTimeout(() => setQuery(search.trim()), SEARCH_WAIT_MS);
    return () => clearTimeout(t);
  }, [search]);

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

  const reload = () => setVersion((now) => now + 1);
  const openNeighborhood = (id, adding = false) => {
    setPicking(false);
    setAddingTo(adding ? id : "");
    setSearchParams(withNeighborhood(id), { replace: true });
  };

  return (
    <>
      {/* A Schedule tab: its views are the second row of the Schedule header. */}
      {renderHubHeader({
        secondarySections: gateCodeSections(found),
        secondaryActiveKey: tab,
        onSecondaryChange: setTab,
        secondaryAriaLabel: "Gate codes view",
        actions: [{ label: "New", onClick: () => setPicking(true) }],
      })}
    <UiSurface density="comfortable" className="min-h-full pb-36 md:pb-6">
      {SEARCH_TABS.has(tab) && <GateCodesSearch search={search} onSearchChange={setSearch} />}
      <GateCodesTabBody
        tab={tab} found={found}
        listProps={{ words: query, version, onOpen: openNeighborhood }}
        linkTo={(id) => ({ search: withNeighborhood(id)(searchParams).toString() })}
        onRetry={() => loadFound()}
        onMore={() => loadFound({ offset: found.items.length })}
        onSave={(row, body) => foundDecision(`/${row.id}/accept`, body)}
        onDismiss={(row) => foundDecision(`/${row.id}/dismiss`)}
        onLink={(row, customerId) => foundDecision(`/${row.id}/link`, { customerId })}
        onSearch={searchCustomers}
      />
      {picking && <NewEntrance onPick={({ id }) => openNeighborhood(id, true)} onClose={() => setPicking(false)} />}
      {openId && <NeighborhoodSheet key={openId} id={openId} adding={addingTo === openId} onClose={() => openNeighborhood("")} onChanged={reload} onMerged={(target) => openNeighborhood(target.id)} />}
    </UiSurface>
    </>
  );
}
