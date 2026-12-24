// Does a renter's call say the landlord's approval is still owed, or was refused? Either one holds
// the call for the office, whatever is said later: a held call is only what happened before this
// ruling, and words cannot reliably tell the landlord's later yes from someone else's. So the
// refusal rule is blunt on purpose. Used only by call-renter-booking.js.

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
// "my landlord has to approve it first", "I need my landlord to sign off on it", "once the property
// manager says yes".
const MUST_APPROVE = re(
  `${NOT_NEGATED}\\b(?:needs?|have to|has to|got to|gotta|want|get|getting|waiting)\\b${GAP(20)}\\b${APPROVER}\\b${GAP(20)}\\b${WILL_APPROVE}`,
  `${NOT_NEGATED}\\b(?:needs?|have to|has to|got to|gotta|get|getting|waiting)\\b${GAP(20)}\\b${APPROVER}'s (?:ok|okay|go[- ]ahead|sign[- ]?off|approval|permission|authorization|consent)\\b`,
  `\\b(?:${APPROVER}|they|he|she)\\b${GAP(20)}${NOT_NEGATED}\\b(?:has to|have to|needs? to|must|should|got to|wants to)\\b${GAP(20)}\\b${WILL_APPROVE}`,
  `\\b(?:until|once|if|when|after|unless)\\b${GAP(15)}\\b${APPROVER}\\b${GAP(15)}\\b${WILL_APPROVE}`,
);
// A "no" after the landlord in the same sentence that is about allowing the visit: "said no", "told
// me I can't", "it's not approved", "doesn't want anyone in". Not "isn't home", "won't pay", "no
// problem" or "doesn't have to approve", nor what the renter says of themselves next ("..., but I
// don't believe them").
const NOT_ABOUT_THE_VISIT = '(?:\\w+ )?(?:(?:have|need|want) to (?:approve|pay|deal|cover|fix|spend|be|do)|pay|cover|deal|take care|handle|fix|help|do anything|includ|respon|return|answer|believe|had (?:a|any) (?:problem|issue))';
const ALLOWING = `(?:allow|approv|authoriz|permi|consent|agree|want|like|schedul|book|sign|okay|ok\\b|let\\b|go(?:ing)? ahead|do (?:it|this|that)\\b|have (?:it|this|you|anyone|someone)\\b|g(?:ive|iven|ave) ${OKAY}\\b)`;
const REFUSED = re(
  `\\b${APPROVER}\\b(?:(?!\\b(?:but|so|and|because) i\\b)[^.?!\\n]){0,80}?(?:`
  + '\\bnot to\\b(?! worry)|\\bno[.!?]*$'
  + '|\\b(?:sa(?:id|ys)|told \\w+|gave \\w+|(?:is|was)) (?:\\w+ ){0,2}?no\\b(?! (?:problem|worries|issue|need|longer|charge|objection|one|rush|reason))'
  + `|(?:\\b(?:not(?! to\\b)|cannot|never)\\b|n't\\b) (?!${NOT_ABOUT_THE_VISIT})(?:\\w+ ){0,2}?${ALLOWING}`
  + "|\\b(?:i|we|you) (?:can't|cannot|couldn't|shouldn't)\\b"
  + "|\\b(?:not|can't|cannot|won't|nope)[.!?]*$"
  + '|\\bno one\\b (?:\\w+ ){0,3}(?:allowed|come|enter|in)\\b|\\b(?:do not|don\'t|not to|may not) (?:come|enter|go in|send)\\b'
  + '|\\b(?:refuse[sd]?|declined?)\\b(?! to (?:pay|cover|reimburse|deal))|\\b(?:denie[sd]|forbids?|forbade|(?:is|was|are) against|turned (?:it|me|us) down)\\b)',
);
// The same from "he", "she" or "they". Not "they said no": the companies a renter tried say that too.
const REFUSED_BY_PRONOUN = re(
  `\\b(?:he|she) (?:said|told (?:me|us)) (?:${NO}|not to\\b(?! worry))`,
  "\\bthey told (?:me|us) not to\\b(?! worry)|\\b(?:he|she|they) (?:said|told (?:me|us)) (?:i|we) (?:can't|cannot|couldn't)\\b",
  `\\b(?:he|she|they) ${NOT} (?!(?:have|need) to\\b)(?:\\w+ ){0,1}${DECIDE}`,
  `\\bno (?:he|she|they) ${NOT}[.!]*$`,
);
// "I have to get approval", "I haven't asked my landlord", "waiting on my landlord". Not "I do not
// need approval", "I don't have to get permission" or "I was able to get approval".
const PERMISSION_MISSING = re(
  `${NOT_NEGATED}\\bneed\\b${PERMISSION}`,
  `${NOT_NEGATED}\\b(?:needs? to|have to|has to|got to|gotta|going to|gonna|want to|try(?:ing)? to|let me|i'll|we'll|will|should|must|until i|before i|once i|unless i)\\b(?:(?!\\bable\\b)[^.?!\\n]){0,15}\\bget\\b${PERMISSION}`,
  `(?:n't|\\bnot|\\bnever) (?:able to )?(?:have|get|got|gotten|receive|received)\\b(?! to\\b)${PERMISSION}`,
  `(?:n't|\\bnot|\\bnever) (?:\\w+ )?(?:asked|checked with|talked (?:to|with)|spoken (?:to|with)|heard (?:back )?from)\\b${GAP(15)}\\b${APPROVER}\\b`,
  `\\bapproval from\\b${GAP(15)}\\b${APPROVER}\\b (?:is |was )?(?:still )?(?:pending|not)\\b(?! (?:needed|required|necessary))`,
  '\\bapproval (?:is |was )?(?:still )?(?:pending|not)\\b(?! (?:needed|required|necessary))',
  `\\b(?:no|without)\\b(?: \\w+){0,2} (?:approval|permission|authorization|consent)\\b(?! (?:is |was )?(?:needed|required|necessary))`,
  `\\b(?:waiting (?:for|on)|wait for|hear back from)\\b${GAP(20)}\\b(?:${APPROVER}|approval|permission|authorization)\\b`,
);
const NAMED_OPEN = [ASKING, MUST_APPROVE, PERMISSION_MISSING];
const NAMED_LANDLORD = re(`\\b${LANDLORD}\\b`);
const OWN_LANDLORD = re(`\\b(?:my|our)\\b${GAP(15)}\\b${LANDLORD}\\b`);

