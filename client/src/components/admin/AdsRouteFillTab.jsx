// admin-ui-standard: v1
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Badge, Button, Card } from "../ui";
import AdsGapRulePanel from "./AdsGapRulePanel";
import AdsLsaSimulationPanel from "./AdsLsaSimulationPanel";
import { SourceLabel } from "./brandMarks";
import { formatETDateOnly, formatETDateTime } from "../../lib/timezone";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const STATUS_META = {
  watch_only: { label: "Watch only", tone: "neutral" },
  live: { label: "Live", tone: "strong" },
  failed: { label: "Check failed", tone: "alert" },
  stale: { label: "Check stale", tone: "alert" },
  mode_mismatch: { label: "Mode mismatch", tone: "alert" },
  never_ran: { label: "Not run yet", tone: "neutral" },
};
const PORTFOLIO_LABELS = { ok: "Under cap", warning_80: "80% warning", tripped: "Cap reached", sync_stale: "Sync stale", awaiting_sync: "Awaiting sync", unavailable: "Unavailable" };
const PORTFOLIO_TONE = { tripped: "text-alert-fg", sync_stale: "text-alert-fg", warning_80: "text-amber-700", awaiting_sync: "text-amber-700", ok: "text-green-700" };
const ROW_TONE = { alert: "text-alert-fg font-medium", ok: "text-green-700 font-medium", warn: "text-amber-700 font-medium", default: "text-ink-primary" };
const MODE_LABEL = { base: "Normal", spent: "Spent", stop: "1% stop" };
const TRIGGER_LABEL = { auto: "Auto", manual: "Manual", advisor: "Advisor" };
const PLATFORMS = [["google_ads", "Google Ads"], ["google_lsa", "Google LSA"], ["facebook", "Meta"]];

