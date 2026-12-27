// Platform and status names as staff say them, never the stored key.
const PLATFORMS = { gbp: "Google Business", linkedin: "LinkedIn", twitter: "X (Twitter)", tiktok: "TikTok", youtube: "YouTube", all: "All platforms" };

const words = (key) => {
  const text = String(key || "").replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export const platformLabel = (key, overrides = {}) => overrides[key] || PLATFORMS[key] || words(key);
