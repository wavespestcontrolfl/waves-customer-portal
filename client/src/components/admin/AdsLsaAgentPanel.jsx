// admin-ui-standard: v1
// The Local Services agent on the Routes tab: what it wants for the open places, and what the paid leads cost and brought
// (owner 2026-12-30: "we should have results ... where we can start judging this"). Read only: it comes with GET /admin/ads/route-fill.
import { useState } from "react";
import { Badge, Button, Card } from "../ui";
import { BarRows, Exhibit } from "../dashboard/exhibits";
import SmoothLine from "../dashboard/SmoothLine";
import { lsaAgentHeadline, lsaLeadsHeadline } from "../../lib/adsHeadlines";
import { count, dollars } from "../../lib/chartHeadlines";
import { formatETDateOnly } from "../../lib/timezone";

const MODE = { shadow: "Watch only", true: "Live", restore: "Restoring" };
const BIDDING = { max_per_lead: "Max per lead", maximize_leads: "Maximize leads" };
const CHANGES_SHOWN = 7;
const dayName = (ymd) => formatETDateOnly(ymd, { month: "short", day: "numeric" });
const week = (n) => `${dollars(n)} a week`;
const openOf = (day, mattOnly) => (mattOnly ? day.mattOpen : day.open);
const customers = (n) => `${count(n)} ${n === 1 ? "customer" : "customers"}`;

// Why a big gap gets no higher budget yet.
const RAISE_NEEDS = {
  calls: ({ callsToGo }) => `${count(callsToGo)} more paid ${callsToGo === 1 ? "call" : "calls"}`,
  missed: () => "A week with no missed call",
  no_customers: () => "A new customer from last week's calls",
  recent: () => "A week since the last raise",
  budget_unknown: () => "The budget from Google",
};

function wants({ areas, lines, spend }) {
  const rows = [["Areas", areas.length ? areas.join(", ") : "No change"], ["Services", lines ? lines.join(", ") : "All"]];
  if (!spend) return rows;
  if (spend.weekNow != null && Math.round(spend.weekNow) !== spend.week) rows.push(["Budget now", week(spend.weekNow)]);
  rows.push(["Bidding", BIDDING[spend.bidding]]);
  if (spend.wait) rows.push(["Raise needs", RAISE_NEEDS[spend.wait](spend)]);
  return rows;
}

function Rows({ rows }) {
  return (
    <dl className="m-0">
      {rows.map(([label, value], i) => (
        <div key={`${label}${i}`} className="flex items-baseline justify-between gap-4 border-t border-zinc-200 py-2 text-ui-body first:border-t-0">
          <dt className="shrink-0 text-ink-secondary">{label}</dt>
          <dd className="m-0 text-right text-ink-primary u-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

// The days the plan changed, or could not be made, newest first. The open places of every day are in the line above.
export function changesOf(days) {
  const rows = [];
  let last = null;
  for (const day of days) {
    if (day.problem) rows.push({ date: day.date, problem: day.problem });
    if (!day.areas.length) continue;
    const now = [day.areas.join(", "), day.lines ? day.lines.join(", ") : "All services", day.spend && week(day.spend.week)];
    const changed = last ? now.filter((part, i) => part && part !== last[i]) : [];
    if (changed.length) rows.push({ date: day.date, text: changed.join(" · ") });
    last = now;
  }
  return rows.reverse();
}

function Changes({ days }) {
  const [all, setAll] = useState(false);
  const changes = changesOf(days);
  if (!changes.length) return null;
  return (
    <section className="flex flex-col gap-2">
      <h3 className="m-0 text-ui-body font-medium text-ink-primary">Changes</h3>
      <Rows rows={changes.slice(0, all ? changes.length : CHANGES_SHOWN).map(({ date, problem, text }) => [dayName(date), problem ? <span className="text-alert-fg">{problem}</span> : text])} />
      {changes.length > CHANGES_SHOWN && !all && <div><Button variant="ghost" onClick={() => setAll(true)}>Load</Button></div>}
    </section>
  );
}

function Leads({ leads: { total, areas } }) {
  if (!total.leads) return null;
  return (
    <Exhibit card={false} headline={lsaLeadsHeadline(total)}>
      <BarRows rows={areas.map((a) => ({
        key: a.area || "unknown", label: a.area || "Area not known", amount: a.spend,
        value: [a.costed ? dollars(a.spend) : "Cost not in yet", `${count(a.leads)} ${a.leads === 1 ? "lead" : "leads"}`, a.customers && customers(a.customers), a.firstSales && `${dollars(a.firstSales)} first jobs`].filter(Boolean).join(" · "),
      }))} />
    </Exhibit>
  );
}

export default function AdsLsaAgentPanel({ agent }) {
  if (!agent) return null;
  if (agent.failed) return <Card className="p-4"><div role="alert" className="text-ui-body text-alert-fg">The Local Services agent did not load.</div></Card>;
  const { mode, mattOnly, days, leads } = agent;
  const today = days.at(-1);
  const counted = days.filter((day) => openOf(day, mattOnly) != null);
  return (
    <Card className="p-4 flex flex-col gap-5" data-testid="lsa-agent">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-ui-body font-medium text-ink-primary">Local Services agent</h2>
        <Badge tone={mode === "true" ? "strong" : "neutral"}>{MODE[mode]}</Badge>
      </div>
      {today.problem && <div role="alert" className="text-ui-body text-alert-fg">{today.problem}</div>}
      <div className="grid grid-cols-1 gap-x-8 gap-y-5 lg:grid-cols-2">
        {openOf(today, mattOnly) != null && (
          <div className="flex flex-col gap-4">
            <Exhibit card={false} headline={lsaAgentHeadline({ open: openOf(today, mattOnly), spend: today.spend }, mattOnly)}>
              {counted.length > 1 && <SmoothLine label="Open places by day" points={counted.map((day) => ({ key: day.date, name: dayName(day.date), label: dayName(day.date), value: openOf(day, mattOnly), text: count(openOf(day, mattOnly)) }))} />}
            </Exhibit>
            <Rows rows={wants(today)} />
          </div>
        )}
        <div className="flex flex-col gap-5">
          {leads && <Leads leads={leads} />}
          <Changes days={days} />
        </div>
      </div>
    </Card>
  );
}