const authHeaders = () => ({ Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`, "Content-Type": "application/json" });
const fmtWhen = (iso) => (iso ? formatETDateTime(iso, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Not recorded");
const fmtDay = (ymd) => (ymd ? formatETDateOnly(ymd, { month: "short", day: "numeric" }) : "");
const clampPct = (v) => (v != null ? Math.min(100, Math.max(0, v)) : 0);

function fmtDollars(n) {
  if (n == null || !Number.isFinite(Number(n))) return "--";
  const val = Number(n);
  return `$${val.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(val) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function CheckRow({ label, value, tone = "default" }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-t border-zinc-200 py-2 first:border-t-0 first:pt-0 last:pb-0 text-ui-body">
      <span className="text-ink-secondary">{label}</span>
      <span className={`text-right u-nums ${ROW_TONE[tone] || ROW_TONE.default}`}>{value}</span>
    </div>
  );
}

function collectHealthAlerts(health, gates) {
  const alerts = [];
  if (health?.isStale) {
    const age = health.ageMinutes != null ? `${health.ageMinutes} minutes ago` : "before the threshold";
    alerts.push({ id: "stale", title: "Route Fill check is stale", detail: `Last check ran ${age}.` });
  }
  if (health?.lastStatus === "failed") alerts.push({ id: "job-failed", title: "Latest Route Fill check failed", detail: health.lastError || `Consecutive failures: ${health.consecutiveFailures || 1}.` });
  if (gates?.mismatch) {
    const cur = gates.effectiveMode === "live" ? "Live" : "Watch only";
    const prev = gates.lastRunMode === "live" ? "Live" : "Watch only";
    alerts.push({ id: "mode-mismatch", title: "Live switch changed since the last check", detail: `Current switch is ${cur}, while the last check ran as ${prev}.` });
  }
  return alerts;
}

function collectPortfolioAlerts(portfolio, gates) {
  if (portfolio?.tripped) {
    const pauseNote = gates?.effectiveMode === "live"
      ? "Route Fill campaigns auto-pause; other Search ads, LSA, and Meta can still spend."
      : "Watch-only mode does not auto-pause campaigns; review and pause manually. Other Search ads, LSA, and Meta spend separately.";
    return [{ id: "cap-tripped", title: portfolio.latched ? "Monthly spend cap locked for this month" : "Monthly spend cap reached", detail: `${fmtDollars(portfolio.monthSpend)} of ${fmtDollars(portfolio.capDollars)} reached. ${pauseNote}` }];
  }
  if (portfolio?.status === "sync_stale") {
    return [{ id: "sync-stale", title: "Spend sync stale (raises blocked)", detail: `Monthly spend is at least ${fmtDollars(portfolio.monthSpend)}. Stale sync: ${(portfolio.alertableStaleJobs || []).join(", ")}.` }];
  }
  return [];
}

function collectCampaignAlerts(campaigns = []) {
  const alerts = [];
  for (const c of campaigns) {
    if (c.stopPending) alerts.push({ id: `stop-pending-${c.id}`, title: `${c.campaignName}: stop ordered, not confirmed`, detail: "Budget reduction is unverified. Google Ads may still be spending at the prior daily budget." });
    if (c.cpaGuard?.status === "tripped" || c.cpaGuard?.status === "latched") alerts.push({ id: `cpa-${c.id}`, title: `${c.campaignName}: 90-day cost guard locked`, detail: `Spent ${fmtDollars(c.cpaGuard.spend)} against the ${fmtDollars(c.cpaGuard.ceilingDollars)} cost-per-win limit.` });
    if (c.config?.verified && !c.config.ok) alerts.push({ id: `config-${c.id}`, title: `${c.campaignName}: Google setup drift (raises blocked)`, detail: c.config.error || "Google campaign setup or 32-ZIP list does not match." });
    if (c.recoveryHold?.missingAnchor) alerts.push({ id: `anchor-${c.id}`, title: `${c.campaignName}: missing recovery anchor`, detail: "Campaign is in 1% stop mode without a saved stop record; automatic restore is paused." });
  }
  return alerts;
}

function StatusCard({ data }) {
  const meta = STATUS_META[data.status] || STATUS_META.watch_only;
  const watch = data.watchOnlySummary || { totalChecks: 0, wouldChangeCount: 0 };
  const changesLabel = data.gates?.effectiveMode === "live" ? "Enabled (live budget and pause)" : "Off (read-only watch)";
  const lastTone = data.health?.isStale ? "alert" : data.window?.at ? "ok" : "default";
  const watchLabel = watch.coverageLabel || `Recent watch-only (${watch.windowDays || 14}d)`;
  const watchValue = `${watch.totalChecks} checks · ${watch.wouldChangeCount} ${watch.wouldChangeLabel || "stop/change recs"}`;
  return (
    <Card className="p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-ui-body font-medium text-ink-primary">Route Fill status</h2>
        <Badge tone={meta.tone}>{meta.label}</Badge>
      </div>
      <div>
        <CheckRow label="Google changes" value={changesLabel} />
        <CheckRow label="Last check" value={data.window?.at ? `${fmtWhen(data.window.at)} ET` : "Never ran"} tone={lastTone} />
        <CheckRow label={watchLabel} value={watchValue} />
      </div>
    </Card>
  );
}

function portfolioSpendText(p) {
  if (p.monthSpend == null) return "--";
  return p.isFloor ? `At least ${fmtDollars(p.monthSpend)}` : fmtDollars(p.monthSpend);
}

function SpendWatchCard({ portfolio }) {
  const p = portfolio || {};
  const status = p.status || "unavailable";
  const pct = clampPct(p.pctOfCap);
  const platforms = PLATFORMS.map(([key, label]) => ({ key, label, amount: p.byPlatform?.[key] })).filter((item) => item.amount != null && item.amount > 0);
  const capText = `of ${fmtDollars(p.capDollars ?? 4500)} cap${p.pctOfCap != null ? ` (${p.pctOfCap}%)` : ""}`;
  return (
    <Card className="p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-ui-body font-medium text-ink-primary">Monthly spend watch</h2>
        <span className={`text-ui-body font-medium ${PORTFOLIO_TONE[status] || "text-ink-secondary"}`}>{PORTFOLIO_LABELS[status] || "Unavailable"}</span>
      </div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[22px] font-medium text-ink-primary u-nums">{portfolioSpendText(p)}</span>
        <span className="text-ui-body text-ink-secondary u-nums">{capText}</span>
      </div>
      <div role="progressbar" aria-label="Monthly ad spend cap usage" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} className="h-2.5 w-full overflow-hidden rounded-full bg-zinc-200">
        <div className="waves-progress-fill h-full" style={{ width: `${pct > 0 ? Math.max(pct, 2) : 0}%` }} />
      </div>
      {platforms.length > 0 && <div className="text-ui-body text-ink-secondary u-nums">{platforms.map((item) => <Fragment key={item.key}><SourceLabel kind={item.key}>{item.label} {fmtDollars(item.amount)}</SourceLabel> · </Fragment>)}Warns at {fmtDollars(p.warnDollars ?? 3600)} (80%)</div>}
      {p.error && <div className="text-ui-body text-alert-fg">{p.error}</div>}
      <div className="text-ui-body text-ink-secondary">{p.scopeNote}</div>
    </Card>
  );
}

function SharedPoolCard({ pool, win }) {
  if (!pool?.sharedPool) return null;
  const range = win?.startDate && win?.endDate ? ` (${fmtDay(win.startDate)} - ${fmtDay(win.endDate)})` : "";
  return (
    <Card className="p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-ui-body font-medium text-ink-primary">Next 14 days openings{range}</h2>
        <span className="text-ui-body text-ink-secondary">Shared crew pool</span>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="waves-surface-tile p-3">
          <div className="text-ui-body text-ink-secondary">Staffed open stops</div>
          <div className="text-[22px] font-medium text-ink-primary u-nums">{pool.openStops}</div>
          <div className="text-ui-body text-ink-secondary u-nums">of {pool.staffedCapacity} staffed ({pool.bookedStops} booked)</div>
        </div>
        <div className="waves-surface-tile p-3">
          <div className="text-ui-body text-ink-secondary">Unstaffed Sunday</div>
          <div className="text-[22px] font-medium text-ink-primary u-nums">{pool.sundayOpen ?? 0}</div>
          <div className="text-ui-body text-ink-secondary">Excluded from staffed pool</div>
        </div>
      </div>
      <div className="text-ui-body text-ink-secondary">
        Stops at {pool.stopThreshold} or fewer open (2 daytime checks). Holds {pool.stopThreshold + 1} to {pool.runThreshold - 1}. Allows normal budget at {pool.runThreshold} or more.
      </div>
    </Card>
  );
}

function cpaRowText(cpa) {
  if (!cpa || cpa.status === "unavailable") return { text: "Unavailable", tone: "default" };
  if (cpa.status === "tripped" || cpa.status === "latched") return { text: `Locked (${fmtDollars(cpa.spend)} spent)`, tone: "alert" };
  if (cpa.status === "warning_500") return { text: `Warning (${fmtDollars(cpa.spend)} · 0 wins)`, tone: "warn" };
  return { text: "No recorded warning", tone: "default" };
}

function configRowText(config) {
  if (!config?.verified) return { text: "Not checked yet", tone: "default" };
  if (config.ok) return { text: `Verified · ${config.currentZips ?? config.expectedZips} ZIPs`, tone: "ok" };
  return { text: config.nonSearch ? "Not a Search campaign" : "Setup drift", tone: "alert" };
}

function recoveryRowText(hold) {
  if (hold?.missingAnchor) return { text: "Missing recovery anchor", tone: "alert" };
  if (!hold?.active) return { text: "None", tone: "default" };
  const ceil = hold.restoreCeilingDollars != null ? ` · max ${fmtDollars(hold.restoreCeilingDollars)}/d` : "";
  return { text: `Until ${fmtWhen(hold.earliestRestoreAt)} ET${ceil}`, tone: "warn" };
}

function skippedPushMessage(c) {
  const skipped = c.decision?.push?.skipped || c.decision?.pushSkipped;
  if (!skipped) return null;
  if (skipped === "manual_budget_edit") return "Recovery skipped — manual Google budget edit detected; keeping current budget.";
  return `Budget update skipped (${String(skipped).replace(/_/g, " ")}); no change sent.`;
}

function campaignSummaryLine(c) {
  const baseText = c.dailyBudgetBase != null ? `${fmtDollars(c.dailyBudgetBase)}/day` : "base budget";
  if (!c.pausedInGoogle) return skippedPushMessage(c) || c.decision?.reason || `Normal budget ${baseText}.`;
  const capNote = c.decision?.action === "base" ? `Capacity supports normal budget (${baseText}).` : c.decision?.reason || "Waiting for next capacity check.";
  return `${capNote} Campaign stays paused in Google; no change sent.`;
}

function CampaignCard({ campaign, showPerLineCapacity }) {
  const [cpa, cfg, rec] = [cpaRowText(campaign.cpaGuard), configRowText(campaign.config), recoveryRowText(campaign.recoveryHold)];
  return (
    <Card className="p-4 flex flex-col gap-3" data-testid={`route-fill-campaign-${campaign.line}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-ui-body font-medium text-ink-primary">{campaign.campaignName}</h3>
        <Badge tone={campaign.pausedInGoogle ? "neutral" : "strong"}>{campaign.pausedInGoogle ? "Paused in Google" : "Active"}</Badge>
      </div>
      <div className="text-ui-body text-ink-primary">{campaignSummaryLine(campaign)}</div>
      {showPerLineCapacity && campaign.capacity?.openStops != null && (
        <div className="text-ui-body text-ink-secondary u-nums">{campaign.capacity.openStops} open of {campaign.capacity.staffedCapacity} staffed ({campaign.capacity.bookedStops} booked)</div>
      )}
      <div>
        <CheckRow label="Normal / max click" value={`${fmtDollars(campaign.dailyBudgetBase)}/day · max click ${fmtDollars(campaign.maxClickDollars)}`} />
        <CheckRow label="Google setup & ZIPs" value={cfg.text} tone={cfg.tone} />
        <CheckRow label={`90d cost guard (${fmtDollars(campaign.cpaCeilingDollars)} limit)`} value={cpa.text} tone={cpa.tone} />
        {campaign.lowStreak?.count > 0 && <CheckRow label="Low-stop streak" value={`${campaign.lowStreak.count} of ${campaign.lowStreak.neededChecks} checks`} tone="warn" />}
        <CheckRow label="Recovery hold" value={rec.text} tone={rec.tone} />
        {campaign.ownerHold?.active && <CheckRow label="Manual hold" value={`Held ${campaign.ownerHold.mode === "stop" ? "off" : "on"} until ${fmtDay(campaign.ownerHold.until)}`} tone="warn" />}
      </div>
    </Card>
  );
}

function RecentChangesCard({ changes }) {
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? changes : changes.slice(0, 5);
  return (
    <Card className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-ui-body font-medium text-ink-primary">Real Google budget changes</h2>
      {changes.length === 0 ? (
        <div className="text-ui-body text-ink-secondary">No live Google budget changes logged yet.</div>
      ) : (
        <div className="flex flex-col">
          {visible.map((ch, idx) => (
            <div key={`${ch.createdAt || "change"}-${idx}`} className="flex flex-col gap-1 border-t border-zinc-200 py-3 first:border-t-0 first:pt-0 last:pb-0 text-ui-body">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium text-ink-primary">{fmtWhen(ch.createdAt)} ET</span>
                <span className={ch.googleAdsUpdated ? "text-green-700 font-medium" : "text-ink-secondary"}>{ch.googleAdsUpdated ? "Sent to Google" : "Not sent"}</span>
              </div>
              <div className="text-ink-primary u-nums">{ch.campaignName || "Campaign"} · {MODE_LABEL[ch.previousMode] || ch.previousMode} to {MODE_LABEL[ch.newMode] || ch.newMode} ({fmtDollars(ch.previousBudget)} to {fmtDollars(ch.newBudget)}/day)</div>
              <div className="text-ink-secondary">Actor: {TRIGGER_LABEL[ch.trigger] || ch.trigger || "System"}{ch.reason ? ` · ${ch.reason}` : ""}</div>
            </div>
          ))}
          {changes.length > 5 && <div className="pt-2"><Button variant="ghost" onClick={() => setShowAll((v) => !v)}>{showAll ? "Show fewer" : `Show all ${changes.length}`}</Button></div>}
        </div>
      )}
    </Card>
  );
}

export default function AdsRouteFillTab() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const id = ++reqIdRef.current;
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`${API_BASE}/admin/ads/route-fill`, { headers: authHeaders() });
      const body = await res.json().catch(() => null);
      if (reqIdRef.current !== id) return;
      if (!res.ok || !body) throw new Error(body?.error || `HTTP ${res.status}`);
      setData(body);
    } catch (err) {
      if (reqIdRef.current !== id) return;
      setError(`Route Fill status did not load: ${err?.message || "request failed"}`);
      setData(null);
    } finally {
      if (reqIdRef.current === id) setLoading(false);
    }
  }, []);

  useEffect(() => { load(); return () => { reqIdRef.current += 1; }; }, [load]);

  if (loading) return <div className="py-10 text-center text-ui-body text-ink-secondary">Loading Route Fill status...</div>;
  if (error || !data) return <Card className="p-4"><ActionFeedback error onRetry={load}>{error || "Route Fill status could not load."}</ActionFeedback></Card>;

  const alerts = [...collectHealthAlerts(data.health, data.gates), ...collectPortfolioAlerts(data.portfolio, data.gates), ...collectCampaignAlerts(data.campaigns)];
  const campaigns = data.campaigns || [];
  const showPerLineCapacity = !data.capacityPool?.sharedPool;

  return (
    <div className="flex flex-col gap-5 pb-8">
      {alerts.length > 0 && (
        <div className="flex flex-col gap-3" role="region" aria-label="Route Fill alerts">
          {alerts.map((item) => (
            <div key={item.id} role="alert" className="waves-tint-alert p-4 flex flex-col gap-1">
              <div className="text-ui-body font-medium text-alert-fg">{item.title}</div>
              <div className="text-ui-body text-ink-primary">{item.detail}</div>
            </div>
          ))}
        </div>
      )}
      <AdsLsaSimulationPanel pool={data.capacityPool} />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <StatusCard data={data} />
        <SpendWatchCard portfolio={data.portfolio} />
      </div>
      <SharedPoolCard pool={data.capacityPool} win={data.window} />
      {campaigns.length === 0 ? (
        <Card className="p-4"><div className="text-ui-body text-ink-secondary">No Route Fill campaigns configured yet.</div></Card>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {campaigns.map((c) => <CampaignCard key={c.id} campaign={c} showPerLineCapacity={showPerLineCapacity} />)}
        </div>
      )}
      <RecentChangesCard changes={data.recentBudgetChanges || []} />
      <AdsGapRulePanel releaseOnly onHoldChanged={load} />
    </div>
  );
}
