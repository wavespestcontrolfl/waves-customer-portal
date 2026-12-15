import { ActionFeedback, Badge, Card, CardBody, CardHeader, CardTitle, UiSurface } from "../../../components/ui";
import { ArrowRight } from "lucide-react";
import { RowLink } from "./RowLink";

// TODAY-section exception card: past-dated visits still sitting in an open
// status (pending/confirmed/en_route/on_site) — the backlog the day-scoped
// Action Inbox alerts never see. Fed by /admin/command-center/stale-visits;
// each row deep-links to the dispatch Day view for its scheduled date so the
// operator lands on the day that still shows the visit as open. Only a
// successfully loaded empty backlog hides the card; failures remain visible.
function isInsideReviewWindow(item, windowDays) {
  if (typeof item?.metadata?.withinReviewWindow === "boolean") {
    return item.metadata.withinReviewWindow;
  }
  const overdue = Number(item?.metadata?.daysOverdue);
  return Number.isFinite(overdue) && overdue >= 1 && overdue <= windowDays;
}

function StaleVisitRow({ item, inReviewWindow }) {
  const customerName = item.customer?.name || "Unknown customer";
  const serviceType = item.metadata?.serviceType || "Scheduled service";
  const statusLabel = String(item.metadata?.status || "").replace("_", " ");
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

export default function StaleVisitsCard({ data, error, pending = false, onRetry }) {
  // A caller that has not requested the feed has no state to display yet.
  if (!data && !pending && !error) return null;
  const visits = Array.isArray(data?.visits) ? data.visits : [];
  if (data && !visits.length && !error) return null;
  const { total, reviewWindowDays, recentCount } = staleVisitsCounts(data, visits);
  const countBadge = data ? total : pending ? "loading" : "unavailable";

  return (
    <UiSurface as={Card} className="mb-4">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 min-w-0">
          <CardTitle>Stale visits</CardTitle>
          <span className="text-ui-caption text-ink-secondary">
            past their date, still open · newest first
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {data && recentCount > 0 && (
            <Badge tone="warn" dot className="u-nums">
              {recentCount} in {reviewWindowDays}d review window
            </Badge>
          )}
          <Badge tone="neutral">{countBadge}</Badge>
        </div>
      </CardHeader>
      <CardBody>
        <StaleVisitsFeedback data={data} error={error} pending={pending} onRetry={onRetry} />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          {visits.map((item) => (
            <StaleVisitRow key={item.id} item={item} inReviewWindow={isInsideReviewWindow(item, reviewWindowDays)} />
          ))}
        </div>
        {total > visits.length && (
          <div className="mt-2 text-ui-caption text-ink-secondary">
            Showing the newest {visits.length} of {total}.
          </div>
        )}
      </CardBody>
    </UiSurface>
  );
}
