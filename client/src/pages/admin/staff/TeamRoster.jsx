// admin-ui-standard: v1
import AdminLink from "../../../components/admin/AdminLink";
import ActionSlider from "../../../components/admin/ActionSlider";
import { Badge, Table, TBody, TD, TH, THead, TR, UiSurface } from "../../../components/ui";
import { TECH_LINE_NUMBERS } from "../../../constants/techLines";
import { addStaffCalendarDays as addDays } from "../../../lib/staffTimeDate";
import { etDateString } from "../../../lib/timezone";
import { DAYS, ymdOnly } from "./staffShared";

// The Roster's list of staff: a table on a desktop, one card per person on a phone. TeamTab owns the
// data and every action; this file only shows them.

const STATUS = { active: ["Active", "strong"], prospective: ["Prospective", "warn"], inactive: ["Inactive", "neutral"] };
const TONE_TEXT = { warn: "text-warn-fg", alert: "text-alert-fg" };

// How a Google-only account stands today (t.hire_google_only, derived on the server from the stored
// link and the sign-in setup). Each line names its own way out; an unknown state reads as no sign-in.
const GOOGLE_ONLY_LABELS = {
  ready: "Signs in with Google",
  unlinked: "No sign-in. Link a Google address.",
  bad_address: "No sign-in. Link a company Google address.",
  off: "No sign-in. Staff Google sign-in is off or not set up.",
  returning: "Google-only account. Turn it on from the edit form, or clear its Google sign-in first.",
};

// "Mon–Thu" for a run of days, "Mon, Wed, Fri" for a gap. Empty when the list is missing or covers all
// seven days (works every day: nothing to say). Stored days count 0 = Sunday; DAYS runs Mon to Sun.
function describeWorkDays(workDays) {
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
  return runs.map(([from, to]) => (from === to ? DAYS[from] : `${DAYS[from]}–${DAYS[to]}`)).join(", ");
}

// "8:00 AM–6:00 PM" from stored "HH:MM" times; empty when either is missing.
function describeShiftHours(start, end) {
  const label = (value) => {
    const m = /^(\d{2}):(\d{2})/.exec(value || "");
    if (!m) return "";
    const hour = Number(m[1]);
    return `${hour % 12 || 12}:${m[2]} ${hour < 12 ? "AM" : "PM"}`;
  };
  const from = label(start);
  const to = label(end);
  return from && to ? `${from}–${to}` : "";
}

// "Starts: home, 100 Example Way, Bradenton" from the saved formatted address.
function describeStartPoint(tech) {
  if (!tech.start_address || tech.start_lat == null || tech.start_lng == null) return "Starts: office";
  const [street, city] = String(tech.start_address).split(",").map((x) => x.trim());
  return `Starts: home, ${[street, city].filter(Boolean).join(", ")}`;
}

// "Technician · $20.00/hr · W-2"
function payWords(tech) {
  return [
    tech.job_title || "",
    tech.pay_rate != null && tech.pay_rate !== "" ? `$${parseFloat(tech.pay_rate).toFixed(2)}/hr` : "",
    tech.employment_type ? (tech.employment_type === "w2" ? "W-2" : "1099") : "",
  ].filter(Boolean).join(" · ");
}

// ["FL Lic 12345 · exp 2027-03-01", tone]: alert once expired, warn (and "soon") within 60 days.
function licenseLine(tech) {
  if (!tech.fl_applicator_license && !tech.license_expiry) return null;
  const expiry = tech.license_expiry ? ymdOnly(tech.license_expiry) : "";
  const today = etDateString();
  const expired = Boolean(expiry) && expiry < today;
  const soon = Boolean(expiry) && !expired && expiry <= addDays(today, 60);
  const parts = [];
  if (tech.fl_applicator_license) parts.push(`FL Lic ${tech.fl_applicator_license}`);
  if (expiry) parts.push(expired ? `expired ${expiry}` : `exp ${expiry}${soon ? " (soon)" : ""}`);
  return [parts.join(" · "), expired ? "alert" : soon && "warn"];
}

