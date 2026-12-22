export const CATEGORIES = [
  "operations",
  "pricing",
  "agronomics",
  "equipment",
  "apis",
  "sops",
  "pest-ecology",
  "customer-lifecycle",
  "chemicals",
  "scheduling",
  "credentials",
  "integrations",
  "protocols",
  "general",
];

// The Articles collections, as the header's second row names them.
export const ARTICLE_VIEWS = [
  { key: "written", label: "Written" },
  { key: "lawn-archive", label: "Lawn notes" },
  { key: "ops-rules", label: "Ops rules" },
  { key: "research", label: "Research" },
];

const SPECIAL_LABELS = { sops: "SOPs", apis: "APIs", kb: "Articles" };
// A stored key as plain words: "pest-ecology" reads "Pest ecology", "very_high" reads "Very high".
// Asked on every way out of a form someone typed in, through the shared confirm: confirm(...LEAVE_UNSAVED).
export const LEAVE_UNSAVED = ["Leave without saving your changes?", { confirmLabel: "Discard changes", cancelLabel: "Keep editing" }];

export function plainLabel(value) {
  const key = String(value || "");
  const words = key.replace(/[-_]+/g, " ").trim();
  return SPECIAL_LABELS[key] || words.charAt(0).toUpperCase() + words.slice(1);
}
export const confidenceLabel = (value) => (value === "unverified" ? "Unverified" : `${plainLabel(value)} confidence`);

export function parseArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Article text in this section's colours (the shared Markdown reader also serves other pages).
export const ADMIN_ARTICLE_THEME = {
  "--safe-md-navy": "var(--waves-navy)",
  "--safe-md-ink": "var(--text-primary)",
  "--safe-md-soft": "var(--surface-hover)",
  "--safe-md-rule": "var(--border-default)",
  "--safe-md-accent": "var(--waves-navy)",
  "--safe-md-link-rule": "var(--waves-ocean)",
};
// Article text at the admin reading size (the shared reader sets 15px for the public pages).
export const ADMIN_ARTICLE_TEXT = "[&_p]:text-[16px] [&_ul]:text-[16px] [&_ol]:text-[16px]";

// An article that opens with its own title as a heading would show the title twice, under the card's title:
// that one heading is left out of the reading view. The saved text and the editor keep it.
export function withoutRepeatedTitle(content, title) {
  const opening = /^\s*#[ \t]+([^\n]*)\n*/.exec(content || "");
  const repeats = opening && opening[1].trim().toLowerCase() === String(title || "").trim().toLowerCase();
  return repeats ? content.slice(opening[0].length) : content;
}

export function formatDate(value, includeTime = false) {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unavailable";
  // Wall-clock fields render in the portal's canonical Eastern time, not the
  // admin's browser zone (AGENTS.md America/New_York discipline).
  const options = { timeZone: "America/New_York" };
  return includeTime ? date.toLocaleString(undefined, options) : date.toLocaleDateString(undefined, options);
}

