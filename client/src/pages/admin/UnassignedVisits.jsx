// admin-ui-standard: v1
// Every upcoming visit nobody has yet, one slide each, in the phone Schedule's card beside the unbooked callers
// (owner 2026-12-26). One tap on a name gives the visit to that technician; yellow is the one the booking rules
// would pick. Office only. It texts no customer.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Button } from '../../components/ui';
import { showScheduleSaveNotice } from '../../components/schedule/ScheduleSaveNotice';
import useReadAgain from '../../hooks/useReadAgain';
import { formatETDateOnly } from '../../lib/timezone';
import { adminFetch } from '../../utils/admin-fetch';

// The first line of every slide in the card: who, and what is missing.
export function SlideHead({ tag, children }) {
  return (
    <div className="phone-caller-head">
      {children}
      <Badge density="comfortable">{tag}</Badge>
    </div>
  );
}

// "1:00 PM" reads "1 PM".
export const shortTime = (label) => String(label || '').replace(':00', '');

// "Tue, Dec 29, 2 PM"; a visit with no time yet is its day.
function whenLabel({ date, windowStart }) {
  const day = formatETDateOnly(date, { weekday: 'short', month: 'short', day: 'numeric' });
  if (!windowStart) return day;
  const hour = Number(windowStart.slice(0, 2));
  return `${day}, ${shortTime(`${hour % 12 || 12}:${windowStart.slice(3, 5)} ${hour < 12 ? 'AM' : 'PM'}`)}`;
}

// First names, unless two people share one or the second word is no surname ("Tech 2").
function buttonName({ name }, all) {
  const [first, second] = name.trim().split(/\s+/);
  const alone = all.filter((other) => other.name.trim().split(/\s+/)[0] === first).length === 1;
  return alone && !/^\d/.test(second || '') ? first : name;
}

const suggestedFirst = ({ technicians, suggestedId }) => [...technicians].sort((a, b) => Number(b.id === suggestedId) - Number(a.id === suggestedId));

export function UnassignedVisit({ visit, onAssign }) {
  const [saving, setSaving] = useState(null);
  const [error, setError] = useState('');
  const assign = async (technicianId) => {
    setSaving(technicianId);
    setError('');
    try {
      await onAssign(visit, technicianId);
    } catch (err) {
      setError(err?.message || 'Could not assign. Try again.');
      setSaving(null);
    }
  };
  const techs = suggestedFirst(visit);
  return (
    <li className="phone-stock-slide phone-caller">
      <SlideHead tag="Unassigned">
        <Link to={`/admin/dispatch?tab=schedule&date=${visit.date}&appointment=${visit.id}`} className="phone-caller-name phone-gauge-title u-focus-ring">{visit.customerName}</Link>
      </SlideHead>
      <span className="text-ink-secondary">{[visit.service, visit.city].filter(Boolean).join(', ')}</span>
      <span className="phone-caller-when text-ink-secondary u-nums">
        <span>{whenLabel(visit)}</span>
        {visit.longDriveMinutes != null && <span className="text-alert-fg">{`Adds ${visit.longDriveMinutes} min driving`}</span>}
      </span>
      {error && <span role="alert" className="text-alert-fg">{error}</span>}
      {techs.length === 0 && <span className="text-alert-fg">Nobody can take it that day</span>}
      <div className="phone-caller-actions phone-caller-techs" role="group" aria-label={`Assign ${visit.customerName}`}>
        {techs.map((tech) => (
          <Button key={tech.id} density="comfortable" variant={tech.id === visit.suggestedId ? 'primary' : 'row'} aria-label={`Assign ${tech.name}`}
            loading={saving === tech.id} disabled={Boolean(saving)} onClick={() => assign(tech.id)}>
            {buttonName(tech, techs)}
          </Button>
        ))}
      </div>
    </li>
  );
}

// The list and its one action, from what the Schedule page knows: a phone's day view, for the office, with a live
// schedule. `data` is the day on screen: a visit given out there leaves the card at once.
export function useUnassignedVisits({ phoneDay, isAdminRole, offlineSnapshotAt, data, refreshKey, onAssigned }) {
  const enabled = Boolean(phoneDay && isAdminRole && !offlineSnapshotAt);
  const [visits, setVisits] = useState([]);
  const [given, setGiven] = useState(0);
  const [round, failed] = useReadAgain();
  useEffect(() => {
    if (!enabled) return undefined;
    let current = true;
    adminFetch('/admin/schedule/unassigned')
      .then((res) => { if (current) setVisits(Array.isArray(res?.visits) ? res.visits : []); }, (err) => { if (current) failed(err); });
    return () => { current = false; };
  }, [enabled, refreshKey, given, round, failed]);
  const onAssign = useCallback(async (visit, technicianId) => {
    const saved = await adminFetch(`/admin/schedule/${visit.id}/assign`, { method: 'PUT', body: JSON.stringify({ technicianId }) });
    setVisits((rows) => rows.filter((row) => row.id !== visit.id));
    setGiven((count) => count + 1); // reads the list again: the next visit waiting, and suggestions for the routes as they are now
    if (saved?.warnings?.length) showScheduleSaveNotice(`Assigned.\n\n${saved.warnings.join('\n\n')}`);
    onAssigned();
  }, [onAssigned]);
  const taken = new Set((data?.services || []).filter((service) => service.technicianId).map((service) => service.id));
  return { unassigned: enabled ? visits.filter((visit) => !taken.has(visit.id)) : [], onAssign };
}
