// admin-ui-standard: v1
// Photos on a staff text: picking, shrinking, uploading and the row of small
// pictures under the box. One copy for every text message box.
import { useState } from "react";
import { holdReloadWhileSending } from "../../lib/reloadHolds";
import { MMS_TOTAL_BUDGET_BYTES, fitImagesToBudget, formatBytes } from "../../utils/imageCompression";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const MAX_PHOTOS = 10;
const LINK_LIFE_MS = 24 * 60 * 60 * 1000;

export const photoBytes = (attachments) => attachments.reduce((sum, a) => sum + (a.size || 0), 0);

// Upload keys contain their creation time; the attachment route signs URLs for 24 hours.
export const hasExpiredPhoto = (attachments) => attachments.some(({ key }) => {
  const uploadedAt = /^sms-attachments\/(\d+)-/.exec(key || "")?.[1];
  return uploadedAt && Number(uploadedAt) + LINK_LIFE_MS <= Date.now();
});

export const EXPIRED_PHOTO_TEXT = "An attachment has expired. Remove it and attach it again before sending.";

// What a send route takes: the uploaded photos without their on-screen previews.
export const photosToSend = (attachments) => (attachments.length ? attachments.map(({ previewUrl, ...a }) => a) : undefined);

async function postPhotos(files) {
  const fd = new FormData();
  for (const f of files) fd.append("attachments", f);
  const token = localStorage.getItem("waves_admin_token");
  const r = await fetch(`${API_BASE}/admin/communications/attach`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: fd,
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err.error || `Upload failed (${r.status})`);
  }
  return (await r.json()).attachments;
}

/**
 * attachments / setAttachments: the box's own draft keeps the photos.
 * report(null | { ok, text }): the box's result line.
 */
export function useTextPhotos({ attachments, setAttachments, report }) {
  const [uploading, setUploading] = useState(false);
  // Purely a label distinction — `uploading` gates the controls for the whole
  // compress-then-upload span. Downscaling several phone photos takes a beat,
  // and "Uploading…" while the network is still idle reads as a stall.
  const [compressing, setCompressing] = useState(false);

  const upload = async (fileList) => {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    const remaining = MAX_PHOTOS - attachments.length;
    if (remaining <= 0) {
      report({ ok: false, text: "A text holds up to 10 photos. Remove one to add another." });
      return;
    }
    report(null);
    const queue = files.slice(0, remaining);
    // Twilio rejects an MMS whose body + all media exceeds 5MB total, so the
    // per-file 5MB cap isn't enough once several images are attached. Rather
    // than refuse the batch, shrink it to fit: a batch that already fits
    // uploads untouched, and one that doesn't sheds the least quality that
    // gets it under budget. Compressing HERE — before the upload — means the
    // multer per-file cap, the attachment token's bound size, and the
    // send-time aggregate check all see the final bytes.
    const existingBytes = photoBytes(attachments);
    setUploading(true);
    setCompressing(true);
    try {
      const fit = await fitImagesToBudget(queue, { availableBytes: MMS_TOTAL_BUDGET_BYTES - existingBytes });
      if (!fit.ok) {
        // Report the whole tray, not just this selection, and name the target
        // we actually enforce — a 4.7MB uncompressible file is over our 4.5MB
        // safety budget while still under Twilio's 5MB ceiling.
        const total = `${fit.bestBytesIsFloor ? "at least " : ""}${formatBytes(existingBytes + fit.bestBytes)}`;
        report({
          ok: false,
          text: `Attachments would total ${total} even after compression, over the ${formatBytes(MMS_TOTAL_BUDGET_BYTES)} per-message budget. Remove an image and try again.`,
        });
        return;
      }
      setCompressing(false);
      const added = await postPhotos(fit.files);
      const withPreview = added.map((a, idx) => ({ ...a, previewUrl: URL.createObjectURL(fit.files[idx]) }));
      setAttachments((prev) => [...prev, ...withPreview]);
      if (files.length > queue.length) {
        report({ ok: false, text: `A text holds up to 10 photos. Not added: ${files.length - queue.length}.` });
      }
    } catch (e) {
      report({ ok: false, text: `Upload failed: ${e.message}` });
    } finally {
      setCompressing(false);
      setUploading(false);
    }
  };

  return {
    uploading,
    compressing,
    // Photos are compressed before their upload starts, so no save is open yet,
    // and the upload lands in the stored text draft even after a page move. Each
    // upload holds an out-of-date tab's reload until it settles
    // (lib/reloadHolds.js).
    addPhotos: (fileList) => holdReloadWhileSending("text-attachment", () => upload(fileList)),
    removePhoto: (idx) => setAttachments((prev) => {
      const next = [...prev];
      const [removed] = next.splice(idx, 1);
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return next;
    }),
  };
}

export function TextPhotoTray({ attachments, disabled = false, onRemove }) {
  if (!attachments.length) return null;
  return (
    <div className="flex gap-2 flex-wrap mt-2">
      {attachments.map((a, i) => (
        <div key={a.key || i} className="relative" style={{ width: 56, height: 56 }}>
          <img
            src={a.previewUrl || a.url}
            alt={a.fileName}
            className="object-cover rounded-sm border-hairline border-zinc-300"
            style={{ width: 56, height: 56 }}
          />
          <button
            type="button"
            onClick={() => onRemove(i)}
            disabled={disabled}
            aria-label={`Remove ${a.fileName}`}
            className="absolute -top-1.5 -right-1.5 flex items-center justify-center rounded-sm bg-zinc-900 text-white u-focus-ring"
            style={{ width: 28, height: 28, fontSize: 16, lineHeight: 1 }}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
