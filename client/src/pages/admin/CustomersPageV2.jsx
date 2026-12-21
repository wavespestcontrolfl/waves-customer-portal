// admin-ui-standard: v1
import { usePhoneListReturn, usePhoneListPosition, PhoneListPreview, PhoneListLoading } from "../../hooks/usePhoneListReturn";
import { useTabReady } from "../../hooks/useMobileTabTiming";
import { usePublishIntelligenceBarPageData } from '../../hooks/useIntelligenceBarPageData';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
// The Customers page: the directory, the open record, and the hidden map and signals views.
// Reads GET /admin/customers (the server searches, filters, sorts and pages); deletes with DELETE /admin/customers/:id.
import { Suspense, useState, useEffect, useRef, useId } from "react";
import { Link, useLocation, useSearchParams, useNavigate, useOutletContext } from "react-router-dom";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { useAdminTableViews } from "../../hooks/useAdminTableViews";
import { useAdminTableScroll } from "../../hooks/useAdminTableScroll";
import { MissingPanelCode, lazyPanel } from "../../components/LazyPanel";
import { isChunkError, trackStaffImport } from "../../lib/staleChunkReload";
import {
  ChevronDown,
  Filter,
  MapPinned,
  Plus,
  Sparkles,
  UserPlus,
  Users,
} from "lucide-react";
import Customer360Workspace from "../../components/admin/Customer360Workspace";
import { CUSTOMER_WORKSPACE_SECTIONS } from "../../components/admin/Customer360Sections";
import CustomerDirectoryTable from "../../components/admin/CustomerDirectoryTable";
import { DISCARD_DRAFT_MESSAGE } from "../../components/admin/CustomerGeocodeReviewPanel";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";

const NewCustomerDialog = lazyPanel(
  () => import("../../components/admin/NewCustomerDialog"),
  { dialog: "New customer" },
);
import useIsMobile from "../../hooks/useIsMobile";
import CustomerHealthFilters from "../../components/admin/CustomerHealthFilters";
import { splitApproximate } from "../../components/admin/DidYouMean";
import {
  Select,
  Button,
  Card,
  CardBody,
  Field,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  SearchInput,
  ActionFeedback,
  buttonStyles,
  useConfirmDialog,
  TableColumnPicker,
  TablePagination,
  TableSavedViews,
  TableToolbar,
  Tabs,
  TabList,
  Tab,
  UiSurface,
  useUiDensity,
  cn,
} from "../../components/ui";
import { adminFetch, isRateLimitError } from "../../utils/admin-fetch";
import { archiveConfirmMessage } from "../../lib/customerArchiveCopy";
import {
  CUSTOMER_SECTIONS,
  CUSTOMER_TABLE_COLUMNS,
  CUSTOMER_TABLE_VIEW_DEFAULTS,
  normalizeCustomerTableViewState,
} from "./customer-table-view-settings";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

const STAGES = [
  { key: "new_lead", label: "New Lead" },
  { key: "contacted", label: "Contacted" },
  { key: "estimate_sent", label: "Est. Sent" },
  { key: "estimate_viewed", label: "Est. Viewed" },
  { key: "follow_up", label: "Follow Up" },
  { key: "negotiating", label: "Negotiating" },
  { key: "won", label: "Won" },
  { key: "active_customer", label: "Active" },
  { key: "at_risk", label: "At Risk" },
  { key: "churned", label: "Churned" },
  { key: "past_customer", label: "Past Customer" },
  { key: "lost", label: "Lost" },
  { key: "dormant", label: "Dormant" },
];

// The Map plots every row matching the directory's current search and
// filters, in 500-row server pages, up to MAP_MAX_PAGES pages. Pages load one
// after another on the caller's AbortController signal; `isCurrent` lets a
// superseded load stop between pages. `fetchPage` runs one list request with
// the caller's signal. If page one fails the whole load fails (Retry card). If
// a later page fails, the pages already read stay on the map with an error
// notice and Retry, never a silently partial map.
const MAP_PAGE_SIZE = 500;
const MAP_MAX_PAGES = 10;

function appendNewRows(rows, seen, incoming) {
  for (const row of incoming) {
    if (row?.id != null && seen.has(row.id)) continue;
    if (row?.id != null) seen.add(row.id);
    rows.push(row);
  }
}

async function fetchMapPages(fetchPage, baseParams, isCurrent) {
  const rows = [];
  const seen = new Set();
  let total = 0;
  let totalPages = 1;
  for (let pageNumber = 1; pageNumber <= Math.min(totalPages, MAP_MAX_PAGES); pageNumber += 1) {
    const params = new URLSearchParams(baseParams);
    params.set("page", String(pageNumber));
    params.set("limit", String(MAP_PAGE_SIZE));
    let data;
    try {
      data = await fetchPage(params);
    } catch (e) {
      // Page one failing, a superseded load or an abort is a whole-load
      // failure (Retry card / silent stop). A later page failing keeps the
      // pages already read and hands the error back for a notice with Retry.
      if (pageNumber === 1 || e?.name === "AbortError" || !isCurrent()) throw e;
      return { customers: rows, total, totalPages, partialError: e };
    }
    if (!isCurrent()) return { customers: [], total: 0, totalPages: 1 };
    appendNewRows(rows, seen, Array.isArray(data) ? data : data?.customers || []);
    total = Number(data?.total) || rows.length;
    totalPages = Math.max(1, Number(data?.totalPages) || 1);
  }
  return { customers: rows, total, totalPages };
}

function loadCustomerPages(isMapLoad, fetchPage, params, isCurrent) {
  return isMapLoad ? fetchMapPages(fetchPage, params, isCurrent) : fetchPage(params);
}

const CUSTOMER_PANEL_LOADERS = {
  CustomerMap: () => import("../../components/admin/CustomerMap"),
  CustomerIntelligenceTab: () => import("../../components/admin/CustomerIntelligenceTab"),
};

