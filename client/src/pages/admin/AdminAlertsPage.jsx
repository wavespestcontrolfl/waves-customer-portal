import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useOutletContext, useSearchParams } from "react-router-dom";
import { Bell, ChevronRight } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import AlertCard from "../../components/dispatch/AlertCard";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle, Input, UiSurface, buttonStyles } from "../../components/ui";
import { useDispatchAlerts } from "../../hooks/useDispatchAlerts";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { getAdminUser } from "../../lib/adminAuth";
import { isETToday } from "../../lib/timezone";
import { adminFetch, isForbiddenError } from "../../utils/admin-fetch";
import ActionInbox from "./dashboard/ActionInbox";
import { RowLink } from "./dashboard/RowLink";
import StaleVisitsCard from "./dashboard/StaleVisitsCard";
import AlertsFeedTab from "./alerts/AlertsFeedTab";

const TAB_KEY = "tab";
const TABS = { NEEDS_YOU: "needs_you", DISPATCH: "dispatch", FEED: "feed" };
const SECTIONS = [
  { key: TABS.NEEDS_YOU, label: "Needs you" },
  { key: TABS.DISPATCH, label: "Board" },
  { key: TABS.FEED, label: "Feed" },
];
const PROTECTED_DISPATCH_TYPES = new Set(["visit_not_closed_out", "follow_up_needed", "tech_out_overflow"]);
const REFRESH_MS = 60000;

function filterByText(items, query, toText) {
  if (!query) return items;
  return items.filter((item) => toText(item).toLowerCase().includes(query));
}

function alertSearchText(item) {
  return [item?.label, item?.id, item?.severity, item?.amount != null ? `$${item.amount}` : ""].filter(Boolean).join(" ");
}

function staleVisitSearchText(item) {
  return [item?.customer?.name, item?.metadata?.serviceType, item?.metadata?.scheduledDate, item?.metadata?.status, item?.metadata?.invoiceStatus].filter(Boolean).join(" ");
}

function dispatchAlertSearchText(alert) {
  const p = alert?.payload || {};
  return [
    alert?.type, alert?.severity, alert?.tech_name, alert?.customer_first_name, alert?.customer_last_name,
    alert?.service_type, alert?.scheduled_date, p.tech_name, p.techName, p.customer_name,
    p.customer_first_name, p.customer_last_name, p.service_type, p.message, p.date,
    Array.isArray(p.issues) ? p.issues.join(" ") : "",
  ].filter(Boolean).join(" ");
}

function filterStaleVisits(staleVisits, query) {
  if (!staleVisits || !query) return staleVisits;
  const visits = filterByText(staleVisits.visits || [], query, staleVisitSearchText);
  const unbilledCompleted = filterByText(
    staleVisits.unbilledCompleted || [],
    query,
    (row) => [row?.customerName, row?.serviceType, row?.scheduledDate].filter(Boolean).join(" "),
  );
  const ambiguousCharges = filterByText(
    staleVisits.ambiguousCharges || [],
    query,
    (row) => [row?.invoiceNumber, row?.customerName].filter(Boolean).join(" "),
  );
  return { ...staleVisits, visits, unbilledCompleted, ambiguousCharges, total: visits.length, hasMore: false };
}

function TodayQuickBar({ today, todayError }) {
  const remaining = !todayError && isETToday(today?.date) && Number.isInteger(today?.remaining) ? today.remaining : "—";
  return (
    <Card className="mb-4">
      <CardBody className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <RowLink href="/admin/dispatch?tab=schedule" className="u-focus-ring flex min-h-11 items-center gap-2 text-14 font-bold text-zinc-900 no-underline">
          <span className="text-20 u-nums">{remaining}</span>
          <span>Visits left today</span>
          <ChevronRight size={16} aria-hidden />
        </RowLink>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
          <a href="/admin/communications#tab=queue" className={buttonStyles({ variant: "primary", density: "comfortable", className: "w-full sm:w-auto" })}>Work queue</a>
          <a href="/admin/dispatch?tab=board" className={buttonStyles({ variant: "primary", density: "comfortable", className: "w-full sm:w-auto" })}>Open map</a>
        </div>
      </CardBody>
    </Card>
  );
}

function DispatchAlertsList({ loading, visible, query, resolveAlert, openJob, openCloseout, decideNotClosedOut }) {
  if (loading) return <div className="py-4 text-14 text-ink-secondary">Loading</div>;
  if (visible.length === 0) {
    return <div className="py-4 text-14 text-ink-secondary">{query ? "No board alerts match your search." : "No active board alerts."}</div>;
  }
  return visible.map((alert) => (
    <AlertCard key={alert.id} alert={alert} onResolve={resolveAlert} onOpenJob={openJob} onOpenCloseout={openCloseout} onDecide={decideNotClosedOut} />
  ));
}

