// admin-ui-standard: v1
import { useState } from "react";
import { Tab, TabList, Tabs } from "../../../components/ui";
import { CHART_ALERT, CHART_SUCCESS, EmptyState, fmtInt, fmtMoney, fmtMoneyCompact } from "../../../components/dashboard/chartPrimitives";
import { TrendLine } from "../../../components/dashboard/charts";
import DashboardFeed from "./DashboardFeed";
import FoldCard from "./FoldCard";
import MrrBridgeCard from "./MrrBridgeCard";
import PlanMovement from "./PlanMovement";
import Verdict from "./Verdict";
import { mrrVerdict } from "./scorecard-metrics";

// Two separate measures of recurring revenue, never added up: every WaveGuard plan on any billing type, rebuilt from
// plan start and end dates at current rates, or the monthly-dues lane alone, from its stored snapshots.
const SCOPES = [
  ["all", "All recurring plans"],
  ["mrr", "Monthly dues"],
];

const planRows = (month) => [
  { label: "Added plans", count: month.added.count, amount: month.added.monthly, color: CHART_SUCCESS },
  { label: "Lost plans", count: month.lost.count, amount: -month.lost.monthly, color: CHART_ALERT },
];

function MoneyTrend({ rows = [], dataKey, label }) {
  if (!rows.length) return <EmptyState>No recurring-plan history yet</EmptyState>;
  return <TrendLine data={rows} dataKey={dataKey} label={label} format={fmtMoney} tickFormat={fmtMoneyCompact} height={220} />;
}

// Both scopes fill the same two cards, so a card opened on a phone stays open when the scope changes.
function allPlansCards({ recurringPlansBridge: bridge, pending, onRetry }) {
  const feed = { value: bridge, pending: pending.recurringPlansBridge, onRetry };
  const now = bridge?.summary;
  const thisMonth = bridge?.months?.at(-1);
  return [
    {
      title: "Recurring plans trend",
      sub: now ? `${fmtInt(now.customers)} active plans · ${fmtMoney(now.monthly)}/mo avg · last 12 months` : "last 12 months",
      body: (
        <>
          <DashboardFeed {...feed} label="recurring plans trend">
            <MoneyTrend rows={bridge?.months} dataKey="monthly" label="Recurring plans, monthly average" />
          </DashboardFeed>
          {/* Same plans and same month as the movement card; the KPI tile also counts commercial accounts. */}
          <Verdict verdict={mrrVerdict(thisMonth && { new: thisMonth.added.monthly, churned: thisMonth.lost.monthly, net: thisMonth.net })} />
        </>
      ),
    },
    {
      title: "Recurring plans movement",
      sub: "reconstructed · all billing types",
      body: (
        <DashboardFeed {...feed} label="recurring plans movement">
          <PlanMovement months={bridge?.months?.slice(-6)} rowsOf={planRows} />
        </DashboardFeed>
      ),
    },
  ];
}

function monthlyDuesCards({ mrrTrend: trend, mrrBridge: bridge, pending, onRetry }) {
  const growth = trend?.avg_growth_pct;
  const rows = (trend?.trend || []).map((month) => ({ ...month, label: month.month }));
  return [
    {
      title: "Monthly dues trend",
      sub: growth != null ? `${growth >= 0 ? "↑" : "↓"} ${Math.abs(growth)}% avg monthly growth · last 12 months` : "last 12 months",
      body: (
        <DashboardFeed value={trend} pending={pending.mrrTrend} label="monthly dues trend" onRetry={onRetry}>
          <MoneyTrend rows={rows} dataKey="mrr" label="Monthly dues" />
        </DashboardFeed>
      ),
    },
    {
      title: "Monthly dues movement",
      sub: "last 6 months",
      body: (
        <DashboardFeed value={bridge} pending={pending.mrrBridge} label="monthly dues movement" onRetry={onRetry}>
          <MrrBridgeCard bridge={bridge} />
        </DashboardFeed>
      ),
    },
  ];
}

export default function RecurringPlansToggleCard({ pending = {}, ...feeds }) {
  const [scope, setScope] = useState("all");
  const cards = (scope === "all" ? allPlansCards : monthlyDuesCards)({ ...feeds, pending });
  return (
    <>
      <Tabs value={scope} onValueChange={setScope} variant="section" className="mb-3">
        <TabList scrollable aria-label="Recurring scope">
          {SCOPES.map(([key, label]) => <Tab key={key} value={key}>{label}</Tab>)}
        </TabList>
      </Tabs>
      <div className="md:grid md:grid-cols-2 md:gap-3">
        {cards.map(({ title, sub, body }, i) => <FoldCard key={i} title={title} sub={sub}>{body}</FoldCard>)}
      </div>
    </>
  );
}
