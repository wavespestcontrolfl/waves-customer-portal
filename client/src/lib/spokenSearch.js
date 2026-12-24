// What a sentence said into a search bar asks for: "I want to look at all the WaveGuard Bronze customers" searches
// "Bronze". Words with no request around them ("John Smith") go in as they were heard. Pure text, plus one event.

// Fires on a search bar before its words go in, with `detail.words`. A screen that takes them as one of its own
// filters calls preventDefault().
export const SPOKEN_SEARCH_EVENT = "waves:spoken-search";

const LEAD_IN = /^(?:hey|hi|ok|okay|so|um|uh|please|can you|could you|can we|can i|i want to|i wanna|i need to|i'd like to|i would like to|let me|let's|go ahead and)\b[\s,]*/i;
const ASK = /^(?:look(?:ing)? (?:at|up|for)|see|show(?: me)?|find(?: me)?|pull up|search(?: for)?|filter(?: by| to| for)?|give me|view|list|bring up)\b[\s,]*/i;
const ALL = /^(?:all(?: of)?|every|only|just|the|my|our)\b\s*/i;
const NOUN = "(?:customers?|clients?|people|accounts?|texts?|messages?|conversations?|ones)";
const NOUN_FIRST = new RegExp(`^${NOUN},?\\s+(?:(?:who|that|which)(?: (?:are|have|has|is))?|with|on|in|from|named|called|like)\\s+(?:the\\s+)?`, "i");
const NOUN_LAST = new RegExp(`\\s+${NOUN}$`, "i");
// The plan names, also as speech to text mishears them ("Wave Car Bronx").
const TIER = /\bwave ?(?:guard|gard|card|car|guards)\s+(bronze|bronx|brons|silver|gold|platinum)\b/gi;
const TIER_NAMES = { bronze: "Bronze", bronx: "Bronze", brons: "Bronze", silver: "Silver", gold: "Gold", platinum: "Platinum" };

function strip(text, forms) {
  let left = text;
  for (let again = true; again;) {
    const before = left;
    for (const form of forms) left = left.replace(form, "");
    again = left !== before;
  }
  return left;
}

/** { words, whole }: `whole` = a full request, which replaces what the bar held instead of adding to it. */
export function searchWords(heard) {
  const said = String(heard || "").trim().replace(/[.?!]+$/, "");
  const named = said.replace(TIER, (m, tier) => TIER_NAMES[tier.toLowerCase()]);
  const opened = strip(named, [LEAD_IN]);
  const asked = strip(opened, [ASK, LEAD_IN]);
  if (asked === opened && named === said) return { words: said, whole: false };
  const words = strip(asked, [ALL, NOUN_FIRST]).replace(NOUN_LAST, "").replace(/^owe\b(?: (?:us|money))*/i, "owes").trim();
  return words ? { words, whole: true } : { words: said, whole: false };
}

const FILLER = new Set(("hey hi ok okay so um uh please can could you we i i'd i'm want wanna need would like to let me let's go ahead and look looking at up for see show find pull "
  + "search filter by give view list bring open switch change the my our only just of that are is ones text texts message messages conversation conversations").split(" "));

/** The key of the one [key, label] the words name with nothing else said, or null. */
export function spokenChoice(words, choices) {
  const tokens = String(words || "").toLowerCase().replace(/[^a-z0-9' ]/g, " ").split(/\s+/).filter((word) => word && !FILLER.has(word));
  const said = (tokens.length > 1 ? tokens.filter((word) => word !== "all") : tokens).join(" ");
  return choices.find(([, label]) => label.toLowerCase() === said)?.[0] ?? null;
}

/** Offers the words to the screen first, then trims them for the search. */
export function spokenSearch(el, heard) {
  const event = new CustomEvent(SPOKEN_SEARCH_EVENT, { bubbles: true, cancelable: true, detail: { words: heard } });
  if (!el.dispatchEvent(event)) return { handled: true };
  return { handled: false, ...searchWords(heard) };
}