function buildCloseoutUrl(alert) {
  const params = new URLSearchParams({ tab: "schedule" });
  const rawDate = String(alert.scheduled_date || alert.payload?.scheduled_date || "").slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) params.set("date", rawDate);
  params.set("completeService", String(alert.job_id));
  return `/admin/dispatch?${params.toString()}`;
}

function buildJobUrl(alerts, jobId) {
  const match = alerts.find((a) => String(a.job_id) === String(jobId));
  const rawDate = String(match?.scheduled_date || match?.payload?.scheduled_date || "").slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
    return `/admin/dispatch?tab=schedule&date=${encodeURIComponent(rawDate)}&appointment=${encodeURIComponent(jobId)}`;
  }
  return "/admin/dispatch?tab=board";
}

function DispatchAlertsSection({ query }) {
  const navigate = useNavigate();
  const { alerts, total, loading, error, retryAlerts, resolveAlert, clearAlerts, decideNotClosedOut } = useDispatchAlerts();
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState(null);
  const [clearNotice, setClearNotice] = useState(null);

  const visible = useMemo(() => filterByText(alerts, query, dispatchAlertSearchText), [alerts, query]);
  const openTotal = Math.max(alerts.length, Number.isFinite(total) ? total : alerts.length);
  const protectedCount = alerts.filter((a) => PROTECTED_DISPATCH_TYPES.has(a.type)).length;

  const openCloseout = useCallback((alert) => {
    if (alert?.job_id) navigate(buildCloseoutUrl(alert));
  }, [navigate]);

  const openJob = useCallback((jobId) => {
    if (jobId) navigate(buildJobUrl(alerts, jobId));
  }, [alerts, navigate]);

  const handleClear = useCallback(async () => {
    if (clearing || alerts.length === 0) return;
    const msg = protectedCount > 0
      ? "Clear informational and overdue alerts? Decision cards stay open until decided."
      : "Clear all active Board alerts? Audit history is kept.";
    if (!window.confirm(msg)) return;
    setClearing(true);
    setClearError(null);
    setClearNotice(null);
    try {
      const data = await clearAlerts();
      const cleared = Number(data?.resolved ?? 0);
      if (protectedCount > 0) {
        setClearNotice(cleared > 0
          ? `Cleared ${cleared} alert${cleared === 1 ? "" : "s"}. Decision cards stay open until acted on.`
          : "Only decision cards remain. Each requires an action on the card.");
      }
    } catch (err) {
      setClearError(err?.message || "Clear failed.");
    } finally {
      setClearing(false);
    }
  }, [alerts.length, clearAlerts, clearing, protectedCount]);

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <CardTitle>Board alerts</CardTitle>
          <Badge tone="neutral">{query ? visible.length : openTotal}</Badge>
        </div>
        <div className="flex items-center gap-2">
          <a href="/admin/dispatch?tab=board" className={buttonStyles({ variant: "primary", density: "comfortable" })}>Open map</a>
          <Button type="button" variant="ghost" disabled={loading || clearing || alerts.length === 0} onClick={handleClear}>
            {clearing ? "Clearing…" : "Clear"}
          </Button>
        </div>
      </CardHeader>
      <CardBody className="space-y-2">
        {clearError && <ActionFeedback error>{clearError}</ActionFeedback>}
        {clearNotice && <ActionFeedback>{clearNotice}</ActionFeedback>}
        {error && <ActionFeedback error onRetry={retryAlerts}>{error}</ActionFeedback>}
        <DispatchAlertsList loading={loading} visible={visible} query={query} resolveAlert={resolveAlert} openJob={openJob} openCloseout={openCloseout} decideNotClosedOut={decideNotClosedOut} />
      </CardBody>
    </Card>
  );
}

