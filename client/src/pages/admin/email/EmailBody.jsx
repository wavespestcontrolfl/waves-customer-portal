// admin-ui-standard: v1
import { useLayoutEffect, useMemo, useRef, useState } from "react";

const MAX_HEIGHT = 30000;

// Runs inside the frame. It shrinks an email that is wider than the frame, then
// reports the height, again whenever a late picture or a turned phone changes it.
// An email sized to its own window would grow for ever, so the reports are capped.
const FIT_SCRIPT = `(() => {
  const root = document.documentElement;
  let width = 0, sent = 0, left = 60;
  const report = () => {
    const height = Math.ceil(root.offsetHeight);
    if (!innerWidth || !height || height === sent || left-- <= 0) return;
    sent = height;
    parent.postMessage({ emailHeight: height }, "*");
  };
  const fit = () => {
    if (!innerWidth || !document.body) return;
    width = innerWidth;
    document.body.style.zoom = 1;
    const wide = root.scrollWidth;
    if (wide > width + 1) document.body.style.zoom = Math.max(0.5, width / wide);
    report();
  };
  addEventListener("DOMContentLoaded", () => { fit(); new ResizeObserver(report).observe(root); });
  addEventListener("load", fit, true);
  addEventListener("resize", () => { if (innerWidth !== width) { left = 60; fit(); } });
})();`;

// The email is a stranger's HTML. Its frame has no access to the portal (the sandbox
// gives it an origin of its own), and the policy runs only the script with this nonce,
// so nothing the email brings can run. An email is written for a light page, so the
// frame stays light in both themes.
function buildSandboxedEmailHtml(html) {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="script-src 'nonce-${nonce}'; object-src 'none'; frame-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'">
<script nonce="${nonce}">${FIT_SCRIPT}</script><base target="_blank"><style>
:root { color-scheme: light; }
html, body { height: auto !important; min-height: 0 !important; }
body { display: flow-root; margin: 0; padding: 12px; background: Canvas; color: CanvasText; font: 14px/1.6 Roboto, system-ui, sans-serif; overflow-wrap: break-word; }
img { max-width: 100%; height: auto; } table { max-width: 100%; }
</style></head><body>${html || ""}</body></html>`;
}

// The height until the frame reports its own: a short note starts short.
function estimatedHeight(html, text) {
  if (/<(img|table)\b/i.test(html)) return "70vh";
  const plain = text || html.replace(/<(br|\/p|\/div|\/li)\b/gi, "\n<$1").replace(/<[^>]*>/g, "");
  const lines = plain.trim().split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 45)), 0);
  return `clamp(96px, ${lines * 23 + 32}px, 70vh)`;
}

// The frame is as tall as the email, so the page is the only thing that scrolls.
function EmailFrame({ html, text, title }) {
  const frameRef = useRef(null);
  const [height, setHeight] = useState(null);
  const srcDoc = useMemo(() => buildSandboxedEmailHtml(html), [html]);
  useLayoutEffect(() => {
    const onMessage = (event) => {
      const reported = event.data?.emailHeight;
      if (event.source !== frameRef.current?.contentWindow || !Number.isFinite(reported) || reported <= 0) return;
      setHeight(Math.min(reported, MAX_HEIGHT));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  // The frame's own 12px padding hangs outside the column, so its text lines up with the page.
  // New contents (pictures arriving) get a new frame: one that reloads can measure itself as empty.
  return <iframe key={srcDoc} ref={frameRef} title={title} sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" srcDoc={srcDoc}
    style={{ colorScheme: "light", backgroundColor: "Canvas", height: height ? `${height}px` : estimatedHeight(html, text) }}
    className="-mx-3 block w-[calc(100%+24px)] max-w-none rounded-md border-0" />;
}

export default function EmailBody({ html, text, title = "Email body" }) {
  if (html) return <EmailFrame html={html} text={text} title={title} />;
  return <div className="whitespace-pre-wrap break-words text-ui-body text-ink-primary">{text || ""}</div>;
}
