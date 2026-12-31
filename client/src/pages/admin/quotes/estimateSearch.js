// admin-ui-standard: v1
import { readSearchPeriod } from "@search-period";
import { normalizeSearchText } from "@search-query";
import { etDateString } from "../../../lib/timezone";

// The one Estimates search box. It takes the list ("call today", "won"), the period ("this month") and the order
// ("oldest") out of what was typed; every other word is matched as text. It replaces the list buttons, Date and Sort
// (docs/design/decisions/2026-12-24-estimates-lists-are-typed.md).

// [list, the words a link or a row of the Open chart puts in the box, what else finds it]. The first match wins.
const LISTS = [
  ["call_today", "Call today", /\b(calls?\W+today|today\W?s\W+calls|calls?\W+list|to\W+call)\b/i],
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

// "30 days", "week" and "month" alone mean the last 30 days, this week and this month.
const inFull = (text) => text
  .replace(/(?<!\b(?:last|past) )\b(\d{1,3} days?)\b/i, "last $1")
  .replace(/(?<!\b(?:this|last|next) |\d )\b(?:past )?(week|month)\b/i, "this $1");
const readPeriod = (text, now) => readSearchPeriod(inFull(text), etDateString(new Date(now)));

const inPeriod = ({ from, to }, at) => {
  const day = etDateString(new Date(at));
  return (!from || day >= from) && (!to || day <= to);
};

const SORTS = [
  ["oldest", /\boldest( first)?\b/],
  ["newest", /\bnewest( first)?\b/],
  ["amount-desc", /\b(highest|biggest|largest)( first| amount)?\b/],
  ["amount-asc", /\b(lowest|smallest|cheapest)( first| amount)?\b/],
];

export const estimateListWords = (list) => LISTS.find(([key]) => key === list)?.[1] || "";

// `list` is "all" and `period` and `sort` are null when nothing typed asks for one.
export function readEstimateSearch(text, now = Date.now()) {
  let words = normalizeSearchText(text);
  const take = (re) => {
    const found = words.match(re);
    if (found) words = words.replace(re, " ");
    return found;
  };
  // "Call today" is a list, not a day.
  const callToday = take(LISTS[0][2]);
  const { from, to, words: undated } = readPeriod(text.replace(LISTS[0][2], " "), now);
  words = normalizeSearchText(undated);
  const list = callToday ? LISTS[0][0] : LISTS.find(([, , re]) => take(re))?.[0] || "all";
  const period = from || to ? { from, to } : null;
  const sort = SORTS.find(([, re]) => take(re))?.[0] || null;
  const asks = list !== "all" || Boolean(period || sort);
  return { list, period, sort, asks, words: words.trim().replace(/\s+/g, " ") };
}

// "840", "$1,284" or "96.50" alone finds a quote for that amount; with no cents typed, any cents. Beside other words a
// number is a house number.
export function isTypedAmount(amounts, text) {
  const [, dollars, cents] = /^\$?([\d,]+)(\.\d{1,2})?$/.exec(text.trim()) || [];
  if (!dollars) return false;
  const typed = Number(dollars.replace(/,/g, "") + (cents || ""));
  return typed > 0 && amounts.some((amount) => (cents ? Number(amount) : Math.floor(Number(amount))) === typed);
}

// What is left to look for in the leads. An order ("oldest") or a period ("this month") narrows the leads read; neither
// is a name.
export function leadSearchWords(text, now = Date.now()) {
  const undated = readEstimateSearch(text, now).period ? readPeriod(text, now).words : text;
  return SORTS.reduce((words, [, re]) => words.replace(new RegExp(re.source, "gi"), " "), undated).trim().replace(/\s+/g, " ");
}

// Whether a lead came in during the typed period. One whose own name or address holds the typed words always counts.
export function leadInPeriod(lead, { period }, text) {
  if (!period) return true;
  const own = normalizeSearchText([lead.first_name, lead.last_name, lead.address, lead.city].filter(Boolean).join(" "));
  return inPeriod(period, lead.first_contact_at || lead.created_at) || own.includes(normalizeSearchText(text));
}

// Whether the search finds an estimate. A row whose own name or address holds the typed words always counts, so
// "Lost Creek Drive" finds the street as well as the lost list.
export function estimateSearchFinds(estimate, text, typed, { inList, matchesText }) {
  const shown = typed.list === "archived" || !estimate.archivedAt;
  if (text.trim() && shown && matchesText(estimate, text)) return true;
  if (text.trim() && !typed.asks) return false;
  // Words beside a bare period or order search every live quote, as a plain name search does.
  const listed = typed.list === "all" && typed.words ? !estimate.archivedAt : inList(estimate, typed.list);
  if (!listed) return false;
  if (typed.period && !(estimate.createdAt && inPeriod(typed.period, estimate.createdAt))) return false;
  return matchesText(estimate, typed.words);
}