function useAlertsOverview(enabled) {
  const [state, setState] = useState({ alerts: null, staleVisits: null, today: null, loading: true, errors: {} });
  const reqIdRef = useRef(0);

  const load = useCallback(async ({ silent = false } = {}) => {
    if (!enabled) return;
    const reqId = ++reqIdRef.current;
    if (!silent) setState((prev) => ({ ...prev, loading: true }));
    const [alertsRes, staleRes, todayRes] = await Promise.allSettled([
      adminFetch("/admin/dashboard/alerts"),
      adminFetch("/admin/command-center/stale-visits"),
      adminFetch("/admin/dashboard/today-completion"),
    ]);
    if (reqId !== reqIdRef.current) return;
    setState((prev) => ({
      alerts: alertsRes.status === "fulfilled" && Array.isArray(alertsRes.value?.alerts) ? alertsRes.value : prev.alerts,
      staleVisits: staleRes.status === "fulfilled" && Array.isArray(staleRes.value?.visits) ? staleRes.value : prev.staleVisits,
      today: todayRes.status === "fulfilled" && typeof todayRes.value?.total === "number" ? todayRes.value : prev.today,
      loading: false,
      errors: {
        alerts: alertsRes.status === "rejected" ? alertsRes.reason : null,
        staleVisits: staleRes.status === "rejected" ? staleRes.reason : null,
        today: todayRes.status === "rejected" ? todayRes.reason : null,
      },
    }));
  }, [enabled]);

  useEffect(() => {
    load();
  }, [load]);

  const bgRefresh = useCallback(() => load({ silent: true }), [load]);
  useVisiblePageRefresh(bgRefresh, { intervalMs: REFRESH_MS, enabled });

  return { ...state, refresh: load };
}

function NeedsYouTab({ overview, query }) {
  const filteredInboxAlerts = useMemo(() => {
    if (!Array.isArray(overview.alerts?.alerts)) return overview.alerts?.alerts ?? null;
    return filterByText(overview.alerts.alerts, query, alertSearchText);
  }, [overview.alerts, query]);

  const filteredStaleVisits = useMemo(() => filterStaleVisits(overview.staleVisits, query), [overview.staleVisits, query]);

  return (
    <>
      <TodayQuickBar today={overview.today} todayError={overview.errors.today} />
      {overview.loading && !overview.alerts ? (
        <ActionFeedback className="mb-4">Loading</ActionFeedback>
      ) : (
        <ActionInbox alerts={filteredInboxAlerts} stale={Boolean(overview.errors.alerts)} failures={overview.alerts?.failures} />
      )}
      {overview.errors.alerts && (
        <ActionFeedback error onRetry={() => overview.refresh()} className="mb-4">Action inbox is out of date.</ActionFeedback>
      )}
      <StaleVisitsCard
        data={filteredStaleVisits}
        error={overview.errors.staleVisits}
        pending={overview.loading && !overview.staleVisits}
        onRetry={() => overview.refresh()}
      />
    </>
  );
}

export default function AdminAlertsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const verifiedRole = useOutletContext()?.user?.role || getAdminUser()?.role;
  const isAdmin = verifiedRole === "admin";

  const rawTab = searchParams.get(TAB_KEY);
  const tab = Object.values(TABS).includes(rawTab) ? rawTab : TABS.NEEDS_YOU;
  const setTab = (nextTab) => {
    const next = new URLSearchParams(searchParams);
    next.set(TAB_KEY, nextTab);
    setSearchParams(next, { replace: true });
  };

  useRenderedTabBeacon("/admin/alerts", isAdmin ? tab : null, [searchParams, isAdmin]);
  const overview = useAlertsOverview(isAdmin && tab === TABS.NEEDS_YOU);
  const forbidden = !isAdmin || Object.values(overview.errors).some(isForbiddenError);

  if (forbidden) {
    return (
      <UiSurface density="comfortable" className="mx-auto max-w-[1300px] text-ui-body">
        <Card><CardBody><ActionFeedback error>Alerts access requires an admin account.</ActionFeedback></CardBody></Card>
      </UiSurface>
    );
  }

  const normalizedQuery = query.trim().toLowerCase();
  return (
    <UiSurface density="comfortable" className="mx-auto min-h-full max-w-[1300px] pb-36 md:pb-6 text-ui-body text-zinc-900">
      <AdminCommandHeader
        hideSectionPicker
        title="Alerts"
        icon={Bell}
        sections={SECTIONS}
        activeKey={tab}
        onSectionChange={setTab}
        ariaLabel="Alerts sections"
        navGridClassName="grid-cols-3"
      />
      <div className="mb-4">
        <Input type="search" aria-label="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      {tab === TABS.NEEDS_YOU && <NeedsYouTab overview={overview} query={normalizedQuery} />}
      {tab === TABS.DISPATCH && <DispatchAlertsSection query={normalizedQuery} />}
      {tab === TABS.FEED && <AlertsFeedTab query={query} />}
    </UiSurface>
  );
}
