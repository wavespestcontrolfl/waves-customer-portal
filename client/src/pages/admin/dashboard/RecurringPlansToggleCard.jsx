import { useMemo, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Badge, Button, UiSurface, cn } from "../../../components/ui";
import {
  CHART_GRID,
  CHART_PRIMARY,
  CHART_TICK,
  ChartCard,
  EmptyState,
  MrrTrendChart,
  fmtInt,
  fmtMoney,
  fmtMoneyCompact,
} from "../../../components/dashboard/charts";
import DashboardFeed from "./DashboardFeed";
import MobileFold from "./MobileFold";
import MrrBridgeCard from "./MrrBridgeCard";
import Verdict from "./Verdict";
import FormulaNote from "./FormulaNote";
import { mrrVerdict } from "./scorecard-metrics";

const TOOLTIP_STYLE = {
  backgroundColor: "#FFFFFF",
  border: "1px solid #E4E4E7",
  borderRadius: "4px",
  fontSize: "13px",
};
const INITIAL_DIM = { width: 320, height: 220 };
const TONE = { add: "#10B981", loss: "#C8312F" };

function ScopeToggle({ scope, onChange }) {
  return (
    <div className="inline-flex rounded-sm border border-hairline border-zinc-300 bg-surface-primary p-0.5" role="group" aria-label="Recurring scope">
      {[
        ["all", "All recurring plans"],
        ["mrr", "Monthly dues (MRR)"],
      ].map(([key, label]) => (
        <button
          key={key}
          type="button"
          aria-pressed={scope === key}
          onClick={() => onChange(key)}
          className={cn(
            "ui-btn-secondary border-0 appearance-none px-2.5 py-1 rounded-sm text-ui-caption font-medium transition-colors",
            scope === key ? "bg-zinc-900 text-white" : "bg-transparent text-ink-secondary hover:text-ink-primary",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function AllPlansTrendChart({ months = [] }) {
  if (!months.length) return <EmptyState>No recurring-plan history yet</EmptyState>;
  const data = months.map((m) => ({ month: m.label, monthly: m.monthly, customers: m.customers }));
  return (
    <div style={{ height: 220 }}>
      <ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={INITIAL_DIM}>
        <LineChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -12 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={CHART_GRID} vertical={false} />
          <XAxis dataKey="month" tick={{ fill: CHART_TICK, fontSize: 13 }} tickLine={false} axisLine={{ stroke: CHART_GRID }} />
          <YAxis tickFormatter={fmtMoneyCompact} tick={{ fill: CHART_TICK, fontSize: 13 }} tickLine={false} axisLine={false} width={56} />
          <Tooltip
            contentStyle={TOOLTIP_STYLE}
            formatter={(v, name) => (name === "monthly" ? [fmtMoney(v), "Recurring plans (monthly avg)"] : [fmtInt(v), "Plan members"])}
          />
          <Line type="monotone" dataKey="monthly" stroke={CHART_PRIMARY} strokeWidth={2} dot={{ r: 2.5 }} activeDot={{ r: 4 }} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function AllPlansBridgeBody({ bridge }) {
  const months = bridge?.months || [];
  const recent = months.slice(-6);
  const [selectedMonth, setSelectedMonth] = useState(null);
  const selected = useMemo(
    () => recent.find((m) => m.month === selectedMonth) || recent[recent.length - 1] || null,
    [recent, selectedMonth],
  );
  if (!selected) return <EmptyState>No recurring-plan movement yet</EmptyState>;

  const scaleMax = Math.max(selected.added.monthly, selected.lost.monthly, 1);
  const widthOf = (n) => `${Math.min(100, (Math.abs(n) / scaleMax) * 100)}%`;

  return (
    <UiSurface>
      <div className="flex items-center gap-1 overflow-x-auto pb-1 mb-2">
        {recent.map((m) => (
          <Button
            key={m.month}
            type="button"
            onClick={() => setSelectedMonth(m.month)}
            aria-current={m.month === selected.month ? "true" : undefined}
            variant={m.month === selected.month ? "primary" : "secondary"}
            className="shrink-0 whitespace-nowrap px-3 border-dashed"
          >
            {m.label}
          </Button>
        ))}
      </div>
      {selected.inProgress && (
        <div className="flex justify-end mb-1.5">
          <Badge tone="neutral">in progress</Badge>
        </div>
      )}
      <div className="border border-dashed border-zinc-300 rounded-sm p-2.5 space-y-2">
        <div>
          <div className="mb-0.5 flex items-baseline justify-between gap-3 text-ui-caption">
            <span className="text-ink-secondary">Added plans ({fmtInt(selected.added.count)})</span>
            <span className="u-nums font-medium" style={{ color: TONE.add }}>+{fmtMoney(selected.added.monthly)}</span>
          </div>
          <div className="h-2 bg-surface-sunken rounded-sm overflow-hidden">
            <div className="h-full rounded-sm" style={{ width: widthOf(selected.added.monthly), background: TONE.add }} />
          </div>
        </div>
        <div>
          <div className="mb-0.5 flex items-baseline justify-between gap-3 text-ui-caption">
            <span className="text-ink-secondary">Lost plans ({fmtInt(selected.lost.count)})</span>
            <span className="u-nums font-medium" style={{ color: TONE.loss }}>−{fmtMoney(selected.lost.monthly)}</span>
          </div>
          <div className="h-2 bg-surface-sunken rounded-sm overflow-hidden">
            <div className="h-full rounded-sm" style={{ width: widthOf(selected.lost.monthly), background: TONE.loss }} />
          </div>
        </div>
        <div className="flex items-baseline justify-between border-t border-hairline border-zinc-100 pt-1 text-ui-caption">
          <span className="font-medium text-ink-secondary">Net (reconstructed)</span>
          <span className={cn("u-nums font-medium text-14", selected.net < 0 ? "text-alert-fg" : "text-zinc-900")}>
            {selected.net < 0 ? `−${fmtMoney(Math.abs(selected.net))}` : `+${fmtMoney(selected.net)}`}
          </span>
        </div>
      </div>
      <FormulaNote>
        Reconstructed from customer start/exit dates across all WaveGuard billing types (per-application, annual prepay, monthly dues) at current plan rates — distinct from snapshot-exact monthly-dues MRR.
      </FormulaNote>
    </UiSurface>
  );
}

function trendMeta(scope, recurringPlansBridge, mrrTrend) {
  if (scope === "all") {
    const s = recurringPlansBridge?.summary;
    return {
      trendTitle: "Recurring plans trend",
      bridgeTitle: "Recurring plans movement",
      trendSub: s
        ? `${fmtInt(s.customers)} active plans · ${fmtMoney(s.monthly)}/mo avg · all billing types`
        : "all billing types · last 12 months",
      mobileBridgeSub: "reconstructed · all billing types",
      desktopBridgeSub: "reconstructed from plan start/exit dates",
      caption: "Showing all WaveGuard recurring plans (per-application, annual prepay, monthly dues).",
    };
  }
  const g = mrrTrend?.avg_growth_pct;
  return {
    trendTitle: "MRR trend",
    bridgeTitle: "MRR bridge",
    trendSub: g != null
      ? `${g >= 0 ? "↑" : "↓"} ${Math.abs(g)}% avg monthly growth · monthly dues only`
      : "monthly dues only · last 12 months",
    mobileBridgeSub: "why monthly-dues MRR moved",
    desktopBridgeSub: "why monthly-dues MRR moved · month by month",
    caption: "Showing monthly-dues lane only (snapshot-exact MRR).",
  };
}

export default function RecurringPlansToggleCard({
  recurringPlansBridge,
  mrrTrend,
  mrrBridge,
  pending = {},
  onRetry,
  isMobile = false,
}) {
  const [scope, setScope] = useState("all");
  const meta = trendMeta(scope, recurringPlansBridge, mrrTrend);
  const thisMonth = recurringPlansBridge?.months?.at(-1);

  const trendContent = scope === "all" ? (
    <>
      <DashboardFeed value={recurringPlansBridge} pending={pending.recurringPlansBridge} label="recurring plans trend" onRetry={onRetry}>
        <AllPlansTrendChart months={recurringPlansBridge?.months || []} />
      </DashboardFeed>
      {/* Same plans and same month as the movement card; the KPI tile also counts commercial accounts. */}
      <Verdict verdict={mrrVerdict(thisMonth && { new: thisMonth.added.monthly, churned: thisMonth.lost.monthly, net: thisMonth.net })} />
    </>
  ) : (
    <DashboardFeed value={mrrTrend} pending={pending.mrrTrend} label="recurring revenue trend" onRetry={onRetry}>
      <MrrTrendChart trend={mrrTrend?.trend || []} />
    </DashboardFeed>
  );

  const bridgeContent = scope === "all" ? (
    <DashboardFeed value={recurringPlansBridge} pending={pending.recurringPlansBridge} label="recurring plans movement" onRetry={onRetry}>
      <AllPlansBridgeBody bridge={recurringPlansBridge} />
    </DashboardFeed>
  ) : (
    <DashboardFeed value={mrrBridge} pending={pending.mrrBridge} label="recurring revenue bridge" onRetry={onRetry}>
      <MrrBridgeCard bridge={mrrBridge} />
    </DashboardFeed>
  );

  return (
    <div className="mb-5">
      <div className="mb-2.5 flex items-center justify-between flex-wrap gap-2">
        <span className="text-ui-caption text-ink-secondary">{meta.caption}</span>
        <ScopeToggle scope={scope} onChange={setScope} />
      </div>
      {isMobile ? (
        <>
          <MobileFold title={meta.trendTitle} sub={meta.trendSub}>
            <div className="px-1 pt-1">{trendContent}</div>
          </MobileFold>
          <MobileFold title={meta.bridgeTitle} sub={meta.mobileBridgeSub}>
            <div className="px-1 pt-1">{bridgeContent}</div>
          </MobileFold>
        </>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <ChartCard title={meta.trendTitle} sub={meta.trendSub}>
            {trendContent}
          </ChartCard>
          <ChartCard title={meta.bridgeTitle} sub={meta.desktopBridgeSub}>
            {bridgeContent}
          </ChartCard>
        </div>
      )}
    </div>
  );
}
