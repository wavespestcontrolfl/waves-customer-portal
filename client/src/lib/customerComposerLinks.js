// The customer links a staff text can carry: the Quick Links rows, and the words
// each made link goes into the box with. Shared by every text message box.
import { STATIC_BOOKING_LINKS, STATIC_COMPOSER_LINKS, CUSTOMER_LINK_NOTES, buildCustomerLinkPrefill } from "./composerLinks";
import { HOW_TO_CAPTION, HOW_TO_GUIDE_LINKS } from "./howToGuides";
import { TEXT_ONLY_LINK_KEYS } from "./quickLinkCodes";

export const LINK_SHEET_GROUP_CAPTIONS = {
  partners: "Local pros you refer out — inserts name, phone, and optional link",
  howto: HOW_TO_CAPTION,
  website: "Every wavespestcontrol.com page, synced nightly from the sitemap",
};

// Personalized compose prefill for the link-insert buttons. Only used when
// the composer is EMPTY — an operator-typed draft gets the bare server
// clause appended instead, so the greeting never lands mid-message. Returns
// null when there is no first name to greet with (fall back to the clause).
// The TEMPLATE copy stays plain ASCII on purpose — an em dash or curly
// quote silently flips the SMS to UCS-2 and cuts each segment from 160 to
// 70 chars. Dynamic values (name, service type) pass through untouched: a
// customer named José still gets greeted correctly, and the operator sees
// the resulting body (and char count) before sending.
// Say "Waves" once (owner ruling 2026-09-28). These bodies send as custom
// copy, so the server's template brand dedupe never sees them: a service
// name that itself starts with "Waves " (the catalog's "Waves Assessment")
// drops the prefix, and a clause that already names Waves skips the
// "it's Waves." intro (buildCustomerLinkPrefill, lib/composerLinks.js).
function withoutBrandPrefix(value) {
  return String(value || "").replace(/^Waves\s+/, "");
}

export function buildReschedulePrefill({ firstName, day, serviceType, url }) {
  const first = String(firstName || "").trim();
  if (!first || !url) return null;
  const service = withoutBrandPrefix(serviceType);
  return `Hi ${first}, it's Waves. Reschedule your ${day}${
    service ? ` ${service}` : ""
  } visit here: ${url}`;
}

export function buildReservicePrefill({ firstName, laneLabel, url }) {
  const first = String(firstName || "").trim();
  if (!first || !url) return null;
  const lane = withoutBrandPrefix(laneLabel);
  return `Hi ${first}, it's Waves. Book your free${
    lane ? ` ${lane}` : ""
  } re-service here: ${url}`;
}

// Moving link text (owner 2026-11-02): fixed words, no price.
export function buildMovingPrefill({ firstName, url }) {
  const first = String(firstName || "").trim();
  if (!first || !url) return null;
  return `Hi ${first}, it's Waves. Moving? Tell us your new address and move dates here: ${url}`;
}

// The Quick Links sheet's "For this customer" rows. reschedule/reservice
// keep their dedicated endpoints; the other minted kinds go through
// POST /admin/communications/customer-link. portal_login is the one static
// row in the group — same link for everyone, scheme-less per the SMS
// link policy for portal hosts. Keywords feed the sheet's search.
export const CUSTOMER_COMPOSER_LINKS = [
  { key: "reschedule", name: "Reschedule link", keywords: "appointment move change visit time", dynamic: true },
  { key: "reservice", name: "Re-service link", keywords: "free callback between visit retreat", dynamic: true },
  { key: "moving", name: "Moving link", keywords: "moving move relocating new address new home moved", dynamic: true },
  // Review requests send by SMS only (owner ruling 2026-12-21): 1-tap inserts the personal link.
  { key: "review_request", name: "Review request", keywords: "rate rating feedback stars ask google", dynamic: true },
  { key: "pay_balance", name: "Pay balance link", keywords: "pay payment invoice bill billing owe money", dynamic: true },
  { key: "estimate", name: "Latest estimate link", keywords: "estimate proposal open pending price quote", dynamic: true },
  { key: "referral", name: "Referral link", keywords: "refer friend neighbor share reward", dynamic: true },
  { key: "consultation", name: "Free consultation", description: "Pick a time page for this lead. 14-day link.", keywords: "consultation inspection lead book adam free visit assessment", dynamic: true },
  { key: "autopay_setup", name: "Auto Pay setup link", keywords: "autopay auto pay card on file save payment method bank ach enroll secure", dynamic: true },
  { key: "appointment", name: "Appointment page link", keywords: "appointment visit details confirm calendar upcoming next", dynamic: true },
  { key: "card_request", name: "Card request link", keywords: "card request secure appointment hold card on file first visit", dynamic: true },
  { key: "prep_guide", name: "Upcoming visit prep link", category: "guides", description: "Insert the prep link for this customer's upcoming visit", keywords: "prep prepare checklist flea bed bug cockroach roach treatment", dynamic: true },
  { key: "service_report", name: "Latest service report link", keywords: "report service report visit summary last recap", dynamic: true },
  { key: "contract", name: "Contract signing link", keywords: "contract sign signature agreement document esign", dynamic: true },
  { key: "statement", name: "Statement pay link", keywords: "statement payer bill-to property manager builder net30 pay", dynamic: true },
  { key: "receipt", name: "Latest receipt link", keywords: "receipt paid payment record proof bookkeeping refund", dynamic: true },
  { key: "project_report", name: "Project report link", keywords: "project report wdo termite inspection specialty findings pdf", dynamic: true },
  ...STATIC_COMPOSER_LINKS,
].map((l) => ({ category: "customer", ...l }));

