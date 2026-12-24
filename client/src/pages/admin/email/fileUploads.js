// Files on a draft. Each uploads as soon as it is picked, and the draft then holds only
// { id, name, size }, so a reload or a scheduled send keeps it. Uploads live on the shared
// draft session: leaving the screen does not lose one.
import { setEmailUploads } from "../../../lib/emailDrafts";
import { encodeJpegFile, shrinkServicePhotoFile } from "../../../utils/imageCompression";
import { adminFetch } from "./emailApi";

const MAX_BYTES = 18 * 1024 * 1024;
const MAX_FILES = 20;
// A video over 2 MB is made smaller by the server. It goes up in parts, because the hosting refuses a big upload.
const isBigVideo = (file) => file.size > 2 * 1024 * 1024 && /\.(mp4|mov|m4v|3gp)$/i.test(file.name);
const PART_BYTES = 16 * 1024 * 1024;
const MAX_PARTS = 20;
const OVER_LIMIT = { error: "Attachments can add up to 18 MB at most." };
// Fills any screen and keeps a photographed page readable, in well under half of a phone photo's size.
const PHOTO = { maxEdge: 2048, quality: 0.82 };

export const fileSize = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
const slotOf = (replyId) => (replyId ? `reply:${replyId}` : "compose");
// Still uploading, or refused and not yet dismissed ({ error }).
export const uploadsIn = (session, slot) => session.uploads[slot] || [];

export function dropUploads(session, slot) {
  uploadsIn(session, slot).forEach((entry) => entry.controller?.abort());
  if (uploadsIn(session, slot).length) setEmailUploads(session, slot, []);
}

// A big photo, made smaller on this device. Anything else, or a photo this browser cannot open, stays as it is.
// An iPhone's HEIC photo becomes a JPEG, which every recipient can open.
async function smaller(file) {
  const shrink = /^image\/hei[cf]$/i.test(file.type) ? encodeJpegFile : shrinkServicePhotoFile;
  return (await shrink(file, PHOTO).catch(() => null)) || file;
}

async function stored(request) {
  const response = await request.catch(() => null);
  const result = await response?.json().catch(() => null);
  return result?.file?.id ? { file: result.file } : { error: result?.error || "Check your connection and try again." };
}

function uploadFile(file, name, signal) {
  const body = new FormData();
  body.append("file", file, name);
  return stored(adminFetch("/api/admin/email/files", { method: "POST", body, signal, skipContentType: true }));
}

async function uploadVideo(file, room, signal) {
  if (file.size > PART_BYTES * MAX_PARTS) return { error: `A video can be up to ${fileSize(PART_BYTES * MAX_PARTS)}. Trim it and attach it again.` };
  // Too little for any video, so it is not uploaded first.
  if (room < 1024 * 1024) return OVER_LIMIT;
  const parts = [];
  for (let start = 0; start < file.size; start += PART_BYTES) {
    const part = await uploadFile(file.slice(start, start + PART_BYTES, file.type), file.name, signal);
    if (part.error) return part;
    parts.push(part.file.id);
  }
  return stored(adminFetch("/api/admin/email/files/video", { method: "POST", body: JSON.stringify({ parts, name: file.name, room }), signal }));
}

function send(entry, file, room) {
  if (entry.video) return uploadVideo(file, room, entry.controller.signal);
  return file.size > room ? OVER_LIMIT : uploadFile(file, file.name, entry.controller.signal);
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
    if (filesOf(replyId).length + waiting.filter((entry) => !entry.error).length + picked.length > MAX_FILES) {
      const error = `An email can carry up to ${MAX_FILES} files.`;
      setEmailUploads(session, slot, [...waiting, { key: crypto.randomUUID(), name: picked.length > 1 ? `${picked.length} files` : picked[0].name, error }]);
      return;
    }
    const entries = picked.map((file) => ({ key: crypto.randomUUID(), name: file.name, file, video: isBigVideo(file), controller: new AbortController() }));
    setEmailUploads(session, slot, [...waiting, ...entries]);
    const uploading = uploadInTurn(replyId, entries, waiting);
    entries.forEach((entry) => { entry.done = uploading; });
    await uploading;
  };
  // One at a time, after any picked earlier: they stay in order, and each one's room counts every file before it.
  const uploadInTurn = async (replyId, entries, earlier) => {
    const slot = slotOf(replyId);
    await Promise.allSettled(earlier.map(({ done }) => done));
    for (const entry of entries) {
      const present = () => uploadsIn(session, slot).includes(entry);
      if (!present()) continue;
      const file = await smaller(entry.file);
      if (!present()) continue;
      const room = MAX_BYTES - filesOf(replyId).reduce((sum, { size }) => sum + size, 0);
      const result = await send(entry, file, room);
      // Removed, or the draft discarded or sent, while it uploaded.
      if (!present()) continue;
      setEmailUploads(session, slot, uploadsIn(session, slot).flatMap((other) => {
        if (other !== entry) return [other];
        return result.error ? [{ key: entry.key, name: entry.name, error: result.error }] : [];
      }));
      if (result.file) hold(replyId, [...filesOf(replyId), { ...result.file, ...(result.file.size < entry.file.size && { was: entry.file.size }) }]);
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
