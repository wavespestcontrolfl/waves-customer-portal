// admin-ui-standard: v1
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { formatETTime } from "../../../lib/timezone";
import { addStaffCalendarDays as addDays } from "../../../lib/staffTimeDate";
import { Badge, Button, Card, Table, TBody, TD, TH, THead, TR, UiSurface } from "../../../components/ui";
import useKeptRead from "../../../hooks/useKeptRead";
import { HoldUntilFresh, PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import { ANY_WIDTH, DAYS, KeptReadFailed, PHONE_HIDDEN, STATUS_TONE, adminFetch, dayWords, fmtHrs, paidMinutesOf, sentenceCase, unpaidMinutesOf, weekWords } from "./staffShared";

// =============================================================================
// THE WEEK BY DAY, on Staff > Timesheets under the approval cards. It lists every
// technician, including one with no time that week.
// =============================================================================
const AUTO_CLOCK_IN_SOURCES = new Set(["truck_gps", "geofence_auto"]);
// Hours of a day: dark once approved or exported, amber while they wait, red when refused or disputed.
const HOURS_CLASS = { approved: "text-zinc-900", exported: "text-zinc-900", pending: "text-warn-fg", edited: "text-warn-fg" };

async function readWeek(weekStart, after) {
  // The approval cards refresh the daily totals, so theirs is read first. It starts in the same pass as this one.
  await null;
  if (after) await after();
  const [dailies, dashboard] = await Promise.all([
    adminFetch(`/admin/timetracking/daily?startDate=${weekStart}&endDate=${addDays(weekStart, 6)}`),
    adminFetch("/admin/timetracking"),
  ]);
  return { dailies, techs: dashboard.allTechs || [] };
}
const NOTHING = { dailies: [], techs: [] };

// after: the cards above, which say "Updating…" for both; resolves when the read this one must follow is in. again: changed when that read is made again.
export function TimesheetTab({ weekStart, showToast, after, again = 0 }) {
  const read = useKeptRead(`staff:timesheet:${weekStart}`, () => readWeek(weekStart, after), { ...ANY_WIDTH, again });
  const { dailies, techs } = read.value || NOTHING;
  const [expanded, setExpanded] = useState(null); // { techId, date }
  // null while the open day's entries load or after a failed read; only the
  // latest request may fill it, so a slow answer for another day never shows
  // under this day's heading.
  const [cellEntries, setCellEntries] = useState(null);
  const [cellLoadFailed, setCellLoadFailed] = useState(false);
  const cellRequestRef = useRef(0);
  const failed = Boolean(read.error);
  // A failed week read shows a notice, never a grid of "--" days.
  useEffect(() => {
    if (failed) showToast("Failed to load timesheet");
  }, [failed]);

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

  // A change to the week may have changed the day that is open.
  const openDayRef = useRef(null);
  openDayRef.current = expanded;
  useEffect(() => {
    if (again && openDayRef.current) loadCellEntries(openDayRef.current.techId, openDayRef.current.date);
  }, [again, loadCellEntries]);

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

  const week = weekWords(weekStart);
  // The Overtime column appears only in a week that has some.
  const showOvertime = dailies.some((d) => parseFloat(d.overtime_minutes) > 0);
  return (
    <UiSurface density="comfortable" className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <h2 className="m-0 text-ui-title font-semibold">By day</h2>
      <KeptReadFailed read={read}>Could not load the timesheet for {week}.</KeptReadFailed>
      {!read.answered && <PhoneListLoading>Loading the week…</PhoneListLoading>}
      {/* A card for each tech up to 1100px, the week grid on wider screens. */}
      {read.value && <HoldUntilFresh held={!read.known || failed} noted={Boolean(after)}><Card className="overflow-hidden">
        <Table aria-label={`Timesheet, ${week}`} layout="records">
          <THead>
            <TR>
              <TH>Tech</TH>
              {DAYS.map((day, i) => <TH key={day}>{dayWords(addDays(weekStart, i))}</TH>)}
              <TH align="right">Total</TH>
              {showOvertime && <TH align="right">Overtime</TH>}
              <TH>Status</TH>
            </TR>
          </THead>
          <TBody>
            {byTech.map(({ tech, days }) => {
              const worked = DAYS.map((_, i) => days[addDays(weekStart, i)]).filter(Boolean);
              const totalMin = worked.reduce((sum, d) => sum + paidMinutesOf(d), 0);
              const totalOT = worked.reduce((sum, d) => sum + parseFloat(d.overtime_minutes || 0), 0);
              const statuses = worked.map((d) => d.status);
              // A pending or edited day leaves the week pending.
              const weekStatus = statuses.includes("disputed")
                ? "disputed"
                : statuses.includes("rejected")
                  ? "rejected"
                  : statuses.every((s) => s === "approved" || s === "exported")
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
                      <TD key={dt} data-label={dayWords(dt)} className={`items-baseline ${d ? "" : PHONE_HIDDEN}`}>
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
                  <TD nums align="right" data-label="Total" className={worked.length ? "" : PHONE_HIDDEN}><span className="font-semibold">{(totalMin / 60).toFixed(1)}</span></TD>
                  {showOvertime && <TD nums align="right" data-label="Overtime" className={totalOT > 0 ? "font-semibold text-alert-fg" : `text-ink-secondary ${PHONE_HIDDEN}`}>{totalOT > 0 ? (totalOT / 60).toFixed(1) : "--"}</TD>}
                  <TD data-label="Status">{worked.length ? <Badge tone={STATUS_TONE[weekStatus]}>{sentenceCase(weekStatus)}</Badge> : <span className="text-ink-secondary">No time</span>}</TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      </Card></HoldUntilFresh>}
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
                        <Badge>{sentenceCase(e.entry_type)}</Badge>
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
                    <TD data-label="Status"><Badge tone={STATUS_TONE[e.status] || "neutral"}>{sentenceCase(e.status)}</Badge></TD>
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
