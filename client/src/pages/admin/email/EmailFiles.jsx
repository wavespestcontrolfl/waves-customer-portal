// admin-ui-standard: v1
import { useRef } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "../../../components/ui/Button";
import BoxButton from "./BoxButton";
import { fileSize } from "./fileUploads";

export function AttachButton({ editor, replyId = null, disabled }) {
  const inputRef = useRef(null);
  const attach = (event) => {
    const picked = [...event.target.files];
    // The same file can be picked again after it is removed.
    event.target.value = "";
    if (picked.length) editor.attachFiles(replyId, picked);
  };
  return <>
    <BoxButton label="Attach" icon={Plus} disabled={disabled} onClick={() => inputRef.current.click()} />
    <input ref={inputRef} type="file" multiple hidden aria-label="Files to attach" onChange={attach} />
  </>;
}

function FileRow({ name, detail, error, disabled, onRemove }) {
  return <li className="flex min-h-11 items-center justify-between gap-2 rounded-md bg-zinc-50 pl-3">
    <span role={error ? "alert" : undefined} className={error ? "min-w-0 break-words py-2 text-alert-fg" : "min-w-0 break-words py-2"}>
      {error ? `Not attached: ${name}. ${error}` : <>{name} <span className="u-nums text-ink-secondary">{detail}</span></>}
    </span>
    <Button variant="ghost" className="min-w-11 shrink-0 px-2" disabled={disabled} onClick={onRemove} aria-label={`Remove ${name}`}><X size={20} aria-hidden /></Button>
  </li>;
}

// The files a reply or a new email will carry. Sending waits while one uploads, and until a
// refused one is dismissed, so an email never goes out without a file its writer picked.
export function FileList({ editor, replyId = null, disabled }) {
  const files = editor.filesOf(replyId), uploads = editor.uploadsOf(replyId);
  if (!files.length && !uploads.length) return null;
  return <ul aria-label="Attached files" className="m-0 list-none space-y-2 p-0">
    {files.map((file) => <FileRow key={file.id} name={file.name} detail={`(${fileSize(file.size)}${file.was ? `, was ${fileSize(file.was)}` : ""})`} disabled={disabled} onRemove={() => editor.removeFile(replyId, file.id)} />)}
    {uploads.map((entry) => <FileRow key={entry.key} name={entry.name} detail={entry.video ? "Making the video smaller…" : "Attaching…"} error={entry.error} disabled={disabled} onRemove={() => editor.removeUpload(replyId, entry)} />)}
  </ul>;
}
