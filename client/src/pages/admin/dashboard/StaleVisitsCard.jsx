// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle, UiSurface, buttonStyles } from "../../../components/ui";
import { ArrowRight } from "lucide-react";
import { RowLink } from "./RowLink";
import { adminFetch } from "../../../utils/admin-fetch";
import { formatETDateOnly } from "../../../lib/timezone";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";

// Schedule follow-ups card: past-dated visits still sitting in an open
// status (pending/confirmed/en_route/on_site). Fed by /admin/command-center/stale-visits;
// each row deep-links to the dispatch Day view for its scheduled date so the
// operator lands on the day that still shows the visit as open. Only a
// successfully loaded empty backlog hides the card; failures remain visible.
const PAGE_SIZE = 50;
const ROW = "flex min-h-11 items-center justify-between gap-2 rounded-[10px] border border-solid border-[var(--border-default)] bg-[var(--surface-primary)] px-3 py-2 text-14 text-zinc-900 no-underline hover:bg-[var(--surface-hover)] u-focus-ring";

function isInsideReviewWindow(item, windowDays) {
  if (typeof item?.metadata?.withinReviewWindow === "boolean") {
    return item.metadata.withinReviewWindow;
  }
  const overdue = Number(item?.metadata?.daysOverdue);
  return Number.isFinite(overdue) && overdue >= 1 && overdue <= windowDays;
}

const shortDate = (date) => formatETDateOnly(date, { month: "short", day: "numeric" });
const invoiceText = (status) => (status === "none" ? "no invoice" : `invoice ${status}`);

function StaleVisitRow({ item, inReviewWindow }) {
  const { serviceType, status, invoiceStatus, scheduledDate, daysOverdue } = item.metadata || {};
  const facts = [
    shortDate(scheduledDate),
    String(status || "").replace("_", " "),
    daysOverdue == null ? null : `${daysOverdue}d overdue`,
    invoiceStatus && invoiceText(invoiceStatus),
  ].filter(Boolean).join(" · ");
  return (
    <RowLink href={item.href} className={ROW}>
      <span className="min-w-0">
        <span className="block [overflow-wrap:anywhere] md:truncate">
          <span className="font-medium">{item.customer?.name || "Unknown customer"}</span>
          {" · "}
          <span className="text-ink-secondary">{serviceType || "Scheduled service"}</span>
        </span>
        <span className="flex flex-wrap items-center gap-x-2 text-ink-secondary u-nums">
          {facts}
          {inReviewWindow && <Badge tone="warn">review window</Badge>}
        </span>
      </span>
      <ArrowRight size={16} aria-hidden className="shrink-0 text-ink-tertiary" />
    </RowLink>
  );
}

const EXTRA_PREVIEW_LIMIT = 6;

function EodExtraList({ title, hint, tone, rows, valueKey, error, onRetry, fullListHref, fullListLabel }) {
  const [expanded, setExpanded] = useState(false);
  if (error) {
    return (
      <ActionFeedback error onRetry={onRetry}>
        {error}
      </ActionFeedback>
    );
  }
  if (!rows.length) return null;
  const visible = expanded ? rows : rows.slice(0, EXTRA_PREVIEW_LIMIT);
  return (
    <div className={`space-y-2 rounded-[10px] border border-solid p-3 ${tone}`}>
      <div className="font-semibold">{title}: {rows.length}</div>
      {hint && <div>{hint}</div>}
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        {visible.map((row) => (
          <RowLink key={row.id} href={row.href} className={ROW}>
            <span className="min-w-0 [overflow-wrap:anywhere] md:truncate">
              <span className="font-medium">{row.invoiceNumber || row.customerName}</span>
              {" · "}
              {row.invoiceNumber
                ? row.customerName
                : `${row.serviceType} · ${shortDate(row.scheduledDate) || "unscheduled"}`}
            </span>
            <span className="whitespace-nowrap font-medium u-nums">${Number(row[valueKey] || 0).toFixed(2)}</span>
          </RowLink>
        ))}
      </div>
      <div className="flex gap-2">
        {fullListHref && (
          <RowLink href={fullListHref} className={buttonStyles({ density: "comfortable", className: "flex-1 no-underline md:flex-none" })}>
            {fullListLabel}
          </RowLink>
        )}
        {rows.length > EXTRA_PREVIEW_LIMIT && (
          <Button variant="ghost" className="flex-1 md:flex-none" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "Show fewer" : `Show all (${rows.length})`}
          </Button>
        )}
      </div>
    </div>
  );
}

