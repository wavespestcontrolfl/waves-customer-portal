// admin-ui-standard: v1
import { ActionFeedback, Badge, Card, CardBody, CardHeader, CardTitle } from "../../../components/ui";
import { formatETDateOnly } from "../../../lib/timezone";

const SOURCE_LABELS = { ppc: "PPC", seo: "SEO", tax: "Tax" };
const HEALTH_TONES = { failed: "alert", partial: "warn", stale: "warn", unavailable: "warn" };
const day = (v) => formatETDateOnly(v, { month: "short", day: "numeric" });
const LINK_CLS = "inline-flex min-h-11 min-w-11 items-center justify-end text-14 font-medium text-[var(--waves-ocean)] underline-offset-2 hover:underline u-focus-ring";
const fmtUsd = (v) => (v != null && Number.isFinite(Number(v)) ? `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(Number(v)) ? 0 : 2, maximumFractionDigits: 2 })}` : null);

function headerBadge({ data, error, showUnavailable, degradedCount, count }) {
  if (error) return <Badge tone="warn">{data ? "stale" : "unavailable"}</Badge>;
  if (showUnavailable) return <Badge tone="warn">unavailable</Badge>;
  if (!data) return null;
  return degradedCount > 0 ? <Badge tone="warn">{degradedCount} source issue{degradedCount === 1 ? "" : "s"}</Badge> : <Badge tone="neutral">{count}</Badge>;
}

function PriorityRow({ item }) {
  const label = SOURCE_LABELS[item.source] || "Advisor";
  return (
    <li className="py-2 first:pt-0 last:pb-0 space-y-1 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2"><Badge tone="accent">{label}</Badge></div>
        <a href={item.link} className={LINK_CLS}>Open {label}</a>
      </div>
      <div className="text-14 font-semibold text-ink-primary [overflow-wrap:anywhere]">{item.title}</div>
      {(item.why || item.outcome) && <p className="text-14 text-ink-secondary">{[item.why, item.outcome].filter(Boolean).join(" ")}</p>}
    </li>
  );
}

function DeadlinesList({ deadlines }) {
  if (!deadlines.length) return null;
  return (
    <div className="pt-2.5 border-t border-[var(--border-subtle)] space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2"><span className="text-14 font-semibold text-ink-primary">Upcoming tax filings</span><a href="/admin/tax?tab=filings" className={LINK_CLS}>Open filings</a></div>
      <ul className="list-none m-0 p-0 divide-y divide-[var(--border-subtle)]">
        {deadlines.map((d) => (
          <li key={d.id} className="py-1.5 first:pt-0 last:pb-0 flex flex-wrap items-center justify-between gap-2 text-14">
            <div className="min-w-0"><span className="font-medium text-ink-primary">{d.title}</span><span className="u-nums text-ink-secondary"> · {d.possibleExtension ? "Original deadline" : "Due"} {day(d.dueDate)}{d.possibleExtension && ` · Possible extension to ${day(d.possibleExtension)}`}{fmtUsd(d.amountDue) ? ` · ${fmtUsd(d.amountDue)}` : ""}</span></div>
            <Badge tone={d.overdue ? "alert" : "neutral"}>{d.possibleExtension ? "Confirm extension" : d.overdue ? "overdue" : d.status}</Badge>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SourcesList({ health }) {
  if (!health.length) return null;
  return (
    <div className="pt-2.5 border-t border-[var(--border-subtle)] space-y-1.5">
      <div className="text-14 font-semibold text-ink-primary">Weekly reports &amp; sources</div>
      <ul className="list-none m-0 p-0 space-y-1.5">
        {health.map((s) => (
          <li key={s.source} className="flex flex-wrap items-center justify-between gap-2 text-14">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2"><span className="font-medium text-ink-primary">{s.label}</span><Badge tone={HEALTH_TONES[s.status] || "warn"}>{s.status}</Badge>{s.date && <span className="u-nums text-ink-secondary">{day(s.date)}</span>}</div>
              {s.note && <div className="text-ink-secondary">{s.note}</div>}
            </div>
            {s.link && <a href={s.link} className={LINK_CLS}>Check</a>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function CardContent({ data, priorities, deadlines, health, degradedCount }) {
  const s = data.ppcSummary;
  const emptyMsg = degradedCount > 0 ? "Some reports are incomplete. Check the sources below." : "No advisor actions needed right now.";
  return (
    <>
      {s && <div className="rounded-md border border-[var(--border-subtle)] px-3 py-2 text-14 u-nums text-ink-secondary"><span className="font-medium text-ink-primary">Paid ads · 30 days{s.since && s.until ? ` (${day(s.since)} to ${day(s.until)})` : ""}: </span>{fmtUsd(s.spend)} spent · {s.leads} leads · {s.booked} booked · {s.paidCustomers} paid · {fmtUsd(s.paid90)} collected</div>}
      {priorities.length > 0 ? <ul className="list-none m-0 p-0 divide-y divide-[var(--border-subtle)]">{priorities.map((item) => <PriorityRow key={item.id} item={item} />)}</ul> : <p className="text-14 text-ink-secondary">{emptyMsg}</p>}
      <DeadlinesList deadlines={deadlines} />
      <SourcesList health={health} />
    </>
  );
}

function reportSections(data, error) {
  const priorities = !error && Array.isArray(data?.priorities) ? data.priorities.slice(0, 3) : [];
  const deadlines = !error && Array.isArray(data?.deadlines) ? data.deadlines : [];
  const health = Array.isArray(data?.health) ? data.health.filter((s) => s && s.status !== "ok") : []; // only reports with a problem
  const degradedCount = health.length + (error ? 1 : 0);
  return { priorities, deadlines, health, degradedCount };
}

function FeedStatus({ error, data, pending, showUnavailable, onRetry }) {
  const errMsg = pending ? "Retrying advisor priorities…" : data ? "Advisor priorities could not be refreshed. Showing the last saved figures." : "Advisor priorities could not be loaded.";
  if (error) return <ActionFeedback error onRetry={pending ? undefined : onRetry}>{errMsg}</ActionFeedback>;
  if (!data && pending) return <div className="text-14 text-ink-secondary">Loading advisor priorities…</div>;
  if (showUnavailable) return <div className="text-14 text-ink-secondary">Advisor priorities are unavailable.</div>;
  return null;
}

export default function AdvisorPrioritiesCard({ data, feedLoaded, error, pending, onRetry }) {
  const sections = reportSections(data, error);
  const showUnavailable = Boolean(!data && !pending && !error && feedLoaded);
  return (
    <Card className="mb-4">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2"><CardTitle>Advisor priorities</CardTitle>{headerBadge({ data, error, showUnavailable, degradedCount: sections.degradedCount, count: sections.priorities.length })}</div>
        {data?.asOfDate && <span className="text-14 u-nums text-ink-secondary">As of {day(data.asOfDate)}</span>}
      </CardHeader>
      <CardBody className="space-y-3">
        <FeedStatus {...{ error, data, pending, showUnavailable, onRetry }} />
        {data && <CardContent data={data} {...sections} />}
      </CardBody>
    </Card>
  );
}
