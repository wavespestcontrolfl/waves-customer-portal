// admin-ui-standard: v1
import { useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import AddressAutocomplete from "../../../components/AddressAutocomplete";
import { Button, Checkbox, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, UiSurface, cn, inputStyles } from "../../../components/ui";
import { TECH_LINE_NUMBERS } from "../../../constants/techLines";
import { adminFetch, errMessage } from "./staffShared";

// Default form shape for Add. Edit fills the same shape from the row (formFromTech), so a new payroll field
// means changing both.
const EMPTY_TECH_FORM = {
  name: "",
  // Printed on state forms in place of the display name.
  legalName: "",
  phone: "",
  email: "",
  // Employment: "active" = on staff and can sign in; "prospective" = a
  // hire who has not started (placeholder — no sign-in, no slots).
  employmentStatus: "active",
  // Per-tech Twilio line ('' = none). Options come from the shared number
  // list; the server rejects anything outside the registry.
  twilioNumber: "",
  // Field eligibility is separate from employment: an office admin stays
  // active without ever appearing as a dispatch target.
  fieldDispatchable: false,
  // A technician added now cannot move visits until the
  // owner ticks this (owner 2026-10-25).
  canMoveVisits: false,
  // GATE_STAFF_GOOGLE_SIGNIN: the company Google account this person signs
  // in with. Saved through its own route after the profile save.
  googleEmail: "",
  autoFlipEnabled: true,
  // Payroll profile
  payRate: "",
  hireDate: "",
  jobTitle: "",
  employmentType: "",
  // Personal / emergency
  address: "",
  dob: "",
  emergencyContactName: "",
  emergencyContactPhone: "",
  ssnLast4: "",
  // Where the day starts and ends. "office" = no saved point (the server clears
  // all three columns); "home" needs a picked suggestion with coordinates.
  // startText is the visible input; startPoint is the last picked suggestion.
  startMode: "office",
  startText: "",
  startPoint: null,
  // The supplier branch this person buys from (free text; the weekly buy list
  // prints it). Edit only, like the start point.
  supplyStore: "",
  // GATE_TECH_WORK_DAYS: weekdays this person works, stored 0 = Sunday. All
  // seven = every day (sent as null). Only sent while the server says the
  // gate is on (workDaysEnabled).
  workDays: [0, 1, 2, 3, 4, 5, 6],
  // GATE_TECH_SHIFT_HOURS: the hours of each work day, "HH:MM" Eastern. Both
  // empty = no set hours (sent as null). Only sent while the server says the
  // gate is on (shiftHoursEnabled).
  shiftStart: "",
  shiftEnd: "",
  // Month-1 per-stop ramp buffer (0..60 minutes, default 0).
  rampExtraMinutes: "0",
};

// Work-days toggles in display order (Mon to Sun); values are stored 0 = Sunday.
const WORK_DAY_OPTIONS = [
  { day: 1, label: "Mon" },
  { day: 2, label: "Tue" },
  { day: 3, label: "Wed" },
  { day: 4, label: "Thu" },
  { day: 5, label: "Fri" },
  { day: 6, label: "Sat" },
  { day: 0, label: "Sun" },
];

const HALF = "col-span-2 sm:col-span-1";
const WIDE = "col-span-2";
const GROUP = "col-span-2 m-0 grid min-w-0 gap-2 border-0 p-0";
const CHIP = "inline-flex min-h-[44px] min-w-0 flex-1 items-center justify-center rounded-sm border-hairline px-1 text-ui-body font-medium u-focus-ring";
const CHIP_ON = "border-[var(--waves-ice-border)] bg-[var(--waves-ice)] font-semibold text-[var(--waves-ocean)]";
const CHIP_OFF = "border-zinc-200 bg-white text-zinc-800 hover:bg-zinc-50";

// Wire shape for `startPoint` on PUT: null (office) or { address, lat, lng }.
// A typed-but-unpicked address has no coordinates and is never sent.
function buildStartPointPayload(form) {
  if (form.startMode !== "home") return null;
  const p = form.startPoint;
  return p ? { address: p.address, lat: p.lat, lng: p.lng } : null;
}

// `workDays` on the wire: nothing while the gate is off; null when all seven
// days are on (works every day); otherwise the picked days, stored 0 = Sunday.
function buildWorkDaysPayload(enabled, workDays) {
  if (!enabled) return {};
  const days = [...new Set(workDays || [])].sort((a, b) => a - b);
  return { workDays: days.length === 7 ? null : days };
}

// `shiftHours` on the wire: nothing while the gate is off; null when both times
// are empty (no set hours); otherwise { start, end } as "HH:MM".
function buildShiftHoursPayload(enabled, shiftStart, shiftEnd) {
  if (!enabled) return {};
  if (!shiftStart && !shiftEnd) return { shiftHours: null };
  return { shiftHours: { start: shiftStart, end: shiftEnd } };
}

// Why the shift hours cannot be saved yet, or "" when they can: both times or
// neither, and the end after the start (the server refuses the same cases).
function shiftHoursProblem(form) {
  if (!form.shiftStart && !form.shiftEnd) return "";
  if (!form.shiftStart || !form.shiftEnd) return "Enter both shift times, or clear both";
  if (form.shiftEnd <= form.shiftStart) return "The shift must end after it starts";
  return "";
}

function formatDateInput(value) {
  return value ? String(value).split("T")[0] : "";
}

function buildRampExtraMinutesPayload(rawValue, isAdmin = true) {
  if (!isAdmin) return {};
  const s = String(rawValue ?? "").trim();
  return { rampExtraMinutes: s === "" ? 0 : Number(s) };
}

function rampExtraMinutesProblem(form, isAdmin = true) {
  if (!isAdmin) return "";
  const s = String(form.rampExtraMinutes ?? "").trim();
  if (s === "") return "";
  if (!/^\d+$/.test(s)) return "Enter a whole number from 0 to 60";
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > 60) return "Enter a whole number from 0 to 60";
  return "";
}

