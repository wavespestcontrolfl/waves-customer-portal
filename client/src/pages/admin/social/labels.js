// Platform and status names as staff say them, never the stored key.
const PLATFORMS = { gbp: "Google Business", linkedin: "LinkedIn", twitter: "X (Twitter)", tiktok: "TikTok", youtube: "YouTube", all: "All platforms" };

export const words = (key) => {
  const text = String(key || "").replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export const platformLabel = (key, overrides = {}) => overrides[key] || PLATFORMS[key] || words(key);

// The server refuses other schemes when a link is stored. Checked again here
// so an old or edited row can never render a javascript: or data: link.
export function safeHttpHref(url) {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol) ? url : null;
  } catch {
    return null;
  }
}