function EodExtrasSection({
  unbilledCompleted, unbilledCompletedError, ambiguousCharges, ambiguousChargesError, onRetry,
}) {
  if (!unbilledCompleted.length && !ambiguousCharges.length && !unbilledCompletedError && !ambiguousChargesError) {
    return null;
  }
  return (
    <div className="mt-3 space-y-3 border-0 border-t border-solid border-[var(--border-default)] pt-3">
      <EodExtraList
        title="Completed self-pay stops without an invoice (last 30d)"
        tone="waves-tint-warn"
        rows={unbilledCompleted}
        valueKey="estimatedPrice"
        error={unbilledCompletedError}
        onRetry={onRetry}
        fullListHref="/admin/billing-recovery"
        fullListLabel="Billing recovery"
      />
      <EodExtraList
        title="Stuck card charges without a Stripe PaymentIntent (>30m)"
        hint="Verify each invoice in Stripe Dashboard before re-charging. No automatic retry is run."
        tone="waves-tint-alert"
        rows={ambiguousCharges}
        valueKey="amount"
        error={ambiguousChargesError}
        onRetry={onRetry}
      />
    </div>
  );
}

function staleVisitsCounts(data, visits) {
  const total = Number(data?.total || visits.length);
  const reviewWindowDays = Number(data?.reviewWindowDays) > 0 ? Number(data.reviewWindowDays) : 7;
  const recentCount = data?.recentCount != null
    ? Number(data.recentCount) || 0
    : visits.filter((item) => isInsideReviewWindow(item, reviewWindowDays)).length;
  return { total, reviewWindowDays, recentCount };
}

function StaleVisitsFeedback({ data, error, pending, onRetry }) {
  if (error) {
    return (
      <ActionFeedback error onRetry={pending ? undefined : onRetry} className="mb-3">
        {data ? "Overdue visits could not be refreshed. Showing last loaded data." : "Overdue visits could not be loaded."}
      </ActionFeedback>
    );
  }
  if (!data) return <ActionFeedback>Loading overdue visits…</ActionFeedback>;
  return null;
}

function mergeStaleVisitsPage(base, res, append) {
  const src = base || {};
  const next = res || {};
  const nextVisits = Array.isArray(next.visits) ? next.visits : [];
  const prior = Array.isArray(src.visits) ? src.visits : [];
  const mergedVisits = append
    ? [...prior, ...nextVisits.filter((v) => !prior.some((e) => e.id === v.id))]
    : nextVisits;
  return {
    ...src,
    ...next,
    visits: mergedVisits,
    // Rows of an earlier page still miss their invoice status.
    invoiceStatusUnavailable: Boolean(next.invoiceStatusUnavailable || (append && src.invoiceStatusUnavailable)),
    unbilledCompleted: next.unbilledCompleted ?? src.unbilledCompleted ?? [],
    ambiguousCharges: next.ambiguousCharges ?? src.ambiguousCharges ?? [],
  };
}

const MAX_REFRESH_LIMIT = 200;

function useStaleVisitsPaging(data) {
  const [override, setOverride] = useState(null);
  const [paging, setPaging] = useState(false);
  const [pageError, setPageError] = useState(null);
  const reqIdRef = useRef(0);
  const overrideRef = useRef(null);
  overrideRef.current = override;

  async function loadPage({ nextSort, nextOffset, append, nextLimit = PAGE_SIZE, silent = false }) {
    const reqId = ++reqIdRef.current;
    setPaging(!silent);
    setPageError(null);
    try {
      const qs = new URLSearchParams({ sort: nextSort, limit: String(nextLimit), offset: String(nextOffset) });
      const res = await adminFetch(`/admin/command-center/stale-visits?${qs.toString()}`);
      if (reqId !== reqIdRef.current) return;
      setOverride((prev) => mergeStaleVisitsPage(prev || data || {}, res, append));
    } catch {
      if (reqId === reqIdRef.current) setPageError("Could not load more overdue visits.");
    } finally {
      if (reqId === reqIdRef.current) setPaging(false);
    }
  }

  useEffect(() => {
    const current = overrideRef.current;
    if (!current) return;
    if (!data || (Number(data.total || 0) === 0 && !(data.visits?.length))) {
      setOverride(null);
      return;
    }
    const nextSort = current.sort === "oldest" ? "oldest" : "newest";
    const nextLimit = Math.min(MAX_REFRESH_LIMIT, Math.max(PAGE_SIZE, (current.visits || []).length));
    loadPage({ nextSort, nextOffset: 0, append: false, nextLimit, silent: true });
  }, [data]);

  return { activeData: override || data, paging, pageError, loadPage };
}

