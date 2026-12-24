// admin-ui-standard: v1
import { useRef, useState } from "react";
import AskBarTools from "../../../components/admin/AskBarTools";
import EmailQuickLinks from "../../../components/admin/EmailQuickLinks";
import { inOwnDialog } from "../../../components/admin/SmsDictationAssist";
import DictationButton from "../../../components/tech/DictationButton";
import { Textarea } from "../../../components/ui/Textarea";
import { WavesFace } from "../../../components/WavesIcons";
import { useAutoGrowTextarea } from "../../../hooks/useAutoGrowTextarea";
import useBoxInUse from "../../../hooks/useBoxInUse";
import { FileList } from "./EmailFiles";

// An email runs longer than a text: the box grows to here, then scrolls.
const EMAIL_BOX_MAX_HEIGHT = 360;

// The box a reply and a new email are written in, the look of Messages: only the Waves face at rest.
// Its buttons show once it is tapped, and never before, even over words already in it (owner 2026-12-24).
// Anything else passed goes to the text area (its id or accessible name); `tools` come first in the buttons.
export default function MessageEditor({ active, busy, text, setText, customerId, recipient, onInsertLink, tools, editor, replyId = null, placeholder, ...field }) {
  // Dictated words land after a transcription: they join the text as it is then.
  const textRef = useRef(text);
  textRef.current = text;
  const boxRef = useRef(null), inputRef = useRef(null);
  const [hearing, setHearing] = useState(false);
  const { open, stayOpen, onBlur } = useBoxInUse(boxRef, (target) => inOwnDialog(boxRef.current, target));
  const inUse = open || hearing;
  useAutoGrowTextarea(inputRef, text, EMAIL_BOX_MAX_HEIGHT);
  return <div data-own-mic="true" className="space-y-3">
    <div ref={boxRef} className={`ask-bar ui-talk-composer ui-talk-composer--email${inUse || text.trim() ? " ask-bar--active" : ""}${hearing ? " ui-talk-composer--hearing" : ""}`} onFocus={stayOpen} onBlur={onBlur}>
      <div className="ask-bar__line">
        <WavesFace className="ask-bar__face" />
        <Textarea {...field} ref={inputRef} rows={1} value={text} onChange={(event) => setText(event.target.value)}
          placeholder={inUse ? placeholder : undefined} className="ask-bar__input" />
      </div>
      <AskBarTools shown={inUse} attaching={busy} accept={undefined} addLabel="Attach"
        addAttachments={(picked) => editor.attachFiles(replyId, [...picked])}
        extra={<>{tools}<EmailQuickLinks active={active} recipient={recipient} disabled={busy} onInsert={onInsertLink} /></>}>
        <DictationButton title="Talk to text" size={38} disabled={busy || !active} dictationContext={{ customerId }} onActiveChange={setHearing}
          onAppend={(words) => setText(`${textRef.current}${/\S$/.test(textRef.current) ? " " : ""}${words}`)} />
      </AskBarTools>
    </div>
    <FileList editor={editor} replyId={replyId} disabled={busy} />
  </div>;
}
