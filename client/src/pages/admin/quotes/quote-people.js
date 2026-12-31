// admin-ui-standard: v1
// Quotes lists people (owner 2026-12-25): a lead and its estimates are one row, and an estimate with no open lead is a
// row of its own. Pure: no React, no fetches. docs/design/decisions/2026-12-25-quotes-are-one-list-of-people.md
import { STILL_DECIDING_HELP, CALL_OUTCOMES, lastEngagementMs, staffFollowedUp } from "@estimate-call-today";
import { TIMEZONE, etDateString, formatETDateTime } from "../../../lib/timezone";
import { isPickReasonEstimate } from "../PipelineAnalytics";

const OUT = ["sent", "viewed"];
const UNSENT = ["draft", "send_failed"];
const LIVE = [...UNSENT, "scheduled", "sending", ...OUT];
const CLOSED_LEAD = ["won", "lost", "unresponsive", "disqualified", "duplicate", "handled"];

const digits = (phone) => String(phone || "").replace(/\D/g, "").slice(-10);
const phoneKey = (phone) => (digits(phone).length === 10 ? digits(phone) : "");
const sentence = (code) => { const words = String(code).replace(/_/g, " "); return words[0].toUpperCase() + words.slice(1); };
const time = (stamp) => { const at = Date.parse(stamp); return Number.isNaN(at) ? 0 : at; };

/** An estimate someone still has to do something about. A draft goes with its lead when that lead is closed. */
export function isOpenEstimate(e) {
  if (e.archivedAt) return false;
  if (UNSENT.includes(e.status) && CLOSED_LEAD.includes(e.leadStatus)) return false;
  return LIVE.includes(e.status) || (e.status === "accepted" && Boolean(e.needsScheduling));
}

export const isOutWithCustomer = (e) => Boolean(e) && !e.archivedAt && OUT.includes(e.status);

const fullName = (lead) => [lead.first_name, lead.last_name].filter(Boolean).join(" ").trim().toLowerCase();
const samePerson = (a, b) => a.id === b.id || Boolean((a.customer_id && a.customer_id === b.customer_id) || (fullName(a) && fullName(a) === fullName(b)));

const onePerson = (a, b) => (a.customer_id && a.customer_id === b.customer_id)
  || (Boolean(phoneKey(a.phone)) && phoneKey(a.phone) === phoneKey(b.phone) && samePerson(a, b));
// Two customers never share a row, whatever a lead with no customer has in common with both.
const oneCustomer = (leads) => new Set(leads.map((lead) => lead.customer_id).filter(Boolean)).size < 2;

// What two leads must have in common before onePerson can call them one.
const keysOf = (lead) => [lead.customer_id && `customer:${lead.customer_id}`, phoneKey(lead.phone) && `phone:${phoneKey(lead.phone)}`].filter(Boolean);

// Someone who asked more than once is one row with all their open leads. A closed lead stays a row of its own.
function leadGroups(leads) {
  const isOpen = (lead) => !CLOSED_LEAD.includes(lead.status);
  const groups = new Map(); // place in the list -> one person's leads
  const placesOf = new Map(); // key -> places of the open groups that have it, so a lead is compared only with those
  let place = 0;
  new Map(leads.map((lead) => [lead.id, lead])).forEach((lead) => {
    // A lead can connect two groups, so it takes in every one it matches, whatever order they came in.
    let mine = [lead];
    const near = isOpen(lead) ? keysOf(lead).flatMap((key) => [...(placesOf.get(key) || [])]) : [];
    [...new Set(near)].sort((a, b) => a - b).forEach((at) => {
      const theirs = groups.get(at);
      if (!oneCustomer([...theirs, ...mine]) || !theirs.some((other) => onePerson(other, lead))) return;
      mine = [...theirs, ...mine];
      groups.delete(at);
      theirs.flatMap(keysOf).forEach((key) => placesOf.get(key).delete(at));
    });
    place += 1;
    groups.set(place, mine);
    if (isOpen(lead)) mine.flatMap(keysOf).forEach((key) => placesOf.set(key, (placesOf.get(key) || new Set()).add(place)));
  });
  return [...groups.values()];
}

// The lead an estimate belongs to: its own link first, then the customer, then a phone that only one person has. Two
// different people who share a phone stay two rows, and an estimate with nothing but that phone is a row of its own.
function leadFinder(leads) {
  const by = { estimate: new Map(), id: new Map(), customer: new Map(), phone: new Map() };
  const add = (map, key, lead) => { if (key && !map.has(key)) map.set(key, lead); };
  leads.forEach((lead) => {
    add(by.id, lead.id, lead);
    add(by.estimate, lead.estimate_id, lead);
    add(by.customer, lead.customer_id, lead);
    const phone = phoneKey(lead.phone);
    const known = by.phone.get(phone);
    if (known && !samePerson(known, lead)) by.phone.set(phone, null);
    add(by.phone, phone, lead);
  });
  return (e) => {
    const linked = by.estimate.get(e.id) || by.id.get(e.leadId) || by.customer.get(e.customerId);
    if (linked) return linked;
    const called = by.phone.get(phoneKey(e.customerPhone));
    return called && !(called.customer_id && e.customerId) ? called : null;
  };
}

