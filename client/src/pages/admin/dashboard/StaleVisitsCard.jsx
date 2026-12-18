import { useEffect, useState } from "react";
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

function EodExtraList({ title, hint, tone, rows, valueKey }) {
  if (!rows.length) return null;
  const styles = tone === "rose"
    ? { box: "border-rose-200 bg-rose-50/70", title: "text-rose-900", row: "border-rose-200/80 hover:bg-rose-50/40", val: "text-rose-900" }
    : { box: "border-amber-200 bg-amber-50/70", title: "text-amber-900", row: "border-amber-200/80 hover:bg-amber-50/40", val: "text-amber-900" };
  return (
    <div className={`rounded-sm border p-2.5 ${styles.box}`}>
      <div className={`text-ui-caption font-semibold ${styles.title} mb-1`}>{title}: {rows.length}</div>
      {hint && <div className="text-ui-caption text-rose-800 mb-1.5">{hint}</div>}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
        {rows.slice(0, 6).map((row) => (
          <RowLink key={row.id} href={row.href} className={`flex min-h-9 items-center justify-between gap-2 rounded-sm bg-white px-2.5 py-1.5 text-ui-caption text-zinc-900 no-underline border ${styles.row}`}>
            <span className="truncate">
              <span className="font-medium">{row.invoiceNumber || row.customerName}</span>
              {" · "}
              {row.invoiceNumber ? row.customerName : `${row.serviceType} · ${row.scheduledDate}`}
            </span>
            <span className={`u-nums font-medium whitespace-nowrap ${styles.val}`}>${Number(row[valueKey] || 0).toFixed(2)}</span>
          </RowLink>
        ))}
      </div>
    </div>
  );
}

function EodExtrasSection({ unbilledCompleted, ambiguousCharges }) {
  if (!unbilledCompleted.length && !ambiguousCharges.length) return null;
  return (
    <div className="mt-3 space-y-2 border-t border-zinc-200 pt-3">
      <EodExtraList title="Completed self-pay stops without an invoice (last 30d)" tone="amber" rows={unbilledCompleted} valueKey="estimatedPrice" />
      <EodExtraList
        title="Stuck card charges without a Stripe PaymentIntent (>30m)"
        hint="Verify each invoice in Stripe Dashboard before re-charging. No automatic retry is run."
        tone="rose"
        rows={ambiguousCharges}
        valueKey="amount"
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
  const nextVisits = Array.isArray(res?.visits) ? res.visits : [];
  const prior = Array.isArray(base?.visits) ? base.visits : [];
  const mergedVisits = append
    ? [...prior, ...nextVisits.filter((v) => !prior.some((e) => e.id === v.id))]
    : nextVisits;
  return {
    ...base,
    ...res,
    visits: mergedVisits,
    unbilledCompleted: res?.unbilledCompleted ?? base?.unbilledCompleted ?? [],
    ambiguousCharges: res?.ambiguousCharges ?? base?.ambiguousCharges ?? [],
  };
}

function useStaleVisitsPaging(data) {
  const [override, setOverride] = useState(null);
  const [paging, setPaging] = useState(false);
  const [pageError, setPageError] = useState(null);

  useEffect(() => {
    setOverride(null);
    setPageError(null);
  }, [data]);

  async function loadPage({ nextSort, nextOffset, append }) {
    setPaging(true);
    setPageError(null);
    try {
      const qs = new URLSearchParams({ sort: nextSort, limit: String(PAGE_SIZE), offset: String(nextOffset) });
      const res = await adminFetch(`/admin/command-center/stale-visits?${qs.toString()}`);
      setOverride((prev) => mergeStaleVisitsPage(prev || data || {}, res, append));
    } catch {
      setPageError("Could not load more overdue visits.");
    } finally {
      setPaging(false);
    }
  }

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

function normalizeStaleData(activeData) {
  const visits = Array.isArray(activeData?.visits) ? activeData.visits : [];
  const unbilledCompleted = Array.isArray(activeData?.unbilledCompleted) ? activeData.unbilledCompleted : [];
  const ambiguousCharges = Array.isArray(activeData?.ambiguousCharges) ? activeData.ambiguousCharges : [];
  const { total, reviewWindowDays, recentCount } = staleVisitsCounts(activeData, visits);
  const sort = activeData?.sort === "oldest" ? "oldest" : "newest";
  return {
    visits,
    unbilledCompleted,
    ambiguousCharges,
    total,
    reviewWindowDays,
    recentCount,
    sort,
    isEmpty: !visits.length && !unbilledCompleted.length && !ambiguousCharges.length,
    hasMore: activeData?.hasMore === true || total > visits.length,
  };
}

function StaleVisitsFooter({ hasMore, sort, shown, total, paging, onLoadMore }) {
  if (!hasMore) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-ui-caption text-ink-secondary">
      <span>Showing the {sort === "oldest" ? "oldest" : "newest"} {shown} of {total}.</span>
      <Button type="button" size="sm" variant="secondary" disabled={paging} onClick={onLoadMore}>
        {paging ? "Loading…" : "Load more"}
      </Button>
    </div>
  );
}

export default function StaleVisitsCard({ data, error, pending = false, onRetry }) {
  const { activeData, paging, pageError, loadPage } = useStaleVisitsPaging(data);
  if (!activeData && !pending && !error) return null;

  const view = normalizeStaleData(activeData);
  if (activeData && view.isEmpty && !error) return null;

  const countBadge = activeData ? view.total : (pending ? "loading" : "unavailable");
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
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          {view.visits.map((item) => (
            <StaleVisitRow key={item.id} item={item} inReviewWindow={isInsideReviewWindow(item, view.reviewWindowDays)} />
          ))}
        </div>
        <StaleVisitsFooter
          hasMore={view.hasMore}
          sort={view.sort}
          shown={view.visits.length}
          total={view.total}
          paging={paging}
          onLoadMore={() => loadPage({ nextSort: view.sort, nextOffset: view.visits.length, append: true })}
        />
        <EodExtrasSection unbilledCompleted={view.unbilledCompleted} ambiguousCharges={view.ambiguousCharges} />
      </CardBody>
    </UiSurface>
  );
}