function startPointNeedsPick(form) {
  return form.startMode === "home" && !form.startPoint;
}

// Why Save is off, or "" when it can run; Save also tells the first reason (the same checks, the same order).
function saveProblem(form, gates, isAdmin) {
  if (gates.workDaysEnabled && !form.workDays.length) return "Pick at least one work day";
  return (gates.shiftHoursEnabled && shiftHoursProblem(form)) || rampExtraMinutesProblem(form, isAdmin);
}

// The supply store goes in the save only when the admin changed it (absent = unchanged on the server).
const supplyStorePatch = (value, loaded) => ((value ?? "") === (loaded ?? "") ? {} : { supplyStore: value });
// The billing switch too: a form opened before another admin took the access away must not hand it back.
const billingPatch = (value, loaded) => (value === loaded ? {} : { canManageBilling: value });
// Office messages the same way.
const officeMessagesPatch = (value, loaded) => (value === loaded ? {} : { canUseOfficeMessages: value });
// Buying too, and only the owner login may send it at all.
const buyingPatch = (value, loaded) => (value === loaded ? {} : { canBuySupplies: value });

export const visitWarningText = (list, tail) =>
  list?.length
    ? `${list.length} upcoming visit${list.length === 1 ? "" : "s"} ${tail}`
    : "";

// Estimate and billing switches (GATE_TECH_ESTIMATES / GATE_ESTIMATE_PRICE_RAISE / GATE_TECH_BILLING): unknown values stay unsent.
const estimateSwitchesFromTech = (tech) => ({
  canCreateEstimates: typeof tech.can_create_estimates === "boolean" ? tech.can_create_estimates : undefined,
  canRaiseEstimatePrices: typeof tech.can_raise_estimate_prices === "boolean" ? tech.can_raise_estimate_prices : undefined,
  canManageBilling: typeof tech.can_manage_billing === "boolean" ? tech.can_manage_billing : undefined,
  canUseOfficeMessages: typeof tech.can_use_office_messages === "boolean" ? tech.can_use_office_messages : undefined,
  canBuySupplies: tech.can_buy_supplies,
});

