// admin-ui-standard: v1
// One person opened on the Roster: their buttons, how to reach them, their work and what is left to do.
import ActionSlider from "../../../components/admin/ActionSlider";
import AdminLink from "../../../components/admin/AdminLink";
import { GmailMark, MapsMark, PhoneMark, WavesMark } from "../../../components/admin/brandMarks";
import { TECH_LINE_NUMBERS } from "../../../constants/techLines";
import { formatPhone } from "../../../lib/formatPhone";
import { DetailSection } from "../inventoryCompactHelpers";
import { workIdAction } from "./WorkIdDialog";
import { describeShiftHours, describeWorkDays, hireSteps, licenseOf, payWords, signInProblem, skillWords, statusOf } from "./rosterWords";

const LINK = "u-focus-ring inline-flex min-h-11 items-center gap-2 text-ui-body text-ink-primary underline underline-offset-2 [overflow-wrap:anywhere]";
const TONE = { expired: "text-alert-fg", soon: "text-warn-fg" };

export const phoneHref = (phone) => `tel:${String(phone).replace(/[^\d+]/g, "")}`;
export const gmailHref = (email) => `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(email)}`;
const mapsHref = (address) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
export const outside = { target: "_blank", rel: "noopener noreferrer" };

const Line = ({ label, tone, children }) => (
  <div className="inv-line"><span className="text-ink-secondary">{label}</span><span className={`text-right font-medium ${tone || ""}`}>{children}</span></div>
);

// The home someone starts from, "100 Example Way, Bradenton", once it has a point on the map.
const homeStart = (t) => (t.start_address && t.start_lat != null && t.start_lng != null
  ? String(t.start_address).split(",").slice(0, 2).map((x) => x.trim()).filter(Boolean).join(", ")
  : "");

function Contact({ t }) {
  const home = homeStart(t);
  const line = t.twilio_number && (TECH_LINE_NUMBERS.find((n) => n.number === t.twilio_number)?.formatted || formatPhone(t.twilio_number));
  return (
    <DetailSection title="Contact">
      <div className="grid justify-items-start">
        {t.phone && <a href={phoneHref(t.phone)} className={LINK}><PhoneMark size={20} />{formatPhone(t.phone)}</a>}
        {t.email && <a href={gmailHref(t.email)} {...outside} className={LINK}><GmailMark size={20} />{t.email}</a>}
        {home && <a href={mapsHref(t.start_address)} {...outside} className={LINK}><MapsMark size={20} />Starts at {home}</a>}
        {line && <span className="inline-flex min-h-11 items-center gap-2 text-ui-body"><WavesMark size={20} />Waves line {line}</span>}
      </div>
    </DetailSection>
  );
}

// [label, words] lines; a blank one is left out.
function workLines(t, { isAdmin, workDaysEnabled, shiftHoursEnabled }) {
  return [
    ["Pay", payWords(t)],
    ["Days", workDaysEnabled && describeWorkDays(t.work_days)],
    ["Shift", shiftHoursEnabled && describeShiftHours(t.shift_start, t.shift_end)],
    ["Extra time", isAdmin && Number(t.ramp_extra_minutes) > 0 && `${t.ramp_extra_minutes} min per stop`],
    ["Starts from", isAdmin && !homeStart(t) && "Office"],
    ["Visits", statusOf(t) === "active" && t.field_dispatchable === false && "None, office only"],
  ].filter(([, words]) => words);
}

function Qualifications({ license, skills }) {
  return (
    <DetailSection title="Qualifications">
      <div>
        {license && <Line label="License" tone={TONE[license.state]}>{license.words}</Line>}
        {skills && <Line label="Skills">{skills}</Line>}
      </div>
    </DetailSection>
  );
}