// Roster sublabel: "5 qualified", "2 need review · 1 off", or "Capabilities not set" when the row
// predates the editor.
function summarizeCapabilityCounts(summary) {
  const parts = [];
  if (summary.qualified) parts.push(`${summary.qualified} qualified`);
  if (summary.review_required) parts.push(`${summary.review_required} need${summary.review_required === 1 ? "s" : ""} review`);
  if (summary.off) parts.push(`${summary.off} off`);
  if (!parts.length) return "Capabilities not set";
  if (summary.unset) parts.push(`${summary.unset} not set`);
  return parts.join(" \u00b7 ");
}

// The lines under a name, each [text, tone]: start point, work days, shift, ramp, pay, license.
function detailLines(t, { isAdmin, workDaysEnabled, shiftHoursEnabled }) {
  const workDays = workDaysEnabled ? describeWorkDays(t.work_days) : "";
  const shift = shiftHoursEnabled ? describeShiftHours(t.shift_start, t.shift_end) : "";
  const pay = payWords(t);
  return [
    isAdmin && [describeStartPoint(t)],
    workDays && [`Works ${workDays}`],
    shift && [`Shift ${shift}`],
    isAdmin && Number(t.ramp_extra_minutes) > 0 && [`+${t.ramp_extra_minutes} min/stop ramp`],
    pay && [pay],
    isAdmin && licenseLine(t),
  ].filter(Boolean);
}

// The lines after the details: dispatch, Google sign-in, capabilities.
function statusLines(t) {
  const lines = [];
  if (t.employment_status === "active") lines.push([t.field_dispatchable ? "Field dispatchable" : "Office only"]);
  if (t.hire_google_only) lines.push([GOOGLE_ONLY_LABELS[t.hire_google_only] || GOOGLE_ONLY_LABELS.off]);
  if (t.capability_summary && (t.field_dispatchable || t.employment_status === "prospective")) {
    lines.push([summarizeCapabilityCounts(t.capability_summary)]);
  }
  return lines;
}

function Lines({ lines }) {
  if (!lines.length) return null;
  return (
    <div className="mt-1 grid gap-0.5 text-ui-caption text-ink-secondary">
      {lines.map(([text, tone]) => <div key={text} className={TONE_TEXT[tone]}>{text}</div>)}
    </div>
  );
}

function TechAvatar({ tech }) {
  // The name sits beside the picture, so the picture itself says nothing more.
  if (tech.avatar_url) return <img src={tech.avatar_url} alt="" className="size-8 shrink-0 rounded-full object-cover" />;
  const initials = (tech.name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((n) => n.charAt(0).toUpperCase()).join("");
  return (
    <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-full bg-zinc-100 text-ui-caption font-medium text-ink-secondary">
      {initials}
    </span>
  );
}

function isRecentOrProspectiveHire(tech, status) {
  if (status === "prospective") return true;
  if (status !== "active" || !tech.hire_date) return false;
  const hireDay = ymdOnly(tech.hire_date);
  return Boolean(hireDay && hireDay >= addDays(etDateString(), -14));
}

const LINK = "u-focus-ring inline-flex min-h-11 items-center text-ui-body text-ink-primary underline underline-offset-2 md:min-h-0";

// For a hire who has not started or started in the last 14 days: what is done, what is left, and
// the two places to finish it. The shortcuts are links, so a card keeps one row of buttons.
function OnboardingChecklist({ tech, status, payrollAvailable, onOpenPayroll }) {
  if (!isRecentOrProspectiveHire(tech, status)) return null;
  const steps = [
    ["Profile & pay", Boolean(tech.email && tech.hire_date && tech.pay_rate != null && tech.pay_rate !== "")],
    ["Google login", Boolean(tech.google_email || tech.hire_google_only === "ready" || status === "active")],
    ["Capabilities", Boolean(tech.capability_summary && Number(tech.capability_summary.qualified) > 0)],
  ];
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="text-ui-caption font-medium text-ink-secondary">Onboarding</span>
      {steps.map(([label, done]) => (
        <span key={label} className={done ? "text-ui-caption text-ink-secondary" : "text-ui-caption text-warn-fg"}>
          {done ? "✓" : "○"} {label}
        </span>
      ))}
      {payrollAvailable && onOpenPayroll && <button type="button" className={LINK} onClick={onOpenPayroll}>Payroll setup</button>}
      {status === "prospective" && <AdminLink href="/admin/timetracking?tab=recruiting" className={LINK}>Recruiting</AdminLink>}
    </div>
  );
}

