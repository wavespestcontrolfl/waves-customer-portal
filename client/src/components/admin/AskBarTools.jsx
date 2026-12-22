// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { ArrowUp, Camera, Image, Plus } from "lucide-react";

// The yellow buttons of every Waves AI box: a plus for photos, and Talk until there is
// something to send. The mic is hidden, not removed: words can land while it
// still records. On a phone or tablet the plus offers the camera or the photo
// library, in a row inside the box; a computer goes straight to its files.
export default function AskBarTools({ open, shown, hasText, busy, attaching, addAttachments, onSend, children }) {
  const fileInputRef = useRef(null);
  const cameraInputRef = useRef(null);
  const [choosing, setChoosing] = useState(false);
  useEffect(() => { if (!open) setChoosing(false); }, [open]);
  const pick = (inputRef) => { setChoosing(false); inputRef.current?.click(); };
  const onPlus = () => (window.matchMedia?.("(pointer: fine)").matches ? pick(fileInputRef) : setChoosing(!choosing));
  const onFiles = (e) => { addAttachments(e.target.files); e.target.value = ""; };
  // Keeps the phone keyboard up while a button is pressed.
  const keepFocus = (e) => e.preventDefault();
  return <>
    <div className="ask-bar__tools" hidden={!shown} onMouseDown={keepFocus}>
      <button type="button" className="ui-mic u-focus-ring" style={{ "--mic-size": "38px" }} disabled={attaching}
        title="Add a photo" aria-label="Add a photo" aria-expanded={choosing} onClick={onPlus}>
        <Plus size={22} aria-hidden />
      </button>
      <input ref={fileInputRef} type="file" accept="image/*" multiple hidden onChange={onFiles} />
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" hidden onChange={onFiles} />
      <span className="ask-bar__mic" hidden={hasText}>{children}</span>
      {hasText && (
        <button type="button" className="ui-mic u-focus-ring" style={{ "--mic-size": "38px" }} disabled={busy}
          title="Ask" aria-label="Ask" onClick={onSend}>
          <ArrowUp size={20} aria-hidden />
        </button>
      )}
    </div>
    {choosing && (
      <div className="ask-bar__pick" role="group" aria-label="Add a photo" onMouseDown={keepFocus}>
        <button type="button" className="ask-bar__quiet u-focus-ring" onClick={() => pick(cameraInputRef)}><Camera size={20} aria-hidden />Take photo</button>
        <button type="button" className="ask-bar__quiet u-focus-ring" onClick={() => pick(fileInputRef)}><Image size={20} aria-hidden />Photo library</button>
      </div>
    )}
  </>;
}
