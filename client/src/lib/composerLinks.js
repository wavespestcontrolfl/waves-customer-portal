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
].map((link) => ({ category: "customer", ...link }));

// Member self-booking links (kept in sync with customer-link-tools.js
// PORTAL_LINKS; grouped under "Booking & quotes" in Quick Links).
export const STATIC_BOOKING_LINKS = [
  {
    key: "member_book",
    name: "Member self-booking (all services)",
    url: "portal.wavespestcontrol.com/book",
    clause: "Pick a date and time for your visit here",
    keywords: "book booking schedule member existing customer waveguard self-book visit",
  },
  {
    key: "member_book_rodent",
    name: "Member book — Rodent",
    url: "portal.wavespestcontrol.com/book?service=rodent",
    clause: "Pick a time for your rodent visit here",
    keywords: "book booking schedule member rodent mice mouse rat trap exclusion",
  },
  {
    key: "member_book_pest",
    name: "Member book — Pest Control",
    url: "portal.wavespestcontrol.com/book?service=pest_control",
    clause: "Pick a time for your pest control visit here",
    keywords: "book booking schedule member pest control ant roach bug spider",
  },
  {
    key: "member_book_lawn",
    name: "Member book — Lawn Care",
    url: "portal.wavespestcontrol.com/book?service=lawn_care",
    clause: "Pick a time for your lawn care visit here",
    keywords: "book booking schedule member lawn turf grass weed fertilizer",
  },
  {
    key: "member_book_mosquito",
    name: "Member book — Mosquito",
    url: "portal.wavespestcontrol.com/book?service=mosquito",
    clause: "Pick a time for your mosquito visit here",
    keywords: "book booking schedule member mosquito barrier yard",
  },
  {
    key: "member_book_termite",
    name: "Member book — Termite",
    url: "portal.wavespestcontrol.com/book?service=termite",
    clause: "Pick a time for your termite inspection here",
    keywords: "book booking schedule member termite inspection wdo bait",
  },
].map((link) => ({ ...link, category: "booking" }));

// Append a static link clause to the composer body (empty body gets the
// clause alone). Returns the body unchanged when the URL is already present
// — a second click must not stack a duplicate link.
// A how-to guide row (`steps`) is matched on its title line instead: the
// guides share deep links, so a URL match would refuse a second guide.
export function appendStaticLinkClause(body, { url, clause, guide = null, category = null, phone = null }) {
  const b = String(body || "");
  if (staticLinkPresent(b, guide || { url, category, phone })) return b;
  if (!b.trim()) return clause;
  return `${b.replace(/\s+$/, "")}\n\n${clause}`;
}

