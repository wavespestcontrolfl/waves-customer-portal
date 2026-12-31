// admin-ui-standard: v1
import { useState, useEffect, useCallback } from "react";
import AdminLink from "../../components/admin/AdminLink";
import { ActionFeedback, Badge, Button, buttonStyles, Card as UiCard, UiSurface } from "../../components/ui";
import AdsCampaignControls from "../../components/admin/AdsCampaignControls";
import AdsHealthCard from "../../components/admin/AdsHealthCard";
import { SourceLabel } from "../../components/admin/brandMarks";
import ChartsTab from "../../components/dashboard/ChartsTab";
import SliderCard from "../../components/dashboard/SliderCard";
import KeptRoom from "../../components/KeptRoom";
import { ppcSlides } from "./ppc-slides";
import { campaignSlides } from "./ppc-campaign-slides";
import { requestReason } from "../../lib/requestReason";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
function adminFetch(path) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
  }).then((r) => {
    if (!r.ok) throw new Error(requestReason("", r.status));
    return r.json();
  });
}

const fmtMoney = (n) => `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: Number(n) % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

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
  const budget = c.daily_budget_current == null ? "" : `${fmtMoney(c.daily_budget_current)} a day`;
  return [c.target_area, type === "Search" ? "" : type, budget].filter(Boolean).join(" · ");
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

function CampaignRow({ campaign, onChanged, feed, reading }) {
  const modeBadge = budgetModeBadge(campaign.budget_mode);
  const subtitle = campaignSubtitle(campaign);
  const slides = campaignSlides(feed, campaign);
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
      <KeptRoom id={`ppc|${campaign.id}`} waiting={reading.waiting}>
        {slides && <div aria-busy={reading.old} className={`-mx-4 min-w-0 ${reading.old ? "opacity-60" : ""}`}><SliderCard flat label={campaign.campaign_name} slides={slides} /></div>}
      </KeptRoom>
      <AdsCampaignControls campaign={campaign} onChanged={onChanged} />
    </div>
  );
}

function CampaignsCard({ campaigns, onChanged, feed, reading }) {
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
        {visible.map((c) => <CampaignRow key={c.id} campaign={c} onChanged={changed} feed={feed} reading={reading} />)}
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
      <ChartsTab
        path="/admin/ads/charts"
        usual="90d"
        slides={ppcSlides}
        below={(feed, reading) => (
          <>
            <CampaignsLoadState phase={phase} onRetry={load} />
            {campaigns.length > 0 && <CampaignsCard campaigns={campaigns} onChanged={changeCampaign} feed={feed} reading={reading} />}
          </>
        )}
      />
      <AdsHealthCard />
      <CallMatchingRow onOpenCallBridge={onOpenCallBridge} />
    </UiSurface>
  );
}
