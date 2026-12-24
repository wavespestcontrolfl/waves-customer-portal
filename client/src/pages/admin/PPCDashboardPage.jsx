// admin-ui-standard: v1
import { useState, useEffect, useMemo, useCallback } from "react";
import AdminLink from "../../components/admin/AdminLink";
import { ActionFeedback, Badge, Button, buttonStyles, Card as UiCard, UiSurface } from "../../components/ui";
import AdsHealthCard from "../../components/admin/AdsHealthCard";
import AdsResultsCard from "../../components/admin/AdsResultsCard";
import { SourceLabel } from "../../components/admin/brandMarks";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const PERIOD_METRICS = ["spend", "conversionValue", "conversions", "clicks", "impressions"];

function adminFetch(path) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
  }).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  });
}

const isCpaUnavailable = (c) => Boolean(
  c?.cpaUnavailable || c?.performanceMaxPresent || c?.metadata?.performance_max_present === true,
);

function ranInPeriod(c, period) {
  if (c.status === "active") return true;
  const p = c[period];
  return Boolean(p && PERIOD_METRICS.some((k) => Number(p[k]) > 0));
}

function IntegrationsLink() {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline border-zinc-200 px-3.5 py-2.5 text-ui-body text-ink-secondary">
      <span>Ad platform connections and sync status live in Settings &gt; Integrations.</span>
      <AdminLink
        href="/admin/settings?tab=integrations&category=ads"
        className="font-medium text-[var(--waves-ocean)] underline"
      >
        Open Integrations
      </AdminLink>
    </div>
  );
}

