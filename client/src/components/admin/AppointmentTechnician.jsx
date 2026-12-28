import { useEffect, useState } from "react";
import { Button, Field, Select } from "../ui";

// The form's Technician choice as the server takes it: "auto" lets the server pick, "" is nobody.
export const appointmentTechnician = (choice) => (choice === "auto"
  ? { assignmentMode: "auto", technicianId: null }
  : { technicianId: choice || null });

// What the page says after booking: who got it when the server picked, then the schedule notes.
export function bookedNotice(name, { pickedTechnician, warnings = [] }) {
  const who = pickedTechnician ? ` with ${pickedTechnician}` : "";
  return [`Appointment booked for ${name || "this lead"}${who}.`, ...warnings].join("\n");
}

// Who the server would send and what the visit adds to their day. Asked once there is a date, a time and a service;
// a failed check shows nothing.
function useAppointmentDrive({ date, time, serviceId, serviceType, technicianId }, check) {
  const [answer, setAnswer] = useState(null);
  const ready = Boolean(date && time && serviceType?.trim() && technicianId);
  useEffect(() => {
    let current = true;
    setAnswer(null);
    if (!ready) return undefined;
    const timer = setTimeout(() => {
      check({ date, time, serviceId: serviceId || null, serviceType, ...appointmentTechnician(technicianId) })
        .then((found) => { if (current) setAnswer(found); }, () => {});
    }, 300);
    return () => { current = false; clearTimeout(timer); };
    // `check` is the page's own fetch, new on every render, so it is not a dependency.
  }, [ready, date, time, serviceId, serviceType, technicianId]);
  return answer;
}

function Drive({ answer, onTime }) {
  if (!answer.technician) return <p role="alert" className="m-0 text-14 text-alert-fg">No technician picked. This saves unassigned.</p>;
  if (!answer.warning) {
    return answer.addedMinutes == null ? null : <p className="m-0 text-14 text-ink-secondary">{`Adds about ${answer.addedMinutes} min of driving`}</p>;
  }
  return (
    <div className="grid gap-2">
      <p role="alert" className="m-0 text-14 text-alert-fg">{answer.warning}</p>
      {answer.closer.map(({ date, start, label }) => (
        <Button key={`${date}-${start}`} variant="ghost" className="justify-start text-left whitespace-normal border-hairline border-zinc-300"
          onClick={() => onTime({ date, time: start })}>
          {label}
        </Button>
      ))}
    </div>
  );
}

// The Technician field of a lead's Add appointment form, with the driving under it.
export default function AppointmentTechnician({ form, techs, check, onChange }) {
  const answer = useAppointmentDrive(form, check);
  const picked = form.technicianId === "auto" && answer?.technician;
  return (
    <>
      <Field label="Technician" className="col-span-2">
        <Select value={form.technicianId} onChange={(e) => onChange({ technicianId: e.target.value })}>
          <option value="auto">{picked ? `Auto: ${picked.name}` : "Auto"}</option>
          <option value="">Unassigned</option>
          {techs.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </Select>
      </Field>
      {answer && <div className="col-span-2 empty:hidden"><Drive answer={answer} onTime={onChange} /></div>}
    </>
  );
}