// "Did your landlord approve it?" "No, not yet." Not "Does your landlord need to approve it?" "No."
const ASKED_IF_APPROVED = re(
  `\\b(?:did|has|have|is)\\b(?!${GAP(40)}\\b(?:need|have to|has to)\\b)${GAP(20)}\\b(?:${APPROVER}|they|he|she)\\b${GAP(20)}\\b(?:approved?|authorized?|agreed?|okay(?:ed)?|ok(?:ed|'d)?|sa(?:y|id) (?:yes|ok|okay)|sign(?:ed)? off|g(?:ive|iven) ${OKAY})\\b`,
  `\\b(?:did you get|do you have|have you (?:got|gotten|received))\\b(?! to\\b)${PERMISSION}`,
);
const ANSWERED_NO = /^[^:]{0,20}:\s*(?:(?:um|uh|well|actually|oh) )*(?:(?:they|he|she|my \w+(?: \w+)?) (?:said|told (?:me|us)) )?(?:no|nope|nah|not (?:yet|really))\b/i;
// "Do you still need to get approval?" "Yes."
const ASKED_IF_NEEDED = re(`\\b(?:needs?|(?:have|has) to)\\b${GAP(30)}\\b(?:approval|approve|permission|authoriz\\w+)\\b|\\bask\\b${GAP(15)}\\b${APPROVER}\\b`);
const ANSWERED_YES = /^[^:]{0,20}:\s*(?:(?:um|uh|well|actually|oh) )*(?:yes|yeah|yep|i do|correct|right)\b/i;
const answeredNotApproved = (line, before = '') => before.trim().endsWith('?')
  && ((ANSWERED_NO.test(line) && ASKED_IF_APPROVED.test(before)) || (ANSWERED_YES.test(line) && ASKED_IF_NEEDED.test(before)));

const isCallerTurn = (line) => /^\s*caller\b[^:]{0,20}:/i.test(line);

// Speaker labels can be swapped (outbound calls above all), so a line not labeled Caller counts
// when it states a landlord's refusal or says the landlord still has to approve, or speaks of "my
// landlord" the way only a renter would. A question ("Do you need to ask your landlord?") states
// nothing, and neither does staff's own "I will call the property manager".
function openElsewhere(sentence) {
  if (sentence.endsWith('?')) return false;
  return REFUSED.test(sentence)
    || (NAMED_LANDLORD.test(sentence) && [MUST_APPROVE, PERMISSION_MISSING].some((r) => r.test(sentence)))
    || (OWN_LANDLORD.test(sentence) && NAMED_OPEN.some((r) => r.test(sentence)));
}
const openFromCaller = (sentence) => [REFUSED, REFUSED_BY_PRONOUN, ...NAMED_OPEN].some((r) => r.test(sentence));

// Straight apostrophes, and no commas or quotation marks: 'said, "No."' reads as 'said No.'
const plainText = (transcript) => String(transcript || '').replace(/[\u2018\u2019]/g, "'").replace(/[",\u201c\u201d]|(?<!\w)'|'(?!\w)/g, '');

/** True when the call says the landlord refused, or that approval is still owed. */
function landlordApprovalOpen(transcript) {
  return plainText(transcript).split(/\n+/).some((line, i, lines) => {
    if (answeredNotApproved(line, lines[i - 1])) return true;
    const open = isCallerTurn(line) ? openFromCaller : openElsewhere;
    return (line.match(/[^.?!]+[.?!]*/g) || []).some((sentence) => open(sentence.trim()));
  });
}

module.exports = { landlordApprovalOpen };
