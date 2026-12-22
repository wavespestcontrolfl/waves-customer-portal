// Text that arrives HTML-escaped (a Gmail snippet: "Netflix&#39;s") as plain text. Every "<" is escaped
// first, so the parser never sees markup; render the result as text only.
export function decodeHtmlEntities(value) {
  const text = String(value ?? "");
  if (!text.includes("&")) return text;
  const box = document.createElement("textarea");
  box.innerHTML = text.replace(/</g, "&lt;");
  return box.value;
}
