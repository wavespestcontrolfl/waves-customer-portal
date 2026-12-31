// admin-ui-standard: v1
import { formatETDate } from "../../../lib/timezone";

export const INTEGRATION_CATEGORIES = [
  { key: "all", label: "All" },
  { key: "needs_attention", label: "Attention" },
  { key: "messaging", label: "Messaging" },
  { key: "marketing", label: "Marketing" },
  { key: "operations", label: "Operations" },
  { key: "systems", label: "Systems" },
];

const TAB_KEYS = new Set(INTEGRATION_CATEGORIES.map((entry) => entry.key));

// The finer category each card shows, and the tab that holds it. Links saved
// with an older ?category= value (ads, social, data...) open that tab.
const CATEGORY_LABELS = {
  messaging: "Messaging",
  mobile: "Mobile",
  ads: "Ads",
  social: "Social",
  payments: "Payments",
  fleet: "Fleet",
  ai: "AI",
  data: "Data",
  infra: "Infra",
};

const CATEGORY_TAB = {
  messaging: "messaging",
  mobile: "messaging",
  ads: "marketing",
  social: "marketing",
  payments: "operations",
  fleet: "operations",
  ai: "systems",
  data: "systems",
  infra: "systems",
};

const META_ADS_IDS = new Set(["meta_ads", "meta_capi", "meta_audiences"]);

const META_CHILD_LABELS = {
  meta_ads: "Ad results",
  meta_capi: "Conversions",
  meta_audiences: "Audiences",
};

const CURATED_ORDER = [
  "google_business_profile",
  "twilio",
  "sendgrid",
  "gmail",
  "google_smtp",
  "google_postmaster",
  "stripe",
  "plaid",
  "mercury",
  "google_ads",
  "google_lsa",
  "meta_ads",
  "facebook",
  "instagram",
  "linkedin",
  "youtube",
  "zernio",
  "anthropic",
  "openai",
  "gemini",
  "perplexity",
  "typesafe",
  "cloudflare_workers_ai",
  "google_apis",
  "google_search_console",
  "google_analytics",
  "dataforseo",
  "open_meteo",
  "indexnow",
  "sam_gov",
  "apify",
  "sticker_mule",
  "github",
  "railway",
  "aws_s3",
  "sentry",
  "cloudflare_turnstile",
  "cloudflare_browser",
  "growthbook",
  "posthog",
  "google_staff_signin",
  "apns",
  "apple_wallet",
  "fcm",
  "web_push",
  "app_store_connect",
  "google_play",
  "bouncie",
];

