// admin-ui-standard: v1
import { useEffect, useMemo, useState } from "react";
import { ActionFeedback, Button, Card } from "../ui";
import { SourceLabel } from "./brandMarks";
import { BarList, CHART_SUCCESS, CHART_WARN, ChartFigures } from "../dashboard/chartPrimitives";
import { formatETDateOnly } from "../../lib/timezone";

// Ads -> Dashboard: read-only "Ad results" card (owner 2026-11-23, plan v2). One line per campaign with its days
// added up, and a per-day view under each. Counts only: no cost per lead, no return ratio. A paid customer is one
// with a paid invoice on or after the lead day. Collections follow the server’s attribution window.

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const PERIODS = ["30d", "90d", "180d"];
const DEFAULT_PERIOD = "90d";
const SUM_KEYS = [
  "spend", "clicks", "leads", "calls", "booked", "paid_customers", "plan_customers", "one_time_customers",
  "paid90", "cancels",
];
const RESPONSE_KEYS = ["within", "later", "noContact", "unknown"];
const DAY_FORMAT = { month: "short", day: "numeric", year: "numeric" };
const PLATFORM_NAMES = { google_ads: "Google Ads", google_lsa: "Google LSA", facebook: "Facebook" };

const authHeaders = () => ({
  Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
  "Content-Type": "application/json",
});
const money = (n) => `$${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const count = (n) => Number(n || 0).toLocaleString("en-US");

function validResponse(r) {
  return Boolean(r && typeof r === "object" && RESPONSE_KEYS.every((k) => Number.isFinite(r[k])));
}

function addResponse(current, next) {
  const base = current || { within: 0, later: 0, noContact: 0, unknown: 0, withinMinutes: next.withinMinutes ?? 15 };
  return {
    within: base.within + next.within,
    later: base.later + next.later,
    noContact: base.noContact + next.noContact,
    unknown: base.unknown + next.unknown,
    withinMinutes: base.withinMinutes,
  };
}

// Campaign lines, days added up. A customer is counted on one day only (the server credits their first lead), so the
// day numbers add up without counting anyone twice. Missing response on a lead-bearing day stays unavailable.
export function rollUp(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.campaign_id || `none:${row.platform || ""}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key, campaign_id: row.campaign_id, campaign: row.campaign, platform: row.platform,
        days: [], total: { ...Object.fromEntries(SUM_KEYS.map((k) => [k, 0])), response: null },
        missingResponse: false,
      });
    }
    const g = groups.get(key);
    g.days.push(row);
    for (const k of SUM_KEYS) g.total[k] += Number(row[k]) || 0;
    if (validResponse(row.response)) {
      g.total.response = addResponse(g.total.response, row.response);
    } else if ((Number(row.leads) || 0) > 0) {
      g.missingResponse = true;
    }
  }
  const out = [...groups.values()].map(({ missingResponse, ...g }) => {
    if (missingResponse) g.total.response = null;
    g.days.sort((a, b) => b.date.localeCompare(a.date));
    return g;
  });
  return out.sort((a, b) => b.total.spend - a.total.spend || a.campaign.localeCompare(b.campaign));
}

function ResponseSummary({ leads, response }) {
  const hasValid = validResponse(response);
  const leadCount = Number(leads) || 0;
  if (leadCount === 0 && (!hasValid || RESPONSE_KEYS.every((k) => response[k] === 0))) {
    return <span className="text-ink-secondary whitespace-nowrap">No leads</span>;
  }
  if (!hasValid) {
    return <span className="text-ink-secondary whitespace-nowrap">Timing unavailable</span>;
  }
  const mins = Number.isFinite(response.withinMinutes) ? response.withinMinutes : 15;
  return (
    <div className="flex flex-wrap gap-x-4 u-nums">
      <div className="text-ink-primary">
        Within {mins}m: {count(response.within)} · Later: {count(response.later)}
      </div>
      <div className="text-ink-secondary">
        None verified: {count(response.noContact)} · Unknown: {count(response.unknown)}
      </div>
    </div>
  );
}

function FirstContact({ data }) {
  return (
    <div className="col-span-full flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <span className="font-medium text-ink-primary">First staff contact</span>
      <ResponseSummary leads={data.leads} response={data.response} />
    </div>
  );
}

function MetricGrid({ data }) {
  const items = [
    ["Spend", money(data.spend)],
    ["Clicks", count(data.clicks)],
    ["Leads", count(data.leads)],
    ["Calls", count(data.calls)],
    ["Booked", count(data.booked)],
    ["Paid", count(data.paid_customers)],
    ["Plan / one-time", `${count(data.plan_customers)} / ${count(data.one_time_customers)}`],
    ["Collected 90 d", money(data.paid90)],
    ["Cancels", count(data.cancels)],
  ];
  return (
    <div className="grid grid-cols-3 sm:grid-cols-5 lg:grid-cols-9 gap-2 text-ui-body u-nums">
      {items.map(([label, val]) => (
        <div key={label} className="min-w-0">
          <div className="text-ink-secondary">{label}</div>
          <div className="font-medium text-ink-primary break-words">{val}</div>
        </div>
      ))}
      <FirstContact data={data} />
    </div>
  );
}

// A later step can outgrow the one before it (leads by phone, repeat bookings), so a share shows only when it is one.
const shareOf = (n, base, of) => (base > 0 && n <= base ? `${count(n)} · ${Math.round((n / base) * 100)}% of ${of}` : count(n));

