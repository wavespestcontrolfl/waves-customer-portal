import { Fragment, useEffect, useMemo, useState } from "react";
import { Button, Card, Table, TBody, TD, TH, THead, TR } from "../ui";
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
const RESPONSE_KEYS = ["within", "later", "noContact", "unknown"];
const DAY_FORMAT = { month: "short", day: "numeric", year: "numeric" };

function authHeaders() {
  return {
    Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
    "Content-Type": "application/json",
  };
}

const money = (n) => `$${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const count = (n) => Number(n || 0).toLocaleString("en-US");

const PLATFORM_NAMES = { google_ads: "Google Ads", google_lsa: "Google LSA", facebook: "Facebook" };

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
    <div className="u-nums">
      <div className="min-[1101px]:whitespace-nowrap text-ink-primary">
        Within {mins}m: {count(response.within)} · Later: {count(response.later)}
      </div>
      <div className="min-[1101px]:whitespace-nowrap text-ink-secondary">
        None verified: {count(response.noContact)} · Unknown: {count(response.unknown)}
      </div>
    </div>
  );
}

function Cells({ data }) {
  return (
    <>
      <TD data-label="Booked" className="text-ui-body text-right font-medium text-ink-primary" nums>{count(data.booked)}</TD>
      <TD data-label="Collected 90 d" className="text-ui-body text-right font-medium text-ink-primary whitespace-nowrap" nums>{money(data.paid90)}</TD>
      <TD className="text-ui-body">
        <span className="text-ink-secondary min-[1101px]:hidden">First staff contact</span>
        <ResponseSummary leads={data.leads} response={data.response} />
      </TD>
      <TD data-label="Leads" className="text-ui-body text-right" nums>{count(data.leads)}</TD>
      <TD data-label="Calls" className="text-ui-body text-right" nums>{count(data.calls)}</TD>
      <TD data-label="Spend" className="text-ui-body text-right whitespace-nowrap" nums>{money(data.spend)}</TD>
      <TD data-label="Clicks" className="text-ui-body text-right" nums>{count(data.clicks)}</TD>
      <TD data-label="Paid" className="text-ui-body text-right" nums>{count(data.paid_customers)}</TD>
      <TD data-label="Plan / one-time" className="text-ui-body text-right whitespace-nowrap" nums>
        {count(data.plan_customers)} / {count(data.one_time_customers)}
      </TD>
      <TD data-label="Cancels" className="text-ui-body text-right" nums>{count(data.cancels)}</TD>
    </>
  );
}

function CampaignRows({ group }) {
  const [open, setOpen] = useState(false);
  const name = group.campaign_id ? group.campaign : `${group.campaign} · ${PLATFORM_NAMES[group.platform] || group.platform || "unknown"}`;
  const label = `${open ? "Hide" : "Show"} days for ${name}`;
  return (
    <Fragment>
      <TR>
        <TD className="text-ui-body">
          <button
            type="button"
            aria-expanded={open}
            aria-label={label}
            onClick={() => setOpen((v) => !v)}
            className="inline-flex min-h-[44px] items-center gap-2 text-left font-medium text-ink-primary [overflow-wrap:anywhere]"
          >
            <span aria-hidden="true">{open ? "−" : "+"}</span>
            {name}
          </button>
        </TD>
        <Cells data={group.total} />
      </TR>
      {open &&
        group.days.map((day) => (
          <TR key={`${group.key}|${day.date}`} className="bg-zinc-50">
            <TD className="text-ui-body [padding-left:32px]">
              <div>{formatETDateOnly(day.date, DAY_FORMAT)}</div>
              {day.customers?.length > 0 && (
                <div className="text-ui-body text-ink-secondary">
                  Paid: {day.customers.map((c) => `${String(c.customer_id).slice(0, 8)} (${c.plan ? "plan" : "one-time"}${c.service ? `, ${c.service}` : ""})`).join("; ")}
                </div>
              )}
            </TD>
            <Cells data={day} />
          </TR>
        ))}
    </Fragment>
  );
}

function CampaignTable({ groups, totals }) {
  return (
    <Table layout="records" aria-label="Ad results by campaign">
      <THead>
        <TR>
          <TH className="text-ui-body">Campaign</TH>
          <TH className="text-ui-body text-right">Booked</TH>
          <TH className="text-ui-body text-right whitespace-nowrap">Collected 90 d</TH>
          <TH className="text-ui-body whitespace-nowrap">First staff contact</TH>
          <TH className="text-ui-body text-right">Leads</TH>
          <TH className="text-ui-body text-right">Calls</TH>
          <TH className="text-ui-body text-right">Spend</TH>
          <TH className="text-ui-body text-right">Clicks</TH>
          <TH className="text-ui-body text-right">Paid</TH>
          <TH className="text-ui-body text-right whitespace-nowrap">Plan / one-time</TH>
          <TH className="text-ui-body text-right">Cancels</TH>
        </TR>
      </THead>
      <TBody>
        {groups.map((g) => (
          <CampaignRows key={g.key} group={g} />
        ))}
        <TR>
          <TD className="text-ui-body font-medium">All campaigns</TD>
          <Cells data={totals} />
        </TR>
      </TBody>
    </Table>
  );
}

export default function AdsResultsCard() {
  // state: "loading" | "error" | "ready"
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
    return () => {
      cancelled = true;
    };
  }, [period]);

  const groups = useMemo(() => (data ? rollUp(data.rows) : []), [data]);

  return (
    <Card className="[padding:16px_20px] [margin-bottom:24px]" data-qa="ads-results-card">
      <div className="flex flex-wrap items-center justify-between [gap:8px_16px]">
        <h2 className="text-18 font-medium text-zinc-900 [margin:0]">Ad results</h2>
        <div role="group" aria-label="Period" className="flex [gap:4px]">
          {PERIODS.map((p) => (
            <Button key={p} density="comfortable" variant="secondary" aria-pressed={p === period}
              onClick={() => setPeriod(p)} className="px-3">
              {p.replace("d", " days")}
            </Button>
          ))}
        </div>
      </div>
      <details className="text-ui-body text-ink-secondary mb-2 space-y-1">
        <summary className="min-h-[44px] cursor-pointer py-3 u-focus-ring">How we count results</summary>
        <p className="[margin:0]">
          Collected 90 d shows net payments and deposits after refunds, from lead day through day 90.
          Each customer’s collections go to their first lead in this period. Bookings include repeat bookings.
        </p>
        <p className="[margin:0]">
          First staff contact excludes automation. “None verified” means we found no staff contact.
          “Unknown” means we can’t judge the timing or the lead falls outside tracking.
        </p>
        <p className="[margin:0]">
          Calls include linked leads only. Call linking began August 9, 2026. Unlinked Local Services calls and messages are excluded.
          Plan and one-time counts use each customer’s current status.
        </p>
      </details>
      {state === "loading" && <div className="text-ui-body text-ink-secondary">Loading.</div>}
      {state === "error" && <div className="text-ui-body text-ink-secondary">Ad results could not load: {message}</div>}
      {state === "ready" && groups.length === 0 && (
        <div className="text-ui-body text-ink-secondary">
          No ad spend or leads in this period.
        </div>
      )}
      {state === "ready" && groups.length > 0 && (
        <CampaignTable groups={groups} totals={data.totals} />
      )}
    </Card>
  );
}