const HUB_META = {
  google_business_profile: {
    name: "Google Business Profile",
    category: "social",
    logo: "/integrations/google-business-profile.svg",
    description: "Posts and review replies for the 4 offices.",
    tags: ["Posts", "Review replies"],
    usedBy: ["Social", "Reviews", "Newsletter"],
    signin: "gbp",
  },
  twilio: {
    name: "Twilio",
    category: "messaging",
    logo: "/integrations/twilio.png",
    description: "Texts, login codes and phone calls.",
    tags: ["Texts", "Calls", "Login codes"],
    usedBy: ["Messages", "Calls", "Customer login"],
  },
  sendgrid: {
    name: "SendGrid",
    category: "messaging",
    logo: "/integrations/sendgrid.png",
    description: "Service emails and the Waves Insider newsletter.",
    tags: ["Service email", "Newsletter"],
    usedBy: ["Newsletter", "Invoices", "Email templates"],
  },
  gmail: {
    name: "Gmail",
    category: "messaging",
    logo: "/integrations/gmail.svg",
    description: "Shared admin inbox sync and replies.",
    tags: ["Inbox", "Replies"],
    usedBy: ["Email"],
    signin: "gmail",
    connectionLabel: "Waves shared inbox",
  },
  stripe: {
    name: "Stripe",
    category: "payments",
    logo: "/integrations/stripe.svg",
    description: "Card payments, invoices and Tap to Pay.",
    tags: ["Cards", "Invoices", "Tap to Pay"],
    usedBy: ["Invoices", "Recovery"],
  },
  plaid: {
    name: "Bank feed",
    category: "payments",
    logo: "/integrations/plaid.png",
    description: "Read-only bank and card sync via Plaid.",
    tags: ["Bank sync"],
    usedBy: ["Banking", "Taxes"],
    externalRoute: { to: "/admin/tax?tab=bankimport", label: "Open Banking" },
  },
  google_ads: {
    name: "Google Ads",
    category: "ads",
    logo: "/integrations/google-ads.svg",
    description: "Search campaigns, spend sync and conversions.",
    tags: ["Campaigns", "Conversions"],
    usedBy: ["PPC"],
  },
  google_lsa: {
    name: "Google LSA",
    category: "ads",
    logo: "/integrations/google-ads.svg",
    description: "Local Services lead sync (last sync status only).",
    tags: ["Last sync only"],
    usedBy: ["PPC"],
    syncOnly: true,
  },
  meta_ads: {
    name: "Meta Ads",
    category: "ads",
    logo: "/integrations/meta.svg",
    description: "Facebook and Instagram ads: results, conversions, audiences.",
    tags: ["Ad results", "Conversions", "Audiences"],
    usedBy: ["PPC"],
  },
  facebook: {
    name: "Facebook",
    category: "social",
    logo: "/integrations/facebook.ico",
    description: "Scheduled posts and lead forms.",
    tags: ["Posts", "Lead forms"],
    usedBy: ["Social"],
  },
  instagram: {
    name: "Instagram",
    category: "social",
    logo: "/integrations/instagram.webp",
    description: "Scheduled posts.",
    tags: ["Posts"],
    usedBy: ["Social"],
  },
  linkedin: {
    name: "LinkedIn",
    category: "social",
    logo: "/integrations/linkedin.png",
    description: "Company page posts.",
    tags: ["Posts"],
    usedBy: ["Social"],
    signin: "linkedin",
  },
  youtube: {
    name: "YouTube",
    category: "social",
    logo: "/integrations/youtube.svg",
    description: "Field clip Shorts uploads and channel stats.",
    tags: ["Shorts", "Channel stats"],
    usedBy: ["Social"],
  },
  anthropic: {
    name: "Claude (Anthropic)",
    category: "ai",
    logo: "/integrations/claude.svg",
    description: "The Ask bar, agents and call triage.",
    tags: ["Ask bar", "Agents"],
    usedBy: ["Ask", "Agents"],
  },
  openai: {
    name: "ChatGPT (OpenAI)",
    category: "ai",
    logo: "/integrations/openai.svg",
    description: "Property lookup and satellite review.",
    tags: ["Estimates"],
    usedBy: ["Quotes"],
  },
  gemini: {
    name: "Gemini (Google)",
    category: "ai",
    logo: "/integrations/google-gemini.png",
    description: "Property lookup and satellite review.",
    tags: ["Estimates"],
    usedBy: ["Quotes"],
  },
  typesafe: {
    name: "TypeSafe",
    category: "ai",
    logo: "/integrations/typesafe.png",
    description: "Second check on yes/no answers. Test mode.",
    tags: ["Test mode"],
    usedBy: ["Test runs only"],
  },
  cloudflare_workers_ai: {
    name: "Cloudflare AI",
    category: "ai",
    logo: "/integrations/cloudflare.svg",
    description: "Second check on yes/no answers. Test mode.",
    tags: ["Test mode"],
    usedBy: ["Test runs only"],
  },
  google_apis: {
    name: "Google Maps",
    category: "data",
    logo: "/integrations/google-maps.svg",
    description: "Maps, address search and page speed.",
    tags: ["Maps", "Address search"],
    usedBy: ["Schedule", "Quotes", "Reviews"],
  },
  google_search_console: {
    name: "Search Console",
    category: "data",
    logo: "/integrations/google-search-console.svg",
    description: "Organic search clicks, queries and sitemap health.",
    tags: ["Clicks", "Queries"],
    usedBy: ["SEO"],
  },
  dataforseo: {
    name: "DataForSEO",
    category: "data",
    logo: "/integrations/dataforseo.png",
    description: "Rank tracking and backlinks.",
    tags: ["Rankings"],
    usedBy: ["SEO"],
  },
  github: {
    name: "GitHub",
    category: "data",
    logo: "/integrations/github.svg",
    description: "Publishes blog posts and website changes.",
    tags: ["Website"],
    usedBy: ["Blog", "SEO"],
  },
  bouncie: {
    name: "Bouncie",
    category: "fleet",
    logo: "/integrations/bouncie.png",
    description: "Truck GPS and mileage.",
    tags: ["GPS", "Mileage"],
    usedBy: ["Dispatch", "Mileage"],
    signin: "bouncie",
    connectionLabel: "Bouncie fleet OAuth",
  },
  railway: {
    name: "Railway",
    category: "infra",
    logo: "/integrations/railway.png",
    description: "Hosting and live feature switch control.",
    tags: ["Hosting", "Feature switches"],
    usedBy: ["Settings", "Ask"],
  },
  aws_s3: {
    name: "AWS S3",
    category: "infra",
    logo: "/integrations/aws.png",
    description: "Service photos, clips and assessment media.",
    tags: ["Photos", "Video clips"],
    usedBy: ["Reports", "Quotes", "Field"],
  },
  sentry: {
    name: "Sentry",
    category: "infra",
    logo: "/integrations/sentry.ico",
    description: "Live portal error tracking.",
    tags: ["Error logs"],
    usedBy: ["Monitoring", "Ask"],
  },
  growthbook: {
    name: "GrowthBook",
    category: "infra",
    logo: "/integrations/growthbook.png",
    description: "A/B tests and experiment flags.",
    tags: ["Experiments"],
    usedBy: ["Quotes", "Website"],
  },
  posthog: {
    name: "PostHog",
    category: "infra",
    logo: "/integrations/posthog.svg",
    description: "Funnel analytics and portal usage.",
    tags: ["Analytics"],
    usedBy: ["Funnel", "Dashboard"],
  },
  cloudflare_turnstile: {
    name: "Cloudflare Turnstile",
    category: "infra",
    logo: "/integrations/cloudflare.svg",
    description: "Spam protection on public quote and newsletter forms.",
    tags: ["Anti-bot"],
    usedBy: ["Quotes", "Newsletter"],
  },
  cloudflare_browser: {
    name: "Cloudflare PDF",
    category: "infra",
    logo: "/integrations/cloudflare.svg",
    description: "PDF generation for service reports and estimates.",
    tags: ["PDF reports"],
    usedBy: ["Reports", "Estimates"],
  },
  google_staff_signin: {
    name: "Google Staff Sign-In",
    category: "infra",
    logo: "/integrations/google.svg",
    description: "Google login for Waves office and field staff.",
    tags: ["Staff login"],
    usedBy: ["Admin login"],
  },
  apns: {
    name: "Apple Push (APNS)",
    category: "mobile",
    logo: "/integrations/apple.svg",
    description: "iOS push alerts and visit Live Activities.",
    tags: ["iOS push", "Live Activity"],
    usedBy: ["iOS app", "Dispatch"],
  },
  apple_wallet: {
    name: "Apple Wallet Pass",
    category: "mobile",
    logo: "/integrations/apple.svg",
    description: "Customer Apple Wallet cards and yearly cert expiry.",
    tags: ["Wallet pass"],
    usedBy: ["Customer portal"],
  },
  fcm: {
    name: "Firebase Push (FCM)",
    category: "mobile",
    logo: "/integrations/firebase.png",
    description: "Android push alerts for staff and customers.",
    tags: ["Android push"],
    usedBy: ["Android app"],
  },
  web_push: {
    name: "Web Push (VAPID)",
    category: "mobile",
    logo: "/integrations/web-push.png",
    description: "Browser push notifications for staff alerts.",
    tags: ["Browser push"],
    usedBy: ["Alerts", "Dispatch"],
  },
  app_store_connect: {
    name: "App Store Connect",
    category: "mobile",
    logo: "/integrations/apple.svg",
    description: "iOS app releases and App Store review status.",
    tags: ["iOS releases"],
    usedBy: ["Ask", "Mobile releases"],
  },
  google_play: {
    name: "Google Play Console",
    category: "mobile",
    logo: "/integrations/google-play.png",
    description: "Android app releases and Play track status.",
    tags: ["Android releases"],
    usedBy: ["Ask", "Mobile releases"],
  },
  google_postmaster: {
    name: "Google Postmaster",
    category: "messaging",
    logo: "/integrations/gmail.svg",
    description: "Daily email domain reputation and spam-rate checks.",
    tags: ["Deliverability"],
    usedBy: ["Email", "Alerts"],
  },
  google_smtp: {
    name: "Google SMTP",
    category: "messaging",
    logo: "/integrations/gmail.svg",
    description: "Invoice, statement and approval email delivery.",
    tags: ["Invoices", "Approvals"],
    usedBy: ["Billing", "Content"],
  },
  open_meteo: {
    name: "Open-Meteo",
    category: "data",
    logo: "/integrations/open-meteo.ico",
    description: "Rain dispatch, lawn weather and pest forecasts.",
    tags: ["Weather", "Rain check"],
    usedBy: ["Auto-dispatch", "Lawn"],
  },
  indexnow: {
    name: "IndexNow",
    category: "data",
    logo: "/integrations/indexnow.png",
    description: "Instant Bing and search engine ping after publishing.",
    tags: ["Indexing"],
    usedBy: ["Blog", "SEO"],
  },
  sam_gov: {
    name: "SAM.gov",
    category: "data",
    logo: "/integrations/sam-gov.ico",
    description: "Daily federal contract lead poll for Bid Desk (last sync only).",
    tags: ["Last sync only"],
    usedBy: ["Bid Desk"],
    syncOnly: true,
  },
  perplexity: {
    name: "Perplexity",
    category: "ai",
    logo: "/integrations/perplexity.svg",
    description: "AI search mention tracking (last run only; no paid ping).",
    tags: ["Last run only"],
    usedBy: ["SEO"],
    syncOnly: true,
  },
  mercury: {
    name: "Mercury",
    category: "payments",
    logo: "/integrations/mercury.png",
    description: "Payroll bank account.",
    tags: ["Payroll"],
    usedBy: ["Payroll"],
  },
  zernio: {
    name: "Zernio",
    category: "social",
    logo: "/brands/zernio.png",
    description: "Posts to X and TikTok.",
    tags: ["X", "TikTok"],
    usedBy: ["Social"],
  },
  google_analytics: {
    name: "Google Analytics",
    category: "data",
    logo: "/integrations/google-analytics.svg",
    description: "Website visits and where they come from.",
    tags: ["Website visits"],
    usedBy: ["SEO", "Dashboard"],
  },
  apify: {
    name: "Apify",
    category: "data",
    logo: "/integrations/apify.svg",
    description: "Vendor price scan.",
    tags: ["Vendor prices"],
    usedBy: ["Inventory"],
  },
  sticker_mule: {
    name: "Sticker Mule",
    category: "data",
    logo: "/brands/sticker-mule.png",
    description: "Sticker orders.",
    tags: ["Orders"],
    usedBy: ["Inventory"],
  },
};

