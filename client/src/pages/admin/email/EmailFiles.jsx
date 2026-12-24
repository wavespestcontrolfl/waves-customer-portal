// admin-ui-standard: v1
import { X } from "lucide-react";
import { Button } from "../../../components/ui/Button";
import { fileSize } from "./fileUploads";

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