function StaleVisitsHeader({ activeData, hasVisits, sort, paging, recentCount, reviewWindowDays, countBadge, onToggleSort }) {
  return (
    <CardHeader className="flex flex-wrap items-center gap-2">
      <CardTitle>Overdue visits</CardTitle>
      <Badge tone="neutral">{countBadge}</Badge>
      {activeData && recentCount > 0 && <Badge tone="warn">{recentCount} in {reviewWindowDays}d review window</Badge>}
      {activeData && hasVisits && (
        <Button variant="ghost" className="ml-auto" disabled={paging} onClick={onToggleSort}>
          {sort === "newest" ? "Oldest first" : "Newest first"}
        </Button>
      )}
    </CardHeader>
  );
}

function asList(val) {
  return Array.isArray(val) ? val : [];
}

function normalizeStaleData(activeData) {
  const src = activeData || {};
  const visits = asList(src.visits);
  const unbilledCompleted = asList(src.unbilledCompleted);
  const ambiguousCharges = asList(src.ambiguousCharges);
  const { total, reviewWindowDays, recentCount } = staleVisitsCounts(src, visits);
  const hasContent = visits.length + unbilledCompleted.length + ambiguousCharges.length > 0;
  const hasSectionError = Boolean(src.unbilledCompletedError || src.ambiguousChargesError);
  return {
    visits,
    unbilledCompleted,
    unbilledCompletedError: src.unbilledCompletedError || null,
    ambiguousCharges,
    ambiguousChargesError: src.ambiguousChargesError || null,
    invoiceStatusUnavailable: Boolean(src.invoiceStatusUnavailable),
    total,
    reviewWindowDays,
    recentCount,
    sort: src.sort === "oldest" ? "oldest" : "newest",
    hasSectionError,
    isEmpty: !hasContent && !hasSectionError,
    hasMore: src.hasMore === true || total > visits.length,
  };
}

function StaleVisitsFooter({ hasMore, sort, shown, total, paging, onLoadMore }) {
  if (!hasMore) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-ink-secondary">
      <span>Showing the {sort === "oldest" ? "oldest" : "newest"} {shown} of {total}.</span>
      <Button className="max-md:w-full" disabled={paging} onClick={onLoadMore}>
        {paging ? "Loading…" : "Load"}
      </Button>
    </div>
  );
}

function matchesQuery(fields, query) {
  return fields.filter(Boolean).join(" ").toLowerCase().includes(query);
}

function applyStaleQuery(view, normalizedQuery) {
  if (!normalizedQuery) {
    return {
      visits: view.visits,
      unbilledCompleted: view.unbilledCompleted,
      ambiguousCharges: view.ambiguousCharges,
      hasMatchedRows: !view.isEmpty,
    };
  }
  const visits = view.visits.filter((item) => matchesQuery([
    item?.customer?.name, item?.metadata?.serviceType, item?.metadata?.scheduledDate, shortDate(item?.metadata?.scheduledDate), item?.metadata?.status, item?.metadata?.invoiceStatus,
  ], normalizedQuery));
  const unbilledCompleted = view.unbilledCompleted.filter((row) => matchesQuery([
    row?.customerName, row?.serviceType, row?.scheduledDate, shortDate(row?.scheduledDate),
  ], normalizedQuery));
  const ambiguousCharges = view.ambiguousCharges.filter((row) => matchesQuery([
    row?.invoiceNumber, row?.customerName,
  ], normalizedQuery));
  return {
    visits,
    unbilledCompleted,
    ambiguousCharges,
    hasMatchedRows: visits.length + unbilledCompleted.length + ambiguousCharges.length > 0,
  };
}