export function normalizeCategoryKey(raw) {
  if (!raw) return "all";
  const value = String(raw).trim().toLowerCase();
  return TAB_KEYS.has(value) ? value : CATEGORY_TAB[value] || "all";
}

function inferCategoryKey(rawCategory) {
  const lower = String(rawCategory || "").toLowerCase();
  if (lower.includes("messag")) return "messaging";
  if (lower.includes("pay") || lower.includes("bill")) return "payments";
  if (lower.includes("advert") || lower === "ads") return "ads";
  if (lower.includes("social") || lower.includes("listing")) return "social";
  if (lower.includes("ai")) return "ai";
  if (lower.includes("infra")) return "infra";
  if (lower.includes("mobile") || lower.includes("push")) return "mobile";
  if (lower.includes("fleet")) return "fleet";
  return "data";
}

export function normalizeStatus(rawStatus) {
  if (rawStatus === "connected" || rawStatus === "healthy") {
    return { state: "connected", tone: "accent", label: "Connected" };
  }
  if (rawStatus === "expiring-soon" || rawStatus === "expiring_soon" || rawStatus === "expiring") {
    return { state: "expiring", tone: "warn", label: "Expiring soon" };
  }
  if (rawStatus === "expired" || rawStatus === "error" || rawStatus === "degraded" || rawStatus === "missing") {
    return { state: "needs_attention", tone: "alert", label: "Needs attention" };
  }
  if (rawStatus === "unknown") {
    return { state: "not_set_up", tone: "neutral", label: "Not checked" };
  }
  return { state: "not_set_up", tone: "neutral", label: "Not set up" };
}

