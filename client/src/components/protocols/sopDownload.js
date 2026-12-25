import { useState } from "react";
import { adminFetch } from "../../lib/adminFetch";

export const DOWNLOAD_ERROR = "Could not download this file. Try again.";

export async function downloadSopPdf(path) {
  const res = await adminFetch(path);
  const filename = res.headers.get("Content-Disposition")?.match(/filename="([^"]+\.pdf)"/i)?.[1];
  if (!res.ok || !filename || !res.headers.get("Content-Type")?.startsWith("application/pdf")) throw new Error();
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// pdfUrl as the server states it, /api prefix included. `onMessage` tells the page too, for a download that fails after its pop-up closes.
export function useSopDownload(onMessage) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const say = (text) => { setMessage(text); onMessage?.(text); };
  const download = async (pdfUrl) => {
    setSaving(true); say("");
    try { await downloadSopPdf(pdfUrl.replace(/^\/api/, "")); }
    catch { say(DOWNLOAD_ERROR); }
    finally { setSaving(false); }
  };
  return { saving, message, download };
}
