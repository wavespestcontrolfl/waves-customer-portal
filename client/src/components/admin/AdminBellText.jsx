// admin-ui-standard: v1
// Text (or Send, for an estimate that never went out) on a notification: already written, opens in the row, goes out on
// the person's own Send (owner 2026-12-24: "no pop-ups").
import { useEffect, useState } from 'react';
import { Textarea, UiSurface } from '../ui';
import BoxWithTools from './BoxWithTools';
import DictationButton from '../tech/DictationButton';
import useDictationPending, { isDictationPending } from '../../hooks/dictationPending';
import { holdBellText, loadBellText, sendBellText } from '../../lib/adminBellText';

export default function AdminBellText({ n, onSent, onClose }) {
  const [draft, setDraft] = useState(null);
  const [body, setBody] = useState('');
  const [state, setState] = useState('loading');
  const [error, setError] = useState('');
  // Spoken words still on their way belong in the text.
  const speaking = useDictationPending();
  useEffect(holdBellText, []);

  useEffect(() => {
    let on = true;
    loadBellText(n).then(
      (loaded) => { if (on) { setDraft(loaded); setBody(loaded.body); setState('ready'); } },
      (err) => { if (on) { setError(err.message); setState('unavailable'); } },
    );
    return () => { on = false; };
    // One read per opening: a list refresh keeps what the person has typed.
  }, [n.id]);

  const send = async () => {
    if (isDictationPending()) return;
    setState('sending');
    setError('');
    try {
      await sendBellText(draft, body.trim());
      onSent(draft.sentNote);
    } catch (err) {
      // It may have reached the phone: a second Send could text the customer twice.
      setState(err.nothingSent ? 'ready' : 'unavailable');
      setError(err.nothingSent ? err.message : 'It may have been sent. Check Messages before you text them again.');
    }
  };

  return (
    <UiSurface
      density="comfortable"
      className="mt-2"
      data-modal-escape-owned="true"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' && state !== 'sending') onClose();
      }}
    >
      {state === 'loading' && <div className="admin-bell-done-sub">Loading</div>}
      {draft && (
        <BoxWithTools value={body} tools={<DictationButton disabled={state !== 'ready'} onAppend={(words) => setBody((b) => `${b} ${words}`.trim())} />}>
          <Textarea aria-label="Text" data-own-mic="true" rows={6} value={body} disabled={state !== 'ready'} onChange={(e) => setBody(e.target.value)} className="w-full" />
        </BoxWithTools>
      )}
      {error && <div role="alert" className="admin-bell-error">{error}</div>}
      <div className="admin-bell-actions mt-2">
        {draft && (
          <button type="button" className="admin-bell-btn admin-bell-btn--primary waves-focus-ring" disabled={state !== 'ready' || speaking || !body.trim()} onClick={send}>
            {state === 'sending' ? 'Sending' : 'Send'}
          </button>
        )}
        <button type="button" className="admin-bell-btn admin-bell-btn--ghost waves-focus-ring" disabled={state === 'sending'} onClick={onClose}>Cancel</button>
      </div>
    </UiSurface>
  );
}
