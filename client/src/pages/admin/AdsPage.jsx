// admin-ui-standard: v1
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useState, useEffect, useRef, useCallback, Suspense } from "react";
import { lazyPanel } from "../../components/LazyPanel";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Megaphone } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import AdsFunnelAttributionCard from "../../components/admin/AdsFunnelAttributionCard";
import AdsNegativeKeywordsCard from "../../components/admin/AdsNegativeKeywordsCard";
import AdsRouteFillTab from "../../components/admin/AdsRouteFillTab";
import { SourceLabel } from "../../components/admin/brandMarks";
import { BarList, CHART_SUCCESS, CHART_WARN, ChartFigures } from "../../components/dashboard/chartPrimitives";
import { ActionFeedback, Button, Card as UiCard, cn, UiSurface } from "../../components/ui";
import { etDateString, formatETDateOnly } from "../../lib/timezone";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";

const PPCDashboardPage = lazyPanel(() => import("./PPCDashboardPage"));
const API_BASE = import.meta.env.VITE_API_URL || "/api";

// A 4xx/5xx body is JSON too ({error}). Without the r.ok check a failed read
// rendered as empty data, and a refused bridge run as "0 updates applied".
async function readJson(r) {
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(body?.error || `HTTP ${r.status}`);
  return body;
}
function adminFetch(path) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
  }).then(readJson);
}
function adminPost(path, body) {
  return fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  }).then(readJson);
}
function fmt(n) {
  return "$" + Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 });
}
function fmtDec(n) {
  return "$" + Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function pct(n) {
  return (Number(n) || 0).toFixed(1) + "%";
}
function fmtInt(n) {
  return Number(n || 0).toLocaleString();
}
function secondsLabel(value) {
  const seconds = Number(value || 0);
  if (!seconds) return "—";
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return minutes > 0 ? `${minutes}m ${remainder}s` : `${remainder}s`;
}

const TABS = [
  { key: "ppc-dashboard", label: "Dashboard" },
  { key: "route-fill", label: "Routes" },
  { key: "advisor", label: "Advisor" },
  { key: "service-lines", label: "Services" },
];
const TAB_ALIASES = { overview: "ppc-dashboard", capacity: "route-fill" };
const DIRECT_SUBVIEWS = new Set(["call-bridge"]);
const UI_TABS = TABS.map((item) => ({
  ...item,
  className: "!h-11 !min-h-11 !text-14 !normal-case !tracking-normal",
}));

function roasToneClass(roas) {
  if (roas >= 4) return "text-green-700";
  if (roas >= 2) return "text-amber-700";
  return "text-alert-fg";
}
function bridgeStatusToneClass(status) {
  if (status === "ready" || status === "already_bridged") return "text-green-700";
  if (status === "ambiguous") return "text-amber-700";
  return "text-ink-secondary";
}
function bridgeStatusLabel(status) {
  const labels = { ready: "Ready", already_bridged: "Bridged", ambiguous: "Review", unmatched: "Unmatched" };
  return labels[status] || "Unknown";
}
function bridgeDisplayStatus(match) {
  if (match?.status === "already_bridged" && match.callLog?.googleAdsLeadMatched === false) return "Needs Lead";
  return bridgeStatusLabel(match?.status);
}
function bridgeDisplayToneClass(match) {
  if (match?.status === "already_bridged" && match.callLog?.googleAdsLeadMatched === false) return "text-amber-700";
  return bridgeStatusToneClass(match?.status);
}
function bridgeRecentHeading(data, targetNumber) {
  return data?.targetNumbers?.length > 1 || !targetNumber ? "Recent Bridge-Line Calls" : `Recent ${targetNumber} Calls`;
}

function PeriodToggle({ value, onChange, options, disabled = false }) {
  return (
    <div role="group" aria-label="Time window" className="grid w-full grid-cols-3 gap-2 md:w-auto">
      {options.map(([key, label]) => (
        <button
          key={key}
          type="button"
          onClick={() => onChange(key)}
          aria-pressed={value === key}
          disabled={disabled}
          className={cn(
            "inline-flex h-11 cursor-pointer items-center justify-center whitespace-nowrap rounded-md border-hairline px-4 text-14 font-medium transition-colors u-focus-ring disabled:cursor-not-allowed disabled:opacity-50",
            value === key
              ? "bg-[var(--waves-ice)] text-[var(--waves-ocean)] border-[var(--waves-ice-border)] font-semibold"
              : "bg-surface-card text-ink-secondary border-zinc-200 hover:bg-surface-hover",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function KpiCard({ label, value, sub, toneClass = "text-ink-primary" }) {
  return (
    <UiCard className="p-4 flex flex-col gap-1">
      <div className="text-ui-body text-ink-secondary font-medium">{label}</div>
      <div className={`text-[24px] font-medium u-nums ${toneClass}`}>{value}</div>
      {sub && <div className={`text-ui-body ${sub.toneClass || "text-ink-secondary"}`}>{sub.text}</div>}
    </UiCard>
  );
}

function LoadError({ message, onRetry }) {
  return (
    <UiCard className="p-4">
      <ActionFeedback error onRetry={onRetry}>{message}</ActionFeedback>
    </UiCard>
  );
}

// =========================================================================
// CALL BRIDGE SUB-VIEW (reachable from Dashboard row & ?tab=call-bridge)
// =========================================================================
const BRIDGE_PERIODS = [["7d", "7d"], ["30d", "30d"], ["90d", "90d"]];

function bridgeApplyLabel({ applying, readyCount, leadRetryCount }) {
  if (applying) return "Applying...";
  if (readyCount > 0 && leadRetryCount > 0) return "Apply ready + retry leads";
  if (leadRetryCount > 0) return "Retry lead attribution";
  if (readyCount > 0) return "Apply ready matches";
  return "Record clean rescan";
}

// The period and Preview lock while a read or a write runs: an answer for the
// older period must never land under the newer period's button.
function CallBridgeControls({ targetNumber, period, setPeriod, onLoad, onApply, canApply, applyLabel, onBack, busy }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-ui-body font-medium text-ink-primary">Call matching (Bridge)</div>
          {targetNumber && <div className="text-ui-body text-ink-secondary">Main call asset: {targetNumber}</div>}
        </div>
        {onBack && <Button variant="ghost" onClick={onBack}>Back</Button>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <PeriodToggle value={period} onChange={setPeriod} options={BRIDGE_PERIODS} disabled={busy} />
        <Button variant="ghost" onClick={onLoad} disabled={busy}>Preview</Button>
        <Button onClick={onApply} disabled={!canApply}>{applyLabel}</Button>
      </div>
    </div>
  );
}

function CallBridgeMatchRow({ match }) {
  const gc = match.googleCall || {};
  const crm = match.callLog;
  const crmMeta = crm ? (crm.customerName || crm.leadSourceName || crm.status || "CRM call") : null;
  return (
    <li className="border-t border-zinc-200 py-3 first:border-t-0 first:pt-0 last:pb-0 flex flex-col gap-1.5 text-ui-body">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium text-ink-primary">{gc.startLabel || "Unknown"}</span>
        <span className={`font-medium u-nums ${bridgeDisplayToneClass(match)}`}>
          {bridgeDisplayStatus(match)} · {fmtInt(match.confidence)}%
        </span>
      </div>
      <div className="text-ink-secondary u-nums">
        {secondsLabel(gc.durationSeconds)} · area {gc.callerAreaCode || "—"}
      </div>
      <div className="text-ink-primary">
        {gc.campaignName || "—"}
        {gc.adGroupName ? <span className="text-ink-secondary"> · {gc.adGroupName}</span> : null}
      </div>
      <div className="text-ink-secondary">
        {crm ? <><span className="text-ink-primary">{crm.fromPhone || "Unknown caller"}</span>{" · "}{crmMeta}</> : "No CRM match"}
      </div>
    </li>
  );
}

function CallBridgeQueueCard({ matches }) {
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-ink-primary">Bridge Queue</h2>
      {matches.length === 0 ? (
        <div className="text-ink-secondary text-ui-body">No Google Ads call rows returned for this period.</div>
      ) : (
        <ul className="list-none m-0 p-0">
          {matches.slice(0, 50).map((match, i) => (
            <CallBridgeMatchRow key={match.googleCall?.resourceName || i} match={match} />
          ))}
        </ul>
      )}
    </UiCard>
  );
}

function CallBridgeKpis({ summary, leadRetryCount }) {
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <KpiCard label="Google Calls" value={fmtInt(summary.googleCalls)} />
      <KpiCard label="Ready Matches" value={fmtInt(summary.ready)} toneClass="text-green-700" />
      <KpiCard
        label="Already Bridged"
        value={fmtInt(summary.alreadyBridged)}
        sub={leadRetryCount > 0 ? { text: `${fmtInt(leadRetryCount)} lead retries`, toneClass: "text-amber-700" } : null}
      />
      <KpiCard label="Bridge-Line CRM Calls" value={fmtInt(summary.crmMainLineCalls)} />
    </div>
  );
}

function CallBridgeRecentCallsCard({ data, targetNumber }) {
  const calls = data?.recentMainLineCalls || [];
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-ink-primary">{bridgeRecentHeading(data, targetNumber)}</h2>
      {calls.length === 0 ? (
        <div className="text-ink-secondary text-ui-body">No recent bridge-line calls in this period.</div>
      ) : (
        <ul className="list-none m-0 p-0">
          {calls.slice(0, 20).map((call) => (
            <li key={call.id} className="border-t border-zinc-200 py-3 first:border-t-0 first:pt-0 last:pb-0 flex flex-wrap items-baseline justify-between gap-2 text-ui-body">
              <div>
                <div className="font-medium text-ink-primary">{call.fromPhone || "Unknown"}</div>
                <div className="text-ink-secondary">{call.customerName || "—"}</div>
              </div>
              <div className="text-right u-nums">
                <div className="text-ink-primary">{secondsLabel(call.durationSeconds)}</div>
                <div className={call.source === "google_ads" ? "text-green-700 font-medium" : "text-ink-secondary"}>
                  <SourceLabel kind={call.source}>{call.source || "unattributed"}</SourceLabel>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </UiCard>
  );
}

function countLeadRetries(matches) {
  return matches.filter((m) => m.status === "already_bridged" && m.callLog?.googleAdsLeadMatched === false).length;
}

function deriveBridgeState(data, busy) {
  const summary = data?.summary || {};
  const matches = data?.matches || [];
  const leadRetryCount = countLeadRetries(matches);
  const configured = data?.configured !== false;
  const scanFailed = data?.scanFailed === true;
  const targetNumber = data?.targetNumber?.formatted || "";
  const canApply = Boolean(data && configured && !scanFailed && !busy);
  const applyLabel = bridgeApplyLabel({ applying: busy === "applying", readyCount: Number(summary.ready || 0), leadRetryCount });
  return { summary, matches, leadRetryCount, configured, scanFailed, targetNumber, canApply, applyLabel };
}

// Writes the server tried and could not save. "already_bridged" is the normal skip.
const FAILED_BRIDGE_WRITES = ["write_failed", "lead_retry_failed"];
function bridgeApplyMessage(result) {
  const count = Number(result?.appliedCount || 0);
  const failed = (result?.skipped || []).filter((m) => FAILED_BRIDGE_WRITES.includes(m?.skipReason)).length;
  const text = `${fmtInt(count)} bridge update${count === 1 ? "" : "s"} applied`;
  if (failed > 0) return { toneClass: "text-alert-fg", text: `${text}. ${fmtInt(failed)} could not be saved.` };
  return { toneClass: count > 0 ? "text-green-700" : "text-amber-700", text };
}

function CallBridgeBody({ data, st, onRetry }) {
  return (
    <>
      {!st.configured && <UiCard className="p-4 text-ink-secondary text-ui-body font-medium">Google Ads API is not configured in this environment.</UiCard>}
      {st.scanFailed ? (
        // Zero tiles and "no call rows" here would read as a quiet period.
        <LoadError message="Google's call report did not load, so no Google calls are listed." onRetry={onRetry} />
      ) : (
        <>
          <CallBridgeKpis summary={st.summary} leadRetryCount={st.leadRetryCount} />
          <CallBridgeQueueCard matches={st.matches} />
        </>
      )}
      <CallBridgeRecentCallsCard data={data} targetNumber={st.targetNumber} />
    </>
  );
}

function CallBridgeTab({ onBack }) {
  const [data, setData] = useState(null);
  const [period, setPeriod] = useState("30d");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [applying, setApplying] = useState(false);
  const [message, setMessage] = useState(null);
  // Read synchronously, so a second tap that lands before the re-render starts nothing.
  const applyingRef = useRef(false);
  const requestRef = useRef(0);
  const load = ({ keepMessage = false } = {}) => {
    const id = ++requestRef.current;
    setLoading(true);
    setLoadError(null);
    if (!keepMessage) setMessage(null);
    return adminFetch(`/admin/ads/call-bridge?period=${period}`)
      .then((d) => { if (requestRef.current === id) setData(d); })
      .catch((e) => {
        if (requestRef.current !== id) return;
        setData(null);
        setLoadError(`Bridge preview did not load: ${e.message}`);
      })
      .then(() => { if (requestRef.current === id) setLoading(false); });
  };
  useEffect(() => { load(); }, [period]);
  const applyBridge = async () => {
    if (applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    setMessage(null);
    try {
      const result = await adminPost("/admin/ads/call-bridge/apply", {
        period,
        limit: 200,
      });
      setMessage(bridgeApplyMessage(result));
      // The answer carries the preview taken before the writes: read the queue again.
      await load({ keepMessage: true });
    } catch (e) {
      setMessage({ toneClass: "text-alert-fg", text: `Bridge apply did not run: ${e.message}` });
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  };
  // First read (or a retry with nothing on screen): nothing to act on yet.
  if (loading && !data && !message) return <div className="text-ink-secondary py-10 text-center text-ui-body">Loading call bridge...</div>;
  const busy = applying ? "applying" : loading ? "loading" : null;
  const st = deriveBridgeState(data, busy);

  return (
    <div className="flex flex-col gap-5 pb-8">
      <CallBridgeControls
        targetNumber={st.targetNumber} period={period} setPeriod={setPeriod} busy={Boolean(busy)}
        onLoad={() => load()} onApply={applyBridge} canApply={st.canApply} applyLabel={st.applyLabel} onBack={onBack}
      />
      {message && <UiCard className="p-4"><div role="status" className={`text-ui-body font-medium ${message.toneClass}`}>{message.text}</div></UiCard>}
      {loading ? (
        <div className="text-ink-secondary py-10 text-center text-ui-body">Loading call bridge...</div>
      ) : loadError ? (
        <LoadError message={loadError} onRetry={() => load()} />
      ) : (
        <CallBridgeBody data={data} st={st} onRetry={() => load()} />
      )}
    </div>
  );
}

// =========================================================================
// SERVICE LINES TAB
// =========================================================================
const SERVICE_PERIODS = [["7d", "7 Days"], ["30d", "30 Days"], ["90d", "90 Days"]];
const BUCKET_LABELS = {
  recurring: "Recurring programs",
  one_time_entry: "One-time entry",
  high_ticket_specialty: "High-ticket specialty",
  lawn_seasonal: "Lawn seasonal",
};

function verdictBorderClass(roas) {
  if (roas >= 3) return "border-l-4 border-green-700";
  if (roas >= 1.5) return "border-l-4 border-amber-700";
  return "border-l-4 border-alert-fg";
}

function ServiceBucketCard({ bucket }) {
  const b = bucket;
  // The server judges the recurring bucket on LTV:CAC. With no LTV:CAC it still
  // answers "could improve", which is a verdict on a number that does not exist.
  const verdict = b.bucket === "recurring" && b.ltvToCAC == null ? "" : b.verdict;
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-ink-primary">{BUCKET_LABELS[b.bucket] || b.bucket.toUpperCase()}</h2>
      <div className="grid grid-cols-1 gap-x-8 gap-y-4 lg:grid-cols-2">
        <div>
          <h3 className="m-0 mb-2 text-ui-body font-medium text-ink-secondary">Leads to finished jobs</h3>
          <BarList rows={[
            { label: "Leads", amount: b.leads, value: fmtInt(b.leads) },
            { label: "Booked", amount: b.booked, value: `${fmtInt(b.booked)} · ${pct(b.leadToBookRate)} of leads` },
            { label: "Completed", amount: b.completed, value: `${fmtInt(b.completed)} · ${pct(b.bookToCompleteRate)} of booked`, color: CHART_SUCCESS },
          ]} />
        </div>
        <div>
          <h3 className="m-0 mb-2 text-ui-body font-medium text-ink-secondary">Money in and out</h3>
          <BarList rows={[
            { label: "Ad spend", amount: b.adSpend, value: fmt(b.adSpend), color: CHART_WARN },
            { label: "Completed revenue", amount: b.completedRevenue, value: `${fmt(b.completedRevenue)} · ${b.roas}x ROAS`, color: CHART_SUCCESS },
          ]} />
        </div>
      </div>
      <ChartFigures items={[
        ["Cost/lead", fmtDec(b.costPerLead)],
        ["Cost/booked job", fmtDec(b.costPerBookedJob)],
        ["Avg ticket", fmt(b.avgTicket)],
        ["Gross margin", pct(b.grossMargin)],
        b.ltvToCAC != null
          ? ["LTV:CAC", `${b.ltvToCAC}x`, b.ltvToCAC >= 10 ? "text-green-700" : "text-amber-700"]
          : ["Proj LTV 12mo", fmt(b.projectedLTV12mo)],
      ]} />
      {verdict && (
        <div className={`waves-surface-tile p-3 text-ui-body text-ink-primary ${verdictBorderClass(b.roas)}`}>
          {verdict}
        </div>
      )}
      {b.services?.length > 0 && (
        <div className="text-ui-body text-ink-secondary">Services: {b.services.join(", ")}</div>
      )}
    </UiCard>
  );
}

function SpecificServiceListCard({ services }) {
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-ink-primary">Per-Service Breakdown</h2>
      {services.length === 0 ? (
        <div className="text-ui-body text-ink-secondary">No service breakdown rows yet.</div>
      ) : (
        <ul className="list-none m-0 p-0">
          {services.map((s, i) => (
            <li key={s.service || i} className="border-t border-zinc-200 py-3 first:border-t-0 first:pt-0 last:pb-0 flex flex-col gap-2 text-ui-body u-nums">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium text-ink-primary">{s.service}</span>
                <span className={s.closeRate >= 60 ? "text-green-700 font-medium" : "text-amber-700 font-medium"}>
                  {s.booked}/{s.leads} booked ({pct(s.closeRate)})
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                <div><div className="text-ink-secondary">Spend</div><div className="font-medium text-ink-primary">{fmt(s.adSpend)}</div></div>
                <div><div className="text-ink-secondary">CPA</div><div className="font-medium text-ink-primary">{s.cpa ? fmtDec(s.cpa) : "—"}</div></div>
                <div><div className="text-ink-secondary">Ticket</div><div className="font-medium text-ink-primary">{s.avgTicket ? fmt(s.avgTicket) : "—"}</div></div>
                <div><div className="text-ink-secondary">ROAS</div><div className={`font-medium ${roasToneClass(s.roas)}`}>{s.roas ? `${s.roas}x` : "—"}</div></div>
                <div><div className="text-ink-secondary">LTV ROAS</div><div className={s.ltvROAS ? "font-medium text-ink-primary" : "text-ink-secondary"}>{s.ltvROAS ? `${s.ltvROAS}x` : "—"}</div></div>
                <div><div className="text-ink-secondary">Margin</div><div className="font-medium text-ink-primary">{s.margin != null ? `${s.margin}%` : "—"}</div></div>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-4 border-t border-zinc-200 pt-3 text-ui-body text-ink-secondary">
        <span>ROAS = immediate return</span>
        <span className="text-ink-primary">LTV ROAS = 12-month projected return (recurring services)</span>
      </div>
    </UiCard>
  );
}

function ServiceLinesTab() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [period, setPeriod] = useState("30d");
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    // The period buttons stay clickable during a load, so a slower answer for
    // an older period must not land under the newer period's button.
    let current = true;
    setLoading(true);
    setError(null);
    adminFetch(`/admin/ads/service-lines?period=${period}`)
      .then((d) => {
        if (!current) return;
        setData(d);
        setLoading(false);
      })
      .catch((e) => {
        if (!current) return;
        setData(null);
        setError(`Service-line data did not load: ${e.message}`);
        setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [period, reloadKey]);

  const periodBar = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="text-ui-body text-ink-secondary">Service Line Performance</div>
      <PeriodToggle value={period} onChange={setPeriod} options={SERVICE_PERIODS} />
    </div>
  );

  return (
    <div className="flex flex-col gap-5 pb-8">
      {periodBar}
      {loading ? (
        <div className="text-ink-secondary py-10 text-center text-ui-body">Loading service-line data...</div>
      ) : error ? (
        <LoadError message={error} onRetry={() => setReloadKey((k) => k + 1)} />
      ) : !data || data.totalLeads === 0 ? (
        <UiCard className="text-center p-8">
          <div className="text-ink-secondary text-ui-body">
            No leads in this period. Leads will appear here as they come in through your ad campaigns.
          </div>
        </UiCard>
      ) : (
        <>
          {(data.byBucket || []).map((b) => <ServiceBucketCard key={b.bucket} bucket={b} />)}
          <SpecificServiceListCard services={data.bySpecificService || []} />
        </>
      )}
      <AdsFunnelAttributionCard />
    </div>
  );
}

// =========================================================================
// AI ADVISOR TAB
// =========================================================================
const AUTO_APPLY_ACTIONS = ["increase_budget", "decrease_budget", "change_mode"];
function canAutoApply(rec) {
  if (!AUTO_APPLY_ACTIONS.includes(rec.apply_action)) return false;
  if (rec.apply_action === "change_mode") return ["base", "spent", "stop"].includes(rec.apply_value);
  const n = Number(rec.apply_value);
  return Number.isFinite(n) && n > 0;
}
function advisorGradeBoxClass(g) {
  if (!g || g === "N/A") return "waves-surface-tile border border-zinc-200 text-ink-secondary";
  if (g.startsWith("A")) return "waves-surface-tile border-2 border-green-700 text-green-700";
  if (g.startsWith("B")) return "waves-surface-tile border-2 border-zinc-300 text-ink-primary";
  if (g.startsWith("C")) return "waves-tint-warn border-2 border-amber-700 text-amber-700";
  return "waves-tint-alert border-2 border-alert-fg text-alert-fg";
}
const ADVISOR_PRIORITY_BORDER = {
  high: "border-l-4 border-alert-fg",
  medium: "border-l-4 border-amber-700",
  low: "border-l-4 border-zinc-300",
};

function loadAdvisorReport(setReport, setLoadError) {
  return adminFetch("/admin/ads/advisor")
    .then((r) => {
      if (!r || r.error || !("report" in r)) {
        throw new Error(r?.error || "unexpected response");
      }
      setReport(r.report);
    })
    .catch(() => {
      setLoadError("The advisor report did not load.");
    });
}
function loadAdvisorHistory(setHistory, setHistoryError) {
  return adminFetch("/admin/ads/advisor/history")
    .then((h) => {
      if (!h || h.error || !Array.isArray(h.reports)) {
        throw new Error(h?.error || "unexpected response");
      }
      setHistory(h.reports);
    })
    .catch(() => {
      setHistoryError("Previous reports did not load.");
    });
}
function useAdvisorLoad() {
  const [report, setReport] = useState(null);
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [historyError, setHistoryError] = useState(null);
  const reloadHistory = useCallback(() => {
    setHistoryError(null);
    return loadAdvisorHistory(setHistory, setHistoryError);
  }, []);
  const reload = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    return Promise.all([loadAdvisorReport(setReport, setLoadError), reloadHistory()]).then(() => setLoading(false));
  }, [reloadHistory]);
  useEffect(() => { reload(); }, [reload]);
  return { report, setReport, history, loading, loadError, setLoadError, historyError, reload, reloadHistory };
}

function applySummary(rec) {
  return rec.apply_action === "change_mode"
    ? `Set "${rec.campaign}" budget mode to "${rec.apply_value}"?`
    : `Set "${rec.campaign}" daily budget to $${Number(rec.apply_value)}/day?`;
}
async function requestAdvisorApply(rec) {
  try {
    const res = await fetch(`${API_BASE}/admin/ads/advisor/apply`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        action: rec.apply_action,
        campaignId: rec.campaign_id,
        campaignName: rec.campaign,
        value: rec.apply_value,
        reason: rec.action,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.applied !== true) {
      return { status: "error", message: body.error || body.note || "Couldn't apply automatically — adjust it manually." };
    }
    return { status: "applied", at: new Date().toLocaleTimeString() };
  } catch {
    return { status: "error", message: "Network error — not applied." };
  }
}
function useAdvisorActions({ setReport, setLoadError, reloadHistory }, ask) {
  const [generating, setGenerating] = useState(false);
  const [applied, setApplied] = useState({});
  const [generateError, setGenerateError] = useState(null);
  const reportGenRef = useRef(0);
  // A run costs an AI call. Read synchronously, so a second tap that lands
  // before the button re-renders as disabled starts no second run.
  const generatingRef = useRef(false);
  const handleGenerate = async () => {
    if (generatingRef.current) return;
    generatingRef.current = true;
    setGenerating(true);
    reportGenRef.current += 1;
    setApplied({});
    setGenerateError(null);
    try {
      const r = await adminPost("/admin/ads/advisor/generate", {});
      if (!r || !r.report) throw new Error(r?.error || "The advisor returned no report.");
      setReport({ report_data: r.report, date: etDateString(), grade: r.report?.grade });
      setLoadError(null);
      // The list loaded before this run starts with the report it replaced.
      reloadHistory();
    } catch (err) {
      setGenerateError(`Couldn't regenerate the report: ${err?.message || "request failed"}`);
    } finally {
      generatingRef.current = false;
      setGenerating(false);
    }
  };
  const handleApply = async (rec, idx) => {
    if (generating) return;
    const gen = reportGenRef.current;
    if (!(await ask(applySummary(rec), { confirmLabel: "Apply change" }))) return;
    if (gen !== reportGenRef.current) return;
    const setAppliedIfCurrent = (updater) => {
      if (reportGenRef.current === gen) setApplied(updater);
    };
    setAppliedIfCurrent((prev) => ({ ...prev, [idx]: { status: "pending" } }));
    const outcome = await requestAdvisorApply(rec);
    setAppliedIfCurrent((prev) => ({ ...prev, [idx]: outcome }));
  };
  return { generating, generateError, applied, handleGenerate, handleApply };
}

function formatAdvisorDate(value, style) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return "Date unavailable";
  const day = value.slice(0, 10);
  const noon = new Date(`${day}T12:00:00Z`);
  if (!Number.isFinite(noon.getTime()) || etDateString(noon) !== day) return "Date unavailable";
  return formatETDateOnly(day, style === "long" ? { month: "long", day: "numeric", year: "numeric" } : { month: "short", day: "numeric" });
}

function AdvisorHeader({ report, generating, onGenerate }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="text-ui-body text-ink-secondary">
        <div className="text-ink-primary">
          AI Campaign Advisor{report?.date ? ` · Last run ${formatAdvisorDate(report.date, "long")}` : ""}
        </div>
        <div>Runs only when you press the button.</div>
      </div>
      <Button onClick={onGenerate} disabled={generating}>
        {generating ? "Regenerating..." : "Regenerate"}
      </Button>
    </div>
  );
}

function AdvisorAlert({ message }) {
  return (
    <div role="alert" className="waves-tint-alert rounded-md p-3 text-ui-body font-medium text-alert-fg">
      {message}
    </div>
  );
}

// A failed read gets Retry. A failed run does not: Regenerate is its retry.
function AdvisorNotices({ generating, generateError, readError, onRetry }) {
  return (
    <>
      {generating && (
        <div role="status" className="text-ui-body text-ink-secondary">
          The advisor is analyzing the account. This can take a few minutes -- keep this page open.
        </div>
      )}
      {generateError && <AdvisorAlert message={generateError} />}
      {readError && <LoadError message={readError} onRetry={generating ? undefined : onRetry} />}
    </>
  );
}

function AdvisorNoReports() {
  return (
    <UiCard className="text-center p-8 flex flex-col gap-2">
      <div className="text-18 font-medium text-ink-primary">No Reports Yet</div>
      <div className="text-ui-body text-ink-secondary">
        Press &quot;Regenerate&quot; to run the AI advisor.
      </div>
    </UiCard>
  );
}

function AdvisorGradeCard({ data }) {
  return (
    <UiCard className="p-4">
      <div className="flex items-start gap-4">
        <div className={`h-16 w-16 shrink-0 rounded-md flex items-center justify-center text-[22px] font-bold ${advisorGradeBoxClass(data.grade)}`}>
          {data.grade || "?"}
        </div>
        <div className="flex-1 min-w-0 flex flex-col gap-1">
          <div className="text-ui-body font-medium text-ink-primary">Overall Grade</div>
          <div className="text-ui-body text-ink-primary">{data.overall_assessment}</div>
          {data.model && (
            <div data-qa="advisor-model" className="text-ui-body text-ink-secondary">
              <SourceLabel kind={data.provider}>Written by {data.model}{data.provider ? ` (${data.provider})` : ""}</SourceLabel>
            </div>
          )}
        </div>
      </div>
    </UiCard>
  );
}

const ADVISOR_FLAGGED_LISTS = ["waste_alerts", "scaling_opportunities", "capacity_warnings", "seo_insights"];
function hasFlaggedFindings(data) {
  return ADVISOR_FLAGGED_LISTS.some((k) => Array.isArray(data?.[k]) && data[k].length > 0);
}
function AdvisorEmptyState({ flagged, unanalysed }) {
  return (
    <UiCard data-qa="advisor-empty" className="p-4 flex flex-col gap-1">
      <div className="text-ui-body font-medium text-ink-primary">
        {unanalysed ? "No analysis today" : "No recommendations today"}
      </div>
      <div className="text-ui-body text-ink-secondary">
        {unanalysed
          ? "The advisor did not analyse the campaigns, so there is no advice here. Regenerate once it is available."
          : flagged
            ? "No campaign changes recommended — see the flagged items below."
            : "No recommendations today — nothing worth changing."}
      </div>
    </UiCard>
  );
}

function ApplyControl({ rec, state, generating, onApply }) {
  const done = state?.status === "applied";
  const pending = state?.status === "pending";
  const label = done
    ? `Applied at ${state.at}`
    : pending
      ? "Applying…"
      : rec.apply_action === "change_mode"
        ? `Apply: set mode to ${rec.apply_value}`
        : `Apply: ${rec.apply_action.replace(/_/g, " ")} to $${Number(rec.apply_value)}/day`;
  return (
    <div className="flex flex-col gap-1.5">
      <div><Button onClick={onApply} disabled={done || pending || generating}>{label}</Button></div>
      {state?.status === "error" && <div className="text-ui-body text-alert-fg">{state.message}</div>}
    </div>
  );
}

function RecommendationAction({ rec, state, generating, onApply }) {
  if (!rec.apply_action && !rec.manual_action) return null;
  if (rec.apply_action && canAutoApply(rec)) {
    return <ApplyControl rec={rec} state={state} generating={generating} onApply={onApply} />;
  }
  return (
    <div className="text-ui-body text-ink-secondary">
      Manual action: {(rec.apply_action || rec.manual_action).replace(/_/g, " ")}
    </div>
  );
}

function RecommendationRow({ rec, priority, state, generating, onApply }) {
  return (
    <div className={`waves-surface-tile p-4 flex flex-col gap-2 ${ADVISOR_PRIORITY_BORDER[priority] || ADVISOR_PRIORITY_BORDER.low}`}>
      <div className="text-ui-body font-medium text-ink-primary">
        {rec.campaign ? <span>{rec.campaign}: </span> : null}
        {rec.action}
      </div>
      {rec.reasoning && <div className="text-ui-body text-ink-secondary">{rec.reasoning}</div>}
      {rec.estimated_impact && <div className="text-ui-body text-ink-primary">Est. impact: {rec.estimated_impact}</div>}
      <RecommendationAction rec={rec} state={state} generating={generating} onApply={onApply} />
    </div>
  );
}

function RecommendationGroup({ priority, recs, applied, generating, onApply }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="text-ui-body text-ink-primary font-medium capitalize">{priority} Priority</div>
      {recs.map((rec, idx) => {
        const globalIdx = `${priority}-${idx}-${rec.campaign || ""}-${rec.apply_action || ""}`;
        return (
          <RecommendationRow
            key={idx}
            rec={rec}
            priority={priority}
            state={applied[globalIdx]}
            generating={generating}
            onApply={() => onApply(rec, globalIdx)}
          />
        );
      })}
    </div>
  );
}

function RecommendationList({ recommendations, flagged, unanalysed, applied, generating, onApply }) {
  if (recommendations.length === 0) return <AdvisorEmptyState flagged={flagged} unanalysed={unanalysed} />;
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-ink-primary">Recommendations</h2>
      <div className="flex flex-col gap-4">
        {["high", "medium", "low"].map((priority) => {
          const recs = recommendations.filter((r) => r.priority === priority);
          if (recs.length === 0) return null;
          return (
            <RecommendationGroup
              key={priority}
              priority={priority}
              recs={recs}
              applied={applied}
              generating={generating}
              onApply={onApply}
            />
          );
        })}
      </div>
    </UiCard>
  );
}

function WasteAlertsCard({ items }) {
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-alert-fg">Waste Alerts</h2>
      <ul className="list-none m-0 p-0">
        {items.map((w, i) => (
          <li key={w.search_term || i} className="border-t border-zinc-200 py-3 first:border-t-0 first:pt-0 last:pb-0 flex flex-col gap-1 text-ui-body u-nums">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium text-ink-primary">{w.search_term}</span>
              <span className="font-medium text-alert-fg">{fmtDec(w.spend)}</span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-ink-secondary">
              <span>{w.conversions} conv</span>
              <span>{w.action}</span>
            </div>
          </li>
        ))}
      </ul>
    </UiCard>
  );
}

function ScalingOpportunitiesCard({ items }) {
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-ink-primary">Scaling Opportunities</h2>
      <div className="flex flex-col gap-2">
        {items.map((s, i) => (
          <div key={i} className="waves-surface-tile p-3 flex flex-col gap-1 text-ui-body">
            <div className="text-ink-primary"><strong>{s.campaign}</strong>: {fmt(s.current_budget)}/d → {fmt(s.suggested_budget)}/d</div>
            <div className="text-ink-secondary">{s.headroom_reason}</div>
          </div>
        ))}
      </div>
    </UiCard>
  );
}

function InsightsCard({ items }) {
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-ink-primary">Insights</h2>
      <div className="flex flex-col gap-2">
        {items.map((ins, i) => (
          <div key={i} className="waves-surface-tile p-3 text-ui-body text-ink-primary">• {ins}</div>
        ))}
      </div>
    </UiCard>
  );
}

function SeoInsightsCard({ items }) {
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-ink-primary">SEO Insights</h2>
      <div className="flex flex-col gap-2">
        {items.map((s, i) => (
          <div key={i} className="waves-surface-tile p-3 text-ui-body text-ink-primary">
            {s.detail}{s.action ? ` — ${s.action}` : ""}
          </div>
        ))}
      </div>
    </UiCard>
  );
}

function CapacityWarningsCard({ items }) {
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-ink-primary">Capacity Warnings</h2>
      <div className="flex flex-col gap-2">
        {items.map((w, i) => (
          <div key={i} className="waves-surface-tile p-3 text-ui-body text-ink-primary">
            <strong>{w.area}</strong> at {w.utilization}% — {w.recommendation}
          </div>
        ))}
      </div>
    </UiCard>
  );
}

const ADVISOR_SECONDARY_LISTS = [
  ["waste_alerts", WasteAlertsCard],
  ["scaling_opportunities", ScalingOpportunitiesCard],
  ["insights", InsightsCard],
  ["seo_insights", SeoInsightsCard],
  ["capacity_warnings", CapacityWarningsCard],
];
function AdvisorSecondaryLists({ data }) {
  return ADVISOR_SECONDARY_LISTS.map(([key, CardComp]) =>
    (data[key] || []).length > 0 ? <CardComp key={key} items={data[key]} /> : null,
  );
}

function AdvisorHistory({ history }) {
  if (history.length <= 1) return null;
  return (
    <UiCard className="p-4 flex flex-col gap-3">
      <h2 className="m-0 text-18 font-medium text-ink-primary">Previous Reports</h2>
      <div className="flex flex-wrap gap-2">
        {history.slice(1, 8).map((h, i) => (
          <div key={i} className="waves-surface-tile px-3 py-2 text-ui-body text-ink-secondary flex items-baseline gap-2 u-nums">
            <span className="text-ink-primary">{formatAdvisorDate(h.date, "short")}</span>
            <span className="font-medium text-ink-primary">{h.grade}</span>
            <span>{h.recommendation_count} {h.recommendation_count === 1 ? "rec" : "recs"}</span>
            {h.applied_count > 0 && <span className="text-ink-primary">({h.applied_count} applied)</span>}
          </div>
        ))}
      </div>
    </UiCard>
  );
}

export function AdvisorTab() {
  const { ask, dialog } = useAdminDialogs();
  const advisor = useAdvisorLoad();
  const { report, history, loading, loadError, historyError } = advisor;
  const { generating, generateError, applied, handleGenerate, handleApply } = useAdvisorActions(advisor, ask);
  if (loading) return <div className="text-ink-secondary py-10 text-center text-ui-body">Loading advisor report...</div>;
  const data = report?.report_data || {};
  const readError = [loadError, historyError].filter(Boolean).join(" ");
  return (
    <div className="flex flex-col gap-5 pb-8">
      {dialog}
      <AdvisorHeader report={report} generating={generating} onGenerate={handleGenerate} />
      <AdvisorNotices generating={generating} generateError={generateError} readError={readError} onRetry={advisor.reload} />
      {!report ? (
        // "No reports yet, press Regenerate" would invite a paid run when the read only failed.
        !loadError && <AdvisorNoReports />
      ) : (
        <>
          <AdvisorGradeCard data={data} />
          <RecommendationList
            recommendations={data.recommendations || []}
            flagged={hasFlaggedFindings(data)}
            unanalysed={data.grade === "N/A"}
            applied={applied}
            generating={generating}
            onApply={handleApply}
          />
          <AdvisorSecondaryLists data={data} />
          <AdvisorHistory history={history} />
        </>
      )}
      <AdsNegativeKeywordsCard />
    </div>
  );
}

export default function AdsPage() {
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const requestedTab = searchParams.get("tab");
  const canonicalTab = TAB_ALIASES[requestedTab] || requestedTab;
  const tab = TABS.some((item) => item.key === canonicalTab) || DIRECT_SUBVIEWS.has(canonicalTab)
    ? canonicalTab
    : "ppc-dashboard";
  const headerActiveKey = tab === "call-bridge" ? "ppc-dashboard" : tab;
  const setTab = (nextTab) => {
    if (nextTab === tab) return;
    const next = new URLSearchParams(searchParams);
    next.set("tab", nextTab);
    navigate({ pathname: location.pathname, search: `?${next.toString()}`, hash: location.hash });
  };

  // Report the validated leaf that actually renders, including fallbacks
  // reached through same-route history navigation.
  useRenderedTabBeacon("/admin/ppc", tab, [searchParams]);
  return (
    <UiSurface density="comfortable" className="ads-page mx-auto w-full max-w-[1400px]">
      <AdminCommandHeader
        title="PPC"
        icon={Megaphone}
        sections={UI_TABS}
        activeKey={headerActiveKey}
        onSectionChange={setTab}
        ariaLabel="PPC section"
        navGridClassName="grid-cols-2 md:grid-cols-4"
      />
      {tab === "ppc-dashboard" && (
        <div data-qa="ppc-dashboard">
          <Suspense fallback={<div className="text-ink-secondary py-10 text-center text-ui-body">Loading PPC dashboard...</div>}>
            <PPCDashboardPage onOpenCallBridge={() => setTab("call-bridge")} />
          </Suspense>
        </div>
      )}
      {tab === "route-fill" && <AdsRouteFillTab />}
      {tab === "advisor" && <AdvisorTab />}
      {tab === "service-lines" && <ServiceLinesTab />}
      {tab === "call-bridge" && <CallBridgeTab onBack={() => setTab("ppc-dashboard")} />}
    </UiSurface>
  );
}
