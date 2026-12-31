// admin-ui-standard: v1
import { useEffect, useState } from 'react';
import { Field, Input } from '../ui';

// Where the recorded time came from (server timeOnSite.evidence).
const SOURCE = {
  gps_measured: 'Measured by truck GPS',
  operator_corrected: 'Corrected by hand',
  not_gps: 'Not measured by GPS (closeout time)',
};

const textOf = (value) => (value == null ? '' : String(value));
// Whole minutes typed over what is saved; undefined when nothing was.
const typedOver = (value, saved) => (['', saved].includes(String(value).trim()) ? undefined : Math.round(Number(value)));
const outside = (minutes, least, most) => minutes !== undefined && !(minutes >= least && minutes <= most);
const recordedMinutes = (service) => {
  const minutes = Number(service.timeOnSite?.minutes ?? service.serviceTimeMinutes ?? service.actualDuration);
  return minutes > 0 ? String(Math.round(minutes)) : '';
};

/**
 * What can still be put right on a completed visit: the time on site, and the re-entry times on the customer's report. The office's
 * Edit appointment and a technician's edit sheet both use it. `onSite` and `reentry` hold only what was typed over; `problem` says
 * what is wrong with it. A visit with no report record, or one that did not load, shows no re-entry fields.
 */
export function useVisitCorrections(service, request) {
  const completed = String(service.status || '').toLowerCase() === 'completed';
  const seed = recordedMinutes(service);
  const [minutes, setMinutes] = useState(seed);
  const [report, setReport] = useState(null);
  const [exterior, setExterior] = useState('');
  const [interior, setInterior] = useState('');
  useEffect(() => {
    if (!service.id || !completed) return undefined;
    let live = true;
    request(`/admin/dispatch/${service.id}/reentry`).then((data) => {
      if (!live || !data?.hasRecord) return;
      setReport(data);
      setExterior(textOf(data.exteriorMinutes));
      setInterior(textOf(data.interiorMinutes));
    }).catch(() => {});
    return () => { live = false; };
  }, [service.id, completed]);

  const onSite = typedOver(minutes, seed);
  const reentry = {
    exteriorMinutes: typedOver(exterior, textOf(report?.exteriorMinutes)),
    interiorMinutes: typedOver(interior, textOf(report?.interiorMinutes)),
  };
  const sides = Object.values(reentry);
  let problem = null;
  if (sides.some((value) => outside(value, 0, 1440))) problem = 'Re-entry must be 0–1440 minutes (0 removes the wait).';
  if (outside(onSite, 1, 720)) problem = 'Time on site must be 1–720 minutes.';
  return {
    completed, onSite, reentry: sides.some((value) => value !== undefined) ? reentry : null, problem, values: [minutes, exterior, interior],
    fields: { minutes, setMinutes, source: seed && SOURCE[service.timeOnSite?.evidence], report, exterior, setExterior, interior, setInterior },
  };
}

const Minutes = ({ label, help, set, ...props }) => (
  <Field label={label} help={help}>
    <Input type="number" inputMode="numeric" step="1" onChange={(e) => set(e.target.value)} {...props} />
  </Field>
);

export function VisitCorrectionFields({ corrections, office = false }) {
  if (!corrections.completed) return null;
  const { minutes, setMinutes, source, report, exterior, setExterior, interior, setInterior } = corrections.fields;
  return (
    <div className="mb-4 space-y-4">
      <Minutes label="Time on site (minutes)" min="1" max="720" value={minutes} set={setMinutes} placeholder="Not recorded"
        help={<>
          {source && <span className="block">{source}</span>}
          {office
            ? 'Saving updates the customer’s report and job costing. No customer messages are sent.'
            : 'Changes the customer’s report, not your timesheet.'}
        </>} />
      {report && (
        <div className="grid grid-cols-2 gap-3">
          <Minutes label="Re-entry outside (minutes)" min="0" max="1440" value={exterior} set={setExterior} placeholder={String(report.defaults?.exteriorMinutes ?? 30)} />
          <Minutes label="Re-entry inside (minutes)" min="0" max="1440" value={interior} set={setInterior} placeholder={String(report.defaults?.interiorMinutes ?? 30)} />
          <p className="col-span-2 text-ui-caption text-ink-secondary">How long the report tells the customer to stay off treated areas. 0 removes the wait. No customer messages are sent.</p>
        </div>
      )}
    </div>
  );
}
