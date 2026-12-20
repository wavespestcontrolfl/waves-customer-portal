import { useEffect, useRef, useState } from "react";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle, UiSurface } from "../../../components/ui";
import { ArrowRight } from "lucide-react";
import { RowLink } from "./RowLink";
import { adminFetch } from "../../../utils/admin-fetch";

// TODAY-section exception card: past-dated visits still sitting in an open
// status (pending/confirmed/en_route/on_site) — the backlog the day-scoped
// Action Inbox alerts never see. Fed by /admin/command-center/stale-visits;
// each row deep-links to the dispatch Day view for its scheduled date so the
// operator lands on the day that still shows the visit as open. Only a
// successfully loaded empty backlog hides the card; failures remain visible.
const PAGE_SIZE = 50;

function isInsideReviewWindow(item, windowDays) {
  if (typeof item?.metadata?.withinReviewWindow === "boolean") {
    return item.metadata.withinReviewWindow;
  }
  const overdue = Number(item?.metadata?.daysOverdue);
  return Number.isFinite(overdue) && overdue >= 1 && overdue <= windowDays;
}

function invoiceBadgeInfo(status) {
  if (!status) return null;
  if (status === "none") return { label: "no invoice", className: "bg-zinc-100 text-zinc-600" };
  if (status === "draft") return { label: "invoice draft", className: "bg-amber-50 text-amber-800" };
  if (status === "paid" || status === "prepaid") return { label: `invoice ${status}`, className: "bg-emerald-50 text-emerald-800" };
  return { label: `invoice ${status}`, className: "bg-sky-50 text-sky-800" };
}

