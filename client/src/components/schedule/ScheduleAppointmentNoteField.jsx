import { useState } from 'react';

export function initialEditableServiceNotes(service) {
  if (!service || service.notesRedacted) return undefined;
  return Object.prototype.hasOwnProperty.call(service, 'notes') ? (service.notes ?? '') : undefined;
}

export function useSyncedAppointmentNote(service) {
  const rawNotes = service?.notes || '';
  const redacted = Boolean(service?.notesRedacted);
  const [note, setNote] = useState(rawNotes);
  const [noteSavedAt, setNoteSavedAt] = useState(null);
  // Reset while rendering, never in an effect: an effect runs after the field is on
  // screen, and wipes what was typed in between.
  const [source, setSource] = useState({ id: service?.id, rawNotes });
  if (source.id !== service?.id || source.rawNotes !== rawNotes) {
    setSource({ id: service?.id, rawNotes });
    setNote(rawNotes);
    setNoteSavedAt(null);
  }
  const updateNote = (nextValue) => { setNote(nextValue); setNoteSavedAt(null); };
  return { note, setNote, updateNote, noteSavedAt, setNoteSavedAt, noteDirty: !redacted && rawNotes !== note };
}

export function ScheduleAppointmentNoteField({
  as: Box = 'textarea', value, service, disabled = false, onChange, hintClassName = 'text-ink-tertiary mt-1', hintStyle, ...textareaProps
}) {
  const redacted = Boolean(service?.notesRedacted);
  return (
    <>
      <Box {...textareaProps} value={value ?? (service?.notes || '')}
        onChange={(e) => { if (!redacted) onChange(e.target.value); }}
        readOnly={redacted} disabled={Boolean(disabled) || redacted} />
      {redacted && <div className={hintClassName} style={hintStyle}>Access codes in this note are hidden outside the visit window.</div>}
    </>
  );
}
