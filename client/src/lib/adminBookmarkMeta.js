/**
 * Safari home-screen / bookmark identity for the admin portal.
 *
 * `index.html` is the customer document (manifest, title, theme-color).
 * Without an early swap, Add to Home Screen from /admin/login installs
 * the customer app. In production, renderHTML (server/index.js) swaps the
 * identity server-side before first paint; React re-applies it here for
 * SPA navigations onto /admin/* (and for Vite dev, which serves the raw
 * customer document).
 *
 * Off /admin/* this module must stay hands-off: /tech installs its own
 * manifest + "Waves Admin" title, and customer token pages (reports,
 * outlines) set their own document.title. Leaving /admin therefore
 * RESTORES the snapshot taken when admin meta was applied — never a
 * hardcoded rewrite of whatever the destination route owns.
 */

export const CUSTOMER_BOOKMARK_META = {
  manifest: "/manifest.json",
  appTitle: "Waves",
  description:
    "Your Waves service reports, billing, and account — view past visits, track action items, and schedule the next service.",
  documentTitle: "Waves Customer Portal",
  themeColor: "#111111",
};

export const ADMIN_BOOKMARK_META = {
  manifest: "/admin-manifest.json",
  appTitle: "Waves",
  description:
    "Waves Pest Control admin portal — dispatch, customers, billing, and reports.",
  documentTitle: "Waves",
  themeColor: "#18181B",
};

// The technician field workspace inside the admin shell keeps the field
// manifest identity while using the unified "Waves Admin" name (owner 2026-12-19).
export const FIELD_BOOKMARK_META = {
  manifest: "/manifest.tech.json",
  appTitle: "Waves Admin",
  description: "Waves Pest Control admin and field workspace — route, estimates, and protocols.",
  documentTitle: "Waves Admin",
  themeColor: "#18181B",
};

const FIELD_MANIFESTS = [FIELD_BOOKMARK_META.manifest, "/tech-manifest.json"];

// A path with each segment decoded, as React Router decodes it before it
// matches (decodePath in @remix-run/router). An encoded "/" stays inside its
// segment, and a path that does not decode stays as it is. Case stays: a
// route's parameters keep theirs, so /report/AbC and /report/abc are two
// pages. Whether two paths name one page reads it (lib/staleChunkReload.js).
export function decodedPath(pathname) {
  const path = String(pathname || "");
  try {
    return path
      .split("/")
      .map((segment) => decodeURIComponent(segment).replace(/\//g, "%2F"))
      .join("/");
  } catch {
    return path;
  }
}

// A path as React Router matches it to a route: case-insensitive, with each
// segment decoded (decodedPath). So /ADMIN/TODAY, /%61dmin/today and
// /admin/%74oday all open Today, and the predicates below say so (pre-push
// P1s).
export function routerPath(pathname) {
  return decodedPath(pathname).toLowerCase();
}

export function isFieldPath(pathname) {
  const path = routerPath(pathname);
  return path === "/admin/today" || path.startsWith("/admin/today/");
}

const OFFLINE_CORE_PREFIXES = [
  "/admin/today",
  "/admin/schedule",
  "/admin/dispatch",
  "/admin/quotes",
  "/admin/estimates",
  "/admin/pipeline",
  "/admin/more",
];

// Core phone/field routes allowed to open under the bounded offline pass
// (same-day ET verified, 12-hour hard cap). Office-only routes (Dashboard,
// Billing, Customers, Messages, Settings, Agents) keep the online-only check.
export function isOfflineCorePath(pathname) {
  const path = routerPath(pathname);
  return OFFLINE_CORE_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function isAdminPath(pathname) {
  const path = routerPath(pathname);
  return path === "/admin" || path.startsWith("/admin/");
}

const STANDALONE_ADMIN_PATH = /^\/admin\/(login|change-password|two-step|forgot-password|reset-password|report-preview)(\/|$)/;

// Staff pages inside the admin frame (AdminLayoutV2). Sign-in, password,
// two-step and report preview are /admin paths that stand alone.
export function isAdminShellPath(pathname) {
  return isAdminPath(pathname) && !STANDALONE_ADMIN_PATH.test(routerPath(pathname));
}

function getMeta(name) {
  return (
    document.querySelector(`meta[name="${name}"]`)?.getAttribute("content") ??
    null
  );
}

function setMeta(name, content) {
  if (typeof document === "undefined") return;
  const el = document.querySelector(`meta[name="${name}"]`);
  if (el) el.setAttribute("content", content);
}

/**
 * Capture the document's current bookmark identity so it can be restored
 * on SPA leave. Returns null on a document already carrying admin or field identity
 * (a cold /admin load in production is server-rendered with html.admin-app
 * before React mounts) — there is no pre-admin state to go back to, so
 * restore falls back to the customer defaults instead of "restoring" admin
 * meta onto a customer route.
 */
export function snapshotBookmarkMeta() {
  if (typeof document === "undefined") return null;
  if (document.documentElement.classList.contains("admin-app")) return null;
  const manifest = document.querySelector('link[rel="manifest"]');
  // A legacy /tech URL is server-rendered with the field identity and then
  // redirected into the admin app: that transient identity is not a pre-admin
  // state, so leaving admin restores the customer defaults (Codex #5573 r6).
  // Both field manifests count: the client's own and the one server/index.js
  // renders for a /tech section load (Codex #5573 r7).
  if (FIELD_MANIFESTS.includes(manifest?.getAttribute("href"))) return null;
  return {
    manifest:
      manifest?.getAttribute("href") ?? CUSTOMER_BOOKMARK_META.manifest,
    appTitle:
      getMeta("apple-mobile-web-app-title") ?? CUSTOMER_BOOKMARK_META.appTitle,
    description: getMeta("description") ?? CUSTOMER_BOOKMARK_META.description,
    themeColor: getMeta("theme-color") ?? CUSTOMER_BOOKMARK_META.themeColor,
    documentTitle: document.title,
  };
}

function applyBookmark(meta, { adminApp }) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (adminApp) root.classList.add("admin-app");
  else root.classList.remove("admin-app");

  const manifest = document.querySelector('link[rel="manifest"]');
  manifest?.setAttribute("href", meta.manifest);
  setMeta("apple-mobile-web-app-title", meta.appTitle);
  setMeta("description", meta.description);
  setMeta("theme-color", meta.themeColor);
  document.title = meta.documentTitle;
}

export function applyAdminBookmarkMeta() {
  applyBookmark(ADMIN_BOOKMARK_META, { adminApp: true });
}

export function applyFieldBookmarkMeta() {
  applyBookmark(FIELD_BOOKMARK_META, { adminApp: true });
}

export function restoreBookmarkMeta(snapshot) {
  applyBookmark(snapshot || CUSTOMER_BOOKMARK_META, { adminApp: false });
}
