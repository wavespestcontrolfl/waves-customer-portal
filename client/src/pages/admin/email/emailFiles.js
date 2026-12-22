// Files on a draft. Each uploads as soon as it is picked, and the draft then holds only
// { id, name, size }, so a reload or a scheduled send keeps it. Uploads live on the shared
// draft session: leaving the screen does not lose one.
import { setEmailUploads } from "../../../lib/emailDrafts";
import { adminFetch } from "./emailApi";

const MAX_BYTES = 18 * 1024 * 1024;
const MAX_FILES = 20;

export const fileSize = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
const slotOf = (replyId) => (replyId ? `reply:${replyId}` : "compose");
// Still uploading, or refused and not yet dismissed ({ error }).
export const uploadsIn = (session, slot) => session.uploads[slot] || [];

export function dropUploads(session, slot) {
  uploadsIn(session, slot).forEach((entry) => entry.controller?.abort());
  if (uploadsIn(session, slot).length) setEmailUploads(session, slot, []);
}

function overLimit(files) {
  if (files.length > MAX_FILES) return `An email can carry up to ${MAX_FILES} files.`;
  return files.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES ? "Attachments can add up to 18 MB at most." : null;
}

async function uploadFile(file, signal) {
  const body = new FormData();
  body.append("file", file, file.name);
  const response = await adminFetch("/api/admin/email/files", { method: "POST", body, signal, skipContentType: true }).catch(() => null);
  const result = await response?.json().catch(() => null);
  return result?.file?.id ? { file: result.file } : { error: result?.error || "Check your connection and try again." };
}

export default function emailFiles(session, { setReplyDraft, setComposeForm }) {
  const filesOf = (replyId) => (replyId ? session.drafts.copies[replyId] : session.drafts.compose)?.files || [];
  const hold = (replyId, list) => {
    const files = list.length ? list : undefined;
    if (replyId) setReplyDraft(replyId, session.drafts.replies[replyId] || "", { ...session.drafts.copies[replyId], files });
    else setComposeForm((form) => ({ ...form, files }));
  };
  const attachFiles = async (replyId, picked) => {
    const slot = slotOf(replyId), waiting = uploadsIn(session, slot);
    const error = overLimit([...filesOf(replyId), ...waiting.filter((entry) => !entry.error), ...picked]);
    if (error) {
      setEmailUploads(session, slot, [...waiting, { key: crypto.randomUUID(), name: picked.length > 1 ? `${picked.length} files` : picked[0].name, error }]);
      return;
    }
    const entries = picked.map((file) => ({ key: crypto.randomUUID(), name: file.name, size: file.size, file, controller: new AbortController() }));
    setEmailUploads(session, slot, [...waiting, ...entries]);
    // One at a time, so they stay in the order picked.
    for (const entry of entries) {
      const present = () => uploadsIn(session, slot).includes(entry);
      if (!present()) continue;
      const result = await uploadFile(entry.file, entry.controller.signal);
      // Removed, or the draft discarded or sent, while it uploaded.
      if (!present()) continue;
      setEmailUploads(session, slot, uploadsIn(session, slot).flatMap((other) => {
        if (other !== entry) return [other];
        return result.error ? [{ key: entry.key, name: entry.name, error: result.error }] : [];
      }));
      if (result.file) hold(replyId, [...filesOf(replyId), result.file]);
    }
  };
  return {
    filesOf,
    attachFiles,
    uploadsOf: (replyId) => uploadsIn(session, slotOf(replyId)),
    removeFile: (replyId, id) => hold(replyId, filesOf(replyId).filter((file) => file.id !== id)),
    removeUpload: (replyId, entry) => {
      entry.controller?.abort();
      setEmailUploads(session, slotOf(replyId), uploadsIn(session, slotOf(replyId)).filter((other) => other !== entry));
    },
  };
}
