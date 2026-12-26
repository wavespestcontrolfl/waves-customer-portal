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
const TALK = String.raw`(?:sp(?:oke|eak|oken)|talk(?:ed)?|chat(?:ted)?|met)\s+(?:with|to)`;
const WHO = String.raw`(?:the\s+|my\s+|our\s+)?(?:customers?|clients?|home\s?owners?|owners?|tenants?|residents?|wife|husband|him|her|them|(?:mr|mrs|ms|miss)\b)`;
const SPOKE_RE = new RegExp(String.raw`\b${TALK}\s+${WHO}`, 'i');
const NO_TALK_RE = new RegExp(String.raw`\b(?:did\s+not|didn['’]?t|never|without)\s+(?:get\s+to\s+)?(?:speak(?:ing)?|talk(?:ing)?|chat|answer|come\s+(?:to\s+the\s+door|out)|see\s+${WHO})\b|\bno\s+answer\b|\bnot\s+answer`, 'i');
const REMOTE_RE = /\b(?:phone|called|call|text(?:ed)?|voice\s?mail|e-?mail(?:ed)?)\b/i;
const NO_ACCESS_RE = /\b(?:could\s+not|couldn['’]?t|can['’]?t|did\s+not|didn['’]?t)\s+(?:get|access|reach)\s+(?:in|into|to|the|back|inside|behind)\b|\bno\s+access\b(?!\s+(?:issues?|problems?|trouble))|\beverything\s+(?:but|except)\b|\bpartial\s+access\b|\bgates?\s+(?:was|were|is)\s+locked\b|\blocked\s+gates?\b/i;
const FULL_ACCESS_RE = /\bfull\s+access\b|\bgates?\s+(?:was|were|is)\s+(?:open|unlocked)\b|\b(?:got|did|treated|reached)\s+(?:everything(?!\s+(?:but|except))|it\s+all|all\s+of\s+it)\b|\b(?:used|had|have)\s+the\s+(?:gate\s+)?code\b/i;
// "Did not have the gate code" is no evidence of access, nor proof of none.
const NEGATED_RE = /\b(?:not|no|never|without)\b|n['’]t\b|\b(?:did|was|is|had|have|could|can)nt\b/i;
const saysFullAccess = (sentence) => sentence.replace(/\beverything\s+(?:but|except)\b/i, '').split(/,|\bbut\b|\band\b/i).some((part) => FULL_ACCESS_RE.test(part) && !NEGATED_RE.test(part));

/** One of the sheet's customer values, or '' when the note does not say. */
export function customerHomeFromNote(note) {
  const said = String(note || '').split(/[.;!?\n]+/).filter((sentence) => !OTHER_TIME_RE.test(sentence));
  const has = (re) => said.some((sentence) => re.test(sentence));
  const inPerson = said.filter((sentence) => !REMOTE_RE.test(sentence));
  const silent = has(NO_TALK_RE);
  const spoke = !silent && inPerson.some((sentence) => SPOKE_RE.test(sentence));
  const away = has(NOT_HOME_RE);
  if (away) {
    if (spoke) return '';
    const locked = has(NO_ACCESS_RE);
    const open = said.some(saysFullAccess);
    if (locked === open) return 'customer_not_home';
    return locked ? 'not_home_partial_access' : 'not_home_full_access';
  }
  if (spoke) return 'tech_home_spoke_with_them';
  if (!has(HOME_RE)) return '';
  return silent ? 'tech_home_no_answer' : 'customer_home';
}