const ownKey = (e) => (e.customerId && `customer:${e.customerId}`) || (phoneKey(e.customerPhone) && `phone:${phoneKey(e.customerPhone)}`) || `estimate:${e.id}`;

// The estimate the row speaks for: one that was searched for, then an open one, then the newest.
function mainEstimate(estimates, found) {
  const rank = (e) => (found.has(e.id) ? 2 : 0) + (isOpenEstimate(e) ? 1 : 0);
  return [...estimates].sort((a, b) => rank(b) - rank(a) || time(b.createdAt) - time(a.createdAt))[0] || null;
}

/**
 * @param {object[]} leads      the leads the list shows
 * @param {object[]} openLeads  every open lead, so an estimate that was searched for finds its lead
 * @param {object[]} found      the estimates the list shows
 * @param {object[]} estimates  every estimate read, so a person's others are inside the row
 */
export function groupPeople({ leads, openLeads = [], found, estimates }) {
  const known = [...openLeads, ...leads];
  const leadOf = leadFinder([...leads, ...openLeads]);
  const groupOf = new Map(leadGroups(known).flatMap((group) => group.map((lead) => [lead.id, group])));
  const foundIds = new Set(found.map((e) => e.id));
  const people = new Map();
  const personFor = (lead, e) => {
    const group = lead ? groupOf.get(lead.id) : [];
    const key = lead ? `lead:${group[0].id}` : ownKey(e);
    if (!people.has(key)) people.set(key, { key, leads: group, estimates: [], shown: false });
    return people.get(key);
  };
  leads.forEach((lead) => { personFor(lead).shown = true; });
  const all = new Map([...found, ...estimates].map((e) => [e.id, e]));
  all.forEach((e) => {
    const person = personFor(leadOf(e), e);
    person.estimates.push(e);
    person.shown = person.shown || foundIds.has(e.id);
  });
  return [...people.values()].filter((p) => p.shown).map(({ shown, ...person }) => {
    const estimate = mainEstimate(person.estimates, foundIds);
    // The row speaks for the lead its estimate belongs to, then one with a full name, then the newest.
    const quoted = estimate && leadOf(estimate);
    const own = (lead) => (lead.id === quoted?.id ? 2 : 0) + (lead.last_name ? 1 : 0);
    const mine = [...person.leads].sort((a, b) => own(b) - own(a) || time(b.first_contact_at) - time(a.first_contact_at));
    return { ...person, leads: mine, lead: mine[0] || null, estimate, last: lastEvent(mine, person.estimates) };
  });
}

const amount = (p) => Number(p.estimate?.monthlyTotal) || Number(p.estimate?.onetimeTotal) || 0;
const ORDERS = {
  newest: (a, b) => b.last.at - a.last.at,
  oldest: (a, b) => a.last.at - b.last.at,
  "amount-desc": (a, b) => amount(b) - amount(a),
  "amount-asc": (a, b) => amount(a) - amount(b),
};
/** Whoever something happened with last comes first, unless the search asks for another order. Call today runs longest waiting first. */
export function orderPeople(people, { list, sort } = {}) {
  if (list === "call_today") return [...people].sort((a, b) => (lastEngagementMs(a.estimate || {}) ?? Infinity) - (lastEngagementMs(b.estimate || {}) ?? Infinity));
  return [...people].sort(ORDERS[sort] || ORDERS.newest);
}

const EVENT_TIME = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
export const eventTime = (at) => formatETDateTime(new Date(at), EVENT_TIME);
// The same words from one formatter: the list writes thousands of times on every key, and a new formatter each time froze phones.
const listTime = new Intl.DateTimeFormat("en-US", { timeZone: TIMEZONE, ...EVENT_TIME });

function openedLine(e, when) {
  return e.viewCount > 1 ? `Opened ${e.viewCount} times, last ${when}` : `Opened ${when}`;
}
function sentLine(e, when) {
  return isOutWithCustomer(e) && !e.viewedAt ? `Sent ${when}, not opened` : `Sent ${when}`;
}
const outcomeWord = (key) => CALL_OUTCOMES.find((o) => o.key === key)?.label;
const helpWord = (key) => (Object.hasOwn(STILL_DECIDING_HELP, String(key)) ? STILL_DECIDING_HELP[key] : null);

function estimateEvents(e) {
  const help = helpWord(e.stillDeciding?.reason);
  const outcome = outcomeWord(e.lastCallOutcome?.outcome);
  return [
    [e.createdAt, (when) => (e.status === "draft" ? `Draft made ${when}` : `Estimate made ${when}`)],
    [e.sentAt, (when) => sentLine(e, when)],
    [e.lastViewedAt || e.viewedAt, (when) => openedLine(e, when)],
    [e.lastCalledAt, (when) => `Called ${when}`],
    [e.lastStaffFollowUpAt, (when) => `Followed up ${when}`],
    [outcome && e.lastCallOutcome.at, (when) => `${outcome}, ${when}`],
    [help && e.stillDeciding.at, (when) => `Still deciding, ${help}, ${when}`],
    [e.acceptedAt, (when) => `Won ${when}`],
    [e.declinedAt, (when) => `Lost ${when}`],
    [e.status === "expired" && e.expiresAt, (when) => `Expired ${when}`],
  ];
}

