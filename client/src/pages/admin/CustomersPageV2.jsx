// admin-ui-standard: v1
import { HoldUntilFresh, useKeepLastList, usePhoneListReturn, usePhoneListPosition, PhoneListLoading } from "../../hooks/usePhoneListReturn";
import { readLastList, warmLastList } from "../../lib/adminReadCache";
import { useTabReady } from "../../hooks/useMobileTabTiming";
import { usePublishIntelligenceBarPageData } from '../../hooks/useIntelligenceBarPageData';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
import { isAdminLogin } from '../../lib/adminAuth';
// The Customers page: the directory, the open record, and the hidden map and signals views.
// Reads GET /admin/customers (the server searches, filters, sorts and pages); deletes with DELETE /admin/customers/:id.
import { Suspense, useState, useEffect, useRef } from "react";
import { Link, useLocation, useSearchParams, useNavigate, useOutletContext } from "react-router-dom";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { useAdminTableViews } from "../../hooks/useAdminTableViews";
import { useAdminTableScroll } from "../../hooks/useAdminTableScroll";
import { lazyPanel } from "../../components/LazyPanel";
import {
  UserPlus,
  Users,
} from "lucide-react";
import Customer360Workspace from "../../components/admin/Customer360Workspace";
import { CUSTOMER_WORKSPACE_SECTIONS } from "../../components/admin/Customer360Sections";
import CustomerDirectoryTable from "../../components/admin/CustomerDirectoryTable";
import { DISCARD_DRAFT_MESSAGE } from "../../components/admin/CustomerGeocodeReviewPanel";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import ChartsTab from "../../components/dashboard/ChartsTab";
import { customerSlides } from "./customer-slides";
import PageSwipe from "../../components/admin/PageSwipe";

const NewCustomerDialog = lazyPanel(
  () => import("../../components/admin/NewCustomerDialog"),
  { dialog: "New customer" },
);
const EmailToDialog = lazyPanel(
  () => import("./email/useEmailTo").then((module) => ({ default: module.EmailToDialog })),
  { dialog: "New email" },
);
import useIsMobile from "../../hooks/useIsMobile";
import { splitApproximate } from "../../components/admin/DidYouMean";
import {
  Select,
  Button,
  Card,
  CardBody,
  Field,
  SearchInput,
  buttonStyles,
  TableColumnPicker,
  TablePagination,
  TableToolbar,
  Tabs,
  TabList,
  Tab,
  UiSurface,
  useUiDensity,
} from "../../components/ui";
import { adminFetch, isRateLimitError } from "../../utils/admin-fetch";
import {
  ALL_CUSTOMER_TABLE_COLUMNS,
  CUSTOMER_SECTIONS,
  CUSTOMER_TABLE_COLUMNS,
  CUSTOMER_TABLE_VIEW_DEFAULTS,
  normalizeCustomerTableViewState,
} from "./customer-table-view-settings";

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