function StaleVisitRow({ item, inReviewWindow }) {
  const customerName = item.customer?.name || "Unknown customer";
  const serviceType = item.metadata?.serviceType || "Scheduled service";
  const statusLabel = String(item.metadata?.status || "").replace("_", " ");
  const invBadge = invoiceBadgeInfo(item.metadata?.invoiceStatus);
  return (
    <RowLink
      href={item.href}
      className="flex min-h-11 items-center justify-between gap-3 rounded-sm border-hairline border-zinc-200 bg-surface-sunken px-3 py-2 text-ui-body text-zinc-900 no-underline hover:bg-white u-focus-ring"
    >
      <span className="flex flex-col gap-1 min-w-0 flex-1">
        <span className="flex items-center gap-2 min-w-0">
          <span
            className={`h-2 w-2 rounded-full flex-shrink-0 ${inReviewWindow ? "bg-amber-500" : "bg-zinc-300"}`}
          />
          <span className="truncate font-medium">
            {customerName} ·{" "}
            <span className="font-normal text-ink-secondary">{serviceType}</span>
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-4 text-ui-caption text-ink-secondary">
          {inReviewWindow && (
            <span className="rounded-xs bg-warn-bg px-1.5 py-0.5 font-medium text-warn-fg whitespace-nowrap">
              review window
            </span>
          )}
          {invBadge && (
            <span className={`rounded-xs px-1.5 py-0.5 font-medium whitespace-nowrap ${invBadge.className}`}>
              {invBadge.label}
            </span>
          )}
          <span className="u-nums whitespace-nowrap">{item.metadata?.scheduledDate}</span>
          <span>
            {statusLabel} · {item.metadata?.daysOverdue}d overdue
          </span>
        </span>
      </span>
      <ArrowRight size={16} aria-hidden className="flex-shrink-0 text-ink-tertiary" />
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
  const styles = tone === "rose"
    ? { box: "border-rose-200 bg-rose-50/70", title: "text-rose-900", row: "border-rose-200/80 hover:bg-rose-50/40", val: "text-rose-900" }
    : { box: "border-amber-200 bg-amber-50/70", title: "text-amber-900", row: "border-amber-200/80 hover:bg-amber-50/40", val: "text-amber-900" };
  const visible = expanded ? rows : rows.slice(0, EXTRA_PREVIEW_LIMIT);
  const canExpand = rows.length > EXTRA_PREVIEW_LIMIT;
  return (
    <div className={`rounded-sm border p-2.5 ${styles.box}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
        <div className={`text-ui-caption font-semibold ${styles.title}`}>{title}: {rows.length}</div>
        <div className="flex items-center gap-2">
          {canExpand && (
            <Button type="button" size="sm" variant="ghost" onClick={() => setExpanded((v) => !v)}>
              {expanded ? "Show fewer" : `Show all (${rows.length})`}
            </Button>
          )}
          {fullListHref && (
            <RowLink href={fullListHref} className="text-ui-caption font-medium underline text-ink-secondary hover:text-zinc-900">
              {fullListLabel}
            </RowLink>
          )}
        </div>
      </div>
      {hint && <div className="text-ui-caption text-rose-800 mb-1.5">{hint}</div>}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
        {visible.map((row) => (
          <RowLink key={row.id} href={row.href} className={`flex min-h-9 items-center justify-between gap-2 rounded-sm bg-white px-2.5 py-1.5 text-ui-caption text-zinc-900 no-underline border ${styles.row}`}>
            <span className="truncate">
              <span className="font-medium">{row.invoiceNumber || row.customerName}</span>
              {" · "}
              {row.invoiceNumber ? row.customerName : `${row.serviceType} · ${row.scheduledDate || "unscheduled"}`}
            </span>
            <span className={`u-nums font-medium whitespace-nowrap ${styles.val}`}>${Number(row[valueKey] || 0).toFixed(2)}</span>
          </RowLink>
        ))}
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
    <div className="mt-3 space-y-2 border-t border-zinc-200 pt-3">
      <EodExtraList
        title="Completed self-pay stops without an invoice (last 30d)"
        tone="amber"
        rows={unbilledCompleted}
        valueKey="estimatedPrice"
        error={unbilledCompletedError}
        onRetry={onRetry}
        fullListHref="/admin/billing-recovery"
        fullListLabel="Open Billing Recovery"
      />
      <EodExtraList
        title="Stuck card charges without a Stripe PaymentIntent (>30m)"
        hint="Verify each invoice in Stripe Dashboard before re-charging. No automatic retry is run."
        tone="rose"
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
    <CardHeader className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 min-w-0">
        <CardTitle>Stale visits</CardTitle>
        <span className="text-ui-caption text-ink-secondary">
          past their date, still open · {sort === "oldest" ? "oldest first" : "newest first"}
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {activeData && hasVisits && (
          <Button type="button" size="sm" variant="ghost" disabled={paging} onClick={onToggleSort}>
            {sort === "newest" ? "Oldest first" : "Newest first"}
          </Button>
        )}
        {activeData && recentCount > 0 && (
          <Badge tone="warn" dot className="u-nums">
            {recentCount} in {reviewWindowDays}d review window
          </Badge>
        )}
        <Badge tone="neutral">{countBadge}</Badge>
      </div>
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
    isEmpty: !hasContent && !hasSectionError,
    hasMore: src.hasMore === true || total > visits.length,
  };
}

function StaleVisitsFooter({ hasMore, sort, shown, total, paging, onLoadMore }) {
  if (!hasMore) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-ui-caption text-ink-secondary">
      <span>Showing the {sort === "oldest" ? "oldest" : "newest"} {shown} of {total}.</span>
      <Button type="button" size="sm" variant="primary" disabled={paging} onClick={onLoadMore}>
        {paging ? "Loading…" : "Load more"}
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
    item?.customer?.name, item?.metadata?.serviceType, item?.metadata?.scheduledDate, item?.metadata?.status, item?.metadata?.invoiceStatus,
  ], normalizedQuery));
  const unbilledCompleted = view.unbilledCompleted.filter((row) => matchesQuery([
    row?.customerName, row?.serviceType, row?.scheduledDate,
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
    return <div className="py-2 text-14 text-ink-secondary">No loaded overdue visits match your search.</div>;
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
  return Boolean(normalizedQuery && !filtered.hasMatchedRows && !view.hasMore);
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
