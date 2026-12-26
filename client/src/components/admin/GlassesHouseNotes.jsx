// admin-ui-standard: v1
// Shows the notes spoken into the glasses once they are in the home's note, with Undo, and the ones that could not be saved.
import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '../ui/Button';
import { useConfirmDialog } from '../ui/ConfirmDialog';
import { onReturnToApp } from '../../hooks/useGlassesStopPhotos';
import { deleteHouseNote, saveHouseNotes, undoHouseNote } from '../../lib/glasses-house-notes';
import { subscribeGlassesEvents } from '../../native/wavesAdminGlasses';

function NoteRow({ note, busy, onUndo, onClose, onRetry, onDelete }) {
  return (
    <div className="border-t border-hairline border-zinc-200 py-2 first:border-t-0">
      <div className="font-semibold">{note.saved ? 'Saved to the home note' : note.scratch ? 'Note not scratched' : 'Note not saved'}{note.home && `: ${note.home}`}</div>
      {note.words && <p className="mt-1 whitespace-pre-wrap break-words">{note.words}</p>}
      {(note.reason || note.error) && <p role="alert" className="mt-1 text-alert-fg">{note.error || note.reason}</p>}
      <div className="mt-2 flex justify-end gap-2">
        {note.saved ? <>
          {note.undo && <Button density="comfortable" variant="ghost" disabled={busy} onClick={onUndo}>Undo</Button>}
          <Button density="comfortable" variant="primary" disabled={busy} onClick={onClose}>OK</Button>
        </> : <>
          <Button density="comfortable" variant="ghost" disabled={busy} onClick={onDelete}>{note.scratch ? 'Keep the note' : 'Discard'}</Button>
          <Button density="comfortable" variant="primary" disabled={busy} onClick={onRetry}>Try again</Button>
        </>}
      </div>
    </div>
  );
}

// Undo puts back the note from before its words, so it only works for the last ones added to a home.
const onlyLatestUndo = (notes) => notes.map((note, i) => (
  note.undo && notes.slice(i + 1).some((later) => later.undo?.customerId === note.undo.customerId) ? { ...note, undo: null } : note
));

export default function GlassesHouseNotes({ available }) {
  const [notes, setNotes] = useState([]);
  const [busy, setBusy] = useState(false);
  const [confirm, confirmDialog] = useConfirmDialog();
  const drop = useCallback((id) => setNotes((prev) => prev.filter((note) => note.id !== id)), []);
  const run = useCallback(async () => {
    if (document.visibilityState === 'hidden') return;
    const all = await saveHouseNotes();
    const scratched = all.map((note) => note.scratched).filter(Boolean);
    const results = all.filter((note) => !note.scratched);
    // A saved note stays on screen until he taps; the others are listed as they are on the phone now.
    setNotes((prev) => onlyLatestUndo([...prev.filter((old) => old.saved && !scratched.includes(old.id) && !results.some((note) => note.id === old.id)), ...results]));
  }, []);
  useEffect(() => {
    if (!available) return undefined;
    run();
    const offReturn = onReturnToApp(run);
    const offNote = subscribeGlassesEvents((ev) => { if (ev.event === 'houseNote' && ev.status === 'ok') run(); });
    return () => { offReturn(); offNote(); };
  }, [available, run]);

  const act = async (work) => { setBusy(true); try { await work(); } finally { setBusy(false); } };
  const undo = (note) => act(async () => {
    try {
      await undoHouseNote(note);
      drop(note.id);
    } catch (err) {
      const error = err?.status === 409 ? 'Someone changed this note since. Open the visit to edit it.' : 'Could not undo it. Try again.';
      setNotes((prev) => prev.map((old) => (old.id === note.id ? { ...old, error } : old)));
    }
  });
  // The phone holds the only copy of these words.
  const remove = (note) => act(async () => {
    const sure = note.scratch || await confirm('Discard this note? These words are saved nowhere else.', { confirmLabel: 'Discard' });
    if (sure && await deleteHouseNote(note)) drop(note.id);
  });

  if (!notes.length) return null;
  return <>
    <div
      role="status"
      aria-label="House notes from the glasses"
      className="fixed left-3 right-3 top-[calc(56px+env(safe-area-inset-top))] z-40 max-h-[60dvh] overflow-y-auto rounded-xl border border-hairline border-zinc-200 bg-white px-3 py-1 text-14 text-zinc-900 shadow-lg sm:left-auto sm:w-80"
    >
      {notes.map((note) => (
        <NoteRow key={note.id} note={note} busy={busy} onUndo={() => undo(note)} onClose={() => drop(note.id)} onRetry={() => act(run)} onDelete={() => remove(note)} />
      ))}
    </div>
    {confirmDialog}
  </>;
}
