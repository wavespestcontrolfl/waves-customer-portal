// admin-ui-standard: v1
import { Badge, Button, Table, TBody, TD, TH, THead, TR, UiSurface } from "../../../components/ui";
import { PHONE_HIDDEN, STATUS_TONE, dayWords, entryDay, fmt, fmtHrs, sentenceCase, timeRange, unpaidMinutesOf } from "./staffShared";

// One tech's week on the Approvals tab: a card for each day up to 1100px, then
// the entries the office can act on, each with its own short buttons.
const needsReview = (e) => Boolean(e.auto_closed_at && !e.auto_close_reviewed_at);

// "7:30 AM to 5:05 PM", naming the day when the clock-out falls on another one.

function DayTable({ dailies }) {
  // The Lunch column appears only when a day in this week has one.
  const showLunch = dailies.some((d) => d.no_lunch || unpaidMinutesOf(d) > 0);
  // So does the Overtime column.
  const showOvertime = dailies.some((d) => parseFloat(d.overtime_minutes) > 0);
  return (
    <Table aria-label="Daily breakdown" layout="records">
      <THead>
        <TR>
          <TH>Date</TH><TH align="right">Shift</TH>{showLunch && <TH>Lunch</TH>}
          <TH align="right">Jobs</TH>{showOvertime && <TH align="right">Overtime</TH>}<TH align="right">Revenue</TH><TH>Status</TH>
        </TR>
      </THead>
      <TBody>
        {dailies.map((d) => {
          const unpaid = unpaidMinutesOf(d);
          const overtime = parseFloat(d.overtime_minutes) > 0;
          return (
            <TR key={d.id}>
              <TD className="font-medium">{dayWords(d.work_date)}</TD>
              <TD nums align="right" data-label="Shift">{fmtHrs(d.total_shift_minutes)}</TD>
              {showLunch && (
                <TD data-label="Lunch">
                  <span className="inline-flex flex-wrap items-center gap-2">
                    {unpaid > 0 ? `-${fmtHrs(unpaid)}` : !d.no_lunch && "--"}
                    {d.no_lunch && <Badge>No lunch</Badge>}
                  </span>
                </TD>
              )}
              <TD nums align="right" data-label="Jobs">{d.job_count || 0}</TD>
              {showOvertime && (
                <TD nums align="right" data-label="Overtime" className={overtime ? "" : PHONE_HIDDEN}>
                  <span className={overtime ? "font-semibold text-warn-fg" : "text-ink-secondary"}>{overtime ? fmtHrs(d.overtime_minutes) : "--"}</span>
                </TD>
              )}
              <TD nums align="right" data-label="Revenue">{fmt(d.revenue_generated)}</TD>
              <TD data-label="Status"><Badge tone={STATUS_TONE[d.status || "pending"]}>{sentenceCase(d.status || "pending")}</Badge></TD>
            </TR>
          );
        })}
      </TBody>
    </Table>
  );
}

function EntryTable({ entries, approved, onConfirmAutoClose, onDispute }) {
  return (
    <Table aria-label="Entries" layout="records" className="[&_td]:align-middle">
      <THead>
        <TR><TH>Entry</TH><TH>Time</TH><TH align="right">Hours</TH><TH>Status</TH><TH><span className="sr-only">Actions</span></TH></TR>
      </THead>
      <TBody>
        {entries.map((e) => {
          const review = needsReview(e);
          const disputed = e.approval_status === "disputed";
          const name = `${String(e.entry_type || "entry").replace(/_/g, " ")}, ${entryDay(e.clock_in)}, ${timeRange(e)}`;
          return (
            <TR key={e.id}>
              <TD className="font-medium">{sentenceCase(e.entry_type)}, {entryDay(e.clock_in)}</TD>
              <TD nums data-label="Time">{timeRange(e)}</TD>
              <TD nums align="right" data-label="Hours">{e.duration_minutes ? fmtHrs(e.duration_minutes) : "--"}</TD>
              <TD data-label="Status">
                <span className="grid justify-items-start gap-1">
                  <span className="inline-flex flex-wrap gap-2">
                    <Badge tone={STATUS_TONE[e.approval_status || "pending"]}>{sentenceCase(e.approval_status || "pending")}</Badge>
                    {review && <Badge tone="warn">Automatic clock-out</Badge>}
                  </span>
                  {disputed && e.approval_notes && <span className="text-ink-secondary">{e.approval_notes}</span>}
                </span>
              </TD>
              <TD>
                <span className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
                  {!approved && !disputed && (
                    <Button variant="ghost" aria-label={`Dispute ${name}`} onClick={() => onDispute(e.id)}>Dispute</Button>
                  )}
                  {review && <Button onClick={() => onConfirmAutoClose(e.id)}>Confirm clock-out</Button>}
                </span>
              </TD>
            </TR>
          );
        })}
      </TBody>
    </Table>
  );
}

export function ApprovalsWeekDetail({ detail, loading, error, approved, onRetry, onConfirmAutoClose, onDispute }) {
  if (error) {
    return (
      <UiSurface density="comfortable">
        <p role="alert" className="m-0 flex flex-wrap items-center gap-3 text-alert-fg">
          Could not load week detail: {error}
          <Button variant="ghost" onClick={onRetry}>Retry</Button>
        </p>
      </UiSurface>
    );
  }
  const entries = detail?.entries || [];
  // An open week lists every entry, to dispute one; an approved week only those still to act on.
  const shown = entries.filter((e) => !approved || needsReview(e) || e.approval_status === "disputed");
  return (
    <UiSurface density="comfortable" className="grid grid-cols-[minmax(0,1fr)] gap-3">
      {(loading || !detail) && <p role="status" className="m-0 text-ink-secondary">Loading detail…</p>}
      {detail?.dailies && (
        <>
          <DayTable dailies={detail.dailies} />
          {entries.some(needsReview) && (
            <p className="m-0 text-ink-secondary">
              <strong className="font-semibold text-warn-fg">Automatic clock-outs to review</strong>: the technician did
              not clock out, so the shift was closed for them. Pay for this week is held until you edit the clock-out or
              confirm it as it stands.
            </p>
          )}
          {shown.length > 0 && (
            <EntryTable entries={shown} approved={approved} onConfirmAutoClose={onConfirmAutoClose} onDispute={onDispute} />
          )}
        </>
      )}
    </UiSurface>
  );
}