// Form fields filled from a text column of the row; an empty column opens as "".
const TEXT_FROM_ROW = {
  legalName: "applicator_printed_name", phone: "phone", email: "email", twilioNumber: "twilio_number", googleEmail: "google_email",
  jobTitle: "job_title", employmentType: "employment_type", address: "address", ssnLast4: "ssn_last4",
  emergencyContactName: "emergency_contact_name", emergencyContactPhone: "emergency_contact_phone",
  shiftStart: "shift_start", shiftEnd: "shift_end",
};

function formFromTech(tech) {
  return {
    ...Object.fromEntries(Object.entries(TEXT_FROM_ROW).map(([key, column]) => [key, tech[column] || ""])),
    name: tech.name,
    employmentStatus: tech.employment_status || (tech.active ? "active" : "inactive"),
    fieldDispatchable: tech.field_dispatchable === true,
    // Unknown (an older response without the column) stays unsent, so an
    // ordinary edit can never switch moves off by accident.
    canMoveVisits: typeof tech.can_move_visits === "boolean" ? tech.can_move_visits : undefined,
    ...estimateSwitchesFromTech(tech),
    autoFlipEnabled: tech.auto_flip_enabled !== false, // default true if undefined
    payRate: tech.pay_rate != null ? String(tech.pay_rate) : "",
    hireDate: formatDateInput(tech.hire_date),
    dob: formatDateInput(tech.dob),
    workDays: Array.isArray(tech.work_days) && tech.work_days.length ? tech.work_days.map(Number) : [0, 1, 2, 3, 4, 5, 6],
    rampExtraMinutes: String(tech.ramp_extra_minutes ?? 0),
    supplyStore: tech.supply_store,
    ...(tech.start_address && tech.start_lat != null && tech.start_lng != null
      ? { startMode: "home", startText: tech.start_address, startPoint: { address: tech.start_address, lat: Number(tech.start_lat), lng: Number(tech.start_lng) } }
      : { startMode: "office", startText: "", startPoint: null }),
  };
}

// The payroll part opens with the form when the person already has any of it: reopening to change a wage is the
// most common edit.
const hasPayroll = (tech) => !!(tech.pay_rate || tech.hire_date || tech.job_title || tech.dob || tech.emergency_contact_name);

// Add posts the profile with its hours. Edit puts it with the start point, the hours only when they changed and the
// store only when it changed, so a stale form never overwrites another admin's edit (the API keeps what is omitted).
async function sendTechnician({ form, editingId, gates, isAdmin, loaded }) {
  const {
    startMode: _startMode, startText: _startText, startPoint: _startPoint,
    supplyStore, workDays, shiftStart, shiftEnd, rampExtraMinutes, googleEmail: _googleEmail, canManageBilling, canUseOfficeMessages, canBuySupplies, ...rest
  } = form;
  const base = { ...rest, ...buildWorkDaysPayload(gates.workDaysEnabled, workDays), ...buildRampExtraMinutesPayload(rampExtraMinutes, isAdmin) };
  const hours = buildShiftHoursPayload(gates.shiftHoursEnabled, shiftStart, shiftEnd);
  if (!editingId) {
    const created = await adminFetch("/admin/timetracking/technicians", { method: "POST", body: JSON.stringify({ ...base, ...hours }) });
    return { id: created.technician.id, label: "Technician added", warning: "" };
  }
  const sameHours = loaded.shift && loaded.shift.start === shiftStart && loaded.shift.end === shiftEnd;
  const res = await adminFetch(`/admin/timetracking/technicians/${editingId}`, {
    method: "PUT",
    body: JSON.stringify({ ...base, ...(sameHours ? {} : hours), startPoint: buildStartPointPayload(form), ...billingPatch(canManageBilling, loaded.billing), ...officeMessagesPatch(canUseOfficeMessages, loaded.officeMessages), ...buyingPatch(canBuySupplies, loaded.buying), ...supplyStorePatch(supplyStore, loaded.store) }),
  });
  // Leaving the dispatch pool through Edit or changing shift hours keeps
  // future visits on the schedule for manual reassignment.
  const warning =
    visitWarningText(res.futureAssignedVisits, "still assigned; reassign on the Schedule") ||
    visitWarningText(res.outsideShiftVisits, "outside the new shift hours; move or reassign on the Schedule");
  return { id: editingId, label: "Technician updated", warning };
}

