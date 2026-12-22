// admin-ui-standard: v1
import { useRef } from 'react';
import { ArrowUp, Plus } from 'lucide-react';

// The yellow buttons inside the Waves AI box and the Schedule search: a plus for
// photos and the mic (`children`), shown only while the box is in use. The plus
// opens the device's own picker, which offers the camera on a phone. With
// `onSend`, the mic gives way to a send arrow once there is text. The mic is
// hidden, not removed: words can land while it still records.
export default function AskBarTools({ shown, hasText, busy, attaching, addAttachments, onSend, children }) {
  const fileInputRef = useRef(null);
  const canSend = Boolean(onSend && hasText);
  const onFiles = (e) => {
    if (e.target.files?.length) addAttachments(e.target.files);
    e.target.value = '';
  };
  // Keeps the phone keyboard up while a button is pressed.
  const keepFocus = (e) => e.preventDefault();
  return (
    <div className="ask-bar__tools" hidden={!shown} onMouseDown={keepFocus}>
      <button type="button" className="ui-mic u-focus-ring" style={{ '--mic-size': '38px' }} disabled={attaching}
        title="Add a photo" aria-label="Add a photo" onClick={() => fileInputRef.current?.click()}>
        <Plus size={22} aria-hidden />
      </button>
      <input ref={fileInputRef} type="file" accept="image/*" multiple hidden onChange={onFiles} />
      <span className="ask-bar__mic" hidden={canSend}>{children}</span>
      {canSend && (
        <button type="button" className="ui-mic u-focus-ring" style={{ '--mic-size': '38px' }} disabled={busy}
          title="Ask" aria-label="Ask" onClick={onSend}>
          <ArrowUp size={20} aria-hidden />
        </button>
      )}
    </div>
  );
}