// One row of buttons per person (the shared ActionSlider): yellow actions, Deactivate as quiet text.
function techActions(t, { isAdmin, ownStaffId, uploadingId }, actions) {
  const hire = t.hire_action === "hire";
  const activateTitle = t.employment_status === "prospective"
    ? "Marks this hire as started. They sign in with their linked Google account or set a password via Forgot password on the admin login."
    : undefined;
  return [
    isAdmin && { key: "edit", label: "Edit", onClick: () => actions.onEdit(t) },
    isAdmin && { key: "earnings", label: "Earnings", onClick: () => actions.onEarnings(t) },
    isAdmin && { key: "capabilities", label: "Capabilities", onClick: () => actions.onCapabilities(t) },
    (isAdmin || t.id === ownStaffId) && {
      key: "photo", label: uploadingId === t.id ? "Uploading…" : "Photo", disabled: uploadingId !== null, onClick: () => actions.onPhoto(t.id),
    },
    hire && { key: "hire", label: "Hired", onClick: (event) => actions.onHire(t, event) },
    isAdmin && !hire && t.active && { key: "deactivate", label: "Deactivate", quiet: true, onClick: (event) => actions.onDeactivate(t, event) },
    isAdmin && !hire && !t.active && { key: "activate", label: "Activate", title: activateTitle, onClick: () => actions.onActivate(t) },
  ];
}

// Name, status and every note in the first cell, so the one row of buttons leaves the notes room on a desktop.
function TechRow({ tech: t, view, actions }) {
  const status = t.employment_status || (t.active ? "active" : "inactive");
  const [statusLabel, statusTone] = STATUS[status] || STATUS.inactive;
  const line = t.twilio_number ? TECH_LINE_NUMBERS.find((n) => n.number === t.twilio_number)?.formatted || t.twilio_number : null;
  const at = t.email ? t.email.indexOf("@") : -1;
  return (
    <TR className={status === "inactive" ? "opacity-60" : undefined}>
      <TD>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <TechAvatar tech={t} />
          <span className="font-medium text-ink-primary">{t.name}</span>
          <Badge tone={statusTone}>{statusLabel}</Badge>
          {t.role === "admin" && <Badge>Admin</Badge>}
        </div>
        <Lines lines={[...detailLines(t, view), ...statusLines(t)]} />
        {view.isAdmin && (
          <OnboardingChecklist tech={t} status={status} payrollAvailable={view.payrollAvailable} onOpenPayroll={view.onOpenPayroll} />
        )}
      </TD>
      {/* One wrapper: on a phone the label takes the first column and the value the second. An address
          breaks before its "@" (anywhere only on a phone). */}
      <TD data-label="Contact" className="max-[1100px]:[overflow-wrap:anywhere]">
        <div>
          <div className="u-nums">{t.phone || "—"}</div>
          {line && <div className="text-ui-caption text-ink-secondary">Line {line}</div>}
          {at >= 0 ? <div>{t.email.slice(0, at)}<wbr />{t.email.slice(at)}</div> : t.email && <div>{t.email}</div>}
        </div>
      </TD>
      <TD><ActionSlider label={`Actions for ${t.name}`} actions={techActions(t, view, actions)} /></TD>
    </TR>
  );
}

// view: { isAdmin, ownStaffId, uploadingId, workDaysEnabled, shiftHoursEnabled, payrollAvailable, onOpenPayroll }
// actions: { onEdit, onEarnings, onCapabilities, onPhoto, onHire, onDeactivate, onActivate }
export function TeamRoster({ techs, loading, loadFailed, view, actions }) {
  let body;
  if (loading) body = <p role="status" className="m-0 text-ui-body text-ink-secondary">Loading the team…</p>;
  else if (!techs.length) {
    // A failed first read has its own notice above; it is not an empty team.
    body = loadFailed ? null : <p className="m-0 text-ui-body text-ink-secondary">No technicians found. Add your first one above.</p>;
  } else {
    body = (
      <Table aria-label="Technicians" layout="records" className="[&_td]:align-top">
        <THead>
          <TR>
            <TH>Name</TH>
            <TH>Contact</TH>
            <TH><span className="sr-only">Actions</span></TH>
          </TR>
        </THead>
        <TBody>
          {techs.map((t) => <TechRow key={t.id} tech={t} view={view} actions={actions} />)}
        </TBody>
      </Table>
    );
  }
  return <UiSurface density="comfortable">{body}</UiSurface>;
}
