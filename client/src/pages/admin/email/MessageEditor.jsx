// admin-ui-standard: v1
import { useRef } from "react";
import EmailQuickLinks from "../../../components/admin/EmailQuickLinks";
import DictationButton from "../../../components/tech/DictationButton";
import { AttachButton, FileList } from "./EmailFiles";

// The mic, tools, text box and attached files that a reply and a new email share. `children` is
// the text box; the mic stays close to it so its talk bar can cover it.
export default function MessageEditor({ active, busy, text, setText, customerId, recipient, onInsertLink, tools, editor, replyId, children }) {
  // Dictated words land after a transcription: they join the text as it is then.
  const textRef = useRef(text);
  textRef.current = text;
  return <div data-own-mic="true" className="space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      <DictationButton title="Talk to text" size={48} disabled={busy || !active} dictationContext={{ customerId }}
        onAppend={(words) => setText(`${textRef.current}${/\S$/.test(textRef.current) ? " " : ""}${words}`)} />
      {tools}
      <EmailQuickLinks active={active} recipient={recipient} disabled={busy} onInsert={onInsertLink} />
      <AttachButton editor={editor} replyId={replyId} disabled={busy} />
    </div>
    {children}
    <FileList editor={editor} replyId={replyId} disabled={busy} />
  </div>;
}
