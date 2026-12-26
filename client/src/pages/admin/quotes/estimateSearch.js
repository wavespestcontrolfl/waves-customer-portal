// admin-ui-standard: v1
import { normalizeSearchText } from "@search-query";
import { etDateString } from "../../../lib/timezone";

// The one Estimates search box. It takes the list ("call today", "won"), the period ("this month") and the order
// ("oldest") out of what was typed; every other word is matched as text. It replaces the list buttons, Date and Sort
// (docs/design/decisions/2026-12-24-estimates-lists-are-typed.md).

// [list, the words a link or a row of the Open chart puts in the box, what else finds it]. The first match wins.
const LISTS = [
  ["call_today", "Call today", /\b(calls? today|today s calls|calls? list|to call)\b/],
  ["follow_up_overdue", "Follow-up overdue", /\bfollow ?ups?( overdue)?\b/],
  ["going_cold", "Going cold", /\bgoing cold\b/],
  ["pricing_warning", "Pricing warnings", /\bpricing warnings?\b/],
  ["pricing_risk", "Pricing risk", /\bpricing risks?\b/],
  ["missing_cogs", "Missing COGS", /\bmissing cogs\b/],
  ["low_margin", "Low margin", /\blow margins?\b/],
  ["pick_reason", "Needs reason", /\b((needs?|no|pick) (a )?)?reasons?\b/],
  ["awaiting_approval", "Awaiting", /\b(awaiting|waiting)( approval| answer)?\b/],
  ["drafts", "Drafts", /\bdrafts?\b/],
  ["won", "Won", /\bwon\b/],
  ["lost", "Lost", /\blost\b/],
  ["archived", "Archived", /\barchived?\b/],
  ["sent_group", "Sent", /\bsent\b/],
];

const DAY = 86400000;
const within = (from, to = 0) => (at, now) => now - at <= from * DAY && now - at >= to * DAY;
const dayOf = (at) => etDateString(new Date(at));
const monthOf = (at) => dayOf(at).slice(0, 7);
function monthBefore(at) {
  const [year, month] = monthOf(at).split("-").map(Number);
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
}
// The day before the ET date, counted on the calendar so a clock change cannot skip or repeat one.
const yesterdayOf = (now) => new Date(Date.parse(`${dayOf(now)}T12:00:00Z`) - DAY).toISOString().slice(0, 10);

const PERIODS = [
  [/\b(?:last |past )?(\d{1,3}) days?\b/, (found) => within(Number(found[1]))],
  [/\btoday\b/, () => (at, now) => dayOf(at) === dayOf(now)],
  [/\byesterday\b/, () => (at, now) => dayOf(at) === yesterdayOf(now)],
  [/\blast week\b/, () => within(14, 7)],
  [/\b(?:this |past )?week\b/, () => within(7)],
  [/\blast month\b/, () => (at, now) => monthOf(at) === monthBefore(now)],
  [/\b(?:this )?month\b/, () => (at, now) => monthOf(at) === monthOf(now)],
];

const SORTS = [
  ["oldest", /\boldest( first)?\b/],
  ["newest", /\bnewest( first)?\b/],
  ["amount-desc", /\b(highest|biggest|largest)( first| amount)?\b/],
  ["amount-asc", /\b(lowest|smallest|cheapest)( first| amount)?\b/],
];

export const estimateListWords = (list) => LISTS.find(([key]) => key === list)?.[1] || "";

// `list` is "all" and `period` and `sort` are null when nothing typed asks for one.
export function readEstimateSearch(text) {
  let words = normalizeSearchText(text);
  const take = (re) => {
    const found = words.match(re);
    if (found) words = words.replace(re, " ");
    return found;
  };
  const list = LISTS.find(([, , re]) => take(re))?.[0] || "all";
  let period = null;
  for (const [re, toPeriod] of PERIODS) {
    const found = !period && take(re);
    if (found) period = toPeriod(found);
  }
  const sort = SORTS.find(([, re]) => take(re))?.[0] || null;
  const asks = list !== "all" || Boolean(period || sort);
  return { list, period, sort, asks, words: words.trim().replace(/\s+/g, " ") };
}

// What is left to look for in the leads. An order ("oldest") or a period ("this month") narrows the leads read; neither
// is a name.
export function leadSearchWords(text) {
  const period = readEstimateSearch(text).period && PERIODS.find(([re]) => re.test(text.toLowerCase()));
  return [...SORTS.map(([, re]) => re), ...(period ? [period[0]] : [])]
    .reduce((words, re) => words.replace(new RegExp(re.source, "gi"), " "), text).trim().replace(/\s+/g, " ");
}

// Whether a lead came in during the typed period. One whose own name or address holds the typed words always counts.
export function leadInPeriod(lead, { period }, text, now = Date.now()) {
  if (!period) return true;
  const own = normalizeSearchText([lead.first_name, lead.last_name, lead.address, lead.city].filter(Boolean).join(" "));
  return period(Date.parse(lead.first_contact_at || lead.created_at), now) || own.includes(normalizeSearchText(text));
}

// Whether the search finds an estimate. A row whose own name or address holds the typed words always counts, so
// "Lost Creek Drive" finds the street as well as the lost list.
export function estimateSearchFinds(estimate, text, typed, { inList, matchesText, now = Date.now() }) {
  const shown = typed.list === "archived" || !estimate.archivedAt;
  if (text.trim() && shown && matchesText(estimate, text)) return true;
  if (text.trim() && !typed.asks) return false;
  // Words beside a bare period or order search every live quote, as a plain name search does.
  const listed = typed.list === "all" && typed.words ? !estimate.archivedAt : inList(estimate, typed.list);
  if (!listed) return false;
  if (typed.period && !(estimate.createdAt && typed.period(new Date(estimate.createdAt).getTime(), now))) return false;
  return matchesText(estimate, typed.words);
}