// A refused link (another domain, already linked) is reported; the profile save before it stands.
async function linkGoogleSignin({ techId, googleEmail, warning, showToast }) {
  try {
    await adminFetch(`/admin/timetracking/technicians/${techId}/google-signin`, { method: "PUT", body: JSON.stringify({ googleEmail: googleEmail || null }) });
    return true;
  } catch (e) {
    const reason = errMessage(e, "Unknown error");
    showToast(warning ? `Saved (${warning}), but not the Google sign-in: ${reason}` : "Saved, but not the Google sign-in: " + reason, { error: true });
    return false;
  }
}

const googleHint = (tech) =>
  tech?.google_linked
    ? "In use. A change or a clear signs this person out."
    : tech?.google_email
      ? "Not used yet. The first Google sign-in links it."
      : "Optional. A company Google account for Sign in with Google.";

// The "Waves Tech" voice line PIN (hands-free field voice). Set or reset only:
// the server keeps a salted hash, so a PIN is never read back, shown again or
// kept here after the request. 4 to 6 digits; a reset also clears a lockout.
export function TechVoicePinField({ technicianId }) {
  const id = useId();
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const valid = /^\d{4,6}$/.test(pin);
  const setVoicePin = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setMessage("");
    try {
      await adminFetch(`/admin/timetracking/technicians/${technicianId}/voice-pin`, { method: "PUT", body: JSON.stringify({ pin }) });
      setMessage("PIN set. Give it to the technician in person.");
    } catch (err) {
      setMessage(err?.data?.error || "The PIN was not set. Try again.");
    } finally {
      setPin("");
      setBusy(false);
    }
  };
  // A technician being added has no id yet: the PIN is set after the save.
  if (!technicianId) return null;
  return (
    <div className={cn(WIDE, "grid gap-1")}>
      <label className="ui-label" htmlFor={id}>Voice line PIN</label>
      <div className="flex gap-2">
        <Input id={id} type="password" inputMode="numeric" autoComplete="new-password" placeholder="4 to 6 digits" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))} />
        <Button type="button" className="shrink-0" onClick={setVoicePin} disabled={!valid || busy}>{busy ? "Setting…" : "Set PIN"}</Button>
      </div>
      {pin.length > 0 && !message && <p className="m-0 text-ui-caption text-warn-fg">Set PIN saves the PIN; Save does not.</p>}
      {message && <p role="status" className="m-0 text-ui-caption text-ink-secondary">{message}</p>}
    </div>
  );
}

function ContactFields({ form, set, gates, editingId, editingTech }) {
  return (
    <>
      <Field label="Name" required className={HALF}><Input value={form.name} onChange={set("name")} autoComplete="off" /></Field>
      <Field label="Legal name" className={HALF}><Input value={form.legalName} maxLength={120} onChange={set("legalName")} autoComplete="off" /></Field>
      <Field label="Phone" className={HALF}><Input type="tel" value={form.phone} onChange={set("phone")} /></Field>
      <Field label="Email" className={HALF}><Input type="email" value={form.email} onChange={set("email")} /></Field>
      {gates.googleSigninEnabled && (
        <Field label="Google sign-in" help={googleHint(editingTech)} className={HALF}><Input type="email" value={form.googleEmail} onChange={set("googleEmail")} /></Field>
      )}
      <Field label="Employment" className={HALF}>
        <Select value={form.employmentStatus} onChange={set("employmentStatus")}>
          <option value="active">Active — on staff</option>
          <option value="prospective">Prospective — not started</option>
          {editingId && <option value="inactive">Inactive — offboarded</option>}
        </Select>
      </Field>
      {/* The Waves line this person answers on. One line each: the server refuses a line another person holds.
          Texts to it reach the person and the office; calls ring the person's cell first. */}
      <Field label="Tech line" className={HALF}>
        <Select value={form.twilioNumber} onChange={set("twilioNumber")}>
          <option value="">None — office lines only</option>
          {TECH_LINE_NUMBERS.map((n) => <option key={n.number} value={n.number}>{n.formatted} · {n.label}</option>)}
        </Select>
      </Field>
      {/* Keyed by technician: switching to another person remounts it empty, so a PIN typed for one never goes to another. */}
      <TechVoicePinField key={editingId} technicianId={editingId} />
    </>
  );
}