export function formatRelativeCheck(iso, checkMode = "probe") {
  const isSync = checkMode === "sync";
  if (!iso) return isSync ? "No sync yet" : "Never checked";
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return isSync ? "No sync yet" : "Never checked";
  const prefix = isSync ? "Last synced" : "Checked";
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60_000) return `${prefix} ${Math.round(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${prefix} ${Math.round(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${prefix} ${Math.round(diff / 3_600_000)}h ago`;
  return `${prefix} ${Math.round(diff / 86_400_000)}d ago`;
}

function latestTimestamp(list) {
  const times = list
    .filter(Boolean)
    .map((val) => new Date(val).getTime())
    .filter((ms) => Number.isFinite(ms));
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
}

function dedupeEnv(envLists) {
  const byKey = new Map();
  for (const list of envLists) {
    for (const row of list || []) {
      if (!row?.key) continue;
      const existing = byKey.get(row.key);
      if (!existing || (!row.present && existing.present)) {
        byKey.set(row.key, row);
      }
    }
  }
  return Array.from(byKey.values());
}

// A count of zero shows no line. A count that could not be read says so, never as a zero.
function resolveActivityText(activity) {
  if (!activity || !activity.tracked || activity.count === 0) return "";
  if (activity.available && activity.label) return activity.label.replace(/\(30d\)$/, "in 30 days");
  return "No count yet";
}

function resolveMetaActivityText(metaEntries) {
  const tracked = metaEntries.map((e) => e.activity).filter((a) => a && a.tracked);
  if (!tracked.length) return "";
  const counted = tracked.filter((a) => a.available && a.label);
  if (!counted.length) return "No count yet";
  const labels = counted.filter((a) => a.count !== 0).map((a) => a.label.replace(/\s*\(30d\)$/, ""));
  return labels.length ? `${labels.join(" · ")} in 30 days` : "";
}

function buildMetaGroupItem(metaEntries) {
  const meta = HUB_META.meta_ads;
  const parts = metaEntries.map((entry) => {
    const norm = normalizeStatus(entry.health?.status);
    return {
      id: entry.id,
      label: META_CHILD_LABELS[entry.id] || entry.name,
      state: norm.state,
      tone: norm.tone,
      statusLabel: norm.label,
      detail: norm.state === "needs_attention" ? entry.health?.reason || "" : "",
    };
  });
  const connectedCount = parts.filter((p) => p.state === "connected").length;
  const anyAttention = parts.some((p) => p.state === "needs_attention");
  const anyExpiring = parts.some((p) => p.state === "expiring");
  const total = parts.length;

  let norm = { state: "not_set_up", tone: "neutral", label: "Not set up" };
  let badgeLabel = "Not set up";
  if (connectedCount === total) {
    norm = { state: "connected", tone: "accent", label: "Connected" };
    badgeLabel = `${connectedCount} of ${total} checks`;
  } else if (anyAttention || connectedCount > 0) {
    norm = { state: "needs_attention", tone: "alert", label: "Needs attention" };
    badgeLabel = "Needs attention";
  } else if (anyExpiring) {
    norm = { state: "expiring", tone: "warn", label: "Expiring soon" };
    badgeLabel = "Expiring soon";
  }

  const firstProblem = parts.find((p) => p.detail)?.detail || "";
  const lastCheckedAt = latestTimestamp(metaEntries.map((e) => e.health?.lastCheckedAt));

  return {
    id: "meta_ads",
    name: meta.name,
    category: meta.category,
    categoryLabel: CATEGORY_LABELS[meta.category],
    logo: meta.logo,
    description: meta.description,
    tags: meta.tags,
    usedBy: meta.usedBy,
    signin: null,
    state: norm.state,
    badgeTone: norm.tone,
    badgeLabel,
    problemMessage: norm.state === "needs_attention" ? firstProblem || `${connectedCount} of ${total} Meta checks passed.` : "",
    activityText: resolveMetaActivityText(metaEntries),
    lastCheckedAt,
    footerText: formatRelativeCheck(lastCheckedAt),
    parts,
    gates: metaEntries.flatMap((e) => e.gates || []),
    env: dedupeEnv(metaEntries.map((e) => e.env)),
    loadError: null,
  };
}

