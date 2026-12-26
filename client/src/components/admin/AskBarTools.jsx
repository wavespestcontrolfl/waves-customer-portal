// admin-ui-standard: v1
import { useRef } from 'react';
import { ArrowUp, Plus } from 'lucide-react';

// The yellow buttons inside the Waves AI box and the Schedule search: the mic
// (`children`), always there, and a plus for photos once the box is in use
// (`resting` hides it until then, owner 2026-12-26). The plus
// opens the device's own picker, which offers the camera on a phone. With
// `onSend`, the mic gives way to a send arrow once there is text. The mic is
// hidden, not removed: words can land while it still records. The "About this
// home" note uses them too: its arrow saves, and a home whose photos cannot be
// reached gets no plus (no `addAttachments`). The Messages box puts its own
// buttons before the plus (`extra`).
export default function AskBarTools({ shown, resting, hasText, busy, attaching, addAttachments, onSend, sendLabel = 'Ask', extra, children, accept = 'image/*', addLabel = 'Add a photo' }) {
  const fileInputRef = useRef(null);
  const canSend = Boolean(onSend && hasText);
  const onFiles = (e) => {
    if (e.target.files?.length) addAttachments(e.target.files);
    e.target.value = '';
  };
  // Keeps the phone keyboard up while a button is pressed. React also sends presses from a window
  // opened by a button (Analyze photos) through here; its own fields must still take the caret.
  const keepFocus = (e) => { if (e.currentTarget.contains(e.target)) e.preventDefault(); };
  return (
    <div className="ask-bar__tools" hidden={!shown} onMouseDown={keepFocus}>
      {extra}
      {addAttachments && (
        <button type="button" className="ui-mic u-focus-ring" style={{ '--mic-size': '38px' }} hidden={resting} disabled={attaching}
          title={addLabel} aria-label={addLabel} onClick={() => fileInputRef.current?.click()}>
          <Plus size={22} aria-hidden />
        </button>
      )}
      <input ref={fileInputRef} type="file" accept={accept} multiple hidden onChange={onFiles} />
      <span className="ask-bar__mic" hidden={canSend}>{children}</span>
      {canSend && (
        <button type="button" className="ui-mic u-focus-ring" style={{ '--mic-size': '38px' }} disabled={busy}
          title={sendLabel} aria-label={sendLabel} onClick={onSend}>
          <ArrowUp size={20} aria-hidden />
        </button>
      )}
    </div>
  );
}