// Edit only (Add does not send them): the supplier branch the Monday buy list prints, and where the day starts.
// The office = no saved point; home needs an address picked from the list, so it carries coordinates.
function StartPointFields({ form, setForm }) {
  const pick = (parts) => {
    const address = parts.formatted || parts.line1 || "";
    const lat = Number(parts.lat);
    const lng = Number(parts.lng);
    const ok = address && parts.lat != null && parts.lng != null && Number.isFinite(lat) && Number.isFinite(lng);
    setForm((f) => ({ ...f, startText: address || f.startText, startPoint: ok ? { address: address.slice(0, 300), lat, lng } : null }));
  };
  const type = (val) => setForm((f) => ({ ...f, startText: val, startPoint: f.startPoint && f.startPoint.address === val ? f.startPoint : null }));
  return (
    <>
      <Field label="Supply store" className={HALF}>
        <Input value={form.supplyStore ?? ""} maxLength={120} onChange={(e) => setForm((f) => ({ ...f, supplyStore: e.target.value }))} />
      </Field>
      <Field label="Starts the day from" className={HALF}>
        <Select value={form.startMode} onChange={(e) => setForm((f) => ({ ...f, startMode: e.target.value }))}>
          <option value="office">Office</option>
          <option value="home">Home address</option>
        </Select>
      </Field>
      {form.startMode === "home" && (
        <div className={cn(WIDE, "grid gap-1")}>
          <AddressAutocomplete
            aria-label="Home address"
            value={form.startText}
            onChange={type}
            onSelect={pick}
            geocodeOnBlur={false}
            appearance="admin"
            placeholder="Start typing the home address"
            className={inputStyles({ density: "comfortable" })}
          />
          {startPointNeedsPick(form) && <p className="m-0 text-ui-caption text-warn-fg">Pick the address from the list</p>}
        </div>
      )}
    </>
  );
}