const GBP_LOCATION_TO_CHILD = {
  bradenton: "gbp_lwr",
  lwr: "gbp_lwr",
  parrish: "gbp_parrish",
  sarasota: "gbp_sarasota",
  venice: "gbp_venice",
};

// Google's own words name the office by its stored key ("bradenton" is Lakewood Ranch).
const gbpProblem = (loc, text) => (/^No GBP credentials/.test(text) ? `${loc.name} is not signed in to Google` : text);

function mergeGbpLocationWithChild(loc, childById) {
  const childKey = GBP_LOCATION_TO_CHILD[String(loc.id || "").toLowerCase()] || `gbp_${loc.id}`;
  const child = childById.get(childKey);
  const childNorm = child ? normalizeStatus(child.status) : null;
  const childFailed = childNorm && (childNorm.state === "needs_attention" || childNorm.state === "expiring");

  if (loc.authError) {
    return { id: loc.id, label: loc.name, state: "needs_attention", tone: "alert", statusLabel: "Needs attention", detail: gbpProblem(loc, loc.authError), canConnect: true, connected: Boolean(loc.hasCredentials) };
  }
  if (childFailed) {
    return { id: loc.id, label: loc.name, state: childNorm.state, tone: childNorm.tone, statusLabel: childNorm.label, detail: gbpProblem(loc, child.reason || ""), canConnect: true, connected: Boolean(loc.hasCredentials) };
  }
  const connected = Boolean(loc.hasCredentials);
  return {
    id: loc.id,
    label: loc.name,
    state: connected ? "connected" : "not_set_up",
    tone: connected ? "accent" : "neutral",
    statusLabel: connected ? "Connected" : "Not set up",
    detail: "",
    canConnect: true,
    connected,
  };
}

function buildGbpParts(integration, gbpLocations) {
  const healthChildren = integration.health?.children || [];
  if (Array.isArray(gbpLocations) && gbpLocations.length > 0) {
    const childById = new Map(healthChildren.map((c) => [c.id, c]));
    return gbpLocations.map((loc) => mergeGbpLocationWithChild(loc, childById));
  }
  return healthChildren.map(mapHealthChild);
}

function resolveGbpStatus(item, parts) {
  const total = parts.length;
  if (total === 0) return item;
  const connectedCount = parts.filter((p) => p.state === "connected").length;
  const anyAttention = parts.some((p) => p.state === "needs_attention");

  if (connectedCount === total && !anyAttention) {
    if (item.state === "connected") {
      return { ...item, state: "connected", badgeTone: "accent", badgeLabel: `${connectedCount} of ${total} offices`, problemMessage: "" };
    }
    if (item.state === "expiring") {
      return { ...item, state: "expiring", badgeTone: "warn", badgeLabel: "Expiring soon", problemMessage: item.problemMessage };
    }
  }
  const errDetail = parts.find((p) => p.detail)?.detail || item.problemMessage;
  if (anyAttention || connectedCount > 0 || item.state === "needs_attention") {
    return {
      ...item,
      state: "needs_attention",
      badgeTone: "alert",
      badgeLabel: "Needs attention",
      problemMessage: errDetail || `${connectedCount} of ${total} offices connected.`,
    };
  }
  if (item.state === "expiring" || parts.some((p) => p.state === "expiring")) {
    return { ...item, state: "expiring", badgeTone: "warn", badgeLabel: "Expiring soon", problemMessage: errDetail };
  }
  return { ...item, state: "not_set_up", badgeTone: "neutral", badgeLabel: "Not set up", problemMessage: "" };
}

function applyGbpOverrides(item, integration, gbpLocations, gbpError) {
  const parts = buildGbpParts(integration, gbpLocations);
  const resolved = resolveGbpStatus(item, parts);
  return { ...resolved, parts, loadError: gbpError || null };
}

