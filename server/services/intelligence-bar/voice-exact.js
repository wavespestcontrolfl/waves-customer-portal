'use strict';

// His own words on a card (voice-fast.js): the text to a customer and the note about a home. The model says where the
// message starts, but the words are cut from what was said, never taken from the model. Everything before them must be the
// request itself ("text Jane Doe that"), and nothing may follow: a word that fits neither would be lost without a word.

// A sign that means something ("10%", ".5", "José", "#4") is part of its word, so that a cut never loses it. Words are compared
// without accents and signs.
const tokens = (text) => [...String(text || '').matchAll(/(?:(?<!\S)[.-](?=\p{N}))?[\p{L}\p{M}\p{N}\p{S}#%&@*]+(?:['’.,:/-][\p{L}\p{M}\p{N}\p{S}#%&@*]+)*/gu)]
  .map((m) => ({ word: m[0].toLowerCase().replace(/[’']s$/, '').normalize('NFD').replace(/[^\p{L}\p{N}]/gu, '') || m[0], raw: m[0].toLowerCase(), index: m.index, end: m.index + m[0].length }));

const COMMON = 'please okay ok hey uh um so and can could you i need want a an the to for at on over as with her him them his their this that customer homeowner';
const ASKS = {
  message: new Set(`${COMMON} text texted send message sms tell let know saying say says shoot drop give gets fire off by via quick in one needs heads up line out`.split(' ')),
  note: new Set(`${COMMON} add tack here put stick jot log file down make save keep leave write take new house home note notes about says saying of in visit stop one get place property`.split(' ')),
};
// After "that": these begin his sentence ("that we're late" says "We're late"), and with those "that" belongs to it ("that won't
// work"). Before any other word it could be either.
const BEGINS = new Set('i im ill ive id we were well weve wed the her his my our your you youre he hes she shes they theyre there theres it its a an these those if when'.split(' '));
const AFTER_THAT = new Set('was is will would should looks look sounds works one time day wont wasnt isnt needs has can cant could doesnt didnt'.split(' '));
// "Text her the invoice", "text Jane Doe her gate code": something to send, not the words to send.
const A_THING = /^(?:her|his|their)\b|^(?:the|a|an|my|our)(?: \w+){1,2}$/;
// "Ask her if the dog is inside", "when I am done", "about the invoice": told to Waves, not to the customer.
const TOLD_TO_WAVES = /^(?:(?:ask|tell|remind|let|thank|warn|wish|give|invite|see|check|find out) (?:her|him|them|if|whether|when|what|where|which|how|about|for)|asking(?: (?:her|him|them))? (?:if|whether|when|what|where|which|how|about|for|to)|(?:something|anything)(?: \w+){0,2} (?:about|for|to|like|saying)|if|whether|about|when|once|after|before|as soon as|later|(?:at|on|in|by|around|tonight|tomorrow|today|this|next|first)(?: \w+){0,5} (?:that|says?|saying))\b/;
const notAMessage = (text) => A_THING.test(text) || TOLD_TO_WAVES.test(text);
// The request has an order. "I need", "can you" stand before its verb, and after the person only these lead to a message:
// "text Jane Doe I can be there at 3" says "I can" to the customer.
const LEADS_IN = new Set('i you can could need want'.split(' '));
const VERB = new Set('text texted send message sms tell let shoot drop give fire add put stick jot log make save keep leave write take'.split(' '));
const PERSON = new Set(['her', 'him', 'them', 'customer', 'homeowner', 'guy', 'lady']);
const TO_THE_MESSAGE = new Set('that to saying say says real fast line and tell text texted send message sms note let her him them know please a quick needs gets heads up um uh so hey ok okay by over via as from me for this the following my screen on onto under with through at in profile account record file'.split(' '));
// Around the request these change what he wants: a condition, a time, a second request, words still to be written, somebody else too.
const CHANGES_IT = new Set(`if unless when once after before until till later tonight morning afternoon evening tomorrow today noon oclock then also but not dont never
  ask remind write draft schedule email call cancel move reschedule book order change both all everyone everybody every each other another too except instead something anything whatever read delete`.split(/\s+/));
const LEADS_TO_IT = new Set(['that', 'say', 'says', 'saying', 'reads', 'reading', 'put']);
/** Nothing in the request changes it, and it is clear where the request ends and his own words start. */
const DOES_MORE = /\b(?:if|unless|not|dont|never|then|also|text|call|email|tell|remind|order|move|book|cancel|assign|change|schedule)\b/;
// "Man, early morning. Toss her a text that ...": a sentence before the request which asks for nothing.
function withoutSmallTalk(before, words) {
  const end = before.findLastIndex(({ end: at }, i) => i < before.length - 1 && /^[.?!]\s/.test(words.slice(at)));
  return end >= 0 && !DOES_MORE.test(before.slice(0, end + 1).map(({ word }) => word).join(' ')) ? before.slice(end + 1) : before;
}
// "Before I pass out, save a house note ...", "one last thing, ...", "I've got her account up, ...": it changes nothing about the
// request. The card comes now, which is before whatever he does next.
const LEAD_IN = /^(?:(?:uh|um|hey|man|ugh|ok|okay|alright|all right|so|yeah|yo)[\s,.]+)*(?:before (?:i|we) (?!tell|text|call|send|ask|say|let)(?:[a-z'’]+ ){1,4}?(?:[a-z'’]+,|(?=(?:text|send|shoot|fire|save|add|put|stick|jot|make|leave)\b))|(?:one (?:last|more|other) thing|real quick|quick one|last one)\b,?|i(?:['’]ve| have) got (?:her|his|their|this) [a-z]+ (?:up|open),)\s*/i;
function plainRequest(kind, all, names, words, start) {
  const before = withoutSmallTalk(all, words);
  if (!before.length || before.some(({ word, raw }) => (CHANGES_IT.has(word) || /\d/.test(word)) && !names.has(word) && !names.has(raw))) return false;
  // A capital in the middle: somebody he named beside the one who gets it.
  if (before.some(({ word, index }, i) => i > 0 && word !== 'i' && word.length > 1 && /[A-Z]/.test(words[index]) && !/[.?!]\s*$/.test(words.slice(0, index)) && !names.has(word) && !ASKS[kind].has(word))) return false;
  const last = before[before.length - 1];
  const person = Math.max(before.findLastIndex(({ word }) => names.has(word)), before.findLastIndex(({ word }) => PERSON.has(word)));
  const known = ({ word }) => ASKS[kind].has(word) || names.has(word) || TO_THE_MESSAGE.has(word) || LEADS_TO_IT.has(word);
  // Between the person and his words every word must be known: an unknown one may be the first word of his message.
  const gap = before.slice(kind === 'message' && person >= 0 ? person + 1 : Math.max(before.findLastIndex(({ word }) => word === 'note'), 0));
  return gap.every(known) && (known(last) || /[,:;]\s*$/.test(words.slice(0, start)));
}

/** Is every word before the message (or, when it came first, after it) part of the request, in its place? */
function onlyTheRequest(kind, before, names) {
  const verb = before.findIndex(({ word }) => VERB.has(word));
  if (before.some(({ word }, i) => LEADS_IN.has(word) && verb >= 0 && i > verb && !names.has(word))) return false;
  if (kind === 'note') return true; // "Jane Doe's place, new house note": staff words, many orders
  const named = before.findLastIndex(({ word }) => names.has(word));
  const person = named < 0 ? before.findIndex(({ word }) => PERSON.has(word)) : named;
  const gap = person < 0 ? [] : before.slice(person + 1);
  // "text Jane Doe please tell him the gate is locked": that "tell him" is for Jane.
  if (gap.some(({ word }, i) => word === 'please' && VERB.has(gap[i + 1]?.word))) return false;
  // "Jane Doe, yeah, fire off a text to her saying ...": the whole request comes after the name.
  const requestAfter = named >= 0 && !before.slice(0, named).some(({ word }) => VERB.has(word));
  return gap.every(({ word }, i) => TO_THE_MESSAGE.has(word) || (requestAfter && (word === 'yeah' || ASKS.message.has(word))) || (i === 0 && word === 'one')); // "the Venice one"
}
const POLITE = /^(?:(?:please|thanks|thank you|okay|ok)(?: |$))*$/; // a "you" alone is his: "we'll call you"

// Takes "Jon Carver on River Road" off the front of the words.
function dropNames(wanted, names) {
  while (names.has(wanted[0]?.word) || (['in', 'on', 'at'].includes(wanted[0]?.word) && names.has(wanted[1]?.word))) wanted.shift();
}

// "Home note, Jon Carver on River Road, ring the bell": a name said once says whose note it is. False when it could be either.
function withoutHisName(wanted, said, names, value) {
  if (!names.has(wanted[0]?.word) || said.filter(({ word }) => word === wanted[0].word).length > 1) return true;
  if (/^(?:has|is|wants|likes|needs|says|said|will|does|keeps|asked|prefers)$/.test(wanted.find(({ word }) => !names.has(word))?.word)) return true;
  const rest = [...wanted];
  dropNames(rest, names);
  if (!rest.length || !/[,.:;]/.test(value.slice(wanted[wanted.length - rest.length - 1].end, rest[0].index))) return false;
  wanted.splice(0, wanted.length - rest.length);
  return true;
}

// Takes a "that" which only leads to his words off the front. False when it could be either.
function dropsThat(wanted) {
  if (wanted[0]?.raw !== 'that' || AFTER_THAT.has(wanted[1]?.word)) return true;
  return BEGINS.has(wanted[1]?.word) && Boolean(wanted.shift());
}

// The message or note without the words around it that are not his, or null when it is none.
function hisOwn(kind, value, said, names) {
  const wanted = tokens(value);
  if (kind === 'note' && !withoutHisName(wanted, said, names, value)) return null;
  // "House note on John Carver in Venice park on the street": the city belongs to the name, not to his words.
  if (wanted[0]?.word === 'in' && names.has(wanted[1]?.word)) dropNames(wanted, names);
  if (!dropsThat(wanted)) return null;
  return wanted.length && !(kind === 'message' && notAMessage(wanted.map((w) => w.word).join(' '))) ? wanted : null;
}

// "Send a text saying I can get around the trailer to Jane Doe": the one who gets it comes last, and only there.
const namesHimLast = (before, after, names) => ['to', 'for'].includes(after[0]?.word) && after.length > 1 && after.slice(1).every(({ word }) => names.has(word))
  && !before.some(({ word }) => names.has(word) || PERSON.has(word));

/** The words as he said them, or null when they are not all accounted for. `known` = the name and street of the person. */
function saidExactly(kind, value, words, known) {
  const said = tokens(words);
  const names = new Set(tokens(known).map((t) => t.word));
  const wanted = hisOwn(kind, value, said, names);
  if (!wanted) return null;
  const starts = said.map((_, i) => i).filter((i) => wanted.every((w, j) => said[i + j]?.word === w.word));
  if (starts.length !== 1) return null;
  const [start] = starts;
  if (said[start - 1]?.raw === 'that' && AFTER_THAT.has(wanted[0].word)) return null; // "that won't work" without its "that"
  const isRequest = ({ word }) => ASKS[kind].has(word) || names.has(word);
  const from = LEAD_IN.exec(words)?.[0].length || 0;
  const before = said.slice(0, start).filter(({ index }) => index >= from);
  const after = said.slice(start + wanted.length);
  const { end } = said[start + wanted.length - 1];
  if (/\bat one\b/i.test(`${words.slice(0, said[start].index)}|${words.slice(end)}`)) return null; // "text her at one that ...": a time, and the card sends now
  // The request comes first, or all of it comes after: "we're ten minutes out, send that as a text to Jane Doe".
  if (start ? !plainRequest(kind, before, names, words, said[start].index) || !onlyTheRequest(kind, before, names) : !after.every(isRequest)) return null;
  if (start && !POLITE.test(after.map(({ word }) => word).join(' ')) && !namesHimLast(before, after, names)) return null;
  // "Text her please unlock the gate": that "please" is for the customer. "Please text her" and "text Jane please, ..." are not.
  const please = start > 1 && said[start - 1].word === 'please' && /^\s+$/.test(words.slice(said[start - 1].end, said[start].index));
  // "Text her heads up I'm pulling in": his words. "Give her a heads up" is the request.
  const headsUp = start > 2 && said[start - 1].word === 'up' && said[start - 2].word === 'heads' && !/^(?:a|the|quick|little|this|that)$/.test(said[start - 3].word)
    && /^[\s,]+$/.test(words.slice(said[start - 1].end, said[start].index));
  const exact = words.slice(said[start - (headsUp ? 2 : Number(please))].index, end) + /^[.?!]*/.exec(words.slice(end))[0];
  return exact[0].toUpperCase() + exact.slice(1);
}

/** `words` without `value`, compared the same way ("were" is "we're"), or null when it is not there exactly once. */
function withoutSaid(value, words) {
  const [said, wanted] = [tokens(words), tokens(value)];
  const starts = said.map((_, i) => i).filter((i) => wanted.length && wanted.every((w, j) => said[i + j]?.word === w.word));
  return starts.length === 1 ? `${words.slice(0, said[starts[0]].index)} ${words.slice(said[starts[0] + wanted.length - 1].end)}` : null;
}

module.exports = { saidExactly, withoutSaid };
