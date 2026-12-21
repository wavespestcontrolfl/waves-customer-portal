import { formatETDateOnly } from "../../../lib/timezone";
import { addStaffCalendarDays } from "../../../lib/staffTimeDate";

export const API_BASE = import.meta.env.VITE_API_URL || "/api";
// STATUS_COLORS / TYPE_COLORS / DOC_CAT_COLORS pulled out of palette into
// explicit hex maps so completed/exported, shift/drive, and sop/offer_letter
// stay visually distinct (would all collapse to zinc-900 under naive fold).
export const D = {
  bg: "var(--staff-bg, #F4F4F5)",
  card: "var(--staff-card, #FFFFFF)",
  subtle: "var(--staff-subtle, #F1F5F9)",
  border: "var(--staff-border, #E4E4E7)",
  teal: "var(--staff-accent, #18181B)",
  green: "var(--staff-green, #15803D)",
  greenBg: "var(--staff-green-bg, #DCFCE7)",
  amber: "var(--staff-amber, #A16207)",
  amberBg: "var(--staff-amber-bg, #FEF3C7)",
  amberInk: "var(--staff-amber-ink, #78350F)",
  red: "var(--staff-red, #991B1B)",
  redBg: "var(--staff-red-bg, #FEF2F2)",
  purple: "var(--staff-accent, #18181B)",
  text: "var(--staff-text, #27272A)",
  muted: "var(--staff-muted, #71717A)",
  white: "var(--staff-on-solid, #FFFFFF)",
  input: "var(--staff-input, #FFFFFF)",
  heading: "var(--staff-heading, #09090B)",
  inputBorder: "var(--staff-input-border, #D4D4D8)",
  docIconBg: "var(--staff-doc-icon-bg, #e3f5fd)",
  docIconBorder: "var(--staff-doc-icon-border, #b8e3fa)",
  docIconFg: "var(--staff-doc-icon-fg, #065a8c)",
  gold: "var(--waves-gold, #ffd700)",
  goldBorder: "var(--waves-gold-border, #e0bd00)",
  goldInk: "var(--waves-gold-ink, #04395e)",
};
export const tint = (color, pct = 14) => `color-mix(in srgb, ${color} ${pct}%, transparent)`;
export const MONO = "'JetBrains Mono', monospace";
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
      const error = new Error(`HTTP ${r.status}`);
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

export const sCard = {
  background: D.card,
  border: `1px solid ${D.border}`,
  borderRadius: 14,
  padding: 16,
  marginBottom: 12,
  boxShadow: "var(--waves-shadow-panel, none)",
};
export const sBtn = (bg, color) => {
  const isPrimary = color === D.white || (bg === D.card && color === D.teal);
  const isQuiet = bg === "transparent" || (bg === D.card && (color === D.muted || color === D.red));
  const resolvedBg = isPrimary ? D.gold : isQuiet ? "transparent" : bg;
  const resolvedColor = isPrimary ? D.goldInk : color;
  const resolvedBorder = isPrimary ? D.goldBorder : isQuiet ? "transparent" : bg === D.card ? D.inputBorder : bg;
  return {
    minHeight: 44,
    padding: "0 16px",
    background: resolvedBg,
    color: resolvedColor,
    border: `1px solid ${resolvedBorder}`,
    borderRadius: 10,
    fontSize: 14,
    fontWeight: isPrimary ? 600 : 500,
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    lineHeight: 1.3,
  };
};
export const sBadge = (bg, color) => ({
  fontSize: 14,
  lineHeight: 1.35,
  padding: "3px 8px",
  borderRadius: 6,
  background: bg,
  color,
  fontWeight: 500,
  display: "inline-block",
});
export const sInput = {
  width: "100%",
  minHeight: 44,
  padding: "0 12px",
  background: D.input,
  border: `1px solid ${D.inputBorder}`,
  borderRadius: 10,
  color: D.text,
  fontSize: 16,
  outline: "none",
  boxSizing: "border-box",
};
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

