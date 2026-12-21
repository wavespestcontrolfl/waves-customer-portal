// admin-ui-standard: v1
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { formatETDateOnly, formatETTime } from "../../../lib/timezone";
import { addStaffCalendarDays as addDays, staffMondayET as getMonday } from "../../../lib/staffTimeDate";
import { Badge, Button, Card, Table, TBody, TD, TH, THead, TR, UiSurface } from "../../../components/ui";
import { API_BASE, DAYS, adminFetch, fmtHrs, paidMinutesOf, unpaidMinutesOf } from "./staffShared";

// =============================================================================
// TIMESHEET TAB
// =============================================================================
const AUTO_CLOCK_IN_SOURCES = new Set(["truck_gps", "geofence_auto"]);
// Tag tones: amber waits for a person, red was refused or disputed.
const STATUS_TONE = {
  pending: "warn", edited: "warn", rejected: "alert", disputed: "alert", voided: "alert",
  approved: "strong", exported: "strong", active: "strong",
};
// Hours of a day: dark once approved or exported, amber while they wait, red when refused or disputed.
const HOURS_CLASS = { approved: "text-zinc-900", exported: "text-zinc-900", pending: "text-warn-fg", edited: "text-warn-fg" };
// "admin_time" -> "Admin time"
const words = (value) => {
  const text = String(value || "").replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const dayWords = (ymd) => formatETDateOnly(ymd, { weekday: "short", month: "short", day: "numeric" });
const weekWords = (start, end) =>
  `${formatETDateOnly(start, { month: "short", day: "numeric" })} to ${formatETDateOnly(end, { month: "short", day: "numeric", year: "numeric" })}`;

export function TimesheetTab({ showToast, onOpenApprovals }) {
  const [weekStart, setWeekStart] = useState(() => getMonday(new Date()));
  const [dailies, setDailies] = useState([]);
  const [techs, setTechs] = useState([]);
  const [expanded, setExpanded] = useState(null); // { techId, date }
  // null while the open day's entries load or after a failed read; only the
  // latest request may fill it, so a slow answer for another day never shows
  // under this day's heading.
  const [cellEntries, setCellEntries] = useState(null);
  const [cellLoadFailed, setCellLoadFailed] = useState(false);
  const cellRequestRef = useRef(0);
  const [loading, setLoading] = useState(true);
  // A failed week read shows a notice instead of a grid of "--" days.
  const [loadFailed, setLoadFailed] = useState(false);
  const loadRequestRef = useRef(0);

  const weekEnd = useMemo(() => addDays(weekStart, 6), [weekStart]);

  const load = useCallback(async () => {
    const request = ++loadRequestRef.current;
    setLoading(true);
    setLoadFailed(false);
    try {
      const [dailyRes, dashRes] = await Promise.all([
        adminFetch(
          `/admin/timetracking/daily?startDate=${weekStart}&endDate=${weekEnd}`,
        ),
        adminFetch("/admin/timetracking"),
      ]);
      if (request !== loadRequestRef.current) return;
      setDailies(dailyRes);
      setTechs(dashRes.allTechs || []);
    } catch (e) {
      if (request !== loadRequestRef.current) return;
      // The rows on hand may belong to another week; drop them, and the
      // open day with them, so nothing shows under this week but the notice.
      setDailies([]);
      setTechs([]);
      cellRequestRef.current += 1;
      setExpanded(null);
      setLoadFailed(true);
      showToast("Failed to load timesheet");
    }
    setLoading(false);
  }, [weekStart, weekEnd]);

  useEffect(() => {
    load();
  }, [load]);

  // Another week closes the open day, including a read still on its way.
  useEffect(() => {
    cellRequestRef.current += 1;
    setExpanded(null);
  }, [weekStart]);

  const loadCellEntries = useCallback(async (techId, date) => {
    const request = ++cellRequestRef.current;
    setCellEntries(null);
    setCellLoadFailed(false);
    try {
      const res = await adminFetch(
        `/admin/timetracking/entries?technicianId=${techId}&startDate=${date}&endDate=${date}`,
      );
      if (request === cellRequestRef.current) setCellEntries(res.entries || []);
    } catch (e) {
      if (request === cellRequestRef.current) setCellLoadFailed(true);
    }
  }, []);

  const expandCell = useCallback(
    (techId, date) => {
      if (expanded && expanded.techId === techId && expanded.date === date) {
        cellRequestRef.current += 1;
        setExpanded(null);
        return;
      }
      setExpanded({ techId, date });
      loadCellEntries(techId, date);
    },
    [expanded, loadCellEntries],
  );

  const exportCSV = useCallback(() => {
    const token = localStorage.getItem("waves_admin_token");
    fetch(`${API_BASE}/admin/timesheets/export?weekStart=${weekStart}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(async (response) => {
        if (!response.ok) {
          let detail = `HTTP ${response.status}`;
          try {
            const body = await response.json();
            if (body?.error) detail = body.error;
          } catch { /* non-JSON error */ }
          throw new Error(detail);
        }
        return response.blob();
      })
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `approved_payroll_week_${weekStart}.csv`;
        anchor.click();
        URL.revokeObjectURL(url);
      })
      .catch((e) => showToast(`Approved payroll export failed: ${e.message}`));
  }, [weekStart, showToast]);

  // Group dailies by tech
  const byTech = useMemo(() => {
    const map = {};
    techs.forEach((t) => {
      map[t.id] = { tech: t, days: {} };
    });
    dailies.forEach((d) => {
      const tid = d.technician_id;
      if (!map[tid])
        map[tid] = {
          tech: { id: tid, name: d.tech_name || "Unknown" },
          days: {},
        };
      const dateKey =
        typeof d.work_date === "string"
          ? d.work_date.split("T")[0]
          : d.work_date;
      map[tid].days[dateKey] = d;
    });
    return Object.values(map);
  }, [dailies, techs]);

  if (loading) return <p role="status" className="m-0 py-10 text-center text-ink-secondary">Loading…</p>;

  const week = weekWords(weekStart, weekEnd);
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
        {/* Two actions on one row: it swipes sideways only when it is too narrow. */}
        <div className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
          <Button onClick={() => onOpenApprovals(weekStart)}>Approve week</Button>
          <Button onClick={exportCSV}>Export CSV</Button>
        </div>
      </div>
      {loadFailed && (
        <p role="alert" className="m-0 flex flex-wrap items-center gap-3 text-alert-fg">
          Could not load the timesheet for {week}.
          <Button variant="ghost" onClick={load}>Retry</Button>
        </p>
      )}
      {/* A card for each tech up to 1100px, the week grid on wider screens. */}
      <Card className="overflow-hidden">
        <Table aria-label={`Timesheet, ${week}`} layout="records">
          <THead>
            <TR>
              <TH>Tech</TH>
              {DAYS.map((day, i) => <TH key={day}>{dayWords(addDays(weekStart, i))}</TH>)}
              <TH align="right">Total</TH>
              <TH align="right">OT</TH>
              <TH>Status</TH>
            </TR>
          </THead>
          <TBody>
            {byTech.map(({ tech, days }) => {
              const worked = DAYS.map((_, i) => days[addDays(weekStart, i)]).filter(Boolean);
              const totalMin = worked.reduce((sum, d) => sum + paidMinutesOf(d), 0);
              const totalOT = worked.reduce((sum, d) => sum + parseFloat(d.overtime_minutes || 0), 0);
              const statuses = worked.map((d) => d.status);
              // A pending or edited day leaves the week pending, like a week with no day at all.
              const weekStatus = statuses.includes("disputed")
                ? "disputed"
                : statuses.includes("rejected")
                  ? "rejected"
                  : statuses.length > 0 && statuses.every((s) => s === "approved" || s === "exported")
                    ? "approved"
                    : "pending";
              return (
                <TR key={tech.id}>
                  <TD className="font-medium">{tech.name}</TD>
                  {DAYS.map((day, i) => {
                    const dt = addDays(weekStart, i);
                    const d = days[dt];
                    const hrs = d ? (paidMinutesOf(d) / 60).toFixed(1) : "--";
                    const lunchMin = d ? unpaidMinutesOf(d) : 0;
                    const lunchNote = lunchMin > 0 ? `lunch -${(lunchMin / 60).toFixed(1)}` : d?.no_lunch ? "no lunch" : "";
                    const isOpen = expanded?.techId === tech.id && expanded.date === dt;
                    return (
                      <TD key={dt} data-label={dayWords(dt)} className="items-baseline">
                        {/* A button, so the day opens from the keyboard too. */}
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          aria-label={`${tech.name}, ${day} ${dt}: ${d ? `${hrs} hours` : "no time"}${lunchNote ? `, ${lunchNote}` : ""}`}
                          onClick={() => expandCell(tech.id, dt)}
                          className={`-ml-2 grid min-h-11 w-[calc(100%+0.5rem)] content-start justify-items-start rounded-md px-2 text-left hover:bg-zinc-100 ${isOpen ? "bg-zinc-100" : ""}`}
                        >
                          <span className={`u-nums font-medium ${d ? HOURS_CLASS[d.status] || "text-alert-fg" : "text-ink-secondary"}`}>{hrs}</span>
                          {lunchNote && <span className="text-ui-caption text-ink-secondary">{lunchNote}</span>}
                        </button>
                      </TD>
                    );
                  })}
                  <TD nums align="right" data-label="Total"><span className="font-semibold">{(totalMin / 60).toFixed(1)}</span></TD>
                  <TD nums align="right" data-label="OT">
                    <span className={totalOT > 0 ? "font-semibold text-alert-fg" : "text-ink-secondary"}>{(totalOT / 60).toFixed(1)}</span>
                  </TD>
                  <TD data-label="Status"><Badge tone={STATUS_TONE[weekStatus]}>{words(weekStatus)}</Badge></TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      </Card>
      {expanded && (
        <Card className="grid gap-3 p-4">
          <h3 className="m-0 text-ui-body font-medium">Entries for {dayWords(expanded.date)}</h3>
          {cellLoadFailed ? (
            <p role="alert" className="m-0 flex flex-wrap items-center gap-3 text-alert-fg">
              Could not load this day&apos;s entries.
              <Button variant="ghost" onClick={() => loadCellEntries(expanded.techId, expanded.date)}>Retry</Button>
            </p>
          ) : cellEntries === null ? (
            <p role="status" className="m-0 text-ink-secondary">Loading entries…</p>
          ) : cellEntries.length === 0 ? (
            <p className="m-0 text-ink-secondary">No entries</p>
          ) : (
            <Table aria-label={`Entries for ${dayWords(expanded.date)}`} layout="records">
              <THead>
                <TR><TH>Type</TH><TH>Clock in</TH><TH>Clock out</TH><TH>Duration</TH><TH>Customer</TH><TH>Status</TH></TR>
              </THead>
              <TBody>
                {cellEntries.map((e) => (
                  <TR key={e.id}>
                    <TD>
                      <span className="inline-flex flex-wrap gap-x-3">
                        <Badge>{words(e.entry_type)}</Badge>
                        {AUTO_CLOCK_IN_SOURCES.has(e.source) && (
                          <Badge title="Clocked in automatically from truck GPS arrival" data-testid="auto-clock-in-badge">GPS in</Badge>
                        )}
                      </span>
                    </TD>
                    <TD nums data-label="Clock in">{e.clock_in ? formatETTime(e.clock_in) : "--"}</TD>
                    <TD nums data-label="Clock out">{e.clock_out ? formatETTime(e.clock_out) : "--"}</TD>
                    <TD nums data-label="Duration">{e.duration_minutes ? fmtHrs(e.duration_minutes) : "--"}</TD>
                    <TD data-label="Customer">
                      {e.customer_first_name ? `${e.customer_first_name} ${e.customer_last_name || ""}`.trim() : "--"}
                    </TD>
                    <TD data-label="Status"><Badge tone={STATUS_TONE[e.status] || "neutral"}>{words(e.status)}</Badge></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </Card>
      )}
    </UiSurface>
  );
}
