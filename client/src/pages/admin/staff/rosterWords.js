// What the Roster says about a person, worked out from the row the server sent. No screen here.
import { formatPhone } from "../../../lib/formatPhone";
import { addStaffCalendarDays as addDays } from "../../../lib/staffTimeDate";
import { etDateString, formatETDateOnly } from "../../../lib/timezone";
import { DAYS, ymdOnly } from "./staffShared";

export const statusOf = (t) => t.employment_status || (t.active ? "active" : "inactive");
const shortDay = (ymd) => formatETDateOnly(ymd, { month: "short", day: "numeric" });
export const fullDay = (ymd) => formatETDateOnly(ymd, { month: "short", day: "numeric", year: "numeric" });

// How a Google-only account that cannot sign in stands today (t.hire_google_only, derived on the server
// from the stored link and the sign-in setup). Each line names its own way out; an unknown state reads
// as no sign-in. "ready" signs in, so it says nothing.
const NO_SIGN_IN = {
  unlinked: "No sign-in. Link a Google address.",
  bad_address: "No sign-in. Link a company Google address.",
  off: "No sign-in. Staff Google sign-in is off or not set up.",
  returning: "Google-only account. Turn it on from the edit form, or clear its Google sign-in first.",
};
export const signInProblem = ({ hire_google_only: state }) => (state && state !== "ready" ? NO_SIGN_IN[state] || NO_SIGN_IN.off : "");

// "Technician", "Office manager · Admin": the job title, else the role.
export function roleWords(t) {
  if (t.role !== "admin") return t.job_title || "Technician";
  return t.job_title && t.job_title.toLowerCase() !== "admin" ? `${t.job_title} · Admin` : "Admin";
}

// "Mon to Thu" for a run of days, "Mon, Wed, Fri" for a gap. Empty when the list is missing or covers all
// seven days (works every day: nothing to say). Stored days count 0 = Sunday; DAYS runs Mon to Sun.
export function describeWorkDays(workDays) {
  if (!Array.isArray(workDays) || !workDays.length) return "";
  const set = new Set(workDays.map(Number));
  const picked = DAYS.map((_, i) => i).filter((i) => set.has((i + 1) % 7));
  if (!picked.length || picked.length === 7) return "";
  const runs = [];
  for (const i of picked) {
    const last = runs[runs.length - 1];
    if (last && i === last[1] + 1) last[1] = i;
    else runs.push([i, i]);
  }
  return runs.map(([from, to]) => (from === to ? DAYS[from] : `${DAYS[from]} to ${DAYS[to]}`)).join(", ");
}

// "8:00 AM to 6:00 PM" from stored "HH:MM" times; empty when either is missing.
export function describeShiftHours(start, end) {
  const label = (value) => {
    const m = /^(\d{2}):(\d{2})/.exec(value || "");
    if (!m) return "";
    const hour = Number(m[1]);
    return `${hour % 12 || 12}:${m[2]} ${hour < 12 ? "AM" : "PM"}`;
  };
  const from = label(start);
  const to = label(end);
  return from && to ? `${from} to ${to}` : "";
}

// "$20.00/hr, W-2"
export function payWords(t) {
  return [
    t.pay_rate != null && t.pay_rate !== "" ? `$${parseFloat(t.pay_rate).toFixed(2)}/hr` : "",
    t.employment_type ? (t.employment_type === "w2" ? "W-2" : "1099") : "",
  ].filter(Boolean).join(", ");
}

// { words, state, day } for the license: "expired", "soon" within 60 days, else "". Null when none is on file.
export function licenseOf(t) {
  if (!t.fl_applicator_license && !t.license_expiry) return null;
  const day = t.license_expiry ? ymdOnly(t.license_expiry) : "";
  const today = etDateString();
  const state = (day && day < today && "expired") || (day && day <= addDays(today, 60) && "soon") || "";
  const when = day && `${state === "expired" ? "expired" : "expires"} ${fullDay(day)}`;
  return { words: [t.fl_applicator_license, when].filter(Boolean).join(", "), state, day };
}

// "5 qualified, 2 to review, 1 off", or "Not set" when the row predates the editor.
export function skillWords(summary) {
  const parts = [["qualified", "qualified"], ["review_required", "to review"], ["off", "off"]]
    .filter(([key]) => summary[key]).map(([key, word]) => `${summary[key]} ${word}`);
  if (!parts.length) return "Not set";
  if (summary.unset) parts.push(`${summary.unset} not set`);
  return parts.join(", ");
}

// What someone who works here needs done, most urgent first: [words, day, tone].
function workerNote(t) {
  if (signInProblem(t)) return ["No sign-in", "", "alert"];
  const license = licenseOf(t);
  if (license?.state === "expired") return ["License expired", shortDay(license.day), "alert"];
  if (license?.state === "soon") return ["Renew license", shortDay(license.day), "warn"];
  if (t.field_dispatchable && t.capability_summary?.review_required) return ["Review skills", "", "warn"];
  return null;
}

// The right side of a row, or null when nothing needs saying: [words, second line, tone]. What a worker
// needs done is for the office, which alone can do it.
export function rowNote(t, isAdmin) {
  const status = statusOf(t);
  if (status === "active") return isAdmin ? workerNote(t) : null;
  if (status !== "prospective") return ["Inactive", ""];
  const day = ymdOnly(t.hire_date);
  return day && day >= etDateString() ? [`Starts ${shortDay(day)}`, ""] : ["Not started", ""];
}

const inStatus = (status) => (t) => statusOf(t) === status;
export const ROSTER_FILTERS = [
  ["all", "All", () => true],
  ["attention", "Attention", (t) => statusOf(t) === "active" && Boolean(workerNote(t))],
  ["hiring", "Hiring", inStatus("prospective")],
  ["inactive", "Inactive", (t) => !["active", "prospective"].includes(statusOf(t))],
];

// The words a search looks through. A phone is found by its digits or the way it reads.
export const searchText = (t) => ({
  text: [t.name, roleWords(t), t.email, t.phone, formatPhone(t.phone), String(t.phone || "").replace(/\D/g, "")].filter(Boolean).join(" "),
});

const setDone = (t) => Boolean(t.email && t.hire_date && t.pay_rate != null && t.pay_rate !== "");
// For a hire who has not started or started in the last 14 days, the steps not done yet: [step, what to do].
// Null for everyone else.
export function hireSteps(t) {
  const status = statusOf(t);
  const recent = status === "active" && t.hire_date && ymdOnly(t.hire_date) >= addDays(etDateString(), -14);
  if (status !== "prospective" && !recent) return null;
  return [
    !setDone(t) && ["Profile", "Add email, hire date and pay"],
    !(t.google_email || t.hire_google_only === "ready" || status === "active") && ["Google login", "Link an address"],
    !Number(t.capability_summary?.qualified) && ["Skills", "Choose"],
  ].filter(Boolean);
}
