// admin-ui-standard: v1
import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { ActionFeedback } from "../ui";
import WavesQr, { makeWavesQr } from "../WavesQr";

const fullUrl = (url) => (/^https?:\/\//i.test(url) ? url : `https://${url}`);

// A link as a code for the customer to scan. The customer sees this screen: the link's name and the code only.
// getUrl makes the link when the screen opens (or returns the one already known). `branded`: the Google review code.
export default function LinkCode({ name, getUrl, branded = false }) {
  const [attempt, setAttempt] = useState(0);
  const [src, setSrc] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setSrc("");
    setError("");
    Promise.resolve()
      .then(getUrl)
      .then((url) => branded ? makeWavesQr(fullUrl(url)) : QRCode.toDataURL(fullUrl(url), { errorCorrectionLevel: "M", margin: 3, width: 560 }))
      .then((data) => { if (!cancelled) setSrc(data); })
      .catch((err) => { if (!cancelled) setError(err?.message || "The code could not be made."); });
    return () => { cancelled = true; };
    // One link per opening and per retry, never one per render.
  }, [attempt]);

  return (
    <div className="flex flex-col items-center gap-3 text-center">
      <h2 className="m-0 text-18 font-semibold text-zinc-900">{name}</h2>
      {src && branded && <WavesQr src={src} label={name} size={280} className="border-2 border-solid border-[var(--waves-gold)]" />}
      {src && !branded && <img src={src} alt={`QR code: ${name}`} width={280} height={280} className="w-full max-w-[280px] h-auto rounded-[14px] border border-zinc-200 bg-white" />}
      {src && <p className="m-0 text-ui-body text-ink-secondary">Scan with your phone's camera</p>}
      {!src && !error && <p role="status" className="m-0 py-12 text-ui-body text-ink-secondary">Making the code…</p>}
      {error && <ActionFeedback error onRetry={() => setAttempt((n) => n + 1)}>{error}</ActionFeedback>}
    </div>
  );
}