function LeftToDo({ t, steps, onPayroll }) {
  return (
    <DetailSection title="Left to do">
      {steps.length > 0 && <div>{steps.map(([step, todo]) => <Line key={step} label={step}>{todo}</Line>)}</div>}
      <div className="flex flex-wrap gap-x-4">
        {onPayroll && <button type="button" className={`${LINK} border-0 bg-transparent p-0`} onClick={onPayroll}>Payroll setup</button>}
        {statusOf(t) === "prospective" && <AdminLink href="/admin/timetracking?tab=recruiting" className={LINK}>Recruiting</AdminLink>}
      </div>
    </DetailSection>
  );
}

// One row of buttons (the shared ActionSlider): what a new or returning person waits for comes first,
// Deactivate last as quiet text.
export function personActions(t, view, actions) {
  const { isAdmin, ownStaffId, uploadingId } = view;
  const hire = t.hire_action === "hire";
  const activateTitle = t.employment_status === "prospective"
    ? "Marks this hire as started. They sign in with their linked Google account or set a password via Forgot password on the admin login."
    : undefined;
  return [
    hire && { key: "hire", label: "Hired", onClick: (event) => actions.onHire(t, event) },
    isAdmin && !hire && !t.active && { key: "activate", label: "Activate", title: activateTitle, onClick: () => actions.onActivate(t) },
    workIdAction(t, view, actions.onWorkId),
    isAdmin && { key: "edit", label: "Edit", onClick: () => actions.onEdit(t) },
    isAdmin && { key: "earnings", label: "Earnings", onClick: () => actions.onEarnings(t) },
    isAdmin && { key: "skills", label: "Skills", onClick: () => actions.onCapabilities(t) },
    (isAdmin || t.id === ownStaffId) && {
      key: "photo", label: uploadingId === t.id ? "Uploading…" : "Photo", disabled: uploadingId !== null, onClick: () => actions.onPhoto(t.id),
    },
    isAdmin && !hire && t.active && { key: "deactivate", label: "Deactivate", quiet: true, onClick: (event) => actions.onDeactivate(t, event) },
  ].filter(Boolean);
}

const contactPart = (t) => (t.phone || t.email || homeStart(t) || t.twilio_number ? <Contact key="contact" t={t} /> : null);

function workPart(t, view) {
  const lines = workLines(t, view);
  if (!lines.length) return null;
  return <DetailSection key="work" title="Work"><div>{lines.map(([label, words]) => <Line key={label} label={label}>{words}</Line>)}</div></DetailSection>;
}

function qualificationsPart(t, { isAdmin }) {
  const counted = t.capability_summary && (t.field_dispatchable || statusOf(t) === "prospective");
  const words = counted ? skillWords(t.capability_summary) : "";
  // A new hire's skills not chosen yet are under Left to do.
  const skills = words === "Not set" && isAdmin && hireSteps(t) ? "" : words;
  const license = isAdmin ? licenseOf(t) : null;
  return license || skills ? <Qualifications key="qualifications" license={license} skills={skills} /> : null;
}

function leftPart(t, { isAdmin, payrollAvailable, onOpenPayroll }) {
  const steps = isAdmin ? hireSteps(t) : null;
  if (!steps) return null;
  const onPayroll = payrollAvailable ? onOpenPayroll : null;
  const any = steps.length > 0 || onPayroll || statusOf(t) === "prospective";
  return any ? <LeftToDo key="left" t={t} steps={steps} onPayroll={onPayroll} /> : null;
}

// The parts of an opened person that have something to show. A technician gets a coworker's name, role
// and skills only, so theirs can be empty; the row then has nothing to open.
export const personParts = (t, view) => [contactPart(t), workPart(t, view), qualificationsPart(t, view), leftPart(t, view)].filter(Boolean);

export function RosterPerson({ tech: t, view, actions }) {
  const buttons = personActions(t, view, actions);
  const problem = signInProblem(t);
  return (
    <div className="px-3 pb-3 xl:px-4">
      {buttons.length > 0 && <ActionSlider className="py-3" label={`Actions for ${t.name}`} actions={buttons} />}
      {problem && <p className="m-0 pb-3 text-ui-body text-alert-fg">{problem}</p>}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-x-8 xl:grid-cols-3">{personParts(t, view)}</div>
    </div>
  );
}
