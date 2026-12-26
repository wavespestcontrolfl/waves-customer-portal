// admin-ui-standard: v1
import { useCallback, useEffect, useState } from "react";
import { Button, DialogTitle, DialogHeader, Dialog, DialogBody, UiSurface } from "../../../components/ui";
import { WAVES_BUSINESS_NAME, WAVES_FDACS_LICENSE_NUMBER, WAVES_SUPPORT_EMAIL, WAVES_SUPPORT_PHONE_DISPLAY } from "../../../constants/business";
import { formatETDateTime } from "../../../lib/timezone";
import { adminFetch } from "./staffShared";
import { licenseOf, statusOf } from "./rosterWords";
import "./workId.css";

// Only someone who works here has a work ID; the office opens anyone's, a technician their own.
export const workIdAction = (t, { isAdmin, ownStaffId }, onOpen) => statusOf(t) === "active" && (isAdmin || t.id === ownStaffId)
  && { key: "id", label: "ID", onClick: () => onOpen(t) };

const CLOCK = { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" };

// The seconds move, so a gate attendant can see this is not an old screenshot.
function LiveClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <p className="work-id-clock">{formatETDateTime(now, CLOCK)}</p>;
}

// What a gate attendant reads. A portal role such as Admin is not a job title, and an expired license is left off.
function WorkIdCard({ tech: t }) {
  const name = t.applicator_printed_name || t.name;
  const title = t.job_title || (t.role === "admin" ? "" : "Technician");
  const license = licenseOf(t)?.state === "expired" ? "" : t.fl_applicator_license;
  const facts = [
    ["Company license", WAVES_FDACS_LICENSE_NUMBER],
    ["Applicator license", license],
    ["Phone", WAVES_SUPPORT_PHONE_DISPLAY],
    ["Email", WAVES_SUPPORT_EMAIL],
  ].filter(([, value]) => value);
  return (
    <div className="work-id">
      <div className="work-id-band">
        <img src="/waves-logo-ui.png" alt="" className="work-id-logo" />
        <span className="work-id-company">{WAVES_BUSINESS_NAME}</span>
      </div>
      {t.avatar_url && <img src={t.avatar_url} alt={name} className="work-id-photo" />}
      <p className="work-id-name">{name}</p>
      {title && <p className="work-id-title">{title}</p>}
      <dl className="work-id-facts">
        {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      <p className="work-id-insured">Licensed &amp; insured</p>
      <LiveClock />
    </div>
  );
}

function WorkIdPopup({ onClose, children }) {
  return (
    <UiSurface density="comfortable">
      <Dialog open size="sm" aria-label="Work ID" onClose={onClose}>
        <DialogHeader onClose={onClose}><DialogTitle>Work ID</DialogTitle></DialogHeader>
        <DialogBody className="!p-0">{children}</DialogBody>
      </Dialog>
    </UiSurface>
  );
}

export const WorkIdDialog = ({ tech, onClose }) => <WorkIdPopup onClose={onClose}><WorkIdCard tech={tech} /></WorkIdPopup>;

// The signed-in person's own ID, opened by the logo in the phone's top bar.
export default function MyWorkId({ staffId, onClose }) {
  const [tech, setTech] = useState(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const { technicians = [] } = await adminFetch("/admin/timetracking/technicians");
      const own = technicians.find((t) => t.id === staffId);
      setTech(own || null);
      setFailed(!own);
    } catch {
      setFailed(true);
    }
  }, [staffId]);
  useEffect(() => { load(); }, [load]);
  if (tech) return <WorkIdDialog tech={tech} onClose={onClose} />;
  return (
    <WorkIdPopup onClose={onClose}>
      <div className="grid justify-items-center gap-3 p-6">
        {failed
          ? <><p role="alert" className="m-0 text-ui-body text-alert-fg">Your ID did not load.</p><Button onClick={load}>Retry</Button></>
          : <p role="status" className="m-0 text-ui-body text-ink-secondary">Loading…</p>}
      </div>
    </WorkIdPopup>
  );
}