export const STATUS_COLORS = {
  active: "var(--staff-green, #15803D)", // green-700
  completed: "var(--staff-zinc-strong, #3F3F46)", // zinc-700 — distinct from exported
  edited: "var(--staff-amber, #A16207)", // amber-700
  voided: "var(--staff-red, #991B1B)", // alert-fg red
  pending: "var(--staff-amber, #A16207)", // amber (mirrors edited = needs attention)
  approved: "var(--staff-green, #15803D)", // green (mirrors active = good state)
  disputed: "var(--staff-red, #991B1B)", // red (mirrors voided = bad state)
  rejected: "var(--staff-red, #991B1B)", // red
  exported: "var(--staff-zinc-mid, #52525B)", // zinc-600 — distinct from completed
};
export const TYPE_COLORS = {
  shift: "var(--staff-zinc-strong, #3F3F46)", // zinc-700
  job: "var(--staff-green, #15803D)", // green
  break: "var(--staff-amber, #A16207)", // amber
  drive: "var(--staff-accent, #18181B)", // zinc-900 — distinct from shift
  admin_time: "var(--staff-muted, #71717A)", // zinc-500
};

export const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export const thStyle = {
  padding: "8px 6px",
  textAlign: "left",
  color: D.muted,
  fontSize: 14,
  fontWeight: 500,
  borderBottom: `1px solid ${D.border}`,
};
export const tdStyle = { padding: "8px 6px", color: D.text, fontSize: 14 };
// A timesheet day cell's button: fills the cell and looks like the cell text.
export const dayCellButton = {
  width: "100%",
  padding: 0,
  background: "transparent",
  border: "none",
  color: "inherit",
  font: "inherit",
  textAlign: "left",
  cursor: "pointer",
};

// The signed-in staff profile AdminLayoutV2 stores at login; role decides
// which roster actions render (the server enforces it regardless).
export function readStaffProfile() {
  try {
    return JSON.parse(localStorage.getItem("waves_admin_user") || "{}") || {};
  } catch {
    return {};
  }
}

export function readStaffRole() {
  return readStaffProfile().role || null;
}

export function MiniStat({ label, value }) {
  return (
    <div style={{ textAlign: "center" }}>
      {" "}
      <div
        style={{
          fontSize: 14,
          fontWeight: 700,
          color: D.heading,
          fontFamily: MONO,
        }}
      >
        {value}
      </div>{" "}
      <div style={{ fontSize: 14, color: D.muted }}>{label}</div>{" "}
    </div>
  );
}

export function StatCard({ label, value, color }) {
  return (
    <div
      style={{
        ...sCard,
        textAlign: "center",
        borderLeft: `3px solid ${color}`,
      }}
    >
      {" "}
      <div style={{ fontSize: 20, fontWeight: 700, color, fontFamily: MONO }}>
        {value}
      </div>{" "}
      <div style={{ fontSize: 14, color: D.muted, marginTop: 4 }}>
        {label}
      </div>{" "}
    </div>
  );
}

// A read that failed, said plainly with a Retry that reads it again, so a
// failure never looks like an empty list.
export function LoadFailedNotice({ children, onRetry }) {
  return (
    <div
      role="alert"
      style={{
        ...sCard,
        display: "flex",
        alignItems: "center",
        gap: 12,
        flexWrap: "wrap",
        color: D.red,
        fontSize: 14,
      }}
    >
      <span style={{ flex: 1, minWidth: 200 }}>{children}</span>
      <button type="button" onClick={onRetry} style={sBtn(D.teal, D.white)}>
        Retry
      </button>
    </div>
  );
}

export function UtilRing({ pct, size = 32 }) {
  const r = (size - 4) / 2;
  const circ = 2 * Math.PI * r;
  const filled = circ * (pct / 100);
  const color = pct >= 70 ? D.green : pct >= 50 ? D.amber : D.red;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      {" "}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={D.border}
        strokeWidth={3}
      />{" "}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={3}
        strokeDasharray={`${filled} ${circ - filled}`}
        strokeDashoffset={circ / 4}
        strokeLinecap="round"
        style={{ transition: "stroke-dasharray 0.5s" }}
      />{" "}
    </svg>
  );
}
