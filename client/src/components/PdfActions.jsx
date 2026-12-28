// admin-ui-standard: v1
// Open, Download and Share for a staff PDF: the mixing sheet, an SOP and a staff document use the same three.
import { useRef, useState } from "react";
import { adminFetch } from "../lib/adminFetch";
import { savePdfBlob } from "../lib/savePdfBlob";
import { canSaveNative, isNativeApp } from "../native/nativeFile";
import ActionSlider from "./admin/ActionSlider";
import PdfViewer from "./PdfViewer";
import { ActionFeedback } from "./ui";

/** A PDF the server makes at `path` (no /api), named as the server names it. */
export async function fetchPdf(path) {
  const res = await adminFetch(path);
  const filename = res.headers.get("Content-Disposition")?.match(/filename="([^"]+\.pdf)"/i)?.[1];
  if (!res.ok || !filename || !res.headers.get("Content-Type")?.startsWith("application/pdf")) throw new Error();
  return { blob: await res.blob(), filename };
}

const fileOf = ({ blob, filename }) => new File([blob], filename, { type: "application/pdf" });

// The app shares through the phone's own sheet. A browser that cannot share a file gets no Share button.
export function canSharePdf() {
  if (isNativeApp()) return canSaveNative();
  try { return navigator.canShare?.({ files: [fileOf({ blob: new Blob(), filename: "a.pdf" })] }) === true; } catch { return false; }
}

/** Opens the phone's or computer's share sheet. True once it was offered, false when the browser wants a fresh tap for it. */
export async function sharePdf(pdf) {
  if (isNativeApp()) { await savePdfBlob(pdf.blob, pdf.filename); return true; }
  try {
    await navigator.share({ files: [fileOf(pdf)], title: pdf.filename });
  } catch (error) {
    if (error.name === "NotAllowedError") return false;
    if (error.name !== "AbortError") throw error;
  }
  return true;
}

const FAILED = { open: "Could not open this file. Try again.", download: "Could not download this file. Try again.", share: "Could not share this file. Try again." };

// What the server said, as staff documents pass on. A browser's own error words help nobody.
const sayable = (error) => error.name === "Error" && error.message;

/** `getPdf` answers { blob, filename }. `more` are the page's own buttons after these. `onMessage` tells the page too, for a file that
 *  fails after its pop-up closes. */
export default function PdfActions({ title, getPdf, disabled, more = [], className, onMessage }) {
  const [busy, setBusy] = useState(null);
  const [message, setMessage] = useState(null);
  const [opened, setOpened] = useState(null);
  // Made, but the browser wanted another tap before it would share.
  const waiting = useRef(null);
  const say = (error, text = "") => { setMessage(text && { error, text }); onMessage?.(error ? text : ""); };

  const steps = {
    open: async () => setOpened(await getPdf()),
    download: async () => { const { blob, filename } = await getPdf(); await savePdfBlob(blob, filename); },
    share: async () => {
      const pdf = waiting.current || await getPdf();
      waiting.current = await sharePdf(pdf) ? null : pdf;
      if (waiting.current) say(false, "Ready. Tap Share again.");
    },
  };
  const run = (key) => async () => {
    setBusy(key); say(false);
    try { await steps[key](); } catch (error) { say(true, sayable(error) || FAILED[key]); } finally { setBusy(null); }
  };
  const button = (key, label) => ({ key, label: busy === key ? "Loading" : label, "aria-label": label, disabled: disabled || Boolean(busy), onClick: run(key) });

  return (
    <div className={className}>
      <ActionSlider label="Document" actions={[button("open", "Open"), button("download", "Download"), canSharePdf() && button("share", "Share"), ...more]} />
      {message && <ActionFeedback error={message.error} className="mt-2">{message.text}</ActionFeedback>}
      {opened && <PdfViewer title={title} pdf={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}