function resolveLinkedinState(item, linkedinStatus, expiryLabel) {
  const connected = Boolean(linkedinStatus.connected);
  const orgMismatch = connected && linkedinStatus.orgVerified === false;
  const missingRequiredEnv = (item.env || []).filter((e) => e.required && !e.present).map((e) => e.key);
  const healthFailed = item.state === "needs_attention" || item.state === "expiring";

  if (orgMismatch) {
    const msg = "Connected, but this account does not administer the configured company page. Reconnect as a page admin.";
    return { state: "needs_attention", badgeTone: "alert", badgeLabel: "Needs attention", problemMessage: msg, detail: msg, footerText: item.footerText };
  }
  if (healthFailed) {
    return {
      state: item.state,
      badgeTone: item.badgeTone,
      badgeLabel: item.badgeLabel,
      problemMessage: item.problemMessage,
      detail: item.problemMessage || item.badgeLabel,
      footerText: item.footerText,
    };
  }
  if (missingRequiredEnv.length > 0) {
    const msg = item.healthReason || `Missing required config: ${missingRequiredEnv.join(", ")}.`;
    return { state: "needs_attention", badgeTone: "alert", badgeLabel: "Needs attention", problemMessage: msg, detail: msg, footerText: item.footerText };
  }
  if (!connected) {
    return { state: "not_set_up", badgeTone: "neutral", badgeLabel: "Not set up", problemMessage: "", detail: "", footerText: item.footerText };
  }
  if (linkedinStatus.hasRefreshToken) {
    return { state: "connected", badgeTone: "accent", badgeLabel: "Connected", problemMessage: "", detail: "Sign-in renews itself", footerText: "Sign-in renews itself" };
  }
  const detail = expiryLabel
    ? `No refresh token (re-sign in about every 60 days) · token expires ${expiryLabel}`
    : "No refresh token (re-sign in about every 60 days)";
  return { state: "connected", badgeTone: "accent", badgeLabel: "Connected", problemMessage: "", detail, footerText: "Re-sign in about every 60 days" };
}

function applyLinkedinOverrides(item, linkedinStatus, linkedinError) {
  if (linkedinError) {
    return {
      ...item,
      loadError: linkedinError,
      parts: [{
        id: "linkedin-company",
        label: "Waves Pest Control",
        state: item.state,
        tone: item.badgeTone,
        statusLabel: item.badgeLabel,
        detail: "",
        canConnect: false,
        connected: item.state === "connected",
      }],
    };
  }
  if (!linkedinStatus) return item;

  if (!linkedinStatus.configured) {
    return {
      ...item,
      state: "not_set_up",
      badgeTone: "neutral",
      badgeLabel: "Not set up",
      problemMessage: "",
      notConfiguredMessage: "Not configured. Set LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET in Railway.",
      parts: [],
    };
  }

  const connected = Boolean(linkedinStatus.connected);
  const expiryLabel = linkedinStatus.tokenExpiresAt ? formatETDate(linkedinStatus.tokenExpiresAt) : "";
  const resolved = resolveLinkedinState(item, linkedinStatus, expiryLabel);

  return {
    ...item,
    state: resolved.state,
    badgeTone: resolved.badgeTone,
    badgeLabel: resolved.badgeLabel,
    problemMessage: resolved.problemMessage,
    footerText: resolved.footerText,
    expiryLabel,
    parts: [{
      id: "linkedin-company",
      label: "Waves Pest Control",
      state: resolved.state,
      tone: resolved.badgeTone,
      statusLabel: resolved.badgeLabel,
      detail: resolved.detail,
      canConnect: true,
      connected,
    }],
  };
}

function mapHealthChild(child) {
  const norm = normalizeStatus(child.status);
  return {
    id: child.id,
    label: child.label,
    state: norm.state,
    tone: norm.tone,
    statusLabel: norm.label,
    detail: child.reason || "",
    canConnect: false,
    connected: norm.state === "connected",
  };
}

function problemTextFor(state, reason) {
  if (state !== "needs_attention" && state !== "expiring") return "";
  return (reason || "").replace(/^No GBP credentials for location: (\S+)$/, (_, office) => `${office.replace(/-/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase())} is not signed in to Google`);
}

function resolveItemMeta(integration, gates) {
  const curated = HUB_META[integration.id];
  if (curated) {
    return {
      name: curated.name,
      category: curated.category,
      logo: curated.logo,
      description: curated.description,
      tags: curated.tags,
      usedBy: curated.usedBy,
      signin: curated.signin || null,
      connectionLabel: curated.connectionLabel || null,
      externalRoute: curated.externalRoute || null,
      syncOnly: Boolean(curated.syncOnly),
    };
  }
  return {
    name: integration.name,
    category: inferCategoryKey(integration.category),
    logo: null,
    description: integration.description || "",
    tags: gates.map((g) => g.label),
    usedBy: [],
    signin: null,
    connectionLabel: null,
    externalRoute: null,
    syncOnly: false,
  };
}

function buildDirectOAuthParts(meta, norm, integration) {
  if (meta.signin !== "gmail" && meta.signin !== "bouncie") return [];
  const missingClientEnv = meta.signin === "gmail"
    ? (integration.env || []).some((e) => e.required && !e.present)
    : (integration.env || []).some((e) => e.key === "BOUNCIE_CLIENT_ID" && !e.present);
  return [{
    id: `${integration.id}-oauth`,
    label: meta.connectionLabel || meta.name,
    state: norm.state,
    tone: norm.tone,
    statusLabel: norm.label,
    detail: integration.health?.reason || "",
    canConnect: !missingClientEnv,
    connected: norm.state === "connected",
  }];
}