// Totals as bars. A single day keeps the plain figures above.
function ResultBars({ data }) {
  return (
    <div className="flex flex-col gap-4 text-ui-body u-nums">
      <div className="grid grid-cols-1 gap-x-8 gap-y-4 lg:grid-cols-2">
        <div>
          <h3 className="m-0 mb-2 text-ui-body font-medium text-ink-secondary">From click to paying customer</h3>
          <BarList rows={[
            { label: "Clicks", amount: data.clicks, value: count(data.clicks) },
            { label: "Leads", amount: data.leads, value: shareOf(data.leads, data.clicks, "clicks") },
            { label: "Booked", amount: data.booked, value: shareOf(data.booked, data.leads, "leads") },
            { label: "Paid", amount: data.paid_customers, value: shareOf(data.paid_customers, data.booked, "booked"), color: CHART_SUCCESS },
          ]} />
        </div>
        <div>
          <h3 className="m-0 mb-2 text-ui-body font-medium text-ink-secondary">Money in and out</h3>
          <BarList rows={[
            { label: "Spend", amount: data.spend, value: money(data.spend), color: CHART_WARN },
            { label: "Collected 90 d", amount: data.paid90, value: money(data.paid90), color: CHART_SUCCESS },
          ]} />
        </div>
      </div>
      <ChartFigures items={[
        ["Calls", count(data.calls)],
        ["Plan / one-time", `${count(data.plan_customers)} / ${count(data.one_time_customers)}`],
        ["Cancels", count(data.cancels)],
      ]} />
      <FirstContact data={data} />
    </div>
  );
}

function CampaignResultRow({ group }) {
  const [open, setOpen] = useState(false);
  const name = group.campaign_id ? group.campaign : `${group.campaign} · ${PLATFORM_NAMES[group.platform] || group.platform || "unknown"}`;
  return (
    <div className="border-t border-zinc-200 py-3 first:border-t-0 first:pt-0">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${open ? "Hide" : "Show"} days for ${name}`}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 w-full items-center justify-between gap-2 text-left text-ui-body font-medium text-ink-primary u-focus-ring"
      >
        <SourceLabel kind={group.platform}>{name}</SourceLabel>
        <span aria-hidden="true" className="text-ink-secondary shrink-0">{open ? "−" : "+"}</span>
      </button>
      <div className="mt-1">
        <ResultBars data={group.total} />
      </div>
      {open && (
        <div className="mt-3 flex flex-col gap-2 pl-3 border-l-2 border-zinc-200">
          {group.days.map((day) => (
            <div key={`${group.key}|${day.date}`} className="waves-surface-tile p-3 flex flex-col gap-2">
              <div className="text-ui-body font-medium text-ink-primary">{formatETDateOnly(day.date, DAY_FORMAT)}</div>
              {day.customers?.length > 0 && (
                <div className="text-ui-body text-ink-secondary">
                  Paid: {day.customers.map((c) => `${String(c.customer_id).slice(0, 8)} (${c.plan ? "plan" : "one-time"}${c.service ? `, ${c.service}` : ""})`).join("; ")}
                </div>
              )}
              <MetricGrid data={day} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function AdsResultsCard() {
  const [state, setState] = useState("loading");
  const [period, setPeriod] = useState(DEFAULT_PERIOD);
  const [data, setData] = useState(null);
  const [message, setMessage] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    async function load() {
      try {
        const res = await fetch(`${API_BASE}/admin/ads/results?period=${period}`, { headers: authHeaders() });
        if (cancelled) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        if (cancelled) return;
        if (!body || !Array.isArray(body.rows) || !body.totals) throw new Error("Unexpected reply");
        setData(body);
        setState("ready");
      } catch (err) {
        if (cancelled) return;
        setMessage(err.message || "Request failed");
        setState("error");
      }
    }
    load();
    return () => { cancelled = true; };
  }, [period, attempt]);

  const groups = useMemo(() => (data ? rollUp(data.rows) : []), [data]);

  return (
    <Card className="p-4 flex flex-col gap-3" data-qa="ads-results-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-18 font-medium text-ink-primary">Ad results</h2>
        <div role="group" aria-label="Period" className="flex flex-wrap gap-2">
          {PERIODS.map((p) => (
            <Button key={p} density="comfortable" aria-pressed={p === period} onClick={() => setPeriod(p)} className="px-3">
              {p.replace("d", " days")}
            </Button>
          ))}
        </div>
      </div>
      <details className="text-ui-body text-ink-secondary space-y-1">
        <summary className="min-h-11 cursor-pointer py-3 u-focus-ring">How we count results</summary>
        <p className="m-0">
          Collected 90 d shows net payments and deposits after refunds, from lead day through day 90.
          Each customer’s collections go to their first lead in this period. Bookings include repeat bookings.
        </p>
        <p className="m-0">
          First staff contact excludes automation. “None verified” means we found no staff contact.
          “Unknown” means we can’t judge the timing or the lead falls outside tracking.
        </p>
        <p className="m-0">
          Calls include linked leads only. Call linking began August 9, 2026. Unlinked Local Services calls and messages are excluded.
          Plan and one-time counts use each customer’s current status.
        </p>
      </details>
      {state === "loading" && <div className="text-ui-body text-ink-secondary">Loading.</div>}
      {state === "error" && (
        <ActionFeedback error onRetry={() => setAttempt((n) => n + 1)}>Ad results could not load: {message}</ActionFeedback>
      )}
      {state === "ready" && groups.length === 0 && (
        <div className="text-ui-body text-ink-secondary">No ad spend or leads in this period.</div>
      )}
      {state === "ready" && groups.length > 0 && (
        <div className="flex flex-col" aria-label="Ad results by campaign">
          {groups.map((g) => <CampaignResultRow key={g.key} group={g} />)}
          <div className="border-t border-zinc-200 pt-3 mt-1">
            <div className="text-ui-body font-medium text-ink-primary mb-2">All campaigns</div>
            <ResultBars data={data.totals} />
          </div>
        </div>
      )}
    </Card>
  );
}