function StaleVisitsRows({ visits, normalizedQuery, hasMore, reviewWindowDays }) {
  if (normalizedQuery && visits.length === 0 && hasMore) {
    return <div className="text-ink-secondary">No loaded overdue visits match your search.</div>;
  }
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
      {visits.map((item) => (
        <StaleVisitRow key={item.id} item={item} inReviewWindow={isInsideReviewWindow(item, reviewWindowDays)} />
      ))}
    </div>
  );
}

function resolveCountBadge(activeData, view, filtered, normalizedQuery, pending) {
  if (normalizedQuery) return filtered.visits.length;
  if (activeData) return view.total;
  return pending ? "loading" : "unavailable";
}

function shouldHideStaleCard(activeData, view, filtered, normalizedQuery, pending, error) {
  if (error) return false;
  if (!activeData && !pending) return true;
  if (activeData && view.isEmpty) return true;
  return Boolean(normalizedQuery && !filtered.hasMatchedRows && !view.hasMore && !view.hasSectionError);
}

// The card with its own read, on Schedule follow-ups.
export function OverdueVisits({ refreshKey }) {
  const [state, setState] = useState({ data: null, error: null, pending: true });
  const latest = useRef(0);
  const read = async () => {
    const mine = ++latest.current;
    try {
      const data = await adminFetch("/admin/command-center/stale-visits");
      if (mine === latest.current) setState({ data, error: null, pending: false });
    } catch (error) {
      if (mine === latest.current) setState((prev) => ({ ...prev, error, pending: false }));
    }
  };
  const load = () => {
    setState((prev) => ({ ...prev, pending: true }));
    return read();
  };
  useEffect(() => {
    load();
    return () => { latest.current += 1; };
  }, [refreshKey]);
  useVisiblePageRefresh(read);
  return <StaleVisitsCard {...state} onRetry={load} />;
}

export default function StaleVisitsCard({ data, error, pending = false, onRetry, query = "" }) {
  const { activeData, paging, pageError, loadPage } = useStaleVisitsPaging(data);
  const view = normalizeStaleData(activeData);
  const normalizedQuery = String(query || "").trim().toLowerCase();
  const filtered = applyStaleQuery(view, normalizedQuery);
  if (shouldHideStaleCard(activeData, view, filtered, normalizedQuery, pending, error)) return null;

  const countBadge = resolveCountBadge(activeData, view, filtered, normalizedQuery, pending);
  const nextSort = view.sort === "newest" ? "oldest" : "newest";

  return (
    <UiSurface as={Card} className="mb-4">
      <StaleVisitsHeader
        activeData={activeData}
        hasVisits={view.visits.length > 0}
        sort={view.sort}
        paging={paging}
        recentCount={view.recentCount}
        reviewWindowDays={view.reviewWindowDays}
        countBadge={countBadge}
        onToggleSort={() => loadPage({ nextSort, nextOffset: 0, append: false })}
      />
      <CardBody>
        <StaleVisitsFeedback data={activeData} error={error} pending={pending} onRetry={onRetry} />
        {pageError && <ActionFeedback error className="mb-2">{pageError}</ActionFeedback>}
        {view.invoiceStatusUnavailable && (
          <ActionFeedback error onRetry={onRetry} className="mb-2">
            Invoice status badges could not be loaded right now.
          </ActionFeedback>
        )}
        <StaleVisitsRows visits={filtered.visits} normalizedQuery={normalizedQuery} hasMore={view.hasMore} reviewWindowDays={view.reviewWindowDays} />
        <StaleVisitsFooter
          hasMore={view.hasMore}
          sort={view.sort}
          shown={view.visits.length}
          total={view.total}
          paging={paging}
          onLoadMore={() => loadPage({ nextSort: view.sort, nextOffset: view.visits.length, append: true })}
        />
        <EodExtrasSection
          unbilledCompleted={filtered.unbilledCompleted}
          unbilledCompletedError={view.unbilledCompletedError}
          ambiguousCharges={filtered.ambiguousCharges}
          ambiguousChargesError={view.ambiguousChargesError}
          onRetry={onRetry}
        />
      </CardBody>
    </UiSurface>
  );
}