function resolveBadgeLabel(integration, norm) {
  if (integration.id === "plaid" && norm.state === "connected" && integration.health?.totalChecks > 0) {
    const n = integration.health.connectedChecks;
    return `${n} ${n === 1 ? "bank" : "banks"} active`;
  }
  return norm.label;
}

function resolveItemParts(integration, meta, norm) {
  const childParts = (integration.health?.children || []).map(mapHealthChild);
  return childParts.length > 0 ? childParts : buildDirectOAuthParts(meta, norm, integration);
}

function buildSingleItem(integration, overrides) {
  const gates = integration.gates || [];
  const meta = resolveItemMeta(integration, gates);
  const health = integration.health || {};
  const norm = normalizeStatus(health.status);
  const lastCheckedAt = health.lastCheckedAt || null;
  const checkMode = health.checkMode || (meta.syncOnly ? "sync" : "probe");

  const base = {
    id: integration.id,
    ...meta,
    categoryLabel: CATEGORY_LABELS[meta.category],
    state: norm.state,
    badgeTone: norm.tone,
    badgeLabel: resolveBadgeLabel(integration, norm),
    healthReason: health.reason || "",
    problemMessage: problemTextFor(norm.state, health.reason),
    activityText: resolveActivityText(integration.activity),
    lastCheckedAt,
    checkMode,
    expiryLabel: health.expiresAt ? formatETDate(health.expiresAt) : "",
    footerText: formatRelativeCheck(lastCheckedAt, checkMode),
    parts: resolveItemParts(integration, meta, norm),
    gates,
    env: integration.env || [],
    loadError: null,
  };

  if (integration.id === "google_business_profile") {
    return applyGbpOverrides(base, integration, overrides.gbpLocations, overrides.gbpError);
  }
  if (integration.id === "linkedin") {
    return applyLinkedinOverrides(base, overrides.linkedinStatus, overrides.linkedinError);
  }
  return base;
}

const STATE_PRIORITY = {
  needs_attention: 0,
  expiring: 1,
  connected: 2,
  not_set_up: 3,
};

function orderRank(id) {
  const idx = CURATED_ORDER.indexOf(id);
  return idx === -1 ? CURATED_ORDER.length : idx;
}

function collectCoveredPlatforms(integrations) {
  const covered = new Set();
  for (const entry of integrations) {
    covered.add(entry.id);
    if (entry.health?.tokenPlatform) covered.add(entry.health.tokenPlatform);
    for (const child of entry.health?.children || []) {
      if (child?.id) covered.add(child.id);
    }
  }
  if (covered.has("google_apis")) covered.add("google");
  if (covered.has("google_business_profile")) {
    ["gbp_lwr", "gbp_parrish", "gbp_sarasota", "gbp_venice"].forEach((k) => covered.add(k));
  }
  return covered;
}

function fallbackTokenMeta(platform, key) {
  const curated = HUB_META[key];
  if (curated) {
    return { name: curated.name, category: curated.category, logo: curated.logo, description: curated.description, tags: curated.tags, usedBy: curated.usedBy };
  }
  return { name: platform, category: "data", logo: null, description: "Monitored API credential.", tags: [], usedBy: [] };
}

function buildTokenFallbackItem(token) {
  const platform = String(token.platform || "").trim();
  const key = platform.toLowerCase();
  const meta = fallbackTokenMeta(platform, key);
  const norm = normalizeStatus(token.status);
  const lastCheckedAt = token.last_verified_at || null;
  const expiryLabel = token.expires_at ? formatETDate(token.expires_at) : "";
  const fallbackReason = norm.state === "expiring" && expiryLabel ? `Token expires ${expiryLabel}.` : "";
  const env = token.env_var_name
    ? [{ key: token.env_var_name, required: true, present: token.status !== "not_configured" }]
    : [];

  return {
    id: key,
    ...meta,
    categoryLabel: CATEGORY_LABELS[meta.category],
    signin: null,
    state: norm.state,
    badgeTone: norm.tone,
    badgeLabel: norm.label,
    healthReason: token.last_error || "",
    problemMessage: problemTextFor(norm.state, token.last_error || fallbackReason),
    lastCheckedAt,
    footerText: formatRelativeCheck(lastCheckedAt),
    expiryLabel,
    parts: [],
    gates: [],
    env,
    loadError: null,
  };
}

