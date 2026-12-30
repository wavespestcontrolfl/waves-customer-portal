// admin-ui-standard: v1
import { useId } from "react";
import { CalendarDays, CreditCard, History, FileText, MessageSquare, Phone, ShieldCheck, Star, StickyNote } from "lucide-react";
import { Button, Card, SearchInput } from "../ui";
import { formatETDate, formatETDateOnly } from "../../lib/timezone";
import { useCanAccessCalls } from "../../hooks/useStaffCallAccess";

const ACTIVITY_TYPES = {
  sms: { label: "Texts", Icon: MessageSquare },
  call: { label: "Calls", Icon: Phone },
  service: { label: "Services", Icon: ShieldCheck },
  invoice: { label: "Invoices", Icon: FileText },
  estimate: { label: "Estimates", Icon: FileText },
  payment: { label: "Payments", Icon: CreditCard },
  scheduled_service: { label: "Appointments", Icon: CalendarDays },
  interaction: { label: "Notes & interactions", Icon: StickyNote },
  review: { label: "Reviews", Icon: Star },
  activity: { label: "Account activity", Icon: History },
};

// A technician's history holds no office notes and no account log (server: tech-customer-history.js).
const TECHNICIAN_LABELS = { interaction: "Emails" };

// Where an entry opens. A technician has no Invoices page, and opens an estimate on their own estimate page.
function recordLink(meta, { technician, canOpenCall }) {
  if (meta.callId) return canOpenCall ? `/admin/communications#tab=calls&call=${encodeURIComponent(meta.callId)}` : null;
  if (technician) return meta.estimateId ? `/admin/walkup-estimate/estimate-${encodeURIComponent(meta.estimateId)}` : null;
  if (meta.invoiceId) return `/admin/invoices?invoice=${encodeURIComponent(meta.invoiceId)}`;
  return meta.estimateId ? `/admin/estimates?estimateId=${encodeURIComponent(meta.estimateId)}` : null;
}

export default function Customer360Activity({ technician, timeline, filter, onFilter, search = "", onSearch, error, retrying, onRetry, missingSources = [], loading = false, hasMore = false, onLoadOlder }) {
  const id = useId();
  // The call behind a history entry is admin-only (no calls for technicians).
  const canOpenCall = useCanAccessCalls();
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  // The server searches the full history, including source fields that are
  // formatted differently in the display (for example payment amounts).
  const entries = timeline;
  const thisYear = `, ${formatETDate(new Date(), { year: "numeric" })}`;
  return <section className="c360-activity" aria-labelledby={`${id}-heading`}>
    <div className="mb-3 flex items-center justify-between gap-3">
      <h2 id={`${id}-heading`} className="text-16 font-semibold">Activity</h2>
    </div>
    {missingSources.length > 0 && <div role="status" className="mb-3 flex items-center justify-between gap-2 text-14 text-ink-secondary"><span>Some history is unavailable: {missingSources.join(", ")}.</span><Button onClick={onRetry} disabled={retrying}>Retry</Button></div>}
    <Card>
      <div className="c360-activity-toolbar">
        <SearchInput className="c360-activity-search" value={search} onChange={(event) => onSearch(event.target.value)} maxLength={200} aria-label="Search activity" />
        <div role="group" aria-label="Show" className="u-scroll-strip flex w-full gap-2">
          {[["all", { label: "All" }], ...Object.entries(ACTIVITY_TYPES)].filter(([type]) => !technician || type !== "activity").map(([type, item]) => (
            <Button key={type} aria-pressed={filter === type} className="shrink-0" onClick={() => onFilter(type)}>{(technician && TECHNICIAN_LABELS[type]) || item.label}</Button>
          ))}
        </div>
      </div>
      <div className="c360-activity-list" role="region" aria-label="Customer activity history" tabIndex={0}>
        {error && <div className="flex flex-col items-center gap-3 p-4"><p role="alert" className="text-14 text-alert-fg">Could not load customer history.</p><Button variant="primary" className="w-full sm:w-auto" aria-label="Retry customer history" onClick={onRetry} disabled={retrying}>{retrying ? "Retrying…" : "Retry"}</Button></div>}
        {loading && <p role="status" className="p-4 text-14 text-ink-secondary">Loading history…</p>}
        {entries.map((item, index) => {
          const { Icon } = ACTIVITY_TYPES[item.type] || ACTIVITY_TYPES.activity;
          const formatDate = ["service", "scheduled_service"].includes(item.type) || /^\d{4}-\d{2}-\d{2}$/.test(item.date) ? formatETDateOnly : formatETDate;
          const meta = item.metadata || {};
          const href = recordLink(meta, { technician, canOpenCall });
          return <details className="c360-activity-event" key={item.id || `${item.type}-${item.date}-${index}`}>
            <summary>
              <span className="c360-activity-icon"><Icon size={17} /></span>
              <span className="c360-activity-copy"><strong>{item.title}</strong>{item.description && <span>{item.description}</span>}</span>
              <span className="c360-activity-date">{item.date ? formatDate(item.date, { month: "short", day: "numeric", year: "numeric" }).replace(thisYear, "") : "No date"}</span>
            </summary>
            <div className="c360-activity-description">{item.description || "No additional details."}{href && <p className="mt-1"><a href={href} className="u-focus-ring inline-flex min-h-11 items-center underline">{meta.callId ? "Open call, transcript & outcome" : "Open record"}</a></p>}</div>
          </details>;
        })}
        {!error && !loading && entries.length === 0 && <p className="p-4 text-14 text-ink-secondary">{terms.length ? "No matching activity." : "No activity in this category."}</p>}
      </div>
      <div className="c360-activity-footer flex flex-wrap items-center justify-between gap-3">
        {!error && <span>{entries.length} {entries.length === 1 ? "event" : "events"} loaded</span>}
        {hasMore && !error && <Button variant="primary" className="w-full sm:w-auto" onClick={onLoadOlder} disabled={loading}>Load older activity</Button>}
      </div>
    </Card>
  </section>;
}