function CustomersCommandHeader({ onAddCustomer, isAdmin, compact }) {
  const density = useUiDensity();
  if (compact) return <h1 className="sr-only">Customers</h1>;

  return (
    <AdminCommandHeader
      variant={density === 'legacy' ? 'framed' : 'workspace'}
      title="Customers"
      icon={Users}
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

function PhoneDirectoryControls({
  search, onSearchChange, onAdd, count,
}) {
  return (
    <section aria-label="Customers controls" className="directory-phone-controls">
      {onAdd && (
        <div className="grid grid-cols-2 gap-2">
          <Button onClick={onAdd} aria-label="New customer">New</Button>
          <DuplicatesLink variant="primary" />
        </div>
      )}
      <SearchInput value={search} onChange={(event) => onSearchChange(event.target.value)} />
      {search.trim() && count && <span className="u-nums">{count}</span>}
    </section>
  );
}

// The dashboard names this page only while a pair waits for review. Undo merge has to stay within reach.
function DuplicatesLink({ variant = "ghost" }) {
  return <Link to="/admin/customers/duplicates" className={buttonStyles({ variant, density: "comfortable" })}>Duplicates</Link>;
}

function DirectoryListOptions({
  sortDir, onSortDirChange, visibleColumns, onVisibleColumnsChange,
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
    </>
  );
}

function CustomerDirectoryToolbar({
  view, compact, count, onAdd, search, onSearchChange,
  ...listOptions
}) {
  if (view !== "directory") return null;
  if (compact) {
    return (
      <PhoneDirectoryControls
        search={search}
        onSearchChange={onSearchChange}
        onAdd={onAdd}
        count={count}
      />
    );
  }
  return (
    <div className="mb-4">
      <TableToolbar
        label="Customers"
        search={search}
        onSearchChange={onSearchChange}
        onReset={() => onSearchChange("")}
        canReset={Boolean(search.trim())}
      >
        <DirectoryListOptions {...listOptions} />
        {onAdd && <DuplicatesLink />}
      </TableToolbar>
    </div>
  );
}

// Views with a real render conditional below — the usage beacon reports
// only these; ?view= is otherwise unvalidated (an unknown value renders no
// panel, so there is no leaf to report).
const CUSTOMER_VIEW_KEYS = new Set(["directory"]);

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
    compactDirectory: directory && isMobile,
    showSections: isAdmin,
    linkedSection: isAdmin ? customerSectionFromLink(searchParams) : null,
  };
}

// The churn alert links to its list by the old filter.
function customerSectionFromLink(params) {
  return params.get("healthRisk") === "at_risk" ? "at_risk" : null;
}

// The charts are no list, so the table never saves them as its section.
const CUSTOMER_TABS = [...CUSTOMER_SECTIONS, { key: "dashboard", label: "Dashboard" }];
const CUSTOMER_TAB_KEYS = CUSTOMER_TABS.map(({ key }) => key);
// The list stays read behind the charts. `pick` answers whether the tab picked is the charts.
function useChartsTab(section) {
  const [open, setOpen] = useState(false);
  const pick = (key) => {
    setOpen(key === "dashboard");
    return key === "dashboard";
  };
  return { tab: open ? "dashboard" : section, pick, close: () => setOpen(false) };
}

function CustomerSections({ value, onChange }) {
  return (
    <Tabs value={value} onValueChange={onChange} className="mb-3">
      <TabList scrollable className="max-md:justify-center" aria-label="Customer lists">
        {CUSTOMER_TABS.map(({ key, label }) => <Tab key={key} value={key}>{label}</Tab>)}
      </TabList>
    </Tabs>
  );
}

