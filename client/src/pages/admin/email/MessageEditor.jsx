// admin-ui-standard: v1
import { useRef, useState } from "react";
import AskBarTools from "../../../components/admin/AskBarTools";
import EmailQuickLinks from "../../../components/admin/EmailQuickLinks";
import DictationButton from "../../../components/tech/DictationButton";
import { WavesFace } from "../../../components/WavesIcons";
import { useAutoGrowTextarea } from "../../../hooks/useAutoGrowTextarea";
import useBoxInUse from "../../../hooks/useBoxInUse";
import { AttachButton, FileList } from "./EmailFiles";

// The box grows with its words up to here, then scrolls, so Send stays near.
const MAX_HEIGHT = 320;

// A sheet opened from the box (Quick Links) belongs to it; the dialog the box sits in does not.
function inOwnDialog(box, target) {
  const dialog = target.closest?.('[role="dialog"]');
  return Boolean(dialog && !dialog.contains(box));
}

// The text box a reply and a new email share, the same as the Messages box: only the Waves face
// at rest, and its buttons inside it once tapped or while it holds words, files or work (`working`).
// `control` is what labels the text area.
export default function MessageEditor({ active, busy, working, text, setText, placeholder, customerId, recipient, onInsertLink, tools, editor, replyId, ...control }) {
  // Dictated words land after a transcription: they join the text as it is then.
  const textRef = useRef(text);
  textRef.current = text;
  const boxRef = useRef(null), inputRef = useRef(null);
  const { open, stayOpen, onBlur } = useBoxInUse(boxRef, (target) => inOwnDialog(boxRef.current, target));
  const [hearing, setHearing] = useState(false);
  const inUse = open || hearing || Boolean(text) || Boolean(working) || editor.filesOf(replyId).length > 0 || editor.uploadsOf(replyId).length > 0;
  useAutoGrowTextarea(inputRef, text, MAX_HEIGHT);
  return <div data-own-mic="true" className="space-y-3">
    <div ref={boxRef} className={`ask-bar ui-talk-composer${inUse ? " ask-bar--active" : ""}`} onFocus={stayOpen} onBlur={onBlur}>
      <div className="ask-bar__line">
        <WavesFace className="ask-bar__face" />
        <textarea ref={inputRef} rows={inUse ? 5 : 1} {...control} value={text} className="ask-bar__input"
          placeholder={inUse ? placeholder : undefined} onChange={(event) => setText(event.target.value)} />
      </div>
      <AskBarTools shown={inUse} extra={<>
        {tools}
        <EmailQuickLinks active={active} recipient={recipient} disabled={busy} onInsert={onInsertLink} />
        <AttachButton editor={editor} replyId={replyId} disabled={busy} />
      </>}>
        <DictationButton title="Talk to text" size={38} disabled={busy || !active} dictationContext={{ customerId }} onActiveChange={setHearing}
          onAppend={(words) => setText(`${textRef.current}${/\S$/.test(textRef.current) ? " " : ""}${words}`)} />
      </AskBarTools>
    </div>
    <FileList editor={editor} replyId={replyId} disabled={busy} />
  </div>;
}