const fmt = (n, d = 0) => (n == null ? "--" : Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
const fmtMoney = (n) => (n == null ? "--" : `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const fmtPct = (n) => (n == null ? "--" : `${Number(n).toFixed(1)}%`);

function roasToneClass(roas) {
  if (!Number.isFinite(roas)) return "text-ink-primary";
  if (roas >= 2) return "text-ink-primary";
  if (roas >= 1) return "text-amber-700";
  return "text-alert-fg";
}

function KpiTile({ label, value, sub, metric, toneClass = "text-ink-primary" }) {
  return (
    <UiCard className="p-4 flex flex-col gap-1">
      <div className="text-ui-body text-ink-secondary">{label}</div>
      <div data-metric={metric} className={`text-[22px] font-medium u-nums ${toneClass}`}>{value}</div>
      {sub && <div className="text-ui-body text-ink-secondary">{sub}</div>}
    </UiCard>
  );
}

function computeTotals(campaigns) {
  const active = campaigns.filter((c) => c.status === "active");
  const ran = campaigns.filter((c) => ranInPeriod(c, "last7d"));
  const spent = ran.reduce((s, c) => s + (c.last7d?.spend || 0), 0);
  const budget = active.reduce((s, c) => s + Number(c.daily_budget_base ?? c.daily_budget_current ?? 0) * 7, 0);
  const revenue = ran.reduce((s, c) => s + (c.last7d?.conversionValue || 0), 0);
  const conversions = ran.reduce((s, c) => s + (c.last7d?.conversions || 0), 0);
  const clicks = ran.reduce((s, c) => s + (c.last7d?.clicks || 0), 0);
  const impressions = ran.reduce((s, c) => s + (c.last7d?.impressions || 0), 0);
  const cplUnavailable = ran.some((c) => isCpaUnavailable(c) && ((c.last7d?.spend || 0) > 0 || (c.last7d?.conversions || 0) > 0));
  return { spent, budget, revenue, conversions, clicks, impressions, cplUnavailable };
}

const GOOGLE_CHANNEL_TYPES = {
  2: "Search", 3: "Display", 4: "Shopping", 6: "Video", 8: "Local",
  9: "Smart", 10: "Performance Max", 11: "Local Services", 14: "Demand Gen",
};

function campaignSubtitle(c) {
  const type = /^\d+$/.test(String(c.campaign_type ?? ""))
    ? GOOGLE_CHANNEL_TYPES[Number(c.campaign_type)]
    : c.campaign_type;
  return [c.target_area, type].filter(Boolean).join(" · ");
}

function budgetModeBadge(mode) {
  if (!mode) return null;
  if (mode === "base") return { label: "Base", tone: "neutral", cls: "text-green-700" };
  if (mode === "spent") return { label: "Spent", tone: "neutral", cls: "text-amber-700" };
  if (mode === "stop") return { label: "Stop", tone: "alert", cls: "" };
  return { label: mode, tone: "neutral", cls: "" };
}

function statusBadgeMeta(status) {
  if (status === "active") return { label: "Active", tone: "strong" };
  if (status === "paused") return { label: "Paused", tone: "neutral" };
  return { label: status || "Unknown", tone: "neutral" };
}

function CampaignRow({ campaign }) {
  const p = campaign.last7d || {};
  const roas = p.spend > 0 ? p.conversionValue / p.spend : NaN;
  const cpa = isCpaUnavailable(campaign) ? null : p.conversions > 0 ? p.spend / p.conversions : null;
  const ctr = p.impressions > 0 ? (p.clicks / p.impressions) * 100 : null;
  const badge = statusBadgeMeta(campaign.status);
  const modeBadge = budgetModeBadge(campaign.budget_mode);
  const subtitle = campaignSubtitle(campaign);
  const stats = [
    ["Budget/day", fmtMoney(campaign.daily_budget_current)],
    ["7d spend", fmtMoney(p.spend)],
    ["7d value", fmtMoney(p.conversionValue), "revenue"],
    ["7d ROAS", Number.isFinite(roas) && roas > 0 ? `${roas.toFixed(1)}x` : "--", "roas", roasToneClass(roas)],
    ["CPA", cpa != null ? fmtMoney(cpa) : "--"],
    ["Conv / Clicks", `${p.conversions || 0} / ${p.clicks != null ? fmt(p.clicks) : "--"}`],
    ["CTR", ctr != null ? fmtPct(ctr) : "--"],
  ];
  return (
    <div className="border-t border-zinc-200 py-3 first:border-t-0 first:pt-0 last:pb-0 flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-ui-body font-medium text-ink-primary"><SourceLabel kind={campaign.platform}>{campaign.campaign_name}</SourceLabel></div>
          {subtitle && <div className="text-ui-body text-ink-secondary">{subtitle}</div>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {modeBadge && <Badge tone={modeBadge.tone} className={modeBadge.cls}>{modeBadge.label}</Badge>}
          <Badge tone={badge.tone}>{badge.label}</Badge>
        </div>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 text-ui-body u-nums">
        {stats.map(([label, value, metric, tone]) => (
          <div key={label} className="min-w-0">
            <div className="text-ink-secondary">{label}</div>
            <div data-metric={metric} className={`font-medium ${tone || "text-ink-primary"}`}>{value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function CampaignsCard({ campaigns }) {
  const [showPaused, setShowPaused] = useState(false);
  const active = campaigns.filter((c) => c.status === "active");
  const paused = campaigns.filter((c) => c.status !== "active");
  const visible = active.length === 0 || showPaused ? [...active, ...paused] : active;
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-18 font-medium text-ink-primary">Campaigns</h2>
        <span className="text-ui-body text-ink-secondary u-nums">
          {active.length} active{paused.length > 0 ? ` · ${paused.length} paused` : ""}
        </span>
      </div>
      <div className="flex flex-col">
        {visible.map((c) => <CampaignRow key={c.id} campaign={c} />)}
      </div>
      {active.length > 0 && paused.length > 0 && (
        <div>
          <Button variant="ghost" aria-expanded={showPaused} onClick={() => setShowPaused((v) => !v)}>
            {showPaused ? "Hide paused" : `Show ${paused.length} paused`}
          </Button>
        </div>
      )}
    </UiCard>
  );
}

function LsaLeadsRow({ summary }) {
  if (!summary) return null;
  return (
    <div data-qa="lsa-leads-row" className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-zinc-200 u-nums">
      <div>
        <div data-metric="lsa-leads" className="text-22 font-medium text-ink-primary">{summary.leads}</div>
        <div className="text-ui-body text-ink-secondary">LEADS</div>
        <div className="text-ui-body text-ink-secondary">{summary.matched} of {summary.leads} matched</div>
      </div>
      <div>
        <div data-metric="lsa-booked" className="text-22 font-medium text-ink-primary">{summary.booked}</div>
        <div className="text-ui-body text-ink-secondary">BOOKED</div>
      </div>
      <div>
        <div data-metric="lsa-recurring" className="text-22 font-medium text-ink-primary">{summary.recurring}</div>
        <div className="text-ui-body text-ink-secondary">RECURRING</div>
      </div>
      <div>
        <div data-metric="lsa-cost-per-won" className="text-22 font-medium text-ink-primary">
          {summary.costPerWon == null ? "--" : fmtMoney(summary.costPerWon)}
        </div>
        <div className="text-ui-body text-ink-secondary">COST / WON</div>
        {summary.performanceMaxPresent && <div className="text-ui-body text-ink-secondary">PMax active — CPL n/a</div>}
      </div>
    </div>
  );
}

function PlatformSplit({ campaigns, lsaSummary }) {
  const cards = ["google_search", "google_lsa"].map((type) => {
    const label = type === "google_lsa" ? "Google LSA" : "Google Search Ads";
    const typeCamps = campaigns.filter(
      (c) => ranInPeriod(c, "last30d") && (c.campaign_type === type || (type === "google_search" && c.platform === "google_ads" && ["SEARCH", "2"].includes(c.campaign_type))),
    );
    if (type === "google_lsa" && !typeCamps.length) return null;
    const sp = typeCamps.reduce((s, c) => s + (c.last30d?.spend || 0), 0);
    const rv = typeCamps.reduce((s, c) => s + (c.last30d?.conversionValue || 0), 0);
    const ld = typeCamps.reduce((s, c) => s + (c.last30d?.conversions || 0), 0);
    return (
      <UiCard key={type} data-qa={`platform-${type}`} className="p-4 flex flex-col gap-3">
        <h2 className="m-0 text-18 font-medium text-ink-primary"><SourceLabel kind={type === "google_lsa" ? type : "google_ads"}>{label}</SourceLabel></h2>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 u-nums">
          <div>
            <div className="text-22 font-medium text-ink-primary">{fmtMoney(sp)}</div>
            <div className="text-ui-body text-ink-secondary">SPEND</div>
          </div>
          <div>
            <div data-metric="revenue" className="text-22 font-medium text-ink-primary">{fmtMoney(rv)}</div>
            <div className="text-ui-body text-ink-secondary">GOOGLE VALUE</div>
          </div>
          <div>
            <div className="text-22 font-medium text-ink-primary">{ld}</div>
            <div className="text-ui-body text-ink-secondary">CONVERSIONS</div>
          </div>
          <div>
            <div data-metric="roas" className="text-22 font-medium text-ink-primary">{sp > 0 ? `${(rv / sp).toFixed(1)}x` : "--"}</div>
            <div className="text-ui-body text-ink-secondary">GOOGLE ROAS</div>
          </div>
        </div>
        {type === "google_lsa" && <LsaLeadsRow summary={lsaSummary} />}
      </UiCard>
    );
  }).filter(Boolean);

  return <div className="ppc-platform-grid grid grid-cols-1 lg:grid-cols-2 gap-4">{cards}</div>;
}

function groupCampaigns30d(campaigns, keyFn) {
  const byGroup = new Map();
  for (const c of campaigns) {
    if (!ranInPeriod(c, "last30d")) continue;
    const name = keyFn(c) || "Other";
    const row = byGroup.get(name) || { name, count: 0, spend: 0, revenue: 0, conv: 0, cpaUnavailable: false };
    row.count += 1;
    row.spend += c.last30d?.spend || 0;
    row.revenue += c.last30d?.conversionValue || 0;
    row.conv += c.last30d?.conversions || 0;
    if (isCpaUnavailable(c)) row.cpaUnavailable = true;
    byGroup.set(name, row);
  }
  return [...byGroup.values()].sort((a, b) => b.revenue - a.revenue || b.spend - a.spend);
}

function BreakdownRow({ row }) {
  const roas = row.spend > 0 ? row.revenue / row.spend : NaN;
  const cpa = !row.cpaUnavailable && row.conv > 0 ? row.spend / row.conv : null;
  return (
    <li className="border-t border-zinc-200 py-3 first:border-t-0 first:pt-0 last:pb-0 flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-ui-body font-medium text-ink-primary">{row.name}</span>
        <span className="text-ui-body text-ink-secondary u-nums">
          {row.count} {row.count === 1 ? "campaign" : "campaigns"}
        </span>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-ui-body u-nums">
        <div>
          <div className="text-ink-secondary">30d spend</div>
          <div className="font-medium text-ink-primary">{fmtMoney(row.spend)}</div>
        </div>
        <div>
          <div className="text-ink-secondary">Conversions</div>
          <div className="font-medium text-ink-primary">{fmt(row.conv)}</div>
        </div>
        <div>
          <div className="text-ink-secondary">Reported value</div>
          <div data-metric="revenue" className="font-medium text-ink-primary">{fmtMoney(row.revenue)}</div>
        </div>
        <div>
          <div className="text-ink-secondary">Reported ROAS</div>
          <div data-metric="roas" className={`font-medium ${roasToneClass(roas)}`}>
            {Number.isFinite(roas) ? `${roas.toFixed(1)}x` : "--"}
          </div>
        </div>
        <div>
          <div className="text-ink-secondary">CPA</div>
          <div className="font-medium text-ink-primary">{cpa != null ? fmtMoney(cpa) : "--"}</div>
        </div>
      </div>
    </li>
  );
}

function Breakdowns30dCard({ campaigns }) {
  const [open, setOpen] = useState(false);
  const serviceRows = useMemo(() => groupCampaigns30d(campaigns, (c) => c.service_category), [campaigns]);
  const cityRows = useMemo(() => groupCampaigns30d(campaigns, (c) => c.target_area), [campaigns]);
  if (serviceRows.length === 0 && cityRows.length === 0) return null;
  return (
    <UiCard className="p-4 flex flex-col gap-3" data-qa="breakdowns-30d-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-18 font-medium text-ink-primary">30-day service &amp; city breakdown</h2>
        <Button variant="ghost" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? "Hide breakdown" : "Show breakdown"}
        </Button>
      </div>
      {open && (
        <div className="flex flex-col gap-5">
          {serviceRows.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="text-ui-body font-medium text-ink-primary">By service (30d)</div>
              <ul className="list-none m-0 p-0">
                {serviceRows.map((row) => <BreakdownRow key={row.name} row={row} />)}
              </ul>
            </div>
          )}
          {cityRows.length > 0 && (
            <div className="flex flex-col gap-2 border-t border-zinc-200 pt-4">
              <div className="text-ui-body font-medium text-ink-primary">By city (30d)</div>
              <ul className="list-none m-0 p-0">
                {cityRows.map((row) => <BreakdownRow key={row.name} row={row} />)}
              </ul>
            </div>
          )}
        </div>
      )}
    </UiCard>
  );
}

function CallMatchingRow({ onOpenCallBridge }) {
  return (
    <UiCard className="p-4 flex flex-wrap items-center justify-between gap-3">
      <div>
        <div className="text-ui-body font-medium text-ink-primary">Call matching (Bridge)</div>
        <div className="text-ui-body text-ink-secondary">Match Google Ads calls to CRM calls and run 31-90 day rescans.</div>
      </div>
      {onOpenCallBridge ? (
        <Button variant="ghost" onClick={onOpenCallBridge}>Open call matching</Button>
      ) : (
        <AdminLink href="/admin/ppc?tab=call-bridge" className={buttonStyles({ variant: "ghost", density: "comfortable" })}>
          Open call matching
        </AdminLink>
      )}
    </UiCard>
  );
}

// The campaigns read, when it is not simply done. A retry keeps the rest of the
// page in place: Ad results and Ad health have their own reads.
function CampaignsLoadState({ phase, onRetry }) {
  if (phase === "ready") return null;
  return (
    <UiCard className="p-4">
      {phase === "failed"
        ? <ActionFeedback error onRetry={onRetry}>Campaigns did not load.</ActionFeedback>
        : <ActionFeedback>Loading campaigns...</ActionFeedback>}
    </UiCard>
  );
}

export default function WavesPPCDashboard({ onOpenCallBridge } = {}) {
  // first | loading | ready | failed
  const [phase, setPhase] = useState("first");
  const [campaigns, setCampaigns] = useState([]);
  const [lsaSummary, setLsaSummary] = useState(null);

  const load = useCallback(() => {
    setPhase((current) => (current === "first" ? current : "loading"));
    return adminFetch("/admin/ads/campaigns")
      .then((campRes) => {
        setCampaigns(campRes?.campaigns || []);
        setLsaSummary(campRes?.lsaSummary || null);
        setPhase("ready");
      })
      .catch(() => {
        setCampaigns([]);
        setLsaSummary(null);
        setPhase("failed");
      });
  }, []);
  useEffect(() => { load(); }, [load]);

  const totals = useMemo(() => computeTotals(campaigns), [campaigns]);
  const roasNum = totals.spent > 0 ? totals.revenue / totals.spent : NaN;
  const overallROAS = Number.isFinite(roasNum) ? `${roasNum.toFixed(1)}x` : "--";
  const overallCPL = !totals.cplUnavailable && totals.conversions > 0 ? fmtMoney(totals.spent / totals.conversions) : "--";
  const overallCTR = totals.impressions > 0 ? fmtPct((totals.clicks / totals.impressions) * 100) : "--";

  if (phase === "first") {
    return <div className="py-12 text-center text-ui-body text-ink-secondary">Loading PPC dashboard...</div>;
  }
  const hasCampaigns = campaigns.length > 0;

  // Ad results, Ad health and Call matching each have their own read, so they
  // stay on screen when the campaigns read fails or returns nothing.
  return (
    <UiSurface className="flex flex-col gap-5 pb-8">
      <IntegrationsLink />
      <CampaignsLoadState phase={phase} onRetry={load} />

      {hasCampaigns && (
        <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
          <KpiTile label="7-Day Spend" value={fmtMoney(totals.spent)} sub={`of ${fmtMoney(totals.budget)} base budget`} />
          <KpiTile label="Reported value (7d)" value={fmtMoney(totals.revenue)} sub="ad-platform conversion value, not booked revenue" metric="revenue" />
          <KpiTile label="Reported ROAS" value={overallROAS} sub="return on ad spend" metric="roas" toneClass={roasToneClass(roasNum)} />
          <KpiTile label="Conversions" value={fmt(totals.conversions)} sub={`${fmt(totals.clicks)} clicks`} />
          <KpiTile label="Cost per reported conversion" value={overallCPL} sub={totals.cplUnavailable ? "unavailable — LSA includes PMax" : "all campaigns"} />
          <KpiTile label="Avg CTR" value={overallCTR} sub="search campaigns" />
        </div>
      )}

      <AdsResultsCard />
      {hasCampaigns ? (
        <>
          <CampaignsCard campaigns={campaigns} />
          <PlatformSplit campaigns={campaigns} lsaSummary={lsaSummary} />
        </>
      ) : phase === "ready" && (
        <UiCard className="p-8 text-center flex flex-col gap-2">
          <div className="text-18 font-medium text-ink-primary">No Campaigns Yet</div>
          <div className="text-ui-body text-ink-secondary">
            Connect your Google Ads account and add campaigns to start tracking PPC performance.
          </div>
        </UiCard>
      )}
      <AdsHealthCard />
      <Breakdowns30dCard campaigns={campaigns} />
      <CallMatchingRow onOpenCallBridge={onOpenCallBridge} />
    </UiSurface>
  );
}