function applyTokenExpiryHint(item, tokenByPlatform) {
  const token = tokenByPlatform.get(item.id) || (item.id === "google_apis" ? tokenByPlatform.get("google") : null);
  if (!token) return item;
  const expiryLabel = token.expires_at ? formatETDate(token.expires_at) : (item.expiryLabel || "");
  const lastCheckedAt = item.lastCheckedAt || token.last_verified_at || null;
  if (normalizeStatus(token.status).state === "expiring" && item.state !== "needs_attention") {
    const msg = token.last_error || (expiryLabel ? `Token expires ${expiryLabel}.` : "Token is expiring soon.");
    const parts = (item.parts || []).map((part) => (
      part.state === "needs_attention"
        ? part
        : { ...part, state: "expiring", tone: "warn", statusLabel: "Expiring soon", detail: msg }
    ));
    return {
      ...item,
      state: "expiring",
      badgeTone: "warn",
      badgeLabel: "Expiring soon",
      problemMessage: msg,
      footerText: formatRelativeCheck(lastCheckedAt),
      lastCheckedAt,
      expiryLabel,
      parts,
    };
  }
  return expiryLabel && !item.expiryLabel ? { ...item, expiryLabel } : item;
}

function appendMissingOAuthItems(items, seen, overrides) {
  const hasGbp = (Array.isArray(overrides.gbpLocations) && overrides.gbpLocations.length > 0) || overrides.gbpError;
  if (!seen.has("google_business_profile") && hasGbp) {
    items.push(buildSingleItem({ id: "google_business_profile", name: "Google Business Profile", health: { status: "connected" }, env: [], gates: [] }, overrides));
  }
  if (!seen.has("linkedin") && (overrides.linkedinStatus || overrides.linkedinError)) {
    items.push(buildSingleItem({ id: "linkedin", name: "LinkedIn", health: { status: "connected" }, env: [], gates: [] }, overrides));
  }
}

function appendUncoveredTokens(items, extraTokens, covered) {
  for (const token of extraTokens) {
    const key = String(token?.platform || "").trim().toLowerCase();
    if (!key || covered.has(key)) continue;
    if (key === "beehiiv" && token.status === "not_configured") continue;
    items.push(buildTokenFallbackItem(token));
    covered.add(key);
  }
}

function compareHubItems(a, b) {
  const stateDiff = (STATE_PRIORITY[a.state] ?? 9) - (STATE_PRIORITY[b.state] ?? 9);
  if (stateDiff !== 0) return stateDiff;
  const rankDiff = orderRank(a.id) - orderRank(b.id);
  if (rankDiff !== 0) return rankDiff;
  return a.name.localeCompare(b.name);
}

// These renew themselves (LinkedIn too, when it has a refresh token), so their date is nothing to act on.
const RENEWS_ITSELF = new Set(["google_business_profile", "bouncie"]);
function withExpiry(item, linkedinStatus) {
  const renews = RENEWS_ITSELF.has(item.id) || (item.id === "linkedin" && linkedinStatus?.hasRefreshToken);
  if (item.state !== "connected" || !item.expiryLabel || renews) return item;
  const checked = item.id === "linkedin" ? "" : `${item.footerText} · `;
  return { ...item, footerText: `${checked}Expires ${item.expiryLabel}` };
}

export function buildHubItems({
  integrations = [],
  gbpLocations = null,
  gbpError = null,
  linkedinStatus = null,
  linkedinError = null,
  extraTokens = [],
}) {
  const metaEntries = integrations.filter((entry) => META_ADS_IDS.has(entry.id));
  const others = integrations.filter((entry) => !META_ADS_IDS.has(entry.id));
  const seen = new Set(others.map((entry) => entry.id));
  const covered = collectCoveredPlatforms(integrations);
  const overrides = { gbpLocations, gbpError, linkedinStatus, linkedinError };
  const tokenList = extraTokens || [];
  const tokenByPlatform = new Map(tokenList.map((t) => [String(t.platform || "").toLowerCase(), t]));

  const items = others.map((entry) => applyTokenExpiryHint(buildSingleItem(entry, overrides), tokenByPlatform));
  if (metaEntries.length > 0) items.push(buildMetaGroupItem(metaEntries));
  appendMissingOAuthItems(items, seen, overrides);
  appendUncoveredTokens(items, tokenList, covered);

  return items.map((item) => withExpiry(item, linkedinStatus)).sort(compareHubItems);
}

function matchesSearch(item, needle) {
  if (!needle) return true;
  const haystack = [
    item.name,
    item.categoryLabel,
    item.description,
    item.problemMessage,
    ...(item.tags || []),
    ...(item.usedBy || []),
    ...(item.parts || []).map((p) => p.label),
    ...(item.env || []).map((e) => e.key),
  ].join(" ").toLowerCase();
  return haystack.includes(needle);
}

export function filterHubItems(items, categoryKey, query) {
  const needle = String(query || "").trim().toLowerCase();
  return items.filter((item) => {
    if (categoryKey === "needs_attention") {
      if (item.state !== "needs_attention" && item.state !== "expiring") return false;
    } else if (categoryKey !== "all" && CATEGORY_TAB[item.category] !== categoryKey) {
      return false;
    }
    return matchesSearch(item, needle);
  });
}

export function summarizeHubCounts(items) {
  let connected = 0;
  let needsAttention = 0;
  let notSetUp = 0;
  for (const item of items) {
    if (item.state === "connected") connected += 1;
    else if (item.state === "needs_attention" || item.state === "expiring") needsAttention += 1;
    else notSetUp += 1;
  }
  return { total: items.length, connected, needsAttention, notSetUp };
}
