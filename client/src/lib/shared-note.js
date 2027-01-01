// client/src/lib/shared-note.js
//
// A stop's visits share one note (owner 2027-01-01). "Sprayed the lanai for ants, and the fence line for mosquitoes" is two
// visits' work in one sentence, so each part of a sentence is given to the visit it names.
import { ADVICE, DENIED_BEFORE, PLACED_BY, QUALIFIERS, sentencesOf } from './termite-short-form';

const BREAK = /(,|&|\b(?:and|but|then|while|plus|after|before|however|though)\b)/i;
const STARTS = /\b(?:sprayed|treated|misted|fogged|applied|hit|checked|inspected|serviced|did|set|re-?set|placed|put|moved|caught|found|saw|noticed|sealed|dumped|tipped|emptied|drained)\b/i;
const SMALL_WORDS = /\b(?:for|the|a|an|or|also|both|some|any)\b/gi;
const isNamed = (subject) => subject !== null;

// "Ants and mosquitoes" is one list: a part that is only a name belongs to the words before it.
function partsOf(sentence, { own, others }) {
  const names = new RegExp(`${own.source}|${others.source}`, 'gi');
  const isBareName = (words) => /\w/.test(words) && !/\w/.test(words.replace(names, ' ').replace(SMALL_WORDS, ' '));
  const pieces = sentence.split(BREAK);
  const parts = [{ joint: '', words: pieces[0] }];
  for (let at = 1; at < pieces.length; at += 2) {
    const [joint, words] = [pieces[at], pieces[at + 1]];
    if (isBareName(words)) parts.at(-1).words += `${joint}${words}`;
    else parts.push({ joint, words });
  }
  return parts;
}

// Whether a part that names no visit is this one's: every name nearest to it, in its own statement first, has to be.
function goesWithOwn(at, subjects, statements) {
  const nearest = (isNear) => [subjects.findLast((subject, i) => i < at && isNear(i) && isNamed(subject)), subjects.find((subject, i) => i > at && isNear(i) && isNamed(subject))]
    .filter((subject) => subject !== undefined);
  const inStatement = nearest((i) => statements[i] === statements[at]);
  return (inStatement.length ? inStatement : nearest(() => true)).every(Boolean);
}

// What a part taken out leaves behind: its "next week", and its "no" unless a comma and new work follow ("No ants, set two traps").
function leftBehind(words, next) {
  const isDenialOver = next?.joint === ',' && STARTS.test(next.words);
  return ` ${(words.match(QUALIFIERS) || []).filter((word) => !isDenialOver || !DENIED_BEFORE.test(word)).join(' ')} `;
}

/**
 * Of a stop's note, what is about one visit. `own` and `others` are what names it and the stop's other visits; `keeps(words)` is
 * true for a part to keep though it names none. Advice is
 * never cut: half a recommendation would be quoted to the customer.
 */
export function ownPartOf(note, { own, others, keeps = () => false }) {
  const isOthers = (words) => others.test(words.replace(PLACED_BY, ' '));
  const subjectOf = (words) => (own.test(words) ? true : isOthers(words) ? false : null);
  const ownWords = (sentence) => {
    const parts = partsOf(sentence, { own, others });
    const subjects = parts.map(({ words }) => subjectOf(words));
    let statement = 0;
    const statements = parts.map(({ words }) => (STARTS.test(words) ? ++statement : statement));
    return parts.map(({ joint, words }, at) => {
      const isKept = ADVICE.test(words) || (subjects[at] ?? (keeps(words) || goesWithOwn(at, subjects, statements)));
      return joint + (isKept ? words : leftBehind(words, parts[at + 1]));
    }).join('').replace(/^[\s,&]*(?:\b(?:and|but|then|while|plus)\b[\s,&]*)*|[\s,&]*(?:\b(?:and|but|then|while|plus)\b[\s,&]*)*$/gi, '');
  };
  return sentencesOf(note).map((sentence) => {
    if (!isOthers(sentence)) return sentence;
    return own.test(sentence) ? ownWords(sentence) : '';
  }).filter((sentence) => /\w/.test(sentence)).join('. ');
}
