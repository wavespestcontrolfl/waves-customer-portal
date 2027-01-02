// admin-ui-standard: v1
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT, fmtInt } from "../../../components/dashboard/chartPrimitives";
import { NumberBoxes, ReportCard, Split, Swipe } from "./BusinessChart";
import { NumbersFailed } from "./KpiTile";
import { bookingsHead, callsHead } from "./section-headlines";

// Weekly Ops Scoreboard — surfaces the read-only operational metrics already
// computed by /api/admin/dashboard/ops-scoreboard: voicemail / missed-call
// share, drive minutes per stop, self-serve & AI booking share, and AI route
// adherence.
function pctText(share) {
  if (share == null || !Number.isFinite(Number(share))) return "—";
  return `${Math.round(Number(share) * 100)}%`;
}

function driveMetrics(drive) {
  if (!drive || drive.error) return { value: "—", failed: true };
  if (drive.share == null && !(drive.completedStops > 0) && !(drive.vanDrivingMiles > 0)) return null;
  const miles = drive.vanDrivingMiles > 0 ? ` · ${fmtInt(Math.round(drive.vanDrivingMiles))} van miles` : "";
  return {
    value: drive.share == null ? "—" : `${(Math.round(drive.share * 10) / 10).toFixed(1)} min`,
    sub: `${fmtInt(drive.timedStops || 0)}/${fmtInt(drive.completedStops || 0)} timed stops${miles}`,
  };
}

function routeMetrics(routes) {
  if (!routes || routes.error) return { value: "—", failed: true };
  if (!(routes.denominator > 0)) return null;
  return {
    value: pctText(routes.share),
    sub: `${fmtInt(routes.daysFollowed || 0)}/${fmtInt(routes.denominator)} tech-days followed`,
  };
}

const hasPicker = ({ customerPickerConversion: picker }) => Boolean(picker?.error || picker?.denominator > 0);
const unread = (feed) => !feed || Boolean(feed.error);

// Only when there is no share to draw: it could not be read, or some bookings still wait for a look.
function bookingBox(bookings) {
  if (unread(bookings)) return { value: "—", failed: true };
  const waiting = bookings.aiPendingReview;
  return bookings.share == null && waiting > 0 ? { value: "—", sub: `${fmtInt(waiting)} pending` } : null;
}

function pickerMetrics(data) {
  const picker = data.customerPickerConversion;
  if (!hasPicker(data)) return null;
  if (picker.error) return { value: "—", failed: true };
  return { value: pctText(picker.share), sub: `${fmtInt(picker.numerator)}/${fmtInt(picker.denominator)} estimates booked after selecting a slot` };
}

// The week's numbers that stay numbers, without any that had nothing to count. A split that could not be read is one dash.
const opsBoxes = (data) => [
  ["Calls to voicemail", unread(data.aiCallShare) ? { value: "—", failed: true } : null],
  ["Booked without staff", bookingBox(data.bookingsWithoutStaff)],
  ["Drive time per stop", driveMetrics(data.driveMinutesPerStop)],
  ["AI routes followed", routeMetrics(data.aiRouteDays)],
  ["Online time-picker conversion", pickerMetrics(data)],
].filter(([, metric]) => metric);
export const hasOps = (data) => opsBoxes(data).length > 0 || Boolean(callsHead(data.aiCallShare) || bookingsHead(data.bookingsWithoutStaff));

export default function OpsScoreboardCard({ data, when, onRetry }) {
  const boxes = opsBoxes(data);
  const calls = callsHead(data.aiCallShare, when);
  const bookings = bookingsHead(data.bookingsWithoutStaff, when);
  const split = (part, partCount, color, rest, restCount) => (
    <Split parts={[{ label: part, amount: partCount, value: fmtInt(partCount), color }, { label: rest, amount: restCount, value: fmtInt(restCount), color: CHART_BAR_SOFT }]} />
  );
  return (
    <>
      <NumbersFailed failed={boxes.some(([, metric]) => metric.failed)} what="weekly" onRetry={onRetry} />
      <Swipe label="Calls and bookings this week" cards={[
        calls && { key: "calls", urgent: calls.head.bad, node: <ReportCard {...calls.head}>{split("Voicemail", calls.missed, calls.head.bad ? CHART_ALERT : CHART_BAR, "Answered", calls.all - calls.missed)}</ReportCard> },
        bookings && { key: "bookings", node: <ReportCard {...bookings.head}>{split("Without staff", bookings.alone, CHART_BAR, "By staff", bookings.staff)}</ReportCard> },
      ]} />
      <NumberBoxes items={boxes.map(([label, { failed: _failed, ...metric }]) => ({ label, ...metric }))} />
    </>
  );
}