function customerDirectoryPath(customerId) {
  const params = new URLSearchParams();
  if (customerId) params.set("customerId", customerId);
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

function DirectoryPreview({ customers, search, onOpen }) {
  const term = search.trim().toLowerCase();
  const status = term ? "Searching customers…" : "Loading customers…";
  const matches = term.length >= 2 ? localDirectoryMatches(customers, term) : [];
  if (!matches.length) return <PhoneListLoading>{status}</PhoneListLoading>;
  // Only IDs from the mounted directory can navigate. Never give a pending
  // search access to contact or edit actions.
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

const EMPTY_LIST = { customers: [], totalCustomers: 0, approximateCount: 0, totalPages: 1 };

function customerListOf(data) {
  return {
    customers: Array.isArray(data) ? data : data.customers || [],
    totalCustomers: data.total || 0,
    approximateCount: Number(data.approximateCount) || 0,
    totalPages: Math.max(1, Number(data?.totalPages) || 1),
  };
}

function customerListPath({ search, section, sortBy, sortDir, page, pageSize }, isAdmin) {
  const params = new URLSearchParams();
  if (search.trim()) params.set("search", search.trim());
  if (isAdmin) {
    // "gold", "owes" or "no card" in the search finds those customers, not only a name.
    params.set("searchStatus", "1");
    if (section !== "all") params.set("section", section);
  }
  params.set("sort", SERVER_SORT_KEYS[sortBy] || "name");
  params.set("order", sortDir);
  params.set("page", String(page));
  params.set("limit", String(pageSize));
  // Ask for "Did you mean" rows: this page marks them (server gate decides).
  params.set("suggest", "1");
  return `/admin/customers?${params.toString()}`;
}

const lastListKey = (query) => `customers:${query}`;
const customerQueryOf = ({ search, section, sortBy, sortDir, pageSize, page }, view) =>
  JSON.stringify([search, section, sortBy, sortDir, pageSize, page, view]);

// Opening Customers shows the first page, so it loads before the tab is tapped.
export function warmTab() {
  const list = { ...CUSTOMER_TABLE_VIEW_DEFAULTS, ...PHONE_TABLE };
  return warmLastList(lastListKey(customerQueryOf(list, "directory")),
    () => adminFetch(customerListPath(list, isAdminLogin())).then(customerListOf));
}

function directoryCounts({ totalCustomers: exact, approximateCount: suggested }, compact, preview, error) {
  const count = (n, label) => `${n} ${label}${n === 1 ? "" : "s"}`;
  const text = suggested > 0 ? `${exact} exact · ${count(suggested, "suggestion")}` : count(exact, "result");
  if (compact) return { toolbar: preview || error ? null : text };
  return { list: <div className="u-nums text-ui-caption text-ink-tertiary text-right mb-3 mt-3">{text}</div> };
}

function CustomerDirectoryView({
  tab, preview, held, view, compact, count,
  totalCustomers,
  sortBy,
  sortDir,
  handleSort,
  error,
  loadCustomers,
  filteredSorted,
  onOpenCustomerProfile,
  onEmail,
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
  if (tab === "dashboard") return <ChartsTab path="/admin/customers/charts" usual="6m" slides={customerSlides} />;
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
            <CardBody className="p-12 text-center">
              <div className="text-14 text-ink-primary mb-1">
                No customers found
              </div>{" "}
              <div className="text-ui-body text-ink-tertiary">
                {isAdmin
                  ? "Try another search or list, or add a new customer"
                  : "Try another search"}
              </div>{" "}
            </CardBody>{" "}
          </Card>
        ) : (
          <HoldUntilFresh held={held}><CustomerDirectoryTable
            compact={compact}
            customers={filteredSorted.map((customer) => ({
              ...customer,
              address: directoryAddress(customer),
            }))}
            onOpen={onOpenCustomerProfile}
            onEmail={onEmail}
            canEdit={isAdmin}
            sortBy={sortBy}
            sortDir={sortDir}
            onSort={handleSort}
            visibleColumns={visibleColumns}
          /></HoldUntilFresh>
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

// Page controllers stay above these presentations so search, pagination, and
// editor drafts survive opening a workspace or switching the selected record.
function CustomersWorkspacePage({
  selectedId,
  swipe,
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
    <PageSwipe {...swipe} disabled={swipe.disabled || Boolean(selectedId)} sections={CUSTOMER_TAB_KEYS} className={selectedId ? "h-full" : "min-h-[calc(100%-5rem)]"}>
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
    </PageSwipe>
  );
}

const CUSTOMER_OVERVIEW_ROUTE = { initialTab: "overview", tabKey: "overview" };
const RECORD_TAB_KEYS = new Set(CUSTOMER_WORKSPACE_SECTIONS.map((section) => section.key));

// What the URL opens. Every other param only changes what shows inside.
function customerRouteSignature(searchParams) {
  const rawView = searchParams.get("view");
  const view = new Map([
    ["health", "directory"],
    ["pipeline", "directory"],
    ["intelligence", "directory"],
    ["map", "directory"],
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
  outlet, savedList, tableState, query, settledQuery, view, loading, list, onOpen,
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
  useKeepLastList(lastListKey(query), list, options.active && ready);
  const last = pending ? readLastList(lastListKey(query)) : null;
  usePhoneListPosition(outlet, "customers", place, options.active && (ready || Boolean(last)), { query, tableState });
  return {
    initialLoad: !pending && loading,
    held: Boolean(last),
    list: last || list,
    preview: pending && !last && <DirectoryPreview onOpen={onOpen}
      customers={sameDirectory(settledQuery, query) ? list.customers : []} search={tableState.search} />,
  };
}

// An alert counts its whole list: no earlier search may hide one of those customers.
const openLinkedList = (state, section) => ({ ...state, search: "", section, page: 1, scrollTop: 0 });

// A phone has no sort or column control, so a choice made on a wider screen waits for one.
const PHONE_TABLE = { sortBy: "lastName", sortDir: "asc", visibleColumns: ALL_CUSTOMER_TABLE_COLUMNS };

function withoutFilterLinks(current) {
  const next = new URLSearchParams(current);
  next.delete("healthRisk");
  return next;
}

export default function CustomersPageV2() {
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const location = useLocation();
  const isAdmin = useIsStaffAdmin();
  const [loadedList, setLoadedList] = useState(EMPTY_LIST);
  const [loading, setLoading] = useState(true);
  const [settledQuery, setSettledQuery] = useState(null);
  const [error, setError] = useState(null);
  const [searchParams, setSearchParams] = useSearchParams();
  // Default is Directory on both mobile and desktop (list-first).
  // Explicit ?view=… URLs win — deep-links still work.
  const customerRoute = customerRouteSignature(searchParams);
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
  // The latest "Email" tap in the list: { email }. The composer stays open to the next one.
  const [emailRequest, setEmailRequest] = useState(null);
  const {
    compactDirectory,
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
  // Saved views stay off here (the ?savedViews=1 preview was removed, owner
  // 2026-12-21); the hook still holds the Directory's table state.
  const savedViewController = useAdminTableViews({
    tableId: "customers",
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
    sortBy,
    sortDir,
    page,
    pageSize,
    visibleColumns,
  } = isMobile ? { ...tableState, ...PHONE_TABLE } : tableState;
  const setTableField = (field, value, { resetPage = true } = {}) => {
    setTableState((current) => ({
      ...current,
      [field]: typeof value === "function" ? value(current[field]) : value,
      ...(resetPage ? { page: 1, scrollTop: 0 } : {}),
    }));
  };
  const charts = useChartsTab(section);
  const setSearch = (value) => { charts.close(); setTableField("search", value); };
  // Staff's own choice drops the link that opened a list, so the list they chose stays.
  const leaveLinkedList = () => {
    if (!linkedSection) return;
    linkedSectionRef.current = null;
    setSearchParams(withoutFilterLinks, { replace: true });
  };
  const chooseSection = (key) => {
    if (charts.pick(key)) return;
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

  // A refetch must never unmount the search field, even after zero results.
  const hasLoadedRef = useRef(false);

  const openAddCustomer = () => setShowAddModal(true);

  // The New customer form calls onCreated, then onClose. On the /admin/customers/new deep-link route the
  // close handler must not clobber the just-created profile's URL, so the
  // created ID rides a ref for closeAddCustomer to preserve.
  const createdCustomerIdRef = useRef(null);
  // Transient notice: an admin-confirmed attach names the account the new
  // profile landed on so it is never silent, and an email says what happened.
  const [notice, setNotice] = useState(null);
  const noticeTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(noticeTimerRef.current), []);
  const showNotice = (text) => {
    setNotice(text);
    clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setNotice(null), 6000);
  };
  const handleQuickAddCreated = (customer) => {
    loadCustomers();
    if (customer?.attachedToExistingAccount) {
      showNotice(
        customer.existingCustomerName
          ? `Added as an additional property on ${customer.existingCustomerName}'s account`
          : "Added as an additional property on an existing customer's account",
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
        customerDirectoryPath(createdId),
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
    adminFetch(customerListPath({ search, section, sortBy, sortDir, page: pg, pageSize }, isAdmin), { signal: ctrl.signal })
      .then((data) => {
        if (seq !== loadSeqRef.current) return;
        const list = customerListOf(data);
        if (pg > list.totalPages) {
          setPage(list.totalPages);
          return;
        }
        setSettledQuery(customerQueryKey);
        hasLoadedRef.current = true;
        setLoadedList(list);
        setLoading(false);
      })
      .catch((e) => {
        if (e.name === "AbortError" || seq !== loadSeqRef.current) return;
        // Never leave rows from the previous query visible under the new
        // search/filter state: operators could otherwise open the wrong account.
        setLoadedList(EMPTY_LIST);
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
    charts.close();
    if (linkedSection) setTableState((current) => openLinkedList(current, linkedSection));
    else setTableField("section", "all");
  }, [linkedSection]);

  // The shared controller normalizes every write into fresh object/array
  // identities. Only request-bearing values belong in this stable key, so a
  // scroll or column write cannot refetch or reset pagination.
  const customerQueryKey = customerQueryOf({ search, section, sortBy, sortDir, pageSize, page }, view);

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
    outlet, savedList, tableState, query: customerQueryKey, view, list: loadedList, onOpen: selectCustomer,
    isMobile, settledQuery, loadCustomers, page, loadAbortRef, loadSeqRef,
    loading: loading && !hasLoadedRef.current,
  });

  const { customers, totalCustomers, totalPages } = directory.list;
  const counts = directoryCounts(directory.list, compactDirectory, directory.preview, error);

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

  if (directory.initialLoad) {
    return (
      <div className="p-16 text-center text-ui-body text-ink-secondary">
        Loading customers…
      </div>
    );
  }

  const directoryOptions = {
    sortDir,
    onSortDirChange: (direction) => handleSort("lastName", direction),
    visibleColumns,
    onVisibleColumnsChange: setVisibleColumns,
  };

  return (
    <CustomersWorkspacePage
      selectedId={selected360Id} swipe={{ active: charts.tab, onSelect: chooseSection, disabled: !showSections }}
      // The open record asks about its own draft before it calls either of these.
      onSelect={selectCustomer}
      onClose={() => selectCustomer(null, { replace: true })}
      onCustomerMutation={() => loadCustomers()}
      onDraftActiveChange={setRecordDraft}
      initialTab={customerProfileRoute.initialTab}
      tabKey={customerProfileRoute.tabKey}
      overlays={
        <>
          {emailRequest && (
            <Suspense fallback={null}>
              <EmailToDialog request={emailRequest} setNotice={showNotice} />
            </Suspense>
          )}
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
          {notice && (
            <div
              role="status"
              className="admin-waves-panel fixed left-1/2 z-[130] w-max max-w-[calc(100vw-32px)] -translate-x-1/2 px-4 py-3 text-14 text-ink-primary" style={{ bottom: "var(--admin-float-bottom, 16px)" }}
            >
              {notice}
            </div>
          )}
        </>
      }
    >
      <CustomersCommandHeader
        compact={compactDirectory}
        onAddCustomer={openAddCustomer}
        isAdmin={isAdmin}
      />
      <div data-swipe-still><CustomerDirectoryToolbar
        view={view}
        compact={compactDirectory}
        onAdd={isAdmin ? openAddCustomer : null}
        count={counts.toolbar}
        search={search}
        onSearchChange={setSearch}
        {...directoryOptions}
      />
      {showSections && <CustomerSections value={charts.tab} onChange={chooseSection} />}</div>
      <CustomerDirectoryView
        tab={charts.tab}
        compact={compactDirectory}
        count={counts.list}
        preview={directory.preview} held={directory.held}
        view={view}
        totalCustomers={totalCustomers}
        sortBy={sortBy}
        sortDir={sortDir}
        handleSort={handleSort}
        error={error}
        loadCustomers={loadCustomers}
        filteredSorted={sorted}
        onOpenCustomerProfile={selectCustomer}
        onEmail={(email) => setEmailRequest({ email })}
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
    </CustomersWorkspacePage>
  );
}
