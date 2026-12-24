// admin-ui-standard: v1
// The visit's notes as short labeled rows, so the tech reads what to do at a
// glance (owner 2026-12-22). Shared by the phone's next-visit card and the
// desktop route summary.
import { formatETDateOnly } from '../../lib/timezone';
import './VisitNotes.css';

const TYPE_LABELS = {
  chemical: 'Sensitivity', service_pref: 'Service', pet: 'Pets', pet_plan: 'Pets', access: 'Access', special: 'Note',
};
const WARN_TYPES = new Set(['chemical', 'service_pref']);
// The day a call note was filed ("[call 2026-08-12]", "[call Wed Aug 12]").
const CALL_TAG = /^\[call ([^\]]*)\]\s*/;
// A label the note already carries: up to three words, then ": ".
const OWN_LABEL = /^([A-Za-z][\w/&'-]*(?: [\w/&'-]+){0,2}): (.+)$/;

// "2026-12-20" and the older "Wed Aug 12" both read "call, Dec 20".
function callSource(line) {
  const day = line.match(CALL_TAG)?.[1];
  if (!day) return null;
  const label = /^\d{4}-\d{2}-\d{2}$/.test(day) ? formatETDateOnly(day, { month: 'short', day: 'numeric' }) : day.replace(/^[A-Z][a-z]{2} (?=[A-Z])/, '');
  return `call, ${label}`;
}

function noteRow(type, line) {
  const text = line.trim().replace(CALL_TAG, '').trim();
  if (!text) return null;
  if (type === 'chemical') return { label: TYPE_LABELS.chemical, text: text.replace(/^Caller reports: /, ''), warn: true };
  const own = text.match(OWN_LABEL);
  const label = own ? own[1] : TYPE_LABELS[type];
  return { label, text: own ? own[2] : text, warn: WARN_TYPES.has(type) || label === 'Do not spray' };
}

// One row per stored fact (its own line, or split by " | "), in full: only the call-date tag
// and exact repeats are left out. Warnings lead. `source` is the call a row came from, when its line says so.
export function visitNoteRows(service) {
  const rows = new Map();
  const alerts = Array.isArray(service?.propertyAlerts) ? service.propertyAlerts : [];
  const lines = alerts.filter((a) => a && TYPE_LABELS[a.type])
    .flatMap(({ type, text }) => String(text || '').split('\n').map((line) => ({ type, line, source: callSource(line.trim()) })));
  for (const { type, line, source } of lines) {
    for (const part of line.split(' | ')) {
      const row = noteRow(type, part);
      const key = row && `${row.label}: ${row.text}`;
      if (row && !rows.has(key)) rows.set(key, { key, ...row, source });
    }
  }
  const all = [...rows.values()];
  return [...all.filter((r) => r.warn), ...all.filter((r) => !r.warn)];
}

// Spans only: the phone card draws this inside its tap target.
export default function VisitNotes({ rows }) {
  if (!rows?.length) return null;
  return (
    <span className="visit-notes" data-testid="visit-notes">
      {rows.map(({ key, label, text, warn }) => (
        <span key={key} className={warn ? 'visit-note visit-note--warn' : 'visit-note'}>
          <span className="visit-note-label">{label}</span>
          {' '}
          <span className="visit-note-text">{text}</span>
        </span>
      ))}
    </span>
  );
}
