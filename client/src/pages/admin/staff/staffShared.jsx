// admin-ui-standard: v1
import { useState } from "react";
import { Button } from "../../../components/ui";
import { getAdminUser } from "../../../lib/adminAuth";
import { formatETDate, formatETDateOnly, formatETTime } from "../../../lib/timezone";
import { addStaffCalendarDays } from "../../../lib/staffTimeDate";
import { requestReason } from "../../../lib/requestReason";

export const API_BASE = import.meta.env.VITE_API_URL || "/api";
// Fallback only when the API does not supply defaultLaborRate (company_financials / pricing_config).
export const DEFAULT_LABOR_RATE = 35;

// Paid minutes are shift minutes less the day's stored unpaid meal. Waves takes
// no unpaid lunch (owner 2026-11-22), so the stored meal is 0 and every figure
// equals the shift figure; a row without the field (restricted viewer
// projection) has none either.
export const unpaidMinutesOf = (d) =>
  Math.min(
    parseFloat(d.total_shift_minutes || 0),
    parseFloat(d.unpaid_meal_minutes || 0),
  );
export const paidMinutesOf = (d) =>
  Math.max(0, parseFloat(d.total_shift_minutes || 0) - unpaidMinutesOf(d));

export function adminFetch(path, opts = {}) {
  return fetch(`${API_BASE}${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...opts.headers,
    },
    body: opts.body
      ? typeof opts.body === "string"
        ? opts.body
        : JSON.stringify(opts.body)
      : undefined,
  }).then(async (r) => {
    if (!r.ok) {
      // The message stays "HTTP <status>"; the status and the server's JSON
      // body ride along for callers that show the server's own reason.
      const error = new Error(requestReason("", r.status, opts.method));
      error.status = r.status;
      try {
        error.data = typeof r.json === "function" ? await r.json() : null;
      } catch {
        error.data = null;
      }
      throw error;
    }
    return r.json();
  });
}

// The Staff lists stay on screen at every width when a tab opens again (useKeptRead).
export const ANY_WIDTH = { anyWidth: true };

export function LoadFailed({ onRetry, children }) {
  return (
    <p role="alert" className="m-0 flex flex-wrap items-center gap-3 text-ui-body text-alert-fg">
      {children}
      <Button variant="ghost" onClick={onRetry}>Retry</Button>
    </p>
  );
}

// Why the newest read of a useKeptRead failed, over the rows that stay. A tap on Retry shows at once.
export function KeptReadFailed({ read, children }) {
  const [retrying, setRetrying] = useState(false);
  if (retrying) return <p role="status" className="m-0 text-ui-body text-ink-secondary">Trying again…</p>;
  if (!read.error) return null;
  const retry = () => { setRetrying(true); void read.reread().then(() => setRetrying(false)); };
  return <LoadFailed onRetry={retry}>{children}</LoadFailed>;
}

export const fmt = (n) =>
  n != null
    ? "$" +
      Number(n).toLocaleString(undefined, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })
    : "--";
export const fmtHrs = (min) =>
  min != null ? (parseFloat(min) / 60).toFixed(1) + "h" : "--";
export const fmtPct = (p) => (p != null ? parseFloat(p).toFixed(1) + "%" : "--");
export const errMessage = (e, fallback = "Request failed") =>
  (e && e.data && e.data.error) || (e && e.message) || fallback;
export const isErrorToastText = (msg) =>
  /^(failed|error|could not|upload failed|download failed|restore failed|approve failed|bulk approve failed|unlock failed|dispute failed|confirm failed|export failed|load failed|detail load failed|earnings failed|photo upload failed|saved, but not|approved payroll export failed)/i.test(
    String(msg || "").trim(),
  );
export const resolveLaborRate = (configuredRate, fallback = DEFAULT_LABOR_RATE) => {
  const n = Number(configuredRate);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
export const effectivePayRate = (tech, fallbackRate = DEFAULT_LABOR_RATE) => {
  if (tech && tech.pay_rate != null && tech.pay_rate !== "" && Number.isFinite(Number(tech.pay_rate))) {
    return Number(tech.pay_rate);
  }
  if (tech && tech.fallback_pay_rate != null && tech.fallback_pay_rate !== "" && Number.isFinite(Number(tech.fallback_pay_rate))) {
    return Number(tech.fallback_pay_rate);
  }
  return resolveLaborRate(fallbackRate);
};
export const ymdOnly = (v) => (v == null ? "" : String(v).slice(0, 10));
// A cell with nothing in it: a dash in the wide table, no row on a phone card.
export const PHONE_HIDDEN = "max-[1100px]:!hidden";
// The new-look Staff tabs. Tag tones: amber waits for a person, red was refused or disputed.
export const STATUS_TONE = { pending: "warn", edited: "warn", rejected: "alert", disputed: "alert", voided: "alert", approved: "strong", exported: "strong", active: "strong" };
// A stored value in plain words: "admin_time" -> "Admin time".
export const sentenceCase = (value) => {
  const text = String(value || "").replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};
// A work date in plain words: "Mon, Dec 14".
export const dayWords = (value) => formatETDateOnly(ymdOnly(value), { weekday: "short", month: "short", day: "numeric" });
// A Monday's week in plain words: "Dec 14 to Dec 20, 2026".
export const weekWords = (monday) =>
  `${formatETDateOnly(monday, { month: "short", day: "numeric" })} to ${formatETDateOnly(addStaffCalendarDays(monday, 6), { month: "short", day: "numeric", year: "numeric" })}`;

export const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];


// The signed-in staff profile AdminLayoutV2 stores at login; role decides
// which roster actions render (the server enforces it regardless).
export function readStaffProfile() {
  return getAdminUser() || {};
}

export function readStaffRole() {
  return readStaffProfile().role || null;
}

const STAT_TONE = { warn: "text-warn-fg", alert: "text-alert-fg" };
// Labelled numbers, each [label, value, tone?] with tone "warn" or "alert": three to a row on a
// phone, more on wider screens.
export function StatList({ stats }) {
  return (
    <dl className="m-0 grid grid-cols-3 gap-x-4 gap-y-3 sm:grid-cols-[repeat(auto-fill,minmax(104px,1fr))]">
      {stats.map(([label, value, tone]) => (
        <div key={label} className="grid content-between gap-0.5">
          <dt className="text-ui-caption text-ink-secondary">{label}</dt>
          <dd className={`m-0 u-nums font-semibold ${STAT_TONE[tone] || ""}`}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

// An entry's day in plain words: "Tue, Dec 15".
export const entryDay = (iso) => formatETDate(iso, { weekday: "short", month: "short", day: "numeric" });
// An entry's clock times: "7:00 AM to 4:00 PM". A clock-out on another day names that day; an
// entry still open shows its clock-in only.
export function timeRange(e) {
  if (!e.clock_out) return formatETTime(e.clock_in);
  const outDay = entryDay(e.clock_out) === entryDay(e.clock_in) ? "" : `${entryDay(e.clock_out)}, `;
  return `${formatETTime(e.clock_in)} to ${outDay}${formatETTime(e.clock_out)}`;
}
