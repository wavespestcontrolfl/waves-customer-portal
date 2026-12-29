// admin-ui-standard: v1
import { useState, useEffect, useCallback } from "react";
import AdminLink from "../../components/admin/AdminLink";
import { ActionFeedback, Badge, Button, buttonStyles, Card as UiCard, UiSurface } from "../../components/ui";
import AdsCampaignControls from "../../components/admin/AdsCampaignControls";
import AdsHealthCard from "../../components/admin/AdsHealthCard";
import { SourceLabel } from "../../components/admin/brandMarks";
import ChartsTab from "../../components/dashboard/ChartsTab";
import { ppcSlides } from "./ppc-slides";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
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

const fmt = (n, d = 0) => (n == null ? "--" : Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
const fmtMoney = (n) => (n == null ? "--" : `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const fmtPct = (n) => (n == null ? "--" : `${Number(n).toFixed(1)}%`);

function roasToneClass(roas) {
  if (!Number.isFinite(roas)) return "text-ink-primary";
  if (roas >= 2) return "text-ink-primary";
  if (roas >= 1) return "text-amber-700";
  return "text-alert-fg";
}

const GOOGLE_CHANNEL_TYPES = {
  2: "Search", 3: "Display", 4: "Shopping", 6: "Video", 8: "Local",
  9: "Smart", 10: "Performance Max", 11: "Local Services", 14: "Demand Gen",
};

const STORED_TYPES = { google_lsa: "Local Services", google_search: "Search" };

// The type is stored as Google's number, Meta's objective (OUTCOME_TRAFFIC) or our own key.
function campaignType(stored) {
  const raw = String(stored ?? "");
  if (/^\d+$/.test(raw)) return GOOGLE_CHANNEL_TYPES[Number(raw)];
  if (STORED_TYPES[raw]) return STORED_TYPES[raw];
  const words = raw.replace(/^OUTCOME_/, "").replace(/_/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// The Google Ads mark already says Search. Any other type, such as Performance Max, has the same mark and keeps its word.
function campaignSubtitle(c) {
  const type = campaignType(c.campaign_type);
  return [c.target_area, type === "Search" ? "" : type].filter(Boolean).join(" · ");
}

function budgetModeBadge(mode) {
  if (!mode || mode === "base") return null;
  if (mode === "spent") return { label: "Spent", tone: "neutral", cls: "text-amber-700" };
  if (mode === "stop") return { label: "Stop", tone: "alert", cls: "" };
  return { label: mode, tone: "neutral", cls: "" };
}

// Owner 2026-12-29: a flashing green dot while the campaign runs, a red dot when it does not.
function CampaignStatus({ status }) {
  if (status === "active") return <Badge active style={{ color: "var(--waves-ring-quality)" }}>Active</Badge>;
  return <Badge style={{ backgroundColor: "var(--waves-ring-alert)", color: "inherit" }}>Inactive</Badge>;
}

function CampaignRow({ campaign, onChanged }) {
  const p = campaign.last7d || {};
  const roas = p.spend > 0 ? p.conversionValue / p.spend : NaN;
  const cpa = isCpaUnavailable(campaign) ? null : p.conversions > 0 ? p.spend / p.conversions : null;
  const ctr = p.impressions > 0 ? (p.clicks / p.impressions) * 100 : null;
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
          <CampaignStatus status={campaign.status} />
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
      <AdsCampaignControls campaign={campaign} onChanged={onChanged} />
    </div>
  );
}

function CampaignsCard({ campaigns, onChanged }) {
  const [showPaused, setShowPaused] = useState(false);
  const active = campaigns.filter((c) => c.status === "active");
  const paused = campaigns.filter((c) => c.status !== "active");
  // A campaign just paused stays in view, with Start in reach.
  const changed = (id, patch) => {
    if (patch.status === "paused") setShowPaused(true);
    onChanged(id, patch);
  };
  const visible = active.length === 0 || showPaused ? [...active, ...paused] : active;
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-18 font-medium text-ink-primary">Campaigns</h2>
        <span className="text-ui-body text-ink-secondary u-nums">
          {active.length} active{paused.length > 0 ? ` · ${paused.length} inactive` : ""}
        </span>
      </div>
      <div className="flex flex-col">
        {visible.map((c) => <CampaignRow key={c.id} campaign={c} onChanged={changed} />)}
      </div>
      {active.length > 0 && paused.length > 0 && (
        <div>
          <Button variant="ghost" aria-expanded={showPaused} onClick={() => setShowPaused((v) => !v)}>
            {showPaused ? "Hide inactive" : "Show inactive"}
          </Button>
        </div>
      )}
    </UiCard>
  );
}

function CallMatchingRow({ onOpenCallBridge }) {
  return (
    <UiCard className="p-4 flex flex-wrap items-center justify-between gap-3">
      <div className="text-ui-body font-medium text-ink-primary">Call matching</div>
      {onOpenCallBridge ? (
        <Button aria-label="Open call matching" onClick={onOpenCallBridge}>Open</Button>
      ) : (
        <AdminLink href="/admin/ppc?tab=call-bridge" aria-label="Open call matching" className={buttonStyles({ density: "comfortable" })}>
          Open
        </AdminLink>
      )}
    </UiCard>
  );
}

// The campaigns read, when it is not simply done. A retry keeps the rest of the
// page in place: the charts and Ad health have their own reads.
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
  const [phase, setPhase] = useState("loading"); // loading | ready | failed
  const [campaigns, setCampaigns] = useState([]);

  const load = useCallback(() => {
    setPhase("loading");
    return adminFetch("/admin/ads/campaigns")
      .then((campRes) => {
        setCampaigns(campRes?.campaigns || []);
        setPhase("ready");
      })
      .catch(() => {
        setCampaigns([]);
        setPhase("failed");
      });
  }, []);
  useEffect(() => { load(); }, [load]);
  const changeCampaign = (id, patch) => setCampaigns((list) => list.map((c) => (c.id === id ? { ...c, ...patch } : c)));

  // The charts, Ad health and Call matching each have their own read, so they
  // stay on screen when the campaigns read fails or returns nothing.
  return (
    <UiSurface className="flex flex-col gap-5 pb-8">
      <ChartsTab path="/admin/ads/charts" usual="90d" slides={ppcSlides} />
      <CampaignsLoadState phase={phase} onRetry={load} />
      {campaigns.length > 0 && <CampaignsCard campaigns={campaigns} onChanged={changeCampaign} />}
      <AdsHealthCard />
      <CallMatchingRow onOpenCallBridge={onOpenCallBridge} />
    </UiSurface>
  );
}
