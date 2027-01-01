// admin-ui-standard: v1
import { UiSurface } from "../../../components/ui";
import { fmtInt } from "../../../components/dashboard/chartPrimitives";
import { NumbersFailed } from "./KpiTile";

// Weekly Ops Scoreboard — surfaces the read-only operational metrics already
// computed by /api/admin/dashboard/ops-scoreboard: voicemail / missed-call
// share, drive minutes per stop, self-serve & AI booking share, and AI route
// adherence.
function pctText(share) {
  if (share == null || !Number.isFinite(Number(share))) return "—";
  return `${Math.round(Number(share) * 100)}%`;
}

function MetricCell({ label, value, sub, alert = false }) {
  return (
    <div>
      <div className="text-ui-caption font-medium text-ink-secondary">{label}</div>
      <div className={`mt-1 text-22 font-medium u-nums ${alert ? "text-alert-fg" : "text-zinc-900"}`}>
        {value}
      </div>
      {sub && <div className="mt-0.5 text-ui-caption text-ink-secondary">{sub}</div>}
    </div>
  );
}

function voicemailMetrics(aiCalls) {
  if (!aiCalls || aiCalls.error) return { value: "—", failed: true };
  const total = (aiCalls.aiHandled || 0) + (aiCalls.transferred || 0) + (aiCalls.humanAnswered || 0) + (aiCalls.voicemail || 0);
  if (total === 0) return null;
  const transferred = aiCalls.transferred > 0 ? ` · ${fmtInt(aiCalls.transferred)} transferred` : "";
  const vmPct = Math.round(((aiCalls.voicemail || 0) / total) * 100);
  return {
    value: `${vmPct}%`,
    sub: `${fmtInt(aiCalls.voicemail || 0)} voicemail · ${fmtInt(aiCalls.aiHandled || 0)} AI · ${fmtInt(aiCalls.humanAnswered || 0)} staff${transferred}`,
    alert: vmPct >= 20,
  };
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

function bookingMetrics(bookings) {
  if (!bookings || bookings.error) return { value: "—", failed: true };
  if (bookings.share == null && !(bookings.aiPendingReview > 0)) return null;
  const pending = bookings.aiPendingReview > 0 ? ` · ${fmtInt(bookings.aiPendingReview)} pending` : "";
  return {
    value: pctText(bookings.share),
    sub: `${fmtInt(bookings.ai || 0)} AI · ${fmtInt(bookings.customerSelfServe || 0)} self · ${fmtInt(bookings.staff || 0)} staff${pending}`,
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

// The week's numbers, without any that had nothing to count.
const opsCells = (data) => [
  ["Calls to voicemail", voicemailMetrics(data.aiCallShare)],
  ["Drive time per stop", driveMetrics(data.driveMinutesPerStop)],
  ["Booked without staff", bookingMetrics(data.bookingsWithoutStaff)],
  ["AI routes followed", routeMetrics(data.aiRouteDays)],
].filter(([, metric]) => metric);
const hasPicker = ({ customerPickerConversion: picker }) => Boolean(picker?.error || picker?.denominator > 0);
export const hasOps = (data) => opsCells(data).length > 0 || hasPicker(data);

export default function OpsScoreboardCard({ data, onRetry }) {
  const picker = data.customerPickerConversion;
  const cells = opsCells(data);

  return (
    <UiSurface>
      <NumbersFailed failed={picker?.error || cells.some(([, metric]) => metric.failed)} what="weekly" onRetry={onRetry} />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {cells.map(([label, { failed: _failed, ...metric }]) => <MetricCell key={label} label={label} {...metric} />)}
      </div>
      {hasPicker(data) && (
        <div className="mt-2.5 text-ui-caption text-ink-secondary u-nums">
          Online time-picker conversion:{" "}
          {picker.error ? "—" : <>
            <span className="font-medium text-ink-primary">{pctText(picker.share)}</span>{" "}
            ({fmtInt(picker.numerator)}/{fmtInt(picker.denominator)} estimates booked after selecting a slot)
          </>}
        </div>
      )}
    </UiSurface>
  );
}
