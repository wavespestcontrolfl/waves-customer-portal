// admin-ui-standard: v1
// A text from the technician's own line: to a visit's customer, its on-site contact, or the sender of a text card on
// Today. The same box as the message pop-up. The line's route takes a short text and photos.
import { X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import TextBox, { useTextBox } from '../admin/TextBox';
import { EXPIRED_PHOTO_TEXT, hasExpiredPhoto, photosToSend } from '../admin/TextPhotos';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';

const LINE_TEXT_MAX = 600;

function ResultLine({ state, note }) {
  if (state.error) return <p role="alert" className="mt-2 text-14 text-alert-fg">{state.error}</p>;
  const text = state.sent ? 'Sent.' : note;
  return text ? <p role="status" className="mt-2 text-14">{text}</p> : null;
}

/** `to`: { onSiteVisitId } or { customerId, phone }. `onSend({ body, mediaAttachments })` rejects when it did not go. */
export default function LineTextBox({ heading, label = 'Message', to, onSend, onClose, onBusyChange, testId = 'line-text-compose' }) {
  const id = useId();
  const isAdmin = useIsStaffAdmin();
  const bodyRef = useRef('');
  const [draft, setDraft] = useState('');
  const [photos, setPhotos] = useState([]);
  const [links, setLinks] = useState({});
  const [state, setState] = useState({ busy: false, error: '', sent: false, note: '' });
  const setBody = (next) => { bodyRef.current = next; setDraft(next); };
  const box = useTextBox({
    audience: to.onSiteVisitId ? 'onsite' : 'line', ...to, isAdmin,
    draft, getBody: () => bodyRef.current, setBody, photos, setPhotos, links, setLinks, sending: state.busy,
    report: (result) => setState({ busy: false, sent: false, error: result && !result.ok ? result.text : '', note: result?.ok ? result.text : '' }),
  });
  const tooLong = draft.trim().length > LINE_TEXT_MAX;

  async function send() {
    const body = draft.trim();
    if (box.working || box.empty || tooLong) return;
    if (hasExpiredPhoto(photos)) { setState({ busy: false, sent: false, note: '', error: EXPIRED_PHOTO_TEXT }); return; }
    setState({ busy: true, error: '', sent: false, note: '' });
    onBusyChange?.(true);
    try {
      const result = await onSend({ body, mediaAttachments: photosToSend(photos) });
      box.markSent(body, result);
      setBody('');
      setState({ busy: false, error: '', sent: true, note: '' });
    } catch (err) {
      setState({ busy: false, error: String(err?.message || err).slice(0, 160), sent: false, note: '' });
    } finally {
      onBusyChange?.(false);
    }
  }

  return (
    <div data-testid={testId} className="mt-2">
      <p className="mb-2 text-14">{heading}</p>
      <TextBox box={box} id={id} label={label}>
        <div className="mt-2 flex items-center gap-2">
          <button type="button" onClick={send} disabled={box.working || box.empty || tooLong} className="tf-button tf-primary" style={{ width: 'auto', minWidth: 88 }}>
            {state.busy ? 'Sending…' : 'Send'}
          </button>
          <button type="button" onClick={onClose} disabled={state.busy} aria-label="Close" className="tf-button tf-ghost" style={{ width: 'auto' }}><X size={20} aria-hidden /></button>
          <span className={`ml-auto text-14 ${tooLong ? 'text-alert-fg' : ''}`}>{draft.trim().length}/{LINE_TEXT_MAX}</span>
        </div>
        <ResultLine state={state} note={state.note} />
      </TextBox>
    </div>
  );
}
