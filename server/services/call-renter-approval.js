// What a renter's call says about the landlord's approval: still owed or refused, or settled.
// "I need to ask my landlord" is settled by a later "my landlord said yes". A refusal is never
// settled here: the office reads that call. Pure text rules; used only by call-renter-booking.js.

const LANDLORD = '(?:landlord|land lord|landlady|property manage(?:r|ment)|realty|leasing(?: office| agent)?|rental (?:office|company|agency))';
const APPROVER = `(?:${LANDLORD}|manage(?:r|ment)|owner)`;
const GAP = (max) => `[^.?!\\n]{0,${max}}`;
const re = (...sources) => new RegExp(sources.join('|'), 'i');

const NOT = "(?:won't|will not|wouldn't|would not|can't|cannot|doesn't|does not|don't|do not|didn't|did not|hasn't|has not|haven't|have not|not going to|never)";
const NOT_NEGATED = `(?<!\\b${NOT}(?: even| really| actually)? )`;
const OKAY = '(?:me |us )?(?:the |an? |(?:his|her|their) )?(?:ok|okay|approval|permission|consent|go[- ]ahead)';
const PERMISSION = `${GAP(20)}\\b(?:approval|permission|authorization|consent|(?:the|an|his|her|their) (?:ok|okay|go[- ]ahead))\\b`;
// Still to come ("has to approve", "until she approves"), never the past "approved".
const WILL_APPROVE = `(?:approves?|authorizes?|(?<!be )(?:okays?|oks?)|agrees?|signs? off|says? (?:yes|ok|okay)|gives? ${OKAY})\\b`;
const DECIDE = `(?:(?:allow|approve|authorize|permit|agree|okay|consent)(?:e?d)?|let|sign(?:ed)? off|sa(?:y|id) (?:yes|ok|okay)|g(?:ive|iven|ave) ${OKAY})\\b`;
const NO = 'no\\b(?! (?:problem|worries|issue))';

// "I need to ask my landlord", "let me check with the property manager", "I'll run it by the owner".
const ASKING = re(
  `${NOT_NEGATED}\\b(?:needs? to|have to|has to|got to|gotta|should|must|let me|gonna|going to|want to|i'll|i will|we'll|we will|until i|before i|once i|after i)\\b`
  + `${GAP(30)}\\b(?:ask|check|talk|speak|call|text|email|confirm|clear|run (?:it|this|that) (?:by|past)|hear)\\b${GAP(30)}\\b${APPROVER}\\b(?!${GAP(30)}\\b(?:bill|invoice|receipt|reimburse)\\b)`,
);
// "my landlord has to approve it first", "once the property manager says yes".
const MUST_APPROVE = re(
  `\\b(?:${APPROVER}|they|he|she)\\b${GAP(20)}${NOT_NEGATED}\\b(?:has to|have to|needs? to|must|should|got to|wants to)\\b${GAP(20)}\\b${WILL_APPROVE}`,
  `\\b(?:until|once|if|when|after|unless)\\b${GAP(15)}\\b${APPROVER}\\b${GAP(15)}\\b${WILL_APPROVE}`,
);
// "the landlord said no", "told me not to schedule this", "won't authorize it", "hasn't approved it".
const REFUSED = re(
  `\\b${APPROVER}\\b${GAP(40)}\\b(?:sa(?:id|ys)|told (?:me|us)) (?:${NO}|absolutely not|not to\\b(?! worry))`,
  `\\b${APPROVER}\\b${GAP(40)}\\b${NOT} (?!(?:have|need) to\\b)(?:\\w+ ){0,2}${DECIDE}`,
  `\\b${APPROVER}\\b${GAP(20)}\\b(?:doesn't|does not|didn't|did not) want\\b(?! to (?:pay|deal|cover|fix|spend))`,
  `\\b${APPROVER}\\b${GAP(40)}\\b(?:refuse[sd]?|denied|forbids?|forbade|(?:is|was|are) against|turned (?:it|me|us) down)\\b`,
);
// The same from "he", "she" or "they". Not "they said no": the companies a renter tried say that too.
const REFUSED_BY_PRONOUN = re(
  `\\b(?:he|she) (?:said|told (?:me|us)) (?:${NO}|not to\\b(?! worry))`,
  '\\bthey told (?:me|us) not to\\b(?! worry)',
  `\\b(?:he|she|they) ${NOT} (?!(?:have|need) to\\b)(?:\\w+ ){0,1}${DECIDE}`,
);
// "I have to get approval", "I don't have permission yet", "waiting on my landlord". Not "I do not
// need approval", "I don't have to get permission" or "I was able to get approval".
const PERMISSION_MISSING = re(
  `${NOT_NEGATED}\\bneed\\b${PERMISSION}`,
  `${NOT_NEGATED}\\b(?:needs? to|have to|has to|got to|gotta|going to|gonna|want to|try(?:ing)? to|let me|i'll|we'll|will|should|must|until i|before i|once i|unless i)\\b(?:(?!\\bable\\b)[^.?!\\n]){0,15}\\bget\\b${PERMISSION}`,
  `(?:n't|\\bnot|\\bnever) (?:able to )?(?:have|get|got|gotten)\\b(?! to\\b)${PERMISSION}`,
  `\\b(?:no|without)\\b(?: \\w+){0,2} (?:approval|permission|authorization|consent)\\b(?! (?:is |was )?(?:needed|required|necessary))`,
  `\\b(?:waiting (?:for|on)|wait for|hear back from)\\b${GAP(20)}\\b(?:${APPROVER}|approval|permission|authorization)\\b`,
);
const NAMED_OWED = [ASKING, MUST_APPROVE, PERMISSION_MISSING];
const NAMED_LANDLORD = re(`\\b${LANDLORD}\\b`);
const OWN_LANDLORD = re(`\\b(?:my|our)\\b${GAP(15)}\\b${LANDLORD}\\b`);

