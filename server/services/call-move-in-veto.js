'use strict';

// Is the CALLER the one buying or moving in? (call-crm-address-link.js)
//
// A buyer or a new resident gives an address that is still another customer's, so their call must never link to that
// account. Words of purchase or ownership change always veto, wherever they appear, and so does an unexplained
// "moving in". "Moving in" stops being a veto only when a CALLER line says a tenant or renter is the one moving in
// ("I have a tenant moving in"): the owner of a rental is then calling about their own place. Anything unclear keeps
// the veto. The AI summary never says who: it cannot lift the veto, and once a caller line has, the summary's own
// "moving in" is the same event retold.

const PURCHASE_OR_OWNER_CHANGE_RE = /\b(?:bought|buying|purchased|purchasing|closing\s+on|just\s+closed|closed\s+on|new\s+owner|new\s+homeowner|previous\s+owner|prior\s+owner|old\s+owner|former\s+owner|last\s+owner)\b/i;
const MOVE_IN = '(?:just\\s+moved\\s+in|moving\\s+in)';
const MOVE_IN_RE = new RegExp(`\\b${MOVE_IN}\\b`, 'i');
const RENTER = '(?:tenants?|renters?)';
// The renter is the subject of the move, in the same clause: only helper words may sit between them, so
// "my tenant and I are moving in" and "I told the tenant I'm moving in" never match.
const HELPERS = "(?:is|are|was|were|who|who's|that|that's|will|be|gonna|going|to|just|now|about|currently|supposed|scheduled|coming|also|actually|(?:,\\s*)?(?:they|she|he)(?:'s|'re|\\s+is|\\s+are)?)";
const RENTER_MOVES_IN = `\\b${RENTER}(?:'s|'re)?(?:\\s*${HELPERS}(?=[\\s,])){0,5}\\s+${MOVE_IN}\\b`;
// "I'm the tenant moving in": the caller is the renter, so nothing they say lifts the veto.
const CALLER_IS_RENTER_RE = new RegExp(`\\b(?:i\\s*'?m|i\\s+am|we\\s*'?re|we\\s+are|i\\s*'?ll\\s+be|we\\s*'?ll\\s+be|i\\s+was|as|this\\s+is)(?:[\\s,]+(?:uh|um|like|a|an|the|your|his|her|their|new|next|incoming|future|actual|current|also|just|actually|one|of)){0,5}[\\s,]+${RENTER}\\b`, 'i');
const CALLER_LABEL_RE = /^(?:caller|customer)\s*:\s*(.*)$/i;
const ANY_SPEAKER_LABEL_RE = /^[a-z][a-z0-9 _-]{0,20}\s*:/i;

// The transcript as { caller, others }: each speaker's turns, continuation lines included, with a full stop where
// the speaker changes so no phrase is read across two people. A line before any label belongs to nobody we can name, so it counts
// with the others.
function splitTurns(rawText) {
  const caller = [];
  const others = [];
  let inCallerTurn = false;
  let speaker = null;
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const line = rawLine.trim().replace(/[‘’]/g, "'");
    if (!line) continue;
    const said = line.match(CALLER_LABEL_RE);
    const label = line.match(ANY_SPEAKER_LABEL_RE)?.[0].toLowerCase();
    const newTurn = Boolean(label);
    const changed = newTurn && label !== speaker;
    if (newTurn) speaker = label;
    inCallerTurn = Boolean(said) || (inCallerTurn && !newTurn);
    (inCallerTurn ? caller : others).push(...(changed ? ['.'] : []), said ? said[1] : line);
  }
  return { caller: caller.join('\n'), others: others.join('\n') };
}

// Text with every "a renter is moving in" taken out: a move-in phrase that remains is somebody else's.
const withoutRenterMoveIns = (text) => text.replace(new RegExp(RENTER_MOVES_IN, 'gi'), ' ');

function renterIsTheOneMovingIn(transcript, callerRole) {
  if (callerRole === 'tenant') return false;
  const { caller, others } = splitTurns(transcript);
  const rejoined = (text) => text.replace(/\n\.\n/g, '\n'); // a sentence of theirs that a word of ours split
  if (CALLER_IS_RENTER_RE.test(rejoined(caller))) return false;
  const callerLeft = withoutRenterMoveIns(caller);
  return callerLeft !== caller && !MOVE_IN_RE.test(rejoined(callerLeft)) && !MOVE_IN_RE.test(withoutRenterMoveIns(others));
}

function buyerOrMoveInVeto({ transcript = '', callSummary = '', callerRole = '' } = {}) {
  if (callerRole === 'home_buyer') return true;
  const all = [transcript, callSummary].filter(Boolean).join('\n');
  if (PURCHASE_OR_OWNER_CHANGE_RE.test(all)) return true;
  return MOVE_IN_RE.test(all) && !renterIsTheOneMovingIn(transcript, callerRole);
}

module.exports = { buyerOrMoveInVeto, splitTurns, PURCHASE_OR_OWNER_CHANGE_RE, MOVE_IN_RE };
