// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { ActionFeedback, Badge, Button, Card, Checkbox, SearchInput, UiSurface, cn } from "../../components/ui";
import { adminFetch } from "../../utils/admin-fetch";
import { formatETDateOnly, formatETDateTime } from "../../lib/timezone";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { wordsMatcher } from "./agents/laneSearch";

const LINK = "inline-flex min-h-11 items-center text-[var(--waves-ocean)] underline [overflow-wrap:anywhere] u-focus-ring";
const SUMMARY = "cursor-pointer py-3 font-medium text-[var(--waves-ocean)] u-focus-ring";
const SECTION = "border-b border-hairline border-zinc-200 px-4 py-3 last:border-b-0";
// A phone stacks the decisions under the runs, so the list opens short.
const RUNS_SHOWN = 5;
const ATTENTION = new Set(["failed", "completed_with_errors"]);
const LABELS = { dry_run: "Dry-run", apply: "Apply", completed_with_errors: "Completed with errors", no_change: "No change" };
const label = (value) => LABELS[value] || String(value || "Unknown").replace(/_/g, " ");
const shortId = (id) => id ? String(id).slice(0, 8) : "unavailable";
const fmt = (value) => value ? formatETDateTime(value, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
const customerName = (log) => [log.customer_first_name, log.customer_last_name].filter(Boolean).join(" ") || `Customer ${shortId(log.customer_id)}`;
const dateOnly = (value) => String(value || "").slice(0, 10);

function StatusTag({ value, alert }) {
  return <Badge tone={alert ? "alert" : "neutral"} active={value === "running"}>{label(value)}</Badge>;
}

// The flex rule as the run recorded it (config.js flexPolicyFacts): the night freeze in hours, the widest band, and
// whether a day-only promise also froze a visit. A run saved before those fields existed states only what every flex
// run had in common: the 5-day band, and a freeze near the visit's date.
function flexPolicyText(config) {
  const parts = ["Flexible rule: checks plan visits from tomorrow."];
  const hours = Number(config.flexFreezeHours);
  if (Number.isInteger(hours) && hours > 1) {
    const told = config.dayOnlyPromise === true ? "its day or time" : "its time";
    parts.push(`A visit is frozen ${hours} hours before it, once its ${hours - 1}-hour reminder is sent, or once the customer was told ${told}.`);
  } else {
    parts.push("A visit is frozen close to its date, or once its reminder is sent.");
  }
  parts.push("A move to another day lands at least 5 days out, within 5 days of the visit's date.");
  if (Number(config.flexWideRadiusDays) === 7 && Number(config.flexBimonthlyRadiusDays) === 6) {
    parts.push("A bimonthly visit may move up to 6 days, and a visit that repeats every 12 weeks or less often (quarterly, longer) up to 7 days, when the nearest other visit of its series is 56 days away or more.");
  } else if (Number(config.flexWideRadiusDays) === 7) {
    parts.push("A visit that repeats every 8 weeks or less often (bimonthly, quarterly, longer) may move up to 7 days, when the nearest other visit of its series is 56 days away or more.");
  }
  return parts.join(" ");
}

// The day-move rule in force for a run. Runs recorded before guardMode existed
// carry only routeTiersEnabled, so that is the fallback.
function policyText(config) {
  const mode = config.guardMode || (config.routeTiersEnabled ? "tiers" : "legacy");
  if (mode === "flex") return flexPolicyText(config);
  if (mode === "tiers") return "Tiered routing: evaluates visits from 7 days out, with reminder freezes and a five-day destination floor.";
  return `Evaluates visits more than ${config.lockWindowDays} days out.`;
}

function Policy({ config }) {
  if (!config) return <p className="m-0">Operating policy unavailable.</p>;
  return <div className="space-y-2">
    <p className="m-0">{policyText(config)}</p>
    <p className="m-0">Looks ahead {config.lookaheadDays} days · Up to {config.maxChangesPerRun} appointment changes per run.</p>
    <p className="m-0">Apply permission: {config.applyAllowed ? "enabled" : "disabled"}{config.applyBlocked ? ". Requested apply mode was reduced to dry-run" : ""}.</p>
  </div>;
}

function Placement({ title, date, start, end, technician, status }) {
  return <div className="rounded-md bg-surface-hover p-3">
    <div className="font-medium text-zinc-900">{title}</div>
    <div className="u-nums">{formatETDateOnly(date) || "No placement recorded"} {start && `${String(start).slice(0, 5)}–${String(end || "—").slice(0, 5)} ET`}</div>
    <div>Technician: {shortId(technician)} · {label(status)}</div>
  </div>;
}

// What a no-slot search saw (audit 2026-10-22, finding 6): its window and,
// per day the slot finder searched, how many open starts it found before any
// filter. A full week reads as full, not as a fault; a day that is closed or
// that nobody works is not listed.
function searchEvidence(search) {
  if (!search || typeof search !== "object") return [];
  const day = (d) => formatETDateOnly(d, { weekday: "short", month: "short", day: "numeric" });
  const days = Object.entries(search.open_starts_by_date || {});
  return [
    ["Days searched", search.date_from && search.date_to ? `${day(search.date_from)} – ${day(search.date_to)}` : null],
    ["Open starts by day", days.length ? days.map(([d, n]) => `${day(d)}: ${n}`).join(" · ") : "No open working day in the window"],
  ];
}

function Decision({ log, onRefresh, onSavingChange }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const metrics = log.route_metrics_snapshot || {};
  const constraints = log.constraints_checked || {};
  const prefs = log.portal_preferences_snapshot || {};
  const evidence = [
    ["Original score", log.old_score], ["Candidate score", log.new_score],
    ["Required improvement", constraints.threshold],
    ["Original detour (minutes)", metrics.current_detour_minutes],
    ["Candidate detour (minutes)", metrics.candidate_detour_minutes],
    ["Capability", constraints.capability_level],
    ["Preferred day", prefs.preferred_day], ["Preferred time", prefs.preferred_time],
    ["Blackout start", prefs.blackout_start], ["Blackout end", prefs.blackout_end],
    ...searchEvidence(constraints.search),
  ].filter(([, value]) => value != null);
  const changeProtection = async (control, field, value) => {
    onSavingChange(true);
    setSaving(true);
    setError(null);
    try {
      await adminFetch(`/admin/auto-dispatch/services/${encodeURIComponent(log.current_visit_id)}/${control}`, {
        method: "PATCH", body: JSON.stringify({ [field]: value }),
      });
      await onRefresh();
    } catch (err) { setError(err.message || "Unable to update visit protection"); }
    finally { setSaving(false); onSavingChange(false); }
  };
  return <article className="px-4 py-3 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center gap-x-3">
      {log.customer_id
        ? <Link className={cn(LINK, "text-16 font-semibold")} to={`/admin/customers?customerId=${encodeURIComponent(log.customer_id)}`}>{customerName(log)}</Link>
        : <span className="text-16 font-semibold text-zinc-900">{customerName(log)}</span>}
      <StatusTag value={log.action} alert={log.action === "failed"} />
    </div>
    <div className="text-ink-secondary">{log.service_type || "Appointment"} · {shortId(log.scheduled_service_id)}</div>
    <p className="my-2">{log.reason_description || label(log.reason_code)}</p>
    {log.score_improvement != null && <p className="my-2">Score improvement: {Number(log.score_improvement).toFixed(1)}</p>}
    <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
      <Placement title="Before" date={log.old_scheduled_date} start={log.old_window_start} end={log.old_window_end} technician={log.old_technician_id} status={log.old_status} />
      {log.new_scheduled_date && <Placement title={log.action === "changed" ? "Applied placement" : "Candidate placement"} date={log.new_scheduled_date} start={log.new_window_start} end={log.new_window_end} technician={log.new_technician_id} status={log.new_status} />}
    </div>
    {log.current_scheduled_date && <Link className={cn(LINK, "mt-1")} to={`/admin/dispatch?tab=schedule&date=${dateOnly(log.current_scheduled_date)}&appointment=${encodeURIComponent(log.current_visit_id)}`}>Open appointment · {formatETDateOnly(log.current_scheduled_date)}</Link>}
    <details>
      <summary className={SUMMARY}>Decision details and visit controls</summary>
      <p className="mb-3 mt-0">Decision: {label(log.reason_code)}</p>
      <dl className="m-0 grid grid-cols-2 gap-3">
        {evidence.map(([name, value]) => <div key={name}><dt className="text-ink-secondary">{name}</dt><dd className="m-0 u-nums">{String(value)}</dd></div>)}
      </dl>
      {log.error_message && <ActionFeedback error>{log.error_message}</ActionFeedback>}
      {log.current_visit_id && <fieldset data-swipe-free disabled={saving} className="mx-0 my-3 min-w-0 rounded-md border-hairline border-zinc-200 px-3 pb-2 pt-1">
        <legend className="px-1 font-medium text-zinc-900">Current visit protection</legend>
        <p className="my-1">Applies to this occurrence. These controls also protect it from route reordering.</p>
        <div className="flex flex-col items-start">
          <Checkbox label="Lock this visit from automation" checked={log.auto_dispatch_locked === true} onChange={(e) => changeProtection("lock", "locked", e.target.checked)} />
          <Checkbox label="Exclude this visit until re-included" checked={log.auto_dispatch_excluded === true} onChange={(e) => changeProtection("exclusion", "excluded", e.target.checked)} />
        </div>
      </fieldset>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </details>
  </article>;
}

function RetryNotice({ error, action, onRetry, busy = false }) {
  return <div className="space-y-2 px-4 py-3">
    <ActionFeedback error>{error}</ActionFeedback>
    <Button onClick={() => onRetry()} disabled={busy} loading={busy}>{action}</Button>
  </div>;
}

function DecisionList({ logs, onRefresh, onSavingChange }) {
  const [query, setQuery] = useState("");
  if (!logs.length) return <ActionFeedback className="px-4 py-3">No decision rows were recorded for this run.</ActionFeedback>;
  const matches = wordsMatcher(query);
  // Rows are hidden, not unmounted: an open row keeps its error and its save.
  const shown = new Set(logs.filter((log) => matches([customerName(log), log.service_type, label(log.action), log.reason_description, label(log.reason_code)])).map((log) => log.id));
  return <>
    <div className="px-4 py-3"><SearchInput aria-label="Search decisions" value={query} onChange={(e) => setQuery(e.target.value)} /></div>
    {!shown.size && <ActionFeedback className="px-4 py-3">No decisions match your search.</ActionFeedback>}
    {logs.map((log) => <div key={log.id} hidden={!shown.has(log.id)} className="border-t border-hairline border-zinc-200"><Decision log={log} onRefresh={onRefresh} onSavingChange={onSavingChange} /></div>)}
  </>;
}

function RunDetails({ selected, state, onRefresh, onSavingChange }) {
  if (!selected) return <ActionFeedback className="px-4 py-3">Select a run to see its decisions.</ActionFeedback>;
  const retry = state.error && <RetryNotice error={state.error} action="Retry decisions" onRetry={onRefresh} />;
  if (!state.data) return retry || (state.loading ? <ActionFeedback className="px-4 py-3">Loading decisions…</ActionFeedback> : null);
  const { run, logs } = state.data;
  const attention = ATTENTION.has(run.status);
  return <>
    {retry}
    <div className={SECTION}>
      <div className="flex flex-wrap gap-x-3"><StatusTag value={run.status} alert={attention} /><StatusTag value={run.mode} /></div>
      <p className="my-1 u-nums">{fmt(run.started_at)} ET · {run.triggered_by === "catch_up" ? "catch-up" : (run.triggered_by || "Unknown trigger")} · Run {shortId(run.id)}</p>
      {run.status === "running" && <p className="my-1">This run is in progress. Its decisions update automatically.</p>}
      {attention && <ActionFeedback error>{run.error_message || "This run needs attention. Review the failed decisions below."}</ActionFeedback>}
      <details><summary className={SUMMARY}>Policy recorded for this run</summary><Policy config={run.config_snapshot} /></details>
    </div>
    <DecisionList key={run.id} logs={logs} onRefresh={onRefresh} onSavingChange={onSavingChange} />
  </>;
}

function CurrentOperation({ automation, loading }) {
  return <Card className="space-y-1 p-4">
    <h3 className="m-0 text-14 font-medium text-zinc-900">Current operation</h3>
    {automation ? <>
      <p className="m-0">Scheduled run: {automation.scheduledEnabled ? "enabled · daily at 4:10 a.m. Eastern" : "disabled"} · Configured mode: {label(automation.config.mode)}</p>
      <details><summary className={SUMMARY}>Current policy</summary><Policy config={automation.config} /></details>
    </> : <p className="m-0">{loading ? "Loading operating status…" : "Current operating status unavailable."}</p>}
    <p className="m-0 text-ink-secondary">A dry-run moves no appointments. It saves audit records and may use Google geocoding to save missing customer coordinates.</p>
  </Card>;
}

function RunRow({ run, active, onSelect }) {
  return <button
    type="button"
    onClick={() => onSelect(run.id)}
    aria-pressed={active}
    className={cn(
      "flex w-full cursor-pointer items-center gap-3 border-0 border-b border-solid border-hairline border-zinc-200 px-4 py-3 text-left text-14 text-zinc-800 u-focus-ring",
      active ? "bg-[var(--waves-ice)]" : "bg-surface-card hover:bg-surface-hover",
    )}
  >
    <span className="min-w-0 flex-1">
      <span className="flex flex-wrap gap-x-3"><StatusTag value={run.status} alert={ATTENTION.has(run.status)} /> <StatusTag value={run.mode} /></span>
      <span className="block font-medium text-zinc-900 u-nums">{fmt(run.started_at)} ET</span>
      <span className="block text-ink-secondary u-nums">{run.total_evaluated} evaluated · {run.total_recommended} recommended · {run.total_changed} changed · {run.total_skipped} skipped · {run.total_failed} failed decisions</span>
    </span>
    <ChevronRight size={16} aria-hidden="true" />
  </button>;
}

function RecentRuns({ list, selected, onSelect, onRetry }) {
  const [all, setAll] = useState(false);
  const { runs, loading, error } = list;
  const shown = all ? runs : runs.filter((run, index) => index < RUNS_SHOWN || run.id === selected);
  return <Card className="min-w-0 self-start overflow-hidden" role="region" aria-label="Recent runs">
    <h3 className={cn(SECTION, "m-0 text-14 font-medium text-zinc-900")}>Recent runs</h3>
    {error && <RetryNotice error={error} action="Retry runs" onRetry={onRetry} busy={loading} />}
    {loading && <ActionFeedback className="px-4 py-3">Loading runs…</ActionFeedback>}
    {!loading && !error && runs.length === 0 && <ActionFeedback className="px-4 py-3">No runs yet. Run a dry-run to start.</ActionFeedback>}
    {shown.map((run) => <RunRow key={run.id} run={run} active={selected === run.id} onSelect={onSelect} />)}
    {runs.length > RUNS_SHOWN && <Button variant="ghost" className="w-full" aria-expanded={all} onClick={() => setAll((value) => !value)}>{all ? "Show fewer runs" : `Show all ${runs.length} runs`}</Button>}
  </Card>;
}

export default function AutoDispatchPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const selected = searchParams.get("run");
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [list, setList] = useState({ runs: [], automation: null, loading: true, error: null });
  const [detail, setDetail] = useState({ data: null, loading: false, error: null });
  const [running, setRunning] = useState(false);
  const [savingControls, setSavingControls] = useState(0);
  const [runMessage, setRunMessage] = useState(null);
  const [runError, setRunError] = useState(null);
  const mounted = useRef(true);
  const listRequest = useRef(0);
  const detailRequest = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const selectRun = (id) => setSearchParams((current) => {
    const params = new URLSearchParams(current);
    params.set("run", id);
    return params;
  });

  const loadRuns = useCallback(async ({ background = false } = {}) => {
    const request = ++listRequest.current;
    if (!background) setList((previous) => ({ ...previous, loading: true, error: null }));
    try {
      const data = await adminFetch("/admin/auto-dispatch/runs?limit=50");
      if (mounted.current && request === listRequest.current) {
        setList({ runs: data.runs, automation: data.automation, loading: false, error: null });
      }
    } catch (err) {
      if (mounted.current && request === listRequest.current) {
        setList((previous) => ({ ...previous, loading: false, error: err.message || "Failed to load runs" }));
      }
    }
  }, []);

  const loadDetail = useCallback(async (runId, { clear = false } = {}) => {
    if (!runId) {
      detailRequest.current += 1;
      setDetail({ data: null, loading: false, error: null });
      return;
    }
    const request = ++detailRequest.current;
    setDetail((previous) => ({ data: clear ? null : previous.data, loading: true, error: null }));
    try {
      const data = await adminFetch(`/admin/auto-dispatch/runs/${encodeURIComponent(runId)}`);
      if (mounted.current && request === detailRequest.current && selectedRef.current === runId) {
        setDetail({ data, loading: false, error: null });
      }
    } catch (err) {
      if (mounted.current && request === detailRequest.current && selectedRef.current === runId) {
        setDetail((previous) => ({ ...previous, loading: false, error: err.message || "Failed to load decisions" }));
      }
    }
  }, []);

  const refresh = useCallback(({ background = false } = {}) => {
    const runId = selectedRef.current;
    return Promise.all([
      loadRuns({ background }),
      runId ? loadDetail(runId) : Promise.resolve(),
    ]);
  }, [loadDetail, loadRuns]);

  const handleSavingChange = useCallback((saving) => {
    if (saving) {
      detailRequest.current += 1;
      setDetail((previous) => ({ ...previous, loading: false }));
    }
    setSavingControls((count) => saving ? count + 1 : Math.max(0, count - 1));
  }, []);

  useEffect(() => {
    loadRuns();
  }, [loadRuns]);

  useEffect(() => {
    loadDetail(selected, { clear: true });
  }, [loadDetail, selected]);

  useVisiblePageRefresh(() => refresh({ background: true }), {
    intervalMs: detail.data?.run?.status === "running" ? 30_000 : 60_000,
    enabled: !list.loading && !detail.loading && !running && savingControls === 0,
  });

  const triggerDryRun = async () => {
    setRunning(true);
    setRunError(null);
    setRunMessage(null);
    try {
      const result = await adminFetch("/admin/auto-dispatch/run", { method: "POST", body: JSON.stringify({ mode: "dry_run" }) });
      if (!mounted.current) return;
      if (result.runId) selectRun(result.runId);
      if (result.status !== "completed") setRunError(`Dry-run ${label(result.status)}. Review the selected run for details.`);
      else setRunMessage("Dry-run completed. Its decisions are selected below.");
      await refresh();
    } catch (err) { if (mounted.current) setRunError(err.message || "Run failed"); }
    finally { if (mounted.current) setRunning(false); }
  };

  return <UiSurface className="min-h-full space-y-4 pb-6 text-14 text-zinc-800">
    <div className="flex flex-wrap items-center justify-between gap-x-3">
      <h2 className="m-0 text-18 font-medium text-zinc-900">Auto-Dispatch</h2>
      <Button onClick={triggerDryRun} disabled={running} loading={running}>{running ? "Running…" : "Run dry-run"}</Button>
      <Link to="/admin/dispatch" className={cn(LINK, "w-full")}>Open dispatch board</Link>
    </div>
    {runError && <ActionFeedback error>{runError}</ActionFeedback>}
    {runMessage && <ActionFeedback>{runMessage}</ActionFeedback>}
    <CurrentOperation automation={list.automation} loading={list.loading} />
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(320px,1fr)_minmax(360px,1.4fr)]">
      <RecentRuns list={list} selected={selected} onSelect={selectRun} onRetry={loadRuns} />
      <Card className="min-w-0 self-start overflow-hidden" role="region" aria-label="Run decisions">
        <h3 className={cn(SECTION, "m-0 text-14 font-medium text-zinc-900")}>Decisions</h3>
        <RunDetails selected={selected} state={detail} onRefresh={refresh} onSavingChange={handleSavingChange} />
      </Card>
    </div>
  </UiSurface>;
}
