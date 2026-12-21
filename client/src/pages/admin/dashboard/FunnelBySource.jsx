// admin-ui-standard: v1
import { Badge, Tab, TabList, Tabs, UiSurface } from "../../../components/ui";
import { CHART_PRIMARY, CHART_SUCCESS, EmptyState, fmtInt, fmtMoneyCompact } from "../../../components/dashboard/charts";
import Verdict from "./Verdict";
import { leadFunnelVerdict } from "./scorecard-metrics";
import SampleBadge from "./SampleBadge";

// Lead funnel (/admin/dashboard/lead-funnel): how far each channel's leads get. Source names are plain labels, not
// links: attribution keys do not match lead_sources.name, so a filtered Leads list would open empty.
const TOP_N = 5;
// The same funnel along other dimensions (server/services/lead-funnel.js). "Heard about" is what the visitor said
// on the form, so it is its own view and never re-labels a source.
const VIEWS = [
  { key: "source", label: "Source" },
  { key: "page", label: "Landing page" },
  { key: "service", label: "Service" },
  { key: "city", label: "City" },
  { key: "heard", label: "Heard about" },
  { key: "quiz", label: "Quiz" },
];
const viewRows = (data, view) =>
  view === "source"
    ? data?.sources || []
    : (data?.breakdowns?.[view] || []).map((g) => ({ ...g, sourceKey: g.key, source: g.label, isPaid: false }));
const ALL_STAGES = [
  { key: "contacted", label: "Contacted" },
  { key: "estimate", label: "Estimate" },
  { key: "booked", label: "Booked" },
  { key: "completed", label: "Won" },
];
// Only stages the pipeline recorded in this window show: "0% contacted" for contacts nobody wrote down would be
// false. Won always shows. stagesPresent comes from the server.
const visibleStages = (present = {}) => ALL_STAGES.filter((st) => st.key === "completed" || present[st.key]);

function StageBars({ s, stages }) {
  return (
    <div className="space-y-1">
      {stages.map((st) => {
        const count = s[st.key] || 0;
        const pct = s.leads > 0 ? Math.round((count / s.leads) * 100) : 0;
        return (
          <div key={st.key} className="flex items-center gap-2 text-14 text-ink-secondary">
            <span className="w-20 shrink-0">{st.label}</span>
            <div className="waves-progress-track h-2 flex-1 overflow-hidden">
              <div
                className="h-full rounded-full"
                style={{ width: `${Math.min(100, pct)}%`, background: st.key === "completed" ? CHART_SUCCESS : CHART_PRIMARY }}
              />
            </div>
            <span className="w-20 shrink-0 text-right u-nums">{fmtInt(count)} · {pct}%</span>
          </div>
        );
      })}
    </div>
  );
}

function FunnelRow({ s, stages }) {
  const facts = [
    `${fmtInt(s.leads)} lead${s.leads === 1 ? "" : "s"}`,
    s.lost > 0 && `${fmtInt(s.lost)} lost`,
    (s.completed > 0 || s.revenue > 0) && `${fmtMoneyCompact(s.revenue)} won`,
  ].filter(Boolean).join(" · ");
  return (
    <li>
      {/* Wraps, so the numbers drop to their own line on a narrow phone and never squeeze the name. */}
      <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-14">
        <span className="min-w-0 font-medium text-zinc-900 [overflow-wrap:anywhere]">{s.source}</span>
        {s.isPaid && <Badge>paid</Badge>}
        <SampleBadge n={s.leads} />
        <span className="ml-auto whitespace-nowrap u-nums text-ink-secondary">{facts}</span>
      </div>
      <StageBars s={s} stages={stages} />
    </li>
  );
}

export default function FunnelBySource({ data, view, onView }) {
  if (!data?.sources?.length) return <EmptyState>No attributed leads this period</EmptyState>;
  const rows = viewRows(data, view);
  const rest = rows.length - TOP_N;
  const stages = visibleStages(data.stagesPresent);
  return (
    <UiSurface>
      <div className="mb-3 u-nums text-14 text-ink-secondary">
        paid {fmtInt(data.paid?.leads || 0)} · organic {fmtInt(data.organic?.leads || 0)}
      </div>
      <Tabs value={view} onValueChange={onView} variant="section" className="mb-4">
        <TabList scrollable aria-label="View by">
          {VIEWS.map((v) => <Tab key={v.key} value={v.key} className="min-w-11">{v.label}</Tab>)}
        </TabList>
      </Tabs>
      {rows.length === 0 && <EmptyState>No leads in this view</EmptyState>}
      <ul className="m-0 list-none space-y-4 p-0">
        {rows.slice(0, TOP_N).map((s) => <FunnelRow key={s.sourceKey} s={s} stages={stages} />)}
      </ul>
      {rest > 0 && (
        <div className="mt-3 text-14 text-ink-secondary">
          +{rest} smaller group{rest === 1 ? "" : "s"} not shown — every lead still counts in the totals.
        </div>
      )}
      <Verdict verdict={leadFunnelVerdict(data)} />
    </UiSurface>
  );
}
