import { useCallback, useRef, useState } from "react";
import { filesToImageParts, MAX_ATTACHMENTS } from "../utils/ibImages";

// What to tell the operator about picked files that did not attach; null
// when every file attached.
function attachmentProblem(failed, skipped) {
  const notes = [];
  if (failed.length === 1) {
    notes.push(`${failed[0]} could not be attached because it is not a readable image. Attach a JPG or PNG, or a screenshot of it.`);
  } else if (failed.length) {
    notes.push(`${failed.length} files could not be attached because they are not readable images. Attach JPGs or PNGs, or screenshots of them.`);
  }
  if (skipped) {
    notes.push(`A question can carry ${MAX_ATTACHMENTS} photos; ${skipped} ${skipped === 1 ? "was" : "were"} not added.`);
  }
  return notes.length ? notes.join(" ") : null;
}

// The photos waiting in the Waves AI box. A reset while a photo still converts
// drops that photo when it lands. The ref answers "still converting?" inside a
// tap, before React has drawn the new state.
export default function useAskAttachments() {
  const [attachments, setAttachments] = useState([]);
  const [attachmentsLoading, setAttachmentsLoading] = useState(false);
  // Why picked files did not attach (unreadable, or past the photo limit).
  const [attachmentNotice, setAttachmentNotice] = useState(null);
  const attachmentConversionRef = useRef(0);
  const attachmentsLoadingRef = useRef(false);

  const setAttachmentBusy = useCallback((busy) => {
    attachmentsLoadingRef.current = busy;
    setAttachmentsLoading(busy);
  }, []);

  const resetAttachments = useCallback(() => {
    attachmentConversionRef.current += 1;
    setAttachments([]);
    setAttachmentNotice(null);
    setAttachmentBusy(false);
  }, [setAttachmentBusy]);

  const addAttachments = useCallback(
    async (files) => {
      const conversionId = attachmentConversionRef.current + 1;
      attachmentConversionRef.current = conversionId;
      setAttachmentBusy(true);
      setAttachmentNotice(null);
      try {
        const { parts, failed, skipped } = await filesToImageParts(files, attachments.length);
        if (attachmentConversionRef.current === conversionId) {
          if (parts.length) setAttachments((prev) => [...prev, ...parts].slice(0, MAX_ATTACHMENTS));
          setAttachmentNotice(attachmentProblem(failed, skipped));
        }
      } finally {
        if (attachmentConversionRef.current === conversionId) {
          setAttachmentBusy(false);
        }
      }
    },
    [attachments.length, setAttachmentBusy],
  );

  const removeAttachment = useCallback((index) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  }, []);

  return { attachments, attachmentsLoading, attachmentsLoadingRef, attachmentNotice, addAttachments, removeAttachment, resetAttachments };
}
