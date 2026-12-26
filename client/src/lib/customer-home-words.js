// client/src/lib/customer-home-words.js
//
// Whether the customer was home, from the technician's own words (owner 2026-12-26). Only what was said: "nobody home"
// alone says nothing about access, "customer was home" alone nothing about speaking, and words that disagree say nothing.

// Another day, a condition, or the technician's plan: not this visit.
const OTHER_TIME_RE = /\b(?:last|next)\s+(?:time|visit|week|month)\b|\b(?:tomorrow|yesterday|usually|normally|if|when|whenever|unless|will\s+be|would\s+be|wants?\s+to\s+be|needs?\s+to\s+be|make\s+sure|not\s+sure|don['’]?t\s+know|think|maybe|might)\b/i;
const NOT = String.raw`(?:(?:was|were|is|are)\s+not|(?:was|were|is|are)n['’]?t|not)`;
const PERSON = String.raw`(?:customers?|clients?|home\s?owners?|owners?|tenants?|residents?|wife|husband|he|she|they)`;
const NOT_HOME_RE = new RegExp(String.raw`\b(?:nobody|no\s?body|no\s+one|noone)\b(?:['’]s)?(?:\s+(?:was|is|were))?(?:\s+(?:at|there|in))?\s+home\b|\b${NOT}\s+(?:at\s+)?home\b|\b${PERSON}\s+(?:was\s+|were\s+|is\s+)?(?:away|gone|at\s+work|out\s+of\s+town)\b`, 'i');
const HOME_RE = new RegExp(String.raw`\b(?:${PERSON}|someone|somebody|(?:mr|mrs|ms|miss)\.?\s+[a-z'’-]+)\s+(?:was\s+|were\s+|is\s+)?(?:at\s+)?home\b(?!\s+to\b)`, 'i');
const WHO = String.raw`(?:the\s+|my\s+|our\s+)?(?:customers?|clients?|home\s?owners?|owners?|tenants?|residents?|wife|husband|him|her|them|(?:mr|mrs|ms|miss)\b)`;
const TALK_RE = new RegExp(String.raw`\b(?:(spoke|talked|chatted|met)|speak(?:ing)?|spoken|talk(?:ing)?|chat(?:ting)?|meet(?:ing)?)\s+(?:with|to)\s+${WHO}`, 'i');
const NO_TALK_RE = new RegExp(String.raw`\b(?:did\s+not|didn['’]?t|never|without)\s+(?:get\s+to\s+)?(?:speak(?:ing)?|talk(?:ing)?|chat|answer|come\s+(?:to\s+the\s+door|out)|see\s+${WHO})\b|\bno\s+answer\b|\bnot\s+answer`, 'i');
const REMOTE_RE = /\b(?:phone|called|call|text(?:ed)?|voice\s?mail|e-?mail(?:ed)?)\b/i;
const NO_ACCESS_RE = /\b(?:could\s+not|couldn['’]?t|can['’]?t|did\s+not|didn['’]?t)\s+(?:get|access|reach)\s+(?:in|into|to|the|back|inside|behind)\b|\bno\s+access\b(?!\s+(?:issues?|problems?|trouble))|\beverything\s+(?:but|except)\b|\bpartial\s+access\b|\bgates?\s+(?:was|were|is)\s+locked\b|\blocked\s+gates?\b/i;
const FULL_ACCESS_RE = /\bfull\s+access\b|\bgates?\s+(?:was|were|is)\s+(?:open|unlocked)\b|\b(?:got|did|treated|reached)\s+(?:everything(?!\s+(?:but|except))|it\s+all|all\s+of\s+it)\b|\b(?:used|had|have)\s+the\s+(?:gate\s+)?code\b/i;
// "Did not have the gate code" is no evidence of access, nor proof of none.
const NEGATED_RE = /\b(?:not|no|never|without)\b|n['’]t\b|\b(?:did|was|is|had|have|could|can)nt\b/i;
const saysFullAccess = (sentence) => sentence.replace(/\beverything\s+(?:but|except)\b/i, '').split(/,|\bbut\b|\band\b/i).some((part) => FULL_ACCESS_RE.test(part) && !NEGATED_RE.test(part));

// Whether the sentence says a conversation happened ('yes') or did not ('no'). "Spoke with" happened unless "never" stands
// before it; "speak with" only after "got to" or "was able to". Anything else ("tried to speak with") says neither.
const UNABLE_RE = /\b(?:unable|failed)\b/i;
function talkIn(sentence) {
  const match = TALK_RE.exec(sentence);
  if (!match) return NO_TALK_RE.test(sentence) ? 'no' : null;
  const before = sentence.slice(0, match.index).split(/,|\bbut\b|\band\b|\bso\b/i).pop();
  if (match[1]) return /\b(?:never|not|nobody|no\s+one)\s+(?:actually\s+|even\s+)?$/i.test(before) ? 'no' : 'yes';
  if (NEGATED_RE.test(before) || UNABLE_RE.test(before)) return 'no';
  return /\b(?:got|able|managed|did|chance)\s+(?:to\s+)?$/i.test(before) ? 'yes' : null;
}

/** One of the sheet's customer values, or '' when the note does not say. */
export function customerHomeFromNote(note) {
  const said = String(note || '').split(/[.;!?\n]+/).filter((sentence) => !OTHER_TIME_RE.test(sentence));
  const has = (re) => said.some((sentence) => re.test(sentence));
  const talks = said.filter((sentence) => !REMOTE_RE.test(sentence)).map(talkIn);
  const spoke = talks.includes('yes');
  const silent = talks.includes('no');
  const home = has(HOME_RE);
  if (has(NOT_HOME_RE)) return home || spoke ? '' : awayAccess(said);
  if (spoke && !silent) return 'tech_home_spoke_with_them';
  if (!home) return '';
  return silent && !spoke ? 'tech_home_no_answer' : 'customer_home';
}

// Nobody home: how much of the property the note says was reached. Not said, or said both ways, is left at "not home".
function awayAccess(said) {
  const locked = said.some((sentence) => NO_ACCESS_RE.test(sentence));
  const open = said.some(saysFullAccess);
  if (locked === open) return 'customer_not_home';
  return locked ? 'not_home_partial_access' : 'not_home_full_access';
}