function LegacyCustomersPanel({ exportName, props = {} }) {
  const [Component, setComponent] = useState(null);
  const [loadError, setLoadError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const loadPanel = CUSTOMER_PANEL_LOADERS[exportName];
    if (!loadPanel) {
      setLoadError(new Error(`Unknown customer panel: ${exportName}`));
      return undefined;
    }
    // Counted while on its way: Back can open a customer page meanwhile
    // (lib/staleChunkReload.js).
    trackStaffImport(loadPanel)
      .then((mod) => {
        if (!cancelled) setComponent(() => mod[exportName] || mod.default || null);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [exportName]);

  if (loadError) {
    // A deploy removed the V1 code and the tab did not reload: the Reload
    // prompt of every part of a staff page (components/LazyPanel.jsx).
    if (isChunkError(loadError)) return <MissingPanelCode />;
    return (
      <div className="p-6 text-ui-body text-alert-fg">
        Could not load this panel: {loadError.message}
      </div>
    );
  }
  if (!Component) {
    return <div className="p-6 text-ui-body text-ink-tertiary">Loading...</div>;
  }
  return <Component {...props} />;
}

function formatCustomerAddress(address) {
  if (!address) return "";
  if (typeof address === "string")
    return address.replace(/^,\s*|\s*,\s*$/g, "").trim();
  if (typeof address === "object") {
    const cityStateZip = [address.city, address.state, address.zip]
      .filter(Boolean)
      .join(" ");
    return [address.line1, address.line2, cityStateZip]
      .filter(Boolean)
      .join(", ")
      .trim();
  }
  return "";
}

// A search can match one of a customer's other homes. The server then sends
// that home as matchedHomeAddress; show (and map) it instead of the main address.
function directoryAddress(customer) {
  return formatCustomerAddress(customer.matchedHomeAddress || customer.address);
}

function quickAddPresetFromSearchParams(searchParams) {
  const preset = {};
  for (const key of [
    "firstName",
    "lastName",
    "phone",
    "email",
    "address",
    "city",
    "state",
    "zip",
  ]) {
    const value = searchParams.get(key);
    if (value) preset[key] = value;
  }
  return preset;
}

const VIEWS = [
  { key: "directory", label: "Directory", Icon: Users },
  { key: "map", label: "Map", Icon: MapPinned },
  { key: "intelligence", label: "Opportunities", Icon: Sparkles },
];

const ADMIN_ONLY_VIEWS = new Set(["intelligence", "map"]);

// Map and Opportunities stay openable by ?view=map / ?view=intelligence
// bookmarks, but hidden from the visible Customers header (owner 2026-12-01).
const HIDDEN_CUSTOMER_VIEWS = new Set(["map", "intelligence"]);

function CustomersCommandHeader({ view, onViewChange, onAddCustomer, isAdmin, compact }) {
  const density = useUiDensity();
  if (compact) return <h1 className="sr-only">Customers</h1>;
  const views = VIEWS.filter((v) => !HIDDEN_CUSTOMER_VIEWS.has(v.key) && (isAdmin || !ADMIN_ONLY_VIEWS.has(v.key)));
  const activeConfig = VIEWS.find((v) => v.key === view) || views[0];

  return (
    <AdminCommandHeader
      variant={density === 'legacy' ? 'framed' : 'workspace'}
      title="Customers"
      icon={activeConfig.Icon}
      sections={views}
      activeKey={view}
      onSectionChange={onViewChange}
      ariaLabel="Customers section"
      action={
        isAdmin
          ? {
              label: "New customer",
              icon: UserPlus,
              onClick: onAddCustomer,
            }
          : null
      }
    />
  );
}

function PhoneListOptions({ children }) {
  return (
    <details className="customer-list-options">
      <summary className="ui-btn-secondary u-focus-ring">List options <ChevronDown size={16} aria-hidden /></summary>
      <div className="flex flex-wrap items-end gap-2 py-2">{children}</div>
    </details>
  );
}

function PhoneDirectoryControls({
  search, onSearchChange, filterButton, onAdd, onClearFilters, count,
}) {
  return (
    <section aria-label="Customers controls" className="directory-phone-controls">
      {onAdd && (
        <Button onClick={onAdd} className="w-full gap-2">
          <Plus size={16} aria-hidden />
          New customer
        </Button>
      )}
      <div className="flex items-center gap-2">
        <SearchInput className="flex-1" value={search} onChange={(event) => onSearchChange(event.target.value)} />
        {filterButton}
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="u-nums">{count}</span>
        {onClearFilters && <Button variant="primary" onClick={onClearFilters}>Clear filters</Button>}
        {onAdd && <DuplicatesLink />}
      </div>
    </section>
  );
}

// The dashboard names this page only while a pair waits for review. Undo merge has to stay within reach.
function DuplicatesLink() {
  return <Link to="/admin/customers/duplicates" className={buttonStyles({ variant: "ghost", density: "comfortable" })}>Duplicates</Link>;
}

function DirectoryListOptions({
  sortDir, onSortDirChange, visibleColumns, onVisibleColumnsChange,
  savedViewController, onApplySavedView,
}) {
  return (
    <>
      <Field label="Sort" className="w-40">
        <Select
          aria-label="Customers sort"
          value={sortDir}
          onChange={(event) => onSortDirChange(event.target.value)}
        >
          <option value="asc">Name A–Z</option>
          <option value="desc">Name Z–A</option>
        </Select>
      </Field>
      <TableColumnPicker
        label="Customers"
        columns={CUSTOMER_TABLE_COLUMNS}
        visibleColumns={visibleColumns}
        onChange={onVisibleColumnsChange}
      />
      {savedViewController && (
        <TableSavedViews
          label="Customers"
          controller={savedViewController}
          onApply={onApplySavedView}
        />
      )}
    </>
  );
}

function CustomerDirectoryToolbar({
  view, isMobile, compact, count, onAdd,
  search, onSearchChange, activeFilterCount, filtersOpen, onFilter, onReset, onClearFilters,
  ...listOptions
}) {
  if (view !== "directory") return null;
  const filterButton = (
    <Button
      aria-expanded={filtersOpen}
      onClick={onFilter}
      aria-label="Filter customers"
      className="shrink-0 gap-2"
      data-active={activeFilterCount > 0}
    >
      <Filter size={16} strokeWidth={1.75} />
      {compact ? "Filters" : "Filter"}
      {activeFilterCount > 0 && (
        <span className="customer-filter-count u-nums inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-14 font-semibold">
          {activeFilterCount}
        </span>
      )}
    </Button>
  );

  const canReset = Boolean(search.trim()) || activeFilterCount > 0;
  if (compact) {
    return (
      <PhoneDirectoryControls
        search={search}
        onSearchChange={onSearchChange}
        filterButton={filterButton}
        onAdd={onAdd}
        onClearFilters={activeFilterCount > 0 ? onClearFilters : null}
        count={count}
      />
    );
  }
  const options = <DirectoryListOptions {...listOptions} />;
  return (
    <div className="mb-4">
      <TableToolbar
        label="Customers"
        search={search}
        onSearchChange={onSearchChange}
        onReset={onReset}
        canReset={canReset}
      >
        {filterButton}
        {isMobile ? <PhoneListOptions>{options}</PhoneListOptions> : options}
        {onAdd && <DuplicatesLink />}
      </TableToolbar>
    </div>
  );
}

// Views with a real render conditional below — the usage beacon reports
// only these; ?view= is otherwise unvalidated (an unknown value renders no
// panel, so there is no leaf to report).
const CUSTOMER_VIEW_KEYS = new Set([
  "directory",
  "map",
  "intelligence",
]);

const NAME_SORT_KEYS = new Set(["name", "lastName", "firstName"]);
const NUMBER_SORT_KEYS = new Set([
  "leadScore",
  "monthlyRate",
  "lifetimeRevenue",
]);
const SERVER_SORT_KEYS = {
  name: "name",
  lastName: "name",
  firstName: "name",
  lifetimeRevenue: "revenue",
  leadScore: "lead_score",
  monthlyRate: "rate",
  lastContactDate: "last_contact",
};
function customerTableMode(searchParams, { view, isAdmin, isMobile }) {
  const directory = view === "directory";
  return {
    compactDirectory: directory && isMobile && isAdmin,
    savedViewsEnabled: searchParams.get("savedViews") === "1",
    showSections: isAdmin,
    linkedSection: isAdmin ? customerSectionFromLink(searchParams) : null,
  };
}

// A link from an alert names one list by its old filter.
function customerSectionFromLink(params) {
  if (params.get("healthRisk") === "at_risk") return "at_risk";
  return params.get("homeNotes") === "missing" ? "no_house_note" : null;
}

function CustomerSections({ value, onChange }) {
  return (
    <Tabs value={value} onValueChange={onChange} className="mb-3">
      <TabList scrollable aria-label="Customer lists">
        {CUSTOMER_SECTIONS.map(({ key, label }) => <Tab key={key} value={key}>{label}</Tab>)}
      </TabList>
    </Tabs>
  );
}

function customerDirectoryPath(customerId, currentParams) {
  const params = new URLSearchParams();
  if (customerId) params.set("customerId", customerId);
  const savedViews = currentParams.get("savedViews");
  if (savedViews !== null) params.set("savedViews", savedViews);
  const query = params.toString();
  return `/admin/customers${query ? `?${query}` : ""}`;
}

function customerSortValue(customer, key) {
  // First name only; missing names sort last, matching the server reader.
  if (NAME_SORT_KEYS.has(key))
    return (
      String(customer.firstName || "")
        .toLowerCase()
        .trim() || "￿"
    );
  if (NUMBER_SORT_KEYS.has(key)) return customer[key] || 0;
  if (key === "lastContactDate") return customer[key] || "";
  return (customer[key] || "").toString().toLowerCase();
}

function localDirectoryMatches(customers, term) {
  const digits = /^[+()\d. -]+$/.test(term) ? term.replace(/\D/g, "") : "";
  return customers.filter((c) => c.id && !c.approximate && (
    [c.firstName, c.lastName].join(" ").toLowerCase().includes(term)
    || directoryAddress(c).toLowerCase().includes(term)
    || (digits.length >= 3 && String(c.phone || "").replace(/\D/g, "").includes(digits))
  )).slice(0, 5);
}

function DirectoryPreview({ place, customers, search, onOpen }) {
  const term = search.trim().toLowerCase();
  const status = place ? "Updating customers…" : term ? "Searching customers…" : "Loading customers…";
  const matches = !place && term.length >= 2 ? localDirectoryMatches(customers, term) : [];
  if (!matches.length) return (
    <PhoneListPreview place={place} status={status} fallbackName="Customer">
      <PhoneListLoading>{status}</PhoneListLoading>
    </PhoneListPreview>
  );
  // Only IDs from the mounted directory can navigate. Never give a saved
  // tab preview or a pending search access to contact or edit actions.
  return <section aria-label="From this list" aria-busy="true" className="admin-waves-panel px-3 py-2">
    <div role="status" className="text-14 text-ink-secondary py-1">{status}</div>
    {matches.map((c) => (
      <button key={c.id} type="button" onClick={() => onOpen(c.id)}
        className="flex w-full min-h-11 cursor-pointer appearance-none items-center gap-3 rounded-lg border-0 bg-transparent px-1 py-3 text-left u-focus-ring">
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <span className="block text-16 font-medium text-ink-primary">{[c.firstName, c.lastName].join(" ").trim() || c.companyName || "Customer"}</span>
          <span className="block text-14 text-ink-secondary">{directoryAddress(c) || c.phone}</span>
        </span>
        <span className="shrink-0 text-14 font-medium text-[color:var(--waves-ocean)]">View profile</span>
      </button>
    ))}
  </section>;
}

// Suppress previous results on filter, account, sort or view changes.
// The first entry of the directory key is the search string.
function sameDirectory(previous, current) {
  return previous && JSON.stringify(JSON.parse(previous).slice(1)) === JSON.stringify(JSON.parse(current).slice(1));
}

function directoryCounts(exact, suggested, compact, preview, error) {
  const count = (n, label) => `${n} ${label}${n === 1 ? "" : "s"}`;
  const text = suggested > 0 ? `${exact} exact · ${count(suggested, "suggestion")}` : count(exact, "result");
  if (compact) return { toolbar: preview || error ? null : text };
  return { list: <div className="u-nums text-ui-caption text-ink-tertiary text-right mb-3 mt-3">{text}</div> };
}

function CustomerDirectoryView({
  preview, view, compact, count,
  totalCustomers,
  sortBy,
  sortDir,
  handleSort,
  error,
  loadCustomers,
  filteredSorted,
  onOpenCustomerProfile,
  handleDeleteCustomer,
  isAdmin,
  totalPages,
  page,
  setPage,
  pageSize,
  setPageSize,
  visibleColumns,
  loading,
  searchActive,
}) {
  return (
    view === "directory" && (
      <>
        {preview || <>
        {count}
        {/* Rows */}
        {error ? (
          <Card>
            <CardBody className="p-12 text-center">
              <div className="text-14 text-alert-fg mb-2">
                {isRateLimitError(error)
                  ? "Too many requests"
                  : "Failed to load customers"}
              </div>
              <div className="text-ui-body text-ink-tertiary mb-4">
                {isRateLimitError(error)
                  ? "Wait a few seconds and try again."
                  : error?.message || String(error)}
              </div>
              <Button variant="primary" onClick={() => loadCustomers()}>
                Retry
              </Button>
            </CardBody>
          </Card>
        ) : filteredSorted.length === 0 ? (
          <Card>
            {" "}
            <CardBody className="p-12 text-center">
              {" "}
              <div className="text-14 text-ink-primary mb-1">
                No customers found
              </div>{" "}
              <div className="text-ui-body text-ink-tertiary">
                {isAdmin
                  ? "Try adjusting your filters or add a new customer"
                  : "Try adjusting your filters"}
              </div>{" "}
            </CardBody>{" "}
          </Card>
        ) : (
          <CustomerDirectoryTable
            compact={compact}
            customers={filteredSorted.map((customer) => ({
              ...customer,
              address: directoryAddress(customer),
            }))}
            onOpen={onOpenCustomerProfile}
            onDelete={handleDeleteCustomer}
            canEdit={isAdmin}
            sortBy={sortBy}
            sortDir={sortDir}
            onSort={handleSort}
            visibleColumns={visibleColumns}
          />
        )}
        {/* Pagination */}
          <TablePagination
            label="Customers"
            page={page}
            totalPages={totalPages}
            total={totalCustomers}
            pageSize={pageSize}
            disabled={loading}
            itemLabel={searchActive ? "exact matches" : "customers"}
            onPageChange={setPage}
            onPageSizeChange={setPageSize}
          />
        </>}
      </>
    )
  );
}

function CustomerMapView({
  view,
  error,
  loadCustomers,
  customers,
  totalCustomers,
  loading,
  partialError,
  openCustomerProfile,
}) {
  return (
    view === "map" && (
      <div className="mt-4">
        {error ? (
          <Card>
            <CardBody className="p-12 text-center">
              <div className="text-14 text-alert-fg mb-2">
                {isRateLimitError(error)
                  ? "Too many requests"
                  : "Failed to load customers"}
              </div>
              <div className="text-ui-body text-ink-tertiary mb-4">
                {isRateLimitError(error)
                  ? "Wait a few seconds and try again."
                  : error?.message || String(error)}
              </div>
              <Button variant="primary" onClick={() => loadCustomers()}>
                Retry
              </Button>
            </CardBody>
          </Card>
        ) : (
          <>
            {partialError && (
              <div
                role="alert"
                className="mb-3 flex flex-wrap items-center gap-3 rounded-sm border-hairline border-zinc-300 bg-white p-3 text-ui-body text-alert-fg"
              >
                <span>
                  {isRateLimitError(partialError)
                    ? "Too many requests, so some customers did not load."
                    : `Some customers did not load: ${partialError?.message || String(partialError)}`}{" "}
                  Showing {customers.length} of {totalCustomers}.
                </span>
                <Button variant="primary" onClick={() => loadCustomers()}>
                  Retry
                </Button>
              </div>
            )}
            <LegacyCustomersPanel
              exportName="CustomerMap"
              props={{
                customers,
                total: totalCustomers,
                loading,
                onSelect: (c) => openCustomerProfile(c.id),
              }}
            />
          </>
        )}
      </div>
    )
  );
}

function FiltersViewSection({ compact, viewOptions }) {
  const [open, setOpen] = useState(false);
  const sectionId = useId();
  if (!compact) return null;
  return (
    <div className="mt-4 border-t border-hairline border-zinc-200 pt-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={sectionId}
        onClick={() => setOpen((current) => !current)}
        className="customer-filters-view-toggle u-focus-ring flex min-h-11 w-full items-center justify-between gap-2 rounded-sm border-0 bg-transparent px-0 text-left text-14 font-medium text-ink-primary"
      >
        <span>View</span>
        <ChevronDown
          size={16}
          aria-hidden="true"
          className={cn("transition-transform", open && "rotate-180")}
        />
      </button>
      <div id={sectionId} hidden={!open} className="pt-2">
        <div className="directory-phone-options flex flex-wrap items-end gap-2">
          <DirectoryListOptions {...viewOptions} />
        </div>
      </div>
    </div>
  );
}

const VISITED_CHOICES = [["all", "Any"], ["30", "≤ 30 days"], ["90", "≤ 90 days"], ["180", "≤ 180 days"], ["never", "Never"]];
const CARD_CHOICES = [["all", "Any"], ["has", "Has card"], ["none", "No card"]];
const TIER_CHOICES = [["all", "Any"], ["Platinum", "Platinum"], ["Gold", "Gold"], ["Silver", "Silver"], ["Bronze", "Bronze"], ["One-Time", "One-Time"], ["none", "No plan"]];

function FilterChoices({ label, choices, value, onChange }) {
  return (
    <div>
      <div className="mb-2 text-14 font-medium text-ink-secondary">{label}</div>
      <div className="u-mobile-slider flex gap-2 md:flex-wrap" role="group" aria-label={label}>
        {choices.map(([key, name]) => (
          <Button key={key} className="shrink-0" aria-pressed={value === key} onClick={() => onChange(key)}>{name}</Button>
        ))}
      </div>
    </div>
  );
}

function CustomerFiltersDialog({
  showFilters,
  setShowFilters,
  isAdmin,
  healthFilters,
  setHealthFilters,
  filterLastVisited,
  setFilterLastVisited,
  filterCards,
  setFilterCards,
  filterTier,
  setFilterTier,
  onClearFilters,
  compact,
  viewOptions,
}) {
  return (
    <Dialog open={showFilters} onClose={() => setShowFilters(false)}>
      {" "}
      <DialogHeader onClose={() => setShowFilters(false)}>
        {" "}
        <DialogTitle>Filter customers</DialogTitle>{" "}
      </DialogHeader>{" "}
      <DialogBody>
        {isAdmin && (
          <CustomerHealthFilters
            value={healthFilters}
            onChange={setHealthFilters}
          />
        )}
        <div className="grid grid-cols-1 gap-4">
          <FilterChoices label="Last visited" choices={VISITED_CHOICES} value={filterLastVisited} onChange={setFilterLastVisited} />
          {/* Cards on file reads a field the server withholds from a technician: it would count as active and change nothing. */}
          {isAdmin && <FilterChoices label="Cards on file" choices={CARD_CHOICES} value={filterCards} onChange={setFilterCards} />}
          <FilterChoices label="Tier" choices={TIER_CHOICES} value={filterTier} onChange={setFilterTier} />
        </div>
        <FiltersViewSection compact={compact} viewOptions={viewOptions} />
      </DialogBody>{" "}
      <DialogFooter className="max-md:portrait:pb-[140px]">
        {" "}
        <Button variant="primary" onClick={onClearFilters}>
          Clear all
        </Button>{" "}
        <Button variant="primary" onClick={() => setShowFilters(false)}>
          Done
        </Button>{" "}
      </DialogFooter>{" "}
    </Dialog>
  );
}

// Page controllers stay above these presentations so filters, pagination, and
// editor drafts survive opening a workspace or switching the selected record.
function CustomersWorkspacePage({
  selectedId,
  onSelect,
  onClose,
  onCustomerMutation,
  onDraftActiveChange,
  initialTab,
  tabKey,
  children,
  overlays,
}) {
  return (
    <UiSurface density="comfortable" className={selectedId ? "c360-workspace-page" : "c360-directory-page"}>
      {selectedId ? (
        <Customer360Workspace
          key={`${selectedId}:${tabKey}`}
          initialTab={initialTab}
          selectedId={selectedId}
          onSelect={onSelect}
          onClose={onClose}
          onCustomerMutation={onCustomerMutation}
          onDraftActiveChange={onDraftActiveChange}
        />
      ) : (
        children
      )}
      {overlays}
    </UiSurface>
  );
}

const CUSTOMER_OVERVIEW_ROUTE = { initialTab: "overview", tabKey: "overview" };
const RECORD_TAB_KEYS = new Set(CUSTOMER_WORKSPACE_SECTIONS.map((section) => section.key));

// What the URL opens. Every other param only changes what shows inside.
function customerRouteSignature(searchParams, isAdmin) {
  const rawView = searchParams.get("view");
  const view = new Map([
    ["health", "directory"],
    ["pipeline", "directory"],
    ["intelligence", isAdmin ? "intelligence" : "directory"],
    ["map", isAdmin ? "map" : "directory"],
  ]).get(rawView) || rawView || "directory";
  return {
    view,
    customerId: searchParams.get("customerId") || null,
    // ?tab=<record tab> opens the record on that tab. The profile is keyed on
    // tabKey, which is location.key while a tab link is in the URL: every
    // navigation to, from, or between tab links remounts it on the linked tab.
    tab: RECORD_TAB_KEYS.has(searchParams.get("tab")) ? searchParams.get("tab") : null,
  };
}

function useDirectoryState(options, {
  outlet, savedList, tableState, query, settledQuery, view, loading, customers, onOpen,
  isMobile, loadCustomers, page, loadAbortRef, loadSeqRef,
}) {
  // Start the first Directory read next tick. StrictMode can cancel the
  // throwaway mount, and search and filter edits still share one debounce.
  useEffect(() => {
    const t = setTimeout(() => {
      // Restored Directory state owns its first requested page. Non-directory
      // views keep their existing single-batch page-one contract.
      loadCustomers(view === "directory" ? page : 1);
    }, view === "directory" && loadSeqRef.current === 0 ? 0 : isMobile && view === "directory" ? 100 : 300);
    return () => {
      clearTimeout(t);
      // Invalidate the old result as soon as the query changes, including
      // the interval before the replacement request starts.
      if (loadAbortRef.current) {
        loadSeqRef.current += 1;
        loadAbortRef.current.abort();
      }
    };
  }, [query]);

  const pending = isMobile && options.active && settledQuery !== query;
  const ready = !pending && options.ready;
  useTabReady("customers", options.active, ready);
  useAdminTableScroll({ ...options, ready });
  const place = savedList?.options.query === query ? savedList : null;
  usePhoneListPosition(outlet, "customers", place, options.active && ready, { query, tableState });
  return {
    initialLoad: !pending && loading,
    preview: pending && <DirectoryPreview place={place} onOpen={onOpen}
      customers={sameDirectory(settledQuery, query) ? customers : []} search={tableState.search} />,
  };
}

// The list (section) is not a filter: a reset leaves it, and the link that opened it, alone.
const NO_FILTERS = { healthFilters: {}, filterTier: "all", filterLastVisited: "all", filterCards: "all", page: 1, scrollTop: 0 };

function clearCustomerDirectoryFilters(setTableState, clearSearch = false) {
  setTableState((current) => ({ ...current, ...NO_FILTERS, search: clearSearch ? "" : current.search }));
}

// An alert counts its whole list: no earlier search or filter may hide one of those customers.
const openLinkedList = (state, section) => ({ ...state, ...NO_FILTERS, search: "", section });

function withoutFilterLinks(current) {
  const next = new URLSearchParams(current);
  next.delete("healthRisk");
  next.delete("homeNotes");
  return next;
}

export default function CustomersPageV2() {
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const location = useLocation();
  const isAdmin = useIsStaffAdmin();
  const [customers, setCustomers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [settledQuery, setSettledQuery] = useState(null);
  const [error, setError] = useState(null);
  // Map only: a page after the first failed; the rows read so far stay shown.
  const [mapPartialError, setMapPartialError] = useState(null);
  const [searchParams, setSearchParams] = useSearchParams();
  // Default is Directory on both mobile and desktop (list-first).
  // Explicit ?view=… URLs win — deep-links still work.
  const customerRoute = customerRouteSignature(searchParams, isAdmin);
  const { view, customerId: selected360Id } = customerRoute;

  // Usage beacon for the view that actually RENDERS. `view` is taken from
  // the URL unvalidated, and an unknown value matches none of the render
  // conditionals — real views report their leaf; an unknown view reports
  // the authoritative TAB-LESS beacon ('') so the page view still counts
  // while the raw ?view=garbage beacon is superseded instead of flushing
  // a leaf nobody saw (Codex #2961 r17/r18).
  // searchParams is a dep so a query-only hop between two INVALID views
  // (?view=garbage → ?view=typo) re-asserts the tab-less beacon even
  // though the rendered leaf ('') did not change — without it, the raw
  // 'typo' beacon outlives the suppression marker and flushes
  // (Codex #2961 r21). location.pathname, not a hardcoded string: this
  // component also renders at /admin/customers/new (App.jsx), and
  // suppression requires the authoritative beacon to match the layout
  // beacon's page key AND path (Codex #2961 r22).
  useRenderedTabBeacon(
    location.pathname,
    CUSTOMER_VIEW_KEYS.has(view) ? view : "",
    [searchParams],
  );
  const isNewCustomerRoute = location.pathname === "/admin/customers/new";
  const [showAddModal, setShowAddModal] = useState(isNewCustomerRoute);
  const [quickAddPreset, setQuickAddPreset] = useState(() =>
    isNewCustomerRoute ? quickAddPresetFromSearchParams(searchParams) : null,
  );
  const [showFilters, setShowFilters] = useState(false);
  const [confirm, confirmDialog] = useConfirmDialog();
  const [actionError, setActionError] = useState("");
  const [savedViewApplication, setSavedViewApplication] = useState(0);
  const {
    compactDirectory,
    savedViewsEnabled,
    showSections,
    linkedSection,
  } = customerTableMode(searchParams, { ...customerRoute, isMobile, isAdmin });
  const directoryActive = view === "directory" && !selected360Id && !isNewCustomerRoute;
  const context = useOutletContext();
  const outlet = location.search ? null : context;
  const savedList = usePhoneListReturn(outlet, "customers", directoryActive);
  const customerProfileRoute = customerRoute.tab
    ? { initialTab: customerRoute.tab, tabKey: location.key }
    : CUSTOMER_OVERVIEW_ROUTE;
  const savedViewController = useAdminTableViews({
    tableId: "customers",
    enabled: savedViewsEnabled,
    defaults: CUSTOMER_TABLE_VIEW_DEFAULTS,
    normalize: normalizeCustomerTableViewState,
    initialState: (loaded) => {
      const next = savedList?.options.tableState ?? loaded;
      return linkedSection ? openLinkedList(next, linkedSection) : next;
    },
  });
  const { state: tableState, setState: setTableState } = savedViewController;
  const {
    search,
    section,
    filterTier,
    healthFilters,
    sortBy,
    sortDir,
    filterLastVisited,
    filterCards,
    page,
    pageSize: selectedPageSize,
    visibleColumns,
  } = tableState;
  const setTableField = (field, value, { resetPage = true } = {}) => {
    setTableState((current) => ({
      ...current,
      [field]: typeof value === "function" ? value(current[field]) : value,
      ...(resetPage ? { page: 1, scrollTop: 0 } : {}),
    }));
  };
  const setSearch = (value) => setTableField("search", value);
  const setFilterTier = (value) => setTableField("filterTier", value);
  const setHealthFilters = (value) => setTableField("healthFilters", value);
  const setFilterLastVisited = (value) => setTableField("filterLastVisited", value);
  const setFilterCards = (value) => setTableField("filterCards", value);
  // Staff's own choice drops the link that opened a list, so the list they chose stays.
  const leaveLinkedList = () => {
    if (!linkedSection) return;
    linkedSectionRef.current = null;
    setSearchParams(withoutFilterLinks, { replace: true });
  };
  const chooseSection = (key) => {
    setTableField("section", key);
    leaveLinkedList();
  };
  const setVisibleColumns = (value) => setTableField("visibleColumns", value, { resetPage: false });
  const setPage = (value) => setTableState((current) => ({
    ...current,
    page: typeof value === "function" ? value(current.page) : value,
    scrollTop: 0,
  }));
  const setSelectedPageSize = (value) => setTableField("pageSize", value);
  usePublishIntelligenceBarPageData({ customer_id: selected360Id });
  const pageSize = view === "directory" ? selectedPageSize : MAP_PAGE_SIZE;
  const [totalCustomers, setTotalCustomers] = useState(0);
  const [approximateCount, setApproximateCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef(null);

  const selectCustomer = (id, { replace = false } = {}) => {
    const nextId = id ? String(id) : null;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("tab");
        if (nextId) next.set("customerId", nextId);
        else next.delete("customerId");
        return next;
      },
      { replace },
    );
  };

  const changeView = (nextView) => {
    const nextParams = new URLSearchParams(searchParams);
    if (nextView === "directory") nextParams.delete("view");
    else nextParams.set("view", nextView);
    setSearchParams(nextParams);
  };

  // A refetch must never unmount the search field, even after zero results.
  const hasLoadedRef = useRef(false);

  const openAddCustomer = () => setShowAddModal(true);

  // The New customer form calls onCreated, then onClose. On the /admin/customers/new deep-link route the
  // close handler must not clobber the just-created profile's URL, so the
  // created ID rides a ref for closeAddCustomer to preserve.
  const createdCustomerIdRef = useRef(null);
  // Transient notice after an admin-confirmed attach: names the account the
  // new profile landed on so the attach is never silent.
  const [attachNotice, setAttachNotice] = useState(null);
  const attachNoticeTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(attachNoticeTimerRef.current), []);
  const handleQuickAddCreated = (customer) => {
    loadCustomers();
    if (customer?.attachedToExistingAccount) {
      setAttachNotice(
        customer.existingCustomerName
          ? `Added as an additional property on ${customer.existingCustomerName}'s account`
          : "Added as an additional property on an existing customer's account",
      );
      clearTimeout(attachNoticeTimerRef.current);
      attachNoticeTimerRef.current = setTimeout(
        () => setAttachNotice(null),
        6000,
      );
    }
    if (customer?.id) {
      createdCustomerIdRef.current = String(customer.id);
      selectCustomer(customer.id);
    }
  };

  const closeAddCustomer = () => {
    const createdId = createdCustomerIdRef.current;
    createdCustomerIdRef.current = null;
    setShowAddModal(false);
    setQuickAddPreset(null);
    if (isNewCustomerRoute) {
      // Leave the /new route, but keep the just-created customer's profile
      // open (mobile call-log quick-add lands on Customer 360, not the
      // bare directory). Cancelling without creating still goes to the
      // directory.
      navigate(
        customerDirectoryPath(createdId, searchParams),
        { replace: true },
      );
    }
  };

  // An address correction in the open record that is not saved yet.
  const [recordDraft, setRecordDraft] = useState(false);
  useUnsavedLeaveGuard(recordDraft, DISCARD_DRAFT_MESSAGE);

  function loadCustomers(requestedPage) {
    const pg = view === "directory" ? (requestedPage ?? page) : 1;
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    if (loadAbortRef.current) loadAbortRef.current.abort();
    const ctrl = new AbortController();
    loadAbortRef.current = ctrl;
    setLoading(true);
    setError(null);
    setMapPartialError(null);
    const params = new URLSearchParams();
    if (search.trim()) params.set("search", search.trim());
    if (filterTier !== "all") params.set("tier", filterTier);
    if (filterCards !== "all") params.set("cards", filterCards);
    if (filterLastVisited !== "all")
      params.set("lastVisited", filterLastVisited);
    if (isAdmin) {
      // "gold", "owes" or "no card" in the search finds those customers, not only a name.
      params.set("searchStatus", "1");
      if (section !== "all") params.set("section", section);
      for (const [key, value] of Object.entries(healthFilters)) {
        if (value !== "") params.set(key, value);
      }
    }
    params.set("sort", SERVER_SORT_KEYS[sortBy] || "name");
    params.set("order", sortDir);
    params.set("page", String(pg));
    // The Directory uses the selected size, the Map the server's most (500).
    params.set("limit", String(pageSize));
    const isMapLoad = view === "map";
    // Ask for "Did you mean" rows: this page marks them (server gate decides).
    // The Map plots only rows that match, so it never asks for suggestions.
    if (!isMapLoad) params.set("suggest", "1");
    // One list request on this load's signal; the Map calls it once per page.
    const request = loadCustomerPages(
      isMapLoad,
      (params) =>
        adminFetch(`/admin/customers?${params.toString()}`, { signal: ctrl.signal }),
      params,
      () => seq === loadSeqRef.current,
    );
    request
      .then((data) => {
        if (seq !== loadSeqRef.current) return;
        const responseTotalPages = Math.max(1, Number(data?.totalPages) || 1);
        if (pg > responseTotalPages) {
          setPage(responseTotalPages);
          return;
        }
        setSettledQuery(customerQueryKey);
        hasLoadedRef.current = true;
        setCustomers(Array.isArray(data) ? data : data.customers || []);
        setMapPartialError(data.partialError || null);
        setTotalCustomers(data.total || 0);
        setApproximateCount(Number(data.approximateCount) || 0);
        setTotalPages(responseTotalPages);
        setLoading(false);
      })
      .catch((e) => {
        if (e.name === "AbortError" || seq !== loadSeqRef.current) return;
        // Never leave rows from the previous query visible under the new
        // search/filter state: operators could otherwise open the wrong account.
        setCustomers([]);
        setTotalCustomers(0);
        setApproximateCount(0);
        setTotalPages(1);
        setSettledQuery(customerQueryKey);
        setError(e);
        setLoading(false);
      });
  }

  useEffect(
    () => () => {
      if (loadAbortRef.current) loadAbortRef.current.abort();
    },
    [],
  );

  // A link opens its list on entry (initialState above) and on a later history move. A history move from the
  // link to the bare page shows all again; leaveLinkedList does not.
  const linkedSectionRef = useRef(linkedSection);
  useEffect(() => {
    const previous = linkedSectionRef.current;
    linkedSectionRef.current = linkedSection;
    if (linkedSection === previous) return;
    if (linkedSection) setTableState((current) => openLinkedList(current, linkedSection));
    else setTableField("section", "all");
  }, [linkedSection]);

  // The shared controller normalizes every write into fresh object/array
  // identities. Only request-bearing values belong in this stable key, so a
  // scroll or column write cannot refetch or reset pagination.
  const customerQueryKey = JSON.stringify([
    search,
    section,
    filterTier,
    filterCards,
    filterLastVisited,
    healthFilters.healthGrade,
    healthFilters.healthRisk,
    healthFilters.minHealthScore,
    healthFilters.maxHealthScore,
    healthFilters.minChurnProbability,
    healthFilters.retention,
    sortBy,
    sortDir,
    pageSize,
    page,
    view,
    savedViewController.storageKey,
    savedViewApplication,
  ]);

  const handleSort = (key, direction) => {
    setTableState((current) => ({
      ...current,
      sortBy: key,
      sortDir: direction ?? (current.sortBy === key && current.sortDir === "asc" ? "desc" : "asc"),
      page: 1,
      scrollTop: 0,
    }));
  };

  const directory = useDirectoryState({
    enabled: savedViewController.available,
    active: directoryActive,
    ready: !loading && !error,
    scope: savedViewController.storageKey,
    scrollTop: tableState.scrollTop,
    onScroll: (value) => setTableState((current) => ({ ...current, scrollTop: value })),
    resetKey: JSON.stringify([customerQueryKey, page]),
  }, {
    outlet, savedList, tableState, query: customerQueryKey, view, customers, onOpen: selectCustomer,
    isMobile, settledQuery, loadCustomers, page, loadAbortRef, loadSeqRef,
    loading: loading && !hasLoadedRef.current,
  });

  const counts = directoryCounts(totalCustomers, approximateCount, compactDirectory, directory.preview, error);

  const handleDeleteCustomer = async (customerId, customerName) => {
    if (!(await confirm(archiveConfirmMessage(customerName), { title: "Delete customer", confirmLabel: "Delete customer" }))) return;
    setActionError("");
    try {
      const r = await fetch(`${API_BASE}/admin/customers/${customerId}`, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
        },
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        throw new Error(err.message || err.error || `HTTP ${r.status}`);
      }
      loadCustomers();
    } catch (e) {
      setActionError(`Delete failed: ${e.message}`);
    }
  };

  // Search-name ordering is relevance-ranked before the server applies its
  // limit, so keep that order intact. Local sorting here used to turn an exact
  // match back into ordinary alphabetical order within each returned page.
  // Sound-alike rows ("Did you mean", flagged approximate by the server) keep
  // their relevance order and always stay after the exact rows.
  const { exact: exactCustomers, approximate: approximateCustomers } = splitApproximate(customers);
  const sortedExact = search.trim() && NAME_SORT_KEYS.has(sortBy)
    ? [...exactCustomers]
    : [...exactCustomers].sort((a, b) => {
        const aVal = customerSortValue(a, sortBy);
        const bVal = customerSortValue(b, sortBy);
        const direction = sortDir === "asc" ? 1 : -1;
        if (aVal < bVal) return -direction;
        if (aVal > bVal) return direction;
        return 0;
      });
  const sorted = [...sortedExact, ...approximateCustomers];

  // The server applies every filter (balance, cards, last visited) before it
  // counts and pages, so the sorted page is exactly what the count describes.
  const filteredSorted = sorted;

  if (directory.initialLoad) {
    return (
      <div className="p-16 text-center text-ui-body text-ink-secondary">
        Loading customers…
      </div>
    );
  }

  const activeFilterCount =
    [filterTier, filterLastVisited].filter((value) => value !== "all").length +
    (isAdmin
      ? Number(filterCards !== "all") +
        Object.values(healthFilters).filter((value) => value !== "").length
      : 0);

  const resetTableFilters = () => clearCustomerDirectoryFilters(setTableState, true);
  const clearDirectoryFilters = () => clearCustomerDirectoryFilters(setTableState);
  const applySavedView = async (id) => {
    const applied = await savedViewController.applyView(id);
    if (!applied) return null;
    setSavedViewApplication((current) => current + 1);
    leaveLinkedList();
    return applied;
  };

  const directoryOptions = {
    sortDir,
    onSortDirChange: (direction) => handleSort("lastName", direction),
    visibleColumns,
    onVisibleColumnsChange: setVisibleColumns,
    savedViewController,
    onApplySavedView: applySavedView,
  };

  return (
    <CustomersWorkspacePage
      selectedId={selected360Id}
      // The open record asks about its own draft before it calls either of these.
      onSelect={selectCustomer}
      onClose={() => selectCustomer(null, { replace: true })}
      onCustomerMutation={() => loadCustomers()}
      onDraftActiveChange={setRecordDraft}
      initialTab={customerProfileRoute.initialTab}
      tabKey={customerProfileRoute.tabKey}
      overlays={
        <>
          {confirmDialog}
          {/* Filters dialog */}
          <CustomerFiltersDialog
            showFilters={showFilters}
            setShowFilters={setShowFilters}
            isAdmin={isAdmin}
            healthFilters={healthFilters}
            setHealthFilters={setHealthFilters}
            filterLastVisited={filterLastVisited}
            setFilterLastVisited={setFilterLastVisited}
            filterCards={filterCards}
            setFilterCards={setFilterCards}
            filterTier={filterTier}
            setFilterTier={setFilterTier}
            onClearFilters={clearDirectoryFilters}
            compact={compactDirectory}
            viewOptions={directoryOptions}
          />

          {showAddModal && (
            <Suspense fallback={null}>
              <NewCustomerDialog
                onClose={closeAddCustomer}
                onCreated={handleQuickAddCreated}
                initialValues={quickAddPreset}
                stages={STAGES}
              />
            </Suspense>
          )}
          {attachNotice && (
            <div
              role="status"
              className="admin-waves-panel fixed left-1/2 z-[130] w-max max-w-[calc(100vw-32px)] -translate-x-1/2 px-4 py-3 text-14 text-ink-primary" style={{ bottom: "var(--admin-float-bottom, 16px)" }}
            >
              {attachNotice}
            </div>
          )}
        </>
      }
    >
      {/* ======================= HEADER ======================= */}
      <CustomersCommandHeader
        compact={compactDirectory}
        view={view}
        onViewChange={changeView}
        onAddCustomer={openAddCustomer}
        isAdmin={isAdmin}
      />
      <CustomerDirectoryToolbar
        view={view}
        compact={compactDirectory}
        onAdd={isAdmin ? openAddCustomer : null}
        count={counts.toolbar}
        isMobile={isMobile}
        search={search}
        onSearchChange={setSearch}
        activeFilterCount={activeFilterCount}
        filtersOpen={showFilters}
        onFilter={() => setShowFilters(true)}
        {...directoryOptions}
        onReset={resetTableFilters}
        onClearFilters={clearDirectoryFilters}
      />
      {actionError && <ActionFeedback error className="mb-3">{actionError}</ActionFeedback>}
      {showSections && <CustomerSections value={section} onChange={chooseSection} />}

      {/* ======================= DIRECTORY ======================= */}
      <CustomerDirectoryView
        compact={compactDirectory}
        count={counts.list}
        preview={directory.preview}
        view={view}
        totalCustomers={totalCustomers}
        sortBy={sortBy}
        sortDir={sortDir}
        handleSort={handleSort}
        error={error}
        loadCustomers={loadCustomers}
        filteredSorted={filteredSorted}
        onOpenCustomerProfile={selectCustomer}
        handleDeleteCustomer={handleDeleteCustomer}
        isAdmin={isAdmin}
        totalPages={totalPages}
        page={page}
        setPage={setPage}
        pageSize={pageSize}
        setPageSize={setSelectedPageSize}
        visibleColumns={visibleColumns}
        loading={loading}
        searchActive={Boolean(search.trim())}
      />

      {/* ======================= MAP ======================= */}
      <CustomerMapView
        view={view}
        error={error}
        loadCustomers={loadCustomers}
        customers={customers}
        totalCustomers={totalCustomers}
        loading={loading}
        partialError={mapPartialError}
        openCustomerProfile={selectCustomer}
      />

      {/* ======================= AI ADVISOR ======================= */}
      {view === "intelligence" && (
        <div className="mt-4">
          {" "}
          <LegacyCustomersPanel exportName="CustomerIntelligenceTab" />{" "}
        </div>
      )}
    </CustomersWorkspacePage>
  );
}
