// admin-ui-standard: v1
import { withStaffConfirmation } from "./withStaffConfirmation";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { addStaffCalendarDays as addDays, staffMondayET as getMonday } from "../../../lib/staffTimeDate";
import { Badge, Button, Card, Checkbox, UiSurface } from "../../../components/ui";
import { TimesheetTab } from "./TimesheetTab";
import { ApprovalsWeekDetail } from "./ApprovalsWeekDetail";
import { API_BASE, STATUS_TONE, StatList, adminFetch, errMessage, fmt, fmtPct, sentenceCase, weekWords } from "./staffShared";

// Minutes from the server as hours; a missing value counts as none.
const hours = (minutes) => (parseFloat(minutes) || 0) / 60;

// ===========================================================================
// ApprovalsTab — Staff > Timesheets: approve each tech's week, then the week by day
// ===========================================================================
// The weekStart a bell link carries: used only when it is a real YYYY-MM-DD Monday.
function mondayFromParam(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCDay() === 1 && addDays(value, 0) === value ? value : null;
}

function ApprovalsTab({ confirm, showToast, weekStartParam = null }) {
  const lastMonday = useMemo(() => {
    return addDays(getMonday(new Date()), -7);
  }, []);
  const linkedWeek = mondayFromParam(weekStartParam);
  const [weekStart, setWeekStart] = useState(linkedWeek || lastMonday);
  // A bell clicked while this page is open changes the parameter: follow it.
  useEffect(() => {
    if (linkedWeek) setWeekStart(linkedWeek);
  }, [linkedWeek]);
  const [techs, setTechs] = useState([]);
  // The week the cards in `techs` were read for. Cards and their actions show
  // only while it is the week on screen and the last read did not fail, so a
  // failed week switch never leaves the previous week's cards under the new
  // heading.
  const [loadedWeek, setLoadedWeek] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const loadRequestRef = useRef(0);
  const detailRequestRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(new Set());
  const [expanded, setExpanded] = useState(null);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const weekStartRef = useRef(weekStart);
  weekStartRef.current = weekStart;
  // A week link or refresh can replace the reviewed rows while the dialog is open.
  const askForWeek = async (message, options) => {
    const request = loadRequestRef.current;
    const answer = await confirm(message, options);
    return request === loadRequestRef.current && weekStartRef.current === weekStart ? answer : null;
  };
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [busyTechId, setBusyTechId] = useState(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  const load = useCallback(async () => {
    const request = ++loadRequestRef.current;
    setLoading(true);
    setLoadFailed(false);
    try {
      const data = await adminFetch(
        `/admin/timesheets/pending?weekStart=${weekStart}`,
      );
      if (request !== loadRequestRef.current) return;
      setTechs(data.techs || []);
      setLoadedWeek(weekStart);
      setSelected(new Set());
    } catch (e) {
      if (request !== loadRequestRef.current) return;
      setLoadFailed(true);
      showToast(`Load failed: ${errMessage(e)}`);
    } finally {
      if (request === loadRequestRef.current) setLoading(false);
    }
  }, [weekStart, showToast]);

  useEffect(() => {
    load();
  }, [load]);

  // Another week drops the old week's selection and open detail at once,
  // including a detail read still on its way.
  useEffect(() => {
    detailRequestRef.current += 1;
    setSelected(new Set());
    setExpanded(null);
    setDetail(null);
    setDetailLoading(false);
    setDetailError("");
  }, [weekStart]);

  const refreshDetail = useCallback(async (techId) => {
    const request = ++detailRequestRef.current;
    setExpanded(techId);
    setDetailLoading(true);
    setDetailError("");
    try {
      const d = await adminFetch(
        `/admin/timesheets/week-detail?technicianId=${techId}&weekStart=${weekStart}`,
      );
      if (request === detailRequestRef.current) {
        setDetail(d);
        setDetailError("");
      }
    } catch (e) {
      if (request === detailRequestRef.current) {
        const msg = errMessage(e);
        setDetailError(msg);
        showToast(`Detail load failed: ${msg}`);
      }
    } finally {
      if (request === detailRequestRef.current) setDetailLoading(false);
    }
  }, [weekStart, showToast]);

  const loadDetail = async (techId) => {
    if (expanded === techId) {
      detailRequestRef.current += 1;
      setExpanded(null);
      setDetail(null);
      setDetailLoading(false);
      setDetailError("");
      return;
    }
    setDetail(null);
    await refreshDetail(techId);
  };

  const toggleSelect = (id) => {
    const next = new Set(selected);
    next.has(id) ? next.delete(id) : next.add(id);
    setSelected(next);
  };

  const current = loadedWeek === weekStart && !loadFailed;
  const rows = current ? techs : [];

  const selectAllPending = () => {
    setSelected(
      new Set(
        rows
          .filter((t) => t.status !== "approved")
          .map((t) => t.technician_id),
      ),
    );
  };

  const refreshAfterMutation = (actionWeek, techId = null) => {
    if (weekStartRef.current !== actionWeek) return undefined;
    load();
    if (techId && expandedRef.current === techId) {
      return refreshDetail(techId);
    }
    return undefined;
  };

  const approveOne = async (techId) => {
    if (busyTechId || bulkBusy) return;
    setBusyTechId(techId);
    try {
      const reviewToken = techs.find(
        (candidate) => candidate.technician_id === techId,
      )?.review_token;
      await adminFetch("/admin/timesheets/approve", {
        method: "POST",
        body: { technicianId: techId, weekStart, reviewToken },
      });
      showToast("Week approved");
      refreshAfterMutation(weekStart, techId);
    } catch (e) {
      showToast(`Approve failed: ${errMessage(e)}`);
    } finally {
      setBusyTechId(null);
    }
  };

  const bulkApprove = async () => {
    if (!selected.size || bulkBusy) return;
    const question = `Approve ${selected.size} tech week${selected.size === 1 ? "" : "s"}?`;
    if (!(await askForWeek(question, { confirmLabel: "Approve selected" }))) return;
    setBulkBusy(true);
    try {
      const r = await adminFetch("/admin/timesheets/bulk-approve", {
        method: "POST",
        body: {
          technicianIds: [...selected],
          weekStart,
          reviewTokens: Object.fromEntries(
            techs
              .filter((candidate) => selected.has(candidate.technician_id))
              .map((candidate) => [candidate.technician_id, candidate.review_token]),
          ),
        },
      });
      const failedSummary = r.failed?.length
        ? `, ${r.failed.length} failed (${r.failed.map((f) => f.error).filter(Boolean).slice(0, 2).join("; ")})`
        : "";
      showToast(`Approved ${r.approved}${failedSummary}`, { error: r.approved === 0 && (r.failed?.length || 0) > 0 });
      refreshAfterMutation(weekStart);
    } catch (e) {
      showToast(`Bulk approve failed: ${errMessage(e)}`);
    } finally {
      setBulkBusy(false);
    }
  };

  const unlock = async (techId) => {
    if (busyTechId || bulkBusy) return;
    const reason = await askForWeek("Reason for unlocking this week?", { input: "Reason", confirmLabel: "Unlock week" });
    if (!reason || !reason.trim()) return;
    setBusyTechId(techId);
    try {
      const reviewToken = techs.find(
        (candidate) => candidate.technician_id === techId,
      )?.review_token;
      await adminFetch("/admin/timesheets/unlock", {
        method: "POST",
        body: { technicianId: techId, weekStart, reason: reason.trim(), reviewToken },
      });
      showToast("Week unlocked");
      refreshAfterMutation(weekStart, techId);
    } catch (e) {
      showToast(`Unlock failed: ${errMessage(e)}`);
    } finally {
      setBusyTechId(null);
    }
  };

  const disputeEntry = async (entryId) => {
    const reason = await askForWeek("Reason for disputing this entry?", { input: "Reason", confirmLabel: "Dispute entry" });
    if (!reason || !reason.trim()) return;
    const targetTechId = expandedRef.current;
    try {
      await adminFetch("/admin/timesheets/dispute", {
        method: "POST",
        body: { entryId, reason: reason.trim() },
      });
      showToast("Entry disputed");
      await refreshAfterMutation(weekStart, targetTechId);
    } catch (e) {
      showToast(`Dispute failed: ${errMessage(e)}`);
    }
  };

  // Confirm an automatic clock-out as it stands (GATE_SHIFT_CLOSE_REVIEW).
  const confirmAutoClose = async (entryId) => {
    const targetTechId = expandedRef.current;
    try {
      await adminFetch(`/admin/timetracking/entries/${entryId}/confirm-auto-close`, {
        method: "POST",
      });
      showToast("Clock-out confirmed");
      await refreshAfterMutation(weekStart, targetTechId);
    } catch (e) {
      showToast(`Confirm failed: ${errMessage(e)}`);
    }
  };

  const exportCsv = () => {
    const token = localStorage.getItem("waves_admin_token");
    fetch(`${API_BASE}/admin/timesheets/export?weekStart=${weekStart}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(async (r) => {
        if (!r.ok) {
          let msg = `HTTP ${r.status}`;
          try {
            const body = await r.json();
            if (body?.error) msg = body.error;
          } catch { /* non-JSON error */ }
          throw new Error(msg);
        }
        return r.blob();
      })
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `payroll_week_${weekStart}.csv`;
        a.click();
        URL.revokeObjectURL(url);
      })
      .catch((e) => showToast(`Export failed: ${e.message}`));
  };

  const totalOT = rows.reduce((s, t) => s + hours(t.overtime_minutes), 0);
  const pendingCount = rows.filter((t) => t.status !== "approved").length;
  const week = weekWords(weekStart);

  return (
    <UiSurface density="comfortable" className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="grid gap-3 sm:flex sm:items-center sm:justify-between">
        <div className="flex items-center gap-1">
          <Button variant="ghost" aria-label="Previous week" onClick={() => setWeekStart(addDays(weekStart, -7))}>
            <ChevronLeft aria-hidden size={18} />
          </Button>
          <span className="u-nums font-medium">{week}</span>
          <Button variant="ghost" aria-label="Next week" onClick={() => setWeekStart(addDays(weekStart, 7))}>
            <ChevronRight aria-hidden size={18} />
          </Button>
        </div>
        {/* The actions share one row: it swipes sideways only when it is too narrow. */}
        <div className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
          <Button variant="ghost" onClick={() => setWeekStart(lastMonday)}>Last week</Button>
          <Button variant="ghost" onClick={() => setWeekStart(addDays(lastMonday, 7))}>This week</Button>
          <Button onClick={exportCsv}>Export CSV</Button>
        </div>
      </div>
      {totalOT > 0 && (
        <p className="m-0 text-ink-secondary">
          <strong className="font-semibold text-warn-fg">{totalOT.toFixed(1)}h overtime</strong> across the team this
          week. Review before approving.
        </p>
      )}
      <div className="flex items-center justify-between gap-3">
        <p className="m-0 shrink-0 text-ink-secondary">
          {loading ? "Loading…" : current ? `${rows.length} tech${rows.length === 1 ? "" : "s"} · ${pendingCount} pending` : ""}
        </p>
        <div className="u-scroll-strip -m-1 flex min-w-0 gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
          {pendingCount > 0 && <Button variant="ghost" onClick={selectAllPending}>Select all pending</Button>}
          {current && selected.size > 0 && (
            <Button onClick={bulkApprove} disabled={bulkBusy}>{bulkBusy ? "Approving…" : `Approve ${selected.size} selected`}</Button>
          )}
        </div>
      </div>
      {loadFailed && !loading && (
        <p role="alert" className="m-0 flex flex-wrap items-center gap-3 text-alert-fg">
          Could not load timesheets for {week}.
          <Button variant="ghost" onClick={load}>Retry</Button>
        </p>
      )}
      {current && rows.length === 0 && !loading && (
        <p className="m-0 py-10 text-center text-ink-secondary">No timesheets for {week}.</p>
      )}
      {rows.map((t) => (
        <TechWeekCard
          key={t.technician_id}
          t={t}
          selected={selected.has(t.technician_id)}
          onToggle={() => toggleSelect(t.technician_id)}
          expanded={expanded === t.technician_id}
          onDetails={() => loadDetail(t.technician_id)}
          busy={busyTechId === t.technician_id}
          bulkBusy={bulkBusy}
          onApprove={() => approveOne(t.technician_id)}
          onUnlock={() => unlock(t.technician_id)}
        >
          <ApprovalsWeekDetail
            detail={detail}
            loading={detailLoading}
            error={detailError}
            approved={t.status === "approved"}
            onRetry={() => refreshDetail(t.technician_id)}
            onConfirmAutoClose={confirmAutoClose}
            onDispute={disputeEntry}
          />
        </TechWeekCard>
      ))}
      {/* After the read above, which refreshes the daily totals; every change reads both again. */}
      {!loading && current && <TimesheetTab weekStart={weekStart} showToast={showToast} />}
    </UiSurface>
  );
}

// The week's numbers. Paid hours when an unpaid lunch is on the week (regular + overtime
// from the server); otherwise the shift hours, as before.
function WeekStats({ t }) {
  const lunch = hours(t.unpaid_meal_minutes);
  const overtime = hours(t.overtime_minutes);
  const stats = [
    [lunch > 0 ? "Paid hours" : "Hours", lunch > 0 ? hours(t.regular_minutes) + overtime : hours(t.total_shift_minutes)],
    lunch > 0 && ["Unpaid lunch", lunch],
    ["OT", overtime, overtime > 0 && "warn"],
  ].filter(Boolean).map(([label, value, tone]) => [label, `${value.toFixed(1)}h`, tone]);
  stats.push(["Jobs", t.job_count || 0], ["Revenue", fmt(t.total_revenue)], ["RPMH", fmt(t.avg_rpmh)], ["Util %", fmtPct(t.utilization_pct)]);
  return <StatList stats={stats} />;
}

// One tech's week: tick it for bulk approval, read its numbers, then Details and Approve or Unlock.
function TechWeekCard({ t, selected, onToggle, expanded, onDetails, busy, bulkBusy, onApprove, onUnlock, children }) {
  const status = t.status || "pending";
  const approved = status === "approved";
  const action = approved
    ? { label: "Unlock", busyLabel: "Working…", variant: "ghost", run: onUnlock }
    : { label: "Approve", busyLabel: "Approving…", variant: "primary", run: onApprove };
  const reviews = t.auto_close_pending;
  return (
    <Card className="grid gap-4 p-4">
      <div className="flex items-start gap-3">
        {!approved && (
          <Checkbox className="mt-1" aria-label={`Select ${t.tech_name || "this technician"} for bulk approval`} checked={selected} onChange={onToggle} />
        )}
        <div className="grid min-w-0 gap-1.5">
          <h3 className="m-0 text-ui-title font-semibold">{t.tech_name}</h3>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            <Badge tone={STATUS_TONE[status]}>{sentenceCase(status)}</Badge>
            {/* The tech's sign-off matters only until the week is approved. */}
            {!approved && (t.tech_signed_at
              ? <Badge tone="strong" title={t.tech_signature && `Signed by ${t.tech_signature}`}>Tech signed</Badge>
              : <Badge>Awaiting tech sign-off</Badge>)}
            {reviews > 0 && <Badge tone="warn">{reviews} automatic clock-out{reviews === 1 ? "" : "s"} to review</Badge>}
          </div>
        </div>
      </div>
      <WeekStats t={t} />
      <div className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
        <Button variant="ghost" onClick={onDetails}>{expanded ? "Hide" : "Details"}</Button>
        <Button variant={action.variant} onClick={action.run} disabled={busy || bulkBusy}>{busy ? action.busyLabel : action.label}</Button>
      </div>
      {expanded && <div className="border-t border-hairline pt-4">{children}</div>}
    </Card>
  );
}


const ConfirmedApprovalsTab = withStaffConfirmation(ApprovalsTab);
export { ConfirmedApprovalsTab as ApprovalsTab };
