// admin-ui-standard: v1
// An email is written for a light page, so its frame stays light in both themes.
function buildSandboxedEmailHtml(html) {
  return `<!doctype html>
<html><head><base target="_blank"><meta charset="utf-8"><style>
:root { color-scheme: light; }
body { margin: 0; padding: 12px; background: Canvas; color: CanvasText; font: 14px/1.6 Roboto, system-ui, sans-serif; overflow-wrap: anywhere; }
img { max-width: 100%; height: auto; } table { max-width: 100%; }
</style></head><body>${html || ""}</body></html>`;
}

// The sandbox keeps the page from measuring the email, so its height is an
// estimate from the text: a short note gets a short frame, and pictures or
// tables get most of the screen. A longer email scrolls inside its frame.
function frameHeight(html, text) {
  if (/<(img|table)\b/i.test(html)) return "70vh";
  const plain = text || html.replace(/<(br|\/p|\/div|\/li)\b/gi, "\n<$1").replace(/<[^>]*>/g, "");
  const lines = plain.trim().split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 45)), 0);
  return `clamp(96px, ${lines * 23 + 32}px, 70vh)`;
}

export default function EmailBody({ html, text, title = "Email body", height }) {
  if (html) return <iframe title={title} sandbox="allow-popups allow-popups-to-escape-sandbox"
    srcDoc={buildSandboxedEmailHtml(html)} style={{ colorScheme: "light", backgroundColor: "Canvas", height: height || frameHeight(html, text) }}
    className="w-full rounded-md border-hairline border-zinc-200" />;
  return <div className="whitespace-pre-wrap break-words text-ui-body text-ink-primary">{text || ""}</div>;
}
