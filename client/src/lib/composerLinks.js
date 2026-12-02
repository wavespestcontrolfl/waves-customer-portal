import { howToGuidePresent, howToGuideText } from "./howToGuides";

export const STATIC_COMPOSER_LINKS = [
  {
    key: "portal_login",
    name: "Portal login",
    url: "portal.wavespestcontrol.com/login",
    clause: "Manage your account and appointments here",
    keywords: "portal login account app sign in manage",
  },
  // Cancellation lands IN the portal (owner ruling 2026-09-03): the cancel
  // flow lives on the My Plan tab behind login, so the link is the login
  // page with the plan tab as its post-login destination (LoginPage's
  // safeNextPath honors ?next=; same encoded form the project emails use).
  {
    key: "cancel_plan",
    name: "Cancel plan link",
    url: "portal.wavespestcontrol.com/login?next=%2F%3Ftab%3Dplan",
    clause: "You can review or cancel your plan from your account here",
    keywords: "cancel cancellation stop plan end service quit",
  },
  // Member self-booking links (kept in sync with customer-link-tools.js
  // PORTAL_LINKS; grouped under "Booking & quotes" in Quick Links).
  {
    key: "member_book",
    name: "Member self-booking (all services)",
    url: "portal.wavespestcontrol.com/book",
    clause: "Pick a date and time for your visit here",
    keywords: "book booking schedule member existing customer waveguard self-book visit",
    category: "booking",
  },
  {
    key: "member_book_rodent",
    name: "Member book — Rodent",
    url: "portal.wavespestcontrol.com/book?service=rodent",
    clause: "Pick a time for your rodent visit here",
    keywords: "book booking schedule member rodent mice mouse rat trap exclusion",
    category: "booking",
  },
  {
    key: "member_book_pest",
    name: "Member book — Pest Control",
    url: "portal.wavespestcontrol.com/book?service=pest_control",
    clause: "Pick a time for your pest control visit here",
    keywords: "book booking schedule member pest control ant roach bug spider",
    category: "booking",
  },
  {
    key: "member_book_lawn",
    name: "Member book — Lawn Care",
    url: "portal.wavespestcontrol.com/book?service=lawn_care",
    clause: "Pick a time for your lawn care visit here",
    keywords: "book booking schedule member lawn turf grass weed fertilizer",
    category: "booking",
  },
  {
    key: "member_book_mosquito",
    name: "Member book — Mosquito",
    url: "portal.wavespestcontrol.com/book?service=mosquito",
    clause: "Pick a time for your mosquito visit here",
    keywords: "book booking schedule member mosquito barrier yard",
    category: "booking",
  },
  {
    key: "member_book_termite",
    name: "Member book — Termite",
    url: "portal.wavespestcontrol.com/book?service=termite",
    clause: "Pick a time for your termite inspection here",
    keywords: "book booking schedule member termite inspection wdo bait",
    category: "booking",
  },
].map((link) => ({ category: "customer", ...link }));

// Append a static link clause to the composer body (empty body gets the
// clause alone). Returns the body unchanged when the URL is already present
// — a second click must not stack a duplicate link.
// A how-to guide row (`steps`) is matched on its title line instead: the
// guides share deep links, so a URL match would refuse a second guide.
export function appendStaticLinkClause(body, { url, clause, guide = null }) {
  const b = String(body || "");
  if (staticLinkPresent(b, guide || { url })) return b;
  if (!b.trim()) return clause;
  return `${b.replace(/\s+$/, "")}\n\n${clause}`;
}

// Whether a static row is already in the draft (see appendStaticLinkClause).
// A URL counts only as a whole link: the login link is a prefix of every
// login?next= link, and a guide's deep link must not read as "Portal login".
export function staticLinkPresent(body, link) {
  if (Array.isArray(link.steps)) return howToGuidePresent(body, link);
  const text = String(body || "");
  const url = String(link.url || "");
  if (!url) return false;
  for (let at = text.indexOf(url); at !== -1; at = text.indexOf(url, at + 1)) {
    // Sentence punctuation after the link still ends it ("...login.").
    if (/^[.,!?;:)]*(\s|$)/.test(text.slice(at + url.length))) return true;
  }
  return false;
}

// The rendered insert text for a library row: "{clause}: {url}" with the
// row's name standing in when no clause was authored (sitemap rows). A
// how-to guide row renders its numbered steps.
export function libraryLinkClause(link) {
  if (Array.isArray(link.steps)) return howToGuideText(link);
  const prefix = String(link.clause || "").trim() || String(link.name || "").trim() || "More info";
  return `${prefix}: ${link.url}`;
}

// ── Consultation-clause merge (shared with CustomerSmsPanel) ────────────
//
// Every consultation short link mints a FRESH short code on each insert (a
// new 14-day token), so a repeat insert can never recognize a prior one by
// exact URL match the way a static link (appendStaticLinkClause above)
// can — and an operator edit to even one character of the inserted URL
// makes that insert's OWN url unrecognizable too (Codex #4709 P2, both
// CustomerSmsPanel.jsx and CommunicationsPageV2.jsx). Extracted from
// CustomerSmsPanel's originally-reviewed combineAppendedDraft so both
// composers share one merge: exact remembered line → remembered line's
// URL still present → wording+host heuristic, with the replaced invite's
// own footer lines (e.g. "Reply STOP to opt out.") dropped so the new
// insertion never doubles them.

