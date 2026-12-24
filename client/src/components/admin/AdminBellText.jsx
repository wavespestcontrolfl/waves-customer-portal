// admin-ui-standard: v1
// Text (or Send, for an estimate that never went out) on a notification: already written, opens in the row, goes out on
// the person's own Send (owner 2026-12-24: "no pop-ups"). The box is the one every staff text uses.
import { useEffect, useId, useRef, useState } from 'react';
import { UiSurface } from '../ui';
import TextBox, { useTextBox } from './TextBox';
import { linkSendFields } from './TextBoxTools';
import { EXPIRED_PHOTO_TEXT, hasExpiredPhoto, photosToSend } from './TextPhotos';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
import useDictationPending, { isDictationPending } from '../../hooks/dictationPending';
import { holdBellText, loadBellText, sendBellText } from '../../lib/adminBellText';

// Quick Links opens over the notifications (z-index 9999).
const SHEET_LAYER = 10000;

function BellTextBox({ draft, onSent, onClose, onBusy }) {
  const id = useId();
  const isAdmin = useIsStaffAdmin();
  const bodyRef = useRef(draft.body);
  const [body, showBody] = useState(draft.body);
  const [photos, setPhotos] = useState([]);
  const [links, setLinks] = useState({});
  const [state, setState] = useState('ready');
  const [note, setNote] = useState(null);
  const speaking = useDictationPending();
  const setBody = (next) => { bodyRef.current = next; showBody(next); };
  const box = useTextBox({
    audience: draft.customerId ? 'customer' : 'lead', phone: draft.to || '', customerId: draft.customerId, isAdmin, layer: SHEET_LAYER,
    draft: body, getBody: () => bodyRef.current, setBody, photos, setPhotos, links, setLinks, sending: state !== 'ready', report: setNote,
  });

  const send = async () => {
    if (box.working || box.empty || isDictationPending()) return;
    if (hasExpiredPhoto(photos)) { setNote({ ok: false, text: EXPIRED_PHOTO_TEXT }); return; }
    const text = body.trim();
    setState('sending');
    onBusy(true);
    setNote(null);
    try {
      const result = await sendBellText(draft, text, { mediaAttachments: photosToSend(photos), ...linkSendFields(links, text) });
      box.markSent(text, result);
      onSent(draft.sentNote);
    } catch (err) {
      // It may have reached the phone: a second Send could text the customer twice.
      setState(err.nothingSent ? 'ready' : 'unavailable');
      setNote({ ok: false, text: err.nothingSent ? err.message : 'It may have been sent. Check Messages before you text them again.' });
    } finally {
      onBusy(false);
    }
  };

  return (
    <TextBox box={box} id={id} label="Text" toolsOnTap wordsOnly={draft.wordsOnly}>
      {note && <div role={note.ok ? 'status' : 'alert'} className={note.ok ? 'admin-bell-done-sub mt-2' : 'admin-bell-error'}>{note.text}</div>}
      <div className="admin-bell-actions mt-2">
        <button type="button" className="admin-bell-btn admin-bell-btn--primary waves-focus-ring" disabled={box.working || box.empty || speaking} onClick={send}>
          {state === 'sending' ? 'Sending' : 'Send'}
        </button>
        <button type="button" className="admin-bell-btn admin-bell-btn--ghost waves-focus-ring" disabled={state === 'sending'} onClick={onClose}>Cancel</button>
      </div>
    </TextBox>
  );
}

export default function AdminBellText({ n, onSent, onClose }) {
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState('');
  const busyRef = useRef(false);
  useEffect(holdBellText, []);

  useEffect(() => {
    let on = true;
    loadBellText(n).then((loaded) => { if (on) setDraft(loaded); }, (err) => { if (on) setError(err.message); });
    return () => { on = false; };
    // One read per opening: a list refresh keeps what the person has typed.
  }, [n.id]);

  return (
    <UiSurface
      density="comfortable"
      className="mt-2"
      data-modal-escape-owned="true"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        // A sheet opened from the box closes itself.
        if (e.key === 'Escape' && !busyRef.current && e.currentTarget.contains(e.target)) onClose();
      }}
    >
      {draft && <BellTextBox draft={draft} onSent={onSent} onClose={onClose} onBusy={(busy) => { busyRef.current = busy; }} />}
      {!draft && (
        <>
          {error ? <div role="alert" className="admin-bell-error">{error}</div> : <div className="admin-bell-done-sub">Loading</div>}
          <div className="admin-bell-actions mt-2">
            <button type="button" className="admin-bell-btn admin-bell-btn--ghost waves-focus-ring" onClick={onClose}>Cancel</button>
          </div>
        </>
      )}
    </UiSurface>
  );
}
