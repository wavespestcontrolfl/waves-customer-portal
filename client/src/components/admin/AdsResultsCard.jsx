// admin-ui-standard: v1
import { useEffect, useMemo, useState } from "react";
import { Button, Card } from "../ui";
import { formatETDateOnly } from "../../lib/timezone";

// Ads -> Dashboard: read-only "Ad results" card (owner 2026-11-23, plan v2). One line per campaign with its days
// added up, and a per-day view under each. Counts only: no cost per lead, no return ratio. A paid customer is one
// with a paid invoice on or after the lead day; "Paid 90 d" is what they paid in the 90 days after it.

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const PERIODS = ["30d", "90d", "180d"];
const DEFAULT_PERIOD = "90d";
const SUM_KEYS = [
  "spend", "clicks", "leads", "calls", "booked", "paid_customers", "plan_customers", "one_time_customers",
  "paid90", "cancels",
];
const DAY_FORMAT = { month: "short", day: "numeric", year: "numeric" };
const PLATFORM_NAMES = { google_ads: "Google Ads", google_lsa: "Google LSA", facebook: "Facebook" };

const authHeaders = () => ({
  Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
  "Content-Type": "application/json",
});
const money = (n) => `$${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const count = (n) => Number(n || 0).toLocaleString("en-US");

export function rollUp(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.campaign_id || `none:${row.platform || ""}`;
    if (!groups.has(key)) {
      groups.set(key, { key, campaign_id: row.campaign_id, campaign: row.campaign, platform: row.platform, days: [], total: Object.fromEntries(SUM_KEYS.map((k) => [k, 0])) });
    }
    const g = groups.get(key);
    g.days.push(row);
    for (const k of SUM_KEYS) g.total[k] += Number(row[k]) || 0;
  }
  const out = [...groups.values()];
  for (const g of out) g.days.sort((a, b) => b.date.localeCompare(a.date));
  return out.sort((a, b) => b.total.spend - a.total.spend || a.campaign.localeCompare(b.campaign));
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
    ["Paid 90 d", money(data.paid90)],
    ["Cancels", count(data.cancels)],
  ];
  return (
    <div className="grid grid-cols-3 sm:grid-cols-5 lg:grid-cols-9 gap-2 text-ui-body u-nums">
      {items.map(([label, val]) => (
        <div key={label} className="min-w-0">
          <div className="text-ink-secondary">{label}</div>
          <div className="font-medium text-ink-primary">{val}</div>
        </div>
      ))}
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
        <span>{name}</span>
        <span aria-hidden="true" className="text-ink-secondary shrink-0">{open ? "−" : "+"}</span>
      </button>
      <div className="mt-1">
        <MetricGrid data={group.total} />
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
  }, [period]);

  const groups = useMemo(() => (data ? rollUp(data.rows) : []), [data]);

  return (
    <Card className="p-4 flex flex-col gap-3" data-qa="ads-results-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-18 font-medium text-ink-primary">Ad results</h2>
        <div role="group" aria-label="Period" className="flex flex-wrap gap-2">
          {PERIODS.map((p) => (
            <Button key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}>
              {p.replace("d", " days")}
            </Button>
          ))}
        </div>
      </div>
      <div className="text-ui-body text-ink-secondary">
        Counts and 90-day paid totals by first lead day. Tracked funnel leads only.
      </div>
      {state === "loading" && <div className="text-ui-body text-ink-secondary">Loading.</div>}
      {state === "error" && <div className="text-ui-body text-alert-fg">Ad results could not load: {message}</div>}
      {state === "ready" && groups.length === 0 && (
        <div className="text-ui-body text-ink-secondary">No ad spend or leads in this period.</div>
      )}
      {state === "ready" && groups.length > 0 && (
        <div className="flex flex-col" aria-label="Ad results by campaign">
          {groups.map((g) => <CampaignResultRow key={g.key} group={g} />)}
          <div className="border-t border-zinc-200 pt-3 mt-1">
            <div className="text-ui-body font-medium text-ink-primary mb-2">All campaigns</div>
            <MetricGrid data={data.totals} />
          </div>
        </div>
      )}
    </Card>
  );
}