// The first http(s) URL a text contains, and the host it points at (scheme
// + path ignored). Scheme-free links count too (Codex #4709 P1): the SMS
// template renderer strips https://, so the real consultation line reads
// "wavespest.co/l/abc". A scheme-free match needs a dotted host AND a
// path, so ordinary prose ("it's Waves.") never reads as a URL.
// No regex lookbehind (Codex #4709 r5 P2): Safari/WKWebView before 16.4
// cannot parse it, and CustomerSmsPanel runs on phones. The boundary is a
// captured leading start-of-text or separator instead.
export function firstUrlIn(text) {
  const str = String(text || "");
  const withScheme = str.match(/https?:\/\/\S+/i);
  if (withScheme) return withScheme[0];
  const bare = str.match(/(^|[\s(<"'])((?:[a-z0-9-]+\.)+[a-z]{2,}\/\S+)/i);
  return bare ? bare[2] : null;
}
export function urlHost(url) {
  if (!url) return null;
  const withScheme = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  try { return new URL(withScheme).host.toLowerCase(); } catch { return null; }
}

export const CONSULTATION_WORDING_RE = /consultation/i;

// The single line inside a consultation addition that carries its URL —
// what's remembered by a caller (alongside its own draft persistence) and
// what combineAppendedDraft below matches on the NEXT insert. Pure: reads
// nothing, has no side effect.
export function consultationLineOf(addition) {
  const text = String(addition || "");
  const host = urlHost(firstUrlIn(text));
  if (!host) return null;
  const lines = text.split("\n");
  return lines.find((line) => urlHost(firstUrlIn(line)) === host) || lines[0];
}

// combineAppendedDraft is PURE — no storage reads or writes. `remembered`
// (the previously inserted consultation line, or null/undefined when
// nothing is remembered for the current recipient) must be resolved by the
// CALLER before any state update (Codex #4709 P1): React StrictMode runs a
// setState updater twice with the same previous draft, so an updater that
// read the remembered line and then overwrote it would see the NEW line on
// its second run and fail to strip the old link. Callers persist the draft
// and the new remembered line outside the updater.
// Which draft lines are the prior consultation clause: the remembered line
// verbatim, else any line still holding its URL, else consultation wording
// on the same short-link host.
function priorClauseMatcher(baseLines, remembered, host, rememberedPresent = remembered && baseLines.includes(remembered)) {
  const rememberedUrl = remembered ? firstUrlIn(remembered) : null;
  const rememberedUrlPresent = Boolean(rememberedUrl) && baseLines.some((line) => line.includes(rememberedUrl));
  return (line) => {
    if (rememberedPresent) return line === remembered;
    if (rememberedUrlPresent) return line.includes(rememberedUrl);
    return Boolean(host) && urlHost(firstUrlIn(line)) === host && CONSULTATION_WORDING_RE.test(line);
  };
}

// The remembered consultation clause removed from a draft — even when the
// operator edited its link (Codex #4709 r20 P2: a recipient change must not
// carry the previous lead's invite to the new recipient).
export function removeConsultationClause(existing, remembered) {
  const base = String(existing || "");
  if (!remembered) return base;
  const baseLines = base.split("\n");
  const isPrior = priorClauseMatcher(baseLines, remembered, urlHost(firstUrlIn(remembered)));
  if (!baseLines.some(isPrior)) return base;
  return baseLines.filter((line) => !isPrior(line)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function combineAppendedDraft(existing, addition, remembered) {
  if (!addition) return existing;
  const base = String(existing || "");
  const newHost = urlHost(firstUrlIn(addition));
  if (newHost) {
    // The remembered line is trusted only while it is still in the draft
    // verbatim (Codex #4709 r5 P2): an operator edit to that line leaves the
    // memory stale, and exact matching would then keep the old invite. Fall
    // back to the wording + host heuristic in that case.
    const rememberedPresent = remembered && base.split("\n").includes(remembered);
    // An EDITED remembered line is still found by its own link (Codex #4709
    // r10 P2) — the URL the operator did not change — so rewording the
    // invite ("inspection" for "consultation") never leaves the old bearer
    // behind. The wording + host heuristic is only for when nothing is
    // remembered at all.
    // ...and when the remembered URL itself was edited away (Codex #4709 r14
    // P2), the wording + host heuristic takes over.
    const baseLines = base.split("\n");
    const isPriorClauseLine = priorClauseMatcher(baseLines, remembered, newHost, rememberedPresent);
    // The replaced invite's own footer (the STOP line) goes with it, so the
    // new one is never doubled.
    const replacing = baseLines.some(isPriorClauseLine);
    const additionFooters = new Set(addition.split("\n").map((line) => line.trim()).filter((line) => line && !firstUrlIn(line)));
    const withoutPriorClause = baseLines
      .filter((line) => !isPriorClauseLine(line) && !(replacing && additionFooters.has(line.trim())))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return withoutPriorClause ? `${withoutPriorClause}\n\n${addition}` : addition;
  }
  const trimmedBase = base.replace(/\s+$/, "");
  return trimmedBase ? `${trimmedBase}\n\n${addition}` : addition;
}