// The server keeps how long the first answer took, so the time of it is that long after the lead came in.
const answeredAt = (lead) => (lead.response_time_minutes != null && lead.first_contact_at
  ? new Date(time(lead.first_contact_at) + Number(lead.response_time_minutes) * 60000).toISOString() : null);
const leadEvents = (lead) => [
  [lead.first_contact_at, (when) => `Asked ${when}`],
  [answeredAt(lead), (when) => `Answered ${when}`],
];

/** The first follow-up still owed, or undefined. A quote sent that day or later, or a talk after it was due, settles it. */
export function followUpOwed({ leads, estimates }) {
  const day = (stamp) => etDateString(new Date(stamp));
  const settled = ({ next_follow_up_at: due, ...lead }) => (
    estimates.some((e) => e.sentAt && day(e.sentAt) >= day(due))
    || [answeredAt(lead), lead.last_called_at, ...estimates.flatMap((e) => [e.lastCalledAt, e.lastStaffFollowUpAt])].some((at) => time(at) > time(due))
  );
  return leads.filter((lead) => lead.next_follow_up_at && !settled(lead)).map((lead) => lead.next_follow_up_at)
    .sort((a, b) => time(a) - time(b))[0];
}

/** What happened last with a person, on any of their estimates, with its date and time: "Sent Dec 21, 11:30 AM, not opened". A time still ahead is not an event. */
export function lastEvent(leads, estimates, now = Date.now()) {
  let last = { at: 0, text: "" };
  for (const [stamp, say] of [...leads.flatMap(leadEvents), ...estimates.flatMap(estimateEvents)]) {
    const at = time(stamp);
    if (at && at <= now && at >= last.at) last = { at, text: say(listTime.format(at)) };
  }
  return last;
}

const ESTIMATE_STAGE = {
  draft: "Draft", send_failed: "Send failed", sending: "Sending", scheduled: "Scheduled", sent: "Sent", viewed: "Sent",
  accepted: "Won", declined: "Lost", expired: "Expired",
};
export const estimateStage = (e) => (e.archivedAt ? "Archived" : ESTIMATE_STAGE[e.status] || "Draft");

export const stageWord = sentence;

export const isUrgent = ({ leads, estimates }) => leads.some((lead) => lead.urgency === "urgent") || estimates.some((e) => e.isPriority && isOpenEstimate(e));

// Why a lead's draft is not ready to send.
const DRAFT_HOLD_LABELS = {
  lawn_treatment_not_picked: "Pick lawn treatment",
  large_pool_cage: "Large pool cage",
  property_type_unresolved: "Confirm home type",
  stories_estimated: "Confirm stories",
  home_size_above_public_limit: "Large home (>20k sf)",
  open_parcel_basis_unconfirmed_footprint: "Confirm bed area",
  low_confidence_turf_requires_field_verification: "Confirm lawn area",
  zero_turf_verified: "No turf verified",
  termite_bait_county_photo_disagree: "Check station count",
  termite_bait_photo_unavailable: "Check station count",
  termite_bait_cage_unconfirmed: "Check station count",
  termite_bait_length_unusual: "Check station count",
};
/** What to check before a lead's draft can go out, or "". */
export function draftHold(lead, e) {
  const preview = lead?.estimate_preview;
  if (!e || lead?.estimate_id !== e.id || !UNSENT.includes(e.status) || !preview || preview.sendReady) return "";
  const reason = preview.quoteRequiredReason;
  if (!reason) return "Check draft";
  return DRAFT_HOLD_LABELS[reason] || sentence(reason);
}

const OPENED_OFTEN = 3;
/** The buttons of a row, next step first, then most used to least (owner 2026-12-25). PersonRow leaves out what does not apply. */
export function buttonOrder({ estimate: e }) {
  if (!e) return ["call", "text", "estimate", "book", "history"];
  if (e.archivedAt) return ["unarchive", "call", "text", "estimate", "history"];
  if (UNSENT.includes(e.status)) return ["send", "review", "remove", "call", "text", "edit", "book", "history"];
  if (e.status === "accepted") return ["book", "price", "call", "text", "link", "estimate", "history"];
  if (isPickReasonEstimate(e)) return ["reason", "extend", "call", "text", "estimate", "history"];
  if (!OUT.includes(e.status)) return ["estimate", "call", "text", "extend", "history"];
  const rest = ["resend", "edit", "copy", "history"];
  if (e.viewCount >= OPENED_OFTEN) return ["book", "call", "text", "follow", ...rest];
  if (e.viewedAt || e.status === "viewed") return ["text", "call", "follow", "book", ...rest];
  return ["call", "text", "follow", "resend", "book", "edit", "copy", "history"];
}

export const canFollowUp = (e) => isOutWithCustomer(e) && !e.undeliveredSelfServe && !staffFollowedUp(e);