// "my landlord said yes", "the property manager approved it", "I got permission from my landlord".
// The landlord must be named: a bare "she said yes" may be a wife, "I have permission" may be to park.
const SETTLED = re(
  `\\b${APPROVER}\\b${GAP(25)}\\b(?:said (?:yes|yeah|ok|okay|sure|go ahead|(?:it's|that's|it is|that is) (?:fine|ok|okay))|approved|authorized|okayed|agreed|signed off|gave ${OKAY})\\b`,
  `\\b(?:got|have|received|did get|able to get|managed to get)\\b${PERMISSION} from (?:\\w+ )?${APPROVER}\\b`,
);
// A condition, a guess, a denial or a question settles nothing.
const UNSETTLED_FORM = /\b(?:if|once|until|unless|when|before|as soon as|should|will|would|might|may|maybe|probably|think|guess|hope|hoping|going to|try|trying|no|not|never|without)\b|n't\b|\?$/i;

const isCallerTurn = (line) => /^\s*caller\b[^:]{0,20}:/i.test(line);

// Speaker labels can be swapped (outbound calls above all), so a line not labeled Caller counts
// when it states a landlord's refusal or says the landlord still has to approve, or speaks of "my
// landlord" the way only a renter would. A question ("Do you need to ask your landlord?") states
// nothing, and neither does staff's own "I will call the property manager".
function owedElsewhere(sentence) {
  if (sentence.endsWith('?')) return false;
  return (NAMED_LANDLORD.test(sentence) && [MUST_APPROVE, PERMISSION_MISSING].some((r) => r.test(sentence)))
    || (OWN_LANDLORD.test(sentence) && NAMED_OWED.some((r) => r.test(sentence)));
}

// 'refused', 'owed', 'settled', or null when the sentence says nothing about approval.
function sentenceSays(sentence, byCaller) {
  if (REFUSED.test(sentence) && (byCaller || !sentence.endsWith('?'))) return 'refused';
  if (!byCaller) return owedElsewhere(sentence) ? 'owed' : null;
  if (REFUSED_BY_PRONOUN.test(sentence)) return 'refused';
  if (NAMED_OWED.some((r) => r.test(sentence))) return 'owed';
  return SETTLED.test(sentence) && !UNSETTLED_FORM.test(sentence) ? 'settled' : null;
}

// Straight apostrophes, and no commas or quotation marks: 'said, "No."' reads as 'said No.'
const plainText = (transcript) => String(transcript || '').replace(/[\u2018\u2019]/g, "'").replace(/[",\u201c\u201d]|(?<!\w)'|'(?!\w)/g, '');

/** True when the call says the landlord refused, or last says approval is still owed. */
function landlordApprovalOpen(transcript) {
  const said = plainText(transcript).split(/\n+/).flatMap((line) => (
    (line.match(/[^.?!]+[.?!]*/g) || []).map((sentence) => sentenceSays(sentence.trim(), isCallerTurn(line)))
  )).filter(Boolean);
  return said.includes('refused') || said[said.length - 1] === 'owed';
}

module.exports = { landlordApprovalOpen };