// Whether a static row is already in the draft (see appendStaticLinkClause).
// A URL counts only as a whole link: the login link is a prefix of every
// login?next= link, and a guide's deep link must not read as "Portal login".
// A referral partner may have no URL (phone-only), so match on phone or URL.
export function staticLinkPresent(body, link) {
  if (Array.isArray(link.steps)) return howToGuidePresent(body, link);
  const text = String(body || "");
  if (link.category === "partners") {
    const phone = String(link.phone || "").trim();
    if (phone && text.includes(phone)) return true;
  }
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
// how-to guide row renders its numbered steps. A referral partner row carries
// its complete customer-facing clause (phone + optional URL + disclaimer).
export function libraryLinkClause(link) {
  if (Array.isArray(link.steps)) return howToGuideText(link);
  if (link.category === "partners") {
    return String(link.clause || "").trim() || `${link.name || "Referral partner"}${link.phone ? `, ${link.phone}` : ""}`;
  }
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

// Canonical presence check for tracked customer bearer links: operators edit
// bodies, and a case-changed hostname or a dropped https:// still carries
// the SAME live token — an exact `includes` would treat that edit as a
// deletion, forget the tracking entry, and let a later recipient change
// send the previous customer's link unguarded. Compare scheme-stripped and
// lowercased on both sides (a case-mangled token path is a dead link, but
// the entry then simply lingers tracked until the line is stripped).
function linkFragment(url) {
  return String(url || "").replace(/^https?:\/\//i, "").toLowerCase();
}
export function bodyHasLink(body, url) {
  const frag = linkFragment(url);
  return !!frag && String(body || "").toLowerCase().includes(frag);
}

export function stripLinkLines(body, url) {
  const frag = linkFragment(url);
  if (!frag) return body;
  return body
    .split("\n")
    .filter((l) => !l.toLowerCase().includes(frag))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Takes the link out wherever bodyHasLink finds it (scheme optional, case
// ignored) and keeps the words around it.
export function removeLink(body, url) {
  const text = String(body || "");
  const frag = linkFragment(url);
  if (!frag) return text;
  const pattern = frag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?:https?://)?${pattern}`, "gi"), "");
}

// A clause that already names Waves skips the "it's Waves." intro: say Waves
// once (owner ruling 2026-09-28).
const SAYS_WAVES_RE = /\bWaves\b/;

// Personalized empty-composer prefill for the generic minted links, in
// Communications and the schedule's message sheet (Communications' reschedule /
// re-service builders stay specialized). `clause` is the
// server's ready-made sentence, trimmed of its trailing clause newlines.
// Same plain-ASCII template rule as the builders above.
export function buildCustomerLinkPrefill({ firstName, clause }) {
  const first = String(firstName || "").trim();
  const line = String(clause || "").trim();
  if (!first || !line) return null;
  return SAYS_WAVES_RE.test(line) ? `Hi ${first}! ${line}` : `Hi ${first}, it's Waves. ${line}`;
}

// The note shown after a minted customer link goes into a draft, by kind: Communications'
// Insert Link and the schedule stop menu's Quick links.
export const CUSTOMER_LINK_NOTES = {
  review_request: (d) => `Review request added — personal link${d.firstName ? ` for ${d.firstName}` : ""}${d.channel === "both" ? "; the email goes out when you send" : ""}.`,
  pay_balance: (d) =>
    d.balance
      ? `Pay link added — $${Number(d.balance.total).toFixed(2)} open across ${d.balance.count === 1 ? "1 invoice" : `${d.balance.count} invoices`}.`
      : "Pay link added.",
  estimate: (d) => `Estimate link added${d.estimate?.serviceType ? ` — ${d.estimate.serviceType}` : ""}.`,
  referral: (d) => `Referral link added${d.firstName ? ` — ${d.firstName}'s personal link` : ""}.`,
  consultation: (d) => `Consultation link added${d.firstName ? ` for ${d.firstName}` : ""}.`,
  autopay_setup: () => "Auto Pay setup link added — nothing is charged until they save a payment method.",
  appointment: (d) => `Appointment page link added${d.appointment?.scheduledDate ? ` — visit on ${d.appointment.scheduledDate}` : ""}.`,
  card_request: (d) =>
    `Card request link added${d.appointment?.scheduledDate ? ` for the ${d.appointment.scheduledDate} visit` : ""} — nothing is charged until they save a card.`,
  prep_guide: (d) =>
    `Prep guide link added${d.prep?.label ? ` — ${d.prep.label}` : ""}${d.prep?.scheduledDate ? ` on ${d.prep.scheduledDate}` : ""}.`,
  service_report: (d) => `Service report link added${d.report?.serviceDate ? ` — visit on ${d.report.serviceDate}` : ""}.`,
  contract: (d) =>
    `Contract signing link added${d.contract?.title ? ` — ${d.contract.title}` : ""}.`,
  statement: (d) =>
    d.statement
      ? `Statement pay link added — ${d.statement.number}, $${Number(d.statement.total).toFixed(2)} for ${d.statement.payerName}.`
      : "Statement pay link added.",
  receipt: (d) => `Receipt link added${d.receipt?.invoiceNumber ? ` — invoice ${d.receipt.invoiceNumber}` : ""}${d.receipt?.paidAt ? `, paid ${d.receipt.paidAt}` : ""}.`,
  project_report: (d) => `Project report link added${d.projectReport?.title ? ` — ${d.projectReport.title}` : ""}${d.projectReport?.projectDate ? ` (${d.projectReport.projectDate})` : ""}.`,
};

// The review request's channels (owner ruling 2026-09-03: text, email or both, the operator's choice), as
// Communications' Insert Link sheet and the schedule stop menu offer them.
export const LINK_CHANNELS = [
  ["sms", "Text", "Puts the link in this message"],
  ["email", "Email", "Sends the review email now"],
  ["both", "Both", "Link here, and the email goes out when you send"],
];

// Both-channel review ask: the /sms response says whether the email copy went.
export function reviewEmailNote(outcome) {
  if (!outcome) return "";
  if (outcome.sent) return " Review request emailed too.";
  const why = {
    text_not_sent: "the text did not go out, so the email was held back",
    no_email: "no email on file",
    email_off: "review emails are off in their preferences",
    email_blocked: "the address is suppressed",
    prefs_unavailable: "preferences could not be read",
    email_not_attempted: "the text went out but its delivery could not be recorded, so the email was held back — send it from Quick Links",
    email_uncertain: "it may or may not have gone out — check the customer's email log before sending it again",
    already_reviewed: "this customer is already marked as having left a review",
  }[outcome.reason] || "it could not be sent";
  return ` Review email skipped — ${why}.`;
}
