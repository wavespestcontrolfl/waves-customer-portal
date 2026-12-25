// admin-ui-standard: v1
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ActionFeedback, Button, Card, CardBody, SearchInput, UiSurface } from "../../components/ui";
import { adminFetch as rawAdminFetch } from "../../lib/adminFetch";
import { FoundCodeCard } from "../../components/admin/AccessCodePanels";
import CommunityGatesPanel from "../../components/admin/CommunityGatesPanel";
import { NeighborhoodPicker, SEARCH_DEBOUNCE_MS, plural } from "./GateCodePicker";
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
  review: "review",
  needs_confirm: "review",
  missing_codes: "missing_codes",
};
const SEARCH_TABS = new Set(["neighborhoods", "review", "missing_codes", "unplaced"]);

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
    { key: "review", label: "Review" },
    { key: "missing_codes", label: "Missing" },
    ...(showUnplacedTab ? [{ key: "unplaced", label: unplaced.length ? `Unplaced (${unplaced.length})` : "Unplaced" }] : []),
    { key: "gates", label: "Entrances" },
    ...(found.available ? [{ key: "found", label: `Found (${found.total})` }] : []),
  ];
}

function deriveGateCodesView({ tab, unplaced, unplacedFailed, found, query }) {
  const matchingUnplacedCount = query && tab === "neighborhoods"
    ? unplaced.filter((h) => matchesUnplaced(h, query)).length
    : 0;
  return {
    sections: gateCodeSections({ unplaced, unplacedFailed, tab, found }),
    showSearch: SEARCH_TABS.has(tab),
    matchingUnplacedCount,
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

function GateCodesTabBody({ tab, listProps, linkTo, found, unplacedProps, onRetry, onMore, onSave, onDismiss, onLink, onSearch }) {
  if (tab === "gates") return <CommunityGatesPanel />;
  if (tab === "review") return <Review {...listProps} linkTo={linkTo} />;
  if (tab === "unplaced") return <UnplacedHomes {...unplacedProps} />;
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
  const { ask, dialog } = useAdminDialogs();
  // A link (a bell about a code that failed) opens one neighborhood over the list.
  const [searchParams, setSearchParams] = useSearchParams();
  const { openId, requestedView } = readGateCodeParams(searchParams);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  // Goes up when a pop-up changed what the lists hold, so they are read again.
  const [version, setVersion] = useState(0);
  const [toast, setToast] = useState("");
  const [busyKey, setBusyKey] = useState("");
  // New: a neighborhood is picked first, then its pop-up opens on a new entrance.
  const [picking, setPicking] = useState(false);
  const [addingTo, setAddingTo] = useState("");
  const [unplaced, setUnplaced] = useState([]);
  const [unplacedFailed, setUnplacedFailed] = useState(false);
  // A refused action started from a help-list row, shown in that row: { key, message }.
  const [rowError, setRowError] = useState(null);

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

  const { sections, showSearch, matchingUnplacedCount } = deriveGateCodesView({ tab, unplaced, unplacedFailed, found, query });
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

  // A failed read keeps the homes already shown and says so with Try again (HelperListFailed). The latest read wins.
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
  const reload = () => { setVersion((now) => now + 1); return loadUnplaced(); };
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
      await reload();
      setToast(successText);
    } catch (err) {
      onError(err.message || "Action failed");
    } finally {
      setBusyKey("");
    }
  };

  // The home picker's search: every active neighborhood, empty ones included.
  const searchNeighborhoods = useCallback(async (term) => {
    const data = await api(`/admin/neighborhood-access?q=${encodeURIComponent(term)}&limit=8&picker=1`);
    return data.neighborhoods || [];
  }, []);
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

      {matchingUnplacedCount > 0 && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-sm border-hairline border-zinc-200 bg-white px-3 py-2 text-ui-body text-ink-secondary">
          <span>{`${plural(matchingUnplacedCount, "unplaced home", "unplaced homes")} matched`}</span>
          <Button variant="ghost" onClick={() => setTab("unplaced")}>Review</Button>
        </div>
      )}
      <GateCodesTabBody
        tab={tab} found={found}
        listProps={{ words: query, version, onOpen: openNeighborhood }}
        linkTo={(id) => ({ search: withNeighborhood(id)(searchParams).toString() })}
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
      />
      {picking && <NewEntrance onPick={({ id }) => openNeighborhood(id, true)} onClose={() => setPicking(false)} />}
      {openId && <NeighborhoodSheet key={openId} id={openId} adding={addingTo === openId} onClose={() => openNeighborhood("")} onChanged={reload} onMerged={(target) => openNeighborhood(target.id)} />}
    </UiSurface>
    </>
  );
}