// The customer rows this login can use now. The office needs a recipient; a technician needs a customer record (the
// server makes a link only for a customer they may text), and has only the codes until texting is switched on for
// technicians, so not the rows that go out by text only.
export function customerLinkRows({ isAdmin, recipient, customerId, techTexts, receiptLinks, consultationLinks }) {
  const canMake = isAdmin ? Boolean(recipient) : Boolean(recipient && customerId);
  const hidden = { receipt: !receiptLinks, consultation: !consultationLinks };
  return CUSTOMER_COMPOSER_LINKS.filter((l) => !l.dynamic || (canMake && !hidden[l.key] && (isAdmin || techTexts || !TEXT_ONLY_LINK_KEYS.includes(l.key))))
    .map((l) => (l.dynamic ? { ...l, noCode: TEXT_ONLY_LINK_KEYS.includes(l.key), codeOnly: !isAdmin && !techTexts } : l));
}

// The sheet's full list: the customer group first, then the rows that are the same for everyone.
// `library` is what useLinkLibrary read.
export function quickLinkRows({ isAdmin, recipient, customerId, library }) {
  return [
    ...customerLinkRows({ isAdmin, recipient, customerId, techTexts: library.techLinkTextsEnabled,
      receiptLinks: library.receiptLinksEnabled, consultationLinks: library.consultationLinksEnabled }),
    ...library.referralPartners,
    ...STATIC_BOOKING_LINKS,
    ...HOW_TO_GUIDE_LINKS,
    ...library.labels,
    ...(library.links || []),
  ];
}

const describeReschedule = (d) => {
  // Noon anchor keeps the Y-M-D string on its own calendar day in every
  // US zone (same idiom as the server's reschedule confirmation copy).
  const day = new Date(`${d.appointment.scheduledDate}T12:00:00`)
    .toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  const { serviceType } = d.appointment;
  return {
    clause: (d.line || "").trim() || `Reschedule online: ${d.url}`,
    prefill: buildReschedulePrefill({ firstName: d.firstName, day, serviceType, url: d.url }),
    note: `Reschedule link added — points to the ${day}${serviceType ? ` ${serviceType}` : ""} visit.`,
  };
};

const describeReservice = (d) => {
  const laneLabel = Array.isArray(d.lanes) && d.lanes.length ? d.lanes.join(" + ") : null;
  return {
    clause: (d.line || "").trim() || `Book your free re-service: ${d.url}`,
    prefill: buildReservicePrefill({ firstName: d.firstName, laneLabel, url: d.url }),
    note: `Re-service link added${laneLabel ? ` — covers the ${laneLabel} plan` : ""}.`,
  };
};

const describeMoving = (d) => ({
  clause: `Moving? Tell us your new address and move dates here: ${d.url}`,
  prefill: buildMovingPrefill({ firstName: d.firstName, url: d.url }),
  note: "Moving link added.",
});

// A standalone line (Auto Pay: the reviewed SMS template, already greeted) goes in as-is.
const describeOther = (d, kind, channel) => {
  const clause = String(d.line || "").trim() || `${d.url}`;
  return {
    clause,
    prefill: d.standalone ? clause : buildCustomerLinkPrefill({ firstName: d.firstName, clause }),
    note: (CUSTOMER_LINK_NOTES[kind] || (() => "Link added."))({ ...d, channel }),
  };
};

const DESCRIBE = { reschedule: describeReschedule, reservice: describeReservice, moving: describeMoving };

/**
 * A made link's words. `clause` joins a typed draft; `prefill` (null with no
 * first name to greet) fills an empty box; `note` is the result line.
 */
export const describeCustomerLink = (kind, d, channel) => (DESCRIBE[kind] || describeOther)(d, kind, channel);