// Work days (GATE_TECH_WORK_DAYS): off days are skipped by slot offers and automatic booking; the office can still
// place work there and gets a warning. Shift hours (GATE_TECH_SHIFT_HOURS): Eastern time; both empty = no set hours.
function ScheduleFields({ form, setForm, gates, isAdmin }) {
  const toggle = (day) => setForm((f) => ({ ...f, workDays: f.workDays.includes(day) ? f.workDays.filter((d) => d !== day) : [...f.workDays, day] }));
  const time = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const shiftProblem = shiftHoursProblem(form);
  return (
    <>
      {gates.workDaysEnabled && (
        <fieldset className={GROUP}>
          <legend className="ui-label p-0">Work days</legend>
          <div className="flex gap-1.5">
            {WORK_DAY_OPTIONS.map(({ day, label }) => (
              <button key={day} type="button" aria-pressed={form.workDays.includes(day)} onClick={() => toggle(day)} className={cn(CHIP, form.workDays.includes(day) ? CHIP_ON : CHIP_OFF)}>
                {label}
              </button>
            ))}
          </div>
          {form.workDays.length === 0 && <p role="alert" className="m-0 text-ui-caption text-warn-fg">Pick at least one work day</p>}
        </fieldset>
      )}
      {gates.shiftHoursEnabled && (
        <fieldset className={GROUP}>
          <legend className="ui-label p-0">Shift hours</legend>
          {/* On a phone Clear sits under the times, so both times keep the width to show AM and PM. */}
          <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto]">
            <Input type="time" aria-label="Shift start" value={form.shiftStart} onChange={time("shiftStart")} />
            <span className="text-ui-body text-ink-secondary">to</span>
            <Input type="time" aria-label="Shift end" value={form.shiftEnd} onChange={time("shiftEnd")} />
            {(form.shiftStart || form.shiftEnd) && (
              <Button variant="ghost" className="col-span-3 justify-self-start sm:col-span-1" onClick={() => setForm((f) => ({ ...f, shiftStart: "", shiftEnd: "" }))}>Clear</Button>
            )}
          </div>
          {shiftProblem && <p role="alert" className="m-0 text-ui-caption text-warn-fg">{shiftProblem}</p>}
        </fieldset>
      )}
      {isAdmin && (
        <Field label="Extra minutes per stop, first month (0 to 60)" error={rampExtraMinutesProblem(form, isAdmin)} className={HALF}>
          <Input type="number" min="0" max="60" step="5" value={form.rampExtraMinutes} onChange={time("rampExtraMinutes")} />
        </Field>
      )}
    </>
  );
}

// Field work: off = never offered as a booking slot or a dispatch target (prospective hires and office-only admins).
// Moves (owner 2026-10-25): off = Quick Move and Reschedule say to ask the office. The estimate tool is edit only: a
// new technician starts off and the create route does not take it. Auto-flip off: EXIT events skip the en-route flip.
// Buying (owner 2026-12-26): on, their Order in the cart buys inside the limits with no office tap. Only the owner login is told the setting, so only it has the box.
function SwitchFields({ form, setForm, editingId }) {
  const check = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.checked }));
  return (
    <div className={cn(WIDE, "grid justify-items-start gap-1")}>
      <Checkbox label="Can be assigned field work" checked={form.fieldDispatchable === true} onChange={check("fieldDispatchable")} />
      <Checkbox label="Can move visits" checked={form.canMoveVisits === true} onChange={check("canMoveVisits")} />
      {editingId && <Checkbox label="Can create estimates" checked={form.canCreateEstimates === true} onChange={check("canCreateEstimates")} />}
      {editingId && <Checkbox label="Can raise estimate prices" checked={form.canRaiseEstimatePrices === true} onChange={check("canRaiseEstimatePrices")} />}
      {editingId && <Checkbox label="Can handle billing" checked={form.canManageBilling === true} onChange={check("canManageBilling")} />}
      {editingId && <Checkbox label="Can use office messages" checked={form.canUseOfficeMessages === true} onChange={check("canUseOfficeMessages")} />}
      {typeof form.canBuySupplies === "boolean" && <Checkbox label="Can buy supplies without approval" checked={form.canBuySupplies} onChange={check("canBuySupplies")} />}
      <Checkbox label="Auto-flip to en route on exit" checked={form.autoFlipEnabled !== false} onChange={check("autoFlipEnabled")} />
    </div>
  );
}

function PayrollFields({ form, set, setForm }) {
  return (
    <>
      <Field label="Pay rate ($/hr)" className={HALF}><Input type="number" step="0.25" min="0" value={form.payRate} onChange={set("payRate")} /></Field>
      <Field label="Job title" className={HALF}><Input value={form.jobTitle} onChange={set("jobTitle")} /></Field>
      <Field label="Employment type" className={HALF}>
        <Select value={form.employmentType} onChange={set("employmentType")}>
          <option value="">Not set</option>
          <option value="w2">W-2</option>
          <option value="1099">1099</option>
        </Select>
      </Field>
      <Field label="Hire date" className={HALF}><Input type="date" value={form.hireDate} onChange={set("hireDate")} /></Field>
      <Field label="Address" className={WIDE}><Input value={form.address} onChange={set("address")} /></Field>
      <Field label="Date of birth" className={HALF}><Input type="date" value={form.dob} onChange={set("dob")} /></Field>
      <Field label="SSN (last 4)" className={HALF}>
        <Input inputMode="numeric" maxLength={4} value={form.ssnLast4} onChange={(e) => setForm((f) => ({ ...f, ssnLast4: e.target.value.replace(/\D/g, "").slice(0, 4) }))} />
      </Field>
      <Field label="Emergency contact name" className={HALF}><Input value={form.emergencyContactName} onChange={set("emergencyContactName")} /></Field>
      <Field label="Emergency contact phone" className={HALF}><Input type="tel" value={form.emergencyContactPhone} onChange={set("emergencyContactPhone")} /></Field>
    </>
  );
}

// Add (tech = null) or Edit one row. `techs` is the live roster: after Add saves but the Google link fails, the
// dialog stays open as an Edit of the new row, so another Save retries the link and adds nobody twice.
export function TechnicianFormDialog({ tech, techs, gates, isAdmin, onClose, onSaved, showToast }) {
  const [editingId, setEditingId] = useState(tech?.id ?? null);
  const [form, setForm] = useState(() => (tech ? formFromTech(tech) : EMPTY_TECH_FORM));
  // The hours and the store as the editor opened them (see sendTechnician).
  const [loaded] = useState(() => ({ shift: tech ? { start: tech.shift_start || "", end: tech.shift_end || "" } : null, store: tech?.supply_store, billing: tech?.can_manage_billing, officeMessages: tech?.can_use_office_messages, buying: tech?.can_buy_supplies }));
  const [showPayroll, setShowPayroll] = useState(() => !!tech && hasPayroll(tech));
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const editingTech = techs.find((t) => t.id === editingId);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const save = async () => {
    if (savingRef.current || !form.name.trim()) return;
    const problem = saveProblem(form, gates, isAdmin);
    if (problem) {
      showToast(problem, { error: true });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const done = await sendTechnician({ form, editingId, gates, isAdmin, loaded });
      const googleEmail = form.googleEmail.trim();
      const relink = gates.googleSigninEnabled && googleEmail.toLowerCase() !== (editingTech?.google_email || "").toLowerCase();
      if (relink && !(await linkGoogleSignin({ techId: done.id, googleEmail, warning: done.warning, showToast }))) {
        setEditingId(done.id);
        onSaved();
        return;
      }
      showToast([done.label, done.warning].filter(Boolean).join(" — "));
      onSaved();
      onClose();
    } catch (e) {
      showToast("Failed: " + errMessage(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const blocked = saving || !form.name.trim() || (!!editingId && startPointNeedsPick(form)) || !!saveProblem(form, gates, isAdmin);
  const close = () => !saving && onClose();
  return (
    <UiSurface density="comfortable">
      <Dialog open onClose={close}>
        <DialogHeader>
          <DialogTitle>{editingId ? "Edit technician" : "Add technician"}</DialogTitle>
        </DialogHeader>
        <DialogBody className="grid grid-cols-2 content-start gap-4">
          <ContactFields form={form} set={set} gates={gates} editingId={editingId} editingTech={editingTech} />
          {editingId && <StartPointFields form={form} setForm={setForm} />}
          <ScheduleFields form={form} setForm={setForm} gates={gates} isAdmin={isAdmin} />
          <SwitchFields form={form} setForm={setForm} editingId={editingId} />
          <Button variant="ghost" className={cn(WIDE, "justify-self-start gap-2")} aria-expanded={showPayroll} onClick={() => setShowPayroll((s) => !s)}>
            Payroll and personal info
            <ChevronDown aria-hidden className={cn("size-4 transition-transform", showPayroll && "rotate-180")} />
          </Button>
          {showPayroll && <PayrollFields form={form} set={set} setForm={setForm} />}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={saving}>Cancel</Button>
          <Button onClick={save} disabled={blocked} aria-busy={saving || undefined}>{saving ? "Saving…" : editingId ? "Save" : "Add"}</Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}
